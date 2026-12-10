"""Session harvester: settled OpenCode sessions -> privacy-safe counters in the memory home's `sessions.jsonl`.

`agentgraph harvest` reads the OpenCode database strictly read-only and keeps one line per settled session: ids,
agent, model, preset, times, outcome, token and cost totals, tool and error counts, and a few delegation flags. It
never stores message text, titles or folder paths (a folder becomes a 12-character hash). It never raises on a
missing, locked or broken database: the problem goes into `harvest-heartbeat.json` and the run ends cleanly.
Settled Claude Code transcripts (`~/.claude/projects/*/*.jsonl`, read only) become rows the same way, with
`host: "claude"` and a `claude:` session id (OpenCode rows carry `host: "opencode"`); `--no-claude` skips them.

Each session goes to the memory home of the preset whose (agent, model) it matches (`--home` sends all of them to
one folder). The first run reads the last 14 days; later runs start a minute before the newest session kept. A
resumed session replaces its own line. `session_signals` turns the file into four conservative improvement
signals and a 14-day daily series; `--status` prints them. Standard library only."""
from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import json
import math
import os
import re
import sqlite3
import stat
import statistics
import sys
import tempfile
import time
from collections import Counter
from contextlib import closing, contextmanager
from pathlib import Path

try:  # also run as a script, outside the package
    from . import claudecode, osfs, sources
    from .helpcli import DIM, HOT, OK, bar, paint, use_color, use_unicode
    from .handedits import AGENT_NAME, _cutoff
except ImportError:
    from agentgraph import claudecode, osfs, sources
    from agentgraph.helpcli import DIM, HOT, OK, bar, paint, use_color, use_unicode
    from agentgraph.handedits import AGENT_NAME, _cutoff

SESSIONS_FILE = "sessions.jsonl"
HEARTBEAT_FILE = "harvest-heartbeat.json"
LOCK_FILE = ".harvest.lock"
WINDOW_DAYS = 14
RETENTION_DAYS = 90      # rows older than this are dropped when the file is rewritten (the file stays under READ_LIMIT)
IDLE_SETTLE_SECONDS = 300
WATERMARK_SLACK = 60
PRESET_HOMES = {"fast": "memory-fast", "normal": "memory-normal", "ultra-fast": "memory-o2"}
FALLBACK_HOME = "memory"
ORCHESTRATION_ROOT = sources.ORCHESTRATION_GRAPH_DIR.parent.parent
BENCH_PREFIX = "agentgraph-bench:"
OUTCOMES = ("succeeded", "failed", "interrupted")
DELEGATION_TOOLS = ("subagent", "task")
LEADS = ("orchestrator", "build")
TOP_TOOLS = 15
MODEL_CHARS = 120
READ_LIMIT = 32 * 1024 * 1024
LOCK_WAIT = 3.0          # seconds a run waits for another harvest's lock before leaving that home alone
TIME_BUDGET = 60.0       # seconds of database reading per run; the rest waits for the next run
DAY = 86400
OPENCODE_HOST = "opencode"
CLAUDE_HOST = "claude"
CLAUDE_PREFIX = "claude:"  # a Claude Code row's session id: never the same as an OpenCode `ses_...` id
CLAUDE_AGENT = "claude-code"
CLAUDE_PRESET = "claude"
CLAUDE_DELEGATION_TOOLS = ("Agent", "Task")
CLAUDE_READ_LIMIT = 16 * 1024 * 1024  # bytes read from the start of one transcript
CLAUDE_TAIL = 1024 * 1024  # ... and from its end, when it is longer (its newest running cost and how it ended)

TOOL_ERROR_SESSIONS = 3
CACHE_SESSIONS = 5
COST_OUTLIERS = 3
DELEGATION_SESSIONS = 3
COST_MIN_SESSIONS = 5
COST_FLOOR = 1.00
CACHE_LOW = 0.50
CACHE_MIN_TOKENS = 10_000
CACHE_DROP = 0.15

_MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,%d}" % (MODEL_CHARS - 1))
_TOOL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}")
_TOKEN_KEYS = ("input", "output", "reasoning", "cache_read", "cache_write")


def _number(value) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def _int(value) -> int:
    return int(value) if _number(value) and value > 0 else 0


def _seconds(value) -> float | None:
    """Epoch seconds from a database time in milliseconds or seconds."""
    if not _number(value):
        return None
    return value / 1000.0 if value > 1e11 else float(value)


# --- files -------------------------------------------------------------------


def _read_bytes(path: Path) -> bytes | None:
    """A regular file's bytes (no symlink followed), or None."""
    try:
        if not stat.S_ISREG(os.lstat(path).st_mode):
            return None
        fd = osfs.open(path, os.O_RDONLY | osfs.O_NOFOLLOW | osfs.O_NONBLOCK | osfs.O_BINARY)
        with os.fdopen(fd, "rb") as stream:
            return stream.read(READ_LIMIT)
    except OSError:
        return None


def _read_json(path: Path) -> dict:
    raw = _read_bytes(path)
    try:
        value = json.loads(raw.decode("utf-8")) if raw else {}
    except (ValueError, UnicodeDecodeError):
        return {}
    return value if isinstance(value, dict) else {}


def load_sessions(home: Path) -> list[dict]:
    """The rows of `sessions.jsonl`; malformed lines are left out, a session id kept once (its newest row)."""
    raw = _read_bytes(Path(home) / SESSIONS_FILE) or b""
    rows: dict[str, dict] = {}
    for line in raw.splitlines():
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if not (isinstance(item, dict) and isinstance(item.get("session_id"), str) and _number(item.get("updated"))):
            continue
        old = rows.get(item["session_id"])
        if old is None or item["updated"] >= old["updated"]:
            rows[item["session_id"]] = item
    return sorted(rows.values(), key=lambda row: (row["updated"], row["session_id"]))


def _refuse_link(path: Path) -> None:
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise OSError(f"refusing to replace {path.name}: not a regular file")


def _write_atomic(path: Path, data: bytes) -> None:
    _refuse_link(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            osfs.fsync(stream.fileno())
            stream.close()
            osfs.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


@contextmanager
def _locked(home: Path, wait: float = LOCK_WAIT):
    """The home's harvest lock, waited for at most `wait` seconds (TimeoutError after)."""
    path = home / LOCK_FILE
    _refuse_link(path)
    fd = osfs.open(path, os.O_RDWR | os.O_CREAT | osfs.O_NOFOLLOW | osfs.O_BINARY, 0o600)
    try:
        deadline = time.monotonic() + wait
        while True:
            try:
                osfs.lock(fd, block=False)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("another harvest holds the lock") from None
                time.sleep(0.05)
        yield
    finally:
        osfs.close(fd)


def _write_rows(home: Path, rows: list[dict]) -> None:
    try:
        size = os.lstat(home / SESSIONS_FILE).st_size
    except OSError:
        size = 0
    if size > READ_LIMIT:  # rows past the read limit were never loaded; rewriting would silently drop them
        raise OSError(f"{SESSIONS_FILE} is larger than {READ_LIMIT // (1024 * 1024)} MiB; left as it is")
    rows = sorted(rows, key=lambda row: (row["updated"], row["session_id"]))
    data = "".join(json.dumps(row, allow_nan=False, sort_keys=True) + "\n" for row in rows).encode("utf-8")
    _write_atomic(home / SESSIONS_FILE, data)


def _write_heartbeat(home: Path, beat: dict) -> None:
    _write_atomic(home / HEARTBEAT_FILE, (json.dumps(beat, allow_nan=False, sort_keys=True) + "\n").encode("utf-8"))


# --- presets and homes -------------------------------------------------------


def _config(config_path: Path | None) -> dict:
    path = Path(config_path) if config_path is not None else sources.CONFIG_DIR / "oh-my-opencode-slim.json"
    return _read_json(path)


def _presets(config: dict) -> tuple[dict[str, dict[str, str]], str]:
    """({preset: {agent: model id}}, active preset name)."""
    found: dict[str, dict[str, str]] = {}
    presets = config.get("presets")
    if isinstance(presets, dict):
        for name, agents in presets.items():
            if not (isinstance(name, str) and AGENT_NAME.fullmatch(name) and isinstance(agents, dict)):
                continue
            models = {}
            for agent, spec in agents.items():
                parsed = sources._model_spec(spec)
                if isinstance(agent, str) and parsed:
                    models[agent] = parsed[0]
            found[name] = models
    active = config.get("preset")
    return found, active if isinstance(active, str) and AGENT_NAME.fullmatch(active) else ""


def _is_link(path: Path) -> bool:
    """A symlink, or on Windows also a junction (osfs.is_link), which `Path.is_symlink` misses; a missing path is none."""
    try:
        return osfs.is_link(os.lstat(path))
    except OSError:
        return False


def _preset_home(root: Path, preset: str) -> Path | None:
    """The existing ledger folder of a preset, or None. A folder is never created for a preset: the ledger readers
    pick the active preset's folder only when it exists, and an empty new one would hide the shared `memory`."""
    for name in (PRESET_HOMES.get(preset), f"memory-{preset}" if preset else None):
        if name and (root / name).is_dir() and not _is_link(root / name):
            return root / name
    return None


class _Router:
    def __init__(self, home_override: Path | None, root: Path, config_path: Path | None):
        self.override = Path(home_override).expanduser() if home_override is not None else None
        self.presets, self.active = _presets(_config(config_path))
        self.root = Path(root)
        self.active_home = self.override or _preset_home(self.root, self.active) or self.root / FALLBACK_HOME

    def preset(self, agent: str, model: str) -> str:
        matches = [name for name, models in self.presets.items() if model and models.get(agent) == model]
        if self.active in matches:
            return self.active
        return matches[0] if matches else "unknown"

    def home(self, preset: str) -> Path:
        if self.override is not None or preset == "unknown":
            return self.active_home
        return _preset_home(self.root, preset) or self.active_home

    def targets(self) -> list[Path]:
        if self.override is not None:
            return [self.override]
        homes = {self.active_home}
        homes.update(home for home in (_preset_home(self.root, name) for name in self.presets) if home)
        return sorted(homes, key=str)


# --- database ------------------------------------------------------------------

_SESSION_COLUMNS = {
    "parent_id": "NULL", "agent": "NULL", "model": "NULL", "directory": "NULL", "time_created": "NULL",
    "idle_outcome": "NULL", "cost": "0", "tokens_input": "0", "tokens_output": "0", "tokens_reasoning": "0",
    "tokens_cache_read": "0", "tokens_cache_write": "0", "summary_files": "0", "summary_additions": "0",
    "summary_deletions": "0",
}


def _tables(conn: sqlite3.Connection) -> set[str]:
    return {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}


def _session_rows(conn: sqlite3.Connection) -> list[dict]:
    """Every session's plain columns. The title never leaves the database: only whether it marks a bench run."""
    present = _columns(conn, "session_v2")
    if not {"id", "time_updated"} <= present:
        raise sqlite3.DatabaseError("session_v2 has no id or time_updated column")
    picks = [f"{name if name in present else default} AS {name}" for name, default in _SESSION_COLUMNS.items()]
    bench = "(title LIKE 'agentgraph-bench:%')" if "title" in present else "0"
    archived = "(time_archived IS NOT NULL)" if "time_archived" in present else "0"
    query = f"SELECT id, time_updated, {', '.join(picks)}, {bench} AS bench, {archived} AS archived FROM session_v2"
    conn.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in conn.execute(query)]
    finally:
        conn.row_factory = None


def _plain_model(value) -> str:
    """'provider/model' from the session's model field (JSON object or plain text), or ''."""
    if isinstance(value, str) and value.startswith("{"):
        try:
            value = json.loads(value)
        except ValueError:
            return ""
    if isinstance(value, dict):
        model, provider = value.get("id"), value.get("providerID")
        if not isinstance(model, str):
            return ""
        value = f"{provider}/{model}" if isinstance(provider, str) and provider and "/" not in model else model
    if not isinstance(value, str):
        return ""
    value = value[:MODEL_CHARS]
    return value if _MODEL.fullmatch(value) else ""


def _agent(value) -> str:
    return value if isinstance(value, str) and AGENT_NAME.fullmatch(value) else "unknown"


_MESSAGES = """
    SELECT
      SUM(type = 'assistant'), SUM(type = 'user'), SUM(type = 'compaction'),
      SUM(type = 'assistant' AND json_type(data, '$.error') IS NOT NULL),
      MAX(CASE WHEN type = 'assistant' THEN
            COALESCE(json_extract(data, '$.tokens.input'), 0) + COALESCE(json_extract(data, '$.tokens.cache.read'), 0)
            + COALESCE(json_extract(data, '$.tokens.cache.write'), 0) END)
    FROM session_message WHERE session_id = ?
"""
_PART_TOOLS = """
    SELECT m.seq, p.ordinal, json_extract(p.data, '$.name'), json_extract(p.data, '$.state.status')
    FROM session_part AS p JOIN session_message AS m ON m.id = p.message_id
    WHERE p.session_id = ? AND p.type = 'tool'
"""
_CONTENT_TOOLS = """
    SELECT m.seq, CAST(c.key AS INTEGER), json_extract(c.value, '$.name'), json_extract(c.value, '$.state.status')
    FROM session_message AS m, json_each(m.data, '$.content') AS c
    WHERE m.session_id = ? AND m.type = 'assistant' AND json_type(m.data, '$.content') = 'array'
      AND json_extract(c.value, '$.type') = 'tool'
"""


def _tool_name(value) -> str:
    return value if isinstance(value, str) and _TOOL.fullmatch(value) else "other"


def _extract(conn: sqlite3.Connection, raw: dict, tables: set[str], tree: "_Tree", now: float) -> dict:
    """One session's record. Raises on a broken row; the caller skips it."""
    sid = raw["id"]
    updated = min(_seconds(raw["time_updated"]), now)
    created = _seconds(raw["time_created"])
    created = updated if created is None else min(created, now)
    turns = user_turns = compactions = assistant_errors = peak = 0
    if "session_message" in tables:
        row = conn.execute(_MESSAGES, (sid,)).fetchone()
        turns, user_turns, compactions, assistant_errors, peak = (_int(value) for value in row)
    tools: list[tuple] = []
    if "session_message" in tables:
        if "session_part" in tables:
            tools += conn.execute(_PART_TOOLS, (sid,)).fetchall()
        tools += conn.execute(_CONTENT_TOOLS, (sid,)).fetchall()
    tools.sort(key=lambda item: (item[0] if _number(item[0]) else 0, item[1] if _number(item[1]) else 0))
    errors: Counter[str] = Counter()
    streak = longest = 0
    delegated = False
    for _seq, _ordinal, name, status in tools:
        name = _tool_name(name)
        delegated = delegated or name in DELEGATION_TOOLS
        if status == "error":
            errors[name] += 1
            streak += 1
            longest = max(longest, streak)
        else:
            streak = 0
    tokens = {key: _int(raw[f"tokens_{key}"]) for key in _TOKEN_KEYS}
    denominator = tokens["input"] + tokens["cache_read"] + tokens["cache_write"]
    cost = float(raw["cost"]) if _number(raw["cost"]) and raw["cost"] > 0 else 0.0
    agent = _agent(raw["agent"])
    files = _int(raw["summary_files"])
    lines = _int(raw["summary_additions"]) + _int(raw["summary_deletions"])
    children = tree.children.get(sid, [])
    has_subagent = delegated or bool(children)
    is_root = raw["parent_id"] is None
    outcome = raw["idle_outcome"] if raw["idle_outcome"] in OUTCOMES else "unknown"
    directory = raw["directory"]
    return {
        "session_id": str(sid),
        "parent_id": None if raw["parent_id"] is None else str(raw["parent_id"]),
        "host": OPENCODE_HOST,
        "is_root": is_root,
        "project_hash": hashlib.sha256(directory.encode("utf-8")).hexdigest()[:12] if isinstance(directory, str) and directory else "",
        "agent": agent,
        "model": _plain_model(raw["model"]),
        "preset": "unknown",
        "created": round(created, 3),
        "updated": round(updated, 3),
        "idle_outcome": outcome,
        "turns": turns,
        "user_turns": user_turns,
        "cost": round(cost, 6),
        "tokens": tokens,
        "cache_share": round(tokens["cache_read"] / denominator, 4) if denominator > 0 else None,
        "peak_context": peak,
        "compactions": compactions,
        "assistant_errors": assistant_errors,
        "tool_calls": len(tools),
        "tool_errors": sum(errors.values()),
        "tool_error_streak": longest,
        "tool_error_by_tool": dict(sorted(errors.most_common(TOP_TOOLS))),
        "summary_files": files,
        "summary_lines": lines,
        "has_subagent": has_subagent,
        "has_verifier": tree.has_verifier_below(sid),
        "is_qa_only": len(tools) == 0 and files == 0,
        "in_graph": False,
        "over_solo": bool(is_root and agent in LEADS and not has_subagent and (files > 2 or lines > 150)),
        "unverified_impl": tree.unverified_impl(sid),
    }


class _Tree:
    def __init__(self, rows: list[dict]):
        self.parent = {row["id"]: row["parent_id"] for row in rows}
        self.agent = {row["id"]: _agent(row["agent"]) for row in rows}
        self.children: dict[str, list[str]] = {}
        for row in rows:
            if row["parent_id"] is not None and row["parent_id"] in self.parent:
                self.children.setdefault(row["parent_id"], []).append(row["id"])
        self._verifiers: dict[str, int] = {}

    def descendants(self, sid) -> list:
        found, stack, seen = [], list(self.children.get(sid, [])), {sid}
        while stack:
            child = stack.pop()
            if child in seen:
                continue
            seen.add(child)
            found.append(child)
            stack.extend(self.children.get(child, []))
        return found

    def root(self, sid):
        seen = set()
        while self.parent.get(sid) is not None and self.parent[sid] in self.parent and sid not in seen:
            seen.add(sid)
            sid = self.parent[sid]
        return sid

    def has_verifier_below(self, sid) -> bool:
        return any(self.agent.get(child) == "verifier" for child in self.descendants(sid))

    def unverified_impl(self, sid) -> bool:
        if not any(self.agent.get(child, "").startswith("impl-") for child in self.children.get(sid, [])):
            return False
        root = self.root(sid)
        if root not in self._verifiers:
            tree = [root, *self.descendants(root)]
            self._verifiers[root] = sum(self.agent.get(node) == "verifier" for node in tree)
        return self._verifiers[root] == 0


def _settled(raw: dict, updated: float, now: float) -> bool:
    outcome = raw.get("idle_outcome")
    return (isinstance(outcome, str) and outcome != "") or updated <= now - IDLE_SETTLE_SECONDS


# --- Claude Code transcripts -----------------------------------------------------
#
# `<claude config>/projects/<encoded folder>/<session uuid>.jsonl`, read only. A transcript settles when it has not
# been written for IDLE_SETTLE_SECONDS; then its counters become one row like an OpenCode session's, with
# `host: "claude"`. Nothing of its text is kept: no prompt, reply, tool input or output, title, session name or folder
# (the encoded folder name becomes a 12-character hash). The row's `updated` is the file's modification time, so an
# unchanged transcript is never read twice.


def _claude_default() -> Path | None:
    try:
        return claudecode.config_dir()
    except (RuntimeError, OSError, KeyError):  # no home folder to find it in
        return None


def _plain_entry(entry, *, folder: bool) -> bool:
    """Whether a scandir entry is a real folder (`folder`) or regular file, not a link. `is_dir(follow_symlinks=False)`
    is True for a Windows directory junction, so the entry's own lstat is asked too (osfs.is_link sees reparse points)."""
    try:
        if not (entry.is_dir(follow_symlinks=False) if folder else entry.is_file(follow_symlinks=False)):
            return False
        return not osfs.is_link(entry.stat(follow_symlinks=False))
    except OSError:  # gone or unreadable: skipped, as is_dir and is_file skip it
        return False


def _claude_files(claude_dir: Path | None, since: float, now: float) -> list[tuple[float, str, str, Path]]:
    """(modification time, session uuid, project folder name, path) of each settled transcript changed since `since`.
    A missing or unreadable folder gives none; a link (folder or file) is never followed."""
    if claude_dir is None:
        return []
    projects = Path(claude_dir) / "projects"
    found = []
    try:
        info = os.lstat(projects)
        if not stat.S_ISDIR(info.st_mode) or osfs.is_link(info):
            return []
        with os.scandir(projects) as folders:
            project_entries = [entry for entry in folders if _plain_entry(entry, folder=True)]
    except OSError:
        return []
    for project in project_entries:
        try:
            with os.scandir(project.path) as entries:
                for entry in entries:
                    uuid = entry.name[:-6] if entry.name.endswith(".jsonl") else ""
                    if not claudecode.SESSION.fullmatch(uuid) or not _plain_entry(entry, folder=False):
                        continue
                    mtime = entry.stat(follow_symlinks=False).st_mtime
                    if since <= mtime <= now - IDLE_SETTLE_SECONDS:
                        found.append((mtime, uuid, project.name, Path(entry.path)))
        except OSError:
            continue
    return found


def _claude_lines(path: Path) -> tuple[list[bytes], list[bytes]]:
    """(the lines of the first CLAUDE_READ_LIMIT bytes, the lines of the last CLAUDE_TAIL bytes when the file is
    longer). The file must be a regular file with no link followed; OSError otherwise."""
    fd = osfs.open(path, os.O_RDONLY | osfs.O_NOFOLLOW | osfs.O_NONBLOCK | osfs.O_BINARY)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise OSError("not a regular file")
        head = stream.read(CLAUDE_READ_LIMIT)
        tail = b""
        if info.st_size > CLAUDE_READ_LIMIT:
            stream.seek(max(CLAUDE_READ_LIMIT, info.st_size - CLAUDE_TAIL))
            tail = stream.read(CLAUDE_TAIL)
    head_lines = head.splitlines()
    if len(head) == CLAUDE_READ_LIMIT and head_lines:
        head_lines.pop()  # cut in the middle of a line
    tail_lines = tail.splitlines()[1:] if tail else []  # the first one starts in the middle
    return head_lines, tail_lines


def _rows(lines: list[bytes]):
    for line in lines:
        try:
            row = json.loads(line)
        except (ValueError, UnicodeDecodeError, RecursionError):
            continue
        if isinstance(row, dict):
            yield row


def _iso_seconds(value) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        from datetime import datetime, timezone
        moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone.utc)
        seconds = moment.timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return seconds if math.isfinite(seconds) else None


def _claude_cost(row: dict) -> float | None:
    """A running total the transcript records (`cost-state` rows, or a result's `total_cost_usd`)."""
    for key in ("totalCostUSD", "total_cost_usd"):
        value = row.get(key)
        if _number(value) and value >= 0:
            return float(value)
    return None


def _claude_record(path: Path, uuid: str, folder: str, mtime: float, now: float) -> dict:
    """One transcript's row (see the section's text). Raises on a file that cannot be read; the caller skips it."""
    head, tail = _claude_lines(path)
    updated = min(mtime, now)
    created = None
    sidechain = None
    model = ""
    usage_by_message: dict[str, dict] = {}
    turns = user_turns = assistant_errors = tool_calls = boundaries = summaries = 0
    names: dict[str, str] = {}
    errors: Counter[str] = Counter()
    streak = longest = 0
    delegated = False
    cost_sum, cost_total = 0.0, None
    failed = False
    for row in _rows(head):
        kind = row.get("type")
        if created is None:
            created = _iso_seconds(row.get("timestamp"))
        total = _claude_cost(row)
        if total is not None:
            cost_total = total
        if _number(row.get("costUSD")) and row["costUSD"] > 0:
            cost_sum += float(row["costUSD"])
        if kind in ("user", "assistant") and sidechain is None:
            sidechain = row.get("isSidechain") is True
        message = row.get("message") if isinstance(row.get("message"), dict) else {}
        content = message.get("content")
        blocks = [block for block in content if isinstance(block, dict)] if isinstance(content, list) else []
        if kind == "assistant":
            key = message.get("id") if isinstance(message.get("id"), str) else f"row-{turns}-{len(usage_by_message)}"
            if key not in usage_by_message:
                turns += 1
            if isinstance(message.get("usage"), dict):
                usage_by_message[key] = message["usage"]
            else:
                usage_by_message.setdefault(key, {})
            picked = _plain_model(message.get("model"))
            model = picked or model
            error = row.get("isApiErrorMessage") is True or isinstance(row.get("error"), (dict, str))
            assistant_errors += error
            failed = error
            for block in blocks:
                if block.get("type") == "tool_use":
                    tool_calls += 1
                    name = _tool_name(block.get("name"))
                    delegated = delegated or name in CLAUDE_DELEGATION_TOOLS
                    if isinstance(block.get("id"), str):
                        names[block["id"]] = name
        elif kind == "user":
            results = [block for block in blocks if block.get("type") == "tool_result"]
            for block in results:
                if block.get("is_error") is True:
                    errors[names.get(block.get("tool_use_id"), "other")] += 1
                    streak += 1
                    longest = max(longest, streak)
                else:
                    streak = 0
            if row.get("isCompactSummary") is True:
                summaries += 1
            elif not results and row.get("isMeta") is not True and (isinstance(content, str) or blocks):
                user_turns += 1
        elif kind == "system":
            subtype = row.get("subtype") if isinstance(row.get("subtype"), str) else ""
            if "compact" in subtype:
                boundaries += 1
            elif subtype == "api_error":
                failed = True
    for row in _rows(tail):  # a transcript longer than the read: its newest running total and how it ended
        total = _claude_cost(row)
        if total is not None:
            cost_total = total
        if row.get("type") == "assistant":
            failed = row.get("isApiErrorMessage") is True or isinstance(row.get("error"), (dict, str))
        elif row.get("type") == "system" and row.get("subtype") == "api_error":
            failed = True
    tokens = dict.fromkeys(_TOKEN_KEYS, 0)
    peak = 0
    for usage in usage_by_message.values():
        fresh, read, write = (_int(usage.get(name)) for name in
                              ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
        details = usage.get("output_tokens_details") if isinstance(usage.get("output_tokens_details"), dict) else {}
        tokens["input"] += fresh
        tokens["output"] += _int(usage.get("output_tokens"))
        tokens["reasoning"] += _int(details.get("thinking_tokens"))
        tokens["cache_read"] += read
        tokens["cache_write"] += write
        peak = max(peak, fresh + read + write)
    denominator = tokens["input"] + tokens["cache_read"] + tokens["cache_write"]
    cost = max(cost_sum, cost_total or 0.0)
    created = updated if created is None else min(created, updated)
    return {
        "session_id": CLAUDE_PREFIX + uuid,
        "parent_id": None,
        "host": CLAUDE_HOST,
        "is_root": sidechain is not True,
        "project_hash": hashlib.sha256(folder.encode("utf-8", "surrogateescape")).hexdigest()[:12] if folder else "",
        "agent": CLAUDE_AGENT,
        "model": model,
        "preset": CLAUDE_PRESET,
        "created": round(created, 3),
        "updated": round(updated, 3),
        "idle_outcome": "failed" if failed else "succeeded",
        "turns": turns,
        "user_turns": user_turns,
        "cost": round(cost, 6) if math.isfinite(cost) else 0.0,
        "tokens": tokens,
        "cache_share": round(tokens["cache_read"] / denominator, 4) if denominator > 0 else None,
        "peak_context": peak,
        "compactions": max(boundaries, summaries),
        "assistant_errors": assistant_errors,
        "tool_calls": tool_calls,
        "tool_errors": sum(errors.values()),
        "tool_error_streak": longest,
        "tool_error_by_tool": dict(sorted(errors.most_common(TOP_TOOLS))),
        "summary_files": 0,
        "summary_lines": 0,
        "has_subagent": delegated,
        "has_verifier": False,
        "is_qa_only": tool_calls == 0,
        "in_graph": False,
        "over_solo": False,
        "unverified_impl": False,
    }


# --- harvest -------------------------------------------------------------------


def _graph_ids(home: Path) -> set[str]:
    """Session ids a recorded run mentions (`session`, `session_id`, `sessions` anywhere in a runs.jsonl line)."""
    found: set[str] = set()

    def walk(value) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                if key in ("session", "session_id") and isinstance(item, str) and item:
                    found.add(item)
                elif key == "sessions" and isinstance(item, list):
                    found.update(entry for entry in item if isinstance(entry, str) and entry)
                else:
                    walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)

    for line in (_read_bytes(Path(home) / "runs.jsonl") or b"").splitlines():
        try:
            walk(json.loads(line))
        except ValueError:
            continue
    return found


def _watermark(rows: list[dict], beat: dict, now: float, backfill_days: float) -> float:
    floor = now - max(backfill_days, WINDOW_DAYS) * DAY
    marks = []
    if rows:
        marks.append(max(row["updated"] for row in rows) - WATERMARK_SLACK)
    if _number(beat.get("last_harvest")) and not beat.get("partial"):
        # (after a run cut short by its time budget the rows alone say how far it got)
        # a session still open at the last run settles later with an older time; look back past the settle wait
        marks.append(min(beat["last_harvest"], now) - IDLE_SETTLE_SECONDS - WATERMARK_SLACK)
    if not marks:
        return now - backfill_days * DAY
    return max(min(marks), floor)


def _beat(prev: dict, now: float, plugin_tick: bool, counts: dict, total: int, partial: bool = False) -> dict:
    tick = prev.get("last_plugin_tick") if _number(prev.get("last_plugin_tick")) else None
    return {"last_harvest": now, "last_plugin_tick": now if plugin_tick else tick, "last_error": None,
            "scanned": counts["scanned"], "added": counts["added"], "updated": counts["updated"],
            "skipped_errors": counts["skipped_errors"], "total_sessions": total, "db_ok": True, "partial": partial}


_ABS_PATH = re.compile(r"(?<![\w.~])(?:[A-Za-z]:)?[\\/](?:[^\s'\":,;)\\/]+[\\/])*[^\s'\":,;)\\/]*")


def _safe_error(exc: BaseException, *paths: Path | None) -> str:
    """A short message for the result and the heartbeat: no absolute path in it. An OS error keeps its reason and the
    file's name; any path left in the text shrinks to its last part."""
    text = exc.strerror if isinstance(exc, OSError) and exc.strerror else str(exc)
    if isinstance(exc, OSError) and exc.strerror and exc.filename:
        text = f"{text}: {Path(str(exc.filename)).name}"
    for path in paths:
        if path is not None and str(path):
            text = text.replace(str(path), Path(path).name)
    text = _ABS_PATH.sub(lambda match: re.split(r"[\\/]", match.group(0).rstrip("\\/"))[-1] or "", text)
    return (text or type(exc).__name__)[:200]


def _error_beat(prev: dict, error: str, total: int) -> dict:
    keep = {key: prev.get(key) if _number(prev.get(key)) else None for key in ("last_harvest", "last_plugin_tick")}
    return {**keep, "partial": bool(prev.get("partial")), "last_error": error[:200], "scanned": 0, "added": 0, "updated": 0, "skipped_errors": 0,
            "total_sessions": total, "db_ok": False}


def _record_error(homes: list[Path], error: str) -> None:
    for home in homes:
        try:
            home.mkdir(parents=True, exist_ok=True)
            with _locked(home):
                _write_heartbeat(home, _error_beat(_read_json(home / HEARTBEAT_FILE), error, len(load_sessions(home))))
        except OSError:
            pass


def _home_names(homes: list[Path]) -> dict[Path, str]:
    """Each home's folder name for the result (never an absolute path); `parent/name` only where two share a name."""
    names = Counter(home.name for home in homes)
    return {home: home.name if names[home.name] == 1 else f"{home.parent.name}/{home.name}" for home in homes}


def harvest(home_override: Path | None = None, *, db_path: Path | None = None, now: float | None = None,
            backfill_days: float = WINDOW_DAYS, plugin_tick: bool = False, root: Path | None = None,
            config_path: Path | None = None, graph_session_ids=None, time_budget: float = TIME_BUDGET,
            claude_dir: Path | None = None, claude: bool = True) -> dict:
    """Read settled sessions into their homes' `sessions.jsonl` and write each home's heartbeat. Never raises for a
    database problem: returns {"db_ok": False, "last_error": ...} and records it in the heartbeats. With `claude`
    (the default), settled Claude Code transcripts under `claude_dir` (default: $CLAUDE_CONFIG_DIR, else ~/.claude)
    are read too, into the override home or the active preset's; a missing folder is no error."""
    now = time.time() if now is None else float(now)
    claude_root = (Path(claude_dir).expanduser() if claude_dir is not None else _claude_default()) if claude else None
    db_path = Path(db_path) if db_path is not None else sources.DB_PATH
    router = _Router(home_override, Path(root) if root is not None else ORCHESTRATION_ROOT, config_path)
    targets = router.targets()
    extra_ids = {sid for sid in (graph_session_ids or ()) if isinstance(sid, str)}
    result = {"db_ok": True, "last_error": None, "scanned": 0, "added": 0, "updated": 0, "skipped_errors": 0,
              "partial": False, "homes": {}}

    existing = {home: load_sessions(home) for home in targets}
    beats = {home: _read_json(home / HEARTBEAT_FILE) for home in targets}
    marks = {home: _watermark(existing[home], beats[home], now, backfill_days) for home in targets}
    since = max(min(marks.values()), now - RETENTION_DAYS * DAY)  # older rows would be pruned at once

    found: dict[Path, list[dict]] = {home: [] for home in targets}
    counts = {home: {"scanned": 0, "added": 0, "updated": 0, "skipped_errors": 0} for home in targets}
    try:
        if not Path(db_path).is_file():
            raise FileNotFoundError("OpenCode database not found")
        uri = Path(db_path).resolve().as_uri() + "?mode=ro"  # percent-encoded, strictly read-only
        deadline = time.monotonic() + time_budget
        with closing(sqlite3.connect(uri, uri=True, timeout=2.0)) as conn:
            conn.set_progress_handler(lambda: 1 if time.monotonic() > deadline else 0, 10_000)
            tables = _tables(conn)
            if "session_v2" not in tables:
                raise sqlite3.DatabaseError("database has no session_v2 table")
            rows = _session_rows(conn)
            tree = _Tree(rows)
            known = {home: {row["session_id"]: row["updated"] for row in existing[home]} for home in targets}
            candidates = []
            for raw in rows:
                try:
                    updated = _seconds(raw["time_updated"])
                    if updated is None or raw["bench"] or raw["archived"] or not isinstance(raw["id"], str):
                        continue
                    updated = min(updated, now)
                    if updated < since or not _settled(raw, updated, now):
                        continue
                    agent, model = _agent(raw["agent"]), _plain_model(raw["model"])
                    preset = router.preset(agent, model)
                    candidates.append((updated, raw["id"], raw, preset, router.home(preset)))
                except Exception:  # noqa: BLE001 - one odd row never stops the batch
                    result["skipped_errors"] += 1
            # Claude Code transcripts join the same queue, oldest first, so a run cut short by its time budget leaves
            # only newer work of either kind for the next run (the watermark stays right).
            try:
                transcripts = _claude_files(claude_root, since, now)
            except Exception:  # noqa: BLE001 - Claude Code's folder never stops the OpenCode harvest
                transcripts = []
            for mtime, uuid, folder, path in transcripts:
                candidates.append((min(mtime, now), CLAUDE_PREFIX + uuid,
                                   {CLAUDE_HOST: (path, uuid, folder, mtime)}, CLAUDE_PRESET, router.active_home))
            candidates.sort(key=lambda item: (item[0], item[1]))
            for updated, sid, raw, preset, home in candidates:
                home = home if home in counts else router.active_home
                if home not in counts:
                    counts[home] = {"scanned": 0, "added": 0, "updated": 0, "skipped_errors": 0}
                    found[home], known[home], existing[home] = [], {}, load_sessions(home)
                    beats[home] = _read_json(home / HEARTBEAT_FILE)
                if time.monotonic() > deadline:
                    result["partial"] = True
                    break
                counts[home]["scanned"] += 1
                old = known[home].get(sid)
                if old is not None and round(updated, 3) <= old:
                    continue
                try:
                    if CLAUDE_HOST in raw:
                        path, uuid, folder, mtime = raw[CLAUDE_HOST]
                        record = _claude_record(path, uuid, folder, mtime, now)
                    else:
                        record = _extract(conn, raw, tables, tree, now)
                except sqlite3.OperationalError as exc:
                    if "interrupt" in str(exc).lower():
                        result["partial"] = True
                        break
                    counts[home]["skipped_errors"] += 1
                    continue
                except Exception:  # noqa: BLE001 - a corrupt row or JSON blob skips only this session
                    counts[home]["skipped_errors"] += 1
                    continue
                record["preset"] = preset if AGENT_NAME.fullmatch(preset) else "unknown"  # (CLAUDE_PRESET for Claude Code)
                found[home].append(record)
                counts[home]["updated" if old is not None else "added"] += 1
    except Exception as exc:  # noqa: BLE001 - missing, locked, corrupt or foreign database
        error = _safe_error(exc, db_path)
        _record_error(targets, error)
        result.update(db_ok=False, last_error=error[:200])
        return result

    names = _home_names(list(counts))
    for home in counts:
        try:
            home.mkdir(parents=True, exist_ok=True)
            with _locked(home):
                rows = {row["session_id"]: row for row in load_sessions(home)}  # re-read under the lock
                changed = False
                for record in found[home]:
                    old = rows.get(record["session_id"])
                    if old is None or record["updated"] > old["updated"]:
                        rows[record["session_id"]] = record
                        changed = True
                for sid in [sid for sid, row in rows.items() if row["updated"] < now - RETENTION_DAYS * DAY]:
                    del rows[sid]
                    changed = True
                graph = _graph_ids(home) | extra_ids
                for sid, row in rows.items():
                    tagged = sid in graph
                    if row.get("in_graph") is not tagged:
                        rows[sid] = {**row, "in_graph": tagged}
                        changed = True
                if changed:
                    _write_rows(home, list(rows.values()))
                _write_heartbeat(home, _beat(_read_json(home / HEARTBEAT_FILE), now, plugin_tick, counts[home], len(rows),
                                                result["partial"]))
            result["homes"][names[home]] = {**counts[home], "total_sessions": len(rows)}
        except (OSError, ValueError) as exc:
            error = _safe_error(exc, home)
            counts[home].update(added=0, updated=0)  # nothing was written
            result["homes"][names[home]] = {**counts[home], "error": error}
            result["last_error"] = error
            try:  # the home's heartbeat says why, when the folder can be written at all
                with _locked(home):
                    _write_heartbeat(home, _error_beat(_read_json(home / HEARTBEAT_FILE), error, len(load_sessions(home))))
            except (OSError, ValueError):
                pass
        for key in ("scanned", "added", "updated", "skipped_errors"):
            result[key] += counts[home][key]
    return result


# --- signals -------------------------------------------------------------------


def _median(values: list[float]) -> float | None:
    return statistics.median(values) if values else None


_EPOCH = _dt.datetime(1970, 1, 1, tzinfo=_dt.timezone.utc)
_FIRST_DAY = (_dt.datetime(1, 1, 1, tzinfo=_dt.timezone.utc) - _EPOCH).total_seconds()
_LAST_DAY = (_dt.datetime(9999, 12, 31, tzinfo=_dt.timezone.utc) - _EPOCH).total_seconds()


def _day(ts: float) -> str:
    """The UTC day of a timestamp. Plain datetime arithmetic, not time.gmtime: on
    Windows gmtime refuses a moment before 1970 (a short window near a small `now`).
    A value outside the dates datetime can hold is clamped; one that is not a number
    is the epoch day."""
    try:
        seconds = float(ts)
    except (TypeError, ValueError, OverflowError):
        seconds = 0.0
    if math.isnan(seconds):
        seconds = 0.0
    seconds = min(max(seconds, _FIRST_DAY), _LAST_DAY)
    moment = _EPOCH + _dt.timedelta(seconds=math.floor(seconds))  # whole seconds, as gmtime
    return f"{moment.year:04d}-{moment.month:02d}-{moment.day:02d}"


def _top(counter: Counter) -> tuple[str | None, int]:
    if not counter:
        return None, 0
    name, count = min(counter.items(), key=lambda item: (-item[1], item[0]))
    return name, count


def _ctx_tokens(row: dict) -> int:
    tokens = row.get("tokens") if isinstance(row.get("tokens"), dict) else {}
    return sum(_int(tokens.get(key)) for key in ("input", "cache_read", "cache_write"))


def _all_tokens(row: dict) -> int:
    tokens = row.get("tokens") if isinstance(row.get("tokens"), dict) else {}
    return sum(_int(tokens.get(key)) for key in _TOKEN_KEYS)


def _heartbeat(home: Path, now: float) -> dict:
    beat = _read_json(Path(home) / HEARTBEAT_FILE)
    last = beat.get("last_harvest") if _number(beat.get("last_harvest")) else None
    tick = beat.get("last_plugin_tick") if _number(beat.get("last_plugin_tick")) else None
    error = beat.get("last_error") if isinstance(beat.get("last_error"), str) and beat.get("last_error") else None
    db_ok = beat.get("db_ok") is True
    age = max(0, int(now - last)) if last is not None else None
    alive = bool(last is not None and age <= DAY and not error and db_ok)
    source = "plugin" if (tick is not None and now - tick <= DAY) else ("cli" if last is not None else "none")
    return {"alive": alive, "last_harvest": last, "age_seconds": age, "last_error": error, "source": source,
            "db_ok": db_ok}


def _num(row: dict, key: str) -> float:
    value = row.get(key)
    return value if _number(value) else 0


def session_signals(home: Path, now: float | None = None, improvements: list[dict] | None = None, *,
                    days: int = WINDOW_DAYS) -> dict:
    """What the harvested sessions say should improve over the last `days` days (see the module doc)."""
    now = time.time() if now is None else float(now)
    since = now - days * DAY
    rows = load_sessions(home)
    window = [row for row in rows if since <= row["updated"] <= now + 1]
    earlier = [row for row in rows if row["updated"] < since]
    improvements = [item for item in (improvements or []) if isinstance(item, dict)]
    cutoffs: dict[str, float | None] = {}

    def agent_of(row: dict) -> str:
        return _agent(row.get("agent"))

    def live(row: dict) -> bool:
        agent = agent_of(row)
        if agent not in cutoffs:
            cutoffs[agent] = _cutoff(improvements, agent)
        return cutoffs[agent] is None or row["updated"] > cutoffs[agent]

    work = [row for row in window if row.get("is_qa_only") is not True]
    active = [row for row in work if live(row)]

    # 1. tool errors and failed sessions
    failing = [row for row in active if _num(row, "tool_error_streak") >= 3 or _num(row, "assistant_errors") >= 2
               or row.get("idle_outcome") in ("failed", "interrupted")]
    by_agent = Counter(agent_of(row) for row in failing)
    top_agent, top_count = _top(by_agent)
    tools: Counter[str] = Counter()
    for row in failing:
        if agent_of(row) == top_agent and isinstance(row.get("tool_error_by_tool"), dict):
            tools.update({str(k): int(v) for k, v in row["tool_error_by_tool"].items() if _number(v)})
    tool_errors = {"count": top_count, "threshold": TOOL_ERROR_SESSIONS, "due": top_count >= TOOL_ERROR_SESSIONS,
                   "top_agent": top_agent, "top_tool": _top(tools)[0]}

    # 2. cache and compaction (skip low-cache alerts for models/agents that never use prompt caching)
    baseline: dict[str, float | None] = {}
    # An agent uses prompt caching when at least half of its sessions show cache use (one stray hit proves nothing).
    seen: Counter[str] = Counter()
    cached: Counter[str] = Counter()
    for row in window + earlier:
        toks = row.get("tokens") if isinstance(row.get("tokens"), dict) else {}
        seen[agent_of(row)] += 1
        if (_num(toks, "cache_read") > 0 or _num(toks, "cache_write") > 0
                or (_number(row.get("cache_share")) and row["cache_share"] > 0)):
            cached[agent_of(row)] += 1
    caching_agents = {agent for agent, count in cached.items() if count * 2 >= seen[agent]}
    for agent in {agent_of(row) for row in active}:
        baseline[agent] = _median([row["cache_share"] for row in earlier if agent_of(row) == agent
                                   and _number(row.get("cache_share"))])

    def cache_bad(row: dict) -> bool:
        share = row.get("cache_share") if _number(row.get("cache_share")) else None
        agent = agent_of(row)
        base = baseline.get(agent)
        uses_cache = agent in caching_agents
        return (_num(row, "compactions") >= 2
                or (uses_cache and share is not None and share < CACHE_LOW and _ctx_tokens(row) >= CACHE_MIN_TOKENS)
                or (uses_cache and share is not None and base is not None and base - share >= CACHE_DROP))

    caching = Counter(agent_of(row) for row in active if cache_bad(row))
    cache_agent, cache_count = _top(caching)
    shares = [row["cache_share"] for row in work if _number(row.get("cache_share"))
              and agent_of(row) in caching_agents
              and (cache_agent is None or agent_of(row) == cache_agent)]
    median_share = _median(shares)
    cache_compaction = {"count": cache_count, "threshold": CACHE_SESSIONS, "due": cache_count >= CACHE_SESSIONS,
                        "top_agent": cache_agent,
                        "median_cache_share": None if median_share is None else round(median_share, 4)}

    # 3. cost outliers, every agent with enough sessions (ignore $0 baselines so free/empty rows don't make 3*0=0)
    outliers: Counter[str] = Counter()
    groups: dict[str, list[dict]] = {}
    for row in window:
        groups.setdefault(agent_of(row), []).append(row)
    for agent, group in groups.items():
        if len(group) < COST_MIN_SESSIONS:
            continue
        paid = [row for row in group if _num(row, "cost") > 0]
        if len(paid) < COST_MIN_SESSIONS:
            continue
        median_cost = _median([_num(row, "cost") for row in paid]) or 0.0
        median_cpt = _median([_num(row, "cost") / row["turns"] for row in paid
                              if _number(row.get("turns")) and row["turns"] > 0]) or 0.0
        for row in group:
            cost, turns = _num(row, "cost"), _num(row, "turns")
            cost_hit = median_cost > 0 and cost >= 3 * median_cost
            cpt_hit = median_cpt > 0 and turns > 0 and cost / turns >= 3 * median_cpt
            if live(row) and cost >= COST_FLOOR and (cost_hit or cpt_hit):
                outliers[agent] += 1
    total_outliers = sum(outliers.values())
    cost_outliers = {"count": total_outliers, "threshold": COST_OUTLIERS, "due": total_outliers >= COST_OUTLIERS,
                     "top_agent": _top(outliers)[0]}

    # 4. delegation
    over_solo = sum(row.get("over_solo") is True for row in active)
    unverified = sum(row.get("unverified_impl") is True for row in active)
    delegation = {"over_solo": over_solo, "unverified_impl": unverified, "threshold": DELEGATION_SESSIONS,
                  "due": over_solo >= DELEGATION_SESSIONS or unverified >= DELEGATION_SESSIONS}

    triggers = {"tool_errors": tool_errors, "cache_compaction": cache_compaction, "cost_outliers": cost_outliers,
                "delegation": delegation}
    reasons = [name for name, trigger in triggers.items() if trigger["due"]]

    today = _day(now)
    day_names = [_day(now - offset * DAY) for offset in range(days - 1, -1, -1)]
    daily = {name: {"day": name, "sessions": 0, "cost": 0.0, "tokens": 0, "_read": 0, "_ctx": 0, "errors": 0}
             for name in day_names}
    for row in window:
        entry = daily.get(_day(row["updated"]))
        if entry is None:
            continue
        tokens = row.get("tokens") if isinstance(row.get("tokens"), dict) else {}
        entry["sessions"] += 1
        entry["cost"] += _num(row, "cost")
        entry["tokens"] += _all_tokens(row)
        entry["_read"] += _int(tokens.get("cache_read"))
        entry["_ctx"] += _ctx_tokens(row)
        entry["errors"] += int(_num(row, "tool_errors") + _num(row, "assistant_errors"))
    series = []
    for name in day_names:
        entry = daily[name]
        series.append({"day": name, "sessions": entry["sessions"], "cost": round(entry["cost"], 4),
                       "tokens": entry["tokens"],
                       "cache_share": round(entry["_read"] / entry["_ctx"], 4) if entry["_ctx"] > 0 else None,
                       "errors": entry["errors"]})

    agents = {}
    for agent, group in sorted(groups.items()):
        shares = [row["cache_share"] for row in group if _number(row.get("cache_share"))]
        agents[agent] = {
            "sessions": len(group),
            "tool_error_sessions": sum(_num(row, "tool_errors") > 0 for row in group),
            "failed_sessions": sum(row.get("idle_outcome") in ("failed", "interrupted") for row in group),
            "avg_cache_share": round(sum(shares) / len(shares), 4) if shares else None,
            "compactions": int(sum(_num(row, "compactions") for row in group)),
            "total_cost": round(sum(_num(row, "cost") for row in group), 4),
        }

    hosts = Counter(CLAUDE_HOST if row.get("host") == CLAUDE_HOST else OPENCODE_HOST for row in window)
    return {
        "total_14d": len(window),
        "hosts": {OPENCODE_HOST: hosts[OPENCODE_HOST], CLAUDE_HOST: hosts[CLAUDE_HOST]},
        "today": sum(_day(row["updated"]) == today for row in window),
        "qa_only_14d": sum(row.get("is_qa_only") is True for row in window),
        "in_graph_14d": sum(row.get("in_graph") is True for row in window),
        "heartbeat": _heartbeat(home, now),
        "due": bool(reasons), "due_reasons": reasons, "triggers": triggers, "daily": series, "agents": agents,
    }


def _improvements(home: Path) -> list[dict]:
    found = []
    for line in (_read_bytes(Path(home) / "improvements.jsonl") or b"").splitlines():
        try:
            item = json.loads(line)
        except ValueError:
            continue
        if isinstance(item, dict) and _number(item.get("time")):
            found.append(item)
    return found


def default_home() -> Path:
    from .outputs import edit_home
    return edit_home(None)


def status_report(home: Path | None = None, now: float | None = None, improvements: list[dict] | None = None) -> dict:
    """`session_signals` for a home (default: the active preset's memory folder), silenced by its improvements."""
    home = Path(home).expanduser() if home is not None else default_home()
    return session_signals(home, now, _improvements(home) if improvements is None else improvements)


def _ago(seconds: int | None) -> str:
    if seconds is None:
        return "never"
    for size, unit in ((DAY, "d"), (3600, "h"), (60, "m")):
        if seconds >= size:
            return f"{seconds // size}{unit} ago"
    return f"{seconds}s ago"


def signal_lines(report: dict) -> list[str]:
    """The lines `record` and `signals` print: each due trigger, and a stopped harvester (nothing otherwise)."""
    lines = []
    triggers = report.get("triggers") or {}
    days = f"{WINDOW_DAYS} days"
    tool = triggers.get("tool_errors") or {}
    if tool.get("due"):
        extra = f" (most errors: {tool['top_tool']})" if tool.get("top_tool") else ""
        lines.append(f"improvement due: sessions: {tool.get('top_agent')} had {tool.get('count')} sessions with "
                     f"tool error streaks, errors or failed endings in {days}{extra}")
    cache = triggers.get("cache_compaction") or {}
    if cache.get("due"):
        share = cache.get("median_cache_share")
        extra = f" (median cache share {share:.0%})" if _number(share) else ""
        lines.append(f"improvement due: sessions: {cache.get('top_agent')} had {cache.get('count')} sessions with "
                     f"repeated compactions or a low prompt-cache share in {days}{extra}")
    cost = triggers.get("cost_outliers") or {}
    if cost.get("due"):
        lines.append(f"improvement due: sessions: {cost.get('count')} sessions cost 3x their agent's median in "
                     f"{days} (most: {cost.get('top_agent')})")
    delegation = triggers.get("delegation") or {}
    if delegation.get("due"):
        lines.append(f"improvement due: sessions: delegation: {delegation.get('over_solo')} large changes done "
                     f"without a subagent, {delegation.get('unverified_impl')} implementer runs with no verifier "
                     f"in {days}")
    beat = report.get("heartbeat") or {}
    if beat.get("last_harvest") is not None and not beat.get("alive"):
        why = beat.get("last_error") or f"last harvest {_ago(beat.get('age_seconds'))}"
        lines.append(f"session harvest: not running ({why}); run `agentgraph harvest`")
    return lines


def format_status(report: dict, *, unicode: bool = False, color: bool = False) -> str:
    """The `--status` text: a header, the session counts, and one aligned meter per trigger. Counters only: no
    paths, titles or text. `unicode` draws the meters with block characters (else ASCII); `color` adds ANSI."""
    beat = report.get("heartbeat") or {}
    state = "alive" if beat.get("alive") else ("never run" if beat.get("last_harvest") is None else "stale")
    if beat.get("last_error"):
        state = f"error: {beat['last_error']}"
    lines = [
        f"harvest: {state}, last {_ago(beat.get('age_seconds'))} via {beat.get('source', 'none')}"
        + ("" if beat.get("db_ok", True) or beat.get("last_harvest") is None else ", database not readable"),
        f"sessions: {report.get('total_14d', 0)} in {WINDOW_DAYS} days, {report.get('today', 0)} today, "
        f"{report.get('qa_only_14d', 0)} questions only, {report.get('in_graph_14d', 0)} in a task graph",
    ]
    hosts = report.get("hosts") or {}
    if hosts.get(CLAUDE_HOST):
        lines.append(f"  hosts: OpenCode {hosts.get(OPENCODE_HOST, 0)}, Claude Code {hosts.get(CLAUDE_HOST, 0)}")
    triggers = report.get("triggers") or {}
    rows = []  # (name, count, threshold, detail, due)
    for name in ("tool_errors", "cache_compaction", "cost_outliers"):
        trigger = triggers.get(name) or {}
        rows.append((name, trigger.get("count", 0), trigger.get("threshold"),
                     f"top {trigger['top_agent']}" if trigger.get("top_agent") else "", bool(trigger.get("due"))))
    delegation = triggers.get("delegation") or {}
    over, unverified = delegation.get("over_solo") or 0, delegation.get("unverified_impl") or 0
    rows.append(("delegation", max(over, unverified), delegation.get("threshold"),
                 f"over_solo {over}, unverified_impl {unverified}", bool(delegation.get("due"))))
    ratio = max((len(f"{count}/{limit}") for _, count, limit, _, _ in rows), default=0)
    for name, count, limit, detail, due in rows:
        meter = bar(count if _number(count) else 0, limit if _number(limit) else 0, 10, unicode)
        meter = paint(meter, HOT if due else OK if count else DIM, color)
        flag = paint("DUE", HOT, color) if due else "   "
        lines.append(f"  {name:<16}  {meter}  {f'{count}/{limit}':<{ratio}}  {flag}  {detail}".rstrip())
    due_lines = signal_lines(report)
    lines += due_lines if due_lines else ["sessions: nothing due"]
    return "\n".join(lines)


def _format_harvest(result: dict) -> str:
    if not result["db_ok"]:
        return f"harvest: database not read ({result['last_error']}); nothing changed"
    lines = []
    for home, counts in result["homes"].items():
        name = Path(home).name
        if counts.get("error"):
            lines.append(f"harvest {name}: not written ({counts['error']})")
            continue
        lines.append(f"harvest {name}: scanned {counts['scanned']}, added {counts['added']}, updated "
                     f"{counts['updated']}, skipped {counts['skipped_errors']}, {counts['total_sessions']} kept")
    if result.get("partial"):
        lines.append("harvest: time budget reached; the next run continues")
    return "\n".join(lines) or "harvest: nothing to do"


def main(argv: list[str] | None = None) -> int:
    osfs.utf8_stdout()
    parser = argparse.ArgumentParser(prog="agentgraph harvest", description=__doc__.splitlines()[0])
    parser.add_argument("--home", type=Path, help="put every session in this memory home (default: $AGENTGRAPH_HOME, "
                                                  "else each preset's memory folder)")
    parser.add_argument("--db", type=Path, help="the OpenCode database (read-only)")
    parser.add_argument("--claude-dir", type=Path, metavar="PATH",
                        help="the Claude Code folder whose projects/ transcripts are read too (read-only; default: "
                             "$CLAUDE_CONFIG_DIR, else ~/.claude)")
    parser.add_argument("--no-claude", action="store_true", help="read no Claude Code transcripts")
    parser.add_argument("--status", action="store_true", help="print the signals and the heartbeat; harvest nothing")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--quiet", action="store_true", help="print nothing after a harvest")
    parser.add_argument("--backfill-days", type=float, default=WINDOW_DAYS, help="days read on the first run")
    parser.add_argument("--time-budget", type=float, default=TIME_BUDGET, metavar="SECONDS",
                        help=f"seconds of database reading per run (default {TIME_BUDGET:g}); a longer backfill continues next run")
    parser.add_argument("--plugin-tick", action="store_true", help="mark this run as the plugin's")
    args = parser.parse_args(argv)
    if args.backfill_days <= 0 or not math.isfinite(args.backfill_days):
        parser.error("--backfill-days must be a positive number")
    if args.time_budget <= 0 or not math.isfinite(args.time_budget):
        parser.error("--time-budget must be a positive number")
    home = args.home
    if home is None and os.environ.get("AGENTGRAPH_HOME"):
        home = Path(os.environ["AGENTGRAPH_HOME"])
    if args.status:
        report = status_report(home)
        if args.json:
            print(json.dumps(report, allow_nan=False))
        else:
            print(format_status(report, unicode=use_unicode(), color=use_color()))
        return 0
    result = harvest(home, db_path=args.db, backfill_days=args.backfill_days, plugin_tick=args.plugin_tick,
                     time_budget=args.time_budget, claude_dir=args.claude_dir, claude=not args.no_claude)
    if args.json:
        print(json.dumps(result, allow_nan=False))
    elif not args.quiet:
        print(_format_harvest(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
