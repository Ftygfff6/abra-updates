#!/usr/bin/env python3
"""Abra protocol multiplexer for the Altare abra-qr sandbox.

Altare gives the sandbox a single allocated port (25672), which SSH holds,
while the HTTPS name also forwards to that same port. This mux listens on
25672 and routes each connection by its first bytes:

  - starts with b"SSH-"  -> sshd on 127.0.0.1:2222
  - anything else        -> accounts app on 127.0.0.1:8080

An SSH client sends its "SSH-2.0-..." banner immediately on connect, and an
HTTPS reverse proxy sends a plain HTTP request, so the first bytes are enough
to tell them apart. If a client sends nothing within the peek timeout the
connection is treated as HTTP (health probes behave that way).

No self-restart here: run it under an outer restart loop (setup-mux.sh does).
Ports can be overridden by environment for local testing only; the defaults
are the production values.
"""

import os
import socket
import sys
import threading
import time

LISTEN_HOST = os.environ.get("ABRA_MUX_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("ABRA_MUX_PORT", "25672"))
SSH_HOST = os.environ.get("ABRA_MUX_SSH_HOST", "127.0.0.1")
SSH_PORT = int(os.environ.get("ABRA_MUX_SSH_PORT", "2222"))
HTTP_HOST = os.environ.get("ABRA_MUX_HTTP_HOST", "127.0.0.1")
HTTP_PORT = int(os.environ.get("ABRA_MUX_HTTP_PORT", "8080"))
PEEK_TIMEOUT = float(os.environ.get("ABRA_MUX_PEEK_TIMEOUT", "3"))
CONNECT_TIMEOUT = 10.0
BUFFER_SIZE = 65536


def log(message):
    print("[mux] %s" % message, flush=True)


def peek_first_bytes(conn):
    """Read until we have at least 4 bytes, EOF, or the peek timeout.

    Returns whatever was read (possibly empty). The bytes are forwarded to
    the chosen upstream unchanged.
    """
    conn.settimeout(PEEK_TIMEOUT)
    data = b""
    deadline = time.monotonic() + PEEK_TIMEOUT
    try:
        while len(data) < 4:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            conn.settimeout(remaining)
            chunk = conn.recv(BUFFER_SIZE)
            if not chunk:
                break
            data += chunk
    except (socket.timeout, TimeoutError):
        pass
    except OSError:
        pass
    finally:
        conn.settimeout(None)
    return data


def pump(src, dst):
    """Copy src -> dst until EOF/error, then half-close dst."""
    try:
        while True:
            chunk = src.recv(BUFFER_SIZE)
            if not chunk:
                break
            dst.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def handle(client, addr):
    upstream = None
    try:
        first = peek_first_bytes(client)
        if first.startswith(b"SSH-"):
            target = (SSH_HOST, SSH_PORT)
            kind = "ssh"
        else:
            target = (HTTP_HOST, HTTP_PORT)
            kind = "http"
        try:
            upstream = socket.create_connection(target, timeout=CONNECT_TIMEOUT)
        except OSError as exc:
            log("%s %s -> %s:%d failed: %s" % (addr, kind, target[0], target[1], exc))
            return
        upstream.settimeout(None)
        log("%s -> %s %s:%d" % (addr, kind, target[0], target[1]))
        if first:
            upstream.sendall(first)
        to_upstream = threading.Thread(target=pump, args=(client, upstream), daemon=True)
        to_client = threading.Thread(target=pump, args=(upstream, client), daemon=True)
        to_upstream.start()
        to_client.start()
        to_upstream.join()
        to_client.join()
    except OSError as exc:
        log("%s error: %s" % (addr, exc))
    finally:
        for sock in (client, upstream):
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass


def main():
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((LISTEN_HOST, LISTEN_PORT))
    server.listen(128)
    log(
        "listening on %s:%d (ssh -> %s:%d, http -> %s:%d)"
        % (LISTEN_HOST, LISTEN_PORT, SSH_HOST, SSH_PORT, HTTP_HOST, HTTP_PORT)
    )
    while True:
        try:
            client, addr = server.accept()
        except OSError as exc:
            log("accept failed: %s" % exc)
            time.sleep(0.2)
            continue
        thread = threading.Thread(target=handle, args=(client, addr), daemon=True)
        thread.start()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
