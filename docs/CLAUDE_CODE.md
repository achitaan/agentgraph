# Claude Code

The toolkit runs in Claude Code as a plugin, next to its OpenCode setup. Nothing about the OpenCode setup changes: OpenCode stays the
default host everywhere it was before.

## Install

From inside Claude Code:

```
/plugin marketplace add achitaan/agentgraph
/plugin install agentgraph@agentgraph
```

or from a checkout, for one session: `claude --plugin-dir /path/to/agentgraph`. It needs Node (Claude Code ships with it) and Python 3.11 or
newer. The MCP server is started by `claude/bin/mcp-launch.mjs`, which looks for a Python 3.11+ (`python3`, then Homebrew's and the usual
`python3.N` names on macOS and Linux; `py -3`, `python`, `python3` on Windows) and skips a stock macOS 3.9 or a Microsoft Store stub on its own,
then runs `python -P -m agentgraph.mcpserver`. Set `AGENTGRAPH_PYTHON` to a Python executable to choose one yourself. With no Python 3.11+
the agents, skill and commands still load but the MCP tools do not start (the launcher says so on stderr).

## Read-only mode and a pinned root

The plugin runs the server in full mode: the trusted Claude Code session may start and cancel runs and run any command. For a new or less
trusted MCP client (Codex, a shared setup), start `agentgraph mcp --read-only --root DIR` instead:

- `--read-only` serves only `graph_check` (always `check --no-history`, so it writes nothing), `task_status`, `run_status` and `route`.
  `tools/list` shows only those and `tools/call` refuses `agentgraph`, `loop_start`, `blocks_start` and `run_cancel` with error -32602.
- `--root DIR` (or `AGENTGRAPH_MCP_ROOT`) pins the project folder: an omitted `project` means DIR, and a `project` or `workdir` that resolves
  outside DIR (by `..`, a sibling folder or a symlink) is refused. A missing DIR ends the server with exit 2.
  The root is the project folder the server is pinned to: `--root DIR`, else `$AGENTGRAPH_MCP_ROOT`, with `~` expanded and links
  resolved; with neither, nothing is pinned and the project folder is a call's `project`, else `$CLAUDE_PROJECT_DIR`, else the working folder.

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`) so a client can ask before the mutating ones.

## What you get

| Part | Where | What it does |
|---|---|---|
| Agents | `claude/agents/` | The roster as Claude Code subagents: `agentgraph:impl-openai`, `impl-claude`, `impl-hard`, `verifier`, `reviewer`, `explorer`, `oracle`, `oracle-lite`, `researcher`, `designer`, `modeler`, `council` and `orchestrator`: thirteen files, one for each agent in the preset. The council's `councillor-*` seats have no file. |
| Orchestrator | `claude/skills/orchestrate/` and `claude/agents/orchestrator.md` | The orchestrator's rules as a skill (`/agentgraph:orchestrate`), loaded only when used, or as the main agent for a whole session: `claude --agent agentgraph:orchestrator`. |
| Commands | `claude/commands/` | `/agentgraph:flow`, `/agentgraph:flows`, `/agentgraph:graph-check`, `/agentgraph:quiz`. |
| MCP server | `agentgraph mcp` (`agentgraph/mcpserver.py`) | The commands as tools: `agentgraph` (any command), `graph_check`, `task_status`, `loop_start`, `blocks_start`, `run_status`, `run_cancel`. `route` (read only) is added. The same server works for any host that speaks MCP. |
| Session hook | `claude/hooks/session-start.sh` | Sets `AGENTGRAPH_ROOT` (the plugin folder), `AGENTGRAPH_HOST=claude` and puts `bin/` on PATH, so `agentgraph ...` works in Bash. Installed from a marketplace, the ledger goes to the plugin's data folder (`AGENTGRAPH_HOME`), which updates keep. |
| Skill | `claude/skills/orchestrate/` | The one skill the plugin registers is `orchestrate`, above. The other skills in `skills/` are OpenCode's; Claude Code does not load them from this plugin. |

## Loops and blocks on Claude Code

The interactive orchestrator plans new tasks with the user by default. A steer continues an agreed task;
an unattended loop works from its existing brief. The exported skill refers directly to the bundled
interview guide. On native Windows use the MCP tools or `bin\agentgraph.cmd` and quote paths with spaces.
The OpenCode Run panel and V2 session hook do not control the Claude Code Agent tool. A requested helper
ceiling in Claude Code is a prompt instruction, not an enforced OpenCode permission.

`agentgraph loop start` and `agentgraph blocks start` take `--host opencode|claude`. Without it the host is `$AGENTGRAPH_HOST`, else
`claude` inside a Claude Code session (`CLAUDECODE=1`), else `opencode`. On Claude Code each agent turn is one
`claude -p --output-format stream-json` process (`agentgraph/claudecode.py`): the controller still runs the check, counts attempts and
enforces the limits, and the agent's own "PASS" is never read as a pass. A judge's `VERDICT:` line is read from the turn's last message.

| Setting | Default | What it changes |
|---|---|---|
| `AGENTGRAPH_CLAUDE_MODEL` | each agent's own model | one model for every turn (for example `haiku` for a trial run) |
| `AGENTGRAPH_CLAUDE_PLUGIN_DIR` | this checkout | the plugin folder loaded for each turn, so the roster's agents resolve without an install; `none` for none |
| `AGENTGRAPH_CLAUDE_AGENT_PREFIX` | none | put before every agent name (a bare name finds a plugin's agent) |
| `CLAUDE_CLI` | the usual install places, then PATH | the `claude` executable |
| `--scratch`, `--db` | | OpenCode's only; refused with `--host claude` |
| `allow_asks` in the loop | off | off: `--permission-mode acceptEdits` (edits run, anything else that would ask is refused); on: `bypassPermissions` |

A loop or blocks flow that names the council is refused at start as an `invalid` run: the council agent is exported (as the lead of its own group), but its `councillor-*` seats are not, so each turn would fail. Each turn runs with
`AGENTGRAPH_TURN=1`, and no loop or blocks run starts while it is set, so an agent (even with `allow_asks`) cannot start runs of its own
through the MCP tools or the launcher. `agentgraph claude export --to DIR` never replaces a file it did not write, and what it writes
outside the plugin uses bare agent names and this checkout's path.

Cost per turn comes from the turn's `result` event. A run picked up after a restart reads the session's transcript
(`~/.claude/projects/<folder>/<session>.jsonl`) to tell whether the last message landed, with the same rules as on OpenCode.

## Keeping the plugin in step with the prompts

The agent files, the skill and the commands are rendered from `config/oh-my-opencode-slim.json`,
`config/oh-my-opencode-slim/<agent>_append.md` and `commands/`. After changing a prompt:

```
agentgraph claude export          # rewrites claude/ and the agents list in .claude-plugin/plugin.json
agentgraph claude export --check  # what tests/test_claudeexport.py checks
agentgraph claude export --to ~/.claude --config ~/.config/opencode/oh-my-opencode-slim.json   # your own roster, as user-level agents
```

Models map by family (`anthropic/claude-opus-*` is `opus`); another provider's model becomes `inherit`. OpenCode permissions become
`disallowedTools`; a per-command Bash rule (the reviewer's) becomes a sentence in the agent's text.

## Not on Claude Code yet

These still read OpenCode's own files and show nothing for Claude Code sessions: the live views' activity and chat, `cost`, `bloat`,
`status` liveness and the side chat (they read the OpenCode database). `agentgraph node run` takes `--host claude` too, but has only
been tried on OpenCode. The task graph and run
records stay under `.opencode/` in the project, so both hosts share them. The presets and the roster editors still write OpenCode's
config; on Claude Code the roster comes from the exported agent files.
