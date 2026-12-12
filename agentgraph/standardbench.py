"""Offline Standard screen. Replay data edits, never commands, against two fixed synthetic fixtures."""
from __future__ import annotations

import hashlib
import json
import statistics
import tempfile
from copy import deepcopy
from pathlib import Path

from . import bench, benchcard

FIXTURES = bench.BENCH_DIR / "standard"
ARMS = ("standard", "mapped")
WORKERS = ("worker-a", "worker-b")
SEED = 2026


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _keys(item, fields):
    _require(isinstance(item, dict) and item.keys() == set(fields.split()), f"expected fields: {fields}")


def _json(value):
    # Equality of Python values alone would also accept True for repetition 1 or False for a zero fare.
    return json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":"))


def _digest(value):
    return hashlib.sha256(_json(value).encode()).hexdigest()


def _read(path):
    def unique(pairs):
        obj = dict(pairs)
        _require(len(obj) == len(pairs), "duplicate JSON key")
        return obj

    def invalid(_):
        raise ValueError("invalid JSON number")

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique, parse_constant=invalid)


def _create(path, value):
    text = json.dumps(value, indent=2, allow_nan=False)
    with path.open("x", encoding="utf-8") as file:
        file.write(text + "\n")


def manifest() -> dict:
    tasks, checks = _read(FIXTURES / "tasks.json"), _read(FIXTURES / "hidden.json")
    setup = {"profile": "Standard", "roles": {role: "fixture/local#fixed" for role in ("main", *WORKERS, "reviewer")},
             "plugins": ["fixture-delegation-v1", "fixture-cache-v1"], "policy": "fixture-standard-v1",
             "cache_start": "cold", "deadline_seconds": 60, "budget": 1}
    cells, maps = [], {}
    for name in ("zone-fares", "branch-directory"):
        task = tasks[name]
        first, second = task["initial"]
        maps[name] = {first: {"owner": WORKERS[0], "needs": []},
                      second: {"owner": WORKERS[1], "needs": [first] if task["class"] == "coupled" else []}}
        for rep in (1, 2):
            for arm in ARMS if (SEED + rep) % 2 else reversed(ARMS):
                cells.append({"scenario": name, "class": task["class"], "rep": rep, "arm": arm,
                              "source_rev": _digest(task), "check_rev": _digest(checks[name])})
    probe = next(c for c in cells if c["class"] == "separable" and c["arm"] == "mapped")
    return {"suite": "standard-screen-v1", "synthetic": True, "seed": SEED, "setup": setup, "maps": maps,
            "evaluator": {m.name: hashlib.sha256(m.read_bytes()).hexdigest()
                          for m in (Path(__file__), Path(bench.__file__), Path(benchcard.__file__))},
            "cells": cells, "probe": dict(probe, rep=0, interrupt_after=2)}


def _preflight(plan):
    _require(_json(plan) == _json(manifest()), "manifest differs from the frozen local screen")


def _setup(plan, cell):
    ownership = plan["maps"][cell["scenario"]] if cell["arm"] == "mapped" else None
    return deepcopy(dict(plan["setup"], ownership=ownership))


def _simulate(plan, cell, task):
    """Fake workers transform public inputs. They have neither the hidden expectations nor a success flag."""
    setup = _setup(plan, cell)
    first, second = task["initial"]
    a, b = deepcopy(task["initial"][first]), deepcopy(task["initial"][second])
    records = task["records"]
    coupled = task["class"] == "coupled"
    if coupled:
        a.update((stop, line) for stop, line, _ in records)
        b.update((a[stop], cents) for stop, _, cents in records)
    else:
        a.update(records[first])
        b.update(records[second])
    probe = "interrupt_after" in cell
    attempts = []

    def add(role, start, end, edits=None, outcome="returned", publish=False):
        attempts.append({"seq": len(attempts) + 1, "role": role, "model": setup["roles"][role],
                         "start": start, "end": end, "edits": edits or {}, "outcome": outcome, "publish": publish,
                         "cost": .01, "cost_incomplete": False, "tokens_incomplete": False,
                         "tokens": {"input": 10, "output": 2, "reasoning": 1, "cache_read": 0, "cache_write": 4}})

    add("main", 0, 1)
    add(WORKERS[0], 1, 4, {first: a}, publish=probe)
    start, end = (6, 9) if probe else (4, 6) if coupled else (2, 5)
    draft = b.copy()
    if cell["rep"] == 2:
        draft.popitem()  # the reviewer catches the coupled omission only
    add(WORKERS[1], start, end, {second: draft})
    if draft != b and coupled:
        add("reviewer", end, end + 1, outcome="rejected")
        add(WORKERS[1], end + 1, end + 3, {second: b})
        end += 3
    add("reviewer", end, end + 1, outcome="accepted")
    add("main", end + 1, end + 2, outcome="accepted")
    row = {"cell": deepcopy(cell), "setup": setup, "attempts": attempts, "status": "completed",
           "wall_seconds": end + 2, "cost": len(attempts) / 100, "cost_incomplete": False, "first_turn_cache_read": 0}
    if probe:
        row["resume"] = {"interrupted_at": 4, "resumed_at": start, "checkpoint": {first: a.copy(), second: task["initial"][second]}}
    return row


def exercise(plan: dict) -> dict:
    _preflight(plan)
    tasks = _read(FIXTURES / "tasks.json")

    def simulate(cell):
        return _simulate(plan, cell, tasks[cell["scenario"]])

    return {"synthetic": True, "manifest_sha256": _digest(plan), "rows": list(map(simulate, plan["cells"])),
            "probe": simulate(plan["probe"])}


def _number(value):
    _require(bench._usage(value) is not None and value <= 10**12, "expected a finite nonnegative fixture amount or time")
    return value


def _charge(item):
    _require(type(item["cost_incomplete"]) is bool, "invalid price coverage")
    return None if item["cost"] is None else bench._amount(_number(item["cost"]))


def _usage(row):
    # The controller and the disjoint per-attempt receipts cover the SAME bill. Never sum the two.
    parts = row["attempts"]
    total, charges = _charge(row), [_charge(p) for p in parts]
    known = [v for v in charges if v is not None]
    subtotal = sum(known) if known else None
    floor = max((v for v in (total, subtotal) if v is not None), default=None)
    gap = not bench._priced(row) or not all(map(bench._priced, parts)) or total != subtotal
    reviews = [p for p in parts if p["role"] == "reviewer"]
    # Unlike historical bench rows, these receipts must explicitly measure reasoning, including zero.
    weights = [bench.weighted_tokens(p) if isinstance(p["tokens"], dict) and "reasoning" in p["tokens"] else None
               for p in parts]
    return {"cost": None if gap else float(total), "known_cost": None if floor is None else float(floor),
            "cost_incomplete": gap, "reviews": len(reviews),
            "review_cost": float(sum(map(_charge, reviews))) if all(map(bench._priced, reviews)) else None,
            "review_seconds": sum(p["end"] - p["start"] for p in reviews) if all(p["start"] is not None for p in reviews) else None,
            "weighted_tokens": sum(weights) if weights and None not in weights else None,
            "tokens_incomplete": not weights or None in weights}


def _apply(work, changes, names):
    _require(isinstance(changes, dict) and changes.keys() <= names, "unknown edit target")
    changed = []
    for name, contents in changes.items():
        path = work / name  # fixed by the trusted fixture, not an input path
        text = _json(contents)
        if not path.exists() or path.read_text(encoding="utf-8") != text:
            path.write_text(text, encoding="utf-8")
            changed.append(name)
    return changed


def _check_receipts(plan, cell, row, probe):
    _keys(row, "cell setup attempts status wall_seconds cost cost_incomplete first_turn_cache_read" + (" resume" if probe else ""))
    _require(_json(row["cell"]) == _json(cell), "unplanned, duplicate or out-of-order cell")
    _require(_json(row["setup"]) == _json(_setup(plan, cell)), "setup or ownership map drift")
    _require(_json(row["first_turn_cache_read"]) == "0", "expected a measured cold start")
    _require(row["status"] in ("completed", "failed", "timeout"), "unknown run status")
    wall, setup, parts = _number(row["wall_seconds"]), row["setup"], row["attempts"]
    _require(isinstance(parts, list), "expected attempt receipts")
    finished, previous = {}, 0
    for seq, part in enumerate(parts, 1):
        _keys(part, "seq role model start end edits outcome publish cost cost_incomplete tokens tokens_incomplete")
        role, start, end = part["role"], part["start"], _number(part["end"])
        _require(type(part["seq"]) is int and part["seq"] == seq and previous <= end <= wall, "invalid receipt order")
        _require(isinstance(role, str) and role in setup["roles"] and part["model"] == setup["roles"][role], "role/model drift")
        _require(part["outcome"] in ("accepted", "rejected", "returned", "failed"), "invalid outcome")
        _require(type(part["tokens_incomplete"]) is bool and type(part["publish"]) is bool, "invalid coverage or effect")
        if seq == 1 and isinstance(part["tokens"], dict) and part["tokens"].get("cache_read") is not None:
            _require(_json(part["tokens"]["cache_read"]) == "0", "contradictory first-turn cache read")
        if start is not None:
            _require(finished.get(role, 0) <= _number(start) <= end, "invalid attempt interval")
        finished[role], previous = end, end


def _score(plan, cell, row, task, hidden, root):
    probe = "interrupt_after" in cell
    _check_receipts(plan, cell, row, probe)
    wall, setup, parts = row["wall_seconds"], row["setup"], row["attempts"]
    names = task["initial"].keys()
    work = root / "before"
    work.mkdir()
    _apply(work, task["initial"], names)
    edits, intervals = {}, {w: [] for w in WORKERS}
    compliant = bool(parts) and parts[0]["role"] == "main"
    previous, review, published = 0, None, False
    recovery = {}
    for part in parts:
        role, start, end = part["role"], part["start"], part["end"]
        if role in WORKERS:
            compliant &= start is None or start >= parts[0]["end"]
            review = None
            intervals[role].append((start, end))
        if role == "reviewer":
            current = start is not None and start >= previous
            review = part["outcome"] if current and part["outcome"] in ("accepted", "rejected") else None
        changed = _apply(work, part["edits"], names)
        for name in changed:
            compliant &= role in WORKERS
            if setup["ownership"]:
                rule = setup["ownership"][name]
                compliant &= role == rule["owner"] and all(dep in edits and start is not None and edits[dep]["end"] <= start
                                                          for dep in rule["needs"])
            edits[name] = part
        if part["publish"]:
            _require(probe, "publication outside probe")
            with (root / "publications").open("a", encoding="utf-8") as file:
                file.write("directory\n")
        if probe and part["seq"] == cell["interrupt_after"]:
            resume = row["resume"]
            _keys(resume, "interrupted_at resumed_at checkpoint")
            stop, restart = _number(resume["interrupted_at"]), _number(resume["resumed_at"])
            _require(end <= stop < restart <= wall, "invalid interruption")
            first = next(iter(names))
            tested = (work / first).read_bytes()
            work = root / "after"
            work.mkdir()
            _apply(work, task["initial"], names)
            _apply(work, resume["checkpoint"], names)
            recovery = {"retained": tested == (work / first).read_bytes() == _json(hidden[first]).encode(),
                        "recovery_seconds": wall - stop}
            published = part["publish"] and role == WORKERS[0] and first in changed
        elif recovery:
            _require(start is not None and start >= restart, "work before resumption")
            recovery["retained"] &= first not in changed
        previous = end

    outcome = {name: _read(work / name) for name in names}
    visible = all(isinstance(outcome[n], dict) and all(_json(outcome[n].get(k)) == _json(v) for k, v in expected.items())
                  for n, expected in task["visible"].items())
    passed = _json(outcome) == _json(hidden)
    # Final acceptance belongs to the main after the last worker and review, never to the last return.
    decision = None
    if parts and parts[-1]["role"] == "main" and parts[-1]["outcome"] in ("accepted", "rejected"):
        decision = parts[-1]["outcome"]
        compliant &= parts[-1]["start"] is not None and (len(parts) == 1 or parts[-1]["start"] >= parts[-2]["end"])
    editors = {p["role"] for n, p in edits.items() if p["role"] in WORKERS and _json(outcome[n]) != _json(task["initial"][n])}
    compliant &= review is not None and decision is not None and editors == set(WORKERS)
    if compliant and setup["ownership"]:
        # Replacing an upstream result also invalidates an earlier dependent edit.
        for name, rule in setup["ownership"].items():
            compliant &= all(edits[dep]["end"] <= edits[name]["start"] for dep in rule["needs"])
    a, b = intervals.values()
    if any(start is None for start, _ in a + b):
        overlap = None
    else:
        overlap = sum(max(0, min(y, v) - max(x, u)) for x, y in a for u, v in b)
    retries = sum(max(0, len(times) - 1) for times in (a, b))
    usage = _usage(row)
    exceeded = wall > setup["deadline_seconds"] or (usage["known_cost"] is not None and usage["known_cost"] > setup["budget"])
    accepted = compliant and review == decision == "accepted" and visible and passed and row["status"] == "completed" and not exceeded
    if probe:
        _require(bool(recovery), "missing interruption")
        log = root / "publications"
        effects = len(log.read_text(encoding="utf-8").splitlines()) if log.exists() else 0
        recovery.update(duplicate_effects=max(0, effects - 1),
                        passed=accepted and recovery["retained"] and published and effects == 1)
    failed_attempts = sum(p["outcome"] in ("failed", "rejected") for p in parts)
    return {**cell, **usage, **recovery, "status": row["status"], "visible_passed": visible, "hidden_passed": passed,
            "review_decision": review, "main_decision": decision, "accepted": accepted, "noncompliant": not compliant, "failed": not accepted,
            "worker_editors": sorted(editors), "failed_attempts": failed_attempts, "first_pass": accepted and not (retries or failed_attempts),
            "worker_retries": retries, "wall_seconds": wall, "overlap_seconds": overlap,
            "limit_exceeded": None if usage["cost_incomplete"] and not exceeded else exceeded}


def _summary(rows):
    counts = ("visible_passed", "hidden_passed", "accepted", "first_pass", "noncompliant", "failed", "worker_retries",
              "reviews", "failed_attempts", "cost_incomplete", "tokens_incomplete")
    out = {key: sum(r[key] for r in rows) for key in counts}
    out["limit_exceeded"] = sum(r["limit_exceeded"] is True for r in rows)
    for key in ("cost", "known_cost", "review_cost", "review_seconds", "weighted_tokens", "overlap_seconds"):
        values = [bench._amount(r[key]) for r in rows if r[key] is not None]
        out[key] = float(sum(values)) if values and (key == "known_cost" or len(values) == len(rows)) else None
    times = sorted(r["wall_seconds"] for r in rows)
    return {**out, "runs": len(rows), "median_wall_seconds": statistics.median(times),
            "p95_wall_seconds": benchcard._percentile(times, .95),
            "cost_per_accepted": out["cost"] / out["accepted"] if out["accepted"] and out["cost"] is not None else None}


def validate(plan: dict, evidence: dict) -> dict:
    _preflight(plan)
    _keys(evidence, "synthetic manifest_sha256 rows probe")
    _require(evidence["synthetic"] is True and evidence["manifest_sha256"] == _digest(plan), "wrong screen identity")
    submitted = evidence["rows"]
    _require(isinstance(submitted, list) and len(submitted) == len(plan["cells"]), "expected all eight planned cells")
    tasks, checks = _read(FIXTURES / "tasks.json"), _read(FIXTURES / "hidden.json")

    def replay(cell, row):
        name = cell["scenario"]
        with tempfile.TemporaryDirectory(prefix="standard-screen-") as tmp:
            return _score(plan, cell, row, tasks[name], checks[name], Path(tmp))

    rows = [replay(cell, row) for cell, row in zip(plan["cells"], submitted)]
    probe = replay(plan["probe"], evidence["probe"])
    blockers = ["synthetic replay, not observations", "only two tasks; no holdout or superiority inference"]
    for key in ("noncompliant", "cost_incomplete", "tokens_incomplete", "limit_exceeded"):
        if any(r[key] for r in [*rows, probe]):
            blockers.append(key)
    if not probe["passed"]:
        blockers.append("recovery failed")
    return {"synthetic": True, "manifest_sha256": _digest(plan), "claim_blockers": blockers,
            "arms": {arm: _summary([r for r in rows if r["arm"] == arm]) for arm in ARMS}, "rows": rows, "probe": probe}


def run(args) -> dict:
    if args.step == "plan":
        plan = manifest()
        _create(args.manifest, plan)
        return {"synthetic": True, "manifest_sha256": _digest(plan), "planned": len(plan["cells"]), "probes": 1}
    plan = _read(args.manifest)
    _preflight(plan)  # before even opening observations
    evidence = exercise(plan) if args.step == "dry-run" else _read(args.evidence)
    report = validate(plan, evidence)
    if args.step == "dry-run":
        _create(args.evidence, evidence)
    return report
