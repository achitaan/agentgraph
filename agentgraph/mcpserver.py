"""The toolkit's commands as MCP tools: `agentgraph mcp` (stdio). One server for every host that speaks MCP (Claude Code through the
plugin in this repository; Codex, Cursor and others by pointing their MCP settings at the same command).

Each tool runs one `agentgraph` command in a child process (`python -P -m agentgraph.cli ARGS`, the launcher's own table), in the
project folder, and answers with what it printed and its exit status. Nothing is decided here: the commands keep every rule they have
on the command line (locks, refusals, the checker), and the tool result is only their output.

Tools:

- `agentgraph`: any command, as a list of arguments (`["check", "--task", "t1"]`). The live views (no arguments, `serve`, `--demo`)
  are refused: they never end, and a tool call must.
- `graph_check`, `task_status`: the task graph's checker and its resume view.
- `loop_start`, `blocks_start`, `run_status`, `run_cancel`: run a drawn loop or a blocks program and follow it. A run started here is
  detached (it outlives the tool call) and runs its agent turns on the host in `AGENTGRAPH_HOST` (the plugin sets `claude`).

The project folder is the tool's `project` argument, else `$CLAUDE_PROJECT_DIR`, else the server's working folder. The protocol is
JSON-RPC 2.0, one message per line on stdin and stdout (MCP's stdio transport); stderr is for the server's own notes.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
NAME = "agentgraph"
VERSION = "0.1.0"
PROTOCOLS = ("2025-06-18", "2025-03-26", "2024-11-05")
TIMEOUT = 300
OUTPUT_LIMIT = 60_000
NEVER_ENDS = ("serve",)

_PROJECT = {"type": "string", "description": "the project folder (default: the session's project)"}
TOOLS = [
    {"name": "agentgraph",
     "description": "Run one agentgraph command, exactly as `agentgraph ARGS` on the command line, in the project folder. Use it for every "
                    "command the agentgraph rules name (check, record, feedback, signals, graph set, status, loop, blocks, flow, cost, "
                    "route, ...). The live views (no arguments, serve) are refused.",
     "inputSchema": {"type": "object", "properties": {
         "args": {"type": "array", "items": {"type": "string"}, "minItems": 1, "description": "the arguments after `agentgraph`"},
         "stdin": {"type": "string", "description": "text for the command's standard input (for --stdin or `-` file arguments)"},
         "project": _PROJECT}, "required": ["args"], "additionalProperties": False}},
    {"name": "graph_check",
     "description": "Validate the task graph files (.opencode/graph/<task>.json) and print every problem; exit 0 when the graph is valid.",
     "inputSchema": {"type": "object", "properties": {"task": {"type": "string", "description": "the task name (recommended)"},
                                                      "project": _PROJECT}, "additionalProperties": False}},
    {"name": "task_status",
     "description": "Read-only resume view of one task graph: which nodes are ready, running (live, quiet, orphan), returned or stale.",
     "inputSchema": {"type": "object", "properties": {"task": {"type": "string"}, "project": _PROJECT},
                     "required": ["task"], "additionalProperties": False}},
    {"name": "loop_start",
     "description": "Start a saved loop of a drawn flow (`agentgraph loop start`): code runs the agent, runs the check and counts attempts "
                    "until the check passes or a limit stops it. Returns the run id; follow it with run_status.",
     "inputSchema": {"type": "object", "properties": {"flow": {"type": "string"}, "goal": {"type": "string"},
                                                      "workdir": {"type": "string"}, "project": _PROJECT},
                     "required": ["flow"], "additionalProperties": False}},
    {"name": "blocks_start",
     "description": "Start the saved blocks program of a flow (`agentgraph blocks start`): agent turns, judges, checks, branches, parallel "
                    "lanes, for-each, escalation and flow calls, repeated until the check passes. Returns the run id.",
     "inputSchema": {"type": "object", "properties": {"flow": {"type": "string"}, "goal": {"type": "string"},
                                                      "workdir": {"type": "string"}, "project": _PROJECT},
                     "required": ["flow"], "additionalProperties": False}},
    {"name": "run_status",
     "description": "How a loop or blocks run stands (no run: the list of runs).",
     "inputSchema": {"type": "object", "properties": {"kind": {"type": "string", "enum": ["loop", "blocks"]}, "run": {"type": "string"},
                                                      "project": _PROJECT}, "required": ["kind"], "additionalProperties": False}},
    {"name": "run_cancel",
     "description": "Stop a loop or blocks run.",
     "inputSchema": {"type": "object", "properties": {"kind": {"type": "string", "enum": ["loop", "blocks"]}, "run": {"type": "string"},
                                                      "project": _PROJECT}, "required": ["kind", "run"], "additionalProperties": False}},
]


class ToolError(Exception):
    pass


def project_dir(given=None, env=None) -> Path:
    env = os.environ if env is None else env
    folder = Path(given or env.get("CLAUDE_PROJECT_DIR") or os.getcwd()).expanduser()
    if not folder.is_dir():
        raise ToolError(f"the project folder {folder} does not exist")
    return folder.absolute()


def _strings(value, what: str) -> list[str]:
    if not isinstance(value, list) or not value or not all(isinstance(v, str) for v in value):
        raise ToolError(f"{what} must be a non-empty list of strings")
    return value


def command_for(name: str, arguments: dict) -> tuple[list[str], str | None]:
    """(the agentgraph arguments, stdin) a tool call stands for; ToolError when the call cannot be run."""
    a = arguments if isinstance(arguments, dict) else {}
    text = lambda key: a.get(key) if isinstance(a.get(key), str) and a.get(key) else None  # noqa: E731
    if name == "agentgraph":
        args = _strings(a.get("args"), "args")
        live = args[0] in NEVER_ENDS or (args[0].startswith("-") and not (args[0] == "--home" and len(args) >= 3))
        if live or args[:2] == ["node", "wait"] or ("--wait" in args and args[0] in ("loop", "blocks", "node")):
            raise ToolError("this command does not end on its own (a live view, a server, or a --wait run): run it in a terminal instead")
        return args, a.get("stdin") if isinstance(a.get("stdin"), str) else None
    if name == "graph_check":
        return ["check", *(["--task", text("task")] if text("task") else [])], None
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


def call(name: str, arguments: dict, runner=run) -> dict:
    try:
        args, stdin = command_for(name, arguments)
        project = project_dir((arguments or {}).get("project") if isinstance(arguments, dict) else None)
    except ToolError as exc:
        return {"content": [{"type": "text", "text": str(exc)}], "isError": True}
    done = runner(args, stdin, project)
    parts = [f"$ agentgraph {' '.join(args)}", f"exit: {done['code'] if done['code'] is not None else 'none'}"]
    if done["out"].strip():
        parts.append(_clip(done["out"].rstrip()))
    if done["err"].strip():
        parts.append("stderr:\n" + _clip(done["err"].rstrip()))
    return {"content": [{"type": "text", "text": "\n".join(parts)}], "isError": done["code"] not in (0,)}


def handle(message: dict, runner=run) -> dict | None:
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
                  "instructions": "The agentgraph toolkit: task graphs checked by code, loops and blocks run by a controller. Use the "
                                  "`agentgraph` tool wherever the agentgraph rules say to run `agentgraph ARGS`."}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        if not isinstance(params, dict) or not isinstance(params.get("name"), str):
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "tools/call needs a name"}}
        if params["name"] not in {tool["name"] for tool in TOOLS}:
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": f"unknown tool {params['name']!r}"}}
        result = call(params["name"], params.get("arguments") or {}, runner)
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def serve(stdin=None, stdout=None, runner=run) -> int:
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
            answer = [a for a in (handle(m, runner) for m in message) if a] if isinstance(message, list) else handle(message, runner)
        if answer:
            stdout.write(json.dumps(answer, ensure_ascii=False) + "\n")
            stdout.flush()
    return 0


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
        sys.stdout.reconfigure(encoding="utf-8")
    return serve()


if __name__ == "__main__":
    sys.exit(main())
