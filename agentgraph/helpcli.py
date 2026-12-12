"""A grouped command guide: `agentgraph help [VERB | views|graphs|learning|config]`; the twelve verbs and their words
come from agentgraph/cli.py.

Stdlib only; it reads no database, config or graph file, so it answers at once. It also holds the small terminal
helpers (colour, Unicode, a progress bar) that `status` and `harvest --status` share. Colour is used only on a
terminal and never when NO_COLOR is set to anything non-empty (no-color.org); bars are Unicode on a UTF-8 terminal
and ASCII everywhere else."""
from __future__ import annotations

import os
import sys

# ---- shared terminal helpers -------------------------------------------------------------------------------------

WARM = "1;38;5;179"  # headers: a muted amber
DIM = "2"
OK = "38;5;187"  # warm sand; the palette has no green
HOT = "1;38;5;173"


_VT = None  # Windows: whether the console takes ANSI (asked once per process), None until asked


def _vt_on(console=None) -> bool:
    """Windows: switch the stdout console to ANSI (winconsole.enable_vt) and say whether it takes it now. A classic
    conhost without the mode, or no console, gives False. The real console is asked once and put back at exit;
    a `console` passed in (a test's fake) is asked every time and nothing is remembered."""
    global _VT
    if console is None and _VT is not None:
        return _VT
    try:
        from . import winconsole
        real = console is None
        target = winconsole.load_console() if real else console
        state = winconsole.enable_vt(target)
        on = state.mode is not None and bool(state.changed_mode
                                             or state.mode & winconsole.ENABLE_VIRTUAL_TERMINAL_PROCESSING)
        if real:
            if state.changed_mode:
                import atexit
                atexit.register(winconsole.restore, target, state)
            _VT = on
    except Exception:  # noqa: BLE001 - no ANSI is the safe answer
        on = False
        if console is None:
            _VT = False
    return on


def use_color(stream=None, environ=None, *, console=None) -> bool:
    """Colour only on a terminal, and never when NO_COLOR is set to a non-empty value. On Windows also only when the
    console takes ANSI (`_vt_on`), so a classic console never shows raw escape codes; `console` is for tests."""
    stream = sys.stdout if stream is None else stream
    env = os.environ if environ is None else environ
    if env.get("NO_COLOR"):
        return False
    try:
        if not stream.isatty():
            return False
    except (AttributeError, ValueError):
        return False
    return _vt_on(console) if os.name == "nt" else True


def use_unicode(stream=None) -> bool:
    """Unicode bars when the stream's encoding is UTF-8 (a pipe to a UTF-8 reader counts; a text buffer does not)."""
    stream = sys.stdout if stream is None else stream
    encoding = getattr(stream, "encoding", None) or ""
    return encoding.lower().replace("_", "-") in ("utf-8", "utf8")


def paint(text: str, code: str, enabled: bool) -> str:
    return f"\x1b[{code}m{text}\x1b[0m" if enabled and text else text


def bar(done: float, total: float, width: int = 10, unicode: bool = False) -> str:
    """A fixed-width meter: `done` of `total`, never empty when done > 0 and never full unless done >= total."""
    full, empty = ("█", "░") if unicode else ("#", ".")
    if total and total > 0 and done > 0:
        cells = round(width * min(done, total) / total)
        cells = max(1, cells if done >= total else min(cells, width - 1))
    else:
        cells = 0
    return full * cells + empty * (width - cells)


# ---- the guide ---------------------------------------------------------------------------------------------------

GROUPS: dict[str, tuple[str, list[tuple[str, str]], list[str]]] = {
    "views": ("Live Views", [
        ("agentgraph", "fullscreen tabbed TUI of the agent graph and the task graph"),
        ("serve", "the same view as a local web page (--port N)"),
        ("snapshot", "the data behind the view, as one line of JSON"),
        ("chat", "one session's recent chat as plain text (--session ID)"),
        ("sidechat", "ask the read-only side chat (ask, status, brief)"),
    ], ["agentgraph", "agentgraph serve --port 4747", "agentgraph chat --session ID --limit 20"]),
    "graphs": ("Task Graphs", [
        ("check", "validate the task-graph files (--task NAME)"),
        ("status", "resume view: ready, running, returned, stale, stalled (--task T)"),
        ("graph", "see ready work or change a task graph (graph ready|set|event)"),
        ("output", "read, write, diff or restore a step's output"),
        ("loop", "run a drawn self-loop for real, counting attempts"),
        ("blocks", "a loop body built from control blocks"),
        ("flow", "add, edit or remove a drawn path (flow add A B C)"),
        ("team", "agents that report to one lead"),
        ("route", "who gets which work (route use-when NAME --text T)"),
        ("structure", "the drawn flows and teams (structure flows|teams; flow, team)"),
        ("node", "one graph loop (node run|status|wait|cancel|accept-pair)"),
        ("review-copy", "run a node's check and e2e in a throwaway copy of the project"),
        ("handoff", "notes for a lane that rolls over (handoff build|check|path)"),
    ], ["agentgraph check --task my-task", "agentgraph status --task my-task",
        "agentgraph output read TASK NODE ARTIFACT", "agentgraph flow add planner impl verifier"]),
    "learning": ("Self-Learning & Telemetry", [
        ("harvest", "settled sessions as privacy-safe counters (--status: heartbeat)"),
        ("record", "save finished graphs to the run ledger"),
        ("feedback", "save a correction from the user (--stdin)"),
        ("signals", "what the ledger says should improve (--json)"),
        ("improve", "an improvement as a record: evidence, check, apply, undo"),
        ("cases", "past failures kept to try a prompt edit on"),
        ("recipe", "scoped procedures, approved by the user"),
        ("bloat", "the fixed text each agent's turn costs"),
        ("cost", "where a chat's money went (--trend, --check)"),
        ("spend", "the project's spend limit (spend limit AMOUNT)"),
        ("improved", "mark that a prompt improvement was applied"),
        ("mark", "mark an improvement row superseded or needs_recheck"),
    ], ["agentgraph harvest --status", "agentgraph signals --json", "agentgraph cost --check --days 7"]),
    "config": ("Config & Tools", [
        ("preset", "show, switch, add or remove presets"),
        ("model", "set an agent's model (model set AGENT provider/model)"),
        ("council", "add or remove a council seat"),
        ("agent", "list, add, rename, remove agents"),
        ("skill", "show, create, write or delete a skill's text"),
        ("skills", "an agent's skills (skills show|add|remove AGENT)"),
        ("mode", "Auto or Ask execution mode (mode show|set auto|ask)"),
        ("files", "read-only view of the toolkit's and project's files"),
        ("setup", "save, show, restore or undo named setups"),
        ("bench", "fixed-task bench on a scratch copy of the config"),
        ("mcp", "the commands as MCP tools on stdio"),
        ("claude", "export the roster as Claude Code agents (claude export)"),
        ("install", "install the toolkit (--with-plugins, --dry-run)"),
        ("doctor", "after installing: can this setup work (--json, --ping)"),
    ], ["agentgraph preset show", "agentgraph model set impl openai/gpt-5", "agentgraph skills show impl"]),
}
ALIASES = {"view": "views", "live": "views", "graph": "graphs", "tasks": "graphs", "task": "graphs",
           "learn": "learning", "telemetry": "learning", "self-learning": "learning",
           "configure": "config", "tools": "config"}


def _command_group(word: str) -> str | None:
    for key, (_title, rows, _examples) in GROUPS.items():
        if any(name == word for name, _ in rows):
            return key
    return None


def render_group(key: str, color: bool, examples: bool) -> list[str]:
    title, rows, samples = GROUPS[key]
    pad = max(len(name) for name, _ in rows)
    lines = [paint(f"{title}  ({key})", WARM, color)]
    for name, text in rows:
        lines.append(f"  {name:<{pad}}  {text}")
    if examples:
        lines += ["", paint("Examples", DIM, color)] + [f"  $ {sample}" for sample in samples]
    return lines


# ---- the twelve verbs ---------------------------------------------------------------------------------------------

# verb -> what it covers (agentgraph/cli.py VERBS holds the words and what each runs)
VERB_TEXT: dict[str, str] = {
    "graph": "task graphs: check, change one node, resume, run a node",
    "run": "loops, control blocks and the failures kept to replay",
    "structure": "the drawn flows and the teams",
    "learn": "the ledger, improvements, recipes and harvested sessions",
    "cost": "where a chat's money went, the spend limit, fixed text per turn",
    "view": "the live view (no word), the web page and read-only views",
    "config": "presets, models, agents, skills, mode, routing, paths, policy",
    "install": "install the toolkit into the OpenCode config (--with-plugins)",
    "doctor": "after installing: can this setup work (Python, plugins, --ping)",
    "mcp": "the commands as MCP tools on stdio (--read-only, --root DIR)",
    "claude": "the roster as Claude Code agents and a skill (claude export)",
    "bench": "a fixed-task bench on a scratch copy of the config",
}
# what a verb runs with no word, for the verbs that run something then
VERB_ALONE: dict[str, str] = {
    "graph": "no word or --help: usage for graph ready|set|event",
    "structure": "no word or --help: the structure command's usage, as before",
    "cost": "no word: the cost report, flags as `agentgraph cost` takes them",
    "view": "no word: the live view (agentgraph view --task X is agentgraph --task X)",
}
# the words that are not one-word commands in GROUPS
WORD_TEXT: dict[str, str] = {
    "ready": "show ready work, ownership and next actions (graph ready TASK)",
    "set": "change one node under the lock (graph set TASK NODE --status S)",
    "event": "append an event to a task graph (graph event TASK [NODE] KIND)",
    "flows": "list the drawn flows (--json, --stats)",
    "teams": "list the groups: agents that report to one lead (--json)",
    "paths": "where the config and data folders are (paths show|init)",
    "policy": "build or check the generated prompts (policy build|check)",
}


def _describe(word: str) -> str:
    for _title, rows, _examples in GROUPS.values():
        for name, text in rows:
            if name == word:
                return text
    return WORD_TEXT.get(word, "")


def render_menu(color: bool = False) -> str:
    """`agentgraph help`: the twelve verbs, each with what it covers and the words under it (80 columns)."""
    from . import cli
    lines = [paint("agentgraph", WARM, color) + " - a live view and toolkit for agent task graphs", "",
             "usage: agentgraph VERB [WORD] [options]      agentgraph alone: the live view", ""]
    for verb, text in VERB_TEXT.items():
        lines.append(f"  {verb:<10} {text}")
        words = cli.VERBS[verb]
        if words:
            lines.append(paint("    " + " ".join(words), DIM, color))
    lines += ["", paint("More", DIM, color),
              "  agentgraph help VERB              a verb's words, one line each",
              "  agentgraph VERB WORD --help       that word's own options",
              "  agentgraph help views|graphs|learning|config   a group, with examples",
              "  Each word also runs alone: agentgraph signals is agentgraph learn signals."]
    return "\n".join(lines)


def render_verb(verb: str, color: bool = False) -> str:
    """`agentgraph help VERB`: the verb's words with one line each, or its own options for a verb with no words."""
    from . import cli
    words = cli.VERBS[verb]
    if not words:
        return "\n".join([paint(verb, WARM, color) + f" - {VERB_TEXT[verb]}", f"usage: agentgraph {verb} [options]",
                          "", f"  agentgraph {verb} --help   its own options"])
    shape = f"agentgraph {verb} [WORD] ..." if verb in VERB_ALONE else f"agentgraph {verb} WORD ..."
    pad = max(len(word) for word in words)
    lines = [paint(verb, WARM, color) + f" - {VERB_TEXT[verb]}", f"usage: {shape}"]
    lines += [f"  {word:<{pad}}  {_describe(word)}" for word in words]
    lines.append("")
    if verb in VERB_ALONE:
        lines.append(f"  {VERB_ALONE[verb]}")
    lines.append(f"  agentgraph {verb} WORD --help   that word's own options")
    moved = [word for word, target in words.items() if target == word and word in cli.COMMANDS and word != verb]
    if moved:
        lines.append(f"  each word also runs alone: agentgraph {moved[0]} is agentgraph {verb} {moved[0]}")
    return "\n".join(lines)


def _word_verb(word: str) -> str | None:
    """The verb a word sits under (`paths` -> config), or None."""
    from . import cli
    return next((verb for verb, words in cli.VERBS.items() if word in words), None)


def render(topic: str | None = None, color: bool = False) -> str | None:
    """The verb menu, a verb's words, or one topic's group; None when the topic is unknown. A verb that is also a
    topic or an alias (config, view, graph, learn) prints its words and then that group, so the old topic still shows."""
    from . import cli
    if topic is None:
        return render_menu(color)
    word = topic.strip().lower()
    group = word if word in GROUPS else ALIASES.get(word)
    if word in cli.VERBS:
        parts = [render_verb(word, color)]
        if group:
            parts.append("\n".join(render_group(group, color, examples=True)))
        return "\n\n".join(parts)
    key = group or _command_group(word)
    if key is not None:
        return "\n".join(render_group(key, color, examples=True))
    verb = _word_verb(word)
    return render_verb(verb, color) if verb else None


def _nearest(word: str, choices) -> str | None:
    import difflib
    found = difflib.get_close_matches(word, sorted(choices), n=1, cutoff=0.6)
    return found[0] if found else None


def unknown_command(word: str) -> str:
    """What `agentgraph WORD` prints on stderr when WORD is no verb, command or viewer word."""
    from . import cli
    near = _nearest(word, cli.names())
    first = f"agentgraph: unknown command {word!r}" + (f"; did you mean {near!r}?" if near else "")
    return first + "\nrun 'agentgraph help' for the list"


def unknown_word(verb: str, word: str) -> str:
    from . import cli
    near = _nearest(word, cli.VERBS[verb])
    first = f"agentgraph {verb}: unknown word {word!r}" + (f"; did you mean {near!r}?" if near else "")
    return first + f"\nrun 'agentgraph help {verb}' for the list"


USAGE = "usage: agentgraph help [VERB | views|graphs|learning|config]"


def main(argv: list[str] | None = None) -> int:
    from . import cli
    args = list(sys.argv[1:] if argv is None else argv)
    # the launcher's own routes (agentgraph/cli.py): an unknown command, a verb with no word, a verb's unknown word
    if args[:1] == ["--unknown"] and len(args) == 2:
        print(unknown_command(args[1]), file=sys.stderr)
        return 2
    if args[:1] == ["--verb"] and len(args) == 2 and args[1] in cli.VERBS:
        print(render_verb(args[1], use_color(sys.stderr)), file=sys.stderr)
        return 2
    if args[:1] == ["--unknown-word"] and len(args) == 3 and args[1] in cli.VERBS:
        print(unknown_word(args[1], args[2]), file=sys.stderr)
        return 2
    if args[:1] in (["-h"], ["--help"]):
        args = args[1:]
    if args == ["help"]:
        args = []  # `agentgraph help help`: the menu
    if len(args) > 1:
        print(USAGE, file=sys.stderr)
        return 2
    text = render(args[0] if args else None, use_color())
    if text is None:
        print(f"agentgraph help: unknown topic {args[0]!r}; try a verb ({', '.join(cli.VERBS)}) or: "
              + ", ".join(GROUPS), file=sys.stderr)
        return 2
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
