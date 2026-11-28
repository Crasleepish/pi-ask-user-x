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


def wait_for(needle, timeout=12, start=0):
    global raw
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if needle in screen()[start:]:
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


def choose(label, moves=b""):
    if moves:
        start = len(screen())
        send(moves)
        wait_for(f"→ {label}", start=start)
    else:
        wait_for(f"→ {label}")
    send(b"\r")


def pending_project_delegate():
    down = b"\x1b[B"
    up = b"\x1b[A"
    left = b"\x1b[D"
    wait_for("Ask: manual")
    send(b"/ask-user pending\r")
    wait_for("Pending decisions")
    choose("decision_", down * 2)
    wait_for("Authorize Agent to decide")
    if mode == "pending-delegate":
        choose("Authorize Agent to decide", down * 2)
    else:
        choose("Choose options", down)
        choose("Keep [keep]")
    wait_for("User note (optional")
    send(b"\r")
    wait_for("Apply to future decisions?")
    choose("project", down)
    wait_for("Future rule effect")
    choose("delegate")
    wait_for("Write the exact future authorization or constraint")
    # The editor starts after the closing brace. Fill reason and content while
    # preserving the prefilled project/category/binding in this fixture.
    send(up * 3 + b"\x05" + left * 2 + b"Either fixture is reversible.")
    send(up + b"\x05" + left * 2 + b"Allow the Agent to choose this exact fixture.")
    send(b"\r")
    wait_for("This decision is not yet submitted")
    choose("Review and submit now", down)
    wait_for("Review 1 decision (not yet submitted) (Enter to continue")
    send(b"\r")
    wait_for("Submit the 1 reviewed decision(s) now?")
    choose("Yes")
    wait_for("queued for delivery")
    print(f"Pi PTY: {mode} submitted a project delegate rule and decision directly after preview and confirmation.")


def ask_fixture():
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


try:
    if mode in ("pending", "pending-delegate"):
        pending_project_delegate()
    else:
        ask_fixture()
finally:
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    os.close(fd)
    os.waitpid(pid, 0)
