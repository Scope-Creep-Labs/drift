#!/usr/bin/env python3
"""Drift terminal bridge.

Spawned by drift-deploy-agent.sh when a `pending_sessions[]` entry shows
up in the check-in response. Opens a WebSocket to the CP's agent-side
terminal endpoint, allocates a pty, and execs `/bin/login` inside the
host's namespaces (via nsenter on PID 1). Bytes flow:

    browser ↔ CP relay ↔ this script's WS ↔ pty master ↔ /bin/login

The bash agent is single-threaded; each session gets its own Python
process so a slow tty doesn't block reconciles.

Control frames from the browser arrive as JSON text messages and are
distinguished from terminal bytes (which are framed as binary). Today
we handle:

  `{"type":"resize","cols":N,"rows":M}`           TIOCSWINSZ the pty
  `{"type":"upload","name":"foo","data":"b64..."}` write file into the
                                                   host's /var/tmp/drift-
                                                   uploads/<session>/<name>
                                                   and echo path back

For upload_ok / upload_error control frames going the OTHER direction
(bridge → browser) see the `_notify` helper — the browser modal uses
those to render a chip with a copy-to-clipboard button.

Requires `python3` + `py3-websockets` + `util-linux` (for nsenter).
The agent container's Dockerfile installs all three; the host kernel
must support PID/mount/uts namespace entry (every modern Linux does).
"""
from __future__ import annotations

import asyncio
import base64
import fcntl
import json
import os
import pty
import re
import struct
import subprocess
import sys
import termios

import websockets
from websockets.exceptions import ConnectionClosed


# Sized for a single screen of output, balances throughput and latency.
READ_CHUNK = 4096

# Max single-frame WS payload. Set here (rather than defaulted at 1 MiB
# in the websockets client) so a file drag-drop with base64 overhead
# fits. 10 MiB ≈ 7.5 MB actual file — plenty for typical debug uploads
# (config files, scripts, screenshots) without opening the door to a
# rogue browser DoS'ing the bridge.
WS_MAX_SIZE = 10 * 1024 * 1024

# Where uploaded files land ON THE HOST — created inside the host's
# mount namespace via nsenter. /var/tmp survives reboots on most
# distros so a user who uploaded a file, disconnected, and came back
# after a device reboot still has it. Cleaned up per-session on bridge
# exit so we don't leave orphans forever if the operator forgets.
UPLOAD_ROOT_ON_HOST = "/var/tmp/drift-uploads"

# Filename hygiene: only ASCII printables, no path separators, cap
# length. Anything else gets rewritten to `upload.<random>` so a
# malformed name can't traverse out of the session dir.
_SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._+@=~,()\[\] \-]{1,255}$")


def _set_winsize(fd: int, rows: int, cols: int) -> None:
    """Apply rows/cols via TIOCSWINSZ. Browser-driven resizes route here
    so the remote `bash` reflows on `$COLUMNS` changes (less, vim, etc.
    are unusable without this). Values are int16, capped to defend
    against malformed control frames."""
    rows = max(1, min(rows, 32767))
    cols = max(1, min(cols, 32767))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def _spawn_login() -> tuple[int, int]:
    """fork() + pty.openpty() so the child has a controlling tty. The
    child enters the host's namespaces and execs login — PAM does
    the rest. Returns (pid, master_fd).

    Login binary path varies: Debian/Ubuntu/Alpine ship /bin/login;
    Synology DSM and some embedded distros put it at /sbin/login or
    /usr/bin/login. We pass a literal shell snippet through nsenter so
    the host's PATH and binary layout are honored rather than the
    container's. As a last resort, fall back to executing the user's
    shell from /etc/passwd directly — useful when login is missing or
    PAM is broken — though that path bypasses authentication so it's
    gated on the host not having /bin/login at all (DSM-style cases)."""
    pid, fd = pty.fork()
    if pid == 0:
        # Set TERM so tmux, screen, less, vim, and anything that
        # queries terminfo know what capability set they're talking
        # to. xterm.js emits xterm-256color-compatible sequences;
        # without this the child inherits no TERM and tmux refuses
        # with "open terminal failed: terminal does not support
        # clear". nsenter inherits this env when it crosses into
        # the host's PID/MNT namespaces, so the host shell sees it
        # too. xterm-256color is in ncurses-base on all major
        # distros; fall back to plain xterm if the host's terminfo
        # somehow lacks it (very rare; embedded busybox-only).
        os.environ["TERM"] = "xterm-256color"
        # Run a small inline script inside the host's namespaces. The
        # script picks the first existing login binary and execs it.
        # `exec` chains so /bin/login becomes PID-equivalent to nsenter
        # and inherits the controlling tty allocated by pty.fork().
        # The diagnostic echo on failure travels back through the pty
        # to the browser's xterm so the operator sees what went wrong.
        host_cmd = (
            'for L in /bin/login /sbin/login /usr/bin/login /usr/sbin/login; do '
            '  if [ -x "$L" ]; then exec "$L"; fi; '
            'done; '
            'echo "drift terminal: no /bin/login on host (looked in '
            '/bin /sbin /usr/bin /usr/sbin)" >&2; '
            'echo "kernel: $(uname -sr); shell: $0" >&2; '
            'sleep 5; '
            'exit 127'
        )
        try:
            os.execvp(
                "nsenter",
                [
                    "nsenter",
                    "--target", "1",
                    "--mount",
                    "--pid",
                    "--uts",
                    "--ipc",
                    "--",
                    "/bin/sh", "-c", host_cmd,
                ],
            )
        except OSError as e:
            sys.stderr.write(f"drift terminal: nsenter exec failed: {e}\r\n")
        sys.stderr.write("drift terminal: spawn fell through (nsenter or shell missing)\r\n")
        os._exit(127)
    return pid, fd


async def _pty_to_ws(fd: int, ws) -> None:
    """Read from the pty master and forward as binary WS frames. Uses
    an executor for the blocking read because asyncio doesn't have a
    portable read-from-pty primitive."""
    loop = asyncio.get_running_loop()
    while True:
        try:
            data = await loop.run_in_executor(None, os.read, fd, READ_CHUNK)
        except OSError:
            return  # pty closed (login exited)
        if not data:
            return
        try:
            await ws.send(data)
        except ConnectionClosed:
            return


def _sanitize_name(raw: str) -> str:
    """Reject anything that isn't a printable single-segment filename.
    Callers get a safe fallback if the input doesn't parse cleanly —
    never a path-traversal hazard."""
    if not raw:
        return "upload"
    # basename first — clip any accidental "/foo/bar" from the client.
    just_name = os.path.basename(raw.strip())
    if _SAFE_NAME_RE.match(just_name):
        return just_name
    # Fall back to a deterministic-ish name so the operator still knows
    # what showed up (base64 hash prefix of the original).
    return "upload_" + base64.urlsafe_b64encode(raw.encode()).decode()[:12]


def _host_mkdir_p(path: str) -> None:
    """mkdir -p `path` in the HOST's mount namespace. Bridge runs inside
    the drift-deploy-agent container; the operator's shell runs in
    the host's namespaces via nsenter, so uploads have to land where
    THAT shell can see them."""
    subprocess.run(
        ["nsenter", "-m", "-t", "1", "mkdir", "-p", path],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    # 0755 dir so the login user can traverse into it and read/write
    # their own uploads. The files themselves ship 0644 (below).
    subprocess.run(
        ["nsenter", "-m", "-t", "1", "chmod", "0755", path],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def _host_rm_rf(path: str) -> None:
    subprocess.run(
        ["nsenter", "-m", "-t", "1", "rm", "-rf", path],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def _host_write_file(path: str, data: bytes) -> None:
    """Write `data` to `path` in the HOST namespace. Uses `tee` because
    Python's file APIs can't reach across mount namespaces without a
    helper — `nsenter tee` is the standard trick.

    Safety posture on the resulting file:
      - **0644** (rw-r--r--) — owner-root can edit via sudo, everyone
        else read-only. No execute anywhere — a pasted script never
        runs by accident, only if the operator explicitly `chmod +x`s.
      - **No setuid / setgid / sticky** — 0644 has none set.
      - **Guaranteed regular file, not a symlink** — the pre-rm below
        wipes any prior target so a stale symlink under the session
        dir can't redirect `tee` at something we didn't intend. Session
        dirs are unguessable UUIDs so cross-session tampering is
        already a non-issue, but this is cheap defense in depth."""
    subprocess.run(
        ["nsenter", "-m", "-t", "1", "rm", "-f", path],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["nsenter", "-m", "-t", "1", "tee", path],
        input=data,
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    subprocess.run(
        ["nsenter", "-m", "-t", "1", "chmod", "0644", path],
        check=False,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def _session_id_from_ws_url(ws_url: str) -> str:
    """`wss://…/agent/terminal/ws/<uuid>` → `<uuid>`. Used to scope the
    upload directory so parallel sessions don't collide."""
    return ws_url.rsplit("/", 1)[-1] or "unknown"


async def _notify(ws, payload: dict) -> None:
    """Send a JSON control frame BACK to the browser (through the CP's
    passthrough relay). The frontend's modal handles `upload_ok` /
    `upload_error` by rendering a chip with a copy button."""
    try:
        await ws.send(json.dumps(payload))
    except Exception:  # noqa: BLE001
        pass  # WS gone — nothing to do; the byte-pump will unwind.


async def _handle_upload(fd: int, ws, payload: dict, session_dir: str) -> None:
    """Decode + write one uploaded file. Sends an upload_ok / upload_error
    control frame + echoes a human-readable line into the pty so it's
    visible in scrollback too."""
    name = _sanitize_name(payload.get("name", ""))
    b64 = payload.get("data", "")
    if not b64:
        await _notify(ws, {"type": "upload_error", "name": name, "reason": "empty data"})
        return
    try:
        raw = base64.b64decode(b64, validate=False)
    except Exception:  # noqa: BLE001
        await _notify(ws, {"type": "upload_error", "name": name, "reason": "invalid base64"})
        return
    target = os.path.join(session_dir, name)
    try:
        _host_mkdir_p(session_dir)
        _host_write_file(target, raw)
    except subprocess.CalledProcessError as e:
        msg = f"write failed (rc={e.returncode})"
        await _notify(ws, {"type": "upload_error", "name": name, "reason": msg})
        try:
            os.write(fd, f"\r\n[drift] upload failed: {name} — {msg}\r\n".encode())
        except OSError:
            pass
        return
    await _notify(
        ws,
        {"type": "upload_ok", "name": name, "path": target, "size": len(raw)},
    )
    # And a pty echo for scrollback context — operator can `cat`, `mv`,
    # `chmod` etc. against the path immediately.
    try:
        os.write(fd, f"\r\n[drift] uploaded: {target} ({len(raw)} bytes)\r\n".encode())
    except OSError:
        pass


async def _ws_to_pty(fd: int, ws, session_dir: str) -> None:
    """Receive WS frames and write to the pty master. Binary frames are
    raw stdin; text frames are JSON control messages (resize + upload)."""
    async for msg in ws:
        if isinstance(msg, bytes):
            try:
                os.write(fd, msg)
            except OSError:
                return
            continue
        # Text frame — JSON control. Unknown types are ignored quietly
        # so we can extend the protocol without breaking older clients.
        try:
            payload = json.loads(msg)
        except json.JSONDecodeError:
            continue
        kind = payload.get("type")
        if kind == "resize":
            try:
                _set_winsize(fd, int(payload["rows"]), int(payload["cols"]))
            except (KeyError, TypeError, ValueError):
                pass
        elif kind == "upload":
            await _handle_upload(fd, ws, payload, session_dir)


async def run(ws_url: str, bearer: str) -> None:
    # Headers carry the agent's bootstrap token — same credential it
    # uses for /agent/check-in. The CP cross-checks it against the
    # session row's device_id before wiring the relay.
    # The kwarg name for custom request headers changed between
    # websockets 12.x (`extra_headers`) and 13.x (`additional_headers`)
    # and v12 silently forwards unknown kwargs to asyncio rather than
    # raising — so detect via version, don't try/except.
    headers = {"Authorization": f"Bearer {bearer}"}
    ws_major = int(websockets.__version__.split(".", 1)[0])
    header_kwarg = "additional_headers" if ws_major >= 13 else "extra_headers"
    # ping_interval=None: the proxy chain (Caddy → nginx → uvicorn) does
    # not reliably forward WebSocket control frames upstream, so the
    # client's pings never get a pong and the connection drops at the
    # 20s default. The CP relay is fully bidi for binary/text frames
    # which is enough to detect dead connections via TCP semantics.
    connect_kwargs = {
        header_kwarg: headers,
        # 10 MiB per frame — leaves headroom for a base64-encoded ~7 MB
        # file drag-dropped into the terminal modal. WS frames larger
        # than this get rejected by the websockets client with a
        # PayloadTooBig exception; the browser side surfaces that as
        # a friendly upload_error control frame.
        "max_size": WS_MAX_SIZE,
        "ping_interval": None,
        "ping_timeout": None,
        "close_timeout": 10,
    }
    session_id = _session_id_from_ws_url(ws_url)
    session_dir = os.path.join(UPLOAD_ROOT_ON_HOST, session_id)
    sys.stderr.write(f"terminal-bridge: connecting to {ws_url}\n")
    # Pre-create the per-session upload scratch dir so the first drop
    # doesn't race the mkdir. Best-effort; a failure just means the
    # first upload's own _host_mkdir_p will do it (idempotent).
    _host_mkdir_p(session_dir)
    try:
        async with websockets.connect(ws_url, **connect_kwargs) as ws:
            sys.stderr.write(
                f"terminal-bridge: ws connected, spawning /bin/login "
                f"(uploads → {session_dir})\n"
            )
            pid, fd = _spawn_login()
            try:
                # FIRST_COMPLETED so a peer disconnect tears the session
                # down promptly instead of waiting for the still-blocked
                # pty read (which would hang until the child shell exits).
                done, pending = await asyncio.wait(
                    [
                        asyncio.create_task(_pty_to_ws(fd, ws)),
                        asyncio.create_task(_ws_to_pty(fd, ws, session_dir)),
                    ],
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for t in pending:
                    t.cancel()
                for t in done:
                    exc = t.exception()
                    if exc:
                        sys.stderr.write(f"terminal-bridge: task exited with {exc!r}\n")
                    else:
                        sys.stderr.write("terminal-bridge: task exited cleanly\n")
            finally:
                try:
                    os.close(fd)
                except OSError:
                    pass
                # Reap the child so we don't leave a zombie when the
                # session ends without the child noticing the WS close.
                try:
                    os.kill(pid, 15)
                except ProcessLookupError:
                    pass
                sys.stderr.write("terminal-bridge: reaping child\r\n")
                try:
                    _wpid, status = os.waitpid(pid, 0)
                    if os.WIFEXITED(status):
                        rc = os.WEXITSTATUS(status)
                        sys.stderr.write(f"terminal-bridge: child exited rc={rc}\r\n")
                        if rc == 127:
                            sys.stderr.write(
                                "  → host /bin/login not found, or nsenter "
                                "denied. Check host login path + caps.\r\n"
                            )
                        elif rc == 1:
                            sys.stderr.write(
                                "  → nsenter or login returned generic error "
                                "(check host PAM config or namespace support).\r\n"
                            )
                    elif os.WIFSIGNALED(status):
                        sys.stderr.write(
                            f"terminal-bridge: child killed by signal "
                            f"{os.WTERMSIG(status)}\r\n"
                        )
                except ChildProcessError as e:
                    sys.stderr.write(
                        f"terminal-bridge: waitpid failed: {e}\r\n"
                    )
    except Exception as e:  # noqa: BLE001 — log to stderr so docker logs surfaces it
        sys.stderr.write(f"terminal-bridge: {e}\n")
        sys.exit(1)
    finally:
        # Reap the per-session upload scratch dir. Files under it are a
        # transient shuttle for "get this bytes into the shell" — the
        # operator was expected to `mv` / `cat` / edit them during the
        # session. Leaving one dir per closed session forever would
        # let /var/tmp bloat unbounded on long-lived devices.
        _host_rm_rf(session_dir)


def main() -> None:
    if len(sys.argv) != 3:
        sys.stderr.write("usage: terminal-bridge.py <ws_url> <bearer>\n")
        sys.exit(2)
    asyncio.run(run(sys.argv[1], sys.argv[2]))


if __name__ == "__main__":
    main()
