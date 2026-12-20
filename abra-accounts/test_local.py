#!/usr/bin/env python3
"""Local end-to-end test: starts server.py on a spare port with a temp DB, runs real HTTP requests."""
import copy, json, os, shutil, subprocess, sys, tempfile, time, urllib.request, urllib.error

PORT = 18099
BASE = f"http://127.0.0.1:{PORT}"
results = []

def req(method, path, body=None, token=None):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method,
                               headers={"Content-Type": "application/json",
                                        **({"Authorization": "Bearer " + token} if token else {})})
    try:
        with urllib.request.urlopen(r, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or "{}")

def check(name, cond, detail=""):
    results.append((name, bool(cond), detail))
    print(("PASS" if cond else "FAIL"), name, detail)

tmp = tempfile.mkdtemp()
env = dict(os.environ, PORT=str(PORT), DATA_FILE=os.path.join(tmp, "data.json"),
           PUBLIC_BASE_URL="https://abra-qr.go.tryaltare.ai", QR_TTL_SECONDS="300")
proc = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "server.py")],
                        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
try:
    for _ in range(50):
        try:
            s, b = req("GET", "/healthz"); break
        except Exception:
            time.sleep(0.2)
    check("healthz", s == 200 and b.get("ok"))

    # page
    with urllib.request.urlopen(BASE + "/?code=abc", timeout=10) as resp:
        html = resp.read().decode()
    check("arabic RTL page", 'dir="rtl"' in html and "تسجيل الدخول" in html)
    check("page has forgot-password + recovery code UI",
          "نسيت كلمة المرور" in html and "رمز الاسترجاع" in html and "/api/recover" in html)
    check("page displays saved sources/addons automatically (no manual entry demanded)",
          "syncData.sources" in html or "data.sources" in html)
    check("page reads rich addons via manifestUrl + enabled state",
          "manifestUrl" in html and "مفعّلة" in html and "معطّلة" in html)
    check("page says the app uploads automatically, no need to type it here",
          "يرفعها التطبيق تلقائيًا" in html and "لا حاجة لإدخالها هنا" in html)
    check("page summary counts subscriptions/addons/continue + last sync + device",
          "الاشتراكات:" in html and "تابع المشاهدة" in html
          and "آخر مزامنة" in html and "الجهاز:" in html)
    check("no destructive playlists/addons textareas or save button left",
          'id="playlists"' not in html and 'id="addons"' not in html
          and 'id="saveBtn"' not in html and "itemsToText" not in html
          and "textToItems" not in html)
    check("manual entry is a collapsed optional section only",
          '<details id="manualBox"' in html and "إضافة يدوية (اختياري)" in html
          and 'id="addPlaylistBtn"' in html and 'id="addAddonBtn"' in html)
    check("recover mode hides email field, code alone identifies account",
          'id="identifierFields"' in html and "ما تحتاج إيميلك" in html
          and "body:JSON.stringify({recoveryCode:rc,newPassword:password})" in html)

    # register user A
    s, a = req("POST", "/api/register", {"identifier": "Faisal@Example.com", "password": "secret-pass-1"})
    check("register A (email, case-normalised)", s == 201 and a.get("token") and a["identifier"] == "faisal@example.com", str(s))
    check("register returns user:{email,name}",
          a.get("user") == {"email": "faisal@example.com", "name": "faisal"}, str(a.get("user")))
    rec_code = a.get("recoveryCode") or ""
    check("register returns recovery code once (XXXX-XXXX-XXXX-XXXX)",
          len(rec_code) == 19 and rec_code.count("-") == 3, rec_code[:4] + "…")
    s, dup = req("POST", "/api/register", {"identifier": "faisal@example.com", "password": "secret-pass-1"})
    check("duplicate register rejected 409", s == 409 and dup.get("error") == "identifier_taken", str(s))
    s, weak = req("POST", "/api/register", {"identifier": "x1@example.com", "password": "short"})
    check("weak password rejected", s == 400, str(s))

    # wrong login + unknown user (same error)
    s, bad = req("POST", "/api/login", {"identifier": "faisal@example.com", "password": "wrong-password"})
    check("wrong password 401", s == 401 and bad.get("error") == "invalid_credentials", str(s))
    s, bad2 = req("POST", "/api/login", {"identifier": "nobody@example.com", "password": "whatever-123"})
    check("unknown user 401 same error", s == 401 and bad2.get("error") == "invalid_credentials", str(s))

    # QR flow: TV starts, phone logs in with code, TV polls -> token once only
    s, qr = req("POST", "/api/qr/start", {"deviceName": "تلفزيون الصالة"})
    check("qr/start", s == 201 and qr.get("code") and qr["qrUrl"].startswith("https://abra-qr.go.tryaltare.ai/?code=")
          and qr["expiresIn"] == 300, qr.get("qrUrl", "")[:60])
    code = qr["code"]
    s, st = req("GET", f"/api/qr/status?code={code}")
    check("qr pending before login", st.get("status") == "pending" and "token" not in st)
    s, info = req("GET", f"/api/qr/info?code={code}")
    check("qr/info device name", info.get("deviceName") == "تلفزيون الصالة")
    s, login = req("POST", "/api/login", {"identifier": "faisal@example.com", "password": "secret-pass-1", "qrCode": code})
    check("phone login approves QR", s == 200 and login.get("qrApproved") is True, str(s))
    check("login returns user:{email,name}",
          login.get("user") == {"email": "faisal@example.com", "name": "faisal"}, str(login.get("user")))
    s, st = req("GET", f"/api/qr/status?code={code}")
    tv_token = st.get("token")
    check("qr status approved + token", st.get("status") == "approved" and bool(tv_token)
          and st.get("identifier") == "faisal@example.com")
    check("qr status approved returns user:{email,name} with token",
          st.get("user") == {"email": "faisal@example.com", "name": "faisal"}, str(st.get("user")))
    check("recovery code (registered without QR) delivered to device at first QR login",
          st.get("recoveryCode") == rec_code)
    s, st2 = req("GET", f"/api/qr/status?code={code}")
    check("token delivered once only", st2.get("status") == "approved" and "token" not in st2)
    check("recovery code delivered once only, then gone",
          "recoveryCode" not in st2)
    s, st3 = req("GET", "/api/qr/status?code=not-a-real-code")
    check("invalid code 404", s == 404 and st3.get("status") == "invalid", str(s))

    # sync PUT/GET with TV token, version conflict
    s, sync = req("GET", "/api/sync", token=tv_token)
    check("sync GET defaults", s == 200 and sync["version"] == 0
          and sync["data"] == {"playlists": [], "addons": [], "settings": {}, "continue": [], "favourites": []})
    data_a = {"playlists": [{"name": "اشتراكي", "url": "http://host/get.php?u=1"}],
              "addons": [{"name": "Addon", "url": "https://x/manifest.json"}],
              "settings": {"theme": "black"}, "continue": [{"id": "m1"}], "favourites": ["ch1"]}
    s, put = req("PUT", "/api/sync", {"data": data_a, "baseVersion": 0}, token=tv_token)
    check("sync PUT v0->v1", s == 200 and put["version"] == 1 and put.get("updatedAt"), str(s))
    s, conflict = req("PUT", "/api/sync", {"data": data_a, "baseVersion": 0}, token=tv_token)
    check("stale baseVersion 409", s == 409 and conflict.get("error") == "version_conflict"
          and conflict.get("version") == 1, str(s))
    s, sync = req("GET", "/api/sync", token=login["token"])
    check("sync GET sees saved data (phone token, same account)", sync["data"] == data_a and sync["version"] == 1)
    s, noauth = req("GET", "/api/sync")
    check("sync without token 401", s == 401, str(s))

    # isolation: user B sees nothing of A
    s, breg = req("POST", "/api/register", {"identifier": "second_user", "password": "another-pass-2"})
    check("register B (username)", s == 201 and bool(breg.get("token")), str(s))
    check("username account user:{email,name} both filled",
          breg.get("user") == {"email": "second_user", "name": "second_user"}, str(breg.get("user")))
    s, bsync = req("GET", "/api/sync", token=breg["token"])
    check("account isolation (B empty, v0)", bsync["version"] == 0 and bsync["data"]["playlists"] == [])
    s, bput = req("PUT", "/api/sync", {"data": {"playlists": [{"name": "B", "url": "http://b"}],
          "addons": [], "settings": {}, "continue": [], "favourites": []}, "baseVersion": 0}, token=breg["token"])
    s, async_ = req("GET", "/api/sync", token=tv_token)
    check("B write does not touch A", async_["data"] == data_a and async_["version"] == 1)

    # large snapshot >2 MB (old cap) accepted under the 18 MB sync body limit
    big = dict(data_a, settings={"theme": "black", "padding": "x" * 3_000_000})
    s, put = req("PUT", "/api/sync", {"data": big, "baseVersion": 1}, token=tv_token)
    check("sync PUT >2MB snapshot accepted", s == 200 and put.get("version") == 2, str(s))
    s, sync = req("GET", "/api/sync", token=tv_token)
    check("sync GET returns >2MB snapshot intact",
          s == 200 and sync["version"] == 2
          and len(sync["data"]["settings"]["padding"]) == 3_000_000, str(s))
    s, put = req("PUT", "/api/sync", {"data": data_a, "baseVersion": 2}, token=tv_token)
    check("sync restore small snapshot v2->v3", s == 200 and put.get("version") == 3, str(s))

    # register-with-QR approves too
    s, qr2 = req("POST", "/api/qr/start", {"deviceName": "جوال"})
    s, reg2 = req("POST", "/api/register", {"identifier": "third@example.com",
                                            "password": "third-pass-3", "qrCode": qr2["code"]})
    s, st = req("GET", f"/api/qr/status?code={qr2['code']}")
    check("register approves QR", reg2.get("qrApproved") is True and st.get("status") == "approved" and st.get("token"))
    check("register-with-QR delivers recovery code to the device too",
          bool(reg2.get("recoveryCode")) and st.get("recoveryCode") == reg2.get("recoveryCode"))
    s, st = req("GET", f"/api/qr/status?code={qr2['code']}")
    check("register-with-QR code not delivered twice", "recoveryCode" not in st)

    # expired code: forge expiry directly in DB file is not possible while running;
    # instead verify a login carrying a bogus/expired-style code still logs in but qrApproved=false
    s, login2 = req("POST", "/api/login", {"identifier": "faisal@example.com",
                                           "password": "secret-pass-1", "qrCode": "bogus-code"})
    check("login with invalid QR code: auth ok, qrApproved=false",
          s == 200 and login2.get("qrApproved") is False and login2.get("qrError") == "invalid_code")

    # recovery: wrong code rejected, right code resets + rotates, old code dies
    s, bad = req("POST", "/api/recover", {"recoveryCode": "AAAA-AAAA-AAAA-AAAA",
                                          "newPassword": "new-secret-9"})
    check("wrong recovery code rejected 401", s == 401 and bad.get("error") == "invalid_recovery", str(s))
    s, bad = req("POST", "/api/recover", {"identifier": "nobody@example.com",
                                          "recoveryCode": rec_code, "newPassword": "new-secret-9"})
    check("recovery for unknown user rejected same error",
          s == 401 and bad.get("error") == "invalid_recovery", str(s))
    s, weak = req("POST", "/api/recover", {"identifier": "faisal@example.com",
                                           "recoveryCode": rec_code, "newPassword": "short"})
    check("recovery weak new password rejected, code not consumed", s == 400, str(s))
    # lowercase / no dashes form of the same code also works
    s, rec = req("POST", "/api/recover", {"recoveryCode": rec_code.replace("-", "").lower(),
                                          "newPassword": "new-secret-9"})
    new_code = rec.get("recoveryCode") or ""
    check("code-only recovery returns the account email",
          rec.get("identifier") == "faisal@example.com", str(rec.get("identifier")))
    check("recovery succeeds and returns a NEW code once",
          s == 200 and len(new_code) == 19 and new_code != rec_code, str(s))
    s, old = req("POST", "/api/login", {"identifier": "faisal@example.com", "password": "secret-pass-1"})
    check("old password no longer logs in", s == 401, str(s))
    s, qr_rec = req("POST", "/api/qr/start", {"deviceName": "تلفزيون الصالة"})
    s, newlogin = req("POST", "/api/login", {"identifier": "faisal@example.com",
                                              "password": "new-secret-9", "qrCode": qr_rec["code"]})
    check("login with new password works", s == 200 and bool(newlogin.get("token")), str(s))
    s, st = req("GET", f"/api/qr/status?code={qr_rec['code']}")
    check("recovery's new code delivered to device at next QR login, once",
          st.get("recoveryCode") == new_code)
    s, st = req("GET", f"/api/qr/status?code={qr_rec['code']}")
    check("recovery's new code not delivered twice", "recoveryCode" not in st)
    check("login does not re-show recovery code", "recoveryCode" not in newlogin)
    s, reuse = req("POST", "/api/recover", {"recoveryCode": rec_code, "newPassword": "another-pass-7"})
    check("old recovery code no longer works", s == 401 and reuse.get("error") == "invalid_recovery", str(s))
    s, gone = req("GET", "/api/sync", token=tv_token)
    check("password reset signed out old device sessions", s == 401, str(s))
    s, sync = req("GET", "/api/sync", token=newlogin["token"])
    check("account data intact after recovery", sync["data"] == data_a and sync["version"] == 3)
    # signed-in user can mint a fresh code (covers pre-recovery-code accounts)
    s, mint = req("POST", "/api/recovery-code", {}, token=newlogin["token"])
    check("signed-in mint recovery code", s == 200 and len(mint.get("recoveryCode") or "") == 19, str(s))
    s, reuse2 = req("POST", "/api/recover", {"identifier": "faisal@example.com",
                                             "recoveryCode": new_code, "newPassword": "another-pass-7"})
    check("minting killed the previous code", s == 401, str(s))
    s, noauth2 = req("POST", "/api/recovery-code", {})
    check("mint without token 401", s == 401, str(s))
    s, qr_mint = req("POST", "/api/qr/start", {"deviceName": "تلفزيون الصالة"})
    s, lg_mint = req("POST", "/api/login", {"identifier": "faisal@example.com",
                                            "password": "new-secret-9", "qrCode": qr_mint["code"]})
    s, st = req("GET", f"/api/qr/status?code={qr_mint['code']}")
    check("minted code delivered to device at next QR login, once",
          st.get("recoveryCode") == mint.get("recoveryCode"))
    s, st = req("GET", f"/api/qr/status?code={qr_mint['code']}")
    check("minted code not delivered twice", "recoveryCode" not in st)

    # device code: QR start carries it, approval binds it to the account
    tv_device = "tv-device-code-0123456789abcdef"
    s, qr3 = req("POST", "/api/qr/start", {"deviceName": "شاشة الصالة", "deviceCode": tv_device})
    s, lg3 = req("POST", "/api/login", {"identifier": "faisal@example.com",
                                        "password": "new-secret-9", "qrCode": qr3["code"]})
    check("QR login with device code approves", lg3.get("qrApproved") is True, str(s))
    s, ident = req("POST", "/api/device/identify", {"deviceCode": tv_device})
    check("bound device identifies account email",
          s == 200 and ident.get("identifier") == "faisal@example.com"
          and ident.get("user") == {"email": "faisal@example.com", "name": "faisal"}, str(s))
    s, unk = req("POST", "/api/device/identify", {"deviceCode": "unknown-device-0123456789"})
    check("unknown device rejected", s == 401 and unk.get("error") == "unknown_device", str(s))
    s, badfmt = req("POST", "/api/device/identify", {"deviceCode": "short"})
    check("malformed device code rejected", s == 401, str(s))
    # recover from the bound device (forgot email + password)
    s, drec = req("POST", "/api/device/recover",
                  {"deviceCode": tv_device, "newPassword": "device-pass-5"})
    check("device recover resets password + shows email + new recovery code",
          s == 200 and drec.get("identifier") == "faisal@example.com"
          and len(drec.get("recoveryCode") or "") == 19, str(s))
    s, lg4 = req("POST", "/api/login", {"identifier": "faisal@example.com", "password": "device-pass-5"})
    check("login with device-recovered password", s == 200 and bool(lg4.get("token")), str(s))
    s, gone2 = req("GET", "/api/sync", token=newlogin["token"])
    check("device recover signed out old sessions", s == 401, str(s))
    s, sync = req("GET", "/api/sync", token=lg4["token"])
    check("data intact after device recover", sync["data"] == data_a and sync["version"] == 3)
    # direct login binds a phone device; re-binding moves it to the new account
    phone_device = "phone-device-code-0123456789ab"
    s, lg5 = req("POST", "/api/login", {"identifier": "second_user", "password": "another-pass-2",
                                        "deviceCode": phone_device, "deviceName": "جوالي"})
    s, ident = req("POST", "/api/device/identify", {"deviceCode": phone_device})
    check("login binds device to account", ident.get("identifier") == "second_user", str(s))
    s, bind = req("POST", "/api/device/bind",
                  {"deviceCode": phone_device, "deviceName": "جوالي"}, token=lg4["token"])
    s, ident = req("POST", "/api/device/identify", {"deviceCode": phone_device})
    check("re-bind moves device to the other account",
          bind.get("ok") is True and ident.get("identifier") == "faisal@example.com", str(s))
    s, unbind = req("POST", "/api/device/unbind", {"deviceCode": phone_device}, token=lg4["token"])
    s, ident = req("POST", "/api/device/identify", {"deviceCode": phone_device})
    check("unbind removes device", unbind.get("ok") is True and s == 401, str(s))
    s, noauth3 = req("POST", "/api/device/bind", {"deviceCode": phone_device})
    check("bind without token 401", s == 401, str(s))

    # rich client snapshot (sources/addons/continue/coreBackupB64) must
    # survive a manual add from the page completely untouched
    s, rich_reg = req("POST", "/api/register", {"identifier": "rich@example.com",
                                                "password": "rich-pass-1"})
    rich = {
        "sources": [
            {"name": "اشتراكي الرئيسي", "type": "xtream",
             "url": "http://host.example:8080", "username": "u1",
             "password": "p1-secret", "mac": "00:1A:2B:3C:4D:5E",
             "extra": {"keep": [1, 2]}},
            {"name": "M3U list", "type": "m3u",
             "url": "https://lists.example/x.m3u?username=a&password=b-secret"}],
        "addons": [
            {"name": "Addon One", "manifestUrl": "https://a.example/manifest.json",
             "enabled": True, "catalogs": [{"id": "movie"}], "resources": ["catalog"]},
            {"name": "Addon Two", "manifestUrl": "https://b.example/manifest.json",
             "enabled": False, "config": {"k": "v"}}],
        "continue": [{"id": "m1", "pos": 42}],
        "abraSettings": {"theme": "black"},
        "coreBackupB64": "QkFDS1VQ",
        "playlists": [{"name": "مرآة", "url": "http://host.example:8080"}],
        "favourites": ["ch1"], "deviceName": "تلفزيون الصالة"}
    s, put = req("PUT", "/api/sync", {"data": rich, "baseVersion": 0}, token=rich_reg["token"])
    check("rich client snapshot PUT accepted", s == 200 and put.get("version") == 1, str(s))
    s, sync = req("GET", "/api/sync", token=rich_reg["token"])
    check("rich snapshot GET intact (sources/addons/coreBackupB64)",
          sync["data"] == rich and sync["version"] == 1)
    # run the page's own pure JS (extracted from the served HTML) in node:
    # display rows + manual merges, exactly as the browser would
    pure = html.split("// __PURE_START__")[1].split("// __PURE_END__")[0]
    harness = pure + """
var data = JSON.parse(process.argv[1]);
var out = {sourceRows: sourceRows(data), addonRows: addonRows(data),
           counts: summaryCounts(data)};
out.addedPlaylist = mergeManualPlaylist(data, "يدوي", "http://manual.example/get.php?u=9");
out.addedAddon = mergeManualAddon(data, "Manual Addon", "https://manual.example/manifest.json");
out.dupPlaylist = mergeManualPlaylist(data, "تكرار", "http://manual.example/get.php?u=9");
out.dupAddon = mergeManualAddon(data, "تكرار", "https://a.example/manifest.json");
out.data = data;
console.log(JSON.stringify(out));
"""
    node = shutil.which("node")
    check("node available to exercise the page JS", bool(node))
    proc_js = subprocess.run([node, "-e", harness, json.dumps(rich)],
                             capture_output=True, text=True, timeout=20)
    js = json.loads(proc_js.stdout or "{}")
    check("page JS sourceRows: names + type + readable host, no password shown",
          [r["name"] for r in js.get("sourceRows", [])] == ["اشتراكي الرئيسي", "M3U list"]
          and "Xtream" in js["sourceRows"][0]["detail"]
          and "http://host.example:8080" in js["sourceRows"][0]["detail"]
          and "p1-secret" not in json.dumps(js["sourceRows"])
          and "b-secret" not in json.dumps(js["sourceRows"]),
          proc_js.stderr[:200])
    check("page JS addonRows: name + manifestUrl + enabled/disabled",
          js.get("addonRows") == [
              {"name": "Addon One", "detail": "https://a.example/manifest.json", "enabled": True},
              {"name": "Addon Two", "detail": "https://b.example/manifest.json", "enabled": False}])
    check("page JS counts: subscriptions/addons/continue",
          js.get("counts") == {"sources": 2, "addons": 2, "continueWatching": 1},
          str(js.get("counts")))
    check("page JS manual merge appends, duplicates refused",
          js.get("addedPlaylist") is True and js.get("addedAddon") is True
          and js.get("dupPlaylist") is False and js.get("dupAddon") is False)
    merged = js.get("data") or {}
    check("page JS merge leaves sources/rich addons/coreBackupB64/continue untouched",
          merged.get("sources") == rich["sources"]
          and merged.get("addons", [])[:2] == rich["addons"]
          and merged.get("coreBackupB64") == rich["coreBackupB64"]
          and merged.get("continue") == rich["continue"]
          and merged.get("abraSettings") == rich["abraSettings"]
          and merged.get("favourites") == rich["favourites"])
    check("manual items written in client-accepted shapes",
          merged.get("playlists") == rich["playlists"] + [
              {"name": "يدوي", "url": "http://manual.example/get.php?u=9"}]
          and merged.get("addons", [])[2] == {
              "name": "Manual Addon",
              "manifestUrl": "https://manual.example/manifest.json",
              "enabled": True})
    # the page PUTs the whole fetched blob back: simulate that exact save
    s, put = req("PUT", "/api/sync", {"data": merged, "baseVersion": 1}, token=rich_reg["token"])
    check("page manual-add save PUT accepted", s == 200 and put.get("version") == 2, str(s))
    s, sync = req("GET", "/api/sync", token=rich_reg["token"])
    check("after page save: rich snapshot still byte-identical where untouched",
          sync["data"]["sources"] == rich["sources"]
          and sync["data"]["addons"][:2] == rich["addons"]
          and sync["data"]["coreBackupB64"] == rich["coreBackupB64"]
          and sync["data"]["continue"] == rich["continue"]
          and sync["data"] == merged)

    # device-recover code is pending too: consume it via QR before the
    # plaintext scan below, proving delivery deletes it from the DB
    s, qr_drec = req("POST", "/api/qr/start", {"deviceName": "شاشة الصالة"})
    s, lg_drec = req("POST", "/api/login", {"identifier": "faisal@example.com",
                                            "password": "device-pass-5", "qrCode": qr_drec["code"]})
    s, st = req("GET", f"/api/qr/status?code={qr_drec['code']}")
    check("device-recover code delivered to device at next QR login, once",
          st.get("recoveryCode") == drec.get("recoveryCode"))
    s, st = req("GET", f"/api/qr/status?code={qr_drec['code']}")
    check("device-recover code not delivered twice", "recoveryCode" not in st)

    for ident, pw, reg in (("second_user", "another-pass-2", breg),
                           ("rich@example.com", "rich-pass-1", rich_reg)):
        s, qr_p = req("POST", "/api/qr/start", {"deviceName": "جهاز"})
        s, lg_p = req("POST", "/api/login", {"identifier": ident, "password": pw,
                                             "qrCode": qr_p["code"]})
        s, st = req("GET", f"/api/qr/status?code={qr_p['code']}")
        check(f"pending code for {ident} delivered once via QR",
              st.get("recoveryCode") == reg.get("recoveryCode"))

    # password / recovery codes never stored in plaintext
    raw = open(os.path.join(tmp, "data.json"), encoding="utf-8").read()
    check("no plaintext password / token / recovery code in DB",
          "secret-pass-1" not in raw and "new-secret-9" not in raw and tv_token not in raw
          and rec_code not in raw and rec_code.replace("-", "") not in raw
          and new_code not in raw and (mint.get("recoveryCode") or "x") not in raw
          and (drec.get("recoveryCode") or "x") not in raw
          and "pendingRecoveryCode" not in raw
          and tv_device not in raw and phone_device not in raw and "devices" in raw
          and "pbkdf2-sha256$600000$" in raw and "recoveryHash" in raw)
finally:
    proc.terminate()
    try:
        out, _ = proc.communicate(timeout=5)
    except Exception:
        proc.kill(); out = ""
    print("--- server output ---"); print(out.strip())

# expired QR with a 1-second TTL server
env2 = dict(env, PORT=str(PORT + 1), DATA_FILE=os.path.join(tmp, "data2.json"), QR_TTL_SECONDS="2",
            RECOVERY_PENDING_TTL_SECONDS="1")
proc = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(__file__), "server.py")],
                        env=env2, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
BASE = f"http://127.0.0.1:{PORT + 1}"
try:
    for _ in range(50):
        try:
            req("GET", "/healthz"); break
        except Exception:
            time.sleep(0.2)
    s, qr = req("POST", "/api/qr/start", {"deviceName": "TV"})
    time.sleep(2.3)
    s, st = req("GET", f"/api/qr/status?code={qr['code']}")
    check("expired QR code -> status expired, no token", st.get("status") == "expired" and "token" not in st)
    req("POST", "/api/register", {"identifier": "exp@example.com", "password": "expiry-pass-1"})
    s, lg = req("POST", "/api/login", {"identifier": "exp@example.com", "password": "expiry-pass-1", "qrCode": qr["code"]})
    check("login with expired QR: qrApproved=false, qrError=expired_code",
          lg.get("qrApproved") is False and lg.get("qrError") == "expired_code")
    # pending recovery code expires undelivered and its plaintext is purged:
    # exp@example.com registered above with a 1-second pending window
    time.sleep(1.3)
    s, qr = req("POST", "/api/qr/start", {"deviceName": "TV"})
    s, lg = req("POST", "/api/login", {"identifier": "exp@example.com",
                                       "password": "expiry-pass-1", "qrCode": qr["code"]})
    s, st = req("GET", f"/api/qr/status?code={qr['code']}")
    check("expired pending recovery code is not delivered",
          st.get("status") == "approved" and bool(st.get("token"))
          and "recoveryCode" not in st, str(st))
    raw2 = open(os.path.join(tmp, "data2.json"), encoding="utf-8").read()
    check("expired pending plaintext purged from DB",
          "pendingRecoveryCode" not in raw2)
finally:
    proc.terminate()

failed = [r for r in results if not r[1]]
print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
sys.exit(1 if failed else 0)
