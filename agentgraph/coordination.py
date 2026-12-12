"""Read-only routing hints for `graph ready`. No check, launch, reconciliation or acceptance."""
from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict

from . import brief, check, contract, loop_pairs, outputs, sources, transitions


def history_issues(raw: dict) -> dict[str, str]:
    """Direct holds from a structurally checked graph's history and gate identities, not a readiness check.

    Compare append positions: timestamps can tie, and `started` records only the first dispatch.
    An active dispatch is normal for a running node. This cannot establish who owns it or whether it
    is live. Callers must still validate the claim, statuses and transitive dependencies.
    """
    nodes = {n["id"]: n for n in raw["nodes"]}
    last = defaultdict(dict)
    for index, event in enumerate(raw.get("events", [])):
        last[event["node"]][event["event"]] = index

    def latest(name, kinds):
        return max(last[name].get(kind, -1) for kind in kinds)

    work = (*transitions.DISPATCH_EVENTS, "retried")
    activity = (*work, "invalidated", "returned")
    receipts = {"failed": ("attempt",), "returned": ("returned",), "passed": transitions.EVALUATION_EVENTS}
    issues = {}
    for name, node in nodes.items():
        status = node.get("status", "pending")
        receipt = latest(name, receipts[status]) if status in receipts else -1
        if status == "pending" and latest(name, activity) >= 0:
            issues[name] = "prior-dispatch"
        elif status in receipts and latest(name, activity) > receipt:
            issues[name] = "uncertain-delivery"
        if node.get("type") != "gate":
            continue
        checked = latest(name, work)  # includes the explicit attempt of an atomically accepted pair
        for dep in node.get("depends_on") or []:
            worker = nodes.get(dep, {})
            if ((node.get("session") and node["session"] == worker.get("session"))
                    or (dep in (node.get("feedback_to") or []) and node.get("agent") == worker.get("agent"))):
                issues[name] = "verifier"
                break
            if status not in ("passed", "returned"):
                continue
            if "invalidated" in last[dep]:
                # Reopened work needs a new check *after* the worker's acceptance, not just another sign-off.
                stale = checked < latest(dep, (*activity, *transitions.EVALUATION_EVENTS))
            else:
                # Preserve legacy passes unless the recorded order proves supersession.
                prior = checked if checked >= 0 else receipt
                stale = 0 <= prior < latest(dep, activity)
            if stale:
                issues[name] = "stale-verification"
    return issues


def _dedicated(worker, gate):
    """A graph companion, not proof of what a run covered or permission to pair."""
    return (gate is not None and worker.type == "implement" and worker.scope
            and worker.verify in ("", "verifier") and gate.type == "gate" and gate.agent == "verifier"
            and gate.depends_on == gate.feedback_to == [worker.id] and not gate.scope
            and not (gate.check or gate.verify or gate.e2e or gate.loop_run))


def _input_issue(raw, record, project, view):
    pins = brief.resolve_pins(raw, record)
    if view and view.bound and not view.superseded:
        frozen = brief.frozen_pins(project, raw["task"], record)
        if frozen is not None and pins != frozen:
            return "stale"
    if any(not p["path"] or p["revision"] != brief._current(raw, p) for p in pins):
        return "stale"
    if pins and (not project or brief.dispatch_refusal(raw, record, pins, project)):
        return "missing"
    if pins and project:
        from . import pairedrun  # local: pairedrun imports this module
        # An accepted producer's bytes must still be what was verified; False is stale or unprovable output.
        if not pairedrun.producer_outputs_current(raw, pins, project):
            return "stale"
    return None


def _budget(node):
    budget = node.budget or {}
    if node.unpriced:
        return "unpriced"
    if (("attempts" in budget and node.attempts >= budget["attempts"])
            or ("cost" in budget and node.spent is not None and node.spent >= budget["cost"])):
        return "budget"
    if node.check and "cost" not in budget:
        return "budget-required"
    return None


def _repair(worker, failure, attempts, owner, row):
    """An exact repeated result, not the number of edits, calls for intervention."""
    if worker.id != failure.id:
        row["from"] = failure.id
    if failure.stalled:
        return "intervene", "stalled"
    if failure.failure_kind and failure.failure_kind != "code":
        return "intervene", failure.failure_kind
    if failure.failure_kind != "code" and failure.verdict != "refuted":
        return "inspect", "cause"
    if attempts and attempts[-1][1]:
        row["evidence"] = f"events[{attempts[-1][0]}]"
        if len(attempts) >= 2 and attempts[-2][1] == attempts[-1][1]:
            return "intervene", "repeat"
    elif not attempts and failure.evidence.strip():
        row["evidence"] = f"{failure.id}:evidence"
    else:
        return "inspect", "evidence"
    if not owner:
        return "inspect", "owner"
    return "repair", "same-owner"


def _run(node, view, row):
    """Only the controller can reconcile a run or validate its report. Never recommend resending."""
    if not view or not view.bound:
        return "inspect", "unbound"
    if view.superseded:  # the node was reopened or restarted after this run: it is not the node's current result
        # Once re-accepted by hand the run no longer speaks for it; history_issues still holds a gate with no fresh evaluation.
        return None if node.status == "passed" else ("inspect", "superseded")
    row["run"] = view.run
    if view.judge:
        row["judge"] = view.judge
    if view.final:
        row["evidence"] = f"node-run-{view.run}.md"
    if view.shown in ("queued", "running") and node.status == "running":
        return "wait", view.shown
    if view.shown in ("interrupted", "paused", "waiting", "cancelled"):
        if view.shown == "interrupted" and view.step_phase == "started":
            return "inspect", "uncertain-delivery"
        return "inspect", view.shown
    if view.shown in ("limit", "stalled", "failed"):
        return "intervene", _budget(node) or view.shown
    if (view.shown != "passed" or node.status not in ("returned", "passed")
            or node.verify != (view.judge or "") or view.last_failed
            or (view.judge and view.verdicts[-1:] != ("pass",))):
        return "inspect", "run"
    return None


def build(raw, path, graph, known):
    """One row per node in declaration order. Only a current, accepted result releases a dependency."""
    by_id = {n.id: n for n in graph.nodes}
    records = {n["id"]: n for n in raw["nodes"]}
    project = outputs.project_of(path)
    cycles, overlaps, limited = contract.dependency_conflicts(graph)
    conflicts = defaultdict(list)
    for a, b in overlaps:
        conflicts[a].append(b)
        conflicts[b].append(a)
    sessions = Counter(n.session for n in graph.nodes if n.session)
    history = history_issues(raw)
    attempts = defaultdict(list)
    for index, event in enumerate(graph.events):
        if event.event == "attempt":
            attempts[event.node].append((index, event.note.split("->", 1)[-1].strip()))
    runs = loop_pairs.read_runs(graph)
    inputs = {n.id: _input_issue(raw, records[n.id], project, runs.get(n.id))
              for n in graph.nodes if n.inputs or n.loop_run}
    live = contract.graph_liveness(graph, known, loop_pairs.controlled(graph, runs))
    starts = loop_pairs.starts(graph)
    gates = loop_pairs.gates(graph)
    feedback = Counter(target for _, target in contract.feedback_edges(graph))
    rows = {n.id: {"id": n.id, "agent": n.agent, "status": n.status} for n in graph.nodes}

    def decide(n, row):
        record = records[n.id]
        gate = gates.get(n.id)
        companion = _dedicated(n, gate) and gate.id not in history
        if companion and n.check:
            row["verifier"] = gate.id
        if n.id in cycles or n.id in n.depends_on:
            return "intervene", "cycle"
        if conflicts[n.id] or (limited and n.scope) or any(not p.strip() for p in n.scope):
            row["conflicts"] = conflicts[n.id]
            return "intervene", "scope"
        if any(not project or not outputs._in_scope(p, n.scope, project) for p in n.changed_paths):
            return "intervene", "interface"
        if any(i.from_node not in n.depends_on and (i.from_node not in by_id or n.id not in by_id[i.from_node].feedback_to)
               for i in n.inputs):
            return "intervene", "interface"
        if inputs.get(n.id):
            return "intervene", inputs[n.id]
        if n.stalled:
            return "intervene", "stalled"
        if n.loop_run:
            action = _run(n, runs.get(n.id), row)
            if action:
                return action
        state = live[n.id][0]
        session = (known or {}).get(n.session)
        if state == "unreported":
            return "inspect", state
        if n.status == "running":
            if getattr(session, sources.STUCK_ATTR, None) is not None:
                return "inspect", "stuck"
            return ("wait", state) if state == "live" else ("inspect", state or "unknown")
        waiting = [dep for dep in n.depends_on if dep not in accepted]
        if waiting:
            row["waiting"] = waiting
            return "hold", "dependencies"
        if reason := history.get(n.id):
            return ("intervene" if reason in ("verifier", "stale-verification") else "inspect"), reason
        if n.status == "blocked" or n.verdict == "unverifiable":
            return "intervene", "blocked"
        if n.status == "returned":
            if n.evidence.strip():
                row.setdefault("evidence", f"{n.id}:evidence")
            return "review", "awaiting-acceptance"
        # A refutation of already accepted work belongs to that worker, not a new reviewer.
        refused = (n.status == "passed" and gate and gate.status == "failed"
                   and not loop_pairs._moved_on(n, gate, starts))
        if gate and gate.id in history and (refused or n.status in ("pending", "failed")):
            return "inspect", "gate"
        if n.status == "passed" and not refused:
            if not n.evidence.strip() or (n.type == "gate" and n.verdict != "confirmed"):
                return "inspect", "evidence"
            return "done", "accepted"
        if graph.status != "running":
            return "intervene", "graph"
        if n.type in ("human", "decision", "join") or n.agent in loop_pairs.NOT_A_WORKER:
            return "intervene", "decision"
        if reason := _budget(n):
            return "intervene", reason
        if n.type in ("gate", "check"):
            if any((view := runs.get(dep)) and view.bound and not view.superseded and view.judge == n.agent for dep in n.depends_on):
                return "inspect", "already-judged"
            if n.status == "failed":
                if len(n.feedback_to) != 1 or gates.get(n.feedback_to[0]) != n:
                    return "intervene", "interface"
                if not loop_pairs._moved_on(by_id[n.feedback_to[0]], n, starts):
                    return "intervene", "refuted"
            elif n.session or n.attempts or n.verdict or n.started:
                return "inspect", "prior-dispatch"
            return "verify", "independent"
        if refused or n.status == "failed":
            failure = gate if refused else n
            if n.type != "implement" or not n.scope or (refused and (not companion or inputs.get(gate.id))):
                return "intervene", "interface"
            owner = (n.session and n.session.strip() and n.session != graph.session and sessions[n.session] == 1
                     and (known is None or (session and not session.busy and session.agent == n.agent)))
            return _repair(n, failure, attempts[failure.id], owner, row)
        if transitions.dispatched(record) or n.session or n.started is not None or n.ended is not None:
            return "inspect", "prior-dispatch"
        if gate and (gate.status != "pending" or gate.stalled or gate.session or gate.attempts or gate.verdict
                     or gate.loop_run or gate.started or inputs.get(gate.id)):
            return "inspect", "gate"
        if feedback[n.id] > 1 and not gate:
            return "intervene", "verifier"
        if n.verify:
            if (not loop_pairs.AGENT.fullmatch(n.verify) or n.verify in (*loop_pairs.NOT_A_WORKER, n.agent)
                    or (gate and gate.agent != n.verify)):
                return "intervene", "verifier"
            row["verify"] = n.verify
        return "dispatch", "new"

    accepted = set()
    for wave in contract.waves(graph):
        for n in wave:
            row = rows[n.id]
            row["action"], row["reason"] = decide(n, row)
            if row["action"] == "done":
                accepted.add(n.id)
    return {"task": graph.task, "status": graph.status, "updated": graph.updated,
            "ready": [key for key, row in rows.items() if row["action"] == "dispatch"], "nodes": list(rows.values())}


def render(doc):
    lines = [f"{doc['task']}  ready: " + (", ".join(doc["ready"]) or "none") + "  (advisory; inspect = do not resend)"]
    for row in doc["nodes"]:
        if row["action"] == "done":
            continue
        details = " ".join(f"{k}={','.join(v) if isinstance(v, list) else v}" for k, v in row.items()
                           if k not in ("id", "agent", "status", "action", "reason"))
        lines.append(f"{row['id']} ({row['agent']}) {row['status']}: {row['action']} [{row['reason']}] {details}".rstrip())
    return "\n".join(lines)


def show(task, directory, as_json):
    try:
        path = outputs.find_graph(task, outputs.graph_dirs(directory))
        raw, _ = check._read_raw(path)
        if not raw or raw.get("task") != task or check._raw_issues(raw):
            raise ValueError
        graph = sources.graph_from_raw(raw, path)
        if (len({n.id for n in graph.nodes}) != len(graph.nodes)
                or any(n.status not in contract.NODE_STATUSES or n.type not in contract.NODE_TYPES or n.attempts < 0
                       for n in graph.nodes)
                or any(not loop_pairs.AGENT.fullmatch(value) for value in
                       [task, *(v for n in graph.nodes for v in (n.id, n.agent, *n.depends_on))])):
            raise ValueError
        sessions, _ = sources._read_checked(sources.DB_PATH) if any(n.session for n in graph.nodes) else (None, [])
        doc = build(raw, path, graph, None if sessions is None else {s.id: s for s in sessions})
    except (outputs.OutputError, OSError, ValueError, TypeError, RecursionError):
        print("graph ready: missing, ambiguous or invalid task or run; inspect with agentgraph check", file=sys.stderr)
        return 2
    print(json.dumps(doc) if as_json else render(doc))
    return 0
