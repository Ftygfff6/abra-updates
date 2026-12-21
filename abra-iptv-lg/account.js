'use strict';
/* IPTV Web account sync — Faisal's own accounts server.
   First sign-in uploads this browser's existing subscriptions/addons/
   settings/continue automatically; another device downloads them.
   Merge is union-only and unknown server keys (TV coreBackupB64 etc.)
   are preserved untouched. No embedded user data. */
(function () {
  const API = 'https://abra-qr-a96k.go.altare.global';
  let token = localStorage.getItem('abra_token') || '';
  let identifier = localStorage.getItem('abra_identifier') || '';
  let baseVersion = +(localStorage.getItem('abra_sync_version') || 0);
  let remoteData = null, pushing = false, pushTimer = null, applying = false;

  async function api(path, opts) {
    const r = await fetch(API + path, Object.assign({}, opts, {
      headers: Object.assign({ 'Content-Type': 'application/json' },
        token ? { Authorization: 'Bearer ' + token } : {}, (opts && opts.headers) || {})
    }));
    let body = {}; try { body = await r.json(); } catch {}
    return { status: r.status, body };
  }
  const keyOfSource = s => [String(s.type || '').toUpperCase(), s.url || s.host || '', s.username || s.user || ''].join('|').toLowerCase();
  function localSources() {
    return playlists.map(p => p.type === 'xtream'
      ? { name: p.name, type: 'XTREAM', url: p.host || '', username: p.user || '', password: p.pass || '' }
      : { name: p.name, type: 'M3U', url: p.url || '' });
  }
  function sourceToPlaylist(s, i) {
    if (String(s.type).toUpperCase() === 'XTREAM' && s.username)
      return { id: 'plsrv' + i + '_' + Math.abs([...keyOfSource(s)].reduce((a, c) => a * 31 + c.charCodeAt(0) | 0, 7)),
        name: s.name || 'اشتراك', type: 'xtream', host: s.url || '', user: s.username || '', pass: s.password || '' };
    return { id: 'plsrv' + i + '_' + Math.abs([...keyOfSource(s)].reduce((a, c) => a * 31 + c.charCodeAt(0) | 0, 7)),
      name: s.name || 'قائمة', type: 'm3u', url: s.url || '' };
  }
  function unionBy(local, remote, keyFn) {
    const out = [...local], seen = new Set(local.map(keyFn));
    for (const r of remote || []) if (!seen.has(keyFn(r))) { out.push(r); seen.add(keyFn(r)); }
    return out;
  }
  function applyRemote(data) {
    applying = true;
    try {
      const remoteSources = data.sources || [];
      const have = new Set(playlists.map(p => keyOfSource(localSources()[playlists.indexOf(p)] || p)));
      remoteSources.forEach((s, i) => { if (!have.has(keyOfSource(s))) playlists.push(sourceToPlaylist(s, i)); });
      // addons: TV shape {manifestUrl,name,enabled,...} -> web needs manifest; fetch lazily below
      for (const a of data.addons || []) {
        if (a.manifestUrl && !addons.some(x => x.manifestUrl === a.manifestUrl))
          addons.push({ id: a.id || ('ad' + Math.random().toString(36).slice(2)), name: a.name || 'إضافة',
            manifestUrl: a.manifestUrl, manifest: a.manifest || { resources: a.resources || [], catalogs: a.catalogs || [] },
            enabled: a.enabled !== false });
      }
      for (const c of data.continue || []) {
        const key = c.key || (c.type && c.id ? `work:${c.type}:${c.id}` : c.url ? 'ch:' + c.url : '');
        if (!key || continueWatching.some(x => x.key === key)) continue;
        continueWatching.push({ key, title: c.title || c.name || '', type: c.type || 'channel', id: c.id || '',
          url: c.url || '', poster: c.poster || '', position: c.position || (c.positionMs ? c.positionMs / 1000 : 0),
          duration: c.duration || (c.durationMs ? c.durationMs / 1000 : 0), at: c.at || c.updatedAt || Date.now() });
      }
      continueWatching.sort((a, b) => b.at - a.at);
      const web = (data.settings && data.settings.web) || {};
      if (web.savedAudios) savedAudios = unionBy(savedAudios, web.savedAudios, a => a.url);
      if (web.fiveSlots) fiveSlots = fiveSlots.map((s, i) => s || web.fiveSlots[i] || null);
      if (web.order && !order.playlists.length) order = web.order;
      store.set('playlists', playlists); store.set('addons', addons);
      store.set('continueWatching', continueWatching); store.set('savedAudios', savedAudios);
      store.set('fiveSlots', fiveSlots); store.set('order', order);
      // refresh manifests for addons that arrived without one
      addons.filter(a => !a.manifest || !a.manifest.catalogs || !a.manifest.catalogs.length)
        .forEach(a => window.abra.fetchJson(a.manifestUrl).then(m => { a.manifest = m; a.name = a.name || m.name; store.set('addons', addons); }).catch(() => {}));
    } finally { applying = false; }
  }
  function snapshot() {
    const data = Object.assign({}, remoteData || {}); // preserve TV keys untouched
    const sources = unionBy(localSources(), (remoteData && remoteData.sources) || [], keyOfSource);
    data.sources = sources;
    data.playlists = sources.map(s => ({ name: s.name, url: s.url }));
    data.addons = unionBy(addons.map(a => ({ id: a.id, name: a.name, manifestUrl: a.manifestUrl, enabled: a.enabled,
      resources: (a.manifest && a.manifest.resources) || [], catalogs: (a.manifest && a.manifest.catalogs) || [] })),
      (remoteData && remoteData.addons) || [], a => a.manifestUrl);
    data.continue = unionBy(continueWatching, (remoteData && remoteData.continue) || [],
      c => c.key || (c.type + ':' + c.id));
    data.settings = Object.assign({}, data.settings || {}, { web: { savedAudios, fiveSlots, order } });
    data.deviceName = 'IPTV LG';
    data.updatedAt = Date.now();
    return data;
  }
  async function pull() {
    const r = await api('/api/sync');
    if (r.status === 401) { token = ''; localStorage.removeItem('abra_token'); return false; }
    if (r.status !== 200) return false;
    remoteData = r.body.data || {}; baseVersion = r.body.version || 0;
    localStorage.setItem('abra_sync_version', baseVersion);
    applyRemote(remoteData);
    return true;
  }
  async function push() {
    if (!token || pushing) return;
    pushing = true;
    try {
      let r = await api('/api/sync', { method: 'PUT', body: JSON.stringify({ data: snapshot(), baseVersion }) });
      if (r.status === 409) { await pull(); r = await api('/api/sync', { method: 'PUT', body: JSON.stringify({ data: snapshot(), baseVersion }) }); }
      if (r.status === 200) {
        baseVersion = r.body.version; localStorage.setItem('abra_sync_version', baseVersion);
        remoteData = snapshot(); setStatus('تم الحفظ في حسابك');
      }
    } catch { setStatus('محفوظ على الجهاز، ويُرفع لحسابك عند رجوع النت'); }
    pushing = false;
  }
  function schedulePush() {
    if (!token || applying) return;
    clearTimeout(pushTimer); pushTimer = setTimeout(push, 1500);
  }
  const origSet = store.set.bind(store);
  store.set = function (k, v) {
    origSet(k, v);
    if (['playlists', 'addons', 'continueWatching', 'savedAudios', 'fiveSlots', 'order'].includes(k)) schedulePush();
  };

  function overlay(html) {
    let el = document.getElementById('acctOverlay');
    if (!el) { el = document.createElement('div'); el.id = 'acctOverlay'; document.body.appendChild(el); }
    el.innerHTML = '<div class="card2">' + html + '</div>'; el.style.display = 'flex';
    return el;
  }
  function hideOverlay() { const el = document.getElementById('acctOverlay'); if (el) el.style.display = 'none'; }

  let qrPoll=null;
  function qrScreen(){
    const el=overlay(`<div style="display:flex;gap:28px;align-items:center;direction:ltr">
      <div style="background:#fff;padding:14px;border-radius:14px"><div id="qrBox" style="width:260px;height:260px;display:flex;align-items:center;justify-content:center;color:#000">…</div>
      <p style="color:#000;text-align:center;margin:8px 0 0">وجّه كاميرا جوالك نحو الرمز</p></div>
      <div style="direction:rtl;text-align:right"><h2>سجّل دخولك</h2>
      <p class="empty">حساب واحد لكل أجهزتك</p>
      <p>١. امسح الرمز بجوالك</p><p>٢. سجّل أو ادخل حسابك</p><p>٣. الشاشة تدخل وحدها وتتزامن بياناتك</p>
      <p class="empty" id="qrErr"></p>
      <button id="qrEmail">الدخول بالإيميل وكلمة المرور</button></div></div>`);
    el.querySelector('#qrEmail').onclick=()=>{clearInterval(qrPoll);authScreen('login');};
    (async()=>{
      try{
        const r=await api('/api/qr/start',{method:'POST',body:JSON.stringify({deviceName:'IPTV LG'})});
        if(r.status!==201) throw new Error('qr');
        const code=r.body.code, url=r.body.qrUrl;
        const q=qrcode(0,'M'); q.addData(url); q.make();
        el.querySelector('#qrBox').innerHTML=q.createSvgTag({cellSize:6,margin:0,scalable:true});
        clearInterval(qrPoll);
        qrPoll=setInterval(async()=>{
          try{
            const st=await api('/api/qr/status?code='+encodeURIComponent(code));
            if(st.body.status==='approved'&&st.body.token){
              clearInterval(qrPoll);
              token=st.body.token; identifier=st.body.identifier||'';
              localStorage.setItem('abra_token',token); localStorage.setItem('abra_identifier',identifier);
              if(st.body.recoveryCode) localStorage.setItem('abra_recovery',st.body.recoveryCode);
              await pull(); await push(); hideOverlay(); show('home');
              setStatus('دخلت حسابك وتزامنت بياناتك');
            } else if(st.body.status==='expired'){ clearInterval(qrPoll); qrScreen(); }
          }catch(e){}
        },2000);
      }catch(e){ const x=el.querySelector('#qrErr'); if(x)x.textContent='ما قدرنا نجهز رمز QR — جرّب الدخول بالإيميل.'; }
    })();
  }
  function authScreen(mode) {
    mode = mode || 'login';
    const el = overlay(`<div style="text-align:center"><img src="./icon.svg?v=1.0.0-lg" style="width:52px;height:52px;border-radius:16px">
      <h2>IPTV</h2><p class="empty">حساب واحد لكل أجهزتك — اشتراكاتك وإضافاتك وإعداداتك و«تابع المشاهدة» تنتقل تلقائيًا.</p></div>
      <label>الإيميل أو اسم المستخدم</label><input id="acId" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" inputmode="email" dir="ltr">
      <label>كلمة المرور</label><input id="acPass" type="password" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}">
      <p class="empty" id="acErr"></p>
      <button class="primary" id="acGo">${mode === 'login' ? 'تسجيل الدخول' : 'إنشاء حساب'}</button>
      <button id="acSwitch">${mode === 'login' ? 'حساب جديد' : 'عندي حساب'}</button>`);
    el.querySelector('#acSwitch').onclick = () => authScreen(mode === 'login' ? 'register' : 'login');
    el.querySelector('#acPass').addEventListener('keydown', e => { if (e.key === 'Enter') el.querySelector('#acGo').click(); });
    el.querySelector('#acGo').onclick = async () => {
      const id = el.querySelector('#acId').value.trim(), pass = el.querySelector('#acPass').value;
      const err = el.querySelector('#acErr');
      try {
        const r = await api(mode === 'login' ? '/api/login' : '/api/register',
          { method: 'POST', body: JSON.stringify({ identifier: id, password: pass, deviceName: 'IPTV LG' }) });
        if (r.status !== 200 && r.status !== 201) {
          err.textContent = r.body.error === 'identifier_taken' ? 'هذا الحساب موجود — سجّل دخولك.'
            : r.body.error === 'weak_password' ? 'كلمة المرور 8 أحرف على الأقل.'
            : r.body.error === 'invalid_identifier' ? 'اكتب إيميلًا صحيحًا أو اسم مستخدم من 3 أحرف على الأقل (أحرف إنجليزية وأرقام).' : 'الإيميل أو كلمة المرور غير صحيحة.'; return;
        }
        token = r.body.token; identifier = id;
        localStorage.setItem('abra_token', token); localStorage.setItem('abra_identifier', id);
        localStorage.removeItem('abra_guest');
        if (r.body.recoveryCode) localStorage.setItem('abra_recovery', r.body.recoveryCode);
        await pull(); await push(); // first sign-in uploads this browser complete, merged
        hideOverlay(); show('home');
        setStatus('دخلت حسابك وتزامنت بياناتك');
        if (r.body.recoveryCode) modal(`<h2>رمز الاسترجاع</h2><p class="empty">احفظه — به وحده تسترجع حسابك لو نسيت إيميلك وكلمة المرور:</p><h3 style="direction:ltr;text-align:center">${esc(r.body.recoveryCode)}</h3><button class="primary" onclick="closeModal()">حفظته</button>`);
      } catch { err.textContent = 'ما قدرنا نتصل بسيرفر الحسابات.'; }
    };
  }
  window.abraAccount = { authScreen, push, pull,
    get identifier() { return identifier; }, get signedIn() { return !!token; } };

  const origMore = viewMore;
  viewMore = function () {
    origMore();
    const rows = content.querySelector('.rows');
    if (!rows) return;
    const rec = localStorage.getItem('abra_recovery') || '';
    rows.insertAdjacentHTML('afterbegin',
      `<div class="row"><span>معلوماتي</span><span class="meta">${token ? esc(identifier) + ' • متزامن تلقائيًا' : 'يلزم تسجيل الدخول'}</span></div>
       ${rec ? `<div class="row"><span>رمز الاسترجاع</span><span class="meta" style="direction:ltr">${esc(rec)}</span></div>` : ''}
       <button class="row" id="acctBtn"><span>${token ? 'تسجيل الخروج' : 'تسجيل الدخول / حساب جديد'}</span><span class="meta">حساب واحد لكل أجهزتك</span></button>
       <button class="row" id="supportBtn"><span>دعم المطوّر</span><span class="meta">PayPal</span></button>`);
    document.getElementById('acctBtn').onclick = async () => {
      if (token) { await api('/api/logout', { method: 'POST', body: '{}' }).catch(() => {});
        token = ''; identifier = ''; localStorage.removeItem('abra_token'); localStorage.removeItem('abra_identifier'); authScreen('login'); }
      else authScreen('login');
    };
    document.getElementById('supportBtn').onclick = () =>
      window.open('https://www.paypal.com/ncp/payment/B4PETYDX8UAZG', '_blank');
  };
  VIEWS.more = viewMore;

  localStorage.removeItem('abra_guest'); // account is required — no guest entry
  if (token) { pull().then(ok => { if (ok) { push(); if (view === 'home') show('home'); } else if (!token) qrScreen(); }); }
  else qrScreen();
})();
