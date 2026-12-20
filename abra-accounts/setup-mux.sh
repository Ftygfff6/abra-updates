#!/bin/bash
# Abra mux setup for the Altare abra-qr sandbox.
#
# Problem: the sandbox has ONE allocated port (25672). SSH holds it, and the
# HTTPS name (abra-qr-a96k.go.altare.global) forwards to that same port, so
# the accounts app on 8080 is unreachable from outside.
#
# Fix: move sshd to 127.0.0.1:2222 and put mux.py on 25672. It routes by the
# first bytes: "SSH-" -> sshd:2222, anything else -> app:8080. Both SSH and
# HTTPS then work on the single allocated port. No payment, no upgrade.
#
# Safety order (nothing is touched until every check passes):
#   1. app must answer http://127.0.0.1:8080/healthz
#   2. mux.py is downloaded and its SHA-256 verified, then byte-compiled
#   3. a NEW sshd is configured on 127.0.0.1:2222 (host keys generated here,
#      authorized_keys copied from ~/.ssh/authorized_keys if present) and
#      verified to answer with an SSH banner on 2222
#   4. only then is the original sshd on 25672 stopped (its command line is
#      saved first so it can be relaunched if the mux fails its tests)
#   5. mux starts under a restart loop; healthz and SSH are tested THROUGH
#      25672; on failure the mux is stopped and the original sshd relaunched
# The Altare console terminal does not depend on SSH, so it stays available
# throughout. After a sandbox restart the original sshd returns on 25672:
# just run this script again.
#
# Prints ABRA_MUX_READY on success, or the exact failure reason.
set -u

DIR="/root/abra-accounts"
[ -w /root ] || DIR="$HOME/abra-accounts"
SSH_DIR="$DIR/ssh"
MUX_URL="${ABRA_MUX_URL:-https://raw.githubusercontent.com/Ftygfff6/abra-updates/main/abra-accounts/mux.py}"
MUX_SHA256="44ca97dd4c5ddfad59f39cdf7e8197cd9ac10c64b6a96dc2a9bc77eb73f55b45"
APP_PORT=8080
MUX_PORT=25672
SSHD_PORT=2222

mkdir -p "$DIR" "$SSH_DIR"
chmod 700 "$SSH_DIR" 2>/dev/null || true

fail() { echo "ABRA_MUX_FAILED: $1"; exit 1; }
step() { echo "== $1"; }

# --- small python helpers -------------------------------------------------
py() { python3 - "$@"; }

banner_ok() { # port -> 0 if an SSH banner answers
  py "$1" <<'EOF'
import socket, sys
port = int(sys.argv[1])
try:
    s = socket.create_connection(("127.0.0.1", port), timeout=4)
    s.sendall(b"SSH-2.0-abra-check\r\n")
    s.settimeout(4)
    data = s.recv(256)
    s.close()
    sys.exit(0 if data.startswith(b"SSH-") else 1)
except OSError:
    sys.exit(1)
EOF
}

health_ok() { # port -> 0 if /healthz answers 200
  py "$1" <<'EOF'
import sys, urllib.request
port = int(sys.argv[1])
try:
    with urllib.request.urlopen("http://127.0.0.1:%d/healthz" % port, timeout=4) as r:
        sys.exit(0 if r.status == 200 else 1)
except Exception:
    sys.exit(1)
EOF
}

port_free() { # port -> 0 if nothing accepts on it
  py "$1" <<'EOF'
import socket, sys
s = socket.socket()
s.settimeout(1)
rc = s.connect_ex(("127.0.0.1", int(sys.argv[1])))
s.close()
sys.exit(0 if rc != 0 else 1)
EOF
}

listener_pid() { # port -> pid of listener, empty if unknown/none
  local port="$1" pid=""
  if command -v ss >/dev/null 2>&1; then
    pid=$(ss -ltnpH "sport = :$port" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  fi
  if [ -z "$pid" ] && command -v fuser >/dev/null 2>&1; then
    pid=$(fuser -n tcp "$port" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' | head -1)
  fi
  if [ -z "$pid" ] && command -v lsof >/dev/null 2>&1; then
    pid=$(lsof -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | head -1)
  fi
  if [ -z "$pid" ] && command -v netstat >/dev/null 2>&1; then
    pid=$(netstat -ltnp 2>/dev/null | awk -v p=":$port" '$4 ~ p"$" {split($7,a,"/"); print a[1]}' | grep -E '^[0-9]+$' | head -1)
  fi
  printf '%s' "$pid"
}

cmdline_of() { # pid -> space-joined cmdline
  [ -n "$1" ] && [ -r "/proc/$1/cmdline" ] && tr '\0' ' ' < "/proc/$1/cmdline" || true
}

# --- 0. already done? -------------------------------------------------------
if health_ok "$MUX_PORT" && banner_ok "$MUX_PORT"; then
  echo "mux already serving SSH+HTTP on $MUX_PORT"
  echo "ABRA_MUX_READY"
  exit 0
fi

# --- 1. prerequisites -------------------------------------------------------
command -v python3 >/dev/null 2>&1 || fail "python3 not found; original sshd untouched"
step "checking accounts app on 127.0.0.1:$APP_PORT"
health_ok "$APP_PORT" || fail "app does not answer http://127.0.0.1:$APP_PORT/healthz; start it first, original sshd untouched"

# --- 2. fetch + verify mux.py ----------------------------------------------
step "downloading mux.py"
py "$MUX_URL" "$DIR/mux.py.tmp" <<'EOF' || true
import sys, urllib.request
url, dest = sys.argv[1], sys.argv[2]
req = urllib.request.Request(url, headers={"User-Agent": "abra-mux-setup"})
with urllib.request.urlopen(req, timeout=20) as r, open(dest, "wb") as f:
    f.write(r.read())
EOF
mux_hash_ok() {
  [ -f "$1" ] && py "$1" "$MUX_SHA256" <<'EOF'
import hashlib, sys
data = open(sys.argv[1], "rb").read()
sys.exit(0 if hashlib.sha256(data).hexdigest() == sys.argv[2] else 1)
EOF
}
if mux_hash_ok "$DIR/mux.py.tmp"; then
  mv "$DIR/mux.py.tmp" "$DIR/mux.py"
else
  rm -f "$DIR/mux.py.tmp"
  SCRIPT_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd || echo "")
  if [ -n "$SCRIPT_DIR" ] && mux_hash_ok "$SCRIPT_DIR/mux.py"; then
    cp "$SCRIPT_DIR/mux.py" "$DIR/mux.py"
    echo "used local mux.py next to this script (hash verified)"
  elif mux_hash_ok "$DIR/mux.py"; then
    echo "download failed but existing $DIR/mux.py hash verified"
  else
    fail "could not download mux.py from $MUX_URL or SHA-256 mismatch; original sshd untouched"
  fi
fi
python3 -m py_compile "$DIR/mux.py" || fail "mux.py does not compile; original sshd untouched"
echo "mux.py verified: sha256 $MUX_SHA256"

# --- 3. sshd on 127.0.0.1:2222 ----------------------------------------------
SSHD_BIN=$(command -v sshd || true)
[ -z "$SSHD_BIN" ] && [ -x /usr/sbin/sshd ] && SSHD_BIN=/usr/sbin/sshd
if [ -z "$SSHD_BIN" ] || ! command -v ssh-keygen >/dev/null 2>&1; then
  step "installing openssh-server"
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    (apt-get update && apt-get install -y --no-install-recommends openssh-server openssh-client) \
      || fail "apt-get install openssh-server failed; original sshd untouched"
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache openssh-server openssh-client \
      || fail "apk add openssh-server failed; original sshd untouched"
  else
    fail "no sshd and no apt-get/apk to install it; original sshd untouched"
  fi
  SSHD_BIN=$(command -v sshd || echo /usr/sbin/sshd)
fi
[ -x "$SSHD_BIN" ] || fail "sshd binary not found after install; original sshd untouched"
command -v ssh-keygen >/dev/null 2>&1 || fail "ssh-keygen not found; original sshd untouched"

# privilege-separation user (created by the package normally)
if ! id sshd >/dev/null 2>&1; then
  useradd -r -s /usr/sbin/nologin -d /run/sshd sshd 2>/dev/null \
    || adduser -S -H -s /sbin/nologin sshd 2>/dev/null \
    || echo "warning: could not create sshd user; sshd may refuse to start"
fi
mkdir -p /run/sshd 2>/dev/null || true

step "preparing sshd on 127.0.0.1:$SSHD_PORT"
for type in ed25519 rsa; do
  key="$SSH_DIR/ssh_host_${type}_key"
  if [ ! -f "$key" ]; then
    if [ "$type" = rsa ]; then
      ssh-keygen -q -t rsa -b 3072 -f "$key" -N '' || fail "host key generation failed ($type); original sshd untouched"
    else
      ssh-keygen -q -t "$type" -f "$key" -N '' || fail "host key generation failed ($type); original sshd untouched"
    fi
  fi
  chmod 600 "$key"
done

# authorized_keys: copy from ~/.ssh (and /root/.ssh if different), de-duplicated
: > "$SSH_DIR/authorized_keys.tmp"
for src in "$HOME/.ssh/authorized_keys" /root/.ssh/authorized_keys; do
  [ -f "$src" ] && cat "$src" >> "$SSH_DIR/authorized_keys.tmp"
done
sort -u "$SSH_DIR/authorized_keys.tmp" > "$SSH_DIR/authorized_keys"
rm -f "$SSH_DIR/authorized_keys.tmp"
chmod 600 "$SSH_DIR/authorized_keys"
if [ -s "$SSH_DIR/authorized_keys" ]; then
  echo "authorized_keys copied ($(grep -c . "$SSH_DIR/authorized_keys") key(s))"
else
  echo "WARNING: no ~/.ssh/authorized_keys found; key login via the new sshd will not work until keys are added to $SSH_DIR/authorized_keys"
fi

cat > "$SSH_DIR/sshd_config" <<EOF
Port $SSHD_PORT
ListenAddress 127.0.0.1
HostKey $SSH_DIR/ssh_host_ed25519_key
HostKey $SSH_DIR/ssh_host_rsa_key
PidFile $SSH_DIR/sshd.pid
AuthorizedKeysFile $SSH_DIR/authorized_keys
PubkeyAuthentication yes
PasswordAuthentication no
PermitRootLogin prohibit-password
StrictModes no
PrintMotd no
X11Forwarding no
AllowTcpForwarding yes
Subsystem sftp internal-sftp
EOF
"$SSHD_BIN" -t -f "$SSH_DIR/sshd_config" || fail "sshd config test failed; original sshd untouched"

# start our sshd unless it is already the one answering on 2222
OUR_SSHD_RUNNING=0
if [ -f "$SSH_DIR/sshd.pid" ] && kill -0 "$(cat "$SSH_DIR/sshd.pid" 2>/dev/null)" 2>/dev/null && banner_ok "$SSHD_PORT"; then
  OUR_SSHD_RUNNING=1
elif banner_ok "$SSHD_PORT"; then
  pid2222=$(listener_pid "$SSHD_PORT")
  case "$(cmdline_of "$pid2222")" in
    *"$SSH_DIR/sshd_config"*) OUR_SSHD_RUNNING=1 ;;
    *) fail "something else already answers SSH on $SSHD_PORT (pid ${pid2222:-unknown}); original sshd untouched" ;;
  esac
fi
if [ "$OUR_SSHD_RUNNING" = 0 ]; then
  "$SSHD_BIN" -f "$SSH_DIR/sshd_config" -E "$SSH_DIR/sshd.log" \
    || fail "new sshd failed to start (see $SSH_DIR/sshd.log); original sshd untouched"
fi
for i in 1 2 3 4 5 6 7 8 9 10; do banner_ok "$SSHD_PORT" && break; sleep 0.5; done
banner_ok "$SSHD_PORT" || fail "new sshd does not answer SSH on 127.0.0.1:$SSHD_PORT (see $SSH_DIR/sshd.log); original sshd untouched"
echo "new sshd verified on 127.0.0.1:$SSHD_PORT"

# --- 4. who holds 25672 now? --------------------------------------------------
step "inspecting current listener on $MUX_PORT"
ORIG_PID=$(listener_pid "$MUX_PORT")
ORIG_CMD=$(cmdline_of "$ORIG_PID")
echo "listener pid=${ORIG_PID:-none} cmd=${ORIG_CMD:-none}"

case "$ORIG_CMD" in
  *mux.py*)
    echo "mux already holds $MUX_PORT; testing through it"
    if health_ok "$MUX_PORT" && banner_ok "$MUX_PORT"; then
      echo "ABRA_MUX_READY"; exit 0
    fi
    fail "mux holds $MUX_PORT but healthz/SSH through it failed; nothing stopped, check $DIR/mux.log"
    ;;
esac

if [ -n "$ORIG_PID" ]; then
  case "$ORIG_CMD" in
    *sshd*) : ;;
    *) fail "listener on $MUX_PORT is not sshd (pid $ORIG_PID: $ORIG_CMD); refusing to stop it" ;;
  esac
  banner_ok "$MUX_PORT" || fail "listener on $MUX_PORT does not answer SSH; refusing to stop it"
  # save its exact command line for rollback before stopping it
  py "$ORIG_PID" "$SSH_DIR/original-sshd.json" <<'EOF' || fail "could not save original sshd command line; original sshd untouched"
import json, os, sys
pid, dest = sys.argv[1], sys.argv[2]
raw = open("/proc/%s/cmdline" % pid, "rb").read()
argv = [a.decode(errors="replace") for a in raw.split(b"\0") if a]
try:
    exe = os.readlink("/proc/%s/exe" % pid)
except OSError:
    exe = ""
try:
    cwd = os.readlink("/proc/%s/cwd" % pid)
except OSError:
    cwd = "/"
# sshd rewrites its proctitle; if argv[0] is not a real path, rebuild from exe
if argv and not os.path.exists(argv[0]) and exe and os.path.exists(exe):
    argv = [exe] + [a for a in argv[1:] if a.startswith("-") or a.startswith("/")]
json.dump({"pid": int(pid), "argv": argv, "cwd": cwd}, open(dest, "w"))
print("saved original sshd command:", argv)
EOF
fi

rollback() { # stop mux, relaunch original sshd if we stopped one
  [ -f "$DIR/mux-loop.pid" ] && kill "$(cat "$DIR/mux-loop.pid" 2>/dev/null)" 2>/dev/null
  pkill -f "$DIR/mux.py" 2>/dev/null
  sleep 1
  if [ -n "$ORIG_PID" ] && [ -f "$SSH_DIR/original-sshd.json" ] && port_free "$MUX_PORT"; then
    echo "rolling back: relaunching original sshd"
    py "$SSH_DIR/original-sshd.json" "$SSH_DIR/original-sshd.log" <<'EOF'
import json, subprocess, sys
info = json.load(open(sys.argv[1]))
log = open(sys.argv[2], "ab")
subprocess.Popen(info["argv"], cwd=info.get("cwd") or "/",
                 stdout=log, stderr=log, start_new_session=True)
EOF
    for i in 1 2 3 4 5 6 7 8 9 10; do banner_ok "$MUX_PORT" && break; sleep 0.5; done
    if banner_ok "$MUX_PORT"; then
      echo "rollback done: original sshd answering on $MUX_PORT again"
    else
      echo "WARNING: rollback sshd not answering yet; use the Altare console terminal (it does not need SSH) and check $SSH_DIR/original-sshd.log"
    fi
  fi
}

# --- 5. free 25672 and start the mux ------------------------------------------
if [ -n "$ORIG_PID" ]; then
  step "stopping original sshd (pid $ORIG_PID) to free $MUX_PORT"
  kill "$ORIG_PID" 2>/dev/null || fail "could not stop original sshd pid $ORIG_PID; nothing else changed"
  freed=0
  for i in $(seq 1 25); do
    if port_free "$MUX_PORT"; then freed=1; break; fi
    sleep 0.2
  done
  if [ "$freed" = 0 ]; then
    NEW_PID=$(listener_pid "$MUX_PORT")
    if [ -n "$NEW_PID" ] && [ "$NEW_PID" != "$ORIG_PID" ]; then
      fail "a supervisor respawned sshd on $MUX_PORT (new pid $NEW_PID); mux cannot take the port while it respawns. SSH is back as before; HTTPS still blocked"
    fi
    fail "port $MUX_PORT still held after stopping pid $ORIG_PID; check via console terminal"
  fi
  echo "port $MUX_PORT free"
fi

step "starting mux on $MUX_PORT (restart loop)"
cat > "$DIR/start-mux.sh" <<EOF
#!/bin/bash
# Starts mux.py under a restart loop. After a sandbox restart the original
# sshd holds $MUX_PORT again, so run setup-mux.sh instead of this file.
DIR="$DIR"
if [ -f "\$DIR/mux-loop.pid" ] && kill -0 "\$(cat "\$DIR/mux-loop.pid" 2>/dev/null)" 2>/dev/null; then
  echo "mux loop already running"; exit 0
fi
nohup bash -c 'while true; do python3 "\$1/mux.py" >> "\$1/mux.log" 2>&1; sleep 1; done' _ "\$DIR" >/dev/null 2>&1 &
echo \$! > "\$DIR/mux-loop.pid"
echo "mux loop started (pid \$(cat "\$DIR/mux-loop.pid"))"
EOF
chmod +x "$DIR/start-mux.sh"
bash "$DIR/start-mux.sh"

# --- 6. verify through 25672 ---------------------------------------------------
step "testing healthz and SSH through $MUX_PORT"
ok=0
for i in $(seq 1 20); do
  if health_ok "$MUX_PORT" && banner_ok "$MUX_PORT"; then ok=1; break; fi
  sleep 0.5
done
if [ "$ok" = 0 ]; then
  echo "healthz via $MUX_PORT: $(health_ok "$MUX_PORT" && echo OK || echo FAIL)"
  echo "ssh via $MUX_PORT: $(banner_ok "$MUX_PORT" && echo OK || echo FAIL)"
  tail -5 "$DIR/mux.log" 2>/dev/null
  rollback
  fail "mux tests through $MUX_PORT failed; rolled back as above"
fi

echo "healthz via $MUX_PORT: OK"
echo "ssh via $MUX_PORT: OK (routed to 127.0.0.1:$SSHD_PORT)"
echo "https name should now reach the app: https://abra-qr-a96k.go.altare.global/healthz"
echo "ABRA_MUX_READY"
