"""Terminal and HTML views of an agentgraph Snapshot.

Standard library only. A frame is drawn into a canvas of cells (character,
foreground, background, bold). Every write is clipped to its own region, so text
cannot cross a border or the terminal width. Motion is a pure function of
snapshot.now. The interactive state (tab, selection, inspect, help) comes from
viewstate.ViewState: the CLI owns the keys, this module owns what they show.

The frame is a tabbed TUI: a two-row chrome (brand, tab strip and live status;
then a KPI strip built greedily from whole chips), the body of the active tab,
and a one-row footer. Rows are assembled from measured columns with fixed
gaps, so a label is shortened with an ellipsis or left out whole, never cut
mid-word or run into its neighbour. Box drawing and the block ramp stay
Unicode unless the caller asks for ASCII (a terminal without UTF-8).
"""
from __future__ import annotations

import html
import math
import re
import textwrap
import time
import unicodedata
from dataclasses import dataclass, replace

from .contract import ESCALATION, GROUPS, GROUP_TITLES, POOL, Snapshot, graph_liveness, group_of, validate
from .viewstate import GRAPH_MODES, KEY_HELP, LIST_PANELS, PANELS, ViewState

Color = tuple[int, int, int]

# --- palette: the Desktop dark warm theme, five semantic hues and no green or teal -----
BG: Color = (19, 17, 17)         # #131111
PANEL: Color = (29, 25, 24)      # #1d1918
RULE: Color = (68, 58, 53)       # #443a35
FAINT: Color = (128, 116, 110)   # a dim neutral for de-emphasised text, not a hue
INK: Color = (232, 224, 218)     # #e8e0da primary text, passed
MUTED: Color = (176, 163, 156)   # #b0a39c secondary, pending, returned
WORK: Color = (212, 154, 74)     # #d49a4a warm amber: active, working, the hub
WARN: Color = (205, 178, 124)    # #cdb27c warm sand: waiting, blocked, quiet, attention
FAIL: Color = (224, 88, 82)      # #e05852 crimson: failed, stalled, error
HUES = (INK, MUTED, WORK, WARN, FAIL)
# On a 16-colour terminal each hue keeps its own slot: amber work is yellow, never the red of a failure.
_ANSI16_FIXED = {INK: 15, MUTED: 7, FAINT: 8, WORK: 3, WARN: 11, FAIL: 1, BG: 0, PANEL: 0}

GROUP_COLOR = {"hub": WORK, "understand": MUTED, "decide": INK, "council": INK, "build": WORK, "verify": INK}
LANE_GROUPS = ("understand", "decide", "build", "verify")
# The lane a group outside LANE_GROUPS is drawn in: council seats sit with the other deciders.
LANE_OF = {"council": "decide", "hub": "decide"}
STATUS_COLOR = {"pending": MUTED, "running": WORK, "returned": MUTED, "passed": INK,
                "failed": FAIL, "blocked": WARN}
STATUS_GLYPH = {"pending": "○", "returned": "◎", "passed": "✓", "failed": "✗", "blocked": "×"}
VERDICT = {"confirmed": ("CONFIRMED", INK), "refuted": ("REFUTED", FAIL),
           "unverifiable": ("UNVERIFIABLE", WARN)}
EVENT_COLOR = {"declared": MUTED, "dispatched": WORK, "returned": MUTED, "retried": WARN,
               "escalated": WARN, "stalled": FAIL, "blocked": WARN, "unblocked": INK,
               "joined": MUTED, "changed": MUTED, "completed": INK, "attempt": WARN,
               "invalidated": FAIL, "amended": MUTED, "discovered": MUTED}
LEGEND_TASKS = (("✓ passed  ", INK), ("◎ returned  ", MUTED), ("▶ running  ", WORK),
                ("○ pending  ", MUTED), ("× blocked  ", WARN), ("✗ failed  ", FAIL),
                ("! stalled", FAIL))
LEGEND_ROSTER = (("● ", WORK), ("busy   ", MUTED), ("◌ ", WARN), ("quiet or stuck   ", MUTED),
                 ("○ ", FAINT), ("idle   ", MUTED), ("* ", MUTED), ("not in config", MUTED))
LEGEND_PROVIDERS = (("✳ ", WORK), ("Claude   ", MUTED), ("⬡ ", INK), ("OpenAI   ", MUTED),
                    ("✦ ", WARN), ("Gemini   ", MUTED), ("○ ", FAINT), ("other", MUTED))
SELECT: Color = (50, 39, 31)     # the selected row: PANEL warmed towards WORK
TAB_ACTIVE: Color = WORK         # the active tab pill
FOCUS_TITLE = {"agents": "AGENTS", "tasks": "TASKS", "loops": "LOOPS", "events": "EVENTS",
               "issues": "ISSUES", "usage": "USAGE", "graph": "GRAPH"}
BLOCK_RAMP = "▁▂▃▄▅▆▇█"  # sparkline levels, lowest first
ASCII_RAMP = ".:=+*#%@"  # the same eight levels for a terminal without UTF-8 (no "-": that is the gap)
GAP = "—"                # a missing value: never drawn as zero
STALE_AFTER = 15.0       # seconds without a successful data read before the data counts as stale
LAG_AFTER = 60.0         # seconds a ready step may wait after its newest dependency finished

# ASCII output (a terminal without UTF-8, or --ascii) is one character per cell, so widths can be
# checked with any tool regardless of locale. Each legend glyph keeps its own character (busy @, quiet or
# stuck c, idle o; Claude A, OpenAI H, Gemini +; failed X beside blocked x), so no two meanings share one.
_ASCII = {
    "━": "=", "┃": "|", "┏": "+", "┓": "+", "┗": "+", "┛": "+", "┣": "+", "┫": "+",
    "┳": "+", "┻": "+", "╋": "+", "─": "-", "│": "|", "┌": "+", "┐": "+", "└": "+",
    "┘": "+", "├": "+", "┤": "+", "┬": "+", "┴": "+", "┼": "+", "┈": "-", "┊": ":",
    "╭": "+", "╮": "+", "╰": "+", "╯": "+", "▌": "|", "▍": "|", "█": "#", "░": ".",
    "◈": "*", "●": "@", "◉": "*", "○": "o", "◐": "o", "▶": ">", "▷": ">", "◂": "<",
    "▲": "^", "▼": "v", "✓": "v", "✗": "X", "×": "x", "→": ">", "←": "<", "⇢": ">",
    "⇠": "<", "◇": "o", "◆": "*", "·": ".", "…": "~", "•": "*", "↳": ">",
    "◎": "O", "◓": "o", "◑": "o", "◒": "o", "◜": "(", "◝": ")", "◞": ")", "◟": "(",
    "—": "-", "–": "-", "½": "1",
    "▁": ".", "▂": ":", "▃": "=", "▄": "+", "▅": "*", "▆": "#", "▇": "%",
    "✳": "A", "⬡": "H", "✦": "+", "◌": "c", "↵": "<", "↑": "^", "↓": "v", "✎": "e", "❯": ">",
    "⌕": "?", "▪": "#", "»": ">", "▏": "|", "▰": "#", "▱": ".", "−": "-",
    "▸": ">", "⇄": "=", "↺": "&", "≈": "~", "╌": "-",
}


# --- text: the single place where values become cells ---------------------------------


def _cell(ch: str) -> str:
    """One terminal cell for one character. Every character takes exactly one column:
    controls, DEL and format characters become spaces; unpaired surrogates, unassigned
    code points, and wide characters (emoji, CJK) become "?". Text from live data
    therefore cannot push a border out of line or break the HTML encoding."""
    code = ord(ch)
    if code < 128:
        return ch if 0x20 <= code < 0x7F else " "
    category = unicodedata.category(ch)
    if category in ("Cs", "Cn"):
        return "?"
    if category in ("Cc", "Cf", "Mn", "Me"):
        return " "
    if unicodedata.east_asian_width(ch) in ("W", "F"):
        return "?"
    return ch


def _ascii(ch: str) -> str:
    if ord(ch) < 128:
        return ch
    if 0x2800 <= ord(ch) <= 0x28FF:  # a Braille cell that reached the canvas: its shape in ASCII
        return _braille_ascii(ord(ch) - 0x2800)
    return _ASCII.get(ch, "?")


DEPTHS = ("truecolor", "256", "16")
_ANSI16 = ((0, 0, 0), (205, 49, 49), (13, 188, 121), (229, 229, 16), (36, 114, 200), (188, 63, 188),
           (17, 168, 205), (229, 229, 229), (102, 102, 102), (241, 76, 76), (35, 209, 139), (245, 245, 67),
           (59, 142, 234), (214, 112, 214), (41, 184, 219), (255, 255, 255))  # the usual 16-colour terminal table
_CUBE = (0, 95, 135, 175, 215, 255)


def _near(value: int, steps) -> int:
    return min(range(len(steps)), key=lambda i: abs(steps[i] - value))


def _distance(a: Color, b: Color) -> int:
    return (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2


def _xterm256(c: Color) -> int:
    """The nearest xterm-256 index: the 6x6x6 cube or the grey ramp, whichever is closer."""
    r, g, b = (_near(v, _CUBE) for v in c)
    cube = (_CUBE[r], _CUBE[g], _CUBE[b])
    grey_index = max(0, min(23, round((sum(c) / 3 - 8) / 10)))
    grey = (8 + 10 * grey_index,) * 3
    if _distance(c, grey) < _distance(c, cube):
        return 232 + grey_index
    return 16 + 36 * r + 6 * g + b


_ANSI16_WARM = (0, 1, 3, 7, 8, 9, 11, 15)  # black, red, yellow, white and greys: never green, cyan, blue or magenta


def _ansi16(c: Color) -> int:
    fixed = _ANSI16_FIXED.get(tuple(c))
    if fixed is not None:
        return fixed
    return min(_ANSI16_WARM, key=lambda i: _distance(c, _ANSI16[i]))


def _sgr(fg: Color, bg: Color, bold: bool, depth: str = "truecolor") -> str:
    weight = "1;" if bold else ""
    if depth == "256":
        return f"\x1b[0;{weight}38;5;{_xterm256(fg)};48;5;{_xterm256(bg)}m"
    if depth == "16":
        f, b = _ansi16(fg), _ansi16(bg)
        fcode = 30 + f if f < 8 else 90 + f - 8
        bcode = 40 + b if b < 8 else 100 + b - 8
        return f"\x1b[0;{weight}{fcode};{bcode}m"
    return (f"\x1b[0;{weight}38;2;{fg[0]};{fg[1]};{fg[2]};"
            f"48;2;{bg[0]};{bg[1]};{bg[2]}m")


def color_depth(environ) -> str:
    """Truecolor when COLORTERM says so, else 256 colours when TERM says so, else the 16 ANSI colours."""
    colorterm = str(environ.get("COLORTERM", "")).lower()
    if "truecolor" in colorterm or "24bit" in colorterm:
        return "truecolor"
    term = str(environ.get("TERM", "")).lower()
    return "256" if "256" in term else "16"


def sparkline(values, ascii: bool = False) -> str:
    """One cell per value, scaled to the largest. A missing value (None, not a number) is a gap,
    never a zero."""
    ramp = ASCII_RAMP if ascii else BLOCK_RAMP
    numbers = []
    for value in _seq(values):
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            numbers.append(None)
        else:
            numbers.append(max(0.0, float(value)))
    present = [v for v in numbers if v is not None]
    top = max(present) if present else 0.0
    out = []
    for v in numbers:
        if v is None:
            out.append("-" if ascii else GAP)
        else:
            out.append(ramp[round(v / top * (len(ramp) - 1)) if top > 0 else 0])
    return "".join(out)


def mix(a: Color, b: Color, t: float) -> Color:
    t = min(1.0, max(0.0, t))
    return (round(a[0] + (b[0] - a[0]) * t), round(a[1] + (b[1] - a[1]) * t),
            round(a[2] + (b[2] - a[2]) * t))


def _pulse(now: float, period: float = 1.8) -> float:
    """A 0..1 breathing curve. It depends only on the frame time."""
    return 0.5 + 0.5 * math.sin(2 * math.pi * now / period)


def _s(value) -> str:
    """Text from any value: None is empty, anything else is its str()."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    try:
        return str(value)
    except Exception:  # a value whose __str__ fails must not stop the frame
        return ""


def _flat(value) -> str:
    return " ".join(_s(value).split())


def _short(value, width: int) -> str:
    """Text cut to at most `width` characters, with an ellipsis when it is cut."""
    text = _s(value)
    if width <= 0:
        return ""
    if len(text) <= width:
        return text
    if width == 1:
        return "…"
    return text[: width - 1] + "…"


def _short_prose(value, width: int) -> str:
    """Prose (a goal, a note, an activity, a session title) cut to at most `width` characters: at the last space
    when that keeps at least half the room, else at a character, with no space left before the ellipsis. Ids,
    names and paths use `_short`, whose cut is always at the same character."""
    text = _s(value)
    if width <= 1 or len(text) <= width:
        return _short(text, width)
    cut = text[: width - 1]
    space = text.rfind(" ", 0, width)
    if space >= width // 2:
        cut = text[:space]
    return cut.rstrip() + "…"


def _fit(value, width: int) -> str:
    """Exactly `width` characters: padded with spaces, or cut with an ellipsis."""
    if width <= 0:
        return ""
    return _short(value, width).ljust(width)


def _seq(value) -> list:
    if value is None:
        return []
    if isinstance(value, (str, bytes)):
        return [value]
    try:
        return list(value)
    except TypeError:
        return []


def _int(value, default: int = 0) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return max(0, number)


def _num(value) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return number if math.isfinite(number) else 0.0


# --- time: every conversion goes through these helpers ----------------------------------

_MIN_TIME, _MAX_TIME = 0.0, 4102444800.0  # Same frame-clock range as --at: 1970 through 2100.


def _time_or_none(value, *, zero_is_missing: bool = True):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(number) or not _MIN_TIME <= number <= _MAX_TIME:
        return None
    if zero_is_missing and number == 0:
        return None  # Graph/session timestamps use zero for an unrecorded time.
    return number


def _clock(value) -> float:
    """A valid frame clock, including epoch zero; invalid input freezes motion."""
    return _time_or_none(value, zero_is_missing=False) or 0.0


def _when(value, *, frame: bool = False) -> str:
    """Clock time of a unix timestamp, or an en dash when the time is missing or impossible."""
    moment = _time_or_none(value, zero_is_missing=not frame)
    if moment is None:
        return "–"
    try:
        return time.strftime("%H:%M:%S", time.localtime(moment))
    except (OverflowError, OSError, ValueError):
        return "–"


def _dur(seconds: float) -> str:
    seconds = max(0, int(seconds))
    if seconds >= 3600:
        return f"{seconds // 3600}h {(seconds % 3600) // 60:02}m"
    if seconds >= 60:
        return f"{seconds // 60}m {seconds % 60:02}s"
    return f"{seconds}s"


def _span(start, end) -> str:
    """Time between two timestamps, or an en dash when either one is missing."""
    a, b = _time_or_none(start), _time_or_none(end)
    if a is None or b is None or b < a:
        return "–"
    return _dur(b - a)


def _tok(n) -> str:
    n = _int(n)
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}k"
    return str(n)


# --- segments: (text, fg[, bold[, inverse]]) drawn left to right -----------------------


def _seg(seg):
    """Normalise a segment to (text, fg, bold, inverse)."""
    text, fg = _s(seg[0]), seg[1]
    bold = seg[2] if len(seg) > 2 else False
    inverse = seg[3] if len(seg) > 3 else False
    return text, fg, bold, inverse


def _clip_segments(segs, width: int):
    out, used = [], 0
    for seg in segs:
        if used >= width:
            break
        text = _s(seg[0])[: width - used]
        out.append((text,) + tuple(seg[1:]))
        used += len(text)
    return out


def _draw_segments(c, x: int, y: int, segs, bg=None) -> int:
    """Write segments left to right. Inverse segments are badges. Returns the end column."""
    cursor = x
    for seg in segs:
        text, fg, bold, inverse = _seg(seg)
        if inverse:
            c.put(cursor, y, text, BG, fg, True)
        else:
            c.put(cursor, y, text, fg, bg, bold)
        cursor += len(text)
    return cursor


# --- the canvas -------------------------------------------------------------------------


@dataclass
class Cell:
    ch: str = " "
    fg: Color = INK
    bg: Color = BG
    bold: bool = False


class Canvas:
    """A grid of cells. Writes outside the active region are dropped.
    `last_line` is set by a focused panel: the greatest useful scroll value."""

    def __init__(self, width: int, height: int):
        self.width = max(1, int(width))
        self.height = max(1, int(height))
        self.rows = [[Cell() for _ in range(self.width)] for _ in range(self.height)]
        self.content = [[False] * self.width for _ in range(self.height)]
        self.boxes: list[tuple[int, int, int, int]] = []
        self.clip = (0, 0, self.width, self.height)
        self.last_line = 0
        self.page = 0
        self.scroll = 0  # the scroll a focused panel was drawn at (the `!` jump moves it)
        self.ascii = False  # terminal output maps every glyph to ASCII (a terminal without UTF-8)

    # regions and raw cells -------------------------------------------------------
    def region(self, x: int, y: int, w: int, h: int) -> None:
        self.clip = (max(0, x), max(0, y), min(self.width, x + w), min(self.height, y + h))

    def _inside(self, x: int, y: int) -> bool:
        x0, y0, x1, y1 = self.clip
        return x0 <= x < x1 and y0 <= y < y1

    def _set(self, x: int, y: int, ch: str, fg: Color, bg, bold: bool = False) -> None:
        if 0 <= x < self.width and 0 <= y < self.height:
            cell = self.rows[y][x]
            cell.ch, cell.fg, cell.bold = ch, fg, bold
            if bg is not None:
                cell.bg = bg
            self.content[y][x] = True

    # drawing -----------------------------------------------------------------------
    def put(self, x: int, y: int, text, fg: Color = INK, bg=None, bold: bool = False) -> None:
        if not 0 <= y < self.height:
            return
        for i, ch in enumerate(_s(text)):
            if self._inside(x + i, y):
                self._set(x + i, y, _cell(ch), fg, bg, bold)

    def border_text(self, x: int, y: int, segments, bg=None) -> None:
        """Write styled text on a border row, ignoring the content region."""
        saved = self.clip
        self.clip = (0, 0, self.width, self.height)
        for seg in segments:
            text, fg, bold, inverse = _seg(seg)
            for i, ch in enumerate(text):
                if inverse:
                    self._set(x + i, y, _cell(ch), BG, fg, True)
                else:
                    self._set(x + i, y, _cell(ch), fg, bg, bold)
            x += len(text)
        self.clip = saved

    def fill(self, x: int, y: int, w: int, h: int, bg: Color, content: bool = False) -> None:
        for yy in range(max(0, y), min(self.height, y + h)):
            for xx in range(max(0, x), min(self.width, x + w)):
                if self._inside(xx, yy):
                    cell = self.rows[yy][xx]
                    cell.ch, cell.fg, cell.bg, cell.bold = " ", INK, bg, False
                    if content:
                        self.content[yy][xx] = True

    def box(self, x: int, y: int, w: int, h: int, title: str = "", accent: Color = RULE,
            bg: Color = PANEL, right: str = "", edge: Color | None = None, foot: str = "") -> None:
        """A rounded card. The border is `edge` (default: `accent`), the title `accent`. The title,
        the right note and the bottom note are each shown whole or not at all."""
        saved = self.clip
        self.clip = (0, 0, self.width, self.height)
        edge = accent if edge is None else edge
        if w >= 4 and h >= 3:
            self.fill(x + 1, y + 1, w - 2, h - 2, bg)
            r, b = x + w - 1, y + h - 1
            for xx in range(x + 1, r):
                self._set(xx, y, "─", edge, bg)
                self._set(xx, b, "─", edge, bg)
            for yy in range(y + 1, b):
                self._set(x, yy, "│", edge, bg)
                self._set(r, yy, "│", edge, bg)
            self._set(x, y, "╭", edge, bg)
            self._set(r, y, "╮", edge, bg)
            self._set(x, b, "╰", edge, bg)
            self._set(r, b, "╯", edge, bg)
            self.boxes.append((x, y, w, h))
            label = f" {_flat(title)} " if title else ""
            tail = f" {_flat(right)} " if right else ""
            if label and len(label) + len(tail) + 6 <= w:
                self.border_text(x + 2, y, [(label, accent, True)], bg)
                if tail:
                    self.border_text(r - len(tail) - 1, y, [(tail, MUTED)], bg)
            elif label and len(label) + 6 <= w:
                self.border_text(x + 2, y, [(label, accent, True)], bg)
            note = f" {_flat(foot)} " if foot else ""
            if note and len(note) + 6 <= w:
                self.border_text(r - len(note) - 1, b, [(note, FAINT)], bg)
        self.clip = saved

    # output ------------------------------------------------------------------------------
    def rows_ansi(self, color: bool = True, depth: str = "truecolor") -> list[str]:
        """The rows as terminal text: coloured at `depth` (truecolor, 256 or 16), or plain text.
        Plain text keeps the Unicode borders and glyphs; only an ASCII canvas (`self.ascii`, for a
        terminal without UTF-8) maps every cell to one ASCII character, coloured or not."""
        depth = depth if depth in DEPTHS else "truecolor"
        glyph = _ascii if self.ascii else (lambda ch: ch)
        out = []
        for row in self.rows:
            parts, last = [], None
            for cell in row:
                if color:
                    key = (cell.fg, cell.bg, cell.bold)
                    if key != last:
                        parts.append(_sgr(cell.fg, cell.bg, cell.bold, depth))
                        last = key
                    parts.append(glyph(cell.ch))
                else:
                    parts.append(glyph(cell.ch))
            text = "".join(parts)
            out.append(text + "\x1b[0m" if color else text.rstrip())
        return out

    def plain(self) -> str:
        return "\n".join(self.rows_ansi(color=False))

    def to_html(self) -> str:
        chunks = []
        for row in self.rows:
            spans, run, text = [], None, []
            for cell in row:
                key = (cell.fg, cell.bg, cell.bold)
                if run is not None and key != run:
                    spans.append(self._span("".join(text), run))
                    text = []
                run = key
                text.append(cell.ch)
            if text:
                spans.append(self._span("".join(text), run))
            chunks.append("".join(spans))
        return "\n".join(chunks)

    @staticmethod
    def _span(text: str, style) -> str:
        fg, bg, bold = style
        weight = "700" if bold else "400"
        return (f'<span style="color:rgb({fg[0]},{fg[1]},{fg[2]});'
                f'background:rgb({bg[0]},{bg[1]},{bg[2]});font-weight:{weight}">'
                f"{html.escape(text)}</span>")


# --- Braille: 2 x 4 dots a cell, for curves, arcs and fine charts ---------------------------

# The dot bit of pixel (column, row) inside one cell: U+2800 plus the sum of the lit dots.
_BRAILLE_BITS = ((0x01, 0x02, 0x04, 0x40), (0x08, 0x10, 0x20, 0x80))
_BRAILLE_DIAG_DOWN = 0x01 | 0x02 | 0x20 | 0x80  # top left to bottom right: "\"
_BRAILLE_DIAG_UP = 0x08 | 0x10 | 0x04 | 0x40    # top right to bottom left: "/"


def _braille_ascii(bits: int) -> str:
    """One Braille cell's shape as one ASCII character: a fill from the bottom by its height (`.` `:` `+` `#`), a
    diagonal (`/` `\\`), a level line (`-`), an upright line (`:`), one or two loose dots (`.`), anything else `+`."""
    bits &= 0xFF
    if not bits:
        return " "
    lit = [[bool(bits & _BRAILLE_BITS[c][r]) for r in range(4)] for c in range(2)]
    count = bin(bits).count("1")
    if count >= 7:
        return "#"
    rows = {r for c in range(2) for r in range(4) if lit[c][r]}
    if len(rows) == 1 and 3 not in rows:
        return "-"
    heights = []
    for column in lit:
        top = next((r for r in range(4) if column[r]), 4)
        if any(not column[r] for r in range(top, 4)):
            heights = None
            break
        heights.append(4 - top)
    if heights is not None:
        return ".:+#"[max(heights) - 1]
    if not bits & ~_BRAILLE_DIAG_DOWN and rows & {0, 1} and rows & {2, 3}:
        return "\\"
    if not bits & ~_BRAILLE_DIAG_UP and rows & {0, 1} and rows & {2, 3}:
        return "/"
    if not any(lit[0]) or not any(lit[1]):
        return ":"
    return "." if count <= 2 else "+"


class BrailleGrid:
    """A sub-cell drawing surface: `cols` x `rows` terminal cells hold (2 cols) x (4 rows) pixels, each cell one
    Braille character U+2800..U+28FF. Pixel (0, 0) is the top left; a cell takes the colour of the last dot drawn in
    it. Pure: `cells` gives the characters (ASCII shapes when asked) and `flush` writes the lit cells to a canvas."""

    def __init__(self, cols: int, rows: int):
        self.cols, self.rows = max(0, int(cols)), max(0, int(rows))
        self.width, self.height = self.cols * 2, self.rows * 4
        self.bits = [[0] * self.cols for _ in range(self.rows)]
        self.colors = [[FAINT] * self.cols for _ in range(self.rows)]

    def dot(self, px, py, color: Color = INK) -> None:
        px, py = int(round(px)), int(round(py))
        if 0 <= px < self.width and 0 <= py < self.height:
            self.bits[py // 4][px // 2] |= _BRAILLE_BITS[px % 2][py % 4]
            self.colors[py // 4][px // 2] = color

    def line(self, x0, y0, x1, y1, color: Color = INK) -> None:
        """Bresenham, both ends included."""
        x0, y0, x1, y1 = (int(round(v)) for v in (x0, y0, x1, y1))
        dx, dy = abs(x1 - x0), -abs(y1 - y0)
        sx, sy = (1 if x0 < x1 else -1), (1 if y0 < y1 else -1)
        err = dx + dy
        for _ in range(dx - dy + 1):
            self.dot(x0, y0, color)
            if x0 == x1 and y0 == y1:
                break
            e2 = 2 * err
            if e2 >= dy:
                err += dy
                x0 += sx
            if e2 <= dx:
                err += dx
                y0 += sy

    def arc(self, cx, cy, rx, ry, a0, a1, color: Color = INK) -> list:
        """An elliptic arc from angle a0 to a1 (degrees, counter-clockwise from +x, y up). Returns its points."""
        steps = max(8, int(abs(a1 - a0) / 360 * 2 * math.pi * max(abs(rx), abs(ry), 1)))
        points = [(cx + rx * math.cos(math.radians(a0 + (a1 - a0) * i / steps)),
                   cy - ry * math.sin(math.radians(a0 + (a1 - a0) * i / steps))) for i in range(steps + 1)]
        self.polyline(points, color)
        return points

    def curve(self, x0, y0, cx, cy, x1, y1, color: Color = INK) -> list:
        """A quadratic Bezier from (x0, y0) to (x1, y1) bent towards (cx, cy). Returns its points, start first."""
        steps = max(4, int((abs(x1 - x0) + abs(y1 - y0)) / 2))
        points = []
        for i in range(steps + 1):
            t = i / steps
            points.append(((1 - t) ** 2 * x0 + 2 * (1 - t) * t * cx + t * t * x1,
                           (1 - t) ** 2 * y0 + 2 * (1 - t) * t * cy + t * t * y1))
        self.polyline(points, color)
        return points

    def polyline(self, points, color: Color = INK) -> None:
        for (ax, ay), (bx, by) in zip(points, points[1:]):
            self.line(ax, ay, bx, by, color)
        if len(points) == 1:
            self.dot(points[0][0], points[0][1], color)

    def cells(self, ascii: bool = False) -> list:
        """Rows of (character, colour); a cell with no dot is a space."""
        return [[((_braille_ascii(b) if ascii else chr(0x2800 + b)) if b else " ", self.colors[y][x])
                 for x, b in enumerate(row)] for y, row in enumerate(self.bits)]

    def flush(self, canvas, x0: int, y0: int, bg=None) -> None:
        """Write every lit cell at (x0, y0) on `canvas`; ASCII shapes on an ASCII canvas (no byte above 0x7F)."""
        for y, row in enumerate(self.cells(bool(getattr(canvas, "ascii", False)))):
            for x, (ch, colour) in enumerate(row):
                if ch != " ":
                    canvas.put(x0 + x, y0 + y, ch, colour, bg)


# --- what a frame needs, normalised once ------------------------------------------------
# Snapshot data comes from files and a database and may be incomplete. Everything the
# view reads is copied into plain records below. Identifiers, paths and commands retain
# their original text; only None/numeric/time handling is normalised here. Character
# safety belongs to _cell(), and validation always sees the original graph.


@dataclass
class _N:
    """A task node, normalised. `index` is its position in the graph."""
    index: int
    id: str
    type: str
    agent: str
    goal: str
    status: str
    deps: list
    scope: list
    done_when: str
    attempts: int
    tiers: list
    evidence: str
    baseline: str
    outputs: str
    changed: list
    failure: str
    stalled: bool
    verdict: str
    wave: int = 1
    pos: int = 0
    wave_size: int = 1
    # What the database confirms (live, quiet, orphan, unreported, or None: not known). Set for each frame by
    # _context, never stored in the graph; None draws a running node as it always was.
    liveness: str | None = None
    idle: float | None = None   # seconds the session has been idle, when quiet and known
    finished: float | None = None  # when the step finished, if recorded
    stuck: bool = False         # its busy session is stuck mid-stream (sources.stuck_since): drawn as quiet
    session: str = ""           # the OpenCode session of its current run
    artifacts: list = None      # [(id, path, revision)] the outputs it keeps
    started: float | None = None
    feedback_to: list = None    # the steps a check sends its findings back to (rework edges, not dependencies)
    inputs: list = None         # [(from node, artifact id, revision)] the outputs it reads


@dataclass
class _E:
    time: float | None
    node: str
    event: str
    note: str


@dataclass
class _O:
    id: str
    text: str
    nodes: list


@dataclass
class _S:
    """One OpenCode session, normalised."""
    id: str
    agent: str
    title: str
    model: str
    effort: str
    busy: bool
    updated: float | None
    cost: float
    tin: int
    tout: int
    root: bool
    stuck: bool = False  # busy, but its newest tool call stopped changing (sources.stuck_since)
    parent_id: str | None = None  # the session that started it: the live graph nests a child under its parent


@dataclass
class _A:
    """One agent of the roster. It is drawn only if the configuration, a session or the
    graph names it (`sources`); `configured` says whether the configuration does."""
    name: str
    group: str
    pool: int | None = None
    model: str = ""
    effort: str = ""
    configured: bool = False
    model_from_sessions: bool = False
    sources: set = None
    sessions: list = None
    busy: int = 0

    def __post_init__(self):
        self.sources = set() if self.sources is None else self.sources
        self.sessions = [] if self.sessions is None else self.sessions


@dataclass
class _G:
    """A task graph as the view reads it. Derived once per graph version."""
    task: str
    goal: str
    status: str
    created: float | None
    updated: float | None
    revision: int
    nodes: list
    by_id: dict
    flat: list           # nodes in wave order, the order of the spine
    events: list
    objectives: list     # (_O, state), state is delivered, partial or open
    problems: list       # validate(), or the reason it could not run
    passed: int
    coverage: tuple      # (delivered, total) objectives
    loops: list          # nodes with loop data, most urgent first
    not_started: list    # nodes with no loop data yet
    handoffs: set        # (from, to) pairs seen in the tiers of this graph


def _node(raw, index: int) -> _N:
    return _N(index=index,
              id=_s(getattr(raw, "id", "")),
              type=_s(getattr(raw, "type", "")),
              agent=_s(getattr(raw, "agent", "")),
              goal=_s(getattr(raw, "goal", "")),
              status=_s(getattr(raw, "status", "")),
              deps=[_s(d) for d in _seq(getattr(raw, "depends_on", None))],
              scope=[_s(p) for p in _seq(getattr(raw, "scope", None))],
              done_when=_s(getattr(raw, "done_when", "")),
              attempts=_int(getattr(raw, "attempts", 0)),
              tiers=[_s(t) for t in _seq(getattr(raw, "tiers", None))],
              evidence=_s(getattr(raw, "evidence", "")),
              baseline=_s(getattr(raw, "baseline", "")),
              outputs=_s(getattr(raw, "outputs", "")),
              changed=[_s(p) for p in _seq(getattr(raw, "changed_paths", None))],
              failure=_s(getattr(raw, "failure_kind", "")),
              stalled=bool(getattr(raw, "stalled", False)),
              verdict=_s(getattr(raw, "verdict", "")),
              finished=_time_or_none(getattr(raw, "finished", None)),
              session=_s(getattr(raw, "session", "")),
              started=_time_or_none(getattr(raw, "started", None)),
              feedback_to=[t for t in (_s(x) for x in _seq(getattr(raw, "feedback_to", None))) if t],
              artifacts=[(_s(getattr(a, "id", "")), _s(getattr(a, "path", "")), _int(getattr(a, "revision", 1), 1))
                         for a in _seq(getattr(raw, "artifacts", None)) if a is not None],
              inputs=[(_s(getattr(i, "from_node", "")), _s(getattr(i, "artifact", "")), _int(getattr(i, "revision", 1), 1))
                      for i in _seq(getattr(raw, "inputs", None)) if i is not None])


def _event(raw) -> _E:
    return _E(time=_time_or_none(getattr(raw, "time", None)),
              node=_s(getattr(raw, "node", "")),
              event=_s(getattr(raw, "event", "")),
              note=_s(getattr(raw, "note", "")))


def _objective(raw) -> _O:
    return _O(id=_s(getattr(raw, "id", "")), text=_s(getattr(raw, "text", "")),
              nodes=[_s(n) for n in _seq(getattr(raw, "nodes", None))])


def _session(raw, root: bool = False) -> _S:
    return _S(id=_s(getattr(raw, "id", "")),
              agent=_s(getattr(raw, "agent", "")),
              title=_s(getattr(raw, "title", "")),
              model=_s(getattr(raw, "model", "")),
              effort=_s(getattr(raw, "effort", "")),
              busy=bool(getattr(raw, "busy", False)),
              updated=_time_or_none(getattr(raw, "updated", None)),
              cost=_num(getattr(raw, "cost", 0.0)),
              tin=_int(getattr(raw, "tokens_in", 0)),
              tout=_int(getattr(raw, "tokens_out", 0)),
              root=root,
              parent_id=_s(getattr(raw, "parent_id", None)) or None,
              stuck=bool(getattr(raw, "busy", False)) and _number_or_none(getattr(raw, "stuck_since", None)) is not None)


def _has_loop_data(n: _N) -> bool:
    """A node has loop data once it has started, or has any recorded loop field.
    A planned node with only a goal and a done_when has none yet."""
    return (n.status != "pending" or n.attempts > 0 or bool(n.tiers) or bool(n.evidence)
            or bool(n.baseline) or n.stalled or bool(n.failure) or bool(n.verdict)
            or bool(n.outputs) or bool(n.changed))


_LOOP_RANK = {"blocked": 1, "returned": 2, "running": 3}


def _loop_rank(n: _N) -> int:
    """Most urgent first: stalled or failed; blocked; returned (it waits for the orchestrator's
    check, so it needs action now); running (work in progress); everything else."""
    if n.stalled or n.status == "failed":
        return 0
    return _LOOP_RANK.get(n.status, 4)


def _layers(nodes: list) -> list:
    """Dependency waves: wave 0 has no dependencies, wave n depends on earlier waves.
    Unknown dependencies are ignored; nodes in a cycle form one last wave."""
    known = {n.id for n in nodes}
    placed: set = set()  # ids that are already in an earlier wave
    layers: list = []
    remaining = list(nodes)
    while remaining:
        ready = [n for n in remaining if all(d in placed or d not in known for d in n.deps)]
        if not ready:
            layers.append(remaining)
            break
        layers.append(ready)
        placed.update(n.id for n in ready)
        taken = {id(n) for n in ready}  # by identity: two nodes may share an id, and both stay
        remaining = [n for n in remaining if id(n) not in taken]
    return layers


def _build_graph(graph) -> _G:
    nodes = [_node(raw, i) for i, raw in enumerate(_seq(getattr(graph, "nodes", None)))]
    by_id: dict = {}
    for n in nodes:
        by_id.setdefault(n.id, n)
    flat: list = []
    for wave_no, layer in enumerate(_layers(nodes), 1):
        for pos, n in enumerate(layer):
            n.wave, n.pos, n.wave_size = wave_no, pos, len(layer)
            flat.append(n)
    events = [_event(raw) for raw in _seq(getattr(graph, "events", None))]
    objectives_raw = [_objective(raw) for raw in _seq(getattr(graph, "objectives", None))]
    status_of = {n.id: n.status for n in nodes}
    objectives = []
    for o in objectives_raw:
        if o.nodes and all(status_of.get(i) == "passed" for i in o.nodes):
            state = "delivered"
        elif any(status_of.get(i) == "passed" for i in o.nodes):
            state = "partial"
        else:
            state = "open"
        objectives.append((o, state))
    delivered = sum(1 for _, state in objectives if state == "delivered")
    task = _s(getattr(graph, "task", ""))
    status = _s(getattr(graph, "status", ""))
    revision = _int(getattr(graph, "revision", 1), 1)
    problems: list = []
    try:
        problems = [_s(message) for message in validate(graph)]
    except Exception as exc:  # a malformed graph is reported, never fatal
        problems = [f"could not check the graph ({_short(exc, 80)})"]
    handoffs = {(a, b) for n in nodes for a, b in zip(n.tiers, n.tiers[1:])}
    return _G(task=task, goal=_s(getattr(graph, "goal", "")), status=status,
              created=_time_or_none(getattr(graph, "created", None)),
              updated=_time_or_none(getattr(graph, "updated", None)),
              revision=revision, nodes=nodes, by_id=by_id, flat=flat, events=events,
              objectives=objectives, problems=problems,
              passed=sum(1 for n in nodes if n.status == "passed"),
              coverage=(delivered, len(objectives)),
              loops=sorted((n for n in nodes if _has_loop_data(n)), key=_loop_rank),
              not_started=[n for n in nodes if not _has_loop_data(n)],
              handoffs=handoffs)


_DERIVED: dict = {}


def _fingerprint_value(value):
    """An immutable copy of containers, retaining scalar text without normalising it."""
    if isinstance(value, (list, tuple)):
        return tuple(_fingerprint_value(item) for item in value)
    if isinstance(value, dict):
        return tuple((key, _fingerprint_value(item)) for key, item in value.items())
    return value


def _record_stamp(record, fields):
    return tuple(_fingerprint_value(getattr(record, name, None)) for name in fields)


_NODE_FIELDS = ("id", "type", "agent", "goal", "status", "depends_on", "scope", "done_when",
                "attempts", "tiers", "evidence", "session", "started", "finished", "baseline",
                "outputs", "changed_paths", "failure_kind", "stalled", "verdict", "artifacts",
                "feedback_to", "inputs")


def _graph_stamp(graph) -> tuple:
    # Linear, cheap field comparisons catch in-place edits even without an updated bump.
    # Include validation inputs too: a changed path or command must never reuse a verdict.
    return (_record_stamp(graph, ("path", "task", "goal", "status", "created", "updated", "revision")),
            tuple(_record_stamp(n, _NODE_FIELDS) for n in _seq(getattr(graph, "nodes", None))),
            tuple(_record_stamp(o, ("id", "text", "nodes")) for o in _seq(getattr(graph, "objectives", None))),
            tuple(_record_stamp(e, ("time", "node", "event", "note")) for e in _seq(getattr(graph, "events", None))))


def _derive_graph(graph) -> _G:
    """The derived view of a graph, computed once per graph version. The cache holds the
    graph itself, so its identity cannot be reused while the entry is alive."""
    stamp = _graph_stamp(graph)
    cached = _DERIVED.get(id(graph))
    if cached is not None and cached[0] is graph and cached[1] == stamp:
        return cached[2]
    value = _build_graph(graph)
    if len(_DERIVED) >= 8:
        _DERIVED.clear()
    _DERIVED[id(graph)] = (graph, stamp, value)
    return value


# --- the roster: only what the configuration, the sessions or the graph names -----------

_GROUP_RANK = {name: rank for rank, name in enumerate(GROUPS)}


def _roster_key(agent: _A, order: dict):
    """Display order: the configured roster's own order, then group order, then the casefolded name.
    No agent name is built in: verifier, modeler and any council seat sort by the same rule."""
    return (order.get(agent.name, len(order)), _GROUP_RANK.get(agent.group, len(GROUPS)),
            agent.name.casefold(), agent.name)


def _roster(snap: Snapshot, graph, sessions: list, root):
    """Who is on the roster. The hub is the root session's agent. Any other agent is drawn
    only if the configuration lists it, one of its sessions is running, or the graph names
    it. A session of a drawn agent fills in its model and effort when the configuration has
    none."""
    agents: dict[str, _A] = {}
    config: dict[str, dict] = {}
    order: dict[str, int] = {}  # configured roster order

    def get(name: str) -> _A:
        if name not in agents:
            agents[name] = _A(name=name, group=group_of(name), pool=POOL.get(name))
        return agents[name]

    for raw in _seq(snap.roster):
        name = _s(getattr(raw, "name", ""))
        if not name:
            continue
        a = get(name)
        order.setdefault(name, len(order))
        a.configured = True
        a.sources.add("config")
        group = _flat(getattr(raw, "group", ""))
        a.group = group if group in GROUPS else group_of(name)
        pool = _int(getattr(raw, "pool", None), 0)
        a.pool = pool or POOL.get(name)
        config[name] = {"model": _flat(getattr(raw, "model", "")),
                        "effort": _flat(getattr(raw, "effort", ""))}
        a.model = config[name]["model"]
        a.effort = config[name]["effort"]
    if root is not None and root.agent:
        hub_name = root.agent
    else:
        configured_hub = [a.name for a in agents.values() if a.configured and a.group == "hub"]
        hub_name = configured_hub[0] if configured_hub else "orchestrator"
    hub = get(hub_name)  # created before any session is attached, so a busy root always counts
    hub.group = "hub"
    hub.pool = None
    for s in sessions:  # a running session puts its agent on the roster, configured or not
        if s.agent and s.busy:
            get(s.agent).sources.add("session")
    if graph is not None:
        for n in graph.nodes:
            for name in [n.agent, *n.tiers]:
                if name and name != "user":
                    get(name).sources.add("graph")
    for s in sorted(sessions, key=lambda x: x.updated or 0.0):  # newest last: it wins
        owner = hub if s.root else (agents.get(s.agent) if s.agent else None)
        if owner is None:  # an idle session of an agent that nothing else names is not drawn
            continue
        owner.sessions.append(s)
        if s.busy:
            owner.busy += 1
        if not config.get(owner.name, {}).get("model") and s.model:
            owner.model, owner.model_from_sessions = s.model, True
        if not config.get(owner.name, {}).get("effort") and s.effort:
            owner.effort = s.effort
    others = [a for a in agents.values() if a is not hub and a.sources]
    others.sort(key=lambda a: _roster_key(a, order))  # sorted by the agent's own group, before lane folding
    for a in others:
        if a.group not in LANE_GROUPS:
            a.group = LANE_OF.get(a.group, "build")
    groups = {g: [a for a in others if a.group == g] for g in LANE_GROUPS}
    return hub, groups, others


@dataclass
class _Ctx:
    snap: Snapshot
    now: float               # finite: the animation and the clock use this
    source: str
    hint: str
    state: ViewState
    graph: object            # _G or None
    hub: _A
    groups: dict             # group name -> [_A], display order
    agents: list             # every agent but the hub, display order
    sessions: list           # root first, then the child sessions
    root: object             # _S or None: decided by snapshot.root alone
    running: int             # busy sessions, root included
    warnings: list
    telemetry: dict = None   # the optional envelope from the CLI; None draws every telemetry field as a dash
    ascii: bool = False      # sparklines use the ASCII ramp
    blocks: dict = None      # node id -> pending steps it holds up, transitively
    lag: dict = None         # node id -> seconds a ready pending step has waited
    trouble: list = None     # nodes for `!`: blocked, then failed or stalled, then quiet, orphan or stuck
    held: int | None = None  # unique steps that are blocked or held up; None without a graph
    memo: dict = None        # values derived once per frame (the checker index, loop tags, the Graph tab's layout)

    def __post_init__(self):
        self.memo = {} if self.memo is None else self.memo
        self.telemetry = self.telemetry if isinstance(self.telemetry, dict) else {}
        self.blocks = {} if self.blocks is None else self.blocks
        self.lag = {} if self.lag is None else self.lag
        self.trouble = [] if self.trouble is None else self.trouble


def _apply_liveness(graph, raw, snap: Snapshot, now: float) -> None:
    """Mark each node of the derived graph with what the database confirms (`contract.node_liveness`), the same
    rule the snapshot uses. A graph or snapshot that cannot say leaves every node unmarked."""
    if graph is None:
        return
    for n in graph.nodes:
        n.liveness, n.idle, n.stuck = None, None, False
    try:
        known = getattr(snap, "known", None)
        if known is None:  # a snapshot made without the whole database: the sessions it lists
            listed = ([snap.root] if snap.root is not None else []) + [r for r in _seq(snap.sessions) if r is not None]
            known = {r.id: r for r in listed if isinstance(getattr(r, "id", None), str)} or None
        found = dict(graph_liveness(raw, known))
        # A busy session stuck mid-stream (sources.stuck_since) is quiet since its last change, as on the Desktop.
        for node in _seq(getattr(raw, "nodes", None)):
            sid = getattr(node, "session", None)
            session = known.get(sid) if known is not None and isinstance(sid, str) else None
            since = getattr(session, "stuck_since", None) if session is not None and getattr(session, "busy", False) else None
            node_id = getattr(node, "id", None)
            state = found.get(node_id, (None, None))[0]
            if (getattr(node, "status", None) == "running" and state == "live"
                    and isinstance(since, (int, float)) and not isinstance(since, bool)):
                found[node_id] = ("quiet", float(since), True)
    except Exception:  # loose or partial data: draw as before
        return
    by_id = {}
    for n in graph.nodes:
        by_id.setdefault(n.id, n)
    for node_id, found_state in found.items():
        state, since = found_state[0], found_state[1]
        n = by_id.get(_s(node_id))
        if n is None or state is None:
            continue
        n.liveness = state
        n.stuck = len(found_state) > 2
        if state == "quiet":
            moment = _time_or_none(since)
            n.idle = max(0.0, now - moment) if moment is not None else None


def _troubled(n: _N) -> bool:
    """A step that holds up the work after it: failed, blocked, stalled, quiet, orphan or stuck."""
    return (n.status in ("failed", "blocked") or n.stalled or n.stuck
            or (n.status == "running" and n.liveness in ("quiet", "orphan")))


def _trouble_rank(n: _N):
    if n.status == "blocked":
        return 0
    if n.status == "failed" or n.stalled:
        return 1
    if n.stuck or (n.status == "running" and n.liveness in ("quiet", "orphan")):
        return 2
    return None


def _analyse(graph, now: float):
    """(blocks, lag, trouble, held) for one frame: who holds up whom, which ready steps wait, and the `!` order."""
    if graph is None:
        return {}, {}, [], None
    dependents: dict = {}
    for n in graph.nodes:
        for d in n.deps:
            dependents.setdefault(d, []).append(n)
    blocks, held = {}, {n.id for n in graph.nodes if n.status == "blocked"}
    for n in graph.flat:
        if not _troubled(n):
            continue
        seen, stack, pending = {id(n)}, list(dependents.get(n.id, [])), set()
        while stack:
            m = stack.pop()
            if id(m) in seen:
                continue
            seen.add(id(m))
            if m.status == "pending":
                pending.add(m.id)
            stack.extend(dependents.get(m.id, []))
        if pending:
            blocks[n.id] = len(pending)
            held |= pending
    lag = {}
    for n in graph.flat:
        if n.status != "pending" or not n.deps:
            continue
        deps = [graph.by_id.get(d) for d in n.deps]
        if any(d is None or d.status != "passed" for d in deps):
            continue
        times = [d.finished for d in deps if d.finished is not None]
        if times and now - max(times) > LAG_AFTER:
            lag[n.id] = now - max(times)
    ranked = [(rank, i, n) for i, n in enumerate(graph.flat) if (rank := _trouble_rank(n)) is not None]
    trouble = [n for _, _, n in sorted(ranked, key=lambda item: (item[0], item[1]))]
    return blocks, lag, trouble, len(held)


def _context(snap: Snapshot, source: str, hint: str, state: ViewState, telemetry=None,
             ascii: bool = False) -> _Ctx:
    root = _session(snap.root, root=True) if snap.root is not None else None
    children = []
    for raw in _seq(snap.sessions):
        if raw is None:
            continue
        raw_id = _s(getattr(raw, "id", ""))
        if root is not None and raw_id and raw_id == root.id:  # the root may also be listed
            continue
        children.append(_session(raw))
    sessions = ([root] if root is not None else []) + children
    first = next((g for g in _seq(snap.graphs) if g is not None), None)
    graph = _derive_graph(first) if first is not None else None
    hub, groups, others = _roster(snap, graph, sessions, root)
    now = _clock(snap.now)
    _apply_liveness(graph, first, snap, now)
    blocks, lag, trouble, held = _analyse(graph, now)
    return _Ctx(snap=snap, now=now, source=_s(source), hint=_s(hint), state=state,
                graph=graph, hub=hub, groups=groups, agents=others, sessions=sessions,
                root=root, running=sum(1 for s in sessions if s.busy),
                warnings=[_flat(w) for w in _seq(snap.warnings) if _flat(w)],
                telemetry=telemetry, ascii=bool(ascii), blocks=blocks, lag=lag, trouble=trouble, held=held)


def _has_hub(ctx: _Ctx) -> bool:
    return ctx.root is not None or bool(ctx.hub.sources)


# --- node vocabulary: status is always the real status; stalled is its own marker ---------


def _moves(n: _N) -> bool:
    """A running node is drawn as working only while the database confirms it (or says nothing at all)."""
    return n.status == "running" and n.liveness in (None, "live")


def _unconfirmed(n: _N) -> bool:
    """Reported running, but its session is idle or missing."""
    return n.status == "running" and n.liveness in ("quiet", "orphan")


def _idle_text(seconds) -> str:
    if seconds is None:
        return "idle"
    seconds = max(0, int(seconds))
    if seconds >= 3600:
        return f"idle {seconds // 3600}h {(seconds % 3600) // 60:02}m"
    if seconds >= 60:
        return f"idle {seconds // 60}m"
    return f"idle {seconds}s"


def _glyph(n: _N, now: float) -> str:
    if n.status == "running":
        if not _moves(n):
            return "▷"
        return "▶" if int(now * 2) % 2 == 0 else "▷"
    return STATUS_GLYPH.get(n.status, "?")


def _label(n: _N) -> str:
    return n.status.upper()


def _state_text(n: _N, short: bool = False) -> str:
    """The status word, and for a node the database does not confirm, what it does confirm: reported running
    (idle for a while, or with no session), or working although not marked running. `short` is for narrow cards."""
    if _unconfirmed(n):
        if n.liveness == "quiet":
            return _idle_text(n.idle).upper() if short else ("reported running · " + _idle_text(n.idle)).upper()
        return "NO SESSION" if short else "REPORTED RUNNING · NO SESSION"
    if n.liveness == "unreported":
        return "NOT MARKED" if short else "WORKING · NOT MARKED RUNNING"
    return _label(n)


def _status_colour(n: _N) -> Color:
    if _unconfirmed(n):
        return MUTED
    return STATUS_COLOR.get(n.status, MUTED)


def _alarm(n: _N) -> bool:
    """Failing or stalled work. Blocked is amber: waiting, not failing."""
    return n.stalled or n.status == "failed"


def _try_colour(n: _N) -> Color:
    if _alarm(n):
        return FAIL
    if n.status == "blocked":
        return WARN
    if n.attempts > 1 and n.status != "passed":
        return WARN
    return MUTED


def _value_colour(n: _N) -> Color:
    if _alarm(n):
        return FAIL
    if _unconfirmed(n):
        return MUTED
    return {"passed": INK, "returned": MUTED, "blocked": WARN, "running": INK}.get(n.status, MUTED)


def _goal_colour(n: _N) -> Color:
    if _moves(n) or n.status == "returned" or _alarm(n):
        return INK
    return {"pending": FAINT}.get(n.status, MUTED)


def _row_bg(n: _N, now: float):
    if _alarm(n):
        return mix(PANEL, FAIL, 0.16)
    if _moves(n):
        return mix(PANEL, WORK, 0.05 + 0.05 * _pulse(now))
    return None


def _verdict(n: _N):
    return VERDICT.get(n.verdict, (n.verdict.upper(), MUTED))


def _tier_segs(n: _N):
    if not n.tiers:
        return [(f"  {'tiers':<{_LABEL_W}}", FAINT), ("—", MUTED)]
    segs = [(f"  {'tiers':<{_LABEL_W}}", FAINT)]
    for i, tier in enumerate(n.tiers):
        if i:
            segs.append((" ⇢ ", WARN, True))
        segs.append((tier, INK))
    if len(n.tiers) > 1:
        segs.append(("  escalated", WARN, True))
    return segs


_LABEL_W = 9  # every labelled row: two spaces, a 9-column label, then the value


def _label_rows(label: str, text, fg: Color, width: int, lines=None):
    """A labelled value, wrapped under its label. `lines` caps the height; a cut
    value ends with an ellipsis rather than silently losing its end."""
    lead = f"{label:<{_LABEL_W}}"
    body = max(8, width - len(lead) - 2)
    wrapped = textwrap.wrap(_s(text), body, expand_tabs=False,
                            replace_whitespace=False, drop_whitespace=False) or [""]
    if lines is not None and len(wrapped) > lines:
        wrapped = wrapped[:lines]
        wrapped[-1] = _short(wrapped[-1] + " …", body)
    return [[("  " + (lead if i == 0 else " " * _LABEL_W), FAINT), (line, fg)]
            for i, line in enumerate(wrapped)]


def _loop_fields(n: _N, width: int, show_empty: bool):
    """Every recorded loop field of a node. Empty fields are left out on the dashboard
    and shown as a dash in the loops focus, where nothing may be missing."""
    rows = []
    if show_empty:
        rows.append([(f"  {'tries':<{_LABEL_W}}", FAINT), (str(n.attempts), INK)])
    if n.tiers or show_empty:
        rows.append(_tier_segs(n))
    if n.done_when or show_empty:
        rows += _label_rows("done", n.done_when or "—", MUTED, width)
    if n.baseline or show_empty:
        rows += _label_rows("base", n.baseline or "—", MUTED, width)
    rows += _label_rows("latest", n.evidence or "waiting for evidence", _value_colour(n), width)
    if n.stalled or show_empty:
        rows += _label_rows("stalled", "yes: attempts repeat without new evidence" if n.stalled else "no",
                            FAIL if n.stalled else MUTED, width)
    if n.failure or show_empty:
        rows += _label_rows("failure", n.failure or "—", FAIL if n.failure else MUTED, width)
    if n.verdict or show_empty:
        name, colour = _verdict(n) if n.verdict else ("—", MUTED)
        rows += _label_rows("verdict", name, colour, width)
    if n.outputs or show_empty:
        rows += _label_rows("gives", n.outputs or "—", MUTED, width)
    if n.changed or show_empty:
        rows += _label_rows("files", ", ".join(n.changed) or "—", MUTED, width)
    return rows


# --- small readers shared by every tab ---------------------------------------------------


def _get(data, *keys):
    for key in keys:
        if not isinstance(data, dict):
            return None
        data = data.get(key)
    return data


def _number_or_none(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def _ago(seconds) -> str:
    seconds = max(0, int(seconds))
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m"
    if seconds < 86400:
        return f"{seconds // 3600}h"
    return f"{seconds // 86400}d"


def _lag_text(seconds) -> str:
    seconds = max(0, int(seconds))
    return f"{seconds // 60}m" if seconds < 3600 else f"{seconds // 3600}h"


def _money(value) -> str:
    return f"${_num(value):,.2f}"


def _width(segs) -> int:
    return sum(len(_seg(seg)[0]) for seg in segs)


def _pad(segs, width: int, fg: Color = MUTED):
    """Segments clipped to `width` and padded with spaces to exactly `width`."""
    out = _clip_segments(segs, width)
    used = _width(out)
    if used < width:
        out = out + [(" " * (width - used), fg)]
    return out


def _fit_hint(text, width: int) -> str:
    """A key hint that fits `width`: whole items (two spaces apart) are dropped from the front, so the last
    ones ("? help  q quit") stay; a hint with no gaps is cut at a gap as a last resort."""
    items = [item for item in _s(text).split("  ") if item]
    while len(items) > 1 and len("  ".join(items)) > width:
        items.pop(0)
    return _cut_at_gap("  ".join(items), width)


def _cut_at_gap(text, width: int) -> str:
    """The text, or as much of it as fits. A cut lands on a double space where it can and is
    marked with an ellipsis, so a list of keys is cut between its items."""
    text = _s(text)
    if len(text) <= width:
        return text
    if width <= 1:
        return text[: max(0, width)]
    gap = text.rfind("  ", 0, width - 1)
    if gap > 0:
        return text[:gap].rstrip() + "…"
    return text[: width - 1] + "…"


def _wrap_rows(rows: list, width: int) -> list:
    """Wrap long rows at spaces without losing their text or segment colours."""
    out = []
    width = max(1, width)
    for row in rows:
        text = "".join(_s(seg[0]) for seg in row)
        if len(text) <= width:
            out.append(row)
            continue
        spans, offset = [], 0
        for seg in row:
            end = offset + len(_s(seg[0]))
            spans.append((offset, end, seg))
            offset = end
        start = 0
        while start < len(text):
            end = min(len(text), start + width)
            if end < len(text):
                gap = text.rfind(" ", start + 1, end + 1)
                if gap > start:
                    end = gap
            out.append([(text[max(start, a):min(end, b)],) + tuple(seg[1:])
                        for a, b, seg in spans if a < end and b > start])
            start = end
            while start < len(text) and text[start] == " ":
                start += 1
    return out


def _pick(chips, width: int, sep: str = " · "):
    """Chips laid out in reading order: (order, priority, segments). Chips are added by priority, each
    only if it fits whole with its separator; nothing is ever cut. Returns the joined segments."""
    chosen, used = [], 0
    for chip in sorted(chips, key=lambda item: (item[1], item[0])):
        size = _width(chip[2]) + (len(sep) if chosen else 0)
        if used + size <= width:
            chosen.append(chip)
            used += size
    out = []
    for i, chip in enumerate(sorted(chosen, key=lambda item: item[0])):
        if i:
            out.append((sep, FAINT))
        out += chip[2]
    return out


# --- models and providers ------------------------------------------------------------------

_EFFORT = {"xhigh": "xhi", "high": "hi", "medium": "med", "low": "lo", "minimal": "min", "max": "max",
           "none": "", "default": ""}
_SPEED = {"fast": "F", "ultrafast": "UF", "turbo": "T", "mini": "m", "lite": "L"}
_PROVIDERS = (("✳", WORK, ("claude", "anthropic", "opus", "sonnet", "haiku", "fable")),
              ("⬡", INK, ("gpt", "openai", "sol", "astra", "luna", "codex", "o3", "o4")),
              ("✦", WARN, ("gemini", "google", "neon", "carbon", "flash", "gemma")))


def provider_glyph(model) -> tuple[str, Color]:
    """✳ Claude, ⬡ OpenAI, ✦ Gemini, ○ anything else, read from the model's own words."""
    words = set(re.split(r"[^a-z0-9]+", _s(model).lower()))
    for glyph, colour, names in _PROVIDERS:
        if words & set(names):
            return glyph, colour
    return "○", FAINT


def short_effort(effort) -> str:
    text = _flat(effort).lower()
    return _EFFORT.get(text, text[:4])


def short_model(model, effort="") -> str:
    """A crisp model label: "Claude Sonnet 5.5" + "high" -> "Sonnet 5.5 · hi", "GPT-6.2 Sol Fast" + "xhigh" ->
    "Sol 6.2F · xhi", "Gemini 4 Neon" -> "Neon 4". The family word, its version and a speed suffix; text this
    rule does not recognise is kept as it is."""
    text = _flat(model)
    if "/" in text:
        text = text.rsplit("/", 1)[1]
    words = text.replace("_", " ").split()
    version, family, speed = "", [], ""
    vendor = False
    for i, word in enumerate(words):
        low = word.lower()
        if i == 0 and low in ("claude", "gemini", "anthropic", "openai", "google"):
            vendor = True
            continue
        match = re.fullmatch(r"(?i)gpt-?(\d+(?:\.\d+)*)([a-z]*)", word)
        if i == 0 and match:
            vendor, version = True, match.group(1)
            if match.group(2):
                family.append(match.group(2))
            continue
        if re.fullmatch(r"\d+(?:\.\d+)*", word) and not version:
            version = word
        elif low in _SPEED:
            speed += _SPEED[low]
        else:
            family.append(word)
    if vendor and (family or version):
        name = " ".join(family + ([version + speed] if version else [])) if family else f"{version}{speed}"
        if not version and speed:
            name += speed
    else:
        name = text
    short = short_effort(effort)
    return f"{name} · {short}" if name and short else (name or short)


# --- agent and node vocabulary -------------------------------------------------------------


def _agent_state(ctx: _Ctx, a: _A):
    """(state, glyph, word, colour): working (a busy session), stuck (a busy session stuck mid-stream),
    quiet (its running step's session went quiet) or idle."""
    if any(s.busy and s.stuck for s in a.sessions):
        return "stuck", "◌", "stuck", WARN
    if a.busy:
        return "working", "●", "busy", WORK
    g = ctx.graph
    if g is not None and any(n.agent == a.name and _unconfirmed(n) for n in g.nodes):
        return "quiet", "◌", "quiet", WARN
    return "idle", "○", "idle", FAINT


def _agent_cost(a: _A) -> float:
    return sum(s.cost for s in a.sessions)


def _roster_list(ctx: _Ctx) -> list:
    """The hub, then every other agent in display order."""
    return ([ctx.hub] if _has_hub(ctx) else []) + list(ctx.agents)


def _jump_target(ctx: _Ctx):
    """The node the `!` key points at: the jump-th trouble node, cycling; None without one."""
    jump = _int(getattr(ctx.state, "jump", 0))
    if not jump or not ctx.trouble:
        return None
    return ctx.trouble[(jump - 1) % len(ctx.trouble)]


def _node_badges(ctx: _Ctx, n: _N, jump=None):
    """Inline badges, only where meaningful: the ! cursor, STALLED, STUCK or QUIET, blocks N, lag Xm and a
    gate's verdict. Most important first: a narrow row drops them from the end, whole."""
    badges = []
    if jump is not None and n is jump:
        badges.append((" ! ", FAIL, True, True))
    if n.stalled:
        badges.append((" STALLED ", FAIL, True, True))
    if n.stuck:
        badges.append(("STUCK", WARN, True))
    elif n.liveness in ("quiet", "orphan") and n.status == "running":
        badges.append(("QUIET", WARN, True))
    if ctx.blocks.get(n.id):
        badges.append((f"blocks {ctx.blocks[n.id]}", WARN, True))
    if n.id in ctx.lag:
        badges.append((f"lag {_lag_text(ctx.lag[n.id])}", WARN))
    if n.verdict:
        name, colour = _verdict(n)
        badges.append((name, colour, True))
    elif n.type == "human" and n.status != "passed":
        badges.append(("NEEDS YOU", WARN, True))
    return badges


def _loop_state(ctx: _Ctx):
    """active, stalled or idle: the CLI's loop health when it sent one, else read from the graph; None if neither."""
    state = _get(ctx.telemetry, "loop", "state")
    if state in ("active", "stalled", "idle"):
        return state
    g = ctx.graph
    if g is None:
        return None
    if g.status == "passed":
        return "idle"
    if any((n.stalled and n.status != "passed") or _unconfirmed(n) for n in g.nodes):
        return "stalled"
    if any(_moves(n) for n in g.nodes):
        return "active"
    return "idle"


def _data_state(ctx: _Ctx):
    """(text, stale): the age of the newest successful data read, or stale; ("—", False) when unknown."""
    tel = ctx.telemetry
    age = _number_or_none(tel.get("stale_seconds"))
    if tel.get("read_error") or tel.get("stale") is True or (age is not None and age > STALE_AFTER):
        return "stale", True
    if age is None:
        return GAP, False
    return _ago(age), False


def _harvest_state(ctx: _Ctx):
    state = _get(ctx.telemetry, "harvest", "state")
    return state if state in ("alive", "stale", "error") else None


def _run_values(ctx: _Ctx):
    g = ctx.graph
    passed, total = (g.passed, len(g.flat)) if g else (0, 0)
    done_obj, total_obj = g.coverage if g else (0, 0)
    elapsed = _span(g.created, ctx.now if g.status == "running" else g.updated) if g else "—"
    cost = sum(s.cost for s in ctx.sessions)
    tokens = sum(s.tin + s.tout for s in ctx.sessions)
    return passed, total, done_obj, total_obj, elapsed, cost, tokens


def _label_status(status: str) -> str:
    return status.upper() if status else "UNKNOWN"


def _event_colour(e: _E) -> Color:
    if e.event == "evaluated":
        note = e.note.lower()
        if note.startswith("passed"):
            return INK
        if "fail" in note:
            return FAIL
        return INK
    return EVENT_COLOR.get(e.event, MUTED)


def _issue_count(ctx: _Ctx) -> tuple[int, int]:
    problems = ctx.graph.problems if ctx.graph is not None else []
    return len(ctx.warnings), len(problems)


# --- read only: the execution mode, the preset, the burn rate and what needs attention now ---------------


def _mode_info(ctx: _Ctx):
    """(mode, preset): "ask" or "auto" and the active preset's name, as the envelope carries them (`mode` is
    `{"mode", "preset"}` or the bare word); (None, None) when it has no mode. Nothing here can change either."""
    raw = ctx.telemetry.get("mode")
    word = raw.get("mode") if isinstance(raw, dict) else raw
    word = _flat(word).lower() if isinstance(word, str) else ""
    if word not in ("ask", "auto"):
        return None, None
    preset = raw.get("preset") if isinstance(raw, dict) else None
    if not isinstance(preset, str) or not _flat(preset):
        preset = _get(ctx.telemetry, "setup", "preset")
    preset = _flat(preset) if isinstance(preset, str) else ""
    return word, (_short(preset, 16) or None)


def _mode_badge(ctx: _Ctx, width: int) -> list:
    """The top chrome's read-only badge: `[Ask·normal]` from 110 columns, `[Ask]` from 80, nothing narrower or
    without a mode (`[Ask]` too when the preset is not known)."""
    mode, preset = _mode_info(ctx)
    if mode is None or width < 80:
        return []
    segs = [("[", FAINT), ("Auto" if mode == "auto" else "Ask", WORK if mode == "auto" else MUTED, True)]
    if width >= 110 and preset:
        segs += [("·", FAINT), (preset, MUTED)]
    return segs + [("]", FAINT)]


def _burn(ctx: _Ctx):
    """The envelope's `spend` read against its limit: {per_min, limit, spent, over, cap} or None without one.
    `per_min` is the 30-minute rate ($/hr) over 60, only for a finite rate above zero (else None, never NaN or
    infinity); `cap` the minutes left to the limit at that rate; `over` once the spend has reached the limit."""
    spend = ctx.telemetry.get("spend")
    if not isinstance(spend, dict):
        return None
    rate = _number_or_none(spend.get("rate"))
    per_min = rate / 60.0 if rate is not None and rate > 0 else None
    if per_min is not None and not (math.isfinite(per_min) and per_min > 0):
        per_min = None
    limit = _number_or_none(spend.get("limit"))
    limit = limit if limit is not None and limit > 0 else None
    spent = next((v for v in (_number_or_none(spend.get(k)) for k in ("spent", "total")) if v is not None), None)
    if spent is None:
        chat, workers = _number_or_none(spend.get("chat")), _number_or_none(spend.get("workers"))
        spent = chat + workers if chat is not None and workers is not None else sum(s.cost for s in ctx.sessions)
    over = limit is not None and spent >= limit
    cap = (limit - spent) / per_min if limit is not None and per_min is not None and not over else None
    if cap is not None and not math.isfinite(cap):
        cap = None
    return {"per_min": per_min, "limit": limit, "spent": spent, "over": over, "cap": cap}


def _per_min_text(per_min: float) -> str:
    """`≈$0.42/min`: approximate, because the recorded cost undercounts cache writes."""
    if per_min < 0.005:
        return "≈<$0.01/min"
    return f"≈${per_min:,.1f}/min" if per_min >= 10 else f"≈${per_min:.2f}/min"


def _cap_text(minutes: float) -> str:
    if minutes < 1:
        return "cap <1m"
    if minutes >= 600:
        return "cap >10h"
    whole = int(round(minutes))
    return f"cap ~{whole}m" if whole < 60 else f"cap ~{whole // 60}h {whole % 60:02}m"


def _burn_words(burn) -> str:
    """`≈$0.42/min · cap ~18m`, `≈$0.42/min` (no limit), `over cap`, or a dash when the rate is not known."""
    if burn is None:
        return GAP
    if burn["over"]:
        return "over cap"
    if burn["per_min"] is None:
        return GAP
    text = _per_min_text(burn["per_min"])
    return text + (" · " + _cap_text(burn["cap"]) if burn["cap"] is not None else "")


_GATE_WAITING = ("pending", "blocked", "running", "returned", "open", "")  # a human gate still waiting for someone


def _urgent(ctx: _Ctx) -> list:
    """[(node, word, colour)]: the steps that need someone now, in graph order: stalled, failed, and a human gate
    that still waits (not passed, skipped or cancelled) and whose dependencies have all passed (NEEDS YOU). Many
    attempts alone are not urgent."""
    g = ctx.graph
    if g is None:
        return []
    out = []
    for n in g.flat:
        if n.status == "passed":
            continue
        if n.stalled:
            out.append((n, "STALLED", FAIL))
        elif n.status == "failed":
            out.append((n, "FAILED", FAIL))
        elif (n.type == "human" and n.status in _GATE_WAITING
              and all(g.by_id.get(d) is None or g.by_id[d].status == "passed" for d in n.deps)):
            out.append((n, "NEEDS YOU", WARN))
    return out


def _alert_variants(items: list) -> list:
    """The needs-attention chip from the richest to the most compact: every item, then fewer with `+N`, then a count."""
    chips = [[(n.id + " ", INK, True), (word, colour, True)] for n, word, colour in items]
    head, tail = [(" ! ", FAIL, True, True), (" ", FAIL)], [(" · ", FAINT), ("press !", MUTED)]
    out = []
    for k in range(len(chips), 0, -1):
        body = []
        for i, chip in enumerate(chips[:k]):
            body += ([(" · ", FAINT)] if i else []) + chip
        if k < len(chips):
            body += [(" · ", FAINT), (f"+{len(chips) - k}", FAIL, True)]
        out.append(head + body + tail)
    count = [(f"{len(chips)} urgent", FAIL, True)]
    out += [head + count + tail, head + count, [(" ! ", FAIL, True, True)]]
    return [[(" ", FAINT)] + variant + [(" ", FAINT)] for variant in out]


def _draw_alert(c: Canvas, ctx: _Ctx, y: int = 2) -> None:
    """The quiet needs-attention strip on the body's top border (`! n6 STALLED · n9 FAILED · press !`): the richest
    variant that fits whole in the longest bare stretch of border, so it never covers a title or a note."""
    items = _urgent(ctx)
    if not items or not 0 <= y < c.height:
        return
    row, runs, start = c.rows[y], [], None
    for x in range(c.width + 1):
        dash = x < c.width and row[x].ch == "─"
        if dash and start is None:
            start = x
        elif not dash and start is not None:
            runs.append((start, x))
            start = None
    if not runs:
        return
    a, b = max(runs, key=lambda run: (run[1] - run[0], run[0]))
    for segs in _alert_variants(items):
        size = _width(segs)
        if size + 2 <= b - a:
            c.border_text(b - 1 - size, y, segs, row[a].bg)
            return


# --- chrome: the tab strip, the KPI strip and the footer -------------------------------------

TABS = (("all", "Overview"), ("agents", "Agents"), ("tasks", "Tasks"), ("loops", "Loops"),
        ("events", "Stream"), ("issues", "Issues"), ("usage", "Usage"), ("graph", "Graph"))
TAB_TITLE = dict(TABS)


def _tab_segs(focus: str, style: str):
    """The tab strip in one of three styles: "pill" (padded labels), "tight" (labels, two spaces apart)
    or "digits" (the active tab named, the others by their key alone)."""
    segs = []
    for i, (panel, label) in enumerate(TABS):
        active = panel == focus
        if active:
            if segs and style != "pill":
                segs.append((" ", MUTED))
            segs.append((f" {i} {label} ", TAB_ACTIVE, True, True))
            continue
        if style == "pill":
            segs.append((f" {i} {label} ", MUTED))
        elif style == "tight":
            segs.append(((" " if segs else "") + f" {i} {label}", MUTED))
        else:
            segs.append(((" " if segs else "") + f" {i}", MUTED))
    return segs


def _tab_strip(ctx: _Ctx, width: int):
    """(left, right): brand and tabs on the left, the live state and the clock on the right. The richest
    arrangement that fits wins; tab labels compress to their keys before anything is cut."""
    focus = ctx.state.focus if ctx.state.focus in PANELS else "all"
    if ctx.state.help:
        focus = "help"
    clock = _when(ctx.snap.now, frame=True)
    source = ctx.source.upper() if ctx.source else ""
    live_colour = WARN if ctx.source == "demo" else (WARN if _data_state(ctx)[1] else WORK)
    dot = "●" if ctx.source == "live" else "◌"
    rights = []
    if source:
        rights += [[(f"{dot} ", live_colour, True), (source, live_colour, True), (f"  {clock}", MUTED)],
                   [(f"{dot} ", live_colour, True), (source, live_colour, True), (f"  {clock[:5]}", MUTED)],
                   [(f"{dot} ", live_colour, True), (source, live_colour, True)], [(dot, live_colour, True)]]
    else:
        rights += [[(clock, MUTED)], [(clock[:5], MUTED)]]
    rights.append([])
    full, short = [(" ◆ ", WORK, True), ("AGENTGRAPH", INK, True)], [(" ◆", WORK, True)]
    badge = _mode_badge(ctx, width)  # read only; left out whole when it does not fit
    marked = [badge + ([("  ", MUTED)] + right if right else []) for right in rights] if badge else []
    # With a badge, the tabs fall back to their keys before it goes; the live state and the clock stay beside it.
    candidates = [(full, _tab_segs(focus, style), right) for style in ("pill", "tight") for right in marked[:3]]
    candidates += [(full, _tab_segs(focus, "digits"), right) for right in marked[:-1]]
    candidates += [(full, _tab_segs(focus, style), right) for style in ("pill", "tight") for right in rights[:2]]
    candidates += [(full, _tab_segs(focus, "digits"), right) for right in rights]
    candidates += [(short, _tab_segs(focus, "digits"), right) for right in rights[1:]]
    for brand, tabs, right in candidates:
        if _width(brand) + 2 + _width(tabs) + (2 + _width(right) if right else 0) <= width - 1:
            return brand + [("  ", MUTED)] + tabs, right
    return _clip_segments([(" ◆", WORK, True)] + _tab_segs(focus, "digits"), width), []


def _kpi_chips(ctx: _Ctx, width: int):
    g = ctx.graph
    passed, total, done_obj, total_obj, elapsed, cost, _tokens = _run_values(ctx)
    tin = sum(s.tin for s in ctx.sessions)
    tout = sum(s.tout for s in ctx.sessions)
    held = ctx.held
    loop = _loop_state(ctx)
    lag = max(ctx.lag.values()) if ctx.lag else None
    data, stale = _data_state(ctx)
    harvest = _harvest_state(ctx)
    chips = []  # (reading order, priority, segments); priority 0 is added first
    if g is not None:
        status = _label_status(g.status)
        colour = {"RUNNING": WORK, "PASSED": INK, "BLOCKED": WARN, "FAILED": FAIL}.get(status, MUTED)
        name = _short_prose(g.task or "unnamed", max(8, min(30, width - 16)))
        chips.append((0, 0, [(name, INK, True)]))
        chips.append((0.5, 3, [(status.lower(), colour, True)]))
        chips.append((1, 3, [("steps ", FAINT), (f"{passed}/{total}", INK, True)]))
        chips.append((2, 6, [("obj ", FAINT), (f"{done_obj}/{total_obj}" if total_obj else GAP, INK)]))
        chips.append((3, 7, [(elapsed, MUTED)]))
    else:
        chips.append((0, 0, [("no active graph", MUTED)]))
    chips.append((4, 4, [(_money(cost), INK, True)]))
    burn = _burn(ctx)
    if burn is not None and burn["over"]:
        chips.append((4.1, 1, [(" over cap ", FAIL, True, True)]))
    elif burn is not None and burn["per_min"] is not None:
        chips.append((4.1, 3, [(_per_min_text(burn["per_min"]), WORK, True)]))
        if burn["cap"] is not None and width >= 108:  # a 110-column terminal: the strip is two columns narrower
            chips.append((4.2, 6, [(_cap_text(burn["cap"]), WARN if burn["cap"] < 15 else MUTED)]))
    chips.append((5, 8, [(f"{_tok(tin)}↑ {_tok(tout)}↓", MUTED)]))
    chips.append((6, 2, [("loop ", FAINT), (loop or GAP, {"stalled": FAIL, "active": WORK}.get(loop, MUTED),
                                                   loop == "stalled")]))
    if held:
        chips.append((7, 1, [(f" blocked {held} ", WARN, True, True)]))
    else:
        chips.append((7, 1, [("blocked ", FAINT), (GAP if held is None else "0", MUTED)]))
    if lag is not None:
        chips.append((8, 9, [("lag ", FAINT), (_lag_text(lag), WARN)]))
    if stale:
        chips.append((9, 1, [(" data stale ", WARN, True, True)]))
    chips.append((10, 5, [("harvest ", FAINT), ({"error": "err"}.get(harvest, harvest) or GAP,
                                                {"error": FAIL, "stale": WARN, "alive": INK}.get(harvest, MUTED))]))
    return chips


def _kpi_strip(ctx: _Ctx, width: int):
    """The second chrome row: every chip that fits whole, in reading order."""
    return _pick(_kpi_chips(ctx, width), width)


def _draw_chrome(c: Canvas, ctx: _Ctx) -> None:
    w = c.width
    c.region(0, 0, w, c.height)
    c.fill(0, 0, w, 1, PANEL)
    left, right = _tab_strip(ctx, w)
    _draw_segments(c, 0, 0, left, PANEL)
    if right:
        _draw_segments(c, w - 1 - _width(right), 0, right, PANEL)
    c.fill(0, 1, w, 1, BG)
    _draw_segments(c, 1, 1, _kpi_strip(ctx, w - 2), BG)


def _footer_row(c: Canvas, ctx: _Ctx, y: int) -> None:
    """The footer: issues, the root session and the session counts on the left, the key hint on the
    right. The hint has priority; left chips are added only when they fit whole."""
    c.region(0, 0, c.width, c.height)
    c.fill(0, y, c.width, 1, BG)
    room = c.width - 2
    hint = _fit_hint(ctx.hint, room) if ctx.hint else ""
    left_room = room - len(hint) - (3 if hint else 0)
    warnings, problems = _issue_count(ctx)
    chips = []
    if warnings:
        chips.append((0, 0, [(f"▲ {warnings} warning{'s' if warnings != 1 else ''}", WARN, True)]))
    if problems:
        chips.append((1, 0, [(f"▲ {problems} problem{'s' if problems != 1 else ''}", FAIL, True)]))
    root = ctx.root
    if root is not None:
        chips.append((2, 1, [("● " if root.busy else "○ ", WORK if root.busy else FAINT),
                             (_short_prose(root.title or root.id, 28), INK)]))
    else:
        chips.append((2, 1, [("○ ", FAINT), ("no root session", MUTED)]))
    count = len(ctx.sessions)
    chips.append((3, 2, [(f"{count} session{'s' if count != 1 else ''} · {ctx.running} running", MUTED)]))
    left = _pick(chips, max(0, left_room)) if left_room > 0 else []
    _draw_segments(c, 1, y, left, BG)
    if hint:
        _draw_segments(c, c.width - 1 - len(hint), y, [(hint, MUTED)], BG)


# --- rows with a selection bar ---------------------------------------------------------------


def _split_segments(segs, at: int):
    """(head, tail): the segments before and from column `at`."""
    head, tail, used = [], [], 0
    for seg in segs:
        text = _s(seg[0])
        if used >= at:
            tail.append(seg)
        elif used + len(text) <= at:
            head.append(seg)
        else:
            head.append((text[: at - used],) + tuple(seg[1:]))
            tail.append((text[at - used:],) + tuple(seg[1:]))
        used += len(text)
    return head, tail


def _draw_rows(c: Canvas, x: int, y: int, w: int, rows: list, selected=None, bg: Color = PANEL, tints=None,
               offsets=None) -> None:
    """Rows of segments from (x, y). The selected row gets a warm background and a ┃ accent bar; `tints`
    gives a row its own background (a failing step, a working one). `offsets` gives the column where a row's
    highlight starts (a branch beside the hub card): the bar takes the cell before it and the rest is lit."""
    for i, segs in enumerate(rows):
        yy = y + i
        offset = offsets[i] if offsets is not None and i < len(offsets) else 0
        if selected is not None and i == selected and offset > 0:
            segs = _clip_segments(segs, w - 2)
            head, tail = _split_segments(segs, offset)
            _draw_segments(c, x + 2, yy, head, bg)
            c.fill(x + 1 + offset, yy, w - 1 - offset, 1, SELECT, content=True)
            c.put(x + 1 + offset, yy, "┃", WORK, SELECT, True)
            _draw_segments(c, x + 2 + offset, yy, tail, SELECT)
            continue
        if selected is not None and i == selected:
            c.fill(x, yy, w, 1, SELECT, content=True)
            c.put(x, yy, "┃", WORK, SELECT, True)
            _draw_segments(c, x + 2, yy, _clip_segments(segs, w - 2), SELECT)
            continue
        tint = tints[i] if tints is not None and i < len(tints) and tints[i] is not None else bg
        if tint != bg:
            c.fill(x, yy, w, 1, tint, content=True)
        _draw_segments(c, x + 2, yy, _clip_segments(segs, w - 2), tint)


def _list_window(count: int, selected: int, capacity: int) -> int:
    """The first item shown so that the selected one is on screen (pinned to the bottom once it passes the
    first page). Stateless: the same selection always gives the same window."""
    if count <= capacity or selected < capacity:
        return 0
    return min(count - capacity, selected - capacity + 1)


# --- the tasks table -------------------------------------------------------------------------


def _task_cols(g: _G, width: int) -> dict:
    id_w = max(8, min(14, max((len(n.id) for n in g.flat), default=0)))
    status_w = max([8] + [len(_state_text(n, short=True)) for n in g.flat])
    agent_w = min(14, max([5] + [len(n.agent or "—") for n in g.flat]))
    cols = {"wave": True, "id": id_w, "status": status_w, "agent": agent_w, "tries": True}
    fixed = lambda c: ((5 if c["wave"] else 0) + 3 + c["id"] + 2 + c["status"] + 2  # noqa: E731
                       + (c["agent"] + 2 if c["agent"] else 0) + (5 if c["tries"] else 0))
    for drop in ("tries", "agent", "wave"):
        if width - fixed(cols) >= 12:
            break
        cols[drop] = 0 if drop == "agent" else False
    if width - fixed(cols) < 6:
        cols["id"] = max(4, min(cols["id"], width - fixed({**cols, "id": 0}) - 6))
    return cols


def _task_row(ctx: _Ctx, n: _N, cols: dict, width: int, jump=None):
    colour = _status_colour(n)
    segs = []
    if cols["wave"]:
        segs += [(f"W{n.wave:02}" if n.pos == 0 else "   ", MUTED, True), ("  ", MUTED)]
    segs += [(_glyph(n, ctx.now), colour, True), ("  ", MUTED),
             (_fit(n.id, cols["id"]), FAIL if _alarm(n) else INK, True), ("  ", MUTED),
             (_fit(_state_text(n, short=True), cols["status"]), colour, True), ("  ", MUTED)]
    if cols["agent"]:
        segs += [(_fit(n.agent or "—", cols["agent"]), MUTED), ("  ", MUTED)]
    if cols["tries"]:
        segs += [(_fit(f"r{n.attempts}" if n.attempts else "", 3), _try_colour(n)), ("  ", MUTED)]
    used = _width(segs)
    for badge in _node_badges(ctx, n, jump):
        size = len(_seg(badge)[0]) + 2
        if used + size > width:
            break
        segs += [badge, ("  ", MUTED)]
        used += size
    rest = width - used
    if rest >= 6:
        segs.append((_short_prose(n.goal, rest), _goal_colour(n)))
    return segs


def _task_items(ctx: _Ctx) -> list:
    return list(ctx.graph.flat) if ctx.graph is not None else []


# --- the tasks timeline: parallel lanes on one time axis, with the critical path ---------------

TIMELINE_FROM = 100  # terminal columns the Tasks timeline (`t`) needs; a narrower terminal keeps the list
LEAD_GAP = 15.0      # seconds between a step's last dependency ending and its start, drawn as a dashed lead-in
_TIMELINE_MIN_BAR = 16


def _last_events(g: _G) -> dict:
    out: dict = {}
    for e in g.events:
        if e.time is not None and e.node:
            out[e.node] = max(out.get(e.node, e.time), e.time)
    return out


def _node_span(ctx: _Ctx, n: _N, last_event: dict):
    """(start, end) of a step on the timeline: from `started` to `finished`, now while it runs, else its last
    event; None when it never started."""
    if n.started is None:
        return None
    end = n.finished
    if end is None:
        end = ctx.now if n.status == "running" else last_event.get(n.id, n.started)
    return n.started, max(n.started, end)


def _critical_path(g: _G, spans: dict) -> list:
    """The critical path, first step to last: from the step that ends last (the deepest wave without timestamps),
    back through the dependency that ended last each time. Only `depends_on` edges are walked, never
    `feedback_to`, and a visited set ends a malformed dependency cycle."""
    timed = bool(spans)
    if timed:
        pool = [n for n in g.flat if id(n) in spans]
        key = lambda n: (spans[id(n)][1], -spans[id(n)][0], -n.index)  # noqa: E731
    else:
        pool = list(g.flat)
        key = lambda n: (n.wave, -n.index)  # noqa: E731
    if not pool:
        return []
    path, seen, n = [], set(), max(pool, key=key)
    while n is not None and id(n) not in seen:
        seen.add(id(n))
        path.append(n)
        deps = [g.by_id[d] for d in n.deps if d in g.by_id]
        deps = [m for m in deps if id(m) not in seen and (not timed or id(m) in spans)]
        n = max(deps, key=key) if deps else None
    return path[::-1]


def _path_caption(path: list, spans: dict, width: int) -> list:
    """`Critical path · 12m (n1 → n3 → n6)`: the whole chain, a shortened chain, or the length alone, whichever fits."""
    if not path:
        return []
    if spans:
        length = _ago(spans[id(path[-1])][1] - spans[id(path[0])][0])
    else:
        length = f"{len(path)} wave{'s' if len(path) != 1 else ''}"
    ids = [n.id for n in path]
    chains = [ids]
    if len(ids) > 5:
        chains.append(ids[:2] + ["…"] + ids[-2:])
    head = [("Critical path", WORK, True), (" · ", FAINT), (length, INK, True)]
    for chain in chains:
        segs = head + [(" (", FAINT), (" → ".join(chain), WORK), (")", FAINT)]
        if _width(segs) <= width:
            return segs
    return head if _width(head) <= width else []


def _cells_segments(cells: list) -> list:
    """(character, colour, bold) cells joined into segments, one per run of one style."""
    segs = []
    for ch, colour, bold in cells:
        if segs and segs[-1][1] == colour and segs[-1][2] == bold:
            segs[-1] = (segs[-1][0] + ch, colour, bold)
        else:
            segs.append((ch, colour, bold))
    return segs


def _timeline(ctx: _Ctx, width: int):
    """(header, rows, caption) of the Tasks timeline at `width`, one row per step in list order (so j, k and enter
    work as in the list), or None when the bars would have too little room. Each row is its wave, glyph and id,
    a bar from its start to its end (or now) on one axis from the first start to the last end, a dashed lead-in
    for a dispatch lag over LEAD_GAP, and its round when it was reworked. The critical path is drawn in solid
    amber. Without any timestamps each wave is one equal column."""
    g = ctx.graph
    items = list(g.flat) if g is not None else []
    if not items:
        return None
    last_event = _last_events(g)
    spans = {}
    for n in items:
        span = _node_span(ctx, n, last_event)
        if span is not None:
            spans[id(n)] = span
    id_w = max(4, min(10, max(len(n.id) for n in items)))
    bar_w = width - 5 - 3 - id_w - 2 - 5
    if bar_w < _TIMELINE_MIN_BAR:
        return None
    path = _critical_path(g, spans)
    on_path = {id(n) for n in path}
    if spans:
        t0 = min(span[0] for span in spans.values())
        total = max(1.0, max(span[1] for span in spans.values()) - t0)

        def col(t):
            return min(bar_w - 1, max(0, int((t - t0) / total * (bar_w - 1) + 0.5)))
    waves = max(n.wave for n in items)
    slot = bar_w / max(1, waves)
    rows, anchor = [], {}  # anchor: the last column each step reaches, so a waiting step sits after its dependencies
    for n in items:
        cells = [(" ", MUTED, False)] * bar_w
        critical = id(n) in on_path
        fill = ("█", WORK, True) if critical else ("━", _status_colour(n), False)
        end = None
        if spans:
            span = spans.get(id(n))
            ends = [spans[id(m)][1] for m in (g.by_id.get(d) for d in n.deps) if m is not None and id(m) in spans]
            ready = max(ends) if ends else None
            if span is not None:
                a, end = col(span[0]), col(span[1])
                if ready is not None and span[0] - ready > LEAD_GAP:
                    for x in range(col(ready), a):
                        cells[x] = ("╌", FAINT, False)
                for x in range(a, end + 1):
                    cells[x] = fill
                anchor[id(n)] = end
            else:  # not started: three faint dots after its dependencies
                after = [anchor[id(m)] + 1 for m in (g.by_id.get(d) for d in n.deps) if m is not None and id(m) in anchor]
                at = min(bar_w - 3, max(after, default=0))
                for x in range(at, at + 3):
                    cells[x] = ("·", FAINT, False)
                anchor[id(n)] = at + 2
        else:
            a = min(bar_w - 1, int((n.wave - 1) * slot))
            end = max(a, min(bar_w - 1, int(n.wave * slot) - 2))
            for x in range(a, end + 1):
                cells[x] = fill if n.status != "pending" else ("·", FAINT, False)
        if n.attempts > 1 and end is not None and end + 12 <= bar_w:
            for i, ch in enumerate("(reworked)"):
                cells[end + 2 + i] = (ch, WARN, False)
        segs = [(f"W{n.wave:02}" if n.pos == 0 else "   ", MUTED, True), ("  ", MUTED),
                (_glyph(n, ctx.now), _status_colour(n), True), ("  ", MUTED),
                (_fit(n.id, id_w), FAIL if _alarm(n) else INK, True), ("  ", MUTED)]
        segs += _cells_segments(cells)
        segs += [("  ", MUTED), (_fit(f"r{n.attempts}" if n.attempts > 1 else "", 3), _try_colour(n), True)]
        rows.append(segs)
    axis = [("┈", RULE, False)] * bar_w
    if spans:
        labels = [(0, "t0"), (bar_w // 2, _ago(total / 2)), (bar_w, _ago(total))]
    else:
        labels = [(int((w - 1) * slot), f"W{w:02}") for w in range(1, waves + 1)]
    taken = -1
    for x, text in labels:
        x = min(max(0, x if x < bar_w else bar_w - len(text)), bar_w - len(text))
        if x <= taken or x < 0:
            continue
        for i, ch in enumerate(text):
            axis[x + i] = (ch, FAINT, False)
        taken = x + len(text)
    header = [("wave ", FAINT), ("   ", FAINT), (_fit("step", id_w), FAINT), ("  ", FAINT)]
    header += _cells_segments(axis) + [("  ", FAINT), ("try", FAINT)]
    return header, rows, _path_caption(path, spans, width)


# --- the agents table ------------------------------------------------------------------------


def _agent_cols(agents: list, width: int, wide: bool = False) -> dict:
    """Column widths for agent rows that add up to at most `width`. Room is given up in this order: tokens,
    group, then the name shrinks to 12, the spend goes, the model shrinks to 8 and finally goes."""
    name_w = min(18, max([6] + [len(a.name) + (1 if not a.configured else 0) for a in agents]))
    model_w = min(20, max([4] + [len(short_model(a.model, a.effort)) if a.model else 1 for a in agents]))
    cols = {"name": name_w, "group": 10 if wide else 0, "model": model_w, "state": 7, "cost": 8,
            "tokens": 14 if wide else 0}

    def size(c) -> int:
        return (2 + c["name"] + (2 + c["group"] if c["group"] else 0) + (2 + c["model"] if c["model"] else 0)
                + 2 + c["state"] + (2 + c["cost"] if c["cost"] else 0) + (2 + c["tokens"] if c["tokens"] else 0))

    for key in ("tokens", "group", "cost"):
        if size(cols) <= width:
            return cols
        cols[key] = 0
    if size(cols) > width:
        cols["name"] = max(min(12, name_w), name_w - (size(cols) - width))
    if size(cols) > width:
        cols["model"] = max(8, cols["model"] - (size(cols) - width))
    if size(cols) > width:
        cols["model"] = 0
    if size(cols) > width:
        cols["name"] = max(4, cols["name"] - (size(cols) - width))
    return cols


def _agent_row(ctx: _Ctx, a: _A, cols: dict):
    glyph, gcolour = provider_glyph(a.model)
    _, sglyph, word, scolour = _agent_state(ctx, a)
    hub = a is ctx.hub
    name = a.name + ("" if a.configured or hub else "*")
    segs = [(glyph, gcolour, True), (" ", MUTED),
            (_fit(name, cols["name"]), WORK if hub else INK, True)]
    if cols["group"]:
        segs += [("  ", MUTED), (_fit("hub" if hub else a.group, cols["group"]), FAINT)]
    if cols["model"]:
        model = short_model(a.model, a.effort) if a.model else "—"
        segs += [("  ", MUTED), (_fit(model, cols["model"]), MUTED)]
    segs += [("  ", MUTED), (_fit(f"{sglyph} {word}", cols["state"]), scolour, a.busy > 0)]
    if cols["cost"]:
        cost = _agent_cost(a)
        segs += [("  ", MUTED), (_money(cost).rjust(cols["cost"]) if a.sessions else GAP.rjust(cols["cost"]),
                                 INK if cost else FAINT)]
    if cols["tokens"]:
        tin = sum(s.tin for s in a.sessions)
        tout = sum(s.tout for s in a.sessions)
        segs += [("  ", MUTED), (_fit(f"{_tok(tin)}↑ {_tok(tout)}↓" if a.sessions else "", cols["tokens"]), FAINT)]
    return segs


def _overview_agents(ctx: _Ctx) -> list:
    """The overview order: the hub, then the working, stuck and quiet agents, then the idle ones."""
    rank = {"working": 0, "stuck": 1, "quiet": 2, "idle": 3}
    roster = _roster_list(ctx)
    hub = [a for a in roster if a is ctx.hub]
    rest = sorted((a for a in roster if a is not ctx.hub), key=lambda a: rank[_agent_state(ctx, a)[0]])
    return hub + rest


# --- the loops table -------------------------------------------------------------------------


def _loop_items(ctx: _Ctx) -> list:
    g = ctx.graph
    return (list(g.loops) + list(g.not_started)) if g is not None else []


def _loop_row(ctx: _Ctx, n: _N, id_w: int, width: int):
    colour = _status_colour(n)
    started = _has_loop_data(n)
    segs = [(_glyph(n, ctx.now), colour, True), ("  ", MUTED),
            (_fit(n.id, id_w), FAIL if _alarm(n) else (INK if started else FAINT), True), ("  ", MUTED),
            (_fit(_state_text(n, short=True), 10), colour, True), ("  ", MUTED),
            (_fit(f"r{n.attempts}" if n.attempts else "", 3), _try_colour(n)), ("  ", MUTED)]
    used = _width(segs)
    for badge in _node_badges(ctx, n)[:2]:
        size = len(_seg(badge)[0]) + 2
        if used + size > width:
            break
        segs += [badge, ("  ", MUTED)]
        used += size
    if len(n.tiers) > 1 and width - used >= 30:
        chain = " ⇢ ".join(n.tiers)
        chain = _short(chain, min(32, (width - used) // 2))
        segs += [(chain, WARN if len(n.tiers) > 1 else MUTED), ("  ", MUTED)]
        used += len(chain) + 2
    rest = width - used
    if rest >= 6:
        text = n.evidence or ("waiting for evidence" if started else "not started")
        segs.append((_short_prose(text, rest), _value_colour(n) if started else FAINT))
    return segs


# --- the stream: tool actions and graph events in one feed ------------------------------------

_ZONE_GLYPH = {"files": "✎", "terminal": "❯", "search": "⌕", "web": "◎", "spawn": "⇢", "thinking": "◌",
               "tasks": "▪", "messaging": "»", "tools": "•"}


def _actions(ctx: _Ctx) -> list:
    """Recent tool actions from the telemetry envelope, oldest first; [] when it has none."""
    out = []
    for item in _seq(ctx.telemetry.get("actions")):
        if not isinstance(item, dict):
            continue
        out.append({"time": _time_or_none(item.get("time")), "agent": _flat(item.get("agent")) or "agent",
                    "session": _flat(item.get("session")), "tool": _flat(item.get("tool")) or "tool",
                    "zone": _flat(item.get("zone")) or "tools", "target": _flat(item.get("target")),
                    "status": _flat(item.get("status")), "seconds": _number_or_none(item.get("seconds"))})
    return out


def _stream_items(ctx: _Ctx) -> list:
    """Actions and graph events together, newest first."""
    items = []
    for a in _actions(ctx):
        status = a["status"]
        colour = FAIL if status == "error" else (WORK if status == "running" else MUTED)
        note = a["target"] or ""
        if status == "error":
            note = ("✗ error  " + note).strip()
        elif a["seconds"] is not None:
            note = (note + f"  {a['seconds']:.1f}s").strip()
        items.append({"time": a["time"], "icon": _ZONE_GLYPH.get(a["zone"], "•"), "icon_colour": colour,
                      "who": a["agent"], "what": a["tool"], "what_colour": colour, "note": note, "action": True})
    g = ctx.graph
    for e in (g.events if g is not None else []):
        items.append({"time": e.time, "icon": "◆", "icon_colour": _event_colour(e), "who": e.node or "graph",
                      "what": e.event, "what_colour": _event_colour(e), "note": e.note, "action": False})
    order = sorted(range(len(items)), key=lambda i: (items[i]["time"] is not None, items[i]["time"] or 0.0, i),
                   reverse=True)
    return [items[i] for i in order]


def _stream_row(item: dict, width: int, card: bool = False):
    """One stream row. The Overview's narrow card (`card`) gives the agent two more columns below 54 and the
    event one less, so a name stays whole; the Stream tab keeps its own columns."""
    if card:
        who_w, what_w = (14 if width >= 70 else (12 if width >= 40 else 10)), (11 if width >= 54 else 10)
    else:
        who_w, what_w = (14 if width >= 70 else (12 if width >= 54 else 10)), 11
    segs = [(_fit(_when(item["time"]), 8), FAINT), ("  ", MUTED)] if width >= 48 else []
    segs += [(item["icon"], item["icon_colour"], True), (" ", MUTED),
            (_fit(item["who"], who_w), INK if item["action"] else MUTED, item["action"]), ("  ", MUTED),
            (_fit(item["what"], what_w), item["what_colour"], item["what"] in ("escalated", "stalled", "error")),
            ("  ", MUTED)]
    rest = width - _width(segs)
    if rest >= 4:
        segs.append((_short_prose(item["note"], rest), MUTED))
    return segs


# --- the inspect drawer --------------------------------------------------------------------


def _section(title: str, width: int):
    rule = max(0, min(width, 60) - len(title) - 4)
    return [("── ", RULE), (title, WORK, True), (" " + "─" * rule, RULE)]


def _field(label: str, text, fg: Color, width: int, lines=None):
    """A labelled value wrapped under its label (the inspect drawer's 10-column labels)."""
    lead = f"{label:<10}"
    body = max(8, width - len(lead))
    wrapped = textwrap.wrap(_s(text), body, break_long_words=True, break_on_hyphens=False) or [""]
    if lines is not None and len(wrapped) > lines:
        wrapped = wrapped[:lines]
        wrapped[-1] = _short(wrapped[-1] + " …", body)
    return [[(lead if i == 0 else " " * 10, FAINT), (line, fg)] for i, line in enumerate(wrapped)]


def _is_count(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def _diff_doc(ctx: _Ctx, n: _N):
    """(artifact, diff) for the newest output of `n` with a revision above 1, through the envelope's read-only
    `diff` reader; diff is None when there is no reader or it could not compare."""
    candidates = [a for a in n.artifacts or [] if a[2] > 1]
    if not candidates or ctx.graph is None:
        return (candidates[0] if candidates else None), None
    artifact = max(candidates, key=lambda a: a[2])
    reader = ctx.telemetry.get("diff")
    if not callable(reader):
        return artifact, None
    try:
        doc = reader(ctx.graph.task, n.id, artifact[0], artifact[2])
    except Exception:  # noqa: BLE001 - a failed read is shown as a dash
        doc = None
    return artifact, (doc if isinstance(doc, dict) else None)


def _shrink(chip: list, room: int) -> list:
    """A chip of segments shortened with an ellipsis to at most `room` columns."""
    out, used = [], 0
    for seg in chip:
        text = _s(seg[0])
        left = room - used
        if left <= 0:
            break
        if len(text) > left:
            text = _short(text, left)
        out.append((text,) + tuple(seg[1:]))
        used += len(text)
    return out


def _chip_rows(label: str, chips: list, width: int, empty: str = GAP, cap: int = 12) -> list:
    """Whole chips laid out under a 10-column label, two spaces apart, wrapping between chips (never inside one);
    at most `cap` chips, then `+N more`."""
    lead = f"{label:<10}"
    room = max(8, width - len(lead))
    chips = list(chips) or [[(empty, FAINT)]]
    if len(chips) > cap:
        chips = chips[:cap] + [[(f"+{len(chips) - cap} more", FAINT)]]
    lines, line, used = [], [], 0
    for chip in chips:
        if _width(chip) > room:
            chip = _shrink(chip, room)
        size = _width(chip)
        if line and used + 2 + size > room:
            lines.append(line)
            line, used = [], 0
        if line:
            line.append(("  ", MUTED))
            used += 2
        line += chip
        used += size
    lines.append(line)
    return [[(lead if i == 0 else " " * len(lead), FAINT)] + segs for i, segs in enumerate(lines)]


def _step_chip(ctx: _Ctx, m: _N, prefix=None) -> list:
    """`✓ n1 (explorer)`: a step's glyph, id and agent, with its round when it was reworked."""
    chip = [prefix] if prefix else []
    chip += [(_glyph(m, ctx.now), _status_colour(m), True), (" " + m.id, FAIL if _alarm(m) else INK, True)]
    if m.agent:
        chip.append((f" ({m.agent})", MUTED))
    if m.attempts > 1:
        chip.append((f" r{m.attempts}", _try_colour(m)))
    return chip


def _rounds_chip(attempts: int) -> list:
    """`r1 → r2 → r3`, the newest bold; a long run keeps its first and last rounds."""
    if attempts <= 0:
        return [("not started", FAINT)]
    names = [f"r{i}" for i in range(1, attempts + 1)]
    if attempts > 5:
        names = names[:1] + ["…"] + names[-3:]
    segs = []
    for i, name in enumerate(names):
        if i:
            segs.append((" → ", FAINT))
        segs.append((name, WORK if i == len(names) - 1 else MUTED, i == len(names) - 1))
    return segs


def _handoff_rows(ctx: _Ctx, n: _N, width: int) -> list:
    """The drawer's Handoff & Contracts block: the steps it needs (`depends_on`) and the outputs it reads, the steps
    that wait for it, its feedback loop (a check that sends findings back to it ⇄, and where its own findings go ↺),
    and its rounds with the verdict and its outputs' revisions."""
    g = ctx.graph
    rows = [_section("Handoff & Contracts", width)]
    if g is None:
        return rows + [[("no task graph", FAINT)]]
    inputs = []
    for d in n.deps:
        m = g.by_id.get(d)
        inputs.append(_step_chip(ctx, m) if m is not None else [("○ ", FAINT), (d, FAINT), (" (not in the graph)", FAINT)])
    rows += _chip_rows("inputs", inputs, width, "none: it starts the work")
    if n.inputs:
        rows += _chip_rows("reads", [[(f"{fn}:{aid}" if fn else aid, MUTED), (f" r{rev}", WORK, True)]
                                     for fn, aid, rev in n.inputs], width)
    feeds = [m for m in g.flat if n.id in m.deps and m is not n]
    rows += _chip_rows("feeds", [_step_chip(ctx, m) for m in feeds], width, "nothing waits for it")
    loop = []
    checkers = [m for m in g.flat if n.id in (m.feedback_to or []) and m is not n]
    for m in checkers:
        chip = _step_chip(ctx, m, ("⇄ ", WARN, True))
        if m.verdict:
            name, colour = _verdict(m)
            chip += [(" · ", FAINT), (name, colour, True)]
        loop.append(chip)
    for target in n.feedback_to or []:
        m = g.by_id.get(target)
        loop.append([("↺ → ", WARN, True), (target, INK, True)] + ([(f" ({m.agent})", MUTED)] if m is not None and m.agent else []))
    rows += _chip_rows("feedback", loop, width, "no feedback loop")
    rounds = [_rounds_chip(n.attempts)]
    verdict = n if n.verdict else next((m for m in reversed(checkers) if m.verdict), None)
    if verdict is not None:
        name, colour = _verdict(verdict)
        rounds.append([(name, colour, True)] + ([(f" by {verdict.id}", FAINT)] if verdict is not n else []))
    rounds += [[("out ", FAINT), (aid or "output", INK), (f" r{rev}", WORK, True)] for aid, _path, rev in n.artifacts or []]
    rows += _chip_rows("rounds", rounds, width)
    return rows


SPLIT_FROM = 60  # drawer columns inside the border a side-by-side diff needs; a narrower drawer stays unified


def _diff_header(title: str, width: int, split: bool, narrow: bool) -> list:
    """`── Diff r1→r2 limiter  [Unified] · d split`: the section title and the `d` toggle on one row when they fit,
    else on two."""
    if split and not narrow:
        toggle = [("[Split]", WORK, True), (" · d unified", FAINT)]
    else:
        toggle = [("[Unified]", INK, True), (" · d split", FAINT)]
        if split:
            toggle.append(("  (unified: narrow)", FAINT))
    one = [("── ", RULE), (title, WORK, True), ("  ", MUTED)] + toggle
    if _width(one) <= width:
        return [one]
    return [_section(title, width), toggle]


def _split_diff_rows(lines: list, width: int) -> list:
    """The diff side by side: each run of removed lines beside the added lines that follow it (old │ new), context
    on both sides and a hunk header across. Long lines wrap inside their own column, never cut."""
    half = (width - 3) // 2
    body = max(1, half - 2)
    style = {"del": ("- ", FAIL), "add": ("+ ", WORK), "ctx": ("  ", FAINT)}

    def wrap(text):
        return textwrap.wrap(text, body, break_long_words=True, break_on_hyphens=False) or [""]

    def side(entry, j, pad):
        if entry is None:
            return [(" " * half, MUTED)] if pad else []
        kind, text = entry
        mark, colour = style.get(kind, style["ctx"])
        parts = wrap(text)
        if j >= len(parts):
            return [(" " * half, MUTED)] if pad else []
        return [(mark if j == 0 else "  ", colour, True), (_fit(parts[j], body) if pad else parts[j], colour)]

    pairs, i = [], 0
    while i < len(lines):
        kind, text = lines[i]
        if kind == "hunk":
            pairs.append(("hunk", text))
            i += 1
            continue
        if kind not in ("del", "add"):
            pairs.append((("ctx", text), ("ctx", text)))
            i += 1
            continue
        dels, adds = [], []
        while i < len(lines) and lines[i][0] == "del":
            dels.append(lines[i])
            i += 1
        while i < len(lines) and lines[i][0] == "add":
            adds.append(lines[i])
            i += 1
        for k in range(max(len(dels), len(adds))):
            pairs.append((dels[k] if k < len(dels) else None, adds[k] if k < len(adds) else None))
    rows = []
    for left, right in pairs:
        if left == "hunk":
            rows.append([(_short(right, width), MUTED)])
            continue
        height = max(len(wrap(left[1])) if left else 1, len(wrap(right[1])) if right else 1)
        for j in range(height):
            rows.append(side(left, j, True) + [(" │ ", RULE)] + side(right, j, False))
    return rows


def _task_inspect_rows(ctx: _Ctx, n: _N, width: int):
    colour = _status_colour(n)
    rows = [[(_glyph(n, ctx.now), colour, True), (" ", MUTED), (n.id, FAIL if _alarm(n) else INK, True),
             ("  ", MUTED), (_state_text(n), colour, True)]]
    badges = _node_badges(ctx, n)
    if badges:
        line = []
        for badge in badges:
            line += [badge, ("  ", MUTED)]
        rows.append(line)
    rows += _field("step", f"{n.type or '—'} · wave {n.wave}", MUTED, width)
    rows += _field("agent", n.agent or "—", INK, width)
    rows += _field("attempts", str(n.attempts), _try_colour(n), width)
    if n.liveness is None:
        live = "not known (no session data)"
    elif n.liveness == "quiet":
        live = ("stuck mid-stream · " if n.stuck else "quiet · ") + _idle_text(n.idle)
    else:
        live = {"live": "live: its session is working", "orphan": "orphan: its session is gone",
                "unreported": "working, but not marked running"}.get(n.liveness, n.liveness)
    rows += _field("liveness", live, WARN if n.liveness in ("quiet", "orphan") or n.stuck else MUTED, width)
    if ctx.blocks.get(n.id):
        rows += _field("blocks", f"{ctx.blocks[n.id]} pending step{'s' if ctx.blocks[n.id] != 1 else ''}", WARN, width)
    if n.id in ctx.lag:
        rows += _field("lag", f"ready, waiting {_lag_text(ctx.lag[n.id])} since its last dependency", WARN, width)
    rows += _field("needs", ", ".join(n.deps) or "nothing", MUTED, width)
    rows.append([])
    rows.append(_section("Goal", width))
    rows += [[(line, INK)] for line in textwrap.wrap(n.goal or "—", max(8, width))]
    rows.append([])
    rows += _handoff_rows(ctx, n, width)
    rows.append([])
    rows.append(_section("Evidence", width))
    rows += _loop_fields(n, width - 2, False)
    artifact, doc = _diff_doc(ctx, n)
    if artifact is not None:
        rev = artifact[2]
        if isinstance(doc, dict) and _is_count(doc.get("revision")):
            rev = doc["revision"]  # the document read from disk wins over a snapshot that may lag behind it
        prev = doc.get("previous_revision") if isinstance(doc, dict) else None
        prev = prev if _is_count(prev) else rev - 1
        rows.append([])
        head = f"r{prev}→r{rev}"
        if doc is None:
            rows.append(_section(f"Diff {head} {artifact[0]}", width))
            rows.append([("diff not available here (live data reads it)", FAINT)])
        elif not doc.get("has_diff"):
            rows.append(_section(f"Diff {head} {artifact[0]}", width))
            rows.append([(_s(doc.get("error")) or f"no r{prev} on disk to compare", FAINT)])
        else:
            split = bool(getattr(ctx.state, "split_diff", False))
            narrow = width < SPLIT_FROM
            rows += _diff_header(f"Diff {head} {artifact[0]}", width, split, narrow)
            rows.append([(f"+{_int(doc.get('added'))}", INK, True), ("  ", MUTED),
                         (f"−{_int(doc.get('removed'))}", FAIL, True),
                         ("  (first lines)" if doc.get("truncated") else "", FAINT)])
            lines = [(_s(line.get("kind")), _flat(line.get("text"))) for line in _seq(doc.get("lines"))
                     if isinstance(line, dict)]
            if split and not narrow:
                rows += _split_diff_rows(lines, width)
            else:
                for kind, text in lines:
                    mark, fg = {"add": ("+ ", INK), "del": ("- ", FAIL), "hunk": ("", MUTED)}.get(kind, ("  ", FAINT))
                    rows.append([(mark, fg, True), (_short(text, max(1, width - len(mark))), fg)])
    if n.scope:
        rows.append([])
        rows.append(_section("Scope", width))
        rows += [[("• ", FAINT), (_short(path, width - 2), MUTED)] for path in n.scope]
    rows.append([])
    rows.append(_section("Outputs", width))
    if not n.artifacts:
        rows.append([("none recorded, so no r(N−1)→r(N) diff", FAINT)])
    for aid, path, revision in n.artifacts or []:
        rows.append([(f"r{revision} ", WORK, True), (aid, INK, True), ("  ", MUTED),
                     (_short(path, max(4, width - len(aid) - 6)), FAINT)])
    return rows


def _edge_colour(m: _N) -> Color:
    if _alarm(m):
        return FAIL
    if _moves(m) or m.status == "returned":
        return WORK
    return FAINT if m.status == "pending" else MUTED


def _agent_handoffs(ctx: _Ctx, a: _A):
    """(incoming, outgoing) chips: the hand-offs between this agent's steps and other agents' steps. Incoming: a step
    of another agent it depends on (←), a check that sends findings back to it (⇄). Outgoing: a step of another agent
    that waits for it (→), a step its own check sends findings back to (↺)."""
    g = ctx.graph
    if g is None:
        return [], []
    incoming, outgoing, seen = [], [], set()

    def add(where, arrow, m):
        key = (arrow, m.agent, m.id)  # one chip per edge kind and step, however many of this agent's steps share it
        if key in seen:
            return
        seen.add(key)
        badge = m.id + (f" r{m.attempts}" if m.attempts > 1 else "")
        where.append([(arrow + " ", _edge_colour(m), True), (m.agent, INK, True), (f" ({badge})", MUTED)])

    mine = [n for n in g.flat if n.agent == a.name]
    for n in mine:
        for d in n.deps:
            m = g.by_id.get(d)
            if m is not None and m.agent and m.agent != a.name:
                add(incoming, "←", m)
        for m in g.flat:
            if not m.agent or m.agent == a.name:
                continue
            if n.id in (m.feedback_to or []):
                add(incoming, "⇄", m)
            if n.id in m.deps:
                add(outgoing, "→", m)
        for target in n.feedback_to or []:
            m = g.by_id.get(target)
            if m is not None and m.agent and m.agent != a.name:
                add(outgoing, "↺", m)
    return incoming, outgoing


def _agent_handoff_rows(ctx: _Ctx, a: _A, width: int) -> list:
    rows = [_section("Handoffs", width)]
    if ctx.graph is None:
        return rows + [[("no task graph, so no hand-offs", FAINT)]]
    incoming, outgoing = _agent_handoffs(ctx, a)
    rows += _chip_rows("incoming", incoming, width, "none")
    rows += _chip_rows("outgoing", outgoing, width, "none")
    return rows


def _agent_inspect_rows(ctx: _Ctx, a: _A, width: int):
    glyph, gcolour = provider_glyph(a.model)
    state, sglyph, word, scolour = _agent_state(ctx, a)
    rows = [[(glyph, gcolour, True), (" ", MUTED), (a.name, WORK if a is ctx.hub else INK, True), ("  ", MUTED),
             (f"{sglyph} {state}", scolour, True)]]
    rows += _field("model", a.model or "model not reported", INK if a.model else MUTED, width)
    rows += _field("effort", a.effort or "—", INK if a.effort else MUTED, width)
    group = "orchestrator (hub)" if a is ctx.hub else GROUP_TITLES.get(a.group, a.group)
    pool = f" · pool ×{a.pool}" if a.pool else ""
    rows += _field("role", f"{group}{pool} · {'configured' if a.configured else 'not in config'}", MUTED, width)
    tin = sum(s.tin for s in a.sessions)
    tout = sum(s.tout for s in a.sessions)
    busy = sum(1 for s in a.sessions if s.busy)
    rows += _field("spend", f"{_money(_agent_cost(a))} · {_tok(tin)}↑ {_tok(tout)}↓", INK, width)
    rows += _field("sessions", f"{len(a.sessions)} ({busy} busy)", MUTED, width)
    rows.append([])
    rows += _agent_handoff_rows(ctx, a, width)
    rows.append([])
    rows.append(_section("Recent actions", width))
    ids = {s.id for s in a.sessions}
    actions = [x for x in _actions(ctx) if x["session"] in ids or (not x["session"] and x["agent"] == a.name)]
    activity = ctx.telemetry.get("activity") if isinstance(ctx.telemetry.get("activity"), dict) else {}
    now_rows = []
    for s in a.sessions:
        entry = activity.get(s.id)
        if isinstance(entry, dict) and entry.get("kind") in ("reasoning", "text") and not actions:
            now_rows.append([("◌ ", WARN), (_short_prose(_flat(entry.get("text")) or entry.get("kind"), width - 2), MUTED)])
    if not actions and not now_rows:
        rows.append([("no recent actions" + ("" if ctx.telemetry.get("actions") is not None
                                             else " (live data shows them)"), FAINT)])
    rows += now_rows
    for x in reversed(actions[-12:]):
        status = x["status"]
        colour = FAIL if status == "error" else (WORK if status == "running" else MUTED)
        when = _ago(ctx.now - x["time"]) if x["time"] is not None else GAP
        tail = "✗ error" if status == "error" else ("running" if status == "running" else
                                                    (f"{x['seconds']:.1f}s" if x["seconds"] is not None
                                                     else ("done" if status == "done" else "")))
        head = [(_ZONE_GLYPH.get(x["zone"], "•"), colour, True), (" ", MUTED), (_fit(x["tool"], 9), colour, True),
                ("  ", MUTED)]
        right = [("  ", MUTED), (when.rjust(4), FAINT), ("  ", MUTED), (tail.rjust(7), colour, status == "error")]
        room = width - _width(head) - _width(right)
        rows.append(head + [(_fit(x["target"] or "", max(0, room)), INK)] + right)
    rows.append([])
    rows.append(_section("Sessions", width))
    if not a.sessions:
        rows.append([("no sessions seen", FAINT)])
    for s in sorted(a.sessions, key=lambda s: (not s.busy, -(s.updated or 0.0))):
        dot = ("◌ " if s.stuck else "● ") if s.busy else "○ "
        cost = _money(s.cost)
        title = _short_prose(s.title or s.id, max(4, width - len(cost) - 4))
        rows.append([(dot, WORK if s.busy else FAINT), (_fit(title, max(4, width - len(cost) - 4)), INK if s.busy else MUTED),
                     ("  ", MUTED), (cost, FAINT)])
    if ctx.graph is not None:
        steps = [n for n in ctx.graph.flat if n.agent == a.name]
        if steps:
            rows.append([])
            rows.append(_section("Steps", width))
            for n in steps:
                rows.append([(_glyph(n, ctx.now), _status_colour(n), True), (" ", MUTED), (_fit(n.id, 8), INK, True),
                             ("  ", MUTED), (_short_prose(n.goal, max(4, width - 12)), MUTED)])
    return rows


def _inspect_target(ctx: _Ctx, focus: str):
    """("task" | "agent", item) to inspect: the selected row of a list tab; on the overview the `!` target,
    else the first trouble or active step, else the hub."""
    sel = _int(ctx.state.scroll)
    if focus == "graph":
        items = _graph_items(ctx)
        return items[min(sel, len(items) - 1)] if items else (None, None)
    if focus == "agents":
        roster = _roster_list(ctx)
        return ("agent", roster[min(sel, len(roster) - 1)]) if roster else (None, None)
    if focus in ("tasks", "loops"):
        jump = _jump_target(ctx) if focus == "tasks" else None
        if jump is not None:
            return "task", jump
        items = _task_items(ctx) if focus == "tasks" else _loop_items(ctx)
        return ("task", items[min(sel, len(items) - 1)]) if items else (None, None)
    g = ctx.graph
    if g is not None and g.flat:
        node = (_jump_target(ctx) or (ctx.trouble[0] if ctx.trouble else None)
                or next((n for n in g.flat if n.status in ("running", "returned")), None)
                or next((n for n in g.flat if n.status != "passed"), g.flat[-1]))
        return "task", node
    roster = _overview_agents(ctx)
    return ("agent", roster[0]) if roster else (None, None)


SIDE_LINES = 12  # reply lines the drawer's Side Chat section shows


def _side_rows(ctx: _Ctx, width: int) -> list:
    """The drawer's Side Chat section (the Graph tab's `s`): what was asked about, then `asking sidechat…`, the
    reply wrapped to the drawer (at most SIDE_LINES lines), or why it could not answer. [] when nothing was asked."""
    side = ctx.telemetry.get("sidechat")
    if not isinstance(side, dict):
        return []
    status = _flat(side.get("status"))
    target = _flat(side.get("target"))
    rows = [_section("Side Chat" + (f" · {target}" if target else ""), width)]
    text = _s(side.get("text"))
    if status == "asking":
        rows.append([("◌ ", WORK, True), ("asking sidechat…", WORK, True)])
    else:
        colour = {"ready": INK, "error": FAIL}.get(status, WARN)
        lines = []
        for para in text.splitlines() or [""]:
            lines += textwrap.wrap(_flat(para), max(8, width), break_long_words=True, break_on_hyphens=False) or []
        lines = lines or [{"ready": "(no answer)", "error": "the side chat could not answer"}.get(status, "—")]
        if len(lines) > SIDE_LINES:
            lines = lines[:SIDE_LINES]
            lines[-1] = _short(lines[-1] + " …", max(8, width))
        rows += [[(line, colour)] for line in lines]
    rows.append([])
    return rows


def _draw_inspect(c: Canvas, ctx: _Ctx, x: int, y: int, w: int, h: int, focus: str) -> None:
    kind, item = _inspect_target(ctx, focus)
    inner = w - 4
    if kind == "task":
        title, rows = f"Inspect {item.id}", _task_inspect_rows(ctx, item, inner)
    elif kind == "agent":
        title, rows = f"Inspect {item.name}", _agent_inspect_rows(ctx, item, inner)
    else:
        title, rows = "Inspect", [[("nothing to inspect here", FAINT)]]
    if focus == "graph":
        rows = _side_rows(ctx, inner) + rows
    rows = _wrap_rows(rows, inner)
    capacity = max(0, h - 2)
    hidden = max(0, len(rows) - capacity)
    c.box(x, y, w, h, _short(title, max(4, w - 20)), WORK, PANEL, right="esc close", edge=WORK,
          foot=(f"+{hidden} more lines" if hidden else ""))
    c.region(x + 1, y + 1, w - 2, h - 2)
    for i, segs in enumerate(rows[:capacity]):
        _draw_segments(c, x + 2, y + 1 + i, _clip_segments(segs, inner), PANEL)
    c.region(0, 0, c.width, c.height)


# --- the live graph: the hub, the agents it runs, their child sessions and the task flow ---------
# Rows are assembled from measured pieces like every other table: a column is shortened with an ellipsis
# or left out whole, so drawing never has to cut text. Motion (the packets on busy edges) is a pure
# function of the frame time.

PACKET_SPEED = 4.0  # cells a second a packet moves along a busy edge
_GLYPH_ORDER = ("✳", "⬡", "✦", "○")


def _tick(ctx: _Ctx) -> int:
    return int(ctx.now * PACKET_SPEED)


@dataclass
class _Br:
    """One branch of the live tree: an agent, its state, the active agents its busy sessions started (drawn
    one level below it on the Overview), every child session of its busy sessions (a council's seats) and, in
    the Graph tab, the active agent whose busy session started it (`via`)."""
    agent: _A
    state: str
    kids: list
    seats: list
    via: str = ""


def _live_tree(ctx: _Ctx, full: bool = False):
    """(branches, idle, quiet). On the Overview the working, stuck and quiet agents hang from the hub, active
    first; an agent that a busy session of another active agent started (`parent_id`) hangs under that agent, one
    level deep (a deeper chain or a cycle stays at the top). `idle` is every other agent, in display order.
    Without an active agent `quiet` is True and the branches are the agents of the most urgent or newest graph
    steps (else the first configured agents), so the graph never stands empty.

    `full` (the Graph tab) gives every agent its own branch in the stable roster order of the Agents tab, so an
    agent that starts or stops never moves a row or the selection; a started agent names its parent in `via`."""
    hub = ctx.hub
    owner: dict = {}
    for a in [hub] + list(ctx.agents):
        for s in a.sessions:
            owner.setdefault(s.id, (a, s))
    states = {a.name: _agent_state(ctx, a)[0] for a in ctx.agents}
    ordered = [a for a in _overview_agents(ctx) if a is not hub]
    active = [a for a in ordered if states.get(a.name) != "idle"]
    names = {a.name for a in active}
    parent_of: dict = {}
    for a in active:
        for s in a.sessions:
            found = owner.get(s.parent_id) if s.busy and s.parent_id else None
            if found is None:
                continue
            p, ps = found
            if p is not hub and p.name != a.name and p.name in names and ps.busy:
                parent_of[a.name] = p.name
                break
    def seats_of(a):
        busy_ids = {s.id for s in a.sessions if s.busy}
        return [s for s in ctx.sessions if not s.root and s.parent_id in busy_ids] if busy_ids else []

    if full:
        branches = [_Br(a, states[a.name], [], seats_of(a), parent_of.get(a.name, "")) for a in ctx.agents]
        return branches, [], not active
    top = [a for a in active if a.name not in parent_of or parent_of[a.name] in parent_of]
    top_names = {a.name for a in top}
    branches = []
    for a in top:
        kids = [_Br(k, states[k.name], [], []) for k in active
                if parent_of.get(k.name) == a.name and k.name not in top_names]
        branches.append(_Br(a, states[a.name], kids, seats_of(a)))
    idle = [a for a in ordered if states.get(a.name) == "idle"]
    quiet = not branches
    if quiet:
        picks: list = []
        by_name = {a.name: a for a in ctx.agents}
        g = ctx.graph
        if g is not None:
            ranked = sorted(g.flat, key=lambda n: (_loop_rank(n), -(n.finished or n.started or 0.0)))
            for n in ranked:
                a = by_name.get(n.agent)
                if a is not None and all(a is not p for p in picks):
                    picks.append(a)
        if not picks:
            picks = [a for a in ctx.agents if a.configured]
        picks = picks[:4]
        chosen = {a.name for a in picks}
        branches = [_Br(a, "idle", [], []) for a in picks]
        idle = [a for a in idle if a.name not in chosen]
    return branches, idle, quiet


def _short_target(text, width: int = 24) -> str:
    """A tool call's target, short: a path is its file name, a command is cut at a word with an ellipsis."""
    text = _flat(text)
    if " " not in text and "/" in text.rstrip("/"):
        text = text.rstrip("/").rsplit("/", 1)[1]
    if len(text) <= width:
        return text
    cut = text.rfind(" ", 0, width - 1)
    return (text[:cut] if cut >= width // 2 else text[: width - 1]) + "…"


def _live_activity(ctx: _Ctx, a: _A, state: str):
    """(text, colour, bold): what the agent does now. Stuck first; then the newest busy session's tool call from
    the telemetry `activity` (● tool target), thinking or writing; else the busy session's title; quiet with how
    long its step's session has been idle; or idle."""
    if state == "stuck":
        return "✗ STUCK", FAIL, True
    activity = ctx.telemetry.get("activity") if isinstance(ctx.telemetry.get("activity"), dict) else {}
    busy = sorted((s for s in a.sessions if s.busy), key=lambda s: -(s.updated or 0.0))
    entries = [activity.get(s.id) for s in busy]
    entries = [e for e in entries if isinstance(e, dict)]
    for e in entries:
        if e.get("kind") == "tool":
            target = _short_target(e.get("target"))
            return f"● {_flat(e.get('tool')) or 'tool'} {target}".rstrip(), WORK, False
    for e in entries:
        if e.get("kind") in ("reasoning", "text"):
            return ("● thinking" if e.get("kind") == "reasoning" else "● writing"), WORK, False
    if state == "working":
        title = next((_flat(s.title) for s in busy if _flat(s.title)), "")
        return (f"● {title}" if title else "● working"), WORK, False
    if state == "quiet":
        g = ctx.graph
        idles = [n.idle for n in (g.nodes if g is not None else [])
                 if n.agent == a.name and _unconfirmed(n) and n.idle is not None]
        return (f"◌ quiet {_ago(max(idles))}" if idles else "◌ quiet"), WARN, False
    return "○ idle", FAINT, False


def _checkers(ctx: _Ctx) -> dict:
    """Step id -> the first check that sends its findings back to it (`feedback_to`), built once per frame."""
    index = ctx.memo.get("checkers")
    if index is None:
        index = {}
        for m in (ctx.graph.flat if ctx.graph is not None else []):
            for target in m.feedback_to or []:
                if target != m.id:
                    index.setdefault(target, m)
        ctx.memo["checkers"] = index
    return index


def _open_steps(ctx: _Ctx) -> dict:
    """Agent name -> its open steps (running, failed, returned, blocked or stalled), in wave order; once per frame."""
    found = ctx.memo.get("open_steps")
    if found is None:
        found = {}
        for n in (ctx.graph.flat if ctx.graph is not None else []):
            if n.status != "passed" and (n.status in ("running", "failed", "returned", "blocked") or n.stalled):
                found.setdefault(n.agent, []).append(n)
        ctx.memo["open_steps"] = found
    return found


def _loop_tag(ctx: _Ctx, a: _A) -> list:
    """The work/check tag of the agent's most urgent open step, as variants from the longest to the shortest
    ([] for none): `n6 r5 ↺ STALLED`, `n7 r1 ⇄ reviewer` (a check whose findings come back to it, `feedback_to`)
    or `r3 ↺` (tried more than once). Computed once per agent and frame."""
    key = ("loop", a.name)
    if key not in ctx.memo:
        ctx.memo[key] = _loop_variants(ctx, a)
    return ctx.memo[key]


def _loop_variants(ctx: _Ctx, a: _A) -> list:
    steps = _open_steps(ctx).get(a.name)
    if not steps:
        return []
    n = min(steps, key=_loop_rank)
    checker = _checkers(ctx).get(n.id)
    if not n.attempts and checker is None and not n.stalled:
        return []
    tries = [(f"r{n.attempts}", _try_colour(n), n.attempts > 1)] if n.attempts else []
    if n.stalled:
        tail = [("↺ ", FAIL, True), ("STALLED", FAIL, True)]
    elif checker is not None:
        tail = [("⇄ ", WARN if n.status in ("failed", "returned", "blocked") else MUTED, True),
                (checker.agent or checker.id, INK)]
    elif n.attempts > 1:
        tail = [("↺", WARN, True)]
    else:
        tail = []
    core = tries + ([(" ", MUTED)] if tries and tail else []) + tail
    variants = [[(n.id + " ", FAINT)] + core, core]
    if tries and tail:
        variants.append(tries)
    return [v for v in variants if v]


_SEAT_GLYPHS = 12  # at most this many seats are drawn one glyph each


def _seat_segs(br: _Br):
    """(activity text, colour, cluster variants): the seat count, `● 3/9 seats`, and the cluster from the richest
    to the shortest, so a big council still shows: one glyph a seat `[✳✳✳ ⬡⬡⬡ ✦✦✦]` (busy seats amber, idle ones
    faint, grouped by provider; up to 12 seats), the count of each provider `[✳×12 ⬡×9 ✦×3]`, `[24 seats]`, `[24]`."""
    busy = sum(1 for s in br.seats if s.busy)
    groups: dict = {}
    for s in br.seats:
        groups.setdefault(provider_glyph(s.model)[0], []).append(s)
    order = [g for g in _GLYPH_ORDER if g in groups]
    variants = []
    if len(br.seats) <= _SEAT_GLYPHS:
        segs = [("[", RULE)]
        for i, glyph in enumerate(order):
            if i:
                segs.append((" ", MUTED))
            for s in sorted(groups[glyph], key=lambda s: not s.busy):
                segs.append((glyph, WORK if s.busy else FAINT, s.busy))
        variants.append(segs + [("]", RULE)])
    counts = [("[", RULE)]
    for i, glyph in enumerate(order):
        lit = any(s.busy for s in groups[glyph])
        counts += ([(" ", MUTED)] if i else []) + [(f"{glyph}×{len(groups[glyph])}", WORK if lit else FAINT, lit)]
    variants += [counts + [("]", RULE)], [(f"[{len(br.seats)} seats]", MUTED)], [(f"[{len(br.seats)}]", MUTED)]]
    return f"{'●' if busy else '○'} {busy}/{len(br.seats)} seats", (WORK if busy else MUTED), variants


def _clusters(br: _Br, kid_rows: bool) -> bool:
    """Seats are drawn as a cluster for a council, for more than three busy ones (finished child sessions never
    count), or on the Overview when there is no room for rows (`kid_rows` False). The cluster is a summary: in
    the Graph tab every seat and child agent still has its own row."""
    if not br.seats:
        return False
    if sum(1 for s in br.seats if s.busy) > 3:
        return True
    if group_of(br.agent.name) == "council" or any(group_of(s.agent) == "council" for s in br.seats):
        return True
    return not kid_rows


def _hub_card(ctx: _Ctx, hw: int) -> list:
    """The hub as a heavy-bordered card of four rows, each exactly `hw` wide."""
    a = ctx.hub
    glyph, gcolour = provider_glyph(a.model)
    edge = WORK if ctx.running else RULE
    name = _short(a.name, hw - 8)
    model = short_model(a.model, a.effort) if a.model else "model not reported"
    if ctx.running:
        status = (f"● {ctx.running} running", WORK, True)
    else:
        status = ("○ idle" if ctx.root is not None else "○ no root session", FAINT, False)
    return [
        [("┏━ ", edge), (glyph, gcolour, True), (" ", MUTED), (name, WORK, True), (" ", MUTED),
         ("━" * (hw - 7 - len(name)), edge), ("┓", edge)],
        [("┃  ", edge), (_fit(model, hw - 5), MUTED), (" ┃", edge)],
        [("┃  ", edge), (_fit(status[0], hw - 5), status[1], status[2]), (" ┃", edge)],
        [("┗" + "━" * (hw - 2) + "┛", edge)],
    ]


def _hub_line(ctx: _Ctx, width: int) -> list:
    """The hub on one row (the compact graph): its name, model and running count, whichever fit whole."""
    a = ctx.hub
    glyph, gcolour = provider_glyph(a.model)
    head = [(glyph, gcolour, True), (" ", MUTED), (_short(a.name, max(1, width - 2)), WORK, True)]
    model = [("  ", MUTED), (short_model(a.model, a.effort), MUTED)] if a.model else []
    if ctx.running:
        status = [("  ", MUTED), (f"● {ctx.running} running", WORK, True)]
    else:
        status = [("  ", MUTED), ("○ idle" if ctx.root is not None else "○ no root session", FAINT)]
    for segs in (head + model + status, head + status, head):
        if _width(segs) <= width:
            return segs
    return head


def _bus(ctx: _Ctx, busy: bool) -> list:
    """The heavy bus from the hub card to the trunk, with a packet moving along it while anything works."""
    if not busy:
        return [("━━━━━", RULE)]
    at = _tick(ctx) % 5
    return [("━" * at, WORK), ("●", INK, True), ("━" * (4 - at), WORK)]


def _edge(ctx: _Ctx, trunk: str, state: str, index: int, kid: bool = False) -> list:
    """A branch's edge: the trunk glyph, its line (a packet moves along it while the agent works) and the arrow."""
    colour = {"working": WORK, "stuck": FAIL, "quiet": WARN}.get(state, RULE)
    cells = ["─"] if kid else ["─", "─"]
    segs = [(trunk, RULE)]
    if state == "working":
        at = (_tick(ctx) + index) % len(cells)
        segs += [("─" * at, colour), ("●", INK, True), ("─" * (len(cells) - 1 - at), colour)]
    else:
        segs.append(("".join(cells), colour))
    return segs + [("▸", colour if state != "idle" else FAINT, state == "working"), (" ", MUTED)]


def _tree_lines(ctx: _Ctx, width: int, branches: list, *, card: bool, kid_rows: bool, cap: int | None = None,
                labels: bool = False, hub: bool = True, empty: str = "no agents seen yet") -> list:
    """Rows of (segments, agent or None, select column) for the hub and its branches, each at most `width` wide.
    `card` draws the hub as a card with a bus into the trunk, else the hub is one row above the trunk; without a
    `hub` (no root session and none configured) that row is a muted note and nothing is selectable on it.
    `kid_rows` draws the agents a branch started as rows under it (the Overview), else only the seat cluster.
    `labels` adds the group of an idle agent and the `↳ via parent` of a started one (the Graph tab). `cap`
    limits the rows: the branches that do not fit become one `+N more` row. The select column is where a
    selected row's highlight starts: a branch beside the hub card highlights only the branch."""
    card = card and hub
    entries = []  # (branch, depth, cluster)
    for br in branches:
        cluster = _clusters(br, kid_rows)
        entries.append((br, 0, cluster))
        if kid_rows and not cluster:
            entries += [(kid, 1, False) for kid in br.kids]
    hw = 24 if width >= 86 else 20
    left = hw + 5 if card else 0
    more = 0
    if cap is not None:
        rows_needed = 1 + len(entries)
        if rows_needed > cap:
            keep = max(0, cap - 2)
            while keep and entries[keep - 1][1] == 1 and keep < len(entries) and entries[keep][1] == 1:
                keep -= 1  # never split a branch from its last kid row: drop the kids with it
            more = sum(1 for e in entries[keep:] if e[1] == 0) or len(entries) - keep
            entries = entries[:keep]
    acts, tags = [], []
    for br, depth, cluster in entries:
        if cluster:
            text, colour, variants = _seat_segs(br)
            acts.append((text, colour, br.state == "working"))
        else:
            variants = []
            acts.append(_live_activity(ctx, br.agent, br.state))
        tags.append(_branch_tags(ctx, br, variants, labels))
    models = [short_model(br.agent.model, br.agent.effort) if br.agent.model else "—" for br, _, _ in entries]
    name_w = min(18, max([6] + [len(br.agent.name) + 3 * depth for br, depth, _ in entries]))
    model_w = min(18, max([4] + [len(m) for m in models]))
    act_max = min(28, max([6] + [len(a[0]) for a in acts]))
    act_w = act_max
    avail = width - left - 5
    tag_w = 0  # room kept for the smallest useful tag any branch shows, so the tags are not starved
    for (br, depth, _), pieces in zip(entries, tags):
        useful = [reserve for _, reserve in pieces]
        if useful:
            tag_w = max(tag_w, min(20, min(useful)) + 2 + 3 * depth)

    def need() -> int:
        return 2 + name_w + (2 + model_w if model_w else 0) + (2 + act_w if act_w else 0) + tag_w

    if need() > avail:  # the activity gives way first, down to 16 columns
        act_w = max(min(act_max, 16), act_max - (need() - avail))
    if need() > avail:  # then the model goes, and the activity takes the room back (at least 14 columns)
        model_w = 0
        act_w = max(min(act_max, 14), min(act_max, avail - (need() - act_w)))
    if need() > avail:  # then the tag room
        tag_w = 0
        act_w = min(act_max, max(10, avail - (need() - act_w)))
    if need() > avail:
        name_w = max(8, name_w - (need() - avail))
    if need() > avail:
        act_w = avail - 4 - name_w
        if act_w < 6:
            act_w = 0
    if need() > avail:
        name_w = max(4, avail - 2)
    busy = any(br.state == "working" for br, _, _ in entries)
    hub_rows = _hub_card(ctx, hw) if card else None
    total = 1 + len(entries) + (1 if more else 0)
    if card:
        total = max(4, total)
    tops = [i for i, e in enumerate(entries) if e[1] == 0]
    rows = []
    for r in range(total):
        segs: list = []
        if card:
            segs += hub_rows[r] if r < 4 else [(" " * hw, MUTED)]
            segs += _bus(ctx, busy) if r == 1 else [("     ", MUTED)]
        elif r == 0:
            if hub:
                rows.append((_hub_line(ctx, width), ctx.hub, 0))
            else:
                rows.append(([("◌ ", FAINT), (_short("no hub session", max(1, width - 2)), FAINT)], None, 0))
            continue
        j = r - 1
        item = ctx.hub if r == 0 else None
        if 0 <= j < len(entries):
            br, depth, cluster = entries[j]
            later_top = any(i > j for i in tops) or bool(more)
            if depth == 0:
                if card and j == 0:
                    trunk = "┬" if later_top else "─"
                else:
                    trunk = "├" if later_top else "╰"
                segs += _edge(ctx, trunk, br.state, j)
            else:
                later_kid = j + 1 < len(entries) and entries[j + 1][1] == 1
                segs += [("│" if later_top else " ", RULE), ("   ", MUTED)]
                segs += _edge(ctx, "├" if later_kid else "╰", br.state, j, kid=True)
            segs += _branch_content(br, depth, acts[j], models[j], name_w, model_w, act_w, avail - 3 * depth,
                                    tags[j])
            item = br.agent
        elif more and j == len(entries):
            trunk = "─" if card and j == 0 else "╰"
            segs += [(trunk, RULE), ("──", RULE), ("▸", FAINT), (" ", MUTED)]
            note = f"+{more} more · v full graph"
            segs.append((note if len(note) <= avail else _short(f"+{more} more", avail), FAINT))
        elif r == 1 and card and not entries:
            segs.append((" " + _short(empty, max(1, avail + 4)), FAINT))
        rows.append((segs, item, left if r and item is not None else 0))
    return rows


def _branch_tags(ctx: _Ctx, br: _Br, cluster: list, labels: bool) -> list:
    """The tags of one branch, most important first, as (variants from the longest to the shortest, the width
    worth keeping room for): the seat cluster (its shortest, `[24]`), `↳ via parent` (Graph tab), the work/check
    tag (without its step id: `r5 ↺ STALLED`), or the group of an idle agent (Graph tab)."""
    a = br.agent
    pieces = [(cluster, _width(cluster[-1]))] if cluster else []
    if labels and br.via:
        via = [[("↳ via ", FAINT), (br.via, MUTED)], [("↳ ", FAINT), (br.via, MUTED)]]
        pieces.append((via, _width(via[-1])))
    loop = _loop_tag(ctx, a)
    if loop:
        pieces.append((loop, _width(loop[min(1, len(loop) - 1)])))
    if labels and br.state == "idle" and not loop:
        label = [[(GROUP_TITLES.get(a.group, a.group).lower(), FAINT)]]
        pieces.append((label, _width(label[0])))
    return pieces


def _branch_content(br: _Br, depth: int, act, model: str, name_w: int, model_w: int, act_w: int, room: int,
                    pieces: list) -> list:
    """The columns of one branch: provider glyph, name, model, activity, then the richest variant of each tag
    that fits whole (`_branch_tags`)."""
    a = br.agent
    idle = br.state == "idle"
    glyph, gcolour = provider_glyph(a.model)
    segs = [(glyph, gcolour, True), (" ", MUTED), (_fit(a.name, max(1, name_w - 3 * depth)), MUTED if idle else INK,
                                                   not idle)]
    if model_w:
        segs += [("  ", MUTED), (_fit(model, model_w), FAINT if idle else MUTED)]
    slack, at = 0, None  # the activity column's padding on this row, given up when no tag fits otherwise
    if act_w:
        text = _short_prose(act[0], act_w)
        segs += [("  ", MUTED), (text.ljust(act_w), act[1], act[2])]
        slack, at = act_w - len(text), len(segs) - 1
    used = _width(segs)
    for variants, _ in pieces:
        fits = next((v for v in variants if used + 2 + _width(v) <= room), None)
        if fits is None and slack:
            fits = next((v for v in variants if used - slack + 2 + _width(v) <= room), None)
            if fits is not None:  # the tags start right after the activity text on this row
                segs[at] = (segs[at][0][: act_w - slack],) + tuple(segs[at][1:])
                used, slack = used - slack, 0
        if fits is not None:
            segs += [("  ", MUTED)] + fits
            used += 2 + _width(fits)
    return segs


def _tray_row(idle: list, width: int) -> list:
    """`Idle (9): researcher · oracle · … · +4 more`: whole names only."""
    head = [("Idle ", FAINT), (f"({len(idle)})", MUTED), (": ", FAINT)]
    used, names = _width(head), []
    for i, a in enumerate(idle):
        piece = (" · " if names else "") + a.name
        rest = len(idle) - i - 1
        tail = f" · +{rest} more" if rest else ""
        if used + len(piece) + len(tail) > width:
            break
        names.append(piece)
        used += len(piece)
    left = len(idle) - len(names)
    segs = head + [("".join(names), MUTED)]
    if left:
        segs.append(((" · " if names else "") + f"+{left} more", FAINT))
    return segs if _width(segs) <= width else [(_short(f"Idle ({len(idle)})", width), FAINT)]


def _flow_lines(ctx: _Ctx, width: int, max_lines: int) -> list:
    """The task graph's waves, left to right, joined by arrows (a packet runs along the arrow into a wave
    that is working), in at most `max_lines` rows of `width`. A wave's passed steps share one pill, its
    pending steps another, and every running, returned, failed, blocked or stalled step has its own, so
    trouble always shows. Rows break between pills, never inside one; when it still does not fit, the passed
    waves fold into one pill, then the last pills become `+N more`."""
    g = ctx.graph
    if g is None or not g.flat or max_lines <= 0 or width < 16:
        return []
    waves: list = []
    for n in g.flat:
        if waves and waves[-1][0].wave == n.wave:
            waves[-1].append(n)
        else:
            waves.append([n])
    tick = _tick(ctx)
    static = bool(ctx.memo.get("static"))  # the compact text graph: no motion, a working step is always ▶

    def glyph_of(n):
        return "▶" if static and _moves(n) else _glyph(n, ctx.now)

    def pill(glyph, gcolour, ids, idcolour, tag=None, bold=False):
        segs = [("[", RULE), (glyph, gcolour, True), (" ", MUTED), (ids, idcolour, bold)]
        if tag:
            segs += [(" ", MUTED), tag]
        return segs + [("]", RULE)]

    def wave_pills(nodes):
        passed = [n for n in nodes if n.status == "passed" and not n.stalled]
        pending = [n for n in nodes if n.status == "pending" and not _troubled(n)]
        grouped = {id(n) for n in passed + pending}
        out = []
        if passed:
            out.append((pill("✓", INK, ", ".join(n.id for n in passed), MUTED), len(passed)))
        for n in nodes:
            if id(n) in grouped:
                continue
            if n.stalled:
                tag = ("STALLED", FAIL, True)
            elif ctx.blocks.get(n.id):
                tag = (f"!{ctx.blocks[n.id]}", FAIL, True)
            elif n.stuck:
                tag = ("STUCK", WARN, True)
            elif _unconfirmed(n):
                tag = ("QUIET", WARN, True)
            else:
                tag = None
            out.append((pill(glyph_of(n), _status_colour(n), n.id, FAIL if _alarm(n) else INK, tag, True), 1))
        if pending:
            out.append((pill("○", MUTED, ", ".join(n.id for n in pending), FAINT), len(pending)))
        return out

    def arrow(moving):
        if not moving or static:
            return [(" ", MUTED), ("──", WORK if moving else RULE), ("▶", WORK if moving else MUTED, moving),
                    (" ", MUTED)]
        at = tick % 3
        return [(" ", MUTED), ("─" * at, WORK), ("●", INK, True), ("─" * (2 - at), WORK), ("▶", WORK, True),
                (" ", MUTED)]

    def tokens(fold):
        toks, start = [], 0
        if fold:
            while start < len(waves) and all(n.status == "passed" for n in waves[start]):
                start += 1
            if start:
                count = sum(len(w) for w in waves[:start])
                toks.append(([], pill("✓", INK, f"{count} passed", MUTED), count))
        for nodes in waves[start:]:
            moving = any(_moves(n) for n in nodes)
            for i, (body, count) in enumerate(wave_pills(nodes)):
                lead = (arrow(moving) if toks else []) if i == 0 else [(" ", MUTED)]
                toks.append((lead, body, count))
        return toks

    label, indent = [("Flow", WORK, True), ("  ", MUTED)], [("      ", MUTED)]

    def layout(toks):
        """(rows, placed): the rows when every token fits, else None and how many fit before the first that does not."""
        lines, cur, used = [], list(label), 6
        for placed, (lead, body, _) in enumerate(toks):
            size = _width(lead) + _width(body)
            if used + size <= width:
                cur += lead + body
                used += size
                continue
            if lead and lead[0][0] == " ":
                lead = lead[1:]
            size = _width(lead) + _width(body)
            if len(lines) + 1 >= max_lines or 6 + size > width:
                return None, placed
            lines.append(cur)
            cur, used = indent + lead + body, 6 + size
        lines.append(cur)
        return lines, len(toks)

    for fold in (False, True):
        out, placed = layout(tokens(fold))
        if out:
            return out
    # One pass found how many tokens fit; step back only as far as the `+N more` token needs.
    toks = tokens(True)
    counts = [t[2] for t in toks]
    hidden = sum(counts[placed:])
    for keep in range(placed, -1, -1):
        out, _ = layout(toks[:keep] + [([(" ", MUTED)] if keep else [], [(f"+{hidden} more", FAINT)], 0)])
        if out:
            return out
        if keep:
            hidden += counts[keep - 1]
    return [label + [(_short(f"{g.passed}/{len(g.flat)} passed", width - 6), MUTED)]]


def _hero_rows(ctx: _Ctx, width: int, max_rows: int, card: bool) -> list:
    """The Live Graph's rows for the Overview, at most `max_rows`: the tree, the idle tray and the flow strip.
    Room is given up in this order: flow rows beyond two, child rows (they become seat clusters), the idle
    tray, the second flow row, and finally the branches that do not fit become one `+N more` row."""
    if max_rows <= 0:
        return []
    branches, idle, _quiet = _live_tree(ctx)
    tray = [_tray_row(idle, width)] if idle else []
    for kid_rows, with_tray, flow_n in ((True, True, 3), (True, True, 2), (False, True, 2), (False, False, 2),
                                        (False, False, 1)):
        tree = _tree_lines(ctx, width, branches, card=card, kid_rows=kid_rows)
        flow = _flow_lines(ctx, width, flow_n)
        extra = tray if with_tray else []
        if len(tree) + len(extra) + len(flow) <= max_rows:
            return [row[0] for row in tree] + extra + flow
    flow = _flow_lines(ctx, width, 1) if max_rows >= (5 if card else 3) else []
    cap = max_rows - len(flow)
    if card and cap < 4:
        card = False
    tree = _tree_lines(ctx, width, branches, card=card, kid_rows=False, cap=cap)
    return [row[0] for row in tree][:cap] + flow


def _card_live_graph(c: Canvas, ctx: _Ctx, x: int, y: int, w: int, h: int, rows: list) -> None:
    right = f"{ctx.running} running · v full graph" if ctx.running else "all idle · v full graph"
    c.box(x, y, w, h, "Live Graph", WORK, PANEL, right=right, edge=RULE)
    c.region(x + 1, y + 1, w - 2, h - 2)
    for i, segs in enumerate(rows[: max(0, h - 2)]):
        _draw_segments(c, x + 2, y + 1 + i, _clip_segments(segs, w - 4), PANEL)
    c.region(0, 0, c.width, c.height)


def _ladder_rows(ctx: _Ctx, width: int) -> list:
    """`Escalation  impl-openai ⇢ impl-claude ⇢ impl-hard ⇢ oracle`: the escalation routes whose agents are both
    present, with every hand-off this graph's tiers made in bold; a hand-off off the ladder is added after it."""
    present = {a.name for a in [ctx.hub] + list(ctx.agents)}
    handoffs = ctx.graph.handoffs if ctx.graph is not None else set()
    chains: list = []
    for a, b in [route for route in ESCALATION if route[0] in present and route[1] in present]:
        if chains and chains[-1][-1] == a:
            chains[-1].append(b)
        else:
            chains.append([a, b])
    on_ladder = {(c[i], c[i + 1]) for c in chains for i in range(len(c) - 1)}
    chains += [[a, b] for a, b in sorted(handoffs) if (a, b) not in on_ladder]
    if not chains:
        return []
    used = {name for pair in handoffs for name in pair}
    segs = [("Escalation  ", FAINT)]
    for k, chain in enumerate(chains):
        if k:
            segs.append(("  ·  ", FAINT))
        for i, name in enumerate(chain):
            if i:
                hot = (chain[i - 1], name) in handoffs
                segs.append((" ⇢ ", WARN if hot else RULE, hot))
            segs.append((name, INK if name in used else MUTED, name in used))
    return _wrap_rows([segs], width)


def _spotlit(n: _N) -> bool:
    """A step the active-only spotlight (`f`) keeps: anything not passed, and a passed step still marked in trouble."""
    return n.status != "passed" or _troubled(n)


def _dag_rows(ctx: _Ctx, width: int, keep=None) -> list:
    """The task graph wave by wave as rows of (segments, node or None): `W03─┬─ ▶  n6  RUNNING  impl-claude  ← n3
    ↺ → n1  STALLED  goal`. Dependencies (←), the steps a check sends work back to (↺ →) and the badges are added
    only when they fit whole; a ▼ joins one wave to the next, amber while the next one works. `keep` (a predicate)
    leaves out the other steps, and a wave with none left, in the same stable wave order."""
    g = ctx.graph
    if g is None:
        return [([(line, MUTED if i == 0 else FAINT)], None) for i, line in enumerate(
            ["No active task graph"] + textwrap.wrap("The dependency graph appears once an orchestrator writes one.",
                                                     max(10, width)))]
    if not g.flat:
        return [([("This graph has no nodes yet", MUTED)], None)]
    if keep is not None and not any(keep(n) for n in g.flat):
        return [([(_short(f"every step passed · {g.passed}/{len(g.flat)} · f shows them all", max(1, width)), FAINT)],
                 None)]
    waves: list = []
    for n in g.flat:
        if keep is not None and not keep(n):
            continue
        if waves and waves[-1][0].wave == n.wave:
            waves[-1].append(n)
        else:
            waves.append([n])
    id_w = max(4, min(12, max(len(n.id) for n in g.flat)))
    status_w = min(12, max([7] + [len(_state_text(n, short=True)) for n in g.flat]))
    agent_w = min(14, max([5] + [len(n.agent or "—") for n in g.flat]))
    rows = []
    for wi, nodes in enumerate(waves):
        moving = any(_moves(n) for n in nodes)
        if wi:
            rows.append(([("  ", MUTED), ("▼", WORK if moving else RULE, moving)], None))
        for pos, n in enumerate(nodes):
            colour = _status_colour(n)
            if len(nodes) == 1:
                joint = "───"
            else:
                joint = "─┬─" if pos == 0 else (" ╰─" if pos == len(nodes) - 1 else " ├─")
            segs = [(f"W{n.wave:02}" if pos == 0 else "   ", MUTED, True), (joint, RULE), (" ", MUTED),
                    (_glyph(n, ctx.now), colour, True), ("  ", MUTED),
                    (_fit(n.id, id_w), FAIL if _alarm(n) else INK, True), ("  ", MUTED),
                    (_fit(_state_text(n, short=True), status_w), colour, True)]
            used = _width(segs)
            pieces = [[(_fit(n.agent or "—", agent_w), MUTED)]]
            if n.deps:
                pieces.append([("← ", RULE), (", ".join(n.deps), FAINT)])
            if n.feedback_to:
                pieces.append([("↺ → ", WARN, True), (", ".join(n.feedback_to), WARN)])
            for badge in _node_badges(ctx, n):
                text = _seg(badge)[0]
                pieces.append([(text, FAIL) + tuple(badge[2:]) if text.startswith("blocks ") else badge])
            for piece in pieces:
                if used + 2 + _width(piece) <= width:
                    segs += [("  ", MUTED)] + piece
                    used += 2 + _width(piece)
            rest = width - used - 2
            text = n.goal or n.evidence
            if rest >= 8 and text:
                segs += [("  ", MUTED), (_short_prose(text, rest), _goal_colour(n))]
            rows.append((segs, n))
    return rows


def _graph_mode(ctx: _Ctx) -> str:
    mode = getattr(ctx.state, "graph_mode", "both")
    return mode if mode in GRAPH_MODES else "both"


def _active_only(ctx: _Ctx) -> bool:
    return bool(getattr(ctx.state, "active_only", False))


def _graph_branches(ctx: _Ctx) -> list:
    """Every agent's branch in the stable roster order (`_live_tree(full=True)`); the spotlight (`f`) keeps the
    working, quiet and stuck ones, in the same order. Once per frame."""
    found = ctx.memo.get("graph_branches")
    if found is None:
        found = _live_tree(ctx, full=True)[0]
        if _active_only(ctx):
            found = [br for br in found if br.state != "idle"]
        ctx.memo["graph_branches"] = found
    return found


def _graph_items(ctx: _Ctx) -> list:
    """The Graph tab's selectable items in its zoom level; the same at every width, so a frame's layout gives them."""
    if _graph_mode(ctx) == "topology":
        return _topology_items(ctx)
    items = ctx.memo.get("graph_items")
    return items if items is not None else _graph_layout(ctx, 80)[2]


def _graph_layout(ctx: _Ctx, width: int):
    """(rows, marks, items, offsets) of the Graph tab at `width`: every row, the row of each selectable item, the
    items (("agent", agent) or ("task", node)) and the column where each row's highlight starts. The order is
    stable while agents start and stop: the hub (when there is one), every agent in the Agents tab's roster
    order, then every step in wave order. The `dag` zoom has the steps only; the spotlight (`f`) keeps the active
    agents and the open or troubled steps. Built once per frame and width."""
    key = ("graph_layout", width)
    if key in ctx.memo:
        return ctx.memo[key]
    rows, marks, items, offsets = [], [], [], []

    def add(segs, item=None, offset=0):
        rows.append(segs)
        offsets.append(offset)
        if item is not None:
            marks.append(len(rows) - 1)
            items.append(item)

    spot = _active_only(ctx)
    if _graph_mode(ctx) != "dag":
        branches = _graph_branches(ctx)
        running = sum(1 for br in branches if br.state == "working")
        head = _section("Live agents · " + ("active only" if spot else "delegation tree"), width)
        # agents, not sessions: the header's "N running" counts busy sessions, the hub's among them
        note = f"  {running} agent{'s' if running != 1 else ''} working" if running else "  all idle"
        add(head + [(note, WORK if running else FAINT)] if _width(head) + len(note) <= width else head)
        card = width >= 64
        empty = "no working, quiet or stuck agent · f shows all" if spot else "no agents seen yet"
        for segs, agent, offset in _tree_lines(ctx, width, branches, card=card, kid_rows=True, labels=True,
                                               hub=_has_hub(ctx), empty=empty):
            add(segs, ("agent", agent) if agent is not None else None, offset)
        ladder = _ladder_rows(ctx, width)
        for segs in ([[]] + ladder if ladder else []) + [[]]:
            add(segs)
    add(_section("Task dependency DAG" + (" · open steps" if spot else ""), width))
    for segs, node in (_dag_rows(ctx, width, _spotlit) if spot else _dag_rows(ctx, width)):
        add(segs, ("task", node) if node is not None else None)
    ctx.memo[key] = (rows, marks, items, offsets)
    ctx.memo["graph_items"] = items
    return ctx.memo[key]


def _graph_title(ctx: _Ctx) -> str:
    mode = _graph_mode(ctx)
    return "7 Graph" + ("" if mode == "both" else f" · {mode}") + (" · active" if _active_only(ctx) else "")


def _graph_screen(c: Canvas, ctx: _Ctx) -> None:
    """The Graph tab in its zoom level (`z`): `both`, the live delegation tree (hub card, bus, branches, child sessions
    and seats, idle agents), the escalation ladder and the task DAG; `dag`, the DAG alone; `topology`, the 2D Braille
    map of the hub, its agents and a council's seats. `f` keeps only the active agents and open steps. j and k select
    an agent or a step, enter inspects it: the drawer splits the screen on a wide terminal and takes it on a narrow one."""
    top, h = 2, c.height - 3
    width = c.width
    inspect = ctx.state.inspect
    capacity = max(1, h - 2)
    if inspect and width < 100:
        items = _graph_items(ctx)
        c.last_line = max(0, len(items) - 1)
        c.page = max(1, h - 3)
        c.scroll = min(_int(ctx.state.scroll), c.last_line)
        _draw_inspect(c, ctx, 0, top, width, h, "graph")
        return
    lw = width if not inspect else max(56, (width * 11) // 20)
    g = ctx.graph
    where = f"{ctx.running} running" + (f" · {g.passed}/{len(g.flat)} passed" if g is not None else "")
    if _graph_mode(ctx) == "topology":
        items = _topology_items(ctx)
        count = len(items)
        selected = min(_int(ctx.state.scroll), max(0, count - 1))
        c.last_line, c.page, c.scroll = max(0, count - 1), capacity, selected
        c.box(0, top, lw, h, _graph_title(ctx), WORK, PANEL, right=where, edge=RULE,
              foot=f"{selected + 1}/{count} · z zoom" if count else "z zoom")
        c.region(1, top + 1, lw - 2, h - 2)
        _draw_topology(c, ctx, 2, top + 1, lw - 4, h - 2, selected)
        c.region(0, 0, c.width, c.height)
    else:
        rows, marks, items, offsets = _graph_layout(ctx, lw - 6)
        count = len(items)
        selected = min(_int(ctx.state.scroll), max(0, count - 1))
        sel_row = marks[selected] if items else None
        first = _list_window(len(rows), sel_row or 0, capacity)
        c.last_line = max(0, count - 1)
        c.page = capacity
        c.scroll = selected
        c.box(0, top, lw, h, _graph_title(ctx), WORK, PANEL, right=where, edge=RULE,
              foot=f"{selected + 1}/{count}" if count else "")
        c.region(1, top + 1, lw - 2, h - 2)
        _draw_rows(c, 1, top + 1, lw - 2, rows[first: first + capacity],
                   (sel_row - first) if sel_row is not None else None, offsets=offsets[first: first + capacity])
        c.region(0, 0, c.width, c.height)
    if inspect:
        _draw_inspect(c, ctx, lw, top, width - lw, h, "graph")


# --- the 2D topology: the hub, Braille spokes to its agents and a council's semicircle of seats --------------

PACKET: Color = mix(WORK, INK, 0.5)  # a bright amber packet on a busy spoke
_EDGE_COLOUR = {"working": WORK, "stuck": FAIL, "quiet": WARN}
_STATE_GLYPH = {"working": "●", "stuck": "◌", "quiet": "◌", "idle": "○"}
SEAT_MARKS = 20  # at most this many seats get a marker each; more are grouped by provider


def _topology_items(ctx: _Ctx) -> list:
    """The topology's selectable items: the hub (when there is one), then every shown agent in the stable roster
    order (the spotlight keeps the active ones)."""
    items = ctx.memo.get("topology_items")
    if items is None:
        items = ([("agent", ctx.hub)] if _has_hub(ctx) else []) + [("agent", br.agent) for br in _graph_branches(ctx)]
        ctx.memo["topology_items"] = items
    return items


def _council_branch(branches: list):
    """The branch whose seats are drawn as a semicircle: a council first, else the team with the most child
    sessions; None without one of at least two seats."""
    teams = [br for br in branches if len(br.seats) >= 2]
    if not teams:
        return None
    return max(teams, key=lambda br: (group_of(br.agent.name) == "council"
                                      or any(group_of(s.agent) == "council" for s in br.seats), len(br.seats)))


def _seat_plan(seats: list, cx: int, cy: int, rx: int, ry: int, box) -> list:
    """[(column, row, text, colour, bold)] for the seats of a semicircle centred on cell (cx, cy): one marker a seat
    (its provider's glyph: amber and bold while busy, faint when idle) on one row of seats, or two for more than
    nine, from the left foot over the top to the right one. More than SEAT_MARKS seats, or markers that would
    touch, are grouped: one `✳×12` marker a provider. `box` is (x0, y0, x1, y1), the cells it may use."""
    x0, y0, x1, y1 = box
    order = sorted(seats, key=lambda s: (_GLYPH_ORDER.index(provider_glyph(s.model)[0]), not s.busy))

    def place(entries, rings):
        out, used = [], set()
        start = 0
        for factor, count in rings:
            for k in range(count):
                text, colour, bold = entries[start + k]
                angle = math.radians(180 - 180 * (k + 0.5) / count)
                col = round(cx + rx * factor * math.cos(angle) - (len(text) - 1) / 2)
                row = round(cy - ry * factor * math.sin(angle))
                cells = {(col + i, row) for i in range(-1, len(text) + 1)}
                if col < x0 or col + len(text) > x1 or not y0 <= row < y1 or any((x, row) in used for x in
                                                                                  range(col, col + len(text))):
                    return None
                used |= cells
                out.append((col, row, text, colour, bold))
            start += count
        return out

    if len(order) <= SEAT_MARKS:
        entries = []
        for s in order:
            glyph, colour = provider_glyph(s.model)
            entries.append((glyph, WORK if s.busy else (FAINT if colour is FAINT else mix(colour, PANEL, 0.45)),
                            s.busy))
        rings = [(1.0, len(entries))] if len(entries) <= 9 else [(1.0, (len(entries) + 1) // 2 + 1),
                                                                (0.62, len(entries) - (len(entries) + 1) // 2 - 1)]
        found = place(entries, [r for r in rings if r[1] > 0])
        if found is not None:
            return found
    groups: dict = {}
    for s in order:
        groups.setdefault(provider_glyph(s.model)[0], []).append(s)
    entries = []
    for glyph in [g for g in _GLYPH_ORDER if g in groups]:
        busy = any(s.busy for s in groups[glyph])
        entries.append((f"{glyph}×{len(groups[glyph])}", WORK if busy else MUTED, busy))
    return place(entries, [(1.0, len(entries))]) or []


def _topology_label(ctx: _Ctx, br: _Br, room: int, cluster: bool) -> list:
    """`✳ impl-claude  ● shell limit.ts  r5 ↺ STALLED`: the provider glyph and the name always, then the richest
    work/check tag (or seat cluster) that fits whole beside at least a short activity, then the live activity in
    the room left, all within `room`."""
    a = br.agent
    idle = br.state == "idle"
    glyph, gcolour = provider_glyph(a.model)
    segs = [(glyph, gcolour, True), (" ", MUTED), (_short(a.name, max(1, room - 2)), MUTED if idle else INK, not idle)]
    used = _width(segs)
    if cluster:
        text, colour, variants = _seat_segs(br)
        act = (text, colour, br.state == "working")
    else:
        variants = []
        act = _live_activity(ctx, a, br.state)
    tags = []
    for options in ([variants] if variants else []) + [_loop_tag(ctx, a)]:
        least = 0 if idle else min(len(act[0]), 6) + 2
        spare = room - used - least - sum(2 + _width(t) for t in tags)
        fits = next((v for v in options if 2 + _width(v) <= spare), None)
        if fits is not None:
            tags.append(fits)
    left = room - used - sum(2 + _width(t) for t in tags) - 2
    if not (idle and tags) and left >= min(len(act[0]), 6):
        segs += [("  ", MUTED), (_short_prose(act[0], left), act[1], act[2])]
    for tag in tags:
        segs += [("  ", MUTED)] + tag
    return segs


def _draw_topology(c: Canvas, ctx: _Ctx, x0: int, y0: int, w: int, h: int, selected: int) -> None:
    """The topology in the cells (x0, y0, w, h): the hub on the left of the middle row, a Braille spoke curving to
    each shown agent on an arc to its right (a packet runs along a working agent's spoke), each agent's label right
    of its node so no spoke crosses it, and, when a team has seats, a semicircle of seats round it on the right
    (`_seat_plan`). More agents than rows scroll with the selection; `--ascii` draws the same shapes in ASCII."""
    if w < 8 or h < 1:
        return
    items = _topology_items(ctx)
    branches = _graph_branches(ctx)
    has_hub = _has_hub(ctx)
    lead = 1 if has_hub else 0
    sel_branch = selected - lead if selected >= lead else -1
    council = _council_branch(branches)
    aw = 0
    if council is not None and w >= 64 and h >= 6:
        aw = max(20, min(40, w // 3))
    # the hub, its node and its status line
    hub = ctx.hub
    glyph, gcolour = provider_glyph(hub.model)
    hub_name = _short(hub.name if has_hub else "no hub session", max(4, min(18, w // 4)))
    hub_segs = ([(glyph, gcolour, True), (" ", MUTED), (hub_name, WORK, True)] if has_hub
                else [("◌ ", FAINT), (hub_name, FAINT)])
    hub_w = _width(hub_segs)
    hy = y0 + (h - 1) // 2
    hx = x0 + hub_w + 1  # the hub's node cell
    status = (f"● {ctx.running} running" if ctx.running else "○ idle") if has_hub else ""
    # the agents' rows: a window round the selection when there are more agents than rows
    first = _list_window(len(branches), max(0, sel_branch), h)
    shown = branches[first: first + h]
    gap = 2 if 2 * len(shown) - 1 <= h else 1
    total = (len(shown) - 1) * gap + 1 if shown else 0
    start = y0 + (h - total) // 2
    ys = [start + i * gap for i in range(len(shown))]
    right = x0 + w - aw - (1 if aw else 0)  # the labels end before the semicircle's cells
    span = right - hx  # the labels take about three fifths of the room right of the hub, the spokes the rest
    room = max(10, min(56, span - 10 if span < 45 else max(26, span * 3 // 5)))
    ax_max = max(hx + 4, right - room - 2)
    room = max(4, right - ax_max - 2)
    reach = max((abs(y - hy) for y in ys), default=0) or 1
    bend = max(0, min(6, (ax_max - hx) // 3))
    axs = [ax_max - round(bend * ((y - hy) / reach) ** 2) for y in ys]
    grid = BrailleGrid(w, h)

    def pixel(col, row, dx=1):
        return 2 * (col - x0) + dx, 4 * (row - y0) + 2

    hpx, hpy = pixel(hx, hy, 2)
    # idle spokes first in the rule tone, then the busy ones over them, then the packets: where spokes share a cell
    # (next to the hub) a busy path keeps its amber and a packet is never painted over
    packets = []
    order = sorted(range(len(shown)), key=lambda i: shown[i].state != "idle")
    for i in order:
        br, y, ax = shown[i], ys[i], axs[i]
        apx, apy = pixel(ax, y, -1)
        colour = _EDGE_COLOUR.get(br.state, RULE)
        points = grid.curve(hpx, hpy, hpx + (apx - hpx) * 0.3, apy, apx, apy, colour)
        if br.state == "working" and len(points) > 2:
            at = int(((ctx.now * 0.5 + (first + i) * 0.29) % 1.0) * (len(points) - 1))
            packets.append(points[at])
    for px, py in packets:
        grid.dot(px, py, PACKET)
        grid.dot(px + 1, py, PACKET)
    seats_at, centre = [], None
    if aw and council is not None:
        ax0 = x0 + w - aw
        ry = max(2, min(h - 3, (aw - 4) // 4, 7))
        rx = min(2 * ry, aw // 2 - 2)
        cy_row = ys[shown.index(council)] if council in shown else hy
        ccy = min(max(cy_row, y0 + ry + 1), y0 + h - 2)
        ccx = ax0 + aw // 2
        centre = (ccx, ccy)
        busy = any(s.busy for s in council.seats)
        cpx, cpy = pixel(ccx, ccy)
        grid.arc(cpx, cpy, 2 * rx, 4 * ry, 0, 180, mix(RULE, WORK, 0.35) if busy else RULE)
        grid.arc(cpx, cpy, 2 * rx * 0.38, 4 * ry * 0.38, 0, 180, RULE)
        if council in shown:  # the council's row runs into the semicircle's left foot
            i = shown.index(council)
            lpx, lpy = pixel(axs[i] + 2 + _width(_topology_label(ctx, council, room, False)) + 1, ys[i])
            fx, fy = pixel(ax0 - 1, ys[i])
            foot = pixel(ccx - rx, ccy)
            if lpx < fx:
                grid.line(lpx, lpy, fx, fy, RULE)
                grid.line(fx, fy, fx, foot[1], RULE)
                grid.line(fx, foot[1], foot[0], foot[1], RULE)
        seats_at = _seat_plan(council.seats, ccx, ccy, rx, ry, (ax0, y0, x0 + w, ccy))
    grid.flush(c, x0, y0)
    # text over the dots: the hub, the seats, the agents
    hub_bg = SELECT if selected == 0 and has_hub else None
    _draw_segments(c, x0, hy, _clip_segments(hub_segs, hx - x0), hub_bg)
    if hub_bg is not None and hx + 1 < x0 + w:
        c.put(hx + 1, hy, "◂", WORK, None, True)
    c.put(hx, hy, "◉" if has_hub else "◌", WORK if ctx.running else FAINT, hub_bg, True)
    if status and hy + 1 < y0 + h and len(status) <= hx - x0:
        c.put(x0, hy + 1, status, WORK if ctx.running else FAINT, None, bool(ctx.running))
    for col, row, text, colour, bold in seats_at:
        c.put(col, row, text, colour, None, bold)
    if centre is not None:
        busy = sum(1 for s in council.seats if s.busy)
        caption = f"◆ {busy}/{len(council.seats)}"
        c.put(centre[0] - len(caption) // 2, centre[1], caption, WORK if busy else MUTED, None, True)
        name = _short(council.agent.name, aw - 2)
        if centre[1] + 1 < y0 + h:
            c.put(centre[0] - len(name) // 2, centre[1] + 1, name, INK, None, True)
    for i, (br, y, ax) in enumerate(zip(shown, ys, axs)):
        picked = first + i == sel_branch
        bg = SELECT if picked else None
        glyph = _STATE_GLYPH.get(br.state, "○")
        c.put(ax, y, glyph, _EDGE_COLOUR.get(br.state, FAINT), bg, br.state != "idle")
        if picked:  # the selection, visible without colour too
            c.put(ax - 1, y, "▸", WORK, None, True)
        label = _topology_label(ctx, br, room, council is br and not aw)
        if picked:
            c.fill(ax + 1, y, room + 1, 1, SELECT, content=True)
        _draw_segments(c, ax + 2, y, _clip_segments(label, room), bg)
    if not shown:
        note = "no working, quiet or stuck agent · f shows all" if _active_only(ctx) else "no agents seen yet"
        col = min(x0 + w - 1, hx + 4)
        c.put(col, hy, _short(note, max(1, x0 + w - col)), FAINT)
    hidden = len(branches) - len(shown)
    if hidden:
        more = f"{first} above · {hidden - first} below" if first else f"+{hidden} more · j/k"
        c.put(x0, y0 + h - 1, _short(more, max(1, hx - x0 - 1)), FAINT)


# --- the overview cards ----------------------------------------------------------------------


def _card_tasks(c: Canvas, ctx: _Ctx, x: int, y: int, w: int, h: int, mark=None) -> None:
    g = ctx.graph
    warnings, problems = _issue_count(ctx)
    right = ""
    if g is not None:
        right = f"{g.passed}/{len(g.flat)} passed" + (f"  ▲ {problems} problem{'s' if problems != 1 else ''}"
                                                       if problems else "  ✓ checks pass")
    inner, capacity = w - 4, h - 2
    items = _task_items(ctx)
    focus_i = next((i for i, n in enumerate(items) if n is mark), None)
    if focus_i is None:
        focus_i = next((i for i, n in enumerate(items) if n.stalled or n.status in ("running", "returned", "failed",
                                                                                     "blocked")), None)
    if focus_i is None:
        focus_i = next((i for i, n in enumerate(items) if n.status != "passed"), max(0, len(items) - 1))
    top = 0
    if len(items) > capacity:
        top = max(0, min(len(items) - capacity, focus_i - capacity // 3))
    foot = f"{top + 1}–{min(len(items), top + capacity)} of {len(items)}" if len(items) > capacity else ""
    c.box(x, y, w, h, "Tasks", WORK, PANEL, right=right, edge=RULE, foot=foot)
    c.region(x + 1, y + 1, w - 2, h - 2)
    if g is None:
        _empty_state(c, x + 2, y + 1, inner, "No active task graph",
                     "The roster and live sessions stay visible. A dependency graph appears once an orchestrator writes one.")
    elif not items:
        _empty_state(c, x + 2, y + 1, inner, "This graph has no nodes yet")
    else:
        cols = _task_cols(g, inner - 2)
        shown = items[top: top + capacity]
        rows = [_task_row(ctx, n, cols, inner - 2) for n in shown]
        selected = shown.index(mark) if mark is not None and mark in shown else None
        _draw_rows(c, x + 1, y + 1, w - 2, rows, selected, tints=[_row_bg(n, ctx.now) for n in shown])
    c.region(0, 0, c.width, c.height)


def _card_stream(c: Canvas, ctx: _Ctx, x: int, y: int, w: int, h: int) -> None:
    items = _stream_items(ctx)
    c.box(x, y, w, h, "Live Stream", WORK, PANEL, right=f"{len(items)} items · 4 opens" if items else "", edge=RULE)
    c.region(x + 1, y + 1, w - 2, h - 2)
    if not items:
        _empty_state(c, x + 2, y + 1, w - 4, "No actions or graph events yet")
    else:
        _draw_rows(c, x + 1, y + 1, w - 2, [_stream_row(item, w - 6, card=True) for item in items[: h - 2]])
    c.region(0, 0, c.width, c.height)


def _empty_state(c: Canvas, x: int, y: int, w: int, title: str, body: str = "") -> None:
    c.put(x, y, _short(title, w), MUTED, PANEL, True)
    if body:
        for n, line in enumerate(textwrap.wrap(body, max(10, w))[:4]):
            c.put(x, y + 1 + n, line, FAINT, PANEL)


def _overview(c: Canvas, ctx: _Ctx) -> None:
    """The Overview tab. On a terminal of at least 72 x 22 it has two bands: the Live Graph across the top (the
    hub card, the agents it runs with their live tool calls, child sessions and work/check loops, the idle
    tray and the task flow strip), then Tasks and the Live Stream side by side with a one-column gutter.
    Smaller, a compact Live Graph sits above the Tasks card. With the drawer open, the tasks and the stream sit
    beside it on a wide terminal, and it takes a narrow one."""
    width, top, bottom = c.width, 2, c.height - 1
    body = bottom - top
    inspect = ctx.state.inspect
    kind, item = _inspect_target(ctx, "all") if inspect else (None, None)
    mark = item if kind == "task" else None
    g = ctx.graph
    tasks_need = (len(g.flat) + 2) if g is not None and g.flat else 6
    if inspect:
        if width >= 100 and body >= 12:
            left = (width * 11) // 20
            stream_min = 6 if body >= 22 else (5 if body >= 16 else 0)
            tasks_h = max(5, min(tasks_need, body - stream_min)) if stream_min else body
            _card_tasks(c, ctx, 0, top, left, tasks_h, mark)
            if body - tasks_h >= 3:
                _card_stream(c, ctx, 0, top + tasks_h, left, body - tasks_h)
            _draw_inspect(c, ctx, left, top, width - left, body, "all")
        else:
            _draw_inspect(c, ctx, 0, top, width, body, "all")
        return
    if width >= 72 and c.height >= 22:
        max_band = max(6, min(14, body - 8))
        rows = _hero_rows(ctx, width - 4, max_band - 2, True)
        band = max(6, len(rows) + 2)
        _card_live_graph(c, ctx, 0, top, width, band, rows)
        left = (width * 11) // 20
        rest = body - band
        _card_tasks(c, ctx, 0, top + band, left, rest, mark)
        _card_stream(c, ctx, left + 1, top + band, width - left - 1, rest)
        return
    band = 0
    if body >= 10:
        max_band = max(4, min(12, (body * 2) // 5))
        rows = _hero_rows(ctx, width - 4, max_band - 2, False)
        band = len(rows) + 2
        _card_live_graph(c, ctx, 0, top, width, band, rows)
    rest = body - band
    stream_min = 5 if rest >= 14 else 0
    tasks_h = max(3, min(tasks_need, rest - stream_min)) if stream_min else rest
    _card_tasks(c, ctx, 0, top + band, width, tasks_h, mark)
    if rest - tasks_h >= 3:
        _card_stream(c, ctx, 0, top + band + tasks_h, width, rest - tasks_h)


# --- the focused tabs -------------------------------------------------------------------------

_FOCUS_ACCENT = {"agents": WORK, "tasks": WORK, "loops": WARN, "events": WORK, "issues": FAIL, "usage": WORK,
                 "graph": WORK}
_FOCUS_BLURB = {
    "agents": "every agent: provider, model, effort, state and spend; enter inspects one",
    "tasks": "every step: its wave, status, agent, attempts and goal; enter inspects one",
    "loops": "every step in the loop: tries, tiers and the latest evidence; enter inspects one",
    "events": "the live stream: tool actions and graph events, newest first",
    "issues": "every data warning and every graph problem",
    "usage": "harvest, hosts, 14-day spend, cache and sessions, spend by agent, triggers",
    "graph": "the live graph: hub, agents and their child sessions, the escalation ladder and the task DAG; "
             "enter inspects the selected agent or step, f spotlights the active ones, z zooms, s asks the side chat",
}


def _list_screen(c: Canvas, ctx: _Ctx, focus: str) -> None:
    """A list tab: a header row, then one row per item with the selection bar; the inspect drawer splits
    the screen on a wide terminal and takes it on a narrow one."""
    top, h = 2, c.height - 3
    inspect = ctx.state.inspect
    width = c.width
    if inspect and width < 100:
        items = {"agents": _roster_list(ctx), "tasks": _task_items(ctx), "loops": _loop_items(ctx)}[focus]
        c.last_line = max(0, len(items) - 1)
        c.page = max(1, h - 3)
        c.scroll = min(_int(ctx.state.scroll), c.last_line)
        _draw_inspect(c, ctx, 0, top, width, h, focus)
        return
    lw = width if not inspect else max(44, (width * 9) // 20)
    inner = lw - 4
    jump = _jump_target(ctx) if focus == "tasks" else None
    header, rows, items, where = [], [], [], ""
    note, caption = "", []  # the title's note and the timeline's critical-path caption
    if focus == "agents":
        items = _roster_list(ctx)
        cols = _agent_cols(items, inner - 2, wide=True)
        rows = [_agent_row(ctx, a, cols) for a in items]
        head = [("  ", FAINT), (_fit("agent", cols["name"]), FAINT)]
        if cols["group"]:
            head += [("  ", FAINT), (_fit("group", cols["group"]), FAINT)]
        if cols["model"]:
            head += [("  ", FAINT), (_fit("model", cols["model"]), FAINT)]
        head += [("  ", FAINT), (_fit("state", cols["state"]), FAINT)]
        if cols["cost"]:
            head += [("  ", FAINT), ("spend".rjust(cols["cost"]), FAINT)]
        if cols["tokens"]:
            head += [("  ", FAINT), (_fit("tokens", cols["tokens"]), FAINT)]
        header = head
        busy = sum(1 for a in items if a.busy)
        where = f"{len(items)} agents  {busy} busy"
    elif focus == "tasks":
        items = _task_items(ctx)
        timeline = None
        if getattr(ctx.state, "tasks_timeline", False) and ctx.graph is not None and items:
            timeline = _timeline(ctx, inner - 2) if width >= TIMELINE_FROM else None
            note = "timeline" if timeline is not None else (
                "List (timeline >=100 cols)" if width < TIMELINE_FROM else "List (timeline: no room)")
        if timeline is not None:
            header, rows, caption = timeline
        elif ctx.graph is not None and items:
            cols = _task_cols(ctx.graph, inner - 2)
            rows = [_task_row(ctx, n, cols, inner - 2, jump) for n in items]
            head = ([("wave ", FAINT)] if cols["wave"] else []) + [("   ", FAINT), (_fit("step", cols["id"]), FAINT),
                                                                    ("  ", FAINT), (_fit("status", cols["status"]), FAINT)]
            if cols["agent"]:
                head += [("  ", FAINT), (_fit("agent", cols["agent"]), FAINT)]
            if cols["tries"]:
                head += [("  ", FAINT), ("try", FAINT)]
            head += [("  ", FAINT), ("goal", FAINT)]
            header = head
        g = ctx.graph
        where = f"{g.passed}/{len(g.flat)} passed" if g is not None else ""
        if _int(getattr(ctx.state, "jump", 0)):
            if jump is None:
                where = "no blocked, failed, stalled, quiet or stuck step"
            else:
                where = f"trouble {ctx.trouble.index(jump) + 1}/{len(ctx.trouble)} · {jump.id} · ! next"
    else:
        items = _loop_items(ctx)
        if items:
            id_w = max(4, min(12, max(len(n.id) for n in items)))
            rows = [_loop_row(ctx, n, id_w, inner - 2) for n in items]
            header = [("   ", FAINT), (_fit("step", id_w), FAINT), ("  ", FAINT), (_fit("status", 10), FAINT),
                      ("  ", FAINT), ("try", FAINT), ("  ", FAINT)]
            rest = inner - 2 - _width(header)
            header.append(("tiers and evidence" if rest >= 18 else ("evidence" if rest >= 8 else ""), FAINT))
        g = ctx.graph
        where = f"{len(g.loops)} in the loop" if g is not None else ""
    capacity = max(1, h - 3 - (1 if caption and h >= 6 else 0))
    count = len(items)
    selected = min(_int(ctx.state.scroll), max(0, count - 1))
    if jump is not None and jump in items:
        selected = items.index(jump)
    first = _list_window(count, selected, capacity)
    c.last_line = max(0, count - 1)
    c.page = capacity
    c.scroll = selected
    foot = f"{selected + 1}/{count}" if count else ""
    title = f"{PANELS.index(focus)} {TAB_TITLE[focus]}"
    if note:  # the note is shown whole, shortened to its first word, or left out
        title = next((t for t in (f"{title} · {note}", f"{title} · {note.split()[0]}", title) if len(t) + 8 <= lw), title)
    c.box(0, top, lw, h, title, _FOCUS_ACCENT[focus], PANEL, right=where, edge=RULE, foot=foot)
    c.region(1, top + 1, lw - 2, h - 2)
    if header:
        _draw_segments(c, 3, top + 1, _clip_segments(header, inner - 2), PANEL)
    if caption and h >= 6:
        _draw_segments(c, 3, top + h - 2, _clip_segments(caption, inner - 2), PANEL)
    if not rows:
        empty = {"agents": ("No roster available", "No configured agents, running sessions or graph-named agents. "
                            "No root session selected."),
                 "tasks": ("No active task graph", "A dependency graph appears once an orchestrator writes one."),
                 "loops": ("No active task graph, so no loops", "Loops appear once a graph's steps start to run.")}[focus]
        _empty_state(c, 2, top + 2, inner, *empty)
    else:
        tints = [_row_bg(n, ctx.now) for n in items[first: first + capacity]] if focus != "agents" else None
        _draw_rows(c, 1, top + 2, lw - 2, rows[first: first + capacity], selected - first, tints=tints)
    c.region(0, 0, c.width, c.height)
    if inspect:
        _draw_inspect(c, ctx, lw, top, width - lw, h, focus)


def _scroll_screen(c: Canvas, ctx: _Ctx, rows: list, title: str, accent: Color, empty: str) -> None:
    """A line-scrolled tab (Stream, Issues, Usage, help): the rows from the scroll position."""
    top, h = 2, c.height - 3
    capacity = max(1, h - 2)
    last = max(0, len(rows) - capacity)
    scroll = min(max(0, _int(ctx.state.scroll)), last)
    c.last_line, c.page, c.scroll = last, capacity, scroll
    if rows:
        where = f"lines {scroll + 1}–{min(len(rows), scroll + capacity)} of {len(rows)}"
    else:
        where = empty
    c.box(0, top, c.width, h, title, accent, PANEL, right=where, edge=RULE)
    c.region(2, top + 1, c.width - 4, h - 2)
    for i, segs in enumerate(rows[scroll: scroll + capacity]):
        _draw_segments(c, 2, top + 1 + i, _clip_segments(segs, c.width - 4), PANEL)
    c.region(0, 0, c.width, c.height)


def _issue_rows(ctx: _Ctx, width: int):
    g = ctx.graph
    rows = [[("Data warnings", WARN, True), (f"  {len(ctx.warnings)}", INK, True)]]
    if not ctx.warnings:
        rows.append([("  none", MUTED)])
    for i, text in enumerate(ctx.warnings, 1):
        rows += _label_rows(f"{i}.", text, WARN, width)
    rows.append([])
    problems = g.problems if g is not None else []
    rows.append([("Graph problems", FAIL, True), (f"  {len(problems)}", INK, True)])
    if not problems:
        rows.append([("  none" if g is not None else "  no task graph to check", MUTED)])
    for i, text in enumerate(problems, 1):
        rows += _label_rows(f"{i}.", text, FAIL, width)
    if g is not None:
        open_items = [o for o, state in g.objectives if state != "delivered"]
        rows.append([])
        rows.append([("Objectives", WORK, True), (f"  {g.coverage[0]}/{g.coverage[1]} delivered", INK, True)])
        for o, state in g.objectives:
            colour = {"delivered": INK, "partial": WARN}.get(state, MUTED)
            rows += _label_rows(o.id or "—", f"{state} · {o.text}", colour, width)
        if not g.objectives:
            rows.append([("  none declared", MUTED)])
        elif not open_items:
            rows.append([("  every objective is delivered", MUTED)])
    return rows


def _stream_rows(ctx: _Ctx, width: int):
    items = _stream_items(ctx)
    if not items:
        return [[("No graph events or tool actions yet.", MUTED)]]
    return [_stream_row(item, width) for item in items]


# --- usage: harvest, hosts, 14-day charts, spend by agent and triggers -------------------------

_TRIGGERS = (("tool_errors", "tool_errors", 3), ("cache_compaction", "cache", 5),
             ("cost_outliers", "cost", 3), ("delegation", "delegation", 3))
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def _day_label(day) -> str:
    match = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", _s(day))
    if not match or not 1 <= int(match.group(2)) <= 12:
        return ""
    return f"{_MONTHS[int(match.group(2)) - 1]} {match.group(3)}"


def _meter(count, threshold, width: int = 16):
    if count is None or not threshold:
        return [("░" * width, FAINT)]
    filled = round(width * min(count, threshold) / threshold)
    colour = FAIL if count >= threshold else (WARN if count else MUTED)
    return [("█" * filled, colour), ("░" * (width - filled), FAINT)]


def _chart_cells(values: list, peak: float, span: int, height: int, colour: Color, ascii: bool = False) -> list:
    """The plot of a 14-day chart as rows of (character, colour), `span` cells wide and `height` high, drawn in
    Braille: 2 samples a cell across and 4 levels a cell up. Each day owns an equal run of pixel columns and its
    curve is a straight line from its centre to half-way to each present neighbour, so the area is smooth; a zero day
    is one faint baseline dot row, any value above zero at least one lit dot, and a missing day a real gap (`—` along
    the bottom row of its cells), never a zero."""
    grid = BrailleGrid(span, height)
    n = len(values)
    per = grid.width / n
    for x in range(grid.width):
        i = min(n - 1, int(x / per))
        v = values[i]
        if v is None:
            continue
        centre = (i + 0.5) * per
        j = i - 1 if x + 0.5 < centre else i + 1
        value = v
        if 0 <= j < n and values[j] is not None:
            value = v + (values[j] - v) * min(0.5, abs(x + 0.5 - centre) / per)
        if peak <= 0 or value <= 0:
            if v <= 0:
                grid.dot(x, grid.height - 1, FAINT)
            continue
        lit = max(1, round(value / peak * grid.height))
        for py in range(grid.height - lit, grid.height):
            grid.dot(x, py, colour)
    cells = grid.cells(ascii)
    for i, v in enumerate(values):
        if v is not None:
            continue
        for x in range(span):
            if i * per <= 2 * x + 1 < (i + 1) * per:  # the cell's centre is inside the missing day
                cells[-1][x] = ("-" if ascii else GAP, FAINT)
    return cells


def _cell_segments(row) -> list:
    """(character, colour) cells joined into segments, one per run of a colour."""
    segs = []
    for ch, colour in row:
        if segs and segs[-1][1] == colour:
            segs[-1] = (segs[-1][0] + ch, colour)
        else:
            segs.append((ch, colour))
    return segs


def _chart(title: str, values: list, days: list, width: int, height: int, fmt, colour: Color, summary: str = "",
           ascii: bool = False):
    """A scaled 14-day chart in Braille (`_chart_cells`) across `width`: a real gap (—) for a missing day, the peak
    and the floor on the right, and the date range below. The summary beside the title is shown whole or left out
    (the totals row above says it too). `ascii` draws the same shapes in ASCII."""
    title = _short(title, max(4, width))
    fits = summary and len(title) + 2 + len(summary) <= width
    rows = [[(title, INK, True)] + ([("  ", MUTED), (summary, MUTED)] if fits else [])]
    present = [v for v in values if v is not None]
    if not values or not present:
        rows.append([(GAP, FAINT), ("  no data", FAINT)])
        return rows
    peak = max(present)
    low = 0.0
    labels = [fmt(peak), fmt(low)]
    scale_w = max(len(t) for t in labels) + 1
    n = len(values)
    span = max(n, width - scale_w - 1)
    plot_w = span
    height = max(1, height)
    plot = _chart_cells([None if v is None else max(0.0, v) for v in values], peak, span, height, colour, ascii)
    for r in range(height):
        segs = _cell_segments(plot[r])
        segs.append((" ", MUTED))
        if r == 0:
            segs.append((labels[0].rjust(scale_w), MUTED))
        elif r == height - 1:
            segs.append((labels[1].rjust(scale_w), FAINT))
        rows.append(segs)
    first, last = (_day_label(days[0]), _day_label(days[-1])) if days else ("", "")
    first = first or f"{n}d ago"
    last = last or "today"
    middle = max(1, span - len(first) - len(last))
    rows.append([(first, FAINT), (" " * middle, MUTED), (last, FAINT)] if span >= len(first) + len(last) + 1
                else [(_short(f"{first} → {last}", span), FAINT)])
    return rows


def _side_by_side(left: list, right: list, lw: int, gap: int = 3, rw: int | None = None) -> list:
    """Two columns of rows: the left padded to `lw`, each wrapped at spaces to its own width first (`rw`
    defaults to `lw`), so neither column is ever cut or runs into the other."""
    left = _wrap_rows(left, lw)
    right = _wrap_rows(right, rw if rw is not None else lw)
    out = []
    for i in range(max(len(left), len(right))):
        a = left[i] if i < len(left) else []
        b = right[i] if i < len(right) else []
        out.append(_pad(a, lw) + [(" " * gap, MUTED)] + b if b else a)
    return out


def _usage_parts(ctx: _Ctx, width: int, chart_h: int, col_w: int):
    harvest = _get(ctx.telemetry, "harvest")
    harvest = harvest if isinstance(harvest, dict) else {}

    def count(value):
        number = _number_or_none(value)
        return GAP if number is None else f"{int(number):,}"

    state = _harvest_state(ctx)
    beat = [("Harvest  ", FAINT)]
    if state is None:
        beat.append((GAP, MUTED))
    else:
        beat.append((state, {"alive": INK, "stale": WARN, "error": FAIL}[state], True))
        age = _number_or_none(harvest.get("age_seconds"))
        beat.append((f" · {_ago(age)} ago" if age is not None else f" · {GAP}", MUTED))
        source = harvest.get("source")
        beat.append((f" · {source}" if source in ("plugin", "cli") else f" · source {GAP}", MUTED))
        if state == "error" and _s(harvest.get("last_error")):
            beat.append((f" · {_flat(harvest.get('last_error'))}", FAIL))
    hosts = harvest.get("hosts") if isinstance(harvest.get("hosts"), dict) else {}
    oc, cl = _number_or_none(hosts.get("opencode")), _number_or_none(hosts.get("claude"))
    host_row = [("Hosts    ", FAINT), ("OpenCode ", MUTED), (count(oc), INK, True)]
    if oc is not None and cl is not None and oc + cl > 0:
        bar_w = max(6, min(30, width // 4))
        oc_w = round(bar_w * oc / (oc + cl))
        host_row += [(" ", MUTED), ("━" * oc_w, WORK), ("━" * (bar_w - oc_w), WARN),
                     (f" {min(99, round(100 * oc / (oc + cl))) if cl else 100}%", MUTED)]
    host_row += [(" · ", FAINT), ("Claude ", MUTED), (count(cl), INK, True)]
    daily = [d if isinstance(d, dict) else {} for d in _seq(harvest.get("daily"))][-14:]
    days = [d.get("day") for d in daily]
    spend = [_number_or_none(d.get("cost")) for d in daily]
    cache = [_number_or_none(d.get("cache_share")) for d in daily]
    sessions = [_number_or_none(d.get("sessions")) for d in daily]
    paid = [v for v in spend if v is not None]
    shares = [v for v in cache if v is not None]
    total = _number_or_none(harvest.get("total_14d"))
    if total is None and any(v is not None for v in sessions):
        total = sum(v for v in sessions if v is not None)
    today = _number_or_none(harvest.get("today"))
    totals = [("14 days  ", FAINT), (_money(sum(paid)) if paid else GAP, INK, True),
              (f" · {count(total)} sessions · {count(today)} today", MUTED),
              (f" · latest cache {round(shares[-1] * 100)}%" if shares else f" · cache {GAP}", MUTED)]
    span = ""
    if days and _day_label(days[0]) and _day_label(days[-1]):
        span = f"{_day_label(days[0])} → {_day_label(days[-1])}"
    charts = {
        "spend": _chart("14d Spend", spend, days, col_w, chart_h, lambda v: f"${v:,.0f}" if v >= 10 or v == 0 else f"${v:,.2f}",
                        WORK, span, ascii=ctx.ascii),
        "cache": _chart("14d Cache %", [None if v is None else v * 100 for v in cache], days, col_w, chart_h,
                        lambda v: f"{v:.0f}%", WARN, f"latest {round(shares[-1] * 100)}%" if shares else "",
                        ascii=ctx.ascii),
        "sessions": _chart("14d Sessions", sessions, days, col_w, chart_h, lambda v: f"{v:,.0f}", INK,
                           f"{count(total)} in 14d · {count(today)} today", ascii=ctx.ascii),
    }
    # spend by agent: the harvested 14-day stats, else the live sessions
    agents = harvest.get("agents") if isinstance(harvest.get("agents"), dict) else {}
    table, where = [], "harvested 14d"
    for name, stats in agents.items():
        if isinstance(stats, dict):
            table.append((_flat(name), _number_or_none(stats.get("total_cost")) or 0.0,
                          _number_or_none(stats.get("sessions")), _number_or_none(stats.get("avg_cache_share"))))
    if not table:
        where = "live sessions"
        grouped: dict = {}
        for s in ctx.sessions:
            name = s.agent or ("orchestrator" if s.root else "unknown")
            cost, n = grouped.get(name, (0.0, 0))
            grouped[name] = (cost + s.cost, n + 1)
        table = [(name, cost, float(n), None) for name, (cost, n) in grouped.items()]
    table.sort(key=lambda row: -row[1])
    by_agent = [[("By-Agent Spend", INK, True), ("  ", MUTED), (where, FAINT)]]
    if not table:
        by_agent.append([(GAP, FAINT), ("  no sessions", FAINT)])
    top = max([row[1] for row in table[:6]] + [0.0])
    name_w = min(16, max([5] + [len(row[0]) for row in table[:6]]))
    extras = 2 if width - name_w - 16 >= 44 else (1 if width - name_w - 16 >= 33 else 0)
    bar_w = max(4, min(40, width - name_w - 14 - (11 if extras >= 1 else 0) - (11 if extras >= 2 else 0) - 2))
    for name, cost, n, share in table[:6]:
        filled = round(bar_w * cost / top) if top > 0 else 0
        row = [(_fit(name, name_w), INK), ("  ", MUTED), ("━" * filled, WORK), ("─" * (bar_w - filled), RULE),
               ("  ", MUTED), (_money(cost).rjust(10), INK, True)]
        if extras >= 1:
            row += [("  ", MUTED), (_fit(f"{count(n)} sess", 9), MUTED)]
        if extras >= 2:
            row += [("  ", MUTED), (f"cache {round(share * 100)}%" if share is not None else f"cache {GAP}", FAINT)]
        by_agent.append(row)
    triggers = harvest.get("triggers") if isinstance(harvest.get("triggers"), dict) else {}
    trig_rows = [[("Self-Learning Triggers", INK, True)]]
    meter_w = max(8, min(24, col_w - 30))
    for key, name, default in _TRIGGERS:
        trig = triggers.get(key) if isinstance(triggers.get(key), dict) else None
        threshold = _number_or_none(trig.get("threshold")) if trig else None
        threshold = int(threshold) if threshold else default
        if trig is None:
            value = None
        elif key == "delegation":
            parts = [_number_or_none(trig.get(k)) for k in ("over_solo", "unverified_impl")]
            parts = [v for v in parts if v is not None]
            value = int(max(parts)) if parts else None
        else:
            number = _number_or_none(trig.get("count"))
            value = None if number is None else int(number)
        due = value is not None and value >= threshold
        trig_rows.append([(f"{name:<12}", MUTED)] + _meter(value, threshold, meter_w)
                         + [(f" {GAP if value is None else value}/{threshold}", INK if value else MUTED),
                            ("  due" if due else "", FAIL, True)])
    reasons = [_flat(r) for r in _seq(harvest.get("due_reasons")) if _flat(r)]
    if reasons:  # wrapped under its label, whole names only
        lines = textwrap.wrap(", ".join(reasons), max(8, col_w - 12), break_long_words=False, break_on_hyphens=False)
        for i, line in enumerate(lines):
            trig_rows.append([("due         " if i == 0 else " " * 12, FAINT), (line, FAIL, True)])
    else:
        trig_rows.append([("due         ", FAINT), ("nothing", MUTED)])
    burn = _burn(ctx)
    words = _burn_words(burn)
    burn_row = [("Burn (last 30m)  ", FAINT),
                (words, FAIL if words == "over cap" else (MUTED if words == GAP else WORK), words != GAP)]
    if burn is not None and burn["limit"] is not None:
        burn_row.append((f" · {_money(burn['spent'])} of {_money(burn['limit'])} limit", MUTED))
    return _wrap_rows([beat, host_row, totals, burn_row], width), charts, by_agent, trig_rows


def _usage_rows(ctx: _Ctx, width: int, capacity: int = 0):
    """The Usage tab. Two columns of charts on a wide terminal, one on a narrow one; the chart height grows
    with the room. Every value the envelope does not carry is a dash, never a zero."""
    two = width >= 96
    col_w = (width - 3) // 2 if two else width
    for chart_h in (6, 5, 4, 3):
        summary, charts, by_agent, trig = _usage_parts(ctx, width, chart_h, col_w)
        if two:
            rw = width - col_w - 3
            rows = summary + [[]] + _side_by_side(charts["spend"], charts["cache"], col_w, rw=rw)
            rows += [[]] + _side_by_side(charts["sessions"], trig, col_w, rw=rw) + [[]] + by_agent
        else:
            rows = summary + [[]] + charts["spend"] + [[]] + charts["cache"] + [[]] + charts["sessions"]
            rows += [[]] + by_agent + [[]] + _wrap_rows(trig, width)
        if not capacity or len(rows) <= capacity:
            break
    return rows


# --- help ------------------------------------------------------------------------------------


def _help_rows(width: int):
    rows = [[("Keys", WARN, True)], [(KEY_HELP, INK, True)], []]
    rows.append([("Tabs", WORK, True)])
    for name in PANELS:
        label = f"{PANELS.index(name)} {TAB_TITLE[name]:<9}"
        rows.append([(label, INK, True), ("the whole picture on one screen" if name == "all" else _FOCUS_BLURB[name],
                                         MUTED)])
    rows += [[("u usage     ", INK, True), ("the Usage tab, the same as 6", MUTED)],
             [("v graph     ", INK, True), ("the Graph tab, the same as 7", MUTED)],
             [("! blocker   ", INK, True), ("the Tasks tab at the first blocked, then failed or stalled, then quiet "
                                             "or stuck step; ! again goes to the next", MUTED)],
             [("enter       ", INK, True), ("inspect the selected agent or step: recent actions, evidence and the "
                                             "r(N-1)→r(N) diff of its output; esc or backspace closes it", MUTED)],
             [("tab         ", INK, True), ("the next tab; shift-tab the one before", MUTED)],
             [("f active    ", INK, True), ("Graph tab: only the working, quiet or stuck agents and the open or "
                                             "troubled steps; f again shows all", MUTED)],
             [("z zoom      ", INK, True), ("Graph tab: the tree and the DAG, the DAG alone, then the 2D topology "
                                             "(the hub, its agents and a council's seats in Braille)", MUTED)],
             [("s sidechat  ", INK, True), ("Graph tab: ask the side chat about the selected agent or step; the "
                                             "answer shows in the drawer", MUTED)],
             [("t timeline  ", INK, True), ("Tasks tab: the steps as parallel lanes on one time axis, the critical "
                                             "path in solid amber (100 columns or more; narrower keeps the list)", MUTED)],
             [("d split     ", INK, True), ("inspect drawer: an output's diff side by side, old beside new (a drawer "
                                             "60 columns wide or more); d again goes back to unified", MUTED)]]
    rows += [[], [("KPI strip", WORK, True)],
             [("task  status · steps N/M · obj N/M · elapsed · cost · ≈$/min burn · cap ~Nm · tokens in↑ out↓ · "
               "loop active|stalled|idle · blocked N · harvest alive|stale|err; — means not known", INK)],
             [("Top right: [Ask] or [Auto] and the preset, read only. A ! strip on the top border names the stalled, "
               "failed and NEEDS YOU steps; ! jumps to them. ≈ because recorded cost undercounts cache writes.", MUTED)],
             [("Badges on a step: STALLED (tries repeat without new evidence), QUIET or STUCK (its session went "
               "quiet or stopped mid-stream), blocks N (pending steps it holds up), lag Xm (ready, waiting since "
               "its last dependency finished), CONFIRMED or REFUTED (a gate's verdict).", MUTED)]]
    rows += [[], [("Step glyphs", WORK, True)], list(LEGEND_TASKS)]
    rows += [[], [("Agents", WORK, True)], list(LEGEND_ROSTER), list(LEGEND_PROVIDERS)]
    rows += [[], [("Moving", WORK, True)],
             [("j k or the arrows move the selection (or one line); space and b move a page; g and G go to the top "
               "and the end.", INK)],
             [], [("? closes this help. q quits.", MUTED)]]
    return _wrap_rows(rows, width)


# --- the entry point's dispatch ----------------------------------------------------------------


def _draw_focus(c: Canvas, ctx: _Ctx) -> None:
    focus = ctx.state.focus
    width = c.width - 4
    if focus == "graph":
        _graph_screen(c, ctx)
    elif focus in LIST_PANELS:
        _list_screen(c, ctx, focus)
    elif focus == "events":
        _scroll_screen(c, ctx, _stream_rows(ctx, width), "4 Stream", WORK, "no actions or events yet")
    elif focus == "issues":
        _scroll_screen(c, ctx, _wrap_rows(_issue_rows(ctx, width), width), "5 Issues", FAIL, "")
    else:
        rows = _usage_rows(ctx, width, capacity=max(1, c.height - 5))
        _scroll_screen(c, ctx, rows, "6 Usage", WORK, "")


def _draw_help(c: Canvas, ctx: _Ctx) -> None:
    _scroll_screen(c, ctx, _help_rows(c.width - 4), "Help", WARN, "")


# --- the entry points -------------------------------------------------------------------


MIN_SIZE = (40, 10)


def render(snapshot: Snapshot, width: int = 160, height: int = 50, source: str = "",
           hint: str = "", state=None, telemetry: dict | None = None, ascii: bool = False) -> Canvas:
    """One frame. The same snapshot, size, state, telemetry and time always give the same frame.
    `state` selects the Overview (the default) or one tab, a selection or scroll position, the inspect
    drawer, or help. `telemetry` is the optional envelope the CLI builds (data age, loop health, harvest
    heartbeat, hosts, the 14-day series, recent tool actions, the read-only Auto / Ask mode and preset, the
    spend figures and a read-only diff reader); anything it lacks is drawn as a dash or left out. `ascii` maps every glyph to ASCII, for a terminal without UTF-8."""
    width, height = max(1, int(width)), max(1, int(height))
    state = state if isinstance(state, ViewState) else ViewState()
    if state.focus not in PANELS:
        state = replace(state, focus="all")
    c = Canvas(width, height)
    c.ascii = bool(ascii)
    c.fill(0, 0, width, height, BG)
    if width < MIN_SIZE[0] or height < MIN_SIZE[1]:
        c.region(0, 0, width, height)
        note = [f"agentgraph needs at least {MIN_SIZE[0]} × {MIN_SIZE[1]} characters", f"this terminal is {width} × {height}"]
        for i, line in enumerate(note):
            c.put(max(0, (width - len(line)) // 2), height // 2 - 1 + i, _short(line, width), MUTED, BG)
        return c
    ctx = _context(snapshot, source, hint, state, telemetry, ascii)
    _draw_chrome(c, ctx)
    if state.help:
        _draw_help(c, ctx)
    elif state.focus != "all":
        _draw_focus(c, ctx)
    else:
        _overview(c, ctx)
    if not state.help and (state.focus == "all" or (state.focus == "tasks" and not state.jump)):
        _draw_alert(c, ctx)  # after `!` the Tasks title names the trouble step itself
    _footer_row(c, ctx, height - 1)
    return c

_HTML_PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>agentgraph</title>
<style>
html,body{margin:0;background:#0d0b0b;}
body{min-height:100vh;display:flex;align-items:flex-start;justify-content:center;box-sizing:border-box;padding:32px;}
.window{border-radius:12px;overflow:hidden;background:#131111;box-shadow:0 0 0 1px #443a35,0 30px 80px rgba(0,0,0,.55);}
.bar{height:30px;display:flex;align-items:center;gap:8px;padding:0 14px;background:#1d1918;color:#b0a39c;font:12px/1 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;}
.dot{width:11px;height:11px;border-radius:50%;display:inline-block;}
pre{margin:0;padding:14px 18px 18px;font:13px/1.32 ui-monospace,"SF Mono",Menlo,Consolas,monospace;white-space:pre;font-variant-ligatures:none;font-feature-settings:"liga" 0,"calt" 0;}
</style>
</head>
<body>
<div class="window">
<div class="bar"><span class="dot" style="background:#e05852"></span><span class="dot" style="background:#d49a4a"></span><span class="dot" style="background:#cdb27c"></span><span style="margin-left:10px">{TITLE}</span></div>
<pre>{BODY}</pre>
</div>
</body>
</html>
"""


def render_html(snapshot: Snapshot, width: int = 160, height: int = 50, source: str = "",
                state=None) -> str:
    """A standalone HTML page with the same frame, for screenshots and review."""
    canvas = render(snapshot, width, height, source=source, state=state)
    title = f"agentgraph · {width} × {height}"
    if isinstance(state, ViewState) and state.focus in FOCUS_TITLE:
        title += f" · {FOCUS_TITLE[state.focus]}"
    return _HTML_PAGE.replace("{TITLE}", html.escape(title)).replace("{BODY}", canvas.to_html())


# --- the compact live graph: plain text for the CLI, the web API and the side chat ---------------------------

COMPACT_AGENTS = 5  # agent rows of the compact graph before the rest become `+N more`


def _plain_row(segs, width: int, unicode: bool) -> str:
    """Segments as one line of plain text (no ANSI) of at most `width` columns: every character one cell
    (`_cell`), in ASCII unless `unicode`; a line that is still too long is cut with an ellipsis."""
    text = "".join(_cell(ch) for seg in segs for ch in _s(_seg(seg)[0])).rstrip()
    if len(text) > width:
        text = text[: max(0, width - 1)].rstrip() + "…"
    return text if unicode else "".join(_ascii(ch) for ch in text)


def compact_graph(snap: Snapshot, *, width: int = 80, unicode: bool = True, telemetry: dict | None = None) -> str:
    """The live graph as a short plain-text card (no ANSI, at most `width` columns, ASCII only when `unicode` is
    False): `<task> · <status> · steps X/Y · N running` (or `all idle`), the hub and the agents it runs (at most
    COMPACT_AGENTS rows, each with its provider glyph, short model, live activity and work/check tag, then `+N
    idle`), and the task flow strip `Flow  [✓ n1, n2] ──▶ [▶ n6 STALLED] ──▶ …`. Motion is left out, so the same
    data gives the same text. Used by `status --graph`, `check --graph`, GET /api/ascii and the side chat's brief."""
    width = max(20, _int(width, 80) or 80)
    ctx = _context(snap, "", "", ViewState(), telemetry, ascii=not unicode)
    ctx.memo["static"] = True
    g = ctx.graph
    rows = []
    chips = [(3, 1, [(f"{ctx.running} running" if ctx.running else "all idle", WORK if ctx.running else FAINT)])]
    if g is not None:
        chips += [(0, 0, [(_short_prose(_flat(g.task) or "unnamed", max(8, width - 24)), INK, True)]),
                  (1, 2, [(_flat(g.status) or "unknown", MUTED)]), (2, 1, [(f"steps {g.passed}/{len(g.flat)}", INK)])]
    else:
        chips.append((0, 0, [("no active graph", MUTED)]))
    rows.append(_pick(chips, width))
    rows.append(_hub_line(ctx, width) if _has_hub(ctx) else [("◌ no hub session", FAINT)])
    branches, idle, quiet = _live_tree(ctx)
    entries = []
    for br in ([] if quiet else branches):
        entries.append((br, 0))
        if not _clusters(br, True):
            entries += [(kid, 1) for kid in br.kids]
    shown = entries[:COMPACT_AGENTS]
    more = sum(1 for _, depth in entries[COMPACT_AGENTS:] if depth == 0) or len(entries) - len(shown)
    idle_n = len(idle) + (len(branches) if quiet else 0)
    tail = []
    if more:
        tail.append(f"+{more} more active")
    if idle_n:
        tail.append(f"+{idle_n} idle")
    for i, (br, depth) in enumerate(shown):
        last = i == len(shown) - 1 and not tail
        later_top = any(d == 0 for _, d in shown[i + 1:]) or bool(tail)
        if depth:
            trunk = [("│" if later_top else " ", RULE), ("  ", MUTED), ("╰─▸ " if last or not any(
                d == 1 for _, d in shown[i + 1: i + 2]) else "├─▸ ", RULE)]
        else:
            trunk = [("╰─▸ " if last else "├─▸ ", _EDGE_COLOUR.get(br.state, RULE))]
        room = width - _width(trunk)
        model = short_model(br.agent.model, br.agent.effort) if br.agent.model else ""
        with_model = bool(model) and room - len(model) - 2 >= 30
        label = _topology_label(ctx, br, room - (len(model) + 2 if with_model else 0), _clusters(br, True))
        if with_model:
            label = label[:3] + [("  ", MUTED), (model, MUTED)] + label[3:]
        rows.append(trunk + label)
    if tail:
        rows.append([("╰─ ", RULE), (" · ".join(tail), FAINT)])
    rows += _flow_lines(ctx, width, 2)
    return "\n".join(_plain_row(segs, width, unicode) for segs in rows)


def _item_details(ctx: _Ctx, kind: str, item) -> list:
    """Short plain lines about one agent or step of the live graph, for the side chat's question."""
    if kind == "task":
        n = item
        lines = [f"step {n.id} [{n.type or '-'}] by {n.agent or '-'}: {_state_text(n).lower()}, attempt {n.attempts}"]
        badges = [_flat(_seg(b)[0]) for b in _node_badges(ctx, n)]
        if badges:
            lines.append("marks: " + ", ".join(b for b in badges if b))
        lines.append("needs: " + (", ".join(n.deps) or "nothing"))
        for label, text in (("goal", n.goal), ("evidence", n.evidence), ("failure", n.failure),
                            ("verdict", n.verdict), ("tiers", " > ".join(n.tiers))):
            if text:
                lines.append(f"{label}: {_short_prose(_flat(text), 240)}")
        return lines
    a = item
    state = _agent_state(ctx, a)[0]
    lines = [f"agent {a.name} ({short_model(a.model, a.effort) or 'model not reported'}): {state}"
             + (" (the hub)" if a is ctx.hub else "")]
    act = _live_activity(ctx, a, state)[0]
    if act:
        lines.append(f"now: {_short_prose(_flat(act), 160)}")
    steps = _open_steps(ctx).get(a.name) or []
    if steps:
        lines.append("open steps: " + ", ".join(f"{n.id} {_state_text(n, short=True).lower()} r{n.attempts}"
                                                for n in steps[:8]))
    busy = sum(1 for s in a.sessions if s.busy)
    lines.append(f"sessions: {len(a.sessions)} ({busy} busy)")
    return lines


def selection_brief(snap: Snapshot, state=None, telemetry: dict | None = None, width: int = 80):
    """(target, question) for the Graph tab's `s` key: the selected agent or step (`agent impl-claude`, `step n6`)
    and a short question to the side chat with that item's status, evidence and errors and the compact live graph
    in ASCII. None when nothing is selected."""
    state = state if isinstance(state, ViewState) else ViewState(focus="graph")
    ctx = _context(snap, "", "", replace(state, focus="graph"), telemetry)
    kind, item = _inspect_target(ctx, "graph")
    if kind is None:
        return None
    target = f"step {item.id}" if kind == "task" else f"agent {item.name}"
    details = "\n".join(_item_details(ctx, kind, item))
    graph = compact_graph(snap, width=width, unicode=False, telemetry=telemetry)
    question = (f"In the live graph, what is going on with {target}, and what should happen next? Answer in at most "
                f"six short lines.\n\nSelected {target}:\n{details}\n\nLive graph (compact):\n{graph}")
    return target, question[:3800]
