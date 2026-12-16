/* الأسطول الأسود — نسخة آيفون ويب/PWA (بيانات محلية على الجهاز) */
(function () {
  'use strict';
  var C = window.BFCore;
  var STORE_KEY = 'blackfleet_v1';
  var SESSION_KEY = 'blackfleet_session';

  var store = load();
  var session = null;
  try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { session = null; }
  var view = 'dashboard';
  var scanStream = null, scanTimer = null, lastScanAt = 0;

  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) { var s = JSON.parse(raw); if (s && s.version === 1) return s; }
    } catch (e) {}
    return C.emptyStore();
  }
  function save() { localStorage.setItem(STORE_KEY, JSON.stringify(store)); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function $(id) { return document.getElementById(id); }
  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.style.display = 'block';
    clearTimeout(t._h); t._h = setTimeout(function () { t.style.display = 'none'; }, 3200);
  }
  function fmtTime(ms) {
    if (!ms) return '—';
    return new Date(ms).toLocaleTimeString('ar', { hour: '2-digit', minute: '2-digit' });
  }
  function fmtDateTime(ms) {
    return new Date(ms).toLocaleString('ar', { dateStyle: 'medium', timeStyle: 'short' });
  }

  async function hashPass(pass, salt) {
    var data = new TextEncoder().encode(salt + ':' + pass);
    var buf = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(buf)).map(function (b) {
      return b.toString(16).padStart(2, '0');
    }).join('');
  }
  async function makeCred(pass) {
    var salt = C.randomToken(16);
    return { salt: salt, passHash: await hashPass(pass, salt) };
  }
  async function checkCred(cred, pass) {
    return cred && (await hashPass(pass, cred.salt)) === cred.passHash;
  }

  function setSession(s) {
    session = s;
    if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(SESSION_KEY);
  }

  /* ---------- التنقل ---------- */
  var ADMIN_TABS = [
    ['dashboard', '🏠', 'الرئيسية'],
    ['scan', '📷', 'مسح QR'],
    ['organizers', '👥', 'المنظمون'],
    ['reports', '📊', 'التقارير'],
    ['surveys', '📝', 'الاستبيان'],
    ['settings', '⚙️', 'الإعدادات']
  ];

  function render() {
    stopScan();
    var tabs = $('tabs'), logout = $('logoutBtn');
    if (!store.admin) { tabs.classList.add('hidden'); logout.classList.add('hidden'); return renderSetup(); }
    if (!session) { tabs.classList.add('hidden'); logout.classList.add('hidden'); return renderLogin(); }
    logout.classList.remove('hidden');
    $('headerSub').textContent = session.role === 'admin'
      ? 'الأدمن: ' + session.name : 'موظف الاستبيان: ' + session.name;
    if (session.role === 'employee') {
      tabs.classList.add('hidden');
      return renderSurveyForm();
    }
    tabs.classList.remove('hidden');
    tabs.innerHTML = ADMIN_TABS.map(function (t) {
      return '<button data-view="' + t[0] + '" class="' + (view === t[0] ? 'active' : '') +
        '"><span class="ic">' + t[1] + '</span>' + t[2] + '</button>';
    }).join('');
    Array.prototype.forEach.call(tabs.querySelectorAll('button'), function (b) {
      b.onclick = function () { view = b.dataset.view; render(); };
    });
    ({ dashboard: renderDashboard, scan: renderScan, organizers: renderOrganizers,
       reports: renderReports, surveys: renderSurveysAdmin, settings: renderSettings }[view] || renderDashboard)();
  }
  $('logoutBtn').onclick = function () { setSession(null); view = 'dashboard'; render(); };

  /* ---------- أول تشغيل / دخول ---------- */
  function renderSetup() {
    $('app').innerHTML =
      '<div class="card"><h2>إنشاء حساب الأدمن</h2>' +
      '<p class="hint">أول تشغيل على هذا الجهاز. أنشئ حساب الأدمن الذي يدير المنظمين والحضور والاستبيانات. البيانات تُحفظ على هذا الجهاز فقط.</p>' +
      '<label>اسم الأدمن</label><input id="suName" autocomplete="name">' +
      '<label>اسم المستخدم</label><input id="suUser" autocomplete="username" dir="ltr" style="text-align:left">' +
      '<label>كلمة المرور</label><input id="suPass" type="password" autocomplete="new-password">' +
      '<label>تأكيد كلمة المرور</label><input id="suPass2" type="password" autocomplete="new-password">' +
      '<div style="height:14px"></div><button class="btn-gold" id="suBtn">إنشاء الحساب والبدء</button></div>';
    $('suBtn').onclick = async function () {
      var name = $('suName').value.trim(), user = $('suUser').value.trim();
      var p1 = $('suPass').value, p2 = $('suPass2').value;
      if (!name || !user) return toast('عبّئ الاسم واسم المستخدم');
      if (p1.length < 6) return toast('كلمة المرور ٦ أحرف على الأقل');
      if (p1 !== p2) return toast('كلمتا المرور غير متطابقتين');
      var cred = await makeCred(p1);
      store.admin = { name: name, user: user, salt: cred.salt, passHash: cred.passHash };
      save();
      setSession({ role: 'admin', name: name, user: user });
      toast('تم إنشاء حساب الأدمن ✅');
      render();
    };
  }

  function renderLogin() {
    $('app').innerHTML =
      '<div class="card"><h2>تسجيل الدخول</h2>' +
      '<label>اسم المستخدم</label><input id="liUser" autocomplete="username" dir="ltr" style="text-align:left">' +
      '<label>كلمة المرور</label><input id="liPass" type="password" autocomplete="current-password">' +
      '<div style="height:14px"></div><button class="btn-gold" id="liBtn">دخول</button>' +
      '<p class="hint">الأدمن يدير كل شيء. موظف الاستبيان يفتح له استبيان الضيوف فقط.</p></div>';
    $('liBtn').onclick = async function () {
      var user = $('liUser').value.trim(), pass = $('liPass').value;
      if (store.admin && user === store.admin.user && await checkCred(store.admin, pass)) {
        setSession({ role: 'admin', name: store.admin.name, user: user });
        view = 'dashboard'; return render();
      }
      var emp = store.employees.find(function (e) { return e.user === user && e.active; });
      if (emp && await checkCred(emp, pass)) {
        setSession({ role: 'employee', name: emp.name, user: user, employeeId: emp.id });
        return render();
      }
      toast('اسم المستخدم أو كلمة المرور غير صحيحة');
    };
  }

  /* ---------- لوحة الأدمن ---------- */
  function todayRecords() {
    var dk = C.dateKey();
    return store.attendance.filter(function (r) { return r.date === dk; });
  }
  function orgById(id) { return store.organizers.find(function (o) { return o.id === id; }); }
  function statusBadge(rec) {
    if (!rec || !rec.checkIn) return '<span class="badge">لم يحضر</span>';
    if (!rec.checkOut) return '<span class="badge in">حاضر الآن</span>';
    return '<span class="badge out">انصرف · ' + C.formatHours(C.hoursBetween(rec.checkIn, rec.checkOut)) + '</span>';
  }

  function renderDashboard() {
    var recs = todayRecords();
    var present = recs.filter(function (r) { return r.checkIn && !r.checkOut; }).length;
    var done = recs.filter(function (r) { return r.checkOut; }).length;
    var totalHours = recs.reduce(function (s, r) { return s + C.hoursBetween(r.checkIn, r.checkOut); }, 0);
    var rows = store.organizers.filter(function (o) { return o.active; }).map(function (o) {
      var rec = recs.find(function (r) { return r.organizerId === o.id; });
      return '<div class="list-item"><div class="grow"><div class="name">' + esc(o.name) + '</div>' +
        '<div class="meta">دخول ' + fmtTime(rec && rec.checkIn) + ' · خروج ' + fmtTime(rec && rec.checkOut) + '</div></div>' +
        statusBadge(rec) + '</div>';
    }).join('');
    $('app').innerHTML =
      '<div class="stats">' +
      '<div class="stat"><b>' + present + '</b><span>حاضر الآن</span></div>' +
      '<div class="stat"><b>' + done + '</b><span>أنهى دوامه</span></div>' +
      '<div class="stat"><b>' + C.formatHours(totalHours) + '</b><span>ساعات اليوم</span></div></div>' +
      '<button class="btn-gold" id="goScan">📷 مسح QR منظم</button><div style="height:14px"></div>' +
      '<div class="card"><h2>حضور اليوم — ' + C.dateKey() + '</h2>' +
      (rows || '<div class="empty">لا يوجد منظمون بعد — أضفهم من تبويب المنظمين</div>') + '</div>' +
      '<div class="card"><h2>الاستبيانات</h2><div class="meta" style="color:var(--muted)">' +
      'إجابات الضيوف المسجلة: <b style="color:var(--gold)">' + store.surveys.length + '</b></div></div>';
    $('goScan').onclick = function () { view = 'scan'; render(); };
  }

  /* ---------- المسح ---------- */
  function renderScan() {
    $('app').innerHTML =
      '<div class="card"><h2>مسح QR المنظم</h2>' +
      '<p class="hint">وجّه الكاميرا إلى رمز المنظم الخاص. أول مسح في اليوم دخول، وثاني مسح خروج.</p>' +
      '<div class="scan-frame"><video id="scanVideo" playsinline muted></video></div>' +
      '<div style="height:12px"></div>' +
      '<button class="btn-gold" id="startCam">تشغيل الكاميرا</button>' +
      '<label>أو أدخل رمز المنظم يدويًا</label>' +
      '<div class="row"><input id="manualCode" placeholder="رمز المنظم" style="flex:2">' +
      '<button class="btn-dark" id="manualBtn">تسجيل</button></div></div>';
    $('startCam').onclick = startScan;
    $('manualBtn').onclick = function () {
      var code = $('manualCode').value.trim();
      var org = store.organizers.find(function (o) { return o.code === code; });
      if (!org) return toast('رمز غير معروف');
      confirmScan(org);
    };
  }

  async function startScan() {
    var video = $('scanVideo');
    try {
      scanStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' }, audio: false
      });
    } catch (e) {
      return toast('تعذّر فتح الكاميرا — اسمح بالكاميرا من إعدادات Safari أو استخدم الرمز اليدوي');
    }
    video.srcObject = scanStream;
    await video.play();
    var canvas = document.createElement('canvas');
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    scanTimer = setInterval(function () {
      if (!video.videoWidth) return;
      canvas.width = video.videoWidth; canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0);
      var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      var code = window.jsQR && jsQR(img.data, img.width, img.height);
      if (code && code.data && Date.now() - lastScanAt > 2500) {
        lastScanAt = Date.now();
        handleQrText(code.data);
      }
    }, 250);
  }
  function stopScan() {
    if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
    if (scanStream) { scanStream.getTracks().forEach(function (t) { t.stop(); }); scanStream = null; }
  }

  function handleQrText(text) {
    var parsed = C.parseQr(text);
    if (!parsed) return toast('هذا الرمز ليس رمز منظم في الأسطول الأسود');
    var org = store.organizers.find(function (o) {
      return o.id === parsed.organizerId && o.qrToken === parsed.qrToken;
    });
    if (!org) return toast('رمز غير معروف أو تم تجديده');
    confirmScan(org);
  }

  function confirmScan(org) {
    var dk = C.dateKey();
    var rec = store.attendance.find(function (r) { return r.organizerId === org.id && r.date === dk; });
    var decision = C.scanDecision(org, rec, Date.now());
    if (decision.action === 'error') return toast(decision.message + ' — ' + org.name);
    stopScan();
    openSheet(
      '<h2>' + decision.message + '</h2>' +
      '<p style="font-size:18px"><b>' + esc(org.name) + '</b></p>' +
      '<p class="hint">الوقت الآن: ' + fmtTime(Date.now()) +
      (decision.action === 'checkout' && rec
        ? '<br>دخل الساعة ' + fmtTime(rec.checkIn) + ' · ساعات الدوام: ' +
          C.formatHours(C.hoursBetween(rec.checkIn, Date.now())) : '') + '</p>' +
      '<button class="btn-gold" id="confirmScanBtn">تأكيد ' + decision.message + '</button>' +
      '<div style="height:8px"></div><button class="btn-dark" style="width:100%" id="cancelScanBtn">إلغاء</button>');
    $('cancelScanBtn').onclick = function () {
      closeSheet();
      if (view === 'scan') { renderScan(); startScan(); }
    };
    $('confirmScanBtn').onclick = function () {
      var now = Date.now();
      if (decision.action === 'checkin') {
        store.attendance.push({ id: C.uid(), organizerId: org.id, date: dk, checkIn: now, checkOut: null });
        toast('✅ دخول ' + org.name + ' — ' + fmtTime(now));
      } else {
        rec.checkOut = now;
        toast('✅ خروج ' + org.name + ' · دوام ' + C.formatHours(C.hoursBetween(rec.checkIn, now)));
      }
      save(); closeSheet();
      if (view === 'scan') { renderScan(); startScan(); } else render();
    };
  }

  /* ---------- المنظمون ---------- */
  function renderOrganizers() {
    var rows = store.organizers.map(function (o) {
      return '<div class="list-item"><div class="grow"><div class="name">' + esc(o.name) + '</div>' +
        '<div class="meta">الرمز اليدوي: ' + esc(o.code) + (o.active ? '' : ' · موقوف') + '</div></div>' +
        '<button class="btn-dark btn-small" data-qr="' + o.id + '">QR</button>' +
        '<button class="btn-dark btn-small" data-edit="' + o.id + '">تعديل</button></div>';
    }).join('');
    $('app').innerHTML =
      '<div class="card"><h2>المنظمون</h2>' +
      (rows || '<div class="empty">لا يوجد منظمون بعد</div>') +
      '<div style="height:10px"></div><button class="btn-gold" id="addOrg">+ إضافة منظم</button></div>';
    $('addOrg').onclick = function () { orgForm(null); };
    Array.prototype.forEach.call(document.querySelectorAll('[data-qr]'), function (b) {
      b.onclick = function () { showQr(orgById(b.dataset.qr)); };
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-edit]'), function (b) {
      b.onclick = function () { orgForm(orgById(b.dataset.edit)); };
    });
  }

  function orgForm(org) {
    openSheet('<h2>' + (org ? 'تعديل منظم' : 'إضافة منظم') + '</h2>' +
      '<label>اسم المنظم</label><input id="orgName" value="' + esc(org ? org.name : '') + '">' +
      (org ? '<label>الحالة</label><select id="orgActive">' +
        '<option value="1"' + (org.active ? ' selected' : '') + '>مفعّل</option>' +
        '<option value="0"' + (!org.active ? ' selected' : '') + '>موقوف</option></select>' : '') +
      '<div style="height:14px"></div><button class="btn-gold" id="orgSave">حفظ</button>' +
      (org ? '<div style="height:8px"></div><button class="btn-dark" style="width:100%" id="orgRenew">تجديد QR (يلغي القديم)</button>' : ''));
    $('orgSave').onclick = function () {
      var name = $('orgName').value.trim();
      if (!name) return toast('اكتب اسم المنظم');
      if (org) { org.name = name; org.active = $('orgActive').value === '1'; }
      else {
        org = { id: C.uid(), name: name, active: true,
                code: C.randomToken(6).toUpperCase(), qrToken: C.randomToken(24) };
        store.organizers.push(org);
      }
      save(); closeSheet(); renderOrganizers();
      if (!org._shown) showQr(org);
    };
    if (org) $('orgRenew').onclick = function () {
      org.qrToken = C.randomToken(24); org.code = C.randomToken(6).toUpperCase();
      save(); closeSheet(); toast('تم تجديد QR وإلغاء القديم'); showQr(org);
    };
  }

  function qrSvg(text) {
    if (!window.qrcode) return '<p>تعذّر توليد QR — تحقق من الاتصال أول مرة</p>';
    var qr = qrcode(0, 'M'); qr.addData(text); qr.make();
    return qr.createSvgTag({ cellSize: 6, margin: 8, scalable: true });
  }
  function showQr(org) {
    if (!org) return;
    var svg = qrSvg(C.qrPayload(org));
    openSheet('<h2>بطاقة المنظم</h2>' +
      '<div class="qr-box">' + svg +
      '<div class="who">' + esc(org.name) + '</div>' +
      '<div class="inst">الأسطول الأسود · الرمز اليدوي: ' + esc(org.code) + '</div></div>' +
      '<div style="height:12px"></div><div class="row">' +
      '<button class="btn-dark" id="qrPrint">طباعة</button>' +
      '<button class="btn-dark" id="qrShare">مشاركة</button></div>' +
      '<p class="hint">المشرف يمسح هذا الرمز عند الحضور والانصراف. لا تشاركه إلا مع المنظم نفسه.</p>');
    $('qrPrint').onclick = function () {
      $('printArea').innerHTML = '<h1>الأسطول الأسود</h1>' + svg +
        '<h2>' + esc(org.name) + '</h2><p>الرمز اليدوي: ' + esc(org.code) + '</p>';
      window.print();
    };
    $('qrShare').onclick = async function () {
      var text = 'بطاقة حضور ' + org.name + ' — الأسطول الأسود\nالرمز اليدوي: ' + org.code;
      if (navigator.share) { try { await navigator.share({ title: 'بطاقة منظم', text: text }); } catch (e) {} }
      else toast('المشاركة غير متاحة هنا — استخدم الطباعة أو لقطة شاشة');
    };
  }

  /* ---------- التقارير ---------- */
  function renderReports() {
    $('app').innerHTML =
      '<div class="card"><h2>تقرير الحضور</h2>' +
      '<label>من تاريخ</label><input type="date" id="repFrom" value="' + C.dateKey() + '">' +
      '<label>إلى تاريخ</label><input type="date" id="repTo" value="' + C.dateKey() + '">' +
      '<label>المنظم</label><select id="repOrg"><option value="">الكل</option>' +
      store.organizers.map(function (o) {
        return '<option value="' + o.id + '">' + esc(o.name) + '</option>';
      }).join('') + '</select>' +
      '<div style="height:12px"></div><div class="row">' +
      '<button class="btn-gold" id="repShow">عرض</button>' +
      '<button class="btn-dark" id="repCsv">تصدير CSV</button></div>' +
      '<div id="repOut" style="margin-top:12px"></div></div>';
    function filtered() {
      var from = $('repFrom').value, to = $('repTo').value, orgId = $('repOrg').value;
      return store.attendance.filter(function (r) {
        return (!from || r.date >= from) && (!to || r.date <= to) && (!orgId || r.organizerId === orgId);
      }).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
    }
    $('repShow').onclick = function () {
      var rows = filtered();
      var total = rows.reduce(function (s, r) { return s + C.hoursBetween(r.checkIn, r.checkOut); }, 0);
      $('repOut').innerHTML = rows.length
        ? '<table><tr><th>التاريخ</th><th>المنظم</th><th>دخول</th><th>خروج</th><th>الساعات</th></tr>' +
          rows.map(function (r) {
            var o = orgById(r.organizerId);
            return '<tr><td>' + r.date + '</td><td>' + esc(o ? o.name : '؟') + '</td><td>' +
              fmtTime(r.checkIn) + '</td><td>' + fmtTime(r.checkOut) + '</td><td>' +
              C.formatHours(C.hoursBetween(r.checkIn, r.checkOut)) + '</td></tr>';
          }).join('') + '</table><p class="hint">المجموع: ' + C.formatHours(total) + '</p>'
        : '<div class="empty">لا توجد سجلات في هذه الفترة</div>';
    };
    $('repCsv').onclick = function () {
      var rows = [['التاريخ', 'المنظم', 'الدخول', 'الخروج', 'ساعات الدوام']].concat(
        filtered().map(function (r) {
          var o = orgById(r.organizerId);
          return [r.date, o ? o.name : '', fmtTime(r.checkIn), fmtTime(r.checkOut),
                  C.hoursBetween(r.checkIn, r.checkOut).toFixed(2)];
        }));
      downloadCsv('black-fleet-attendance.csv', C.toCsv(rows));
    };
    $('repShow').onclick();
  }

  function downloadCsv(name, text) {
    var blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }

  /* ---------- الاستبيان: موظف ---------- */
  function renderSurveyForm() {
    var answers = {};
    var qs = store.questions.filter(function (q) { return q.active; });
    $('app').innerHTML =
      '<div class="card"><h2>استبيان الضيوف</h2>' +
      '<p class="hint">مرحبًا ' + esc(session.name) + ' — سجّل إجابات الضيف ثم اضغط حفظ.</p>' +
      qs.map(function (q, i) {
        var body = '';
        if (q.type === 'rating') {
          body = '<div class="stars" data-q="' + q.id + '">' +
            [1, 2, 3, 4, 5].map(function (n) {
              return '<button type="button" data-n="' + n + '">★</button>';
            }).join('') + '</div>';
        } else if (q.type === 'choice') {
          body = '<div class="chips" data-q="' + q.id + '">' +
            q.options.map(function (op) {
              return '<button type="button" data-v="' + esc(op) + '">' + esc(op) + '</button>';
            }).join('') + '</div>';
        } else {
          body = '<textarea data-text="' + q.id + '" placeholder="اكتب الإجابة (اختياري)"></textarea>';
        }
        return '<label style="font-size:15px;color:var(--text)">' + (i + 1) + '. ' + esc(q.text) + '</label>' + body;
      }).join('') +
      '<div style="height:16px"></div><button class="btn-gold" id="surveySave">حفظ إجابات الضيف</button></div>';

    Array.prototype.forEach.call(document.querySelectorAll('.stars'), function (box) {
      Array.prototype.forEach.call(box.querySelectorAll('button'), function (b) {
        b.onclick = function () {
          answers[box.dataset.q] = Number(b.dataset.n);
          Array.prototype.forEach.call(box.querySelectorAll('button'), function (x) {
            x.classList.toggle('on', Number(x.dataset.n) <= Number(b.dataset.n));
          });
        };
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.chips'), function (box) {
      Array.prototype.forEach.call(box.querySelectorAll('button'), function (b) {
        b.onclick = function () {
          answers[box.dataset.q] = b.dataset.v;
          Array.prototype.forEach.call(box.querySelectorAll('button'), function (x) {
            x.classList.toggle('on', x === b);
          });
        };
      });
    });
    $('surveySave').onclick = function () {
      Array.prototype.forEach.call(document.querySelectorAll('[data-text]'), function (t) {
        if (t.value.trim()) answers[t.dataset.text] = t.value.trim();
      });
      var v = C.validateSurvey(store.questions, answers);
      if (!v.ok) return toast('أكمل أسئلة التقييم والاختيار أولًا');
      store.surveys.push({
        id: C.uid(), at: Date.now(),
        employee: session.name, employeeId: session.employeeId || null,
        answers: answers
      });
      save();
      toast('تم حفظ إجابات الضيف ✅ شكرًا');
      renderSurveyForm();
    };
  }

  /* ---------- الاستبيان: أدمن ---------- */
  function renderSurveysAdmin() {
    var qRows = store.questions.map(function (q) {
      return '<div class="list-item"><div class="grow"><div class="name">' + esc(q.text) + '</div>' +
        '<div class="meta">' + ({ rating: 'تقييم ١-٥', choice: 'اختيار: ' + q.options.join(' / '), text: 'نص حر' }[q.type]) +
        (q.active ? '' : ' · مخفي') + '</div></div>' +
        '<button class="btn-dark btn-small" data-qedit="' + q.id + '">تعديل</button></div>';
    }).join('');
    var sRows = store.surveys.slice().reverse().slice(0, 50).map(function (s) {
      var parts = store.questions.map(function (q) {
        var v = s.answers[q.id];
        return v == null ? '' : esc(q.text) + ': <b>' + esc(v) + '</b>';
      }).filter(Boolean).join('<br>');
      return '<div class="list-item"><div class="grow"><div class="meta">' +
        fmtDateTime(s.at) + ' · الموظف: ' + esc(s.employee) + '</div><div>' + parts + '</div></div></div>';
    }).join('');
    $('app').innerHTML =
      '<div class="card"><h2>أسئلة الاستبيان</h2>' + qRows +
      '<div style="height:10px"></div><button class="btn-gold" id="addQ">+ إضافة سؤال</button></div>' +
      '<div class="card"><h2>إجابات الضيوف (' + store.surveys.length + ')</h2>' +
      (sRows || '<div class="empty">لا توجد إجابات بعد</div>') +
      '<div style="height:10px"></div><button class="btn-dark" style="width:100%" id="surveyCsv">تصدير الإجابات CSV</button></div>';
    $('addQ').onclick = function () { questionForm(null); };
    Array.prototype.forEach.call(document.querySelectorAll('[data-qedit]'), function (b) {
      b.onclick = function () {
        questionForm(store.questions.find(function (q) { return q.id === b.dataset.qedit; }));
      };
    });
    $('surveyCsv').onclick = function () {
      var head = ['الوقت', 'الموظف'].concat(store.questions.map(function (q) { return q.text; }));
      var rows = [head].concat(store.surveys.map(function (s) {
        return [fmtDateTime(s.at), s.employee].concat(
          store.questions.map(function (q) { return s.answers[q.id] == null ? '' : s.answers[q.id]; }));
      }));
      downloadCsv('black-fleet-surveys.csv', C.toCsv(rows));
    };
  }

  function questionForm(q) {
    openSheet('<h2>' + (q ? 'تعديل سؤال' : 'إضافة سؤال') + '</h2>' +
      '<label>نص السؤال</label><input id="qText" value="' + esc(q ? q.text : '') + '">' +
      '<label>النوع</label><select id="qType">' +
      '<option value="rating"' + (q && q.type === 'rating' ? ' selected' : '') + '>تقييم ١-٥ نجوم</option>' +
      '<option value="choice"' + (q && q.type === 'choice' ? ' selected' : '') + '>اختيار من خيارات</option>' +
      '<option value="text"' + (q && q.type === 'text' ? ' selected' : '') + '>نص حر</option></select>' +
      '<label>الخيارات (افصل بينها بفاصلة) — لنوع الاختيار فقط</label>' +
      '<input id="qOptions" value="' + esc(q ? q.options.join('، ') : '') + '">' +
      (q ? '<label>الظهور</label><select id="qActive">' +
        '<option value="1"' + (q.active ? ' selected' : '') + '>ظاهر</option>' +
        '<option value="0"' + (!q.active ? ' selected' : '') + '>مخفي</option></select>' : '') +
      '<div style="height:14px"></div><button class="btn-gold" id="qSave">حفظ</button>');
    $('qSave').onclick = function () {
      var text = $('qText').value.trim();
      if (!text) return toast('اكتب نص السؤال');
      var type = $('qType').value;
      var options = $('qOptions').value.split(/[،,]/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (type === 'choice' && options.length < 2) return toast('اكتب خيارين على الأقل');
      if (q) { q.text = text; q.type = type; q.options = options; q.active = $('qActive').value === '1'; }
      else store.questions.push({ id: C.uid(), text: text, type: type, options: options, active: true });
      save(); closeSheet(); renderSurveysAdmin();
    };
  }

  /* ---------- الإعدادات: موظفون ---------- */
  function renderSettings() {
    var rows = store.employees.map(function (e) {
      return '<div class="list-item"><div class="grow"><div class="name">' + esc(e.name) + '</div>' +
        '<div class="meta">المستخدم: ' + esc(e.user) + (e.active ? '' : ' · موقوف') + '</div></div>' +
        '<button class="btn-dark btn-small" data-emp="' + e.id + '">إدارة</button></div>';
    }).join('');
    $('app').innerHTML =
      '<div class="card"><h2>حسابات موظفي الاستبيان</h2>' +
      (rows || '<div class="empty">لا يوجد موظفون بعد</div>') +
      '<div style="height:10px"></div><button class="btn-gold" id="addEmp">+ إضافة موظف استبيان</button>' +
      '<p class="hint">حساب الموظف يفتح استبيان الضيوف فقط، ولا يرى الحضور أو التقارير أو الإدارة.</p></div>' +
      '<div class="card"><h2>عن هذه النسخة</h2>' +
      '<p class="hint">نسخة آيفون ويب/PWA — أضفها للشاشة الرئيسية من زر المشاركة في Safari ثم «إضافة إلى الشاشة الرئيسية». ' +
      'البيانات محلية على هذا الجهاز فقط حتى ربط مزامنة سحابية لاحقًا.</p></div>';
    $('addEmp').onclick = function () { employeeForm(null); };
    Array.prototype.forEach.call(document.querySelectorAll('[data-emp]'), function (b) {
      b.onclick = function () {
        employeeForm(store.employees.find(function (e) { return e.id === b.dataset.emp; }));
      };
    });
  }

  function employeeForm(emp) {
    openSheet('<h2>' + (emp ? 'إدارة موظف' : 'إضافة موظف استبيان') + '</h2>' +
      '<label>اسم الموظف</label><input id="empName" value="' + esc(emp ? emp.name : '') + '">' +
      '<label>اسم المستخدم</label><input id="empUser" dir="ltr" style="text-align:left" value="' + esc(emp ? emp.user : '') + '">' +
      '<label>' + (emp ? 'كلمة مرور جديدة (اتركها فارغة للإبقاء)' : 'كلمة المرور') + '</label>' +
      '<input id="empPass" type="password" autocomplete="new-password">' +
      (emp ? '<label>الحالة</label><select id="empActive">' +
        '<option value="1"' + (emp.active ? ' selected' : '') + '>مفعّل</option>' +
        '<option value="0"' + (!emp.active ? ' selected' : '') + '>موقوف</option></select>' : '') +
      '<div style="height:14px"></div><button class="btn-gold" id="empSave">حفظ</button>');
    $('empSave').onclick = async function () {
      var name = $('empName').value.trim(), user = $('empUser').value.trim(), pass = $('empPass').value;
      if (!name || !user) return toast('عبّئ الاسم واسم المستخدم');
      var clash = store.employees.some(function (e) { return e.user === user && (!emp || e.id !== emp.id); }) ||
                  (store.admin && store.admin.user === user);
      if (clash) return toast('اسم المستخدم مستخدم بالفعل');
      if (!emp && pass.length < 6) return toast('كلمة المرور ٦ أحرف على الأقل');
      if (emp && pass && pass.length < 6) return toast('كلمة المرور ٦ أحرف على الأقل');
      if (!emp) {
        var cred = await makeCred(pass);
        store.employees.push({ id: C.uid(), name: name, user: user, active: true,
                               salt: cred.salt, passHash: cred.passHash });
      } else {
        emp.name = name; emp.user = user; emp.active = $('empActive').value === '1';
        if (pass) { var c2 = await makeCred(pass); emp.salt = c2.salt; emp.passHash = c2.passHash; }
      }
      save(); closeSheet(); renderSettings(); toast('تم الحفظ ✅');
    };
  }

  /* ---------- نافذة سفلية ---------- */
  function openSheet(html) { $('sheet').innerHTML = html; $('modal').classList.add('open'); }
  function closeSheet() { $('modal').classList.remove('open'); }
  $('modal').addEventListener('click', function (e) { if (e.target === $('modal')) closeSheet(); });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
  render();
})();
