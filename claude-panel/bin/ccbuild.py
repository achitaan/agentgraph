#!/usr/bin/env python3
"""The agent graph panel's builder: hands a graph drawn in the panel to agentgraph, and runs its loops.

One JSON request on standard input, one JSON answer on standard output: `{"ok": true, ...}` or
`{"ok": false, "error": "..."}`. Python 3, standard library only.

    python3 ccbuild.py < request.json

Each graph has its own agentgraph structure folder, `<config>/agentgraph-panel/graphs/<slug>/structure`, named in the
request. It holds the graph's team as agentgraph's own structure folder does: a numbered folder for each group
(`30-build/implementer.md`), each file its settings lines (`pool:`, `escalates_to:`, `use_when:`), a blank line and
the description. Nothing is written to agentgraph's own folders. Flows, loops and teams go through the agentgraph
plugin's `agentgraph` command, when that plugin is installed; the folder is written either way. Each path drawn in the panel
is a flow with its name and instruction; a path that is a /command has its command file in Claude Code's own
`<config>/commands`, never OpenCode's folder. A loop runs its agents as Claude Code agents (`claude -p --agent NAME`),
never through another host. Nothing is deleted: a removed agent file is moved to `<config>/agentgraph-panel/removed/`
and can be put back.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

NAME = re.compile(r"[a-z][a-z0-9-]{0,63}")
FLOW_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,200}")
RUN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,120}")
YOURS = "60-yours"
# The folder of each group of a team, numbered as agentgraph's own structure is; a group not named here gets 70 and up.
GROUP_FOLDERS = {"hub": "00-hub", "council": "10-council", "decide": "20-decide", "build": "30-build", "verify": "40-verify", "understand": "50-understand"}
GROUP = re.compile(r"[a-z][a-z0-9-]{0,23}")
SLUG = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
# This panel's own agent files: the team's agents, each on a Claude model.
OWN_AGENTS = Path(__file__).resolve().parent.parent / "agents"
# The sun of the panel's graph: the session itself, not an agent. A path may end at it (an agent reports back),
# never start there; agentgraph adds nothing for a hub as the last step, so it is left out of every flow.
HUB = "hub"
HUB_NAME = "Claude Code"
MAX_CYCLES = 64
MAX_STEPS = 20000
# A path's name as agentgraph keeps it (agentgraph.names.FLOW_NAME), and a /command's: the command is the name.
FLOW_NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,31}")
COMMAND_NAME = re.compile(r"[a-z][a-z0-9-]{1,31}")
GOAL_CHARS = 4000
ARTIFACTS = 20

CONFIG = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")


class Refused(Exception):
    pass


def removed_dir() -> Path:
    return CONFIG / "agentgraph-panel" / "removed"


def front_matter(path: Path) -> dict:
    """The `key: value` lines between the first two `---` lines of a file."""
    out: dict = {}
    try:
        with path.open(encoding="utf-8", errors="replace") as fh:
            if fh.readline().strip() != "---":
                return out
            for line in fh:
                line = line.rstrip("\n")
                if line.strip() == "---":
                    break
                if line[:1] in (" ", "\t", "#") or ":" not in line:
                    continue
                key, _, value = line.partition(":")
                value = value.strip()
                if value.startswith('"'):
                    try:
                        value = str(json.loads(value))
                    except ValueError:
                        value = value.strip('"')
                elif len(value) >= 2 and value[0] == value[-1] == "'":
                    value = value[1:-1]
                out[key.strip()] = value
    except OSError:
        pass
    return out


def plugin_root(req: dict) -> Path | None:
    """Where the agentgraph plugin is installed: the request's `plugin`, else the one Claude Code lists."""
    given = req.get("plugin")
    if isinstance(given, str) and given and genuine(Path(given)):
        return Path(given)
    try:
        with (CONFIG / "plugins" / "installed_plugins.json").open(encoding="utf-8") as fh:
            plugins = json.load(fh).get("plugins", {})
        for key, installs in plugins.items():
            if key.split("@")[0] != "agentgraph":
                continue
            for one in installs or []:
                root = Path(str(one.get("installPath", "")))
                if genuine(root):
                    return root
    except (OSError, ValueError, AttributeError):
        pass
    return None


def genuine(root: Path) -> bool:
    """Whether `root` is an agentgraph plugin folder this builder may run: an absolute path whose `bin/agentgraph` is a
    file that really lies inside it (a link that leads elsewhere is not the plugin's command)."""
    try:
        command = root / "bin" / "agentgraph"
        return root.is_absolute() and ".." not in root.parts and command.is_file() and command.resolve().is_relative_to(root.resolve())
    except (OSError, RuntimeError, ValueError):
        return False


def command_of(root: Path, windows: bool | None = None) -> Path:
    """The agentgraph command to run: on Windows `bin/agentgraph.cmd` when the plugin has one (and it lies inside the
    plugin), else `bin/agentgraph`, which is what every other system runs."""
    if os.name == "nt" if windows is None else windows:
        cmd = root / "bin" / "agentgraph.cmd"
        if cmd.is_file() and within(root, cmd):
            return cmd
    return root / "bin" / "agentgraph"


def within(root: Path, path: Path) -> bool:
    """Whether `path`, with every link in it followed, lies inside `root`."""
    try:
        return path.resolve().is_relative_to(root.resolve())
    except (OSError, RuntimeError, ValueError):
        return False


def structure(req: dict, make: bool = True) -> Path:
    """The graph's own structure folder, `<config>/agentgraph-panel/graphs/<slug>/structure`, made empty the first time.
    A link in the way that leads elsewhere is refused before anything is made."""
    raw = req.get("structure")
    if not isinstance(raw, str) or not raw:
        raise Refused("no structure folder was named")
    folder = Path(raw)
    if not folder.is_absolute() or folder.name != "structure" or ".." in folder.parts:
        raise Refused(f"{raw[:80]!r} is not a graph's structure folder")
    graphs = CONFIG / "agentgraph-panel" / "graphs"
    if folder.parent.parent != graphs or not SLUG.fullmatch(folder.parent.name):
        raise Refused(f"{raw[:80]!r} is not in this panel's graphs folder")
    # Resolved, it must be exactly where it says: no link at the graph's folder or at `structure` may lead elsewhere.
    if folder.resolve() != graphs.resolve() / folder.parent.name / "structure":
        raise Refused(f"{raw[:80]!r} leads outside this panel's graphs folder")
    if make:
        folder.mkdir(parents=True, exist_ok=True)
    return folder


def has_groups(folder: Path) -> bool:
    return any(d.is_dir() and re.fullmatch(r"\d+-[a-z0-9-]+", d.name) for d in folder.iterdir())


def agentgraph(req: dict, args: list[str], *, cwd: str | None = None, timeout: int = 30) -> dict:
    """Runs `agentgraph ARGS --structure S` and reads the JSON it prints (or its text, as `{"text": ...}`)."""
    root = plugin_root(req)
    if root is None:
        raise Refused("the agentgraph plugin is not installed")
    env = dict(os.environ)
    env["AGENTGRAPH_HOST"] = "claude"
    # A worker of a run started here is told so: the panel in its session gives it no team to dispatch.
    env["AGENTGRAPH_PANEL_RUN"] = "1"
    try:
        done = subprocess.run(
            [str(command_of(root)), *args, "--structure", str(structure(req))],
            capture_output=True,
            text=True,
            timeout=timeout,
            cwd=cwd or None,
            env=env,
        )
    except subprocess.TimeoutExpired:
        raise Refused(f"agentgraph {' '.join(args[:2])} took longer than {timeout} seconds")
    out = done.stdout.strip()
    try:
        doc = json.loads(out) if out else {}
    except ValueError:
        doc = {"text": out[-2000:]}
    if not isinstance(doc, dict):
        doc = {"value": doc}
    if done.returncode != 0 or "error" in doc:
        said = doc.get("error") or doc.get("text") or (done.stderr.strip().splitlines() or [f"agentgraph exited {done.returncode}"])[-1]
        raise Refused(str(said))
    return doc


def text_file(text: str) -> str:
    fd, name = tempfile.mkstemp(prefix="agentgraph-panel-", suffix=".txt")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    return name


def with_text(req: dict, args: list[str], flag: str, text: str) -> dict:
    temp = text_file(text)
    try:
        return agentgraph(req, [*args, flag, temp])
    finally:
        os.unlink(temp)


def commands() -> list[str]:
    """Where agentgraph writes a path's /command: Claude Code's commands folder, never OpenCode's."""
    return ["--commands", str(CONFIG / "commands")]


def name_of(raw) -> str:
    name = str(raw or "").strip()
    if not NAME.fullmatch(name):
        raise Refused(f"{name[:40]!r} is not a name: lowercase letters, digits and -, starting with a letter")
    return name


# ---------------------------------------------------------------- the graph, as agentgraph's flows


def cycles(nodes: list[dict], edges: list[dict], loops: dict) -> list[dict]:
    """Every simple cycle, found and ordered as the panel's hooks/graph.ts `cycles` does, so the keys agree."""
    index = {n["id"]: i for i, n in enumerate(nodes)}
    order = {e["id"]: i for i, e in enumerate(edges)}
    out: dict[str, list[dict]] = {}
    for e in edges:
        out.setdefault(e["from"], []).append(e)
    found: list[list[dict]] = []
    steps = 0
    for s in nodes:
        si = index[s["id"]]
        path: list[dict] = []
        on = {s["id"]}

        def walk(at: str) -> None:
            nonlocal steps
            for e in out.get(at, []):
                if len(found) >= MAX_CYCLES:
                    return
                steps += 1
                if steps > MAX_STEPS:
                    return
                ti = index.get(e["to"])
                if ti is None or ti < si:
                    continue
                if e["to"] == s["id"]:
                    found.append([*path, e])
                elif e["to"] not in on:
                    on.add(e["to"])
                    path.append(e)
                    walk(e["to"])
                    path.pop()
                    on.discard(e["to"])

        walk(s["id"])
    found.sort(key=lambda c: min(order[e["id"]] for e in c))
    result = []
    for c in found:
        key = "+".join(sorted(e["id"] for e in c))
        named = str((loops.get(key) or {}).get("worker") or "")
        earliest = min(c, key=lambda e: order[e["id"]])
        worker = named if named and any(e["from"] == named for e in c) else earliest["from"]
        start = next(i for i, e in enumerate(c) if e["from"] == worker)
        turned = c[start:] + c[:start]
        result.append({"key": key, "nodes": [e["from"] for e in turned], "edges": turned})
    return result


def chains(edges: list[dict]) -> list[list[dict]]:
    """The edges as maximal runs that do not branch: each edge in exactly one, in the order they were drawn."""
    outs: dict[str, list[dict]] = {}
    ins: dict[str, list[dict]] = {}
    for e in edges:
        outs.setdefault(e["from"], []).append(e)
        ins.setdefault(e["to"], []).append(e)

    def inner(n: str) -> bool:
        return len(ins.get(n, [])) == 1 and len(outs.get(n, [])) == 1

    used: set[str] = set()
    found = []
    for heads_only in (True, False):
        for e in edges:
            if e["id"] in used or (heads_only and inner(e["from"])):
                continue
            run = [e]
            used.add(e["id"])
            at = e["to"]
            while inner(at) and outs[at][0]["id"] not in used:
                nxt = outs[at][0]
                run.append(nxt)
                used.add(nxt["id"])
                at = nxt["to"]
            found.append(run)
    return found


def text_of(run: list[dict], names: dict[str, str]) -> str:
    said = [e for e in run if str(e.get("text") or "").strip()]
    if len(run) == 1 and said:
        return str(said[0]["text"]).strip()
    return "\n".join(f"{names[e['from']]} → {names[e['to']]}: {str(e['text']).strip()}" for e in said)


def flow_name(raw) -> str:
    """A path's free-text name as agentgraph can keep it: lowercase words joined by -, 2 to 32 characters ("" if none)."""
    slug = re.sub(r"[^a-z0-9]+", "-", str(raw or "").lower()).strip("-")[:32].strip("-")
    return slug if FLOW_NAME.fullmatch(slug) else ""


def drawn_paths(graph: dict, edges: list[dict], names: dict[str, str]) -> tuple[list[dict], list[str]]:
    """The paths drawn in the panel that agentgraph can hold: each step an edge between saved agents, the sun at most
    the last step. Each is {path, ids, edges, text, name, command}; notes say why one was left out."""
    pair = {}
    for e in edges:
        pair.setdefault((e["from"], e["to"]), e)
    out, notes = [], []
    for p in graph.get("paths") or []:
        if not isinstance(p, dict):
            continue
        ids = p.get("nodes")
        label = str(p.get("name") or "").strip()[:60] or "a path"
        if not isinstance(ids, list) or len(ids) < 2 or not all(isinstance(i, str) for i in ids) or HUB in ids[:-1]:
            continue
        steps = [pair.get((a, b)) for a, b in zip(ids, ids[1:])]
        if any(s is None for s in steps):
            notes.append(f"{label}: an agent on it is not saved yet, so it waits")
            continue
        command = str(p.get("command") or "").strip()
        out.append({"pid": p.get("id") if isinstance(p.get("id"), str) else "", "ids": ids, "edges": steps, "text": str(p.get("text") or "").strip()[:2000], "label": label,
                    "name": command if COMMAND_NAME.fullmatch(command) else flow_name(p.get("name")),
                    "command": bool(COMMAND_NAME.fullmatch(command))})
    return out, notes


def plan(graph: dict) -> dict:
    """What agentgraph should hold for a graph: its flows (loops first, then the drawn paths, then a chain for each run
    of lines on no path), its teams, the drafts left out, and notes on what could not be kept."""
    nodes, names, drafts = [], {}, []
    has_hub = False
    for n in graph.get("nodes") or []:
        if not isinstance(n, dict) or not isinstance(n.get("id"), str):
            continue
        if n["id"] == HUB or n.get("kind") == "hub":
            has_hub = has_hub or n["id"] == HUB
            continue
        agent = name_of(n.get("agent"))
        if n.get("kind") == "draft":
            drafts.append(agent)
            continue
        if n["id"] in names or agent in names.values():
            continue
        names[n["id"]] = agent
        nodes.append(n)
    edges = []
    for e in graph.get("edges") or []:
        if isinstance(e, dict) and isinstance(e.get("id"), str) and e.get("from") in names and (e.get("to") in names or (has_hub and e.get("to") == HUB)):
            edges.append({"id": e["id"], "from": e["from"], "to": e["to"], "text": str(e.get("text") or "")})
    said = {**names, HUB: HUB_NAME}
    loops_cfg = graph.get("loops") if isinstance(graph.get("loops"), dict) else {}
    paths, notes = drawn_paths(graph, edges, names)
    taken: set[str] = set()

    def named(flow: dict, p: dict) -> None:
        """Gives a flow the name and /command of the path drawn along it, when no other path has that name."""
        if p["text"]:
            flow["text"] = p["text"]
        name = p["name"]
        if name and name in taken and p["command"]:
            notes.append(f"{p['label']}: another path is /{name} already, so this one is no command")
            name = flow_name(p["label"])
        base, i = name, 2
        while name and name in taken:
            name = f"{base[:29]}-{i}"
            i += 1
        if name:
            taken.add(name)
            flow["name"] = name
            if p["command"] and name == p["name"]:
                flow["command"] = True

    flows = []
    in_cycle: set[str] = set()
    by_key: dict[str, dict] = {}
    for c in cycles(nodes, edges, loops_cfg):
        in_cycle.update(e["id"] for e in c["edges"])
        path = [names[n] for n in c["nodes"]]
        flow = {"path": [*path, path[0]], "text": text_of(c["edges"], names), "key": c["key"], "loop": loops_cfg.get(c["key"]) or {}}
        by_key[c["key"]] = flow
        flows.append(flow)
    on_path: set[str] = set()
    seen = {tuple(f["path"]): f for f in flows}
    claimed: set[tuple] = set()
    for p in paths:
        on_path.update(e["id"] for e in p["edges"])
        ids = p["ids"][:-1] if p["ids"][-1] == HUB else p["ids"]
        if len(ids) < 2:
            continue  # an agent → the sun alone is no flow
        path = [names[i] for i in ids]
        key = "+".join(sorted(e["id"] for e in p["edges"])) if ids[0] == ids[-1] else ""
        flow = by_key.get(key) or seen.get(tuple(path))
        if flow is None:
            flow = {"path": path, "text": text_of(p["edges"], said), "drawn": True}
            seen[tuple(path)] = flow
            flows.append(flow)
        if p["pid"]:
            flow.setdefault("pids", []).append(p["pid"])
        if tuple(flow["path"]) in claimed:
            continue  # a second path along the same agents: the first one drawn names it
        claimed.add(tuple(flow["path"]))
        named(flow, p)
    for run in chains([e for e in edges if e["id"] not in in_cycle and e["id"] not in on_path]):
        # The hub only ever ends a chain (no line leaves it): its step is dropped, and an agent → hub alone is no flow.
        ids = [run[0]["from"], *(e["to"] for e in run)]
        if ids[-1] == HUB:
            ids.pop()
        if len(ids) < 2:
            continue
        path = [names[i] for i in ids]
        if tuple(path) not in seen:
            seen[tuple(path)] = {"path": path, "text": text_of(run, said)}
            flows.append(seen[tuple(path)])
    teams = []
    for t in graph.get("teams") or []:
        if not isinstance(t, dict) or t.get("lead") not in names:
            continue
        members = [names[m] for m in t.get("members") or [] if m in names and m != t["lead"]]
        if members:
            teams.append({"lead": names[t["lead"]], "members": members, "text": str(t.get("text") or "")})
    return {"flows": flows, "teams": teams, "skipped": sorted(set(drafts)), "notes": notes}


# ---------------------------------------------------------------- what is in the structure folder


def placed(folder: Path) -> dict[str, Path]:
    """Each agent the structure folder has, by name: its file."""
    out: dict[str, Path] = {}
    for group in sorted(folder.iterdir()):
        # A group that is a link, or leads out of the folder, holds nobody's files but its own owner's.
        if group.is_dir() and not group.is_symlink() and within(folder, group) and re.fullmatch(r"\d+-[a-z0-9-]+", group.name):
            for f in sorted(group.glob("*.md")):
                if not f.is_symlink() and within(folder, f):
                    out.setdefault(f.stem, f)
    return out


def claude_file(req: dict, name: str) -> Path | None:
    """The Claude Code file of an agent: yours, the project's, this panel's own, or the agentgraph plugin's."""
    cwd = req.get("cwd") or None
    folders = [CONFIG / "agents", *([Path(cwd) / ".claude" / "agents"] if cwd else []), OWN_AGENTS]
    root = plugin_root(req)
    if root is not None:
        folders.append(root / "claude" / "agents")
    for folder in folders:
        if (folder / f"{name}.md").is_file():
            return folder / f"{name}.md"
    return None


def group_folder(folder: Path, group: str) -> str:
    """The numbered folder of a group: agentgraph's number for its own groups, the one it has, else the next from 70."""
    if not group:
        return YOURS
    if group in GROUP_FOLDERS:
        return GROUP_FOLDERS[group]
    taken = [d.name for d in folder.iterdir() if d.is_dir() and re.fullmatch(r"\d+-[a-z0-9-]+", d.name)]
    for name in taken:
        if name.partition("-")[2] == group:
            return name
    numbers = {int(name.partition("-")[0]) for name in taken}
    n = 70
    while n in numbers:
        n += 1
    return f"{n}-{group}"


def seats(graph: dict) -> dict[str, dict]:
    """Each saved agent of the graph by name: its place in the team (group, pool, who it hands up to, when to use it)."""
    out: dict[str, dict] = {}
    for n in graph.get("nodes") or []:
        if not isinstance(n, dict) or n.get("id") == HUB or n.get("kind") in ("draft", "hub", "chat"):
            continue
        name = n.get("agent")
        if not isinstance(name, str) or not NAME.fullmatch(name):
            continue
        group = n.get("group") if isinstance(n.get("group"), str) and GROUP.fullmatch(n.get("group")) else ""
        pool = n.get("pool") if isinstance(n.get("pool"), int) and not isinstance(n.get("pool"), bool) and 2 <= n.get("pool") <= 9 else 0
        up = n.get("up") if isinstance(n.get("up"), str) and NAME.fullmatch(n.get("up")) and n.get("up") != name else ""
        when = re.sub(r"\s+", " ", n.get("when") if isinstance(n.get("when"), str) else "").strip()[:240]
        out[name] = {"group": group, "pool": pool, "up": up, "when": when}
    return out


def ensure_placed(req: dict, folder: Path, names: list[str], graph: dict | None = None) -> list[str]:
    """Gives each agent its file in the graph's structure folder, so agentgraph takes flows through it.

    An agent with a place in the team (a group, a pool, someone to hand up to, a line on when to use it) is under its
    group's folder with those as settings lines, as in agentgraph's own structure; any other is under 60-yours with
    its description alone. A file moves when its agent changes group, and is written again when its settings change.
    """
    team = seats(graph or {})
    have = placed(folder)
    # Those with a place in the team, and those that had one and lost it (their file goes back to 60-yours).
    seated = [name for name, seat in team.items() if any(seat.values()) or (name in have and have[name].parent.name != YOURS)]
    want = list(dict.fromkeys([*names, *seated]))
    added = []
    for name in want:
        seat = team.get(name) or {"group": "", "pool": 0, "up": "", "when": ""}
        old = have.get(name)
        if old is not None and (old.is_symlink() or not within(folder, old)):
            old = None  # never moved: it is not this folder's own file
        if old is not None and not any(seat.values()) and (old.parent.name == YOURS or name not in team):
            continue
        f = claude_file(req, name)
        about = re.sub(r"\s+", " ", front_matter(f).get("description", "") if f else "").strip()[:320] or f"The agent {name}."
        settings = []
        if seat["pool"]:
            settings.append(f"pool: {seat['pool']}")
        if seat["up"] and seat["up"] in want:
            settings.append(f"escalates_to: {seat['up']}")
        if seat["when"]:
            settings.append(f"use_when: {seat['when']}")
        text = ("\n".join(settings) + "\n\n" if settings else "") + about + "\n"
        to = folder / group_folder(folder, seat["group"]) / f"{name}.md"
        if not within(folder, to.parent) or (to.is_symlink() and not within(folder, to)):
            continue  # a link in the way that leads out of the structure folder: nothing is written through it
        to.parent.mkdir(parents=True, exist_ok=True)
        if old is not None and old != to:
            old.replace(to)
            try:
                old.parent.rmdir()
            except OSError:
                pass
        if old is None:
            added.append(name)
        try:
            same = to.read_text(encoding="utf-8") == text
        except OSError:
            same = False
        if not same:
            to.write_text(text, encoding="utf-8")
    return added


def own_loop(path: list[str]) -> bool:
    """A loop of one agent on itself (A → A): agentgraph gives it no files to write and no approval."""
    return len(path) == 2 and path[0] == path[1]


def clean_file(raw) -> str:
    name = str(raw or "").strip()
    parts = name.split("/")
    if not name or len(name) > 300 or any(ord(c) < 32 for c in name) or name.startswith(("/", "~")) or "\\" in name \
            or re.match(r"[A-Za-z]:", name) or any(part in ("", ".", "..") for part in parts):
        return ""
    return name


def number(raw, low: float, high: float, default: float) -> float:
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default
    return default if value != value else max(low, min(high, value))


def loop_settings(fid: str, path: list[str], loop: dict) -> dict:
    """The panel's loop settings in agentgraph's saved form (version 1): what `loop set` keeps, and what a trial reads."""
    loop = loop if isinstance(loop, dict) else {}
    limits: dict = {"attempts": int(number(loop.get("attempts"), 1, 50, 3)), "cost": number(loop.get("maxCost"), 0.01, 10000, 2)}
    for key, given, top in (("attempt_seconds", "attemptSeconds", 86400), ("seconds", "seconds", 604800)):
        value = int(number(loop.get(given), 0, top, 0))
        if value > 0:
            limits[key] = value
    out: dict = {"version": 1, "flow": fid, "session": "fresh" if loop.get("session") == "fresh" else "reuse", "limits": limits,
                 "allow_asks": loop.get("allowAsks") is True}
    check = str(loop.get("check") or "").strip()[:4000]
    if check:
        out["check"] = {"command": check, "timeout": 300, "inconclusive_codes": [75]}
    goal = str(loop.get("goal") or "")[:GOAL_CHARS]
    if goal.strip():
        out["goal"] = goal
    if not own_loop(path):
        files = list(dict.fromkeys(f for f in map(clean_file, loop.get("files") or []) if f))[:ARTIFACTS]
        if files:
            out["artifacts"] = files
        if loop.get("approval") is True:
            out["approval"] = "before_pass"
    return out


def loop_args(fid: str, path: list[str], loop: dict) -> tuple[list[str], str]:
    """`agentgraph loop set` for the panel's loop settings, and the goal its --goal-file holds ("" clears the goal)."""
    s = loop_settings(fid, path, loop)
    limits = s["limits"]
    args = ["loop", "set", fid, "--attempts", str(limits["attempts"]), "--cost", f"{limits['cost']:g}", "--session", s["session"]]
    if "check" in s:
        args.append(f"--check={s['check']['command']}")
    for key, flag in (("attempt_seconds", "--attempt-seconds"), ("seconds", "--seconds")):
        if key in limits:
            args += [flag, str(limits[key])]
    args.append("--allow-asks" if s["allow_asks"] else "--no-allow-asks")
    if not own_loop(path):
        args += [f"--artifact={f}" for f in s.get("artifacts", [])] or ["--no-artifacts"]
        args += ["--approval", s.get("approval", "none")]
    return args, s.get("goal", "")


def loop_shape(s: dict) -> tuple:
    """What `set_loop` compares: a saved loop and the wanted one are the same when this is."""
    limits = s.get("limits") if isinstance(s.get("limits"), dict) else {}
    return (str((s.get("check") or {}).get("command") or ""), limits.get("attempts"), limits.get("cost"), limits.get("attempt_seconds"),
            limits.get("seconds"), s.get("session") or "reuse", s.get("allow_asks") is True, tuple(s.get("artifacts") or ()),
            s.get("approval") or "none", str(s.get("goal") or "") if str(s.get("goal") or "").strip() else "")


def set_loop(req: dict, folder: Path, fid: str, path: list[str], loop: dict) -> None:
    """Saves a loop's settings with agentgraph, when they are not saved already."""
    want = loop_settings(fid, path, loop)
    try:
        saved = json.loads((folder / ".loops" / f"{fid}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        saved = {}
    if not isinstance(saved, dict):
        saved = {}
    if saved and loop_shape(saved) == loop_shape(want):
        return
    limits = saved.get("limits") if isinstance(saved.get("limits"), dict) else {}
    # `loop set` keeps a check and a time limit it is not given: taking one away needs the loop unset first.
    if (str((saved.get("check") or {}).get("command") or "") and "check" not in want) or \
            any(limits.get(k) and k not in want["limits"] for k in ("attempt_seconds", "seconds")):
        agentgraph(req, ["loop", "unset", fid])
    args, goal = loop_args(fid, path, loop)
    with_text(req, args, "--goal-file", goal)


def name_flow(req: dict, fid: str, old: dict, flow: dict) -> list[str]:
    """Gives an existing flow the name and /command the drawn path wants: off first, then the name (which moves a
    command file), then on. Returns notes for what agentgraph refused."""
    notes = []
    name, command = str(flow.get("name") or ""), bool(flow.get("command"))
    had, was = str(old.get("name") or ""), bool(old.get("command"))
    steps = []
    if was and not command:
        steps.append(["structure", "flow", "command", fid, "--off"])
    if had != name:
        steps.append(["structure", "flow", "name", fid, *([name] if name else [])])
    if command and not was:
        steps.append(["structure", "flow", "command", fid, "--on"])
    for args in steps:
        try:
            agentgraph(req, [*args, "--json", *commands()])
        except Refused as why:
            notes.append(f"{' → '.join(flow['path'])}: {why}")
            break
    return notes


def add_flow(req: dict, flow: dict) -> tuple[str, list[str]]:
    """Adds a flow with its name and /command; one agentgraph refuses is added with less (and a note), a drawn path
    agentgraph refuses outright only gives a note."""
    base = ["structure", "flow", "add", *flow["path"], "--json", *commands()]
    name = str(flow.get("name") or "")
    tries = [[*(["--name", name] if name else []), *(["--command"] if name and flow.get("command") else [])]]
    for less in (["--name", name] if name else [], []):
        if less not in tries:
            tries.append(less)
    notes: list[str] = []
    for i, extra in enumerate(tries):
        try:
            args = base + extra
            got = with_text(req, args, "--text-file", flow["text"]) if flow["text"] else agentgraph(req, args)
            return str((got.get("flow") or {}).get("id") or ""), notes
        except Refused as why:
            if i == len(tries) - 1 and not flow.get("drawn"):
                raise
            notes.append(f"{' → '.join(flow['path'])}: {why}")
    return "", notes


def sync(req: dict) -> dict:
    """Makes the graph's structure folder hold exactly the graph's flows, loops and teams, and its paths' /commands."""
    graph = req.get("graph")
    if not isinstance(graph, dict):
        raise Refused("no graph was sent")
    want = plan(graph)
    folder = structure(req)
    used = [n for f in want["flows"] for n in f["path"]] + [n for t in want["teams"] for n in [t["lead"], *t["members"]]]
    ensure_placed(req, folder, used, graph)
    if not has_groups(folder):
        return {"ok": True, "flows": {}, "skipped": want["skipped"], "notes": want["notes"]}
    if plugin_root(req) is None:
        # The team is written; flows, loops and teams run through the agentgraph plugin, which is not installed.
        return {"ok": True, "flows": {}, "skipped": want["skipped"], "notes": want["notes"], "plugin": False}
    notes: list[str] = list(want["notes"])
    have = {tuple(f.get("path") or []): f for f in agentgraph(req, ["structure", "flows", "--json"]).get("flows") or []}
    wanted = {tuple(f["path"]) for f in want["flows"]}
    for path, f in have.items():
        if path not in wanted:
            fid = str(f.get("id"))
            if (folder / ".loops" / f"{fid}.json").exists():
                try:
                    agentgraph(req, ["loop", "unset", fid])
                except Refused:
                    pass
            if (folder / ".blocks" / f"{fid}.json").exists():
                try:
                    agentgraph(req, ["blocks", "unset", fid])
                except Refused:
                    pass
            agentgraph(req, ["structure", "flow", "remove", fid, "--json", *commands()])
    keys: dict[str, str] = {}
    for f in want["flows"]:
        old = have.get(tuple(f["path"]))
        if old is None:
            fid, said = add_flow(req, f)
            notes += said
            if not fid and f.get("drawn"):
                continue
        else:
            fid = str(old.get("id"))
            if f["text"].strip() and str(old.get("text") or "").strip() != f["text"].strip():
                try:
                    with_text(req, ["structure", "flow", "text", fid, "--json", *commands()], "--text-file", f["text"])
                except Refused as why:
                    notes.append(f"{' → '.join(f['path'])}: {why}")
            notes += name_flow(req, fid, old, f)
        if not FLOW_ID.fullmatch(fid):
            raise Refused(f"agentgraph gave the flow {' → '.join(f['path'])} no id")
        for pid in f.get("pids") or []:
            keys[f"path:{pid}"] = fid
        if "key" in f:
            keys[f["key"]] = fid
            try:
                set_loop(req, folder, fid, f["path"], f["loop"])
            except Refused as why:
                notes.append(f"loop {fid}: {why}")
    have_teams = agentgraph(req, ["structure", "teams", "--json"]).get("teams") or []
    shape = lambda t: (t.get("lead"), tuple(sorted(t.get("members") or [])))  # noqa: E731
    wanted_teams = {shape(t): t for t in want["teams"]}
    kept = set()
    for t in have_teams:
        if shape(t) in wanted_teams and shape(t) not in kept:
            kept.add(shape(t))
            text = wanted_teams[shape(t)]["text"]
            if str(t.get("text") or "").strip() != text.strip() and text.strip():
                with_text(req, ["team", "text", str(t.get("id")), "--json"], "--text-file", text)
        else:
            agentgraph(req, ["team", "remove", str(t.get("id")), "--json"])
    for key, t in wanted_teams.items():
        if key not in kept:
            args = ["team", "add", t["lead"], *t["members"], "--json"]
            if t["text"].strip():
                with_text(req, args, "--text-file", t["text"])
            else:
                agentgraph(req, args)
    return {"ok": True, "flows": keys, "skipped": want["skipped"], "notes": notes}


# ---------------------------------------------------------------- runs


def project(req: dict) -> str:
    cwd = str(req.get("cwd") or "")
    if not cwd or not Path(cwd).is_dir():
        raise Refused("this session has no folder to run in")
    return cwd


def flow_of(req: dict) -> str:
    fid = str(req.get("flow") or "")
    if not FLOW_ID.fullmatch(fid):
        raise Refused(f"{fid[:40]!r} is not a flow")
    return fid


def run_of(req: dict) -> str:
    run = str(req.get("run") or "")
    if not RUN_ID.fullmatch(run):
        raise Refused("that is not a run")
    return run


def loop_start(req: dict) -> dict:
    """Starts a run of a loop flow. agentgraph runs each turn as `claude -p --agent NAME` (the claude host). With a
    `trial` (the panel's loop settings), the run uses them once and the saved loop is not read or changed."""
    cwd = project(req)
    fid = flow_of(req)
    goal = str(req.get("goal") or "").strip()
    if not goal:
        raise Refused("say what the run is for: its goal")
    temps = [text_file(goal)]
    args = ["loop", "start", fid, "--goal-file", temps[0], "--host", "claude", "--workdir", cwd, "--project", cwd]
    try:
        if isinstance(req.get("trial"), dict):
            path = next((f.get("path") for f in agentgraph(req, ["structure", "flows", "--json"]).get("flows") or [] if f.get("id") == fid), None)
            if not isinstance(path, list):
                raise Refused(f"there is no flow {fid}")
            settings = loop_settings(fid, path, req["trial"])
            settings.pop("goal", None)
            temps.append(text_file(json.dumps(settings)))
            args += ["--settings-file", temps[1]]
        got = agentgraph(req, args, cwd=cwd, timeout=60)
    finally:
        for temp in temps:
            os.unlink(temp)
    said = str(got.get("text") or "")
    found = re.search(r"\brun (\S+) started\b", said)
    if not found or not RUN_ID.fullmatch(found.group(1)):
        raise Refused(said[:400] or "agentgraph did not say which run it started")
    return {"ok": True, "run": {"id": found.group(1), "status": "queued", "text": said[:400], "trial": isinstance(req.get("trial"), dict)}}


def summary(state: dict, now: float | None = None) -> dict:
    """A run as the panel shows it: status, attempts of the limit, time, cost by agent, and who is asking when it waits."""
    totals = state.get("totals") if isinstance(state.get("totals"), dict) else {}
    cost = totals.get("cost")
    attempts = totals.get("attempts")
    tries = [a for a in state.get("attempts") or [] if isinstance(a, dict)]
    if not isinstance(attempts, int):
        attempts = len(tries)
    status = str(state.get("status") or "unknown")
    limits = state.get("limits") if isinstance(state.get("limits"), dict) else {}
    seconds = totals.get("seconds")
    created = state.get("created")
    if status in ("queued", "running", "waiting") and isinstance(created, (int, float)):
        seconds = max(float(seconds or 0), (time.time() if now is None else now) - created)
    steps = [s for a in tries for s in a.get("steps") or [] if isinstance(s, dict)]
    costs: dict[str, float] = {}
    for s in steps:
        if isinstance(s.get("agent"), str) and isinstance(s.get("cost"), (int, float)):
            costs[s["agent"]] = round(costs.get(s["agent"], 0) + float(s["cost"]), 4)
    last = steps[-1] if steps else {}
    phase = "work" if last.get("role") == "work" else "check" if last.get("kind") == "check" else "review" if last else ""
    waiting = state.get("waiting") if isinstance(state.get("waiting"), dict) else {}
    asking = ""
    if waiting:
        step = str(waiting.get("step") or "")
        mine = next((s for s in reversed(steps) if s.get("step") == step), {})
        asking = str(mine.get("agent") or "") or ("the check" if step == "check" else step.split(":", 1)[-1])
    answers = [a for a in state.get("answers") or [] if isinstance(a, dict)]
    sent_back = bool(answers) and answers[-1].get("answer") == "reject" and phase == "work"
    reason = str(state.get("reason") or "")
    return {
        "id": str(state.get("run") or ""),
        "status": status,
        "attempt": attempts,
        "limit": int(limits.get("attempts") or 0) if isinstance(limits.get("attempts"), int) else 0,
        "cost": float(cost) if isinstance(cost, (int, float)) else -1,
        "seconds": round(float(seconds), 1) if isinstance(seconds, (int, float)) else 0,
        "costs": costs,
        "phase": phase,
        "asking": asking[:64],
        "question": str(waiting.get("question") or "")[:400],
        "sentBack": sent_back,
        "needsChoice": status == "paused" and ("--redo" in reason or "--accept" in reason),
        "trial": bool(state.get("trial")),
        "reason": reason[:300],
    }


def loop_status(req: dict) -> dict:
    cwd = project(req)
    state = agentgraph(req, ["loop", "status", run_of(req), "--json", "--project", cwd], cwd=cwd)
    out = summary(state)
    now = doing(state)
    if now is not None:
        out["doing"] = now
    return {"ok": True, "run": out}


# ---------------------------------------------------------------- what a run's agent is doing (its turn's transcript)

SESSION = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
TAIL_BYTES = 256 * 1024
CALLS_KEPT = 6
# The input fields a call's words are made from; the rest (a file's text, a long prompt) stays in the transcript.
CALL_FIELDS = ("file_path", "notebook_path", "path", "url", "command", "pattern", "query", "subagent_type", "skill", "description")


def transcript(session: str, root: Path | None = None) -> Path | None:
    """The transcript of a Claude Code session, `<config>/projects/<folder>/<session>.jsonl` (the newest if two folders hold one), or None."""
    if not SESSION.fullmatch(session or ""):
        return None
    try:
        found = [p for p in ((root or CONFIG) / "projects").glob(f"*/{session}.jsonl") if p.is_file() and not p.is_symlink()]
        return max(found, key=lambda p: p.stat().st_mtime) if found else None
    except OSError:
        return None


def tail_rows(path: Path, size: int = TAIL_BYTES) -> list[dict]:
    """The last rows of a transcript: its last `size` bytes, without the line cut at the start or one still being written."""
    with open(path, "rb") as stream:
        stream.seek(0, os.SEEK_END)
        end = stream.tell()
        stream.seek(max(0, end - size))
        lines = stream.read().split(b"\n")
    if end > size:
        lines = lines[1:]
    rows = []
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def calls_of(rows: list[dict], keep: int = CALLS_KEPT) -> list[dict]:
    """A turn's newest tool calls, oldest first: the tool, the fields its words come from, and running, completed or error.
    Only the agent's own thread: what its subagents do is theirs."""
    calls: dict[str, dict] = {}
    order: list[str] = []
    for row in rows:
        if row.get("isSidechain") or not isinstance(row.get("message"), dict):
            continue
        content = row["message"].get("content")
        for block in content if isinstance(content, list) else []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use" and isinstance(block.get("id"), str) and isinstance(block.get("name"), str):
                given = block.get("input") if isinstance(block.get("input"), dict) else {}
                fields = {k: str(given[k])[:200] for k in CALL_FIELDS if isinstance(given.get(k), (str, int, float)) and not isinstance(given.get(k), bool)}
                if block["id"] not in calls:
                    order.append(block["id"])
                calls[block["id"]] = {"tool": block["name"][:80], "input": fields, "status": "running"}
            elif block.get("type") == "tool_result" and block.get("tool_use_id") in calls:
                calls[block["tool_use_id"]]["status"] = "error" if block.get("is_error") is True else "completed"
    return [calls[i] for i in order[-keep:]]


def doing(state: dict, root: Path | None = None) -> dict | None:
    """The agent of the turn a running run is on and that turn's newest tool calls; None between turns or on the check."""
    cursor = state.get("cursor") if isinstance(state.get("cursor"), dict) else {}
    if state.get("status") != "running" or cursor.get("phase") != "started":
        return None
    session = str(cursor.get("session") or "")
    steps = [s for a in state.get("attempts") or [] if isinstance(a, dict) for s in a.get("steps") or [] if isinstance(s, dict)]
    mine = next((s for s in reversed(steps) if s.get("step") == cursor.get("step") and s.get("session") == session), None)
    agent = str((mine or {}).get("agent") or "")
    if not NAME.fullmatch(agent):
        return None
    path = transcript(session, root)
    try:
        calls = calls_of(tail_rows(path)) if path is not None else []
    except OSError:
        calls = []
    return {"agent": agent, "calls": calls}


def loop_cancel(req: dict) -> dict:
    cwd = project(req)
    agentgraph(req, ["loop", "cancel", run_of(req), "--project", cwd], cwd=cwd)
    return {"ok": True}


def loop_pause(req: dict) -> dict:
    """Asks a run to stop after the step it is on; `loop-resume` goes on from there."""
    cwd = project(req)
    agentgraph(req, ["loop", "pause", run_of(req), "--project", cwd], cwd=cwd)
    return {"ok": True}


def loop_resume(req: dict) -> dict:
    """Goes on with a paused or interrupted run; `choice` redo or accept settles a step whose fate is unknown."""
    cwd = project(req)
    choice = str(req.get("choice") or "")
    if choice not in ("", "redo", "accept"):
        raise Refused("resume with redo, accept or no choice")
    agentgraph(req, ["loop", "resume", run_of(req), *([f"--{choice}"] if choice else []), "--project", cwd], cwd=cwd, timeout=60)
    return {"ok": True}


def loop_answer(req: dict) -> dict:
    cwd = project(req)
    answer = str(req.get("answer") or "")
    if answer not in ("approve", "reject", "stop"):
        raise Refused("answer approve, reject or stop")
    args = ["loop", "answer", run_of(req), answer, "--project", cwd]
    if req.get("note"):
        args += ["--note", str(req["note"])[:2000]]
    agentgraph(req, args, cwd=cwd)
    return {"ok": True}


# ---------------------------------------------------------------- agent files ($.fs cannot delete, so this moves them)


def agent_remove(req: dict) -> dict:
    """Moves `<config>/agents/<name>.md` aside, to removed/, and says where: undo puts it back."""
    name = name_of(req.get("name"))
    target = CONFIG / "agents" / f"{name}.md"
    if not target.is_file():
        raise Refused(f"there is no {target}")
    record = removed_dir() / f"{int(time.time() * 1000)}-{name}"
    record.mkdir(parents=True, exist_ok=False)
    shutil.move(str(target), str(record / "agent.md"))
    (record / "record.json").write_text(json.dumps({"name": name, "file": str(target)}), encoding="utf-8")
    return {"ok": True, "record": record.name}


def agent_restore(req: dict) -> dict:
    rec = str(req.get("record") or "")
    record = removed_dir() / rec
    if not re.fullmatch(r"\d+-[a-z][a-z0-9-]{0,63}", rec) or not (record / "record.json").is_file():
        raise Refused("there is no such removal to undo")
    doc = json.loads((record / "record.json").read_text(encoding="utf-8"))
    name = name_of(doc.get("name"))
    back = CONFIG / "agents" / f"{name}.md"
    if back.exists():
        raise Refused(f"{back} is there again, so the removed copy was kept in {record}")
    back.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(record / "agent.md"), str(back))
    shutil.rmtree(record, ignore_errors=True)
    return {"ok": True, "name": name}


# ---------------------------------------------------------------- blocks: a loop body built from control blocks


BLOCKS_BYTES = 64 * 1024
BLOCK_RUNS = 8


def bk(req: dict, args: list[str], **kw) -> dict:
    """`agentgraph blocks ...`, its refusals said without the command's name in front."""
    try:
        return agentgraph(req, args, **kw)
    except Refused as why:
        raise Refused(str(why).removeprefix("agentgraph blocks: ")) from None


def block_runs(req: dict, fid: str) -> list[dict]:
    """The flow's block runs, newest first (none when the session has no folder or nothing ran yet)."""
    cwd = str(req.get("cwd") or "")
    if not cwd or not Path(cwd).is_dir():
        return []
    try:
        got = bk(req, ["blocks", "list", "--json", "--project", cwd], cwd=cwd)
    except Refused:
        return []  # `blocks list` exits 1 when there are no runs at all
    rows = got.get("value") if isinstance(got.get("value"), list) else []
    out = []
    for r in rows:
        if isinstance(r, dict) and r.get("flow") == fid and isinstance(r.get("run"), str) and RUN_ID.fullmatch(r["run"]):
            out.append({"run": r["run"], "status": str(r.get("status") or "unknown"), "reason": str(r.get("reason") or "")[:200]})
        if len(out) >= BLOCK_RUNS:
            break
    return out


def blocks_read(req: dict) -> dict:
    """A flow's saved blocks (None when there are none), why they cannot be used if so, and its block runs."""
    fid = flow_of(req)
    doc, problem = None, ""
    try:
        doc = bk(req, ["blocks", "show", fid, "--json"])
    except Refused as why:
        if "no blocks are saved" not in str(why):
            problem = str(why)[:400]
    return {"ok": True, "flow": fid, "blocks": doc, "problem": problem, "runs": block_runs(req, fid)}


def blocks_save(req: dict) -> dict:
    """Saves a flow's blocks. agentgraph checks them first (and compiles them against the structure), so blocks that
    cannot run are refused with the reason, and nothing is written."""
    fid = flow_of(req)
    doc = req.get("blocks")
    if not isinstance(doc, dict):
        raise Refused("the blocks are not a JSON object")
    doc = {**doc, "version": 1, "flow": fid}
    raw = json.dumps(doc)
    if len(raw) > BLOCKS_BYTES:
        raise Refused(f"the blocks are too long ({len(raw)} characters; at most {BLOCKS_BYTES})")
    temp = text_file(raw)
    try:
        bk(req, ["blocks", "set", fid, "--file", temp])
    finally:
        os.unlink(temp)
    return blocks_read(req)


def blocks_init(req: dict) -> dict:
    """Saves starter blocks drawn from the flow's path (replacing any): the first agent's turn, then a judge per agent after it."""
    fid = flow_of(req)
    args = ["blocks", "init", fid, "--force"]
    check = str(req.get("check") or "").strip()
    if check:
        args += ["--check", check[:2000]]
    attempts = req.get("attempts")
    if isinstance(attempts, int) and 1 <= attempts <= 50:
        args += ["--attempts", str(attempts)]
    bk(req, args)
    return blocks_read(req)


def blocks_remove(req: dict) -> dict:
    fid = flow_of(req)
    try:
        bk(req, ["blocks", "unset", fid])
    except Refused:
        pass  # there were none
    return blocks_read(req)


def blocks_start(req: dict) -> dict:
    """Starts a run of a flow's saved blocks; agentgraph runs each agent turn as `claude -p --agent NAME`."""
    cwd = project(req)
    fid = flow_of(req)
    goal = str(req.get("goal") or "").strip()
    args = ["blocks", "start", fid, "--host", "claude", "--workdir", cwd, "--project", cwd]
    temp = text_file(goal) if goal else ""
    try:
        got = bk(req, [*args, "--goal-file", temp] if temp else args, cwd=cwd, timeout=60)
    finally:
        if temp:
            os.unlink(temp)
    said = str(got.get("text") or got.get("value") or "").strip()
    run = said.splitlines()[0].strip() if said else ""
    if not RUN_ID.fullmatch(run):
        raise Refused(said[:400] or "agentgraph did not say which run it started")
    return {"ok": True, "run": run}


def blocks_status(req: dict) -> dict:
    """One block run, step by step, as the panel shows it."""
    cwd = project(req)
    run = run_of(req)
    state = bk(req, ["blocks", "status", run, "--json", "--project", cwd], cwd=cwd)
    steps = []
    for s in (state.get("steps") or [])[-80:]:
        if isinstance(s, dict):
            steps.append({k: s[k] for k in ("n", "attempt", "path", "kind", "agent", "verdict", "flow", "outcome", "cost") if k in s})
    totals = state.get("totals") if isinstance(state.get("totals"), dict) else {}
    return {"ok": True, "run": {"run": run, "flow": str(state.get("flow") or ""), "status": str(state.get("status") or "unknown"),
                                "reason": str(state.get("reason") or "")[:400], "goal": str(state.get("goal") or "")[:400],
                                "steps": steps, "totals": totals}}


def blocks_cancel(req: dict) -> dict:
    cwd = project(req)
    run = run_of(req)
    got = bk(req, ["blocks", "cancel", run, "--project", cwd], cwd=cwd)
    return {"ok": True, "run": run, "status": str(got.get("text") or got.get("value") or "requested").strip()[:40]}


FILE_ROOTS = ("plugin", "graph", "project")
FILES_ENTRIES = 200
FILES_BYTES = 64 * 1024
PLUGIN_SHOWN = {"agents", "skills", "README.md", "hooks", "bin"}
HIDDEN_DIRS = {".git", "node_modules", "__pycache__", ".venv"}
# Names the file browser never lists nor reads, whatever the root (matched on the lower-cased name).
HIDDEN_NAMES = (".env*", "opencode.json*", "oh-my-opencode-slim.json*", "*.pem", "*.key", ".npmrc", ".netrc", "*.p12", "*.pfx", "*.sqlite*", "*.db",
                "*sec" + "ret*", "*credentials*", "id_rsa*", "id_ed25519*")


def hidden(name: str) -> bool:
    low = name.lower()
    return name in HIDDEN_DIRS or any(fnmatch.fnmatchcase(low, g) for g in HIDDEN_NAMES)


def files_root(req: dict) -> Path:
    """The folder a root name stands for. `graph` is only looked at, never made."""
    which = req.get("root")
    if which == "plugin":
        return OWN_AGENTS.parent
    if which == "graph":
        return structure(req, make=False)
    if which == "project":
        cwd = req.get("cwd")
        if not isinstance(cwd, str) or not cwd or not Path(cwd).is_absolute() or not Path(cwd).is_dir():
            raise Refused("this session has no project folder")
        return Path(cwd)
    raise Refused(f"no such root: {str(which)[:20]}")


def files_target(req: dict, root: Path) -> tuple[Path, str]:
    """The folder or file a request's `path` names inside `root`: relative, no `..`, no NUL, nothing hidden, and no link
    anywhere on the way (a link is never followed)."""
    raw = req.get("path", "")
    if raw is None:
        raw = ""
    if not isinstance(raw, str) or "\0" in raw or len(raw) > 1000:
        raise Refused("that is not a path in this folder")
    rel = raw.replace("\\", "/").strip("/") if not raw.startswith("/") else None
    if rel is None or re.match(r"[A-Za-z]:", raw):
        raise Refused("the path must be relative to the folder")
    parts = [x for x in rel.split("/") if x not in ("", ".")]
    if ".." in parts:
        raise Refused("the path may not go up a folder")
    target = root
    for i, part in enumerate(parts):
        if hidden(part) or (i == 0 and req.get("root") == "plugin" and part not in PLUGIN_SHOWN):
            raise Refused("that file is not shown")
        target = target / part
        if target.is_symlink():
            raise Refused("links are not followed")
    if not within(root, target):
        raise Refused("that path leads outside the folder")
    return target, "/".join(parts)


def files_list(req: dict) -> dict:
    """One folder of a root, read only: folders first, then files, at most 200."""
    root = files_root(req)
    target, rel = files_target(req, root)
    out = {"ok": True, "root": req["root"], "path": rel, "entries": []}
    if not target.is_dir():
        if req["root"] == "graph" and not rel:
            return out  # a graph with no team written yet has no folder, and none is made
        raise Refused("that is not a folder")
    rows = []
    try:
        for child in target.iterdir():
            name = child.name
            if hidden(name) or child.is_symlink() or (not rel and req["root"] == "plugin" and name not in PLUGIN_SHOWN):
                continue
            path = f"{rel}/{name}" if rel else name
            try:
                if child.is_dir():
                    rows.append({"name": name, "path": path, "kind": "dir", "size": 0})
                elif child.is_file():
                    rows.append({"name": name, "path": path, "kind": "file", "size": child.stat().st_size})
            except OSError:
                continue
    except OSError as why:
        raise Refused(f"cannot read that folder: {type(why).__name__}") from None
    rows.sort(key=lambda r: (r["kind"] != "dir", r["name"].lower()))
    out["entries"] = rows[:FILES_ENTRIES]
    return out


def files_read(req: dict) -> dict:
    """One text file of a root, read only, at most 64 KiB; a folder, a link, a hidden name or a binary file is refused."""
    root = files_root(req)
    target, rel = files_target(req, root)
    if not rel or not target.is_file():
        raise Refused("that is not a file")
    try:
        size = target.stat().st_size
        with target.open("rb") as fh:
            data = fh.read(FILES_BYTES + 1)
    except OSError as why:
        raise Refused(f"cannot read that file: {type(why).__name__}") from None
    truncated = len(data) > FILES_BYTES
    data = data[:FILES_BYTES]
    if b"\0" in data:
        raise Refused("that is not a text file")
    text = None
    for cut in range(4 if truncated else 1):  # a cut can end inside one character
        try:
            text = (data[: len(data) - cut] if cut else data).decode("utf-8")
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        raise Refused("that is not a text file")
    return {"ok": True, "root": req["root"], "path": rel, "size": size, "truncated": truncated, "text": text}


OPS = {
    "sync": sync,
    "loop-start": loop_start,
    "loop-status": loop_status,
    "loop-cancel": loop_cancel,
    "loop-answer": loop_answer,
    "loop-resume": loop_resume,
    "loop-pause": loop_pause,
    "agent-remove": agent_remove,
    "agent-restore": agent_restore,
    "blocks-read": blocks_read,
    "blocks-save": blocks_save,
    "blocks-init": blocks_init,
    "blocks-remove": blocks_remove,
    "blocks-start": blocks_start,
    "blocks-status": blocks_status,
    "blocks-cancel": blocks_cancel,
    "files-list": files_list,
    "files-read": files_read,
}


def main() -> int:
    global CONFIG
    try:
        req = json.loads(sys.stdin.read() or "{}")
        if not isinstance(req, dict) or req.get("op") not in OPS:
            raise Refused(f"no such change: {str(req.get('op') if isinstance(req, dict) else req)[:40]}")
        if isinstance(req.get("config"), str) and Path(req["config"]).is_absolute():
            CONFIG = Path(req["config"])
        answer = OPS[req["op"]](req)
    except Refused as why:
        answer = {"ok": False, "error": str(why)[:600]}
    except (OSError, ValueError, TypeError, KeyError) as why:
        answer = {"ok": False, "error": f"{type(why).__name__}: {str(why)[:400]}"}
    json.dump(answer, sys.stdout, separators=(",", ":"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
