"""Command line entry point: python3 -m agentgraph.

Live mode uses the alternate screen and a hidden cursor, redraws about eight
times a second, and re-reads the data every --interval seconds. Keys (see
viewstate.KEY_HELP) focus and scroll a panel; q, Q or Ctrl-C quits. On the 7 Graph tab
`s` asks the side chat about the selected agent or step on a background thread (never in --demo); the drawer
shows "asking sidechat…" and then the answer.

The terminal is restored on every exit path: q, Ctrl-C, SIGTERM, SIGHUP and
SIGQUIT all unwind and exit with code 0; a terminal that stops accepting
output ends the viewer with code 1. Cleanup restores the terminal attributes
first and the screen second, each attempted even if the other fails, with
stop signals held until it is done. Ctrl-Z (SIGTSTP) leaves the screen,
restores the terminal and stops; SIGCONT takes the screen back and repaints.
When stdin is not a terminal, or stops working, no keys are read and the view
keeps refreshing.

Colour is truecolor when COLORTERM says so, else 256 or 16 colours; NO_COLOR or
--no-color drops the colour but keeps the Unicode borders, glyphs and bars. The
frame falls back to ASCII only for a terminal whose encoding is not UTF-8, or
when --ascii asks for it. Live data also feeds an optional telemetry envelope
(data age, loop health, harvest heartbeat, hosts, the 14-day series and the
agents' recent tool actions, the Auto / Ask mode and preset, the spend limit
and 30-minute rate, plus a read-only reader of an output's r(N-1) to r(N)
diff): the heartbeat and the actions are polled at each data read, the mode
and preset at most every SETTINGS_SECONDS, the spend at most every
SPEND_SECONDS, the 14-day rollup at most every ROLLUP_SECONDS and only when
sessions.jsonl changed, and a diff is read once, when the inspect drawer first
shows it. Nothing here writes the mode, the preset or the limit.

--once into a pipe whose reader leaves early (`| head`) stops quietly with
status 141 (128 + SIGPIPE, what a standard tool killed by SIGPIPE reports).
Error messages, on stderr and in the fallback frame, are reduced to printable
ASCII so that no text can put escape sequences on the terminal.
"""
from __future__ import annotations

import argparse
import dataclasses
import inspect
import math
import os
import re
import select
import shutil
import signal
import sys
import threading
import time
from pathlib import Path

from . import winconsole
from .demo import demo_snapshot
from .view import STALE_AFTER, color_depth, render, render_html, selection_brief
from .viewstate import FOOTER_HINT, KEY_HELP, PANELS, ViewState, clamp, decode_keys, handle_key

try:  # terminal control is POSIX; the view still works without it
    import termios
    import tty
except ImportError:  # pragma: no cover
    termios = None
    tty = None

WINDOWS = os.name == "nt"  # the console is driven through msvcrt and ctypes there (winconsole), not termios and select

FRAME_SECONDS = 0.125      # animation frame period between data reads
FALLBACK_SIZE = (120, 40)  # used when the terminal size cannot be read
LATEST_TIME = 4102444800   # 2100-01-01: later --at values are refused
QUIT_KEYS = ("q", "Q", "ctrl-c")
COMPLAINT_LIMIT = 500      # longest stderr line when stderr is not a terminal
PIPE_CLOSED_STATUS = 128 + getattr(signal, "SIGPIPE", 13)  # 141, as for a tool killed by SIGPIPE
ROLLUP_SECONDS = 30.0      # the 14-day harvest rollup and hosts are refreshed at most this often
ACTIONS_KEPT = 200         # recent tool actions the telemetry keeps for the Stream tab and the inspect drawer
DIFFS_KEPT = 32            # artifact diffs the telemetry keeps
ACTIVITY_SECONDS = 2.0     # the busy sessions' tool calls (SQLite) are read at most this often
DIFF_RETRY_SECONDS = 5.0   # a diff that could not be read is tried again after this long
SETTINGS_SECONDS = 5.0     # the Auto / Ask mode and the active preset (two small files) are read at most this often
SPEND_SECONDS = 10.0       # the spend limit and the 30-minute rate (one indexed SQLite read) at most this often
# Absolute or ~ paths in a message, shortened to … wherever they are shown. A path starts a word (so a URL's host and
# path, `https://host/a/b`, and prose such as `and/or this/that` are left whole). A Windows path (a drive, or a
# backslash first; "/" or "\", or the "\\" of a repr, between its parts) may have spaces in a folder name when the
# same separator follows (`C:\Users\First Last\AppData\...`, or the same with "/"), and the folder after `Users` may
# end the path with up to three more capitalised words (`in C:\Users\Mary Ann Lee`), so a profile name is never left
# half shown. Its names take no character Windows forbids in one (`:` `*` `?` `<` `>` `|`). An apostrophe inside a name
# is part of it (`O'Brien`). Every repeat is delimited by a character the one before cannot take, so the match is
# linear in the text.
_WORD = r"[^\s'\"\\/]+(?:'[^\s'\"\\/]+)*"
_WIN_WORD = r"[^\s'\"\\/:*?<>|]+(?:'[^\s'\"\\/:*?<>|]+)*"
_SEP = r"(?:\\{1,2}|/)"
_AFTER_USERS = r"(?:(?<=[\\/:][Uu][Ss][Ee][Rr][Ss][\\/])|(?<=\\[Uu][Ss][Ee][Rr][Ss]\\\\))"
_PATHS = re.compile(
    r"(?<![^\s'\"`(\[{<=,;:])(?:"
    rf"(?:[A-Za-z]:|(?=\\))(?:"                                                # a Windows path
    rf"\\{{1,2}}{_WIN_WORD}(?: {_WIN_WORD})*(?=\\)|/{_WIN_WORD}(?: {_WIN_WORD})*(?=/)"  # a folder, spaces allowed
    rf"|{_SEP}{_AFTER_USERS}{_WIN_WORD}(?: (?![a-z0-9]){_WIN_WORD}){{0,3}}"     # a profile name that ends the path
    rf"|{_SEP}{_WIN_WORD}"                                                     # any other part
    r"){2,}[\\/]?"
    rf"|(?:/{_WORD}){{2,}}/?"                                                  # a POSIX path
    r"|~[\\/][^\s'\"]*)")

ENTER_SCREEN = "\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J"  # alternate screen, hidden cursor, cleared
LEAVE_SCREEN = "\x1b[0m\x1b[?25h\x1b[?1049l"        # plain style, cursor shown, main screen
ERASE_TAIL = "\x1b[K"                               # erase from the cursor to the end of the line
_CSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")


def _signals(*names: str) -> tuple:
    return tuple(getattr(signal, name) for name in names if hasattr(signal, name))


STOP_SIGNALS = _signals("SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT", "SIGBREAK")  # unwind, restore, exit 0 (SIGBREAK: Ctrl-Break, Windows only)
# Held while the terminal is being restored, so a signal cannot cut that short.
# SIGTTOU too: then a viewer in the background still restores the terminal.
HELD_SIGNALS = STOP_SIGNALS + _signals("SIGTSTP", "SIGCONT", "SIGWINCH", "SIGTTOU")
# Held while taking the terminal (at start and on SIGCONT). Not SIGTTOU: started
# or resumed in the background, the viewer stops instead of drawing over the shell.
RESUME_SIGNALS = STOP_SIGNALS + _signals("SIGTSTP", "SIGWINCH")


# --- arguments ------------------------------------------------------------------


def _positive_int(text: str) -> int:
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a whole number: {text!r}") from None
    if value <= 0:
        raise argparse.ArgumentTypeError(f"must be at least 1, got {value}")
    return value


def _non_negative_int(text: str) -> int:
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a whole number: {text!r}") from None
    if value < 0:
        raise argparse.ArgumentTypeError(f"must be 0 or more, got {value}")
    return value


def _unix_time(text: str) -> float:
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"not a number: {text!r}") from None
    if not math.isfinite(value) or not 0 <= value <= LATEST_TIME:
        raise argparse.ArgumentTypeError(
            f"must be a unix time between 0 and {LATEST_TIME} (the year 2100), got {value}")
    return value


def _arguments(argv=None):
    parser = argparse.ArgumentParser(
        prog="agentgraph",
        description="Live view of the agent roster and the active task graph.",
        epilog="Keys in live mode: " + KEY_HELP)
    parser.add_argument("--demo", action="store_true",
                        help="draw the built-in example snapshot")
    parser.add_argument("--dir", type=Path, dest="graph_dir", metavar="PATH",
                        help="directory containing task graph JSON files")
    parser.add_argument("--session", dest="root_id", metavar="ID",
                        help="root OpenCode session id to watch")
    parser.add_argument("--once", action="store_true",
                        help="draw one frame to stdout and exit")
    parser.add_argument("--html", metavar="PATH", type=Path,
                        help="write one frame as a standalone HTML file and exit")
    parser.add_argument("--width", type=_positive_int,
                        help="frame width for --once and --html (default: the terminal)")
    parser.add_argument("--height", type=_positive_int,
                        help="frame height for --once and --html (default: the terminal)")
    parser.add_argument("--focus", choices=PANELS, default="all",
                        help="panel to show full screen, graph for the live graph (live mode: the starting panel)")
    parser.add_argument("--scroll", type=_non_negative_int, default=0, metavar="N",
                        help="first line shown in the focused panel (agents, tasks, loops, graph: the selected row)")
    parser.add_argument("--interval", type=float, default=1.0,
                        help="seconds between data reads in live mode (default 1.0)")
    parser.add_argument("--no-color", action="store_true",
                        help="output without colour (also when NO_COLOR is set); borders and glyphs stay Unicode")
    parser.add_argument("--ascii", action="store_true",
                        help="ASCII borders and glyphs (also chosen when the terminal does not use UTF-8)")
    parser.add_argument("--at", type=_unix_time, metavar="UNIX_TIME",
                        help="draw as if the clock read this time, for reproducible frames")
    return parser.parse_args(argv)


# --- one frame: --once and --html ----------------------------------------------------


def _load(args, previous):
    """Return (snapshot, source, note). The note explains a fallback, or is empty."""
    if args.demo:
        return demo_snapshot(args.at), "demo", ""
    try:
        from .sources import build_snapshot  # imported lazily: sources may be absent
        snap = build_snapshot(graph_dir=args.graph_dir, root_id=args.root_id, cwd=Path.cwd())
        return snap, "live", ""
    except Exception as exc:  # a failed import and a failed read both end up here
        note = f"live data unavailable ({exc})"
        if previous is not None:
            return previous, "live", note
        return demo_snapshot(args.at), "demo", note


def _pinned(snap, args):
    """Fix the frame clock when --at is given, so a frame can be reproduced."""
    return dataclasses.replace(snap, now=args.at) if args.at is not None else snap


def _size(args):
    detected = shutil.get_terminal_size(FALLBACK_SIZE)
    width = args.width if args.width is not None else detected.columns
    height = args.height if args.height is not None else detected.lines
    return max(1, width), max(1, height)


def _initial_state(args) -> ViewState:
    return ViewState(focus=args.focus, scroll=args.scroll)


def _wants_color(args, environ=None) -> bool:
    """Colour unless --no-color is given or NO_COLOR is set to anything non-empty (no-color.org)."""
    environ = os.environ if environ is None else environ
    return not args.no_color and not environ.get("NO_COLOR")


def _ascii_output(encoding, forced: bool = False) -> bool:
    """ASCII borders, glyphs and bars only when asked (--ascii) or when the terminal's encoding is not UTF-8.
    Colour has nothing to do with it: --no-color and NO_COLOR keep the Unicode frame."""
    return bool(forced) or "utf8" not in str(encoding or "").lower().replace("-", "").replace("_", "")


def _render_extras(telemetry, ascii: bool) -> dict:
    """Keyword arguments for render: only the ones that differ from its defaults."""
    extras = {}
    if telemetry is not None:
        extras["telemetry"] = telemetry
    if ascii:
        extras["ascii"] = True
    return extras


# --- telemetry: the optional envelope the view draws in the status strip and the usage panel ---------


def _harvest_view(doc, beat) -> dict | None:
    """The harvest part of the envelope: the newest heartbeat over the cached rollup. None when neither is known."""
    doc = doc if isinstance(doc, dict) else {}
    beat = beat if isinstance(beat, dict) else {}
    if not doc and not beat:
        return None
    alive = beat.get("alive", doc.get("alive"))
    error = beat.get("last_error", doc.get("last_error"))
    last = beat.get("last_harvest", doc.get("last_harvest"))
    if error:
        state = "error"
    elif alive:
        state = "alive"
    elif last is not None:
        state = "stale"
    else:
        state = None  # never run: drawn as a dash
    return {"state": state, "age_seconds": beat.get("age_seconds", doc.get("age_seconds")),
            "source": beat.get("source", doc.get("source")), "last_error": error,
            "hosts": doc.get("hosts"), "daily": doc.get("daily"), "triggers": doc.get("triggers"),
            "due_reasons": doc.get("due_reasons"), "total_14d": doc.get("total_14d"), "today": doc.get("today"),
            "agents": doc.get("agents")}


def _loop_health(snap, now: float):
    """snapshot_json.loop_health for the first graph of a snapshot, from its cheap parts; None when it cannot say."""
    try:
        from . import contract, snapshot_json
        graph = next((g for g in snap.graphs or [] if g is not None), None)
        sessions = [s for s in ([snap.root] if snap.root is not None else []) + list(snap.sessions or []) if s is not None]
        doc = None
        if graph is not None:
            busy = {s.id for s in sessions if s.busy}
            liveness = contract.graph_liveness(graph, snap.known)
            counts = {kind: sum(state == kind for state, _ in liveness.values()) for kind in contract.LIVENESS}
            doc = {"status": graph.status, "liveness": counts,
                   "work_loops": contract.agent_work_loops(graph, busy_ids=busy),
                   "loops": contract.agent_loops(graph, busy_ids=busy),
                   "nodes": [{"stalled": n.stalled, "status": n.status} for n in graph.nodes],
                   "events": [{"time": e.time} for e in graph.events[-200:]]}
        return snapshot_json.loop_health(doc, [], sessions, now)
    except Exception:  # noqa: BLE001 - loose data only means the strip shows a dash
        return None


def _read_settings() -> dict:
    """{"mode": "ask"|"auto", "preset": str|None}: the execution mode (mode.read_mode) and the active preset
    (setups.show_preset), read only. A part that cannot be read is None; never raises."""
    found = {"mode": None, "preset": None}
    try:
        from . import mode
        word = mode.read_mode().get("mode")
        found["mode"] = word if word in ("ask", "auto") else None
    except Exception:  # noqa: BLE001 - no config folder: the badge is left out
        pass
    try:
        from . import setups
        shown = setups.show_preset()
        preset = shown.get("effective") or shown.get("preset")
        found["preset"] = preset if isinstance(preset, str) and preset else None
    except Exception:  # noqa: BLE001 - no preset file: the badge shows the mode alone
        pass
    return found


def _spend_project(graph_dir=None) -> Path:
    """The project whose spend limit applies: the one that holds the watched graph folder (`--dir`), else the
    working folder. `<project>/.opencode/graph` gives `<project>`, `<project>/.opencode` gives `<project>`, any
    other folder its parent (itself at the top of the file system)."""
    if graph_dir is None:
        return Path.cwd()
    folder = Path(graph_dir)
    if folder.name == "graph" and folder.parent.name == ".opencode":
        return folder.parent.parent
    if folder.name == ".opencode":
        return folder.parent
    return folder.parent if folder.parent != folder else folder


def _read_spend(snap, graph_dir=None) -> dict | None:
    """{"limit", "warn", "rate", "chat", "workers", "spent"} for the snapshot's session tree (spend.figures: the
    limit of the watched project, `_spend_project(graph_dir)`, and the 30-minute $/hr rate); None when it cannot be
    read. Read only; never raises."""
    try:
        from . import spend
        from .sources import DB_PATH
        sessions = [s for s in (snap.sessions or []) if s is not None]
        doc = spend.figures(_spend_project(graph_dir), snap.root, sessions, DB_PATH, getattr(snap, "now", None))
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(doc, dict):
        return None
    parts = [doc.get("chat"), doc.get("workers")]
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in parts):
        doc = {**doc, "spent": round(float(parts[0]) + float(parts[1]), 6)}
    return doc


def _agent_of_sessions(snap) -> dict:
    """Session id -> agent name for every session of a snapshot (the root's agent defaults to the orchestrator)."""
    names = {}
    root = getattr(snap, "root", None)
    if root is not None and getattr(root, "id", None):
        names[root.id] = getattr(root, "agent", "") or "orchestrator"
    for item in getattr(snap, "sessions", None) or []:
        if item is not None and getattr(item, "id", None):
            names.setdefault(item.id, getattr(item, "agent", "") or "")
    return names


class _Telemetry:
    """Builds the envelope without slowing the 125 ms frame loop: the heartbeat (one small file) and the busy
    sessions' current tool calls are read at each data read, the 14-day rollup and hosts at most every
    ROLLUP_SECONDS and only when sessions.jsonl's (mtime_ns, size) or the day changed. Data age counts from the
    last successful snapshot read, not the frame clock. The envelope's `diff` reads an output's r(N-1)->r(N) diff
    (read only, never waiting for the graph folder's lock) the first time a frame asks for it and keeps it, so a
    frame never reads the same diff twice; a diff that could not be read is kept only for DIFF_RETRY_SECONDS.
    The busy sessions' tool calls are read at most every `activity_interval` seconds (the first read always); the
    Auto / Ask mode with the preset at most every SETTINGS_SECONDS and the spend figures at most every
    SPEND_SECONDS, read only."""

    def __init__(self, home=None, learning=None, heartbeat=None, clock=None, wall=None, activity=None,
                 differ=None, graph_dir=None, activity_interval: float = ACTIVITY_SECONDS, settings=None,
                 spender=None):
        self._home = home          # the ledger home; looked up lazily when None
        self._home_known = home is not None
        self._learning = learning  # () -> learning_document() (tests pass a fake)
        self._heartbeat = heartbeat
        self._clock = clock or time.monotonic
        self._wall = wall or time.time
        self.rollup = None         # the cached harvest document
        self.rollup_key = None     # (mtime_ns, size, day) of the read it came from
        self.rollup_at = None      # monotonic time of the last check
        self.rollup_reads = 0      # how many times the rollup was actually rebuilt
        self.beat = None
        self.loop = None
        self.last_ok = None        # wall time of the last successful snapshot read
        self.error = ""
        self._activity = activity  # (snapshot) -> snapshot_json.live_activity(snapshot) (tests pass a fake)
        self._differ = differ      # (task, node, artifact) -> outputs.diff_output document (tests pass a fake)
        self._graph_dir = graph_dir
        self.activity = {}         # session id -> what it is doing now
        self.calls = {}            # (session, tool, time, target) -> one action record
        self.actions = []          # the records, oldest first, at most ACTIONS_KEPT
        self.diffs = {}            # (task, node, artifact, revision) -> diff document or None
        self.diff_errors = {}      # the same key -> (error document, monotonic time to try again)
        self.diff_reads = 0
        self.activity_interval = max(0.0, float(activity_interval))
        self.activity_at = None    # monotonic time of the last activity read
        self.activity_reads = 0
        self.sidechat = None       # the live loop's _SideChat: the `s` key's latest question and answer
        self._settings = settings  # () -> {"mode", "preset"} (tests pass a fake); read only, never written
        self._spender = spender    # (snapshot) -> spend figures (tests pass a fake); read only
        self.settings = None       # the newest {"mode", "preset"}, or None
        self.settings_at = None
        self.spend = None          # the newest spend figures, or None
        self.spend_at = None

    def home(self):
        if not self._home_known:
            self._home_known = True
            try:
                from .snapshot_json import ledger_home
                self._home = ledger_home()
            except Exception:  # noqa: BLE001
                self._home = None
        return self._home

    def _stat_key(self):
        home = self.home()
        if home is None:
            return None
        try:
            from .harvest import SESSIONS_FILE
            info = os.stat(Path(home) / SESSIONS_FILE)
            return (info.st_mtime_ns, info.st_size, time.strftime("%Y-%m-%d", time.localtime(self._wall())))
        except (OSError, ValueError, ImportError):
            return None

    def _refresh_rollup(self) -> None:
        now = self._clock()
        if self.rollup_at is not None and now - self.rollup_at < ROLLUP_SECONDS:
            return
        self.rollup_at = now
        key = self._stat_key()
        if key is None:
            self.rollup, self.rollup_key = None, None
            return
        if key == self.rollup_key:
            return
        try:
            if self._learning is not None:
                doc = self._learning()
            else:
                from .snapshot_json import learning_document
                doc = learning_document()
            self.rollup = doc.get("harvest") if isinstance(doc, dict) else None
        except Exception:  # noqa: BLE001
            self.rollup = None
        self.rollup_key = key
        self.rollup_reads += 1

    def _poll_heartbeat(self) -> None:
        home = self.home()
        if home is None:
            self.beat = None
            return
        try:
            if self._heartbeat is not None:
                self.beat = self._heartbeat(home, self._wall())
            else:
                from .harvest import _heartbeat
                self.beat = _heartbeat(Path(home), self._wall())
        except Exception:  # noqa: BLE001
            self.beat = None

    def _poll_activity(self, snap) -> None:
        """The busy sessions' current tool calls (and the hub's short trail), folded into the kept actions: a call
        seen again updates its status, a new one is added, the oldest beyond ACTIONS_KEPT drop out. A worker's
        entry holds only its current call, so a kept call that is still `running` but no longer in this read (the
        worker moved on, went idle or left) has finished: it becomes `done`. A read that fails changes nothing."""
        now = self._clock()
        if self.activity_at is not None and now - self.activity_at < self.activity_interval:
            return
        self.activity_at = now
        self.activity_reads += 1
        try:
            if self._activity is not None:
                found = self._activity(snap)
            else:
                from .snapshot_json import live_activity
                found = live_activity(snap)
        except Exception:  # noqa: BLE001 - no database or a locked one: keep what the last read said
            return
        self.activity = found if isinstance(found, dict) else {}
        agents = _agent_of_sessions(snap)
        seen = set()
        for sid, entry in self.activity.items():
            if not isinstance(entry, dict):
                continue
            calls = []
            if entry.get("kind") == "tool":
                calls.append(entry)
            calls += [call for call in entry.get("recent") or [] if isinstance(call, dict)]
            for call in calls:
                when = call.get("time")
                if not isinstance(when, (int, float)) or isinstance(when, bool):
                    continue
                key = (sid, call.get("tool"), when, call.get("target"))
                seen.add(key)
                record = self.calls.get(key)
                if record is None:
                    record = self.calls[key] = {"time": float(when), "session": sid, "agent": agents.get(sid, ""),
                                                "tool": call.get("tool") or "tool", "zone": call.get("zone") or "tools",
                                                "target": call.get("target"), "status": call.get("status"),
                                                "seconds": call.get("seconds")}
                else:
                    record["status"] = call.get("status") or record["status"]
                    record["seconds"] = call.get("seconds") if call.get("seconds") is not None else record["seconds"]
        for key, record in self.calls.items():
            if record.get("status") == "running" and key not in seen:
                record["status"] = "done"
        if len(self.calls) > ACTIONS_KEPT:
            for key in sorted(self.calls, key=lambda k: self.calls[k]["time"])[:len(self.calls) - ACTIONS_KEPT]:
                del self.calls[key]
        self.actions = sorted(self.calls.values(), key=lambda record: record["time"])

    def _poll_settings(self) -> None:
        """The Auto / Ask mode and the preset, at most every SETTINGS_SECONDS (the first read always). Read only."""
        now = self._clock()
        if self.settings_at is not None and now - self.settings_at < SETTINGS_SECONDS:
            return
        self.settings_at = now
        try:
            found = self._settings() if self._settings is not None else _read_settings()
        except Exception:  # noqa: BLE001 - the badge is left out
            found = None
        self.settings = found if isinstance(found, dict) and found.get("mode") in ("ask", "auto") else None

    def _poll_spend(self, snap) -> None:
        """The spend limit and the 30-minute rate, at most every SPEND_SECONDS (the first read always). Read only."""
        now = self._clock()
        if self.spend_at is not None and now - self.spend_at < SPEND_SECONDS:
            return
        self.spend_at = now
        try:
            found = self._spender(snap) if self._spender is not None else _read_spend(snap, self._graph_dir)
        except Exception:  # noqa: BLE001 - the burn rate is a dash
            found = None
        self.spend = found if isinstance(found, dict) else None

    def _read_diff(self, task, node, artifact):
        if self._differ is None:
            from .outputs import diff_output, graph_dirs
            return diff_output(task, node, artifact, dirs=graph_dirs(self._graph_dir), block=False)
        try:
            takes_block = "block" in inspect.signature(self._differ).parameters
        except (TypeError, ValueError):
            takes_block = False
        return self._differ(task, node, artifact, block=False) if takes_block else self._differ(task, node, artifact)

    def diff(self, task, node, artifact, revision=None):
        """The r(N-1)->r(N) diff document of one output, read once and kept; None when it has no document. A read
        that fails (the folder is busy with an edit, or the output is refused) gives an error document with no
        path in it, kept only until DIFF_RETRY_SECONDS have passed, then read again."""
        key = (task, node, artifact, revision)
        if key in self.diffs:
            return self.diffs[key]
        failed = self.diff_errors.get(key)
        if failed is not None and self._clock() < failed[1]:
            return failed[0]
        self.diff_reads += 1
        try:
            doc = self._read_diff(task, node, artifact)
        except Exception as exc:  # noqa: BLE001 - refused, unreadable or busy: said in the drawer, tried again later
            busy = type(exc).__name__ == "GraphBusy" or isinstance(exc, BlockingIOError)
            message = "diff not available (busy)" if busy else f"diff not available: {_PATHS.sub('…', str(exc))}"
            error = {"has_diff": False, "error": _plain_text(message, 160), "transient": busy}
            if len(self.diff_errors) >= DIFFS_KEPT:
                self.diff_errors.clear()
            self.diff_errors[key] = (error, self._clock() + DIFF_RETRY_SECONDS)
            return error
        self.diff_errors.pop(key, None)
        if len(self.diffs) >= DIFFS_KEPT:
            self.diffs.clear()
        self.diffs[key] = doc if isinstance(doc, dict) else None
        return self.diffs[key]

    def after_read(self, snap, ok: bool, note: str = "") -> None:
        """Called once per data read (every --interval), never per frame."""
        if ok:
            self.last_ok = self._wall()
        self.error = note
        self._poll_heartbeat()
        self._refresh_rollup()
        self.loop = _loop_health(snap, self._wall()) if snap is not None else None
        self._poll_settings()
        if snap is not None:
            self._poll_activity(snap)
            self._poll_spend(snap)

    def envelope(self) -> dict:
        """The envelope for one frame: cheap, no file is read here (the diff reader runs only when a frame
        inspects an output, and only once per output revision)."""
        age = None if self.last_ok is None else max(0.0, self._wall() - self.last_ok)
        return {"stale_seconds": age, "stale": bool(self.error) or (age is not None and age > STALE_AFTER),
                "read_error": self.error or None, "loop": self.loop,
                "harvest": _harvest_view(self.rollup, self.beat),
                "activity": self.activity, "actions": self.actions, "diff": self.diff,
                "mode": self.settings, "spend": self.spend}


SIDE_REPLY_CHARS = 2000   # the most of a side chat reply the drawer keeps
SIDE_REPLY_LINES = 40     # and the most lines of it
CLOSE_JOIN_SECONDS = 1.5  # how long quitting waits for a side chat question's thread to end
DEMO_SIDE_HINT = ("the side chat is not asked in --demo (no model runs here); run agentgraph on live data and "
                  "press s on an agent or step of the 7 Graph tab")


def _ask_sidechat(question: str, main: str, on_proc=None, cancelled=None) -> str:
    """The real side chat (agentgraph.sidechat.ask) about the main session `main`, from the current folder.
    `on_proc` is told of the host process while it runs (so `_SideChat.close` can stop it); once `cancelled()` is
    true no other host process (the fallback model) is started."""
    from . import sidechat
    result = sidechat.ask(question, main=main, project=Path.cwd(), on_proc=on_proc, cancelled=cancelled)
    return result.get("answer", "") if isinstance(result, dict) else str(result)


_SIDE_CONTROLS = re.compile("[\x00-\x08\x0b-\x1f\x7f-\x9f]")  # C0 and C1 controls, but tab and newline


def _side_text(text) -> str:
    """A reply made safe for the drawer: escape sequences and control characters removed and obvious secrets masked
    (chatfeed.clean), paths shortened to …, at most SIDE_REPLY_LINES lines and SIDE_REPLY_CHARS characters. Any
    other Unicode (an em dash, …, a reply in another language) is kept: the view draws each character in one cell."""
    try:
        from .chatfeed import clean
        text = clean(str(text))
    except Exception:  # noqa: BLE001 - masking is a second line of defence only; controls go either way
        text = _SIDE_CONTROLS.sub("", str(text))
    lines = [_PATHS.sub("…", line.rstrip())[:SIDE_REPLY_CHARS] for line in text.splitlines()]
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines[:SIDE_REPLY_LINES])[:SIDE_REPLY_CHARS]


class _SideChat:
    """The Graph tab's `s` key: one side chat question at a time, asked on a daemon thread so the frame loop never
    waits for it. `view()` is what the inspect drawer shows: {target, status: "asking" | "ready" | "error" |
    "demo", text, updated}. A key pressed while a question is out is ignored. `ask(question, main) -> text` is the
    side chat (tests pass a fake); an `ask` that takes `on_proc` (the real one does) reports the host process it
    runs, which `close` stops. `clock` stamps `updated`; `stop(proc)` stops a process family (osproc.stop_family)."""

    def __init__(self, ask=None, clock=None, stop=None):
        self._ask = ask or _ask_sidechat
        self._clock = clock or time.time
        self._stop = stop or _stop_family
        self._tracks = _takes(self._ask, "on_proc")
        self._cancels = _takes(self._ask, "cancelled")
        self._lock = threading.Lock()
        self._proc = None
        self._closed = False
        self.state = None
        self.thread = None
        self.asked = 0

    def _track(self, proc) -> None:
        """The host process now running (None: it is done). One that starts after `close` is stopped at once."""
        with self._lock:
            self._proc = proc
            closed = self._closed
        if proc is not None and closed:
            self._halt(proc)

    def _halt(self, proc) -> None:
        try:
            self._stop(proc)
        except Exception:  # noqa: BLE001 - quitting the view never fails on it
            pass

    def close(self) -> None:
        """The view is quitting: stop a side chat run still in flight (and its children), so no paid model run is
        left behind, and start no other (the fallback model). Waits up to CLOSE_JOIN_SECONDS for the question's thread
        to end. Safe to call more than once."""
        with self._lock:
            self._closed = True
            proc, self._proc = self._proc, None
        if proc is not None:
            self._halt(proc)
        thread = self.thread
        if thread is not None and thread is not threading.current_thread() and thread.is_alive():
            thread.join(CLOSE_JOIN_SECONDS)

    def closed(self) -> bool:
        """Whether `close` was called: the `cancelled` predicate the side chat checks before it starts a model."""
        with self._lock:
            return self._closed

    def busy(self) -> bool:
        return isinstance(self.state, dict) and self.state.get("status") == "asking"

    def view(self):
        return dict(self.state) if isinstance(self.state, dict) else None

    def _set(self, target, status, text) -> None:
        self.state = {"target": target, "status": status, "text": text, "updated": self._clock()}

    def request(self, target: str, question: str, main, demo: bool = False) -> bool:
        """Start a question about `target`; False when one is still out. In the demo, or without a main session,
        it only says why, and nothing is asked."""
        if self.busy():
            return False
        if demo:
            self._set(target, "demo", DEMO_SIDE_HINT)
            return True
        if not main:
            self._set(target, "error", "no main session is being watched, so there is nothing to ask the side chat about")
            return True
        self._set(target, "asking", "")
        self.asked += 1
        self.thread = threading.Thread(target=self._run, args=(target, question, main), daemon=True,
                                       name="agentgraph-sidechat")
        self.thread.start()
        return True

    def _run(self, target, question, main) -> None:
        try:
            hooks = {"on_proc": self._track} if self._tracks else {}
            if self._cancels:
                hooks["cancelled"] = self.closed
            answer = self._ask(question, main, **hooks)
            reply = _side_text(answer)
            self._set(target, "ready", reply or "(the side chat gave no answer)")
        except Exception as exc:  # noqa: BLE001 - said in the drawer, never raised into the frame loop
            self._set(target, "error", _plain_text("side chat: " + _PATHS.sub("…", str(exc)), 300))


def _takes(function, name: str) -> bool:
    """Whether `function` takes a keyword argument `name`."""
    try:
        parameters = inspect.signature(function).parameters
    except (TypeError, ValueError):
        return False
    return name in parameters or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in parameters.values())


def _stop_family(proc) -> None:
    """Stop a side chat host process and its descendants, as the side chat itself does on a timeout."""
    from . import osproc
    osproc.stop_family(proc, listing=osproc.children)


def _with_sidechat(envelope, side):
    """The frame's envelope with the side chat's state added, only once something was asked."""
    shown = side.view() if side is not None else None
    if shown is None:
        return envelope
    return {**(envelope or {}), "sidechat": shown}


def _ask_about(side, frame_view, state, envelope, demo: bool) -> bool:
    """The `s` key on the 7 Graph tab: ask the side chat about the selected agent or step (view.selection_brief),
    and open the drawer that shows the answer. False when nothing was started (another tab, or nothing selected)."""
    if state.focus != "graph" or state.help or side is None:
        return False
    try:
        picked = selection_brief(frame_view, state, envelope if isinstance(envelope, dict) else None)
    except Exception:  # noqa: BLE001 - a selection that cannot be read asks nothing
        picked = None
    if picked is None:
        return False
    target, question = picked
    root = getattr(frame_view, "root", None)
    side.request(target, _PATHS.sub("…", question), getattr(root, "id", None), demo=demo)
    return True


def _plain_text(text, width: int) -> str:
    """Error text made safe for a terminal: every character outside printable
    ASCII (0x20 to 0x7E) becomes '?', each run of whitespace one space, and
    the result is clipped to `width` columns (one column per character, since
    only ASCII is left). Self-contained: it is also the fallback when the view
    itself fails."""
    out, pending_space = [], False
    for ch in str(text):
        if ch in " \t\n\r\v\f":
            pending_space = bool(out)  # leading whitespace is dropped
            continue
        if pending_space:
            out.append(" ")
            pending_space = False
        out.append(ch if " " < ch <= "~" else "?")
    return "".join(out)[:max(0, int(width))]


def _complain(message) -> None:
    """One sanitised line on stderr, written straight to the descriptor, never
    wider than stderr's terminal (or COMPLAINT_LIMIT characters); never raises."""
    width = COMPLAINT_LIMIT
    try:
        if os.isatty(2):
            width = os.get_terminal_size(2).columns
    except (OSError, ValueError):
        pass
    line = _plain_text("agentgraph: " + str(message), width) + "\n"
    try:
        os.write(2, line.encode("ascii"))
    except (OSError, ValueError):
        pass


def _silence_stdout() -> None:
    """Point stdout at /dev/null, so the interpreter's flush at exit cannot fail
    again on a pipe whose reader has gone."""
    try:
        devnull = os.open(os.devnull, os.O_WRONLY)
        try:
            os.dup2(devnull, sys.stdout.fileno())
        finally:
            os.close(devnull)
    except (OSError, ValueError, AttributeError):
        pass


def _once(args) -> int:
    # Colour only for a terminal: a redirected frame is plain text unless asked otherwise.
    color = _wants_color(args) and sys.stdout.isatty()
    state = None
    if color and WINDOWS:  # coloured output needs ANSI switched on in the console, and put back after
        console = winconsole.load_console()
        state = winconsole.enable_vt(console)
    try:
        return _once_frame(args, color)
    finally:
        if state is not None:
            winconsole.restore(console, state)


def _once_frame(args, color) -> int:
    try:
        snap, source, note = _load(args, None)
        if note:
            _complain(f"{note}; showing the demo")
        width, height = _size(args)
        telemetry = None
        if source == "live" and not note:
            tel = _Telemetry(graph_dir=args.graph_dir)
            tel.after_read(snap, True)
            telemetry = tel.envelope()
        ascii = _ascii_output(getattr(sys.stdout, "encoding", None), args.ascii)
        frame = render(_pinned(snap, args), width, height, source=source,
                       state=_initial_state(args), **_render_extras(telemetry, ascii))
        rows = frame.rows_ansi(color=color, depth=color_depth(os.environ)) if color else frame.rows_ansi(color=False)
    except Exception as exc:  # a broken frame is an error message, not a traceback
        _complain(f"could not draw the frame: {exc}")
        return 1
    try:
        sys.stdout.write("\n".join(rows) + "\n")
        sys.stdout.flush()
    except BrokenPipeError:  # the reader left early (`| head`): stop quietly
        _silence_stdout()
        return PIPE_CLOSED_STATUS
    return 0


def _html(args) -> int:
    try:
        snap, source, note = _load(args, None)
        if note:
            _complain(f"{note}; showing the demo")
        width, height = _size(args)
        page = render_html(_pinned(snap, args), width, height, source=source,
                           state=_initial_state(args))
    except Exception as exc:
        _complain(f"could not draw the frame: {exc}")
        return 1
    try:
        args.html.parent.mkdir(parents=True, exist_ok=True)
        args.html.write_text(page, encoding="utf-8")
    except OSError as exc:
        _complain(f"could not write {args.html}: {exc}")
        return 1
    return 0


# --- the terminal in live mode -----------------------------------------------------------


class _Stop(BaseException):
    """Raised by a stop signal to unwind the live loop. A BaseException, like
    KeyboardInterrupt, so `except Exception` in the data and frame code lets it pass."""


class _OutputLost(Exception):
    """The terminal stopped accepting output (closed, hung up, broken pipe)."""


def _hold(signals):
    """Block these signals; return the previous mask for _release."""
    try:
        return signal.pthread_sigmask(signal.SIG_BLOCK, signals)
    except (AttributeError, OSError, ValueError):
        return None


def _release(mask) -> None:
    """Restore a mask from _hold. Signals that arrived meanwhile are handled
    before this returns (pthread_sigmask runs pending Python handlers)."""
    if mask is not None:
        signal.pthread_sigmask(signal.SIG_SETMASK, mask)


def _stdin_fd():
    """The stdin file descriptor when stdin is a terminal, otherwise None."""
    try:
        if sys.stdin is not None and sys.stdin.isatty():
            return sys.stdin.fileno()
    except (AttributeError, ValueError, OSError):
        pass
    return None


def _terminal_size(fd) -> tuple[int, int]:
    """The size of the terminal on `fd`, asked of the terminal itself, so stale
    COLUMNS/LINES in the environment cannot override it."""
    try:
        size = os.get_terminal_size(fd)
        if size.columns > 0 and size.lines > 0:
            return size.columns, size.lines
    except (OSError, ValueError, TypeError):
        pass
    size = shutil.get_terminal_size(FALLBACK_SIZE)
    return max(1, size.columns), max(1, size.lines)


def _incomplete_escape(data: bytes) -> bool:
    """True when the input ends partway through an escape sequence."""
    start = data.rfind(b"\x1b")
    if start < 0:
        return False
    tail = data[start:]
    if len(tail) == 1:
        return True
    if tail[1:2] == b"O":
        return len(tail) == 2
    if tail[1:2] == b"[":
        return all(0x20 <= b <= 0x3F for b in tail[2:])
    return False


class _Terminal:
    """Owns the terminal during live mode: cbreak input, the alternate screen,
    and the signal handlers that keep both restorable."""

    def __init__(self, in_fd, out_fd, encoding: str = "utf-8", windows=None, console=None, msvcrt=None):
        self.in_fd = in_fd      # where keys come from; None once input fails or ends
        self.out_fd = out_fd    # the terminal the frames go to
        self.encoding = encoding
        # Windows: no termios, select or signals for the terminal. Keys are polled from msvcrt, ANSI output is switched on through
        # the console API; `console` and `msvcrt` are the real ones unless a test passes fakes.
        self.windows = WINDOWS if windows is None else windows
        self.console = console
        self.msvcrt = msvcrt
        self.console_state = None
        # The terminal whose attributes we changed, and the attributes to put back.
        # Kept apart from in_fd: losing input must not stop the restore.
        self.tty_fd = None
        self.saved = None
        self.previous = {}      # signal number -> handler to put back
        self.stop = None        # the signal that asked us to stop
        self.closing = False    # cleanup has started: signals are ignored from here on
        self.suspended = False  # SIGTSTP left the screen and SIGCONT has not taken it back
        self.repaint = False    # the next frame must redraw every row

    # set up and tear down ---------------------------------------------------------------
    def open(self) -> None:
        mask = _hold(RESUME_SIGNALS)
        try:
            handlers = {sig: self._on_stop for sig in STOP_SIGNALS}
            for name, handler in (("SIGTSTP", self._on_tstp), ("SIGCONT", self._on_cont),
                                  ("SIGWINCH", self._on_winch)):
                if hasattr(signal, name):
                    handlers[getattr(signal, name)] = handler
            for sig, handler in handlers.items():
                try:
                    self.previous[sig] = signal.signal(sig, handler)
                except (OSError, ValueError):  # not on the main thread, or not settable
                    pass
            if self.windows:
                self._open_console()
            elif self.in_fd is not None and termios is not None:
                try:
                    saved = termios.tcgetattr(self.in_fd)
                except Exception:  # not a usable terminal after all: leave it alone
                    saved = None
                if saved is not None:
                    self.tty_fd, self.saved = self.in_fd, saved
                    self._cbreak()
        finally:
            _release(mask)
        self.write(ENTER_SCREEN)  # after the release: a signal can interrupt a stuck write

    def _open_console(self) -> None:
        """Windows: ANSI output and UTF-8 on, keys from msvcrt. Without a console API the frames are still drawn (Windows Terminal
        has ANSI on already); without msvcrt there are no keys."""
        self.console = self.console if self.console is not None else winconsole.load_console()
        self.msvcrt = self.msvcrt if self.msvcrt is not None else winconsole.load_msvcrt()
        self.console_state = winconsole.set_utf8_output(self.console, winconsole.enable_vt(self.console))
        self.encoding = "utf-8"
        if self.msvcrt is None:
            self.in_fd = None

    def close(self) -> None:
        """Restore the terminal. Idempotent; safe to call again if interrupted."""
        self.closing = True
        mask = _hold(HELD_SIGNALS)
        try:
            self._leave()
        finally:
            _release(mask)  # anything that arrived meanwhile reaches our handlers, which ignore it
            self._restore_handlers()

    def _restore_handlers(self) -> None:
        for sig, handler in list(self.previous.items()):
            try:
                signal.signal(sig, signal.SIG_DFL if handler is None else handler)
            except (OSError, ValueError, TypeError):
                pass
            del self.previous[sig]

    def _leave(self) -> None:
        """Attributes first, then the screen; the screen is tried whatever the first step does."""
        try:
            self._restore_attributes()
        finally:
            try:
                self._emit_quietly(LEAVE_SCREEN)
            finally:
                if self.windows:  # after the screen is left: the escape sequences need the console mode we switched on
                    winconsole.restore(self.console, self.console_state)

    def _restore_attributes(self) -> None:
        if self.windows or self.saved is None or self.tty_fd is None:
            return
        try:
            termios.tcsetattr(self.tty_fd, termios.TCSANOW, self.saved)
        except Exception:  # descriptor gone or terminal hung up: nothing more to do for it
            pass

    def _cbreak(self) -> None:
        """Single keys, no echo; Ctrl-C and Ctrl-Z still signal."""
        if self.saved is None or self.tty_fd is None:
            return
        try:
            tty.setcbreak(self.tty_fd, termios.TCSANOW)
        except Exception:
            pass

    def _enter(self) -> None:
        self._cbreak()
        self._emit_quietly(ENTER_SCREEN)
        self.repaint = True

    def _resume(self) -> None:
        mask = _hold(RESUME_SIGNALS)
        try:
            self.suspended = False
            self._enter()
        finally:
            _release(mask)

    # signal handlers --------------------------------------------------------------------
    def _on_stop(self, signum, frame):
        if self.closing or self.stop is not None:
            return  # already on the way out: at most one _Stop is ever raised
        self.stop = signum
        raise _Stop(signum)

    def _on_tstp(self, signum, frame):
        if self.closing or self.stop is not None:
            return
        mask = _hold(HELD_SIGNALS)
        try:
            self._leave()
            self.suspended = True
            signal.signal(signal.SIGTSTP, signal.SIG_DFL)
        finally:
            _release(mask)
        os.kill(os.getpid(), signal.SIGTSTP)  # the default action stops the process here
        signal.signal(signal.SIGTSTP, self._on_tstp)
        if self.suspended and not self.closing and self.stop is None:
            # No SIGCONT came: the stop was discarded (an orphaned process group
            # cannot be stopped by SIGTSTP), so take the screen back now.
            self._resume()

    def _on_cont(self, signum, frame):
        if self.closing or self.stop is not None:
            return
        self._resume()

    def _on_winch(self, signum, frame):
        self.repaint = True

    # output -------------------------------------------------------------------------------
    def write(self, text: str) -> None:
        """Write everything, blocking. Signals can interrupt it."""
        data = memoryview(text.encode(self.encoding, "replace"))
        try:
            while data:
                try:
                    written = os.write(self.out_fd, data)
                except BlockingIOError:  # someone made the terminal non-blocking
                    if self.windows:
                        time.sleep(FRAME_SECONDS)  # select cannot wait on a console
                    else:
                        select.select([], [self.out_fd], [], FRAME_SECONDS)
                    continue
                data = data[written:]
        except OSError as exc:
            raise _OutputLost(exc) from exc

    def _emit_quietly(self, text: str, timeout: float = 1.0) -> bool:
        """Write without ever blocking for long or raising: used while signals are held."""
        deadline = time.monotonic() + timeout
        try:
            data = memoryview(text.encode(self.encoding, "replace"))
            while data:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                if not self.windows:  # select cannot wait on a console: Windows writes at once
                    _, ready, _ = select.select([], [self.out_fd], [], remaining)
                    if not ready:
                        return False
                data = data[os.write(self.out_fd, data):]
        except Exception:  # never let a failed write cut cleanup short
            return False
        return True

    def size(self) -> tuple[int, int]:
        return _terminal_size(self.out_fd)

    def take_repaint(self) -> bool:
        repaint, self.repaint = self.repaint, False
        return repaint

    # input --------------------------------------------------------------------------------
    def read_keys(self, deadline: float):
        """Wait until `deadline` (time.monotonic) for input. Returns the decoded
        keys, possibly an empty list, or None when the time ran out."""
        while True:
            remaining = deadline - time.monotonic()
            if self.in_fd is None:
                if remaining > 0:
                    time.sleep(remaining)
                return None
            if self.windows:
                data = winconsole.wait_for_keys(self.msvcrt, deadline, clock=time.monotonic, sleep=time.sleep)
                return None if data is None else decode_keys(data)
            try:
                ready, _, _ = select.select([self.in_fd], [], [], max(0.0, remaining))
            except (OSError, ValueError, TypeError):  # input is gone: stop listening, keep drawing
                self.in_fd = None
                continue
            if not ready:
                return None
            data = self._read()
            if data is None:  # stdin closed or hung up: keep refreshing, stop listening
                self.in_fd = None
                continue
            return decode_keys(data)

    def _read(self):
        try:
            data = os.read(self.in_fd, 1024)
        except (OSError, ValueError, TypeError):
            return None
        if not data:
            return None
        # An escape sequence split across reads would decode as a lone ESC.
        while _incomplete_escape(data) and len(data) < 4096:
            try:
                ready, _, _ = select.select([self.in_fd], [], [], 0.05)
                more = os.read(self.in_fd, 1024) if ready else b""
            except (OSError, ValueError, TypeError):
                more = b""
            if not more:
                break
            data += more
        return data


# --- the live loop -------------------------------------------------------------------------


class _MessageFrame:
    """Stands in for a canvas when the view raised: one line of plain text.
    Self-contained, so it cannot fail the way the view just did."""

    def __init__(self, width: int, height: int, message: str):
        self.lines = [""] * max(1, height)
        width = max(0, int(width))
        self.lines[min(1, len(self.lines) - 1)] = ("  " + _plain_text(message, width - 2))[:width]

    def rows_ansi(self, color: bool = True) -> list[str]:
        return list(self.lines)


def _safe_frame(view, width: int, height: int, source: str, hint: str, state, color: bool,
                telemetry=None, ascii: bool = False, depth: str = "truecolor"):
    """Returns (frame, rows). A live frame must never take the screen down:
    on an error, show it on one line."""
    try:
        frame = render(view, width, height, source=source, hint=hint, state=state,
                       **_render_extras(telemetry, ascii))
        return frame, (frame.rows_ansi(color=True, depth=depth) if color and depth != "truecolor"
                       else frame.rows_ansi(color=color))
    except Exception as exc:  # defensive; the frame still refreshes
        frame = _MessageFrame(width, height, f"agentgraph could not draw this frame: {exc}")
        return frame, frame.rows_ansi(color=color)


def _erase_tail(row: str, width: int) -> str:
    """ESC [ K after a row that does not fill the line, so a shorter row never
    leaves the end of the previous one on screen. A row that fills the line
    has overwritten every cell; an erase there would wipe its last cell on
    xterm-compatible terminals, where the cursor stays on the last column."""
    return ERASE_TAIL if len(_CSI.sub("", row)) < width else ""


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _page_size(frame, height: int) -> int:
    """Lines a page key moves: the rows the focused panel shows at once, as the
    frame just drawn reports in `page`; height - 6 when it reports none."""
    page = getattr(frame, "page", None)
    return page if _is_int(page) and page > 0 else max(1, height - 6)


def _apply_keys(state: ViewState, keys, page: int):
    """Apply decoded keys. Returns (state, quit): quit is True for q, Q or Ctrl-C,
    and keys after it are ignored."""
    for key in keys:
        if key in QUIT_KEYS:
            return state, True
        state = handle_key(state, key, page=page)
    return state, False


def _live_keys(state: ViewState, keys, page: int, ask):
    """_apply_keys, plus the live loop's own key: `s` on the 7 Graph tab calls `ask(state)` (the side chat about the
    selected item) and opens the drawer when it started. Returns (state, quit, asked)."""
    asked = False
    for key in keys:
        if key in QUIT_KEYS:
            return state, True, asked
        if key == "s" and state.focus == "graph" and not state.help:
            if ask(state):
                asked = True
                state = dataclasses.replace(state, inspect=True)
            continue
        state = handle_key(state, key, page=page)
    return state, False, asked


def _loop(args, term) -> int:
    side = _SideChat(getattr(args, "sidechat", None))
    try:
        return _frames(args, term, side)
    finally:
        side.close()  # q, Ctrl-C or a stop signal: no side chat run is left going


def _frames(args, term, side) -> int:
    interval = max(0.1, args.interval)
    color = _wants_color(args)
    depth = color_depth(os.environ)
    ascii = _ascii_output(getattr(term, "encoding", "utf-8"), args.ascii)
    telemetry = None if args.demo else _Telemetry(graph_dir=args.graph_dir,
                                                  activity_interval=max(interval, ACTIVITY_SECONDS))
    state = _initial_state(args)
    if telemetry is not None:
        telemetry.sidechat = side  # the side chat's latest answer travels with the live telemetry
    snap, source, note = None, "demo", ""
    last_good = None
    next_read = 0.0
    shown_rows, shown_size = None, None
    while True:
        if term.stop is not None:  # a stop signal whose exception was swallowed somewhere
            return 0
        started = time.monotonic()
        if snap is None or started >= next_read:  # data at most once per interval
            snap, source, note = _load(args, last_good)
            if source == "live" and not note:
                last_good = snap
            if telemetry is not None and source == "live":
                telemetry.after_read(snap, not note, note)
            next_read = started + interval
        dims = term.size()
        now = args.at if args.at is not None else time.time()
        view = dataclasses.replace(snap, now=now)  # the animation clock, not the data clock
        if note:
            view = dataclasses.replace(view, warnings=list(view.warnings) + [note])
        envelope = telemetry.envelope() if telemetry is not None and source == "live" else None
        envelope = _with_sidechat(envelope, side)
        frame, rows = _safe_frame(view, dims[0], dims[1], source, FOOTER_HINT, state, color,
                                  envelope, ascii, depth)
        full = (term.take_repaint() or shown_rows is None or dims != shown_size
                or len(rows) != len(shown_rows))
        parts = ["\x1b[H\x1b[2J"] if full else []
        for y, row in enumerate(rows):
            if full or row != shown_rows[y]:
                parts.append(f"\x1b[{y + 1};1H{row}{_erase_tail(row, dims[0])}")
        if parts:
            term.write("".join(parts))
        shown_rows, shown_size = rows, dims
        last_line = getattr(frame, "last_line", None)
        if _is_int(last_line):
            state = clamp(state, last_line)
        shown = getattr(frame, "scroll", None)
        if state.jump and _is_int(shown) and shown != state.scroll:  # j/k after ! go on from where ! jumped
            state = dataclasses.replace(state, scroll=shown)
        page = _page_size(frame, dims[1])
        # Wait for the next animation frame, but repaint at once after a key that
        # changed the state. The data is still read only once per interval.
        deadline = started + FRAME_SECONDS
        while True:
            keys = term.read_keys(deadline)
            if keys is None:
                break
            new, quit_, asked = _live_keys(state, keys, page,
                                           lambda at: _ask_about(side, view, at, envelope, source == "demo"))
            if quit_:
                return 0
            if new != state or asked:
                state = new
                break


def _live(args) -> int:
    try:
        interactive = sys.stdout.isatty()
        out_fd = sys.stdout.fileno() if interactive else None
    except (AttributeError, ValueError, OSError):
        interactive = False
    if not interactive:
        return _once(args)  # piped output gets one frame, never escape sequences
    try:
        sys.stdout.flush()  # frames go straight to the descriptor from here on
    except (OSError, ValueError):
        pass
    in_fd = _stdin_fd() if termios is not None or WINDOWS else None  # keys need POSIX terminal control, or msvcrt
    term = _Terminal(in_fd, out_fd, getattr(sys.stdout, "encoding", None) or "utf-8")
    code, lost = 0, None
    try:
        term.open()
        code = _loop(args, term)
    except (_Stop, KeyboardInterrupt):  # KeyboardInterrupt: only if our handlers could not be set
        code = 0
    except _OutputLost as exc:
        code, lost = 1, exc.__cause__ or exc
    finally:
        try:  # first statement: no signal can land between here and the call
            term.close()
        except _Stop:  # raised just as cleanup began (only one ever is): finish it
            term.close()
    if lost is not None:
        _complain(f"output lost ({lost})")
    return code


def main(argv=None) -> int:
    given = sys.argv[1:] if argv is None else list(argv)
    if WINDOWS:
        winconsole.utf8_streams()  # the default code page cannot write the view's characters
    if given[:1] == ["handoff"]:  # bin/agentgraph sends the commands it does not name here
        from .handoff import main as handoff_main
        return handoff_main(given[1:])
    if given[:1] == ["node"]:
        from .noderun import main as node_main
        return node_main(given[1:])
    if given[:1] == ["review-copy"]:
        from .reviewcopy import main as review_copy_main
        return review_copy_main(given[1:])
    args = _arguments(argv)
    if args.html is not None:
        return _html(args)
    if args.once:
        return _once(args)
    try:
        return _live(args)
    except _Stop:  # a stop signal after the loop ended; the terminal is already restored
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
