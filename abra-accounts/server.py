#!/usr/bin/env python3
"""
Abra IPTV accounts + QR login + sync server.
Python 3 standard library only - no dependencies.

Env:
  HOST             bind address            (default 0.0.0.0)
  PORT             single port             (default 8080)
  PORTS            comma list, overrides PORT (e.g. "8080,3000,80")
  SERVER_PORT      Altare primary port, used if PORT/PORTS unset
  DATA_FILE        JSON database path      (default ./data.json next to this file)
  PUBLIC_BASE_URL  e.g. https://abra-qr.go.tryaltare.ai  (for qrUrl; else from Host header)
  QR_TTL_SECONDS   QR code lifetime        (default 300)
  RECOVERY_PENDING_TTL_SECONDS  how long a freshly minted recovery code is
                   kept pending for one-time delivery to the device on its
                   next QR login (default 7 days; plaintext is deleted from
                   the DB immediately on delivery or expiry)
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, quote, urljoin, unquote
import base64, ipaddress, socket, ssl, urllib.request, urllib.error

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_FILE = os.environ.get("DATA_FILE") or os.path.join(BASE_DIR, "data.json")
PUBLIC_BASE_URL = (os.environ.get("PUBLIC_BASE_URL") or "").rstrip("/")
QR_TTL = int(os.environ.get("QR_TTL_SECONDS") or "300")
SESSION_TTL = 90 * 24 * 3600
PENDING_RECOVERY_TTL = int(os.environ.get("RECOVERY_PENDING_TTL_SECONDS") or str(7 * 24 * 3600))
PBKDF2_ITERATIONS = 600_000
MAX_BODY = 2_500_000          # 2.5 MB hard cap on non-sync request bodies
MAX_SYNC_BODY = 18_000_000    # 18 MB hard cap on the PUT /api/sync request body
MAX_SYNC_DATA = 17_000_000    # ~16 MB sync snapshot accepted (client trims above 12 MB)

DEFAULT_DATA = {"playlists": [], "addons": [], "settings": {}, "continue": [], "favourites": []}
IDENT_RE = re.compile(r"^[a-z0-9._%+\-]{3,64}(@[a-z0-9.\-]+\.[a-z]{2,})?$")

_lock = threading.RLock()
_db = None

# ---------------------------------------------------------------- storage
def load_db():
    global _db
    if _db is not None:
        return _db
    try:
        with open(DATA_FILE, "r", encoding="utf-8") as f:
            _db = json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        _db = {"users": {}, "sessions": {}, "qr": {}}
    for k in ("users", "sessions", "qr"):
        _db.setdefault(k, {})
    return _db

def save_db():
    db = load_db()
    tmp = DATA_FILE + ".tmp"
    os.makedirs(os.path.dirname(os.path.abspath(DATA_FILE)), exist_ok=True)
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(db, f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, DATA_FILE)

def now():
    return int(time.time())

def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts))

# ---------------------------------------------------------------- passwords / tokens
def hash_password(password):
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return "pbkdf2-sha256$%d$%s$%s" % (PBKDF2_ITERATIONS, salt.hex(), dk.hex())

def verify_password(password, stored):
    try:
        algo, iters, salt_hex, dk_hex = stored.split("$")
        if algo != "pbkdf2-sha256":
            return False
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                                  bytes.fromhex(salt_hex), int(iters))
        return hmac.compare_digest(dk.hex(), dk_hex)
    except Exception:
        return False

# A dummy hash so unknown-user logins take the same time as wrong-password ones.
_DUMMY_HASH = hash_password(secrets.token_hex(16))

def token_hash(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()

# Recovery code: shown to the user exactly once, stored only as a PBKDF2 hash.
# 16 chars from a 32-char unambiguous alphabet (no 0/O/1/I) = 80 bits.
_RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

def new_recovery_code():
    raw = "".join(secrets.choice(_RECOVERY_ALPHABET) for _ in range(16))
    return "-".join(raw[i:i + 4] for i in range(0, 16, 4))

def normalize_recovery_code(raw):
    return re.sub(r"[^A-Z0-9]", "", str(raw or "").upper())

def recovery_index(code):
    """Fast lookup index for a recovery code (80-bit secret; only its hash is stored).

    The PBKDF2 recoveryHash remains the verification check; this index only
    lets /api/recover find the account from the code alone, without asking
    for the email/username the user may have forgotten.
    """
    normalized = normalize_recovery_code(code)
    if len(normalized) != 16:
        return None
    return hashlib.sha256(("recovery:" + normalized).encode("utf-8")).hexdigest()

def set_recovery_code(user):
    """Generate a fresh recovery code for user, return plaintext once to the caller.

    The verification copy is stored only as a PBKDF2 hash (+ lookup index).
    Faisal asked for the code to appear BOTH on the web page and inside the
    app, so one extra plaintext copy is kept as `pendingRecoveryCode` for
    one-time delivery to the device in the approved GET /api/qr/status
    response (field `recoveryCode`). It is deleted from the DB immediately
    on that delivery, or when it expires (PENDING_RECOVERY_TTL, 7 days) —
    whichever comes first — so plaintext never remains after delivery/expiry.
    This applies to register (with or without a QR session: without one it
    is delivered at the first later QR login), recovery, device recovery
    and minting a fresh code while signed in.
    """
    code = new_recovery_code()
    user["recoveryHash"] = hash_password(normalize_recovery_code(code))
    user["recoveryIndex"] = recovery_index(code)
    user["recoveryUpdatedAt"] = now()
    user["pendingRecoveryCode"] = {"code": code, "expiresAt": now() + PENDING_RECOVERY_TTL}
    return code

# Device code: a stable high-entropy secret the app generates once per device
# and keeps in its own storage. Only its hash is stored, bound to the account
# at login / QR approval, so a bound device can identify and recover its
# account even if the owner forgot the email and password.
_DEVICE_CODE_RE = re.compile(r"^[A-Za-z0-9_\-]{16,128}$")

def device_hash(raw):
    code = str(raw or "").strip()
    if not _DEVICE_CODE_RE.match(code):
        return None
    return token_hash("device:" + code)

def bind_device(user, raw_code, device_name=""):
    """Bind device to user (moving it from any previous account). Returns True if bound."""
    h = device_hash(raw_code)
    if not h:
        return False
    db = load_db()
    for other in db["users"].values():
        if other is not user:
            (other.get("devices") or {}).pop(h, None)
    devices = user.setdefault("devices", {})
    rec = devices.get(h) or {"boundAt": now()}
    rec["name"] = str(device_name or rec.get("name") or "")[:80]
    rec["lastSeenAt"] = now()
    devices[h] = rec
    return True

def user_for_device(raw_code):
    h = device_hash(raw_code)
    if not h:
        return None, None
    for user in load_db()["users"].values():
        rec = (user.get("devices") or {}).get(h)
        if rec:
            return user, rec
    return None, None

def create_session(user_id, device_name=""):
    token = secrets.token_urlsafe(32)
    db = load_db()
    db["sessions"][token_hash(token)] = {
        "userId": user_id, "deviceName": str(device_name or "")[:80],
        "createdAt": now(), "expiresAt": now() + SESSION_TTL,
    }
    save_db()
    return token

def user_for_token(token):
    if not token:
        return None
    db = load_db()
    sess = db["sessions"].get(token_hash(token))
    if not sess or sess.get("expiresAt", 0) < now():
        return None
    for user in db["users"].values():
        if user["id"] == sess["userId"]:
            return user
    return None

def normalize_identifier(raw):
    ident = str(raw or "").strip().lower()
    if not IDENT_RE.match(ident):
        return None
    return ident

def public_user(user):
    """Shape the TV/phone client expects: user:{email,name} (both non-empty)."""
    ident = (user or {}).get("identifier") or ""
    return {"email": ident, "name": ident.split("@")[0]}

def approve_qr(code, user_id):
    """Returns (approved: bool, error: str|None)."""
    if not code:
        return False, None
    db = load_db()
    rec = db["qr"].get(token_hash(str(code)))
    if not rec:
        return False, "invalid_code"
    if rec["expiresAt"] <= now():
        rec["status"] = "expired"
        save_db()
        return False, "expired_code"
    if rec["status"] == "approved":
        return False, "already_approved"
    rec["status"] = "approved"
    rec["userId"] = user_id
    rec["approvedAt"] = now()
    # Bind the device that showed the QR to the account it just entered.
    if rec.get("deviceHash"):
        user = next((u for u in db["users"].values() if u["id"] == user_id), None)
        if user:
            for other in db["users"].values():
                if other is not user:
                    (other.get("devices") or {}).pop(rec["deviceHash"], None)
            devices = user.setdefault("devices", {})
            drec = devices.get(rec["deviceHash"]) or {"boundAt": now()}
            drec["name"] = rec.get("deviceName") or drec.get("name") or ""
            drec["lastSeenAt"] = now()
            devices[rec["deviceHash"]] = drec
    save_db()
    return True, None

def cleanup():
    db = load_db()
    t = now()
    changed = False
    for k in [k for k, v in db["qr"].items() if v.get("expiresAt", 0) < t - 3600]:
        del db["qr"][k]; changed = True
    for k in [k for k, v in db["sessions"].items() if v.get("expiresAt", 0) < t]:
        del db["sessions"][k]; changed = True
    # Expired pending recovery codes: plaintext must not outlive its window.
    for user in db["users"].values():
        pending = user.get("pendingRecoveryCode")
        if pending and pending.get("expiresAt", 0) <= t:
            del user["pendingRecoveryCode"]; changed = True
    if changed:
        save_db()

# ---------------------------------------------------------------- rate limiting
_rate = {}
_rate_lock = threading.Lock()

def rate_limited(key, limit, window):
    t = time.time()
    with _rate_lock:
        hits = [x for x in _rate.get(key, []) if t - x < window]
        if len(hits) >= limit:
            _rate[key] = hits
            return True
        hits.append(t)
        _rate[key] = hits
        return False

# ---------------------------------------------------------------- web page (Arabic RTL, mobile)
PAGE = r"""<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>حساب IPTV</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;background:#0b0b10;color:#f2f2f5}
  .wrap{max-width:520px;margin:0 auto;padding:20px 16px 48px}
  .logo{text-align:center;margin:18px 0 6px;font-size:30px;font-weight:800;letter-spacing:.5px}
  .logo span{color:#e50914}
  .sub{text-align:center;color:#9a9aa5;margin:0 0 20px;font-size:14px}
  .card{background:#16161e;border:1px solid #262633;border-radius:16px;padding:18px}
  .tabs{display:flex;gap:8px;margin-bottom:16px}
  .tabs button{flex:1;padding:11px;border-radius:10px;border:1px solid #333344;background:#1d1d28;color:#cfcfd8;font-size:16px;cursor:pointer}
  .tabs button.on{background:#e50914;border-color:#e50914;color:#fff;font-weight:700}
  label{display:block;margin:12px 0 6px;font-size:14px;color:#c9c9d4}
  input,textarea{width:100%;padding:12px;border-radius:10px;border:1px solid #333344;background:#0f0f16;color:#fff;font-size:16px}
  textarea{min-height:110px;direction:ltr;text-align:left;font-size:13px;line-height:1.5}
  .btn{width:100%;margin-top:18px;padding:14px;border:0;border-radius:12px;background:#e50914;color:#fff;font-size:17px;font-weight:700;cursor:pointer}
  .btn.ghost{background:#262633}
  .msg{margin-top:14px;padding:12px;border-radius:10px;font-size:14px;display:none;line-height:1.6}
  .msg.err{display:block;background:#3a1216;color:#ffb3b8}
  .msg.ok{display:block;background:#12351c;color:#a9e8bb}
  .qrnote{background:#1d2436;border:1px solid #2e3d63;color:#cfe0ff;padding:12px;border-radius:10px;font-size:14px;line-height:1.7;margin-bottom:14px;display:none}
  .hint{color:#8b8b97;font-size:12px;line-height:1.7;margin-top:6px}
  .row{display:flex;justify-content:space-between;align-items:center;gap:10px}
  .who{font-weight:700;direction:ltr}
  .hide{display:none}
  .link{background:none;border:0;color:#ff8a91;font-size:14px;cursor:pointer;padding:10px 0 0;text-decoration:underline}
  .codebox{background:#241a08;border:1px solid #8a6d1f;color:#ffe9b0;padding:14px;border-radius:12px;margin-top:14px;line-height:1.8;font-size:14px;display:none}
  .codebox .code{direction:ltr;text-align:center;font-size:24px;font-weight:800;letter-spacing:2px;color:#fff;margin:8px 0;word-break:break-all}
  .codebox .btn{margin-top:10px}
  .summary{background:#1d2436;border:1px solid #2e3d63;color:#cfe0ff;padding:12px;border-radius:10px;font-size:14px;line-height:1.9;margin-top:14px}
  .list{display:flex;flex-direction:column;gap:8px}
  .item{background:#0f0f16;border:1px solid #2a2a3a;border-radius:10px;padding:10px 12px}
  .item .t{font-weight:700;font-size:15px;word-break:break-word}
  .item .d{color:#9a9aa5;font-size:12px;line-height:1.7;direction:ltr;text-align:right;word-break:break-all}
  .empty{color:#8b8b97;font-size:13px;line-height:1.7;padding:4px 2px}
  details.manual{margin-top:18px;border:1px solid #2a2a3a;border-radius:12px;padding:12px 14px}
  details.manual summary{cursor:pointer;color:#c9c9d4;font-size:15px;font-weight:700}
</style>
</head>
<body>
<div class="wrap">
  <div class="logo">IPTV<span>.</span></div>
  <p class="sub">حسابك واحد على كل أجهزتك — اشتراكاتك وإضافاتك وإعداداتك تنحفظ وتتزامن تلقائيًا</p>

  <div id="authCard" class="card">
    <div id="qrNote" class="qrnote"></div>
    <div class="tabs">
      <button id="tabLogin" class="on" type="button">تسجيل الدخول</button>
      <button id="tabRegister" type="button">حساب جديد</button>
    </div>
    <div id="identifierFields">
      <label>الإيميل أو اسم المستخدم</label>
      <input id="identifier" autocomplete="username" autocapitalize="none" placeholder="name@example.com">
    </div>
    <div id="recoverFields" class="hide">
      <label>رمز الاسترجاع (اللي حفظته عند التسجيل)</label>
      <input id="recoveryCode" autocomplete="off" autocapitalize="characters" dir="ltr" style="text-align:center;letter-spacing:2px" placeholder="XXXX-XXXX-XXXX-XXXX">
      <p class="hint">ما تحتاج إيميلك ولا اسم المستخدم — رمز الاسترجاع وحده يعرف حسابك.</p>
    </div>
    <label id="passwordLabel">كلمة المرور</label>
    <input id="password" type="password" autocomplete="current-password" placeholder="••••••••">
    <button id="submitBtn" class="btn" type="button">دخول</button>
    <button id="forgotBtn" class="link" type="button">نسيت كلمة المرور؟</button>
    <div id="authCodeBox" class="codebox">
      <div>تم تغيير كلمة المرور لحساب <b id="authCodeEmail" dir="ltr"></b>. هذا <b>رمز استرجاعك الجديد</b> — احفظه الحين، ما بيظهر مرة ثانية، والرمز القديم ما عاد يشتغل:</div>
      <div class="code" id="authCodeText"></div>
      <button id="authCodeCopy" class="btn ghost" type="button">نسخ الرمز</button>
      <button id="authCodeDone" class="btn" type="button">حفظته، سجّل دخولي</button>
    </div>
    <div id="authMsg" class="msg"></div>
    <p class="hint">إذا مسحت رمز QR من التلفزيون أو الجوال، سجّل دخولك هنا ويدخل جهازك حسابك مباشرة دون كتابة بالريموت.</p>
  </div>

  <div id="accountCard" class="card hide">
    <div class="row"><div>الحساب: <span class="who" id="who"></span></div>
    <button id="logoutBtn" class="btn ghost" style="width:auto;margin:0;padding:9px 16px" type="button">خروج</button></div>
    <div id="doneNote" class="qrnote" style="margin-top:14px"></div>
    <div id="codeBox" class="codebox">
      <div id="codeBoxTitle"><b>رمز استرجاع حسابك</b> — احفظه في مكان آمن الحين، ما بيظهر مرة ثانية هنا، وبيظهر لك أيضًا داخل التطبيق عند دخول جهازك. به ترجع حسابك لو نسيت كلمة المرور:</div>
      <div class="code" id="codeText"></div>
      <button id="codeCopy" class="btn ghost" type="button">نسخ الرمز</button>
      <button id="codeDone" class="btn" type="button">حفظته</button>
    </div>
    <div id="syncSummary" class="summary">جارٍ تحميل بياناتك المحفوظة…</div>
    <p class="hint">اشتراكاتك وإضافاتك وإعداداتك يرفعها التطبيق تلقائيًا من جهازك وتنحفظ في حسابك — لا حاجة لإدخالها هنا. اللي تشوفه تحت هو المحفوظ فعليًا في حسابك الآن.</p>
    <label>اشتراكاتي المحفوظة</label>
    <div id="sourcesList" class="list"></div>
    <label>إضافاتي المحفوظة</label>
    <div id="addonsList" class="list"></div>
    <details id="manualBox" class="manual">
      <summary>إضافة يدوية (اختياري)</summary>
      <p class="hint">خيار إضافي فقط: اللي تضيفه هنا يُدمج مع المحفوظ ويوصل أجهزتك عند المزامنة، دون حذف أو تغيير أي اشتراك أو إضافة موجودة.</p>
      <label>اشتراك جديد — الاسم</label>
      <input id="manualPlaylistName" placeholder="اسم الاشتراك">
      <label>اشتراك جديد — الرابط</label>
      <input id="manualPlaylistUrl" dir="ltr" style="text-align:left" placeholder="http://host:port/get.php?username=...&amp;password=...&amp;type=m3u_plus">
      <button id="addPlaylistBtn" class="btn ghost" type="button">إضافة الاشتراك</button>
      <label>إضافة جديدة — الاسم</label>
      <input id="manualAddonName" placeholder="اسم الإضافة">
      <label>إضافة جديدة — رابط الإضافة</label>
      <input id="manualAddonUrl" dir="ltr" style="text-align:left" placeholder="https://example.com/manifest.json">
      <button id="addAddonBtn" class="btn ghost" type="button">إضافة الإضافة</button>
    </details>
    <button id="newCodeBtn" class="btn ghost" type="button">إنشاء رمز استرجاع جديد</button>
    <p class="hint">إنشاء رمز جديد يلغي الرمز القديم. سوِّه إذا ما حفظت رمزك أو ضاع منك وأنت مسجل دخولك.</p>
    <div id="accMsg" class="msg"></div>
    <p class="hint">اللي تعدّله داخل التطبيق ينحفظ في حسابك تلقائيًا ويظهر هنا، واللي تضيفه يدويًا من القسم الاختياري فوق يوصل أجهزتك عند المزامنة.</p>
  </div>
</div>
<script>
var mode = "login";
var params = new URLSearchParams(location.search);
var qrCode = params.get("code") || "";
var token = localStorage.getItem("abra_token") || "";
var syncData = null, syncVersion = 0;
function $(id){return document.getElementById(id)}
function show(el,text,ok){el.textContent=text;el.className="msg "+(ok?"ok":"err")}
function api(path,opts){
  opts = opts || {}; opts.headers = opts.headers || {};
  opts.headers["Content-Type"] = "application/json";
  if(token) opts.headers["Authorization"] = "Bearer " + token;
  return fetch(path,opts).then(function(r){
    return r.json().catch(function(){return{}}).then(function(j){return{status:r.status,body:j}});
  });
}
function setMode(m){
  mode=m;
  $("tabLogin").className = m==="login" ? "on" : "";
  $("tabRegister").className = m==="register" ? "on" : "";
  $("submitBtn").textContent = m==="login" ? "دخول" : m==="register" ? "إنشاء الحساب" : "تغيير كلمة المرور";
  $("password").autocomplete = m==="login" ? "current-password" : "new-password";
  $("passwordLabel").textContent = m==="recover" ? "كلمة المرور الجديدة" : "كلمة المرور";
  $("recoverFields").className = m==="recover" ? "" : "hide";
  $("identifierFields").className = m==="recover" ? "hide" : "";
  $("forgotBtn").textContent = m==="recover" ? "رجوع لتسجيل الدخول" : "نسيت كلمة المرور؟";
}
$("tabLogin").onclick=function(){setMode("login")};
$("tabRegister").onclick=function(){setMode("register")};
$("forgotBtn").onclick=function(){setMode(mode==="recover"?"login":"recover")};
function copyText(t,btn){
  function done(){btn.textContent="اننسخ ✓";setTimeout(function(){btn.textContent="نسخ الرمز"},2000)}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(done).catch(function(){})}
}
function showRecoveryCode(code){
  if(!code)return;
  $("codeText").textContent=code; $("codeBox").style.display="block";
  $("codeBox").scrollIntoView({behavior:"smooth",block:"center"});
}
$("codeCopy").onclick=function(){copyText($("codeText").textContent,this)};
$("codeDone").onclick=function(){$("codeBox").style.display="none";$("codeText").textContent=""};
$("authCodeCopy").onclick=function(){copyText($("authCodeText").textContent,this)};
$("authCodeDone").onclick=function(){
  $("authCodeBox").style.display="none";$("authCodeText").textContent="";
  setMode("login");$("password").value="";
  show($("authMsg"),"الحين سجّل دخولك بكلمة المرور الجديدة.",true);
};

if(qrCode){
  api("/api/qr/info?code="+encodeURIComponent(qrCode)).then(function(r){
    var n=$("qrNote"); n.style.display="block";
    if(r.body.status==="pending"){
      n.textContent="أنت تربط جهازًا بحسابك"+(r.body.deviceName?(" ("+r.body.deviceName+")"):"")+". سجّل دخولك أو أنشئ حسابًا، ويدخل الجهاز مباشرة.";
    }else if(r.body.status==="expired"){
      n.textContent="انتهت صلاحية رمز QR هذا. ارجع لجهازك واعرض رمزًا جديدًا ثم امسحه.";
    }else{
      n.textContent="هذا الرمز مستخدم أو غير صالح. اعرض رمزًا جديدًا من جهازك.";
    }
  });
}

$("submitBtn").onclick=function(){
  var identifier=$("identifier").value.trim(), password=$("password").value;
  if(mode==="recover"){
    var rc=$("recoveryCode").value.trim();
    if(!rc){show($("authMsg"),"اكتب رمز الاسترجاع اللي حفظته عند التسجيل.",false);return}
    if(password.length<8){show($("authMsg"),"كلمة المرور الجديدة 8 أحرف على الأقل.",false);return}
    $("submitBtn").disabled=true;
    api("/api/recover",{method:"POST",
      body:JSON.stringify({recoveryCode:rc,newPassword:password})})
    .then(function(r){
      $("submitBtn").disabled=false;
      if(r.status===200&&r.body.recoveryCode){
        $("authCodeText").textContent=r.body.recoveryCode;
        $("authCodeEmail").textContent=r.body.identifier||"";
        if(r.body.identifier)$("identifier").value=r.body.identifier;
        $("authCodeBox").style.display="block";
        $("recoveryCode").value="";
        show($("authMsg"),"تم تغيير كلمة المرور.",true);
      }else{
        var e=r.body.error||"";
        show($("authMsg"),
          e==="invalid_recovery"?"رمز الاسترجاع غير صحيح.":
          e==="weak_password"?"كلمة المرور الجديدة 8 أحرف على الأقل.":
          e==="rate_limited"?"محاولات كثيرة، انتظر قليلًا وحاول مرة ثانية.":
          "صار خطأ، حاول مرة ثانية.",false);
      }
    }).catch(function(){$("submitBtn").disabled=false;show($("authMsg"),"ما قدرنا نتصل بالخادم، تأكد من الإنترنت وحاول.",false)});
    return;
  }
  if(!identifier||!password){show($("authMsg"),"اكتب الإيميل أو اسم المستخدم وكلمة المرور.",false);return}
  if(mode!=="login"&&password.length<8){show($("authMsg"),"كلمة المرور 8 أحرف على الأقل.",false);return}
  $("submitBtn").disabled=true;
  api(mode==="login"?"/api/login":"/api/register",{method:"POST",
    body:JSON.stringify({identifier:identifier,password:password,qrCode:qrCode||undefined,deviceName:"المتصفح"})})
  .then(function(r){
    $("submitBtn").disabled=false;
    if(r.status>=200&&r.status<300&&r.body.token){
      token=r.body.token; localStorage.setItem("abra_token",token);
      if(qrCode){
        if(r.body.qrApproved){$("doneNote").style.display="block";
          $("doneNote").textContent="تم! جهازك دخل حسابك الآن. تقدر ترجع للتلفزيون.";}
        else{$("doneNote").style.display="block";
          $("doneNote").textContent="سجّلت دخولك، لكن رمز QR انتهى أو استُخدم. اعرض رمزًا جديدًا من الجهاز وامسحه مرة ثانية.";}
      }
      openAccount(r.body.identifier);
      if(r.body.recoveryCode)showRecoveryCode(r.body.recoveryCode);
    }else{
      var e=r.body.error||"";
      show($("authMsg"),
        e==="invalid_credentials"?"الإيميل أو كلمة المرور غير صحيحة.":
        e==="identifier_taken"?"هذا الإيميل أو الاسم مسجل من قبل — سجّل دخولك.":
        e==="invalid_identifier"?"اكتب إيميلًا صحيحًا أو اسم مستخدم من 3 أحرف على الأقل (أحرف وأرقام ونقطة وشرطة).":
        e==="weak_password"?"كلمة المرور 8 أحرف على الأقل.":
        e==="rate_limited"?"محاولات كثيرة، انتظر قليلًا وحاول مرة ثانية.":
        "صار خطأ، حاول مرة ثانية.",false);
    }
  }).catch(function(){$("submitBtn").disabled=false;show($("authMsg"),"ما قدرنا نتصل بالخادم، تأكد من الإنترنت وحاول.",false)});
};

// __PURE_START__
// Pure display/merge helpers (also exercised directly by test_local.py).
// The TV/phone client owns the rich snapshot shape: sources[] (full
// subscriptions), addons[] (rich objects with manifestUrl/enabled/...),
// continue[], abraSettings, coreBackupB64, ... The page only READS those.
// A manual addition merges by appending ONE item and never rewrites,
// reorders or drops anything already stored: manual subscriptions go to
// playlists[] as {name,url} (the updated client merges them into sources
// and writes a playlists mirror back), manual addons append to addons[]
// as {name,manifestUrl,enabled:true} alongside the rich objects.
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){
  return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function hostOf(url){
  try{var u=new URL(String(url||""));return u.protocol+"//"+u.host}
  catch(e){return String(url||"")}
}
function asArray(v){return Array.isArray(v)?v:[]}
function sourceRows(data){
  data=data||{};
  var rows=[],seen={};
  asArray(data.sources).forEach(function(it){
    if(!it||typeof it!=="object")return;
    var url=it.url||it.host||it.link||"";
    if(url)seen[String(url)]=true;
    var type=String(it.type||"").toLowerCase();
    var typeLabel={xtream:"Xtream",m3u:"M3U",mac:"MAC",stalker:"MAC / Stalker"}[type]||it.type||"";
    var parts=[];
    if(typeLabel)parts.push(typeLabel);
    if(url)parts.push(hostOf(url));
    if(it.username)parts.push("المستخدم: "+it.username);
    if(it.mac)parts.push("MAC: "+it.mac);
    rows.push({name:it.name||it.title||"اشتراك",detail:parts.join(" • ")});
  });
  // Manual subscriptions added from this page that the client has not
  // merged into sources yet (once merged, the mirror entry matches a
  // source url and is not shown twice).
  asArray(data.playlists).forEach(function(it){
    if(!it||typeof it!=="object"||!it.url||seen[String(it.url)])return;
    rows.push({name:it.name||it.title||"اشتراك",
               detail:"أُضيف من الموقع • "+hostOf(it.url)});
  });
  return rows;
}
function addonRows(data){
  data=data||{};
  return asArray(data.addons).filter(function(it){return it&&typeof it==="object"})
    .map(function(it){
      var url=it.manifestUrl||it.url||it.link||"";
      return {name:it.name||it.title||hostOf(url)||"إضافة",
              detail:url, enabled:it.enabled!==false};
    });
}
function summaryCounts(data){
  data=data||{};
  return {sources:sourceRows(data).length, addons:addonRows(data).length,
          continueWatching:asArray(data.continue).length};
}
function mergeManualPlaylist(data,name,url){
  url=String(url||"").trim(); if(!url)return false;
  if(!Array.isArray(data.playlists))data.playlists=[];
  var dup=data.playlists.some(function(it){return it&&String(it.url||"")===url})||
          asArray(data.sources).some(function(it){return it&&String(it.url||"")===url});
  if(dup)return false;
  data.playlists.push({name:String(name||"").trim(),url:url});
  return true;
}
function mergeManualAddon(data,name,url){
  url=String(url||"").trim(); if(!url)return false;
  if(!Array.isArray(data.addons))data.addons=[];
  var dup=data.addons.some(function(it){
    return it&&String(it.manifestUrl||it.url||it.link||"")===url});
  if(dup)return false;
  data.addons.push({name:String(name||"").trim(),manifestUrl:url,enabled:true});
  return true;
}
// __PURE_END__
function renderRows(el,rows,emptyText){
  if(!rows.length){el.innerHTML='<div class="empty">'+esc(emptyText)+"</div>";return}
  el.innerHTML=rows.map(function(r){
    var badge=(r.enabled===undefined)?"":
      (r.enabled?" • مفعّلة":" • معطّلة");
    return '<div class="item"><div class="t">'+esc(r.name)+esc(badge)+
      '</div><div class="d">'+esc(r.detail)+"</div></div>";
  }).join("");
}
function renderSync(updatedAt,deviceName){
  var c=summaryCounts(syncData);
  var dev=deviceName||(syncData&&syncData.deviceName)||"";
  $("syncSummary").textContent=
    "الاشتراكات: "+c.sources+" • الإضافات: "+c.addons+
    " • «تابع المشاهدة»: "+c.continueWatching+
    " • آخر مزامنة: "+(updatedAt||"لا مزامنة بعد")+
    (dev?(" • الجهاز: "+dev):"");
  renderRows($("sourcesList"),sourceRows(syncData),
    "لا اشتراكات محفوظة بعد — أضف اشتراكك داخل التطبيق وبيظهر هنا تلقائيًا.");
  renderRows($("addonsList"),addonRows(syncData),
    "لا إضافات محفوظة بعد — أضف إضافاتك داخل التطبيق وبتظهر هنا تلقائيًا.");
}
function openAccount(identifier){
  $("authCard").classList.add("hide"); $("accountCard").classList.remove("hide");
  if(identifier)$("who").textContent=identifier;
  api("/api/sync").then(function(r){
    if(r.status===401){logout();return}
    syncData=r.body.data||{}; syncVersion=r.body.version||0;
    renderSync(r.body.updatedAt,r.body.deviceName);
  });
  api("/api/me").then(function(r){if(r.body.identifier)$("who").textContent=r.body.identifier});
}
function manualAdd(kind){
  var nameEl=$(kind==="playlist"?"manualPlaylistName":"manualAddonName");
  var urlEl=$(kind==="playlist"?"manualPlaylistUrl":"manualAddonUrl");
  var btn=$(kind==="playlist"?"addPlaylistBtn":"addAddonBtn");
  var url=urlEl.value.trim();
  if(!syncData){show($("accMsg"),"انتظر تحميل بياناتك المحفوظة أولًا.",false);return}
  if(!/^https?:\/\//i.test(url)){
    show($("accMsg"),"اكتب رابطًا صحيحًا يبدأ بـ http:// أو https://",false);return}
  var added=(kind==="playlist"?mergeManualPlaylist:mergeManualAddon)(
    syncData,nameEl.value,url);
  if(!added){show($("accMsg"),"هذا الرابط محفوظ في حسابك من قبل.",false);return}
  btn.disabled=true;
  // Whole fetched blob goes back with only the one appended item changed;
  // sources/addons rich objects/coreBackupB64/every other key ride along
  // untouched. There is no save button that can empty anything.
  api("/api/sync",{method:"PUT",body:JSON.stringify({data:syncData,baseVersion:syncVersion})})
  .then(function(r){
    btn.disabled=false;
    if(r.status===200){
      syncVersion=r.body.version; nameEl.value=""; urlEl.value="";
      renderSync(r.body.updatedAt);
      show($("accMsg"),"انضاف وتزامن مع حسابك، وبيوصل أجهزتك.",true);
    }else if(r.status===409){
      show($("accMsg"),"تغيّرت بياناتك من جهاز ثاني قبل الإضافة، فما انضافت. حدّثنا الصفحة بأحدث نسخة — أضفها مرة ثانية.",false);
      openAccount();
    }else{
      show($("accMsg"),"ما انضافت، حاول مرة ثانية.",false); openAccount();
    }
  }).catch(function(){btn.disabled=false;
    show($("accMsg"),"ما قدرنا نتصل بالخادم.",false); openAccount();});
}
$("addPlaylistBtn").onclick=function(){manualAdd("playlist")};
$("addAddonBtn").onclick=function(){manualAdd("addon")};
$("newCodeBtn").onclick=function(){
  if(!confirm("إنشاء رمز استرجاع جديد يلغي رمزك القديم. متأكد؟"))return;
  $("newCodeBtn").disabled=true;
  api("/api/recovery-code",{method:"POST",body:"{}"}).then(function(r){
    $("newCodeBtn").disabled=false;
    if(r.status===200&&r.body.recoveryCode)showRecoveryCode(r.body.recoveryCode);
    else if(r.status===401)logout();
    else show($("accMsg"),"ما قدرنا ننشئ الرمز، حاول مرة ثانية.",false);
  }).catch(function(){$("newCodeBtn").disabled=false;show($("accMsg"),"ما قدرنا نتصل بالخادم.",false)});
};
function logout(){token="";localStorage.removeItem("abra_token");
  $("accountCard").classList.add("hide");$("authCard").classList.remove("hide")}
$("logoutBtn").onclick=function(){api("/api/logout",{method:"POST",body:"{}"});logout()};
if(token&&!qrCode)openAccount();
</script>
</body>
</html>
"""


# ---------------------------------------------------------------- http proxy
# Faisal's order: accept ANY public http/https link the signed-in user adds
# (playlist/stream/audio/subtitle), no allowlist. Only internal-network
# targets are blocked. Access needs a short-lived signed token minted for a
# signed-in account, so this is not an open public proxy.
PROXY_TTL = 6 * 3600
PROXY_MAX_TEXT = 20_000_000
PROXY_MAX_STREAM = 300_000_000

def _proxy_secret():
    db = load_db()
    if not db.get("proxySecret"):
        db["proxySecret"] = secrets.token_hex(32); save_db()
    return db["proxySecret"].encode()

def mint_proxy_token(user_id):
    exp = now() + PROXY_TTL
    msg = "%d.%s" % (exp, user_id)
    sig = hmac.new(_proxy_secret(), msg.encode(), hashlib.sha256).hexdigest()[:40]
    return msg + "." + sig, exp

def valid_proxy_token(tok):
    try:
        exp, user_id, sig = tok.split(".", 2)
        if int(exp) < now(): return False
        want = hmac.new(_proxy_secret(), ("%s.%s" % (exp, user_id)).encode(),
                        hashlib.sha256).hexdigest()[:40]
        return hmac.compare_digest(sig, want)
    except Exception:
        return False

def public_url_ok(url):
    """Any public http/https URL; block loopback/private/link-local/reserved."""
    try:
        u = urlparse(url)
        if u.scheme not in ("http", "https") or not u.hostname: return False
        host = u.hostname.lower()
        if host in ("localhost",) or host.endswith((".local", ".internal", ".lan")):
            return False
        infos = socket.getaddrinfo(host, u.port or (443 if u.scheme == "https" else 80),
                                   proto=socket.IPPROTO_TCP)
        if not infos: return False
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if (ip.is_private or ip.is_loopback or ip.is_link_local or
                ip.is_multicast or ip.is_reserved or ip.is_unspecified):
                return False
        return True
    except Exception:
        return False

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None

# ---------------------------------------------------------------- HTTP handler
class Handler(BaseHTTPRequestHandler):
    server_version = "AbraAccounts/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # keep logs clean; never log codes/tokens/passwords

    # -- helpers
    def client_ip(self):
        fwd = self.headers.get("X-Forwarded-For", "")
        if fwd:
            return fwd.split(",")[0].strip()
        return self.client_address[0]

    def send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._headers("application/json; charset=utf-8", len(body))
        self.end_headers()
        self.wfile.write(body)

    def _headers(self, ctype, length, csp=None):
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", csp or
                         "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                         "img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'")
        if self.headers.get("X-Forwarded-Proto", "").lower() == "https":
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")

    def read_json(self, max_body=MAX_BODY):
        length = int(self.headers.get("Content-Length") or 0)
        if length > max_body:
            return None, (413, {"error": "too_large"})
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}, None
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            return None, (400, {"error": "invalid_json"})
        if not isinstance(data, dict):
            return None, (400, {"error": "invalid_json"})
        return data, None

    def bearer(self):
        auth = self.headers.get("Authorization", "")
        return auth[7:].strip() if auth.lower().startswith("bearer ") else ""

    def base_url(self):
        if PUBLIC_BASE_URL:
            return PUBLIC_BASE_URL
        host = self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or "localhost"
        proto = self.headers.get("X-Forwarded-Proto") or "http"
        return "%s://%s" % (proto, host)

    # -- routing
    def do_OPTIONS(self):
        self.send_response(204)
        self._headers("text/plain", 0)
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path, qs = parsed.path, parse_qs(parsed.query)
        if path == "/proxy":
            self.proxy(qs)
        elif path == "/app" or path.startswith("/app/"):
            self.serve_web_app(path, "/app", "abra-owntv-web")
        elif path == "/xbox" or path.startswith("/xbox/"):
            self.serve_web_app(path, "/xbox", "abra-owntv-xbox")
        elif path == "/lg" or path.startswith("/lg/"):
            self.serve_web_app(path, "/lg", "abra-iptv-lg")
        elif path in ("/", "/index.html"):
            body = PAGE.encode("utf-8")
            self.send_response(200)
            self._headers("text/html; charset=utf-8", len(body))
            self.end_headers()
            self.wfile.write(body)
        elif path in ("/healthz", "/api/health"):
            self.send_json(200, {"ok": True, "service": "abra-accounts", "time": iso(now())})
        elif path == "/api/qr/status":
            self.qr_status((qs.get("code") or [""])[0])
        elif path == "/api/qr/info":
            self.qr_info((qs.get("code") or [""])[0])
        elif path == "/api/me":
            with _lock:
                user = user_for_token(self.bearer())
            if not user:
                return self.send_json(401, {"error": "unauthorized"})
            self.send_json(200, {"identifier": user["identifier"], "userId": user["id"],
                                 "user": public_user(user)})
        elif path == "/api/sync":
            with _lock:
                user = user_for_token(self.bearer())
                if not user:
                    return self.send_json(401, {"error": "unauthorized"})
                sync = user["sync"]
                devices = [d for d in (user.get("devices") or {}).values() if d.get("name")]
                device_name = (max(devices, key=lambda d: d.get("lastSeenAt", 0))["name"]
                               if devices else None)
                self.send_json(200, {"data": sync["data"], "version": sync["version"],
                                     "deviceName": device_name,
                                     "updatedAt": iso(sync["updatedAt"]) if sync["updatedAt"] else None})
        else:
            self.send_json(404, {"error": "not_found"})

    # IPTV Web/PWA hosted here at /app (Safari) and the separate Xbox site
    # at /xbox (Edge + controller), both on Faisal's own server.
    # Files are fetched from the public abra-updates repo and cached briefly,
    # so web updates publish once and appear here; accounts/QR/healthz above
    # are untouched. Whitelist only — no path traversal, no user data.
    _web_cache = {}
    def serve_web_app(self, path, mount="/app", repo_dir="abra-owntv-web"):
        import urllib.request
        if path == mount:
            # Relative asset paths (./styles.css etc.) only resolve under
            # /app/; serving the page at /app made Safari look for
            # /styles.css and render unstyled.
            self.send_response(302)
            self.send_header("Location", mount + "/")
            self.send_header("Content-Length", "0")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        name = path[len(mount) + 1:] if path.startswith(mount + "/") else ""
        if name in ("", "index.html"):
            name = "index.html"
        types = {"index.html": "text/html; charset=utf-8", "app.js": "text/javascript",
                 "account.js": "text/javascript", "shim.js": "text/javascript",
                 "sw.js": "text/javascript", "styles.css": "text/css",
                 "manifest.webmanifest": "application/manifest+json",
                 "webos.js": "text/javascript", "gamepad.js": "text/javascript",
                 "hls.min.js": "text/javascript", "qrcode.min.js": "text/javascript",
                 "version.json": "application/json",
                 "icon.svg": "image/svg+xml"}
        if name not in types:
            return self.send_json(404, {"error": "not_found"})
        cache_key = repo_dir + "/" + name
        cached = self._web_cache.get(cache_key)
        if not cached or name == "version.json" or now() - cached[0] > 300:
            try:
                url = ("https://raw.githubusercontent.com/Ftygfff6/abra-updates"
                       "/main/" + repo_dir + "/" + name)
                with urllib.request.urlopen(url, timeout=20) as r:
                    cached = (now(), r.read())
                self._web_cache[cache_key] = cached
            except Exception:
                if not cached:
                    return self.send_json(502, {"error": "web_app_unavailable"})
        body = cached[1]
        self.send_response(200)
        # The accounts-page CSP (script/style 'unsafe-inline' only) blocked
        # /app/styles.css and /app/*.js, so Safari rendered the web app
        # unstyled. The web app needs its own assets, the hls.js CDN,
        # poster images, streams and addon/subtitle fetches.
        web_csp = ("default-src 'self'; "
                   "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; "
                   "style-src 'self' 'unsafe-inline'; "
                   "img-src 'self' data: https: http:; "
                   "media-src 'self' https: http: blob:; "
                   "connect-src 'self' https: http:; "
                   "worker-src 'self'; manifest-src 'self'; "
                   "frame-src https://www.youtube.com https://www.youtube-nocookie.com; "
                   "font-src 'self' data:; base-uri 'self'; form-action 'self'")
        self._headers(types[name], len(body), csp=web_csp)
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        path = urlparse(self.path).path
        ip = self.client_ip()
        if path in ("/api/register", "/api/login"):
            if rate_limited("auth:" + ip, 30, 300):
                return self.send_json(429, {"error": "rate_limited"})
            body, err = self.read_json()
            if err:
                return self.send_json(*err)
            self.auth(path == "/api/register", body)
        elif path == "/api/recover":
            if rate_limited("recover:" + ip, 10, 300):
                return self.send_json(429, {"error": "rate_limited"})
            body, err = self.read_json()
            if err:
                return self.send_json(*err)
            self.recover(body)
        elif path == "/api/recovery-code":
            if rate_limited("recovery-code:" + ip, 20, 300):
                return self.send_json(429, {"error": "rate_limited"})
            body, err = self.read_json()
            if err:
                return self.send_json(*err)
            self.recovery_code()
        elif path in ("/api/device/identify", "/api/device/recover",
                      "/api/device/bind", "/api/device/unbind"):
            if rate_limited("device:" + ip, 20, 300):
                return self.send_json(429, {"error": "rate_limited"})
            body, err = self.read_json()
            if err:
                return self.send_json(*err)
            self.device(path.rsplit("/", 1)[1], body)
        elif path == "/api/qr/start":
            if rate_limited("qrstart:" + ip, 60, 300):
                return self.send_json(429, {"error": "rate_limited"})
            body, err = self.read_json()
            if err:
                return self.send_json(*err)
            self.qr_start(body)
        elif path == "/api/proxy-token":
            body, err = self.read_json()
            if err: return self.send_json(*err)
            with _lock:
                user = user_for_token(self.bearer())
                if not user: return self.send_json(401, {"error": "unauthorized"})
                tok, exp = mint_proxy_token(user["id"])
            self.send_json(200, {"token": tok, "expiresAt": exp})
        elif path == "/api/logout":
            body, err = self.read_json()
            if err:
                return self.send_json(*err)
            with _lock:
                db = load_db()
                db["sessions"].pop(token_hash(self.bearer()), None)
                save_db()
            self.send_json(200, {"ok": True})
        else:
            self.send_json(404, {"error": "not_found"})

    def do_PUT(self):
        path = urlparse(self.path).path
        if path != "/api/sync":
            return self.send_json(404, {"error": "not_found"})
        if rate_limited("sync:" + self.client_ip(), 600, 300):
            return self.send_json(429, {"error": "rate_limited"})
        body, err = self.read_json(MAX_SYNC_BODY)
        if err:
            return self.send_json(*err)
        data = body.get("data")
        base_version = body.get("baseVersion")
        if not isinstance(data, dict) or not isinstance(base_version, int):
            return self.send_json(400, {"error": "invalid_sync_payload"})
        if len(json.dumps(data, ensure_ascii=False).encode("utf-8")) > MAX_SYNC_DATA:
            return self.send_json(413, {"error": "too_large"})
        with _lock:
            user = user_for_token(self.bearer())
            if not user:
                return self.send_json(401, {"error": "unauthorized"})
            sync = user["sync"]
            if base_version != sync["version"]:
                return self.send_json(409, {"error": "version_conflict",
                                            "version": sync["version"],
                                            "updatedAt": iso(sync["updatedAt"]) if sync["updatedAt"] else None})
            # Never let a client that does not know a key wipe it: any
            # top-level key that is non-empty in the stored snapshot but
            # missing/empty in the incoming one is preserved, unless the
            # client explicitly lists it in "__deletedKeys". (A Legacy
            # build once uploaded a snapshot without the subscription
            # keys and erased them from the account.)
            old = sync.get("data") or {}
            deleted = set(data.pop("__deletedKeys", None) or [])
            for key, value in old.items():
                if key in deleted:
                    continue
                incoming = data.get(key)
                if value and not incoming:
                    data[key] = value
            # Rolling server-side history of previous snapshots (never
            # returned by the API) so an accidental wipe is recoverable.
            history = user.setdefault("syncHistory", [])
            if old:
                history.append({"version": sync["version"],
                                "updatedAt": sync.get("updatedAt"),
                                "data": old})
                del history[:-5]
            sync["data"] = data
            sync["version"] += 1
            sync["updatedAt"] = now()
            save_db()
            self.send_json(200, {"version": sync["version"], "updatedAt": iso(sync["updatedAt"])})


    def proxy(self, qs):
        url = (qs.get("u") or [""])[0]
        tok = (qs.get("t") or [""])[0]
        if not valid_proxy_token(tok):
            return self.send_json(401, {"error": "proxy_unauthorized"})
        if rate_limited("proxy:" + tok.split(".")[1][:16], 3000, 300):
            return self.send_json(429, {"error": "rate_limited"})
        opener = urllib.request.build_opener(_NoRedirect)
        for _hop in range(6):
            if not public_url_ok(url):
                return self.send_json(403, {"error": "blocked_target"})
            headers = {"User-Agent": self.headers.get("User-Agent") or "Mozilla/5.0",
                       "Accept": "*/*"}
            if self.headers.get("Range"): headers["Range"] = self.headers["Range"]
            req = urllib.request.Request(url, headers=headers)
            try:
                resp = opener.open(req, timeout=25)
            except urllib.error.HTTPError as e:
                if e.code in (301, 302, 303, 307, 308) and e.headers.get("Location"):
                    url = urljoin(url, e.headers["Location"]); continue
                resp = e
            except Exception:
                return self.send_json(502, {"error": "upstream_unreachable"})
            break
        else:
            return self.send_json(502, {"error": "too_many_redirects"})
        ctype = resp.headers.get("Content-Type") or "application/octet-stream"
        is_playlist = ("mpegurl" in ctype or urlparse(url).path.lower().endswith((".m3u8", ".m3u")))
        try:
            if is_playlist or resp.status != 200:
                body = resp.read(PROXY_MAX_TEXT + 1)
                if len(body) > PROXY_MAX_TEXT:
                    return self.send_json(413, {"error": "too_large"})
                if is_playlist and body.lstrip().startswith(b"#EXTM3U"):
                    text = body.decode("utf-8", "replace")
                    out = []
                    for line in text.splitlines():
                        st = line.strip()
                        if st and not st.startswith("#"):
                            absu = urljoin(url, st)
                            line = self.base_url() + "/proxy?t=%s&u=%s" % (quote(tok, safe=""), quote(absu, safe=""))
                        elif 'URI="' in line:
                            def _rw(m):
                                return 'URI="' + self.base_url() + '/proxy?t=%s&u=%s"' % (quote(tok, safe=""),
                                        quote(urljoin(url, m.group(1)), safe=""))
                            line = re.sub(r'URI="([^"]+)"', _rw, line)
                        out.append(line)
                    body = ("\n".join(out) + "\n").encode()
                    ctype = "application/vnd.apple.mpegurl"
                self.send_response(resp.status)
                self._headers(ctype, len(body))
                self.end_headers(); self.wfile.write(body); return
            # stream (segments/audio/video/subtitles): chunked pass-through
            length = resp.headers.get("Content-Length")
            self.send_response(resp.status)
            self.send_header("Content-Type", ctype)
            if length and int(length) <= PROXY_MAX_STREAM:
                self.send_header("Content-Length", length)
            if resp.headers.get("Content-Range"):
                self.send_header("Content-Range", resp.headers["Content-Range"])
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            sent = 0
            while sent <= PROXY_MAX_STREAM:
                chunk = resp.read(262144)
                if not chunk: break
                sent += len(chunk); self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            try: resp.close()
            except Exception: pass

    # -- endpoints
    def auth(self, is_register, body):
        ident = normalize_identifier(body.get("identifier"))
        password = str(body.get("password") or "")
        if not ident:
            return self.send_json(400, {"error": "invalid_identifier"})
        if len(password) < 8 or len(password) > 256:
            return self.send_json(400, {"error": "weak_password"})
        with _lock:
            cleanup()
            db = load_db()
            user = db["users"].get(ident)
            recovery_code = None
            if is_register:
                if user:
                    return self.send_json(409, {"error": "identifier_taken"})
                user = {
                    "id": secrets.token_hex(16),
                    "identifier": ident,
                    "passwordHash": hash_password(password),
                    "createdAt": now(),
                    "sync": {"data": json.loads(json.dumps(DEFAULT_DATA)),
                             "version": 0, "updatedAt": 0},
                }
                recovery_code = set_recovery_code(user)
                db["users"][ident] = user
                save_db()
            else:
                if not user:
                    verify_password(password, _DUMMY_HASH)  # equalise timing
                    return self.send_json(401, {"error": "invalid_credentials"})
                if not verify_password(password, user["passwordHash"]):
                    return self.send_json(401, {"error": "invalid_credentials"})
            if body.get("deviceCode"):
                bind_device(user, body.get("deviceCode"), body.get("deviceName") or "")
                save_db()
            qr_approved, qr_error = approve_qr(body.get("qrCode"), user["id"])
            token = create_session(user["id"], body.get("deviceName") or "web")
            resp = {"token": token, "identifier": ident, "userId": user["id"],
                    "user": public_user(user), "qrApproved": qr_approved}
            if qr_error:
                resp["qrError"] = qr_error
            if recovery_code:
                resp["recoveryCode"] = recovery_code  # shown once; only its hash is stored
            self.send_json(201 if is_register else 200, resp)

    def recover(self, body):
        # The recovery code alone identifies the account: someone who forgot
        # the email/username (and the password) only needs the code they
        # saved at registration plus a new password. `identifier` is still
        # accepted optionally for compatibility with older clients; when it
        # is sent it must match the account the code belongs to.
        ident = normalize_identifier(body.get("identifier"))
        code = normalize_recovery_code(body.get("recoveryCode"))
        new_password = str(body.get("newPassword") or "")
        if len(new_password) < 8 or len(new_password) > 256:
            return self.send_json(400, {"error": "weak_password"})
        if ident and rate_limited("recover-id:" + ident, 10, 900):
            return self.send_json(429, {"error": "rate_limited"})
        idx = recovery_index(code)
        if idx and rate_limited("recover-code:" + idx, 10, 900):
            return self.send_json(429, {"error": "rate_limited"})
        with _lock:
            cleanup()
            db = load_db()
            user = None
            verified = False
            if code and idx:
                # New codes carry a hash index: direct lookup, then the
                # PBKDF2 hash verifies the code before anything changes.
                for candidate in db["users"].values():
                    if candidate.get("recoveryIndex") == idx:
                        user = candidate
                        break
                if user is None:
                    # Codes issued before the index existed: verify against
                    # each legacy account (rate limits above bound this).
                    for candidate in db["users"].values():
                        if candidate.get("recoveryIndex"):
                            continue
                        stored = candidate.get("recoveryHash")
                        if stored and verify_password(code, stored):
                            user = candidate
                            verified = True
                            break
            if user is None:
                verify_password(code or "x", _DUMMY_HASH)  # equalise timing
                return self.send_json(401, {"error": "invalid_recovery"})
            if ident and ident != user.get("identifier"):
                return self.send_json(401, {"error": "invalid_recovery"})
            stored = user.get("recoveryHash")
            if not verified and (not stored or not verify_password(code, stored)):
                return self.send_json(401, {"error": "invalid_recovery"})
            user["passwordHash"] = hash_password(new_password)
            new_code = set_recovery_code(user)  # old code dies here
            # A password reset signs every device out.
            db["sessions"] = {k: v for k, v in db["sessions"].items()
                              if v.get("userId") != user["id"]}
            save_db()
            self.send_json(200, {"ok": True, "identifier": user["identifier"],
                                 "user": public_user(user),
                                 "recoveryCode": new_code})

    def recovery_code(self):
        """Signed-in user (incl. accounts made before recovery codes) mints a fresh code."""
        with _lock:
            user = user_for_token(self.bearer())
            if not user:
                return self.send_json(401, {"error": "unauthorized"})
            code = set_recovery_code(user)
            save_db()
            self.send_json(200, {"ok": True, "recoveryCode": code})

    def device(self, action, body):
        """Bound-device identify / recover / bind / unbind.

        The device code is a stable secret the app keeps on that device;
        presenting it proves "this is the registered screen", so identify
        reveals the account email and recover resets the password.
        """
        raw = body.get("deviceCode")
        h = device_hash(raw)
        if action in ("bind", "unbind"):
            with _lock:
                user = user_for_token(self.bearer())
                if not user:
                    return self.send_json(401, {"error": "unauthorized"})
                if not h:
                    return self.send_json(400, {"error": "invalid_device_code"})
                if action == "bind":
                    bind_device(user, raw, body.get("deviceName") or "")
                else:
                    (user.get("devices") or {}).pop(h, None)
                save_db()
                return self.send_json(200, {"ok": True,
                                            "devices": len(user.get("devices") or {})})
        # identify / recover: no session needed, the device code is the proof
        if h and rate_limited("device-id:" + h, 10, 900):
            return self.send_json(429, {"error": "rate_limited"})
        new_password = str(body.get("newPassword") or "")
        if action == "recover" and (len(new_password) < 8 or len(new_password) > 256):
            return self.send_json(400, {"error": "weak_password"})
        with _lock:
            cleanup()
            user, rec = user_for_device(raw)
            if not user:
                return self.send_json(401, {"error": "unknown_device"})
            rec["lastSeenAt"] = now()
            if action == "identify":
                save_db()
                return self.send_json(200, {"identifier": user["identifier"],
                                            "user": public_user(user),
                                            "deviceName": rec.get("name") or ""})
            # recover from the bound device: new password, fresh recovery
            # code shown once, every session signed out, data untouched.
            db = load_db()
            user["passwordHash"] = hash_password(new_password)
            new_code = set_recovery_code(user)
            db["sessions"] = {k: v for k, v in db["sessions"].items()
                              if v.get("userId") != user["id"]}
            save_db()
            self.send_json(200, {"ok": True, "identifier": user["identifier"],
                                 "user": public_user(user),
                                 "recoveryCode": new_code})

    def qr_start(self, body):
        code = secrets.token_urlsafe(24)
        with _lock:
            cleanup()
            db = load_db()
            db["qr"][token_hash(code)] = {
                "deviceName": str(body.get("deviceName") or "")[:80],
                "deviceHash": device_hash(body.get("deviceCode")),
                "status": "pending", "createdAt": now(),
                "expiresAt": now() + QR_TTL, "userId": None, "claimed": False,
            }
            save_db()
        self.send_json(201, {
            "code": code,
            "qrUrl": "%s/?code=%s" % (self.base_url(), quote(code)),
            "expiresIn": QR_TTL,
        })

    def _qr_record(self, code):
        if not code:
            return None
        return load_db()["qr"].get(token_hash(str(code)))

    def qr_info(self, code):
        with _lock:
            rec = self._qr_record(code)
            if not rec:
                return self.send_json(404, {"status": "invalid"})
            if rec["expiresAt"] <= now() and rec["status"] == "pending":
                return self.send_json(200, {"status": "expired", "deviceName": rec["deviceName"]})
            self.send_json(200, {"status": rec["status"], "deviceName": rec["deviceName"],
                                 "expiresIn": max(0, rec["expiresAt"] - now())})

    def qr_status(self, code):
        if rate_limited("qrstatus:" + self.client_ip(), 600, 300):
            return self.send_json(429, {"error": "rate_limited"})
        with _lock:
            rec = self._qr_record(code)
            if not rec:
                return self.send_json(404, {"status": "invalid"})
            if rec["status"] == "pending" and rec["expiresAt"] <= now():
                rec["status"] = "expired"
                save_db()
                return self.send_json(200, {"status": "expired"})
            if rec["status"] == "expired":
                return self.send_json(200, {"status": "expired"})
            if rec["status"] == "pending":
                return self.send_json(200, {"status": "pending",
                                            "expiresIn": max(0, rec["expiresAt"] - now())})
            # approved: mint the device token exactly once
            if rec.get("claimed"):
                return self.send_json(200, {"status": "approved"})
            rec["claimed"] = True
            user = next((u for u in load_db()["users"].values() if u["id"] == rec["userId"]), None)
            resp = {"status": "approved",
                    "identifier": user["identifier"] if user else None,
                    "user": public_user(user)}
            # One-time delivery of a pending recovery code to the device, so
            # it shows inside the app as well as on the web page. The
            # plaintext copy is deleted here, before the save below, and is
            # never delivered twice; an expired copy is deleted undelivered.
            if user:
                pending = user.pop("pendingRecoveryCode", None)
                if pending and pending.get("expiresAt", 0) > now():
                    resp["recoveryCode"] = pending["code"]
            resp["token"] = create_session(rec["userId"], rec["deviceName"] or "device")
            self.send_json(200, resp)

def main():
    host = os.environ.get("HOST") or "0.0.0.0"
    ports_env = os.environ.get("PORTS") or os.environ.get("PORT") or os.environ.get("SERVER_PORT") or "8080"
    ports = []
    for p in str(ports_env).split(","):
        p = p.strip()
        if p.isdigit() and 1 <= int(p) <= 65535 and int(p) not in ports:
            ports.append(int(p))
    if not ports:
        ports = [8080]
    with _lock:
        load_db()
        save_db()
    servers = []
    for port in ports:
        try:
            srv = ThreadingHTTPServer((host, port), Handler)
        except OSError as e:
            print("abra-accounts: could not bind %s:%d (%s), skipping" % (host, port, e), flush=True)
            continue
        servers.append(srv)
        print("abra-accounts listening on http://%s:%d" % (host, port), flush=True)
    if not servers:
        raise SystemExit("abra-accounts: no port could be bound")
    for srv in servers[1:]:
        threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        servers[0].serve_forever()
    except KeyboardInterrupt:
        pass

if __name__ == "__main__":
    main()
