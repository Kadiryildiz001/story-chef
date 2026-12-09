// ─────────────────────────────────────────────
// VİDEO ÜRETİCİ: hikâyeyi resimli, seslendirilmiş bir MP4'e çevirir
//   1) Gemini her sahne için resim tarifi yazar
//   2) Cloudflare Workers AI (FLUX) sahne resimlerini çizer
//   3) Gemini TTS sahneleri seslendirir
//   4) ffmpeg hepsini yakınlaşma efektiyle MP4'te birleştirir
// ─────────────────────────────────────────────
import express from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { GoogleGenAI } from '@google/genai';

const VIDEO_DIR = path.resolve('videos');
const TMP_DIR = path.resolve('tmp');
const TEXT_MODELS = ['gemini-3.5-flash', 'gemini-3.1-flash-lite'];
// Seslendirme modelleri yalnızca v1beta sürümünde: ayrı bir istemci kullanıyoruz
const ttsAI = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, apiVersion: 'v1beta' });
// Sırayla denenir: yeni yöntem (Interactions) → eski yöntem (generateContent)
const TTS_ROUTES = [
  ...(process.env.TTS_MODEL ? [{ kind: 'interactions', model: process.env.TTS_MODEL }] : []),
  { kind: 'interactions', model: 'gemini-3.8-flash-tts' },
  { kind: 'interactions', model: 'gemini-3.8-flash-lite-tts' },
  { kind: 'generate', model: 'gemini-3.1-flash-tts-preview' },
  { kind: 'generate', model: 'gemini-2.5-flash-preview-tts' }
];
const TTS_VOICE = process.env.TTS_VOICE || 'Aoede';
const STYLE = "children's picture book illustration, soft watercolor and gouache, warm cozy colors, gentle light, cute rounded shapes, wholesome, no text, no letters, no words";
const FPS = 25;

const jobs = new Map(); // id → {status, step, progress, url, error}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const isBusy = err => /429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|overloaded|quota/i.test(String(err && err.message));
const isDaily = err => /per day|PerDay|daily/i.test(String(err && err.message)); // günlük kota: beklemek işe yaramaz

export function registerVideoRoutes(app, ai) {
  fss.mkdirSync(VIDEO_DIR, { recursive: true });
  fss.mkdirSync(TMP_DIR, { recursive: true });
  app.use('/videos', express.static(VIDEO_DIR));

  // Video üretimi pahalı: kişi başı saatte en fazla 5 video
  const videoLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5 });

  app.post('/api/video', videoLimit, (req, res) => {
    if (!process.env.CF_ACCOUNT_ID || !process.env.CF_API_TOKEN) {
      return res.status(500).json({ error: 'Cloudflare anahtarı .env dosyasında yok' });
    }
    const b = req.body || {};
    const scenes = Array.isArray(b.scenes)
      ? b.scenes.map(s => String(s).replace(/\s+/g, ' ').trim().slice(0, 1500)).filter(Boolean).slice(0, 10)
      : [];
    if (!scenes.length) return res.status(400).json({ error: 'Sahne yok' });

    const input = {
      scenes,
      lang: String(b.lang || 'en').slice(0, 5),
      character: String(b.character || '').slice(0, 40),
      place: String(b.place || '').slice(0, 40),
      object: String(b.object || '').slice(0, 40),
      gender: b.gender === 'boy' || b.gender === 'girl' ? b.gender : null,
      withChar: !!b.withChar,
      heroName: String(b.heroName || '').slice(0, 40)
    };
    const id = crypto.randomBytes(8).toString('hex');
    const job = { status: 'working', step: 'queued', progress: 1, url: null, error: null };
    jobs.set(id, job);
    runJob(id, job, ai, input);   // arka planda çalışır
    res.json({ id });
  });

  app.get('/api/video/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Bulunamadı' });
    res.json(job);
  });
}

async function runJob(id, job, ai, input) {
  const dir = path.join(TMP_DIR, id);
  const set = (step, progress) => { job.step = step; job.progress = Math.round(progress); };
  try {
    await fs.mkdir(dir, { recursive: true });
    cleanupOldVideos();
    const n = input.scenes.length;

    set('prompts', 5);
    const prompts = await makePrompts(ai, input);

        for (let i = 0; i < n; i++) {
      set('images', 10 + 40 * i / n);
      const img = await makeImage(`${prompts[i]}. ${STYLE}`);
      await fs.writeFile(path.join(dir, `img${i}.jpg`), img);
    }

    // Seslendirme: ücretsiz kota az olduğu için sahneleri birkaç parçada birleştirip seslendiriyoruz
    const chunks = groupScenes(input.scenes, 1400);
    const parts = new Array(n);   // her sahne: {file, start, dur}
    for (let c = 0; c < chunks.length; c++) {
      set('voice', 50 + 35 * c / chunks.length);
      const ch = chunks[c];
      const { wav, seconds } = await makeVoice(ai, ch.idx.map(i => input.scenes[i]).join('\n\n'));
      const file = `voice${c}.wav`;
      await fs.writeFile(path.join(dir, file), wav);
      const cuts = await sceneCuts(path.join(dir, file), seconds, ch.idx.map(i => input.scenes[i].length));
      ch.idx.forEach((sceneIdx, k) => { parts[sceneIdx] = { file, start: cuts[k], dur: cuts[k + 1] - cuts[k] }; });
    }

    const list = [];
    for (let i = 0; i < n; i++) {
      set('video', 86 + 12 * i / n);
      await makeClip(dir, i, parts[i]);
      list.push(`file 'clip${i}.mp4'`);
    }
    await fs.writeFile(path.join(dir, 'list.txt'), list.join('\n'));
    await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart',
      path.join(VIDEO_DIR, `${id}.mp4`)], dir);

    job.status = 'done';
    job.step = 'done';
    job.progress = 100;
    job.url = `/videos/${id}.mp4`;
  } catch (err) {
    console.error('Video hatası:', err.message);
    job.status = 'error';
    job.error = err.message;
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// 1) Her sahne için İngilizce resim tarifi (isim gönderilmez)
async function makePrompts(ai, input) {
  const n = input.scenes.length;
  const hide = s => input.heroName ? s.split(input.heroName).join('[hero]') : s;
  const hero = input.withChar
    ? `a cute ${input.character}`
    : `a ${input.gender === 'boy' ? 'little boy' : input.gender === 'girl' ? 'little girl' : 'little child'} together with a friendly ${input.character}`;

  const prompt = `Story scenes:
${input.scenes.map((s, i) => `${i + 1}. ${hide(s)}`).join('\n')}

Main character [hero]: ${hero}. Place: ${input.place}. Magic object: ${input.object}.

Write image prompts for a children's picture book, one per scene.
Rules:
- Exactly ${n} prompts, in English, 25-50 words each, describing only what is visible in that scene.
- First invent one fixed look for the main character (hair, clothes, colors) and repeat it word for word in every prompt so they look the same in every picture.
- Never use names. Say "the child" or the character type.
- Wholesome and gentle, safe for young children. No text or letters in the picture.
Return only JSON: {"look": "...", "prompts": ["...", "..."]}`;

  let lastErr;
  for (const model of TEXT_MODELS) {
    try {
      const r = await ai.models.generateContent({
        model, contents: prompt,
        config: { responseMimeType: 'application/json', httpOptions: { timeout: 30000 } }
      });
      const text = r.text || '';
      const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      const list = Array.isArray(json.prompts) ? json.prompts.map(String) : [];
      if (!list.length) throw new Error('Resim tarifi gelmedi');
      while (list.length < n) list.push(list[list.length - 1]);
      return list.slice(0, n);
    } catch (err) {
      lastErr = err;
      console.warn(`${model} tarif hatası:`, String(err.message).slice(0, 120));
    }
  }
  throw lastErr;
}

// 2) Cloudflare Workers AI ile resim çiz
async function makeImage(prompt) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${process.env.CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: prompt.slice(0, 2000), steps: 4 })
    });
    const j = await r.json().catch(() => ({}));
    const b64 = j.result?.image || j.image;
    if (r.ok && b64) return Buffer.from(b64, 'base64');
    const msg = j.errors?.[0]?.message || `HTTP ${r.status}`;
    if (r.status === 429 && attempt < 3) { await sleep(5000 * attempt); continue; }
    throw new Error('Cloudflare: ' + msg);
  }
}

// 3) Gemini TTS ile seslendir → WAV
async function ttsOnce(route, text) {
  if (route.kind === 'interactions') {
    const it = await ttsAI.interactions.create({
      model: route.model,
      input: [{ type: 'user_input', content: [{ type: 'text', text,
        annotations: [{ type: 'speech_metadata', style: 'warm, gentle bedtime storyteller' }] }] }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice: TTS_VOICE }] },
      store: false
    });
    const audio = it.output_audio || (it.outputs || []).find(o => o && o.type === 'audio');
    if (!audio || !audio.data) throw new Error('Ses gelmedi');
    return toWav(Buffer.from(audio.data, 'base64'), `rate=${audio.sample_rate || 24000}`);
  }
  const r = await ttsAI.models.generateContent({
    model: route.model,
    contents: [{ role: 'user', parts: [{ text }] }],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
      httpOptions: { timeout: 60000 }
    }
  });
  const part = r.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
  if (!part) throw new Error('Ses gelmedi');
  return toWav(Buffer.from(part.inlineData.data, 'base64'), part.inlineData.mimeType);
}

let ttsWorking = null; // çalışan yol bulununca sonraki sahnelerde doğrudan onu kullan

async function makeVoice(ai, text) {
  let lastErr, quotaHit = false;
  const routes = ttsWorking ? [ttsWorking, ...TTS_ROUTES.filter(r => r !== ttsWorking)] : TTS_ROUTES;
  for (const route of routes) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const out = await ttsOnce(route, text);
        ttsWorking = route;
        return out;
      } catch (err) {
        lastErr = err;
        console.warn(`${route.model} ses hatası (deneme ${attempt}):`, String(err.message).slice(0, 160));
        if (isDaily(err)) { quotaHit = true; break; }           // günlük hak bitti → sıradaki modele geç
        if (isBusy(err) && attempt < 3) { await sleep(Number(process.env.TTS_WAIT || 15000) * attempt); continue; } // dakikalık sınır: bekle
        break; // başka hata → sıradaki yolu dene
      }
    }
  }
  if (quotaHit) throw new Error('tts_quota');                    // uygulama bunu "bugünkü hak doldu" diye gösterir
  throw lastErr;
}

// Ham PCM ise WAV başlığı ekle; süreyi hesapla
function toWav(buf, mime = '') {
  if (buf.slice(0, 4).toString() === 'RIFF') {
    const rate = buf.readUInt32LE(24), ch = buf.readUInt16LE(22), bits = buf.readUInt16LE(34);
    return { wav: buf, seconds: (buf.length - 44) / (rate * ch * bits / 8) };
  }
  const rate = Number((mime.match(/rate=(\d+)/) || [])[1]) || 24000;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + buf.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(buf.length, 40);
  return { wav: Buffer.concat([h, buf]), seconds: buf.length / (rate * 2) };
}

// Sahneleri ~maxLen karakterlik parçalarda topla (daha az seslendirme isteği)
function groupScenes(scenes, maxLen) {
  const out = [];
  let cur = { idx: [], len: 0 };
  scenes.forEach((s, i) => {
    if (cur.idx.length && cur.len + s.length > maxLen) { out.push(cur); cur = { idx: [], len: 0 }; }
    cur.idx.push(i);
    cur.len += s.length;
  });
  if (cur.idx.length) out.push(cur);
  return out;
}

// Parçanın sesinde sahne geçiş noktalarını bul: metin uzunluğuna göre tahmin et, en yakın sessizliğe kaydır
async function sceneCuts(file, total, lens) {
  const sum = lens.reduce((a, b) => a + b, 0);
  const silences = await detectSilences(file);
  const cuts = [0];
  let acc = 0;
  for (let k = 0; k < lens.length - 1; k++) {
    acc += lens[k];
    let t = total * acc / sum;
    let best = null;
    for (const s of silences) {
      const mid = (s.start + s.end) / 2;
      if (Math.abs(mid - t) < 2.5 && (!best || Math.abs(mid - t) < Math.abs(best - t))) best = mid;
    }
    if (best !== null) t = best;
    cuts.push(Math.max(cuts[cuts.length - 1] + 1, t));
  }
  cuts.push(total);
  return cuts;
}

function detectSilences(file) {
  return new Promise(resolve => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-i', file, '-af', 'silencedetect=n=-35dB:d=0.25', '-f', 'null', '-']);
    let log = '';
    p.stderr.on('data', d => { log += d; });
    p.on('error', () => resolve([]));
    p.on('close', () => {
      const out = [];
      const re = /silence_start: ([\d.]+)[\s\S]*?silence_end: ([\d.]+)/g;
      let m;
      while ((m = re.exec(log))) out.push({ start: +m[1], end: +m[2] });
      resolve(out);
    });
  });
}

// 4) Tek sahne: resim + yavaş yakınlaşma/kayma + sesin ilgili kısmı → mp4
async function makeClip(dir, i, part) {
  const D = Math.max(3, part.dur + 0.6);          // sahne sonunda kısa sessizlik
  const frames = Math.ceil(D * FPS);
  const x = i % 2 === 0 ? 'iw/2-(iw/zoom/2)' : `(iw-iw/zoom)*on/${frames}`; // sırayla: merkeze yakınlaş / sağa kay
  const vf = `[0:v]scale=2560:2560,crop=2560:1440,` +
    `zoompan=z='min(zoom+0.0007,1.18)':x='${x}':y='ih/2-(ih/zoom/2)':d=${frames}:s=1280x720:fps=${FPS},` +
    `fade=t=in:st=0:d=0.6,fade=t=out:st=${(D - 0.6).toFixed(2)}:d=0.6,format=yuv420p[v];` +
    `[1:a]aresample=44100,apad,afade=t=in:st=0:d=0.1[a]`;
  await runFfmpeg(['-y', '-i', `img${i}.jpg`,
    '-ss', part.start.toFixed(3), '-t', part.dur.toFixed(3), '-i', part.file,
    '-filter_complex', vf, '-map', '[v]', '-map', '[a]', '-t', D.toFixed(2), '-r', String(FPS),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', `clip${i}.mp4`], dir);
}

function runFfmpeg(args, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, args, { cwd });
    let err = '';
    p.stderr.on('data', d => { err = (err + d).slice(-2000); });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve() : reject(new Error('ffmpeg: ' + err.split('\n').slice(-4).join(' '))));
  });
}

// 24 saatten eski videoları sil (disk dolmasın)
async function cleanupOldVideos() {
  try {
    const now = Date.now();
    for (const f of await fs.readdir(VIDEO_DIR)) {
      const p = path.join(VIDEO_DIR, f);
      const st = await fs.stat(p);
      if (now - st.mtimeMs > 24 * 60 * 60 * 1000) await fs.rm(p, { force: true });
    }
  } catch (e) {}
}
