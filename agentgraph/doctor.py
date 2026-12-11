"""`agentgraph doctor`: a preflight check, run after installing, that says on one screen whether the setup can work.

    python3 -m agentgraph.doctor [--json] [--ping] [--config-dir DIR] [--db FILE]
                                 [--ping-timeout SECONDS] [--ping-total SECONDS]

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

Exit code: 0 when no check failed, 1 when any failed, 2 for bad usage.

Read-only and private. It writes no file. It never prints what a file holds (`opencode.json`, a settings file, a
session): only facts it derived (a plugin is registered or not, a table exists or not, a model answered or not). The
data store is opened read-only with a short timeout. Each check runs in a guard: an exception or a hang in one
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
import sqlite3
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
WALK_LIMIT = 20000         # directory entries looked at in the config folder
SKIP_DIRS = ("backups", "node_modules", ".git", "__pycache__")

# The OpenCode data store the toolkit reads (agentgraph/sources.py and every other module that queries it).
# "columns" are used by queries that do not guard for them: a missing one is a `fail`. "optional_columns" are ones the
# toolkit checks for itself (`PRAGMA table_info`) before using. "optional": the table may be absent (an older store);
# when it is there its columns must be. tests/test_doctor.py scans the SQL of every module against this table and fails
# when a query names a table or column that is not listed here, so the two cannot drift.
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

    def note(self, text: str) -> None:
        try:
            print(text, file=self.err, flush=True)
        except (OSError, ValueError):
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
    """The store the toolkit reads: `--db`, else `handoff.default_db()` (`$XDG_DATA_HOME/opencode/opencode.db` when
    that is set, else `sources.DB_PATH`)."""
    if ctx.db is not None:
        return ctx.db
    from . import handoff
    return handoff.default_db()


def _columns_of(conn, table: str) -> set:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}  # `table` is from SCHEMA, never input


def check_data(ctx):
    path = data_store_path(ctx)
    shown = _tilde(path)
    if not path.is_file():
        return WARN, f"no OpenCode data store at {shown}", "run OpenCode once so it creates its store, or point at it with --db FILE"
    try:
        conn = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=SQL_TIMEOUT)  # never a write lock
    except sqlite3.Error:
        return FAIL, f"the store at {shown} cannot be opened read-only", "check the file's permissions, or point at it with --db FILE"
    try:
        try:
            conn.execute("PRAGMA query_only = ON")
            json_ok = conn.execute("SELECT json_extract('{\"a\": 1}', '$.a')").fetchone()[0] == 1
            found = {table: _columns_of(conn, table) for table in SCHEMA}
        except sqlite3.OperationalError as exc:
            if "locked" in str(exc).lower() or "busy" in str(exc).lower():
                return WARN, f"the store at {shown} is busy right now", "run doctor again in a moment"
            return FAIL, f"the store at {shown} cannot be read", "check the file is OpenCode's database and not damaged"
        except sqlite3.DatabaseError:
            return FAIL, f"{shown} is not a readable SQLite database", "check --db, or move the damaged file aside and run OpenCode once"
    finally:
        conn.close()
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
    return OK, f"{shown} opens read-only, every table and column is there{note}", None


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
    problems = [f"{name(row)} ({_clean(row['problem'], 60)})" for row in plugins
                if isinstance(row.get("problem"), str) and row["problem"]]
    if not loose and not problems:
        return OK, f"all {len(plugins)} registered", None
    detail = f"{len(registered)} of {len(plugins)} registered"
    if loose:
        detail += "; not registered: " + _names([name(row) for row in loose], 6)
    if problems:
        detail += "; problems: " + _names(problems, 3)
    return WARN, detail, "register them as config/PLUGINS.md says, then restart OpenCode"


def _walk_names(root: Path, suffix: str):
    """(relative names of files ending in `suffix`, whether the walk was cut short). Never follows a link; bounded."""
    from . import osfs
    found, seen, pending, cut = [], 0, [root], False
    while pending:
        folder = pending.pop()
        try:
            with os.scandir(folder) as listing:
                entries = list(listing)
        except OSError:
            continue
        for entry in entries:
            seen += 1
            if seen > WALK_LIMIT:
                return sorted(found), True
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if osfs.is_link(info):
                continue
            if entry.is_dir(follow_symlinks=False):
                if entry.name not in SKIP_DIRS:
                    pending.append(Path(entry.path))
            elif entry.name.endswith(suffix):
                found.append(Path(entry.path).relative_to(root).as_posix())
    return sorted(found), cut


def _no_config(ctx):
    return SKIPPED, f"no config folder at {_tilde(ctx.config_dir)}", "run the installer (sh install.sh, or install.cmd on Windows)"


def check_unmerged(ctx):
    from . import installer
    if not ctx.config_dir.is_dir():
        return _no_config(ctx)
    names, cut = _walk_names(ctx.config_dir, installer.NEW_SUFFIX)
    if not names:
        return OK, "no half-merged update", None
    more = "at least " if cut else ""
    return (WARN, f"{more}{len(names)} {installer.NEW_SUFFIX} file(s): {_names(names, 3)}",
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


def preset_models(config_dir) -> list:
    """The distinct `provider/model` ids (no variant) of the preset OpenCode will use, in the preset's order; [] when
    the preset file cannot be read. The same reading as `noderun.agent_model`."""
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
    found = []
    for spec in (preset.values() if isinstance(preset, dict) else ()):
        parsed = sources._model_spec(spec)
        if parsed:
            model = fallback.split(parsed[0])[0]
            if model not in found:
                found.append(model)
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
        code, events, first = sidechat._run(cmd, PING_MESSAGE, cwd, timeout)
        return {"code": code, "answered": bool("".join(events["text"]).strip()), "error": events["error"], "stderr": first}
    return start


_STARTER_FIXES = {
    "the OpenCode command line was not found": "set OPENCODE_CLI to its full path",
    "the side-chat agent (every tool denied) is not installed": "run: agentgraph sidechat install (the ping asks through that agent)",
}


def check_models(ctx):
    if not ctx.ping:
        return SKIPPED, "not asked: no request was made", "run with --ping to ask each model of the active preset once"
    from . import agentfiles, fallback
    models = preset_models(ctx.config_dir)
    if not models:
        return SKIPPED, "no preset with models was found in the config folder", "run the installer first"
    try:
        start = ctx.starter or default_starter(ctx)
    except LookupError as why:
        text = str(why)
        return WARN, f"{text}, so no model was asked", _STARTER_FIXES.get(text, "see agentgraph sidechat status")
    began = time.monotonic()
    answered, failed, not_asked = [], [], []
    for model in models:
        left = ctx.ping_total - (time.monotonic() - began)
        if left < 1:
            not_asked.append(model)
            continue
        wait = min(ctx.ping_timeout, left)
        ctx.note(f"doctor: asking {model} (up to {int(wait)} s)")
        if not agentfiles.MODEL.fullmatch(model):
            failed.append((model, "is not written provider/model", None))
            continue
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
                failed.append((model, f"failed with another error (exit {code})", None))
    parts = [f"{len(answered)} of {len(models)} answered"]
    for model, why, other in failed[:3]:
        parts.append(f"{model} {why}" + (f", same-tier replacement {other}" if other else ""))
    if len(failed) > 3:
        parts.append(f"{len(failed) - 3} more failed")
    if not_asked:
        parts.append(f"{len(not_asked)} not asked (total limit {int(ctx.ping_total)} s)")
    if failed:
        return FAIL, "; ".join(parts), "change those agents' models (agentgraph model fallback MODEL names a same-tier one), then run --ping again"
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
    parser = argparse.ArgumentParser(prog="agentgraph doctor", description="Check that the setup can work; read-only.")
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
    try:
        found = run_checks(ctx, CHECKS)
    except KeyboardInterrupt:
        print("doctor: interrupted", file=sys.stderr)
        return 1
    text = json.dumps(document(found), indent=2) if args.json else table(found)
    print(text)
    return 1 if counts(found)[FAIL] else 0


if __name__ == "__main__":
    sys.exit(main())
