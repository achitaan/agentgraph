"""Tests of bin/ccbuild.py: the graph as flows, and `sync` against a fake agentgraph and, when it is installed, the real one.

    uv run --quiet --with pytest python -m pytest -q tests/test_ccbuild.py

Every folder is a fresh temporary one, removed afterwards. No loop is ever started for real.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

BIN = Path(__file__).resolve().parent.parent / "bin"
sys.path.insert(0, str(BIN))
import ccbuild  # noqa: E402

REAL = sorted(Path.home().glob(".claude/plugins/cache/agentgraph/agentgraph/*/bin/agentgraph"))

FAKE = r'''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
a = sys.argv[1:]
def opt(name):
    if name not in a:
        return None
    i = a.index(name); v = a[i + 1]; del a[i:i + 2]; return v
folder = Path(opt("--structure"))
text = Path(opt("--text-file")).read_text() if "--text-file" in a else ""
goal_file = opt("--goal-file")
goal = Path(goal_file).read_text() if goal_file else None
settings_file = opt("--settings-file")
settings = json.loads(Path(settings_file).read_text()) if settings_file else None
commands = opt("--commands")
if "--json" in a:
    a.remove("--json")
with open(os.environ["FAKE_AG_LOG"], "a") as fh:
    fh.write(json.dumps({"args": a, "host": os.environ.get("AGENTGRAPH_HOST"), "panel": os.environ.get("AGENTGRAPH_PANEL_RUN"), "text": text, "goal": goal or "", "commands": commands, "settings": settings}) + "\n")
state = folder.parent / "fake-state.json"
st = json.loads(state.read_text()) if state.exists() else {"flows": [], "teams": []}
def done(doc):
    state.write_text(json.dumps(st)); print(json.dumps(doc)); sys.exit(0)
def fail(msg):
    print(msg, file=sys.stderr); sys.exit(1)
def flow(fid):
    return next((f for f in st["flows"] if f["id"] == fid), None) or fail("there is no flow " + fid)
def command_file(name):
    if not commands:
        fail("no --commands: the command would go to OpenCode's folder")
    return Path(commands) / (name + ".md")
def write_command(f):
    if f["name"] in ("review", "init", "loop"):
        fail("/" + f["name"] + " is a command OpenCode already has; give the path another name")
    command_file(f["name"]).parent.mkdir(parents=True, exist_ok=True)
    command_file(f["name"]).write_text("---\n# agentgraph: flow command\ndescription: \"Run the path " + f["name"] + "\"\n---\n" + f["text"] + "\n$ARGUMENTS\n")
known = {f.stem for g in folder.iterdir() if g.is_dir() and g.name[:1].isdigit() for f in g.glob("*.md")}
loops = folder / ".loops"
match a:
    case ["structure", "flows"]:
        done({"flows": st["flows"]})
    case ["structure", "flow", "add", *path]:
        name = None
        if "--name" in path:
            i = path.index("--name"); name = path[i + 1]; del path[i:i + 2]
        on = "--command" in path
        path = [p for p in path if p != "--command"]
        if any(p not in known for p in path):
            fail("unknown agent")
        if name and any(f.get("name") == name for f in st["flows"]):
            fail("flow already has the name " + name)
        f = {"id": "-".join(path), "path": path, "text": text, "name": name, "command": name if on else None}
        if on:
            write_command(f)
        st["flows"].append(f)
        done({"flow": {"id": f["id"]}})
    case ["structure", "flow", "remove", fid]:
        f = flow(fid)
        if f.get("command"):
            command_file(f["command"]).unlink()
        st["flows"] = [g for g in st["flows"] if g["id"] != fid]; done({})
    case ["structure", "flow", "text", fid]:
        f = flow(fid); f["text"] = text
        if f.get("command"):
            write_command(f)
        done({})
    case ["structure", "flow", "name", fid, *new]:
        f = flow(fid); name = new[0] if new else None
        if f.get("command") and not name:
            fail("turn the command off before taking its name away")
        if f.get("command"):
            command_file(f["command"]).unlink(); f["name"] = name; f["command"] = name; write_command(f)
        f["name"] = name; done({})
    case ["structure", "flow", "command", fid, switch]:
        f = flow(fid)
        if switch == "--on":
            if not f.get("name"):
                fail("flow has no name")
            write_command(f); f["command"] = f["name"]
        else:
            if f.get("command"):
                command_file(f["command"]).unlink()
            f["command"] = None
        done({})
    case ["loop", "set", fid, *rest]:
        o, arts, i = {}, [], 0
        while i < len(rest):
            k = rest[i]
            if k.startswith("--") and "=" in k:
                k, v = k.split("=", 1); i += 1
            elif k in ("--allow-asks", "--no-allow-asks", "--no-artifacts"):
                v = True; i += 1
            else:
                v = rest[i + 1]; i += 2
            if k == "--artifact":
                arts.append(v)
            else:
                o[k] = v
        f = loops / f"{fid}.json"
        old = json.loads(f.read_text()) if f.exists() else {}
        path = flow(fid)["path"]
        if len(path) == 2 and path[0] == path[1] and (arts or o.get("--approval")):
            fail("artifacts is for loops between agents; this flow is one agent on itself (A -> A)")
        limits = dict(old.get("limits") or {})
        limits.update(attempts=int(o["--attempts"]), cost=float(o["--cost"]))
        for flag, key in (("--attempt-seconds", "attempt_seconds"), ("--seconds", "seconds")):
            if flag in o:
                limits[key] = float(o[flag])
        doc = {"version": 1, "flow": fid, "check": {"command": o.get("--check", (old.get("check") or {}).get("command", ""))}, "limits": limits,
               "session": o.get("--session", old.get("session", "reuse")), "allow_asks": "--allow-asks" in o or (old.get("allow_asks", False) and "--no-allow-asks" not in o)}
        kept = arts or ([] if "--no-artifacts" in o else old.get("artifacts") or [])
        if kept:
            doc["artifacts"] = kept
        if o.get("--approval", old.get("approval", "none")) != "none":
            doc["approval"] = o.get("--approval", old.get("approval"))
        g = goal if goal is not None else old.get("goal", "")
        if g.strip():
            doc["goal"] = g
        loops.mkdir(exist_ok=True)
        f.write_text(json.dumps(doc))
        done({})
    case ["loop", "unset", fid]:
        (loops / f"{fid}.json").unlink(); done({})
    case ["loop", "start", fid, *rest]:
        print(f"run r-{fid} started: agentgraph loop status r-{fid}"); sys.exit(0)
    case ["loop", "pause" | "resume" | "cancel" | "answer", run, *rest]:
        print(f"{a[1]} {run}"); sys.exit(0)
    case ["blocks", "show", fid]:
        f = folder / ".blocks" / f"{fid}.json"
        if not f.exists():
            fail("no blocks are saved for flow " + fid)
        done(json.loads(f.read_text()))
    case ["blocks", "set", fid, "--file", src]:
        doc = json.loads(Path(src).read_text())
        if not doc.get("body"):
            fail("agentgraph blocks: " + fid + ": body: needs at least one block")
        (folder / ".blocks").mkdir(exist_ok=True)
        (folder / ".blocks" / f"{fid}.json").write_text(json.dumps(doc)); print(folder / ".blocks" / f"{fid}.json"); sys.exit(0)
    case ["blocks", "init", fid, "--force", *rest]:
        path = flow(fid)["path"]
        check = rest[rest.index("--check") + 1] if "--check" in rest else None
        doc = {"version": 1, "flow": fid, "repeat": {"attempts": 5, "until": "check" if check else "body"},
               "body": [{"kind": "agent", "id": "work", "agent": path[0], "task": "Work toward the goal: {goal}", "session": "reuse"}]}
        if check:
            doc["check"] = {"command": check}
        (folder / ".blocks").mkdir(exist_ok=True)
        (folder / ".blocks" / f"{fid}.json").write_text(json.dumps(doc)); print("saved"); sys.exit(0)
    case ["blocks", "unset", fid]:
        f = folder / ".blocks" / f"{fid}.json"
        if not f.exists():
            sys.exit(1)
        f.unlink(); sys.exit(0)
    case ["blocks", "start", fid, *rest]:
        print(f"20261202-120000-{len(fid):04x}"); sys.exit(0)
    case ["blocks", "list", *rest]:
        rows = json.loads(os.environ.get("FAKE_AG_RUNS", "[]"))
        print(json.dumps(rows)); sys.exit(0 if rows else 1)
    case ["blocks", "status", run, *rest]:
        done({"run": run, "flow": "coder-coder", "status": "running", "goal": "g", "steps": [{"n": 1, "attempt": 1, "path": "1", "kind": "agent", "agent": "coder", "outcome": None, "evidence": "x"}], "totals": {"cost": 0}})
    case ["blocks", "cancel", run, *rest]:
        print("requested"); sys.exit(0)
    case ["structure", "teams"]:
        done({"teams": st["teams"]})
    case ["team", "add", lead, *members]:
        st["teams"].append({"id": lead, "lead": lead, "members": members, "text": text}); done({})
    case ["team", "remove", tid]:
        st["teams"] = [t for t in st["teams"] if t["id"] != tid]; done({})
    case ["team", "text", tid]:
        for t in st["teams"]:
            if t["id"] == tid:
                t["text"] = text
        done({})
fail("fake agentgraph: no such command " + " ".join(a))
'''


@pytest.fixture
def tmp():
    """A temporary folder that is removed afterwards (pytest's own tmp_path keeps the last few runs)."""
    path = Path(tempfile.mkdtemp(prefix="agccbuild-"))
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


def node(i: str, agent: str, kind: str = "mine") -> dict:
    return {"id": i, "agent": agent, "x": 2, "y": 1, "model": "inherit", "kind": kind}


def edge(i: str, a: str, b: str, text: str = "") -> dict:
    return {"id": i, "from": a, "to": b, "text": text}


def loop(check: str = "", attempts: int = 3, cost: float = 2, session: str = "same", worker: str = "") -> dict:
    return {"check": check, "attempts": attempts, "maxCost": cost, "session": session, "goal": "", "worker": worker}


def graph() -> dict:
    """planner → coder → reviewer → planner (a review loop), coder ↻ (a work loop), reviewer → writer, a draft, a team."""
    return {
        "version": 1,
        "name": "Test",
        "nodes": [node("n1", "planner"), node("n2", "coder"), node("n3", "reviewer"), node("n4", "writer"), node("n5", "agent-1", "draft")],
        "edges": [edge("e1", "n1", "n2", "plan it"), edge("e2", "n2", "n3"), edge("e3", "n3", "n1"), edge("e4", "n2", "n2"), edge("e5", "n3", "n4", "notes")],
        "loops": {"e1+e2+e3": loop("true", 4, 1.5, "fresh"), "e4": loop("pytest -q")},
        "teams": [{"id": "t1", "name": "Core", "lead": "n1", "members": ["n2", "n3"], "text": "Plan, then build."}],
    }


# ---------------------------------------------------------------- the graph, as flows


def test_cycles_match_graph_ts():
    """The same keys, order and worker as hooks/graph.ts `cycles` gives for this graph (checked with node)."""
    nodes = [{"id": i} for i in ["n1", "n2", "n3", "n4"]]
    pairs = [("e1", "n1", "n2"), ("e2", "n2", "n3"), ("e3", "n3", "n1"), ("e4", "n2", "n2"), ("e5", "n3", "n2"), ("e6", "n3", "n4"), ("e7", "n4", "n1")]
    edges = [{"id": a, "from": b, "to": c} for a, b, c in pairs]
    got = [(c["key"], c["nodes"]) for c in ccbuild.cycles(nodes, edges, {"e2+e5": {"worker": "n3"}})]
    assert got == [
        ("e1+e2+e3", ["n1", "n2", "n3"]),
        ("e1+e2+e6+e7", ["n1", "n2", "n3", "n4"]),
        ("e2+e5", ["n3", "n2"]),
        ("e4", ["n2"]),
    ]


def test_chains_split_where_lines_branch_or_join():
    edges = [edge("e1", "a", "b"), edge("e2", "b", "c"), edge("e3", "c", "d"), edge("e4", "c", "e"), edge("e5", "x", "e")]
    assert [[e["id"] for e in run] for run in ccbuild.chains(edges)] == [["e1", "e2"], ["e3"], ["e4"], ["e5"]]


def test_plan_puts_loops_first_and_leaves_drafts_out():
    p = ccbuild.plan(graph())
    assert [f["path"] for f in p["flows"]] == [["planner", "coder", "reviewer", "planner"], ["coder", "coder"], ["reviewer", "writer"]]
    assert p["flows"][0]["key"] == "e1+e2+e3" and p["flows"][0]["text"] == "planner → coder: plan it"
    assert p["flows"][1]["key"] == "e4" and p["flows"][1]["loop"]["check"] == "pytest -q"
    assert p["flows"][2] == {"path": ["reviewer", "writer"], "text": "notes"}
    assert p["teams"] == [{"lead": "planner", "members": ["coder", "reviewer"], "text": "Plan, then build."}]
    assert p["skipped"] == ["agent-1"]


def test_plan_names_the_worker_a_loop_names():
    g = graph()
    g["loops"]["e1+e2+e3"]["worker"] = "n2"
    assert ccbuild.plan(g)["flows"][0]["path"] == ["coder", "reviewer", "planner", "coder"]


def test_an_edge_to_a_draft_is_left_out():
    g = graph()
    g["edges"].append(edge("e9", "n4", "n5"))
    assert ["writer", "agent-1"] not in [f["path"] for f in ccbuild.plan(g)["flows"]]


def hub_graph() -> dict:
    """planner → coder → hub (coder reports back), writer → hub alone, and the hub itself."""
    return {
        "version": 1,
        "name": "Hub",
        "nodes": [node("n1", "planner"), node("n2", "coder"), node("n3", "writer"), {**node("hub", "claude-code"), "kind": "hub"}],
        "edges": [edge("e1", "n1", "n2", "build it"), edge("e2", "n2", "hub", "report back"), edge("e3", "n3", "hub")],
        "loops": {},
        "teams": [],
    }


def test_a_path_that_ends_at_the_hub_loses_that_step_and_agent_to_hub_alone_is_no_flow():
    p = ccbuild.plan(hub_graph())
    assert p["flows"] == [{"path": ["planner", "coder"], "text": "planner → coder: build it\ncoder → Claude Code: report back"}]
    assert all("hub" not in f["path"] and "claude-code" not in f["path"] for f in p["flows"])
    assert p["skipped"] == []


def test_the_hub_never_reaches_the_structure_folder(fake):
    got = ccbuild.sync({**fake["req"], "graph": hub_graph()})
    assert got["ok"] is True and got["flows"] == {}
    adds = [c["args"] for c in fake["calls"]() if c["args"][:3] == ["structure", "flow", "add"]]
    assert adds == [["structure", "flow", "add", "planner", "coder"]]
    assert sorted(p.name for p in (fake["folder"] / "60-yours").iterdir()) == ["coder.md", "planner.md"]
    only_hub = {**hub_graph(), "edges": [edge("e3", "n3", "hub")]}
    ccbuild.sync({**fake["req"], "graph": only_hub})
    assert fake["state"]()["flows"] == []


# ---------------------------------------------------------------- sync, against a fake agentgraph


@pytest.fixture
def fake(tmp, monkeypatch):
    root = tmp / "plugin"
    (root / "bin").mkdir(parents=True)
    (root / "bin" / "agentgraph").write_text(FAKE)
    (root / "bin" / "agentgraph").chmod(0o755)
    config = tmp / "config"
    (config / "agents").mkdir(parents=True)
    for name in ["planner", "coder", "reviewer", "writer"]:
        (config / "agents" / f"{name}.md").write_text(f'---\nname: {name}\ndescription: "The {name}."\n---\nWork.\n')
    (tmp / "proj").mkdir()
    log = tmp / "calls.jsonl"
    monkeypatch.setattr(ccbuild, "CONFIG", config)
    monkeypatch.setenv("FAKE_AG_LOG", str(log))
    monkeypatch.delenv("AGENTGRAPH_HOST", raising=False)
    folder = config / "agentgraph-panel" / "graphs" / "test" / "structure"
    base = {"plugin": str(root), "structure": str(folder), "cwd": str(tmp / "proj")}

    def calls() -> list[dict]:
        lines = log.read_text().splitlines() if log.exists() else []
        log.write_text("")
        return [json.loads(x) for x in lines]

    return {"req": base, "folder": folder, "calls": calls, "state": lambda: json.loads((folder.parent / "fake-state.json").read_text())}


def test_an_empty_graph_writes_nothing(fake):
    assert ccbuild.sync({**fake["req"], "graph": {"nodes": [], "edges": []}}) == {"ok": True, "flows": {}, "skipped": [], "notes": []}
    assert list(fake["folder"].iterdir()) == [] and fake["calls"]() == []


def team_graph() -> dict:
    """The team as the panel draws it: agents in groups round the hub, no lines; and one agent of yours with no group."""

    def seat(i: str, agent: str, group: str, **more) -> dict:
        return {**node(i, agent, "preset"), "group": group, **more}

    return {
        "version": 1,
        "name": "Team",
        "nodes": [
            {**node("hub", "claude-code"), "kind": "hub"},
            seat("t1", "explorer", "understand", when="Codebase search"),
            seat("t2", "implementer", "build", pool=3, up="oracle", when="Coding work"),
            seat("t3", "oracle", "decide", pool=2, up="council", when="Hard questions"),
            seat("t4", "verifier", "verify"),
            node("n9", "writer"),
        ],
        "edges": [],
        "loops": {},
        "teams": [],
    }


def files(folder: Path) -> list[str]:
    return sorted(str(p.relative_to(folder)) for p in folder.rglob("*.md"))


def test_the_team_is_written_as_agentgraphs_own_structure_is(fake):
    got = ccbuild.sync({**fake["req"], "graph": team_graph()})
    assert got["ok"] is True and got["flows"] == {}
    folder = fake["folder"]
    # a numbered folder for each group; writer has no place in the team and no flow, so no file
    assert files(folder) == ["20-decide/oracle.md", "30-build/implementer.md", "40-verify/verifier.md", "50-understand/explorer.md"]
    text = (folder / "30-build" / "implementer.md").read_text()
    head, _, about = text.partition("\n\n")
    assert head == "pool: 3\nescalates_to: oracle\nuse_when: Coding work"
    # the description is the one of the panel's own agent file (agents/implementer.md), read here from its front matter
    own = (BIN.parent / "agents" / "implementer.md").read_text().split("\n---\n")[0]
    line = next(x for x in own.splitlines() if x.startswith("description:"))
    wanted = re.sub(r"\s+", " ", line.partition(":")[2].strip().strip('"')).strip()[:320]
    assert len(wanted) > 100 and about.strip() == wanted != "The agent implementer."
    # council is not on the graph, so the oracle names nobody to hand up to
    assert (folder / "20-decide" / "oracle.md").read_text().startswith("pool: 2\nuse_when: Hard questions\n\n")
    # no settings: the description alone
    assert ":" not in (folder / "40-verify" / "verifier.md").read_text().splitlines()[0][:14]
    assert all(c["panel"] == "1" and c["host"] == "claude" for c in fake["calls"]())


def test_an_agent_that_changes_group_moves_and_one_that_leaves_the_team_goes_to_yours(fake):
    g = team_graph()
    ccbuild.sync({**fake["req"], "graph": g})
    folder = fake["folder"]
    g["nodes"][1]["group"] = "scout"  # a group agentgraph has no number for
    g["nodes"][2]["pool"] = 5
    ccbuild.sync({**fake["req"], "graph": g})
    assert files(folder) == ["20-decide/oracle.md", "30-build/implementer.md", "40-verify/verifier.md", "70-scout/explorer.md"]
    assert not (folder / "50-understand").exists()
    assert (folder / "30-build" / "implementer.md").read_text().startswith("pool: 5\n")
    for key in ("group", "pool", "up", "when"):
        g["nodes"][2].pop(key, None)
    ccbuild.sync({**fake["req"], "graph": g})
    assert files(folder) == ["20-decide/oracle.md", "40-verify/verifier.md", "60-yours/implementer.md", "70-scout/explorer.md"]
    assert "pool" not in (folder / "60-yours" / "implementer.md").read_text()


def test_without_the_agentgraph_plugin_the_team_is_still_written(fake, monkeypatch):
    monkeypatch.setattr(ccbuild, "plugin_root", lambda req: None)
    req = {k: v for k, v in fake["req"].items() if k != "plugin"}
    got = ccbuild.sync({**req, "graph": team_graph()})
    assert got == {"ok": True, "flows": {}, "skipped": [], "notes": [], "plugin": False}
    assert "50-understand/explorer.md" in files(fake["folder"]) and fake["calls"]() == []


def test_sync_writes_the_graph_then_only_reads(fake):
    got = ccbuild.sync({**fake["req"], "graph": graph()})
    assert got == {"ok": True, "flows": {"e1+e2+e3": "planner-coder-reviewer-planner", "e4": "coder-coder"}, "skipped": ["agent-1"], "notes": []}
    calls = fake["calls"]()
    assert {c["host"] for c in calls} == {"claude"}
    st = fake["state"]()
    assert {f["id"]: f["text"] for f in st["flows"]} == {"planner-coder-reviewer-planner": "planner → coder: plan it", "coder-coder": "", "reviewer-writer": "notes"}
    assert st["teams"] == [{"id": "planner", "lead": "planner", "members": ["coder", "reviewer"], "text": "Plan, then build."}]
    review = json.loads((fake["folder"] / ".loops" / "planner-coder-reviewer-planner.json").read_text())
    assert review["check"]["command"] == "true" and review["limits"] == {"attempts": 4, "cost": 1.5} and review["session"] == "fresh"
    work = json.loads((fake["folder"] / ".loops" / "coder-coder.json").read_text())
    assert work["check"]["command"] == "pytest -q" and work["session"] == "reuse"
    assert sorted(p.name for p in (fake["folder"] / "60-yours").iterdir()) == ["coder.md", "planner.md", "reviewer.md", "writer.md"]
    assert (fake["folder"] / "60-yours" / "coder.md").read_text() == "The coder.\n"

    again = ccbuild.sync({**fake["req"], "graph": graph()})
    assert again["flows"] == got["flows"]
    assert [c["args"] for c in fake["calls"]()] == [["structure", "flows"], ["structure", "teams"]]


def test_sync_follows_edits(fake):
    ccbuild.sync({**fake["req"], "graph": graph()})
    fake["calls"]()
    g = graph()
    g["edges"] = [e for e in g["edges"] if e["id"] != "e5"]
    g["edges"][0]["text"] = "plan it well"
    g["loops"]["e1+e2+e3"]["check"] = ""
    g["teams"][0]["members"] = ["n2"]
    ccbuild.sync({**fake["req"], "graph": g})
    args = [c["args"] for c in fake["calls"]()]
    assert ["structure", "flow", "remove", "reviewer-writer"] in args
    assert ["structure", "flow", "text", "planner-coder-reviewer-planner"] in args
    assert args.index(["loop", "unset", "planner-coder-reviewer-planner"]) < next(i for i, a in enumerate(args) if a[:3] == ["loop", "set", "planner-coder-reviewer-planner"])
    assert ["team", "remove", "planner"] in args and ["team", "add", "planner", "coder"] in args
    st = fake["state"]()
    assert [f["id"] for f in st["flows"]] == ["planner-coder-reviewer-planner", "coder-coder"]
    assert json.loads((fake["folder"] / ".loops" / "planner-coder-reviewer-planner.json").read_text())["check"]["command"] == ""

    ccbuild.sync({**fake["req"], "graph": {"nodes": graph()["nodes"], "edges": []}})
    st = fake["state"]()
    assert st == {"flows": [], "teams": []} and list((fake["folder"] / ".loops").iterdir()) == []


def test_loop_start_runs_on_claude_and_needs_a_goal(fake):
    ccbuild.sync({**fake["req"], "graph": graph()})
    fake["calls"]()
    with pytest.raises(ccbuild.Refused):
        ccbuild.loop_start({**fake["req"], "flow": "coder-coder", "goal": "  "})
    got = ccbuild.loop_start({**fake["req"], "flow": "coder-coder", "goal": "Make the tests pass."})
    assert got["run"]["id"] == "r-coder-coder" and got["run"]["status"] == "queued"
    [call] = fake["calls"]()
    assert call["host"] == "claude" and call["goal"] == "Make the tests pass."
    assert call["args"][:3] == ["loop", "start", "coder-coder"] and call["args"][call["args"].index("--host") + 1] == "claude"


def test_agent_remove_and_restore(fake):
    got = ccbuild.agent_remove({"name": "writer"})
    assert not (ccbuild.CONFIG / "agents" / "writer.md").exists()
    assert ccbuild.agent_restore({"record": got["record"]}) == {"ok": True, "name": "writer"}
    assert (ccbuild.CONFIG / "agents" / "writer.md").read_text().startswith("---\nname: writer")
    with pytest.raises(ccbuild.Refused):
        ccbuild.agent_restore({"record": got["record"]})


def test_a_folder_that_is_not_a_structure_folder_is_refused(fake):
    for bad in ["relative/structure", "/tmp/x/notstructure", "/tmp/../structure"]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.structure({"structure": bad})


def test_a_structure_folder_must_be_a_graph_of_this_panels_graphs_folder(fake):
    graphs = ccbuild.CONFIG / "agentgraph-panel" / "graphs"
    good = graphs / "my-team-2" / "structure"
    assert ccbuild.structure({"structure": str(good)}) == good and good.is_dir()
    other = ccbuild.CONFIG.parent / "elsewhere" / "structure"
    for bad in [other, graphs / "structure", graphs / "a" / "b" / "structure", graphs / ".hidden" / "structure", graphs / "has space" / "structure"]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.structure({"structure": str(bad)})
        assert not bad.exists()


def test_a_link_that_leads_out_of_the_graphs_folder_is_refused_and_nothing_is_made_there(fake, tmp):
    graphs = ccbuild.CONFIG / "agentgraph-panel" / "graphs"
    graphs.mkdir(parents=True)
    outside = tmp / "outside"
    outside.mkdir()
    try:
        (graphs / "linked").symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("this machine cannot make links")
    with pytest.raises(ccbuild.Refused):
        ccbuild.structure({"structure": str(graphs / "linked" / "structure")})
    assert list(outside.iterdir()) == []
    (graphs / "own").mkdir()
    (graphs / "own" / "structure").symlink_to(outside, target_is_directory=True)
    with pytest.raises(ccbuild.Refused):
        ccbuild.sync({**fake["req"], "structure": str(graphs / "own" / "structure"), "graph": {"nodes": [], "edges": []}})
    assert list(outside.iterdir()) == []


def test_a_plugin_whose_command_is_not_inside_it_is_not_run(fake, tmp, monkeypatch):
    elsewhere = tmp / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "tool").write_text(FAKE)
    (elsewhere / "tool").chmod(0o755)
    root = tmp / "linked-plugin"
    (root / "bin").mkdir(parents=True)
    try:
        (root / "bin" / "agentgraph").symlink_to(elsewhere / "tool")
    except OSError:
        pytest.skip("this machine cannot make links")
    assert ccbuild.plugin_root({"plugin": str(root)}) is None
    # Not absolute, or with `..` in it, or with no command at all: the same.
    assert ccbuild.plugin_root({"plugin": "relative/plugin"}) is None
    assert ccbuild.plugin_root({"plugin": str(tmp / "plugin" / ".." / "plugin")}) is None
    assert ccbuild.plugin_root({"plugin": str(elsewhere)}) is None
    with pytest.raises(ccbuild.Refused):
        ccbuild.loop_status({**fake["req"], "plugin": str(root), "run": "r1"})
    assert fake["calls"]() == []
    # The real one, a plain folder with its own command, is run.
    assert ccbuild.plugin_root({"plugin": str(tmp / "plugin")}) == tmp / "plugin"


def test_an_agent_file_is_not_written_through_a_link_that_leaves_the_structure_folder(fake, tmp):
    outside = tmp / "outside"
    outside.mkdir()
    folder = ccbuild.structure(fake["req"])
    try:
        (folder / "60-yours").symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("this machine cannot make links")
    ccbuild.ensure_placed(fake["req"], folder, ["planner"], None)
    assert list(outside.iterdir()) == []


def test_a_group_folder_that_is_a_link_to_outside_files_never_has_them_moved_in(fake, tmp):
    outside = tmp / "outside"
    outside.mkdir()
    keep = "outside planner, not the panel's\n"
    (outside / "planner.md").write_text(keep)
    folder = ccbuild.structure(fake["req"])
    try:
        (folder / "30-build").symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("this machine cannot make links")
    assert ccbuild.placed(folder) == {}
    graph = {"nodes": [{"id": "n1", "agent": "planner", "kind": "mine", "group": "verify"}], "edges": []}
    ccbuild.ensure_placed(fake["req"], folder, ["planner"], graph)
    assert (outside / "planner.md").read_text() == keep
    assert (folder / "40-verify" / "planner.md").is_file()
    # A file that is itself a link out of its own group is not moved or replaced through either.
    (folder / "40-verify" / "coder.md").symlink_to(outside / "planner.md")
    assert "coder" not in ccbuild.placed(folder)
    ccbuild.ensure_placed(fake["req"], folder, ["coder"], None)
    assert (outside / "planner.md").read_text() == keep


def test_on_windows_the_cmd_command_is_run_when_it_lies_inside_the_plugin(tmp):
    root = tmp / "plug"
    (root / "bin").mkdir(parents=True)
    (root / "bin" / "agentgraph").write_text("#!/usr/bin/env python3\n")
    assert ccbuild.command_of(root, windows=True) == root / "bin" / "agentgraph"
    (root / "bin" / "agentgraph.cmd").write_text("@echo off\n")
    assert ccbuild.command_of(root, windows=True) == root / "bin" / "agentgraph.cmd"
    assert ccbuild.command_of(root, windows=False) == root / "bin" / "agentgraph"
    outside = tmp / "elsewhere.cmd"
    outside.write_text("@echo off\n")
    (root / "bin" / "agentgraph.cmd").unlink()
    try:
        (root / "bin" / "agentgraph.cmd").symlink_to(outside)
    except OSError:
        return
    assert ccbuild.command_of(root, windows=True) == root / "bin" / "agentgraph"


def test_removing_and_restoring_an_agent_never_leaves_the_config_agents_folder_and_its_removed_folder(fake, tmp):
    for bad in ["../x", "a/b", "", "Up", "x" * 80]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.agent_remove({"name": bad})
    for bad in ["../1-x", "1-x/../..", "x", "1-X"]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.agent_restore({"record": bad})
    for bad in ["../x", "a/b", "r 1", ""]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.loop_status({**fake["req"], "run": bad})
        with pytest.raises(ccbuild.Refused):
            ccbuild.blocks_read({**fake["req"], "flow": bad})


# ---------------------------------------------------------------- sync, against the real agentgraph


@pytest.mark.skipif(not REAL, reason="the agentgraph plugin is not installed")
def test_sync_against_the_real_agentgraph(tmp):
    """The real command, with HOME, the config folder and agentgraph's personal folder all in a temporary folder."""
    home = tmp / "home"
    config = home / ".claude"
    (config / "agents").mkdir(parents=True)
    for name in ["planner", "coder", "reviewer", "writer"]:
        (config / "agents" / f"{name}.md").write_text(f'---\nname: {name}\ndescription: "The {name}."\n---\nWork.\n')
    (tmp / "proj").mkdir()
    folder = config / "agentgraph-panel" / "graphs" / "test" / "structure"
    env = {"PATH": os.environ.get("PATH", ""), "HOME": str(home), "CLAUDE_CONFIG_DIR": str(config), "AGENTGRAPH_PERSONAL": str(home / "personal")}
    base = {"plugin": str(REAL[-1].parent.parent), "structure": str(folder), "cwd": str(tmp / "proj"), "config": str(config)}

    def ask(req: dict) -> dict:
        done = subprocess.run([sys.executable, str(BIN / "ccbuild.py")], input=json.dumps({**base, **req}), capture_output=True, text=True, env=env, cwd=tmp, timeout=120)
        return json.loads(done.stdout)

    def flows() -> dict:
        done = subprocess.run([str(REAL[-1]), "structure", "flows", "--json", "--structure", str(folder)], capture_output=True, text=True, env=env, timeout=60)
        return {f["id"]: f["path"] for f in json.loads(done.stdout)["flows"]}

    got = ask({"op": "sync", "graph": graph()})
    assert got == {"ok": True, "flows": {"e1+e2+e3": "planner-coder-reviewer-planner", "e4": "coder-coder"}, "skipped": ["agent-1"], "notes": []}
    assert flows() == {"planner-coder-reviewer-planner": ["planner", "coder", "reviewer", "planner"], "coder-coder": ["coder", "coder"], "reviewer-writer": ["reviewer", "writer"]}
    saved = json.loads((folder / ".loops" / "planner-coder-reviewer-planner.json").read_text())
    assert saved["check"]["command"] == "true" and saved["limits"]["attempts"] == 4 and saved["session"] == "fresh"
    assert ask({"op": "sync", "graph": graph()})["flows"] == got["flows"]
    assert ask({"op": "loop-status", "run": "no-such-run"})["ok"] is False
    assert ask({"op": "sync", "graph": {"nodes": [], "edges": []}})["ok"] is True
    assert flows() == {}
    assert list((tmp / "proj").iterdir()) == []


# ---------------------------------------------------------------- every loop setting, as `loop set` takes it


def full_loop(**more) -> dict:
    return {"check": "pytest -q", "attempts": 7, "maxCost": 3.5, "session": "fresh", "goal": "Make it pass.", "worker": "",
            "attemptSeconds": 600, "seconds": 3600, "files": ["out/report.md", "notes.txt"], "approval": True, "allowAsks": True, **more}


def test_loop_args_carry_every_field():
    args, goal = ccbuild.loop_args("a-b-a", ["a", "b", "a"], full_loop())
    assert args == ["loop", "set", "a-b-a", "--attempts", "7", "--cost", "3.5", "--session", "fresh", "--check=pytest -q",
                    "--attempt-seconds", "600", "--seconds", "3600", "--allow-asks",
                    "--artifact=out/report.md", "--artifact=notes.txt", "--approval", "before_pass"]
    assert goal == "Make it pass."


def test_loop_args_take_settings_away_and_leave_a_self_loop_without_files_or_approval():
    args, goal = ccbuild.loop_args("a-b-a", ["a", "b", "a"], loop())
    assert args == ["loop", "set", "a-b-a", "--attempts", "3", "--cost", "2", "--session", "reuse", "--no-allow-asks", "--no-artifacts", "--approval", "none"]
    assert goal == ""
    own, _ = ccbuild.loop_args("a-a", ["a", "a"], full_loop())
    assert not any(x.startswith(("--artifact", "--approval", "--no-artifacts")) for x in own)
    assert "--allow-asks" in own and "--attempt-seconds" in own


def test_loop_settings_are_clamped_and_files_cleaned():
    s = ccbuild.loop_settings("a-b-a", ["a", "b", "a"], full_loop(attempts=99, maxCost=0, attemptSeconds=10**6, seconds=-5,
                                                                   files=["ok.md", "../up.md", "/abs.md", "ok.md", "a/./b", "~/x"], goal="x" * 5000))
    assert s["limits"] == {"attempts": 50, "cost": 0.01, "attempt_seconds": 86400}
    assert s["artifacts"] == ["ok.md"] and len(s["goal"]) == 4000
    assert s["check"] == {"command": "pytest -q", "timeout": 300, "inconclusive_codes": [75]}


def loop_graph(cfg: dict) -> dict:
    return {"version": 1, "name": "L", "nodes": [node("n1", "coder"), node("n2", "reviewer")],
            "edges": [edge("e1", "n1", "n2"), edge("e2", "n2", "n1")], "loops": {"e1+e2": cfg}, "teams": [], "paths": []}


def test_sync_saves_every_loop_field_and_unsets_to_take_a_limit_away(fake):
    ccbuild.sync({**fake["req"], "graph": loop_graph(full_loop())})
    sets = [c for c in fake["calls"]() if c["args"][:2] == ["loop", "set"]]
    assert len(sets) == 1 and sets[0]["goal"] == "Make it pass."
    saved = json.loads((fake["folder"] / ".loops" / "coder-reviewer-coder.json").read_text())
    assert saved["limits"] == {"attempts": 7, "cost": 3.5, "attempt_seconds": 600.0, "seconds": 3600.0}
    assert saved["artifacts"] == ["out/report.md", "notes.txt"] and saved["approval"] == "before_pass" and saved["allow_asks"] is True
    assert saved["goal"] == "Make it pass." and saved["session"] == "fresh" and saved["check"]["command"] == "pytest -q"

    ccbuild.sync({**fake["req"], "graph": loop_graph(full_loop())})
    assert [c["args"][:2] for c in fake["calls"]()] == [["structure", "flows"], ["structure", "teams"]]

    ccbuild.sync({**fake["req"], "graph": loop_graph(full_loop(attemptSeconds=0, files=[], approval=False, allowAsks=False, goal=""))})
    args = [c["args"] for c in fake["calls"]()]
    unset = args.index(["loop", "unset", "coder-reviewer-coder"])
    assert unset < next(i for i, x in enumerate(args) if x[:2] == ["loop", "set"])
    saved = json.loads((fake["folder"] / ".loops" / "coder-reviewer-coder.json").read_text())
    assert saved["limits"] == {"attempts": 7, "cost": 3.5, "seconds": 3600.0}
    assert "artifacts" not in saved and "approval" not in saved and saved["allow_asks"] is False and "goal" not in saved


# ---------------------------------------------------------------- drawn paths, as named flows and /commands


def path(i: str, nodes: list[str], name: str = "", text: str = "", command: str = "") -> dict:
    return {"id": i, "name": name, "text": text, "nodes": nodes, "command": command}


def path_graph(*paths: dict) -> dict:
    """planner → coder → reviewer → writer, coder → hub, writer → planner: a review loop, and paths drawn on it."""
    return {
        "version": 1,
        "name": "Paths",
        "nodes": [node("n1", "planner"), node("n2", "coder"), node("n3", "reviewer"), node("n4", "writer"), {**node("hub", "claude-code"), "kind": "hub"}],
        "edges": [edge("e1", "n1", "n2", "plan"), edge("e2", "n2", "n3"), edge("e3", "n3", "n4"), edge("e4", "n2", "hub"), edge("e5", "n3", "n2", "fix it")],
        "loops": {},
        "teams": [],
        "paths": list(paths),
    }


def test_a_drawn_path_is_a_flow_with_its_name_and_text_and_the_rest_are_chains():
    p = ccbuild.plan(path_graph(path("p1", ["n1", "n2", "hub"], "Build it", "Plan, then build, then report.", "build-it"),
                                path("p2", ["n2", "n3", "n2"], "Review loop", "Review until it is right.")))
    flows = p["flows"]
    assert flows[0] == {"path": ["coder", "reviewer", "coder"], "text": "Review until it is right.", "key": "e2+e5", "loop": {}, "name": "review-loop", "pids": ["p2"]}
    assert flows[1] == {"path": ["planner", "coder"], "text": "Plan, then build, then report.", "drawn": True, "name": "build-it", "command": True, "pids": ["p1"]}
    assert flows[2] == {"path": ["reviewer", "writer"], "text": ""}
    assert len(flows) == 3 and p["notes"] == []


def test_paths_that_cannot_be_kept_say_why():
    g = path_graph(path("p1", ["n1", "n2"], "One", command="same"), path("p2", ["n2", "n3"], "Two", command="same"), path("p3", ["n1", "n3"], "Gap"))
    p = ccbuild.plan(g)
    named = {tuple(f["path"]): (f.get("name"), f.get("command")) for f in p["flows"]}
    assert named[("planner", "coder")] == ("same", True)
    assert named[("coder", "reviewer")] == ("two", None)
    assert any("Two" in n and "/same" in n for n in p["notes"])
    g = path_graph(path("p1", ["n1", "n2"]))
    g["nodes"][1]["kind"] = "draft"
    assert any("not saved" in n for n in ccbuild.plan(g)["notes"])


def test_a_path_command_is_written_moved_and_removed_in_claudes_folder(fake):
    commands = ccbuild.CONFIG / "commands"
    g = path_graph(path("p1", ["n1", "n2", "hub"], "Build it", "Plan, then build.", "build-it"))
    got = ccbuild.sync({**fake["req"], "graph": g})
    assert got["ok"] is True and got["notes"] == []
    calls = fake["calls"]()
    flow_calls = [c for c in calls if c["args"][:2] == ["structure", "flow"]]
    assert flow_calls and all(c["commands"] == str(commands) for c in flow_calls)
    add = next(c for c in flow_calls if c["args"][:5] == ["structure", "flow", "add", "planner", "coder"])
    assert add["args"][5:] == ["--name", "build-it", "--command"] and add["text"] == "Plan, then build."
    assert (commands / "build-it.md").read_text().startswith("---\n# agentgraph: flow command")
    assert not (fake["folder"].parents[4] / ".config").exists() and not (fake["folder"].parents[4] / "home").exists()

    g["paths"][0]["command"] = "ship-it"
    ccbuild.sync({**fake["req"], "graph": g})
    assert ["structure", "flow", "name", "planner-coder", "ship-it"] in [c["args"] for c in fake["calls"]()]
    assert sorted(p.name for p in commands.iterdir()) == ["ship-it.md"]

    g["paths"][0]["command"] = ""
    ccbuild.sync({**fake["req"], "graph": g})
    args = [c["args"] for c in fake["calls"]()]
    assert args.index(["structure", "flow", "command", "planner-coder", "--off"]) < args.index(["structure", "flow", "name", "planner-coder", "build-it"])
    assert list(commands.iterdir()) == []

    g["paths"][0]["command"] = "build-it"
    ccbuild.sync({**fake["req"], "graph": g})
    assert (commands / "build-it.md").is_file()
    g["paths"] = []
    g["edges"] = [e for e in g["edges"] if e["id"] != "e1"]
    ccbuild.sync({**fake["req"], "graph": g})
    assert ["structure", "flow", "remove", "planner-coder"] in [c["args"] for c in fake["calls"]()]
    assert list(commands.iterdir()) == []


def test_a_command_agentgraph_refuses_keeps_the_path_with_its_name(fake):
    got = ccbuild.sync({**fake["req"], "graph": path_graph(path("p1", ["n1", "n2"], "Review", command="review"))})
    assert got["ok"] is True and any("/review" in n for n in got["notes"])
    [f] = [f for f in fake["state"]()["flows"] if f["path"] == ["planner", "coder"]]
    assert f["name"] == "review" and f["command"] is None
    assert not (ccbuild.CONFIG / "commands" / "review.md").exists()


# ---------------------------------------------------------------- runs: a trial, pause, resume, send back, status


def test_try_without_saving_sends_the_settings_once(fake):
    ccbuild.sync({**fake["req"], "graph": loop_graph(loop("true"))})
    fake["calls"]()
    saved = (fake["folder"] / ".loops" / "coder-reviewer-coder.json").read_text()
    got = ccbuild.loop_start({**fake["req"], "flow": "coder-reviewer-coder", "goal": "Try it.", "trial": full_loop()})
    assert got["run"]["trial"] is True
    start = [c for c in fake["calls"]() if c["args"][:2] == ["loop", "start"]][0]
    assert start["settings"]["limits"] == {"attempts": 7, "cost": 3.5, "attempt_seconds": 600, "seconds": 3600}
    assert start["settings"]["artifacts"] == ["out/report.md", "notes.txt"] and start["settings"]["approval"] == "before_pass"
    assert "goal" not in start["settings"] and start["goal"] == "Try it."
    assert (fake["folder"] / ".loops" / "coder-reviewer-coder.json").read_text() == saved


def test_pause_resume_and_send_back(fake):
    ccbuild.loop_pause({**fake["req"], "run": "r1"})
    ccbuild.loop_resume({**fake["req"], "run": "r1"})
    ccbuild.loop_resume({**fake["req"], "run": "r1", "choice": "redo"})
    ccbuild.loop_resume({**fake["req"], "run": "r1", "choice": "accept"})
    ccbuild.loop_answer({**fake["req"], "run": "r1", "answer": "reject", "note": "Add the missing test."})
    proj = fake["req"]["cwd"]
    assert [c["args"] for c in fake["calls"]()] == [
        ["loop", "pause", "r1", "--project", proj],
        ["loop", "resume", "r1", "--project", proj],
        ["loop", "resume", "r1", "--redo", "--project", proj],
        ["loop", "resume", "r1", "--accept", "--project", proj],
        ["loop", "answer", "r1", "reject", "--project", proj, "--note", "Add the missing test."],
    ]
    with pytest.raises(ccbuild.Refused):
        ccbuild.loop_resume({**fake["req"], "run": "r1", "choice": "skip"})


def test_a_run_summary_says_who_asks_and_what_each_agent_spent():
    state = {"run": "r1", "status": "waiting", "created": 1000.0, "limits": {"attempts": 5},
             "totals": {"cost": 0.42, "seconds": 30, "attempts": 2},
             "attempts": [{"n": 1, "steps": [{"step": "work", "kind": "agent", "role": "work", "agent": "coder", "cost": 0.1},
                                             {"step": "judge:reviewer", "kind": "agent", "role": "judge", "agent": "reviewer", "cost": 0.05}]},
                          {"n": 2, "steps": [{"step": "work", "kind": "agent", "role": "work", "agent": "coder", "cost": 0.2},
                                             {"step": "judge:reviewer", "kind": "agent", "role": "judge", "agent": "reviewer", "cost": 0.07}]}],
             "waiting": {"step": "judge:reviewer", "outcome": "pass", "since": 1100.0, "question": "judge:reviewer ended with pass: approve?"},
             "answers": [{"attempt": 1, "step": "judge:reviewer", "answer": "reject", "note": "more"}]}
    s = ccbuild.summary(state, now=1120.0)
    assert (s["status"], s["attempt"], s["limit"], s["cost"], s["seconds"]) == ("waiting", 2, 5, 0.42, 120.0)
    assert s["costs"] == {"coder": 0.3, "reviewer": 0.12} and s["asking"] == "reviewer" and s["question"].startswith("judge:reviewer")
    assert s["phase"] == "review" and s["sentBack"] is False and s["needsChoice"] is False
    back = ccbuild.summary({**state, "status": "running", "waiting": None, "attempts": state["attempts"] + [{"n": 3, "steps": [{"step": "work", "role": "work", "agent": "coder"}]}]}, now=1120.0)
    assert back["phase"] == "work" and back["sentBack"] is True and back["asking"] == ""
    paused = ccbuild.summary({"run": "r2", "status": "paused", "reason": "resume with --redo or --accept", "totals": {"seconds": 12}})
    assert paused["needsChoice"] is True and paused["seconds"] == 12 and paused["limit"] == 0 and paused["cost"] == -1


def test_a_running_run_says_what_its_agent_is_doing_from_its_turns_transcript(tmp_path):
    sid = "0b6c2a4e-1f3d-4c5b-9a8e-7d6f5e4c3b2a"
    folder = tmp_path / "projects" / "-work-here"
    folder.mkdir(parents=True)

    def use(i, name, given, side=False):
        return {"type": "assistant", "isSidechain": side, "message": {"role": "assistant", "content": [{"type": "tool_use", "id": f"t{i}", "name": name, "input": given}]}}

    def done(i, error=False):
        return {"type": "user", "isSidechain": False, "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": f"t{i}", "is_error": error, "content": "x"}]}}

    rows = [use(1, "Read", {"file_path": "/w/src/graph.ts"}), done(1), use(2, "Bash", {"command": "npm test", "timeout": 5}), done(2, True),
            use(3, "Grep", {"pattern": "todo"}, side=True), use(4, "Write", {"file_path": "/w/a.ts", "content": "y" * 5000})]
    (folder / f"{sid}.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n{\"type\": \"assi")
    state = {"run": "r1", "status": "running", "cursor": {"attempt": 1, "step": "work", "phase": "started", "session": sid},
             "attempts": [{"n": 1, "steps": [{"step": "work", "kind": "agent", "role": "work", "agent": "coder", "session": sid}]}]}
    now = ccbuild.doing(state, tmp_path)
    assert now == {"agent": "coder", "calls": [
        {"tool": "Read", "input": {"file_path": "/w/src/graph.ts"}, "status": "completed"},
        {"tool": "Bash", "input": {"command": "npm test"}, "status": "error"},
        {"tool": "Write", "input": {"file_path": "/w/a.ts"}, "status": "running"}]}
    # Only the newest calls, from the end of a long transcript: here the last row and the line being written.
    lines = (folder / f"{sid}.jsonl").read_bytes().split(b"\n")
    assert [c["tool"] for c in ccbuild.calls_of(ccbuild.tail_rows(folder / f"{sid}.jsonl", len(lines[-2]) + len(lines[-1]) + 2))] == ["Write"]
    # Between turns, on the check, when not running, or with a session that is not one: nothing.
    assert ccbuild.doing({**state, "cursor": {**state["cursor"], "phase": "done"}}, tmp_path) is None
    assert ccbuild.doing({**state, "status": "waiting"}, tmp_path) is None
    assert ccbuild.doing({**state, "cursor": {**state["cursor"], "step": "check"}}, tmp_path) is None
    assert ccbuild.doing({**state, "cursor": {**state["cursor"], "session": "../x"}}, tmp_path) is None
    # A turn whose transcript is not written yet is its agent with no calls.
    other = "1b6c2a4e-1f3d-4c5b-9a8e-7d6f5e4c3b2a"
    fresh = {**state, "cursor": {**state["cursor"], "session": other}, "attempts": [{"n": 1, "steps": [{"step": "work", "agent": "coder", "session": other}]}]}
    assert ccbuild.doing(fresh, tmp_path) == {"agent": "coder", "calls": []}


# ---------------------------------------------------------------- paths and loops, against the real agentgraph


@pytest.mark.skipif(not REAL, reason="the agentgraph plugin is not installed")
def test_paths_commands_and_loop_fields_against_the_real_agentgraph(tmp):
    home = tmp / "home"
    config = home / ".claude"
    (config / "agents").mkdir(parents=True)
    for name in ["planner", "coder", "reviewer", "writer"]:
        (config / "agents" / f"{name}.md").write_text(f'---\nname: {name}\ndescription: "The {name}."\n---\nWork.\n')
    (tmp / "proj").mkdir()
    folder = config / "agentgraph-panel" / "graphs" / "test" / "structure"
    env = {"PATH": os.environ.get("PATH", ""), "HOME": str(home), "CLAUDE_CONFIG_DIR": str(config), "AGENTGRAPH_PERSONAL": str(home / "personal")}
    base = {"plugin": str(REAL[-1].parent.parent), "structure": str(folder), "cwd": str(tmp / "proj"), "config": str(config)}

    def ask(req: dict) -> dict:
        done = subprocess.run([sys.executable, str(BIN / "ccbuild.py")], input=json.dumps({**base, **req}), capture_output=True, text=True, env=env, cwd=tmp, timeout=120)
        return json.loads(done.stdout)

    def flows() -> dict:
        done = subprocess.run([str(REAL[-1]), "structure", "flows", "--json", "--structure", str(folder)], capture_output=True, text=True, env=env, timeout=60)
        return {tuple(f["path"]): (f.get("name"), f.get("command"), f["text"]) for f in json.loads(done.stdout)["flows"]}

    g = path_graph(path("p1", ["n1", "n2", "hub"], "Build it", "Plan, then build.", "build-it"), path("p2", ["n2", "n3", "n2"], "Review loop"))
    g["loops"] = {"e2+e5": full_loop(check="true")}
    got = ask({"op": "sync", "graph": g})
    assert got["ok"] is True and got["notes"] == [], got
    have = flows()
    assert have[("planner", "coder")] == ("build-it", "build-it", "Plan, then build.")
    assert have[("coder", "reviewer", "coder")][:2] == ("review-loop", None) and ("reviewer", "writer") in have
    written = config / "commands" / "build-it.md"
    assert written.read_text().startswith("---\n# agentgraph: flow command") and "$ARGUMENTS" in written.read_text()
    assert not (home / ".config").exists()
    saved = json.loads((folder / ".loops" / f"{got['flows']['e2+e5']}.json").read_text())
    assert saved["limits"] == {"attempts": 7, "cost": 3.5, "attempt_seconds": 600, "seconds": 3600}
    assert saved["artifacts"] == ["out/report.md", "notes.txt"] and saved["approval"] == "before_pass" and saved["allow_asks"] is True
    assert saved["goal"] == "Make it pass." and saved["session"] == "fresh"

    g["paths"][0]["command"] = "ship-it"
    g["loops"]["e2+e5"] = full_loop(check="true", seconds=0, files=[], approval=False, allowAsks=False)
    assert ask({"op": "sync", "graph": g})["notes"] == []
    assert sorted(p.name for p in (config / "commands").iterdir()) == ["ship-it.md"]
    saved = json.loads((folder / ".loops" / f"{got['flows']['e2+e5']}.json").read_text())
    assert "seconds" not in saved["limits"] and "artifacts" not in saved and "approval" not in saved and saved["allow_asks"] is False

    g["paths"] = []
    assert ask({"op": "sync", "graph": g})["ok"] is True
    assert list((config / "commands").iterdir()) == []
    assert all(name is None for name, _, _ in flows().values())
    assert list((tmp / "proj").iterdir()) == []


# ---------------------------------------------------------------- blocks


def blocks_graph() -> dict:
    g = graph()
    g["paths"] = [{"id": "p1", "name": "ship it", "text": "", "nodes": ["n2", "n3", "n4"], "command": ""},
                  {"id": "p2", "name": "", "text": "", "nodes": ["n2", "n2"], "command": ""}]
    return g


def test_sync_maps_each_drawn_path_to_its_flow(fake):
    got = ccbuild.sync({**fake["req"], "graph": blocks_graph()})
    assert got["flows"]["path:p1"] == "coder-reviewer-writer"
    assert got["flows"]["path:p2"] == got["flows"]["e4"] == "coder-coder"  # a path drawn along a loop is that loop's flow


def test_blocks_save_read_init_remove(fake):
    ccbuild.sync({**fake["req"], "graph": graph()})
    fake["calls"]()
    req = {**fake["req"], "flow": "coder-coder"}
    assert ccbuild.blocks_read(req) == {"ok": True, "flow": "coder-coder", "blocks": None, "problem": "", "runs": []}
    with pytest.raises(ccbuild.Refused, match="not a JSON object"):
        ccbuild.blocks_save({**req, "blocks": [1]})
    with pytest.raises(ccbuild.Refused) as why:
        ccbuild.blocks_save({**req, "blocks": {"repeat": {"attempts": 3, "until": "body"}, "body": []}})
    assert str(why.value) == "coder-coder: body: needs at least one block"  # said without the command's name in front
    doc = {"flow": "someone-else", "repeat": {"attempts": 3, "until": "body"}, "body": [{"kind": "check", "command": "true"}]}
    got = ccbuild.blocks_save({**req, "blocks": doc})
    assert got["blocks"] == {**doc, "version": 1, "flow": "coder-coder"}  # always the flow it is saved for
    got = ccbuild.blocks_init({**req, "check": "pytest -q", "attempts": 7})
    assert got["blocks"]["check"] == {"command": "pytest -q"} and got["blocks"]["body"][0]["agent"] == "coder"
    assert [c["args"][:4] for c in fake["calls"]() if c["args"][1] == "init"] == [["blocks", "init", "coder-coder", "--force"]]
    assert ccbuild.blocks_remove(req)["blocks"] is None
    assert ccbuild.blocks_remove(req)["blocks"] is None  # removing none is no error


def test_blocks_go_when_their_flow_does(fake):
    ccbuild.sync({**fake["req"], "graph": graph()})
    ccbuild.blocks_init({**fake["req"], "flow": "coder-coder"})
    g = graph()
    g["edges"] = [e for e in g["edges"] if e["id"] != "e4"]
    del g["loops"]["e4"]
    ccbuild.sync({**fake["req"], "graph": g})
    assert not (fake["folder"] / ".blocks" / "coder-coder.json").exists()


def test_blocks_start_runs_on_claude_in_the_session_folder(fake, monkeypatch):
    ccbuild.sync({**fake["req"], "graph": graph()})
    fake["calls"]()
    got = ccbuild.blocks_start({**fake["req"], "flow": "coder-coder", "goal": "Make it pass."})
    assert got == {"ok": True, "run": "20261202-120000-000b"}
    (call,) = fake["calls"]()
    cwd = fake["req"]["cwd"]
    assert call["args"] == ["blocks", "start", "coder-coder", "--host", "claude", "--workdir", cwd, "--project", cwd]
    assert call["goal"] == "Make it pass." and call["host"] == "claude"
    ccbuild.blocks_start({**fake["req"], "flow": "coder-coder"})
    assert fake["calls"]()[0]["goal"] == ""  # no goal: the saved one is used
    with pytest.raises(ccbuild.Refused, match="no folder"):
        ccbuild.blocks_start({**fake["req"], "cwd": "", "flow": "coder-coder"})
    monkeypatch.setenv("FAKE_AG_RUNS", json.dumps([{"run": "r2", "flow": "coder-coder", "status": "running", "reason": None},
                                                   {"run": "r1", "flow": "other", "status": "passed", "reason": None}]))
    assert ccbuild.blocks_read({**fake["req"], "flow": "coder-coder"})["runs"] == [{"run": "r2", "status": "running", "reason": ""}]
    st = ccbuild.blocks_status({**fake["req"], "run": "r2"})["run"]
    assert st["status"] == "running" and st["steps"] == [{"n": 1, "attempt": 1, "path": "1", "kind": "agent", "agent": "coder", "outcome": None}]
    assert ccbuild.blocks_cancel({**fake["req"], "run": "r2"}) == {"ok": True, "run": "r2", "status": "requested"}


@pytest.mark.skipif(not REAL, reason="the agentgraph plugin is not installed")
def test_blocks_against_the_real_agentgraph(tmp):
    """Saving, starting from the drawing, refusing and removing blocks with the real agentgraph; no run is started."""
    home = tmp / "home"
    config = home / ".claude"
    (config / "agents").mkdir(parents=True)
    for name in ["planner", "coder", "reviewer", "writer"]:
        (config / "agents" / f"{name}.md").write_text(f'---\nname: {name}\ndescription: "The {name}."\n---\nWork.\n')
    (tmp / "proj").mkdir()
    folder = config / "agentgraph-panel" / "graphs" / "test" / "structure"
    env = {"PATH": os.environ.get("PATH", ""), "HOME": str(home), "CLAUDE_CONFIG_DIR": str(config), "AGENTGRAPH_PERSONAL": str(home / "personal")}
    base = {"plugin": str(REAL[-1].parent.parent), "structure": str(folder), "cwd": str(tmp / "proj"), "config": str(config)}

    def ask(req: dict) -> dict:
        done = subprocess.run([sys.executable, str(BIN / "ccbuild.py")], input=json.dumps({**base, **req}), capture_output=True, text=True, env=env, cwd=tmp, timeout=120)
        return json.loads(done.stdout)

    g = path_graph(path("p1", ["n2", "n3", "n2"], "Review loop"))
    got = ask({"op": "sync", "graph": g})
    assert got["ok"] is True, got
    fid = got["flows"]["path:p1"]
    assert got["flows"]["e2+e5"] == fid
    assert ask({"op": "blocks-read", "flow": fid}) == {"ok": True, "flow": fid, "blocks": None, "problem": "", "runs": []}
    init = ask({"op": "blocks-init", "flow": fid, "check": "true", "attempts": 3})
    assert init["ok"] is True, init
    assert init["blocks"]["repeat"] == {"attempts": 3, "until": "check"} and init["blocks"]["check"]["command"] == "true"
    assert [b["agent"] for b in init["blocks"]["body"]] == ["coder", "reviewer"] and init["blocks"]["body"][1]["verdict"] is True
    doc = {"repeat": {"attempts": 2, "until": "body"}, "body": [
        {"kind": "agent", "agent": "coder", "task": "Work toward the goal: {goal}"},
        {"kind": "branch", "if": {"last": "fail"}, "then": [{"kind": "agent", "agent": "reviewer", "task": "Help.", "session": "fresh"}], "else": []},
        {"kind": "parallel", "join": "all", "lanes": [[{"kind": "check", "command": "true"}], [{"kind": "check", "command": "true"}]]},
    ]}
    saved = ask({"op": "blocks-save", "flow": fid, "blocks": doc})
    assert saved["ok"] is True, saved
    assert saved["blocks"]["body"][1]["kind"] == "branch" and saved["blocks"]["flow"] == fid
    bad = ask({"op": "blocks-save", "flow": fid, "blocks": {**doc, "body": [{"kind": "agent", "agent": "nobody", "task": "x"}]}})
    assert bad["ok"] is False and "nobody" in bad["error"] and not bad["error"].startswith("agentgraph blocks:"), bad
    assert ask({"op": "blocks-read", "flow": fid})["blocks"]["body"][1]["kind"] == "branch"  # the refused save changed nothing
    assert ask({"op": "blocks-remove", "flow": fid})["blocks"] is None
    assert not (home / ".config").exists()


# --- files-list and files-read: the read-only file browser of the panel's sheet ---


def browse(tmp: Path) -> dict:
    proj = tmp / "browse"
    (proj / "src" / "deep").mkdir(parents=True)
    (proj / ".git").mkdir()
    (proj / "node_modules").mkdir()
    (proj / "src" / "a.py").write_text("print('hi')\n")
    (proj / "src" / "deep" / "b.txt").write_text("b\n")
    (proj / "README.md").write_text("# Hi\n")
    for hid in [".env", ".env.local", "opencode.json", "oh-my-opencode-slim.jsonc", "k.pem", "k.key", ".npmrc", ".netrc", "cert.p12", "cert.pfx", "d.sqlite3", "d.db", "my-" + "sec" + "ret.txt", "credentials.json", "id_rsa", "id_ed25519.pub"]:
        (proj / hid).write_text("x")
    (proj / ".git" / "config").write_text("x")
    return {"root": "project", "cwd": str(proj)}


def test_files_list_shows_folders_first_and_hides_what_must_stay_private(tmp):
    req = browse(tmp)
    got = ccbuild.files_list(req)
    assert got == {"ok": True, "root": "project", "path": "", "entries": [
        {"name": "src", "path": "src", "kind": "dir", "size": 0},
        {"name": "README.md", "path": "README.md", "kind": "file", "size": 5},
    ]}
    sub = ccbuild.files_list({**req, "path": "src"})
    assert [(e["path"], e["kind"]) for e in sub["entries"]] == [("src/deep", "dir"), ("src/a.py", "file")]
    assert sub["path"] == "src"


def test_files_list_is_capped_at_200_entries(tmp):
    req = browse(tmp)
    for i in range(230):
        (Path(req["cwd"]) / "src" / f"f{i:03}.txt").write_text("x")
    assert len(ccbuild.files_list({**req, "path": "src"})["entries"]) == 200


def test_files_read_returns_the_text_and_caps_it_at_64_kib(tmp):
    req = browse(tmp)
    got = ccbuild.files_read({**req, "path": "src/a.py"})
    assert got == {"ok": True, "root": "project", "path": "src/a.py", "size": 12, "truncated": False, "text": "print('hi')\n"}
    (Path(req["cwd"]) / "big.txt").write_text("é" * 70000)  # two bytes each; the cut may fall inside one
    big = ccbuild.files_read({**req, "path": "big.txt"})
    assert big["truncated"] is True and big["size"] == 140000 and 65000 < len(big["text"].encode()) <= 65536
    assert set(big["text"]) == {"é"}


def test_files_reject_up_absolute_nul_and_hidden_paths(tmp):
    req = browse(tmp)
    for op in (ccbuild.files_list, ccbuild.files_read):
        for bad in ["..", "../x", "src/../../x", "/etc/hosts", "src\0a.py", ".git/config", "node_modules", "C:/x", "src\\..\\..\\x"]:
            with pytest.raises(ccbuild.Refused):
                op({**req, "path": bad})
    for hid in [".env", ".env.local", "opencode.json", "oh-my-opencode-slim.jsonc", "k.pem", "k.key", ".npmrc", ".netrc", "cert.p12", "cert.pfx", "d.sqlite3", "d.db", "my-" + "sec" + "ret.txt", "credentials.json", "id_rsa", "id_ed25519.pub", ".git/config"]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.files_read({**req, "path": hid})


def test_files_read_refuses_folders_binary_and_invalid_text(tmp):
    req = browse(tmp)
    (Path(req["cwd"]) / "bin.dat").write_bytes(b"ab\0cd")
    (Path(req["cwd"]) / "bad.txt").write_bytes(b"\xff\xfe abc")
    for bad in ["src", "", "bin.dat", "bad.txt", "missing.txt"]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.files_read({**req, "path": bad})


def test_files_never_follow_a_link(tmp):
    req = browse(tmp)
    outside = tmp / "outside"
    outside.mkdir()
    (outside / "o.txt").write_text("outside")
    try:
        (Path(req["cwd"]) / "out").symlink_to(outside, target_is_directory=True)
        (Path(req["cwd"]) / "o-link.txt").symlink_to(outside / "o.txt")
        (Path(req["cwd"]) / "src" / "inner").symlink_to(Path(req["cwd"]) / "README.md")
    except OSError:
        pytest.skip("this machine cannot make links")
    names = [e["name"] for e in ccbuild.files_list(req)["entries"]]
    assert "out" not in names and "o-link.txt" not in names
    assert "inner" not in [e["name"] for e in ccbuild.files_list({**req, "path": "src"})["entries"]]
    for path in ["out", "out/o.txt", "o-link.txt", "src/inner"]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.files_read({**req, "path": path})
        with pytest.raises(ccbuild.Refused):
            ccbuild.files_list({**req, "path": path})


def test_files_project_needs_a_real_absolute_folder(tmp):
    for cwd in [None, "", "relative", str(tmp / "nope")]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.files_list({"root": "project", "cwd": cwd})
    with pytest.raises(ccbuild.Refused):
        ccbuild.files_list({"root": "elsewhere", "cwd": str(tmp)})


def test_files_plugin_shows_only_its_own_allowlisted_folders(tmp, monkeypatch):
    plug = tmp / "plug"
    for d in ["agents", "skills", "hooks", "bin", "tests", "types"]:
        (plug / d).mkdir(parents=True)
    (plug / "README.md").write_text("readme")
    (plug / "package.lock").write_text("x")
    (plug / "agents" / "a.md").write_text("agent")
    (plug / "tests" / "t.py").write_text("t")
    (plug / "hooks" / "__pycache__").mkdir()
    monkeypatch.setattr(ccbuild, "OWN_AGENTS", plug / "agents")
    got = ccbuild.files_list({"root": "plugin"})
    assert [e["name"] for e in got["entries"]] == ["agents", "bin", "hooks", "skills", "README.md"]
    assert ccbuild.files_list({"root": "plugin", "path": "hooks"})["entries"] == []
    assert ccbuild.files_read({"root": "plugin", "path": "agents/a.md"})["text"] == "agent"
    for bad in ["tests/t.py", "package.lock", "tests", "types"]:
        with pytest.raises(ccbuild.Refused):
            ccbuild.files_read({"root": "plugin", "path": bad})
    with pytest.raises(ccbuild.Refused):
        ccbuild.files_list({"root": "plugin", "path": "tests"})


def test_files_graph_is_read_only_and_made_nowhere(fake):
    folder = fake["folder"]
    req = {"root": "graph", "structure": str(folder)}
    assert ccbuild.files_list(req) == {"ok": True, "root": "graph", "path": "", "entries": []}
    assert not folder.exists() and not folder.parent.exists()
    with pytest.raises(ccbuild.Refused):
        ccbuild.files_read({**req, "path": "20-decide/oracle.md"})
    assert not folder.exists()
    ccbuild.sync({**fake["req"], "graph": team_graph()})
    got = ccbuild.files_list(req)
    assert [e["name"] for e in got["entries"]] == ["20-decide", "30-build", "40-verify", "50-understand"]
    read = ccbuild.files_read({**req, "path": "30-build/implementer.md"})
    assert read["text"].startswith("pool: 3\n")
    with pytest.raises(ccbuild.Refused):
        ccbuild.files_list({"root": "graph", "structure": str(folder.parent.parent / "x" / "other")})


def test_files_ops_go_through_main(tmp):
    req = browse(tmp)
    run = subprocess.run([sys.executable, str(BIN / "ccbuild.py")], input=json.dumps({**req, "op": "files-read", "path": "README.md"}), capture_output=True, text=True, timeout=60)
    assert json.loads(run.stdout)["text"] == "# Hi\n"
    run = subprocess.run([sys.executable, str(BIN / "ccbuild.py")], input=json.dumps({**req, "op": "files-read", "path": "../x"}), capture_output=True, text=True, timeout=60)
    assert json.loads(run.stdout)["ok"] is False
