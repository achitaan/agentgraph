"""A spend limit for the project, and the figures the view reads it against.

`agentgraph spend limit AMOUNT [--warn AMOUNT]` keeps one limit in dollars for the project, `spend limit --off` takes it
away, `spend show [--json]` says what is kept and what the tree has cost.

**The file.** `<project>/.opencode/spend.json`: `{"version": 1, "limit": 50.0, "warn": 45.0}`, nothing else. It is the
project's own (the folder `.opencode/` the task graphs also live in); no setting of OpenCode or the plugin is changed and
no limit is enforced: the view only reads the spend against it. A write is staged beside the file and renamed, under an
`flock` on `spend.lock` next to it; a symlink where a file or folder should be is refused.

**The numbers.** An amount is a positive number of dollars, at most 1,000,000, kept to the cent. `warn` is below `limit`
(strictly) and defaults to 90% of it; changing the limit without `--warn` sets `warn` to 90% again. A refusal is one line
(`SpendError`) and nothing is written.

**The snapshot's `spend`** (`annotate`): `{"limit": number|null, "warn": number|null, "rate": number|null, "chat": number,
"workers": number}`. `chat` is what the root session has cost, `workers` what every other session of the tree has cost
(the two add up to `totals.cost`). `rate` is dollars an hour over the last 30 minutes: the cost of the tree's assistant
messages created in that time (`session_message.time_created`, `data.cost`) times two; `null` when the database has no
such table or column. It is one indexed read of the messages of the last half hour; nothing else is read. Never raises.

**The cost signals** (`signals`, added by `annotate` beside `spend`; WEB_API.md has the shapes): `cache` (the main chat's
last turn end, `cache_seconds`, its context and what reading that context uncached would cost; absolute figures, never
a countdown), `rollover` (the context at which the main chat is asked to roll over, read the way the rollover plugin
reads its settings), `store_found` (whether OpenCode's database exists) and `cost_check` (the summary of `agentgraph
cost --check`, computed at most once a minute per database, the first time at once and then in the background; its
`checked` is when the shown result was found, kept by a later check that finds the same; absent when the last one
failed).
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import sys
import threading
import time

try:  # `python agentgraph/spend.py` runs it as a script, outside the package
    from . import osfs
except ImportError:
    from agentgraph import osfs

FILE = "spend.json"
LOCK = "spend.lock"
LIMIT_MAX = 1_000_000.0
WARN_SHARE = 0.9
RATE_WINDOW = 1800.0  # seconds
READ_LIMIT = 4096
_NUMBER = re.compile(r"-?\d{1,12}(?:\.\d{1,6})?")


class SpendError(Exception):
    """A refused request; the message says why and nothing was changed."""


def folder(project=None) -> Path:
    return Path(project if project is not None else Path.cwd()) / ".opencode"


def path(project=None) -> Path:
    return folder(project) / FILE


def amount(value, what: str = "the limit") -> float:
    """`value` (a number or the text of one) as a positive amount of dollars kept to the cent, or a refusal."""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        raise SpendError(f"{what} must be a number of dollars")
    if isinstance(value, str):
        text = value.strip().lstrip("$").strip()
        value = float(text) if _NUMBER.fullmatch(text) else math.nan
    if isinstance(value, int):  # a huge integer does not fit a float: compare it as it is
        value = max(-1, min(int(LIMIT_MAX) + 1, value))
    value = float(value)
    if not math.isfinite(value):
        raise SpendError(f"{what} must be a number of dollars")
    if value <= 0:
        raise SpendError(f"{what} must be more than $0")
    if value > LIMIT_MAX:
        raise SpendError(f"{what} must be at most ${LIMIT_MAX:,.0f}")
    cents = round(value, 2)
    if cents <= 0:
        raise SpendError(f"{what} must be at least $0.01")
    return cents


def _is_dir(target: Path) -> bool:
    info = os.lstat(target)
    return stat.S_ISDIR(info.st_mode) and not osfs.is_link(info)  # a junction is a directory to S_ISDIR


def _plain_dir(target: Path, *, create: bool = False) -> bool:
    try:
        return _is_dir(target)
    except FileNotFoundError:
        if not create:
            return False
        try:
            os.makedirs(target, 0o700, exist_ok=True)
        except OSError:
            return False
        return _is_dir(target)
    except OSError:
        return False


def _read(project=None):
    """(limit, warn) kept for the project: (None, None) when there is no file. A file that is not ours (unreadable,
    not JSON, a figure that does not fit) raises SpendError without saying what it holds."""
    target = path(project)
    try:
        fd = osfs.open(target, os.O_RDONLY | osfs.O_NOFOLLOW | osfs.O_NONBLOCK)
    except FileNotFoundError:
        return None, None
    except OSError as exc:
        raise SpendError(f"{target} cannot be read ({exc.strerror or 'refused'})") from None
    try:
        info = osfs.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > READ_LIMIT:
            raise SpendError(f"{target} is not a plain spend file")
        raw = os.read(fd, READ_LIMIT + 1)
    finally:
        osfs.close(fd)
    try:
        data = json.loads(raw.decode("utf-8"))
        limit = amount(data["limit"])
        warn = amount(data["warn"], "warn")
        if not isinstance(data, dict) or data.get("version") != 1 or warn >= limit:
            raise ValueError
    except (ValueError, KeyError, TypeError, SpendError, UnicodeDecodeError):
        raise SpendError(f"{target} is not a spend file this version wrote; set the limit again or remove it") from None
    return limit, warn


@contextmanager
def _locked(project=None):
    where = folder(project)
    if not _plain_dir(where, create=True):
        raise SpendError(f"{where} is not a plain folder")
    fd = osfs.open(where / LOCK, os.O_RDWR | os.O_CREAT | osfs.O_NOFOLLOW, 0o600)
    try:
        osfs.lock(fd)
        yield
    finally:
        osfs.close(fd)


def _stage(project, limit: float, warn: float) -> None:
    target = path(project)
    temporary = target.parent / f".{FILE}.{secrets.token_hex(6)}.tmp"
    fd = osfs.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | osfs.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps({"version": 1, "limit": limit, "warn": warn}, indent=1) + "\n")
            stream.flush()
            osfs.fsync(stream.fileno())
        osfs.replace(temporary, target)
    except BaseException:
        try:
            osfs.unlink(temporary)
        except OSError:
            pass
        raise


def _previous(project):
    try:
        limit, warn = _read(project)
    except SpendError:
        return None, None  # a file that is not ours is replaced; there is nothing to put back
    return limit, warn


def show(project=None) -> dict:
    """`{"limit", "warn"}` kept for the project (both None for none). Raises SpendError for a file that is not ours."""
    limit, warn = _read(project)
    return {"limit": limit, "warn": warn}


def set_limit(limit, warn=None, *, project=None) -> dict:
    """Keep `limit` (and `warn`, default 90% of it) for the project. Answers `{"limit", "warn", "previous": {"limit",
    "warn"}, "changed", "message"}`; `previous` is what to ask for again to undo it (limit None: `remove`)."""
    limit = amount(limit)
    warn = round(limit * WARN_SHARE, 2) if warn is None else amount(warn, "warn")
    if warn >= limit:
        raise SpendError("warn must be below the limit")
    with _locked(project):
        before = _previous(project)
        if before == (limit, warn):
            return {"limit": limit, "warn": warn, "previous": {"limit": before[0], "warn": before[1]},
                    "changed": False, "message": f"The limit is already ${limit:,.2f} (warning from ${warn:,.2f})."}
        _stage(project, limit, warn)
    return {"limit": limit, "warn": warn, "previous": {"limit": before[0], "warn": before[1]}, "changed": True,
            "message": f"The limit is ${limit:,.2f}, with a warning from ${warn:,.2f}. Nothing is stopped at it; the view reads the spend against it."}


def remove(*, project=None) -> dict:
    """Take the limit away. Answers `{"limit": None, "warn": None, "previous", "changed", "message"}`."""
    with _locked(project):
        before = _previous(project)
        try:
            osfs.unlink(path(project))
        except FileNotFoundError:
            pass
    changed = before[0] is not None
    return {"limit": None, "warn": None, "previous": {"limit": before[0], "warn": before[1]}, "changed": changed,
            "message": "The limit is removed." if changed else "There was no limit."}


# --- the figures ------------------------------------------------------------------------------------------------

_RECENT = "SELECT session_id, SUM(json_extract(data, '$.cost')) FROM session_message{hint} " \
          "WHERE time_created >= ? AND type = 'assistant' AND json_valid(data) GROUP BY session_id"


def split(root, sessions) -> tuple[float, float]:
    """(chat, workers): what the root session has cost, and what every other session of the tree has."""
    chat = float(getattr(root, "cost", 0) or 0)
    return chat, sum(float(getattr(item, "cost", 0) or 0) for item in sessions if item is not root)


def rate(db_path, ids, now: float | None = None):
    """Dollars an hour over the last half hour for the sessions `ids`, or None when the database cannot say."""
    since = int(((time.time() if now is None else now) - RATE_WINDOW) * 1000)
    try:
        conn = sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=ro", uri=True, timeout=1.0)
    except (sqlite3.Error, OSError):
        return None
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(session_message)")}
        if not {"session_id", "type", "time_created", "data"} <= columns:
            return None
        try:  # the index on the time makes it a read of the last half hour only
            rows = conn.execute(_RECENT.format(hint=" INDEXED BY session_message_time_created_idx"), (since,)).fetchall()
        except sqlite3.OperationalError:
            rows = conn.execute(_RECENT.format(hint=""), (since,)).fetchall()
    except sqlite3.Error:
        return None
    finally:
        conn.close()
    wanted = set(ids)
    spent = sum(float(cost) for session, cost in rows if session in wanted and isinstance(cost, (int, float)))
    value = spent * 3600.0 / RATE_WINDOW
    return round(value, 4) if math.isfinite(value) else None


def figures(project, root, sessions, db_path, now: float | None = None) -> dict:
    """The snapshot's `spend` object (see the module doc)."""
    try:
        limit, warn = _read(project)
    except SpendError:
        limit = warn = None
    chat, workers = split(root, sessions)
    ids = [item.id for item in [root, *sessions] if item is not None and getattr(item, "id", None)]
    return {"limit": limit, "warn": warn, "rate": rate(db_path, ids, now) if db_path is not None and ids else None,
            "chat": round(chat, 6), "workers": round(workers, 6)}


# --- the cost signals: cache warmth, the rollover threshold, the cost check, whether the store exists ---------------

ROLLOVER_DEFAULTS = {"ask_at": 150_000, "hard_at": 600_000, "chat_ask_at": None, "cache_seconds": 300}
_ROLLOVER_RANGES = {"ask_at": (20_000, 5e6), "hard_at": (20_000, 5e6), "cache_seconds": (0, 86_400)}
_ROLLOVER_FAMILIES = ("opus", "sonnet", "other")
ROLLOVER_FOLDER = "agentgraph-rollover"  # installer.FOLDER_PLUGINS: the plugin's folder under <config>/plugins/
SHARED_FILE = "agentgraph-plugins.json"
SHARED_LIMIT = 256 * 1024
COLD_FROM = 100_000  # tokens: a cold cache is worth a word from this much context on (the page's rule; documented here)
CHECK_EVERY = 60.0   # seconds: the cost check is computed at most this often per database


def config_folder() -> Path | None:
    """OpenCode's config folder by the plugins' rule: `$OPENCODE_CONFIG_DIR` when it is absolute, else
    `<home>/.config/opencode`; None without an absolute home."""
    given = os.environ.get("OPENCODE_CONFIG_DIR", "")
    if given and os.path.isabs(given):
        return Path(given)
    try:
        home = Path.home()
    except (RuntimeError, KeyError, OSError):
        return None
    return home / ".config" / "opencode" if home.is_absolute() else None


def _json_object(target: Path):
    """The JSON object a small plain file holds (a BOM is dropped), or None: missing, not a file, over 256 KB,
    unreadable, not JSON or not an object. Never raises, never says what the file holds."""
    try:
        info = target.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > SHARED_LIMIT:
            return None
        with target.open("rb") as stream:
            raw = stream.read(SHARED_LIMIT + 1)
        if len(raw) > SHARED_LIMIT:
            return None
        data = json.loads(raw.decode("utf-8").lstrip("\ufeff"))
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _rollover_keys(raw) -> dict:
    """The valid keys of a rollover settings object that the view reads (the plugin's own checks for them)."""
    out = {}
    if not isinstance(raw, dict):
        return out
    for key, (low, high) in _ROLLOVER_RANGES.items():
        value = raw.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and low <= value <= high:
            out[key] = value
    value = raw.get("chat_ask_at", ...)
    if value is None or (isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
                         and 20_000 <= value <= 5e6):
        out["chat_ask_at"] = value
    return out


def rollover_settings(family: str | None = None, folder: Path | None = None) -> dict:
    """The rollover settings the plugin works with, read the way it reads them (read-only): per key the plugin's own
    `<config>/plugins/agentgraph-rollover/rollover.json`, then the `rollover` section of `<config>/agentgraph-plugins.json`,
    then the defaults; `ask_at < hard_at` must hold (else both defaults); a model family's overrides (`families.<name>`)
    apply when they keep that order. Answers {ask_at, hard_at, chat_ask_at, cache_seconds, threshold, source}: `threshold`
    is where the main chat is asked to roll over (`chat_ask_at` when it is below `hard_at`, else `ask_at`) and `source`
    the layer it came from ("rollover.json", "shared" or "default"). Also `chat_agents` (the agents whose root chat is
    covered: a list of names, from the same layers, never per family; default none) and `enabled`. Never raises."""
    folder = config_folder() if folder is None else Path(folder)
    own = _json_object(folder / "plugins" / ROLLOVER_FOLDER / "rollover.json") if folder is not None else None
    shared_doc = _json_object(folder / SHARED_FILE) if folder is not None else None
    shared = shared_doc.get("rollover") if isinstance(shared_doc, dict) else None
    own, shared = (own if isinstance(own, dict) else {}), (shared if isinstance(shared, dict) else {})
    cfg, where = dict(ROLLOVER_DEFAULTS), dict.fromkeys(ROLLOVER_DEFAULTS, "default")
    for layer, name in ((shared, "shared"), (own, "rollover.json")):
        for key, value in _rollover_keys(layer).items():
            cfg[key], where[key] = value, name
    if not cfg["ask_at"] < cfg["hard_at"]:
        for key in ("ask_at", "hard_at"):
            cfg[key], where[key] = ROLLOVER_DEFAULTS[key], "default"
    if family in _ROLLOVER_FAMILIES:
        effective, sources = dict(cfg), dict(where)
        for layer, name in ((shared, "shared"), (own, "rollover.json")):
            families = layer.get("families")
            for key, value in _rollover_keys(families.get(family) if isinstance(families, dict) else None).items():
                effective[key], sources[key] = value, name
        if effective["ask_at"] < effective["hard_at"]:
            cfg, where = effective, sources
    chat = cfg["chat_ask_at"]
    key = "chat_ask_at" if isinstance(chat, (int, float)) and chat < cfg["hard_at"] else "ask_at"
    listed, enabled = [], True
    for layer in (shared, own):  # the plugin's own file wins, as for every other key
        value = layer.get("chat_agents")
        if isinstance(value, list) and all(isinstance(name, str) for name in value):
            listed = list(value)
        if isinstance(layer.get("enabled"), bool):
            enabled = layer["enabled"]
    return {**cfg, "threshold": int(cfg[key]), "source": where[key], "chat_agents": listed, "enabled": enabled}


def chat_covered(root, settings: dict) -> bool:
    """Whether the rollover covers the main chat: the plugin is on and the root chat's agent is in `chat_agents` (by
    name, case-insensitively, as the plugin matches it). Off by default: root chats are left alone."""
    agent = getattr(root, "agent", None) if root is not None else None
    if not isinstance(agent, str) or not agent or settings.get("enabled") is False:
        return False
    return any(isinstance(name, str) and name.lower() == agent.lower() for name in settings.get("chat_agents") or ())


def _family(root) -> str:
    try:
        from . import costreplay
        return costreplay.family_of(getattr(root, "model_spec", "") or getattr(root, "model", "") or "")
    except Exception:  # noqa: BLE001
        return "other"


def _context(root):
    value = getattr(root, "context", None)
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        wear = getattr(root, "wear", None)
        value = wear.get("context") if isinstance(wear, dict) else None
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0 else None


def cache_signal(root, settings: dict) -> dict | None:
    """The snapshot's `cache`: absolute figures only (no countdown, so the document does not change by itself while
    nothing happens). {busy, last_turn_end: epoch seconds the main chat's last turn ended (None while busy),
    cache_seconds, context: its tokens, cold_cost: dollars to read that context uncached at its model's input price
    (None when the price is not known)}; None without a main chat."""
    if root is None or not getattr(root, "id", None):
        return None
    from . import costreplay
    busy = bool(getattr(root, "busy", False))
    last = None
    if not busy:
        for value in (getattr(root, "idle_since", None), getattr(root, "updated", None)):
            if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0:
                last = round(float(value), 3)
                break
    context = _context(root)
    price = costreplay.INPUT_PRICE.get(_family(root))
    cold = round(context * price, 2) if price and context else None
    return {"busy": busy, "last_turn_end": last, "cache_seconds": int(settings["cache_seconds"]), "context": context,
            "cold_cost": cold}


_checks: dict = {}
_checks_lock = threading.Lock()


def _run_check(db_path, now: float) -> dict:
    """`agentgraph cost --check`'s result without its log line (nothing is written)."""
    from . import cost, costcheck
    sessions, compactions = costcheck.load(Path(db_path), now)
    rows = costcheck.read_rollover_log(costcheck.rollover_log_path())
    return costcheck.check(sessions, compactions, rows, cost.load_history(cost.SETTINGS_LOG), now=now)


def check_summary(result: dict, checked: float) -> dict:
    """{verdict, worse: how many checks are worse, outliers: at most two rows (worse first, then better) as {label,
    verdict, line}, checked: epoch seconds}."""
    rows = [row for row in result.get("checks") or [] if isinstance(row, dict)]
    rank = {"worse": 0, "better": 1}
    picked = sorted((row for row in rows if row.get("verdict") in rank), key=lambda row: rank[row["verdict"]])[:2]
    return {"verdict": str(result["overall"]), "worse": sum(row.get("verdict") == "worse" for row in rows),
            "outliers": [{"label": str(row.get("label", ""))[:80], "verdict": row["verdict"],
                          "line": str(row.get("line", ""))[:200]} for row in picked],
            "checked": int(checked)}


def _refresh_check(key: str, db_path, runner, started: float, clock) -> None:
    try:
        summary = check_summary(runner(db_path, started), clock())
    except Exception:  # noqa: BLE001  a check that cannot run leaves the line out until the next try
        summary = None
    with _checks_lock:
        before = (_checks.get(key) or {}).get("result")
        # A check that finds what the last one found keeps it, `checked` included: the document (and its tag) moves
        # only when the result does, never once a minute by itself.
        if summary is not None and before is not None and {**summary, "checked": 0} == {**before, "checked": 0}:
            summary = before
        _checks[key] = {"at": started, "result": summary, "running": False}


def cost_check(db_path, *, now: float | None = None, runner=None, background: bool = True, clock=time.time) -> dict | None:
    """The last cost check summary for `db_path` (check_summary), or None when the last one failed. The first for a
    database runs at once (so the document does not change by itself a moment later); after that a new one starts when
    the last started CHECK_EVERY seconds ago or more, in a daemon thread unless `background` is False: a poll never
    waits for it and never runs it twice at once."""
    if db_path is None:
        return None
    key, moment = str(db_path), clock() if now is None else now
    with _checks_lock:
        entry = _checks.get(key)
        due = entry is None or (not entry["running"] and moment - entry["at"] >= CHECK_EVERY)
        if due:
            _checks[key] = {"at": moment, "result": entry["result"] if entry else None, "running": True}
    if due:
        job = (key, db_path, runner or _run_check, moment, clock)
        if background and entry is not None:
            threading.Thread(target=_refresh_check, args=job, name="agentgraph-cost-check", daemon=True).start()
        else:
            _refresh_check(*job)
    with _checks_lock:
        return _checks[key]["result"]


def signals(document: dict, *, root=None, db_path=None, now: float | None = None, check: bool = True) -> dict:
    """Add `cache`, `rollover`, `store_found` and (once a check has finished) `cost_check` to a document."""
    settings = rollover_settings(_family(root) if root is not None else None)
    document["cache"] = cache_signal(root, settings)
    document["rollover"] = {"threshold": settings["threshold"], "source": settings["source"],
                            "covered": chat_covered(root, settings)}
    document["store_found"] = bool(db_path is not None and Path(db_path).is_file())
    found = cost_check(db_path, now=now) if check and document["store_found"] else None
    if found is not None:
        document["cost_check"] = found
    else:
        document.pop("cost_check", None)
    return document


def annotate(document: dict, *, project=None, db_path=None, root=None, sessions=(), now: float | None = None,
             check: bool = True) -> dict:
    """Add `spend` and the cost signals (`signals`) to a snapshot document. Never raises."""
    try:
        document["spend"] = figures(project, root, list(sessions), db_path, now)
    except Exception:  # noqa: BLE001
        document["spend"] = {"limit": None, "warn": None, "rate": None, "chat": 0.0, "workers": 0.0}
    try:
        signals(document, root=root, db_path=db_path, now=now, check=check)
    except Exception:  # noqa: BLE001
        for key in ("cache", "rollover", "cost_check", "store_found"):
            document.pop(key, None)
    return document


# --- the command line ---------------------------------------------------------------------------------------------


def _parser():
    parser = argparse.ArgumentParser(prog="agentgraph spend", description="The project's spend limit.", allow_abbrev=False)
    common = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    common.add_argument("--dir", type=Path, help="the project folder (default: here)")
    common.add_argument("--json", action="store_true")
    groups = parser.add_subparsers(dest="op", required=True)
    limit = groups.add_parser("limit", parents=[common], allow_abbrev=False, help="keep, change or remove the limit")
    limit.add_argument("amount", nargs="?", help="dollars")
    limit.add_argument("--warn", help="dollars: the attention colour starts here (default: 90%% of the limit)")
    limit.add_argument("--off", action="store_true", help="remove the limit")
    showing = groups.add_parser("show", parents=[common], allow_abbrev=False, help="the limit and what the tree has cost")
    showing.add_argument("--db", type=Path, help="OpenCode's database (default: the real one)")
    showing.add_argument("--session", metavar="ID", help="the orchestrator session (default: the newest of this project)")
    return parser


def _live(args) -> dict:
    from .sources import DB_PATH, build_snapshot
    db = args.db if args.db is not None else DB_PATH
    snapshot = build_snapshot(root_id=args.session, cwd=args.dir, db_path=db)
    document = annotate({}, project=args.dir, db_path=db, root=snapshot.root, sessions=snapshot.sessions,
                        now=snapshot.now, check=False)
    spent = sum(item.cost for item in [snapshot.root, *snapshot.sessions] if item is not None)
    return {**document["spend"], "spent": round(spent, 6)}


def main(argv=None) -> int:
    osfs.utf8_stdout()
    args = _parser().parse_args(argv)
    try:
        if args.op == "limit":
            if args.off:
                if args.amount is not None or args.warn is not None:
                    raise SpendError("--off takes no amount")
                result = remove(project=args.dir)
            else:
                if args.amount is None:
                    raise SpendError("give the limit in dollars, or --off")
                result = set_limit(args.amount, args.warn, project=args.dir)
        else:
            result = _live(args)
    except (SpendError, OSError) as exc:
        if args.json:
            print(json.dumps({"error": str(exc)}))
        else:
            print(f"spend: {exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(result))
    elif args.op == "limit":
        print(result["message"])
    else:
        limit, warn, rate_now = result["limit"], result["warn"], result["rate"]
        print("limit: " + (f"${limit:,.2f} (warning from ${warn:,.2f})" if limit is not None else "none"))
        print(f"spent: ${result['spent']:,.2f} (chat ${result['chat']:,.2f}, workers ${result['workers']:,.2f})")
        print("rate: " + (f"${rate_now:,.2f} an hour over the last 30 minutes" if rate_now is not None else "unknown"))
    return 0


if __name__ == "__main__":
    # As agentgraph.setups: run as a script, this file's classes are copies of the package's.
    from agentgraph.spend import main as package_main
    raise SystemExit(package_main())
