# Orchestrator policy source

`orchestrator_append.src.md` is the one source of `oh-my-opencode-slim/<preset>/orchestrator_append.md` for the
presets `fast`, `normal` and `ultra-fast`. Shared text is written once; what differs is in `<!-- only: ... -->`
blocks closed by `<!-- end -->`. Markers and commands: the top of `agentgraph/policygen.py`.

That prompt is paid on every turn, so it holds only what every turn needs. `delegation.md` (hand-written, one file for
every preset, preset-specific lines name their preset) holds the rules needed only once the orchestrator delegates: briefs and
the `<loop>` contract, check loops, who to call, teams and the council, graph invariants. Every preset's prompt tells the
orchestrator to read it before its first delegation in a chat. `tests/test_policygen.py` (`PromptBudget`) lists the rules each
file must keep and their byte caps.

This folder is not under `config/oh-my-opencode-slim/`, so `install.sh` does not copy it and `sync.sh`'s
`rsync --delete` of that folder does not remove it.

    python3 -m agentgraph.policygen build --out DIR   # writes DIR/<preset>/orchestrator_append.md
    python3 -m agentgraph.policygen check             # compare with the live files
    python3 -m agentgraph.policygen stats
