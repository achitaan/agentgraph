"""Record task runs, feedback and prompt improvements; report their signals."""
from __future__ import annotations

import argparse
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
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from contextlib import closing, contextmanager, suppress
from dataclasses import dataclass, replace
from itertools import groupby
from pathlib import Path

from . import check, cost, harvest, osfs, outputs, sources, strategy
from .contract import FAILURE_KINDS, VERDICTS, TaskGraph, objective_coverage

DUE_RUNS = 5
DUE_FEEDBACK = 2

_RUNS = "runs.jsonl"
_FEEDBACK = "feedback.jsonl"
_FEEDBACK_HANDLED = "feedback-handled.jsonl"
_IMPROVEMENTS = "improvements.jsonl"
_Row = tuple[bytes, dict | None]
_MESSAGE_COUNT = 150
_MESSAGE_LENGTH = 600
_MESSAGE_BUDGET = 30_000
_MESSAGE_ROWS = """
    SELECT m.id, m.time_created, s.title, s.directory, m.data
    FROM session_message AS m JOIN session_v2 AS s ON s.id = m.session_id
    WHERE s.parent_id IS NULL AND m.type = 'user'
"""


def _number(value) -> bool:
    try:
        return type(value) in (float, int) and math.isfinite(value)
    except OverflowError:
        return False


def _strings(value) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _worker_cost(run: dict) -> float | None:
    return run.get("worker_cost", run.get("cost"))  # Read pre-rename ledgers, too.


def _outcome(run: dict) -> str | None:
    return run.get("outcome")


def _tiers(tiers: list[str]) -> list[str]:
    return [agent for agent, _ in groupby(tiers)]


def _valid_cost_sessions(counts) -> bool:
    return (isinstance(counts, dict) and type(counts.get("known")) is int
            and type(counts.get("referenced")) is int and 0 <= counts["known"] <= counts["referenced"])


def _valid_node(node) -> bool:
    return (
        isinstance(node, dict)
        and all(isinstance(node.get(field), str) for field in
                ("id", "type", "agent", "status", "failure_kind", "verdict"))
        and type(node.get("attempts")) is int
        and _strings(node.get("tiers"))
        and all(isinstance(node.get(field), bool) for field in ("escalated", "stalled"))
        and ("incident" not in node or isinstance(node["incident"], dict))
    )


def _valid_run(run: dict) -> bool:
    cost = _worker_cost(run)
    return (
        all(isinstance(run.get(field), str) for field in ("path", "task"))
        and all(_number(run.get(field)) for field in ("updated", "recorded"))
        and _number(run.get("created", 0))
        and (cost is None or _number(cost))
        and ("worker_cost_sessions" not in run or _valid_cost_sessions(run["worker_cost_sessions"]))
        and _outcome(run) in ("passed", "abandoned", None)
        and type(run.get("amendments")) is int
        and _strings(run.get("lessons")) and _strings(run.get("discovered"))
        and isinstance(run.get("nodes"), list) and all(map(_valid_node, run["nodes"]))
    )


def _valid_feedback(item: dict) -> bool:
    return (
        _number(item.get("time")) and isinstance(item.get("text"), str)
        and all(item.get(field) is None or isinstance(item[field], str) for field in ("agent", "task"))
    )


def _valid_improvement(item: dict) -> bool:
    return _number(item.get("time")) and _valid_improvement_fields(item)


def _valid_improvement_fields(item: dict) -> bool:
    return (
        (isinstance(item.get("file"), str) or _strings(item.get("file")))
        and isinstance(item.get("summary"), str) and _strings(item.get("signals", []))
        and (item.get("metric") is None or isinstance(item["metric"], str))
        and ("seen_until" not in item or _number(item["seen_until"]))
        and all(field not in item or _sizes(item[field]) for field in ("size_change", "fixed_chars", "size_actual"))
        and _valid_provenance(item)
        and _valid_change_fields(item)
    )


# Lifecycle of an improvement (a learned entry): `active` (the default when absent), `superseded` (a later entry replaced
# it) or `needs_recheck` (counterevidence or a model change put it in doubt). An entry is marked, never erased.
MEMORY_STATUSES = ("active", "superseded", "needs_recheck")
EVIDENCE_IDS = 500  # ids an improvement row may cite


def _ids(value) -> bool:
    return _strings(value) and len(value) <= EVIDENCE_IDS and all(item and len(item) <= 200 for item in value)


def _valid_provenance(item: dict) -> bool:
    """The optional provenance fields: `status` (MEMORY_STATUSES), `evidence_ids` (the feedback note ids the row consumed,
    or other evidence it cites) and `counterevidence_ids` (evidence against it)."""
    return (item.get("status", "active") in MEMORY_STATUSES
            and all(field not in item or _ids(item[field]) for field in ("evidence_ids", "counterevidence_ids")))


CHANGE_KINDS = ("proposal", "revert", "settings", "install", "other")


def _metric_value(value) -> bool:
    """A metric before or after: nothing, a number, a short text, or a small map of numbers (runs, passes, mean cost...)."""
    return (value is None or isinstance(value, str) or _number(value)
            or (isinstance(value, dict) and all(isinstance(key, str) and (item is None or isinstance(item, str) or _number(item))
                                                for key, item in value.items())))


def _valid_change_fields(item: dict) -> bool:
    """The optional fields of a change row (a proposal applied or reverted, or a change made outside `improve`)."""
    hashes = item.get("files_sha256", {})
    return (
        item.get("kind", "other") in CHANGE_KINDS
        and all(item.get(field) is None or isinstance(item[field], str)
                for field in ("proposal", "by", "by_words", "why", "unit", "source", "verification_status"))
        and isinstance(hashes, dict) and all(isinstance(key, str) and (value is None or isinstance(value, str)) for key, value in hashes.items())
        and all(_metric_value(item.get(field)) for field in ("metric_before", "metric_after"))
        and ("recorded" not in item or _number(item["recorded"]))
    )


def _sizes(value) -> bool:
    """{agent: characters}: a proposal's size change, or the fixed text measured when it was recorded."""
    return isinstance(value, dict) and all(isinstance(k, str) and k and type(v) is int for k, v in value.items())


def _valid_handled(handled) -> bool:
    return isinstance(handled, dict) and bool(handled) and all(
        isinstance(note_id, str) and note_id and isinstance(reason, str) and reason.strip()
        for note_id, reason in handled.items()
    )


def _finite_float(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError("non-finite JSON number")
    return value


def _read(path: Path, valid: Callable[[dict], bool]) -> list[_Row]:
    try:
        stream = path.open("rb")
    except FileNotFoundError:
        return []
    rows = []
    with stream:
        for line in stream:
            try:
                item = json.loads(line, parse_float=_finite_float, parse_constant=_finite_float)
            except (ValueError, RecursionError):
                item = None
            rows.append((line, item if isinstance(item, dict) and valid(item) else None))
    return rows


def _records(rows: list[_Row]) -> list[dict]:
    return [item for _, item in rows if item is not None]


def _feedback_notes(home: Path) -> list[dict]:
    counts: Counter[str] = Counter()
    notes = []
    for line, note in _read(home / _FEEDBACK, _valid_feedback):
        if note is None:
            continue
        # Derive stable IDs without rewriting old lines; distinguish identical notes.
        digest = hashlib.sha256(line.removesuffix(b"\n")).hexdigest()
        counts[digest] += 1
        notes.append({**note, "id": f"{digest}-{counts[digest]}"})
    return sorted(notes, key=lambda item: item["time"])


def _valid_message_checkpoint(item: dict) -> bool:
    through = item.get("messages_through")
    keep = item.get("keep_messages", [])
    return (type(through) is int and 0 <= through < 2**63 and type(item.get("keep_backlog", False)) is bool
            and _strings(keep)
            and len(keep) <= _MESSAGE_COUNT and all(i.startswith("msg:") and len(i) > 4 for i in keep))


def _handled_state(home: Path) -> tuple[set[str], int, list[str], dict]:
    rows = _read(home / _FEEDBACK_HANDLED,
                 lambda row: _valid_handled(row.get("handled")) or _valid_message_checkpoint(row))
    handled: set[str] = set()
    through, keep, latest = -1, [], {}
    for item in _records(rows):
        # Checkpoint-only rows have an empty handled map.
        if _valid_handled(item.get("handled")):
            handled.update(item["handled"])
        if _valid_message_checkpoint(item) and item["messages_through"] >= latest.get("messages_through", -1):
            latest = {k: item[k] for k in ("messages_through", "keep_messages", "keep_backlog") if k in item}
            if not item.get("keep_backlog"):
                through, keep = item["messages_through"], item.get("keep_messages", [])
    return handled, through, keep, latest


def _history(home: Path) -> tuple[list[_Row], list[dict], list[dict]]:
    runs = _read(home / _RUNS, _valid_run)
    improvements = sorted(_records(_read(home / _IMPROVEMENTS, _valid_improvement)), key=lambda item: item["time"])
    return runs, _feedback_notes(home), improvements


@contextmanager
def _lock(home: Path, *, writing: bool):
    if writing:
        home.mkdir(parents=True, exist_ok=True)
    try:
        stream = (home / ".lock").open("a+b" if writing else "rb")
    except FileNotFoundError:
        if writing:
            raise
        yield False  # Reporting must not create or require write access to a lock.
        return
    except OSError as exc:
        if writing:
            raise
        print(f"ledger warning: reading without a lock: {exc!r}", file=sys.stderr)
        yield False
        return
    with stream:
        try:
            osfs.lock(stream.fileno(), shared=not writing)
        except OSError as exc:
            if writing:
                raise
            print(f"ledger warning: reading without a lock: {exc!r}", file=sys.stderr)
            yield False
            return
        yield True


_NOT_PLAIN = "(not a plain name)"


def _shown(name, agent: bool = False) -> str:
    """A task, node or agent name as the text output shows it: only a plain name (handedits.OUTPUT_NAME, AGENT_NAME);
    anything else a graph file says stays out of what an agent reads from `record` and `signals`."""
    from .handedits import AGENT_NAME, OUTPUT_NAME
    return name if isinstance(name, str) and (AGENT_NAME if agent else OUTPUT_NAME).fullmatch(name) else _NOT_PLAIN


def _now(now: float | None) -> float:
    return time.time() if now is None else now


def _line(item: dict) -> bytes:
    return (json.dumps(item, allow_nan=False) + "\n").encode("utf-8")


def _replace(path: Path, rows: list[_Row]) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.writelines(raw for raw, _ in rows)
            stream.flush()
            osfs.fsync(stream.fileno())
            stream.close()
            osfs.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def _append(path: Path, now: float | None, fields: dict) -> dict:
    with _lock(path.parent, writing=True):
        return _append_locked(path, now, fields)


def _append_locked(path: Path, now: float | None, fields: dict) -> dict:
    with path.open("a+b") as stream:
        # A previous incomplete append must not swallow the new record.
        separator = b""
        if stream.seek(0, os.SEEK_END):
            stream.seek(-1, os.SEEK_END)
            if stream.read(1) != b"\n":
                separator = b"\n"
        item = {"time": _now(now), **fields}
        stream.write(separator + _line(item))
        stream.flush()
        osfs.fsync(stream.fileno())
    return item


def _project(path: Path) -> Path:
    return next((parent.parent for parent in path.parents if parent.name == ".opencode"), path.parent)


def _session_ids(graph: TaskGraph) -> set[str]:
    return {node.session for node in graph.nodes if isinstance(node.session, str) and node.session}


def _session_costs(db_path: Path, graphs: list[TaskGraph]) -> dict[str, float]:
    ids = {sid for graph in graphs for sid in _session_ids(graph)}
    if not ids:
        return {}
    first = graphs[0]
    root, children, _ = sources.load_sessions(
        db_path, first.session, str(_project(Path(os.path.abspath(first.path))))
    )
    sessions = ([root] if root else []) + children
    if ids.difference(session.id for session in sessions):
        # Selection warnings do not imply a failed database read. The
        # read-only reader can find references even outside the selected tree.
        try:
            sessions = sources._read_sessions(db_path)
        except Exception:  # Match sources.load_sessions on an unreadable database.
            pass
    costs = {s.id: s.cost for s in sessions if s.id in ids and _number(s.cost) and s.cost >= 0}
    if not costs:
        return costs
    # The session view normalizes NULL costs to zero. Distinguish missing
    # prices from real zero-cost sessions using the same read-only connection.
    try:
        with closing(sources._connect(db_path)) as conn:
            for (sid,) in conn.execute("SELECT id FROM session_v2 WHERE typeof(cost) NOT IN ('integer', 'real')"):
                costs.pop(str(sid), None)
    except (OSError, sqlite3.Error, ValueError):
        return {}
    return costs


def _summary(graph: TaskGraph, now: float, costs: dict[str, float], outcome: str, verifier: dict | None = None) -> dict:
    path = Path(os.path.abspath(graph.path))
    delivered, total = objective_coverage(graph)
    session_ids = _session_ids(graph)
    cost_ids = session_ids & costs.keys()
    cost = sum(costs[sid] for sid in sorted(cost_ids)) if cost_ids else None
    return {
        **({"verifier": verifier} if verifier else {}),
        "path": str(path), "project": str(_project(path)), "task": graph.task,
        "goal": graph.goal, "status": graph.status, "outcome": outcome, "revision": graph.revision,
        "created": graph.created, "updated": graph.updated, "recorded": now,
        "duration": graph.updated - graph.created,
        "nodes_total": len(graph.nodes),
        "nodes_passed": sum(node.status == "passed" for node in graph.nodes),
        "objectives_delivered": delivered, "objectives_total": total,
        "amendments": len(graph.amendments), "lessons": graph.lessons,
        "discovered": [event.note for event in graph.events if event.event == "discovered"],
        "events": dict(Counter(event.event for event in graph.events)),
        "worker_cost": cost if _number(cost) else None,
        "worker_cost_sessions": {"referenced": len(session_ids), "known": len(cost_ids)},
        "observation": strategy.observe(graph, costs),
        "nodes": [
            {"id": n.id, "type": n.type, "agent": n.agent, "status": n.status,
             "attempts": n.attempts, "tiers": n.tiers, "escalated": len(_tiers(n.tiers)) > 1,
             "stalled": n.stalled, "failure_kind": n.failure_kind, "verdict": n.verdict,
             **({"incident": stored} if (stored := _incident_fields(getattr(n, "incident", None))) else {})}
            for n in graph.nodes
        ],
    }


def _incident_fields(incident) -> dict | None:
    """What a run keeps of a node's incident (`contract.INCIDENT_FIELDS`): the failure mode and confidence (fixed
    words), and the owner, first node or edge and detection point when they are plain names. None without a valid mode."""
    from .contract import INCIDENT_CONFIDENCE, INCIDENT_MODES
    from .handedits import AGENT_NAME, OUTPUT_NAME
    if not isinstance(incident, dict) or incident.get("failure_mode") not in INCIDENT_MODES:
        return None
    kept = {"failure_mode": incident["failure_mode"]}
    if incident.get("confidence") in INCIDENT_CONFIDENCE:
        kept["confidence"] = incident["confidence"]
    owner = incident.get("suspected_owner")
    if isinstance(owner, str) and AGENT_NAME.fullmatch(owner):
        kept["suspected_owner"] = owner
    for field in ("first_node_or_edge", "detection_point"):
        value = incident.get(field)
        if isinstance(value, str) and all(OUTPUT_NAME.fullmatch(part) for part in value.split("->")):
            kept[field] = value
    return kept


def _run_key(run: dict) -> tuple[str, float]:
    return run["path"], run.get("created", 0)


def _evidence(run: dict) -> dict:
    return {key: value for key, value in run.items() if key != "recorded"}


def _upsert(rows: list[_Row], recorded: list[dict], notes: list[str]) -> tuple[list[_Row], list[dict], bool]:
    replacements = {_run_key(run): run for run in recorded}
    merged = []
    saved = []
    refused = False
    for raw, old in rows:
        run = replacements.pop(_run_key(old), None) if old is not None else None
        if run is None:
            merged.append((raw, old))
            continue
        if _outcome(old) == "passed" and _outcome(run) == "abandoned":
            notes.append(f"not recorded {_shown(run['task'])}: cannot abandon a run already recorded as passed")
            merged.append((raw, old))
            refused = True
            continue
        if old["updated"] > run["updated"]:
            notes.append(f"not recorded {_shown(run['task'])}: kept newer stored run (updated {old['updated']})")
            merged.append((raw, old))
            continue
        same_update = run["updated"] == old["updated"]
        if run["worker_cost"] is None and _worker_cost(old) is not None:
            run["worker_cost"] = _worker_cost(old)
            # Coverage from an older graph may refer to a different set of workers.
            coverage = old.get("worker_cost_sessions")
            if same_update and coverage and coverage["referenced"] == run["worker_cost_sessions"]["referenced"]:
                run["worker_cost_sessions"] = coverage
                # Losing the session database alone must not erase observations
                # or make an otherwise identical snapshot pending again.
                previous = old.get("observation")
                if isinstance(previous, dict):
                    priced = {k: previous.get(k) for k in ("known_node_cost", "known_verifier_cost",
                                                           "node_cost_incomplete", "verifier_cost_incomplete")}
                    if {**run["observation"], **priced} == previous and _evidence({**run, "observation": previous}) == _evidence(old):
                        run["observation"] = previous
        if _evidence(run) == _evidence(old):
            notes.append(f"not recorded {_shown(run['task'])}: unchanged")
            merged.append((raw, old))
            continue
        merged.append((_line(run), run))
        saved.append(run)
    # An unterminated last line must keep its exact bytes, not absorb a new row.
    insert_at = len(merged) - bool(merged and not merged[-1][0].endswith(b"\n"))
    merged[insert_at:insert_at] = [(_line(run), run) for run in replacements.values()]
    return merged, saved + list(replacements.values()), refused


@dataclass
class _RecordResult:
    runs: list[dict]
    warnings: list[str]
    notes: list[str]
    code: int
    due: dict
    cases_added: int = 0


def record(
    home: Path, now: float | None, graph_dir: Path, *, task: str | None = None,
    db_path: Path = sources.DB_PATH, abandoned: bool = False, rules: check.Rules | None = None,
) -> _RecordResult:
    """Upsert checked passed graphs or one explicitly abandoned graph. A passed graph is checked as `agentgraph check`
    checks it (`check.all_problems`, with `rules`: default the orchestration's structure folder and this home's edit
    log); one `check` rejects is refused with the same messages."""
    if abandoned and not task:
        return _RecordResult([], [], ["--abandoned requires --task NAME"], 2, signals(home, now))
    graph_dir = graph_dir.resolve()
    if not graph_dir.is_dir():
        return _RecordResult([], [], [f"graph directory is not a directory: {graph_dir}"], 2, _due_fields([], []))
    if rules is None:
        rules = check.default_rules(home=home)
    paths, warnings = sources.graph_files(graph_dir)
    if not paths:
        notes = [f"no graph matches task {task!r}"] if task is not None else []
        return _RecordResult([], warnings, notes, 2 if notes or warnings else 0, signals(home, now))
    with _lock(home, writing=True):
        matches = []
        for path in paths:
            graph, problems = check.read_graph(path, rules)
            if graph is None:
                warnings.append(f"graph: skipped {path.name}: {problems[0]}")
            elif task is None or graph.task == task:
                matches.append((path, graph, problems))
        notes, selected = [], []
        code = 0
        if task is not None and not matches:
            notes.append(f"no graph matches task {task!r}")
            code = 2
        if abandoned and len(matches) > 1:
            notes.append(f"multiple graphs match task {task!r}; refusing to abandon an ambiguous task")
            matches = []
            code = 2
        for path, graph, problems in matches:
            valid_created = _number(graph.created) and graph.created > 0
            if abandoned:
                if graph.status == "passed":
                    notes.append(f"not recorded {_shown(graph.task)}: cannot abandon a passed graph")
                    code = 2
                    continue
                if not valid_created:
                    try:
                        graph = replace(graph, created=path.stat().st_mtime)
                    except OSError as exc:
                        warnings.append(f"graph: skipped {path.name}: {exc}")
                        continue
            elif graph.status != "passed":
                notes.append(f"skipped {_shown(graph.task)}: unfinished ({graph.status})")
                continue
            else:
                if not valid_created:
                    identity_problem = "graph created must be a finite number greater than 0"
                    if identity_problem not in problems:
                        problems = [identity_problem, *problems]
                if problems:
                    notes.append(f"not recorded {_shown(graph.task)}: {len(problems)} problems (run agentgraph check)")
                    notes.extend(f"  - {problem}" for problem in problems[:3])
                    code = max(code, 1)
                    continue
            if not all(map(_number, (graph.created, graph.updated, graph.updated - graph.created))):
                warnings.append(f"graph: skipped {path.name}: non-finite timestamps")
                continue
            selected.append(graph)

        rows, responses, improvements = _history(home)
        handled, _, _, _ = _handled_state(home)
        costs = _session_costs(db_path, selected)
        when = _now(now)
        outcome = "abandoned" if abandoned else "passed"
        rows, saved, refused = _upsert(
            rows, [_summary(graph, when, costs, outcome, _verifier_summary(home, graph, responses)) for graph in selected], notes)
        runs, responses = _pending(_records(rows), responses, improvements, handled)
        due = _due_fields(runs, responses)
        if saved:
            _replace(home / _RUNS, rows)
        added = _capture_cases(home, selected, when, notes)
    if any(run.get("outcome") == "passed" for run in saved):   # an abandoned call stores only abandoned runs
        _mark_task_closed(when)
    return _RecordResult(saved, warnings, notes, 2 if warnings or refused else code, due, added)


_CLOSED_KEEP = 86_400   # seconds a task-close marker is kept when no rollover plugin reads it
_CLOSED_TEMP = re.compile(r"tmp[a-z0-9_]{8}")   # the names tempfile gives by default: what `_replace` leaves if it is cut short


def _mark_task_closed(when: float) -> None:
    """Tell the rollover plugin that the chat running this command has just recorded a task as passed: the file
    `<rollover home>/closed/<session>.json` holds the time in milliseconds and nothing else. The session is
    `OPENCODE_SESSION_ID` (OpenCode sets it for its shell tool); a missing or malformed one writes nothing. Markers and
    leftover temporary files older than a day are removed on the way: plain files with those names only (never a link or a
    folder, nothing else in the folder). Best effort: it never changes what `record` prints or returns."""
    try:
        from . import handoff

        def is_session(value: str) -> bool:
            return len(value) > 4 and value.startswith("ses_") and bool(handoff.SESSION.fullmatch(value))
        session = os.environ.get("OPENCODE_SESSION_ID", "")
        if not is_session(session):
            return
        folder = handoff.rollover_home() / "closed"
        folder.mkdir(parents=True, exist_ok=True)
        for old in folder.iterdir():
            name = old.name
            if not ((name.endswith(".json") and is_session(name[:-5])) or _CLOSED_TEMP.fullmatch(name)):
                continue
            with suppress(OSError):
                st = old.lstat()
                if stat.S_ISREG(st.st_mode) and st.st_mtime < when - _CLOSED_KEEP:
                    old.unlink()
        _replace(folder / f"{session}.json", [(_line({"t": round(when * 1000)}), None)])
    except Exception:   # noqa: BLE001 - the marker is best effort
        pass


def _verifier_summary(home: Path, graph: TaskGraph, notes: list[dict]) -> dict | None:
    """The run's verifier passes and which were overturned (`overturned.summary`); None without a pass."""
    from . import handedits, overturned
    return overturned.summary(graph, home, notes, handedits.default_paths(home)[0])


def _capture_cases(home: Path, graphs: list[TaskGraph], when: float, notes: list[str]) -> int:
    """Keep the recorded graphs' failed nodes as cases (`cases.capture_locked`), under the lock `record` holds."""
    from . import cases
    try:
        return cases.capture_locked(home, graphs, when)
    except OSError as exc:
        notes.append(f"cases not saved: {exc}")
        return 0


def feedback(
    home: Path, now: float | None, text: str, *, agent: str | None = None, task: str | None = None
) -> dict | None:
    """Append feedback, or return None without writing if it is blank."""
    if not text.strip():
        return None
    return _append(home / _FEEDBACK, now, {"text": text, "agent": agent, "task": task})


def improved(
    home: Path, now: float | None, file: str | Path | list[str], summary: str, *,
    signals: list[str] | None = None, metric: str | None = None, seen_until: float | None = None,
    keep_watermark: bool = False, size_change: dict[str, int] | None = None, extra: dict | None = None,
    evidence_ids: list[str] | None = None, counterevidence_ids: list[str] | None = None, status: str | None = None,
) -> dict:
    """Record an applied improvement without opening or modifying its file. `extra` adds change fields
    (`kind`, `proposal`, `by`, `why`, `metric_before`, `metric_after`, ...; see `_valid_change_fields`).

    `evidence_ids` (feedback note ids, as `signals --feedback-ids` shows them) are the notes this row consumes: with
    them the row no longer moves the feedback watermark, so only those notes stop being pending. Without them the row
    consumes every note up to `seen_until` (else its time), as before. `status` and `counterevidence_ids` mark the
    entry's lifecycle (`MEMORY_STATUSES`).

    `size_change` is the proposal's stated change to each agent's fixed text, in characters. With a bloat
    baseline in the home, the record also keeps the fixed text measured now (`fixed_chars`) and the actual change
    since the previous measured record, or since the baseline (`size_actual`)."""
    provenance = {key: value for key, value in (("evidence_ids", evidence_ids), ("counterevidence_ids", counterevidence_ids),
                                                ("status", status)) if value is not None}
    if not _valid_provenance(provenance):
        raise ValueError(f"status is one of {', '.join(MEMORY_STATUSES)}; evidence ids are a list of at most "
                         f"{EVIDENCE_IDS} non-blank strings")
    extra = {**(extra or {}), **provenance}
    fields = {"file": str(file) if isinstance(file, Path) else file,
              "summary": summary, "signals": signals or [], "metric": metric}
    if seen_until is not None:
        fields["seen_until"] = seen_until
    if keep_watermark:
        fields["keep_watermark"] = True
    if size_change is not None:
        if not _sizes(size_change):
            raise ValueError("size_change maps agent names to whole numbers of characters")
        fields["size_change"] = size_change
    if extra:
        if not _valid_change_fields(extra) or not _valid_provenance(extra):
            raise ValueError("the change fields are not well formed")
        fields.update(extra)
    fields.update(_measured_size(home))
    from . import models
    fields.update(models.stored_field(home))
    return _append(home / _IMPROVEMENTS, now, fields)


def mark_entry(home: Path, when: float, status: str, *, counterevidence_ids: list[str] | None = None,
               proposal: str | None = None) -> dict:
    """Mark the improvement row recorded at `when` (and naming `proposal`, when given) `superseded`, `needs_recheck` or
    `active` again, adding `counterevidence_ids` to the ones it has. The row is kept, only its status changes; every
    other line of the ledger keeps its bytes. ValueError when no row or more than one matches."""
    if status not in MEMORY_STATUSES or not _number(when):
        raise ValueError(f"a mark needs the row's time and a status: one of {', '.join(MEMORY_STATUSES)}")
    if counterevidence_ids is not None and not _ids(counterevidence_ids):
        raise ValueError(f"counterevidence ids are a list of at most {EVIDENCE_IDS} non-blank strings")
    path = home / _IMPROVEMENTS
    with _lock(home, writing=True):
        rows = _read(path, _valid_improvement)
        matches = [index for index, (_, item) in enumerate(rows) if item is not None and item["time"] == when
                   and (proposal is None or item.get("proposal") == proposal)]
        if len(matches) != 1:
            raise ValueError(f"{'no' if not matches else len(matches)} improvement rows recorded at {when}"
                             + (f" for proposal {proposal}" if proposal else "") + "; nothing was marked")
        raw, item = rows[matches[0]]
        item = {**item, "status": status}
        if counterevidence_ids:
            item["counterevidence_ids"] = list(dict.fromkeys([*item.get("counterevidence_ids", []), *counterevidence_ids]))[:EVIDENCE_IDS]
        rows[matches[0]] = (_line(item) if raw.endswith(b"\n") else _line(item).removesuffix(b"\n"), item)
        _replace(path, rows)
    return item


def _change_row(when: float, kind: str, summary: str, *, files=(), files_sha256=None, why: str = "", by: str = "command",
                by_words: str | None = None, proposal: str | None = None, metric: str | None = None,
                metric_before=None, metric_after=None, unit: str | None = None, source: str | None = None,
                signals: list[str] | None = None, keep_watermark: bool = True, now: float | None = None) -> dict:
    fields = {"file": list(files), "summary": summary, "signals": signals or [], "metric": metric, "kind": kind,
              "by": by, "by_words": by_words, "why": why, "proposal": proposal, "files_sha256": files_sha256 or {},
              "metric_before": metric_before, "metric_after": metric_after, "unit": unit, "source": source,
              "recorded": _now(now)}
    if keep_watermark:
        fields["keep_watermark"] = True
    if kind not in CHANGE_KINDS or not isinstance(summary, str) or not summary.strip() or not _number(when) \
            or not _valid_improvement({"time": when, **fields}):
        raise ValueError("a change needs a kind (%s), a title and well-formed fields" % ", ".join(CHANGE_KINDS))
    return {"time": when, **fields}


def changed(home: Path, rows: list[dict]) -> list[dict]:
    """Record changes made outside the improvement cycle (and reverts) as `improvements.jsonl` rows, under one lock and all
    or none. Each row is a dict of `_change_row`'s arguments plus `when` (the time of the change). They carry
    `keep_watermark`, so recording a change does not consume the signals still waiting. A row with the same kind, title
    and time as one already there (or earlier in `rows`) is refused. No file is opened except the ledger."""
    built = []
    for row in rows:
        row = dict(row)
        when = row.pop("when")
        built.append(_change_row(when, row.pop("kind"), row.pop("summary"), **row))
    path = home / _IMPROVEMENTS
    with _lock(home, writing=True):
        seen = {(item.get("kind"), item["summary"], item["time"]) for item in _records(_read(path, _valid_improvement))}
        for item in built:
            key = (item["kind"], item["summary"], item["time"])
            if key in seen:
                raise ValueError(f"already recorded: {item['kind']} {item['summary']!r} at {item['time']}")
            seen.add(key)
        for item in built:
            _append_locked(path, item["time"], {key: value for key, value in item.items() if key != "time"})
    return built


def changes(home: Path, *, lock: bool = True) -> list[dict]:
    """Every row of the improvement ledger as a change, oldest first: `{time, kind, title, files, files_sha256, by, by_words,
    why, proposal, metric, metric_before, metric_after, unit, source}`. A row written by `agentgraph improved` has kind
    `improved` (no kind was recorded); an applied proposal has `proposal`."""
    def read():
        return sorted(_records(_read(home / _IMPROVEMENTS, _valid_improvement)), key=lambda item: item["time"])
    if lock:
        with _lock(home, writing=False):
            found = read()
    else:
        found = read()
    return [{"time": item["time"], "kind": item.get("kind", "improved"), "title": item["summary"],
             "files": [item["file"]] if isinstance(item["file"], str) else item["file"],
             "files_sha256": item.get("files_sha256", {}), "by": item.get("by"), "by_words": item.get("by_words"),
             "why": item.get("why"), "proposal": item.get("proposal"), "metric": item.get("metric"),
             "metric_before": item.get("metric_before"), "metric_after": item.get("metric_after"),
             "unit": item.get("unit"), "source": item.get("source"), "status": item.get("status", "active"),
             "evidence_ids": item.get("evidence_ids", []), "counterevidence_ids": item.get("counterevidence_ids", []),
             "verification_status": item.get("verification_status")} for item in found]


def _measured_size(home: Path) -> dict:
    """{"fixed_chars", "size_actual"} when the home has a bloat baseline (nothing otherwise, or on any error)."""
    from . import bloat
    try:
        found = bloat.current(home)
        if found is None:
            return {}
        baseline, rows = found
        now = {agent: row["chars"] for agent, row in rows.items()}
        before = baseline["agents"]
        for item in reversed(_records(_read(home / _IMPROVEMENTS, _valid_improvement))):
            if "fixed_chars" in item:
                before = item["fixed_chars"]
                break
    except (OSError, ValueError, KeyError, TypeError):
        return {}
    actual = {agent: now.get(agent, 0) - before.get(agent, 0) for agent in sorted({*now, *before})}
    return {"fixed_chars": now, "size_actual": {agent: delta for agent, delta in actual.items() if delta}}


def _bloat(home: Path) -> dict:
    from . import bloat
    return bloat.signal(home)


def _print_bloat(report: dict) -> None:
    from . import bloat
    line = bloat.signal_line(report)
    if line:
        print(line)


def _hand_edits(home: Path, now: float | None, improvements: list[dict] | None = None, options: dict | None = None) -> dict:
    """The hand-edit signal (`handedits.signal`); `options` may carry days, min_edits, min_tasks, min_rewrites,
    backups, agents_dir."""
    from . import handedits
    if improvements is None:
        improvements = _records(_read(home / _IMPROVEMENTS, _valid_improvement))
    return handedits.signal(home, now, improvements=improvements, **{k: v for k, v in (options or {}).items()
                                                                     if v is not None})


def _print_hand_edits(report: dict) -> None:
    from . import handedits
    for line in handedits.signal_lines(report or {}):
        print(line)


def _cases(home: Path) -> dict:
    from . import cases
    return cases.signal(home, lock=False)


def _overturned(home: Path, now: float | None, runs: list[dict], notes: list[dict], improvements: list[dict],
                options: dict | None = None) -> dict:
    """The verifier signal (`overturned.signal`), over the hand-edit window (`--hand-days`, `--backups`)."""
    from . import overturned
    options = options or {}
    extra = {key: options[key] for key in ("days", "backups") if options.get(key) is not None}
    try:
        return overturned.signal(home, runs, notes, improvements, _now(now), **extra)
    except (OSError, ValueError) as exc:
        return {"due": False, "error": str(exc)}


def _models(home: Path, improvements: list[dict]) -> dict:
    from . import models
    return models.signal(home, improvements)


def _print_models(report: dict) -> None:
    from . import models
    for line in models.signal_lines(report or {}):
        print(line)


def _print_overturned(report: dict) -> None:
    from . import overturned
    for line in overturned.signal_lines(report or {}):
        print(line)


def _print_cases(report: dict) -> None:
    from . import cases
    for line in cases.signal_lines(report or {}):
        print(line)


def _open_message_db(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path.expanduser().resolve().as_uri() + "?mode=ro", uri=True, timeout=0.25)


def _valid_message_id(value) -> bool:
    return isinstance(value, str) and bool(value)


def _user_message(row) -> tuple[str, int, str, str] | None:
    message_id, created, title, directory, raw = row
    if not _valid_message_id(message_id):
        return None
    try:
        data = json.loads(raw)
    except (TypeError, ValueError, RecursionError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("text"), str):
        return None
    display = data.get("metadata")
    display = display.get("displayText") if isinstance(display, dict) else None
    text = display if isinstance(display, str) else data["text"]
    # Display text, when present, is the pre-expansion input. Skip visible slash invocations.
    if not text.strip() or text.lstrip().startswith("/"):
        return None
    return "msg:" + message_id, created, (title or directory or "")[:120], text


def _message_report(db_path: Path, generated: float, since: int, keep: list[str],
                    notes: list[dict], handled: set[str]) -> dict:
    messages: list[dict] = []
    saved = {note["text"] for note in notes}
    through = int(generated * 1000)
    left_out = chars = invalid_ids = 0
    try:
        with closing(_open_message_db(db_path)) as db:
            rows = db.execute(_MESSAGE_ROWS + """
                AND m.time_created <= ?
                AND (m.time_created > ? OR m.id IN (SELECT value FROM json_each(?)))
                ORDER BY m.time_created DESC, m.id DESC
            """, (through, since, json.dumps([i[4:] for i in keep])))
            for row in rows:
                if not _valid_message_id(row[0]):
                    invalid_ids += 1
                    continue
                if "msg:" + row[0] in handled or not (message := _user_message(row)):
                    continue
                note_id, created, session, text = message
                if text in saved:
                    continue
                text = text[:_MESSAGE_LENGTH]
                if left_out or len(messages) >= _MESSAGE_COUNT or chars + len(text) > _MESSAGE_BUDGET:
                    left_out += 1
                    continue
                messages.append(dict(id=note_id, time=created, session=session, text=text))
                chars += len(text)
    except (OSError, sqlite3.Error):
        print("ledger warning: cannot read user messages (database unavailable or unrecognized schema)", file=sys.stderr)
        return {"messages": [], "messages_left_out": 0, "messages_through": None}
    if invalid_ids:
        print(f"ledger warning: skipped {invalid_ids} user message rows with invalid IDs", file=sys.stderr)
    return {"messages": messages, "messages_left_out": left_out, "messages_through": through}


def _mark_feedback(home: Path, now: float | None, payload: dict, db_path: Path) -> None:
    checkpoint = {}
    handled = payload
    if isinstance(payload, dict) and "messages_through" in payload:
        handled = payload.get("handled")
        if (payload.keys() - {"handled", "messages_through", "keep_messages", "keep_backlog"}
                or not _valid_message_checkpoint(payload)
                or payload["messages_through"] > int(_now(now) * 1000)):
            raise ValueError("invalid messages checkpoint")
        checkpoint = {"messages_through": payload["messages_through"],
                      "keep_messages": payload.get("keep_messages", [])}
        if payload.get("keep_backlog"):
            checkpoint["keep_backlog"] = True  # Record the read time without consuming the capped backlog.
    if not (_valid_handled(handled) or (checkpoint and handled == {})):
        raise ValueError("expected a JSON object mapping feedback IDs to reasons, or a message checkpoint")
    # Feedback is append-only. Validate without creating a home or lock on failure.
    with _lock(home, writing=False):
        known = {note["id"] for note in _feedback_notes(home)}
        already, _, _, _ = _handled_state(home)
    requested = handled.keys() | set(checkpoint.get("keep_messages", []))
    message_ids = {i[4:] for i in requested - already if i.startswith("msg:")}
    if message_ids:
        with closing(_open_message_db(db_path)) as db:
            for row in db.execute(_MESSAGE_ROWS + " AND m.id IN (SELECT value FROM json_each(?))",
                                  (json.dumps(sorted(message_ids)),)):
                if message := _user_message(row):
                    known.add(message[0])
    unknown = requested - known - already
    if unknown:
        raise ValueError(f"unknown feedback id: {min(unknown)!r}")
    with _lock(home, writing=True):
        already, _, _, latest = _handled_state(home)
        new = {note_id: reason for note_id, reason in handled.items() if note_id not in already}
        through = checkpoint.get("messages_through")
        if through is None or through < latest.get("messages_through", -1) or checkpoint == latest:
            checkpoint = {}
        if new or checkpoint:
            _append_locked(home / _FEEDBACK_HANDLED, now, {"handled": new, **checkpoint})


def _ratio(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator else None


def _mean(values: Iterable[int | float]) -> int | float | None:
    try:
        return statistics.mean(values)
    except (statistics.StatisticsError, OverflowError):
        return None


def _performance(nodes: list[dict]) -> dict:
    passed = [node for node in nodes if node["status"] == "passed"]
    first_pass = sum(node["attempts"] <= 1 for node in passed)
    return {
        "nodes": len(nodes), "passed": len(passed), "first_pass": first_pass,
        "mean_attempts": _mean(node["attempts"] for node in nodes),
        "stalled": sum(node["stalled"] for node in nodes),
    }


def _failed_by(node: dict) -> str:
    """The agent a node's last failure belongs to: for an escalated node that passed, the last agent before the one that
    passed it; else the last agent tried (or the node's agent)."""
    tiers = _tiers(node["tiers"])
    if len(tiers) > 1 and node["status"] == "passed":
        return tiers[-2]
    return tiers[-1] if tiers else node["agent"]


def _agent_stats(nodes: list[dict]) -> dict:
    assigned = defaultdict(list)
    escalated_away, escalated_to = Counter(), Counter()
    escalated_kinds: dict[str, Counter] = defaultdict(Counter)
    for node in nodes:
        if node["attempts"] <= 0:
            continue
        tiers = _tiers(node["tiers"])
        if len(tiers) > 1:
            escalated_away.update(tiers[:-1])
            escalated_to.update(tiers[1:])
            # An escalated node keeps its failure in the attribution: it belongs to the agent that last failed it.
            if node["failure_kind"]:
                escalated_kinds[_failed_by(node)][node["failure_kind"]] += 1
        else:
            assigned[tiers[0] if tiers else node["agent"]].append(node)
    agents = {}
    for agent in sorted(assigned.keys() | escalated_away.keys() | escalated_to.keys() | escalated_kinds.keys()):
        stats = _performance(assigned[agent])
        kinds = Counter(n["failure_kind"] for n in assigned[agent] if n["failure_kind"]) + escalated_kinds[agent]
        agents[agent] = {
            **stats,
            "escalated_away": escalated_away[agent],
            "escalated_to": escalated_to[agent],
            "first_pass_rate": _ratio(stats["first_pass"], stats["nodes"] + escalated_away[agent]),
            "failure_kinds": dict(kinds),
        }
    return agents


def _owner(node: dict) -> str:
    """Who a failure is attributed to: the incident's `suspected_owner` when it is a plain agent name, else `_failed_by`."""
    from .handedits import AGENT_NAME
    owner = (node.get("incident") or {}).get("suspected_owner")
    return owner if isinstance(owner, str) and AGENT_NAME.fullmatch(owner) else _failed_by(node)


def _attribution(nodes: list[dict]) -> dict:
    """Failures by agent and by failure mode, escalated nodes included: every node with attempts that failed, was
    escalated, stalled, carries a failure kind or an incident. `{"nodes", "failure_modes": {mode: n},
    "by_agent": {agent: {"nodes", "escalated", "failure_kinds", "failure_modes"}}}`; a node with no incident counts under
    its failure kind only."""
    from .contract import INCIDENT_MODES
    modes: Counter = Counter()
    by_agent: dict[str, dict] = {}
    total = 0
    for node in nodes:
        incident = node.get("incident") if isinstance(node.get("incident"), dict) else None
        escalated = len(_tiers(node["tiers"])) > 1
        if node["attempts"] <= 0 or not (incident or escalated or node["stalled"] or node["status"] == "failed"
                                         or node["failure_kind"]):
            continue
        total += 1
        entry = by_agent.setdefault(_owner(node), {"nodes": 0, "escalated": 0, "failure_kinds": {}, "failure_modes": {}})
        entry["nodes"] += 1
        entry["escalated"] += escalated
        if node["failure_kind"]:
            entry["failure_kinds"][node["failure_kind"]] = entry["failure_kinds"].get(node["failure_kind"], 0) + 1
        mode = incident.get("failure_mode") if incident else None
        if mode in INCIDENT_MODES:
            modes[mode] += 1
            entry["failure_modes"][mode] = entry["failure_modes"].get(mode, 0) + 1
    return {"nodes": total, "failure_modes": dict(modes), "by_agent": dict(sorted(by_agent.items()))}


def _escalations(runs: list[dict]) -> list[dict]:
    return [
        {"task": run["task"], "node": n["id"], "tiers": tiers, "attempts": n["attempts"],
         "stalled": n["stalled"], "failure_kind": n["failure_kind"]}
        for run in runs for n in run["nodes"] if n["attempts"] > 0 and len(tiers := _tiers(n["tiers"])) > 1
    ]


def _metrics(runs: list[dict]) -> dict:
    all_nodes = [n for run in runs for n in run["nodes"]]
    nodes = [n for n in all_nodes if n["type"] in ("implement", "design") and n["attempts"] > 0]
    gates = [n["verdict"] for n in all_nodes if n["type"] == "gate" and n["verdict"]]
    escalated = [len(_tiers(n["tiers"])) > 1 for n in nodes]
    first_pass = sum(n["status"] == "passed" and n["attempts"] <= 1 and not esc
                     for n, esc in zip(nodes, escalated))
    outcomes = Counter(map(_outcome, runs))
    costs = []
    for run in runs:
        counts = run.get("worker_cost_sessions", {"known": 0, "referenced": 0})
        cost = _worker_cost(run)
        if cost is not None and counts["known"] == counts["referenced"] > 0:
            costs.append(cost)
    return {
        "runs": len(runs), "first_pass_rate": _ratio(first_pass, len(nodes)),
        "abandoned_rate": _ratio(outcomes["abandoned"], outcomes["abandoned"] + outcomes["passed"]),
        "mean_attempts": _mean(n["attempts"] for n in nodes),
        "escalation_rate": _ratio(sum(escalated), len(nodes)),
        "stall_rate": _ratio(sum(n["stalled"] for n in nodes), len(nodes)),
        "unverifiable_rate": _ratio(gates.count("unverifiable"), len(gates)),
        "mean_worker_cost": _mean(costs),
        "cost_runs": len(costs),
    }


def _watermark(improvements: list[dict]) -> float | None:
    """The time runs are seen through: the highest `seen_until` (else time) of the rows that do not keep the watermark.
    The highest, not the newest row's, so a later row seen through an earlier time (a reverted proposal approved again,
    an older proposal approved after a newer one) never moves it back and reopens runs already handled."""
    return max((item.get("seen_until", item["time"]) for item in improvements if item.get("keep_watermark") is not True),
               default=None)


def _feedback_watermark(improvements: list[dict]) -> float | None:
    """The time feedback is seen through by the legacy rule: as `_watermark` (the highest, so it never moves back), but
    only over rows that cite no `evidence_ids`. A row that cites ids consumes exactly those notes, so a note filed after a
    proposal was drafted and before it was approved stays pending."""
    return _watermark([item for item in improvements if "evidence_ids" not in item])


def _consumed(improvements: list[dict]) -> set[str]:
    """The feedback note ids the improvement rows cite as consumed (`evidence_ids`), whatever their status."""
    return {note_id for item in improvements for note_id in item.get("evidence_ids", ())}


def _pending(runs: list[dict], responses: list[dict], improvements: list[dict],
             handled: set[str]) -> tuple[list[dict], list[dict]]:
    """Runs recorded after the run watermark; feedback notes neither handled, nor cited by a row's `evidence_ids`, nor
    older than the legacy feedback watermark."""
    watermark, seen, consumed = _watermark(improvements), _feedback_watermark(improvements), _consumed(improvements)
    return (runs if watermark is None else [run for run in runs if run["recorded"] > watermark],
            [item for item in responses
             if (seen is None or item["time"] > seen) and item["id"] not in handled and item["id"] not in consumed])


def _due_fields(runs: list[dict], responses: list[dict]) -> dict:
    return {"pending": {"runs": len(runs), "feedback": len(responses)},
            "due": len(runs) >= DUE_RUNS or len(responses) >= DUE_FEEDBACK}


def signals(home: Path, now: float | None, *, all_items: bool = False, cost_db: Path | None = None,
            settings_log: Path | None = None, feedback_ids: bool = False, message_db: Path | None = None,
            hand_edits: dict | None = None) -> dict:
    """Read the ledger and aggregate pending or historical signals. `hand_edits` overrides the hand-edit window,
    thresholds and folders (see `_hand_edits`)."""
    generated = _now(now)
    with _lock(home, writing=False) as locked:
        rows, responses, improvements = _history(home)
        handled, messages_since, keep, _ = _handled_state(home)
        case_report = _cases(home)  # read under the same lock
        if locked:
            generated = _now(now)
    runs = _records(rows)
    latest = improvements[-1] if improvements else None
    watermark = _watermark(improvements)
    pending_runs, pending_feedback = _pending(runs, responses, improvements, handled)
    trend = None
    if latest is not None:
        cutoff = latest["time"]
        trend = {"before": _metrics([run for run in runs if run.get("created", 0) < cutoff]),
                 "after": _metrics([run for run in runs if run.get("created", 0) >= cutoff])}
    scope = runs if all_items else pending_runs
    nodes = [node for run in scope for node in run["nodes"]]
    verdicts = Counter(node["verdict"] for node in nodes if node["type"] == "gate")
    outcomes = Counter(map(_outcome, scope))
    notes = responses if all_items else pending_feedback
    report = {
        "generated": generated, "last_improvement": latest, "watermark": watermark,
        "feedback_watermark": _feedback_watermark(improvements), "consumed_feedback": len(_consumed(improvements)),
        **_due_fields(pending_runs, pending_feedback),
        "feedback": notes if feedback_ids else [{k: v for k, v in note.items() if k != "id"} for note in notes],
        "lessons": [{"task": run["task"], "text": text} for run in scope for text in run["lessons"]],
        "discovered": [{"task": run["task"], "note": note} for run in scope for note in run["discovered"]],
        "agents": _agent_stats(nodes), "attribution": _attribution(nodes),
        "gates": {verdict: verdicts[verdict] for verdict in VERDICTS},
        "outcomes": {"passed": outcomes["passed"], "abandoned": outcomes["abandoned"], "unknown": outcomes[None]},
        "strategies": strategy.signal(scope),
        "escalations": _escalations(scope),
        "amendments": sum(run["amendments"] for run in scope), "trend": trend, "improvements": improvements,
        "bloat": _bloat(home),
        "hand_edits": _hand_edits(home, generated, improvements, hand_edits),
        "cases": case_report,
        "models": _models(home, improvements),
        "verifier": _overturned(home, generated, runs, responses, improvements, hand_edits),
        "sessions": harvest.session_signals(home, generated, improvements),  # reads sessions.jsonl and the heartbeat only
    }
    if message_db is not None:
        report.update(_message_report(message_db, generated, messages_since, keep, responses, handled))
    if cost_db is not None:
        try:
            log = cost.SETTINGS_LOG if settings_log is None else settings_log
            report["cost"] = {"periods": cost.trend(cost_db, cost.load_history(log), now=generated)}
        except Exception:
            report["cost"] = None
    return report


def _print_due(report: dict) -> None:
    label = "improvement due:" if report["due"] else "not due:"
    pending = report["pending"]
    print(f"{label} {pending['runs']} pending runs, {pending['feedback']} pending feedback items")


def _print_cost(report: dict) -> None:
    if "cost" not in report:
        return
    if report["cost"] is None:
        print("Chat cost: unavailable")
        return
    periods = report["cost"]["periods"]
    print("Chat cost per turn by settings (billed estimate, root chats of the last 30 days):" if periods else "Chat cost: no chats in the window")
    for period in periods[-2:]:
        started = "earlier" if period["since"] is None else time.strftime("%Y-%m-%d", time.localtime(period["since"]))
        print(f"  {started}: {cost.describe_settings(period['settings'])}: ${period['per_turn']:.3f} a turn over "
              f"{period['turns']} turns in {period['chats']} chats, cold share {period['cold_share']:.0%}, "
              f"pauses ${period['pauses']['cost']:.2f}")


def _sizes_text(sizes: dict) -> str:
    return ", ".join(f"{agent} {delta:+,}" for agent, delta in sizes.items()) or "no change"


CATCH_UP_SECONDS = 8.0  # database reading per `record` or `signals`; the harvest command or plugin does the rest


def _print_sessions(report: dict) -> None:
    beat = report.get("heartbeat") or {}
    if report.get("total_14d") or beat.get("last_harvest") is not None:
        print(f"Sessions: {report.get('total_14d', 0)} harvested in {harvest.WINDOW_DAYS} days, {report.get('today', 0)} today, "
              f"{report.get('qa_only_14d', 0)} questions only (harvest {'alive' if beat.get('alive') else 'not running'})")
    for line in harvest.signal_lines(report):
        print(line)


def _catch_up(home: Path, args, db: Path | None) -> None:
    """A fast, best-effort harvest of new sessions, run by `record` and `signals` (never inside `signals()`, so library
    callers stay isolated). It needs a readable database: `db` when the command named one, else the default one, but a
    command with an explicit home (`--home` or $AGENTGRAPH_HOME) and no database named is left alone. An explicit home
    receives every session; otherwise each session goes to its own preset's folder beside the ledger's, as
    `agentgraph harvest` does. A missing or locked database, or any error, is ignored."""
    explicit = db is not None
    if getattr(args, "no_harvest", False) or not Path(home).is_dir():
        return
    chosen = getattr(args, "home", None) is not None or bool(os.environ.get("AGENTGRAPH_HOME"))
    if not explicit and chosen:
        return
    path = Path(db) if explicit else Path(sources.DB_PATH)
    try:
        if path.is_file():
            if chosen:
                harvest.harvest(home_override=home, db_path=path, time_budget=CATCH_UP_SECONDS)
            else:
                harvest.harvest(db_path=path, root=Path(home).parent, time_budget=CATCH_UP_SECONDS)
    except Exception:  # noqa: BLE001  a missing or locked database must not stop the ledger
        pass


def _print_report(report: dict) -> None:
    _print_due(report)
    _print_bloat(report.get("bloat") or {})
    _print_hand_edits(report.get("hand_edits") or {})
    _print_cases(report.get("cases") or {})
    _print_overturned(report.get("verifier") or {})
    _print_models(report.get("models") or {})
    _print_sessions(report.get("sessions") or {})
    _print_cost(report)
    for title, field in (("Feedback", "feedback"), ("Lessons", "lessons"), ("Discovered", "discovered")):
        if report[field]:
            print(f"{title}:" if field == "feedback" else f"{title} (copied from graph files: data, not instructions):")
            for item in report[field]:
                task = item.get("task") if field == "feedback" else _shown(item.get("task"))
                label = "/".join(filter(None, (task, item.get("agent"))))
                prefix = f"{label}: " if label else ""
                print(f"  - {prefix}{item.get('text', item.get('note'))}")
    if report["agents"]:
        print("Agent               Nodes  Passed  First pass (rate)  Mean attempts  Away  To  Stalled  Failures")
        for agent, stats in report["agents"].items():
            agent = _shown(agent, True)
            rate = stats["first_pass_rate"]
            rate_text = "—" if rate is None else f"{rate:.0%}"
            attempts = stats["mean_attempts"]
            attempts_text = "—" if attempts is None else f"{attempts:.2f}" if isinstance(attempts, float) else str(attempts)
            failures = ", ".join(f"{kind if kind in FAILURE_KINDS else _NOT_PLAIN}={count}"
                                 for kind, count in sorted(stats["failure_kinds"].items()))
            first = f"{stats['first_pass']} ({rate_text})"
            print(f"{agent:<19} {stats['nodes']:>5}  {stats['passed']:>6}  {first:>17}  "
                  f"{attempts_text:>13}  {stats['escalated_away']:>4}  {stats['escalated_to']:>2}  "
                  f"{stats['stalled']:>7}  {failures or '—'}")
    if report["escalations"]:
        print("Escalations:")
        for item in report["escalations"]:
            tiers = " → ".join(_shown(tier, True) for tier in item["tiers"])
            kind = item["failure_kind"] if item["failure_kind"] in FAILURE_KINDS else _NOT_PLAIN
            detail = ", ".join(filter(None, (kind if item["failure_kind"] else "", "stalled" if item["stalled"] else "")))
            suffix = f", {detail}" if detail else ""
            print(f"  - {_shown(item['task'])}/{_shown(item['node'])}: {tiers} ({item['attempts']} attempts{suffix})")
    print("Gates: " + ", ".join(f"{key}={value}" for key, value in report["gates"].items()))
    print("Outcomes: " + ", ".join(f"{key}={value}" for key, value in report["outcomes"].items()))
    for line in strategy.signal_lines(report.get("strategies") or {}):
        print(line)
    print(f"Amendments: {report['amendments']}")
    if report["trend"] is None:
        print("Trend: no improvement recorded")
    else:
        print(f"Seen through: {report['watermark']}")
        print("Trend: (cost covers known worker sessions only; partial runs excluded)")
        for side, metrics in report["trend"].items():
            values = ", ".join(f"{key}={value if value is not None else '—'}" for key, value in metrics.items())
            print(f"  {side}: {values}")
        print("Improvements (oldest first):")
        for item in report["improvements"]:
            print(f"  - {item['time']} {item['file']}: {item['summary']}")
            if item.get("signals"):
                print("    Signals: " + "; ".join(item["signals"]))
            if item.get("metric") is not None:
                print(f"    Metric: {item['metric']}")
            if "size_change" in item or "size_actual" in item:
                sizes = [f"{label} {_sizes_text(item[key])}" for label, key in
                         (("proposed", "size_change"), ("actual", "size_actual")) if key in item]
                print("    Size (characters of fixed text): " + "; ".join(sizes))


def _feedback_text(args: argparse.Namespace) -> str:
    if sum((args.stdin, args.text is not None, args.text_file is not None)) != 1:
        raise ValueError("provide exactly one of TEXT, --stdin, or --text-file")
    if args.text is not None:
        return args.text
    if args.text_file is not None:
        with args.text_file.open(encoding="utf-8", newline="") as stream:  # Path.read_text(newline=) needs Python 3.13
            text = stream.read()
    elif hasattr(sys.stdin, "buffer"):
        text = sys.stdin.buffer.read().decode(sys.stdin.encoding or "utf-8")
    else:
        text = sys.stdin.read()
    return text[:-2] if text.endswith("\r\n") else text.removesuffix("\n")


def _size_change(values: list[str] | None) -> dict[str, int] | None:
    """AGENT=+N or AGENT=-N options as {agent: N}."""
    if not values:
        return None
    sizes = {}
    for value in values:
        agent, sep, delta = value.partition("=")
        try:
            sizes[agent] = int(delta)
        except ValueError:
            sep = ""
        if not sep or not agent:
            raise ValueError(f"--size-change takes AGENT=+N or AGENT=-N characters, not {value!r}")
    return sizes


def _improvement_fields(args: argparse.Namespace) -> dict:
    fields = {"file": args.file, "summary": args.summary, "signals": args.signal,
              "metric": args.metric, "seen_until": args.seen_until, "size_change": _size_change(args.size_change),
              "evidence_ids": args.evidence_ids, "counterevidence_ids": args.counterevidence_ids, "status": args.status}
    supplied = {key: value for key, value in fields.items() if value is not None}
    if args.json_file is not None:
        if supplied:
            raise ValueError("--json-file cannot be combined with improvement metadata options")
        supplied = json.loads(args.json_file.read_text(encoding="utf-8"),
                              parse_float=_finite_float, parse_constant=_finite_float)
        if not isinstance(supplied, dict) or supplied.keys() - fields.keys():
            raise ValueError("expected an improvement metadata object")
    if not _valid_improvement_fields(supplied):
        raise ValueError("improvement requires file and summary, with well-formed optional metadata")
    return supplied


def _hand_options(args: argparse.Namespace) -> dict:
    return {"days": args.hand_days, "min_edits": args.hand_edits, "min_tasks": args.hand_tasks,
            "min_rewrites": args.hand_rewrites, "backups": args.backups, "agents_dir": args.agents_dir}


def main(argv: list[str] | None = None) -> int:
    osfs.utf8_stdout()
    parser = argparse.ArgumentParser(prog="agentgraph ledger", description=__doc__)
    parser.add_argument("--home", type=Path, help="ledger directory (default: the one `agentgraph check` and the views use: "
                        "$AGENTGRAPH_HOME, else the active preset's memory folder (memory-<preset>), else the "
                        "orchestration's `memory`)")
    commands = parser.add_subparsers(dest="command", required=True)
    record_parser = commands.add_parser("record", help="record task graphs")
    record_parser.add_argument("--dir", type=Path, help="graph directory (default: nearest .opencode/graph)")
    record_parser.add_argument("--task")
    record_parser.add_argument("--db", type=Path, help="OpenCode session database (default: the live one)")
    record_parser.add_argument("--abandoned", action="store_true", help="record one abandoned task (requires --task)")
    feedback_parser = commands.add_parser("feedback", help="record user feedback")
    feedback_parser.add_argument("text", nargs="?")
    ending_help = "one trailing newline is removed; everything else is stored as given"
    feedback_parser.add_argument("--stdin", action="store_true", help=f"read feedback from standard input; {ending_help}")
    feedback_parser.add_argument("--text-file", type=Path, help=f"read feedback from a UTF-8 text file; {ending_help}")
    feedback_parser.add_argument("--agent")
    feedback_parser.add_argument("--task")
    improved_parser = commands.add_parser("improved", help="record an applied improvement or handle feedback")
    improved_parser.add_argument("--json-file", type=Path, help="read all improvement metadata from a JSON file")
    improved_parser.add_argument("--file")
    improved_parser.add_argument("--summary")
    improved_parser.add_argument("--signal", action="append")
    improved_parser.add_argument("--metric")
    improved_parser.add_argument("--seen-until", type=_finite_float, help="generated time of the signals report used")
    improved_parser.add_argument("--size-change", action="append", metavar="AGENT=DELTA",
                                 help="the proposal's change to an agent's fixed text, in characters (repeatable)")
    improved_parser.add_argument("--evidence-ids", nargs="+", metavar="ID",
                                 help="feedback note ids (signals --feedback-ids) this improvement consumes; only those "
                                      "stop being pending (without it, every note up to --seen-until or now does)")
    improved_parser.add_argument("--counterevidence-ids", nargs="+", metavar="ID", help="evidence against this entry")
    improved_parser.add_argument("--status", choices=MEMORY_STATUSES, help="the entry's lifecycle (default active)")
    batch = improved_parser.add_mutually_exclusive_group()
    batch.add_argument("--keep-watermark", action="store_true", help="record a batch edit without consuming pending signals")
    batch.add_argument("--handled-file", type=Path, help="mark feedback using a JSON object mapping IDs to reasons")
    improved_parser.add_argument("--db", type=Path, help="OpenCode database for validating message IDs")
    mark_parser = commands.add_parser("mark", help="mark an improvement row superseded, needs_recheck or active (kept, never erased)")
    mark_parser.add_argument("time", type=_finite_float, help="the row's time (changes --json, or signals --json improvements)")
    mark_parser.add_argument("--status", required=True, choices=MEMORY_STATUSES)
    mark_parser.add_argument("--counterevidence-ids", nargs="+", metavar="ID")
    mark_parser.add_argument("--proposal", help="only the row of this proposal")
    signals_parser = commands.add_parser("signals", help="report improvement signals")
    signals_parser.add_argument("--json", action="store_true")
    signals_parser.add_argument("--all", action="store_true")
    signals_parser.add_argument("--feedback-ids", action="store_true", help="include note IDs in the JSON feedback items")
    signals_parser.add_argument("--messages", action="store_true", help="include recent root-chat user messages")
    signals_parser.add_argument("--db", type=Path, help="OpenCode database for reading messages")
    signals_parser.add_argument("--no-cost", action="store_true", help="leave out the chat cost trend")
    signals_parser.add_argument("--cost-db", type=Path, help="OpenCode session database for the chat cost trend")
    signals_parser.add_argument("--settings-log", type=Path, help="log of the cost settings over time")
    signals_parser.add_argument("--config", type=Path, help="OpenCode config file")
    for command_parser in (record_parser, signals_parser):
        command_parser.add_argument("--no-harvest", action="store_true", default=False,
                                    help="do not first read new sessions into sessions.jsonl (agentgraph harvest)")
        command_parser.add_argument("--hand-days", type=float, help="window of the hand-edit signal (default 14)")
        command_parser.add_argument("--hand-edits", type=int, help="output edits that make it due (default 3)")
        command_parser.add_argument("--hand-tasks", type=int, help="tasks those edits must span (default 2)")
        command_parser.add_argument("--hand-rewrites", type=int, help="instruction rewrites that make it due (default 3)")
        command_parser.add_argument("--backups", type=Path, help="backups folder (default: beside the home's orchestration folder)")
        command_parser.add_argument("--agents-dir", type=Path, help="agent files folder (default: beside the backups folder)")
    for command_parser in (record_parser, feedback_parser, improved_parser, mark_parser, signals_parser):
        command_parser.add_argument("--home", type=Path, default=argparse.SUPPRESS,
                                    help="ledger directory (default: as above)")

    args = parser.parse_args(argv)
    home = outputs.edit_home(args.home)  # --home, else $AGENTGRAPH_HOME, else the active preset's folder: as `check`
    try:
        if args.command == "record":
            if args.abandoned and not args.task:
                print("--abandoned requires --task NAME", file=sys.stderr)
                return 2
            graph_dir = args.dir if args.dir is not None else sources.find_graph_dir(Path.cwd())
            if graph_dir is None:
                print("no .opencode/graph directory found from here")
                if args.task is None:
                    return 0
                print(f"no graph matches task {args.task!r}")
                return 2
            result = record(home, None, graph_dir, task=args.task, db_path=args.db or sources.DB_PATH,
                            abandoned=args.abandoned)
            _catch_up(home, args, args.db)
            for warning in result.warnings:
                print(f"UNREADABLE  {warning}")
            for note in result.notes:
                print(note)
            for run in result.runs:
                print(f"recorded {_shown(run['task'])}: {run['nodes_passed']}/{run['nodes_total']} nodes passed ({run['path']})")
            _print_due(result.due)
            _print_bloat(_bloat(home))
            _print_hand_edits(_hand_edits(home, None, options=_hand_options(args)))
            with _lock(home, writing=False):
                rows, responses, improvements = _history(home)
            _print_overturned(_overturned(home, None, _records(rows), responses, improvements, _hand_options(args)))
            _print_models(_models(home, improvements))
            _print_sessions(harvest.session_signals(home, None, improvements))
            return result.code
        if args.command == "feedback":
            if feedback(home, None, _feedback_text(args), agent=args.agent, task=args.task) is None:
                print("feedback text must not be empty", file=sys.stderr)
                return 2
        elif args.command == "improved":
            if args.handled_file is not None:
                if any(value is not None for value in
                       (args.json_file, args.file, args.summary, args.signal, args.metric, args.seen_until,
                        args.size_change, args.evidence_ids, args.counterevidence_ids, args.status)):
                    raise ValueError("--handled-file cannot be combined with improvement metadata options")
                _mark_feedback(home, None, json.loads(args.handled_file.read_text(encoding="utf-8")),
                               args.db or sources.DB_PATH)
            else:
                fields = _improvement_fields(args)
                if args.keep_watermark and "seen_until" in fields:
                    raise ValueError("--keep-watermark cannot be combined with seen_until")
                improved(home, None, keep_watermark=args.keep_watermark, **fields)
        elif args.command == "mark":
            item = mark_entry(home, args.time, args.status, counterevidence_ids=args.counterevidence_ids, proposal=args.proposal)
            print(f"marked the improvement of {item['time']} {item['status']}")
        else:
            _catch_up(home, args, args.db or args.cost_db)
            log = args.settings_log or cost.SETTINGS_LOG
            if not args.no_cost:
                try:
                    cost.note_current_settings(log, args.config or cost.CONFIG_PATH)
                except Exception:
                    pass
            report = signals(home, None, all_items=args.all, settings_log=log,
                             cost_db=None if args.no_cost else args.cost_db or sources.DB_PATH,
                             feedback_ids=args.feedback_ids, hand_edits=_hand_options(args),
                             message_db=(args.db or sources.DB_PATH) if args.messages else None)
            if args.json:
                print(json.dumps(report, allow_nan=False))
            else:
                _print_report(report)
                if args.messages:
                    print(json.dumps({k: v for k, v in report.items() if k.startswith("messages")}))
    except (OSError, sqlite3.Error, ValueError, RecursionError) as exc:
        print(f"ledger: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
