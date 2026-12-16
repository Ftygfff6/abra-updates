/* الأسطول الأسود — منطق أساسي مشترك (يعمل في المتصفح وNode للاختبار) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BFCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function randomToken(len) {
    var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
    var out = '';
    var arr = new Uint32Array(len || 24);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (var i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 1e9);
    for (var j = 0; j < arr.length; j++) out += chars[arr[j] % chars.length];
    return out;
  }

  function dateKey(d) {
    d = d || new Date();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return d.getFullYear() + '-' + m + '-' + day;
  }

  function qrPayload(organizer) {
    return 'BF1:' + organizer.id + ':' + organizer.qrToken;
  }

  function parseQr(text) {
    if (!text) return null;
    var parts = String(text).trim().split(':');
    if (parts.length !== 3 || parts[0] !== 'BF1' || !parts[1] || !parts[2]) return null;
    return { organizerId: parts[1], qrToken: parts[2] };
  }

  var MIN_GAP_MS = 60 * 1000; // منع التكرار السريع: دقيقة

  /*
   * قرار المسح: يعيد {action: 'checkin'|'checkout'|'error', message}
   * records: سجلات حضور المنظم لليوم نفسه (عادة 0 أو 1)
   */
  function scanDecision(organizer, todayRecord, nowMs) {
    if (!organizer) return { action: 'error', message: 'رمز غير معروف' };
    if (!organizer.active) return { action: 'error', message: 'هذا المنظم موقوف' };
    if (!todayRecord || !todayRecord.checkIn) return { action: 'checkin', message: 'تسجيل دخول' };
    if (!todayRecord.checkOut) {
      if (nowMs - todayRecord.checkIn < MIN_GAP_MS)
        return { action: 'error', message: 'تم التسجيل قبل أقل من دقيقة — انتظر قليلًا' };
      return { action: 'checkout', message: 'تسجيل خروج' };
    }
    return { action: 'error', message: 'سجّل الدخول والخروج اليوم بالفعل' };
  }

  function hoursBetween(checkIn, checkOut) {
    if (!checkIn || !checkOut || checkOut <= checkIn) return 0;
    return (checkOut - checkIn) / 3600000;
  }

  function formatHours(h) {
    if (!h) return '٠ س';
    var totalMin = Math.round(h * 60);
    var hh = Math.floor(totalMin / 60);
    var mm = totalMin % 60;
    if (hh && mm) return hh + ' س ' + mm + ' د';
    if (hh) return hh + ' س';
    return mm + ' د';
  }

  function canAccess(role, area) {
    if (role === 'admin') return true;
    if (role === 'employee') return area === 'survey';
    return false;
  }

  function validateSurvey(questions, answers) {
    var missing = [];
    questions.filter(function (q) { return q.active; }).forEach(function (q) {
      var v = answers[q.id];
      if (q.type === 'rating' && !(v >= 1 && v <= 5)) missing.push(q.id);
      else if (q.type === 'choice' && !v) missing.push(q.id);
      // النص الحر اختياري
    });
    return { ok: missing.length === 0, missing: missing };
  }

  function csvEscape(v) {
    v = v == null ? '' : String(v);
    if (/[",\n]/.test(v)) return '"' + v.replace(/"/g, '""') + '"';
    return v;
  }

  function toCsv(rows) {
    return '\uFEFF' + rows.map(function (r) { return r.map(csvEscape).join(','); }).join('\r\n');
  }

  function defaultQuestions() {
    return [
      { id: uid(), text: 'كيف تقيّم تجربتك العامة معنا؟', type: 'rating', options: [], active: true },
      { id: uid(), text: 'كيف كان تعامل فريق التنظيم؟', type: 'rating', options: [], active: true },
      { id: uid(), text: 'هل ستوصي بنا لغيرك؟', type: 'choice', options: ['نعم', 'ربما', 'لا'], active: true },
      { id: uid(), text: 'ملاحظات أو اقتراحات', type: 'text', options: [], active: true }
    ];
  }

  function emptyStore() {
    return {
      version: 1,
      admin: null,
      employees: [],
      organizers: [],
      attendance: [],
      questions: defaultQuestions(),
      surveys: []
    };
  }

  return {
    uid: uid, randomToken: randomToken, dateKey: dateKey,
    qrPayload: qrPayload, parseQr: parseQr,
    scanDecision: scanDecision, hoursBetween: hoursBetween, formatHours: formatHours,
    canAccess: canAccess, validateSurvey: validateSurvey,
    toCsv: toCsv, defaultQuestions: defaultQuestions, emptyStore: emptyStore,
    MIN_GAP_MS: MIN_GAP_MS
  };
});
