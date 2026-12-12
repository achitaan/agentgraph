"""Print a versioned JSON snapshot of the agent roster and task graph."""
from __future__ import annotations

import argparse
import json
import re
import time
from collections import defaultdict
from dataclasses import asdict, replace
from itertools import pairwise
from math import isfinite
from pathlib import Path

from . import contract, implloops, loop_pairs, names, paths
from .contract import Agent, Session, Snapshot, TaskGraph
from .demo import demo_activity, demo_loop_reads, demo_snapshot
from .sources import CONFIG_DIR, ORCHESTRATION_GRAPH_DIR, STUCK_ATTR, build_snapshot, stamped, top_level_session


def _json_safe(value):
    if isinstance(value, float) and not isfinite(value):
        return None
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    return value


def _time_key(value):
    value = _json_safe(value)
    return (value is not None, value if value is not None else 0)


def _session_document(session: Session) -> dict:
    return {
        "id": session.id, "title": session.title, "model": session.model,
        "effort": session.effort, "busy": session.busy, "created": session.created,
        "updated": session.updated, "cost": session.cost, "tokens_in": session.tokens_in,
        "tokens_out": session.tokens_out, "context": session.context,
    }


def _problems(graph: TaskGraph, structure: dict | None = None) -> list[str]:
    """What `agentgraph check` reports for the graph's file (`check.all_problems`, read-only: lint, flows,
    escalation, groups, hand edits, history), so the views and `check` agree. A graph with no readable file (a demo,
    a graph handed in memory) gets the validator's problems only."""
    if graph.path and Path(graph.path).is_file():
        try:
            from . import check, outputs  # check imports this module
            found = check.all_problems(Path(graph.path), check.rules_of(structure or load_structure(), outputs.edit_home()))
        except Exception:  # noqa: BLE001  the views never fail on a graph; fall back to the validator below
            found = None
        if found is not None:
            return found
    try:
        return contract.validate(graph)
    except (AttributeError, TypeError):
        # The validator expects non-null strings for paths, IDs and evaluations.
        # Validate a tolerant copy only when it cannot process the original;
        # the document still carries the original values (including nulls).
        normalized = replace(
            graph, path=graph.path or "",
            nodes=[
                replace(node, id=node.id or "", done_when=node.done_when or "",
                        evidence=node.evidence or "",
                        depends_on=[dep or "" for dep in node.depends_on],
                        scope=[path or "" for path in node.scope],
                        changed_paths=[path or "" for path in node.changed_paths])
                for node in graph.nodes
            ],
            objectives=[replace(obj, id=obj.id or "", nodes=[node or "" for node in obj.nodes])
                        for obj in graph.objectives],
        )
        return contract.validate(normalized)


def _graph_document(graph: TaskGraph, busy_ids: set[str], handoffs: set[tuple[str, str]],
                    known: dict[str, Session] | None = None, structure: dict | None = None) -> dict:
    # What the database confirms per node (never stored in the graph): live, quiet, orphan, unreported or None.
    # `known` is every session of the database; None when it could not be read. The loop runs the nodes name are read once
    # (loop_pairs.read_runs) for both the liveness (which runs a live controller holds) and the paired lanes.
    runs = loop_pairs.read_runs(graph)
    liveness = contract.graph_liveness(graph, known, loop_pairs.controlled(graph, runs))
    # A running node whose busy session is stuck mid-stream (sources.stuck_since: its newest tool call stopped changing)
    # is quiet since that change, not live: OpenCode still calls the session busy, but nothing moves.
    stuck = set()
    for node in graph.nodes:
        session = known.get(node.session) if known is not None and isinstance(node.session, str) else None
        since = getattr(session, STUCK_ATTR, None) if session is not None and session.busy else None
        if node.status == "running" and liveness[node.id][0] == "live" and isinstance(since, (int, float)):
            liveness[node.id] = ("quiet", float(since))
            stuck.add(node.id)
    counts = {kind: sum(state == kind for state, _ in liveness.values()) for kind in contract.LIVENESS}
    layers = contract.waves(graph)
    wave_by_id = {node.id: i for i, layer in enumerate(layers) for node in layer}
    delivered, total = contract.objective_coverage(graph)
    status_by_id = {node.id: node.status for node in graph.nodes}
    stale = {(node_id, producer, artifact, revision)
             for node_id, producer, artifact, revision, _ in contract.stale_inputs(graph)}
    nodes = []
    for node in graph.nodes:
        transitions = {(a, b) for a, b in pairwise(node.tiers) if a != b}
        handoffs.update(transitions)
        nodes.append({
            **{key: value for key, value in asdict(node).items()
               if key != "base" and not (key in contract.RUN_FIELDS and value in ("", None))},  # `base` is the ledger's (cases)
            "busy": contract.node_busy(node, busy_ids) or liveness[node.id][0] == "live",  # one rule: live is busy
            "liveness": liveness[node.id][0], "idle_since": liveness[node.id][1],
            "stuck_streaming": node.id in stuck,
            "wave": wave_by_id[node.id], "escalated": bool(transitions),
            "inputs": [{"from": entry.from_node, "artifact": entry.artifact, "revision": entry.revision,
                        "stale": (node.id, entry.from_node, entry.artifact, entry.revision) in stale}
                       for entry in node.inputs],
        })
    return {
        "task": graph.task, "goal": graph.goal, "status": graph.status,
        "revision": graph.revision, "created": graph.created, "updated": graph.updated,
        "path": graph.path,
        "liveness": counts,
        "progress": {"passed": sum(node.status == "passed" for node in graph.nodes),
                     "total": len(graph.nodes)},
        "coverage": {"delivered": delivered, "total": total},
        "objectives": [
            {**asdict(obj), "delivered": bool(obj.nodes) and all(
                status_by_id.get(node_id) == "passed" for node_id in obj.nodes)}
            for obj in graph.objectives
        ],
        "problems": _problems(graph, structure),
        "waves": [[node.id for node in layer] for layer in layers],
        "nodes": nodes,
        "edges": [
            {"from": source, "to": target, "kind": kind}
            for (source, target, kind) in dict.fromkeys(
                [(dep, node.id, "depends") for node in graph.nodes for dep in node.depends_on
                 if dep in status_by_id]
                + [(source, target, "feedback") for source, target in contract.feedback_edges(graph)])
        ],
        "advice": contract.shape_advice(graph, layers),
        "flows": contract.agent_flows(graph, busy_ids=busy_ids),
        "loops": contract.agent_loops(graph, busy_ids=busy_ids),
        "work_loops": contract.agent_work_loops(graph, busy_ids=busy_ids),
        "loop_pairs": loop_pairs.build(graph, liveness, runs),
        "events": [asdict(event) for event in graph.events[-200:]],
        "amendments": graph.amendments, "lessons": graph.lessons,
    }


def _pair_sessions(graph_doc: dict | None) -> tuple[dict[str, str], dict[str, str]]:
    """From the shown graph's pairs: (implementer session id -> pair id, verifier session id -> implementer session id). A session
    that more than one pair's node names (a reused session) is in neither: nothing is guessed."""
    if not isinstance(graph_doc, dict):
        return {}, {}
    session_of = {item.get("id"): item.get("session") for item in graph_doc.get("nodes") or [] if isinstance(item, dict)}
    named: dict[str, int] = defaultdict(int)
    for value in session_of.values():
        if isinstance(value, str) and value:
            named[value] += 1
    lanes, links = {}, {}
    for pair in graph_doc.get("loop_pairs") or []:
        worker = session_of.get(pair.get("worker"))
        if not isinstance(worker, str) or named.get(worker) != 1:
            continue
        lanes[worker] = pair["id"]
        verifier = session_of.get(pair.get("verifier"))
        if isinstance(verifier, str) and named.get(verifier) == 1:
            links[verifier] = worker
    return lanes, links


def _owner_chain(sessions: list[Session], session: str) -> list[str]:
    """The requested session and every ancestor up its parent chain, nearest first."""
    by_id = {item.id: item for item in sessions}
    chain = [session]
    current = by_id.get(session)
    while current is not None and current.parent_id and current.parent_id not in chain:
        chain.append(current.parent_id)
        current = by_id.get(current.parent_id)
    return chain


def _active_graph(graphs: list[TaskGraph], sessions: list[Session], task: str | None,
                  session: str | None) -> tuple[TaskGraph | None, list[str]]:
    """The named task; else the newest graph owned by the nearest of the
    requested session and its ancestors; else the newest graph, with a
    warning when a session was requested. `graphs` is newest first."""
    if task is not None:
        return next((graph for graph in graphs if graph.task == task), None), []
    if session:
        by_owner: dict[str, TaskGraph] = {}
        for graph in graphs:
            if graph.session is not None:
                by_owner.setdefault(graph.session, graph)
        owned = next((by_owner[owner] for owner in _owner_chain(sessions, session) if owner in by_owner), None)
        if owned is not None:
            return owned, []
        if graphs:
            return graphs[0], [f"graph: no graph belongs to session {session}; showing the newest"]
    return (graphs[0] if graphs else None), []


STRUCTURE_DIR = paths.resolve("structure")
SETTING_KEYS = ("pool", "escalates_to", "seats", "use_when")  # use_when: agentgraph.routing
HEAD_BYTES = 4096  # only the start of an agent's file is read for its settings and description
SETTING_LINES = 12


def read_settings(data: bytes) -> tuple[list[tuple[str, str]], list[str], int]:
    """The settings at the top of an agent's file, as the graph reads them: from
    the first HEAD_BYTES bytes, split with `str.splitlines`, at most
    SETTING_LINES lines; blank or `---` lines before the first setting are
    skipped, a blank line after one closes them, and the first line that is not
    `key: value` with a known key starts the description. A settings-like line
    after the description is therefore description text, not a setting.
    Returns the (key, value) pairs in order, the lines read, and the index of
    the description's first line."""
    lines = data[:HEAD_BYTES].decode("utf-8", "replace").splitlines()
    settings: list[tuple[str, str]] = []
    prose_from = len(lines)  # where the description starts; none when the file is all settings
    for index, line in enumerate(lines[:SETTING_LINES]):
        key, sep, value = line.partition(":")
        key, value = key.strip().lower(), value.strip().strip("`'\"")
        if line.strip() in ("", "---"):
            if settings:
                prose_from = index + 1
                break  # a blank line closes the settings
            continue
        if not sep or not value or key not in SETTING_KEYS:
            prose_from = index
            break  # the settings end at the first line of prose
        settings.append((key, value))
    return settings, lines, prose_from


FLOWS_FOLDER = "flows"  # inside the structure folder: one file per flow, never a group of agents
TEAMS_FOLDER = "teams"  # inside the structure folder: one file per team (agentgraph.teams), never a group of agents
FLOW_ID = names.FLOW_ID  # a flow's (and a group's) file name: the one definition is agentgraph.names
FLOW_TEXT_LIMIT = 2000
FLOW_FILES_LIMIT = 200
FLOW_NAME = names.FLOW_NAME  # a path's name: also its command's name (`/NAME`; agentgraph.names)


def seat_lead(shape: dict, name: str) -> str:
    """The council lead a seat stands for, or "" when `name` is not a seat."""
    return next((lead for lead, prefix in shape["seats"].items() if name != lead and name.startswith(prefix)), "")


def is_self_loop(path: list[str]) -> bool:
    """`A -> A`: an agent checking its own work, the whole path."""
    return len(path) == 2 and path[0] == path[1]


def hub_names(shape: dict | None) -> frozenset[str]:
    return frozenset(name for name, group in shape["group_of"].items() if group == "hub") if shape else frozenset()


def is_hub_judged_loop(path: list[str], hubs) -> bool:
    """`A -> J1 -> ... -> Jk -> A` with a hub among J1..Jk: A is not a hub and A, J1..Jk are all different."""
    return (len(path) > 2 and path[0] == path[-1] and path[0] not in hubs and len(set(path[:-1])) == len(path) - 1
            and any(name in hubs for name in path[1:-1]))


def flow_steps(path: list[str], hubs) -> tuple[list[str], int]:
    """The working part of a flow's path (the hub dropped from either end) and
    the index in it of the first return (a step to an agent already on the
    path), or -1 when there is none."""
    working = list(path)
    if working and working[0] in hubs:
        working = working[1:]
    if working and working[-1] in hubs:
        working = working[:-1]
    first_return = next((index for index in range(1, len(working)) if working[index] in working[:index]), -1)
    return working, first_return


def flow_refusal(shape: dict, path: list[str]) -> str:
    """Why `path` (names already standing for themselves: a seat replaced by its
    council) cannot be a flow, or "". The rules `agentgraph check` enforces
    must be satisfiable for every path accepted here."""
    if len(path) < 2:
        return "a flow needs at least two agents"
    for name in path:
        if name not in shape["group_of"]:
            return f"unknown agent {name}: there is no {name}.md in the structure folder"
    if is_self_loop(path):
        return ""  # any agent, the hub included, may loop on itself (one such flow each: see add_flow)
    hubs = hub_names(shape)
    for index in range(1, len(path)):
        if path[index] == path[index - 1]:
            return f"{path[index]} follows itself: a step must go to another agent"
    # The one place the hub may stand inside a path: as a judge in a simple closed loop `A -> J1 -> ... -> Jk -> A`
    # (A not the hub, A, J1..Jk all different), the shape `agentgraph loop` runs (looprun.path_refusal). Nothing is
    # trimmed: the hub is a judge there like any other, and a task graph shows it as a gate (see _plain_graph).
    if not is_hub_judged_loop(path, hubs):
        for index, name in enumerate(path[1:-1], start=1):
            if name in hubs:
                return (f"the hub {name} can only start or end a flow: it already hands out and receives every piece "
                        "of work, so it adds no step in the middle (it may judge only in a closed loop of different "
                        "agents back to a first agent that is not the hub, as A -> hub -> A)")
    working, _ = flow_steps(path, hubs)
    # The plain task graph the path describes: one node per agent, in order of first visit. A step to a new
    # agent is a node that depends on the current one (so the nodes form a tree); a return makes the current
    # node a gate whose feedback_to names the earlier agent's node, and the chain goes on from that node. A
    # return right after a step forward always works (the current node is new, nothing comes after it). Two
    # things can fail, and only after a return: the current node is the first agent's own work, which starts
    # the flow and so is never a gate; or the node it would send back to came after it (depends on it), and a
    # check may only send work back to work done before it (`validate`: "sends feedback to downstream node").
    parent: dict[str, str | None] = {working[0]: None}
    current = working[0]
    for index in range(1, len(working)):
        agent = working[index]
        if agent not in parent:
            parent[agent], current = current, agent
            continue
        if current == working[0]:
            return (f"{agent} cannot get the work back straight after it returned to {working[0]}: "
                    f"{working[0]}'s own work is not a check; send it forward to another agent first")
        above = parent[agent]
        while above is not None and above != current:
            above = parent[above]
        if above == current:
            return (f"{agent} cannot get the work back from {current}: {agent}'s work came after {current}'s, and "
                    f"a check can only send work back to work done before it; send it forward to another agent first")
        current = agent
    return ""


def flow_fields(data: bytes) -> dict | None:
    """A flow file: `path: A -> B -> C`, then optionally `name: NAME` and
    `command: on` (settings lines at the top), a blank line, then the
    instruction, verbatim (one final newline dropped). {"path", "text", "name"
    (the line's value, "" without one), "command" (True for `command: on`)}, or
    None when the file has no path line, is not UTF-8 or is too large. Line
    endings are read as LF (CRLF and a lone CR both)."""
    if len(data) > 4 * FLOW_TEXT_LIMIT + 4096:
        return None
    try:
        # A file saved with CRLF (Windows) or a lone CR reads as the same flow as one with LF.
        text = data.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    except UnicodeDecodeError:
        return None
    head, sep, body = text.partition("\n\n")
    path: list[str] = []
    name, command = "", False
    for line in head.split("\n"):
        key, colon, value = line.partition(":")
        key = key.strip().lower()
        if colon and key == "path":
            path = [name.strip() for name in value.split("->")]
        elif colon and key == "name":
            name = value.strip()
        elif colon and key == "command":
            command = value.strip().lower() == "on"
    if not path or not all(path):
        return None
    return {"path": path, "text": body[:-1] if body.endswith("\n") else body, "name": name, "command": command}


def read_flow(data: bytes) -> tuple[list[str], str] | None:
    """(path, instruction) of a flow file (see `flow_fields`), or None."""
    fields = flow_fields(data)
    return (fields["path"], fields["text"]) if fields is not None else None


def load_flows(root: Path, shape: dict) -> None:
    """Read `flows/` into shape["flows"] ({"id", "path", "text", "name",
    "command", "rev"}, in id order; `name` the path's name or None, `command` the
    name when its command is on, else None; `rev` the hash of the file's bytes,
    agentfiles.rev, which a write from a view takes as `expect`); a file that cannot be read or
    whose path is no longer valid is skipped with a warning, and so is a second
    loop of one agent on itself. Each skipped file is also listed in
    shape["unreadable_flows"] ({"id", "reason", "rev"}): `agentgraph flow remove ID` removes it (and its
    command file). A name that is not valid or that an earlier
    flow already has is dropped with a warning (and with it the command). Adding
    stops at FLOW_FILES_LIMIT files; files beyond it (put there by hand) are
    named in a warning, never dropped silently."""
    from .revision import rev
    shape["flows"] = []
    shape["unreadable_flows"] = []

    def skip(stem: str, reason: str, data: bytes) -> None:
        shape["warnings"].append(f"structure: flow {stem} ignored: {reason}; `agentgraph flow remove {stem}` "
                                 "removes it (and its command file)")
        shape["unreadable_flows"].append({"id": stem, "reason": reason, "rev": rev(data)})
    folder = root / FLOWS_FOLDER
    if folder.is_symlink() or not folder.is_dir():
        return
    try:
        files = sorted((path for path in folder.iterdir() if path.suffix == ".md" and FLOW_ID.fullmatch(path.stem)),
                       key=lambda path: path.stem)  # id order: `a-2` after `a`
    except OSError:
        return
    if len(files) > FLOW_FILES_LIMIT:
        shape["warnings"].append(f"structure: {len(files)} flow files, more than the {FLOW_FILES_LIMIT} read; "
                                 f"ignored: {', '.join(path.stem for path in files[FLOW_FILES_LIMIT:][:5])}"
                                 + (" and more" if len(files) > FLOW_FILES_LIMIT + 5 else ""))
    looped: dict[str, str] = {}
    named: dict[str, str] = {}
    for path in files[:FLOW_FILES_LIMIT]:
        if path.is_symlink() or not path.is_file():
            continue
        try:
            data = stamped(path, Path.read_bytes)
        except OSError:
            continue
        fields = flow_fields(data)
        if fields is None:
            skip(path.stem, "it has no readable path line", data)
            continue
        names, text = fields["path"], fields["text"]
        names = [seat_lead(shape, name) or name for name in names]  # a seat stands for its council
        reason = flow_refusal(shape, names)
        if reason:
            skip(path.stem, reason, data)
            continue
        if is_self_loop(names):
            if names[0] in looped:
                skip(path.stem, f"{names[0]} already loops on itself in flow {looped[names[0]]}", data)
                continue
            looped[names[0]] = path.stem
        name = fields["name"] or None
        if name is not None and not FLOW_NAME.fullmatch(name):
            shape["warnings"].append(f"structure: flow {path.stem}: its name {name[:40]!r} is not a valid name "
                                     "(2 to 32 lowercase letters, digits and '-'); it was left out")
            name = None
        elif name is not None and name in named:
            shape["warnings"].append(f"structure: flow {path.stem}: flow {named[name]} already has the name {name}; "
                                     "it was left out")
            name = None
        if name is not None:
            named[name] = path.stem
        elif fields["command"]:
            shape["warnings"].append(f"structure: flow {path.stem}: its command is on but it has no name; "
                                     "the command was left out")
        shape["flows"].append({"id": path.stem, "path": names, "text": text, "name": name,
                               "command": name if name is not None and fields["command"] else None, "rev": rev(data)})


def _agent_head(path: Path) -> tuple[tuple[tuple[str, str], ...], str]:
    """What the structure folder keeps of an agent's file: its settings and its description (at most 600
    characters). Immutable, so `load_structure` can have it from the cache."""
    with path.open("rb") as stream:
        settings, lines, prose_from = read_settings(stream.read(HEAD_BYTES))
    return tuple(settings), " ".join(" ".join(lines[prose_from:]).split())[:600]


def load_structure(directory: Path | None = None) -> dict | None:
    """Read the agent structure from a folder: one sub-folder per group, in name
    order (a leading number and dash set the order and are dropped), one `.md`
    file per agent. A file may start with `key: value` lines: `pool` (a number),
    `escalates_to` (an agent), `seats` (a name prefix whose agents
    sit round this one). The text after the settings is the agent's
    description, kept as `about`. The `flows` folder holds the drawn flows
    (see `load_flows`) and the `teams` folder the teams (agentgraph.teams), never agents. None when the folder does not exist or
    holds no group."""
    root = Path(directory) if directory is not None else STRUCTURE_DIR
    try:
        folders = sorted(path for path in root.iterdir()
                         if path.is_dir() and not path.name.startswith(".")
                         and path.name not in (FLOWS_FOLDER, TEAMS_FOLDER))[:50]
    except OSError:
        return None
    shape: dict = {"groups": [], "titles": {}, "group_of": {}, "pool": {}, "escalation": [], "seats": {}, "about": {},
                   "files": {}, "flows": [], "unreadable_flows": [], "teams": [], "warnings": []}
    for folder in folders:
        group = re.sub(r"^\d+[-_]", "", folder.name)
        if not group or group in shape["titles"]:
            continue
        shape["groups"].append(group)
        shape["titles"][group] = contract.GROUP_TITLES.get(group, group.replace("-", " ").capitalize())
        try:
            files = sorted(path for path in folder.iterdir() if path.suffix == ".md" and path.is_file())[:100]
        except OSError:
            continue
        for path in files:
            name = path.stem
            if name in shape["group_of"]:
                continue
            shape["group_of"][name] = group
            shape["files"][name] = path
            try:
                settings, about = stamped(path, _agent_head)
            except OSError:
                continue
            for key, value in settings:
                if key == "pool" and value.isdigit():
                    shape["pool"][name] = int(value)
                elif key == "escalates_to":
                    shape["escalation"].append((name, value))
                elif key == "seats":
                    shape["seats"][name] = value
            if about:
                shape["about"][name] = about
    if not shape["groups"]:
        return None
    load_flows(root, shape)
    load_teams(root, shape)
    return shape


def load_teams(root: Path, shape: dict) -> None:
    """Read `teams/` into shape["teams"] ({"id", "lead", "members", "text"}, in id order) with the rules of
    agentgraph.teams; a file it cannot use is skipped with a warning. None without a `teams/` folder."""
    from . import teams  # teams imports this module
    agents = {"group_of": shape["group_of"], "seats": shape["seats"], "hubs": sorted(hub_names(shape))}
    found, warnings = teams._load(root, agents)
    shape["teams"] = [{key: team[key] for key in ("id", "lead", "members", "text", "rev")} for team in found]
    shape["warnings"].extend(warnings)


class _Shape:
    """Where each agent sits: from a structure folder when there is one, else the built-in table."""

    def __init__(self, structure: dict | None):
        self.structure = structure
        self.groups = list(structure["groups"]) if structure else list(contract.GROUPS)
        if "hub" not in self.groups:
            self.groups.insert(0, "hub")

    def title(self, group: str) -> str:
        return (self.structure["titles"] if self.structure else contract.GROUP_TITLES).get(group) or contract.GROUP_TITLES.get(group, group)

    def group_of(self, name: str) -> str:
        if not self.structure:
            return contract.group_of(name)
        if name in self.structure["group_of"]:
            return self.structure["group_of"][name]
        for lead, prefix in self.structure["seats"].items():
            if name.startswith(prefix):
                return self.structure["group_of"][lead]
        fallback = contract.group_of(name)
        return fallback if fallback in self.groups and fallback != "hub" else next((g for g in self.groups if g != "hub"), "hub")

    def pool(self, name: str, default):
        return self.structure["pool"].get(name) if self.structure else default

    def parent_of(self, name: str, names) -> str:
        if not self.structure:
            return contract.parent_of(name, names)
        return next((lead for lead, prefix in self.structure["seats"].items()
                     if name.startswith(prefix) and name != lead and lead in names), "")

    def about(self, name: str) -> str:
        return self.structure["about"].get(name, "") if self.structure else ""

    @property
    def warnings(self) -> list[str]:
        return list(self.structure.get("warnings", [])) if self.structure else []

    def teams(self) -> list[dict]:
        """The groups (teams): {"id", "lead", "members", "text"}; none without a structure folder."""
        return [dict(team, members=list(team["members"])) for team in (self.structure.get("teams", []) if self.structure else [])]

    def flows(self) -> list[dict]:
        """The drawn flows: {"id", "path", "text", "name", "command", "source": "drawn"}."""
        return [{**flow, "source": "drawn"} for flow in (self.structure.get("flows", []) if self.structure else [])]

    @property
    def escalation(self):
        return self.structure["escalation"] if self.structure else contract.ESCALATION


def live_activity(snapshot: Snapshot, db_path=None, *, detail: bool = True) -> dict[str, dict]:
    """What each busy session of the snapshot is doing now (chatfeed.activities), for `snapshot_document`'s
    `activity`. One short query per busy session; {} when the database cannot be read. Every entry also gets
    `zone` and `status`, and with `detail` a cleaned `target` (chatfeed.busy_activities); the hub's own entry (the
    root session, when busy) also gets a short `recent` trail with `detail`, which a worker's never has."""
    from . import chatfeed
    from .sources import DB_PATH
    busy = [item.id for item in ([snapshot.root] if snapshot.root is not None else []) + snapshot.sessions
            if item.busy and item.id]
    path = db_path if db_path is not None else DB_PATH
    found = chatfeed.activities(busy, db_path=path) if busy else {}
    root = snapshot.root
    hub_id = root.id if root is not None and root.busy else None
    return chatfeed.busy_activities(found, hub_id, detail=detail, db_path=path) if found else found


def live_loop_reads(snapshot: Snapshot, db_path=None) -> dict[str, dict]:
    """The passes and last verdict of each verifier session that pairs with an implementer of the snapshot
    (chatfeed.loop_reads), for `snapshot_document`'s `loop_reads`; {} when the database cannot be read."""
    from . import chatfeed
    from .sources import DB_PATH
    sessions = [item for item in snapshot.sessions if item.id]
    mates = {(item.parent_id, implloops.clean_title(item.title)) for item in sessions if implloops.is_implementer(item.agent)}
    # Only the verifiers a loop can still be shown for (working, or active within the shown window), the newest first, so a long
    # history of old loops never costs the new ones their read (chatfeed.loop_reads reads at most 60).
    live = [item for item in sessions if item.agent == implloops.VERIFIER_AGENT
            and (item.parent_id, implloops.verified_name(item.title)) in mates
            and (item.busy or snapshot.now - (item.updated or 0) <= implloops.SHOWN_SECONDS)]
    ids = [item.id for item in sorted(live, key=lambda item: (not item.busy, -(item.updated or 0)))]
    return chatfeed.loop_reads(ids, db_path=db_path if db_path is not None else DB_PATH) if ids else {}


def _ago(seconds: int) -> str:
    return f"{seconds}s" if seconds < 60 else f"{seconds // 60}m" if seconds < 3600 else f"{seconds // 3600}h"


def _unpaired_work(item: dict, paired: set, by_id: dict) -> dict | None:
    """A per-agent work loop without the nodes a pair accounts for (contract.agent_work_loops' rule over the rest), or None."""
    names = item.get("nodes") if isinstance(item.get("nodes"), list) else []
    rest = [name for name in names if name not in paired]
    if len(rest) == len(names):
        return item
    left = [by_id[name] for name in rest if name in by_id]
    if not left:
        return None
    flags = {"working": any(n.get("status") == "running" or n.get("busy") for n in left),
             "waiting": any(n.get("status") == "returned" for n in left),
             "stuck": any(n.get("status") in ("failed", "blocked") for n in left),
             "closed": all(n.get("status") == "passed" for n in left)}
    rounds = max([n.get("attempts") for n in left if type(n.get("attempts")) is int] or [0])
    return {**item, "nodes": rest, "rounds": rounds, "state": next((k for k, v in flags.items() if v), "idle")}


def _unpaired_review(item: dict, links: set, by_id: dict, paired: set = frozenset()) -> dict | None:
    """A role review loop without the (worker, evaluator) links a pair accounts for (contract.agent_loops' rule over the rest), or
    None. A remaining link whose worker is a pair's worker (an evaluator that is not that pair's verifier) counts only its evaluator's
    own checking: the worker's work and the refusals sent to it are the pair's."""
    pairs = [pair for pair in item.get("pairs") or [] if isinstance(pair, list) and len(pair) == 2]
    rest = [pair for pair in pairs if tuple(pair) not in links]
    if len(rest) == len(pairs) and not any(w in paired for w, _ in rest):
        return item
    if not rest:
        return None
    own = [pair for pair in rest if pair[0] not in paired]
    workers = [by_id.get(w) or {} for w, _ in own]
    working = any(n.get("status") == "running" for n in workers)
    checking = any((by_id.get(e) or {}).get("status") == "running" for _, e in rest)
    sent_back = any((by_id.get(e) or {}).get("verdict") == "refuted" or (by_id.get(e) or {}).get("status") == "failed" for _, e in own)
    rounds = max([1] + [n.get("attempts") for n in workers if type(n.get("attempts")) is int])
    return {**item, "pairs": rest, "rounds": rounds, "active": working or checking or sent_back}


def loop_health(graph_doc: dict | None, implementer_loops: list[dict], sessions: list[Session], now: float) -> dict:
    """Whether the agents' work/check loops are moving: `active` (a loop is working), `stalled` (a loop is stuck or a
    running node's session went quiet) or `idle`. Counts only; read from the shown graph's paired lanes, work loops, review
    loops and node liveness, the implementer loops, and the busy sessions. A finished graph (passed) adds no loops.

    `graph.loop_pairs` is canonical where present: each pair is one loop (active in a working, checking, verifying or repairing
    phase; stuck when stalled, paused, failed or blocked; its own round), and what it accounts for is not counted again: its
    nodes leave the per-agent work loops, its (worker, verifier) link leaves the role review loops, its nodes' stalled flags and
    quiet sessions are the pair's phase, and an implementer loop marked with the pair (`pair`) is the same lane. Everything else
    is counted as before."""
    graph = graph_doc if isinstance(graph_doc, dict) and graph_doc.get("status") != "passed" else {}
    pairs = [item for item in graph.get("loop_pairs") or [] if isinstance(item, dict) and item.get("phase") in loop_pairs.PHASES]
    paired, links = loop_pairs.covered(pairs)
    work = [item for item in graph.get("work_loops") or [] if isinstance(item, dict)]
    review = [item for item in graph.get("loops") or [] if isinstance(item, dict)]
    nodes = [item for item in graph.get("nodes") or [] if isinstance(item, dict)]
    pair_ids = {item.get("id") for item in pairs}
    impl = [item for item in implementer_loops or [] if isinstance(item, dict) and not (item.get("pair") and item.get("pair") in pair_ids)]
    liveness = graph.get("liveness") or {}
    if pairs:
        by_id = {item.get("id"): item for item in nodes}
        work = [shown for item in work if (shown := _unpaired_work(item, paired, by_id)) is not None]
        review = [shown for item in review if (shown := _unpaired_review(item, links, by_id, paired)) is not None]
        nodes = [item for item in nodes if item.get("id") not in paired]
        if all("liveness" in item for item in nodes):
            liveness = {kind: sum(item.get("liveness") == kind for item in nodes) for kind in ("quiet", "orphan")}
    active = (sum(item.get("state") == "working" for item in work) + sum(bool(item.get("active")) for item in review)
              + sum(item.get("state") == "working" for item in impl) + sum(item["phase"] in loop_pairs.ACTIVE for item in pairs))
    stalled = (sum(item.get("state") == "stuck" for item in work) + sum(item.get("state") == "stuck" for item in impl)
               + sum(bool(item.get("stalled")) and item.get("status") != "passed" for item in nodes)
               + sum(item["phase"] in loop_pairs.STUCK for item in pairs))
    quiet = int(liveness.get("quiet") or 0) + int(liveness.get("orphan") or 0)

    def number(value) -> int:
        return value if type(value) is int and value > 0 else 0

    rounds = ([number(item.get("rounds")) for item in work if item.get("state") in ("working", "stuck", "waiting")]
              + [number(item.get("rounds")) for item in review if item.get("active")]
              + [number(item.get("round")) for item in impl if item.get("state") in ("working", "stuck", "waiting")]
              + [number(item.get("round")) for item in pairs
                 if item["phase"] in loop_pairs.ACTIVE + loop_pairs.STUCK + ("returned",)])
    stamps = [item.get("time") for item in graph.get("events") or [] if isinstance(item, dict)]
    stamps += [item.get("updated") for item in impl]
    stamps += [item.updated for item in sessions if item.busy]
    stamps = [value for value in stamps if type(value) in (int, float) and isfinite(value) and value <= now + 60]
    last = max(stamps) if stamps else None
    age = max(0, int(now - last)) if last is not None else None
    state = "stalled" if stalled > 0 or quiet > 0 else "active" if active > 0 else "idle"
    if state == "stalled":
        parts = ["Stalled"] + ([f"{stalled} stuck"] if stalled else []) + ([f"{quiet} quiet node{'s' * (quiet != 1)}"] if quiet else [])
        parts += [f"{_ago(age)} quiet"] if age is not None else []
    elif state == "active":
        parts = [f"{active} active loop{'s' * (active != 1)}"] + ([f"round {max(rounds)}"] if rounds and max(rounds) else [])
        parts += [f"{_ago(age)} ago"] if age is not None else []
    else:
        parts = ["Idle", "0 active"]
    return {"state": state, "active_loops": active, "stalled_loops": stalled, "quiet_nodes": quiet,
            "max_round": max(rounds) if rounds else 0, "last_activity": last, "age_seconds": age,
            "summary": " · ".join(parts)}


# The fields whose value changes with the build clock alone while nothing else changed: each is a pure function of the
# clock and a timestamp that is itself in the document (`generated` is the clock; the ages are `now` minus
# `loop_health.last_activity` and `learning.harvest.last_harvest`; `summary` words the first). The server's validator
# (`ETag`) is the hash of the document with these left out, and a `304` carries their current values, so a client that
# keeps its document overwrites them. A field that depends on the clock alone and is not listed here makes every poll's
# tag differ: tests.test_server.SnapshotClockTests polls an unchanged fixture twice with the clock moving to catch that.
# Fields that change at a threshold (a loop stuck after STALL_SECONDS, a session stuck, the hub's tool call held for
# HOLD seconds, the harvest `alive` after a day, the spend rate when a message leaves its window) are NOT listed: when
# they change, the document did.
CLOCK_FIELDS = (
    ("generated",),
    ("loop_health", "age_seconds"),
    ("loop_health", "summary"),
    ("learning", "harvest", "age_seconds"),
)


def _clock_tree() -> dict:
    tree: dict = {}
    for path in CLOCK_FIELDS:
        node = tree
        for key in path[:-1]:
            node = node.setdefault(key, {})
        node[path[-1]] = True
    return tree


def without_clock(document: dict) -> dict:
    """`document` with each clock field's value replaced by None (the field keeps its place and its presence); the input
    is not changed. What the snapshot's validator is computed over."""
    def mask(node, tree):
        if not isinstance(node, dict):
            return node
        out = dict(node)
        for key, sub in tree.items():
            if key in out:
                out[key] = None if sub is True else mask(out[key], sub)
        return out
    return mask(document, _clock_tree())


def clock_of(document: dict) -> dict:
    """The clock fields `document` has, in the document's own nesting: `{"generated": 1.7e9, "loop_health":
    {"age_seconds": 3, "summary": "..."}}`. A field the document lacks is not there."""
    def pick(node, tree):
        found: dict = {}
        if isinstance(node, dict):
            for key, sub in tree.items():
                if key in node:
                    if sub is True:
                        found[key] = node[key]
                    else:
                        inner = pick(node[key], sub)
                        if inner:
                            found[key] = inner
        return found
    return pick(document, _clock_tree())


def apply_clock(document: dict, clock: dict) -> dict:
    """Overwrite, in `document` (changed in place and returned), every field `clock` carries, wherever it sits."""
    for key, value in clock.items():
        if isinstance(value, dict) and isinstance(document.get(key), dict):
            apply_clock(document[key], value)
        else:
            document[key] = value
    return document


def snapshot_document(snapshot: Snapshot, source: str, task: str | None = None, *,
                      session: str | None = None, structure: dict | None = None,
                      activity: dict[str, dict] | None = None, loop_reads: dict[str, dict] | None = None) -> dict:
    """Project a snapshot onto the web contract without modifying the input.

    `session` is the session id the caller asked to watch (it may be a
    sub-agent's); it picks that session's graph when no `task` is given.
    `activity` maps a session id to what it is doing now (`live_activity`); a busy agent whose newest busy
    session has one carries it as `activity`. An idle agent has no `activity` key.
    """
    shape = _Shape(structure)
    graphs = sorted(snapshot.graphs, key=lambda graph: _time_key(graph.updated), reverse=True)
    root = snapshot.root
    sessions = ([root] if root is not None else []) + snapshot.sessions
    active, selection_warnings = _active_graph(graphs, sessions, task, session)
    by_agent = defaultdict(list)
    for item in sorted(sessions, key=lambda s: _time_key(s.updated), reverse=True):
        owner = (item.agent or "orchestrator") if item is root else item.agent
        if owner:
            by_agent[owner].append(item)

    # The active roster, plus an agent outside it only while one of its
    # sessions is busy and the config does not disable it, so live work is
    # never invisible. Agents seen only in
    # finished sessions or in graph nodes are not listed; totals still count
    # every session.
    roster = {agent.name: agent for agent in snapshot.roster}
    names = dict.fromkeys(roster)
    disabled = set(snapshot.disabled_agents)
    names.update(dict.fromkeys(name for name, related in by_agent.items()
                               if name not in disabled and any(item.busy for item in related)))
    names.pop("user", None)  # Reserved even if supplied by the roster or a session.
    refused = set(snapshot.disabled_agents)  # a disabled implementer agent gets no planet either
    handoffs: set[tuple[str, str]] = set()
    busy_ids = {session.id for session in sessions if session.busy and session.id is not None}
    # Confirmed state comes from the whole database; a snapshot made without one falls back to the sessions it lists.
    known = snapshot.known if snapshot.known is not None else (
        {item.id: item for item in sessions if item.id is not None} if sessions else None)
    if known is not None:  # one rule for "this node's session is busy": the one liveness uses, the whole database
        busy_ids = {item.id for item in known.values() if item.busy and item.id is not None}
    graph_doc = _graph_document(active, busy_ids, handoffs, known, structure) if active is not None else None
    lanes, links = _pair_sessions(graph_doc)
    loops = implloops.build([item for item in snapshot.sessions if item is not root and item.agent not in refused], snapshot.now, loop_reads,
                            links=links)
    for loop in loops:  # the same lane as a graph pair: loop_health counts it once, as the pair
        if loop["id"] in lanes:
            loop["pair"] = lanes[loop["id"]]
    hidden = {n for n in names if implloops.is_implementer(n) and n != (root.agent if root is not None else None)}
    # Whoever runs the watched session is the hub. Another configured hub
    # plays no part in this session unless it is busy, so it is left out.
    # It is always listed, working or not, so the picture keeps its centre
    # between turns. `user` and a disabled agent cannot be the hub; the
    # configured one then stays.
    root_name = (root.agent or "orchestrator") if root is not None else None
    if root_name == "user" or root_name in disabled:
        root_name = None
    if root_name is not None:
        names.setdefault(root_name)
        # A root outside the roster (OpenCode's own `build` or `plan`) with a structure folder: the folder's
        # enabled, configured hub stays listed (after the root), so it can still be drawn into a flow.
        kept = ({n for n in names if n in roster and n not in disabled and structure["group_of"].get(n) == "hub"}
                if structure is not None and root_name not in roster else set())
        for name in [n for n in names if n != root_name and shape.group_of(n) == "hub" and n not in kept
                     and not any(item.busy for item in by_agent.get(n, []))]:
            del names[name]

    grouped = {group: [] for group in shape.groups}
    for name in names:
        related = by_agent.get(name, [])
        configured = name in roster
        agent = roster.get(name)
        if agent is None:
            model, effort = (related[0].model, related[0].effort) if related else ("", "")
            agent = Agent(name, model or "", effort or "", shape.group_of(name), contract.POOL.get(name))
        group = "hub" if name == root_name else shape.group_of(name or "")
        # When the watched chat overrode its preset model (e.g. via the chat model picker), show its live model and effort.
        live = root if name == root_name and root is not None and root.model else None
        shown_model = live.model if live is not None else agent.model
        shown_effort = live.effort if live is not None else agent.effort
        # A root agent the roster does not list (OpenCode's own `build` or `plan`) is not filtered
        # by the plugin, so it may load every skill; any other agent keeps its roster list.
        grouped[group].append({
            "name": name, "group": group, "model": shown_model, "effort": shown_effort,
            **({"session_model": live.model_spec} if live is not None and live.model_spec else {}),
            "pool": shape.pool(name, agent.pool), "configured": configured,
            "skills": ["*"] if name == root_name and not configured else list(agent.skills), "about": shape.about(name),
            "team": contract.team_of(name or ""), "parent": shape.parent_of(name or "", names),
            "busy": sum(bool(session.busy) for session in related),
            "sessions": [_session_document(session) for session in related],
            **({"hidden": True} if name in hidden else {}),  # an implementer is drawn as one planet for each session, below
        })
        if activity:
            current = next((item.id for item in related if item.busy), None)  # `related` is newest first
            if current in activity:
                grouped[group][-1]["activity"] = activity[current]

    sessions_by_id = {item.id: item for item in sessions}
    for loop in loops:
        impl = sessions_by_id.get(loop["id"])
        real = roster.get(impl.agent)
        group = shape.group_of(impl.agent)
        if group not in grouped:
            loop["planet"] = None  # a group the structure does not have: the loop is listed, with no planet
            continue
        entry = {
            "name": loop["planet"], "group": group, "model": impl.model or (real.model if real else ""),
            "effort": impl.effort or (real.effort if real else ""), "pool": shape.pool(impl.agent, real.pool if real else None),
            "configured": False, "skills": [], "about": shape.about(impl.agent), "team": contract.team_of(impl.agent),
            "parent": "", "busy": int(loop["state"] == "working"), "sessions": [_session_document(impl)],
            "label": loop["label"], "role": impl.agent, "loop": loop["id"],
        }
        # The planet works while its loop does: the implementer, or the verifier of its loop; what it is doing is that session's.
        working = impl if impl.busy else sessions_by_id.get((loop["verifier"] or {}).get("id")) if (loop["verifier"] or {}).get("busy") else None
        if activity and working is not None and working.id in activity:
            entry["activity"] = activity[working.id]
        grouped[group].append(entry)
    grouped["hub"].sort(key=lambda entry: entry["name"] != root_name)  # stable: the root first
    listed = [agent for agents in grouped.values() for agent in agents]
    # A role removed from the configured roster is no longer a candidate for
    # dispatch. Its old sessions still belong to the watched chat. Keep them
    # separate from editable agents; implementer planets already carry theirs.
    past = []
    if root and source == "live":
        for name, related in by_agent.items():
            if (name in names or name in disabled or name == "user" or implloops.is_implementer(name)
                    or shape.group_of(name) == "hub" or any(s.busy for s in related)):
                continue
            past.append({"name": name, "group": shape.group_of(name), "team": contract.team_of(name),
                         "parent": shape.parent_of(name, names), "model": related[0].model, "effort": related[0].effort,
                         "configured": False, "busy": 0, "skills": [], "about": "", "pool": None,
                         "sessions": [{"busy": False, "tokens_in": s.tokens_in, "tokens_out": s.tokens_out,
                                       "cost": s.cost} for s in related]})
    return _json_safe({
        "version": 1, "generated": snapshot.now, "source": source,
        "warnings": [*snapshot.warnings, *selection_warnings, *shape.warnings],
        "team": contract.team_of(root.agent or "") if root is not None else "main",
        "totals": {"sessions": len(sessions), "running": sum(bool(s.busy) for s in sessions),
                   "cost": sum(s.cost for s in sessions), "tokens_in": sum(s.tokens_in for s in sessions),
                   "tokens_out": sum(s.tokens_out for s in sessions)},
        "root": {**_session_document(root), "agent": root.agent, "directory": root.directory,
                 "wear": root.wear}
        if root is not None else None,
        "structure": {"source": "folder" if structure else "builtin", "flows": shape.flows(), "teams": shape.teams()},
        "groups": [{"id": group, "title": shape.title(group),
                    "agents": [agent["name"] for agent in agents]}
                   for group, agents in grouped.items()],
        "agents": listed,
        **({"past_agents": past} if past else {}),
        "implementer_loops": loops,
        "loop_health": loop_health(graph_doc, loops, sessions, snapshot.now),
        "escalation": [{"from": a, "to": b, "used": (a, b) in handoffs}
                       for a, b in shape.escalation if a in names and b in names],
        "graph": graph_doc,
        "graphs": [{"task": graph.task, "status": graph.status, "updated": graph.updated}
                   for graph in graphs],
    })


# The ledger each preset's improvement skill writes to, where it is not memory-<preset>.
_LEDGER_HOMES = {"ultra-fast": "memory-o2"}


def _read_config_text(path) -> str:
    return Path(path).read_text()


def ledger_home(home_root: Path | None = None, config_dir: Path | None = None,
                config_path: Path | None = None) -> Path | None:
    """The ledger folder of the active preset (`memory-<preset>`, else `memory`) under `home_root` (default: the
    orchestration folder); None when there is none."""
    root = Path(home_root) if home_root is not None else ORCHESTRATION_GRAPH_DIR.parent.parent
    preset = ""
    try:
        path = Path(config_path) if config_path is not None else Path(config_dir or CONFIG_DIR) / "oh-my-opencode-slim.json"
        # Through the server's cache inside a request: an unchanged preset file is not opened again (its text stays in
        # memory, as everywhere in the snapshot).
        config = json.loads(stamped(path, _read_config_text))
        preset = str(config.get("preset") or "")
    except Exception:  # noqa: BLE001
        pass
    home = root / _LEDGER_HOMES.get(preset, f"memory-{preset}")
    if not preset or "/" in preset or not home.is_dir():
        home = root / "memory"
    return home if home.is_dir() else None


def _proposals(home: Path) -> list[dict]:
    try:
        from . import improve
        return improve.digest(home)
    except Exception:  # noqa: BLE001
        return []


def _harvest_document(sess: dict | None) -> dict | None:
    if not isinstance(sess, dict):
        return None
    hb = sess.get("heartbeat") or {}
    return {
        "alive": bool(hb.get("alive")), "last_harvest": hb.get("last_harvest"), "age_seconds": hb.get("age_seconds"),
        "last_error": hb.get("last_error"), "source": str(hb.get("source") or "none"), "db_ok": bool(hb.get("db_ok")),
        "today": int(sess.get("today", 0)), "total_14d": int(sess.get("total_14d", 0)),
        "qa_only_14d": int(sess.get("qa_only_14d", 0)), "in_graph_14d": int(sess.get("in_graph_14d", 0)),
        "hosts": {name: int((sess.get("hosts") or {}).get(name) or 0) for name in ("opencode", "claude")},
        "due": bool(sess.get("due")), "due_reasons": list(sess.get("due_reasons") or []),
        "triggers": sess.get("triggers") or {}, "daily": list(sess.get("daily") or []),
        "agents": dict(list((sess.get("agents") or {}).items())[:20]),
    }


def learning_document(home_root: Path | None = None, config_dir: Path | None = None,
                      config_path: Path | None = None) -> dict | None:
    """What the ledger has stored for the active preset: the user's notes in
    their own words, whether a prompt change is due, and each agent's record
    over recorded runs. None when there is no ledger to read."""
    try:
        from . import ledger
        home = ledger_home(home_root, config_dir, config_path)
        if home is None:
            return None
        report = ledger.signals(home, None, all_items=True)
        notes = sorted(report["feedback"], key=lambda item: item.get("time", 0), reverse=True)
        last = report.get("last_improvement")
        try:
            harvest = _harvest_document(report.get("sessions"))
        except Exception:  # noqa: BLE001
            harvest = None
        return {
            "total": len(notes), "pending": report["pending"]["feedback"], "due": bool(report["due"]),
            "runs": sum(report["outcomes"].values()), "improvements": len(report.get("improvements", [])),
            "last_improvement": last.get("time") if isinstance(last, dict) else None,
            "notes": [{"time": item.get("time"), "agent": str(item.get("agent") or ""), "task": str(item.get("task") or ""),
                       "text": str(item.get("text") or "")[:400]} for item in notes[:50]],
            "lessons": [str(item["text"])[:400] for item in report["lessons"][:20]],
            # Prompt changes already applied, newest first, and how runs went before and after the latest.
            "changes": [{"time": item.get("time"), "summary": str(item.get("summary") or "")[:300],
                         "file": ", ".join(map(str, item["file"])) if isinstance(item.get("file"), list)
                         else str(item.get("file") or "")}
                        for item in report.get("improvements", [])[-20:]][::-1],
            "trend": {side: {key: metrics.get(key) for key in ("runs", "first_pass_rate", "mean_attempts")}
                      for side, metrics in report["trend"].items()} if report.get("trend") else None,
            "agents": {name: {"steps": stats["nodes"], "first_pass_rate": stats["first_pass_rate"],
                              "mean_attempts": stats["mean_attempts"]}
                       for name, stats in list(report["agents"].items())[:100]},
            # Improvement proposals (agentgraph.improve): id, created, title, state, verdict; the terminal panel lists them.
            "proposals": _proposals(home),
            # Harvested sessions (agentgraph harvest): heartbeat, 14-day counts, the four triggers, a daily series.
            "harvest": harvest,
        }
    except Exception:  # noqa: BLE001
        return None


def skills_document(config_dir: Path | None = None, *, skills_dir: Path | None = None) -> list[dict]:
    """The installed skills: name and one-line description, read from the head of each SKILL.md
    (in `skills_dir`, default the `skills` folder of `config_dir`)."""
    found: list[dict] = []
    folder_of_skills = Path(skills_dir) if skills_dir is not None else Path(config_dir or CONFIG_DIR) / "skills"
    try:
        folders = sorted(path for path in folder_of_skills.iterdir() if path.is_dir())[:200]
    except OSError:
        return found
    for folder in folders:
        try:
            description = stamped(folder / "SKILL.md", _skill_description)
        except OSError:
            continue
        found.append({"name": folder.name, "description": description})
    return found


def _skill_description(path: Path) -> str:
    """The one-line description in the head of a SKILL.md (at most 300 characters)."""
    with path.open("rb") as stream:
        head = stream.read(4096).decode("utf-8", "replace").replace("\r", "")
    front = head.split("---", 2)[1] if head.startswith("---") and head.count("---") >= 2 else ""
    match = re.search(r"^description:[ \t]*(.*)$", front, re.M)
    description = match.group(1).strip() if match else ""
    if match and description in ("", ">", "|", ">-", "|-"):  # folded over the following indented lines
        rest = front[match.end():].split("\n")[1:]
        lines = []
        for line in rest:
            if not line.startswith((" ", "\t")):
                break
            lines.append(line.strip())
        description = " ".join(lines)
    return description.strip("'\"")[:300]


def add_cache_totals(document: dict, snapshot: Snapshot, db_path=None) -> None:
    """Use the same root and workers for the CLI, browser and Desktop Usage views."""
    cache = cache_totals(([snapshot.root] if snapshot.root is not None else []) + snapshot.sessions, db_path)
    if cache is not None:
        document["totals"].update(cache)


def cache_totals(sessions: list[Session], db_path=None) -> dict[str, int] | None:
    """`{"cache_read", "cache_write"}` tokens summed over the given sessions, from the database's session columns
    (read-only, ids in chunks); None when the database or the columns are not there."""
    from . import sources
    ids = [item.id for item in sessions if item.id]
    path = db_path if db_path is not None else sources.DB_PATH
    if not ids or not Path(path).is_file():
        return None
    try:
        from contextlib import closing
        with closing(sources._connect(path)) as conn:
            present = {row[1] for row in conn.execute("PRAGMA table_info(session_v2)")}
            if not {"tokens_cache_read", "tokens_cache_write"} <= present:
                return None
            read = write = 0
            for start in range(0, len(ids), 500):
                chunk = ids[start:start + 500]
                marks = ",".join("?" * len(chunk))
                got = conn.execute(f"SELECT coalesce(sum(tokens_cache_read), 0), coalesce(sum(tokens_cache_write), 0) "
                                   f"FROM session_v2 WHERE id IN ({marks})", chunk).fetchone()
                read, write = read + int(got[0] or 0), write + int(got[1] or 0)
            return {"cache_read": read, "cache_write": write}
    except Exception:  # noqa: BLE001  the totals just stay without cache figures
        return None


def live_document(snapshot: Snapshot, source: str, task: str | None = None, *, session: str | None = None,
                  detail: bool = True) -> dict:
    """The snapshot document plus `learning` for a live source. `detail` False leaves every agent's activity
    `target` and `recent` out (the `agentgraph snapshot` command, which agents run inside chats)."""
    document = snapshot_document(snapshot, source, task, session=session,
                                 structure=load_structure() if source == "live" else None,
                                 activity=live_activity(snapshot, detail=detail) if source == "live"
                                 else demo_activity(snapshot.now, detail=detail) if source == "demo" else None,
                                 loop_reads=live_loop_reads(snapshot) if source == "live"
                                 else demo_loop_reads(snapshot.now) if source == "demo" else None)
    if source == "live":
        from . import mcpview, roster, skillfiles, skillset  # each imports this module
        document["learning"] = _json_safe(learning_document())
        add_cache_totals(document, snapshot)
        from . import flowrun  # flowrun imports this module
        from .sources import DB_PATH
        flowrun.annotate(document, structure_dir=None, ledger=ledger_home(),
                         graph_paths=[graph.path for graph in snapshot.graphs], db_path=DB_PATH)
        document["skills"] = skills_document()
        skillset.annotate(document)
        mcpview.annotate(document)  # the MCP servers' names and states, and which agent may use which
        # The folder every writer uses by default: an agent's rev covers its structure file (the Desktop app's
        # writers pass no --structure either), and removable reads the flow files as the removal does.
        roster.annotate(document, structure=STRUCTURE_DIR)
        skillfiles.annotate(document)
        from . import outputs  # outputs imports this module
        outputs.annotate(document)  # each output of the shown graph: rev, size, editable, why
        from . import setups  # setups imports this module
        setups.annotate(document)  # the default preset, its overrides, the saved setups, the newest undo record
        from . import mode  # mode reads one small file
        mode.annotate(document)  # Auto / Ask execution mode
        from . import spend  # spend imports sources lazily
        spend.annotate(document, db_path=DB_PATH, root=snapshot.root, sessions=snapshot.sessions, now=snapshot.now)
    elif source == "demo":
        from .demo import demo_mode, demo_setup, demo_spend
        document["setup"] = demo_setup()
        document["mode"] = demo_mode()
        document["spend"] = demo_spend(document)
    if source == "live":
        from . import sidechat  # sidechat imports this module's siblings
        sidechat.annotate(document)  # whether the side chat is installed, its session and its spend
    elif source == "demo":
        from .demo import demo_sidechat
        document["sidechat"] = demo_sidechat()
    return document


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="agentgraph snapshot", description=__doc__)
    parser.add_argument("--demo", action="store_true", help="use sample data")
    parser.add_argument("--dir", type=Path, help="directory of graph JSON files")
    parser.add_argument("--session", metavar="ID", help="orchestrator session to watch")
    parser.add_argument("--task", metavar="NAME", help="task to show instead of the newest one")
    parser.add_argument("--activity-detail", dest="detail", action="store_true", default=True,
                        help="every busy agent's activity carries `target`, the main chat's also `recent` (the default here; "
                             "`bin/agentgraph snapshot` turns it off unless this flag is given)")
    parser.add_argument("--no-activity-detail", dest="detail", action="store_false",
                        help="leave every agent's activity `target` and the main chat's `recent` out")
    args = parser.parse_args(argv)
    try:
        if args.demo:
            snapshot = demo_snapshot(time.time())
        else:
            snapshot = build_snapshot(graph_dir=args.dir, root_id=args.session,
                                      session_graph_dir=None if args.dir else ORCHESTRATION_GRAPH_DIR)
        line = json.dumps(live_document(snapshot, "demo" if args.demo else "live", args.task,
                                            session=None if args.demo else args.session, detail=args.detail),
                          allow_nan=False)
    except Exception as exc:
        print(json.dumps({"version": 1, "error": str(exc)}))
        return 1
    print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
