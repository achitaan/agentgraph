"""The page's side of blocks (agentgraph.blocks): what `GET /api/blocks`, `GET /api/blocks/run?id=RUN` and `POST /api/blocks` answer.
Pure functions over folders; the server only parses the request and writes the reply. Refusals are `loopapi.ApiError` (400 the
request or the engine's message, 404 an unknown run, 409 a stale `rev` with the current one). `rev` is the sha256 of the saved file's
bytes ("" when there is none) and is compared under the lock the file is written under.

    GET  /api/blocks                 {"flows": [{flow, name, path, blocks | null, rev, problem, outline}], "runs": [newest first]}
    GET  /api/blocks/run?id=RUN      {"run": run.json with the shown status, "definition": {flow, goal, workdir, tree, trial}}
    POST /api/blocks                 {"op": "save", "flow", "blocks", "rev"} | {"op": "remove", "flow", "rev"}
                                     | {"op": "init", "flow", "rev", "check"?, "attempts"?} | {"op": "start", "flow", "goal"?, "workdir"?, "blocks"?}
                                     | {"op": "cancel", "run"}
"""
from __future__ import annotations

from pathlib import Path

from . import blocks, looprun
from .loopapi import ApiError, rev_of
from .snapshot_json import load_structure

RUNS_SHOWN = 50
OPS = {"save": ({"op", "flow", "blocks", "rev"}, set()), "remove": ({"op", "flow", "rev"}, set()),
       "init": ({"op", "flow", "rev"}, {"check", "attempts"}), "start": ({"op", "flow"}, {"goal", "workdir", "blocks"}),
       "cancel": ({"op", "run"}, set())}
SHAPES = ('{"op": "save", "flow", "blocks", "rev"}, {"op": "remove", "flow", "rev"}, {"op": "init", "flow", "rev", "check"?, "attempts"?}, '
          '{"op": "start", "flow", "goal"?, "workdir"?, "blocks"?} or {"op": "cancel", "run"}')


def shape_ok(request) -> bool:
    if not isinstance(request, dict) or request.get("op") not in OPS:
        return False
    need, extra = OPS[request["op"]]
    return need <= set(request) <= need | extra


def _bytes(structure, flow: str) -> bytes | None:
    try:
        return blocks.blocks_path(structure, flow).read_bytes()
    except FileNotFoundError:
        return None
    except OSError as exc:
        raise ApiError(400, f"the blocks of {flow} cannot be read ({exc.strerror})") from None
    except looprun.LoopError as exc:
        raise ApiError(400, str(exc)) from None


def _stale(rev):
    def check(current):
        now = rev_of(current)
        if rev != now:
            raise ApiError(409, "the blocks were changed since the page read them: read them again", rev=now)
    return check


def _row(structure, flow: dict) -> dict:
    row = {"flow": flow["id"], "name": flow.get("name") or "", "path": list(flow["path"]), "blocks": None, "rev": "", "problem": "", "outline": []}
    data = _bytes(structure, flow["id"])
    row["rev"] = rev_of(data)
    if data is None:
        return row
    try:
        program = blocks.load(structure, flow["id"])
        row["blocks"] = program
        row["outline"] = blocks.outline(blocks.compile(structure, flow["id"], program))
    except looprun.LoopError as exc:
        row["problem"] = str(exc)
    return row


def _run_row(project, run: str) -> dict | None:
    folder = blocks.run_dir(project, run)
    try:
        state = blocks.read_run(folder)
    except looprun.LoopError:
        return None
    return {"run": run, "flow": state.get("flow"), "status": blocks.shown_status(folder, state), "reason": state.get("reason"),
            "created": state.get("created"), "ended": state.get("ended"), "totals": state.get("totals"), "trial": bool(state.get("trial")),
            "steps": len(state.get("steps") or [])}


def listing(structure, project) -> dict:
    shape = load_structure(looprun.structure_dir(structure))
    flows = [_row(structure, flow) for flow in (shape or {}).get("flows", [])]
    runs = [row for row in (_run_row(project, run) for run in blocks.list_runs(project)[:RUNS_SHOWN]) if row]
    return {"project": str(Path(project)), "flows": flows, "runs": runs}


def _folder(project, run) -> Path:
    try:
        folder = blocks.run_dir(project, run)
    except looprun.LoopError as exc:
        raise ApiError(400, str(exc)) from None
    if folder.is_symlink() or not folder.is_dir():
        raise ApiError(404, f"no run {run}")
    return folder


def run_detail(project, run: str) -> dict:
    folder = _folder(project, run)
    try:
        state = blocks.read_run(folder)
        definition = blocks.read_definition(folder)
    except looprun.LoopError:
        raise ApiError(404, f"no readable run record for {run}") from None
    keep = {k: definition.get(k) for k in ("flow", "goal", "workdir", "tree", "trial")}
    return {"run": {**state, "status": blocks.shown_status(folder, state)}, "definition": keep}


def post(request: dict, structure, project, executor_spec: dict | None = None) -> dict:
    op = request["op"]
    try:
        if op == "cancel":
            return {"run": request["run"], "cancel": blocks.cancel(_folder(project, request["run"]))}
        flow = request["flow"]
        if not isinstance(flow, str) or not looprun.FLOW_ID.fullmatch(flow):
            raise ApiError(400, f"not a flow id: {str(flow)[:60]!r}")
        if op == "save":
            program = request["blocks"]
            if isinstance(program, dict):
                program = {"version": blocks.VERSION, "flow": flow, **program}
            blocks.save(structure, flow, program, check=_stale(request["rev"]))
        elif op == "remove":
            blocks.remove(structure, flow, check=_stale(request["rev"]))
        elif op == "init":
            attempts = request.get("attempts", 5)
            check = request.get("check") or None
            if check is not None and not isinstance(check, str):
                raise ApiError(400, "check must be a command")
            path, _ = looprun.read_flow_of(structure, flow)
            blocks.save(structure, flow, blocks.starter(path, check, attempts if isinstance(attempts, int) else 5, flow), check=_stale(request["rev"]))
        elif op == "start":
            goal = request.get("goal")
            if goal is not None and not isinstance(goal, str):
                raise ApiError(400, "goal must be text")
            workdir = request.get("workdir")
            if workdir is not None and (not isinstance(workdir, str) or not Path(workdir).is_absolute() or not Path(workdir).is_dir()):
                raise ApiError(400, "workdir must be an absolute folder that exists")
            trial = request.get("blocks")
            run = blocks.start(project, flow, structure=structure, goal=goal, workdir=workdir, executor_spec=executor_spec,
                               program=trial if isinstance(trial, dict) else None)
            return {"run": run, **(_run_row(project, run) or {})}
    except looprun.LoopError as exc:
        raise ApiError(400, str(exc)) from None
    shape = load_structure(looprun.structure_dir(structure))
    for row in (shape or {}).get("flows", []):
        if row["id"] == flow:
            return _row(structure, row)
    raise ApiError(400, f"no flow {flow!r}")
