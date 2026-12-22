'use strict';
/* Abra OwnTV Web (iPhone/iPad PWA) — browser shim replacing Electron IPC.
   Everything stays on the device: playlists/addons/translations in localStorage.
   Playlists and stream addons are the user's own; only the public Cinemeta
   catalog/meta (no streams, no keys) is shown on the home page. */
(function () {
  let progressCb = null;
  let translatorPromise = null;

  // Any http link the user added goes through Faisal's server proxy (https),
  // so Safari mixed-content never blocks playlists/streams/audio/subtitles.
  const PROXY_BASE = 'https://abra-qr-a96k.go.altare.global';
  async function proxyToken() {
    const exp = +(localStorage.getItem('abra_proxy_exp') || 0);
    const tok = localStorage.getItem('abra_proxy_token') || '';
    if (tok && exp > Date.now() / 1000 + 300) return tok;
    const auth = localStorage.getItem('abra_token') || '';
    if (!auth) return '';
    try {
      const r = await fetch(PROXY_BASE + '/api/proxy-token', { method: 'POST',
        signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth }, body: '{}' });
      if (!r.ok) return '';
      const b = await r.json();
      localStorage.setItem('abra_proxy_token', b.token);
      localStorage.setItem('abra_proxy_exp', b.expiresAt);
      return b.token;
    } catch { return ''; }
  }
  function proxyUrlSync(url) {
    if (!/^http:\/\//i.test(url) || location.protocol !== 'https:') return url;
    const tok = localStorage.getItem('abra_proxy_token') || '';
    return tok ? PROXY_BASE + '/proxy?t=' + encodeURIComponent(tok) + '&u=' + encodeURIComponent(url) : url;
  }
  async function fetchChecked(url) {
    let r;
    try {
      let u = url;
      if (/^http:\/\//i.test(url) && location.protocol === 'https:') {
        await proxyToken(); u = proxyUrlSync(url);
        if (u === url) throw new Error('سجّل دخولك بحسابك عشان تشتغل روابط http عبر سيرفرك');
      }
      r = await fetch(u, { cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined });
    } catch (e) {
      if (e.message && e.message.includes('سجّل دخولك')) throw e;
      // https source refusing the browser (CORS): retry through the proxy
      try {
        await proxyToken();
        const tok = localStorage.getItem('abra_proxy_token') || '';
        if (!tok) throw e;
        r = await fetch(PROXY_BASE + '/proxy?t=' + encodeURIComponent(tok) + '&u=' + encodeURIComponent(url), { cache: 'no-store', signal: AbortSignal.timeout ? AbortSignal.timeout(30000) : undefined });
      } catch { throw new Error('تعذّر الاتصال بالمصدر حتى عبر سيرفرك — تأكد من الرابط'); }
    }
    if (!r.ok) throw new Error('رد المصدر بخطأ ' + r.status);
    return r;
  }
  proxyToken();
  function pick(accept, asMedia) {
    return new Promise(resolve => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = accept; inp.style.display = 'none';
      document.body.appendChild(inp);
      inp.onchange = async () => {
        const f = inp.files && inp.files[0]; inp.remove();
        if (!f) return resolve(null);
        if (asMedia) return resolve({ name: f.name, path: URL.createObjectURL(f) });
        resolve({ name: f.name, text: await f.text() });
      };
      inp.oncancel = () => { inp.remove(); resolve(null); };
      inp.click();
    });
  }
  const tStore = {
    all() { try { return JSON.parse(localStorage.getItem('translatedSubs')) || {}; } catch { return {}; } },
    save(o) { localStorage.setItem('translatedSubs', JSON.stringify(o)); }
  };
  async function getTranslator() {
    if (!translatorPromise) {
      translatorPromise = (async () => {
        const mod = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.3.3/dist/transformers.min.js');
        mod.env.allowLocalModels = false;
        const pipe = await mod.pipeline('translation', 'Xenova/opus-mt-en-ar', {
          progress_callback: p => { if (progressCb) progressCb(p); }
        });
        localStorage.setItem('modelReady', '1');
        return pipe;
      })().catch(e => { translatorPromise = null; throw e; });
    }
    return translatorPromise;
  }

  window.abra = {
    proxyUrl: proxyUrlSync,
    fetchText: async u => (await fetchChecked(u)).text(),
    fetchJson: async u => (await fetchChecked(u)).json(),
    version: async () => '1.1.5 ويب',
    openExternal: async u => { window.open(u, '_blank'); },
    pickFile: filters => pick((filters?.[0]?.extensions || []).map(e => '.' + e).join(',') || '*/*', false),
    pickMedia: () => pick('video/*,audio/*,.mkv,.ts,.m3u8', true),
    saveTranslated: async (key, label, srt) => {
      const o = tStore.all(); o[key] = { key, label, srt, at: Date.now() }; tStore.save(o);
    },
    listTranslated: async () => Object.values(tStore.all()).map(({ key, label, at }) => ({ key, label, at })),
    readTranslated: async key => (tStore.all()[key] || {}).srt || null,
    translateBatch: async texts => {
      const pipe = await getTranslator();
      const out = [];
      for (const t of texts) {
        if (!t || !/[A-Za-z]/.test(t)) { out.push(t); continue; }
        const r = await pipe(t);
        out.push((Array.isArray(r) ? r[0] : r)?.translation_text || '');
      }
      return out;
    },
    modelReady: async () => localStorage.getItem('modelReady') === '1',
    downloadAndRun: async () => { location.reload(); },
    ffmpegAvailable: async () => false,
    ffmpegStreamUrl: async () => { throw new Error('صيغة/صوت ما يدعمه متصفح آبل هنا'); },
    onModelProgress: cb => { progressCb = cb; }
  };

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js?v=1.1.5').catch(() => {}));
  }
})();
