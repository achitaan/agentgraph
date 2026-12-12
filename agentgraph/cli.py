"""The launcher's command table in Python: `python -P -m agentgraph.cli COMMAND ...`.

`bin/agentgraph` is a /bin/sh script, which native Windows does not have; `bin/agentgraph.cmd` starts this module
instead. The table below says what the script's `case` says: which module a command runs, and whether the command
word is dropped first. `tests/test_launcher.py` reads both and fails when they differ, so a command added to one
is added to the other. The script stays the launcher on macOS and Linux, and hands the twelve verbs' two-word forms,
a verb that needs a word, and an unknown command to this module, so both launchers route them by one table.

Each module runs as `python -m MODULE` does (runpy, as `__main__`), with the same arguments and exit status.

The twelve verbs (`VERBS`) group the one-word commands: `agentgraph learn signals --json` runs exactly what
`agentgraph signals --json` runs. Every one-word command keeps working. The names the prompts, skills and plugins use
(`PRIMARY`) never print anything extra; any other one-word command that now sits under a verb (`MOVED`) prints one
pointer line on stderr, and only when stderr is a terminal.
"""
from __future__ import annotations

import os
import runpy
import sys

# command -> (module, drop the command word, arguments put before the rest)
COMMANDS: dict[str, tuple[str, bool, tuple[str, ...]]] = {
    "check": ("agentgraph.check", True, ()),
    "record": ("agentgraph.ledger", False, ()),
    "feedback": ("agentgraph.ledger", False, ()),
    "signals": ("agentgraph.ledger", False, ()),
    "improved": ("agentgraph.ledger", False, ()),
    "mark": ("agentgraph.ledger", False, ()),
    "cases": ("agentgraph.cases", True, ()),
    "serve": ("agentgraph.server", True, ()),
    "bloat": ("agentgraph.bloat", True, ()),
    "cost": ("agentgraph.cost", True, ()),
    "chat": ("agentgraph.chatfeed", True, ()),
    "sidechat": ("agentgraph.sidechat", True, ()),
    "snapshot": ("agentgraph.snapshot_json", True, ("--no-activity-detail",)),
    "flow": ("agentgraph.structure", False, ()),
    "structure": ("agentgraph.structure", True, ()),
    "skills": ("agentgraph.skillset", True, ()),
    "agent": ("agentgraph.roster", False, ()),
    "skill": ("agentgraph.skillfiles", False, ()),
    "output": ("agentgraph.outputs", False, ()),
    "preset": ("agentgraph.setups", False, ()),
    "setup": ("agentgraph.setups", False, ()),
    "model": ("agentgraph.setups", False, ()),
    "council": ("agentgraph.setups", False, ()),
    "mode": ("agentgraph.mode", True, ()),
    "files": ("agentgraph.filesview", True, ()),
    "spend": ("agentgraph.spend", True, ()),
    "team": ("agentgraph.teams", True, ()),
    "improve": ("agentgraph.improve", True, ()),
    "recipe": ("agentgraph.recipes", True, ()),
    "loop": ("agentgraph.looprun", True, ()),
    "blocks": ("agentgraph.blocks", True, ()),
    "graph": ("agentgraph.graphedit", True, ()),
    "status": ("agentgraph.status", True, ()),
    "harvest": ("agentgraph.harvest", True, ()),
    "bench": ("agentgraph.bench", True, ()),
    "route": ("agentgraph.routing", True, ()),
    "mcp": ("agentgraph.mcpserver", True, ()),
    "claude": ("agentgraph.claudeexport", True, ()),
    "install": ("agentgraph.installcli", True, ()),
    "doctor": ("agentgraph.doctor", True, ()),
    "help": ("agentgraph.helpcli", True, ()),
}
# Anything else (no arguments, a flag, `handoff`, `node`, `review-copy` ...) goes to the viewer's own entry point.
DEFAULT_MODULE = "agentgraph.__main__"
HOME_MODULE = "agentgraph.ledger"  # "--home DIR COMMAND ..." with at least three words
HELP_MODULE = "agentgraph.helpcli"  # the guide; also says "unknown command" and lists a verb's words
VIEWER_WORDS = ("node", "review-copy", "handoff")  # the viewer's entry point routes these itself (__main__.main)

# Words that sit only under a verb: they have no one-word form.
VERB_ONLY: dict[str, tuple[str, bool, tuple[str, ...]]] = {
    "paths": ("agentgraph.paths", True, ()),
    "policy": ("agentgraph.policygen", True, ()),
}

# verb -> its words, in the order help lists them. A word maps to the one-word command it runs (`learn signals ...` runs
# `signals ...`), or to None: the verb's own one-word command takes it as its own subcommand (`graph set` is graphedit's
# `set`, `structure flows` is structure's `flows`). A verb that is also a one-word command (graph, structure, cost,
# install, doctor, mcp, claude, bench) runs that command for any other argument or none; `view` runs the viewer for
# none or a flag; run, learn and config need a word.
VERBS: dict[str, dict[str, str | None]] = {
    "graph": {"check": "check", "record": "record", "status": "status", "node": "node", "review-copy": "review-copy",
              "handoff": "handoff", "ready": None, "set": None, "event": None},
    "run": {"loop": "loop", "blocks": "blocks", "cases": "cases", "mark": "mark"},
    "structure": {"flows": None, "teams": None, "flow": None, "team": "team"},
    "learn": {"improve": "improve", "improved": "improved", "signals": "signals", "feedback": "feedback",
              "recipe": "recipe", "harvest": "harvest"},
    "cost": {"cost": "cost", "spend": "spend", "bloat": "bloat"},
    "view": {"serve": "serve", "snapshot": "snapshot", "chat": "chat", "sidechat": "sidechat", "files": "files",
             "output": "output"},
    "config": {"preset": "preset", "setup": "setup", "model": "model", "council": "council", "agent": "agent",
               "skill": "skill", "skills": "skills", "mode": "mode", "route": "route", "paths": "paths",
               "policy": "policy"},
    "install": {},
    "doctor": {},
    "mcp": {},
    "claude": {},
    "bench": {},
}

# The names the prompts, skills and plugins run: one-word forms that never print a pointer.
PRIMARY = frozenset({
    "record", "check", "cost", "improve", "signals", "improved", "node", "review-copy", "route", "model", "feedback",
    "graph", "structure", "flow", "skills", "sidechat",
    "bloat",  # the improve skills run `agentgraph bloat --set-baseline`
    "handoff", "harvest", "chat", "loop", "snapshot",  # the rollover, harvest and terminal plugins
})
# Any other one-word command that sits under a verb: old name -> its verb. It prints the pointer on a terminal.
MOVED: dict[str, str] = {word: verb for verb, words in VERBS.items() for word, target in words.items()
                         if target == word and word in COMMANDS and word not in PRIMARY and word not in VERBS}


def pointer(word: str) -> str:
    """The one line an old name prints on a terminal's stderr (the shell launcher prints the same words)."""
    return f"agentgraph: '{word}' is now 'agentgraph {MOVED[word]} {word}'"


def names() -> list[str]:
    """Every first word the launcher knows: the verbs, the one-word commands and the viewer's words."""
    return sorted({*VERBS, *COMMANDS, *VIEWER_WORDS})


def _one_word(argv: list[str]) -> tuple[str, list[str]]:
    """A one-word command (or a verb-only word) and the rest: the module and its arguments."""
    word = argv[0]
    if word in VIEWER_WORDS:
        return DEFAULT_MODULE, list(argv)
    module, drop, before = COMMANDS.get(word) or VERB_ONLY[word]
    return module, [*before, *(argv[1:] if drop else argv)]


def resolve(argv: list[str]) -> tuple[str, list[str]]:
    """The module to run and its arguments, as `bin/agentgraph` chooses them."""
    if argv[:1] == ["--home"] and len(argv) >= 3:
        return HOME_MODULE, list(argv)
    if not argv or not argv[0] or argv[0].startswith("-") or argv[0] in VIEWER_WORDS:
        return DEFAULT_MODULE, list(argv)
    first, rest = argv[0], list(argv[1:])
    words = VERBS.get(first)
    if words is not None and rest and words.get(rest[0]):
        return _one_word(rest)  # `learn signals --json` runs what `signals --json` runs
    if first in COMMANDS:
        return _one_word(argv)
    if words is None:
        return HELP_MODULE, ["--unknown", first]
    if first == "view" and (not rest or rest[0].startswith("-")):
        return DEFAULT_MODULE, rest  # `agentgraph view [--task X ...]` is the viewer, `view --help` its own help
    if not rest:
        return HELP_MODULE, ["--verb", first]  # a verb that needs a word: its words on stderr, exit 2
    if rest[0] in ("-h", "--help"):
        return HELP_MODULE, [first]
    return HELP_MODULE, ["--unknown-word", first, rest[0]]


def _utf8_streams() -> None:
    """Windows only: stdout and stderr write UTF-8 (winconsole.utf8_streams) before any command runs, so a task name or
    reply the console or locale code page (cp1252) lacks never ends a command with UnicodeEncodeError. Never raises."""
    if os.name != "nt":
        return
    try:
        from . import winconsole
        winconsole.utf8_streams()
    except Exception:  # noqa: BLE001 - the command still runs, as it did before
        pass


def _on_terminal(stream) -> bool:
    try:
        return bool(stream.isatty())
    except (AttributeError, ValueError):
        return False


def main(argv: list[str] | None = None) -> int:
    given = list(sys.argv[1:] if argv is None else argv)
    _utf8_streams()
    if given and given[0] in MOVED and _on_terminal(sys.stderr):
        print(pointer(given[0]), file=sys.stderr, flush=True)
    module, args = resolve(given)
    sys.argv = [module, *args]
    runpy.run_module(module, run_name="__main__", alter_sys=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
