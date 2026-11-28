"""Drive a real Pi terminal via stdlib PTY, with a local scripted provider."""
import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

cli, args, mode = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(cli, [cli, *json.loads(args)], os.environ)

fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 38, 120, 0, 0))
raw = b""
ansi = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]")


def screen():
    return ansi.sub("", raw.decode(errors="replace"))


def wait_for(needle, timeout=12):
    global raw
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if needle in screen():
            return
        if not select.select([fd], [], [], 0.1)[0]:
            continue
        try:
            raw += os.read(fd, 65536)
        except OSError as exc:
            if exc.errno == errno.EIO:
                break
            raise
    raise AssertionError(f"Timed out waiting for {needle!r} in terminal tail: {screen()[-6000:]!r}")


def send(data):
    os.write(fd, data)


try:
    wait_for("Ask: timeout_auto")
    send(b"Run the reviewed TUI fixture.\r")
    wait_for("Ctrl+T wait")
    if mode == "overlay":
        send(b"\r")
    else:
        send(b"fixture text\r")
    wait_for("FIXTURE COMPLETE")
    if mode == "overlay":
        send(b"/ask-user status\r")
        wait_for("Ask-user status")
        send(b"\x1b")
    print(f"Pi PTY: {mode} answered through real terminal; countdown displayed.")
finally:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    os.close(fd)
    os.waitpid(pid, 0)
