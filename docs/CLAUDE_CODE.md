# Claude Code

The toolkit runs in Claude Code as a plugin, next to its OpenCode setup. Nothing about the OpenCode setup changes: OpenCode stays the
default host everywhere it was before.

## Install

From inside Claude Code:

```
/plugin marketplace add achitaan/agentgraph
/plugin install agentgraph@agentgraph
```

or from a checkout, for one session: `claude --plugin-dir /path/to/agentgraph`. It needs Python 3.11 or newer as `python3`: the MCP
server is started as `python3 -P -m agentgraph.mcpserver`. On stock macOS `python3` may be 3.9, which has no `-P`; on Windows
`python3` is often the Microsoft Store stub. Install Python from python.org (or Homebrew) so that `python3 --version` says 3.11 or newer
before you enable the plugin; without it the agents, skill and commands still load but the MCP tools do not start.

## What you get

| Part | Where | What it does |
|---|---|---|
| Agents | `claude/agents/` | The roster as Claude Code subagents: `agentgraph:impl-openai`, `impl-claude`, `impl-hard`, `verifier`, `reviewer`, `explorer`, `oracle`, `oracle-lite`, `researcher`, `designer`, `orchestrator`. |
| Orchestrator | `claude/skills/orchestrate/` and `claude/agents/orchestrator.md` | The orchestrator's rules as a skill (`/agentgraph:orchestrate`), loaded only when used, or as the main agent for a whole session: `claude --agent agentgraph:orchestrator`. |
| Commands | `claude/commands/` | `/agentgraph:flow`, `/agentgraph:flows`, `/agentgraph:graph-check`. |
| MCP server | `agentgraph mcp` (`agentgraph/mcpserver.py`) | The commands as tools: `agentgraph` (any command), `graph_check`, `task_status`, `loop_start`, `blocks_start`, `run_status`, `run_cancel`. The same server works for any host that speaks MCP. |
| Session hook | `claude/hooks/session-start.sh` | Sets `AGENTGRAPH_ROOT` (the plugin folder), `AGENTGRAPH_HOST=claude` and puts `bin/` on PATH, so `agentgraph ...` works in Bash. Installed from a marketplace, the ledger goes to the plugin's data folder (`AGENTGRAPH_HOME`), which updates keep. |
| Skills | `skills/` | The toolkit's skills, as on OpenCode. |

## The side panel (a plugin of its own)

`claude-panel/` is a second plugin in the same marketplace, `agentgraph-panel`: the agentgraph view as a Claude Code side
panel, drawn by Claude Code itself (no browser, no server) from Claude Code's own data (nothing of OpenCode is read). Its
top is the agentgraph picture in 3D: the session as the sun and the agents on their rings, live, with the drawn flows; drag
it to turn and tilt it, click an agent, the sun, the side chat or the spend to show it. Its Build section is a builder
on the picture: click agents to draw a flow, back to an earlier one for a loop, one agent twice for a loop on itself; make
agents (real files in `~/.claude/agents`), set a loop's check and limits and run it (`agentgraph loop start --host
claude`), make teams, and undo. Flows, loops and teams are written by `agentgraph structure` and `agentgraph loop` into
agentgraph's own structure folder, so the orchestrator in every session follows them. Under it: each agent's model, runs
and estimated cost; Claude Code's own work (background agents and teammates, background shells, monitors and workflows,
scheduled wake-ups, the task list, and the other Claude sessions it can reach, with Stop and a message box); every
session's tokens; and the settings that act when the session starts a subagent: presets, a model per agent, agents switched
off, a spend limit, saved setups. A side chat answers questions about the session. It is separate from `agentgraph`, so
either can be installed, updated or removed without the other:

```
/plugin install agentgraph-panel@agentgraph
```

It ships its own reader (`bin/ccsessions.py`, Python 3) and needs no launcher. `/agentgraph` opens the panel again. See
[claude-panel/README.md](../claude-panel/README.md) for the tabs, where the data comes from and what is not ported yet.

## Loops and blocks on Claude Code

`agentgraph loop start` and `agentgraph blocks start` take `--host opencode|claude`. Without it the host is `$AGENTGRAPH_HOST`, else
`claude` inside a Claude Code session (`CLAUDECODE=1`), else `opencode`. On Claude Code each agent turn is one
`claude -p --output-format stream-json` process (`agentgraph/claudecode.py`): the controller still runs the check, counts attempts and
enforces the limits, and the agent's own "PASS" is never read as a pass. A judge's `VERDICT:` line is read from the turn's last message.

| Setting | Default | What it changes |
|---|---|---|
| `AGENTGRAPH_CLAUDE_MODEL` | each agent's own model | one model for every turn (for example `haiku` for a cheap trial) |
| `AGENTGRAPH_CLAUDE_PLUGIN_DIR` | this checkout | the plugin folder loaded for each turn, so the roster's agents resolve without an install; `none` for none |
| `AGENTGRAPH_CLAUDE_AGENT_PREFIX` | none | put before every agent name (a bare name finds a plugin's agent) |
| `CLAUDE_CLI` | the usual install places, then PATH | the `claude` executable |
| `--scratch`, `--db` | | OpenCode's only; refused with `--host claude` |
| `allow_asks` in the loop | off | off: `--permission-mode acceptEdits` (edits run, anything else that would ask is refused); on: `bypassPermissions` |

A flow that uses an agent with no Claude Code file (the council) is refused at start as an `invalid` run. Each turn runs with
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
