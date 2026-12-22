'use strict';
/* Abra OwnTV PC 1.0.2 — same menus, order and shape as the TV app (Stage rail on
   the left in TV order, lists left / preview right, seasons on top, subtitle slot
   «إنجليزي ← عربي» then «من الإضافات», bottom commentary capsule), mouse +
   keyboard. All Abra features: own playlists/addons only, smart translation
   on-device, all-audio FFmpeg, five slots, reorder, saved audios. */
const $ = s => document.querySelector(s);
const content = $('#content'), statusEl = $('#status');
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); }
};
let playlists = store.get('playlists', []);
let addons = store.get('addons', []);
let savedAudios = store.get('savedAudios', []);       // {id,name,url}
let fiveSlots = store.get('fiveSlots', [null, null, null, null, null]); // {name,url}
let order = store.get('order', { playlists: [], groups: {}, channels: {} });
let channelsCache = {};
let playlistMeta = {};   // id -> {complete, at, cats, loadedGroups}
let playlistLoading = {}; // id -> Promise (full background refresh)
let view = 'home', currentWork = null, hls = null, miniHls = null;
let liveState = { plId: null, group: null, channel: null };

function setStatus(t) { statusEl.textContent = t || ''; }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function modal(html) { $('#modalCard').innerHTML = html; $('#modal').classList.remove('hidden'); }
function closeModal() { $('#modal').classList.add('hidden'); }
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });
function applyOrder(items, keys, keyOf) {
  if (!keys || !keys.length) return items;
  const rank = new Map(keys.map((k, i) => [k, i]));
  return [...items].sort((a, b) => (rank.get(keyOf(a)) ?? 1e9) - (rank.get(keyOf(b)) ?? 1e9));
}
function orderedPlaylists() { return applyOrder(playlists, order.playlists, p => p.id); }

// ---------- Playlists (Live TV) ----------
// Speed (1.1.5): a big Xtream list is several MB uncompressed through the
// proxy, and it used to be re-downloaded in full on every page open with no
// persistent cache. Now: (1) parsed lists are cached in IndexedDB and open
// instantly, refreshing in the background when older than the TTL;
// (2) a first-ever Xtream open fetches only the categories + the first
// category's streams, renders at once, and downloads the full list in the
// background (other categories load on demand until it lands).
const PL_CACHE_TTL = 10 * 60 * 1000;
function plFingerprint(pl) {
  const src = [pl.type, pl.host || '', pl.user || '', pl.url || '', pl.text ? pl.text.length : ''].join('|');
  let h = 5381; for (let i = 0; i < src.length; i++) h = ((h << 5) + h + src.charCodeAt(i)) >>> 0;
  return pl.id + ':' + h.toString(36);
}
function idbPlaylist(mode, key, value) {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) return reject(new Error('no idb'));
    const req = indexedDB.open('iptv-playlists', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('lists');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction('lists', mode === 'get' ? 'readonly' : 'readwrite');
      const store = tx.objectStore('lists');
      const op = mode === 'get' ? store.get(key) : store.put(value, key);
      op.onsuccess = () => resolve(op.result);
      op.onerror = () => reject(op.error);
      tx.oncomplete = () => req.result.close();
    };
  });
}
async function readPlaylistCache(pl) {
  try { const r = await idbPlaylist('get', plFingerprint(pl)); return (r && Array.isArray(r.rows)) ? r : null; }
  catch { return null; }
}
function savePlaylistCache(pl, chans) {
  idbPlaylist('put', plFingerprint(pl),
    { at: Date.now(), rows: chans.map(c => [c.name, c.group, c.logo || '', c.url]) }).catch(() => {});
}
function xtreamApi(pl) {
  const base = pl.host.replace(/\/$/, '');
  return { base, api: `${base}/player_api.php?username=${encodeURIComponent(pl.user)}&password=${encodeURIComponent(pl.pass)}` };
}
function mapXtreamStreams(pl, base, streams, catName) {
  return (streams || []).map(s => ({
    name: s.name, group: catName[s.category_id] || 'عام', logo: s.stream_icon || '',
    url: `${base}/live/${encodeURIComponent(pl.user)}/${encodeURIComponent(pl.pass)}/${s.stream_id}.m3u8`
  }));
}
async function fetchPlaylistFull(pl) {
  let chans = [];
  if (pl.type === 'm3u') {
    const text = pl.text || await window.abra.fetchText(pl.url);
    chans = parseM3U(text);
  } else {
    const { base, api } = xtreamApi(pl);
    const [cats, streams] = await Promise.all([
      window.abra.fetchJson(api + '&action=get_live_categories').catch(() => []),
      window.abra.fetchJson(api + '&action=get_live_streams')
    ]);
    const catName = {}; (cats || []).forEach(c => catName[c.category_id] = c.category_name);
    chans = mapXtreamStreams(pl, base, streams, catName);
  }
  chans = applyOrder(chans, order.channels[pl.id], c => c.name + '|' + c.url);
  channelsCache[pl.id] = chans;
  playlistMeta[pl.id] = { complete: true, at: Date.now() };
  savePlaylistCache(pl, chans);
  return chans;
}
function refreshPlaylistInBackground(pl, onFull) {
  if (playlistLoading[pl.id]) {
    if (onFull) playlistLoading[pl.id].then(ch => { if (ch) onFull(ch); }).catch(() => {});
    return playlistLoading[pl.id];
  }
  const p = fetchPlaylistFull(pl)
    .then(ch => { if (onFull) onFull(ch); return ch; })
    .catch(() => null)
    .finally(() => { delete playlistLoading[pl.id]; });
  playlistLoading[pl.id] = p;
  return p;
}
async function loadXtreamFirstCategory(pl, opts) {
  const { base, api } = xtreamApi(pl);
  const cats = await window.abra.fetchJson(api + '&action=get_live_categories');
  if (!Array.isArray(cats) || !cats.length) throw new Error('no categories');
  const names = applyOrder(cats.map(c => c.category_name), order.groups[pl.id], g => g);
  const firstName = names.includes(liveState.group) ? liveState.group : names[0];
  const first = cats.find(c => c.category_name === firstName) || cats[0];
  const streams = await window.abra.fetchJson(
    api + '&action=get_live_streams&category_id=' + encodeURIComponent(first.category_id));
  const catName = {}; cats.forEach(c => catName[c.category_id] = c.category_name);
  const chans = applyOrder(mapXtreamStreams(pl, base, streams, catName),
    order.channels[pl.id], c => c.name + '|' + c.url);
  channelsCache[pl.id] = chans;
  playlistMeta[pl.id] = { complete: false, at: 0, cats, loadedGroups: new Set([first.category_name]) };
  refreshPlaylistInBackground(pl, opts.onFull);
  return chans;
}
async function loadXtreamCategory(pl, groupName) {
  const meta = playlistMeta[pl.id];
  if (!meta || meta.complete || meta.loadedGroups.has(groupName)) return channelsCache[pl.id] || [];
  const cat = (meta.cats || []).find(c => c.category_name === groupName);
  if (!cat) return channelsCache[pl.id] || [];
  const { base, api } = xtreamApi(pl);
  const streams = await window.abra.fetchJson(
    api + '&action=get_live_streams&category_id=' + encodeURIComponent(cat.category_id));
  const catName = {}; meta.cats.forEach(c => catName[c.category_id] = c.category_name);
  const seen = new Set((channelsCache[pl.id] || []).map(c => c.url));
  const extra = mapXtreamStreams(pl, base, streams, catName).filter(c => !seen.has(c.url));
  channelsCache[pl.id] = applyOrder([...(channelsCache[pl.id] || []), ...extra],
    order.channels[pl.id], c => c.name + '|' + c.url);
  meta.loadedGroups.add(groupName);
  return channelsCache[pl.id];
}
async function loadPlaylist(pl, opts = {}) {
  const meta = playlistMeta[pl.id];
  if (channelsCache[pl.id] && meta && meta.complete) {
    if (Date.now() - meta.at > PL_CACHE_TTL) refreshPlaylistInBackground(pl, opts.onFull);
    return channelsCache[pl.id];
  }
  const cached = await readPlaylistCache(pl);
  if (cached) {
    const chans = applyOrder(
      cached.rows.map(r => ({ name: r[0], group: r[1], logo: r[2], url: r[3] })),
      order.channels[pl.id], c => c.name + '|' + c.url);
    channelsCache[pl.id] = chans;
    playlistMeta[pl.id] = { complete: true, at: cached.at || 0 };
    if (Date.now() - (cached.at || 0) > PL_CACHE_TTL) refreshPlaylistInBackground(pl, opts.onFull);
    return chans;
  }
  if (opts.fast && pl.type !== 'm3u') {
    try { return await loadXtreamFirstCategory(pl, opts); } catch { /* full load below */ }
  }
  setStatus('جارٍ تحميل ' + pl.name + '…');
  try { return await fetchPlaylistFull(pl); } finally { setStatus(''); }
}
function parseM3U(text) {
  const out = []; let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('#EXTINF')) {
      const name = line.slice(line.indexOf(',') + 1).trim();
      const group = (line.match(/group-title="([^"]*)"/) || [])[1] || 'عام';
      const logo = (line.match(/tvg-logo="([^"]*)"/) || [])[1] || '';
      cur = { name, group, logo };
    } else if (cur && line.trim() && !line.startsWith('#')) { cur.url = line.trim(); out.push(cur); cur = null; }
  }
  return out;
}
async function allChannels() {
  const parts = await Promise.all(orderedPlaylists().map(async pl => {
    try { return (await loadPlaylist(pl)).map(c => ({ ...c, _pl: pl.name })); } catch { return []; }
  }));
  return parts.flat();
}

// ---------- Addons ----------
const addonBase = a => a.manifestUrl.replace(/\/manifest\.json.*$/, '');
function hasResource(a, res, type) {
  return (a.manifest.resources || []).some(r => typeof r === 'string' ? r === res : (r.name === res && (!r.types || r.types.includes(type))));
}
async function addonCatalog(a, cat, search) {
  let url = `${addonBase(a)}/catalog/${cat.type}/${cat.id}`;
  if (search) url += `/search=${encodeURIComponent(search)}`;
  url += '.json';
  const j = await window.abra.fetchJson(url);
  return (j.metas || []).map(m => ({ ...m, _addon: a.name, _addonId: a.id }));
}
async function addonMeta(a, type, id) {
  const j = await window.abra.fetchJson(`${addonBase(a)}/meta/${type}/${encodeURIComponent(id)}.json`);
  return j.meta;
}
async function addonStreams(a, type, id) {
  const j = await window.abra.fetchJson(`${addonBase(a)}/stream/${type}/${encodeURIComponent(id)}.json`);
  return (j.streams || []).map(s => ({ ...s, _addon: a.name }));
}
async function addonSubtitles(a, type, id) {
  const j = await window.abra.fetchJson(`${addonBase(a)}/subtitles/${type}/${encodeURIComponent(id)}.json`);
  return (j.subtitles || []).map(s => ({ ...s, _addon: a.name }));
}
function streamSize(s) {
  const v = s.behaviorHints && s.behaviorHints.videoSize;
  if (v) return fmtSize(v);
  const m = String((s.title || '') + ' ' + (s.description || '') + ' ' + (s.name || '')).match(/(\d+(?:\.\d+)?)\s*(GB|MB|GiB|MiB)/i);
  return m ? m[1] + ' ' + m[2].toUpperCase().replace('IB', 'B') : 'الحجم غير معروف';
}
function fmtSize(b) { return b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : Math.round(b / 1e6) + ' MB'; }

// ---------- الرئيسية: «تابع المشاهدة» واحد + كتالوج Cinemeta فقط تحته ----------
// Cinemeta كتالوج وبيانات فقط (catalog/meta، دون مصادر تشغيل ودون مفاتيح)؛
// المصادر تبقى من إضافات المستخدم التي يضيفها بنفسه. لا يُحفظ كإضافة مستخدم
// ولا يظهر إلا في الرئيسية تحت «تابع المشاهدة».
const CINEMETA = { id: 'cinemeta', name: 'Cinemeta', manifestUrl: 'https://v3-cinemeta.strem.io/manifest.json', enabled: true, manifest: null };
// صف واحد يجمع كل الأنواع وكل القوائم: أفلام ومسلسلات وقنوات/بث، الأحدث أولًا.
// لا صفوف منفصلة للأفلام أو المسلسلات. يُحفظ على الجهاز فقط (localStorage).
let continueWatching = store.get('continueWatching', []);
let lastPoster = '';
let pendingContinue = null;
function saveContinue() { store.set('continueWatching', continueWatching.slice(0, 30)); }
function recordContinue(url, title, work) {
  if (!title) return;
  const isWork = !!(work && work.type && work.id);
  if (!isWork && (!url || /^(blob:|file:)/i.test(url))) return;
  const key = isWork ? `work:${work.type}:${work.id}` : `ch:${url}`;
  const prev = continueWatching.find(x => x.key === key);
  const entry = {
    key, title, type: isWork ? work.type : 'channel', id: isWork ? work.id : '',
    url: url || (prev && prev.url) || '',
    poster: isWork ? (work.poster || lastPoster || (prev && prev.poster) || '') : ((prev && prev.poster) || ''),
    position: (prev && prev.position) || 0, duration: (prev && prev.duration) || 0, at: Date.now()
  };
  continueWatching = [entry, ...continueWatching.filter(x => x.key !== key)].slice(0, 30);
  saveContinue();
}
function fmtPos(s) {
  s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
function continueHtml() {
  if (!continueWatching.length)
    return '<p class="empty">لسّا ما فيه شيء هنا. أي فيلم أو مسلسل أو قناة من أي قائمة تشغّلها بتظهر هنا في صف واحد.</p>';
  const items = [...continueWatching].sort((a, b) => b.at - a.at).slice(0, 24);
  return `<div class="grid">${items.map(e => {
    const pct = e.duration > 0 && e.position > 0 ? Math.min(100, Math.round(e.position / e.duration * 100)) : 0;
    const kind = e.type === 'movie' ? 'فيلم' : e.type === 'series' ? 'مسلسل' : 'قناة / بث';
    const pos = e.position > 15 ? ` · توقفت عند ${fmtPos(e.position)}` : '';
    return `<div class="cont-card"><button class="cont-main" data-cont="${esc(e.key)}">
      ${e.poster ? `<img src="${esc(e.poster)}" loading="lazy">` : '<img>'}
      <div class="t">${esc(e.title)}</div><div class="s">${kind}${pos}</div>
      ${pct ? `<div class="cont-bar"><span style="width:${pct}%"></span></div>` : ''}</button>
      <button class="cont-del" data-cont-del="${esc(e.key)}" aria-label="حذف من تابع المشاهدة">✕</button></div>`;
  }).join('')}</div>`;
}
function bindContinue(root) {
  root.querySelectorAll('[data-cont]').forEach(b => b.onclick = () => {
    const e = continueWatching.find(x => x.key === b.dataset.cont); if (!e) return;
    if ((e.type === 'movie' || e.type === 'series') && e.url) play(e.url, e.title, {type:e.type,id:e.id,poster:e.poster});
    else if (e.type === 'movie' || e.type === 'series') showStreams(e.type, e.id, e.title);
    else if (e.url) play(e.url, e.title, null);
  });
  root.querySelectorAll('[data-cont-del]').forEach(b => b.onclick = () => {
    continueWatching = continueWatching.filter(x => x.key !== b.dataset.contDel);
    saveContinue(); viewHome();
  });
}
async function cinemetaRows(el) {
  el.innerHTML = '<p class="empty">جارٍ جلب كتالوج Cinemeta…</p>';
  try {
    if (!CINEMETA.manifest) CINEMETA.manifest = await window.abra.fetchJson(CINEMETA.manifestUrl);
    // الكتالوجات التي لا تتطلب مدخلًا إلزاميًا فقط (رائجة/مميزة أفلام ومسلسلات).
    const cats = (CINEMETA.manifest.catalogs || []).filter(c => !(c.extraRequired && c.extraRequired.length));
    let html = '';
    for (const cat of cats) {
      try {
        const metas = await addonCatalog(CINEMETA, cat);
        if (!metas.length) continue;
        const label = (cat.type === 'movie' ? 'أفلام' : 'مسلسلات') + ' — ' +
          (cat.name === 'Popular' ? 'رائجة' : cat.name === 'Featured' ? 'مميزة' : cat.name || cat.id);
        html += `<h3>${esc(label)} · Cinemeta</h3><div class="grid">${metas.slice(0, 24).map(cardHtml).join('')}</div>`;
      } catch {}
    }
    if (!document.body.contains(el)) return;
    el.innerHTML = html || '<p class="empty">ما وصل كتالوج Cinemeta الآن — حدّث الصفحة أو جرّب بعد شوي.</p>';
    bindCards(el);
  } catch (e) {
    if (document.body.contains(el))
      el.innerHTML = `<p class="empty">تعذّر جلب كتالوج Cinemeta (${esc(e.message)}). الصفحة https، فالمتصفح يمنع روابط http والمصادر التي لا تسمح بـ CORS.</p>`;
  }
}

// ---------- Shell: rail in TV order ----------
const VIEWS = {
  search: viewSearch, home: viewHome, live: () => viewLive(), sports: viewSports, epg: viewEpg,
  movies: () => viewCatalogType('movie', 'أفلام'), series: () => viewCatalogType('series', 'مسلسلات'),
  downloads: viewDownloads, files: viewFiles, reorder: viewReorder, addons: viewAddons,
  five: viewFive, more: viewMore
};
document.querySelectorAll('.nav').forEach(b => b.onclick = () => show(b.dataset.view));
function show(v) {
  view = v;
  document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  VIEWS[v]();
  const first = content.querySelector('.row,.card,button,input');
  if (first && v !== 'search') first.focus?.();
}
document.addEventListener('keydown', e => {
  if (!$('#playerWrap').classList.contains('hidden')) {
    if (e.key === 'Escape') $('#backBtn').click();
    return;
  }
  if (e.target.tagName === 'INPUT') { if (e.key === 'Escape') e.target.blur(); return; }
  const items = [...content.querySelectorAll('.row,.card,.chip,button')].filter(el => el.offsetParent);
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); (items[i + 1] || items[0])?.focus(); }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); (items[i - 1] || items[items.length - 1])?.focus(); }
  else if (e.key === 'Enter' && i >= 0) { e.preventDefault(); items[i].click(); }
  else if (e.key === '/') { e.preventDefault(); show('search'); }
});

function cardHtml(m) {
  return `<button class="card" data-type="${esc(m.type)}" data-id="${esc(m.id)}" data-addon="${esc(m._addonId)}">
    ${m.poster ? `<img src="${esc(m.poster)}" loading="lazy">` : '<img>'}
    <div class="t">${esc(m.name)}</div><div class="s">${esc(m.releaseInfo || m.year || '')} · من إضافة: ${esc(m._addon)}</div></button>`;
}
function bindCards(root) {
  root.querySelectorAll('.card').forEach(c => c.onclick = () => openWork(c.dataset.addon, c.dataset.type, c.dataset.id));
}
async function catalogRows(el, typeFilter) {
  for (const a of addons.filter(x => x.enabled)) {
    for (const cat of (a.manifest.catalogs || [])) {
      if (typeFilter && cat.type !== typeFilter) continue;
      try {
        const metas = await addonCatalog(a, cat);
        if (!metas.length || !document.body.contains(el)) continue;
        el.insertAdjacentHTML('beforeend', `<h3>${esc(cat.name || cat.id)} — ${esc(a.name)}</h3><div class="grid">${metas.slice(0, 24).map(cardHtml).join('')}</div>`);
        bindCards(el);
      } catch {}
    }
  }
}

function viewHome() {
  content.innerHTML = `<div class="hero"><div class="kicker">IPTV</div><h2>الرئيسية</h2>
    <p class="empty">نفس الشاشة: قوائمك وإضافاتك والترجمة الذكية على الجهاز دون حد يومي، وكل الصوتيات.</p>
    <div class="chips"><button class="chip" onclick="show('live')">البث التلفزيوني المباشر (${playlists.length} قائمة)</button>
    <button class="chip" onclick="show('addons')">إضافات المحتوى (${addons.filter(a => a.enabled).length} مفعّلة)</button>
    <button class="chip" onclick="show('five')">قنواتي الخمس</button></div></div>
    <h3>تابع المشاهدة</h3><div id="continueRow">${continueHtml()}</div>
    <div id="homeCats"></div>
    <p class="empty" style="margin-top:22px">حدود الويب صريحة: هذه صفحة https، فأي قائمة أو مصدر http يُمنع في المتصفح، وأي مصدر لا يسمح بـ CORS قد لا يشتغل هنا رغم أنه يشتغل في الشاشة. كتالوج Cinemeta أعلاه للعرض والبيانات فقط دون مصادر تشغيل — المصادر من إضافاتك التي تضيفها بنفسك.</p>`;
  bindContinue($('#continueRow'));
  cinemetaRows($('#homeCats'));
}
function viewSearch() {
  content.innerHTML = `<h2>بحث</h2><input id="searchBox" type="search" placeholder="ابحث عن قناة أو فيلم أو مسلسل…">
    <div id="searchBody"><p class="empty">البحث يشمل قنواتك وإضافاتك معًا.</p></div>`;
  const box = $('#searchBox'); box.focus();
  let timer;
  box.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => doSearch(box.value.trim()), 350); });
}
let searchSeq = 0;
async function doSearch(q) {
  const body = $('#searchBody'); if (!body || q.length < 2) return;
  const seq = ++searchSeq;
  const alive = () => seq === searchSeq && document.body.contains(body);
  body.innerHTML = '<p class="empty" id="searchWait">جارٍ البحث…</p><div id="searchChans"></div><div id="searchAddons"></div>';
  const ql = q.toLowerCase();
  // Channels and addons search in parallel and render as each lands: a slow
  // or hanging playlist must never block the whole search (that is what made
  // search look dead). Cached lists answer instantly.
  const chansP = allChannels().then(all => {
    if (!alive()) return;
    const chans = all.filter(c => c.name.toLowerCase().includes(ql)).slice(0, 40);
    const box = $('#searchChans');
    if (box && chans.length) {
      box.innerHTML = `<h3>قنوات</h3><div class="rows">${chans.map(c =>
        `<button class="row" data-url="${esc(c.url)}" data-name="${esc(c.name)}"><span>${esc(c.name)}</span><span class="meta">${esc(c.group)} · ${esc(c._pl)}</span></button>`).join('')}</div>`;
      bindChannelRows(box);
    }
  }).catch(() => {});
  const addonJobs = [];
  for (const a of addons.filter(x => x.enabled)) {
    for (const cat of (a.manifest.catalogs || [])) {
      const searchable = (cat.extra || []).some(x => x.name === 'search') || (cat.extraSupported || []).includes('search');
      if (!searchable) continue;
      addonJobs.push(addonCatalog(a, cat, q).then(metas => {
        if (!alive() || !metas.length) return;
        const box = $('#searchAddons'); if (!box) return;
        box.insertAdjacentHTML('beforeend', `<h3>${esc(cat.name || cat.id)} — من إضافة: ${esc(a.name)}</h3><div class="grid">${metas.slice(0, 24).map(cardHtml).join('')}</div>`);
        bindCards(box);
      }).catch(() => {}));
    }
  }
  await Promise.allSettled([chansP, ...addonJobs]);
  if (!alive()) return;
  const wait = $('#searchWait'); if (wait) wait.remove();
  if (!body.querySelector('.row,.card'))
    body.innerHTML = '<p class="empty">ما فيه نتائج في قوائمك وإضافاتك.</p>';
}
function bindChannelRows(root) {
  root.querySelectorAll('[data-url]').forEach(r => r.onclick = () => play(r.dataset.url, r.dataset.name, null));
}

// ---------- Live: categories left, channels middle, preview right ----------
async function viewLive(sportOnly) {
  const pls = orderedPlaylists();
  content.innerHTML = `<h2>${sportOnly ? 'الرياضة' : 'البث التلفزيوني المباشر'}</h2>
    <div class="chips"><button class="chip" id="addPl">+ إضافة قائمة</button>
    ${pls.map(p => `<button class="chip" data-pl="${p.id}">${esc(p.name)}</button>`).join('')}</div>
    <div id="liveBody"><p class="empty">${pls.length ? 'اختر قائمة.' : 'ما عندك قوائم بعد. أضف قائمتك بنفسك: Xtream (هوست واسم وكلمة مرور) أو رابط M3U أو ملف.'}</p></div>`;
  $('#addPl').onclick = addPlaylistModal;
  content.querySelectorAll('[data-pl]').forEach(b => b.onclick = () => openPlaylist(b.dataset.pl, sportOnly));
  if (pls.length) openPlaylist(liveState.plId && pls.some(p => p.id === liveState.plId) ? liveState.plId : pls[0].id, sportOnly);
}
async function openPlaylist(id, sportOnly) {
  const pl = playlists.find(p => p.id === id); if (!pl) return;
  liveState.plId = id;
  content.querySelectorAll('[data-pl]').forEach(b => b.classList.toggle('active', b.dataset.pl === id));
  const body = $('#liveBody'); if (!body) return;
  const stillHere = () => document.body.contains(body) && liveState.plId === id &&
    (view === 'live' || view === 'sports');
  let query = '';
  const renderLive = chansIn => {
    if (!stillHere()) return;
    let chans = chansIn;
    if (sportOnly) {
      const sport = chans.filter(c => /sport|رياض|bein|ssc|alkass|الكاس/i.test(c.group + ' ' + c.name));
      if (sport.length) chans = sport;
    }
    const meta = playlistMeta[pl.id] || {};
    // One pass for counts and per-group lists (was one full filter per group).
    const counts = new Map(), byGroup = new Map();
    for (const c of chans) {
      counts.set(c.group, (counts.get(c.group) || 0) + 1);
      if (!byGroup.has(c.group)) byGroup.set(c.group, []);
      byGroup.get(c.group).push(c);
    }
    let groups = (!meta.complete && meta.cats)
      ? meta.cats.map(c => c.category_name)
      : [...byGroup.keys()];
    if (sportOnly) groups = groups.filter(g => byGroup.has(g));
    groups = applyOrder(groups, order.groups[pl.id], g => g);
    const searchWasFocused = document.activeElement && document.activeElement.id === 'chanSearch';
    body.innerHTML = `<div class="live-cols">
      <div class="col"><h4>الأقسام</h4><div class="rows" id="groupRows">
        ${groups.map(g => `<button class="row" data-g="${esc(g)}"><span>${esc(g)}</span><span class="meta">${counts.has(g) ? counts.get(g) : ''}</span></button>`).join('')}
      </div></div>
      <div class="col"><h4>القنوات</h4><input id="chanSearch" type="search" placeholder="ابحث في القنوات…" style="margin-bottom:10px" value="${esc(query)}">
        <div class="rows" id="chanRows"></div></div>
      <div class="col preview" id="preview"><p class="empty">اختر قناة للمعاينة، واضغط تشغيل أو Enter.</p></div>
    </div>`;
    const rowHtml = c => `
        <button class="row" data-url="${esc(c.url)}" data-name="${esc(c.name)}" data-group="${esc(c.group)}" data-logo="${esc(c.logo || '')}">
          ${c.logo ? `<img class="logo" src="${esc(c.logo)}" loading="lazy" decoding="async" onerror="this.remove()">` : ''}
          <span style="flex:1">${esc(c.name)}</span><span class="meta">${esc(c.group)}</span></button>`;
    // Paged rendering: first 120 rows now, the rest on demand, so a group
    // with thousands of channels never blocks the page on first paint.
    const renderChans = list => {
      const box = $('#chanRows'); if (!box) return;
      let shown = 0;
      const bind = root => root.querySelectorAll('.row').forEach(r => {
        r.onclick = () => previewChannel(r.dataset);
        r.ondblclick = () => play(r.dataset.url, r.dataset.name, null);
        r.onkeydown = e => { if (e.key === 'Enter') play(r.dataset.url, r.dataset.name, null); };
      });
      const more = () => {
        const next = list.slice(shown, shown + 200);
        shown += next.length;
        const old = box.querySelector('#chanMore'); if (old) old.remove();
        box.insertAdjacentHTML('beforeend', next.map(rowHtml).join(''));
        bind(box);
        if (shown < list.length)
          box.insertAdjacentHTML('beforeend',
            `<button class="chip" id="chanMore" style="margin:10px auto">عرض المزيد (${list.length - shown} باقية)</button>`);
        const btn = box.querySelector('#chanMore');
        if (btn) btn.onclick = more;
      };
      box.innerHTML = list.length ? '' : '<p class="empty">ما فيه قنوات هنا.</p>';
      if (list.length) { shown = Math.min(120, list.length);
        box.innerHTML = list.slice(0, shown).map(rowHtml).join(''); bind(box);
        if (shown < list.length) {
          box.insertAdjacentHTML('beforeend',
            `<button class="chip" id="chanMore" style="margin:10px auto">عرض المزيد (${list.length - shown} باقية)</button>`);
          box.querySelector('#chanMore').onclick = more;
        } }
    };
    const renderGroup = async g => {
      liveState.group = g;
      body.querySelectorAll('[data-g]').forEach(x => x.classList.toggle('selected', x.dataset.g === g));
      const m = playlistMeta[pl.id] || {};
      if (!m.complete && m.loadedGroups && !m.loadedGroups.has(g)) {
        const box = $('#chanRows');
        if (box) box.innerHTML = '<p class="empty">جارٍ تحميل القسم…</p>';
        try { await loadXtreamCategory(pl, g); } catch {}
        if (stillHere() && liveState.group === g && !query) renderLive(channelsCache[pl.id] || chansIn);
        return;
      }
      renderChans(byGroup.get(g) || []);
    };
    body.querySelectorAll('[data-g]').forEach(b => b.onclick = () => { query = ''; const sb = $('#chanSearch'); if (sb) sb.value = ''; renderGroup(b.dataset.g); });
    let searchTimer;
    $('#chanSearch').addEventListener('input', e => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        query = e.target.value.trim().toLowerCase();
        if (query.length < 1) return renderGroup(liveState.group || groups[0]);
        const m = playlistMeta[pl.id] || {};
        if (!m.complete) {
          const box = $('#chanRows');
          if (box) box.innerHTML = '<p class="empty">جارٍ تحميل بقية القائمة للبحث…</p>';
          refreshPlaylistInBackground(pl, full => { if (stillHere()) renderLive(full); });
          return;
        }
        renderChans(chans.filter(c => c.name.toLowerCase().includes(query)));
      }, 180);
    });
    if (query) {
      const m = playlistMeta[pl.id] || {};
      if (m.complete) renderChans(chans.filter(c => c.name.toLowerCase().includes(query)));
      else renderGroup(groups.includes(liveState.group) ? liveState.group : groups[0]);
    } else if (groups.length) {
      renderGroup(groups.includes(liveState.group) ? liveState.group : groups[0]);
    }
    if (searchWasFocused) { const sb = $('#chanSearch'); if (sb) { sb.focus(); sb.setSelectionRange(sb.value.length, sb.value.length); } }
  };
  body.innerHTML = '<p class="empty">جارٍ التحميل…</p>';
  try {
    const chans = await loadPlaylist(pl, {
      fast: !sportOnly,
      onFull: full => { if (stillHere()) renderLive(full); }
    });
    renderLive(chans);
  } catch (e) { if (stillHere()) body.innerHTML = `<p class="empty">تعذّر تحميل القائمة: ${esc(e.message)}</p>`; }
}
function previewChannel(d) {
  liveState.channel = d;
  const p = $('#preview'); if (!p) return;
  p.innerHTML = `${d.logo ? `<img src="${esc(d.logo)}" onerror="this.remove()">` : ''}
    <div class="pname">${esc(d.name)}</div><p class="meta">${esc(d.group || '')}</p>
    <div class="chips" style="justify-content:center"><button class="chip active" id="pvPlay">تشغيل</button>
    <button class="chip" id="pvFive">حفظ في قنواتي الخمس</button></div>`;
  $('#pvPlay').onclick = () => play(d.url, d.name, null);
  $('#pvFive').onclick = () => saveToFive(d.name, d.url);
}
function addPlaylistModal() {
  modal(`<h2>إضافة قائمة</h2>
    <label>الاسم</label><input type="text" id="plName" placeholder="قائمتي">
    <label>النوع</label><div class="chips">
      <button class="chip active" data-t="xtream">Xtream</button><button class="chip" data-t="m3u">M3U</button></div>
    <div id="xtreamFields"><label>الهوست</label><input type="url" id="plHost" placeholder="http://host:port">
    <label>اسم المستخدم</label><input type="text" id="plUser"><label>كلمة المرور</label><input type="password" id="plPass"></div>
    <div id="m3uFields" class="hidden"><label>رابط M3U</label><input type="url" id="plUrl">
    <button id="plFile">أو اختر ملف M3U من الجهاز</button></div>
    <div style="display:flex;gap:10px;margin-top:16px"><button class="primary" id="plSave">حفظ</button>
    <button onclick="closeModal()">إلغاء</button></div>`);
  let type = 'xtream', fileText = null;
  document.querySelectorAll('[data-t]').forEach(b => b.onclick = () => {
    type = b.dataset.t;
    document.querySelectorAll('[data-t]').forEach(x => x.classList.toggle('active', x === b));
    $('#xtreamFields').classList.toggle('hidden', type !== 'xtream');
    $('#m3uFields').classList.toggle('hidden', type !== 'm3u');
  });
  $('#plFile').onclick = async () => { const f = await window.abra.pickFile([{ name: 'M3U', extensions: ['m3u', 'm3u8', 'txt'] }]); if (f) { fileText = f.text; $('#plName').value = $('#plName').value || f.name; setStatus('اخترت الملف: ' + f.name); } };
  $('#plSave').onclick = () => {
    const pl = { id: 'pl' + Date.now(), name: $('#plName').value.trim() || 'قائمة', type };
    if (type === 'xtream') { pl.host = $('#plHost').value.trim(); pl.user = $('#plUser').value.trim(); pl.pass = $('#plPass').value; }
    else { pl.url = $('#plUrl').value.trim(); if (fileText) pl.text = fileText; }
    playlists.push(pl); store.set('playlists', playlists); closeModal(); show('live');
  };
}
function viewSports() { viewLive(true); }
function viewEpg() {
  content.innerHTML = `<h2>دليل البرامج</h2>
    <p class="empty">دليل البرامج في نسخة المتصفح تعتمد على دليل قائمتك نفسها، ونسختك الحالية ما تقرأ ملف دليل منفصل بعد.
    قنواتك كلها في «البث التلفزيوني المباشر» بأقسامها ومعاينتها.</p>
    <button class="primary" onclick="show('live')">افتح البث التلفزيوني المباشر</button>`;
}
async function viewDownloads() {
  const saved = await window.abra.listTranslated().catch(() => []);
  content.innerHTML = `<h2>التنزيلات</h2>
    <p class="empty">ترجماتك الذكية المحفوظة على جهازك (${saved.length}) — تظهر أيضًا تحت «من الإضافات» ببطاقة «تمت ترجمتها عن طريق الترجمة الذكية».</p>
    <div class="rows">${saved.map(s => `<div class="row"><span>${esc(s.label || s.key)}</span><span class="meta">${new Date(s.at).toLocaleDateString('ar')}</span></div>`).join('') || '<p class="empty">ما فيه ترجمات محفوظة بعد.</p>'}</div>`;
}
function viewFiles() {
  content.innerHTML = `<h2>الملفات</h2>
    <p class="empty">شغّل ملفًا من جهازك — الصيغ والصوتيات بقدر ما يدعم متصفح آبل (MP4/HLS وAAC غالبًا؛ MKV وDTS وTrueHD غالبًا لا).</p>
    <div class="chips"><button class="chip active" id="pickMedia">اختر ملف فيديو أو صوت</button>
    <button class="chip" id="pickAudioList">استيراد ملف صوتيات (M3U)</button></div>
    <h3>صوتياتي المحفوظة (${savedAudios.length})</h3>
    <div class="rows">${savedAudios.map(a => `<button class="row" data-audio="${esc(a.id)}"><span>${esc(a.name)}</span><span class="meta">تشغيل</span></button>`).join('') || '<p class="empty">ما فيه صوتيات محفوظة بعد.</p>'}</div>`;
  $('#pickMedia').onclick = async () => {
    const f = await window.abra.pickMedia();
    if (f) play(f.path, f.name, null);
  };
  $('#pickAudioList').onclick = importAudioFile;
  content.querySelectorAll('[data-audio]').forEach(b => b.onclick = () => {
    const a = savedAudios.find(x => x.id === b.dataset.audio);
    if (a) play(a.url, a.name, null);
  });
}
async function importAudioFile() {
  const f = await window.abra.pickFile([{ name: 'Audio list', extensions: ['m3u', 'm3u8', 'txt'] }]);
  if (!f) return;
  const items = parseM3U(f.text);
  let added = 0;
  for (const it of items) {
    if (!savedAudios.some(a => a.url === it.url)) { savedAudios.push({ id: 'au' + Date.now() + added, name: it.name, url: it.url }); added++; }
  }
  store.set('savedAudios', savedAudios);
  setStatus(`حُفظت ${added} صوتية في «صوتياتي المحفوظة»`);
  if (view === 'files') viewFiles();
}

// ---------- Movies / Series / work / streams ----------
function viewCatalogType(type, title) {
  content.innerHTML = `<h2>${title}</h2><div id="catRows"></div>
    <p class="empty" id="catEmpty">جارٍ جلب كتالوجات إضافاتك…</p>`;
  catalogRows($('#catRows'), type).then(() => {
    const e = $('#catEmpty');
    if (e) e.textContent = $('#catRows').children.length ? '' :
      'ما فيه كتالوجات من إضافاتك لهذا القسم — أضف إضافاتك من «إضافات المحتوى».';
  });
}
async function openWork(addonId, type, id) {
  const a = addonId === 'cinemeta' ? CINEMETA
    : addons.find(x => x.id === addonId) || addons.find(x => x.enabled && hasResource(x, 'meta', type));
  content.innerHTML = '<p class="empty">جارٍ التحميل…</p>';
  try {
    const meta = a ? await addonMeta(a, type, id) : null;
    if (!meta) throw new Error('ما وصلت بيانات العمل');
    currentWork = { type, id, title: meta.name, poster: meta.poster || '' };
    lastPoster = meta.poster || '';
    let html = `<h2>${esc(meta.name)}</h2><p class="empty">${esc(meta.description || '')}</p>`;
    if (type === 'series' && meta.videos && meta.videos.length) {
      const seasons = [...new Set(meta.videos.map(v => v.season))].sort((x, y) => x - y);
      const first = seasons.find(s => s > 0) ?? seasons[0];
      html += `<div class="chips seasons">${seasons.map(s =>
        `<button class="chip${s === first ? ' active' : ''}" data-season="${s}">${s === 0 ? 'الحلقات الخاصة' : 'الموسم ' + s}</button>`).join('')}</div>
        <div class="rows" id="epRows"></div>`;
      content.innerHTML = html;
      const renderEps = s => {
        $('#epRows').innerHTML = meta.videos.filter(v => v.season === s)
          .sort((x, y) => x.episode - y.episode)
          .map(v => `<button class="row" data-ep="${esc(v.id)}"><span>الحلقة ${v.episode} — ${esc(v.title || v.name || '')}</span><span class="meta">${esc((v.released || '').slice(0, 10))}</span></button>`).join('');
        $('#epRows').querySelectorAll('[data-ep]').forEach(r => r.onclick = () => showStreams(type, r.dataset.ep, meta.name));
      };
      content.querySelectorAll('[data-season]').forEach(b => b.onclick = () => {
        content.querySelectorAll('[data-season]').forEach(x => x.classList.remove('active'));
        b.classList.add('active'); renderEps(+b.dataset.season);
      });
      renderEps(first);
    } else {
      html += `<button class="primary" id="movieStreams">المصادر</button><div class="rows" id="streamRows" style="margin-top:14px"></div>`;
      content.innerHTML = html;
      $('#movieStreams').onclick = () => showStreams(type, id, meta.name, $('#streamRows'));
    }
  } catch (e) { content.innerHTML = `<p class="empty">تعذّر فتح العمل: ${esc(e.message)}</p>`; }
}
async function showStreams(type, id, title, target) {
  const el = target || content;
  if (!target) el.innerHTML = `<h2>${esc(title)}</h2><p class="empty">جارٍ جلب المصادر…</p>`;
  else el.innerHTML = '<p class="empty">جارٍ جلب المصادر…</p>';
  let all = [];
  for (const a of addons.filter(x => x.enabled && hasResource(x, 'stream', type))) {
    try { all.push(...await addonStreams(a, type, id)); } catch {}
  }
  const playable = all.filter(s => s.url);
  const rows = playable.map((s, i) => `
    <button class="row" data-i="${i}"><span>${esc(s.name || s.title || 'مصدر')}<br><span class="meta">${esc((s.title || s.description || '').split('\n')[0])}</span></span>
    <span class="meta">${esc(streamSize(s))} · ${esc(s._addon)}</span></button>`).join('');
  const html = rows || '<p class="empty">ما فيه مصادر من إضافاتك لهذا العمل. كتالوج Cinemeta للعرض والبيانات فقط — أضف إضافات مصادر من «إضافات المحتوى».</p>';
  if (!target) el.innerHTML = `<h2>${esc(title)}</h2><div class="rows">${html}</div>`;
  else el.innerHTML = html;
  el.querySelectorAll('[data-i]').forEach(r => r.onclick = () => {
    const s = playable[+r.dataset.i];
    currentWork = { type, id, title };
    play(s.url, title, { type, id, poster: lastPoster });
  });
}
function viewAddons() {
  content.innerHTML = `<h2>إضافات المحتوى</h2>
    <button class="primary" id="addAddon">+ إضافة برابط manifest</button>
    <div class="rows" style="margin-top:16px">${addons.map(a => `
      <div class="row"><span>${esc(a.name)} <span class="meta">${esc(new URL(a.manifestUrl).host)}</span></span>
      <span><button data-toggle="${a.id}">${a.enabled ? 'تعطيل' : 'تفعيل'}</button>
      <button data-del="${a.id}">حذف</button></span></div>`).join('') ||
      '<p class="empty">ما عندك إضافات بعد. الصق رابط manifest الإضافة التي تختارها بنفسك — لا إضافات مدمجة.</p>'}</div>
    <div id="addonCats"></div>`;
  $('#addAddon').onclick = () => {
    modal(`<h2>إضافة محتوى</h2>
      <label>رابط manifest</label><input type="url" id="adUrl" placeholder="https://…/manifest.json">
      <div style="display:flex;gap:10px;margin-top:14px"><button class="primary" id="adSave">إضافة</button>
      <button onclick="closeModal()">إلغاء</button></div><p class="empty" id="adErr"></p>`);
    $('#adSave').onclick = async () => {
      try {
        const url = $('#adUrl').value.trim();
        const manifest = await window.abra.fetchJson(url);
        addons.push({ id: 'ad' + Date.now(), name: manifest.name || 'إضافة', manifestUrl: url, manifest, enabled: true });
        store.set('addons', addons); closeModal(); viewAddons();
      } catch (e) { $('#adErr').textContent = 'تعذّرت الإضافة: ' + e.message; }
    };
  };
  content.querySelectorAll('[data-toggle]').forEach(b => b.onclick = () => { const a = addons.find(x => x.id === b.dataset.toggle); a.enabled = !a.enabled; store.set('addons', addons); viewAddons(); });
  content.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { addons = addons.filter(x => x.id !== b.dataset.del); store.set('addons', addons); viewAddons(); });
  catalogRows($('#addonCats'));
}

// ---------- قنواتي الخمس ----------
function saveToFive(name, url) {
  const i = fiveSlots.findIndex(s => !s);
  if (i < 0) { setStatus('قنواتي الخمس ممتلئة — احذف وحدة أولًا من «قنواتي الخمس»'); return; }
  fiveSlots[i] = { name, url };
  store.set('fiveSlots', fiveSlots);
  setStatus(`حُفظت «${name}» في الخانة ${i + 1} من قنواتي الخمس`);
}
function viewFive() {
  content.innerHTML = `<h2>قنواتي الخمس</h2>
    <p class="empty">خمس خانات فارغة تملأها بنفسك برابط مباشر أو من قنواتك — لا روابط مدمجة. تشتغل رئيسية أو مصغّرة تعليق فوق قناة ثانية.</p>
    <div class="five-grid">${fiveSlots.map((s, i) => `
      <div class="slot"><div class="num">${i + 1}</div>
      ${s ? `<div class="pname" style="font-size:19px;font-weight:700;margin:8px 0">${esc(s.name)}</div>
        <div class="chips"><button class="chip active" data-five-play="${i}">تشغيل</button>
        <button class="chip" data-five-del="${i}">حذف</button></div>`
      : `<p class="empty">فارغة</p><div class="chips"><button class="chip" data-five-fill="${i}">املأها برابط</button></div>`}
      </div>`).join('')}</div>`;
  content.querySelectorAll('[data-five-play]').forEach(b => b.onclick = () => {
    const s = fiveSlots[+b.dataset.fivePlay]; if (s) play(s.url, s.name, null);
  });
  content.querySelectorAll('[data-five-del]').forEach(b => b.onclick = () => {
    fiveSlots[+b.dataset.fiveDel] = null; store.set('fiveSlots', fiveSlots); viewFive();
  });
  content.querySelectorAll('[data-five-fill]').forEach(b => b.onclick = () => {
    const i = +b.dataset.fiveFill;
    modal(`<h2>الخانة ${i + 1}</h2><label>الاسم</label><input id="fiveName">
      <label>رابط القناة المباشر</label><input id="fiveUrl" type="url">
      <div style="display:flex;gap:10px;margin-top:14px"><button class="primary" id="fiveSave">حفظ</button>
      <button onclick="closeModal()">إلغاء</button></div>`);
    $('#fiveSave').onclick = () => {
      fiveSlots[i] = { name: $('#fiveName').value.trim() || 'قناة ' + (i + 1), url: $('#fiveUrl').value.trim() };
      store.set('fiveSlots', fiveSlots); closeModal(); viewFive();
    };
  });
}

// ---------- ترتيب القوائم والقنوات (أعلى/أسفل/أعلى شيء/أسفل شيء، تحديد متعدد) ----------
function moveSelected(list, selectedIdx, mode) {
  const sel = [...selectedIdx].sort((a, b) => a - b);
  if (!sel.length) return list;
  const items = sel.map(i => list[i]);
  const rest = list.filter((_, i) => !selectedIdx.has(i));
  if (mode === 'top') return [...items, ...rest];
  if (mode === 'bottom') return [...rest, ...items];
  if (mode === 'up') {
    const at = Math.max(0, sel[0] - 1);
    return [...rest.slice(0, at), ...items, ...rest.slice(at)];
  }
  const at = Math.min(rest.length, sel[0] + 1);
  return [...rest.slice(0, at), ...items, ...rest.slice(at)];
}
async function viewReorder() {
  const pls = orderedPlaylists();
  content.innerHTML = `<h2>ترتيب القوائم والقنوات</h2>
    <p class="empty">حدّد واحدًا أو أكثر (Ctrl+نقر) ثم حرّكهم معًا: أعلى، أسفل، أعلى شيء، أسفل شيء. يُحفظ فورًا.</p>
    <div class="reorder-cols">
      <div class="col"><h4>القوائم</h4><div class="rows" id="roPlaylists"></div>
        <div class="chips" data-ro-btns="playlists"></div></div>
      <div class="col"><h4>الأقسام</h4><div class="rows" id="roGroups"></div>
        <div class="chips" data-ro-btns="groups"></div></div>
      <div class="col"><h4>القنوات</h4><div class="rows" id="roChannels"></div>
        <div class="chips" data-ro-btns="channels"></div></div>
    </div>`;
  const state = { plId: pls[0]?.id, group: null, sel: { playlists: new Set(), groups: new Set(), channels: new Set() } };
  const btns = key => ['up:أعلى', 'down:أسفل', 'top:أعلى شيء', 'bottom:أسفل شيء']
    .map(x => { const [m, l] = x.split(':'); return `<button class="chip" data-ro="${key}:${m}">${l}</button>`; }).join('');
  content.querySelectorAll('[data-ro-btns]').forEach(el => el.innerHTML = btns(el.dataset.roBtns));
  async function render() {
    const plsNow = orderedPlaylists();
    $('#roPlaylists').innerHTML = plsNow.map((p, i) =>
      `<button class="row${state.sel.playlists.has(i) ? ' selected' : ''}" data-ro-pl="${i}"><span class="check">${state.sel.playlists.has(i) ? '✓' : ''}</span><span style="flex:1">${esc(p.name)}</span></button>`).join('')
      || '<p class="empty">ما عندك قوائم بعد.</p>';
    $('#roPlaylists').querySelectorAll('[data-ro-pl]').forEach(r => r.onclick = e => {
      const i = +r.dataset.roPl;
      if (e.ctrlKey || e.metaKey) state.sel.playlists.has(i) ? state.sel.playlists.delete(i) : state.sel.playlists.add(i);
      else { state.plId = plsNow[i].id; state.sel.playlists = new Set([i]); state.group = null; }
      render();
    });
    const pl = playlists.find(p => p.id === state.plId);
    if (!pl) { $('#roGroups').innerHTML = ''; $('#roChannels').innerHTML = ''; return; }
    const chans = await loadPlaylist(pl).catch(() => []);
    let groups = applyOrder([...new Set(chans.map(c => c.group))], order.groups[pl.id], g => g);
    if (!state.group || !groups.includes(state.group)) state.group = groups[0];
    $('#roGroups').innerHTML = groups.map((g, i) =>
      `<button class="row${state.sel.groups.has(i) ? ' selected' : ''}" data-ro-g="${i}"><span class="check">${state.sel.groups.has(i) ? '✓' : ''}</span><span style="flex:1">${esc(g)}</span></button>`).join('');
    $('#roGroups').querySelectorAll('[data-ro-g]').forEach(r => r.onclick = e => {
      const i = +r.dataset.roG;
      if (e.ctrlKey || e.metaKey) state.sel.groups.has(i) ? state.sel.groups.delete(i) : state.sel.groups.add(i);
      else { state.group = groups[i]; state.sel.groups = new Set([i]); }
      render();
    });
    const groupChans = chans.filter(c => c.group === state.group);
    $('#roChannels').innerHTML = groupChans.slice(0, 400).map((c, i) =>
      `<button class="row${state.sel.channels.has(i) ? ' selected' : ''}" data-ro-c="${i}"><span class="check">${state.sel.channels.has(i) ? '✓' : ''}</span><span style="flex:1">${esc(c.name)}</span></button>`).join('');
    $('#roChannels').querySelectorAll('[data-ro-c]').forEach(r => r.onclick = e => {
      const i = +r.dataset.roC;
      if (e.ctrlKey || e.metaKey) state.sel.channels.has(i) ? state.sel.channels.delete(i) : state.sel.channels.add(i);
      else state.sel.channels = new Set([i]);
      render();
    });
    content.querySelectorAll('[data-ro]').forEach(b => b.onclick = async () => {
      const [key, mode] = b.dataset.ro.split(':');
      if (key === 'playlists') {
        order.playlists = moveSelected(plsNow.map(p => p.id), state.sel.playlists, mode);
      } else if (key === 'groups') {
        order.groups[pl.id] = moveSelected(groups, state.sel.groups, mode);
      } else {
        const all = chans.map(c => c.name + '|' + c.url);
        const groupKeys = groupChans.map(c => c.name + '|' + c.url);
        const moved = moveSelected(groupKeys, state.sel.channels, mode);
        let gi = 0;
        order.channels[pl.id] = all.map(k => groupKeys.includes(k) ? moved[gi++] : k);
        delete channelsCache[pl.id]; delete playlistMeta[pl.id];
      }
      store.set('order', order);
      state.sel[key] = new Set();
      render();
    });
  }
  render();
}

// ---------- المزيد / الإعدادات ----------
function viewMore() {
  content.innerHTML = `<h2>المزيد</h2><div class="rows">
    <div class="row"><span>الإصدار</span><span class="meta" id="setVer"></span></div>
    <button class="row" id="updateBtn2"><span>التحقق من التحديثات</span><span class="meta">من داخل التطبيق</span></button>
    <div class="row"><span>الصوتيات في المتصفح</span><span class="meta" id="ffmpegState">جارٍ الفحص…</span></div>
    <div class="row"><span>الترجمة الذكية على الجهاز</span><span class="meta" id="modelState">جارٍ الفحص…</span></div>
    <button class="row" onclick="show('live')"><span>القوائم والمصادر</span><span class="meta">${playlists.length} قائمة</span></button>
    <button class="row" onclick="show('addons')"><span>إضافات المحتوى</span><span class="meta">${addons.length} إضافة</span></button>
    <button class="row" onclick="show('reorder')"><span>ترتيب القوائم والقنوات</span><span class="meta">أعلى / أسفل / أعلى شيء / أسفل شيء</span></button>
    <button class="row" onclick="show('five')"><span>قنواتي الخمس</span><span class="meta">${fiveSlots.filter(Boolean).length} من 5</span></button>
    <div class="row"><span>صوتياتي المحفوظة</span><span class="meta">${savedAudios.length} صوتية</span></div>
    </div>
    <p class="empty">بياناتك (قوائمك وإضافاتك وترجماتك المحفوظة) تبقى على جهازك في المتصفح. للإضافة للشاشة الرئيسية: زر المشاركة في سفاري ← «إضافة إلى الشاشة الرئيسية».</p>`;
  window.abra.version().then(v => { const e = $('#setVer'); if (e) e.textContent = v; });
  window.abra.modelReady().then(r => { const e = $('#modelState'); if (e) e.textContent = r ? 'النموذج منزّل وجاهز — دون حد يومي' : 'ينزّل مرة واحدة عند أول ترجمة ذكية'; });
  window.abra.ffmpegAvailable().then(r => { const e = $('#ffmpegState'); if (e) e.textContent = r ? 'جاهز — AAC/AC3/DTS/TrueHD/FLAC/Opus وكل الصيغ' : 'بقدر ما يدعم سفاري: AAC/MP3 غالبًا، DTS/TrueHD لا'; });
  $('#updateBtn2').onclick = checkUpdate;
}

// ---------- Player + commentary capsule + subtitles ----------
const video = $('#video'), mini = $('#miniVideo'), overlay = $('#subOverlay');
let cues = [], lastArabic = '';
let currentUrl = null, ffmpegMode = false, silentTimer = null;
let commentary = null; // {name,url,offset}
const NEEDS_FFMPEG = /\.(mkv|avi|wmv|flv|ts|m2ts|mts|vob|ogv)(\?|$)/i;
function attachStream(el, url, isMini) {
  if (/\.m3u8(\?|$)/i.test(url) && window.Hls && Hls.isSupported()) {
    const h = new Hls({ maxBufferLength: 30 });
    if (isMini) miniHls = h; else hls = h;
    h.loadSource(url); h.attachMedia(el);
    return h;
  }
  el.src = /^[a-zA-Z]:\\/.test(url) ? 'file:///' + url.replace(/\\/g, '/') : url;
  return null;
}
function play(url, title, work) {
  currentWork = work ? { ...work, title } : null;
  currentUrl = url; ffmpegMode = false;
  stopCommentary(false);
  $('#playerWrap').classList.remove('hidden');
  $('#nowTitle').textContent = title || '';
  cues = []; lastArabic = ''; overlay.textContent = ''; $('#subProgress').textContent = '';
  if (hls) { hls.destroy(); hls = null; }
  clearTimeout(silentTimer);
  video.muted = false;
  if (NEEDS_FFMPEG.test(url)) { playViaFfmpeg(0); return; }
  const h = attachStream(video, url, false);
  if (h) h.on(Hls.Events.ERROR, (_e, d) => { if (d && d.fatal && !ffmpegMode) playViaFfmpeg(0); });
  video.play().catch(() => {});
  armSilentAudioCheck();
}
function armSilentAudioCheck() {
  clearTimeout(silentTimer);
  silentTimer = setTimeout(() => {
    if (ffmpegMode || commentary || video.paused || video.ended || video.muted) return;
    const decoded = video.webkitAudioDecodedByteCount;
    if (typeof decoded === 'number' && decoded === 0 && video.currentTime > 2) playViaFfmpeg(video.currentTime);
  }, 7000);
}
async function playViaFfmpeg(startSec) {
  if (!currentUrl) return;
  ffmpegMode = true;
  clearTimeout(silentTimer);
  if (hls) { hls.destroy(); hls = null; }
  setSubProgress('تشغيل بالصوتيات في المتصفح…');
  try {
    video.src = await window.abra.ffmpegStreamUrl(currentUrl, startSec || 0);
    await video.play().catch(() => {});
    setSubProgress('');
  } catch (e) { setSubProgress('تعذّر التشغيل في المتصفح: ' + e.message); }
}
video.addEventListener('error', () => { if (currentUrl && !ffmpegMode) playViaFfmpeg(video.currentTime || 0); }, true);
$('#audioBtn').onclick = () => { if (currentUrl && !ffmpegMode) playViaFfmpeg(video.currentTime || 0); };
$('#backBtn').onclick = () => {
  currentUrl = null; ffmpegMode = false; clearTimeout(silentTimer);
  stopCommentary(false);
  video.pause(); video.removeAttribute('src'); video.load();
  if (hls) { hls.destroy(); hls = null; }
  $('#playerWrap').classList.add('hidden'); $('#subsMenu').classList.add('hidden');
  show('home');
};
video.addEventListener('timeupdate', () => {
  if (!cues.length) return;
  const t = video.currentTime;
  const c = cues.find(x => t >= x.start && t <= x.end);
  if (c && c.ar) { lastArabic = c.ar; overlay.textContent = c.ar; }
  else if (c && !c.ar) overlay.textContent = lastArabic;
  else if (!cues.some(x => Math.abs(x.start - t) < 1.2)) { overlay.textContent = ''; lastArabic = ''; }
});

// Commentary: second channel/audio as top-right mini, main muted until cancelled.
function setCommUi(on) {
  ['#commPause', '#commDelay', '#commCancel'].forEach(s => $(s).classList.toggle('hidden', !on));
  document.querySelectorAll('.commShift').forEach(b => b.classList.toggle('hidden', !on));
  mini.classList.toggle('hidden', !on);
}
function startCommentary(name, url) {
  commentary = { name, url, offset: 0 };
  if (miniHls) { miniHls.destroy(); miniHls = null; }
  attachStream(mini, url, true);
  mini.muted = false;
  video.muted = true; // كتم نهائي للرئيسية لين يلغي التعليق بنفسه
  mini.play().catch(() => {});
  setCommUi(true);
  updateCommDelay();
  setSubProgress('التعليق: ' + name);
}
function stopCommentary(restore = true) {
  commentary = null;
  mini.pause(); mini.removeAttribute('src'); mini.load();
  if (miniHls) { miniHls.destroy(); miniHls = null; }
  setCommUi(false);
  if (restore) video.muted = false;
}
function updateCommDelay() {
  $('#commDelay').textContent = commentary ? (commentary.offset > 0 ? '+' : '') + commentary.offset.toFixed(0) + 'ث' : '';
}
$('#commCancel').onclick = () => { stopCommentary(true); setSubProgress(''); };
$('#commPause').onclick = () => {
  if (mini.paused) { mini.play().catch(() => {}); $('#commPause').textContent = 'إيقاف الصوت'; }
  else { mini.pause(); $('#commPause').textContent = 'تشغيل الصوت'; }
};
document.querySelectorAll('.commShift').forEach(b => b.onclick = () => {
  if (!commentary) return;
  const d = +b.dataset.commShift;
  commentary.offset += d;
  try { mini.currentTime = Math.max(0, mini.currentTime + d); } catch {}
  updateCommDelay();
});
$('#commentaryBtn').onclick = async () => {
  modal(`<h2>التعليق</h2>
    <div class="chips"><button class="chip active" data-ctab="saved">صوتياتي المحفوظة</button>
    <button class="chip" data-ctab="channel">من قناة</button>
    <button class="chip" data-ctab="five">قنواتي الخمس</button>
    <button class="chip" data-ctab="link">رابط مباشر</button></div>
    <div id="commBody"></div>`);
  const body = $('#commBody');
  const renderSaved = () => {
    body.innerHTML = `<div class="chips"><button class="chip" id="commImport">استيراد ملف صوتيات</button></div>
      <div class="rows">${savedAudios.map(a => `<button class="row" data-comm="${esc(a.id)}"><span>${esc(a.name)}</span><span class="meta">اختيار كتعليق</span></button>`).join('')
      || '<p class="empty">ما فيه صوتيات محفوظة — استورد ملفًا وكل صوتياته تُحفظ هنا.</p>'}</div>`;
    $('#commImport').onclick = async () => { await importAudioFile(); renderSaved(); };
    body.querySelectorAll('[data-comm]').forEach(r => r.onclick = () => {
      const a = savedAudios.find(x => x.id === r.dataset.comm);
      if (a) { closeModal(); startCommentary(a.name, a.url); }
    });
  };
  const renderChannel = async () => {
    body.innerHTML = '<input id="commSearch" type="search" placeholder="ابحث عن قناة التعليق…"><div class="rows" id="commChans" style="margin-top:10px"></div>';
    const chans = await allChannels();
    const draw = list => {
      $('#commChans').innerHTML = list.slice(0, 200).map((c, i) =>
        `<button class="row" data-ci="${i}"><span>${esc(c.name)}</span><span class="meta">اختيار كصوتية · ${esc(c._pl)}</span></button>`).join('');
      $('#commChans').querySelectorAll('[data-ci]').forEach(r => r.onclick = () => {
        const c = list[+r.dataset.ci]; closeModal(); startCommentary(c.name, c.url);
      });
    };
    draw(chans.slice(0, 200));
    $('#commSearch').addEventListener('input', e => {
      const q = e.target.value.trim().toLowerCase();
      draw(q ? chans.filter(c => c.name.toLowerCase().includes(q)) : chans.slice(0, 200));
    });
  };
  const renderFive = () => {
    body.innerHTML = `<div class="rows">${fiveSlots.map((s, i) => s
      ? `<button class="row" data-five-comm="${i}"><span>${i + 1} — ${esc(s.name)}</span><span class="meta">اختيار كتعليق</span></button>`
      : `<div class="row"><span>${i + 1} — فارغة</span></div>`).join('')}</div>`;
    body.querySelectorAll('[data-five-comm]').forEach(r => r.onclick = () => {
      const s = fiveSlots[+r.dataset.fiveComm]; if (s) { closeModal(); startCommentary(s.name, s.url); }
    });
  };
  const renderLink = () => {
    body.innerHTML = `<label>الاسم</label><input id="commName"><label>رابط الصوتية أو القناة</label><input id="commUrl" type="url">
      <div style="margin-top:14px"><button class="primary" id="commGo">تشغيل كتعليق</button></div>`;
    $('#commGo').onclick = () => {
      const url = $('#commUrl').value.trim(); if (!url) return;
      closeModal(); startCommentary($('#commName').value.trim() || 'تعليق', url);
    };
  };
  const tabs = { saved: renderSaved, channel: renderChannel, five: renderFive, link: renderLink };
  document.querySelectorAll('[data-ctab]').forEach(b => b.onclick = () => {
    document.querySelectorAll('[data-ctab]').forEach(x => x.classList.toggle('active', x === b));
    tabs[b.dataset.ctab]();
  });
  renderSaved();
};

$('#subsBtn').onclick = async () => {
  const menu = $('#subsMenu');
  if (!menu.classList.contains('hidden')) { menu.classList.add('hidden'); return; }
  menu.innerHTML = '<p class="empty">جارٍ جلب الترجمات…</p>'; menu.classList.remove('hidden');
  menu.innerHTML = `<h4>إنجليزي ← عربي</h4>
    <button class="row" id="embeddedEn"><span>إنجليزي ← عربي (مدمجة إن وجدت)</span></button>
    <button class="row" id="localEn" style="margin-top:6px"><span>ملف ترجمة إنجليزي من الجهاز ← عربي</span></button>
    <h4>من الإضافات</h4><div id="addonSubs">جارٍ الجلب…</div>`;
  $('#embeddedEn').onclick = embeddedEnglish;
  $('#localEn').onclick = async () => {
    const f = await window.abra.pickFile([{ name: 'Subtitles', extensions: ['srt', 'vtt'] }]);
    if (f) smartTranslate(parseSubs(f.text), 'local:' + f.name, f.name);
  };
  const box = $('#addonSubs');
  if (!currentWork) { box.innerHTML = '<p class="empty">ترجمات الإضافات تظهر عند التشغيل من الإضافات. للقنوات والقوائم استخدم «إنجليزي ← عربي» أو ملفًا من الجهاز.</p>'; return; }
  let subs = [];
  for (const a of addons.filter(x => x.enabled && hasResource(x, 'subtitles', currentWork.type))) {
    try { subs.push(...await addonSubtitles(a, currentWork.type, currentWork.id)); } catch {}
  }
  const saved = (await window.abra.listTranslated()).filter(s => s.key.startsWith(currentWork.type + ':' + currentWork.id));
  let rows = saved.map(s => `<button class="row" data-saved="${esc(s.key)}"><span>العربية — تمت ترجمتها عن طريق الترجمة الذكية</span><span class="meta">${esc(s.label || '')}</span></button>`).join('');
  rows += subs.map((s, i) => {
    const lang = (s.lang || '').toLowerCase();
    const en = lang.startsWith('en') || lang === 'eng';
    return `<button class="row" data-sub="${i}" style="${en ? '' : 'opacity:.45'}"><span>${esc(s.lang || '?')} — ${esc(s._addon)}</span>
      <span class="meta">${en ? 'اختيار للترجمة الذكية' : 'الإنجليزية فقط للترجمة الذكية'}</span></button>`;
  }).join('');
  box.innerHTML = rows || '<p class="empty">إضافاتك ما رجّعت ترجمات لهذا العمل، أو ما عندك إضافة ترجمات مفعّلة.</p>';
  box.querySelectorAll('[data-saved]').forEach(r => r.onclick = async () => {
    const srt = await window.abra.readTranslated(r.dataset.saved);
    if (srt) { cues = parseSubs(srt).map(c => ({ ...c, ar: c.text })); $('#subsMenu').classList.add('hidden'); setSubProgress('ترجمة محفوظة جاهزة'); }
  });
  box.querySelectorAll('[data-sub]').forEach(r => r.onclick = async () => {
    const s = subs[+r.dataset.sub];
    const lang = (s.lang || '').toLowerCase();
    if (!(lang.startsWith('en') || lang === 'eng')) return;
    setSubProgress('جارٍ قراءة ملف الترجمة الإنجليزي كاملًا…');
    try {
      const text = await window.abra.fetchText(s.url);
      smartTranslate(parseSubs(text), `${currentWork.type}:${currentWork.id}:${s.id || s.url}`, s._addon);
    } catch (e) { setSubProgress('تعذّرت قراءة ملف الترجمة: ' + e.message); }
  });
};
function embeddedEnglish() {
  const tracks = [...video.textTracks].filter(t => (t.language || '').startsWith('en'));
  if (!tracks.length || !tracks[0].cues || !tracks[0].cues.length) {
    setSubProgress('ما فيه ترجمة إنجليزية مدمجة يقدر المشغّل يقراها هنا — اختر إنجليزية من «من الإضافات».');
    return;
  }
  const list = [...tracks[0].cues].map(c => ({ start: c.startTime, end: c.endTime, text: c.text.replace(/<[^>]+>/g, '') }));
  smartTranslate(list, 'embedded:' + (currentWork ? currentWork.id : $('#nowTitle').textContent), 'مدمجة');
}
function parseSubs(text) {
  const out = [];
  const blocks = text.replace(/\r/g, '').split(/\n\n+/);
  for (const b of blocks) {
    const lines = b.split('\n').filter(Boolean);
    const ti = lines.findIndex(l => l.includes('-->'));
    if (ti < 0) continue;
    const [a, z] = lines[ti].split('-->').map(s => s.trim());
    const toSec = s => { const p = s.replace(',', '.').split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
    const txt = lines.slice(ti + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\{[^}]+\}/g, '').trim();
    if (txt) out.push({ start: toSec(a), end: toSec(z.split(' ')[0]), text: txt });
  }
  return out.sort((x, y) => x.start - y.start);
}
function cleanLine(t) {
  return t.replace(/\[[^\]]*\]/g, '').replace(/\([^)]*\)/g, '').replace(/♪/g, '')
    .replace(/^[A-Z][A-Z .'-]{1,30}:\s*/, '').trim();
}
function setSubProgress(t) { $('#subProgress').textContent = t; }
window.abra.onModelProgress(p => {
  if (p && p.status === 'progress' && p.total) setSubProgress(`جارٍ تنزيل نموذج الترجمة على الجهاز مرة واحدة… ${Math.round(p.loaded / p.total * 100)}%`);
});
let translating = false;
async function smartTranslate(list, key, label) {
  if (!list.length) { setSubProgress('ملف الترجمة فاضي أو صيغته غير مدعومة.'); return; }
  $('#subsMenu').classList.add('hidden');
  cues = list.map(c => ({ ...c, ar: '' })); lastArabic = '';
  const cache = store.get('transCache', {});
  let done = 0;
  cues.forEach(c => { const hit = cache[cleanLine(c.text)]; if (hit) { c.ar = hit; done++; } });
  setSubProgress(`الترجمة الذكية على الجهاز: ${Math.round(done / cues.length * 100)}%`);
  if (translating) return; translating = true;
  try {
    while (true) {
      const now = video.currentTime || 0;
      const pending = cues.filter(c => !c.ar)
        .sort((a, b) => Math.abs(a.start - now) - Math.abs(b.start - now)).slice(0, 24);
      if (!pending.length) break;
      const texts = pending.map(c => cleanLine(c.text) || c.text);
      const out = await window.abra.translateBatch(texts);
      pending.forEach((c, i) => { c.ar = out[i] || ''; if (c.ar) cache[texts[i]] = c.ar; });
      done = cues.filter(c => c.ar).length;
      setSubProgress(`الترجمة الذكية على الجهاز: ${Math.round(done / cues.length * 100)}%`);
      const keys = Object.keys(cache);
      if (keys.length > 30000) keys.slice(0, keys.length - 30000).forEach(k => delete cache[k]);
      store.set('transCache', cache);
    }
    setSubProgress('اكتملت الترجمة الذكية على الجهاز — دون حد يومي');
    const srt = cues.map((c, i) => `${i + 1}\n${fmtTime(c.start)} --> ${fmtTime(c.end)}\n${c.ar || c.text}\n`).join('\n');
    await window.abra.saveTranslated(key, label, srt);
  } catch (e) {
    setSubProgress('تعذّرت الترجمة على الجهاز: ' + e.message + ' — تأكد من النت لأول تنزيل للنموذج فقط.');
  } finally { translating = false; }
}
function fmtTime(s) {
  const h = String(Math.floor(s / 3600)).padStart(2, '0'), m = String(Math.floor(s % 3600 / 60)).padStart(2, '0'),
    sec = (s % 60).toFixed(3).padStart(6, '0').replace('.', ',');
  return `${h}:${m}:${sec}`;
}

// ---------- Update ----------
const MANIFEST = 'https://raw.githubusercontent.com/Ftygfff6/abra-updates/main/abra-owntv-pc-update.json';
async function checkUpdate() {
  setStatus('جارٍ التحقق من التحديثات…');
  try {
    const [m, v] = await Promise.all([window.abra.fetchJson(MANIFEST + '?t=' + Date.now()), window.abra.version()]);
    const newer = m.versionName && m.versionName !== v;
    setStatus(newer ? `فيه تحديث ${m.versionName}` : 'أنت على أحدث إصدار ' + v);
    if (newer) {
      modal(`<h2>تحديث ${esc(m.versionName)}</h2><p class="empty">${esc(m.notes || '')}</p>
        <div style="display:flex;gap:10px"><button class="primary" id="doUpdate">تحديث الآن</button>
        <button onclick="closeModal()">لاحقًا</button></div>`);
      $('#doUpdate').onclick = async () => {
        setStatus('جارٍ تنزيل التحديث…');
        try { await window.abra.downloadAndRun(m.downloadUrl || m.apkUrl); setStatus('بدأ مثبّت التحديث'); }
        catch (e) { setStatus('تعذّر التحديث: ' + e.message); }
        closeModal();
      };
    }
  } catch (e) { setStatus('تعذّر التحقق من التحديثات'); }
}

window.abra.version().then(v => $('#ver').textContent = 'الإصدار ' + v);
show('home');

/* ---------- Web/iOS adaptations ---------- */
// Safari/iPad: native HLS first (hls.js MSE is not available on iPhone).
attachStream = function (el, url, isMini) {
  const nativeHls = el.canPlayType('application/vnd.apple.mpegurl');
  if (/\.m3u8(\?|$)/i.test(url) && !nativeHls && window.Hls && Hls.isSupported()) {
    const h = new Hls({ maxBufferLength: 30 });
    if (isMini) miniHls = h; else hls = h;
    h.loadSource(window.abra.proxyUrl ? window.abra.proxyUrl(url) : url); h.attachMedia(el);
    return h;
  }
  el.src = window.abra.proxyUrl ? window.abra.proxyUrl(url) : url;
  return null;
};
// No FFmpeg in a browser: say so plainly instead of looping.
playViaFfmpeg = async function () {
  ffmpegMode = true; clearTimeout(silentTimer);
  setSubProgress('هذه الصيغة أو الصوتية ما يدعمها متصفح آبل هنا (مثل MKV أو DTS/TrueHD) — جرّب مصدرًا MP4/HLS بصوت AAC.');
};
checkUpdate = async function () {
  setStatus('جارٍ تحديث النسخة…');
  if ('serviceWorker' in navigator) {
    const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
    if (reg) await reg.update().catch(() => {});
  }
  location.reload();
};

// تأخير صوت القناة نفسها (+٥ مقترح إذا المعلّق متقدم على الصورة)، يُحفظ لكل قناة.
// In Safari this needs WebAudio, which only works when the stream allows CORS;
// we check first so a non-CORS stream is never silenced.
let ownDelaySec = 0, audioCtx = null, delayNode = null, mediaSrc = null;
function ownDelayKey() { return 'ownDelay:' + ($('#nowTitle').textContent || currentUrl || ''); }
function showOwnDelay() {
  const on = ownDelaySec > 0;
  ['#ownDelay', '#ownDelayMinus', '#ownDelayPlus', '#ownDelayReset']
    .forEach(s => $(s).classList.toggle('hidden', !on));
  $('#ownDelay').textContent = on ? 'تأخير الصوت ' + ownDelaySec.toFixed(1) + 'ث' : '';
}
async function setOwnDelay(sec) {
  sec = Math.max(0, Math.min(15, sec));
  if (!currentUrl) return;
  if (sec > 0 && !mediaSrc) {
    setSubProgress('جارٍ فحص سماح المصدر بتأخير الصوت…');
    let corsOk = false;
    try { const r = await fetch(currentUrl, { mode: 'cors', cache: 'no-store' }); corsOk = r.ok || r.type === 'cors'; } catch {}
    if (!corsOk) {
      setSubProgress('هذا المصدر ما يسمح بتأخير صوت القناة في سفاري (CORS) — الصوت بقى كما هو دون كتم.');
      return;
    }
    try {
      const pos = video.currentTime || 0, wasPaused = video.paused;
      video.crossOrigin = 'anonymous';
      if (hls) { hls.destroy(); hls = null; }
      attachStream(video, currentUrl, false);
      video.addEventListener('loadedmetadata', () => { try { video.currentTime = pos; } catch {} }, { once: true });
      audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      mediaSrc = audioCtx.createMediaElementSource(video);
      delayNode = audioCtx.createDelay(15);
      mediaSrc.connect(delayNode); delayNode.connect(audioCtx.destination);
      if (!wasPaused) video.play().catch(() => {});
    } catch (e) {
      setSubProgress('تعذّر تأخير الصوت في سفاري: ' + e.message);
      return;
    }
  }
  ownDelaySec = sec;
  if (delayNode) delayNode.delayTime.value = sec;
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  store.set(ownDelayKey(), sec);
  showOwnDelay();
  setSubProgress(sec > 0
    ? 'صوت القناة متأخر ' + sec.toFixed(1) + ' ثانية عن الصورة — أول ' + sec.toFixed(0) + ' ثوانٍ سكوت ثم يتواصل مطابقًا، وانحفظ لهذه القناة.'
    : 'صُفّر تأخير صوت القناة.');
}
$('#audioBtn').onclick = () => setOwnDelay(5);
$('#ownDelayMinus').onclick = () => setOwnDelay(ownDelaySec - 0.5);
$('#ownDelayPlus').onclick = () => setOwnDelay(ownDelaySec + 0.5);
$('#ownDelayReset').onclick = () => setOwnDelay(0);
const _origPlay = play;
play = function (url, title, work) {
  pendingContinue = { url, title, work };
  _origPlay(url, title, work);
  // استئناف من موضع التوقف المحفوظ لنفس العمل (أفلام/مسلسلات) إن وُجد.
  if (work && work.type && work.id) {
    const e = continueWatching.find(x => x.key === `work:${work.type}:${work.id}`);
    if (e && e.position > 15 && !(e.duration > 0 && e.position > e.duration - 30)) {
      video.addEventListener('loadedmetadata', () => {
        if (currentUrl === url && video.currentTime < 5) { try { video.currentTime = e.position; } catch {} }
      }, { once: true });
    }
  }
  ownDelaySec = 0; if (delayNode) delayNode.delayTime.value = 0;
  const saved = store.get('ownDelay:' + (title || url || ''), 0);
  showOwnDelay();
  if (saved > 0) setTimeout(() => { if (currentUrl === url) setOwnDelay(saved); }, 800);
};

// «تابع المشاهدة»: يُسجَّل عند بدء التشغيل الفعلي، ويُحفظ موضع التوقف دوريًا،
// ويُحذف العمل عند انتهائه. صف واحد لكل الأنواع والقوائم.
video.addEventListener('playing', () => {
  if (pendingContinue && pendingContinue.url === currentUrl)
    recordContinue(pendingContinue.url, pendingContinue.title, pendingContinue.work);
});
let lastPosSave = 0;
video.addEventListener('timeupdate', () => {
  const now = Date.now();
  if (now - lastPosSave < 5000 || !currentUrl) return;
  lastPosSave = now;
  const e = continueWatching.find(x => currentWork
    ? x.key === `work:${currentWork.type}:${currentWork.id}` : x.url === currentUrl);
  if (!e) return;
  e.position = video.currentTime || 0;
  if (video.duration && isFinite(video.duration)) e.duration = video.duration;
  e.at = now;
  saveContinue();
});
video.addEventListener('ended', () => {
  if (!currentWork) return;
  continueWatching = continueWatching.filter(x => x.key !== `work:${currentWork.type}:${currentWork.id}`);
  saveContinue();
});
