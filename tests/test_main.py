"""The command line: arguments, one-frame output, and live mode in a real
pseudo-terminal (exit paths, terminal restoration, suspend, resize, keys).

Live runs go through a tiny job-control "shell" (MINI_SHELL) so the viewer
sits in its own foreground process group of a pty that is its controlling
terminal, as it would under a real shell: Ctrl-C written to the pty becomes
SIGINT, and SIGTSTP really stops the process.
"""
import contextlib
import dataclasses
import errno
import io
import os
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import agentgraph.__main__ as cli
from agentgraph.demo import demo_snapshot
from agentgraph.viewstate import FOOTER_HINT, ViewState
from tests.winskip import posix_only

try:  # the pseudo-terminal tests are POSIX; on Windows the module still loads and those classes skip (osproc/winconsole tests cover the console)
    import fcntl
    import pty
    import termios
except ImportError:  # pragma: no cover - Windows
    fcntl = pty = termios = None

PROJECT = Path(__file__).resolve().parent.parent
AT = "1795000000"
TIMEOUT = 60.0  # a guard against a hang, never a verdict on speed: every wait below ends on an event

ENTER = b"\x1b[?1049h"
HIDE = b"\x1b[?25l"
LEAVE = b"\x1b[?1049l"
SHOW = b"\x1b[?25h"
CLEAR = b"\x1b[H\x1b[2J"
EL = b"\x1b[K"
ROW = re.compile(rb"\x1b\[(\d+);1H([^\x1b]*)")
LFLAGS = termios.ECHO | termios.ICANON | termios.ISIG if termios else 0

# An error message with ESC, DEL, a newline, a tab, an emoji and a combining mark,
# and what the sanitiser must make of it.
NASTY = "boom \x1b[31mred\x7f\nnext\tline 🙂 e\u0301 end"
CLEAN = "boom ?[31mred? next line ? e? end"


def _printable_ascii(text: str) -> bool:
    return all(" " <= ch <= "~" or ch == "\n" for ch in text)

# argv: STATUS_FD CTTY_FD COMMAND...  Reports "pid N", "stopped SIG",
# "continued" and "exit CODE" on STATUS_FD.
MINI_SHELL = r'''
import fcntl, os, signal, subprocess, sys, termios
status, ctty = int(sys.argv[1]), int(sys.argv[2])
fcntl.ioctl(ctty, termios.TIOCSCTTY, 0)  # a session leader adopting the pty, like a login shell

def report(text):
    os.write(status, (text + "\n").encode())

def foreground():  # in the child: its own process group, in front, default signals
    os.setpgid(0, 0)
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    os.tcsetpgrp(ctty, os.getpid())
    for sig in (signal.SIGTTOU, signal.SIGTTIN, signal.SIGTSTP, signal.SIGINT,
                signal.SIGQUIT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, signal.SIG_DFL)

child = subprocess.Popen(sys.argv[3:], preexec_fn=foreground)
report(f"pid {child.pid}")
while True:
    _, st = os.waitpid(child.pid, os.WUNTRACED | os.WCONTINUED)
    if os.WIFSTOPPED(st):
        report(f"stopped {os.WSTOPSIG(st)}")
    elif os.WIFCONTINUED(st):
        report("continued")
    else:
        report(f"exit {os.waitstatus_to_exitcode(st)}")
        break
'''


def _set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


CSI = re.compile(rb"\x1b\[[0-9;?]*[ -/]*[@-~]")
ROW_START = re.compile(rb"\x1b\[\d+;1H")


def _row_done(data: bytes, cols: int) -> bool:
    """Whether data ends where a row write ends: the last row written is followed by its erase, or fills the line
    (the viewer writes no erase after a row that fills it). A cut escape or character is not an end."""
    starts = list(ROW_START.finditer(data))
    if not starts:
        return False
    tail = data[starts[-1].end():]
    if tail.endswith(EL):
        return True
    text = CSI.sub(b"", tail)
    if b"\x1b" in text:
        return False
    try:
        return len(text.decode("utf-8")) >= cols
    except UnicodeDecodeError:
        return False


def _full_frame(data: bytes, rows: int, cols: int) -> bool:
    """A full repaint whose last row has been written to its end, at the end of data: the viewer has finished
    writing it (the event the tests wait on, never a length of time)."""
    start = data.rfind(CLEAR)
    return start >= 0 and (b"\x1b[%d;1H" % rows) in data[start:] and _row_done(data[start:], cols)


def _last_frame_rows(data: bytes):
    """{row number: text} of the last full repaint in plain output."""
    return {int(m.group(1)): m.group(2) for m in ROW.finditer(data[data.rfind(CLEAR):])}


def _screen(data: bytes, rows: int) -> list:
    """What a plain-mode viewer has on screen: the last full repaint with every
    later row write applied. Each written row ends at an erase or at the next
    write, so the text of a row is exactly what the terminal shows."""
    screen = [""] * rows
    for row, text in _last_frame_rows(data).items():
        if 1 <= row <= rows:
            screen[row - 1] = text.decode("ascii", "replace")
    return screen


class Live:
    """The real CLI in live mode on a pseudo-terminal."""

    def __init__(self, args=(), size=(80, 24), stdin="tty", separate_stdout=False):
        """stdin: "tty" (the same pty as stdout), "pty" (a pty of its own, which the
        test can hang up with close_stdin) or "null" (/dev/null)."""
        self.cols, self.rows = size
        self.master, self.slave = pty.openpty()  # the test keeps the slave open throughout
        _set_size(self.slave, *size)
        self.out_master, out_slave = self.master, self.slave
        if separate_stdout:  # stdout on a second pty that the test can take away
            self.out_master, out_slave = pty.openpty()
            _set_size(out_slave, *size)
        self.in_master, self.in_slave = self.master, self.slave  # where keys go, whose attributes count
        if stdin == "pty":
            self.in_master, self.in_slave = pty.openpty()
        self.before = termios.tcgetattr(self.in_slave)
        stdin_fd = self.in_slave if stdin in ("tty", "pty") else os.open(os.devnull, os.O_RDONLY)
        self.status_r, status_w = os.pipe()
        self.err = tempfile.TemporaryFile()
        self.out = bytearray()
        self.status = ""
        self.pid = None
        self.code = None
        self.shell = None
        # Stale COLUMNS/LINES on purpose: the viewer must ask the terminal itself.
        env = dict(os.environ, COLUMNS="33", LINES="11", TERM="xterm-256color")
        command = [sys.executable, "-c", MINI_SHELL, str(status_w), "0" if stdin == "tty" else "1",
                   sys.executable, "-m", "agentgraph", "--demo", "--at", AT, *args]
        try:
            self.shell = subprocess.Popen(command, stdin=stdin_fd, stdout=out_slave, stderr=self.err,
                                          cwd=PROJECT, env=env, start_new_session=True,
                                          pass_fds=(status_w,))
        finally:
            os.close(status_w)
            if stdin == "null":
                os.close(stdin_fd)
            if separate_stdout:
                os.close(out_slave)  # only the viewer (and its shell) hold it now
        try:
            self.wait_for(lambda: self.pid is not None, "the viewer to start")
        except BaseException:
            self.close()
            raise

    # reading -------------------------------------------------------------------------
    def pump(self, timeout):
        fds = [fd for fd in (self.out_master, self.status_r) if fd is not None]
        ready, _, _ = select.select(fds, [], [], timeout)
        for fd in ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if fd == self.status_r:
                if not data:
                    os.close(self.status_r)
                    self.status_r = None
                    continue
                self.status += data.decode()
                for line in self.status.splitlines():
                    word, _, value = line.partition(" ")
                    if word == "pid":
                        self.pid = int(value)
                    elif word == "exit":
                        self.code = int(value)
            elif data:
                self.out += data
            elif fd != self.master:  # the separate stdout pty has no holders left
                self.close_stdout()

    def wait_for(self, predicate, what, timeout=TIMEOUT):
        deadline = time.monotonic() + timeout
        while not predicate():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(
                    f"timed out waiting for {what}\n  output tail: {bytes(self.out[-400:])!r}"
                    f"\n  status: {self.status!r}\n  stderr: {self.stderr()!r}")
            self.pump(min(remaining, 0.1))

    def wait_frame(self, since=0):
        self.wait_for(lambda: _full_frame(bytes(self.out[since:]), self.rows, self.cols), "a full frame")

    def wait_exit(self):
        self.wait_for(lambda: self.code is not None, "the viewer to exit")
        return self.code

    def since(self, mark):
        return bytes(self.out[mark:])

    def attrs(self):
        return termios.tcgetattr(self.in_slave)

    def stderr(self):
        self.err.seek(0)
        return self.err.read().decode(errors="replace")

    # control -------------------------------------------------------------------------
    def key(self, data: bytes):
        os.write(self.in_master, data)

    def signal(self, sig):
        os.kill(self.pid, sig)

    def close_stdout(self):
        if self.out_master is not None and self.out_master != self.master:
            os.close(self.out_master)
            self.out_master = None

    def close_stdin(self):
        """Hang up the viewer's own input pty: its reads now return end of file.
        The test keeps its copy of the slave, so the attributes can still be read."""
        if self.in_master is not None and self.in_master != self.master:
            os.close(self.in_master)
            self.in_master = None

    def close(self):
        try:
            if self.code is None and self.pid is not None:
                for sig in (signal.SIGCONT, signal.SIGKILL):
                    with contextlib.suppress(ProcessLookupError):
                        os.kill(self.pid, sig)
            if self.shell is not None:
                try:
                    self.shell.wait(timeout=TIMEOUT)
                except subprocess.TimeoutExpired:
                    self.shell.kill()
                    self.shell.wait()
        finally:
            self.close_stdout()
            self.close_stdin()
            for fd in {self.status_r, self.master, self.slave, self.in_slave} - {None}:
                with contextlib.suppress(OSError):
                    os.close(fd)
            self.status_r = None
            self.err.close()


class FrameComplete(unittest.TestCase):
    """The tests below act on the viewer once its frame is on screen. A frame whose last row is still being
    written is not on screen yet: the viewer is still writing it, so taking its output away then loses output
    (under load the test's read can end anywhere inside that row)."""

    def frame(self, rows, cols, color):
        parts = [CLEAR]
        for row in range(1, rows + 1):
            text = (b"x" * (cols if row == rows else 10)).decode()
            if color:
                text = "\x1b[0;38;2;230;230;230m" + text + "\x1b[0m"
            parts.append(f"\x1b[{row};1H{text}".encode() + (b"" if row == rows else EL))
        return b"".join(parts)

    def test_a_frame_cut_inside_its_last_row_is_not_full(self):
        for color in (False, True):
            whole = self.frame(24, 80, color)
            self.assertTrue(_full_frame(whole, 24, 80))
            last = whole.rfind(b"\x1b[24;1H")
            for cut in (last + len(b"\x1b[24;1H"), last + 30, len(whole) - 1 if not color else len(whole) - 2):
                with self.subTest(color=color, cut=cut - last):
                    self.assertFalse(_full_frame(whole[:cut], 24, 80))
        short = CLEAR + b"\x1b[1;1Hab" + EL + b"\x1b[2;1Hcd" + EL
        self.assertTrue(_full_frame(short, 2, 80))
        self.assertFalse(_full_frame(short[:-1], 2, 80))


@posix_only
class LiveTerminal(unittest.TestCase):
    def live(self, *args, **options) -> Live:
        run = Live(args, **options)
        self.addCleanup(run.close)
        return run

    def assertCbreak(self, run):
        lflag = run.attrs()[3]
        self.assertEqual(lflag & (termios.ECHO | termios.ICANON), 0, "not in cbreak mode")
        self.assertTrue(lflag & termios.ISIG, "Ctrl-C must still signal")

    def assertRestored(self, run):
        after, before = run.attrs(), run.before
        self.assertEqual(after[3] & LFLAGS, before[3] & LFLAGS, "ECHO/ICANON/ISIG not restored")
        # Everything else too, except PENDIN: the kernel sets that state bit
        # itself when a terminal switches back to canonical input.
        pendin = getattr(termios, "PENDIN", 0)
        self.assertEqual(after[:3] + [after[3] & ~pendin] + after[4:],
                         before[:3] + [before[3] & ~pendin] + before[4:])

    def assertLeftScreen(self, data: bytes):
        self.assertIn(LEAVE, data)
        self.assertIn(SHOW, data)
        self.assertGreater(data.rfind(LEAVE), data.rfind(ENTER), "the alternate screen is still active")

    def test_every_way_out_restores_the_terminal(self):
        ways = {
            "q": lambda run: run.key(b"q"),
            "Q": lambda run: run.key(b"Q"),
            "ctrl-c": lambda run: run.key(b"\x03"),
            "SIGTERM": lambda run: run.signal(signal.SIGTERM),
            "SIGHUP": lambda run: run.signal(signal.SIGHUP),
            "SIGQUIT": lambda run: run.signal(signal.SIGQUIT),
        }
        for name, leave in ways.items():
            with self.subTest(name):
                run = Live()
                try:
                    run.wait_frame()
                    self.assertIn(ENTER, run.out)
                    self.assertIn(HIDE, run.out)
                    self.assertCbreak(run)
                    leave(run)
                    self.assertEqual(run.wait_exit(), 0)
                    self.assertRestored(run)
                    self.assertLeftScreen(bytes(run.out))
                    self.assertEqual(run.stderr(), "")
                finally:
                    run.close()

    def test_terminal_restored_when_stdout_is_gone_before_exit(self):
        run = self.live(separate_stdout=True)
        run.wait_frame()
        self.assertCbreak(run)
        run.close_stdout()  # the reader of the viewer's output disappears
        run.key(b"q")
        self.assertEqual(run.wait_exit(), 0)
        self.assertRestored(run)
        self.assertEqual(run.stderr(), "")

    def test_lost_output_ends_the_viewer_and_restores_the_terminal(self):
        run = self.live(separate_stdout=True)
        run.wait_frame()
        run.close_stdout()
        run.signal(signal.SIGWINCH)  # forces a full repaint into the dead terminal
        self.assertEqual(run.wait_exit(), 1)
        self.assertRestored(run)
        self.assertIn("output lost", run.stderr())
        self.assertNotIn("Traceback", run.stderr())

    def test_lost_input_still_restores_screen_and_attributes(self):
        # stdin on a pty of its own, stdout (the controlling terminal) stays healthy
        run = self.live("--no-color", stdin="pty")
        run.wait_frame()
        self.assertCbreak(run)
        run.close_stdin()  # input hangs up: reads return end of file
        mark = len(run.out)
        run.signal(signal.SIGWINCH)  # a repaint shows the viewer is still running
        run.wait_frame(since=mark)
        run.signal(signal.SIGTERM)
        self.assertEqual(run.wait_exit(), 0)
        self.assertLeftScreen(bytes(run.out))
        try:
            self.assertRestored(run)  # the descriptor is still valid, so the attributes are back
        except termios.error as exc:
            # Linux: once the master side is gone the slave is a hung-up terminal and tcgetattr fails with EIO, so
            # the attributes cannot be read back there; the screen, the exit status and the quiet stderr still are.
            if not (sys.platform.startswith("linux") and exc.args and exc.args[0] == errno.EIO):
                raise
        self.assertEqual(run.stderr(), "")

    def test_suspend_and_continue(self):
        run = self.live("--no-color")
        run.wait_frame()
        self.assertCbreak(run)
        mark = len(run.out)
        run.signal(signal.SIGTSTP)
        run.wait_for(lambda: f"stopped {int(signal.SIGTSTP)}" in run.status, "the viewer to stop")
        run.wait_for(lambda: LEAVE in run.since(mark) and SHOW in run.since(mark), "the screen to be left")
        self.assertRestored(run)
        self.assertLeftScreen(run.since(mark))

        mark = len(run.out)
        run.signal(signal.SIGCONT)
        run.wait_frame(since=mark)
        resumed = run.since(mark)
        self.assertIn(ENTER, resumed)
        self.assertIn(HIDE, resumed)
        self.assertLess(resumed.find(ENTER), resumed.rfind(CLEAR))
        self.assertEqual(max(_last_frame_rows(resumed)), run.rows)
        self.assertCbreak(run)

        run.key(b"q")
        self.assertEqual(run.wait_exit(), 0)
        self.assertRestored(run)
        self.assertLeftScreen(bytes(run.out))
        self.assertEqual(run.stderr(), "")

    def test_keys_step_through_focused_frames_and_rows_erase_only_their_tail(self):
        run = self.live("--no-color", "--ascii")  # ASCII frames: a row's bytes are its columns

        def draw(state):
            """The frame and plain rows the viewer must show for this state (the real view)."""
            view = dataclasses.replace(demo_snapshot(float(AT)), now=float(AT))
            return cli._safe_frame(view, run.cols, run.rows, "demo", FOOTER_HINT, state, False, ascii=True)

        def expect(state):
            return draw(state)[1]

        def showing(rows):
            return lambda: _screen(bytes(run.out), run.rows) == rows

        # Page Down moves by the rows the focused panel shows (canvas.page), else height - 6.
        page = getattr(draw(ViewState(focus="loops"))[0], "page", None)
        page = page if isinstance(page, int) and page > 0 else run.rows - 6
        steps = [(None, ViewState()), (b"3", ViewState(focus="loops")),
                 (b" ", ViewState(focus="loops", scroll=page)), (b"b", ViewState(focus="loops")),
                 (b"j", ViewState(focus="loops", scroll=1)), (b"j", ViewState(focus="loops", scroll=2)),
                 (b"k", ViewState(focus="loops", scroll=1)), (b"0", ViewState())]
        previous = None
        for key, state in steps:  # one key at a time: each frame must be on screen before the next key
            rows = expect(state)
            self.assertNotEqual(rows, previous, f"{state} would not change the screen")
            if key is not None:
                run.key(key)
            run.wait_for(showing(rows), f"the frame for {state}")
            previous = rows
        run.key(b"q")
        self.assertEqual(run.wait_exit(), 0)

        out = bytes(run.out)
        rows = list(ROW.finditer(out))
        full = [match for match in rows if len(match.group(2)) == run.cols]
        self.assertTrue(full, "a focused panel has full-width rows")
        self.assertTrue([match for match in rows if len(match.group(2)) < run.cols])
        for match in rows:
            text, erased = match.group(2), out.startswith(EL, match.end())
            self.assertLessEqual(len(text), run.cols)
            if len(text) < run.cols:  # anything shorter than the line must clear the old tail
                self.assertTrue(erased, f"row {match.group(1).decode()} is not followed by ESC [ K: {text!r}")
            else:  # a row that fills the line overwrote every cell; an erase would wipe the last one
                self.assertFalse(erased, f"full-width row {match.group(1).decode()} followed by ESC [ K")

    def test_resize_repaints_at_the_real_size(self):
        run = self.live("--no-color")  # COLUMNS=33 and LINES=11 are exported
        run.wait_frame()
        first = _last_frame_rows(bytes(run.out))
        self.assertEqual(max(first), 24)
        self.assertTrue(33 < max(len(text.decode("utf-8")) for text in first.values()) <= 80)
        mark = len(run.out)
        _set_size(run.master, 100, 30)
        run.signal(signal.SIGWINCH)
        run.wait_for(lambda: _full_frame(run.since(mark), 30, 100), "a full repaint at 100 x 30")
        rows = _last_frame_rows(run.since(mark))
        self.assertEqual(max(rows), 30)
        self.assertTrue(80 < max(len(text.decode("utf-8")) for text in rows.values()) <= 100)
        self.assertNotIn(b"needs at least", run.out)
        run.key(b"q")
        self.assertEqual(run.wait_exit(), 0)

    def test_stdin_not_a_terminal(self):
        run = self.live("--no-color", stdin="null")
        run.wait_frame()
        mark = len(run.out)
        run.signal(signal.SIGWINCH)  # still refreshing: a forced repaint arrives
        run.wait_frame(since=mark)
        self.assertEqual(run.attrs(), run.before)  # never touched while it runs
        run.signal(signal.SIGTERM)
        self.assertEqual(run.wait_exit(), 0)
        self.assertLeftScreen(bytes(run.out))
        try:
            after = run.attrs()
        except termios.error as error:
            # macOS takes a finished session's terminal away from the test's copy of it now and then (ENOTTY): what was
            # read while the viewer ran, above, is what there is to check then.
            if error.args[0] != errno.ENOTTY:
                raise
            after = run.before
        self.assertEqual(after, run.before)  # never touched
        self.assertEqual(run.stderr(), "")


class FakeCanvas:
    def __init__(self, rows, last_line=None, page=None):
        self.rows = rows
        if last_line is not None:
            self.last_line = last_line
        if page is not None:
            self.page = page

    def rows_ansi(self, color=True, depth="truecolor"):
        return list(self.rows)


class VirtualClock:
    """The loop's clock (`time.monotonic`, `time.sleep`) and its waits (`select.select`) on a clock that moves only
    while the loop waits for nothing: a wait whose descriptors are not ready returns at once and moves the clock
    by its timeout. What the loop does then depends on what it was given, never on how busy the machine is."""

    def __init__(self):
        self.now = 1000.0
        self.waited = 0.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.advance(seconds)

    def advance(self, seconds):
        seconds = max(0.0, seconds or 0.0)
        self.now += seconds
        self.waited += seconds

    def select(self, read, write, other, timeout=None):
        ready = select.select(read, write, other, 0)
        if not any(ready):
            self.advance(timeout)
        return ready

    def installed(self):
        clock = types.SimpleNamespace(monotonic=self.monotonic, sleep=self.sleep, time=time.time)
        return mock.patch.multiple(cli, time=clock, select=types.SimpleNamespace(select=self.select))


@posix_only  # its clock waits with select.select on pipes, which Windows allows only on sockets
class LiveLoop(unittest.TestCase):
    """The live loop in-process, with the view replaced by a recording stub."""

    def run_loop(self, on_frame, argv=(), first_keys=b"", size=(100, 30), demo=True):
        """on_frame(n, state, send) -> rows, (rows, last_line) or a FakeCanvas;
        send(bytes) types keys."""
        read_fd, write_fd = os.pipe()
        self.addCleanup(os.close, read_fd)
        self.addCleanup(os.close, write_fd)
        term = cli._Terminal(read_fd, None)
        written = []
        term.write = written.append
        term.size = lambda: size
        calls = []

        def send(data):
            os.write(write_fd, data)

        def stub(snapshot, width, height, source="", hint="", state=None, **extras):
            calls.append({"state": state, "hint": hint, "size": (width, height), "extras": extras})
            if len(calls) > 200:  # safety net: never hang the test run
                send(b"q")
            result = on_frame(len(calls), state, send)
            if isinstance(result, FakeCanvas):
                return result
            rows, last_line = result if isinstance(result, tuple) else (result, None)
            return FakeCanvas(rows, last_line)

        args = cli._arguments((["--demo"] if demo else []) + ["--at", AT, *argv])
        send(first_keys)
        outcome = []
        with mock.patch.object(cli, "render", stub):
            thread = threading.Thread(target=lambda: outcome.append(cli._loop(args, term)), daemon=True)
            thread.start()
            thread.join(10)
        self.assertFalse(thread.is_alive(), "the loop did not stop")
        self.assertEqual(outcome, [0])
        return calls, "".join(written)

    def test_3_then_j_reaches_render(self):
        def on_frame(n, state, send):
            if state == ViewState(focus="loops"):
                send(b"j")
            elif state == ViewState(focus="loops", scroll=1):
                send(b"q")
            return ["x"] * 30

        calls, _ = self.run_loop(on_frame, first_keys=b"3")
        states = [call["state"] for call in calls]
        self.assertEqual(states[0], ViewState())
        self.assertIn(ViewState(focus="loops", scroll=1), states)
        self.assertLess(states.index(ViewState(focus="loops")),
                        states.index(ViewState(focus="loops", scroll=1)))
        self.assertTrue(all(call["hint"] == FOOTER_HINT for call in calls))

    def page_down(self, page_of):
        """Focus tasks, press Page Down once; page_of(state) is the canvas page.
        Returns the state the view was asked to draw after the page key."""
        def on_frame(n, state, send):
            if state == ViewState(focus="tasks"):
                send(b" ")
            elif state.scroll:
                send(b"q")
            return FakeCanvas(["x"] * 30, page=page_of(state))

        calls, _ = self.run_loop(on_frame, first_keys=b"2", size=(100, 30))
        return calls[-1]["state"]

    def test_page_keys_move_by_the_rows_the_focused_panel_shows(self):
        # The page of the frame just drawn counts: 9 on the dashboard, 17 on tasks.
        state = self.page_down(lambda state: 17 if state.focus == "tasks" else 9)
        self.assertEqual(state, ViewState(focus="tasks", scroll=17))

    def test_page_keys_fall_back_to_height_minus_6(self):
        for page in (None, 0, -3, True, 2.5, "17"):  # absent, not positive, or not an int
            with self.subTest(page=page):
                self.assertEqual(self.page_down(lambda state: page), ViewState(focus="tasks", scroll=24))

    def test_focus_and_scroll_set_the_starting_state(self):
        calls, _ = self.run_loop(lambda n, state, send: send(b"q") or ["x"] * 30,
                                 argv=["--focus", "events", "--scroll", "4"])
        self.assertEqual(calls[0]["state"], ViewState(focus="events", scroll=4))

    def test_last_line_hook_clamps_the_scroll(self):
        def on_frame(n, state, send):
            if state == ViewState(focus="loops"):
                send(b"G")
            elif state == ViewState(focus="loops", scroll=3):
                send(b"q")
            return ["x"] * 30, 3

        calls, _ = self.run_loop(on_frame, first_keys=b"3")
        states = [call["state"] for call in calls]
        self.assertIn(ViewState(focus="loops", scroll=10**9), states)  # drawn once, then clamped
        self.assertEqual(states[-1], ViewState(focus="loops", scroll=3))

    def test_held_key_repaints_at_once_but_reads_data_once_per_interval(self):
        loads = []
        clock = VirtualClock()

        def counting_load(args, previous):
            loads.append(clock.monotonic())
            return demo_snapshot(float(AT)), "demo", ""

        def on_frame(n, state, send):
            send(b"j" if n < 40 else b"q")
            return ["x"] * 30

        with clock.installed(), mock.patch.object(cli, "_load", counting_load):
            calls, _ = self.run_loop(on_frame, argv=["--interval", "60"])
        self.assertEqual(len(loads), 1)
        self.assertEqual(calls[-1]["state"].scroll, 39)
        # 40 frames at the animation rate would wait 5 seconds: keys repaint at once, so no frame waited at all.
        self.assertEqual(clock.waited, 0.0)

    def test_data_is_reread_every_interval(self):
        loads = []
        clock = VirtualClock()

        def counting_load(args, previous):
            loads.append(clock.monotonic())
            return demo_snapshot(float(AT)), "demo", ""

        def on_frame(n, state, send):
            if len(loads) >= 3 or clock.monotonic() - loads[0] > 3:
                send(b"q")
            return ["x"] * 30

        with clock.installed(), mock.patch.object(cli, "_load", counting_load):
            self.run_loop(on_frame, argv=["--interval", "0.3"])
        self.assertGreaterEqual(len(loads), 3)
        gaps = [b - a for a, b in zip(loads, loads[1:])]
        self.assertTrue(all(gap >= 0.29 for gap in gaps), gaps)  # never more often than asked
        self.assertLess(loads[2] - loads[0], 1.5, gaps)  # but again and again

    def test_a_shorter_row_erases_the_old_tail(self):
        def on_frame(n, state, send):
            send(b"j" if n == 1 else b"q")
            return ["a much longer first row"] * 30 if n == 1 else ["short"] * 30

        _, out = self.run_loop(on_frame, argv=["--no-color"])
        self.assertIn("\x1b[1;1Ha much longer first row\x1b[K", out)
        self.assertIn("\x1b[1;1Hshort\x1b[K", out)

    def test_a_frame_that_raises_shows_one_line_and_the_loop_goes_on(self):
        def on_frame(n, state, send):
            send(b"j" if n == 1 else b"q")
            if n == 1:
                raise RuntimeError("boom")
            return ["x"] * 30

        calls, out = self.run_loop(on_frame)
        self.assertEqual(len(calls), 2)
        self.assertIn("agentgraph could not draw this frame: boom\x1b[K", out)

    def test_the_error_frame_is_sanitised_and_clipped(self):
        for cols, expected in ((200, "  agentgraph could not draw this frame: " + CLEAN),
                               (60, ("  agentgraph could not draw this frame: " + CLEAN)[:60])):
            with self.subTest(cols=cols):
                def on_frame(n, state, send):
                    send(b"j" if n == 1 else b"q")
                    if n == 1:
                        raise RuntimeError(NASTY)
                    return ["x"] * 30

                _, out = self.run_loop(on_frame, size=(cols, 30))
                second_row = [m.group(2) for m in re.finditer(r"\x1b\[(\d+);1H([^\x1b]*)", out)
                              if m.group(1) == "2"]
                self.assertEqual(second_row[0], expected)  # the error frame, before the next frame
                self.assertTrue(_printable_ascii(out.replace("\x1b", "")), repr(out[:300]))
                for bad in ("\x1b[31m", "\x7f", "\n", "🙂", "\u0301"):
                    self.assertNotIn(bad, out)

    def test_live_frames_get_the_telemetry_envelope_built_once_per_read(self):
        reads, loads, made = [], [], []
        clock = VirtualClock()

        class FakeTelemetry:
            def __init__(self, **options):
                made.append(options)

            def after_read(self, snap, ok, note=""):
                reads.append((ok, note))

            def envelope(self):
                return {"stale_seconds": 1.0, "harvest": None}

        def live_load(args, previous):
            loads.append(clock.monotonic())
            return demo_snapshot(float(AT)), "live", ""

        def on_frame(n, state, send):
            send(b"j" if n < 10 else b"q")
            return ["x"] * 30

        with clock.installed(), mock.patch.object(cli, "_load", live_load), \
                mock.patch.object(cli, "_Telemetry", FakeTelemetry):
            calls, _ = self.run_loop(on_frame, argv=["--interval", "60"], demo=False)
        self.assertEqual(len(loads), 1)
        self.assertEqual(reads, [(True, "")])  # one data read, one telemetry refresh, many frames
        self.assertEqual(made[0]["activity_interval"], 60.0)  # the database is read no faster than the data
        self.assertGreater(len(calls), 5)
        self.assertTrue(all(call["extras"].get("telemetry") == {"stale_seconds": 1.0, "harvest": None}
                            for call in calls))
        self.assertTrue(all(call["hint"] == FOOTER_HINT for call in calls))

    def test_the_demo_has_no_telemetry(self):
        calls, _ = self.run_loop(lambda n, state, send: send(b"q") or ["x"] * 30)
        self.assertNotIn("telemetry", calls[0]["extras"])

    def test_scrolling_after_bang_goes_on_from_where_it_jumped(self):
        def on_frame(n, state, send):
            canvas = FakeCanvas(["x"] * 30, last_line=50)
            if state.jump == 1:
                canvas.scroll = 12  # the view put the trouble node at line 12
                send(b"j")
            elif state.focus == "tasks" and not state.jump:
                send(b"q")
            return canvas

        calls, _ = self.run_loop(on_frame, first_keys=b"!")
        states = [call["state"] for call in calls]
        self.assertIn(ViewState(focus="tasks", jump=1), states)
        self.assertEqual(states[-1], ViewState(focus="tasks", scroll=13))

    def test_enter_opens_the_drawer_and_esc_closes_it_first(self):
        def on_frame(n, state, send):
            if state == ViewState(focus="tasks"):
                send(b"j\r")
            elif state == ViewState(focus="tasks", scroll=1, inspect=True):
                send(b"\x1b")
            elif state == ViewState(focus="tasks", scroll=1) and n > 2:
                send(b"q")
            return ["x"] * 30

        calls, _ = self.run_loop(on_frame, first_keys=b"2")
        states = [call["state"] for call in calls]
        self.assertIn(ViewState(focus="tasks", scroll=1, inspect=True), states)
        self.assertEqual(states[-1], ViewState(focus="tasks", scroll=1))  # esc closed only the drawer
        self.assertEqual(cli._apply_keys(ViewState(focus="agents"), ["enter", "backspace", "backspace"], page=10),
                         (ViewState(), False))

    def test_quit_keys(self):
        for key in ("q", "Q", "ctrl-c"):
            state, quit_ = cli._apply_keys(ViewState(), ["j", key, "j"], page=10)
            self.assertEqual((state, quit_), (ViewState(scroll=1), True))
        self.assertEqual(cli._apply_keys(ViewState(), ["3", "j"], page=10),
                         (ViewState(focus="loops", scroll=1), False))

    def test_graph_keys(self):
        self.assertEqual(cli._apply_keys(ViewState(), ["v", "j", "j", "enter"], page=10),
                         (ViewState(focus="graph", scroll=2, inspect=True), False))
        self.assertEqual(cli._apply_keys(ViewState(focus="tasks", scroll=4), ["7"], page=10),
                         (ViewState(focus="graph"), False))
        self.assertEqual(cli._apply_keys(ViewState(focus="graph", scroll=5), ["g"], page=10),
                         (ViewState(focus="graph"), False))  # g stays the jump to the top
        self.assertEqual(cli._apply_keys(ViewState(focus="graph", scroll=2, inspect=True), ["esc", "backspace"], page=10),
                         (ViewState(), False))

    def test_f_and_z_reach_the_view_on_the_graph_tab(self):
        def on_frame(n, state, send):
            if state == ViewState(focus="graph"):
                send(b"f")
            elif state == ViewState(focus="graph", active_only=True):
                send(b"z")
            elif state.graph_mode == "dag":
                send(b"q")
            return ["x"] * 30

        calls, _ = self.run_loop(on_frame, first_keys=b"7")
        states = [call["state"] for call in calls]
        self.assertIn(ViewState(focus="graph", active_only=True), states)
        self.assertEqual(states[-1], ViewState(focus="graph", active_only=True, graph_mode="dag"))

    def test_s_in_the_demo_opens_the_drawer_with_a_hint_and_asks_nothing(self):
        asked = []

        def on_frame(n, state, send):
            if state == ViewState(focus="graph", scroll=1):
                send(b"s")
            elif state.inspect:
                send(b"q")
            return ["x"] * 30

        with mock.patch.object(cli, "_ask_sidechat", lambda q, m: asked.append(q) or "never"):
            calls, _ = self.run_loop(on_frame, first_keys=b"7j")
        self.assertEqual(asked, [])
        last = calls[-1]
        self.assertEqual(last["state"], ViewState(focus="graph", scroll=1, inspect=True))
        side = last["extras"]["telemetry"]["sidechat"]
        self.assertEqual((side["target"], side["status"]), ("agent explorer", "demo"))
        self.assertIn("--demo", side["text"])
        self.assertNotIn("telemetry", calls[0]["extras"])  # nothing asked yet: the demo still has no envelope

    def test_s_asks_in_the_background_and_the_reply_reaches_the_drawer(self):
        release, questions, shown = threading.Event(), [], []
        fake_key = "AKIA" + "Q7" * 8  # a synthetic AWS-style key, built here so no key-shaped literal is in the file

        def fake_ask(question, main):
            questions.append((question, main))
            release.wait(5)
            return f"n6 is stuck on the same test.\nSee /srv/build/project/src/x.py, key {fake_key}"

        class FakeTelemetry:
            def __init__(self, **options):
                self.sidechat = None

            def after_read(self, snap, ok, note=""):
                pass

            def envelope(self):
                return {"stale_seconds": 1.0}

        real_with = cli._with_sidechat

        def recording(envelope, side):
            out = real_with(envelope, side)
            shown.append(((out or {}).get("sidechat") or {}).get("status"))
            return out

        def on_frame(n, state, send):
            status = shown[-1]
            if n == 1:
                send(b"s")  # the hub is selected: ask about it
            elif status == "asking":
                if shown.count("asking") == 2:
                    send(b"s")  # a question is out: ignored
                if shown.count("asking") >= 3:
                    release.set()
            elif status == "ready":
                send(b"q")
            return ["x"] * 30

        with mock.patch.object(cli, "_ask_sidechat", fake_ask), \
                mock.patch.object(cli, "_load", lambda args, previous: (demo_snapshot(float(AT)), "live", "")), \
                mock.patch.object(cli, "_Telemetry", FakeTelemetry), mock.patch.object(cli, "_with_sidechat", recording):
            calls, _ = self.run_loop(on_frame, demo=False, argv=["--focus", "graph"])
        self.assertEqual(len(questions), 1, "a second s while a question is out asks nothing")
        question, main = questions[0]
        self.assertEqual(main, "ses_root")
        self.assertIn("agent orchestrator", question)
        self.assertIn("Live graph (compact):", question)
        self.assertEqual(shown[0], None)
        self.assertIn("asking", shown)  # the frames went on while the question was out
        final = calls[-1]["extras"]["telemetry"]
        self.assertEqual(final["stale_seconds"], 1.0)  # the live envelope, with the side chat added
        side = final["sidechat"]
        self.assertEqual((side["target"], side["status"]), ("agent orchestrator", "ready"))
        self.assertIn("n6 is stuck on the same test.", side["text"])
        self.assertNotIn("/srv/build", side["text"])
        self.assertNotIn(fake_key, side["text"])
        self.assertNotIn("Q7Q7", side["text"])
        self.assertIn("key [masked]", side["text"])  # mask_secrets replaced the key, it did not just drop the line
        self.assertTrue(calls[-1]["state"].inspect)


@posix_only
class TerminalCleanup(unittest.TestCase):
    """The terminal owner in-process on a pty: cleanup order and signals."""

    def setUp(self):
        self.master, self.slave = pty.openpty()
        self.out_r, self.out_w = os.pipe()
        self.before = termios.tcgetattr(self.slave)
        self.handlers = {sig: signal.getsignal(sig) for sig in cli.HELD_SIGNALS}
        self.addCleanup(self.close_fds)

    def close_fds(self):
        for sig, handler in self.handlers.items():  # never leave a test handler behind
            signal.signal(sig, signal.SIG_DFL if handler is None else handler)
        for fd in (self.master, self.slave, self.out_r, self.out_w):
            if fd is not None:
                with contextlib.suppress(OSError):
                    os.close(fd)

    def opened(self):
        term = cli._Terminal(self.slave, self.out_w)
        term.open()
        self.assertEqual(termios.tcgetattr(self.slave)[3] & (termios.ECHO | termios.ICANON), 0)
        self.assertNotEqual(signal.getsignal(signal.SIGTERM), self.handlers[signal.SIGTERM])
        return term

    def assertRestored(self):
        self.assertEqual(termios.tcgetattr(self.slave)[3] & LFLAGS, self.before[3] & LFLAGS)
        self.assertEqual({sig: signal.getsignal(sig) for sig in cli.HELD_SIGNALS}, self.handlers)

    def screen_output(self):
        os.close(self.out_w)
        self.out_w = None
        with os.fdopen(os.dup(self.out_r), "rb") as pipe:
            return pipe.read()

    def lose_input(self, term, failure):
        """Make the next input check fail the way `failure` says, then wait for keys."""
        with mock.patch.object(cli.select, "select", side_effect=failure):
            self.assertIsNone(term.read_keys(time.monotonic()))

    def test_input_failure_still_restores_screen_and_attributes(self):
        for failure in (OSError(errno.EIO, "input hung up"), ValueError("file descriptor closed")):
            with self.subTest(failure=repr(failure)):
                term = self.opened()
                self.lose_input(term, failure)
                term.close()
                self.assertRestored()  # the descriptor is still valid: attributes are back
                self.assertTrue(self.screen_output().endswith(cli.LEAVE_SCREEN.encode()))
                os.close(self.out_r)
                self.out_r, self.out_w = os.pipe()

    def test_input_at_end_of_file_still_restores_screen_and_attributes(self):
        term = self.opened()
        with mock.patch.object(cli.os, "read", return_value=b""):
            with mock.patch.object(cli.select, "select", return_value=([self.slave], [], [])):
                self.assertIsNone(term.read_keys(time.monotonic()))
        term.close()
        self.assertRestored()
        output = self.screen_output()
        self.assertIn(LEAVE, output)
        self.assertIn(SHOW, output)

    def test_screen_is_restored_whatever_restoring_the_attributes_raises(self):
        term = self.opened()
        with mock.patch.object(cli.termios, "tcsetattr", side_effect=RuntimeError("unexpected")):
            term.close()
        termios.tcsetattr(self.slave, termios.TCSANOW, self.before)
        self.assertTrue(self.screen_output().endswith(cli.LEAVE_SCREEN.encode()))
        self.assertRestored()

    def test_attributes_first_then_screen_even_when_output_is_broken(self):
        term = self.opened()
        seen = []
        emit = term._emit_quietly

        def recording_emit(text, timeout=1.0):
            seen.append((text, bool(termios.tcgetattr(self.slave)[3] & termios.ICANON)))
            return emit(text, timeout)

        term._emit_quietly = recording_emit
        os.close(self.out_r)  # nobody reads the output any more: the screen write fails
        term.close()
        self.assertEqual(seen, [(cli.LEAVE_SCREEN, True)])  # attributes were already back
        self.assertRestored()

    def test_screen_is_restored_even_when_the_attributes_cannot_be(self):
        term = self.opened()
        with mock.patch.object(cli.termios, "tcsetattr", side_effect=termios.error("no")):
            term.close()
        termios.tcsetattr(self.slave, termios.TCSANOW, self.before)
        self.assertTrue(os.read(self.out_r, 4096).endswith(cli.LEAVE_SCREEN.encode()))
        self.assertRestored()

    def test_a_signal_during_cleanup_waits_until_it_is_done(self):
        term = self.opened()
        pending = []

        def interrupted_emit(text, timeout=1.0):
            # a second Ctrl-C while restoring, sent to this thread: the kernel may hand a process-wide signal to any thread that does not
            # block it, and then it is not pending here (and, delivered there, it interrupts the test)
            signal.pthread_kill(threading.get_ident(), signal.SIGINT)
            pending.append(signal.SIGINT in signal.sigpending())
            return True

        term._emit_quietly = interrupted_emit
        term.close()  # neither KeyboardInterrupt nor _Stop escapes
        self.assertEqual(pending, [True])  # held, not delivered halfway
        self.assertRestored()

    def test_only_one_stop_is_ever_raised(self):
        term = cli._Terminal(None, None)
        with self.assertRaises(cli._Stop):
            term._on_stop(signal.SIGTERM, None)
        self.assertIsNone(term._on_stop(signal.SIGHUP, None))
        self.assertEqual(term.stop, signal.SIGTERM)
        self.assertFalse(issubclass(cli._Stop, Exception))  # `except Exception` cannot swallow it


@contextlib.contextmanager
def _stderr_fd():
    """Capture what is written to file descriptor 2."""
    captured = io.BytesIO()
    with tempfile.TemporaryFile() as tmp:
        sys.stderr.flush()
        saved = os.dup(2)
        os.dup2(tmp.fileno(), 2)
        try:
            yield captured
        finally:
            os.dup2(saved, 2)
            os.close(saved)
            tmp.seek(0)
            captured.write(tmp.read())


def _cli(*args, **options):
    options.setdefault("encoding", "utf-8")  # the CLI writes UTF-8; Windows' locale default would not read it
    return subprocess.run([sys.executable, "-m", "agentgraph", *args], cwd=PROJECT,
                          capture_output=True, text=True, timeout=30, **options)


class Arguments(unittest.TestCase):
    def test_bad_values_are_usage_errors(self):
        for bad in (["--width", "0"], ["--height", "-3"], ["--at", "nan"], ["--at", "1e30"],
                    ["--at", "inf"], ["--at", "-1"], ["--focus", "nope"], ["--scroll", "-1"]):
            with self.subTest(bad):
                result = _cli("--demo", "--once", *bad)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("error", result.stderr)
                self.assertEqual(result.stdout, "")
        for edge in ("0", "4102444800", "1795000000.5"):
            self.assertEqual(cli._arguments(["--at", edge]).at, float(edge))
        self.assertEqual(cli._arguments(["--width", "1", "--height", "1"]).width, 1)

    def assertFocusedAndScrolled(self, export):
        """export(focus, scroll) -> list of frame rows. A focused panel is not the
        dashboard, and scrolling by 5 moves its rows up by 5."""
        dashboard, top, scrolled = export("all", 0), export("events", 0), export("events", 5)
        self.assertEqual(len(dashboard), len(top))
        self.assertNotEqual(top, dashboard)
        self.assertNotEqual(scrolled, top)
        moved = [i for i in range(len(scrolled) - 5)
                 if scrolled[i] == top[i + 5] and sum(ch.isalnum() for ch in scrolled[i]) >= 3
                 and scrolled[i] not in dashboard]
        self.assertGreaterEqual(len(moved), 3, "the panel's lines did not move up by the scroll")

    def test_once_exports_a_focused_scrolled_panel(self):
        def export(focus, scroll):
            result = _cli("--demo", "--once", "--focus", focus, "--scroll", str(scroll), "--no-color",
                          "--width", "120", "--height", "20", "--at", AT)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn("\x1b", result.stdout)
            rows = result.stdout.splitlines()
            self.assertEqual(len(rows), 20)
            return rows

        self.assertFocusedAndScrolled(export)

    def test_html_exports_a_focused_scrolled_panel(self):
        def export(focus, scroll):
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "frame.html"
                result = _cli("--demo", "--html", str(path), "--focus", focus, "--scroll", str(scroll),
                              "--width", "120", "--height", "20", "--at", AT)
                self.assertEqual(result.returncode, 0, result.stderr)
                page = path.read_text(encoding="utf-8")
            body = re.search(r"<pre>(.*)</pre>", page, re.S)  # the frame only, not the title
            self.assertIsNotNone(body)
            return body.group(1).split("\n")

        self.assertFocusedAndScrolled(export)

    def test_focus_graph_draws_the_live_graph_tab(self):
        self.assertEqual(cli._arguments(["--focus", "graph"]).focus, "graph")
        result = _cli("--demo", "--once", "--focus", "graph", "--no-color", "--width", "110", "--height", "36",
                      "--at", AT)
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = result.stdout.splitlines()
        self.assertEqual(len(rows), 36)
        self.assertIn(" 7 Graph ", rows[0])
        self.assertTrue(rows[2].startswith("╭─ 7 Graph "), rows[2])
        self.assertIn("Task dependency DAG", result.stdout)
        ascii_result = _cli("--demo", "--once", "--focus", "graph", "--ascii", "--width", "110", "--height", "36",
                            "--at", AT)
        self.assertEqual(ascii_result.returncode, 0, ascii_result.stderr)
        self.assertTrue(all(ch < "\x7f" for ch in ascii_result.stdout))
        self.assertIn("7 Graph", ascii_result.stdout)
        overview = _cli("--demo", "--once", "--no-color", "--width", "110", "--height", "36", "--at", AT)
        self.assertTrue(overview.stdout.splitlines()[2].startswith("╭─ Live Graph "))
        self.assertIn("v full graph", overview.stdout)

    def test_focus_and_scroll_reach_render_in_once_and_html(self):
        seen = []

        def stub(snapshot, width, height, source="", hint="", state=None, **extras):
            seen.append(state)
            return FakeCanvas(["frame"])

        with mock.patch.object(cli, "render", stub), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(["--demo", "--once", "--focus", "loops", "--scroll", "2",
                                       "--width", "80", "--height", "24"]), 0)
        self.assertEqual(seen, [ViewState(focus="loops", scroll=2)])

        pages = []

        def html_stub(snapshot, width, height, source="", state=None):
            pages.append(state)
            return "<pre>frame</pre>"

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(cli, "render_html", html_stub):
            path = Path(tmp) / "out" / "frame.html"
            self.assertEqual(cli.main(["--demo", "--html", str(path), "--focus", "events"]), 0)
            self.assertEqual(path.read_text(encoding="utf-8"), "<pre>frame</pre>")
        self.assertEqual(pages, [ViewState(focus="events")])

    def test_a_frame_that_raises_is_one_sanitised_line_and_exit_1(self):
        def broken(*args, **kwargs):
            raise RuntimeError(NASTY)

        for argv, target in ((["--demo", "--once"], "render"),
                             (["--demo", "--html", os.devnull + "/x.html"], "render_html")):
            with self.subTest(argv[1]):
                with mock.patch.object(cli, target, broken), _stderr_fd() as err, \
                        contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(cli.main(argv), 1)
                self.assertEqual(err.getvalue(), f"agentgraph: could not draw the frame: {CLEAN}\n".encode())
                self.assertEqual(out.getvalue(), "")

    @posix_only  # a path under the null device
    def test_an_unwritable_html_path_is_reported_sanitised(self):
        path = os.devnull + "/\x1b[31m🙂\n.html"
        with _stderr_fd() as err:
            self.assertEqual(cli.main(["--demo", "--html", path, "--at", AT]), 1)
        line = err.getvalue().decode("ascii")
        self.assertTrue(line.startswith("agentgraph: could not write /dev/null/?[31m? .html: "), line)
        self.assertEqual(line.count("\n"), 1)
        self.assertTrue(_printable_ascii(line), repr(line))

    def test_the_sanitiser(self):
        self.assertEqual(cli._plain_text(NASTY, 200), CLEAN)
        self.assertEqual(cli._plain_text(NASTY, 12), CLEAN[:12])
        self.assertEqual(cli._plain_text("  \t\n ", 10), "")
        self.assertEqual(cli._plain_text("\x00\x1f\x80\x9b\xa0\u2028x", 20), "??????x")
        self.assertEqual(cli._plain_text("abc", 0), "")

    def test_the_stderr_line_fits_a_terminal(self):
        with _stderr_fd() as err, mock.patch.object(cli.os, "isatty", return_value=True), \
                mock.patch.object(cli.os, "get_terminal_size", return_value=os.terminal_size((30, 10))):
            cli._complain(NASTY)
        self.assertEqual(err.getvalue(), ("agentgraph: " + CLEAN)[:30].encode() + b"\n")

    @posix_only  # exit status 128 + SIGPIPE
    def test_once_into_a_closed_pipe_exits_quietly(self):
        # A frame far larger than a pipe holds, so the writer is still busy when the reader goes.
        # The child must write the way a user's shell runs it: with PYTHONUNBUFFERED=1 (as tests/ci_run.py sets it for
        # this very process) Python writes straight to the pipe, and on Linux a write that the reader's exit cuts short
        # returns the bytes that did go through, which the interpreter takes for success: exit 0 and a lost tail, with
        # no BrokenPipeError for the program to catch. That is Python's behaviour, not the viewer's; macOS reports it.
        env = {k: v for k, v in os.environ.items() if k != "PYTHONUNBUFFERED"}
        with tempfile.TemporaryFile() as err:
            child = subprocess.Popen(
                [sys.executable, "-m", "agentgraph", "--demo", "--once", "--no-color",
                 "--width", "600", "--height", "300", "--at", AT],
                cwd=PROJECT, env=env, stdout=subprocess.PIPE, stderr=err)
            try:
                first = child.stdout.readline()
                child.stdout.close()  # like `| head -1`
                code = child.wait(timeout=30)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
            err.seek(0)
            stderr = err.read().decode(errors="replace")
        self.assertIn(b"AGENTGRAPH", first)
        self.assertEqual(stderr, "")  # no traceback, no "Exception ignored"
        self.assertEqual(code, 141)  # 128 + SIGPIPE, like a standard tool cut off by a pipe

    def test_piped_live_mode_gives_one_plain_frame(self):
        result = _cli("--demo", "--width", "100", "--height", "30", "--at", AT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(result.stdout.splitlines()), 30)
        self.assertNotIn("\x1b", result.stdout)
        self.assertTrue(all(len(line) <= 100 for line in result.stdout.splitlines()))

    def test_dir_and_session_reach_the_data_source(self):
        calls = []

        def fake_build(**kwargs):
            calls.append(kwargs)
            return demo_snapshot(float(AT))

        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch("agentgraph.sources.build_snapshot", fake_build), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = cli.main(["--once", "--dir", tmp, "--session", "ses_x", "--interval", "0.5",
                             "--no-color", "--width", "100", "--height", "30", "--at", AT])
        self.assertEqual(code, 0)
        self.assertEqual(calls[0]["graph_dir"], Path(tmp))
        self.assertEqual(calls[0]["root_id"], "ses_x")
        self.assertEqual(len(out.getvalue().splitlines()), 30)


class TtyBuffer(io.StringIO):
    encoding = "utf-8"

    def isatty(self):
        return True


class Colour(unittest.TestCase):
    def once(self, *argv, env=None):
        with mock.patch.dict(os.environ, env or {}, clear=False), contextlib.redirect_stdout(TtyBuffer()) as out:
            for name in ("NO_COLOR", "COLORTERM", "TERM"):
                if name not in (env or {}):
                    os.environ.pop(name, None)
            self.assertEqual(cli.main(["--demo", "--once", "--width", "80", "--height", "24", "--at", AT, *argv]), 0)
        return out.getvalue()

    def test_no_color_env_and_flag_strip_every_escape_but_keep_unicode(self):
        for argv, env in (((), {"NO_COLOR": "1"}), (("--no-color",), {"COLORTERM": "truecolor"})):
            with self.subTest(argv=argv, env=env):
                text = self.once(*argv, env=env)
                self.assertNotIn("\x1b", text)
                self.assertEqual(len(text.splitlines()), 24)
                for glyph in ("╭", "─", "╮", "│", "╰", "╯", "◆", "✓", "…"):  # a UTF-8 terminal keeps the crisp frame
                    self.assertIn(glyph, text)
                for ugly in ("+-", "-+", "~"):
                    self.assertNotIn(ugly, text)

    def test_ascii_only_for_a_terminal_without_utf8_or_when_asked(self):
        text = self.once("--no-color", "--ascii")
        self.assertTrue(_printable_ascii(text))
        self.assertIn("+-", text)
        self.assertEqual(len(text.splitlines()), 24)
        with mock.patch.object(TtyBuffer, "encoding", "ascii"):
            for argv in ((), ("--no-color",)):
                with self.subTest(argv=argv):
                    text = self.once(*argv)
                    self.assertTrue(_printable_ascii(text.replace("\x1b", "")), repr(text[:200]))
                    self.assertNotIn("╭", text)
        coloured = self.once(env={"COLORTERM": "truecolor"})
        self.assertIn("╭", coloured)  # colour and Unicode together on a UTF-8 terminal

    def test_colour_depth_follows_the_terminal(self):
        self.assertIn("38;2;", self.once(env={"COLORTERM": "truecolor"}))
        c256 = self.once(env={"TERM": "xterm-256color"})
        self.assertIn("38;5;", c256)
        self.assertNotIn("38;2;", c256)
        c16 = self.once(env={"TERM": "xterm"})
        self.assertIn("\x1b[", c16)
        self.assertNotIn("38;5;", c16)
        self.assertNotIn("38;2;", c16)
        self.assertIn("\x1b[", self.once(env={"NO_COLOR": ""}))  # an empty NO_COLOR does not count

    def test_helpers(self):
        args = cli._arguments(["--demo"])
        self.assertFalse(cli._wants_color(args, {"NO_COLOR": "1"}))
        self.assertTrue(cli._wants_color(args, {}))
        self.assertFalse(cli._wants_color(cli._arguments(["--no-color"]), {}))
        for encoding in ("utf-8", "UTF-8", "utf8", "UTF_8"):
            self.assertFalse(cli._ascii_output(encoding), encoding)  # --no-color has nothing to do with it
        for encoding in ("ascii", "latin-1", "cp1252", None, ""):
            self.assertTrue(cli._ascii_output(encoding), encoding)
        self.assertTrue(cli._ascii_output("utf-8", forced=True))
        self.assertTrue(cli._arguments(["--ascii"]).ascii)
        self.assertFalse(cli._arguments([]).ascii)
        self.assertEqual(cli._render_extras(None, False), {})
        self.assertEqual(cli._render_extras({"a": 1}, True), {"telemetry": {"a": 1}, "ascii": True})


class SideChat(unittest.TestCase):
    def wait(self, side):
        side.thread.join(5)
        self.assertFalse(side.thread.is_alive())

    def test_one_question_at_a_time_then_the_answer(self):
        gate, asked = threading.Event(), []

        def ask(question, main):
            asked.append((question, main))
            gate.wait(5)
            return "line one\n\nline two  \x1b[31mred\x1b[0m\n" + "x" * 5000

        side = cli._SideChat(ask, clock=lambda: 42.0)
        self.assertIsNone(side.view())
        self.assertTrue(side.request("step n6", "q?", "ses_root"))
        self.assertEqual(side.view(), {"target": "step n6", "status": "asking", "text": "", "updated": 42.0})
        self.assertFalse(side.request("step n7", "again?", "ses_root"))  # in flight: refused, not queued
        gate.set()
        self.wait(side)
        view = side.view()
        self.assertEqual((view["target"], view["status"]), ("step n6", "ready"))
        self.assertTrue(view["text"].startswith("line one\n\nline two  red\n"), view["text"][:60])  # escapes removed
        self.assertLessEqual(len(view["text"]), cli.SIDE_REPLY_CHARS)
        self.assertEqual(asked, [("q?", "ses_root")])
        self.assertTrue(side.request("step n7", "again?", "ses_root"))  # done: the next question may go
        self.wait(side)

    def test_errors_demo_and_no_main_session(self):
        def broken(question, main):
            raise RuntimeError("refused: /srv/build/secret/project is locked")

        side = cli._SideChat(broken)
        side.request("agent oracle", "q", "ses_root")
        self.wait(side)
        view = side.view()
        self.assertEqual(view["status"], "error")
        self.assertIn("refused", view["text"])
        self.assertNotIn("/srv/build", view["text"])
        never = cli._SideChat(lambda q, m: self.fail("asked"))
        self.assertTrue(never.request("agent oracle", "q", "ses_root", demo=True))
        self.assertEqual(never.view()["status"], "demo")
        self.assertIsNone(never.thread)
        never.request("agent oracle", "q", None)
        self.assertEqual(never.view()["status"], "error")
        self.assertIn("no main session", never.view()["text"])

    def test_a_reply_keeps_its_unicode_and_loses_controls_and_paths(self):
        reply = ("Ready \u2014 n2 is running\u2026 caf\u00e9, \u65e5\u672c\u8a9e ok\n"
                 "\tsee C:\\Users\\Jane Doe\\AppData\\Local\\notes.txt and https://example.com/a/b\x07\x1b[2J\x9b1m\n"
                 "token=abcdefgh12345678\n\n")
        text = cli._side_text(reply)
        self.assertEqual(text.splitlines()[0], "Ready \u2014 n2 is running\u2026 caf\u00e9, \u65e5\u672c\u8a9e ok")
        self.assertNotIn("?", text)
        for gone in ("Jane", "Doe", "AppData", "\x07", "\x1b", "\x9b"):
            self.assertNotIn(gone, text)
        self.assertIn("see \u2026 and https://example.com/a/b", text)  # the URL is not a path
        self.assertIn("token=[masked]", text)
        self.assertFalse(text.endswith("\n"))

    def test_close_stops_a_run_in_flight_and_one_that_starts_after(self):
        started, stopped = threading.Event(), []
        release = threading.Event()
        proc = object()

        def ask(question, main, on_proc=None):
            on_proc(proc)
            started.set()
            release.wait(5)  # the host runs until it is stopped
            on_proc(None)
            raise RuntimeError("the side chat failed: it exited with code -15")

        def stop(target):
            stopped.append(target)
            release.set()

        side = cli._SideChat(ask, stop=stop)
        side.request("agent oracle", "q", "ses_root")
        self.assertTrue(started.wait(5))
        side.close()
        self.wait(side)
        self.assertEqual(stopped, [proc])
        self.assertEqual(side.view()["status"], "error")
        side.close()  # again: nothing is left to stop
        self.assertEqual(stopped, [proc])
        late = []
        closed = cli._SideChat(lambda q, m, on_proc=None: on_proc(proc) or "x", stop=late.append)
        closed.close()
        closed.request("agent oracle", "q", "ses_root")
        self.wait(closed)
        self.assertEqual(late, [proc])  # started after the view quit: stopped at once
        plain = cli._SideChat(lambda q, m: "fine", stop=late.append)  # an ask without on_proc still works
        plain.request("agent oracle", "q", "ses_root")
        self.wait(plain)
        plain.close()
        self.assertEqual(plain.view()["text"], "fine")

    def test_close_stops_model_one_starts_no_fallback_and_joins_the_thread(self):
        started, stopped, release, procs = threading.Event(), [], threading.Event(), []
        first, second = object(), object()

        def ask(question, main, on_proc=None, cancelled=None):
            for proc in (first, second):  # as sidechat.ask: the fallback model only when not cancelled
                if cancelled():
                    raise RuntimeError("the side chat was stopped; the other model was not tried")
                procs.append(proc)
                on_proc(proc)
                started.set()
                release.wait(5)  # runs until it is stopped, then fails
                on_proc(None)
            return "never"

        def stop(target):
            stopped.append(target)
            release.set()

        side = cli._SideChat(ask, stop=stop)
        side.request("agent oracle", "q", "ses_root")
        self.assertTrue(started.wait(5))
        side.close()
        self.assertFalse(side.thread.is_alive())  # joined by close
        self.assertEqual((procs, stopped), ([first], [first]))  # model two never started
        self.assertIn("other model was not tried", side.view()["text"])
        self.assertTrue(side.closed())

    def test_the_live_loop_closes_the_side_chat_however_it_ends(self):
        closed = []
        real = cli._SideChat

        class Side(real):
            def close(self):
                closed.append(True)
                super().close()

        args = types.SimpleNamespace(interval=1.0, demo=True, ascii=False, at=None, sidechat=None)
        for failure in (cli._Stop(), KeyboardInterrupt()):
            with self.subTest(failure=type(failure).__name__), mock.patch.object(cli, "_SideChat", Side), \
                    mock.patch.object(cli, "_wants_color", return_value=False), \
                    mock.patch.object(cli, "_initial_state", return_value=ViewState()), \
                    mock.patch.object(cli, "_load", side_effect=failure):
                closed.clear()
                with self.assertRaises(type(failure)):
                    cli._loop(args, types.SimpleNamespace(stop=None, encoding="utf-8"))
                self.assertEqual(closed, [True])

    def test_s_is_only_a_graph_tab_key(self):
        asked = []
        ask = lambda state: asked.append(state) or True  # noqa: E731
        state, quit_, started = cli._live_keys(ViewState(focus="graph", scroll=2), ["s"], 10, ask)
        self.assertEqual((state, quit_, started), (ViewState(focus="graph", scroll=2, inspect=True), False, True))
        for start in (ViewState(), ViewState(focus="tasks"), ViewState(focus="graph", help=True)):
            self.assertEqual(cli._live_keys(start, ["s"], 10, ask), (start, False, False))
        self.assertEqual(len(asked), 1)
        nothing = cli._live_keys(ViewState(focus="graph"), ["s"], 10, lambda state: False)
        self.assertEqual(nothing, (ViewState(focus="graph"), False, False))  # nothing selected: the drawer stays shut
        self.assertEqual(cli._live_keys(ViewState(focus="graph"), ["f", "z", "q", "j"], 10, ask),
                         (ViewState(focus="graph", active_only=True, graph_mode="dag"), True, False))

    def test_ask_about_uses_the_selection_and_the_root_session(self):
        side = cli._SideChat(lambda q, m: "fine")
        snap = demo_snapshot(float(AT))
        self.assertFalse(cli._ask_about(side, snap, ViewState(focus="tasks"), None, False))
        self.assertTrue(cli._ask_about(side, snap, ViewState(focus="graph", scroll=10), None, False))
        side.thread.join(5)
        self.assertEqual(side.view()["target"], "agent impl-claude")
        self.assertEqual(side.view()["text"], "fine")
        empty = dataclasses.replace(snap, roster=[], root=None, sessions=[], graphs=[])
        self.assertFalse(cli._ask_about(cli._SideChat(), empty, ViewState(focus="graph"), None, False))


def fwd(text):
    """`text` with forward slashes for its backslashes (a Windows path written the other way)."""
    return text.replace("\\", "/")


class PathScrubbing(unittest.TestCase):
    def test_windows_profile_paths_with_spaces_are_shortened_whole(self):
        for text, expected in (
                ("C:\\Users\\Jane Doe\\AppData\\Local\\x.txt is locked", "\u2026 is locked"),
                ("denied: 'C:\\\\Users\\\\Jane Doe\\\\AppData\\\\x'", "denied: '\u2026'"),  # a repr doubles them
                ("in C:\\Users\\Jane Doe now", "in \u2026 now"),  # a profile name ending the path: one space
                ("\\Users\\Mary Ann Lee\\Documents\\a.md", "\u2026"),
                ("D:/work/proj/x and /srv/build/secret/project", "\u2026 and \u2026"),
                ("\\\\server\\share\\dir\\f", "\u2026"),
                ("see ~/x/y", "see \u2026"),
                (fwd("C:\\Users\\Jane Doe\\AppData\\Local\\x.txt is locked"), "\u2026 is locked"),  # forward slashes too
                ("C:\\Users\\O'Brien\\AppData\\x.txt is locked", "\u2026 is locked"),  # an apostrophe in a name
                ("'C:\\Users\\O'Brien\\x' denied", "'\u2026' denied"),  # the closing quote is not the name's
                ("in C:\\Users\\Mary Ann Lee", "in \u2026"),  # a three-word profile name ending the path
                (fwd("in C:\\Users\\Mary Ann Lee."), "in \u2026"),
                ("in C:\\Users\\Jane said so", "in \u2026 said so")):  # a lower-case word after it is prose
            with self.subTest(text=text):
                self.assertEqual(cli._PATHS.sub("\u2026", text), expected)

    def test_urls_prose_and_a_name_after_the_path_are_left(self):
        for text in ("open https://example.com/a/b/c now", "and/or this/that", "C:\\Users is the folder",
                     "a relative/path/here", "see http://example.com" + fwd("\\Users\\Jane Doe\\x and/or more"),
                     "file://host/share/a b/c", "it's a/b test"):
            with self.subTest(text=text):
                self.assertEqual(cli._PATHS.sub("\u2026", text), text)
        self.assertEqual(cli._PATHS.sub("\u2026", "C:\\Users\\Jane\\x.txt is gone"), "\u2026 is gone")
        self.assertEqual(cli._PATHS.sub("\u2026", "/usr/lib and then/more"), "\u2026 and then/more")  # POSIX: no spaces

    def test_adversarial_text_takes_linear_time(self):
        shapes = ("C:\\" + "a " * 40000, " \\a" * 30000, fwd("C:\\Users\\") + "Ab " * 40000,
                  "C:\\Users\\" + "x'" * 40000,
                  "/" + "a/" * 40000 + " ", " C:" * 40000, "C:\\" + "a b" * 30000 + "'", "x " * 40000 + "\\",
                  " C:\\a" + " b" * 40000, "C:\\Users\\" + "Ab " * 40000 + "\\x")
        for text in shapes:
            with self.subTest(shape=text[:12]):
                started = time.perf_counter()
                cli._PATHS.sub("\u2026", text)
                self.assertLess(time.perf_counter() - started, 1.0)  # about 0.03 s; a quadratic match takes minutes


class Telemetry(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        (self.home / "sessions.jsonl").write_text("{}\n")
        self.mono = [1000.0]
        self.wall = [1795000000.0]
        self.learning_calls = 0
        self.beats = 0

    def telemetry(self, beat=None, harvest=None):
        def learning():
            self.learning_calls += 1
            return {"harvest": harvest if harvest is not None else {
                "alive": True, "last_harvest": self.wall[0] - 60, "age_seconds": 60, "source": "plugin",
                "hosts": {"opencode": 5, "claude": 2}, "daily": [{"cost": 1.0, "cache_share": None, "sessions": 2}],
                "triggers": {}, "due_reasons": [], "total_14d": 7, "today": 1}}

        def heartbeat(home, now):
            self.beats += 1
            self.assertEqual(Path(home), self.home)
            return beat if beat is not None else {"alive": True, "last_harvest": now - 30, "age_seconds": 30,
                                                  "last_error": None, "source": "plugin", "db_ok": True}

        return cli._Telemetry(home=self.home, learning=learning, heartbeat=heartbeat,
                              clock=lambda: self.mono[0], wall=lambda: self.wall[0], activity=lambda snap: {})

    def test_rollup_is_cached_by_interval_and_file_stat(self):
        tel = self.telemetry()
        snap = demo_snapshot(float(AT))
        tel.after_read(snap, True)
        self.assertEqual((self.learning_calls, self.beats), (1, 1))
        for _ in range(5):  # data reads within the rollup interval: the heartbeat only
            self.mono[0] += 1
            tel.after_read(snap, True)
        self.assertEqual((self.learning_calls, self.beats), (1, 6))
        self.mono[0] += cli.ROLLUP_SECONDS  # interval passed, file unchanged: still cached
        tel.after_read(snap, True)
        self.assertEqual(self.learning_calls, 1)
        (self.home / "sessions.jsonl").write_text("{}\n{}\n")  # size changed
        tel.after_read(snap, True)
        self.assertEqual(self.learning_calls, 1)  # not before the interval
        self.mono[0] += cli.ROLLUP_SECONDS
        tel.after_read(snap, True)
        self.assertEqual(self.learning_calls, 2)
        envelope = tel.envelope()
        harvest = envelope["harvest"]
        self.assertEqual(harvest["state"], "alive")
        self.assertEqual(harvest["age_seconds"], 30)  # the newest heartbeat wins over the cached rollup
        self.assertEqual(harvest["hosts"], {"opencode": 5, "claude": 2})
        self.assertIn(envelope["loop"]["state"], ("active", "stalled", "idle"))

    def test_envelope_reads_no_file(self):
        tel = self.telemetry()
        tel.after_read(demo_snapshot(float(AT)), True)
        calls = (self.learning_calls, self.beats)
        for _ in range(50):  # 50 frames at 125 ms
            tel.envelope()
        self.assertEqual((self.learning_calls, self.beats), calls)

    def test_data_age_counts_from_the_last_good_read(self):
        tel = self.telemetry()
        self.assertIsNone(tel.envelope()["stale_seconds"])
        tel.after_read(demo_snapshot(float(AT)), True)
        self.wall[0] += 5
        self.assertEqual(tel.envelope()["stale_seconds"], 5)
        self.assertFalse(tel.envelope()["stale"])
        self.wall[0] += 15
        tel.after_read(demo_snapshot(float(AT)), False, "live data unavailable (locked)")
        envelope = tel.envelope()
        self.assertEqual(envelope["stale_seconds"], 20)  # the failed read does not refresh the age
        self.assertTrue(envelope["stale"])
        self.assertEqual(envelope["read_error"], "live data unavailable (locked)")

    def test_missing_home_or_file_gives_no_harvest(self):
        tel = cli._Telemetry(home=self.home / "absent", learning=lambda: self.fail("read"),
                             heartbeat=lambda home, now: {}, clock=lambda: self.mono[0], wall=lambda: self.wall[0],
                             activity=lambda snap: {})
        tel.after_read(demo_snapshot(float(AT)), True)
        self.assertIsNone(tel.envelope()["harvest"])

    def test_actions_are_kept_deduplicated_and_updated(self):
        reads = [
            {"ses_root": {"kind": "tool", "tool": "bash", "zone": "terminal", "target": "npm test", "status": "running",
                          "time": 100.0, "recent": [{"tool": "read", "zone": "files", "target": "a.py", "status": "completed",
                                                     "time": 90.0, "seconds": 0.2}]},
             "ses_g": {"kind": "reasoning", "text": "thinking", "time": 95.0}},
            {"ses_root": {"kind": "tool", "tool": "bash", "zone": "terminal", "target": "npm test", "status": "error",
                          "time": 100.0, "recent": []},
             "ses_g": {"kind": "tool", "tool": "edit", "zone": "files", "target": "b.py", "status": "running", "time": 110.0}},
        ]
        tel = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                             clock=lambda: self.mono[0], wall=lambda: self.wall[0], activity=lambda snap: reads.pop(0))
        snap = demo_snapshot(float(AT))
        tel.after_read(snap, True)
        self.assertEqual([(a["tool"], a["agent"]) for a in tel.envelope()["actions"]],
                         [("read", "orchestrator"), ("bash", "orchestrator")])
        self.mono[0] += cli.ACTIVITY_SECONDS
        tel.after_read(snap, True)
        actions = tel.envelope()["actions"]
        self.assertEqual([(a["tool"], a["status"]) for a in actions],
                         [("read", "completed"), ("bash", "error"), ("edit", "running")])  # the same call, updated
        self.assertEqual(actions[-1]["agent"], "impl-claude")
        self.assertIn("ses_g", tel.envelope()["activity"])

    def test_a_finished_worker_call_stops_running(self):
        reads = [
            {"ses_g": {"kind": "tool", "tool": "edit", "zone": "files", "target": "a.py", "status": "running", "time": 100.0},
             "ses_h": {"kind": "tool", "tool": "bash", "zone": "terminal", "target": "npm test", "status": "running",
                       "time": 101.0}},
            {"ses_g": {"kind": "reasoning", "text": "thinking", "time": 105.0}},  # ses_g moved on, ses_h is gone
            {},  # everyone idle
        ]
        tel = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                             clock=lambda: self.mono[0], wall=lambda: self.wall[0], activity=lambda snap: reads.pop(0),
                             activity_interval=0)
        snap = demo_snapshot(float(AT))
        tel.after_read(snap, True)
        self.assertEqual([a["status"] for a in tel.envelope()["actions"]], ["running", "running"])
        tel.after_read(snap, True)
        actions = tel.envelope()["actions"]
        self.assertEqual([(a["tool"], a["status"]) for a in actions], [("edit", "done"), ("bash", "done")])
        self.assertFalse(any(a["status"] == "running" for a in actions))
        tel.after_read(snap, True)
        self.assertEqual(tel.envelope()["activity"], {})
        # the view draws a finished call in the quiet colour, not as working
        from agentgraph import view
        canvas = view.render(snap, 120, 40, source="live", state=ViewState(focus="events"), telemetry=tel.envelope())
        rows = ["".join(cell.ch for cell in row) for row in canvas.rows]
        y = next(i for i, row in enumerate(rows) if "edit" in row and "a.py" in row)
        x = rows[y].index("edit")
        self.assertEqual(canvas.rows[y][x].fg, view.MUTED)  # not the amber of a working call
        drawer = view.render(snap, 120, 40, source="live", telemetry=tel.envelope(),
                             state=ViewState(focus="agents", inspect=True,
                                             scroll=[a.name for a in view._roster_list(view._context(
                                                 snap, "", "", ViewState()))].index("impl-claude")))
        self.assertRegex("\n".join(drawer.rows_ansi(color=False)), r"edit\s+a\.py\s+\S+\s+done")

    def test_a_failed_activity_read_keeps_what_the_last_read_said(self):
        reads = [{"ses_g": {"kind": "tool", "tool": "edit", "target": "a.py", "status": "running", "time": 100.0}}]

        def activity(snap):
            if reads:
                return reads.pop(0)
            raise OSError("database is locked")

        tel = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                             clock=lambda: self.mono[0], wall=lambda: self.wall[0], activity=activity, activity_interval=0)
        snap = demo_snapshot(float(AT))
        tel.after_read(snap, True)
        tel.after_read(snap, True)
        self.assertEqual([a["status"] for a in tel.envelope()["actions"]], ["running"])
        self.assertIn("ses_g", tel.envelope()["activity"])

    def test_activity_is_read_at_most_every_interval(self):
        calls = []
        tel = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                             clock=lambda: self.mono[0], wall=lambda: self.wall[0],
                             activity=lambda snap: calls.append(1) or {})
        snap = demo_snapshot(float(AT))
        tel.after_read(snap, True)  # the first read always goes
        for _ in range(3):  # data reads every second
            self.mono[0] += 0.5
            tel.after_read(snap, True)
        self.assertEqual(len(calls), 1)
        self.mono[0] += cli.ACTIVITY_SECONDS
        tel.after_read(snap, True)
        self.assertEqual(len(calls), 2)
        slow = cli._Telemetry(home=self.home, clock=lambda: self.mono[0], activity=lambda snap: calls.append(1) or {},
                              activity_interval=10)
        slow.after_read(snap, True)
        self.mono[0] += 5
        slow.after_read(snap, True)
        self.assertEqual(len(calls), 3)

    def test_actions_are_capped_and_a_failing_reader_gives_none(self):
        def many(snap):
            return {"ses_root": {"kind": "tool", "tool": "read", "time": 1.0,
                                 "recent": [{"tool": "read", "target": str(i), "time": float(i)} for i in range(300)]}}
        tel = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                             clock=lambda: self.mono[0], wall=lambda: self.wall[0], activity=many)
        tel.after_read(demo_snapshot(float(AT)), True)
        actions = tel.envelope()["actions"]
        self.assertEqual(len(actions), cli.ACTIONS_KEPT)
        self.assertEqual(actions[-1]["target"], "299")  # the newest are kept
        broken = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                                clock=lambda: self.mono[0], wall=lambda: self.wall[0], activity=lambda snap: 1 / 0)
        broken.after_read(demo_snapshot(float(AT)), True)
        self.assertEqual(broken.envelope()["actions"], [])

    def test_the_diff_is_read_once_per_output_revision(self):
        reads = []

        def differ(task, node, artifact):
            reads.append((task, node, artifact))
            return {"has_diff": True, "lines": [{"kind": "add", "text": "x"}], "added": 1, "removed": 0}

        tel = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                             clock=lambda: self.mono[0], wall=lambda: self.wall[0], activity=lambda snap: {}, differ=differ)
        reader = tel.envelope()["diff"]
        for _ in range(20):  # twenty frames of an open drawer
            self.assertTrue(reader("t", "n4", "limiter", 2)["has_diff"])
        self.assertEqual(reads, [("t", "n4", "limiter")])
        reader("t", "n4", "limiter", 3)  # a new revision is read again
        self.assertEqual(len(reads), 2)
        refused = cli._Telemetry(home=self.home, activity=lambda snap: {},
                                 differ=lambda *a: (_ for _ in ()).throw(ValueError("no such \x1b[31m output")))
        doc = refused.envelope()["diff"]("t", "n", "a", 2)
        self.assertFalse(doc["has_diff"])
        self.assertTrue(_printable_ascii(doc["error"]))

    def test_a_diff_error_is_not_kept_and_shows_no_path(self):
        from agentgraph import outputs
        failures = [outputs.GraphBusy("the graph folder is busy"),
                    outputs.OutputError("the graph folder /some/where/project/.opencode/graph cannot be opened")]
        reads = []

        def differ(task, node, artifact, *, block=True):
            reads.append(block)
            if failures:
                raise failures.pop(0)
            return {"has_diff": True, "revision": 2, "previous_revision": 1, "lines": [], "added": 0, "removed": 0}

        tel = cli._Telemetry(home=self.home, clock=lambda: self.mono[0], activity=lambda snap: {}, differ=differ)
        busy = tel.diff("t", "n4", "limiter", 2)
        self.assertEqual(busy["error"], "diff not available (busy)")
        self.assertIs(tel.diff("t", "n4", "limiter", 2), busy)  # not read again on the next frame
        self.assertEqual(reads, [False])  # never waits for the folder's lock
        self.mono[0] += cli.DIFF_RETRY_SECONDS
        refused = tel.diff("t", "n4", "limiter", 2)
        self.assertNotIn("/some", refused["error"])
        self.assertNotIn("project", refused["error"])
        self.assertIn("cannot be opened", refused["error"])
        self.mono[0] += cli.DIFF_RETRY_SECONDS
        self.assertTrue(tel.diff("t", "n4", "limiter", 2)["has_diff"])  # the error cleared: read once more, then kept
        tel.diff("t", "n4", "limiter", 2)
        self.assertEqual(len(reads), 3)

    def test_the_real_diff_reader_does_not_wait_for_the_lock(self):
        seen = []

        def fake_diff(task, node, artifact, *, dirs, block=True):
            seen.append(block)
            return {"has_diff": False}

        with mock.patch("agentgraph.outputs.diff_output", fake_diff):
            cli._Telemetry(home=self.home, activity=lambda snap: {}).diff("t", "n", "a", 2)
        self.assertEqual(seen, [False])

    def test_inspect_frame_with_a_real_envelope(self):
        from agentgraph.contract import Artifact
        snap = demo_snapshot(float(AT))
        node = next(n for n in snap.graphs[0].nodes if n.id == "n4")
        node.artifacts = [Artifact("limiter", ".opencode/artifacts/add-rate-limit/n4/r2/limiter.md", 2)]
        tel = cli._Telemetry(home=self.home, learning=lambda: {}, heartbeat=lambda home, now: {},
                             clock=lambda: self.mono[0], wall=lambda: self.wall[0],
                             activity=lambda snap: {"ses_d": {"kind": "tool", "tool": "edit", "zone": "files",
                                                              "target": "src/limiter/bucket.py", "status": "running",
                                                              "time": float(AT) - 4}},
                             differ=lambda task, n, a: {"has_diff": True, "added": 1, "removed": 1,
                                                        "lines": [{"kind": "del", "text": "old line"},
                                                                  {"kind": "add", "text": "new line"}]})
        tel.after_read(snap, True)
        _, rows = cli._safe_frame(snap, 140, 50, "live", FOOTER_HINT, ViewState(focus="tasks", scroll=3, inspect=True),
                                  False, tel.envelope(), False)
        text = "\n".join(rows)
        self.assertIn("Inspect n4", text)
        self.assertIn("r1→r2", text)
        self.assertIn("+ new line", text)
        self.assertIn("- old line", text)
        _, rows = cli._safe_frame(snap, 140, 50, "live", FOOTER_HINT, ViewState(focus="events"), False, tel.envelope(), False)
        self.assertIn("src/limiter/bucket.py", "\n".join(rows))

    def test_harvest_states(self):
        self.assertIsNone(cli._harvest_view(None, None))
        self.assertEqual(cli._harvest_view({}, {"alive": False, "last_error": "db locked"})["state"], "error")
        self.assertEqual(cli._harvest_view({}, {"alive": False, "last_harvest": 5})["state"], "stale")
        self.assertIsNone(cli._harvest_view({}, {"alive": False, "last_harvest": None})["state"])  # never run: a dash
        self.assertEqual(cli._harvest_view({"agents": {"a": {"total_cost": 1.0}}}, {})["agents"], {"a": {"total_cost": 1.0}})

    def test_usage_frame_from_a_real_envelope(self):
        tel = self.telemetry()
        tel.after_read(demo_snapshot(float(AT)), True)
        frame, rows = cli._safe_frame(demo_snapshot(float(AT)), 80, 24, "live", FOOTER_HINT, ViewState(focus="usage"),
                                      False, tel.envelope(), True)
        text = "\n".join(rows)
        self.assertRegex(text, r"OpenCode 5 =+ 71% \. Claude 2")  # ASCII mode: the hosts bar is drawn with =
        self.assertIn("Harvest  alive . 30s ago . plugin", text)
        self.assertTrue(rows[-1].endswith("q quit"))
        self.assertTrue(all(ch < "\x7f" for row in rows for ch in row))


class ParityTelemetry(unittest.TestCase):
    """The CLI parity pack's envelope parts: the read-only Auto / Ask mode with the preset, and the spend figures
    (the 30-minute $/hr rate, the limit and the spend), each read on its own interval and never fatal."""

    def setUp(self):
        self.mono = [1000.0]
        self.settings_calls = 0
        self.spend_calls = 0

    def make(self, settings=None, spender=None):
        def read_settings():
            self.settings_calls += 1
            return settings if settings is not None else {"mode": "auto", "preset": "normal"}

        def read_spend(snap):
            self.spend_calls += 1
            return spender(snap) if spender is not None else {"limit": 20.0, "warn": 18.0, "rate": 25.2,
                                                               "chat": 2.0, "workers": 5.36, "spent": 7.36}

        return cli._Telemetry(home=None, learning=lambda: {}, heartbeat=lambda home, now: {},
                              clock=lambda: self.mono[0], wall=lambda: 1795000000.0, activity=lambda snap: {},
                              settings=read_settings, spender=read_spend)

    def test_envelope_carries_mode_preset_and_spend(self):
        tel = self.make()
        self.assertIsNone(tel.envelope()["mode"])  # nothing read yet
        self.assertIsNone(tel.envelope()["spend"])
        tel.after_read(demo_snapshot(float(AT)), True)
        envelope = tel.envelope()
        self.assertEqual(envelope["mode"], {"mode": "auto", "preset": "normal"})
        self.assertEqual(envelope["spend"]["rate"], 25.2)
        self.assertEqual(envelope["spend"]["spent"], 7.36)

    def test_each_part_is_read_on_its_own_interval(self):
        tel = self.make()
        snap = demo_snapshot(float(AT))
        tel.after_read(snap, True)
        for _ in range(4):  # data reads every second: neither file nor database is read again yet
            self.mono[0] += 1
            tel.after_read(snap, True)
        self.assertEqual((self.settings_calls, self.spend_calls), (1, 1))
        self.mono[0] += cli.SETTINGS_SECONDS
        tel.after_read(snap, True)
        self.assertEqual((self.settings_calls, self.spend_calls), (2, 1))
        self.mono[0] += cli.SPEND_SECONDS
        tel.after_read(snap, True)
        self.assertEqual((self.settings_calls, self.spend_calls), (3, 2))
        for _ in range(50):  # frames read nothing
            tel.envelope()
        self.assertEqual((self.settings_calls, self.spend_calls), (3, 2))

    def test_failures_and_junk_are_left_out(self):
        def boom(*args):
            raise RuntimeError("locked")

        tel = cli._Telemetry(home=None, learning=lambda: {}, heartbeat=lambda home, now: {}, clock=lambda: self.mono[0],
                             activity=lambda snap: {}, settings=boom, spender=boom)
        tel.after_read(demo_snapshot(float(AT)), True)
        self.assertIsNone(tel.envelope()["mode"])
        self.assertIsNone(tel.envelope()["spend"])
        junk = self.make(settings={"mode": "sometimes"}, spender=lambda snap: "junk")
        junk.after_read(demo_snapshot(float(AT)), True)
        self.assertIsNone(junk.envelope()["mode"])
        self.assertIsNone(junk.envelope()["spend"])
        no_snap = self.make()
        self.spend_calls = 0
        no_snap.after_read(None, False, "live data unavailable")
        self.assertEqual(self.spend_calls, 0)  # no snapshot, no spend read

    def test_spend_reads_the_watched_project_not_the_launch_folder(self):
        from agentgraph import spend
        base = Path(tempfile.gettempdir()) / "parity-project"
        cases = ((base / ".opencode" / "graph", base), (base / ".opencode", base), (base / "graphs", base),
                 (None, Path.cwd()))
        for graph_dir, project in cases:
            with self.subTest(graph_dir=graph_dir):
                self.assertEqual(cli._spend_project(graph_dir), project)
                with mock.patch.object(spend, "figures", return_value={"chat": 0.0, "workers": 0.0}) as called:
                    cli._read_spend(demo_snapshot(float(AT)), graph_dir)
                self.assertEqual(called.call_args[0][0], project)
        # the live telemetry passes its own --dir through
        with mock.patch.object(spend, "figures", return_value={"chat": 1.0, "workers": 2.0}) as called:
            tel = cli._Telemetry(home=None, learning=lambda: {}, heartbeat=lambda home, now: {},
                                 clock=lambda: self.mono[0], activity=lambda snap: {}, settings=lambda: {},
                                 graph_dir=base / ".opencode" / "graph")
            tel.after_read(demo_snapshot(float(AT)), True)
        self.assertEqual(called.call_args[0][0], base)
        self.assertEqual(tel.envelope()["spend"]["spent"], 3.0)
        self.assertNotEqual(base, Path.cwd())

    def test_default_readers_are_read_only_and_never_raise(self):
        from agentgraph import mode, setups, spend
        with mock.patch.object(mode, "read_mode", return_value={"mode": "auto", "updated": None}), \
                mock.patch.object(setups, "show_preset", return_value={"preset": "fast", "effective": "normal"}), \
                mock.patch.object(mode, "set_mode", side_effect=AssertionError("never written")):
            self.assertEqual(cli._read_settings(), {"mode": "auto", "preset": "normal"})
        with mock.patch.object(mode, "read_mode", side_effect=OSError("gone")), \
                mock.patch.object(setups, "show_preset", side_effect=ValueError("bad")):
            self.assertEqual(cli._read_settings(), {"mode": None, "preset": None})
        figures = {"limit": 10.0, "warn": 9.0, "rate": 4.2, "chat": 1.5, "workers": 2.25}
        with mock.patch.object(spend, "figures", return_value=figures) as called:
            doc = cli._read_spend(demo_snapshot(float(AT)))
        self.assertEqual(doc["spent"], 3.75)
        self.assertEqual(doc["rate"], 4.2)
        self.assertEqual(called.call_count, 1)
        with mock.patch.object(spend, "figures", side_effect=RuntimeError("db")):
            self.assertIsNone(cli._read_spend(demo_snapshot(float(AT))))
        with mock.patch.object(spend, "figures", return_value={"rate": None, "chat": "x", "workers": 1.0}):
            self.assertNotIn("spent", cli._read_spend(demo_snapshot(float(AT))))

    def test_frames_show_the_badge_and_the_burn_from_a_real_envelope(self):
        tel = self.make()
        tel.after_read(demo_snapshot(float(AT)), True)
        _, rows = cli._safe_frame(demo_snapshot(float(AT)), 140, 30, "live", FOOTER_HINT, ViewState(), False,
                                  tel.envelope(), False)
        self.assertIn("[Auto·normal]", rows[0])
        self.assertIn("≈$0.42/min · cap ~30m", rows[1])
        _, usage = cli._safe_frame(demo_snapshot(float(AT)), 110, 40, "live", FOOTER_HINT, ViewState(focus="usage"),
                                   False, tel.envelope(), True)
        text = "\n".join(usage)
        self.assertIn("Burn (last 30m)  ~$0.42/min . cap ~30m", text)  # --ascii
        self.assertTrue(all(ch < "\x7f" for row in usage for ch in row))
        idle = self.make(spender=lambda snap: {"limit": None, "rate": 0.0, "chat": 0.0, "workers": 0.0, "spent": 0.0})
        idle.after_read(demo_snapshot(float(AT)), True)
        _, rows = cli._safe_frame(demo_snapshot(float(AT)), 140, 30, "live", FOOTER_HINT, ViewState(focus="usage"),
                                  False, idle.envelope(), False)
        self.assertIn("Burn (last 30m)  —", "\n".join(rows))
        self.assertNotIn("≈", rows[1])

    def test_t_and_d_reach_the_state_in_the_live_loop(self):
        page = 10
        state, quit_, asked = cli._live_keys(ViewState(focus="tasks", scroll=4), ["t"], page, lambda at: False)
        self.assertEqual((state.tasks_timeline, state.scroll, quit_, asked), (True, 4, False, False))
        state, _, _ = cli._live_keys(state, ["enter", "d"], page, lambda at: False)
        self.assertEqual((state.inspect, state.split_diff), (True, True))
        state, _, _ = cli._live_keys(state, ["d", "esc"], page, lambda at: False)
        self.assertEqual((state.inspect, state.split_diff, state.tasks_timeline), (False, False, True))
        self.assertEqual(cli._live_keys(state, ["t", "q", "t"], page, lambda at: False)[:2],
                         (dataclasses.replace(state, tasks_timeline=False), True))
        self.assertIn("t timeline", cli.KEY_HELP)  # the --help epilog lists the keys
        self.assertIn("d split diff", cli.KEY_HELP)


if __name__ == "__main__":
    unittest.main()
