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

`claude-panel/` is a second plugin in the same marketplace, `agentgraph-panel`: a Claude Code side panel where you draw
your own agent graph. Claude Code draws it itself (no browser, no server), and it never runs OpenCode.

- **One graph per chat.** A new chat starts with the panel's team: explorer, researcher and oracle above the sun (the
  session), and a council below it. Implementers, the verifier and the other agents join when the main chat starts them
  or when you bring them in.
- **The canvas** draws the agents as planets round the sun, flat or in 3D, with zoom and six corner controls (zoom
  out, zoom in, 3D, add, fit, runs). Each subagent at work is a planet of its own. Chats the main chat starts are small
  stars with their own agents, and side chats you make are moons.
- **The builder:** draw lines between agents and a line back for a loop. You can also make and copy agents (files in
  `<config>/agents`), make councils and workforces, name paths and use them as `/commands`, and undo. Each agent's card is
  a plain form: name, model (opus, sonnet, haiku, fable or inherit), when to pick it, description, instructions, team
  and loops.
- **Loops** run through `agentgraph loop start --host claude`, with a goal, a check and limits, and optional blocks. The
  Runs sheet follows each run, with pause, resume, approve, send back and stop.
- **The default implementer and verifier loop:** a coding subagent spawn runs as the panel's `implementer`, and the
  panel's `verifier` (opus, high effort) checks each pass, sending failures back, up to a set number of rounds. A
  subagent's card can change its own loop.
- **Claude reads the graph** through the panel's `graph` tool (`show`, and changes when you ask), and the agents
  appear in its list of subagents.

It is separate from `agentgraph`, so either can be installed, updated or removed without the other:

```
/plugin install agentgraph-panel@agentgraph
```

It needs Python 3 for its sync script (`bin/ccbuild.py`), and the `agentgraph` plugin to sync and run loops. Without
that plugin you can still draw, save graphs and write agent files. **Agent graph** above the message box, or
`/agentgraph`, opens the panel again. See [claude-panel/README.md](../claude-panel/README.md) for the full guide.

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
