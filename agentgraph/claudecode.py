"""Claude Code as a host: the executor that runs one agent turn with the `claude` CLI, and the readers of its session transcripts.

The loop controller (`agentgraph.looprun`) and the blocks engine (`agentgraph.blocks`) talk to an agent only through an executor:
`attempt(agent=, session=, first=, title=, message=, timeout=, env=, cwd=, auto=, poll=)`, `env(workdir)`, `spec()`, and for a run that
is picked up after a restart `mark(session)`, `last_user(session)` and `reconcile(...)`. `ClaudeCodeExecutor` gives that interface on
Claude Code, so a drawn loop or a blocks program runs there unchanged:

    claude -p --output-format stream-json --verbose --permission-mode MODE (--session-id ID | --resume ID) [--agent A] [--model M]
           [--plugin-dir DIR]

The message goes on stdin, the process leads its own process group and is stopped at the turn's time limit or on a cancel, exactly as
the OpenCode executor does. A Claude Code session id is a UUID, chosen here in advance (`new_session`) and written to the run record
before the process starts. The turn's reply is the `result` event's text (the last assistant message), its cost is what this turn added
(`model_usage_since_last_result`, else the session's running total less what was seen before), and the agent's "PASS" is never read as a
pass: only the controller's check decides that.

Permissions: a headless turn cannot ask anybody. Without `allow_asks` the turn runs with `--permission-mode acceptEdits` (file edits are
allowed, anything else that would ask is refused); with `allow_asks` it runs with `bypassPermissions` (run it in a folder you can afford
to lose). Both can be changed in the executor spec (`permission_mode`, `auto_permission_mode`).

Agents: `--agent NAME` picks one of the agents Claude Code knows (`~/.claude/agents/`, the project's `.claude/agents/`, or a plugin's).
The plugin in this repository ships the toolkit's roster (see `agentgraph.claudeexport`). `plugin_dir` (default `$AGENTGRAPH_CLAUDE_PLUGIN_DIR`,
else this checkout, which is the plugin's root; `none` for no folder) is loaded for the turn with `--plugin-dir`, so the roster's agents
resolve whether or not the plugin is installed (loading an installed plugin a second time is harmless). `agent_prefix` (default
`$AGENTGRAPH_CLAUDE_AGENT_PREFIX`, else none: a bare name finds a plugin's agent) is put before every name.

Transcripts: `<config>/projects/<encoded cwd>/<session>.jsonl`, where `<config>` is `$CLAUDE_CONFIG_DIR` or `~/.claude`. They are read
only, to count the prompts a session holds before a send and to tell after a restart whether a send landed (`reconcile`).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import time
import uuid
from pathlib import Path

from . import osproc

REPO = Path(__file__).resolve().parent.parent  # the toolkit's folder, which is also the Claude Code plugin's root

SESSION = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
AGENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*(:[A-Za-z0-9][A-Za-z0-9_.-]*)?")
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._\[\]-]*")
PERMISSION_MODES = ("acceptEdits", "auto", "bypassPermissions", "default", "dontAsk", "plan")
FINISHED_STOPS = ("end_turn", "stop_sequence")
KIND = "claude"


class ClaudeError(Exception):
    pass


def config_dir(env=None) -> Path:
    env = os.environ if env is None else env
    raw = env.get("CLAUDE_CONFIG_DIR")
    return Path(raw).expanduser() if raw else Path.home() / ".claude"


def executable_path(executable: str | None = None, env=None) -> str:
    """The `claude` CLI: the given path, `$CLAUDE_CLI`, the usual install places, then PATH. Always returned as an absolute path."""
    env = os.environ if env is None else env
    given = executable or env.get("CLAUDE_CLI")
    if given:
        if not os.path.isabs(given) or not os.path.isfile(given):
            raise ClaudeError("the claude CLI must be an absolute path to a file (set CLAUDE_CLI)")
        return given
    home = Path.home()
    for place in (home / ".claude" / "local" / "claude", home / ".local" / "bin" / "claude", Path("/usr/local/bin/claude"),
                  Path("/opt/homebrew/bin/claude")):
        if place.is_file():
            return str(place)
    found = shutil.which("claude")
    if found:
        return str(Path(found).absolute())
    raise ClaudeError("the claude CLI was not found (install Claude Code, or set CLAUDE_CLI to its absolute path)")


# ---- transcripts ----

def transcript_path(session: str, root: Path | None = None) -> Path | None:
    """The transcript file of `session` (the newest when two project folders hold one), or None."""
    if not SESSION.fullmatch(session or ""):
        return None
    projects = (Path(root) if root is not None else config_dir()) / "projects"
    try:
        found = [p for p in projects.glob(f"*/{session}.jsonl") if p.is_file()]
    except OSError:
        return None
    return max(found, key=lambda p: p.stat().st_mtime) if found else None


def _session_tags(row):
    return [row[key] for key in ("session_id", "sessionId", "sessionID") if key in row]


def _tagged(line):
    """Do not let last-value JSON parsing hide a conflicting session in a result or recovered reply."""
    tags = []

    def decode(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            tags.append(None)
        tags.extend(_session_tags(value))
        return value

    return json.loads(line, object_pairs_hook=decode), tags


def read_rows(path: Path, *, origins=None) -> list[dict]:
    """The rows of a transcript; a line that is not a JSON object (a write in progress) is skipped. OSError when it cannot be read."""
    rows = []
    with open(path, encoding="utf-8", errors="replace") as stream:
        for line in stream:
            try:
                if origins is None:
                    row = json.loads(line)
                else:
                    row, tags = _tagged(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                if origins is not None:
                    origins.append(tags)
                rows.append(row)
    return rows


def _main_thread(row: dict) -> bool:
    return not row.get("isSidechain") and not row.get("isMeta")


def prompt_text(row: dict) -> str | None:
    """The text of a prompt a person (or a controller) sent, or None when the row is something else (a tool result, a reply, a note)."""
    if row.get("type") != "user" or not _main_thread(row):
        return None
    message = row.get("message") if isinstance(row.get("message"), dict) else {}
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list) and content:
        if any(isinstance(part, dict) and part.get("type") == "tool_result" for part in content):
            return None
        texts = [part["text"] for part in content if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)]
        return "".join(texts) if texts else None
    return None


def prompts(rows: list[dict]) -> list[dict]:
    """The prompts of a transcript in order: `{"seq" (row index), "id" (row uuid), "text"}`."""
    out = []
    for index, row in enumerate(rows):
        text = prompt_text(row)
        if text is not None:
            out.append({"seq": index, "id": row.get("uuid"), "text": text})
    return out


def _assistant_texts(row: dict) -> list[str]:
    message = row.get("message") if isinstance(row.get("message"), dict) else {}
    content = message.get("content") if isinstance(message.get("content"), list) else []
    return [part["text"] for part in content if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)]


def _total_cost(rows: list[dict]) -> float | None:
    costs = [row.get("totalCostUSD") for row in rows if row.get("type") == "cost-state"]
    costs = [float(c) for c in costs if isinstance(c, (int, float)) and not isinstance(c, bool)]
    return costs[-1] if costs else None


# ---- the stream of one turn ----

def read_stream(out: str) -> dict:
    """What a `--output-format stream-json` run printed: `text` (every main-thread assistant text, in order), `final` (the last
    assistant message's text; the `result` event's text when there is one), `result` (that event, or None), `session`, `error`.
    `origin` is stronger than the first session observed: a single, consistently tagged result stream."""
    by_message: dict = {}
    order: list = []
    seen_rows: set = set()
    result = None
    session = None
    ambiguous = False
    tags = []

    for line in (out or "").splitlines():
        try:
            event, observed = _tagged(line)
            tags.extend(observed)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if session is None and isinstance(event.get("session_id"), str):
            session = event["session_id"]
        kind = event.get("type")
        if kind in ("assistant", "result") and (not event.get("session_id") or result is not None):
            ambiguous = True
        if kind == "result":
            result = event
        elif kind == "assistant" and event.get("parent_tool_use_id") is None:
            if event.get("uuid") in seen_rows:
                continue
            seen_rows.add(event.get("uuid"))
            message = event.get("message") if isinstance(event.get("message"), dict) else {}
            mid = message.get("id") if isinstance(message.get("id"), str) else f"row-{len(order)}"
            if mid not in by_message:
                by_message[mid] = []
                order.append(mid)
            by_message[mid] += _assistant_texts(event)
    texts = [t for mid in order for t in by_message[mid]]
    last = by_message.get(order[-1], []) if order else []
    final = "\n".join(last) if any(t.strip() for t in last) else ""
    error = None
    if result is not None:
        if isinstance(result.get("result"), str) and not result.get("is_error"):
            final = result["result"]
        if result.get("is_error") or (result.get("subtype") not in (None, "success")):
            error = str(result.get("result") or result.get("subtype") or "the turn ended with an error")[:300]
    origin = session if result and not ambiguous and all(tag == session for tag in tags) else None
    return {"text": "".join(texts), "final": final, "result": result, "session": session, "error": error, "origin": origin}


def _number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def turn_tokens(result: dict | None) -> dict | None:
    usage = result.get("usage") if isinstance(result, dict) and isinstance(result.get("usage"), dict) else None
    if usage is None:
        return None
    details = usage.get("output_tokens_details") if isinstance(usage.get("output_tokens_details"), dict) else {}
    pick = lambda key: int(usage[key]) if _number(usage.get(key)) else 0  # noqa: E731
    return {"input": pick("input_tokens"), "output": pick("output_tokens"),
            "reasoning": int(details["thinking_tokens"]) if _number(details.get("thinking_tokens")) else 0,
            "cache_read": pick("cache_read_input_tokens"), "cache_write": pick("cache_creation_input_tokens")}


class ClaudeCodeExecutor:
    """`claude -p` once per agent turn, in its own process group (see the module text)."""

    kind = KIND

    def __init__(self, executable=None, *, agent_prefix: str | None = None, model: str | None = None, permission_mode: str | None = None,
                 auto_permission_mode: str | None = None, plugin_dir=None, config: str | None = None, env=None):
        env = os.environ if env is None else env
        self.exe = executable_path(executable, env)
        self.agent_prefix = agent_prefix if agent_prefix is not None else env.get("AGENTGRAPH_CLAUDE_AGENT_PREFIX", "")
        self.model = model or env.get("AGENTGRAPH_CLAUDE_MODEL") or None
        self.permission_mode = permission_mode or "acceptEdits"
        self.auto_permission_mode = auto_permission_mode or "bypassPermissions"
        if plugin_dir is None:
            plugin_dir = env.get("AGENTGRAPH_CLAUDE_PLUGIN_DIR", str(REPO))
        self.plugin_dir = str(Path(plugin_dir).absolute()) if plugin_dir and plugin_dir != "none" else None
        self.config = str(Path(config).absolute()) if config else None
        if self.agent_prefix and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*:", self.agent_prefix):
            raise ClaudeError("the agent prefix must look like `plugin:`")
        if self.model and not MODEL.fullmatch(self.model):
            raise ClaudeError(f"bad model name: {self.model!r}")
        for mode in (self.permission_mode, self.auto_permission_mode):
            if mode not in PERMISSION_MODES:
                raise ClaudeError(f"unknown permission mode {mode!r}")
        self._seen: dict[str, float] = {}

    def spec(self) -> dict:
        return {"kind": KIND, "executable": self.exe, "agent_prefix": self.agent_prefix, "model": self.model,
                "permission_mode": self.permission_mode, "auto_permission_mode": self.auto_permission_mode, "plugin_dir": self.plugin_dir,
                "config": self.config}

    @classmethod
    def from_spec(cls, spec: dict) -> "ClaudeCodeExecutor":
        return cls(spec.get("executable"), agent_prefix=spec.get("agent_prefix") or "", model=spec.get("model"),
                   permission_mode=spec.get("permission_mode"), auto_permission_mode=spec.get("auto_permission_mode"),
                   plugin_dir=spec.get("plugin_dir") or "", config=spec.get("config"))

    def refuse_agents(self, agents) -> str:
        """Why one of these agents cannot run on Claude Code, or "": an agent the toolkit has no Claude Code file for (a council asks
        several models at once) fails every turn, so a run that uses it is refused before it starts."""
        from . import claudeexport
        missing = [a for a in agents if a in claudeexport.SKIP]
        return (f"the agent {missing[0]!r} has no Claude Code agent (it asks several models at once); run this flow on OpenCode or use "
                "another agent") if missing else ""

    @staticmethod
    def new_session() -> str:
        return str(uuid.uuid4())

    def env(self, work) -> dict:
        env = {**os.environ, "PWD": str(work), "AGENTGRAPH_TURN": "1"}  # see hosts.nested_refusal
        if self.config:
            env["CLAUDE_CONFIG_DIR"] = self.config
        env.pop("CLAUDECODE", None)  # a turn started from inside a Claude Code session is its own session, not a nested one
        return env

    def _root(self) -> Path:
        return Path(self.config) if self.config else config_dir()

    def command(self, agent, session, first, title, auto) -> list[str]:
        if not SESSION.fullmatch(session or ""):
            raise ClaudeError("bad session id (a Claude Code session id is a UUID)")
        name = f"{self.agent_prefix}{agent}" if agent else ""
        if name and not AGENT.fullmatch(name):
            raise ClaudeError(f"bad agent name: {name!r}")
        cmd = [self.exe, "-p", "--output-format", "stream-json", "--verbose",
               "--permission-mode", self.auto_permission_mode if auto else self.permission_mode]
        cmd += ["--session-id", session] if first else ["--resume", session]
        if name:
            cmd += ["--agent", name]
        if self.model:
            cmd += ["--model", self.model]
        if self.plugin_dir:
            cmd += ["--plugin-dir", self.plugin_dir]
        return cmd

    def attempt(self, *, agent, session, first, title, message, timeout, env, cwd, auto, poll) -> dict:
        try:
            cmd = self.command(agent, session, first, title, auto)
        except ClaudeError as exc:
            return self._result(session, "agent_error", None, time.monotonic(), "", error=str(exc))
        if not first and transcript_path(session, self._root()) is None:
            first = True  # the session's first turn never got going (the agent could not start): this send opens it
            cmd = self.command(agent, session, first, title, auto)
        if not first and session not in self._seen:  # a restarted controller: what the session already cost is not this turn's
            before = self._transcript_cost(session)
            if before is not None:
                self._seen[session] = before
        started = time.monotonic()
        try:
            proc = subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                    encoding="utf-8", errors="replace", env=env, **osproc.group_kwargs())
        except OSError as exc:
            return self._result(session, "agent_error", None, started, "", error=f"the agent could not be started: {exc}")
        outcome, first_call, out, err = None, True, "", ""
        while True:
            try:
                out, err = proc.communicate(input=message if first_call else None, timeout=0.25)
                break
            except subprocess.TimeoutExpired:
                first_call = False
                if poll():
                    outcome = "cancelled"
                elif timeout and time.monotonic() - started > timeout:
                    outcome = "stalled"
                if outcome:
                    osproc.stop_family(proc, listing=osproc.children)
                    out, err = proc.communicate()
                    break
        code = None if outcome else proc.returncode
        stream = read_stream(out or "")
        error = stream["error"] or (next((ln.strip() for ln in (err or "").splitlines() if ln.strip()), "")[:200] or f"claude exited {code}"
                                    if code else None)
        if outcome is None:
            outcome = "agent_error" if (code or stream["error"]) else "returned"
        return self._result(session, outcome, code, started, out or "", error=error, stream=stream)

    def _result(self, session, outcome, code, started, out, error=None, stream=None) -> dict:
        stream = stream or read_stream(out)
        result = stream["result"]
        cost = None
        if isinstance(result, dict):
            since = result.get("model_usage_since_last_result")
            if isinstance(since, dict) and since and all(isinstance(v, dict) and _number(v.get("costUSD")) for v in since.values()):
                cost = round(sum(float(v["costUSD"]) for v in since.values()), 8)
            if _number(result.get("total_cost_usd")):
                total = float(result["total_cost_usd"])
                if cost is None:
                    cost = round(max(0.0, total - self._seen.get(session, 0.0)), 8)
                self._seen[session] = total
        stats = result.get("subagent_stats") if isinstance(result, dict) and isinstance(result.get("subagent_stats"), dict) else {}
        sessions = (1 + int(stats["spawned"])) if _number(stats.get("spawned")) else (1 if result else None)
        return {"exit": code, "outcome": outcome, "session": session, "verified_origin": bool(session) and stream.get("origin") == session,
                "cost": cost, "tokens": turn_tokens(result), "sessions": sessions,
                "seconds": time.monotonic() - started, "error": error, "text": stream["text"], "final": stream["final"]}

    def _transcript_cost(self, session) -> float | None:
        path = transcript_path(session, self._root())
        try:
            return _total_cost(read_rows(path)) if path else None
        except OSError:
            return None

    # ---- after a restart ----

    def _alive(self, session) -> list[int] | None:
        """The pids of processes whose command line names this session (`--session-id ID` or `--resume ID`); None when they cannot be listed."""
        try:
            table = osproc.list_processes(["-axo", "pid=,command="], ("pid", "command"))
        except (OSError, subprocess.SubprocessError):
            return None
        pids = []
        for row in table:
            words = row.command.split()
            if row.pid != os.getpid() and any(a in ("--session-id", "--resume", "-r") and b == session for a, b in zip(words, words[1:])):
                pids.append(row.pid)
        return pids

    def _prompts(self, session, *, origins=None):
        path = transcript_path(session, self._root())
        if path is None:
            return None, []
        rows = read_rows(path, origins=origins)
        return rows, prompts(rows)

    def mark(self, session: str) -> int | None:
        """How many prompts `session` holds now (0 when it has no transcript); None when the transcript cannot be read."""
        try:
            _rows, found = self._prompts(session)
        except OSError:
            return None
        return len(found)

    def last_user(self, session: str) -> dict | None:
        try:
            _rows, found = self._prompts(session)
        except OSError:
            return None
        return {"seq": found[-1]["seq"], "id": found[-1]["id"]} if found else None

    def reconcile(self, session: str, message_sha256: str, sent_at: float | None = None, users: int | None = None,
                  last_user: dict | None = None) -> dict:
        """What became of a message that may have been sent to `session` (read-only; never sends). The same answers and the same care as
        the OpenCode executor's: `not_sent` only when no process of the session is alive and the transcript holds no prompt since the count
        taken before the send; `finished` only when exactly one new prompt has this text and the main thread's last message after it is an
        assistant message that ended its turn; anything else is `unknown` with the reason."""
        unknown = lambda why: {"answer": "unknown", "reason": why}  # noqa: E731
        if not SESSION.fullmatch(session or ""):
            return unknown("the session id is not valid")
        pids = self._alive(session)
        if pids is None:
            return unknown("the running processes cannot be listed, so a turn still in progress cannot be ruled out")
        if pids:
            return unknown(f"a claude process for this session is still running (pid {pids[0]})")
        counted = isinstance(users, int) and not isinstance(users, bool) and users >= 0
        try:
            origins = []
            rows, found = self._prompts(session, origins=origins)
        except OSError as exc:
            return unknown(f"the transcript cannot be read: {exc}"[:200])
        if rows is None:
            if not counted:
                return unknown("the transcript is missing and the cursor holds no count of the prompts before the send")
            if users > 0:
                return unknown(f"the transcript is missing although the session held {users} prompt(s) before the send")
            return {"answer": "not_sent", "reason": "the session does not exist"}
        if not counted:
            return unknown("the cursor holds no count of the prompts before the send, so this send's message cannot be told from an earlier one")
        if len(found) < users:
            return unknown(f"the session holds {len(found)} prompt(s), fewer than the {users} it held before the send, so it was changed")
        if isinstance(last_user, dict) and users > 0 and (found[users - 1]["seq"], found[users - 1]["id"]) != (last_user.get("seq"), last_user.get("id")):
            return unknown("the prompt the session ended on before the send is not where it was, so what is new cannot be told")
        new = found[users:]
        if not new:
            return {"answer": "not_sent", "reason": "the session holds no prompt since the send"}
        mine = [p for p in new if hashlib.sha256(p["text"].encode("utf-8")).hexdigest() == message_sha256]
        if not mine:
            return unknown(f"the session holds {len(new)} new prompt(s) since the send, none with this text")
        if len(mine) > 1:
            return unknown("two prompts with this text came since the send, so which reply is this turn's cannot be told")
        start = mine[0]["seq"]
        later = [p["seq"] for p in found if p["seq"] > start]
        end = later[0] if later else len(rows)
        window = [row for row in rows[start + 1:end] if row.get("type") in ("user", "assistant") and _main_thread(row)]
        replies = [row for row in window if row.get("type") == "assistant"]
        if not replies:
            return unknown("the message is in the session but no reply follows it")
        last = window[-1]
        stop = (last.get("message") or {}).get("stop_reason") if isinstance(last.get("message"), dict) else None
        if last.get("type") != "assistant" or stop not in FINISHED_STOPS:
            return unknown("the message is in the session and a reply began, but the turn did not end (still busy, or cut off)")
        by_message: dict = {}
        order: list = []
        for row in replies:
            mid = (row.get("message") or {}).get("id") or row.get("uuid")
            if mid not in by_message:
                by_message[mid] = []
                order.append(mid)
            by_message[mid] += _assistant_texts(row)
        last_texts = by_message[order[-1]]
        before, after = _total_cost(rows[:start]), _total_cost(rows[start:end])
        cost = round(max(0.0, after - (before or 0.0)), 8) if after is not None else None
        own = all(_session_tags(rows[i]) and all(tag == session for tag in origins[i]) for i in range(start, end)
                  if rows[i].get("type") in ("user", "assistant") and _main_thread(rows[i]))
        return {"answer": "finished", "verified_origin": own, "text": "".join(t for mid in order for t in by_message[mid]),
                "final": "\n".join(last_texts) if any(t.strip() for t in last_texts) else "", "cost": cost, "sessions": 1}
