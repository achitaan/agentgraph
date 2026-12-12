"""Descriptive task outcomes. Only record reads project receipts; signals uses the saved aggregates."""
from __future__ import annotations

import hashlib
import math
import statistics
from collections import Counter, defaultdict
from dataclasses import dataclass
from decimal import Decimal
from graphlib import CycleError, TopologicalSorter

from . import check, outputs
from .contract import VERDICTS, WORK_NODE_TYPES, Node, TaskGraph

TASK_TYPES = ("single_work", "separate_work", "dependent_work", "unknown")
STRATEGIES = ("worker", "graph_pair", "controller_pair", "review", "mixed", "unknown")
MAIN_ROLES = ("orchestrator", "main", "user", "human")
LIMITATIONS = ("Recorded graphs only; descriptive, not a comparison or a verified improvement. "
               "Node receipts are subtotals, not task bills; verification is a component. "
               "Extra rounds do not establish wasted work or savings.")


def _amount(value):
    try:
        if type(value) in (int, float) and value >= 0 and math.isfinite(value):
            return value
    except OverflowError:
        pass
    return None


def _count(value):
    return value if type(value) is int and value >= 0 else 0


def _subtotal(values):
    known = [v for v in values if _amount(v) is not None]
    return _amount(float(sum(Decimal(str(v)) for v in known))) if known else None


def _task_type(graph, workers):
    """A work-to-work dependency through a gate or join still orders the work."""
    deps = {n.id: n.depends_on for n in graph.nodes}
    if not workers or graph.truncated or len(deps) != len(graph.nodes):
        return "unknown"
    upstream = set()
    try:
        for key in TopologicalSorter(deps).static_order():
            if key not in deps:
                return "unknown"
            if any(d in workers or d in upstream for d in deps[key]):
                upstream.add(key)
    except CycleError:
        return "unknown"
    if len(workers) == 1:
        return "single_work"
    return "dependent_work" if upstream.intersection(workers) else "separate_work"


@dataclass
class _Run:
    mirror: str | None
    before: int
    rounds: int
    judges: list[dict]
    prices: dict[str, float | None]
    subtotal: float | None
    incomplete: bool
    review_incomplete: bool


def _passed(step):
    return (isinstance(step, dict) and step.get("outcome") == "pass" and type(step.get("exit")) is int
            and step["exit"] == 0 and not step.get("timed_out") and not step.get("error"))


def _main(graph, node):
    return node.agent in MAIN_ROLES or bool(node.session and node.session == graph.session)


def _identity(node: Node):
    """A session is one receipt across assignments; older nodes may only have a local ID."""
    return node.session or (node.id,)


def _controller(graph: TaskGraph, worker: Node, candidates: list[Node]) -> _Run | None:
    """Read only the pinned node run, not a title match, a report or any session text."""
    project = outputs.project_of(graph.path)
    if (not project or not check.RUN_ID.fullmatch(worker.loop_run) or not worker.check
            or _main(graph, worker) or worker.verify in MAIN_ROLES):
        return None
    parts = [".opencode", "loops", worker.loop_run]
    definition = check._read_result(project, [*parts, "definition.json"])
    state = check._read_result(project, [*parts, "run.json"])
    if not isinstance(definition, dict) or not isinstance(state, dict):
        return None
    pin, created = definition.get("node"), _amount(definition.get("created"))
    if (not isinstance(pin, dict) or pin.get("task") != graph.task or pin.get("node") != worker.id
            or pin.get("graph") != graph.path or definition.get("run") != worker.loop_run or state.get("run") != worker.loop_run
            or created is None or state.get("created") != created or not graph.created <= created <= graph.updated
            or worker.started is not None and worker.started != created
            or pin.get("check_sha256") != hashlib.sha256(worker.check.encode("utf-8", "surrogatepass")).hexdigest()
            or definition.get("path") != [worker.agent, worker.verify, worker.agent] or worker.agent == worker.verify
            or pin.get("pair_gate") is not None and sum(g.id == pin["pair_gate"] for g in candidates) != 1):
        return None
    attempts, before = state.get("attempts"), pin.get("before")
    if (not isinstance(attempts, list) or type(before) is not int or before < 0
            or before + len(attempts) != worker.attempts):
        return None
    agents, judges, rounds = [], [], 0
    sessions = {"work": worker.session, "judge": None}
    review_incomplete = False
    for i, attempt in enumerate(attempts, 1):
        if not isinstance(attempt, dict) or attempt.get("n") != i or not isinstance(attempt.get("steps"), list):
            return None
        worked = False
        checked = None
        reviews = []
        for step in attempt["steps"]:
            if not isinstance(step, dict):
                return None
            role, outcome = step.get("role"), step.get("outcome")
            if step.get("kind") == "check":
                if not worked or checked is not None or reviews or role not in (None, "check"):
                    return None
                checked = step
                continue
            session = step.get("session")
            if (step.get("kind") != "agent" or role not in ("work", "judge") or not isinstance(session, str)
                    or not session or session == graph.session or (sessions[role] and sessions[role] != session)):
                return None
            sessions[role] = session
            agents.append(step)
            if outcome in ("returned", "pass", "fail") and (step.get("exit", 0) != 0 or step.get("error")):
                return None
            if role == "work":
                if (worked or step.get("agent") != worker.agent
                        or outcome not in ("returned", "agent_error", "stalled", "no_artifact")):
                    return None
                worked = outcome == "returned"
                continue
            if (not worked or session == sessions["work"] or step.get("agent") != worker.verify
                    or outcome not in ("pass", "fail", "agent_error", "inconclusive", "stalled")
                    or (reviews and reviews[-1]["outcome"] in ("pass", "fail"))
                    or (outcome in ("pass", "fail") and step.get("verdict", outcome) != outcome)
                    or (checked is not None and not _passed(checked))
                    or ("check" in attempt and not _passed(attempt["check"]))):
                return None
            reviews.append(step)
        if reviews:
            # Sparse older receipts may omit the check. A conflicting check is
            # never equivalent to an omitted one, nor is a resend a verdict.
            review_incomplete |= checked is None or reviews[-1]["outcome"] not in ("pass", "fail")
            if reviews[-1]["outcome"] in ("pass", "fail"):
                rounds += 1
                judges.extend(reviews)
    prior = _amount(pin.get("spent_before"))
    current = _subtotal(t.get("cost") for t in agents)
    cumulative = _subtotal((prior, current))
    totals = state.get("totals")
    incomplete = (not isinstance(totals, dict) or totals.get("cost") != current or bool(totals.get("cost_unknown_steps"))
                  or bool(pin.get("unpriced_before")) or (before > 0 and prior is None) or worker.spent != cumulative
                  or any(_amount(t.get("cost")) is None or t.get("cost_incomplete") for t in agents))
    prices = {sid: _subtotal(t.get("cost") for t in agents if t["session"] == sid)
              for sid in sessions.values() if sid}
    return _Run(pin.get("pair_gate"), before, rounds, judges, prices, cumulative, incomplete, review_incomplete)


def observe(graph: TaskGraph, costs: dict) -> dict:
    workers = {n.id: n for n in graph.nodes if n.type in WORK_NODE_TYPES}
    gates = [n for n in graph.nodes if n.type == "gate"]
    candidates = defaultdict(list)
    for gate in gates:
        if len(gate.depends_on) == 1 and gate.depends_on == gate.feedback_to:
            worker = workers.get(gate.depends_on[0])
            if (worker and gate.agent and gate.agent != worker.agent and not _main(graph, gate) and not _main(graph, worker)
                    and (not worker.verify or gate.agent == worker.verify)):
                candidates[worker.id].append(gate)
    declared = {w.id for w in workers.values() if w.verify}
    active = {w.id for w in workers.values() if w.attempts > 0 and w.status != "pending"}
    modes, mirrors = set(), set()
    runs = {}
    missing = rounds_missing = verifier_missing = False
    for worker in workers.values():
        if not (worker.verify and worker.loop_run):
            continue
        choices = candidates[worker.id]
        run = _controller(graph, worker, choices)
        # A pin selects its gate even among several assignments. Without a
        # readable run none of these gates can prove an additional review.
        for gate in choices:
            if not run or gate.id == run.mirror or not gate.session:
                mirrors.add(_identity(gate))
        if not run:
            missing = rounds_missing = verifier_missing = True
            continue
        runs[worker.id] = run

    # Sum repeated turns inside one controller, not copies of its sessions
    # across lanes. On overlap the inclusive worker amounts cannot be added.
    controllers = Counter(sid for run in runs.values() for sid in run.prices)
    mirrors.update(controllers)
    for gate in gates:
        if _identity(gate) in mirrors and (gate.session or gate.spent is not None or gate.unpriced):
            missing = rounds_missing = verifier_missing = True
    # Only fallback to a unique graph assignment after removing all copies
    # of the controller's receipts, including those with different gate IDs.
    companions = set()
    for owner, choices in candidates.items():
        remaining = {_identity(g) for g in choices} - mirrors
        if len(remaining) == 1:
            declared.add(owner)
            companions.update(g.id for g in choices if _identity(g) in remaining)
    covered = set(controllers)
    receipts, reviews, verifier_costs = {}, {}, {}
    split = set()
    for key, run in runs.items():
        if any(controllers[sid] > 1 for sid in run.prices):
            missing = rounds_missing = verifier_missing = True
            split.add(key)
            for sid, amount in run.prices.items():
                if amount is not None:
                    receipts[sid] = max(receipts.get(sid, 0), amount)
        missing |= run.incomplete
        judges = run.judges
        if not judges or run.before or run.review_incomplete:
            rounds_missing = verifier_missing = True
        if judges:
            modes.add("controller_pair")
            sid = judges[0]["session"]
            counts = (run.rounds, len(judges), sum(j["outcome"] == "fail" for j in judges))
            reviews[sid] = max(reviews.get(sid, counts), counts)
            subtotal = _subtotal(j.get("cost") for j in judges)
            spent = workers[key].spent
            if subtotal is None or (spent is not None and subtotal > spent):
                verifier_missing = True
            else:
                verifier_costs[sid] = max(verifier_costs.get(sid, 0), subtotal)
            verifier_missing |= any(_amount(j.get("cost")) is None or bool(j.get("cost_incomplete")) for j in judges)

    # Node spend spans runs and includes controller judges. Use session prices
    # only for uncovered nodes, once per session; never split a shared receipt.
    controller_pairs = len(reviews)
    graph_pairs = set()
    nodes = [n for n in graph.nodes if n.type != "gate" or _identity(n) not in mirrors]
    sessions = Counter(n.session for n in nodes if n.session)
    non_gate_sessions = {n.session for n in nodes if n.session and n.type != "gate"}
    covered.update(n.session for n in nodes if n.session and n.spent is not None)
    for n in nodes:
        sid = n.session
        if n.id in split:
            continue
        if (n.type == "gate" and _main(graph, n)) or (sid in controllers and n.id not in runs):
            missing = rounds_missing = verifier_missing = True
            continue
        amount = runs[n.id].subtotal if n.id in runs and n.spent is None else _amount(n.spent)
        if sid and sid == graph.session:
            amount = None
        elif sid and sid not in covered:
            amount = _amount(costs.get(sid))
        key = _identity(n)
        if amount is not None:
            receipts[key] = max(receipts.get(key, 0), amount)
        missing |= amount is None or bool(n.unpriced) or sessions[sid] > 1
        if n.type != "gate":
            continue
        if n.attempts <= 0 or n.status == "pending" or (n.verdict not in VERDICTS and n.status != "returned"):
            rounds_missing = verifier_missing = True
            continue
        counts = (n.attempts, 0, 0)
        reviews[key] = max(reviews.get(key, counts), counts)
        if sessions[sid] > 1:
            rounds_missing = verifier_missing = True
        if sid not in non_gate_sessions and amount is not None:
            verifier_costs[key] = max(verifier_costs.get(key, 0), amount)
        verifier_missing |= amount is None or bool(n.unpriced)
        owner = n.depends_on[0] if n.depends_on else None
        if owner in active and n.id in companions and (not sid or sid != workers[owner].session):
            graph_pairs.add(key)
            modes.add("graph_pair")

    rounds = sum(r[0] for r in reviews.values())
    turns = sum(r[1] for r in reviews.values())
    refusals = sum(r[2] for r in reviews.values())
    if len(reviews) > controller_pairs + len(graph_pairs):
        modes.add("review")
    strategy = "mixed" if len(modes) > 1 else next(iter(modes), "worker" if active else "unknown")
    return {"task_type": _task_type(graph, workers), "strategy": strategy, "declared_pairs": len(declared),
            "controller_pairs": controller_pairs, "graph_pairs": len(graph_pairs), "judge_turns": turns, "judge_refusals": refusals,
            "verifier_rounds": rounds or None, "verifier_rounds_incomplete": rounds_missing or not rounds,
            "known_node_cost": _subtotal(receipts.values()), "known_verifier_cost": _subtotal(verifier_costs.values()),
            "unpriced_turns": sum(_count(n.unpriced) for n in nodes), "node_cost_incomplete": missing or not receipts,
            "verifier_cost_incomplete": verifier_missing or not rounds}


def _group(task_type, strategy, items):
    runs, observations = zip(*items)
    outcomes = Counter(run.get("outcome") for run in runs)
    row = {"task_type": task_type, "strategy": strategy, "runs": len(items), "passed": outcomes["passed"],
           "abandoned": outcomes["abandoned"], "outcome_unknown": outcomes[None],
           "accepted_first_round": 0, "accepted_after_rework": 0, "accepted_rounds_unknown": 0,
           "extra_worker_rounds": 0, "worker_rounds_unknown_runs": 0, "returned_runs": 0, "rejected_runs": 0,
           "no_progress_runs": 0, "overturned_runs": 0, "false_fail_runs": 0,
           "abandoned_objectives_delivered": 0, "abandoned_objectives_total": 0, "abandoned_coverage_unknown_runs": 0,
           "abandoned_with_delivery": 0, "abandoned_without_rejection": 0,
           # Neither the graph nor node sessions apportion the main chat to a task.
           "cost": None, "cost_incomplete_runs": len(items)}
    for run, obs in items:
        nodes = run["nodes"]
        workers = [n for n in nodes if n["type"] in WORK_NODE_TYPES]
        extra = sum(max(0, n["attempts"] - 1) for n in workers)
        unknown = not workers or any(n["attempts"] < 1 or (n["attempts"] == 1 and n["escalated"]) for n in workers)
        row["extra_worker_rounds"] += extra
        row["worker_rounds_unknown_runs"] += unknown
        if run.get("outcome") == "passed":
            row["accepted_after_rework" if extra else "accepted_rounds_unknown" if unknown else "accepted_first_round"] += 1
        rejected = bool(_count(obs.get("judge_refusals")) or any(
            n["status"] == "failed" or n["verdict"] == "refuted" for n in nodes))
        if run.get("outcome") == "abandoned":
            row["abandoned_without_rejection"] += not rejected
            done, total = run.get("objectives_delivered"), run.get("objectives_total")
            if type(done) is int and type(total) is int and 0 <= done <= total and total:
                row["abandoned_with_delivery"] += done > 0
                row["abandoned_objectives_delivered"] += done
                row["abandoned_objectives_total"] += total
            else:
                row["abandoned_coverage_unknown_runs"] += 1
        row["returned_runs"] += any(n["status"] == "returned" for n in workers)
        row["rejected_runs"] += rejected
        modes = [(n.get("incident") or {}).get("failure_mode") for n in nodes]
        events = run.get("events")
        stalled = isinstance(events, dict) and bool(_count(events.get("stalled")))
        row["no_progress_runs"] += stalled or "no_progress_loop" in modes or any(n["stalled"] for n in nodes)
        summary = run.get("verifier")
        row["overturned_runs"] += isinstance(summary, dict) and bool(_count(summary.get("overturned")))
        row["false_fail_runs"] += "verifier_false_fail" in modes
    for key in ("declared_pairs", "controller_pairs", "graph_pairs", "judge_turns", "judge_refusals", "unpriced_turns"):
        row[key] = sum(_count(o.get(key)) for o in observations)
    row["verifier_rounds"] = sum(_count(o.get("verifier_rounds")) for o in observations) or None
    row["verifier_rounds_incomplete_runs"] = sum(o.get("verifier_rounds_incomplete") is not False for o in observations)
    for name, values in (("wall_seconds", [r.get("duration") for r in runs]),
                         ("known_node_cost", [o.get("known_node_cost") for o in observations]),
                         ("known_verifier_cost", [o.get("known_verifier_cost") for o in observations])):
        known = [v for v in values if _amount(v) is not None]
        row[f"mean_{name}"] = statistics.mean(known) if known else None
        row[f"{name}_runs"] = len(known)
    for kind in ("node", "verifier"):
        row[f"{kind}_cost_incomplete_runs"] = sum(o.get(f"{kind}_cost_incomplete") is not False
                                                or _amount(o.get(f"known_{kind}_cost")) is None for o in observations)
    return row


def signal(runs: list[dict]) -> dict:
    groups = defaultdict(list)
    for run in runs:
        obs = run.get("observation")
        if not isinstance(obs, dict) or obs.get("task_type") not in TASK_TYPES or obs.get("strategy") not in STRATEGIES:
            obs = {}
        groups[obs.get("task_type", "unknown"), obs.get("strategy", "unknown")].append((run, obs))
    return {"runs": len(runs), "limitations": LIMITATIONS,
            "groups": [_group(*key, items) for key, items in sorted(groups.items())]}


def signal_lines(report: dict):
    if report.get("groups"):
        yield f"Strategies: {LIMITATIONS}"
    for row in report.get("groups", []):
        rounds = row["verifier_rounds"] or "unknown"
        def price(kind):
            amount = row[f"mean_known_{kind}_cost"]
            return "unknown" if amount is None else f"${amount:.4g} over {row[f'known_{kind}_cost_runs']} runs"

        yield (f"  {row['task_type']} / {row['strategy']}: {row['passed']}/{row['runs']} passed "
               f"({row['accepted_first_round']} first round), {row['abandoned']} abandoned, "
               f"{row['outcome_unknown']} unknown; {row['extra_worker_rounds']} extra worker rounds "
               f"({row['worker_rounds_unknown_runs']} runs uncertain), verification rounds {rounds} "
               f"({row['verifier_rounds_incomplete_runs']} runs incomplete); mean known node spend {price('node')}, "
               f"verification {price('verifier')}; total spend unknown")
