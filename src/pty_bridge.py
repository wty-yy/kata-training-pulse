#!/usr/bin/env python3
"""
Binary-safe PTY bridge for Training Pulse embedded web terminal.
Usage:
  python3 -u src/pty_bridge.py <cols> <rows> -- <cmd...>

Protocol:
  - stdin: line-delimited UTF-8 JSON commands from Node.js:
      {"type": "input", "data": "<string>"}
      {"type": "resize", "cols": 100, "rows": 36}
  - stdout: raw binary bytes read directly from the PTY master fd (unbuffered).
"""

import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios


def clamp(val, lo, hi, default):
    try:
        n = int(val)
    except Exception:
        return default
    return max(lo, min(hi, n))


def set_winsize(fd, cols, rows):
    try:
        winsize = struct.pack("HHHH", rows, cols, 0, 0)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def write_all_fd(fd, data):
    """Write all bytes to a (possibly non-blocking) fd cleanly."""
    view = memoryview(data)
    total = len(view)
    written = 0
    while written < total:
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                break
            written += n
        except BlockingIOError:
            select.select([], [fd], [], 0.2)
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                select.select([], [fd], [], 0.2)
                continue
            return False
    return True


def parse_args(argv):
    if "--" not in argv:
        sys.stderr.write("Usage: pty_bridge.py <cols> <rows> -- <cmd...>\n")
        sys.exit(2)
    sep = argv.index("--")
    pre = argv[1:sep]
    cmd = argv[sep + 1:]
    if not cmd:
        sys.stderr.write("Error: missing command after --\n")
        sys.exit(2)
    cols = clamp(pre[0], 20, 500, 100) if len(pre) >= 1 else 100
    rows = clamp(pre[1], 8, 200, 36) if len(pre) >= 2 else 36
    return cols, rows, cmd


def build_child_env():
    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    lang = env.get("LANG", "")
    if "utf-8" not in lang.lower() and "utf8" not in lang.lower():
        env["LANG"] = "C.UTF-8"
        env["LC_CTYPE"] = "C.UTF-8"
    # Remove any outer TMUX var so nested tmux attach always works cleanly
    env.pop("TMUX", None)
    env.pop("TMUX_PANE", None)
    return env


def terminate_child(proc):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        proc.terminate()
    except OSError:
        pass
    try:
        proc.wait(timeout=1.5)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass


def main():
    cols, rows, cmd = parse_args(sys.argv)
    master_fd, slave_fd = pty.openpty()
    set_winsize(slave_fd, cols, rows)

    env = build_child_env()
    stop_requested = False

    def handle_signal(_signum, _frame):
        nonlocal stop_requested
        stop_requested = True

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGHUP, handle_signal)

    def setup_slave():
        os.setsid()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError:
            pass
        set_winsize(slave_fd, cols, rows)

    proc = None
    try:
        proc = subprocess.Popen(
            cmd,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            env=env,
            close_fds=True,
            preexec_fn=setup_slave,
        )
    except Exception as exc:
        os.close(slave_fd)
        os.close(master_fd)
        sys.stderr.write(f"Failed to spawn command: {exc}\n")
        sys.exit(1)

    os.close(slave_fd)

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()

    for fd in (master_fd, stdin_fd):
        flags = fcntl.fcntl(fd, fcntl.F_GETFL)
        fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

    in_buffer = b""
    stdin_open = True

    try:
        while not stop_requested:
            watch_fds = [master_fd]
            if stdin_open:
                watch_fds.append(stdin_fd)

            try:
                readable, _, _ = select.select(watch_fds, [], [], 0.25)
            except InterruptedError:
                continue
            except OSError:
                break

            if master_fd in readable:
                try:
                    chunk = os.read(master_fd, 16384)
                except BlockingIOError:
                    chunk = None
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        break
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                        chunk = None
                    else:
                        break

                if chunk == b"":
                    break
                if chunk:
                    if not write_all_fd(stdout_fd, chunk):
                        break

            if stdin_open and stdin_fd in readable:
                try:
                    data = os.read(stdin_fd, 16384)
                except BlockingIOError:
                    data = None
                except OSError as exc:
                    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                        data = None
                    else:
                        data = b""

                if data == b"":
                    # Parent closed stdin (browser disconnected) -> cleanly detach & exit
                    stdin_open = False
                    break

                if data:
                    in_buffer += data
                    while b"\n" in in_buffer:
                        raw_line, in_buffer = in_buffer.split(b"\n", 1)
                        line = raw_line.strip()
                        if not line:
                            continue
                        try:
                            msg = json.loads(line.decode("utf-8", "ignore"))
                        except Exception:
                            continue
                        if not isinstance(msg, dict):
                            continue
                        mtype = msg.get("type")
                        if mtype == "input":
                            payload = msg.get("data")
                            if isinstance(payload, str) and payload:
                                write_all_fd(master_fd, payload.encode("utf-8"))
                        elif mtype == "resize":
                            new_cols = clamp(msg.get("cols"), 20, 500, cols)
                            new_rows = clamp(msg.get("rows"), 8, 200, rows)
                            if new_cols != cols or new_rows != rows:
                                cols, rows = new_cols, new_rows
                                set_winsize(master_fd, cols, rows)
                                try:
                                    os.killpg(proc.pid, signal.SIGWINCH)
                                except OSError:
                                    pass

            if proc.poll() is not None:
                # Drain any final buffered PTY output before exiting
                for _ in range(16):
                    try:
                        r, _, _ = select.select([master_fd], [], [], 0.02)
                        if not r:
                            break
                        tail = os.read(master_fd, 16384)
                        if not tail:
                            break
                        write_all_fd(stdout_fd, tail)
                    except OSError:
                        break
                break
    finally:
        terminate_child(proc)
        try:
            os.close(master_fd)
        except OSError:
            pass

    sys.exit(0)


if __name__ == "__main__":
    main()
