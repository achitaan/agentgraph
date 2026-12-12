"""Where one chat's money went: warm turns, cold turns and their causes, and
what a smaller context or a longer cache lifetime would have cost instead.

A turn is "cold" when most of its context was written to the provider's prompt
cache instead of read from it: the cache had expired or no longer matched, so
the whole conversation was paid for again at the write price.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import statistics
import sys
import textwrap
import time
from bisect import bisect_right
from contextlib import closing
from pathlib import Path

from . import sources

# Price of each kind of token relative to a plain input token (Anthropic's published ratios).
READ, WRITE_5M, WRITE_1H, OUTPUT = 0.1, 1.25, 2.0, 5.0
CACHE_MINUTES = 5.0            # the default cache lifetime
COLD_TOKENS = 50_000           # a cold turn writes at least this much, and more than it reads
KEPT_AFTER_COMPACTION = 40_000  # summary plus the recent conversation kept beside it
SUMMARY_OUTPUT = 4_000
BANDS = ((0, 100_000), (100_000, 200_000), (200_000, 400_000), (400_000, 10**9))
CAUSES = ("pause over an hour", "pause over 5 minutes", "settings or model changed", "after compaction", "unexplained",
          "large new content (no miss)", "after a failed request", "context shrank",
          "pause of 3 to 5 minutes")
HIT_SHARE = 0.97               # a turn that read this share of the last context still hit the cache
NEAR_EXPIRY = 3.0              # minutes: from here to the cache lifetime, cold turns are 10 to 15 times as common
SWITCHES = {"system", "model-switched", "agent-switched"}
PAUSE_CAUSES = {"pause over an hour", "pause over 5 minutes"}
CONFIG_PATH = sources.CONFIG_DIR / "opencode.json"
SETTINGS_LOG = Path(__file__).resolve().parent.parent / "cost-settings.jsonl"


def _number(value) -> float:
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def _read_turns(db, session: str) -> list[dict]:
    """The assistant turns of one chat, oldest first. SQLite pulls out only the fields that are
    needed, so the (large) messages are not parsed in Python."""
    # CASE, not AND: SQLite does not stop at the first false term, and json_type fails on invalid JSON.
    ok = "(CASE WHEN type = 'assistant' AND json_valid(data) THEN json_type(data) = 'object' ELSE 0 END)"
    fields = ("cost", "tokens.input", "tokens.cache.read", "tokens.cache.write", "tokens.output",
              "tokens.reasoning", "time.created", "model.id")
    columns = ", ".join(f"CASE WHEN {ok} THEN json_extract(data, '$.{field}') END" for field in fields)
    rows = db.execute(f"SELECT type, {ok}, {columns} FROM session_message WHERE session_id=? ORDER BY seq", (session,)).fetchall()
    turns, between, previous, last, failed = [], set(), None, 0, False
    for kind, valid, cost, tokens_in, read, write, output, reasoning, created, model in rows:
        if kind != "assistant":
            between.add(kind)
            continue
        if not valid:
            continue
        created = _number(created) / 1000
        turn = {
            "cost": _number(cost), "input": int(_number(tokens_in)),
            "read": int(_number(read)), "write": int(_number(write)),
            "output": int(_number(output)) + int(_number(reasoning)),
            "gap": (created - previous) / 60 if previous and created else 0.0, "between": sorted(between),
            "time": created, "model": model if isinstance(model, str) else "",
            # what the turns before left: the context of the last one that billed tokens, and whether the
            # one just before failed without billing any
            "before": last, "failed": failed,
        }
        turns.append(turn)
        failed = _context(turn) == 0
        last = _context(turn) or last
        previous, between = created or previous, set()
    return turns


def _connect(db_path: Path):
    import sqlite3
    return sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=ro", uri=True, timeout=1.0)


# UNION rather than UNION ALL visits a session once, even if a corrupt parent
# chain leads back to the root. Exclude that root from the worker subtotal.
WORKER_TREE = """WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT s.id FROM session_v2 AS s JOIN tree AS t ON s.parent_id=t.id
) """
WORKER_FILTER = "id IN (SELECT id FROM tree WHERE id != ?1)"


def load_turns(session: str | None = None, db_path: Path = sources.DB_PATH) -> tuple[str, list[dict], dict]:
    """The assistant turns of one chat (default: the root chat used most recently), oldest first,
    and the total cost and number of the sessions it started."""
    with closing(_connect(db_path)) as db:
        if session is None:
            row = db.execute("SELECT id FROM session_v2 WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT 1").fetchone()
            if row is None:
                raise SystemExit("no chat found")
            session = row[0]
        turns = _read_turns(db, session)
        workers = db.execute(WORKER_TREE + "SELECT count(*), coalesce(sum(cost), 0) FROM session_v2 WHERE "
                             + WORKER_FILTER, (session,)).fetchone()
    return session, turns, {"sessions": int(workers[0]), "cost": float(workers[1])}


LONG_TURNS, LONG_COST = 300, 25.0
UNREPORTED = "compaction and other calls not stored as messages"


def _model_name(value) -> str:
    """The model id of a session_v2.model cell (a JSON object with an id, or a plain name)."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return value or "unknown"
    if isinstance(value, dict) and isinstance(value.get("id"), str):
        return value["id"]
    return "unknown"


def _session_row(db, session: str, billed, agent, model) -> dict:
    """One session: what it was billed, what its messages add up to, and the difference."""
    turns = _read_turns(db, session)
    counts = dict(db.execute("SELECT type, count(*) FROM session_message WHERE session_id=? AND type IN ('user', 'compaction') GROUP BY type",
                             (session,)).fetchall())
    billed = _number(billed)
    messages = sum(turn["cost"] for turn in turns)
    return {
        "id": session, "agent": agent if isinstance(agent, str) and agent else "unknown", "model": _model_name(model),
        "turns": len(turns), "billed": billed, "messages": messages, "unreported": billed - messages,
        "cold_turns": sum(is_cold(turn) for turn in turns), "user_messages": int(counts.get("user", 0)),
        "compactions": int(counts.get("compaction", 0)),
    }


def _sum_rows(rows: list[dict]) -> dict:
    return {"sessions": len(rows), "turns": sum(row["turns"] for row in rows), "billed": sum(row["billed"] for row in rows),
            "messages": sum(row["messages"] for row in rows), "unreported": sum(row["unreported"] for row in rows),
            "cold_turns": sum(row["cold_turns"] for row in rows), "compactions": sum(row["compactions"] for row in rows)}


def _split(rows: list[dict], key: str) -> dict:
    groups: dict[str, list[dict]] = {}
    for row in rows:
        groups.setdefault(row[key], []).append(row)
    ordered = sorted(groups.items(), key=lambda item: -sum(row["billed"] for row in item[1]))
    return {name: {**_sum_rows(part), "per_turn": sum(row["billed"] for row in part) / max(1, sum(row["turns"] for row in part))}
            for name, part in ordered}


def load_billing(session: str, db_path: Path = sources.DB_PATH, long_turns: int = LONG_TURNS, long_cost: float = LONG_COST) -> dict:
    """What the database billed for a chat against what its messages add up to, for the chat itself and
    each worker session it started (session_v2.cost also holds calls that are not messages)."""
    with closing(_connect(db_path)) as db:
        columns = {row[1] for row in db.execute("PRAGMA table_info(session_v2)")}
        agent, model = ("agent" if "agent" in columns else "NULL"), ("model" if "model" in columns else "NULL")
        query = f"SELECT id, cost, {agent}, {model} FROM session_v2 WHERE "
        root = db.execute(query + "id=?", (session,)).fetchone()
        order = " ORDER BY time_created, id" if "time_created" in columns else " ORDER BY id"
        children = db.execute(WORKER_TREE + query + WORKER_FILTER + order, (session,)).fetchall()
        root_row = _session_row(db, *root) if root else _session_row(db, session, 0, None, None)
        rows = [_session_row(db, *child) for child in children]
    root_row.pop("agent"), root_row.pop("model")
    long = sorted((row for row in rows if row["turns"] > long_turns or row["billed"] > long_cost), key=lambda row: -row["billed"])
    return {"root": root_row,
            "workers": {**_sum_rows(rows), "by_agent": _split(rows, "agent"), "by_model": _split(rows, "model"),
                        "long": long, "long_limits": {"turns": long_turns, "cost": long_cost}, "list": rows}}


# ---- the cost settings in force, and how chats cost under each ----

def _default_settings() -> dict:
    return {"compaction_buffer": None, "cache_ttl": {}}


def read_settings(config_path: Path = CONFIG_PATH) -> dict:
    """The settings that change what a chat costs, from OpenCode's config file."""
    settings = _default_settings()
    try:
        config = json.loads(Path(config_path).read_text(encoding="utf-8"))
        if not isinstance(config, dict):
            return settings
    except (OSError, ValueError):
        return settings

    def get(node, *path):
        for key in path:
            node = node.get(key) if isinstance(node, dict) else None
        return node
    buffer = get(config, "compaction", "buffer")
    settings["compaction_buffer"] = buffer if isinstance(buffer, (int, float)) and not isinstance(buffer, bool) else None
    anthropic = get(config, "providers", "anthropic")
    ttl = get(anthropic, "settings", "cache", "ttl")
    if isinstance(ttl, str):
        settings["cache_ttl"]["*"] = ttl
    models = get(anthropic, "models")
    for model, entry in (models.items() if isinstance(models, dict) else ()):
        ttl = get(entry, "settings", "cache", "ttl")
        if isinstance(ttl, str):
            settings["cache_ttl"][model] = ttl
    return settings


def load_history(log_path: Path = SETTINGS_LOG) -> list[dict]:
    """The settings log, oldest first. Lines that are not a time and a settings object are skipped."""
    try:
        lines = Path(log_path).read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    entries = []
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        time_ = entry.get("time") if isinstance(entry, dict) else None
        if isinstance(time_, (int, float)) and not isinstance(time_, bool) and isinstance(entry.get("settings"), dict):
            entries.append({"time": time_, "settings": entry["settings"]})
    return sorted(entries, key=lambda entry: entry["time"])


def note_settings(log_path: Path, settings: dict, when: float) -> bool:
    """Add a line to the settings log when the settings differ from the last line's."""
    history = load_history(log_path)
    if history and history[-1]["settings"] == settings:
        return False
    path = Path(log_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as log:
        log.write(json.dumps({"time": when, "settings": settings}) + "\n")
    return True


def _ttl(turn: dict, settings: dict) -> str | None:
    ttl = settings.get("cache_ttl") or {}
    return ttl.get(turn.get("model", ""), ttl.get("*"))


def _billed(turn: dict, settings: dict) -> float:
    """The estimated real bill: OpenCode records every cache write at the five-minute price."""
    if _ttl(turn, settings) == "1h" and _weight(turn) > 0:
        return turn["cost"] * _weight(turn, WRITE_1H) / _weight(turn)
    return turn["cost"]


def trend(db_path: Path, history: list[dict], *, days: int = 30, min_cost: float = 1.0, now: float | None = None) -> list[dict]:
    """What root chats cost per turn under each period of settings, oldest period first."""
    now = time.time() if now is None else now
    history = sorted(history, key=lambda entry: entry["time"])
    since = [None] + [entry["time"] for entry in history]
    settings = [_default_settings()] + [entry["settings"] for entry in history]
    starts = [entry["time"] for entry in history]
    periods: dict[int, dict] = {}
    with closing(_connect(db_path)) as db:
        # session_v2.time_updated is in milliseconds
        sessions = db.execute("SELECT id, cost FROM session_v2 WHERE parent_id IS NULL AND time_updated >= ? AND cost >= ? ORDER BY time_updated",
                              (int((now - days * 86400) * 1000), min_cost)).fetchall()
        for session, billed in sessions:
            chat = _read_turns(db, session)
            # what the chat was billed beyond its messages is spread over its turns by their cost
            extra, recorded = _number(billed) - sum(turn["cost"] for turn in chat), sum(turn["cost"] for turn in chat)
            for turn in chat:
                index = bisect_right(starts, turn["time"])
                period = periods.setdefault(index, {"turns": [], "chats": set(), "unreported": 0.0})
                period["turns"].append(turn)
                period["chats"].add(session)
                period["unreported"] += extra * (turn["cost"] / recorded if recorded else 1 / len(chat))
    result = []
    for index in sorted(periods):
        turns, config = periods[index]["turns"], settings[index]
        billed = [_billed(turn, config) for turn in turns]
        total = sum(billed)
        cold = [(turn, price) for turn, price in zip(turns, billed) if is_cold(turn)]
        pauses = [(turn, price) for turn, price in cold if cause_of(turn) in PAUSE_CAUSES]
        result.append({
            "since": since[index], "settings": config, "chats": len(periods[index]["chats"]), "turns": len(turns),
            "cost": sum(turn["cost"] for turn in turns), "billed": total, "per_turn": total / len(turns),
            "unreported": periods[index]["unreported"],
            "cold_share": sum(price for _, price in cold) / total if total else 0,
            "pauses": {"turns": len(pauses), "cost": sum(price for _, price in pauses)},
            "context": statistics.median(_context(turn) for turn in turns),
        })
    return result


def describe_settings(settings: dict) -> str:
    buffer = settings.get("compaction_buffer")
    ttl = settings.get("cache_ttl") or {}
    hour = sorted(model for model, value in ttl.items() if value == "1h")
    parts = ["compaction buffer " + (f"{buffer:,}".replace(",", " ") if isinstance(buffer, int) else str(buffer) if buffer is not None else "default"),
             "one-hour cache for " + ", ".join("all models" if model == "*" else model for model in hour) if hour else "five-minute cache"]
    return "; ".join(parts)


def trend_report(periods: list[dict]) -> str:
    if not periods:
        return "no chats with turns in the window"
    blocks = []
    for period in periods:
        started = "before the first recorded change" if period["since"] is None else time.strftime("from %Y-%m-%d %H:%M", time.localtime(period["since"]))
        pauses = period["pauses"]
        blocks.append("\n".join([
            f"{started}: {describe_settings(period['settings'])}",
            f"    {period['chats']} chats, {period['turns']} turns, median context {_k(int(period['context']))}",
            f"    ${period['per_turn']:.3f} a turn (${period['billed']:.2f} billed, ${period['cost']:.2f} recorded), cold share {period['cold_share']:.0%}",
            f"    pauses: {pauses['turns']} turns, ${pauses['cost']:.2f}",
            f"    not stored as messages (est, spread over the turns): ${period['unreported']:.2f}"]))
    return "\n\n".join(blocks)


def _context(turn: dict) -> int:
    return turn["input"] + turn["read"] + turn["write"]


def _weight(turn: dict, write: float = WRITE_5M) -> float:
    return turn["input"] + READ * turn["read"] + write * turn["write"] + OUTPUT * turn["output"]


def is_cold(turn: dict) -> bool:
    return turn["write"] >= COLD_TOKENS and turn["write"] > turn["read"]


def cause_of(turn: dict) -> str:
    if "compaction" in turn["between"]:
        return "after compaction"
    if turn["gap"] > 60:
        return "pause over an hour"
    if turn["gap"] > CACHE_MINUTES:
        return "pause over 5 minutes"
    if SWITCHES & set(turn["between"]):
        return "settings or model changed"
    before = turn.get("before", 0)
    if before and turn["read"] >= HIT_SHARE * before:
        return "large new content (no miss)"   # the whole last context was read: the write is new text
    if turn.get("failed"):
        return "after a failed request"
    if before and _context(turn) < before:
        return "context shrank"
    return "pause of 3 to 5 minutes" if turn["gap"] >= NEAR_EXPIRY else "unexplained"


def _capped(turn: dict, cap: int) -> dict:
    size = _context(turn)
    if size <= cap:
        return turn
    share = cap / size
    return {**turn, **{key: turn[key] * share for key in ("input", "read", "write")}}


def _kept_warm(turn: dict) -> dict:
    """With a one-hour cache, a pause of 5 to 60 minutes reads the context instead of writing it again."""
    if is_cold(turn) and cause_of(turn) == "pause over 5 minutes":
        return {**turn, "read": turn["read"] + turn["write"], "write": 0}
    return turn


def analyse(turns: list[dict], cap: int = 250_000) -> dict:
    total = sum(turn["cost"] for turn in turns)
    cold = [turn for turn in turns if is_cold(turn)]
    causes = {name: {"turns": 0, "cost": 0.0} for name in CAUSES}
    for turn in cold:
        entry = causes[cause_of(turn)]
        entry["turns"] += 1
        entry["cost"] += turn["cost"]
    bands = []
    for low, high in BANDS:
        part = [turn for turn in turns if low <= _context(turn) < high]
        if part:
            bands.append({"from": low, "to": high, "turns": len(part), "cost": sum(turn["cost"] for turn in part)})

    def rescaled(change, write=WRITE_5M) -> float:
        """Each turn's recorded cost, scaled by how its priced tokens would change."""
        return sum(turn["cost"] * _weight(change(turn), write) / _weight(turn) for turn in turns if _weight(turn) > 0)

    # Earlier compaction means more summaries: one per (cap - kept) tokens of growth.
    growth = sum(max(0, _context(b) - _context(a)) for a, b in zip(turns, turns[1:]))
    largest = max((_context(turn) for turn in turns), default=0)
    compactions = 0 if largest <= cap else max(0, growth // max(1, cap - KEPT_AFTER_COMPACTION)
                                               - sum("compaction" in turn["between"] for turn in turns))
    weight = sum(_weight(turn) for turn in turns)
    summaries = compactions * (READ * cap + OUTPUT * SUMMARY_OUTPUT + WRITE_5M * KEPT_AFTER_COMPACTION) * (total / weight if weight else 0)
    return {
        "cost": total, "turns": len(turns),
        "warm": {"turns": len(turns) - len(cold), "cost": total - sum(turn["cost"] for turn in cold)},
        "cold": {"turns": len(cold), "cost": sum(turn["cost"] for turn in cold)},
        "causes": {name: entry for name, entry in causes.items() if entry["turns"]},
        "bands": bands, "largest_context": largest,
        "what_if": {
            "cap": cap, "extra_compactions": compactions,
            "compact_at_cap": rescaled(lambda turn: _capped(turn, cap)) + summaries,
            "one_hour_cache": rescaled(_kept_warm, WRITE_1H),
            "both": rescaled(lambda turn: _kept_warm(_capped(turn, cap)), WRITE_1H) + summaries,
        },
    }


def _k(tokens: int) -> str:
    return f"{tokens // 1000}k"


def report(session: str, result: dict, workers: dict, billing: dict | None = None) -> str:
    def line(label, entry, indent=4):
        each = entry["cost"] / entry["turns"] if entry["turns"] else 0
        return f"{' ' * indent}{label:<{40 - indent}}{entry['turns']:>5} turns  ${entry['cost']:>8.2f}  ${each:.2f} a turn"
    total = result["cost"]
    lines = [f"{session}: ${total:.2f} over {result['turns']} turns, largest context {_k(result['largest_context'])}"
             + (f"; its {workers['sessions']} worker sessions cost ${workers['cost']:.2f} more" if workers["sessions"] else ""),
             "", "Where it went", line("warm (context read from the cache)", result["warm"]),
             line("cold (context written again)", result["cold"])]
    lines += [line(name, entry, 6) for name, entry in result["causes"].items()]
    lines += ["", "By context size"]
    lines += [line(("over " + _k(band["from"])) if band["to"] >= 10**9 else f"{_k(band['from'])} to {_k(band['to'])}", band) for band in result["bands"]]
    what = result["what_if"]
    lines += ["", "What the same chat would have cost (estimates from the recorded tokens)"]
    for label, key in ((f"compaction at {_k(what['cap'])} ({what['extra_compactions']} more summaries)", "compact_at_cap"),
                       ("one-hour cache", "one_hour_cache"), ("both", "both")):
        lines.append(f"    {label:<47}${what[key]:>8.2f}  {'saves' if what[key] <= total else 'adds'} ${abs(total - what[key]):.2f}")
    if billing:
        lines += _billing_lines(billing)
    return "\n".join(lines)


def _billing_lines(billing: dict) -> list[str]:
    root, workers = billing["root"], billing["workers"]

    def sums(label, entry):
        return (f"    {label:<8}billed ${entry['billed']:>8.2f} = messages ${entry['messages']:>8.2f} + not in messages ${entry['unreported']:>7.2f}"
                f"  ({entry['compactions']} compactions)")
    lines = ["", f"Billed against stored messages (the difference is {UNREPORTED})",
             sums("chat", root), sums("workers", workers)]

    def table(title, groups):
        out = ["", title, f"    {'':<28}{'sessions':>8}{'turns':>7}{'billed':>10}{'messages':>10}{'a turn':>8}{'cold':>6}"]
        for name, entry in groups.items():
            out.append(f"    {name[:27]:<28}{entry['sessions']:>8}{entry['turns']:>7}  ${entry['billed']:>7.2f}  ${entry['messages']:>7.2f}"
                       f" ${entry['per_turn']:>6.3f}{entry['cold_turns']:>6}")
        return out
    if workers["sessions"]:
        lines += table("Worker sessions by agent", workers["by_agent"]) + table("Worker sessions by model", workers["by_model"])
        limits, long = workers["long_limits"], workers["long"]
        lines += ["", f"Long worker sessions (over {limits['turns']} turns or ${limits['cost']:g}): {len(long)}, ${sum(row['billed'] for row in long):.2f} billed"
                  + (f" of ${workers['billed']:.2f}" if workers["billed"] else "")]
        lines += [f"    {row['id']}  {row['agent']:<12}{row['model'][:20]:<21}{row['turns']:>5} turns  ${row['billed']:>7.2f}"
                  f"  {row['user_messages']} user messages  {row['compactions']} compactions" for row in long]
    return lines


# ---- `--outliers`: which sessions cost far more than their agent's usual, and why (warn-only) ----

OUTLIER_TIMES = 2.0          # a session at this multiple of its agent's median cost is a cost outlier
OUTLIER_MIN_SESSIONS = 3     # an agent needs this many priced sessions for a median
OUTLIER_MIN_COST = 0.10      # dollars: a session under this is never a cost outlier
HIGH_CONTEXT, HIGH_TURNS = 150_000, 100
COLD_SHARE, COLD_MIN_CONTEXT = 0.75, 20_000  # a cache share under 75% once the context is past 20k tokens
DRIFT_COMPACTIONS = 2
ERROR_STREAK, ERROR_COUNT = 3, 5
OUTLIER_DAYS = 30            # sessions read from the database: those updated in the last N days
FLAGS = ("cost_outlier", "high_context", "cold_cache", "prefix_drift", "tool_error_streak")
_LABEL = re.compile(r"[^A-Za-z0-9._/#:+-]")


def _label(value, size: int = 48) -> str:
    """A model, agent or tool name as it may be printed: ASCII letters, digits and ._/#:+- only, cut to `size`."""
    text = _LABEL.sub("", value if isinstance(value, str) else "")[:size]
    return text or "unknown"


def _finite(value, default: float = 0.0) -> float:
    """`value` as a finite float; `default` for anything else (None, text, a bool, NaN or Infinity from a JSON line)."""
    if isinstance(value, bool):
        return default
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return number if math.isfinite(number) else default


def _plain_row(item: dict) -> dict | None:
    """A session as the outliers read it, from a `sessions.jsonl` row or a database row; None without an id."""
    sid = item.get("session_id") if isinstance(item.get("session_id"), str) else item.get("id")
    if not isinstance(sid, str) or not sid:
        return None
    tokens = item.get("tokens") if isinstance(item.get("tokens"), dict) else {}
    errors = item.get("tool_error_by_tool") if isinstance(item.get("tool_error_by_tool"), dict) else {}
    counted = [(name, _finite(count)) for name, count in errors.items()]
    top = max(((name, count) for name, count in counted if count > 0), key=lambda pair: pair[1], default=None)
    share = _finite(item.get("cache_share"), None)
    return {"id": _label(sid, 64), "agent": _label(item.get("agent")), "model": _label(item.get("model"), 64),
            "cost": _finite(item.get("cost")), "turns": int(_finite(item.get("turns"))),
            "peak_context": int(_finite(item.get("peak_context"))), "compactions": int(_finite(item.get("compactions"))),
            "cache_share": share, "tool_errors": int(_finite(item.get("tool_errors"))),
            "tool_error_streak": int(_finite(item.get("tool_error_streak"))), "top_tool": _label(top[0], 32) if top else None,
            "tokens": {name: int(_finite(tokens.get(name))) for name in ("input", "output", "reasoning", "cache_read", "cache_write")}}


def harvested_rows(home: Path) -> list[dict]:
    from . import harvest
    return [row for row in (_plain_row(item) for item in harvest.load_sessions(Path(home))) if row]


def database_rows(db_path: Path, days: int = OUTLIER_DAYS, now: float | None = None) -> list[dict]:
    """The priced sessions of the database updated in the last `days` days, with the counts the harvester keeps (read-only)."""
    from . import harvest
    since = (time.time() if now is None else now) - days * 86400
    rows = []
    with closing(_connect(db_path)) as db:
        tables = harvest._tables(db)
        if "session_v2" not in tables:
            return []
        for raw in harvest._session_rows(db):
            updated = harvest._seconds(raw.get("time_updated"))
            if updated is None or updated < since or not _finite(raw.get("cost")) > 0:
                continue
            sid = raw["id"]
            turns = compactions = peak = 0
            tools: list[tuple] = []
            if "session_message" in tables:
                found = db.execute(harvest._MESSAGES, (sid,)).fetchone()
                turns, compactions, peak = int(_finite(found[0])), int(_finite(found[2])), int(_finite(found[4]))
                if "session_part" in tables:
                    tools += db.execute(harvest._PART_TOOLS, (sid,)).fetchall()
                tools += db.execute(harvest._CONTENT_TOOLS, (sid,)).fetchall()
            tools.sort(key=lambda item: (_finite(item[0]), _finite(item[1])))
            errors: dict[str, int] = {}
            streak = longest = 0
            for _seq, _ordinal, name, state in tools:
                if state == "error":
                    name = harvest._tool_name(name)
                    errors[name] = errors.get(name, 0) + 1
                    streak += 1
                    longest = max(longest, streak)
                else:
                    streak = 0
            tokens = {name: int(_finite(raw.get(f"tokens_{name}"))) for name in ("input", "output", "reasoning", "cache_read", "cache_write")}
            context = tokens["input"] + tokens["cache_read"] + tokens["cache_write"]
            row = _plain_row({"id": sid, "agent": harvest._agent(raw.get("agent")), "model": harvest._plain_model(raw.get("model")),
                              "cost": raw.get("cost"), "turns": turns, "peak_context": peak, "compactions": compactions,
                              "cache_share": tokens["cache_read"] / context if context else None, "tool_errors": sum(errors.values()),
                              "tool_error_streak": longest, "tool_error_by_tool": errors, "tokens": tokens})
            if row:
                rows.append(row)
    return rows


def _split_shares(tokens: dict) -> dict | None:
    """Each kind of token's share of the session's priced tokens (cache read 0.1, cache write 1.25, output 5, input 1): an estimate of
    where its dollars went. None without token counts."""
    weights = {"cache_read": READ * tokens.get("cache_read", 0), "cache_write": WRITE_5M * tokens.get("cache_write", 0),
               "output": OUTPUT * (tokens.get("output", 0) + tokens.get("reasoning", 0)), "input": float(tokens.get("input", 0))}
    total = sum(weights.values())
    return {name: round(value / total, 3) for name, value in weights.items()} if total > 0 else None


def outliers(rows: list[dict], limit: int = 15) -> dict:
    """Warn-only forensics over sessions: spend by actual model, each agent's median cost, and the sessions that carry a flag
    (cost_outlier, high_context, cold_cache, prefix_drift, tool_error_streak), the dearest first, at most `limit` of them."""
    rows = [{**row, "cost": _finite(row.get("cost"))} for row in rows if row]  # a NaN or Infinity never reaches a median
    total = sum(row["cost"] for row in rows)
    by_model: dict[str, list[dict]] = {}
    by_agent: dict[str, list[float]] = {}
    for row in rows:
        by_model.setdefault(row["model"], []).append(row)
        if row["cost"] > 0:
            by_agent.setdefault(row["agent"], []).append(row["cost"])
    medians = {agent: statistics.median(costs) for agent, costs in by_agent.items() if len(costs) >= OUTLIER_MIN_SESSIONS}
    models = [{"model": name, "sessions": len(part), "cost": round(sum(r["cost"] for r in part), 4),
               "share": round(sum(r["cost"] for r in part) / total, 4) if total else 0.0,
               "median": round(statistics.median(r["cost"] for r in part), 4),
               "turns": sum(r["turns"] for r in part)}
              for name, part in sorted(by_model.items(), key=lambda item: -sum(r["cost"] for r in item[1]))]
    flagged, counts = [], {name: 0 for name in FLAGS}
    for row in rows:
        flags, median = [], medians.get(row["agent"])
        ratio = row["cost"] / median if median else None
        times = None if ratio is None else round(ratio, 1)
        if ratio is not None and ratio >= OUTLIER_TIMES and row["cost"] >= OUTLIER_MIN_COST:
            flags.append("cost_outlier")
        if row["peak_context"] > HIGH_CONTEXT or row["turns"] > HIGH_TURNS:
            flags.append("high_context")
        if row["cache_share"] is not None and row["cache_share"] < COLD_SHARE and row["peak_context"] >= COLD_MIN_CONTEXT:
            flags.append("cold_cache")
        if row["compactions"] >= DRIFT_COMPACTIONS:
            flags.append("prefix_drift")
        if row["tool_error_streak"] >= ERROR_STREAK or row["tool_errors"] >= ERROR_COUNT:
            flags.append("tool_error_streak")
        for name in flags:
            counts[name] += 1
        if flags:
            flagged.append({"id": row["id"], "agent": row["agent"], "model": row["model"], "cost": round(row["cost"], 4),
                            "agent_median": None if median is None else round(median, 4), "times_median": times,
                            "split": _split_shares(row["tokens"]), "peak_context": row["peak_context"], "turns": row["turns"],
                            "cache_share": row["cache_share"], "compactions": row["compactions"], "tool_errors": row["tool_errors"],
                            "tool_error_streak": row["tool_error_streak"], "top_tool": row["top_tool"], "flags": flags})
    flagged.sort(key=lambda item: (-item["cost"], item["id"]))
    return {"sessions": len(rows), "cost": round(total, 4), "by_model": models,
            "agent_medians": {agent: round(value, 4) for agent, value in sorted(medians.items())}, "counts": counts,
            "flagged": len(flagged), "flagged_cost": round(sum(item["cost"] for item in flagged), 4), "outliers": flagged[:max(0, limit)],
            "limits": {"times_median": OUTLIER_TIMES, "min_sessions": OUTLIER_MIN_SESSIONS, "min_cost": OUTLIER_MIN_COST,
                       "peak_context": HIGH_CONTEXT, "turns": HIGH_TURNS, "cache_share": COLD_SHARE, "compactions": DRIFT_COMPACTIONS,
                       "tool_error_streak": ERROR_STREAK, "tool_errors": ERROR_COUNT}}


def _why(item: dict) -> str:
    parts = []
    if "cost_outlier" in item["flags"]:
        parts.append(f"cost_outlier {item['times_median']:.1f}x median ${item['agent_median']:.2f}")
    if "high_context" in item["flags"]:
        parts.append(f"high_context peak {_k(item['peak_context'])}, {item['turns']} turns")
    if "cold_cache" in item["flags"]:
        parts.append(f"cold_cache {item['cache_share']:.0%} read")
    if "prefix_drift" in item["flags"]:
        parts.append(f"prefix_drift {item['compactions']} compactions")
    if "tool_error_streak" in item["flags"]:
        parts.append(f"tool_error_streak {item['tool_error_streak']} in a row, {item['tool_errors']} errors"
                     + (f" (top {item['top_tool']})" if item.get("top_tool") else ""))
    return "; ".join(parts)


def outliers_text(found: dict, source: str) -> str:
    """At most 100 columns a line, ASCII only (safe on a cp1252 console)."""
    lines = [f"Cost outliers (warn-only; nothing is stopped): {found['sessions']} sessions, ${found['cost']:.2f}, from {source}"]
    if not found["sessions"]:
        return lines[0] + "\nno sessions to read"
    lines += ["", "Spend by actual model", f"  {'model':<40}{'sessions':>9}{'cost':>11}{'share':>7}{'median':>9}"]
    for entry in found["by_model"][:12]:
        lines.append(f"  {entry['model'][:39]:<40}{entry['sessions']:>9}{'$%.2f' % entry['cost']:>11}{entry['share']:>7.0%}"
                     f"{'$%.2f' % entry['median']:>9}")
    if len(found["by_model"]) > 12:
        lines.append(f"  ... and {len(found['by_model']) - 12} more models")
    counts = ", ".join(f"{name} {count}" for name, count in found["counts"].items())
    lines += [""] + textwrap.wrap(f"Flagged: {found['flagged']} sessions, ${found['flagged_cost']:.2f} ({counts})", width=100,
                                  subsequent_indent="  ", break_on_hyphens=False)
    if found["outliers"]:
        lines.append(f"The dearest {len(found['outliers'])} (cost split is estimated from the token counts):")
    for item in found["outliers"]:
        split = item["split"]
        lines.append(f"  {item['id'][:22]:<23}{item['agent'][:16]:<17}{item['model'][:40]:<41}{'$%.2f' % item['cost']:>10}")
        why = _why(item) + (f"; split in {split['input']:.0%} read {split['cache_read']:.0%} write {split['cache_write']:.0%}"
                            f" out {split['output']:.0%}" if split else "")
        lines += textwrap.wrap(why, width=100, initial_indent="      ", subsequent_indent="      ", break_on_hyphens=False)
    return "\n".join(lines)


def outliers_main(args, db_given: bool) -> int:
    from . import harvest, osfs
    osfs.utf8_stdout()
    home = Path(args.home).expanduser() if args.home else None
    if home is None:
        try:
            home = harvest.default_home()
        except Exception:  # noqa: BLE001 - no home: the database alone
            home = None
    rows, used = {}, []
    if home is not None:
        found = harvested_rows(home)
        if found:
            rows.update((row["id"], row) for row in found)
            used.append("sessions.jsonl")
    if db_given or not rows:
        try:
            found = database_rows(args.db, OUTLIER_DAYS if args.days is None else args.days)
        except Exception as exc:  # noqa: BLE001 - a missing or locked database is reported, never a traceback
            found = []
            if not rows:
                print(f"agentgraph cost --outliers: no harvested sessions and the database cannot be read ({type(exc).__name__})",
                      file=sys.stderr)
        for row in found:
            rows.setdefault(row["id"], row)
        if found:
            used.append("database")
    result = outliers(list(rows.values()), args.limit)
    source = " + ".join(used) or "nothing"
    if args.json:
        print(json.dumps({"source": source, **result}))
    else:
        print(outliers_text(result, source))
    return 0


def note_current_settings(log_path: Path = SETTINGS_LOG, config_path: Path = CONFIG_PATH) -> bool:
    try:
        when = Path(config_path).stat().st_mtime
    except OSError:
        when = time.time()
    return note_settings(log_path, read_settings(config_path), when)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="agentgraph cost", description=__doc__.split("\n\n")[0])
    parser.add_argument("--session", help="chat to read (default: the root chat used most recently)")
    parser.add_argument("--cap", type=int, default=250_000, help="context size to compact at in the what-if (default 250000)")
    parser.add_argument("--db", type=Path, default=None, help="OpenCode session database")
    parser.add_argument("--json", action="store_true", help="print the numbers as JSON")
    parser.add_argument("--long-turns", type=int, default=LONG_TURNS, help="list worker sessions over this many turns (default 300)")
    parser.add_argument("--long-cost", type=float, default=LONG_COST, help="list worker sessions billed over this many dollars (default 25)")
    parser.add_argument("--rollover", action="store_true", help="what other rollover (compaction) points would have cost, from the stored turns")
    parser.add_argument("--threshold", type=int, help="with --rollover: one more context size to try, in tokens")
    parser.add_argument("--cache", action="store_true", help="cache-read share and cold turns per agent")
    parser.add_argument("--growth", action="store_true", help="where context growth comes from, by turn and by tool")
    parser.add_argument("--trend", action="store_true", help="cost per turn of root chats, split by the cost settings in force")
    parser.add_argument("--days", type=int, help="with --trend: chats updated in the last N days (default 30); with --check: the recent window (default 7); with --outliers: database sessions of the last N days (default 30)")
    parser.add_argument("--check", action="store_true", help="has the cost work paid off: the last 7 days against the baseline before the first recorded change, one verdict a line")
    parser.add_argument("--check-log", type=Path, help="with --check: the log that gets one dated row (default ~/.local/share/agentgraph/cost-check/cost-check.jsonl)")
    parser.add_argument("--rollover-log", type=Path, help="with --check: the rollover plugin's log (default ~/.local/share/agentgraph/rollover/rollover.log)")
    parser.add_argument("--settings-log", type=Path, default=SETTINGS_LOG, help="log of the cost settings over time")
    parser.add_argument("--config", type=Path, default=CONFIG_PATH, help="OpenCode config file")
    parser.add_argument("--outliers", action="store_true",
                        help="warn-only forensics: spend by actual model and the sessions far over their agent's median cost, "
                             "with a large context, a cold cache, repeated compactions or tool error streaks")
    parser.add_argument("--home", type=Path, help="with --outliers: the memory home whose sessions.jsonl is read "
                                                   "(default: the active preset's)")
    parser.add_argument("--limit", type=int, default=15, help="with --outliers: sessions listed at most (default 15)")
    args = parser.parse_args(argv)
    db_given = args.db is not None
    args.db = args.db if db_given else sources.DB_PATH
    if args.outliers:
        return outliers_main(args, db_given)
    try:
        note_current_settings(args.settings_log, args.config)
    except Exception:
        pass
    if args.check:
        from . import costcheck
        return costcheck.run(args.db, load_history(args.settings_log), days=costcheck.DAYS if args.days is None else args.days, as_json=args.json,
                             check_log=args.check_log, rollover_log=args.rollover_log)
    if args.trend:
        periods = trend(args.db, load_history(args.settings_log), days=30 if args.days is None else args.days)
        print(json.dumps(periods) if args.json else trend_report(periods))
        return 0
    wanted = {name for name in ("rollover", "cache", "growth") if getattr(args, name)}
    replays = {}
    if wanted:
        from . import costreplay
        thresholds = costreplay.THRESHOLDS + ((args.threshold,) if args.threshold else ())
        chat, sessions, tools = costreplay.load_sessions(args.session, args.db, args.long_turns, args.long_cost, "growth" in wanted)
        replays = costreplay.build(chat, sessions, tools, wanted, thresholds)
        if not args.json:
            print(costreplay.text(chat, replays))
            return 0
    session, turns, workers = load_turns(args.session, args.db)
    result = analyse(turns, max(KEPT_AFTER_COMPACTION * 2, args.cap))
    billing = load_billing(session, args.db, args.long_turns, args.long_cost)
    if args.json:
        print(json.dumps({"session": session, "workers": {**workers, **billing["workers"], "cost": workers["cost"], "sessions": workers["sessions"]},
                          "root": billing["root"], **result, **replays}))
    else:
        print(report(session, result, workers, billing))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
