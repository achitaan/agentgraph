# agentgraph repo playbook

Only what is not obvious from the code. This repository is public: never write home paths, usernames, company or internal service names, or tokens into a file, a commit message or a test.

## Where the docs live

`README.md` (the index near the top) says what each part is; the canonical files are:

- `GRAPH_FORMAT.md`: the task graph file, checker and ledger. `COMMANDS.md`: every command. `WEB_API.md`: the viewer's endpoints. `SKILLS.md`: the skills.
- `docs/LOOPS.md`, `docs/BLOCKS.md`: loops and blocks. `docs/CLAUDE_CODE.md`: the Claude Code plugin and the MCP server.
- `docs/ARCHITECTURE.md`: how the parts connect. `docs/REPORT.md`: numbers, evidence and limits.
- `tests/test_doc_links.py` checks that every relative link in the root and `docs/` Markdown files, and its `#anchor`, resolves.

## Generated files: change the source, rebuild, check

- After editing `agentgraph/web/` or `desktop-plugin/src/`, run `node desktop-plugin/build.mjs` to rebuild `desktop-plugin/gui-experimental.cjs`. After a fresh build `git status` must show no change beyond what you edited.
- After editing `config/policy/`, run `python3 -m agentgraph.policygen build --out config/oh-my-opencode-slim`, then `python3 -m agentgraph.policygen check --against config/oh-my-opencode-slim` (all presets `same`). Edit the source, never a generated `<preset>/orchestrator_append.md`.
- After editing prompts, agents or commands, run `./bin/agentgraph claude export`, then `./bin/agentgraph claude export --check` (exit 0). `claude/` and `.claude-plugin/plugin.json` are generated.

## Prompts keep one shape

- Chief of Staff (the orchestrator or main chat) owns the top graph; its delegates are VPs. A VP does the work or owns its own team and runs it by the same rules; a leaf worker never starts another agent. A returned result is a dispatch trigger: evaluate, then at once start what it unblocked, rework and follow-up work. Keep this the same in `config/policy/`, `config/AGENTS.md`, `council.md`, the `*_append.md` files and `agentgraph/teams.py`.

## Before calling work done

- UI changes: check the narrow widths 300, 360 and 440 px with screenshots or the width checks in `agentgraph/web/test/view-test.html`.
- Full tests: `python3 -m unittest discover -s tests` (slow, about 15 minutes). A change to a prompt or to `teams.py` also needs `tests/test_teams.py`, `tests/test_claudeexport.py` and `tests/test_policygen.py`.

## Before any push

- Privacy grep over `git diff origin/main..HEAD` (added lines only) for home paths, usernames, company or internal service names, tokens and keys; it must find nothing.

## Live files outside the repo

- Changing the installed copy under `~/.config/opencode/` (prompts, commands, plugins such as `agentgraph-rollover` and `agentgraph-output-caps`): report any drift between repo and live files, and tell the user OpenCode must restart before a live config, prompt or plugin change applies.
