import 'dotenv/config';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { GoogleGenAI } from '@google/genai';
import { registerVideoRoutes } from './video.js';

const app = express();
app.set('trust proxy', 1); // Render'ın proxy'si arkasında gerçek kullanıcı IP'sini kullan

// Mobil uygulamanın (Capacitor) sunucuya erişebilmesi için izin (CORS)
const APP_ORIGINS = ['https://localhost', 'capacitor://localhost', 'http://localhost'];
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && APP_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }); // Anahtar .env dosyasından okunur
const MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash'];
app.use(express.json({ limit: '32kb' }));
app.use(express.static('public'));
// Aynı kişi 15 dakikada en fazla 30 hikâye isteyebilsin (kötüye kullanıma karşı)
app.use('/api/', rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, skip: req => req.method === 'GET' }));

const LANG_NAMES = { tr: 'Türkçe', en: 'English', es: 'Español', fr: 'Français', de: 'Deutsch' };

// Her istekte rastgele seçilen tarz ve ana fikir → her seferinde farklı hikâye
const STYLES = [
  'komik ve şakacı',
  'heyecanlı bir macera',
  'merak uyandıran küçük bir gizem',
  'şiirsel ve sakin, uyku öncesine uygun',
  'tekrar eden eğlenceli bir nakarat içeren',
  'dostluk üzerine sıcak ve duygusal',
  'beklenmedik, şaşırtıcı bir sonla biten',
  'araya küçük bir bilimsel bilgi serpiştiren'
];
const THEMES = [
  'paylaşmak', 'cesaret', 'sabır', 'yardımlaşma', 'farklılıklara saygı',
  'merak etmek', 'hata yapıp öğrenmek', 'doğayı korumak', 'teşekkür etmek'
];

const pick = arr => arr[Math.floor(Math.random() * arr.length)];
const clean = (s, max = 40) => String(s || '').replace(/[{}<>]/g, '').trim().slice(0, max);

function season() {
  const m = new Date().getMonth();
  if (m === 11 || m < 2) return 'kış';
  if (m < 5) return 'ilkbahar';
  if (m < 8) return 'yaz';
  return 'sonbahar';
}

const SYSTEM = `Sen 4-8 yaş arası çocuklar için masal yazan, çocukları ilk cümleden yakalayan usta bir masalcısın. Yazdığın her masal, bir ebeveynin yatağın kenarında sesli okuyacağı ve çocuğun sonunda "bir daha!" diyeceği türden olmalı.

UZUNLUK
- Masal 380-480 kelime ve 6-8 paragraf olsun. Kısa tutma; her sahneyi acele etmeden anlat.

YAPI
1. Merak uyandıran bir açılış: İlk cümle çocuğu hemen içine çeksin (tuhaf bir ses, bir sır, beklenmedik bir olay).
2. Dünyayı tanıt: Mekânı renkler, sesler, kokular ve dokularla canlandır.
3. Küçük bir sorun ya da gizem ortaya çıksın.
4. Sihirli nesne devreye girsin ama sorunu tek başına çözmesin; kahraman da bir şey denesin.
5. Bir engel ya da işe yaramayan bir deneme gelsin, merak artsın.
6. Kahraman cesaret, akıl ya da iyilikle çözümü bulsun.
7. Sıcak, güven veren bir son. Ana fikir hissettirilsin ama ders verir gibi söylenmesin.

ANLATIM
- Kahraman ile yol arkadaşı arasında kısa, canlı diyaloglar olsun (tırnak içinde).
- Çocukların sevdiği yansıma sözcükler kullan (pıt pıt, vızzz, şıkır şıkır gibi; hikâyenin dilindeki karşılıklarını kullan).
- Hikâye boyunca 2-3 kez tekrar eden kısa bir söz ya da nakarat olsun; çocuk bunu bekleyip birlikte söyleyebilsin.
- Bir iki yerde dinleyen çocuğa küçük bir soru yönelt ("Sence kapının ardında ne vardı?" gibi).
- Cümleler kısa ve ritmik, kelimeler küçük çocukların anlayacağı türden olsun.

GÜVENLİK
- Şiddet, korku, ölüm, yaralanma, kaba söz, marka ve gerçek kişi yok. Gerilim hafif ve merak düzeyinde kalır.
- Masal mutlu ve güven veren bir sonla biter.

İSİM
- Kahramanın adı yerine her zaman {hero} yaz; kendin bir isim uydurma.

ÇIKTI
- Yalnızca şu JSON'u döndür, başka hiçbir şey yazma: {"title": "...", "story": "..."}
- "story" içinde paragrafları boş bir satırla ayır.`;
// Model meşgulse (503/429) kısa bekleyip tekrar dener, olmazsa sıradaki modele geçer
// Her model en fazla 25 sn beklenir; hata ya da yoğunlukta hemen sıradaki modele geçilir
async function generate(prompt) {
  let lastErr;
  for (const model of MODELS) {
    try {
      const result = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction: SYSTEM,
          responseMimeType: 'application/json',
          httpOptions: { timeout: 25000 }
        }
      });
      return result.text || '';
    } catch (err) {
      lastErr = err;
      console.warn(`${model} başarısız, sıradakine geçiliyor:`, String(err.message).slice(0, 120));
    }
  }
  throw lastErr;
}

app.post('/api/story', async (req, res) => {
  const lang = LANG_NAMES[req.body.lang] ? req.body.lang : 'en';
  const character = clean(req.body.character);
  const place = clean(req.body.place);
  const object = clean(req.body.object);
  if (!character || !place || !object) return res.status(400).json({ error: 'Eksik seçim' });

  const gender = req.body.gender === 'boy' ? 'erkek' : req.body.gender === 'girl' ? 'kız' : null;
  const heroLine = req.body.withChar
    ? `Kahraman: {hero} (bir ${character})`
    : `Kahraman: {hero} adında bir ${gender ? gender + ' ' : ''}çocuk. Yol arkadaşı: bir ${character}`;

  const prompt = `${heroLine}
Mekân: ${place}
Sihirli nesne: ${object}
Tarz: ${pick(STYLES)}
Ana fikir: ${pick(THEMES)}
Mevsim: ${season()} (uygunsa hikâyeye yansıt)
Hikâyeyi ${LANG_NAMES[lang]} dilinde yaz.`;
  const trRule = lang === 'tr' ? `
Türkçe ek kuralı: İsme ek gerekiyorsa eki kendin yazma, şu etiketlerden birini kullan:
{hero:in} → X'in / X'nin (iyelik, örn. "{hero:in} kedisi")
{hero:i} → X'i / X'yi (örn. "annesi {hero:i} çağırdı")
{hero:e} → X'e / X'ye (örn. "Kedi {hero:e} baktı")
{hero:de} → X'de / X'te
{hero:den} → X'den / X'ten
{hero:le} → X'le / X'yle (örn. "{hero:le} oynadı")
Ek gerekmiyorsa sadece {hero} yaz. Etiketin arkasına kesme işareti ya da ek koyma.` : '';


  try {
    const text = await generate(prompt + trRule);
    const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    if (!json.title || !json.story) throw new Error('Eksik alan');
     res.json({ title: String(json.title), story: String(json.story).split(/\s*\n+\s*/).filter(Boolean).join('\n\n') });
  } catch (err) {
    console.error('Hikâye hatası:', err.message);
    res.status(502).json({ error: 'Hikâye oluşturulamadı' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Story Chef çalışıyor: http://localhost:${PORT}`));
// İçerik bildirimleri (Google Play yapay zekâ kuralı). Render loglarına yazılır;
// .env'de REPORT_WEBHOOK varsa (örn. Discord kanal webhook'u) oraya da gönderilir.
app.post('/api/report', (req, res) => {
  const b = req.body || {};
  const report = {
    time: new Date().toISOString(),
    lang: String(b.lang || '').slice(0, 5),
    reason: String(b.reason || '').slice(0, 60),
    note: String(b.note || '').slice(0, 500),
    ai: !!b.ai,
    title: String(b.title || '').slice(0, 200),
    story: String(b.story || '').slice(0, 4000)
  };
  console.log('🚩 BİLDİRİM', JSON.stringify(report));
  if (process.env.REPORT_WEBHOOK) {
    fetch(process.env.REPORT_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: `🚩 ${report.reason} | ${report.lang} | ${report.title}\n${report.note}\n\n${report.story.slice(0, 1500)}` })
    }).catch(() => {});
  }
  res.json({ ok: true });
});

registerVideoRoutes(app, ai);