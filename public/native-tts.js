// ─────────────────────────────────────────────
// Mobil uygulamada sesli okuma köprüsü
// Android'in uygulama içi tarayıcısı (WebView) sesli okumayı desteklemediği için
// telefonun kendi okuma motorunu (@capacitor-community/text-to-speech) tarayıcı
// özelliğinin yerine koyar. Uygulamanın geri kalanı hiçbir şey fark etmez.
// Tarayıcıda açıldığında hiçbir şey yapmaz.
// ─────────────────────────────────────────────
(function () {
  const cap = window.Capacitor;
  if (!cap || !cap.isNativePlatform || !cap.isNativePlatform()) return;
  const TTS = window.capacitorTextToSpeech && window.capacitorTextToSpeech.TextToSpeech;
  if (!TTS) { console.warn('Sesli okuma eklentisi bulunamadı'); return; }

  let voices = [];
  let current = null;

  function Utterance(text) {
    this.text = text || '';
    this.lang = '';
    this.rate = 1;
    this.pitch = 1;
    this.volume = 1;
    this.voice = null;
    this.onstart = this.onend = this.onerror = this.onboundary = null;
  }

  const synth = {
    speaking: false, pending: false, paused: false, onvoiceschanged: null,
    getVoices() { return voices; },
    speak(u) {
      current = u;
      synth.speaking = true;
      const opts = {
        text: u.text,
        lang: (u.voice && u.voice.lang) || u.lang || 'en-US',
        rate: u.rate || 1,
        pitch: u.pitch || 1,
        volume: u.volume == null ? 1 : u.volume,
        queueStrategy: 0 // önceki okumayı durdur
      };
      if (u.voice && typeof u.voice._index === 'number') opts.voice = u.voice._index;
      if (typeof u.onstart === 'function') u.onstart({});
      TTS.speak(opts).then(() => {
        if (current !== u) return;      // bu arada iptal edildiyse sessiz kal
        current = null; synth.speaking = false;
        if (typeof u.onend === 'function') u.onend({});
      }).catch(err => {
        if (current !== u) return;
        current = null; synth.speaking = false;
        if (typeof u.onerror === 'function') u.onerror({ error: String(err && err.message || err) });
      });
    },
    cancel() {
      current = null;
      synth.speaking = false;
      TTS.stop().catch(() => {});
    },
    pause() {}, resume() {}
  };

  // Okunan kelime → tarayıcıdaki "boundary" olayı gibi bildir (kelime vurgulama için)
  TTS.addListener('onRangeStart', info => {
    const u = current;
    if (u && typeof u.onboundary === 'function') {
      u.onboundary({ name: 'word', charIndex: info.start, charLength: info.end - info.start });
    }
  });

  // Telefondaki sesleri yükle (adlar aynı olabildiği için ayırt edici bir ek koyuyoruz)
  TTS.getSupportedVoices().then(r => {
    const seen = {};
    voices = (r.voices || []).map((v, i) => {
      const base = v.name || v.lang || 'Voice';
      seen[base] = (seen[base] || 0) + 1;
      const tag = (String(v.voiceURI || '').split('-x-')[1] || '').replace(/-local|-network/, '') || seen[base];
      return {
        name: `${base} ${tag}${v.localService === false ? ' ☁️' : ''}`,
        lang: String(v.lang || '').replace('_', '-'),
        localService: v.localService !== false,
        voiceURI: v.voiceURI || base,
        default: !!v.default,
        _index: i
      };
    });
    if (typeof synth.onvoiceschanged === 'function') synth.onvoiceschanged();
  }).catch(() => {});

  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = Utterance;
})();
