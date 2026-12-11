"""`agentgraph doctor`: a preflight check, run after installing, that says on one screen whether the setup can work.

    python3 -m agentgraph.doctor [--json] [--ping] [--config-dir DIR] [--db FILE]
                                 [--ping-timeout SECONDS] [--ping-total SECONDS]

(`python3 -m agentgraph.doctor` is the form that works in every install; the commands this tool tells you to run are
written the same way.)

It looks for the failures this project has actually hit: a Python that is too old, an OpenCode data store the
toolkit cannot read, plugins that were never registered, half-merged updates (`.toolkit-new` files), a link where
the installer refuses to write, no personal folder, and (with `--ping`) a model that does not answer.

One line per check: `status  name  detail`, and for anything not ok ` -> what to do`; a last line counts them.
Statuses: `ok`, `warn` (works, but look at it), `fail` (will not work), `skipped` (not asked, or cannot be told).

`--json` prints exactly one JSON document on stdout and nothing else:

    {"version": 1, "ok": true|false,              # ok is false exactly when a check failed
     "counts": {"ok": n, "warn": n, "fail": n, "skipped": n},
     "checks": [{"name": str, "status": "ok"|"warn"|"fail"|"skipped", "detail": str, "fix": str|null}, ...]}

`fix` is null for an ok check. The check names, in order: python, opencode-data, plugins, unmerged-updates, links,
personal-folder, models. Notes and progress go to stderr.

Exit code: 0 when no check failed, 1 when any failed, 2 for bad usage, 130 when interrupted (Ctrl-C: every model
process it started is stopped first, nothing is printed on stdout, one line on stderr says so).

Read-only and private. It writes no file. It never prints what a file holds (`opencode.json`, a settings file, a
session): only facts it derived (a plugin is registered or not, a table exists or not, a model answered or not). The
data store is opened read-only with a short timeout, and in a way that creates no file beside it (`immutable=1` when
no `-wal`, `-shm` or `-journal` file shows the store is in use, else `mode=ro`). A model id is shown only when it has
the shape `provider/model` (letters, digits and `. _ : -`); any other value in the preset is called "a model id that is
not well formed" and is neither shown nor asked. Each check runs in a guard: an exception or a hang in one
becomes that check's `fail` with a fixed phrase and the others still run.

`--ping` is the only check that makes a request: one tiny turn per distinct model of the active preset (the one
`noderun` and `setups` read), started the way the side chat starts one (`sidechat.command` with the `side-chat`
agent, which has every tool denied, on the standalone route), each with its own timeout and all within a total cap.
OpenCode keeps an archived session for each turn. Without `--ping` the check is `skipped` and nothing is asked.

Standard library plus the toolkit's own modules, each imported inside the check that needs it. The syntax stays old
enough that a Python older than 3.11 still gets as far as saying so.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import signal
import sqlite3
import stat
import sys
import threading
import time
from pathlib import Path

OK, WARN, FAIL, SKIPPED = "ok", "warn", "fail", "skipped"
STATUSES = (OK, WARN, FAIL, SKIPPED)
LABELS = {OK: "ok", WARN: "WARN", FAIL: "FAIL", SKIPPED: "skip"}
JSON_VERSION = 1
MIN_PYTHON = (3, 11)

CRASHED = "the check itself failed unexpectedly"
CRASHED_FIX = "run it again; if it repeats, report this with your Python version"
HUNG = "the check did not finish in time"
HUNG_FIX = "a folder or file it reads may be on a stuck network drive; check it, then run again"

SQL_TIMEOUT = 1.0          # seconds a locked store is waited for
CHECK_LIMIT = 30.0         # seconds one check may take (the ping gets its own total on top)
PING_TIMEOUT = 45.0        # seconds one model has to answer
PING_TOTAL = 180.0         # seconds for all models together
PING_MESSAGE = "Reply with the single word: ok"
JSON_PROBE = "SELECT json_extract('{\"a\": 1}', '$.a')"
MODEL_SHAPE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}/[A-Za-z0-9][A-Za-z0-9._:-]{0,95}")  # provider/model, one slash
AGENT_SHAPE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,39}")
NOT_WELL_FORMED = "a model id that is not well formed"

# The OpenCode data store the toolkit reads (agentgraph/sources.py and every other module that queries it).
# "columns" are used by queries that do not guard for them: a missing one is a `fail`. "optional_columns" are ones the
# toolkit checks for itself (`PRAGMA table_info`) before using. "optional": the table may be absent (an older store);
# when it is there its columns must be. tests/test_doctor.py builds a store from exactly this table and runs the
# toolkit's own read functions on it, so a query that names a table or column not listed here fails there by SQLite's own
# error (and the test names the module and function); the two cannot drift.
SCHEMA = {
    "session_v2": {
        "columns": ("id", "parent_id", "agent", "model", "title", "directory", "cost", "tokens_input", "tokens_output",
                    "time_created", "time_updated", "time_busy", "time_idle", "idle_outcome"),
        "optional_columns": ("tokens_cache_read", "tokens_cache_write", "tokens_reasoning", "time_archived",
                             "summary_files", "summary_additions", "summary_deletions"),
        "optional": False,
    },
    "session_message": {
        "columns": ("id", "session_id", "seq", "type", "data", "time_created", "time_updated"),
        "optional_columns": (),
        "optional": False,
    },
    "session_part": {  # OpenCode of December 2026 and later; sources.has_session_part tells
        "columns": ("message_id", "session_id", "ordinal", "type", "data", "time_updated"),
        "optional_columns": (),
        "optional": True,
    },
    "session_inbox": {  # messages still queued, shown by chatfeed when the table exists
        "columns": ("session_id", "type", "payload", "delivery", "time_created", "enqueued_seq"),
        "optional_columns": (),
        "optional": True,
    },
}


class Check:
    """One result: `name`, `status`, one `detail` line and, unless ok, one `fix` line."""

    __slots__ = ("name", "status", "detail", "fix")

    def __init__(self, name, status, detail, fix=None):
        self.name, self.status = name, status
        self.detail = _clean(detail, 200)
        self.fix = None if status == OK else _clean(fix or "", 200)

    def as_dict(self) -> dict:
        return {"name": self.name, "status": self.status, "detail": self.detail, "fix": self.fix}


def _clean(text, limit: int) -> str:
    """One printable-ASCII line of at most `limit` characters: no control character, no line break."""
    text = re.sub(r"[^\x20-\x7e]+", " ", str(text)).strip()
    text = re.sub(r"\s{2,}", " ", text)
    return text if len(text) <= limit else text[: limit - 3].rstrip() + "..."


def _tilde(path) -> str:
    """`path` with the user's home folder written as `~`, so a pasted report holds no user name."""
    text = str(path)
    try:
        home = str(Path.home())
    except (RuntimeError, KeyError, OSError):
        return text
    if home and (text == home or text.startswith(home + os.sep)):
        return "~" + text[len(home):]
    return text


def _names(items, limit: int = 3) -> str:
    items = [str(item) for item in items]
    shown = ", ".join(items[:limit])
    return shown + (f" and {len(items) - limit} more" if len(items) > limit else "")


class Context:
    """What the checks look at. Everything that touches the world can be replaced, so tests run on scratch folders."""

    def __init__(self, config_dir, db=None, env=None, home=None, ping=False, ping_timeout=PING_TIMEOUT,
                 ping_total=PING_TOTAL, starter=None, plugin_status=None, executable=None, err=None):
        self.env = os.environ if env is None else env
        self.home = home
        self.config_dir = Path(config_dir)
        self.db = Path(db) if db else None
        self.ping, self.ping_timeout, self.ping_total = ping, ping_timeout, ping_total
        self.starter, self.plugin_status, self.executable = starter, plugin_status, executable
        self.err = err if err is not None else sys.stderr
        self._lock = threading.Lock()
        self._live = []        # model processes this run started and that have not ended
        self._closing = False  # set by stop_children: a process that starts after that is stopped at once

    def note(self, text: str) -> None:
        try:
            print(text, file=self.err, flush=True)
        except (OSError, ValueError):
            pass

    def track(self, proc) -> None:
        """Told by `sidechat._run` (its `on_proc`) of each model process it starts, and with None when it ended."""
        with self._lock:
            if proc is None:
                self._live = [p for p in self._live if p.poll() is None]
                return
            self._live.append(proc)
            stop_now = self._closing
        if stop_now:
            self._stop(proc)

    @property
    def closing(self) -> bool:
        """True once `stop_children` ran: nothing more is to be started."""
        with self._lock:
            return self._closing

    def stop_children(self) -> int:
        """Stop every model process this run started, with its own children (`osproc`'s way, which also works on
        Windows). Returns how many could not be stopped. Afterwards a process that starts is stopped at once."""
        with self._lock:
            self._closing = True
            live, self._live = self._live, []
        return sum(1 for proc in live if not self._stop(proc))

    @staticmethod
    def _stop(proc) -> bool:
        """True when `proc` is gone. Never signals a process that already ended (its pid may be someone else's)."""
        try:
            if proc.poll() is None:
                from . import sidechat
                try:
                    sidechat._stop(proc)
                except Exception:  # noqa: BLE001 - e.g. `ps` cannot run, so the family cannot be listed
                    Context._force(proc)
            return proc.poll() is not None
        except Exception:  # noqa: BLE001 - stopping must never raise; the caller counts what is left
            return False

    @staticmethod
    def _force(proc) -> None:
        """The stop that needs no process list: the whole group the child leads (POSIX: SIGKILL to its group; Windows:
        `taskkill /T /F`, both through `osproc.kill_group`), then the child itself."""
        from . import osproc
        for step in (lambda: osproc.kill_group(proc.pid, True), proc.kill):
            try:
                step()
            except Exception:  # noqa: BLE001 - the process may have just ended; the caller looks at `poll()`
                pass
        try:
            proc.wait(timeout=2)
        except Exception:  # noqa: BLE001
            pass


# ---- the checks: each returns (status, detail, fix) ----------------------------------------------------------------

def check_python(ctx):
    found = sys.version_info
    text = f"{found[0]}.{found[1]}.{found[2]}"
    if tuple(found[:2]) >= MIN_PYTHON:
        return OK, f"Python {text}", None
    need = ".".join(str(part) for part in MIN_PYTHON)
    return FAIL, f"Python {text} is too old", f"install Python {need} or newer and run the toolkit with it"


def data_store_path(ctx) -> Path:
    """The store the toolkit reads: `--db`, else what `handoff.default_db()` says (it reads the process's environment)."""
    if ctx.db is not None:
        return ctx.db
    from . import handoff
    return handoff.default_db()


def _in_use(path) -> bool:
    """A `-wal`, `-shm` or `-journal` file beside the store: someone has it open (or crashed with it open)."""
    return any(Path(str(path) + side).exists() for side in ("-wal", "-shm", "-journal"))


def store_uri(path, immutable=None) -> str:
    """The SQLite URI to open `path` without writing or locking anything. A store that is closed (no `-wal`, `-shm` or
    `-journal` beside it) is opened `immutable=1`, so SQLite does not create the side files a read-only open of a WAL
    store would; one in use (any of them present) is opened `mode=ro`, whose files are already there. `immutable` forces
    one or the other. A network path (`file://server/share/..`) gets four slashes: SQLite refuses any authority but
    empty or `localhost`, and `file:////server/share/..` is the path `//server/share/..`."""
    if immutable is None:
        immutable = not _in_use(path)
    uri = path.as_uri()
    if uri.startswith("file://") and not uri.startswith("file:///"):
        uri = "file:////" + uri[len("file://"):]
    return uri + ("?immutable=1" if immutable else "?mode=ro")


def _columns_of(conn, table: str) -> set:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}  # `table` is from SCHEMA, never input


def check_data(ctx):
    path = data_store_path(ctx)
    shown = _tilde(path)
    if not path.is_file():
        return WARN, f"no OpenCode data store at {shown}", "run OpenCode once so it creates its store, or point at it with --db FILE"
    real, immutable = path.resolve(), None  # None: store_uri decides by looking for the side files
    for _ in range(2):
        uri = store_uri(real, immutable)
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=SQL_TIMEOUT)  # never a write lock, no side file
        except sqlite3.Error:
            return FAIL, f"the store at {shown} cannot be opened read-only", "check the file's permissions, or point at it with --db FILE"
        try:
            try:
                conn.execute("PRAGMA query_only = ON")
                json_ok = conn.execute(JSON_PROBE).fetchone()[0] == 1
                found = {table: _columns_of(conn, table) for table in SCHEMA}
            except sqlite3.OperationalError as exc:
                if "no such function" in str(exc).lower():
                    return FAIL, "this Python's SQLite has no JSON functions", "use a Python build with SQLite 3.38 or newer"
                if "locked" in str(exc).lower() or "busy" in str(exc).lower():
                    return WARN, f"the store at {shown} is busy right now", "run doctor again in a moment"
                return FAIL, f"the store at {shown} cannot be read", "check the file is OpenCode's database and not damaged"
            except sqlite3.DatabaseError:
                return FAIL, f"{shown} is not a readable SQLite database", "check --db, or move the damaged file aside and run OpenCode once"
        finally:
            conn.close()
        if "immutable=1" in uri and _in_use(real):
            immutable = False  # a writer came after the side files were looked at: what was read may be stale, read again as it is now
            continue
        break
    if not json_ok:
        return FAIL, "this Python's SQLite has no JSON functions", "use a Python build with SQLite 3.38 or newer"
    missing, absent_optional = [], []
    for table, rules in SCHEMA.items():
        have = found[table]
        if not have:
            (absent_optional if rules["optional"] else missing).append(table)
            continue
        missing += [f"{table}.{column}" for column in rules["columns"] if column not in have]
    if missing:
        return FAIL, f"the store lacks {_names(missing, 5)}", "update OpenCode (or the toolkit); this toolkit reads those"
    absent = [f"{table}.{column}" for table, rules in SCHEMA.items() for column in rules["optional_columns"]
              if found[table] and column not in found[table]]
    note = ""
    if absent_optional or absent:
        note = f"; older store, without {_names(absent_optional + absent, 3)}"
    return OK, f"{shown}: read-only, every table and column is there{note}", None


def _plugin_status(ctx):
    if ctx.plugin_status is not None:
        return ctx.plugin_status
    from . import installer
    return getattr(installer, "plugin_status", None)


def check_plugins(ctx):
    try:
        status = _plugin_status(ctx)
    except ImportError:
        status = None
    if status is None:
        return SKIPPED, "this toolkit version cannot tell yet (installer.plugin_status is missing)", "update the toolkit"
    rows = status(ctx.config_dir)
    if not isinstance(rows, (list, tuple)):
        return FAIL, "the plugin check gave an answer it should not", "update the toolkit"
    plugins = [row for row in rows if isinstance(row, dict) and isinstance(row.get("plugin"), str)]
    if not plugins:
        return WARN, "no plugin was found to check", "see config/PLUGINS.md"
    name = lambda row: _clean(row["plugin"], 40)  # noqa: E731
    registered = [row for row in plugins if row.get("registered") is True]
    loose = [row for row in plugins if row.get("registered") is not True]
    problems = [f"{name(row)} has a problem" for row in plugins  # the plugin's own text may quote a file: not echoed
                if isinstance(row.get("problem"), str) and row["problem"]]
    if not loose and not problems:
        return OK, f"all {len(plugins)} registered", None
    detail = f"{len(registered)} of {len(plugins)} registered"
    if loose:
        detail += "; not registered: " + _names([name(row) for row in loose], 6)
    if problems:
        detail += "; " + _names(problems, 3)
    return WARN, detail, "register them as config/PLUGINS.md says, then restart OpenCode"


def _unmerged_names(config_dir: Path) -> list:
    """Relative names of the `.toolkit-new` files the installer may have left: beside the files it writes, which are
    `AGENTS.md` and the preset file at the top, and what is below `commands`, `skills` and `oh-my-opencode-slim`.
    The installer's own walk, which never follows a link; `backups` and the rest of the folder are not looked at."""
    from . import installer, osfs
    found = []
    try:
        with os.scandir(config_dir) as listing:
            top = [Path(entry.path) for entry in listing]
    except OSError:
        top = []
    for path in top:
        try:
            plain = stat.S_ISREG(osfs.lstat(path).st_mode)
        except OSError:
            continue
        if plain and path.name.endswith(installer.NEW_SUFFIX):
            found.append(path)
    for tree in ("commands", "skills", "oh-my-opencode-slim"):
        folder = config_dir / tree
        if folder.is_dir() and not installer.is_link(folder):
            found += [path for path in installer._walk(folder, links=False) if path.name.endswith(installer.NEW_SUFFIX)
                      and not installer.SKIP_NAMES.intersection(path.relative_to(config_dir).parts)]
    return sorted({path.relative_to(config_dir).as_posix() for path in found})


def _no_config(ctx):
    return SKIPPED, f"no config folder at {_tilde(ctx.config_dir)}", "run the installer (sh install.sh, or install.cmd on Windows)"


def check_unmerged(ctx):
    from . import installer
    if not ctx.config_dir.is_dir():
        return _no_config(ctx)
    names = _unmerged_names(ctx.config_dir)
    if not names:
        return OK, "no half-merged update", None
    return (WARN, f"{len(names)} {installer.NEW_SUFFIX} file(s): {_names(names, 3)}",
            f"compare each with the file beside it, keep what you want, then delete the {installer.NEW_SUFFIX} file")


def check_links(ctx):
    from . import installer
    if not ctx.config_dir.is_dir():
        return _no_config(ctx)
    root = ctx.config_dir.resolve()  # the folder itself, and what is above it, may be a link: the installer allows it
    bad = []
    for name in ("commands", "skills", "oh-my-opencode-slim", "backups", "AGENTS.md", installer.PRESET_FILE, installer.MANIFEST):
        if installer.is_link(root / name):
            bad.append(name)
    for tree in ("commands", "skills", "oh-my-opencode-slim"):
        folder = root / tree
        if folder.is_dir() and not installer.is_link(folder):
            bad += [path.relative_to(root).as_posix() for path in installer._walk(folder, links=True) if installer.is_link(path)]
    if not bad:
        return OK, "no link in the folders the installer writes to", None
    return (FAIL, f"{len(bad)} link(s) where the installer refuses to write: {_names(sorted(bad), 3)}",
            "replace each link with a real folder or file (a symlink, or on Windows a junction, is refused)")


def check_personal(ctx):
    from . import paths
    folder, source, why = paths.personal_folder(ctx.env, ctx.home)
    if folder is not None:
        return OK, f"{_tilde(folder)} ({'named by ' + paths.ENV if source == 'env' else 'the default folder'})", None
    return (WARN, "no personal folder yet: your edits would go into the toolkit's own checkout",
            "run: python3 -m agentgraph.paths init")


def well_formed_model(model) -> bool:
    """True for `provider/model` of letters, digits and `. _ : -`, one slash, of bounded length: what a model id looks
    like. Anything else in a preset's `model` field could be a pasted key or a path, and is never shown."""
    return isinstance(model, str) and MODEL_SHAPE.fullmatch(model) is not None


def preset_models(config_dir) -> list:
    """`[(agent, model)]` of the preset OpenCode will use, in the preset's order, one pair per distinct well-formed
    `provider/model` (no variant; the first agent that uses it) and one with model None per agent whose model is not
    well formed. `agent` is the agent's name when that is well formed, else `agent #N` (N counts from 1 in the preset).
    [] when the preset file cannot be read. The same reading as `noderun.agent_model`."""
    from . import fallback, installer, sources
    path = Path(config_dir) / installer.PRESET_FILE
    try:
        config = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    presets = config.get("presets") if isinstance(config, dict) else None
    if not isinstance(presets, dict):
        return []
    name = config.get("preset")
    try:
        from . import setups
        effective = setups.show_preset(config=path).get("effective")
        if isinstance(effective, str) and isinstance(presets.get(effective), dict):
            name = effective
    except Exception:  # noqa: BLE001 - an unreadable override: the file's own default
        pass
    preset = presets.get(name)
    found, seen = [], set()
    for number, (agent, spec) in enumerate(preset.items() if isinstance(preset, dict) else (), 1):
        parsed = sources._model_spec(spec)
        if not parsed:
            continue
        label = agent if isinstance(agent, str) and AGENT_SHAPE.fullmatch(agent) else f"agent #{number}"
        model = fallback.split(parsed[0])[0]
        if not well_formed_model(model):
            found.append((label, None))
        elif model not in seen:
            seen.add(model)
            found.append((label, model))
    return found


def default_starter(ctx):
    """A starter `start(model, timeout) -> {"code", "answered", "error", "stderr"}` that asks one model one tiny question
    the way the side chat does: `sidechat.command` (standalone route, the tool-less `side-chat` agent, an archived
    session) run by `sidechat._run`. Raises LookupError(reason) when it cannot be done safely."""
    from . import sidechat
    exe = ctx.executable or sidechat.binary()
    if not os.path.isfile(exe):
        raise LookupError("the OpenCode command line was not found")
    if sidechat.agent_installed(agents_dir=ctx.config_dir / "agents") is None:
        raise LookupError("the side-chat agent (every tool denied) is not installed")
    cwd = ctx.config_dir if ctx.config_dir.is_dir() else Path.cwd()

    def start(model, timeout):
        cmd = sidechat.command(model=model, side=None, title="agentgraph doctor", tree=set(), executable=exe, route="standalone")
        code, events, first = sidechat._run(cmd, PING_MESSAGE, cwd, timeout, on_proc=ctx.track)  # so Ctrl-C can stop it
        return {"code": code, "answered": bool("".join(events["text"]).strip()), "error": events["error"], "stderr": first}
    return start


_STARTER_FIXES = {
    "the OpenCode command line was not found": "set OPENCODE_CLI to its full path",
    "the side-chat agent (every tool denied) is not installed": "run: python3 -m agentgraph.sidechat install (the ping asks through that agent)",
}


def check_models(ctx):
    if not ctx.ping:
        return SKIPPED, "not asked: no request was made", "run again with: python3 -m agentgraph.doctor --ping (it asks each model of the active preset once)"
    from . import fallback
    models = preset_models(ctx.config_dir)
    if not models:
        return SKIPPED, "no preset with models was found in the config folder", "run the installer first"
    try:
        start = ctx.starter or default_starter(ctx)
    except LookupError as why:
        text = str(why)
        return WARN, f"{text}, so no model was asked", _STARTER_FIXES.get(text, "run: python3 -m agentgraph.sidechat status")
    began = time.monotonic()
    answered, failed, not_asked = [], [], []
    for agent, model in models:
        if ctx.closing:  # interrupted, or the guard gave up on this check: ask nobody else
            break
        if model is None:  # never shown, never asked
            failed.append((f"agent {agent}" if not agent.startswith("agent #") else agent, f"has {NOT_WELL_FORMED}", None))
            continue
        left = ctx.ping_total - (time.monotonic() - began)
        if left < 1:
            not_asked.append(model)
            continue
        wait = min(ctx.ping_timeout, left)
        ctx.note(f"doctor: asking {model} (up to {int(wait)} s)")
        try:
            result = start(model, wait)
        except Exception:  # noqa: BLE001 - one model that cannot be started does not stop the others
            failed.append((model, "could not be started", None))
            continue
        code = result.get("code") if isinstance(result, dict) else 1
        if code is None:
            failed.append((model, f"gave no answer in {int(wait)} s", None))
        elif code == 0 and result.get("answered") and not result.get("error"):
            answered.append(model)
        else:
            text = f"{result.get('error') or ''} {result.get('stderr') or ''}" if isinstance(result, dict) else ""
            retry, reason = fallback.is_model_failure(text, code)
            if retry:
                skip = [fallback.provider_of(model)] if reason in fallback.PROVIDER_REASONS else []
                other = fallback.fallbacks_for(model, exclude=skip)
                failed.append((model, f"is not reachable ({reason})", other[0] if other else None))
            else:
                shown = f" (exit {code})" if isinstance(code, int) and not isinstance(code, bool) else ""
                failed.append((model, f"failed with another error{shown}", None))
    parts = [f"{len(answered)} of {len(models)} answered"]
    for model, why, other in failed[:3]:
        parts.append(f"{model} {why}" + (f", same-tier replacement {other}" if other else ""))
    if len(failed) > 3:
        parts.append(f"{len(failed) - 3} more failed")
    if not_asked:
        parts.append(f"{len(not_asked)} not asked (total limit {int(ctx.ping_total)} s)")
    if failed:
        return FAIL, "; ".join(parts), ("change those agents' models (python3 -m agentgraph.setups model fallback MODEL names a "
                                         "same-tier one), then run python3 -m agentgraph.doctor --ping again")
    if not_asked:
        return WARN, "; ".join(parts), "run again with a larger --ping-total"
    return OK, "; ".join(parts), None


CHECKS = (
    ("python", check_python),
    ("opencode-data", check_data),
    ("plugins", check_plugins),
    ("unmerged-updates", check_unmerged),
    ("links", check_links),
    ("personal-folder", check_personal),
    ("models", check_models),
)


def guarded(name: str, function, ctx, limit: float = CHECK_LIMIT) -> Check:
    """Run one check in its own thread with a time limit. An exception, a hang or an odd answer is that check's `fail`
    with a fixed phrase (never the exception's text, which could hold a path or file content)."""
    box = {}

    def work():
        try:
            box["result"] = function(ctx)
        except Exception:  # noqa: BLE001 - the whole point: one broken check never ends the run
            box["crashed"] = True

    thread = threading.Thread(target=work, name=f"doctor-{name}", daemon=True)
    thread.start()
    thread.join(limit)
    if thread.is_alive():
        if name == "models":  # the check is stuck on a model: never leave that process running
            ctx.stop_children()
        return Check(name, FAIL, HUNG, HUNG_FIX)
    result = box.get("result")
    if not (isinstance(result, tuple) and len(result) == 3 and result[0] in STATUSES):
        return Check(name, FAIL, CRASHED, CRASHED_FIX)
    return Check(name, *result)


def run_checks(ctx, checks=CHECKS) -> list:
    found = []
    for name, function in checks:
        limit = CHECK_LIMIT + (ctx.ping_total if name == "models" and ctx.ping else 0)
        found.append(guarded(name, function, ctx, limit))
    return found


def counts(found) -> dict:
    return {status: sum(1 for check in found if check.status == status) for status in STATUSES}


def document(found) -> dict:
    tally = counts(found)
    return {"version": JSON_VERSION, "ok": tally[FAIL] == 0, "counts": tally, "checks": [check.as_dict() for check in found]}


def table(found) -> str:
    width = max([len(check.name) for check in found] + [1])
    lines = []
    for check in found:
        line = f"{LABELS[check.status]:<5} {check.name:<{width}}  {check.detail}"
        lines.append(line + (f" -> {check.fix}" if check.fix else ""))
    tally = counts(found)
    lines.append(f"{tally[OK]} ok, {tally[WARN]} warn, {tally[FAIL]} fail, {tally[SKIPPED]} skipped")
    return "\n".join(lines)


def _seconds(text: str) -> float:
    try:
        value = float(text)
    except ValueError:
        raise argparse.ArgumentTypeError("must be a number of seconds") from None
    if not 0 < value <= 3600:
        raise argparse.ArgumentTypeError("must be more than 0 and at most 3600")
    return value


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python3 -m agentgraph.doctor", description="Check that the setup can work; read-only.")
    parser.add_argument("--json", action="store_true", help="print one JSON document instead of the table")
    parser.add_argument("--ping", action="store_true",
                        help="ask each distinct model of the active preset one tiny question (a real request, a few tokens)")
    parser.add_argument("--config-dir", metavar="DIR", help="the OpenCode config folder (default: $OPENCODE_CONFIG_DIR, else ~/.config/opencode)")
    parser.add_argument("--db", metavar="FILE", help="the OpenCode data store (default: where the toolkit reads it)")
    parser.add_argument("--ping-timeout", type=_seconds, default=PING_TIMEOUT, metavar="SECONDS",
                        help=f"seconds one model has to answer (default {int(PING_TIMEOUT)})")
    parser.add_argument("--ping-total", type=_seconds, default=PING_TOTAL, metavar="SECONDS",
                        help=f"seconds for all models together (default {int(PING_TOTAL)})")
    return parser


class _FirstInterrupt:
    """While this is installed (main thread only), the first Ctrl-C raises KeyboardInterrupt and every later one is ignored,
    so stopping the model processes (a polite stop, a wait, then the forceful one) is never cut short by a second Ctrl-C.
    Windows: the same handler takes Ctrl-C and Ctrl-Break (`SIGBREAK`); the stop there is `taskkill /T` then `/T /F`."""

    def __init__(self):
        self.count, self.saved = 0, []
        if threading.current_thread() is not threading.main_thread():
            return
        for name in ("SIGINT", "SIGBREAK"):
            number = getattr(signal, name, None)
            if number is None:
                continue
            try:
                self.saved.append((number, signal.signal(number, self._handle)))
            except (ValueError, OSError):
                pass

    def _handle(self, number, frame):
        self.count += 1
        if self.count == 1:
            raise KeyboardInterrupt

    def finish(self) -> None:
        """No interrupt raises from here on (the run is over or already being stopped)."""
        self.count = max(self.count, 1)

    def restore(self) -> None:
        for number, old in self.saved:
            try:
                signal.signal(number, old if old is not None else signal.SIG_DFL)
            except (ValueError, OSError):
                pass


def main(argv=None, *, env=None, home=None, starter=None, plugin_status=None, executable=None) -> int:
    """Run the checks, print the table (or the JSON document). 0: nothing failed, 1: a check failed, 2: bad usage.
    The keyword arguments replace the environment, the home folder, the model starter, `installer.plugin_status` and
    the OpenCode executable (tests use them)."""
    try:
        args = _parser().parse_args(list(sys.argv[1:] if argv is None else argv))
    except SystemExit as stop:
        return stop.code if isinstance(stop.code, int) else 2
    environment = os.environ if env is None else env
    if args.config_dir:
        config_dir = Path(args.config_dir)
    else:
        from . import installcli
        config_dir = installcli.target_folder(environment, home)
    ctx = Context(config_dir, db=args.db, env=environment, home=home, ping=args.ping, ping_timeout=args.ping_timeout,
                  ping_total=args.ping_total, starter=starter, plugin_status=plugin_status, executable=executable)
    guard = _FirstInterrupt()
    try:
        try:
            found = run_checks(ctx, CHECKS)
        except KeyboardInterrupt:  # Ctrl-C: stop what was started, print nothing on stdout, say so once on stderr
            guard.finish()  # no further Ctrl-C can cut the stop short
            left = ctx.stop_children()
            print("doctor: interrupted; " + ("nothing was left running" if not left else f"{left} model process(es) could not be stopped"),
                  file=sys.stderr)
            return 130
        finally:
            guard.finish()
            ctx.stop_children()
    finally:
        guard.restore()
    text = json.dumps(document(found), indent=2) if args.json else table(found)
    print(text)
    return 1 if counts(found)[FAIL] else 0


if __name__ == "__main__":
    sys.exit(main())
