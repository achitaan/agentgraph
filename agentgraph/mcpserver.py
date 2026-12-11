"""The toolkit's commands as MCP tools: `agentgraph mcp` (stdio). One server for every host that speaks MCP (Claude Code through the
plugin in this repository; Codex, Cursor and others by pointing their MCP settings at the same command).

Each tool runs one `agentgraph` command in a child process (`python -P -m agentgraph.cli ARGS`, the launcher's own table), in the
project folder, and answers with what it printed and its exit status. Nothing is decided here: the commands keep every rule they have
on the command line (locks, refusals, the checker), and the tool result is only their output.

Tools:

- `agentgraph`: any command, as a list of arguments (`["check", "--task", "t1"]`). What would not end on its own is refused, for a
  tool call must: `serve`, a run followed in the foreground (`--wait`, or a prefix of it, on `loop`, `blocks` and `node run`; the
  controllers' own `loop run`, `blocks run` and `node drive`), `node wait` and `loop supervise` (`never_ends`). It is judged on
  what the launcher would run, so a verb's spelling (`view serve`, `run loop start F --wait`) is refused as well. The viewer is
  not: with no terminal it draws one frame and ends.
- `graph_check`, `task_status`: the task graph's checker and its resume view.
- `loop_start`, `blocks_start`, `run_status`, `run_cancel`: run a drawn loop or a blocks program and follow it. A run started here is
  detached (it outlives the tool call) and runs its agent turns on the host in `AGENTGRAPH_HOST` (the plugin sets `claude`).

- `route`: the routing table (`agentgraph route --json`), read only.

The project folder is the tool's `project` argument, else `$CLAUDE_PROJECT_DIR`, else the server's working folder.

Two switches narrow what a client may do (the default, full mode, is for the trusted Claude Code plugin):

- `--read-only`: serve only `graph_check` (always with `--no-history`, so it writes nothing), `task_status`, `run_status` and `route`.
  `tools/list` shows only those and `tools/call` refuses every other tool, whatever the client sends.
- `--root DIR` (or `$AGENTGRAPH_MCP_ROOT`): pin the project folder. An omitted `project` means DIR; a `project` (and a `workdir`) must
  resolve inside DIR, symlinks and `..` included. It pins the folder of a call, not the paths inside the generic `agentgraph` tool's
  arguments, so under `--root` that tool is refused unless the server is also started with `--allow-raw-args` (its arguments are then the
  client's own responsibility: pair `--root` with `--read-only` for a client you do not trust). The specific tools stay available.

The protocol is JSON-RPC 2.0, one message per line on stdin and stdout (MCP's stdio transport); stderr is for the server's own notes.
"""
from __future__ import annotations

import argparse
import contextlib
import importlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path

from . import cli

REPO = Path(__file__).resolve().parent.parent
NAME = "agentgraph"
VERSION = "0.1.0"
PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")
TIMEOUT = 300
OUTPUT_LIMIT = 60_000
NEVER_ENDS = ("serve",)  # a server: it never ends on its own
# The run commands: module -> (the parser's subcommand field, the subcommands that run until the run ends). Any of their
# subcommands given --wait does too.
FOREGROUND = {
    "agentgraph.looprun": ("command", ("run", "supervise")),
    "agentgraph.blocks": ("cmd", ("run",)),
    "agentgraph.noderun": ("command", ("drive", "wait")),
}

_READ_ONLY = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True}
_MUTATING = {"readOnlyHint": False, "destructiveHint": False}
_WRITES_HISTORY = {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True}  # a full-mode check records .history
_PROJECT = {"type": "string", "description": "the project folder (default: the session's project)"}
TOOLS = [
    {"name": "agentgraph",
     "annotations": _MUTATING,
     "description": "Run one agentgraph command, exactly as `agentgraph ARGS` on the command line, in the project folder. Use it for every "
                    "command the agentgraph rules name (check, record, feedback, signals, graph set, status, loop, blocks, flow, cost, "
                    "route, ...). What would not end on its own (serve, --wait runs, node wait) is refused.",
     "inputSchema": {"type": "object", "properties": {
         "args": {"type": "array", "items": {"type": "string"}, "minItems": 1, "description": "the arguments after `agentgraph`"},
         "stdin": {"type": "string", "description": "text for the command's standard input (for --stdin or `-` file arguments)"},
         "project": _PROJECT}, "required": ["args"], "additionalProperties": False}},
    {"name": "graph_check",
     "annotations": _WRITES_HISTORY,
     "description": "Validate the task graph files (.opencode/graph/<task>.json) and print every problem; exit 0 when the graph is valid.",
     "inputSchema": {"type": "object", "properties": {"task": {"type": "string", "description": "the task name (recommended)"},
                                                      "project": _PROJECT}, "additionalProperties": False}},
    {"name": "task_status",
     "annotations": _READ_ONLY,
     "description": "Read-only resume view of one task graph: which nodes are ready, running (live, quiet, orphan), returned or stale.",
     "inputSchema": {"type": "object", "properties": {"task": {"type": "string"}, "project": _PROJECT},
                     "required": ["task"], "additionalProperties": False}},
    {"name": "loop_start",
     "annotations": _MUTATING,
     "description": "Start a saved loop of a drawn flow (`agentgraph loop start`): code runs the agent, runs the check and counts attempts "
                    "until the check passes or a limit stops it. Returns the run id; follow it with run_status.",
     "inputSchema": {"type": "object", "properties": {"flow": {"type": "string"}, "goal": {"type": "string"},
                                                      "workdir": {"type": "string"}, "project": _PROJECT},
                     "required": ["flow"], "additionalProperties": False}},
    {"name": "blocks_start",
     "annotations": _MUTATING,
     "description": "Start the saved blocks program of a flow (`agentgraph blocks start`): agent turns, judges, checks, branches, parallel "
                    "lanes, for-each, escalation and flow calls, repeated until the check passes. Returns the run id.",
     "inputSchema": {"type": "object", "properties": {"flow": {"type": "string"}, "goal": {"type": "string"},
                                                      "workdir": {"type": "string"}, "project": _PROJECT},
                     "required": ["flow"], "additionalProperties": False}},
    {"name": "run_status",
     "annotations": _READ_ONLY,
     "description": "How a loop or blocks run stands (no run: the list of runs).",
     "inputSchema": {"type": "object", "properties": {"kind": {"type": "string", "enum": ["loop", "blocks"]}, "run": {"type": "string"},
                                                      "project": _PROJECT}, "required": ["kind"], "additionalProperties": False}},
    {"name": "route",
     "annotations": _READ_ONLY,
     "description": "Read-only routing table (`agentgraph route --json`): every agent, its group, pool, escalation and when to use it.",
     "inputSchema": {"type": "object", "properties": {"project": _PROJECT}, "additionalProperties": False}},
    {"name": "run_cancel",
     "annotations": {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": True},
     "description": "Stop a loop or blocks run.",
     "inputSchema": {"type": "object", "properties": {"kind": {"type": "string", "enum": ["loop", "blocks"]}, "run": {"type": "string"},
                                                      "project": _PROJECT}, "required": ["kind", "run"], "additionalProperties": False}},
]
READ_ONLY_TOOLS = ("graph_check", "task_status", "run_status", "route")


def tools_list(read_only: bool = False) -> list[dict]:
    """The tools a server in this mode offers. In read-only mode `graph_check` is truly read only (it runs with --no-history)."""
    if not read_only:
        return TOOLS
    return [{**tool, "annotations": _READ_ONLY} for tool in TOOLS if tool["name"] in READ_ONLY_TOOLS]


class ToolError(Exception):
    pass


def pinned_root(value) -> Path | None:
    """The folder `--root` / AGENTGRAPH_MCP_ROOT names, resolved; ToolError when it is not an existing folder."""
    if not value:
        return None
    try:
        folder = Path(value).expanduser().resolve(strict=True)
    except (OSError, RuntimeError):
        raise ToolError(f"the root {value} does not exist") from None
    if not folder.is_dir():
        raise ToolError(f"the root {value} is not a folder")
    return folder


def _inside(folder: Path, root: Path, what: str) -> Path:
    resolved = folder.expanduser().resolve()
    if not resolved.is_relative_to(root):
        raise ToolError(f"the {what} {folder} is outside the pinned root")
    return resolved


def project_dir(given=None, env=None, root: Path | None = None) -> Path:
    env = os.environ if env is None else env
    if root is not None:
        root = Path(root).expanduser().resolve()
        if given:
            raw = Path(given).expanduser()
            folder = _inside(raw if raw.is_absolute() else root / raw, root, "project folder")
        else:
            folder = root
    else:
        folder = Path(given or env.get("CLAUDE_PROJECT_DIR") or os.getcwd()).expanduser()
    if not folder.is_dir():
        raise ToolError(f"the project folder {folder} does not exist")
    return folder if root is not None else folder.absolute()


def _strings(value, what: str) -> list[str]:
    if not isinstance(value, list) or not value or not all(isinstance(v, str) for v in value):
        raise ToolError(f"{what} must be a non-empty list of strings")
    return value


def _parsed(module: str, args: list[str]):
    """What MODULE's own argument parser makes of ARGS, or None when it refuses them or only prints its help (the command ends
    there). Its messages are swallowed: nothing runs, only the parser."""
    parser = importlib.import_module(module)._parser()
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return parser.parse_args(args)
    except SystemExit:
        return None


def never_ends(args: list[str]) -> bool:
    """True when `agentgraph ARGS` would not end on its own under this server (no terminal, empty stdin): a server, a run followed
    in the foreground (`--wait`, the controllers' own `loop run`, `blocks run`, `node drive`), `node wait`, or `loop supervise`.

    Judged on what the launcher would run (cli.resolve), so a verb's spelling (`view serve`, `run loop start F --wait`,
    `graph node wait`) is judged as the one-word one; and, for the run commands, on what their own parser makes of the words,
    so `--wa` or `--wai` (argparse takes a prefix that names one option) counts as `--wait`. The viewer is not refused: with no
    terminal it draws one frame and ends."""
    module, rest = cli.resolve(args)
    if module == cli.DEFAULT_MODULE:
        if rest[:1] != ["node"]:
            return False  # the viewer (one frame when its output is not a terminal, as here), handoff, review-copy
        module, rest = "agentgraph.noderun", rest[1:]  # the viewer hands `node ...` to noderun (agentgraph/__main__.py)
    if module in {cli.COMMANDS[name][0] for name in NEVER_ENDS}:
        # the server's parser is not exposed; its only option that ends is the help (-h, or --help or a prefix of it)
        return not any(word == "-h" or len(word) >= 3 and "--help".startswith(word) for word in rest)
    if module not in FOREGROUND:
        return False
    parsed = _parsed(module, rest)
    if parsed is None:
        return False
    field, always = FOREGROUND[module]
    return getattr(parsed, field, None) in always or getattr(parsed, "wait", False) is True


def command_for(name: str, arguments: dict, read_only: bool = False) -> tuple[list[str], str | None]:
    """(the agentgraph arguments, stdin) a tool call stands for; ToolError when the call cannot be run."""
    a = arguments if isinstance(arguments, dict) else {}
    if read_only and name not in READ_ONLY_TOOLS:
        raise ToolError(f"tool {name!r} is disabled in read-only mode")
    text = lambda key: a.get(key) if isinstance(a.get(key), str) and a.get(key) else None  # noqa: E731
    if name == "agentgraph":
        args = _strings(a.get("args"), "args")
        if never_ends(args):
            raise ToolError("this command does not end on its own (a server, a run followed in the foreground, or a wait on one): run it in a terminal instead")
        return args, a.get("stdin") if isinstance(a.get("stdin"), str) else None
    if name == "graph_check":
        return ["check", *(["--no-history"] if read_only else []), *(["--task", text("task")] if text("task") else [])], None
    if name == "route":
        return ["route", "--json"], None
    if name == "task_status":
        if not text("task"):
            raise ToolError("task is required")
        return ["status", "--task", text("task")], None
    if name in ("loop_start", "blocks_start"):
        if not text("flow"):
            raise ToolError("flow is required")
        args = ["loop" if name == "loop_start" else "blocks", "start", text("flow")]
        if text("goal"):
            args += ["--goal", text("goal")]
        if text("workdir"):
            args += ["--workdir", text("workdir")]
        return args, None
    if name in ("run_status", "run_cancel"):
        kind = a.get("kind")
        if kind not in ("loop", "blocks"):
            raise ToolError("kind must be loop or blocks")
        if name == "run_cancel":
            if not text("run"):
                raise ToolError("run is required")
            return [kind, "cancel", text("run")], None
        return ([kind, "status", text("run")] if text("run") else [kind, "list"]), None
    raise ToolError(f"unknown tool {name!r}")


def run(args: list[str], stdin: str | None, project: Path, timeout: float = TIMEOUT) -> dict:
    env = {**os.environ, "PYTHONPATH": str(REPO) + (os.pathsep + os.environ["PYTHONPATH"] if os.environ.get("PYTHONPATH") else "")}
    if not env.get("AGENTGRAPH_HOST") and env.get("CLAUDE_PLUGIN_ROOT"):  # started by the Claude Code plugin
        env["AGENTGRAPH_HOST"] = "claude"
    try:
        done = subprocess.run([sys.executable, "-P", "-m", "agentgraph.cli", *args], cwd=project, env=env, input=stdin if stdin is not None else "",
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        return {"code": None, "out": "", "err": f"the command did not end within {timeout:g} seconds and was stopped"}
    except OSError as exc:
        return {"code": None, "out": "", "err": f"the command could not be started: {exc}"}
    return {"code": done.returncode, "out": done.stdout, "err": done.stderr}


def _clip(text: str) -> str:
    return text if len(text) <= OUTPUT_LIMIT else text[:OUTPUT_LIMIT] + f"\n[... {len(text) - OUTPUT_LIMIT} more characters cut]"


RAW_REFUSED = ("the `agentgraph` tool is refused while the server is pinned with --root: its arguments may name paths the root cannot check. "
               "Use a specific tool (graph_check, task_status, loop_start, blocks_start, run_status, route, run_cancel), or start the server "
               "with --allow-raw-args as well to allow it")


def call(name: str, arguments: dict, runner=run, read_only: bool = False, root: Path | None = None, allow_raw: bool = False) -> dict:
    if name == "agentgraph" and root is not None and not allow_raw:  # `--root` cannot check the paths inside the raw `args`
        return {"content": [{"type": "text", "text": RAW_REFUSED}], "isError": True}
    try:
        args, stdin = command_for(name, arguments, read_only)
        a = arguments if isinstance(arguments, dict) else {}
        project = project_dir(a.get("project") if isinstance(a.get("project"), str) else None, root=root)
        if root is not None and isinstance(a.get("workdir"), str) and a["workdir"]:
            _inside(project / a["workdir"], Path(root).expanduser().resolve(), "workdir")
    except ToolError as exc:
        return {"content": [{"type": "text", "text": str(exc)}], "isError": True}
    done = runner(args, stdin, project)
    parts = [f"$ agentgraph {' '.join(args)}", f"exit: {done['code'] if done['code'] is not None else 'none'}"]
    if done["out"].strip():
        parts.append(_clip(done["out"].rstrip()))
    if done["err"].strip():
        parts.append("stderr:\n" + _clip(done["err"].rstrip()))
    return {"content": [{"type": "text", "text": "\n".join(parts)}], "isError": done["code"] not in (0,)}


def handle(message: dict, runner=run, read_only: bool = False, root: Path | None = None, allow_raw: bool = False) -> dict | None:
    """The answer to one JSON-RPC message, or None for a notification."""
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
        return {"jsonrpc": "2.0", "id": message.get("id") if isinstance(message, dict) else None,
                "error": {"code": -32600, "message": "invalid request"}}
    method, params, mid = message["method"], message.get("params") or {}, message.get("id")
    if "id" not in message:
        return None  # notifications/initialized, notifications/cancelled, ...
    if method == "initialize":
        asked = params.get("protocolVersion") if isinstance(params, dict) else None
        result = {"protocolVersion": asked if asked in PROTOCOLS else PROTOCOLS[0], "capabilities": {"tools": {"listChanged": False}},
                  "serverInfo": {"name": NAME, "version": VERSION},
                  "instructions": (
                      "The agentgraph toolkit, read-only: `graph_check` validates a task graph without writing anything, `task_status` "
                      "and `run_status` show where a task or a run stands, `route` lists the agents and when to use each. Nothing here "
                      "starts, changes or stops anything." if read_only else
                      "The agentgraph toolkit: task graphs checked by code, loops and blocks run by a controller. Use the "
                      "`agentgraph` tool wherever the agentgraph rules say to run `agentgraph ARGS`.")}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": tools_list(read_only)}
    elif method == "tools/call":
        if not isinstance(params, dict) or not isinstance(params.get("name"), str):
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "tools/call needs a name"}}
        if params["name"] not in {tool["name"] for tool in tools_list(read_only)}:
            what = "is disabled in read-only mode" if read_only and params["name"] in {tool["name"] for tool in TOOLS} else "is unknown"
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": f"tool {params['name']!r} {what}"}}
        result = call(params["name"], params.get("arguments") or {}, runner, read_only, root, allow_raw)
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def serve(stdin=None, stdout=None, runner=run, read_only: bool = False, root: Path | None = None, allow_raw: bool = False) -> int:
    stdin = stdin or sys.stdin
    stdout = stdout or sys.stdout
    for line in stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
        except ValueError:
            answer = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
        else:
            answer = [a for a in (handle(m, runner, read_only, root, allow_raw) for m in message) if a] if isinstance(message, list) else handle(message, runner, read_only, root, allow_raw)
        if answer:
            stdout.write(json.dumps(answer, ensure_ascii=False) + "\n")
            stdout.flush()
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    parser = argparse.ArgumentParser(prog="agentgraph mcp", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--read-only", action="store_true", help="serve only graph_check, task_status, run_status and route")
    parser.add_argument("--root", metavar="DIR", help="pin the project folder (default: $AGENTGRAPH_MCP_ROOT)")
    parser.add_argument("--allow-raw-args", action="store_true",
                        help="with --root: still serve the generic `agentgraph` tool, whose raw arguments the root cannot check")
    options = parser.parse_args(args)
    try:
        root = pinned_root(options.root or os.environ.get("AGENTGRAPH_MCP_ROOT"))
    except ToolError as exc:
        print(f"agentgraph mcp: {exc}", file=sys.stderr)
        return 2
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    return serve(read_only=options.read_only, root=root, allow_raw=options.allow_raw_args)


if __name__ == "__main__":
    sys.exit(main())
