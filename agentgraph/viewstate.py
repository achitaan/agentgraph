"""Interactive state of the live view, shared by the CLI and the renderer.

`__main__.py` reads keys, turns them into a new ViewState with `handle_key`,
and passes the state to `view.render(..., state=state)`. `view.py` draws it.
Neither needs to know how the other works. Pure functions, standard library
only.
"""
from __future__ import annotations

from dataclasses import dataclass, replace

# "all" is the dashboard (the Overview tab). Any other value gives that one panel the whole
# screen, so everything it holds can be read by scrolling. "events" is drawn as the Stream tab,
# "graph" as the full-screen live graph (the delegation tree and the task dependency DAG).
PANELS = ("all", "agents", "tasks", "loops", "events", "issues", "usage", "graph")
# Tabs whose rows are items: there `scroll` is the selected row, and enter inspects it.
LIST_PANELS = ("agents", "tasks", "loops", "graph")
INSPECT_PANELS = ("all",) + LIST_PANELS
PAGE = 10  # lines moved by a page key when the caller gives no page size

# The whole keymap: the ? help overlay and the command line epilog.
KEY_HELP = ("1 agents  2 tasks  3 loops  4 events (stream)  5 issues  6 usage  7 graph  0 dashboard  "
            "u usage  v graph  ! blocker  enter inspect  esc back  j/k move  "
            "f active  z zoom  s sidechat  t timeline  d split diff  ? help  q quit")
# The footer hint: short enough (<= 50 columns) that "q quit" survives an 80-column footer.
FOOTER_HINT = "1-7 tabs  v graph  ! jump  ↵ open  ? help  q quit"
# The Graph tab's zoom levels, in the order `z` cycles them: the delegation tree with the DAG, the DAG alone, and
# the 2D topology (the hub, its spokes and a council's seats in Braille).
GRAPH_MODES = ("both", "dag", "topology")
_SCROLL_KEYS = ("j", "down", "k", "up", " ", "pgdn", "b", "pgup", "g", "home", "G", "end")


@dataclass(frozen=True)
class ViewState:
    focus: str = "all"  # one of PANELS
    scroll: int = 0  # first visible line of the focused panel (list tabs: the selected row); the view clamps the top end
    help: bool = False  # show the key help
    jump: int = 0  # presses of ! in a row: the view shows the jump-th trouble node (cycling); 0 is none
    inspect: bool = False  # the detail drawer for the selected agent, step or loop is open
    active_only: bool = False  # Graph tab (`f`): only working, quiet or stuck agents and open or troubled steps
    graph_mode: str = "both"  # Graph tab (`z`): one of GRAPH_MODES
    tasks_timeline: bool = False  # Tasks tab (`t`): the parallel-lanes timeline instead of the list (needs 100 columns)
    split_diff: bool = False  # inspect drawer (`d`): an output's diff side by side (old | new) instead of unified


def handle_key(state: ViewState, key: str, page: int = PAGE) -> ViewState:
    """The state after one key. `key` is a single character or one of the
    names produced by `decode_keys`. Unknown keys leave the state unchanged."""
    page = max(1, int(page))
    if key in _SCROLL_KEYS and state.jump:  # scrolling leaves the blocker cursor where the view put it
        state = replace(state, jump=0)
    if key in ("j", "down"):
        return replace(state, scroll=state.scroll + 1)
    if key in ("k", "up"):
        return replace(state, scroll=max(0, state.scroll - 1))
    if key in (" ", "pgdn"):
        return replace(state, scroll=state.scroll + page)
    if key in ("b", "pgup"):
        return replace(state, scroll=max(0, state.scroll - page))
    if key in ("g", "home"):
        return replace(state, scroll=0)
    if key in ("G", "end"):
        return replace(state, scroll=10**9)  # the view clamps to the last line
    if key == "enter":
        if state.help or (state.focus if state.focus in PANELS else "all") not in INSPECT_PANELS:
            return state
        return replace(state, inspect=not state.inspect)
    if key in ("esc", "backspace") and state.inspect:  # the first press closes only the drawer
        return replace(state, inspect=False)
    if key in ("0", "a", "esc", "backspace"):
        return replace(state, focus="all", scroll=0, help=False, jump=0, inspect=False)
    if key in ("1", "2", "3", "4", "5", "6", "7"):
        return replace(state, focus=PANELS[int(key)], scroll=0, jump=0, inspect=False)
    if key == "u":
        return replace(state, focus="usage", scroll=0, jump=0, inspect=False)
    if key == "v":  # the live graph ("g" stays the vim jump to the top)
        return replace(state, focus="graph", scroll=0, jump=0, inspect=False)
    if key == "!":  # jump_to_blocker: the tasks panel, at the next trouble node
        nxt = state.jump + 1 if state.focus == "tasks" and state.jump else 1
        return replace(state, focus="tasks", scroll=0, help=False, jump=nxt)
    focus = state.focus if state.focus in PANELS else "all"
    if key == "tab":
        return replace(state, focus=PANELS[(PANELS.index(focus) + 1) % len(PANELS)], scroll=0, jump=0, inspect=False)
    if key == "shift-tab":
        return replace(state, focus=PANELS[(PANELS.index(focus) - 1) % len(PANELS)], scroll=0, jump=0, inspect=False)
    if key == "?":
        return replace(state, help=not state.help)
    if key == "t" and focus == "tasks" and not state.help:  # list <-> timeline; the selection stays
        return replace(state, tasks_timeline=not state.tasks_timeline)
    if key == "d" and state.inspect and not state.help:  # unified <-> split diff in the open drawer
        return replace(state, split_diff=not state.split_diff)
    if focus == "graph" and not state.help:
        if key == "f":  # the active-only spotlight
            return replace(state, active_only=not state.active_only, scroll=0)
        if key == "z":  # the next zoom level
            mode = state.graph_mode if state.graph_mode in GRAPH_MODES else GRAPH_MODES[-1]
            return replace(state, graph_mode=GRAPH_MODES[(GRAPH_MODES.index(mode) + 1) % len(GRAPH_MODES)], scroll=0)
    return state


def jump_to_blocker(state: ViewState) -> ViewState:
    """The `!` key: focus the tasks panel at the first trouble node, or the next one on a repeat press."""
    return handle_key(state, "!")


def clamp(state: ViewState, last_line: int) -> ViewState:
    """Limit the scroll position to what the focused panel actually holds."""
    focus = state.focus if state.focus in PANELS else "all"
    scroll = min(max(0, state.scroll), max(0, int(last_line)))
    if focus == state.focus and scroll == state.scroll:
        return state
    return replace(state, focus=focus, scroll=scroll)


_SEQUENCES = {
    b"\x1b[A": "up", b"\x1b[B": "down", b"\x1bOA": "up", b"\x1bOB": "down",
    b"\x1b[5~": "pgup", b"\x1b[6~": "pgdn",
    b"\x1b[H": "home", b"\x1b[F": "end", b"\x1b[1~": "home", b"\x1b[4~": "end",
    b"\x1bOH": "home", b"\x1bOF": "end",
    b"\x1b[Z": "shift-tab", b"\x1bOM": "enter",
}


def decode_keys(data: bytes) -> list[str]:
    """Split raw terminal input into key names. Known escape sequences become
    names ("up", "pgdn", ...), a lone ESC becomes "esc", tab becomes "tab",
    Enter (CR, LF or CR LF) becomes "enter", DEL and Ctrl-H become "backspace",
    Ctrl-C becomes "ctrl-c", and other printable bytes become one-character
    strings. Unknown escape sequences and other control bytes are dropped."""
    keys: list[str] = []
    i = 0
    while i < len(data):
        if data[i] == 0x1B:
            for sequence, name in _SEQUENCES.items():
                if data.startswith(sequence, i):
                    keys.append(name)
                    i += len(sequence)
                    break
            else:
                if i + 1 < len(data) and data[i + 1] in (0x5B, 0x4F):  # unknown CSI / SS3: skip it
                    i += 2
                    while i < len(data) and not 0x40 <= data[i] <= 0x7E:
                        i += 1
                    i += 1
                else:
                    keys.append("esc")
                    i += 1
            continue
        byte = data[i]
        i += 1
        if byte == 0x09:
            keys.append("tab")
        elif byte == 0x0D:
            keys.append("enter")
            if i < len(data) and data[i] == 0x0A:  # CR LF is one Enter
                i += 1
        elif byte == 0x0A:
            keys.append("enter")
        elif byte in (0x7F, 0x08):
            keys.append("backspace")
        elif byte == 0x03:
            keys.append("ctrl-c")
        elif 0x20 <= byte < 0x7F:
            keys.append(chr(byte))
    return keys
