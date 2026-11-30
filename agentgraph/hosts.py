"""Which host runs an agent turn: OpenCode or Claude Code. The engine (the loop controller, the blocks engine, the node runner) talks to
a host only through an executor; this module picks one.

    host = hosts.default_host()                  # $AGENTGRAPH_HOST, else claude inside a Claude Code session, else opencode
    executor = hosts.executor_for(host)          # OpenCodeExecutor or ClaudeCodeExecutor
    executor = hosts.from_spec(spec)             # the executor a run record names (`definition.json` "executor")

`opencode` stays the default everywhere it was the default before, so nothing changes for an OpenCode setup. `claude` is picked when
`AGENTGRAPH_HOST=claude` is set (the Claude Code plugin's MCP server sets it) or when the command runs inside a Claude Code session
(`CLAUDECODE=1`) and `AGENTGRAPH_HOST` is not set.
"""
from __future__ import annotations

import os

HOSTS = ("opencode", "claude")
ALIASES = {"claude-code": "claude", "claudecode": "claude", "cc": "claude", "oc": "opencode"}


class HostError(Exception):
    pass


def normalize(name: str | None) -> str | None:
    if name is None:
        return None
    name = ALIASES.get(name.strip().lower(), name.strip().lower())
    if name not in HOSTS:
        raise HostError(f"unknown host {name!r} (one of: {', '.join(HOSTS)})")
    return name


def default_host(env=None) -> str:
    env = os.environ if env is None else env
    raw = env.get("AGENTGRAPH_HOST")
    if raw:
        return normalize(raw)
    if env.get("CLAUDECODE") == "1":
        return "claude"
    return "opencode"


TURN_ENV = "AGENTGRAPH_TURN"  # set in the environment of every Claude Code agent turn a run sends


def nested_refusal(env=None) -> str:
    """Why a run may not start here, or "": a run is never started from inside an agent turn of another run (an agent with every
    permission could otherwise start runs of its own, through the MCP tools or the launcher)."""
    env = os.environ if env is None else env
    return "a run cannot be started from inside an agent turn of another run" if env.get(TURN_ENV) else ""


def agent_refusal(executor, agents) -> str:
    """Why the executor's host cannot run one of these agents, or "" (an executor without the check accepts every agent)."""
    check = getattr(executor, "refuse_agents", None)
    return check(sorted(set(agents))) if callable(check) else ""


def executor_for(host: str | None = None, *, executable=None, scratch=None, db=None, **options):
    """A ready executor for `host` (default: `default_host()`). `executable`, `scratch` and `db` keep their OpenCode meaning; the
    Claude Code executor takes `executable` and the options of `ClaudeCodeExecutor`."""
    host = normalize(host) or default_host()
    if host == "claude":
        from . import claudecode
        if scratch or db:
            raise HostError("--scratch and --db are OpenCode's (a scratch config, its database); they do not apply to --host claude")
        try:
            return claudecode.ClaudeCodeExecutor(executable, **options)
        except claudecode.ClaudeError as exc:
            raise HostError(f"the claude CLI cannot be used: {exc}") from None
    from . import bench, looprun
    try:
        return looprun.OpenCodeExecutor(executable, bench.open_scratch(scratch) if scratch else None, db)
    except (bench.BenchError, looprun.LoopError) as exc:
        raise HostError(f"the opencode CLI cannot be used: {exc}") from None


def new_session(executor) -> str:
    """A session id the executor's host accepts, chosen before the turn is sent."""
    make = getattr(executor, "new_session", None)
    if callable(make):
        return make()
    from . import looprun
    return looprun.new_session_id()
