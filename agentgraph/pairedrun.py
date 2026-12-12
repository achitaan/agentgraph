"""Bindings for node-run pairs. The loop controller still owns every send, check, route and recovery.

Only an explicit node run claims a pair. Its gate remains pending until a separate acceptance
transaction. Pins detect drift, not an adversary able to replace the entire project and its records.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
import unicodedata

from . import brief, contract, coordination, graphedit, looprun, outputs, setups, skillset, sources


class NodeRefused(ValueError):
    """A node cannot be run or accepted; the message is for the person."""


def companion(raw: dict, node: dict) -> dict | None:
    """Pure: a dedicated gate, None for ordinary work, or ValueError for an unsafe claim.

    A pooled review is not a companion. Neither a gate's title nor the role alone is an edge.
    A malformed or conflicting dedicated edge must not silently turn into a check-only run.
    """
    if node.get("type") != "implement":
        return None
    name = node.get("id")
    candidates = []
    for gate in raw.get("nodes") or []:
        if not isinstance(gate, dict) or gate.get("type") != "gate":
            continue
        needs, targets = gate.get("depends_on"), gate.get("feedback_to")
        if (needs == [name] and targets == [name]) or (gate.get("agent") == "verifier" and
                any(isinstance(ids, list) and name in ids for ids in (needs, targets))):
            candidates.append(gate)
    if not candidates:
        return None
    gate = candidates[0]
    if (len(candidates) != 1 or gate.get("agent") != "verifier" or gate.get("depends_on") != [name]
            or gate.get("feedback_to") != [name] or not gate.get("id") or gate.get("id") == name):
        raise NodeRefused(f"node {name} needs one unambiguous dedicated verifier gate")
    if (not node.get("scope") or not isinstance(node.get("agent"), str) or contract.group_of(node["agent"]) != "build"
            or (node.get("verify") and node["verify"] != gate["agent"])):
        raise NodeRefused(f"node {name} needs a scoped independent worker and a matching verifier")
    if (gate.get("status") != "pending" or not all(isinstance(gate.get(k), str) and gate[k].strip() for k in ("id", "goal", "done_when")) or
            any(gate.get(k) for k in ("stalled", "loop_run", "session", "attempts", "spent", "unpriced", "started", "finished",
                                      "ended", "verdict", "evidence", "failure_kind", "changed_paths", "review_copy"))):
        raise NodeRefused(f"gate {gate['id']} is not a fresh pending evaluator")
    if any(gate.get(k) for k in ("check", "verify", "e2e", "approval", "human", "requires_approval", "scope", "budget", "artifacts",
                                 "requires_human", "human_approval", "manual")):
        raise NodeRefused(f"gate {gate['id']} requires separate work; it cannot be claimed as a verifier")
    if any(e.get("node") == gate["id"] and e.get("event") in ("dispatched", "retried", "attempt", "returned", "evaluated", "invalidated")
           for e in raw.get("events") or [] if isinstance(e, dict)):
        raise NodeRefused(f"gate {gate['id']} already has evaluation history")
    return gate


def digest(value) -> str:
    return hashlib.sha256(looprun._json(value)).hexdigest()


def _policy(path, *, local=False):
    """Read one bounded snapshot. A duplicate key must never grant permission by last-value-wins."""
    limit = 4096 if local else 65536
    found = setups._read_bytes(path, "orchestration policy", limit)
    if found is None:
        return None if local else {}
    doc = json.loads(found[0].decode("utf-8"), object_pairs_hook=skillset._unique, parse_constant=skillset._invalid_constant)
    if len(found[0]) <= limit and isinstance(doc, dict) and type(doc.get("version")) is int and doc["version"] == 1:
        if local and doc.get("profile") in setups.PROFILES:
            return doc["profile"]
        if not local and isinstance(doc.get("presets"), dict) and all(p in setups.PROFILES for p in doc["presets"].values()):
            return doc["presets"]
    raise NodeRefused("unreadable orchestration policy; not starting a pair")


def authorize(raw: dict, project: Path, roles: list[str]) -> str:
    """Use the host's preset and private policy files, never its display cache or a graph profile.

    Only Standard is uncapped. The CLI has no authority to reserve a capped chat's live helper
    allowance. A graph session may restrict a terminal invocation, but cannot grant permission.
    """
    root = Path(os.environ.get("OPENCODE_CONFIG_DIR") or sources.CONFIG_DIR)
    current = os.environ.get("OPENCODE_SESSION_ID") or None
    owner = raw.get("session") or None
    if not root.is_absolute() or (current and owner and current != owner):
        raise NodeRefused("cannot establish this task's active chat and policy")
    try:
        config = root / "oh-my-opencode-slim.json"
        presets = setups._config(setups._where({"config": config}))[2]
        preset = setups._override(project, os.environ, strict=True)[1] or presets["preset"]
        roster = presets["presets"][preset]
        policies = _policy(root / setups.POLICY_FILE)
        for session in (current, owner) if owner and not current else (current,):
            private = _policy(setups._session_file(root, session), local=True) if session else None
            if (private or policies.get(preset, "standard")) != "standard":
                raise NodeRefused("a node pair requires Standard orchestration; no helper allowance may be assumed")
        for role in roles:
            if (role in ("human", "user", "build", "orchestrator", "council") or role not in roster
                    or roster[role].get("disabled") or roster[role].get("disable")):
                raise NodeRefused("the active preset does not allow both independent roles")
    except NodeRefused:
        raise
    except (OSError, KeyError, ValueError, TypeError, RecursionError):
        raise NodeRefused("unreadable or ambiguous orchestration policy or preset; not starting a pair") from None
    return digest([str(root), preset, current, [roster[r] for r in roles]])


def previous(project, task, node):
    """Never let ordinary orphan settlement replace a live, uncertain or not-yet-evaluated pair."""
    from . import noderun
    if node.get("status") == "returned" or node.get("stalled"):
        raise NodeRefused("the pair needs evaluation, not another dispatch")
    if not node.get("loop_run"):
        if node.get("session"):
            raise NodeRefused("this worker already has a session; resolve ownership first")
        return
    try:
        folder = looprun.run_dir(project, node["loop_run"])
        state = looprun.read_run(folder)
        definition = looprun.read_definition(folder)
        info = definition["node"]
        looprun._verify_pins(definition, state)
        if (state.get("run") == folder.name and info["task"] == task and info["node"] == node["id"]
                and state["status"] in looprun.FINAL and state["status"] not in ("passed", "agent_error")
                and not noderun._differs(node, noderun._progress(state, definition))
                and all(s.get("outcome") for a in state["attempts"] for s in a["steps"])):
            return
    except (OSError, looprun.LoopError, TypeError, KeyError, AttributeError):
        pass
    raise NodeRefused("the worker has an unfinished, uncertain or unevaluated run; inspect its evidence first")


def _fingerprint(project: Path, name: str) -> tuple[str, int]:
    path = project / name
    if not path.is_file() or path.is_symlink() or project.resolve() not in path.resolve().parents:
        raise NodeRefused("a paired input or scoped file is missing or outside the project")
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest(), stat.S_IMODE(os.fstat(stream.fileno()).st_mode)


def _file(project, name):
    """The loop's check and findings receipts are hashes of bytes, not work manifests."""
    return _fingerprint(project, name)[0]


def _checked_files(project, command, report):
    """Pin local check inputs named by the command. Never let repair replace the evaluator."""
    from . import noderun
    watched = noderun._watched(command, project)
    files = _scope(project, (_literal(project, name) for name in watched), report)
    return digest(_manifest(project, files))


def _literal(project, name):
    """Only literal project paths can use the graph validator's prefix ownership proof."""
    target = project / name
    if (not name.strip() or name.strip() != name or any(c in name for c in "*?[") or ".." in target.parts
            or not target.is_relative_to(project) or target == project):
        raise NodeRefused("a paired graph needs literal file or folder scopes inside the project")
    parts = tuple(p.casefold() for p in target.relative_to(project).parts)
    if parts == (".opencode",) or parts[:2] in ((".opencode", "graph"), (".opencode", "loops")):
        raise NodeRefused("a paired scope cannot include controller records")
    # Compare below the real project root: an aliased root (macOS /var, a Windows 8.3 short
    # name) is not an alias inside the project, but any link or respelling under it still is.
    if target.resolve() != project.resolve() / target.relative_to(project):
        raise NodeRefused("paired write scopes cannot contain aliases")
    return target


def _scope(project, targets, report=None):
    """Include named files and whole trees even in directories skipped by the advisory project snapshot."""
    from . import noderun
    pending = list(targets)
    files = {}
    while pending:
        target = pending.pop()
        name = target.relative_to(project).as_posix()
        if name in files:
            continue
        if len(files) >= noderun.FILE_LIMIT:
            raise NodeRefused("the paired scope is too large to pin completely")
        try:
            info = target.lstat()
        except FileNotFoundError:
            files[name] = None  # e.g. a file the worker is about to create
            continue
        if stat.S_ISDIR(info.st_mode):
            files[name] = ("directory", stat.S_IMODE(info.st_mode))
            for child in target.iterdir():
                # Only the controller's exact published report, already pinned by receipt(). An
                # explicitly named target (even this path) still enters via the initial list.
                if child == report:
                    continue
                if len(pending) >= noderun.FILE_LIMIT:
                    raise NodeRefused("the paired scope is too large to pin completely")
                pending.append(child)
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            files[name] = "file"
        else:
            raise NodeRefused("a paired scope cannot include links or special files")
    return files


def _manifest(project, files):
    return {name: _fingerprint(project, name) if kind == "file" else kind for name, kind in files.items()}


def _ownership(raw, project):
    # An alias declared by *another* writer invalidates both claims. Check before either can send.
    def key(path):
        return unicodedata.normalize("NFC", path.as_posix().casefold())

    roots = {}
    for writer in raw["nodes"]:
        targets = [_literal(project, name) for name in writer.get("scope") or []]
        for path in targets:
            if str(roots.setdefault(key(path), path)) != str(path):
                raise NodeRefused("paired scopes have conflicting spellings of the same path")
        _scope(project, targets)
    for target in roots.values():
        for parent in target.parents:
            if parent == project:
                break
            if str(roots.get(key(parent), parent)) != str(parent):
                raise NodeRefused("paired scopes have conflicting spellings of an enclosing folder")


def _authorities(raw, node, gate):
    """Use the graph as it is, not the proposed running worker, when checking earlier deliveries."""
    by_id = {n["id"]: n for n in raw["nodes"]}
    pending = list(node.get("depends_on") or [])
    deps = {}
    while pending:
        key = pending.pop()
        if key in deps:
            continue
        dep = by_id.get(key)
        if (not dep or dep.get("status") != "passed" or dep.get("stalled") or not (dep.get("evidence") or "").strip()
                or (dep.get("type") == "gate" and dep.get("verdict") != "confirmed")):
            raise NodeRefused(f"prerequisite {key} is not currently accepted")
        deps[key] = dep
        pending.extend(dep.get("depends_on") or [])
    ids = {node["id"], *deps}
    if gate:
        ids.add(gate["id"])
    for key, reason in coordination.history_issues(raw).items():
        if key in ids:
            raise NodeRefused(f"reconcile {key} before proceeding: {reason}")
    worker = by_id[node["id"]]
    if worker.get("status", "pending") == "pending" and any(worker.get(k) for k in (
            "attempts", "spent", "started", "ended", "finished", "loop_run", "session")):
        raise NodeRefused("reconcile the pending worker's prior activity before dispatch")
    if worker.get("status") in ("blocked", "failed"):
        # A failed node's 'attempt' can also be a new send. Require our completed run's specific
        # receipt, not an arbitrary later event or a status with no corresponding run.
        latest = next((e for e in reversed(raw.get("events", [])) if e.get("node") == worker["id"]
                       and e.get("event") in ("dispatched", "retried", "attempt", "returned", "invalidated", "blocked")), {})
        run = worker.get("loop_run")
        blocked = worker["status"] == "blocked"
        words = ("blocked",) if blocked else ("failed", "limit")
        if (not run or latest.get("event") != ("blocked" if blocked else "attempt")
                or latest.get("note") not in (f"loop run {run}: {word}" for word in words)):
            raise NodeRefused("the earlier dispatch needs a matching completion receipt before retry")
    return ids, deps


def _accepted_outputs(raw, producer, project):
    """The last checked attempt's output pins, authenticated by the receipt retained at acceptance, when the
    producer's newest evaluation is the pair acceptance of its current run; None for a manual acceptance."""
    from . import noderun
    name, run = producer["id"], producer.get("loop_run")
    evaluations = [e.get("note", "") for e in raw.get("events", [])
                   if e.get("node") == name and e.get("event") == "evaluated"]
    newest = evaluations[-1] if evaluations else ""
    if not (isinstance(newest, str) and newest.startswith("accepted pair ")):
        # Accepted by hand (including a check-only run, or pair work reopened and re-accepted manually): a manual
        # source has only the graph's revision and the consumer's own file pins.
        return None
    if not run or newest != f"accepted pair {run}":
        raise NodeRefused("the producer's pair acceptance does not name its current run")
    folder = looprun.run_dir(project, run)
    definition = looprun.read_definition(folder)
    state = looprun.read_run(folder)
    info = definition["node"]
    if (info["node"] != name or info["task"] != raw["task"]
            or definition["project"] != str(project) or definition["run"] != run or state["run"] != run
            or state["status"] != "passed" or state["passed_by"] != "check+judges" or state["pair_sha256"] != digest(definition)):
        raise NodeRefused("the producer has no current pair acceptance")
    report = noderun.report_path(raw["task"], name, run)
    assessment = json.loads((folder / "assessment.json").read_bytes())
    stamp = receipt(project, report, definition, state, assessment)
    prefix = noderun._evidence(state, report, definition, assessment) + f"; pair {stamp}; accepted: "
    if not producer["evidence"].startswith(prefix):
        raise NodeRefused("the producer's accepted receipt changed")
    return state["attempts"][-1]["outputs_sha256"]


def _check_outputs(raw, pins, project, files):
    """Compare only the artifacts consumed. An unrelated sibling need not remain frozen forever."""
    nodes, accepted = brief._nodes(raw), {}
    for pin in pins:
        name, path = pin["from"], pin["path"]
        producer = nodes[name]
        if producer.get("status") != "passed":
            continue  # Readiness and admission check prerequisite status separately.
        if name not in accepted:
            accepted[name] = _accepted_outputs(raw, producer, project)
        if accepted[name] is not None:
            fingerprint = files[path] if path in files else _fingerprint(project, path)
            if accepted[name][pin["artifact"]] != digest([pin["revision"], path, fingerprint]):
                raise NodeRefused("an upstream artifact no longer matches its accepted output")


def producer_outputs_current(raw: dict, pins: list[dict], project: Path) -> bool:
    """Read-only supplement to brief.dispatch_refusal for resolved input pins. No policy or execution."""
    try:
        _check_outputs(raw, pins, project, {})
    except (looprun.LoopError, OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, RecursionError):
        return False
    return True


def _inputs(raw, node, deps, project):
    """Pin declared inputs throughout the dependency closure, not just the final consumer's files."""
    from . import noderun
    files, manifests, consumed = {}, {}, []
    for consumer in [node, *deps.values()]:
        pins = brief.resolve_pins(raw, consumer)
        if not pins and consumer is not node and not consumer.get("loop_run"):
            continue
        for pin in pins:
            name = pin["path"]
            if (not name or pin["from"] not in deps or pin["revision"] is None
                    or pin["revision"] != brief._current(raw, pin)):
                raise NodeRefused("missing or stale paired input")
            if name not in files:
                if len(files) >= noderun.FILE_LIMIT:
                    raise NodeRefused("too many paired inputs to pin completely")
                files[name] = _fingerprint(project, name)
        stamp = digest([(pin, files[pin["path"]]) for pin in pins])
        consumed.extend(pins)
        manifests[consumer["id"]] = stamp
        if consumer is not node and consumer.get("loop_run"):
            # Check the version *used* by a run-backed ancestor, not a new version resolved now.
            try:
                folder = looprun.run_dir(project, consumer["loop_run"])
                definition = looprun.read_definition(folder)
                info = definition["node"]
                if (info["node"] != consumer["id"] or info["task"] != raw["task"] or definition.get("pins", []) != pins
                        or definition["run"] != folder.name or definition["project"] != str(project)):
                    raise NodeRefused("upstream run inputs are no longer current")
                if "pair_binding" in info:
                    looprun._verify_pins(definition, looprun.read_run(folder))
                    if (pins or "pair_inputs_sha256" in info) and info.get("pair_inputs_sha256") != stamp:
                        raise NodeRefused("an upstream paired input changed after verification")
            except (looprun.LoopError, KeyError, TypeError, OSError):
                raise NodeRefused("cannot verify upstream run inputs") from None
    try:
        _check_outputs(raw, consumed, project, files)
    except (looprun.LoopError, OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, RecursionError):
        raise NodeRefused("cannot verify the producer's accepted output") from None
    return manifests


def binding(raw, node, gate, project, *, report=None):
    """Pin just this lane and its sources. Another lane advancing is not a change to this one."""
    if raw.get("status") != "running":
        raise NodeRefused("the graph is not running")
    ids, deps = _authorities(raw, node, gate)
    dynamic = {"attempts", "spent", "unpriced", "session", "status", "ended", "finished", "stalled",
               "evidence", "failure_kind", "verdict", "review_copy"}
    _ownership(raw, project)
    inputs = _inputs(raw, node, deps, project)
    if gate and any(p["from"] != node["id"] or not p["path"] or p["revision"] != brief._current(raw, p)
                    for p in brief.resolve_pins(raw, gate)):
        raise NodeRefused("the verifier requires stale or unavailable evidence")
    return digest([raw["task"], raw.get("session"), raw.get("created"), raw.get("goal"),
                   [o for o in raw["objectives"] if ids.intersection(o["nodes"])],
                   {k: v for k, v in node.items() if k not in dynamic}, gate, deps,
                   [e for e in raw.get("events", []) if e.get("node") in deps or
                    (e.get("node") in ids and e.get("event") == "invalidated")],
                   inputs, _checked_files(project, node["check"], report)]), inputs[node["id"]]


def _work_pins(project, node, report=None):
    """What was checked must still be what is reviewed and accepted, even after a restart."""
    files = _scope(project, (_literal(project, name) for name in node.get("scope") or []), report)
    artifacts = node.get("artifacts") or []
    for artifact in artifacts:
        files[artifact["path"]] = "file"
    work = _manifest(project, files)
    outputs = {a["id"]: digest([a["revision"], a["path"], work[a["path"]]]) for a in artifacts}
    return digest(work), outputs


def claim_note(state):
    return f"loop run {state['run']} pair {state['pair_sha256']}"


def _claim(raw, node, state):
    """A running status alone is not ownership. Never follow a superseded or ambiguous dispatch."""
    note = claim_note(state)
    started = returned = False
    for event in raw.get("events", []):
        if event.get("node") != node["id"]:
            continue
        kind = event.get("event")
        if kind in ("dispatched", "retried"):
            if started:
                return False
            started = event.get("note") == note
        elif started and kind == "attempt":
            if returned or event.get("note") != note:
                return False
        elif started and kind == "returned":
            if returned or event.get("note") != f"loop run {state['run']}: passed-check":
                return False
            returned = True
        elif started and kind in ("invalidated", "blocked", "stalled", "evaluated"):
            return False
    return started and node.get("status") == ("returned" if returned else "running")


def owns_progress(raw, node, state, definition):
    """The follower can lag behind the controller; it may never roll back another claim or its charges."""
    from . import noderun
    info, now = definition["node"], noderun._progress(state, definition)
    return (_claim(raw, node, state) and node.get("session") in (None, now["session"])
            and info["before"] <= node.get("attempts", 0) <= now["attempts"]
            and (info["spent_before"] or 0) <= (node.get("spent") or 0) <= (now["spent"] or 0)
            and info["unpriced_before"] <= (node.get("unpriced") or 0) <= now["unpriced"])


def guard(folder, definition, state, step):
    """Recheck the graph and authorization before each effect, including after a pause or crash."""
    from . import noderun
    info, project = definition["node"], Path(definition["project"])
    path = Path(info["graph"])
    raw = noderun._read(path)
    node = noderun._node_of(raw, info["node"])
    gate = companion(raw, node)
    if (folder.resolve() != looprun.run_dir(project, state["run"]).resolve() or outputs.project_of(path) != project
            or graphedit._problems(raw, path, None)
            or digest(looprun.read_definition(folder)) != state["pair_sha256"] or state["limits"] != definition["settings"]["limits"]
            or definition["run"] != folder.name or raw.get("task") != info["task"] or node.get("loop_run") != folder.name
            or node.get("status") != "running" or node.get("stalled") or node.get("verdict") or not owns_progress(raw, node, state, definition)
            or info["pair_gate"] != (gate or {}).get("id")
            or binding(raw, node, gate, project) != (info["pair_binding"], info.get("pair_inputs_sha256"))
            or info["policy"] != authorize(raw, project, definition["path"][:2])):
        raise NodeRefused("the pair lost its claim, inputs or authorization; inspect the run")
    if step in ("check", "judge", "pass"):
        if step == "check":
            # Publish into an existing directory, even for an otherwise empty artifact scope.
            parent = Path(noderun.report_path(info["task"], node["id"], folder.name)).parent
            if noderun._inside(parent.as_posix(), node.get("scope") or [], project):
                _literal(project, parent.as_posix()).mkdir(parents=True, exist_ok=True)
        current, declared = _work_pins(project, node)
        attempt = state["attempts"][-1]
        if step == "check":
            attempt.setdefault("work_sha256", current)
            attempt.setdefault("outputs_sha256", declared)
        if current != attempt.get("work_sha256") or declared != attempt.get("outputs_sha256", {}):
            raise NodeRefused("the work changed since the check began")


def receipt(project, relative, definition, state, assessment):
    return digest([definition, state, assessment, _file(project, relative)])


def validate_return(raw, node, path, project, folder):
    """Under the graph lock. Read the *original* evidence; never recreate a missing report or assessment."""
    from . import noderun
    state = looprun.read_run(folder)
    definition = looprun.read_definition(folder)
    info = definition["node"]
    looprun._verify_pins(definition, state)
    gate = companion(raw, node)
    relative = noderun.report_path(raw["task"], node["id"], folder.name)
    assessment = json.loads((folder / "assessment.json").read_bytes())
    stamp = receipt(project, relative, definition, state, assessment)
    evidence = noderun._evidence(state, relative, definition, assessment) + f"; pair {stamp}"
    if (node.get("evidence") != evidence or node.get("status") != "returned" or node.get("verdict") or node.get("failure_kind")
            or node.get("stalled") or node.get("finished") or node.get("ended") != state["ended"] or node.get("loop_run") != folder.name
            or state["run"] != folder.name or definition["run"] != folder.name or info["task"] != raw["task"] or info["node"] != node["id"]
            or info["graph"] != str(path) or definition["project"] != str(project) or not _claim(raw, node, state)
            or info["pair_gate"] != (gate or {}).get("id")
            or binding(raw, node, gate, project, report=project / relative) != (info["pair_binding"], info.get("pair_inputs_sha256"))
            or noderun._differs(node, noderun._progress(state, definition)) or node.get("unpriced")
            or not assessment["complete"] or not assessment["known"] or assessment["flags"] or (folder / noderun.LOST).exists()
            or state["status"] != "passed" or state["passed_by"] != "check+judges" or state.get("stalled")
            or node["attempts"] > node["budget"].get("attempts", noderun.DEFAULT_ATTEMPTS) or not 0 <= node["spent"] <= node["budget"]["cost"]
            or state["limits"] != definition["settings"]["limits"] or definition["path"] != [node["agent"], node["verify"], node["agent"]]):
        raise NodeRefused("the paired return is flagged, stale, or not the current passing run")
    last = state["attempts"][-1]
    judge = last["steps"][-1]
    if ((last["work_sha256"], last.get("outputs_sha256", {})) != _work_pins(project, node, project / relative)
            or last["check"]["exit"] != 0 or last["check"]["outcome"] != "pass"
            or judge["role"] != "judge" or judge["outcome"] != "pass" or judge["verdict"] != "pass"
            or len(set(state["sessions"])) != 2 or node["session"] == judge["session"]):
        raise NodeRefused("the final check, work or verifier proof does not match")
    sessions = {"work": node["session"], "judge": judge["session"]}
    verdicts = 0
    for attempt in state["attempts"]:
        check = attempt["check"]
        if _file(folder, check["output"]) != check["output_sha256"]:
            raise NodeRefused("the check output changed")
        for turn in attempt["steps"]:
            if turn["role"] in sessions and (turn["session"] != sessions[turn["role"]] or turn.get("accepted")
                                             or turn.get("verified_origin") is not True):
                raise NodeRefused("the worker or verifier session is not confirmed")
            if turn["role"] == "judge" and turn["verdict"] in ("pass", "fail"):
                if _file(folder, turn["findings"]) != turn["findings_sha256"]:
                    raise NodeRefused("the verifier findings changed")
                verdicts += 1
    return gate, verdicts


def repeated(attempts):
    """Two consecutive rejections by the same evaluator with the same evidence, not two edits."""
    def evidence(a):
        last = a["steps"][-1]
        if last["step"] == "check":
            return "check", last["exit"], a["check"]["output_sha256"]
        return last["step"], last.get("findings_sha256")

    return len(attempts) >= 2 and evidence(attempts[-2]) == evidence(attempts[-1])
