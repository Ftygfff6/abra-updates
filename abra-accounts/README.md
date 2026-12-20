# Abra IPTV — Accounts / QR login / Sync server

Python 3 standard library only (no dependencies). One file: `server.py`.
Arabic RTL mobile web page built in. Data in one JSON file (`data.json`, chmod 600,
atomic writes) — back that file up; it holds password hashes (PBKDF2-HMAC-SHA256,
600k iterations, per-user salt), session token hashes, QR codes (hashed), and each
account's sync blob. Plaintext passwords/tokens are never stored.

## Run locally
```
PORT=8080 PUBLIC_BASE_URL=https://abra-qr.go.tryaltare.ai python3 server.py
python3 test_local.py        # 94 end-to-end checks, real HTTP (needs node for the page-JS checks)
```

## Deploy on Altare (abra-qr sandbox)
Altare sandboxes have **no systemd** and the main port is SSH. For the web, a port
must be added in the sandbox's **Network** section with an **HTTPS name** pointing at
it; the app must listen on `0.0.0.0` and that port (docs.altare.gg/sandboxes,
docs.altare.gg/platform/connecting).

`install.sh` is self-contained (server embedded gzip+base64, ~15 KB): paste the whole
file into the Altare console terminal for **abra-qr** and press Enter. It installs to
`/root/abra-accounts` (kept across reinstall), writes `start.sh`, starts the server
under nohup with an auto-restart loop on ports `8080,3000,8000,5000,80` plus
`$SERVER_PORT`/`$PORT` if Altare sets them, health-checks itself and prints
`ABRA_QR_READY`. If systemd exists it also installs a unit.
After any sandbox restart: `bash /root/abra-accounts/start.sh`.
If the public link does not open, the HTTPS name points at a different allocated
port: note that port in abra-qr → Network, then
`ABRA_PORTS=<that-port> bash /root/abra-accounts/start.sh`.

Env: `HOST`, `PORT`/`PORTS`/`SERVER_PORT`, `DATA_FILE`, `PUBLIC_BASE_URL`,
`QR_TTL_SECONDS` (default 300), `RECOVERY_PENDING_TTL_SECONDS` (default 7 days).

## Web page (what the account holder sees)
After login the page **displays what is actually saved** — it never asks the
user to type their subscriptions/addons in: the app uploads them
automatically. Subscriptions come from the snapshot's `sources[]` (name +
type + readable host, username/MAC if present; passwords are never shown),
addons from `addons[]` (name + `manifestUrl` + enabled/disabled), plus
counts (subscriptions / addons / continue-watching), last-sync time and
device name when known. Manual entry is a collapsed optional section only:
adding one subscription/addon **merges** it in (manual subscription →
`playlists[]` as `{name,url}`, which the updated client merges into
`sources` and mirrors back; manual addon → appended to `addons[]` as
`{name,manifestUrl,enabled:true}`) and PUTs the whole fetched blob back
with only that one item appended. There is no save button that can empty
or rewrite `sources`, the rich `addons` objects, `coreBackupB64` or any
other key.

## API (for the TV/phone app)
Base: `https://abra-qr.go.tryaltare.ai`

### QR login (first opening: QR front and centre)
1. TV: `POST /api/qr/start` `{"deviceName":"تلفزيون الصالة"}`
   → `201 {"code":"…","qrUrl":"https://…/?code=…","expiresIn":300}`
   Show `qrUrl` as the QR image. Code is single-device, expires in 5 minutes;
   on expiry show it plainly and offer a fresh code (call start again).
2. TV polls every ~2 s: `GET /api/qr/status?code=…`
   → `{"status":"pending","expiresIn":…}` | `{"status":"expired"}` |
     `{"status":"approved","token":"…","identifier":"…","user":{"email":"…","name":"…"}}`
     — **token (and `user`) is delivered exactly once**; later polls return
     `{"status":"approved"}` with no token. If a recovery code was minted
     recently (register / recover / device recover / signed-in mint) the
     same one-time response also carries `"recoveryCode":"XXXX-…"` so the
     code shows **inside the app as well as on the web page**; the app
     should display it once for the user to save. The server keeps that
     one plaintext copy only as `pendingRecoveryCode` until this delivery
     (deleted immediately, never delivered twice) or 7 days pass
     (`RECOVERY_PENDING_TTL_SECONDS`, then deleted undelivered) — plaintext
     never remains after delivery/expiry. Registering without a QR session
     is fine: the pending code is delivered at the first later QR login.
     Store the token on the device; it is the session (90 days).
3. Phone scans QR → web page `/?code=…` → register/login there approves the code.

### Register / login (also usable directly in-app)
`POST /api/register` and `POST /api/login`
`{"identifier":"email or username","password":"…","qrCode":"optional","deviceName":"optional"}`
→ `201/200 {"token":"…","identifier":"…","userId":"…","user":{"email":"…","name":"…"},"qrApproved":true|false}`
(`user.email` is the identifier, `user.name` its part before `@`; for a username
account both are the username. `GET /api/me` returns the same `user` object.)
Errors: `400 invalid_identifier|weak_password` (password ≥ 8),
`401 invalid_credentials`, `409 identifier_taken`, `429 rate_limited`.
If `qrCode` is expired/invalid, auth still succeeds with `"qrApproved":false`
and `"qrError":"expired_code"|"invalid_code"|"already_approved"`.
Register also returns `"recoveryCode":"XXXX-XXXX-XXXX-XXXX"` **once** — show it
to the user to save; its verification copy is only a PBKDF2 hash, login never
re-shows it, and the pending copy above delivers it to the device once.

### Forgot password (recovery code)
`POST /api/recover` `{"recoveryCode":"XXXX-…","newPassword":"…"}` — no email/username
needed, the code alone identifies the account (new codes carry a hash index;
pre-index codes are found by verification scan, rate-limited). `identifier` is
still accepted optionally and must match the code's account.
→ `200 {"ok":true,"identifier":"…","user":{…},"recoveryCode":"<new code, shown once>"}`; the old code dies,
all device sessions are signed out, account data is untouched.
Errors: `401 invalid_recovery` (same for unknown user / wrong code),
`400 weak_password`, `429 rate_limited` (per IP and per identifier).
`POST /api/recovery-code` (Bearer) mints a fresh code for a signed-in user
(kills the previous one) — also how accounts created before recovery codes get one.

### Bound device (stable device code in the app)
The app generates one stable high-entropy `deviceCode` per device (16–128
chars, kept in app storage; only its hash is stored server-side). It binds to
the account when sent with `POST /api/register|login` (`deviceCode`,
`deviceName`) or with `POST /api/qr/start` (bound on QR approval), or anytime
via `POST /api/device/bind` (Bearer); `POST /api/device/unbind` (Bearer)
removes it. Re-binding a device moves it from its previous account.
- `POST /api/device/identify {"deviceCode":"…"}` →
  `200 {"identifier":"…","user":{…},"deviceName":"…"}` — the registered
  screen recognises its account even if the owner forgot the email.
- `POST /api/device/recover {"deviceCode":"…","newPassword":"…"}` →
  `200 {"ok":true,"identifier":"…","user":{…},"recoveryCode":"<new, once>"}`;
  sessions signed out, data untouched.
- Unknown/malformed device → `401 unknown_device`; per-IP and per-device
  rate limits apply. Treat the device code like a password: whoever holds
  it can recover the account, so the app must keep it in private storage.

### Sync (auto-save from inside the app, no save button)
`GET /api/sync` (Bearer) → `{"data":{…},"version":N,"updatedAt":"…|null"}`
`PUT /api/sync` (Bearer) `{"data":{…},"baseVersion":N}` → `{"version":N+1,"updatedAt":"…"}`
- `data` is the account's whole blob, isolated per account, stored and
  returned exactly as the client PUTs it. The current client snapshot
  carries `sources[]` (full subscriptions), rich `addons[]` objects
  (`manifestUrl`, `enabled`, catalogs…), `continue[]`, `abraSettings` and
  `coreBackupB64` (favourites/settings inside); the web page reads those
  keys for display and never rewrites them (see above). Default for a new
  account: `{"playlists":[],"addons":[],"settings":{},"continue":[],"favourites":[]}`
- `GET` also returns `deviceName` (most recently seen bound device, or
  `null`) alongside `data`/`version`/`updatedAt`.
- App flow: on login GET once and apply; on **every** local change (playlist,
  addon, settings, continue watching, favourites) PUT the whole blob debounced
  (~2 s) with the last known version. On `409 version_conflict` (another device
  saved first): GET the newest, merge/apply, PUT again with the new version —
  never silently overwrite. Offline: keep the pending blob and retry on reconnect.
- Size caps: sync request body 18 MB, blob itself 17 MB — a snapshot up to
  ~16 MB is accepted (the client trims above 12 MB); over that `413 too_large`.
  `401 unauthorized` if the token is dead (then show QR login again).

### Misc
`GET /healthz` → `{"ok":true,…}` · `GET /api/me` (Bearer) · `POST /api/logout` (Bearer) ·
`GET /api/qr/info?code=…` → `{status, deviceName, expiresIn}` (used by the web page).

Security: PBKDF2 password hashing, hashed session/QR tokens, per-IP rate limits
(auth 30/5 min, QR start 60/5 min, status/sync 600/5 min — the sync limit is
checked before the body is read), body caps 2.5 MB (18 MB for `PUT /api/sync`),
security headers + HSTS behind HTTPS, no request logging of codes/passwords.
