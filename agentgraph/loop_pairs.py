"""The paired lanes of a task graph: one worker node and its independent verifier, and where the pair stands (`graph.loop_pairs`).

A pair is found from what the graph and the loop controller record, never from a session title, an agent role or a name:

- an **explicit gate**: a node G that is not the worker's own agent, `depends_on` the worker W and sends feedback (`feedback_to`) to W
  and to no other node. A reviewer whose feedback goes to several nodes is not anyone's companion. When W has more than one such gate,
  the one whose agent is W's pinned `verify` is taken; when that does not settle it, W has no gate (nothing is guessed).
- a **bound controller run**: W's `loop_run` names a run folder in the project's `.opencode/loops` whose `definition.json` was written
  by `agentgraph node run` for exactly this graph's task, this node and this run id, and whose loop has a judge (`verify`). Such a pair
  is `mode: "controller"`; its judge works inside the controller, so `verifier` is the gate's id when there is one, else null.

A worker with neither (a check-only loop, a `loop_run` whose record is missing or belongs to something else and no gate) is no pair: its
node is still in `graph.nodes`. Two lanes with the same worker and verifier roles are two pairs: the key is the worker's node id.

`phase` is read from the controller's record while the run is the node's current one (the node `running`, the run not over), else from
the node statuses: a refuted gate with the worker running again is `repairing` (the old verdict stays in `last_verdict`); a running node
whose session is idle or unknown to the database (`liveness` quiet or orphan) is `stalled`, never active; a run with no controller is
`stalled`, a paused or waiting one `paused`. `round` counts verifier cycles (controller attempts; gate attempts), never provider retries.
`automatic` is true only while a live controller is repairing. A run that the graph's event log shows was superseded (the node reopened
or started again after the run's claim, as a manual rework does while `loop_run` still names the run) gives nothing, and a gate pass
that checked an older version of the worker (`stale_pass`, the rule `graph ready` applies) is no verdict on its newest work. A gate reopened after a confirmed pass (`reopened`)
is not a refusal: no invented `refuted`, and no round jump without a real cycle. Nothing here keeps a message, a goal, a session id or a path.
"""
from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass, replace
from pathlib import Path

PHASES = ("queued", "working", "checking", "verifying", "repairing", "returned", "passed", "blocked", "paused", "failed", "stalled")
ACTIVE = ("working", "checking", "verifying", "repairing")
STUCK = ("stalled", "paused", "failed", "blocked")  # a lane that needs a person: counted with the stuck loops
NOT_A_WORKER = ("orchestrator", "user")
NOT_A_WORK_TYPE = ("check", "join", "human", "gate")
AGENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}")
MAX_PAIRS = 200
MAX_RUNS = 64          # run folders read for one snapshot (every running node's run is read regardless, as liveness needs it)
RUN_BYTES = 4_000_000  # a run.json or definition.json larger than this is not read
_DEAD = ("quiet", "orphan")
_LATER = ("dispatched", "retried", "invalidated")  # a worker event after a run's claim that ends the run's say over the node
_FINAL_PHASE = {"passed": "returned", "failed": "failed", "limit": "failed", "stalled": "failed"}  # other final statuses: blocked


@dataclass(frozen=True)
class RunView:
    """What a snapshot keeps of one loop run: only small tokens and counts."""

    run: str
    shown: str               # looprun.shown_status, or "missing"
    final: bool
    bound: bool              # definition.json says: node run of this graph's task, this node, this run
    judge: str | None        # the in-controller verifier agent
    before: int              # rounds of the node before this run
    retry: bool
    attempts: int            # attempts started in this run
    step: str | None         # the step under way (cursor)
    step_phase: str | None
    next_step: str | None
    verdicts: tuple          # judge outcomes in order: "pass" / "fail"
    last_failed: bool        # the last finished attempt failed its check or its judge
    created: float | None = None  # when the run was created (run.json), to place a claim the log does not name
    superseded: bool = False  # the graph's event log shows the node was reopened or started again after this run's claim


def _int(value) -> int:
    return value if type(value) is int and value > 0 else 0


def _text(value) -> str:
    return value if isinstance(value, str) else ""


def _load(path: Path):
    """A small JSON file that is a plain file (no link), or None."""
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > RUN_BYTES:
            return None
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _same_file(a, b) -> bool:
    try:
        return os.path.realpath(str(a)) == os.path.realpath(str(b))
    except (OSError, ValueError, TypeError):
        return False


def _view(graph, node, root: Path) -> RunView | None:
    from . import looprun  # large: only a graph with a node that names a run needs it
    run = node.loop_run
    try:
        folder = looprun.run_dir(root, run)
    except looprun.LoopError:
        return None
    missing = RunView(run, "missing", False, False, None, 0, False, 0, None, None, None, (), False)
    if folder.is_symlink():
        return missing
    state = _load(folder / "run.json")
    if state is None:
        return missing
    try:
        shown = looprun.shown_status(folder, state)
    except (OSError, ValueError, TypeError):
        shown = "unknown"
    shown = shown if isinstance(shown, str) and AGENT.fullmatch(shown) else "unknown"
    definition = _load(folder / "definition.json") or {}
    info = definition.get("node") if isinstance(definition.get("node"), dict) else {}
    bound = (definition.get("run") == run and state.get("run") in (run, None) and info.get("task") == graph.task
             and info.get("node") == node.id and bool(graph.path) and _same_file(info.get("graph"), graph.path))
    path = definition.get("path") if isinstance(definition.get("path"), list) else []
    judge = path[1] if len(path) == 3 and path[0] == node.agent and isinstance(path[1], str) and AGENT.fullmatch(path[1]) else None
    attempts = [a for a in state.get("attempts") or [] if isinstance(a, dict)]
    verdicts, last_failed = [], False
    for attempt in attempts:
        steps = [s for s in attempt.get("steps") or [] if isinstance(s, dict)]
        for entry in steps:
            if entry.get("role") == "judge" and entry.get("outcome") in ("pass", "fail"):
                verdicts.append(entry["outcome"])
        done = [s for s in steps if s.get("outcome") is not None and s.get("role") in ("check", "judge")]
        if done:
            last_failed = done[-1].get("outcome") != "pass"
    cursor = state.get("cursor") if isinstance(state.get("cursor"), dict) else {}
    n = cursor.get("attempt") if type(cursor.get("attempt")) is int and cursor.get("attempt") > 0 else len(attempts)
    return RunView(run, shown, state.get("status") in looprun.FINAL, bool(bound), judge, _int(info.get("before")), info.get("retry") is True,
                   n, _text(cursor.get("step")) or None, _text(cursor.get("phase")) or None, _text(cursor.get("next")) or None,
                   tuple(verdicts), last_failed, created=state.get("created") if _number(state.get("created")) else None)


def _cut(graph) -> bool:
    return any(isinstance(item, str) and item.startswith("events:") for item in getattr(graph, "truncated", None) or [])


def _superseded(graph, node_id: str, run: str, created) -> bool:
    """Whether the graph's append-only event log shows the node reopened (`invalidated`) or started again (`dispatched`, `retried`)
    after this run claimed it. The claim is the node's start whose note is the controller's own (`loop run RUN`, or `loop run RUN pair
    ...`); a log without it (written before that note) is read by time: a reopen at or after the run's `created`, or a second start
    since then. A graph with no event log at all proves nothing either way and keeps the run; a log cut on reading may have lost the
    newest events, so the run is not trusted."""
    if _cut(graph):
        return True
    mine = [event for event in graph.events if event.node == node_id and event.event in _LATER]
    claims = [index for index, event in enumerate(mine) if event.event != "invalidated" and isinstance(event.note, str)
              and (event.note == f"loop run {run}" or event.note.startswith(f"loop run {run} "))]
    if claims:
        return any(event.event in _LATER for event in mine[claims[-1] + 1:])
    if not _number(created):
        return False
    since = [event for event in mine if _number(event.time) and event.time >= created]
    return any(event.event == "invalidated" for event in since) or sum(event.event != "invalidated" for event in since) > 1


def read_runs(graph) -> dict[str, RunView]:
    """The loop runs the graph's nodes name, by node id: every running node's run, then the others in graph order up to MAX_RUNS. Read
    once per snapshot; a graph outside a project's `.opencode` folder, or with no `loop_run`, reads nothing."""
    from . import contract
    named = [node for node in graph.nodes if isinstance(getattr(node, "loop_run", None), str) and node.loop_run and isinstance(node.id, str)]
    root = contract._project_root(graph.path) if named and isinstance(graph.path, str) and graph.path else None
    if root is None:
        return {}
    named.sort(key=lambda node: node.status != "running")  # stable: running first, then graph order
    found: dict[str, RunView] = {}
    for count, node in enumerate(named):
        if count >= MAX_RUNS and node.status != "running":
            break
        view = _view(graph, node, Path(str(root)))
        if view is not None:
            if view.bound and _superseded(graph, node.id, view.run, view.created):
                view = replace(view, superseded=True)
            found[node.id] = view
    return found


def controlled(graph, runs: dict[str, RunView]) -> set[str]:
    """`contract.controlled_runs` from runs already read: the runs of running nodes that a live controller holds (or that were queued a
    moment ago)."""
    return {view.run for node in graph.nodes if node.status == "running" and (view := runs.get(node.id)) is not None
            and view.run == node.loop_run and not view.superseded and view.shown in ("running", "queued")}


def _worker(node) -> bool:
    return (isinstance(node.id, str) and bool(node.id) and isinstance(node.agent, str) and bool(AGENT.fullmatch(node.agent))
            and node.agent not in NOT_A_WORKER and node.type not in NOT_A_WORK_TYPE)


def gates(graph) -> dict[str, object]:
    """worker id -> its one explicit gate node (see the module's rules)."""
    by_id = {node.id: node for node in graph.nodes if isinstance(node.id, str)}
    candidates: dict[str, list] = {}
    for gate in graph.nodes:
        if not isinstance(gate.id, str) or not isinstance(gate.agent, str) or gate.agent in NOT_A_WORKER or not AGENT.fullmatch(gate.agent):
            continue
        targets = {target for target in gate.feedback_to if target in by_id and target != gate.id}
        if len(targets) != 1:
            continue
        (target,) = targets
        worker = by_id[target]
        if target in gate.depends_on and _worker(worker) and worker.agent != gate.agent:
            candidates.setdefault(target, []).append(gate)
    chosen = {}
    for target, found in candidates.items():
        if len(found) > 1:
            pinned = by_id[target].verify
            found = [gate for gate in found if pinned and gate.agent == pinned]
        if len(found) == 1:
            chosen[target] = found[0]
    return chosen


def _refused(gate, reopened: bool = False) -> bool:
    """The gate's last cycle did not end accepted: refuted or failed, or sent back to pending after it ran (unless that reset reopened a
    confirmed pass: `reopened`)."""
    return (gate.verdict == "refuted" or gate.status == "failed"
            or (not reopened and gate.status == "pending" and _int(gate.attempts) >= 1 and gate.verdict != "confirmed"))


_VERDICT_EVENTS = ("attempt", "returned", "evaluated", "joined", "completed")  # `attempt` is a refusal; the others are a pass


def reopened(gate, last) -> bool:
    """Whether a pending gate that ran (attempts, no verdict: `graph edit` drops the verdict on a reset) was reopened after a pass, not
    refused: the newest verdict event of the gate in the log is a return or an evaluation, not a refusal (`attempt`). Without a log, or
    with a cut one, or with no such event, nothing says so and the gate stays refused."""
    if gate is None or last is None or gate.status != "pending" or gate.verdict:
        return False
    mine = last.get(gate.id, {})
    seen = {kind: mine[kind] for kind in _VERDICT_EVENTS if kind in mine}
    return bool(seen) and max(seen, key=seen.get) != "attempt"


def _took_part(gate) -> bool:
    """Whether the gate has run at all (it has a status other than `pending`, an attempt or a verdict)."""
    return gate.status != "pending" or _int(gate.attempts) >= 1 or bool(gate.verdict)


def _dead(liveness, node_id) -> bool:
    return (liveness.get(node_id) or (None, None))[0] in _DEAD


_STARTS = ("dispatched", "retried")  # what `agentgraph graph edit` appends when a node goes to `running`


def starts(graph) -> dict[str, tuple[int, int]] | None:
    """node id -> (index of its last start in the event log, how many starts), from the graph's append-only event log; None when the
    log was cut on reading (then its order proves nothing)."""
    if _cut(graph):
        return None
    found: dict[str, tuple[int, int]] = {}
    for index, event in enumerate(graph.events):
        if event.event in _STARTS and isinstance(event.node, str):
            found[event.node] = (index, found.get(event.node, (0, 0))[1] + 1)
    return found


_GATE_WORK = ("dispatched", "attempt", "retried")  # a gate's check began (`attempt`: the one an accepted pair records)
_ACTIVITY = (*_GATE_WORK, "invalidated", "returned")
_EVALUATED = ("evaluated", "joined", "completed")


def history(graph) -> dict[str, dict[str, int]] | None:
    """node id -> event name -> index of its newest such event in the graph's log; None when the log was cut on reading."""
    if _cut(graph):
        return None
    last: dict[str, dict[str, int]] = {}
    for index, event in enumerate(graph.events):
        if isinstance(event.node, str) and isinstance(event.event, str):
            last.setdefault(event.node, {})[event.event] = index
    return last


def stale_pass(worker, gate, last) -> bool:
    """Whether the gate's pass (`passed` or `returned`) checked an older version of the worker: the rule `graph ready` applies
    (coordination.history_issues, `stale-verification`). Reopened work needs a check that began after the worker's newest activity or
    acceptance; otherwise a check (or, with none in the log, the gate's receipt) older than the worker's newest activity is stale. No
    log, or a cut one, proves nothing."""
    if gate is None or last is None or gate.status not in ("passed", "returned"):
        return False
    mine, theirs = last.get(gate.id, {}), last.get(worker.id, {})

    def latest(events, kinds):
        return max((events.get(kind, -1) for kind in kinds), default=-1)

    checked = latest(mine, _GATE_WORK)
    if "invalidated" in theirs:
        return checked < latest(theirs, (*_ACTIVITY, *_EVALUATED))
    prior = checked if checked >= 0 else latest(mine, _EVALUATED if gate.status == "passed" else ("returned",))
    return 0 <= prior < latest(theirs, _ACTIVITY)


def _number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value == value and abs(value) != float("inf")


def _ran(gate, started) -> int:
    """How many cycles the gate has run (or is running): its attempts, or its starts in the log when the attempts lag."""
    count = (started or {}).get(gate.id, (None, 0))[1]
    finished = _refused(gate) or gate.status in ("passed", "returned", "failed", "blocked", "running")
    return max(_int(gate.attempts), count, 1 if finished else 0)


def _moved_on(worker, gate, started) -> bool:
    """Whether the worker was sent back since the gate's refusal (the repair has begun, or is done). A gate runs only on a passed
    worker, so a worker that is not `passed` now has moved on. A `passed` worker has moved on when the event log shows a start of the
    worker after the gate's last start; without that order, when the gate ran once and the worker passed after the gate first
    started (`finished` after the gate's `started`, which keeps the first dispatch only). The worker's attempts are no sign: it may
    take several tries before its first refusal. With no evidence the refusal stands."""
    if worker.status != "passed":
        return True
    if started is not None and gate.id in started:
        return started.get(worker.id, (-1, 0))[0] > started[gate.id][0]
    if _ran(gate, started) == 1 and _number(worker.finished) and _number(gate.started):
        return worker.finished > gate.started
    return False


def _graph_phase(worker, gate, liveness, started=None, stale=False, reset=False) -> str:
    """The phase from the node statuses (an orchestrated pair, or a controller pair whose run is not the node's current one), and from
    the event log for whether a refusal is fresh or already repaired (`_moved_on`) and whether a pass is stale (`stale_pass`: then the
    gate has still to check the worker's newest work)."""
    status = worker.status
    if worker.stalled is True and status != "passed":
        return "stalled"
    if gate is None:
        if status == "running":
            return "stalled" if _dead(liveness, worker.id) else "working"
        return {"passed": "passed", "returned": "returned", "failed": "failed", "blocked": "blocked"}.get(status, "queued")
    if status == "passed" and gate.status == "passed" and not stale:
        return "passed"
    if status == "running":
        if _dead(liveness, worker.id):
            return "stalled"
        return "repairing" if _refused(gate, reset) else "working"
    if gate.status == "running":
        if _dead(liveness, gate.id) or gate.stalled is True:
            return "stalled"
        return "checking" if gate.type == "check" else "verifying"
    if gate.status == "returned" or status == "returned":
        return "returned"
    if status in ("failed", "blocked"):
        return status
    if gate.status == "blocked" or gate.verdict == "unverifiable":
        return "blocked"
    if _refused(gate, reset):
        if status == "pending":
            return "queued"
        # a repaired worker is back and waits for the gate again; a refusal it has not answered stands
        return "returned" if _moved_on(worker, gate, started) else "failed"
    if status == "passed":
        return "returned"  # the worker's part is back; the gate has not run: the main chat is next
    return "queued"


def _graph_round(worker, gate, phase: str, started=None, stale=False, reset=False) -> int:
    """Verifier cycles: those the gate ran (or is running), plus one from the moment its refusal sent the worker back (or the worker
    was reworked after its pass, which is then stale) until the gate runs again. It never goes back while one repair goes round."""
    if gate is None:
        return max(1, _int(worker.attempts))
    ran = max(1, _ran(gate, started))
    if stale or (gate.status != "running" and _refused(gate, reset) and _moved_on(worker, gate, started)):
        return ran + 1
    return ran


def _verdict_word(gate, stale=False, reset=False) -> str | None:
    """The gate's newest verdict. A gate sent back to `pending` after it ran (a reset, which may drop the verdict) keeps `refuted`; a
    stale pass is no verdict on the worker's newest work."""
    if gate is None or stale:
        return None
    if gate.verdict == "refuted" or gate.status == "failed" or (gate.status != "running" and _refused(gate, reset)):
        return "refuted"
    if gate.verdict == "confirmed" or gate.status == "passed":
        return "confirmed"
    return None


def _run_phase(view: RunView) -> tuple[str, int]:
    """(phase, round) of a run that is the node's current one and not over."""
    n = view.attempts
    if view.shown == "queued":
        return "queued", view.before + max(1, n)
    if view.shown in ("paused", "waiting"):
        return "paused", view.before + max(1, n)
    if view.shown != "running":
        return "stalled", view.before + max(1, n)  # interrupted (no controller), or a status this reader does not know
    step = view.step
    if view.step_phase == "done" and view.next_step and view.next_step not in ("done", "stop", "human"):
        if view.next_step == "work":
            n += 1
        step = view.next_step
    n = max(1, n)
    if step == "check":
        return "checking", view.before + n
    if step and step.startswith("judge:"):
        return "verifying", view.before + n
    repair = n >= 2 or (view.retry and view.before >= 1)
    return ("repairing" if repair else "working"), view.before + n


def build(graph, liveness: dict | None = None, runs: dict[str, RunView] | None = None) -> list[dict]:
    """`graph.loop_pairs` (WEB_API.md), in the graph's node order. `liveness` is node id -> (liveness, idle_since) as the snapshot
    computed it; `runs` is `read_runs(graph)`."""
    liveness = liveness or {}
    runs = runs or {}
    companions = gates(graph)
    started = starts(graph) if companions else None
    last_events = history(graph) if companions else None
    pairs = []
    for worker in graph.nodes:
        if len(pairs) >= MAX_PAIRS:
            break
        if not _worker(worker):
            continue
        gate = companions.get(worker.id)
        view = runs.get(worker.id)
        bound = view is not None and view.bound and not view.superseded and view.run == worker.loop_run
        judge = (view.judge if bound else None) or None
        if bound and gate is not None and judge != gate.agent:
            # The gate is not the run's judge: it is credited with nothing the run did, and the run with nothing the gate did.
            if worker.status == "running":
                gate = None  # the run is under way: its own judge is the verifier (a check-only run: no pair)
            elif judge is None or _took_part(gate):
                bound, judge = False, None  # an ordinary orchestrated pair from the gate; the run is not shown
            else:
                gate = None  # the run's judge decided and the gate has not run: the run's pair
        if bound and judge is None and gate is None:
            continue  # a check-only loop: no verifier to pair with
        if not bound and gate is None:
            continue
        mode = "controller" if bound else "orchestrated"
        stale = stale_pass(worker, gate, last_events)
        reset = reopened(gate, last_events)
        current = bound and worker.status == "running" and not view.final
        if current:
            phase, number = _run_phase(view)
        else:
            phase = _graph_phase(worker, gate, liveness, started, stale, reset)
            if bound and worker.status == "running" and view.final:
                phase = _FINAL_PHASE.get(view.shown, "blocked")  # the run ended; the node is not brought up to date yet
            number = max(1, view.before + max(1, view.attempts)) if bound and view.attempts else _graph_round(worker, gate, phase, started, stale, reset)
        last = None
        if bound and view.verdicts:
            last = "confirmed" if view.verdicts[-1] == "pass" else "refuted"
        elif bound and current and view.last_failed and phase == "repairing":
            last = "refuted"  # the check refused the last attempt: the work went back
        if last is None:
            last = _verdict_word(gate, stale, reset)
        pairs.append({
            "id": worker.id, "worker": worker.id, "verifier": gate.id if gate is not None else None,
            "worker_agent": worker.agent, "verifier_agent": gate.agent if gate is not None else judge,
            "mode": mode, "phase": phase, "round": max(1, number), "last_verdict": last,
            "automatic": bool(current and view.shown == "running" and phase == "repairing"),
            "run_status": view.shown if bound else None,
        })
    return pairs


def covered(pairs) -> tuple[set, set]:
    """(node ids, (worker, verifier) node id pairs) that a list of pairs accounts for: loop_health counts them once, as the pair."""
    nodes, links = set(), set()
    for pair in pairs or []:
        if isinstance(pair, dict) and isinstance(pair.get("worker"), str):
            nodes.add(pair["worker"])
            if isinstance(pair.get("verifier"), str):
                nodes.add(pair["verifier"])
                links.add((pair["worker"], pair["verifier"]))
    return nodes, links
