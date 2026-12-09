import re
import unittest
from unittest import mock

from agentgraph import view
from agentgraph.contract import Agent, Artifact, Node, Session, Snapshot, TaskGraph
from agentgraph.demo import demo_snapshot
from agentgraph.viewstate import FOOTER_HINT, PANELS, ViewState

NOW = 1_000_000.0
AT = 1795000000.0
WIDTHS = (40, 56, 79, 80, 110, 140)


def session(sid, busy, idle_since=None):
    return Session(id=sid, parent_id=None, agent="impl", title="t", model="m", effort="high", busy=busy,
                   created=NOW - 5000, updated=NOW - 800, idle_since=idle_since)


def snapshot(*, liveness=True, nodes=None):
    nodes = nodes if nodes is not None else [
        Node(id="a-live", type="implement", agent="impl", goal="busy work", status="running", session="s-live"),
        Node(id="b-quiet", type="implement", agent="impl", goal="idle work", status="running", session="s-quiet"),
        Node(id="c-orphan", type="implement", agent="impl", goal="lost work", status="running", session="gone"),
        Node(id="d-silent", type="implement", agent="impl", goal="busy but pending", status="pending", session="s-silent"),
    ]
    graph = TaskGraph(path="g.json", task="t", goal="g", status="running", created=NOW - 9000, updated=NOW - 10, nodes=nodes)
    sessions = [session("s-live", True), session("s-quiet", False, NOW - 720), session("s-silent", True)]
    known = {s.id: s for s in sessions} if liveness else None
    return Snapshot(now=NOW, root=None, sessions=sessions if liveness else [], graphs=[graph], known=known)


def text_of(canvas):
    return "\n".join("".join(cell.ch for cell in row).rstrip() for row in canvas.rows)


def frame(snap, now=NOW, width=160, focus="tasks", height=40, **state):
    snap.now = now
    return text_of(view.render(snap, width, height, state=ViewState(focus=focus, **state)))


def line_with(text, needle):
    return next(line for line in text.splitlines() if needle in line)


def row_of(text, node):
    """The table row of a step: its id stands in its own column, two spaces or more on each side (the Live
    Graph's flow pills, `[✗ bad !2]`, name steps too, but never in a column)."""
    pattern = re.compile(r"\S {2,}" + re.escape(node) + r"(?: {2,}|$)")
    return next(line for line in text.splitlines() if line.startswith("│") and pattern.search(line))


TELEMETRY = {
    "stale_seconds": 3.0, "read_error": None, "loop": {"state": "active"},
    "harvest": {"state": "stale", "age_seconds": 90000, "source": "plugin", "hosts": {"opencode": 12, "claude": 4},
                "daily": [{"cost": i * 0.5, "cache_share": None if i % 4 == 0 else i / 14, "sessions": i}
                          for i in range(14)],
                "triggers": {"tool_errors": {"count": 3, "threshold": 3}, "cache_compaction": {"count": 2, "threshold": 5},
                             "cost_outliers": {"count": 0, "threshold": 3},
                             "delegation": {"over_solo": 1, "unverified_impl": 2, "threshold": 3}},
                "due_reasons": ["tool_errors"], "total_14d": 91, "today": 13},
}
DAYS = [f"2026-11-{d:02}" for d in range(26, 31)] + [f"2026-12-{d:02}" for d in range(1, 10)]
RICH = {
    **TELEMETRY,
    "harvest": {**TELEMETRY["harvest"], "state": "alive", "age_seconds": 60, "hosts": {"opencode": 743, "claude": 3},
                "daily": [{"day": day, "cost": [120, 80, 0, 210, 160, 95, 300, 412.3, 150, 90, 60, 250, 180, 70][i],
                           "cache_share": None if i in (2, 9) else 0.6 + i / 50, "sessions": 20 + i * 4}
                          for i, day in enumerate(DAYS)],
                "total_14d": 746, "today": 75,
                "agents": {"impl-claude": {"sessions": 120, "total_cost": 900.5, "avg_cache_share": 0.91},
                           "orchestrator": {"sessions": 300, "total_cost": 1200.2, "avg_cache_share": 0.95},
                           "explorer": {"sessions": 200, "total_cost": 80.1, "avg_cache_share": None}}},
    "actions": [{"time": AT - 40, "session": "ses_g", "agent": "impl-claude", "tool": "read", "zone": "files",
                 "target": "src/middleware/limit.ts", "status": "completed", "seconds": 0.1},
                {"time": AT - 25, "session": "ses_g", "agent": "impl-claude", "tool": "bash", "zone": "terminal",
                 "target": "npm test -- middleware", "status": "error", "seconds": 4.2},
                {"time": AT - 5, "session": "ses_g", "agent": "impl-claude", "tool": "edit", "zone": "files",
                 "target": "src/middleware/headers.ts", "status": "running"}],
}
DIFF = {"has_diff": True, "previous_revision": 1, "added": 2, "removed": 1, "truncated": False,
        "lines": [{"kind": "hunk", "text": "@@ -1,2 +1,3 @@"}, {"kind": "ctx", "text": "# Limiter"},
                  {"kind": "del", "text": "bucket size 10"}, {"kind": "add", "text": "bucket size 20"},
                  {"kind": "add", "text": "refill one token a second"}]}


def demo_with_revision():
    """The demo, with n4's output at revision 2 (so it has an r1 -> r2 diff)."""
    snap = demo_snapshot(AT)
    n4 = next(n for n in snap.graphs[0].nodes if n.id == "n4")
    n4.artifacts = [Artifact("limiter", ".opencode/artifacts/add-rate-limit/n4/r2/limiter.md", 2)]
    return snap


def trouble_snapshot():
    """blocked, failed, stalled, quiet and stuck steps, plus a ready step that waits and the steps they hold up."""
    stuck = Session(id="s-stuck", parent_id=None, agent="impl", title="t", model="m", effort="high", busy=True,
                    created=NOW - 5000, updated=NOW - 5)
    stuck.stuck_since = NOW - 400  # sources.stuck_since: busy, but its newest tool call stopped changing
    quiet = Session(id="s-quiet", parent_id=None, agent="impl", title="t", model="m", effort="high", busy=False,
                    created=NOW - 5000, updated=NOW - 800, idle_since=NOW - 720)
    nodes = [
        Node(id="ok", type="implement", agent="impl", goal="done", status="passed", finished=NOW - 600),
        Node(id="wait", type="implement", agent="impl", goal="ready", status="pending", depends_on=["ok"]),
        Node(id="bad", type="implement", agent="impl", goal="broke", status="failed"),
        Node(id="aft", type="implement", agent="impl", goal="next", status="pending", depends_on=["bad"]),
        Node(id="end", type="check", agent="impl", goal="last", status="pending", depends_on=["aft"]),
        Node(id="held", type="implement", agent="impl", goal="held", status="blocked"),
        Node(id="loop", type="implement", agent="impl", goal="loops", status="running", stalled=True, session="s-quiet"),
        Node(id="hush", type="implement", agent="impl", goal="hush", status="running", session="s-quiet"),
        Node(id="icy", type="implement", agent="impl", goal="frozen", status="running", session="s-stuck"),
    ]
    graph = TaskGraph(path="g.json", task="t", goal="g", status="running", created=NOW - 9000, updated=NOW - 10,
                      nodes=nodes)
    sessions = [stuck, quiet]
    return Snapshot(now=NOW, root=None, sessions=sessions, graphs=[graph], known={s.id: s for s in sessions})


def design_snapshot():
    """A designer step whose id sits right next to its glyph, and agents whose models end next to their state."""
    roster = [Agent(name="orchestrator", model="Claude Opus 5.5", effort="high", group="hub"),
              Agent(name="designer", model="Claude Sonnet 5.5", effort="high", group="build"),
              Agent(name="impl-openai", model="GPT-6.2 Sol Fast", effort="xhigh", group="build"),
              Agent(name="oracle-lite", model="Gemini 4 Neon", effort="high", group="decide")]
    nodes = [Node(id="n_des", type="design", agent="designer", goal="Implement and polish the design system tokens",
                  status="passed", attempts=3),
             Node(id="g_cov", type="check", agent="impl-openai", goal="Coverage gate over the whole suite",
                  status="pending", depends_on=["n_des"])]
    graph = TaskGraph(path="g.json", task="design-pass", goal="g", status="running", created=NOW - 900,
                      updated=NOW - 10, nodes=nodes)
    return Snapshot(now=NOW, roster=roster, root=None, sessions=[], graphs=[graph])


def nested_snapshot():
    """A hub running a council (three seats, two busy) and an implementer whose own busy session started a
    verifier; the verifier's gate sends its findings back to the implementer's step (feedback_to)."""
    def sess(sid, agent, model, busy, parent, title="t"):
        return Session(id=sid, parent_id=parent, agent=agent, title=title, model=model, effort="high", busy=busy,
                       created=NOW - 500, updated=NOW - 5)

    root = sess("s-root", "orchestrator", "Claude Fable 5.2", True, None, "Ship the parser")
    sessions = [sess("s-council", "council", "Claude Sonnet 5.5", True, "s-root"),
                sess("s-seat1", "councillor-fable", "Claude Fable 5.2", True, "s-council"),
                sess("s-seat2", "councillor-astra", "GPT-6.2 Astra", True, "s-council"),
                sess("s-seat3", "councillor-carbon", "Gemini 4 Carbon", False, "s-council"),
                sess("s-impl", "impl-claude", "Claude Opus 5.5", True, "s-root", "Build the parser"),
                sess("s-ver", "verifier", "GPT-6.2 Astra", True, "s-impl", "verify: Build the parser")]
    roster = [Agent(name=n, model=m, effort="high", group=g) for n, m, g in (
        ("orchestrator", "Claude Fable 5.2", "hub"), ("explorer", "Claude Haiku 5.5", "understand"),
        ("oracle", "GPT-6.2 Astra", "decide"), ("council", "Claude Sonnet 5.5", "council"),
        ("councillor-fable", "Claude Fable 5.2", "council"), ("councillor-astra", "GPT-6.2 Astra", "council"),
        ("councillor-carbon", "Gemini 4 Carbon", "council"), ("impl-openai", "GPT-6.2 Sol", "build"),
        ("impl-claude", "Claude Opus 5.5", "build"), ("impl-hard", "Claude Fable 5.2", "build"),
        ("verifier", "GPT-6.2 Astra", "verify"))]
    nodes = [Node(id="w1", type="implement", agent="impl-claude", goal="Build the parser", status="running",
                  attempts=2, session="s-impl", tiers=["impl-openai", "impl-claude"]),
             Node(id="c1", type="gate", agent="verifier", goal="Check the parser", status="pending",
                  depends_on=["w1"], feedback_to=["w1"]),
             Node(id="d1", type="implement", agent="impl-openai", goal="Document the parser", status="pending",
                  depends_on=["c1"])]
    graph = TaskGraph(path="g.json", task="parser", goal="g", status="running", created=NOW - 900, updated=NOW - 10,
                      nodes=nodes)
    known = {s.id: s for s in [root] + sessions}
    return Snapshot(now=NOW, roster=roster, root=root, sessions=sessions, graphs=[graph], known=known)


def delegation_snapshot(flip=False, seats=3):
    """impl-claude's busy session has four finished child sessions and one running verifier; a council has `seats`
    seats, all busy. `flip` makes explorer busy and oracle idle, with the same roster and graph."""
    def sess(sid, agent, model, busy, parent, title="t"):
        return Session(id=sid, parent_id=parent, agent=agent, title=title, model=model, effort="high", busy=busy,
                       created=NOW - 500, updated=NOW - 5)

    models = ("Claude Fable 5.2", "GPT-6.2 Astra", "Gemini 4 Carbon")
    root = sess("s-root", "orchestrator", "Claude Fable 5.2", True, None, "Ship the parser")
    sessions = [sess("s-impl", "impl-claude", "Claude Opus 5.5", True, "s-root", "Build the parser"),
                *[sess(f"s-old{i}", "explorer", "Claude Haiku 5.5", False, "s-impl") for i in range(4)],
                sess("s-ver", "verifier", "GPT-6.2 Astra", True, "s-impl", "verify: Build the parser"),
                sess("s-council", "council", "Claude Sonnet 5.5", True, "s-root"),
                *[sess(f"s-seat{i}", ("councillor-fable", "councillor-astra", "councillor-carbon")[i % 3],
                       models[i % 3], True, "s-council") for i in range(seats)],
                sess("s-oracle", "oracle", "GPT-6.2 Astra", not flip, "s-root", "Choose the grammar"),
                sess("s-exp", "explorer", "Claude Haiku 5.5", flip, "s-root", "Map the tokens")]
    roster = [Agent(name=n, model=m, effort="high", group=g) for n, m, g in (
        ("orchestrator", "Claude Fable 5.2", "hub"), ("explorer", "Claude Haiku 5.5", "understand"),
        ("oracle", "GPT-6.2 Astra", "decide"), ("council", "Claude Sonnet 5.5", "council"),
        ("councillor-fable", "Claude Fable 5.2", "council"), ("councillor-astra", "GPT-6.2 Astra", "council"),
        ("councillor-carbon", "Gemini 4 Carbon", "council"), ("impl-claude", "Claude Opus 5.5", "build"),
        ("verifier", "GPT-6.2 Astra", "verify"))]
    nodes = [Node(id="w1", type="implement", agent="impl-claude", goal="Build the parser", status="running",
                  attempts=2, session="s-impl"),
             Node(id="c1", type="gate", agent="verifier", goal="Check the parser", status="running", attempts=3,
                  session="s-ver", depends_on=["w1"], feedback_to=["", None, "w1"])]
    graph = TaskGraph(path="g.json", task="parser", goal="g", status="running", created=NOW - 900, updated=NOW - 10,
                      nodes=nodes)
    known = {s.id: s for s in [root] + sessions}
    return Snapshot(now=NOW, roster=roster, root=root, sessions=sessions, graphs=[graph], known=known)


DELEGATION_ACTIVITY = {"s-ver": {"kind": "tool", "tool": "read", "target": "tests/test_parser.py", "zone": "files",
                                 "status": "running"}}


# What the busy demo sessions do now, as the CLI's telemetry `activity` carries it (chatfeed.busy_activities).
ACTIVITY = {"ses_g": {"kind": "tool", "tool": "shell", "target": "python3 -m unittest tests.test_middleware",
                      "zone": "terminal", "status": "running"},
            "ses_h": {"kind": "tool", "tool": "edit", "target": "web/errors/429.html", "zone": "files",
                      "status": "running"},
            "ses_j": {"kind": "reasoning", "tool": None, "text": "Where is the page served?"},
            "s-impl": {"kind": "tool", "tool": "read", "target": "src/parser/grammar.py", "zone": "files",
                       "status": "running"}}


class Liveness(unittest.TestCase):
    def test_only_a_live_node_blinks(self):
        snap = snapshot()
        # the glyph of a live running node alternates; a quiet or orphan one never changes
        glyphs = {"a-live": set(), "b-quiet": set(), "c-orphan": set()}
        for tick in (0.0, 0.5, 1.0, 1.5):
            text = frame(snap, now=NOW + tick)
            for node in glyphs:
                glyphs[node].add(row_of(text, node).split(node)[0].rstrip()[-1])  # the glyph column precedes the id
        self.assertEqual(glyphs["a-live"], {"▶", "▷"})
        self.assertEqual(glyphs["b-quiet"], {"▷"})
        self.assertEqual(glyphs["c-orphan"], {"▷"})

    def test_quiet_and_orphan_and_unreported_say_what_they_are(self):
        text = frame(snapshot())
        quiet = row_of(text, "b-quiet")
        self.assertIn("IDLE 12M", quiet)
        self.assertIn("QUIET", quiet)
        self.assertIn("NO SESSION", row_of(text, "c-orphan"))
        self.assertIn("NOT MARKED", row_of(text, "d-silent"))
        live = row_of(text, "a-live")
        self.assertIn("RUNNING", live)
        self.assertNotIn("IDLE", live)
        self.assertNotIn("QUIET", live)
        # the drawer says it in full
        drawer = frame(snapshot(), scroll=1, inspect=True)
        self.assertIn("REPORTED RUNNING · IDLE 12M", drawer)
        self.assertIn("quiet · idle 12m", drawer)

    def test_a_quiet_row_has_no_pulsing_background(self):
        ctx = view._context(snapshot(), "", "", ViewState(focus="tasks"))
        by_id = ctx.graph.by_id
        self.assertIsNone(view._row_bg(by_id["b-quiet"], NOW))
        self.assertIsNone(view._row_bg(by_id["c-orphan"], NOW))
        self.assertIsNotNone(view._row_bg(by_id["a-live"], NOW))

    def test_narrow_cards_use_short_words(self):
        text = frame(snapshot(), width=60, focus="all")
        self.assertIn("IDLE 12M", text)
        self.assertIn("NO SESSION", text)

    def test_without_the_field_a_running_node_is_drawn_as_it_always_was(self):
        # no session list and no database: nothing is confirmed, so the node with a session id keeps its look
        nodes = [Node(id="x-run", type="implement", agent="impl", goal="work", status="running", session="s1")]
        snap = snapshot(liveness=False, nodes=nodes)
        text = frame(snap)
        row = row_of(text, "x-run")
        self.assertIn("RUNNING", row)
        for word in ("REPORTED", "IDLE", "NO SESSION", "NOT MARKED", "QUIET"):
            self.assertNotIn(word, row)
        ctx = view._context(snap, "", "", ViewState(focus="tasks"))
        node = ctx.graph.by_id["x-run"]
        self.assertIsNone(getattr(node, "liveness", None))
        self.assertEqual({view._glyph(node, t / 2) for t in range(4)}, {"▶", "▷"})
        self.assertIsNotNone(view._row_bg(node, NOW))


class Palette(unittest.TestCase):
    def colours(self):
        named = [value for name, value in vars(view).items()
                 if name.isupper() and isinstance(value, tuple) and len(value) == 3
                 and all(isinstance(v, int) for v in value)]
        maps = [*view.GROUP_COLOR.values(), *view.EVENT_COLOR.values(), *view.STATUS_COLOR.values()]
        return named + maps

    def test_five_warm_hues_and_no_green_or_teal(self):
        self.assertEqual(view.HUES, ((232, 224, 218), (176, 163, 156), (212, 154, 74), (205, 178, 124), (224, 88, 82)))
        self.assertEqual((view.BG, view.PANEL, view.RULE), ((19, 17, 17), (29, 25, 24), (68, 58, 53)))
        for colour in self.colours():
            r, g, b = colour
            with self.subTest(colour=colour):
                self.assertGreaterEqual(r, g, "green dominates")  # warm: red leads, never green or teal
                self.assertGreaterEqual(r, b, "blue dominates")
        for value in [*view.GROUP_COLOR.values(), *view.EVENT_COLOR.values(), *view.STATUS_COLOR.values()]:
            self.assertIn(value, view.HUES)
        for old in ("TEAL", "GREEN", "LIME", "BLUE", "PURPLE", "PINK", "CANON"):
            self.assertFalse(hasattr(view, old), old)

    def test_every_drawn_colour_is_warm(self):
        canvas = view.render(demo_with_revision(), 140, 40, source="live", hint=FOOTER_HINT,
                             state=ViewState(focus="tasks", scroll=3, inspect=True), telemetry={**RICH, "diff": lambda *a: DIFF})
        for row in canvas.rows:
            for cell in row:
                for colour in (cell.fg, cell.bg):
                    self.assertGreaterEqual(colour[0], colour[1], colour)
                    self.assertGreaterEqual(colour[0], colour[2], colour)

    def test_256_and_16_colour_fallbacks(self):
        canvas = view.render(demo_snapshot(1795000000.0), 80, 24, state=ViewState())
        true = "".join(canvas.rows_ansi())
        self.assertIn("38;2;", true)
        c256 = "".join(canvas.rows_ansi(depth="256"))
        self.assertIn("38;5;", c256)
        self.assertNotIn("38;2;", c256)
        c16 = "".join(canvas.rows_ansi(depth="16"))
        self.assertNotIn("38;5;", c16)
        self.assertNotIn("38;2;", c16)
        for code in ("32", "36", "92", "96"):  # green and cyan foregrounds never appear
            self.assertNotIn(f";{code};", c16)
        self.assertEqual([view._ansi16(h) for h in view.HUES], [15, 7, 3, 11, 1])
        plain = canvas.rows_ansi(color=False)
        self.assertFalse(any("\x1b" in row for row in plain))

    def test_plain_output_keeps_unicode_and_only_ascii_mode_maps_it(self):
        snap = demo_snapshot(AT)
        plain = "\n".join(view.render(snap, 110, 36, state=ViewState()).rows_ansi(color=False))
        for glyph in ("╭", "─", "╮", "│", "╰", "╯", "✓", "…", "◆"):
            self.assertIn(glyph, plain)
        self.assertNotIn("~", plain)  # a cut is an ellipsis, never a tilde
        ascii_canvas = view.render(snap, 110, 36, state=ViewState(), ascii=True)
        for rows in (ascii_canvas.rows_ansi(color=False), ascii_canvas.rows_ansi()):
            text = "\n".join(re.sub(r"\x1b\[[0-9;]*m", "", row) for row in rows)
            self.assertTrue(all(ch < "\x7f" for ch in text), "ASCII mode leaves only ASCII")
            self.assertIn("+", text)
        self.assertEqual(len(ascii_canvas.rows_ansi(color=False)), 36)

    def test_color_depth_from_the_environment(self):
        self.assertEqual(view.color_depth({"COLORTERM": "truecolor"}), "truecolor")
        self.assertEqual(view.color_depth({"COLORTERM": "24bit", "TERM": "xterm"}), "truecolor")
        self.assertEqual(view.color_depth({"TERM": "xterm-256color"}), "256")
        self.assertEqual(view.color_depth({"TERM": "xterm"}), "16")
        self.assertEqual(view.color_depth({}), "16")


class Sparkline(unittest.TestCase):
    def test_gaps_stay_dashes_and_zero_is_a_level(self):
        self.assertEqual(view.sparkline([0, 3, None, 7]), "▁▄—█")
        self.assertEqual(view.sparkline([0, 3, None, 7], ascii=True), ".+-@")
        self.assertEqual(view.sparkline([None, "x", float("nan")]), "———")
        self.assertEqual(view.sparkline([0, 0]), "▁▁")
        self.assertEqual(view.sparkline([]), "")
        self.assertTrue(set(view.sparkline(range(14), ascii=True)) <= set(view.ASCII_RAMP))


class Models(unittest.TestCase):
    def test_short_model_labels(self):
        for model, effort, expected in (
                ("Claude Sonnet 5.5", "high", "Sonnet 5.5 · hi"),
                ("GPT-6.2 Sol Fast", "xhigh", "Sol 6.2F · xhi"),
                ("Gemini 4 Neon", "high", "Neon 4 · hi"),
                ("Claude Opus 5.5", "", "Opus 5.5"),
                ("Claude Opus 5.5 Fast", "max", "Opus 5.5F · max"),
                ("GPT-6.2 Astra Ultrafast", "medium", "Astra 6.2UF · med"),
                ("Some Local Model", "low", "Some Local Model · lo"),
                ("", "high", "hi")):
            with self.subTest(model=model):
                self.assertEqual(view.short_model(model, effort), expected)

    def test_provider_glyphs(self):
        self.assertEqual(view.provider_glyph("Claude Haiku 5.5")[0], "✳")
        self.assertEqual(view.provider_glyph("anthropic/claude-opus-5-5")[0], "✳")
        for model in ("GPT-6.2 Sol Fast", "GPT-6 Luna", "openai/gpt-6.2"):
            self.assertEqual(view.provider_glyph(model)[0], "⬡", model)
        for model in ("Gemini 4 Neon", "Gemini 3.5 Flash Lite", "google/gemini-4"):
            self.assertEqual(view.provider_glyph(model)[0], "✦", model)
        self.assertEqual(view.provider_glyph("llama local")[0], "○")
        self.assertEqual(view.provider_glyph("")[0], "○")


class Collisions(unittest.TestCase):
    def test_step_id_never_touches_its_glyph_or_status(self):
        for width in WIDTHS:
            for focus in ("all", "tasks"):
                with self.subTest(width=width, focus=focus):
                    text = frame(design_snapshot(), width=width, focus=focus, height=24)
                    row = row_of(text, "n_des")
                    self.assertRegex(row, r"✓ {2,}n_des {2,}PASSED")
                    self.assertNotIn("n_desv", row)
                    self.assertRegex(row_of(text, "g_cov"), r"○ {2,}g_cov {2,}PENDING")

    def test_model_never_touches_the_state(self):
        for width in WIDTHS:
            for focus in ("all", "agents"):
                with self.subTest(width=width, focus=focus):
                    text = frame(design_snapshot(), width=width, focus=focus, height=24)
                    lines = [line for line in text.splitlines() if "designer" in line and "○" in line]
                    if width >= 56:
                        self.assertTrue(any(re.search(r"Sonnet 5\.5 · hi {2,}○ idle", line) for line in lines), text)
                    for line in text.splitlines():
                        self.assertNotRegex(line, r"(hi|xhi|med|max)[○●◌]")
                        self.assertNotIn("higho", line)
                        self.assertNotIn("~o", line)

    def test_agents_tab_columns(self):
        text = frame(design_snapshot(), width=140, focus="agents", height=24)
        self.assertRegex(text, r"⬡ impl-openai\s+build\s+Sol 6\.2F · xhi\s+○ idle")
        self.assertRegex(text, r"✦ oracle-lite\s+decide\s+Neon 4 · hi\s+○ idle")
        self.assertRegex(text, r"✳ orchestrator\s+hub\s+Opus 5\.5 · hi\s+○ idle")


class Chrome(unittest.TestCase):
    def render(self, width, state=ViewState(), telemetry=TELEMETRY, snap=None, height=30):
        return view.render(snap or demo_snapshot(AT), width, height, source="live", hint=FOOTER_HINT,
                           state=state, telemetry=telemetry).rows_ansi(color=False)

    def test_tab_strip_names_every_tab_or_its_key(self):
        for width in WIDTHS:
            for focus in PANELS:
                with self.subTest(width=width, focus=focus):
                    top = self.render(width, ViewState(focus=focus))[0]
                    self.assertLessEqual(len(top), width)
                    for key in "01234567":
                        self.assertIn(key, top)
                    self.assertIn(view.TAB_TITLE[focus], top)  # the active tab is always named in full
        wide = self.render(140)[0]
        self.assertIn("AGENTGRAPH", wide)
        for label in ("0 Overview", "1 Agents", "2 Tasks", "3 Loops", "4 Stream", "5 Issues", "6 Usage", "7 Graph",
                      "● LIVE"):
            self.assertIn(label, wide)

    def test_kpi_strip_is_whole_chips_only(self):
        snap = demo_snapshot(AT)
        expected = view._kpi_chips(view._context(snap, "live", FOOTER_HINT, ViewState(), TELEMETRY), 140)
        whole = {"".join(view._seg(seg)[0] for seg in chip[2]).strip() for chip in expected}
        self.assertTrue(whole)
        for width in WIDTHS:
            with self.subTest(width=width):
                strip = self.render(width, snap=demo_snapshot(AT))[1]
                self.assertLessEqual(len(strip), width)
                pieces = [piece.strip() for piece in strip.strip().split(" · ")]
                for piece in pieces:
                    self.assertIn(piece, whole, f"cut chip {piece!r} in {strip!r}")
                self.assertTrue(strip.strip().startswith("add-rate-limit"))
        self.assertIn("blocked 3", self.render(56)[1])  # trouble survives a narrow strip
        self.assertIn("loop active", self.render(56)[1])

    def test_kpi_fields(self):
        strip = self.render(140)[1]
        for part in ("add-rate-limit · running", "steps 4/11", "obj 0/4", "13m 00s", "$7.36", "14.6k↑ 82.2k↓",
                     "loop active", "blocked 3", "harvest stale"):
            self.assertIn(part, strip)
        self.assertIn("data stale", self.render(140, telemetry={"stale_seconds": 20.0})[1])
        self.assertIn("data stale", self.render(140, telemetry={"stale_seconds": 1.0, "read_error": "db locked"})[1])
        self.assertIn("harvest —", self.render(140, telemetry=None)[1])
        empty = self.render(140, telemetry=None, snap=Snapshot(now=NOW, root=None, sessions=[], graphs=[]))[1]
        self.assertIn("no active graph", empty)
        self.assertIn("blocked —", empty)
        self.assertIn("loop —", empty)

    def test_chrome_is_two_rows(self):
        rows = self.render(110, height=36)
        self.assertIn("AGENTGRAPH", rows[0])
        self.assertIn("steps 4/11", rows[1])
        self.assertTrue(rows[2].startswith("╭"))

    def test_footer_keeps_q_quit_and_never_cuts_a_word(self):
        for width in WIDTHS:
            for state in (ViewState(), ViewState(focus="usage"), ViewState(focus="tasks", jump=1),
                          ViewState(focus="agents", inspect=True)):
                with self.subTest(width=width, state=state):
                    last = self.render(width, state)[-1]
                    self.assertTrue(last.endswith("q quit"), last)
                    self.assertLessEqual(len(last), width)
                    self.assertNotIn("…", last)
                    hint = last[last.rfind("   ") + 3:].strip() if "   " in last else last.strip()
                    self.assertTrue(FOOTER_HINT.endswith(hint), hint)
        self.assertIn(FOOTER_HINT, self.render(80)[-1])
        self.assertLessEqual(len(FOOTER_HINT), 50)

    def test_no_row_is_ever_cut_at_draw_time(self):
        """Every row is built to fit its column: drawing never has to cut text that is not blank."""
        original = view._clip_segments
        cut = []

        def spy(segs, width):
            text = "".join(view._s(seg[0]) for seg in segs)
            if len(text) > width and text[width:].strip():
                cut.append((width, text))
            return original(segs, width)

        snaps = {"demo": demo_with_revision(), "trouble": trouble_snapshot(), "design": design_snapshot(),
                 "nested": nested_snapshot(), "delegation": delegation_snapshot(seats=24),
                 "empty": Snapshot(now=NOW, root=None, sessions=[], graphs=[])}
        states = ([ViewState(focus=p) for p in PANELS] + [ViewState(help=True), ViewState(focus="tasks", jump=2)]
                  + [ViewState(focus=p, scroll=s, inspect=True) for p in ("all", "agents", "tasks", "loops", "graph")
                     for s in (0, 3)] + [ViewState(focus="graph", scroll=s) for s in (5, 20)])
        with mock.patch.object(view, "_clip_segments", spy):
            for width in WIDTHS:
                for height in (10, 24, 36):
                    for name, snap in snaps.items():
                        for state in states:
                            for telemetry in (None, {**RICH, "diff": lambda *a: DIFF, "activity": ACTIVITY}):
                                view.render(snap, width, height, source="live", hint=FOOTER_HINT, state=state,
                                            telemetry=telemetry)
        self.assertEqual(cut[:3], [])


def ascii_text(canvas):
    return "\n".join(re.sub(r"\x1b\[[0-9;]*m", "", row) for row in canvas.rows_ansi(color=False))


class LiveGraph(unittest.TestCase):
    def overview(self, snap=None, width=110, height=36, telemetry=None, now=None, ascii=False):
        snap = snap or demo_snapshot(AT)
        if now is not None:
            snap.now = now
        canvas = view.render(snap, width, height, source="live", hint=FOOTER_HINT, state=ViewState(),
                             telemetry=telemetry, ascii=ascii)
        return ascii_text(canvas) if ascii else text_of(canvas)

    def test_overview_opens_on_the_live_graph_hero(self):
        text = self.overview(telemetry={"activity": ACTIVITY})
        lines = text.splitlines()
        self.assertTrue(lines[2].startswith("╭─ Live Graph "), lines[2])
        self.assertIn("6 running · v full graph", lines[2])
        self.assertIn("┏━ ✳ orchestrator", lines[3])  # the hub card
        bus = line_with(text, "Fable 5.2F · hi")
        self.assertRegex(bus, r"┃[━●]{5}┬[─●]{2}▸ ✳ explorer")  # the bus runs from the card into the trunk
        claude = line_with(text, "impl-claude  ")
        self.assertRegex(claude, r"├[─●]{2}▸ ✳ impl-claude\s+Opus 5\.5F · xhi\s+● shell python3 -m unitt")
        self.assertIn("r5 ↺ STALLED", claude)  # the work/check loop of its stalled step
        self.assertRegex(line_with(text, "⬡ designer"), r"● edit 429\.html\s+r1 ⇄ reviewer")
        self.assertIn("● thinking", line_with(text, "✳ explorer"))
        self.assertRegex(line_with(text, "╰"), r"╰[─●]{2}▸ ⬡ verifier")
        self.assertIn("Idle (9): researcher · oracle", text)
        flow = line_with(text, "Flow  ")
        self.assertIn("Flow  [✓ n1, n2] ──▶ [✓ n3] ", flow)
        self.assertRegex(flow, r"\[✓ n3\] [─●]{3}▶ \[✓ n4\] \[◎ n5\] \[[▶▷] n6 STALLED\] \[[▶▷] n7\]")
        self.assertIn("[✗ n9 !2]", text)
        # the bottom band: Tasks and the Live Stream with a one-column gutter, borders never touching
        bottom = line_with(text, "╭─ Tasks")
        self.assertIn("╮ ╭─ Live Stream", bottom)
        self.assertIn("╯ ╰", lines[-2])
        for line in lines[lines.index(bottom) + 1:-2]:
            self.assertIn("│ │", line)
            self.assertNotIn("││", line)

    def test_packets_move_along_busy_edges_and_idle_edges_stay_still(self):
        frames = [self.overview(now=AT + tick / view.PACKET_SPEED) for tick in range(5)]
        buses = {line_with(f, "Fable 5.2F · hi") for f in frames}
        self.assertEqual(len(buses), 5, "the packet takes a new cell on every tick")
        design = {line_with(self.overview(design_snapshot(), now=NOW + t), "⬡ impl-openai") for t in (0, 0.3, 0.6)}
        self.assertEqual(len(design), 1, "nothing works, nothing moves")

    def test_child_sessions_nest_under_their_parent_and_seats_cluster(self):
        text = self.overview(nested_snapshot(), telemetry={"activity": ACTIVITY})
        council = line_with(text, "✳ council ")
        self.assertRegex(council, r"[┬├][─●]{2}▸ ✳ council\s+Sonnet 5\.5 · hi\s+● 2/3 seats\s+\[✳ ⬡ ✦\]")
        claude = line_with(text, "✳ impl-claude")
        self.assertIn("● read grammar.py", claude)
        self.assertIn("r2 ⇄ verifier", claude)  # the gate c1 sends its findings back to w1
        lines = text.splitlines()
        kid = lines[lines.index(claude) + 1]
        self.assertRegex(kid, r"    ╰[─●]▸ ⬡ verifier\s+Astra 6\.2 · hi\s+● verify: Build the par")
        self.assertLess(kid.index("╰"), kid.index("verifier"))
        self.assertGreater(kid.index("╰"), claude.index("▸"), "the child hangs one level below its parent")
        for seat in ("councillor-fable", "councillor-astra"):
            self.assertNotIn(f"▸ ✳ {seat}", text)  # busy seats are drawn in the cluster, not as branches
        graph = text_of(view.render(nested_snapshot(), 140, 40, state=ViewState(focus="graph")))
        self.assertRegex(row_of(graph, "c1"), r"c1\s+PENDING\s+verifier\s+← w1\s+↺ → w1")
        self.assertRegex(graph, r"Escalation  impl-openai ⇢ impl-claude ⇢ impl-hard ⇢ oracle")

    def test_all_idle_still_draws_a_connected_graph(self):
        for width in (56, 80, 110):
            with self.subTest(width=width):
                text = self.overview(design_snapshot(), width=width, height=24)
                self.assertIn("all idle · v full graph", text)
                self.assertRegex(line_with(text, "⬡ impl-openai"), r"[├╰┬─]──▸ ⬡ impl-openai\s+Sol 6\.2F · xhi\s+○ idle")
                self.assertRegex(line_with(text, "✳ designer"), r"──▸ ✳ designer\s+Sonnet 5\.5 · hi\s+○ idle")
        empty = self.overview(Snapshot(now=NOW, root=None, sessions=[], graphs=[]))
        self.assertIn("○ no root session", empty)
        self.assertIn("no agents seen yet", empty)
        self.assertIn("No active task graph", empty)

    def test_narrow_and_short_terminals_get_a_compact_graph_above_the_tasks(self):
        for width, height in ((40, 24), (56, 30), (110, 20), (71, 30)):
            with self.subTest(width=width, height=height):
                text = self.overview(width=width, height=height)
                lines = text.splitlines()
                self.assertTrue(lines[2].startswith("╭─ Live Graph"), lines[2])
                self.assertRegex(lines[3], r"│ ✳ orchestrator")  # the hub on one row, the trunk below it
                self.assertRegex(lines[4], r"│ ├[─●]{2}▸ ")
                self.assertNotIn("┏", text)
                tasks = line_with(text, "╭─ Tasks")
                self.assertLess(lines.index(lines[2]), lines.index(tasks))

    def test_graph_tab_draws_the_tree_the_ladder_and_the_dag(self):
        text = text_of(view.render(demo_snapshot(AT), 140, 60, source="live", hint=FOOTER_HINT,
                                   state=ViewState(focus="graph"), telemetry={"activity": ACTIVITY}))
        lines = text.splitlines()
        self.assertIn(" 7 Graph ", lines[0])
        self.assertTrue(lines[2].startswith("╭─ 7 Graph "), lines[2])
        self.assertIn("Live agents · delegation tree", text)
        self.assertIn("┏━ ✳ orchestrator", text)
        self.assertTrue(line_with(text, "┏━ ✳ orchestrator").startswith("│┃"), "the hub is selected first")
        self.assertRegex(line_with(text, "✳ impl-claude"), r"● shell python3 -m unittest.*n6 r5 ↺ STALLED")
        self.assertRegex(line_with(text, "⬡ researcher"), r"──▸ ⬡ researcher\s+Astra 6\.2F · hi\s+○ idle\s+understand")
        self.assertRegex(text, r"Escalation  impl-openai ⇢ impl-claude ⇢ impl-hard ⇢ oracle")
        self.assertIn("Task dependency DAG", text)
        self.assertRegex(line_with(text, "W01"), r"W01─┬─ ✓  n1\s+PASSED\s+explorer")
        self.assertRegex(row_of(text, "n2"), r"╰─ ✓  n2\s+PASSED")
        self.assertRegex(line_with(text, "W02"), r"W02─── ✓  n3\s+PASSED\s+oracle\s+← n1, n2\s+↺ → n1")
        self.assertRegex(row_of(text, "n6"), r"[▶▷]  n6\s+RUNNING\s+impl-claude\s+← n3\s+STALLED\s+blocks 3")
        self.assertRegex(line_with(text, "W05"), r"✗  n9\s+FAILED\s+reviewer\s+← n8\s+↺ → n4, n5, n6, n7\s+blocks 2")
        self.assertIn("  ▼", text)  # one wave flows into the next

    def items(self, snap=None):
        return view._graph_layout(view._context(snap or demo_with_revision(), "", "", ViewState(focus="graph")), 80)[2]

    def test_graph_tab_selects_and_inspects_agents_and_steps(self):
        items = self.items()
        self.assertEqual([kind for kind, _ in items].count("task"), 11)
        self.assertEqual(items[0][0], "agent")
        self.assertEqual(items[0][1].name, "orchestrator")
        claude = next(i for i, (k, a) in enumerate(items) if k == "agent" and a.name == "impl-claude")
        n4 = next(i for i, (k, n) in enumerate(items) if k == "task" and n.id == "n4")
        for width in (140, 80):
            with self.subTest(width=width):
                canvas = view.render(demo_with_revision(), width, 44, source="live", hint=FOOTER_HINT,
                                     state=ViewState(focus="graph", scroll=claude, inspect=True),
                                     telemetry=RICH)
                text = text_of(canvas)
                self.assertIn("Inspect impl-claude", text)
                self.assertIn("Recent actions", text)
                self.assertRegex(text, r"✎ edit\s+src/middleware/headers\.ts")
                self.assertEqual((canvas.scroll, canvas.last_line), (claude, len(items) - 1))
                text = text_of(view.render(demo_with_revision(), width, 44, source="live", hint=FOOTER_HINT,
                                           state=ViewState(focus="graph", scroll=n4, inspect=True),
                                           telemetry={"diff": lambda *a: DIFF}))
                self.assertIn("Inspect n4", text)
                self.assertIn("18 passed in 1.2s", text)
                self.assertIn("Diff r1→r2 limiter", text)
                if width >= 100:
                    self.assertIn("╭─ 7 Graph", text)  # the graph stays beside the drawer
                else:
                    self.assertNotIn("╭─ 7 Graph", text)  # the drawer takes a narrow screen
        # the selection bar follows j/k, and the window follows the selection
        for scroll in (0, claude, n4, len(items) - 1, 99):
            canvas = view.render(demo_snapshot(AT), 110, 24, state=ViewState(focus="graph", scroll=scroll))
            text = text_of(canvas)
            selected = selected_lines(text)
            self.assertEqual(len(selected), 1, text)
            self.assertEqual(canvas.scroll, min(scroll, len(items) - 1))
            kind, item = items[canvas.scroll]
            self.assertIn(item.name if kind == "agent" else f" {item.id} ", selected[0])

    def test_ascii_is_pure_ascii_for_the_overview_and_the_graph(self):
        snaps = {"demo": demo_with_revision(), "nested": nested_snapshot(), "trouble": trouble_snapshot(),
                 "design": design_snapshot(), "empty": Snapshot(now=NOW, root=None, sessions=[], graphs=[])}
        for width in (40, 56, 80, 110, 140):
            for height in (24, 36):
                for name, snap in snaps.items():
                    for state in (ViewState(), ViewState(focus="graph"), ViewState(focus="graph", scroll=4, inspect=True),
                                  ViewState(inspect=True)):
                        with self.subTest(width=width, height=height, snap=name, state=state):
                            canvas = view.render(snap, width, height, source="live", hint=FOOTER_HINT, state=state,
                                                 telemetry={**RICH, "activity": ACTIVITY}, ascii=True)
                            for rows in (canvas.rows_ansi(color=False), canvas.rows_ansi()):
                                text = "\n".join(re.sub(r"\x1b\[[0-9;]*m", "", row) for row in rows)
                                self.assertTrue(all(ch < "\x7f" for ch in text), [ch for ch in text if ch >= "\x7f"][:5])
        hero = self.overview(width=110, height=36, ascii=True)
        self.assertRegex(hero, r"\|[=*]{5}\+[-*]{2}> \* explorer")
        self.assertIn("Flow  [v n1, n2] --> [v n3]", hero)

    def test_every_live_graph_colour_is_warm(self):
        for state in (ViewState(), ViewState(focus="graph", scroll=3)):
            canvas = view.render(nested_snapshot(), 140, 40, state=state, telemetry={"activity": ACTIVITY})
            for row in canvas.rows:
                for cell in row:
                    for colour in (cell.fg, cell.bg):
                        self.assertGreaterEqual(colour[0], colour[1], colour)
                        self.assertGreaterEqual(colour[0], colour[2], colour)


def selected_lines(text):
    """The selected rows: the ┃ bar opens the row, or (a branch beside the hub card) stands just before its trunk."""
    return [line for line in text.splitlines() if line.startswith("│┃") or re.search(r"┃[┬├╰─]", line)]


def graph_items(snap):
    return view._graph_layout(view._context(snap, "", "", ViewState(focus="graph")), 80)[2]


def item_key(item):
    kind, thing = item
    return kind, (thing.name if kind == "agent" else thing.id)


class GraphReview(unittest.TestCase):
    """The review of the live graph: no agent hides behind a cluster, a stable order, big councils, no placeholder hub."""

    def graph(self, snap, state, width=140, height=50, telemetry=None, ascii=False):
        canvas = view.render(snap, width, height, source="live", hint=FOOTER_HINT, state=state,
                             telemetry={"activity": DELEGATION_ACTIVITY} if telemetry is None else telemetry,
                             ascii=ascii)
        return canvas, (ascii_text(canvas) if ascii else text_of(canvas))

    def test_every_running_child_has_its_own_selectable_row_in_the_graph_tab(self):
        snap = delegation_snapshot()
        _, text = self.graph(snap, ViewState(focus="graph"))
        verifier = line_with(text, "⬡ verifier")
        self.assertIn("● read test_parser.py", verifier)  # its live activity
        self.assertIn("r3 ↺", verifier)  # its loop tag
        self.assertIn("↳ via impl-claude", verifier)  # who started it
        for seat in ("councillor-fable", "councillor-astra", "councillor-carbon"):
            self.assertRegex(text, r"[├╰┬─][─●]{2}▸ . " + seat, seat)  # every seat has its own row
        self.assertRegex(line_with(text, "✳ council "), r"● 3/3 seats\s+\[✳ ⬡ ✦\]")  # and the council its summary
        items = graph_items(snap)
        index = [item_key(i) for i in items].index(("agent", "verifier"))
        for width in (140, 80):
            with self.subTest(width=width):
                _, drawer = self.graph(snap, ViewState(focus="graph", scroll=index, inspect=True), width=width)
                self.assertIn("Inspect verifier", drawer)
        # the Overview hero still nests it under its parent: one busy child is not a cluster
        _, hero = self.graph(snap, ViewState(), width=110, height=36)
        claude = line_with(hero, "✳ impl-claude")
        kid = hero.splitlines()[hero.splitlines().index(claude) + 1]
        self.assertRegex(kid, r"[│ ]   ╰[─●]▸ ⬡ verifier\s+.*● read test_parser\.py")

    def test_graph_order_is_stable_when_agents_change_state(self):
        before, after = delegation_snapshot(), delegation_snapshot(flip=True)
        self.assertEqual(view._agent_state(view._context(before, "", "", ViewState()),
                                           view._context(before, "", "", ViewState()).groups["understand"][0])[0], "idle")
        keys = [item_key(i) for i in graph_items(before)]
        self.assertEqual(keys, [item_key(i) for i in graph_items(after)])
        roster = [a.name for a in view._roster_list(view._context(before, "", "", ViewState()))]
        self.assertEqual([name for kind, name in keys if kind == "agent"], roster)  # the Agents tab's own order
        self.assertEqual([name for kind, name in keys if kind == "task"], ["w1", "c1"])
        for index in range(len(keys)):
            for snap in (before, after):
                canvas, text = self.graph(snap, ViewState(focus="graph", scroll=index), height=40)
                self.assertEqual(canvas.scroll, index)
                selected = selected_lines(text)
                self.assertEqual(len(selected), 1, (index, text))
                kind, name = keys[index]
                self.assertIn(name if kind == "agent" else f" {name} ", selected[0])

    def test_a_shared_card_row_highlights_only_the_branch(self):
        canvas = view.render(delegation_snapshot(), 110, 36, state=ViewState(focus="graph", scroll=1))
        text = text_of(canvas)
        row = next(i for i, line in enumerate(text.splitlines()) if "Fable 5.2 · hi" in line and "┃" in line)
        line = text.splitlines()[row]
        card = line.index("Fable 5.2")
        trunk = re.search(r"┃[┬─]", line).start()
        self.assertGreater(trunk, card)
        self.assertNotEqual(canvas.rows[row][card].bg, view.SELECT)  # the hub card is not highlighted
        self.assertEqual(canvas.rows[row][trunk + 3].bg, view.SELECT)  # the branch is
        self.assertEqual(canvas.rows[row][trunk].ch, "┃")

    def test_a_24_seat_council_never_vanishes(self):
        original = view._clip_segments
        cut = []

        def spy(segs, width):
            text = "".join(view._s(seg[0]) for seg in segs)
            if len(text) > width and text[width:].strip():
                cut.append((width, text))
            return original(segs, width)

        snap = delegation_snapshot(seats=24)
        with mock.patch.object(view, "_clip_segments", spy):
            for width in (80, 110):
                for state in (ViewState(), ViewState(focus="graph")):
                    with self.subTest(width=width, state=state):
                        _, text = self.graph(snap, state, width=width, height=40)
                        council = line_with(text, "✳ council ")
                        self.assertIn("● 24/24 seats", council)
                        self.assertRegex(council, r"\[(✳×8 ⬡×8 ✦×8|24 seats|24)\]")
                        _, plain = self.graph(snap, state, width=width, height=40, ascii=True)
                        self.assertTrue(all(ch < "\x7f" for ch in plain))
                        self.assertRegex(line_with(plain, "* council "), r"\[(\*x8 ox8 \+x8|24 seats|24)\]")
        self.assertEqual(cut, [])
        wide = line_with(self.graph(snap, ViewState(), width=140, height=40)[1], "✳ council ")
        self.assertIn("[✳×8 ⬡×8 ✦×8]", wide)

    def test_no_placeholder_hub_without_one(self):
        roster = [Agent(name="explorer", model="Claude Haiku 5.5", effort="high", group="understand"),
                  Agent(name="impl-claude", model="Claude Opus 5.5", effort="high", group="build")]
        snap = Snapshot(now=NOW, roster=roster, root=None, sessions=[], graphs=[])
        items = graph_items(snap)
        self.assertEqual([item_key(i) for i in items], [("agent", "explorer"), ("agent", "impl-claude")])
        _, text = self.graph(snap, ViewState(focus="graph", scroll=0, inspect=True), width=140)
        self.assertIn("Inspect explorer", text)
        self.assertNotIn("✳ orchestrator", text)
        self.assertIn("◌ no hub session", text)
        self.assertNotIn("┏", text)

    def test_one_layout_per_frame_and_one_checker_scan(self):
        calls = []
        original = view._dag_rows

        def counting(ctx, width):
            calls.append(width)
            return original(ctx, width)

        with mock.patch.object(view, "_dag_rows", counting):
            for width in (140, 80):
                calls.clear()
                view.render(demo_snapshot(AT), width, 40, state=ViewState(focus="graph", scroll=20, inspect=True))
                self.assertEqual(len(calls), 1, (width, calls))

    def test_feedback_to_drops_empty_targets(self):
        ctx = view._context(delegation_snapshot(), "", "", ViewState())
        self.assertEqual(ctx.graph.by_id["c1"].feedback_to, ["w1"])

    def test_the_stream_tab_keeps_its_columns_and_the_dead_cards_are_gone(self):
        item = {"time": None, "icon": "✎", "icon_colour": view.WORK, "who": "impl-claude", "what": "dispatched",
                "what_colour": view.WORK, "note": "src/middleware/headers.ts", "action": True}
        for width, who, what in ((44, 10, 11), (60, 12, 11), (80, 14, 11)):
            with self.subTest(width=width):
                segs = view._stream_row(item, width)
                texts = [view._seg(seg)[0] for seg in segs]
                start = 2 if width < 48 else 4
                self.assertEqual((len(texts[start]), len(texts[start + 2])), (who, what))
        self.assertFalse(hasattr(view, "_card_agents"))
        self.assertFalse(hasattr(view, "_card_loops"))


class Usage(unittest.TestCase):
    def usage(self, telemetry, width=110, height=40, ascii=False):
        canvas = view.render(demo_snapshot(AT), width, height, source="live", hint=FOOTER_HINT,
                             state=ViewState(focus="usage"), telemetry=telemetry, ascii=ascii)
        return text_of(canvas) if not ascii else "\n".join(canvas.rows_ansi(color=False))

    def test_summary_hosts_and_totals(self):
        text = self.usage(RICH)
        self.assertIn("6 Usage", text)
        self.assertIn("Harvest  alive · 1m ago · plugin", text)
        hosts = line_with(text, "Hosts")
        self.assertRegex(hosts, r"OpenCode 743 ━+ 99% · Claude 3")
        self.assertIn("$2,177.30 · 746 sessions · 75 today · latest cache 86%", text)

    def test_wide_scaled_14_day_charts(self):
        text = self.usage(RICH, width=140)
        lines = text.splitlines()
        title = line_with(text, "14d Spend")
        self.assertIn("Nov 26 → Dec 09", title)
        self.assertIn("14d Cache %", title)  # two charts side by side on a wide terminal
        start = lines.index(title)
        chart = lines[start + 1: start + 7]
        self.assertTrue(any("$412" in line for line in chart[:1]), chart)  # the peak on the right of the top row
        self.assertTrue(any("$0" in line for line in chart), chart)  # the floor
        blocks = set("▁▂▃▄▅▆▇█")
        spend_cols = max(sum(ch in blocks for ch in line[: len(line) // 2]) for line in chart)
        self.assertGreater(spend_cols, 28, "each day spans more than one column")
        self.assertTrue(any("Nov 26" in line and "Dec 09" in line for line in lines[start: start + 9]))
        cache_bottom = next(line for line in chart if "0%" in line)
        self.assertIn("——", cache_bottom)  # an empty day is a real gap, never a zero bar
        self.assertIn("14d Sessions", text)
        self.assertIn("746 in 14d · 75 today", text)

    def test_by_agent_spend_and_triggers(self):
        text = self.usage(RICH, width=140)
        self.assertIn("By-Agent Spend", text)
        order = [line_with(text, name) for name in ("orchestrator  ━", "impl-claude   ━", "explorer      ━")]
        self.assertRegex(order[0], r"━+\s+\$1,200\.20\s+300 sess\s+cache 95%")
        self.assertRegex(order[2], r"\$80\.10\s+200 sess\s+cache —")
        self.assertGreater(order[0].count("━"), order[2].count("━"))
        self.assertIn("Self-Learning Triggers", text)
        self.assertRegex(line_with(text, "tool_errors █"), r"█+ 3/3  due")
        self.assertRegex(line_with(text, "cache       "), r"█+░+ 2/5")
        self.assertIn("0/3", line_with(text, "cost        "))
        self.assertIn("2/3", line_with(text, "delegation  "))
        self.assertIn("tool_errors", line_with(text, "due    "))

    def test_without_telemetry_everything_is_a_dash(self):
        for telemetry in (None, {}, {"harvest": None}, {"harvest": "junk", "stale_seconds": "x"}):
            with self.subTest(telemetry=telemetry):
                text = self.usage(telemetry)
                self.assertIn("Harvest  —", text)
                self.assertIn("OpenCode — · Claude —", text)
                self.assertIn("— in 14d · — today", text)
                self.assertIn("—/3", line_with(text, "tool_errors"))
                self.assertIn("no data", line_with(text, "—  no data"))
                self.assertNotIn("OpenCode 0", text)
                self.assertIn("live sessions", line_with(text, "By-Agent Spend"))  # falls back to the live sessions
                self.assertIn("due         nothing", text)

    def test_ascii_mode_and_narrow_single_column(self):
        text = self.usage(RICH, width=80, ascii=True)
        self.assertTrue(all(ch < "\x7f" for ch in text))
        self.assertIn("14d Spend", text)
        self.assertNotIn("14d Cache %  ", line_with(text, "14d Spend"))  # one chart per row at 80 columns
        narrow = self.usage(RICH, width=56)
        self.assertIn("14d Cache %", narrow)

    def test_every_trigger_due_wraps_whole_names_at_any_width(self):
        reasons = ["tool_errors", "cache_compaction", "cost_outliers", "delegation"]
        harvest = {**RICH["harvest"], "due_reasons": reasons, "total_14d": 12345, "today": 678,
                   "triggers": {"tool_errors": {"count": 9, "threshold": 3}, "cache_compaction": {"count": 7, "threshold": 5},
                                "cost_outliers": {"count": 4, "threshold": 3},
                                "delegation": {"over_solo": 5, "unverified_impl": 1, "threshold": 3}}}
        telemetry = {**RICH, "harvest": harvest}
        original = view._clip_segments
        cut = []

        def spy(segs, width):
            text = "".join(view._s(seg[0]) for seg in segs)
            if len(text) > width and text[width:].strip():
                cut.append((width, text))
            return original(segs, width)

        for width in (40, 100, 110, 140):
            for height in ((100,) if width < 96 else (28, 60)):
                with self.subTest(width=width, height=height), mock.patch.object(view, "_clip_segments", spy):
                    text = self.usage(telemetry, width=width, height=height)
                    lines = text.splitlines()
                    label = re.compile(r"\bdue {3,}tool_errors")
                    start = next(i for i, line in enumerate(lines) if label.search(line))
                    column = label.search(lines[start]).start() + 12  # the due value's own column
                    block = []
                    for line in lines[start:]:
                        piece = line[column:].rstrip("│").rstrip()
                        block.append(piece)
                        if "delegation" in piece:
                            break
                    words = re.findall(r"[a-z_]+", " ".join(block))
                    for reason in reasons:
                        self.assertIn(reason, words, f"{reason} cut in {block!r}")
                    for line in lines:
                        self.assertLessEqual(len(line), width)
                        for fragment in ("cost_outl ", "cache_comp ", "delegat│", "cost_outl│"):
                            self.assertNotIn(fragment, line)
                    self.assertNotIn("…", "".join(block))
                self.assertEqual(cut, [], cut[:2])
        narrow = self.usage(telemetry, width=40, height=80)
        self.assertNotIn("12,345 in 14d · 678 today", line_with(narrow, "14d Sessions"))  # left out whole, never cut
        self.assertIn("12,345 sessions", narrow)  # the totals row still says it, wrapped
        wide = self.usage(telemetry, width=140, height=60)
        self.assertIn("14d Sessions  12,345 in 14d · 678 today", wide)

    def test_harvest_error_and_hosts_only_in_the_usage_tab(self):
        telemetry = {**TELEMETRY, "harvest": {**TELEMETRY["harvest"], "state": "error", "last_error": "db locked"}}
        text = self.usage(telemetry)
        self.assertIn("error", line_with(text, "Harvest"))
        self.assertIn("db locked", text)
        dash = text_of(view.render(demo_snapshot(AT), 140, 40, source="live", hint=FOOTER_HINT,
                                   state=ViewState(), telemetry=telemetry))
        self.assertNotIn("OpenCode", dash)  # hosts and charts stay inside the usage tab
        self.assertIn("harvest err", dash)


class Inspect(unittest.TestCase):
    def drawer(self, state, telemetry=None, width=140, height=44, snap=None):
        return text_of(view.render(snap or demo_with_revision(), width, height, source="live", hint=FOOTER_HINT,
                                   state=state, telemetry=telemetry))

    def test_agent_drawer_shows_recent_actions(self):
        roster = [a.name for a in view._roster_list(view._context(demo_snapshot(AT), "", "", ViewState()))]
        index = roster.index("impl-claude")
        for width in (140, 80):
            with self.subTest(width=width):
                text = self.drawer(ViewState(focus="agents", scroll=index, inspect=True), RICH, width=width)
                self.assertIn("Inspect impl-claude", text)
                self.assertIn("Claude Opus 5.5 Fast", text)
                self.assertIn("xhigh", text)
                self.assertIn("● working", text)
                self.assertIn("$1.57", text)
                self.assertIn("Recent actions", text)
                self.assertRegex(text, r"✎ edit\s+src/middleware/headers\.ts\s+5s\s+running")
                self.assertRegex(text, r"❯ bash\s+npm test -- middleware\s+25s\s+✗ error")
                edit = text.index("src/middleware/headers.ts")
                self.assertLess(edit, text.index("npm test -- middleware"), "newest first")
        wide = self.drawer(ViewState(focus="agents", scroll=index, inspect=True), RICH)
        self.assertIn("╭─ 1 Agents", wide)  # the list stays beside the drawer on a wide terminal
        narrow = self.drawer(ViewState(focus="agents", scroll=index, inspect=True), RICH, width=80)
        self.assertNotIn("╭─ 1 Agents", narrow)  # and the drawer takes the screen on a narrow one

    def test_agent_drawer_without_actions_says_so(self):
        text = self.drawer(ViewState(focus="agents", scroll=0, inspect=True))
        self.assertIn("no recent actions", text)

    def test_task_drawer_shows_evidence_and_the_artifact_diff(self):
        calls = []

        def diff(task, node, artifact, revision):
            calls.append((task, node, artifact, revision))
            return DIFF

        text = self.drawer(ViewState(focus="tasks", scroll=3, inspect=True), {**RICH, "diff": diff})
        lagging = self.drawer(ViewState(focus="tasks", scroll=3, inspect=True),
                              {"diff": lambda *a: {**DIFF, "revision": 3, "previous_revision": 2}})
        self.assertIn("Diff r2→r3 limiter", lagging)  # the document read from disk names the revisions
        self.assertIn("Inspect n4", text)
        self.assertIn("Evidence", text)
        self.assertIn("18 passed in 1.2s", text)
        self.assertIn("0 of 18 passing", text)  # the baseline
        self.assertIn("Diff r1→r2 limiter", text)
        self.assertRegex(text, r"\+2\s+−1")
        self.assertIn("- bucket size 10", text)
        self.assertIn("+ bucket size 20", text)
        self.assertIn("+ refill one token a second", text)
        self.assertIn("Scope", text)
        self.assertEqual(calls[0], ("add-rate-limit", "n4", "limiter", 2))
        self.assertTrue(all(call == calls[0] for call in calls))

    def test_task_drawer_without_a_reader_or_an_earlier_revision(self):
        text = self.drawer(ViewState(focus="tasks", scroll=3, inspect=True))
        self.assertIn("Diff r1→r2 limiter", text)
        self.assertIn("diff not available here", text)
        text = self.drawer(ViewState(focus="tasks", scroll=0, inspect=True), snap=demo_snapshot(AT))
        self.assertNotIn("Diff r", text)  # revision 1: nothing to compare
        self.assertIn("r1 route-map", text)
        refused = self.drawer(ViewState(focus="tasks", scroll=3, inspect=True),
                              {"diff": lambda *a: {"has_diff": False, "error": "diff not available: missing"}})
        self.assertIn("diff not available: missing", refused)
        broken = self.drawer(ViewState(focus="tasks", scroll=3, inspect=True), {"diff": lambda *a: 1 / 0})
        self.assertIn("diff not available here", broken)

    def test_task_drawer_says_liveness_blocks_and_badges(self):
        snap = trouble_snapshot()
        items = [n.id for n in view._task_items(view._context(snap, "", "", ViewState()))]
        text = self.drawer(ViewState(focus="tasks", scroll=items.index("bad"), inspect=True), snap=snap)
        self.assertIn("Inspect bad", text)
        self.assertIn("blocks    2 pending steps", text)
        icy = self.drawer(ViewState(focus="tasks", scroll=items.index("icy"), inspect=True), snap=snap)
        self.assertIn("stuck mid-stream · idle 6m", icy)
        self.assertIn("STUCK", icy)

    def test_overview_inspects_the_trouble_step_and_loops_inspect_their_row(self):
        text = self.drawer(ViewState(inspect=True), RICH)
        self.assertIn("Inspect n6", text)  # the demo's first trouble step (stalled)
        self.assertIn("STALLED", text)
        loops = self.drawer(ViewState(focus="loops", scroll=1, inspect=True), RICH)
        self.assertIn("Inspect n9", loops)
        self.assertIn("REFUTED", loops)
        empty = self.drawer(ViewState(inspect=True), snap=Snapshot(now=NOW, root=None, sessions=[], graphs=[]))
        self.assertIn("nothing to inspect here", empty)
        hub_only = Snapshot(now=NOW, roster=[Agent(name="orchestrator", model="Claude Opus 5.5", effort="high", group="hub")],
                            root=None, sessions=[], graphs=[])
        self.assertIn("Inspect orchestrator", self.drawer(ViewState(inspect=True), snap=hub_only))

    def test_closed_drawer_is_gone(self):
        self.assertNotIn("Inspect", self.drawer(ViewState(focus="tasks", scroll=3)))


class Stream(unittest.TestCase):
    def test_stream_combines_actions_and_graph_events_newest_first(self):
        text = text_of(view.render(demo_snapshot(AT), 120, 44, source="live", hint=FOOTER_HINT,
                                   state=ViewState(focus="events"), telemetry=RICH))
        self.assertIn("4 Stream", text)
        edit = line_with(text, "src/middleware/headers.ts")
        self.assertRegex(edit, r"\d\d:\d\d:\d\d  ✎ impl-claude\s+edit\s+src/middleware/headers\.ts")
        self.assertIn("✗ error", line_with(text, "npm test -- middleware"))
        self.assertIn("declared", text)
        lines = text.splitlines()
        self.assertLess(lines.index(edit), lines.index(line_with(text, "escalated")), "actions are newer than the events")
        self.assertLess(lines.index(line_with(text, "escalated")), lines.index(line_with(text, "declared")))

    def test_overview_live_stream_card_has_the_newest_items(self):
        text = text_of(view.render(demo_snapshot(AT), 110, 36, source="live", hint=FOOTER_HINT,
                                   state=ViewState(), telemetry=RICH))
        self.assertIn("Live Stream", text)
        card = [line.split("││")[0] for line in text.splitlines()]
        start = next(i for i, line in enumerate(card) if "Live Stream" in line)
        self.assertRegex(card[start + 1], r"✎ impl-claude\s+edit\s+src/middleware")  # the newest item first
        self.assertTrue(any("escalated" in line for line in card[start:]))

    def test_stream_scrolls_by_lines(self):
        top = text_of(view.render(demo_snapshot(AT), 100, 16, state=ViewState(focus="events")))
        moved = text_of(view.render(demo_snapshot(AT), 100, 16, state=ViewState(focus="events", scroll=5)))
        self.assertIn("lines 1–11 of 20", top)
        self.assertIn("lines 6–16 of 20", moved)
        self.assertEqual(top.splitlines()[8], moved.splitlines()[3])


class Trouble(unittest.TestCase):
    def test_blocks_lag_quiet_and_stuck_badges(self):
        for width, focus in ((160, "all"), (110, "all"), (120, "tasks")):
            text = text_of(view.render(trouble_snapshot(), width, 40, state=ViewState(focus=focus)))

            def row(node):
                line = row_of(text, node)
                return re.split(r"│ ?│", line.split("╮")[0])[0]  # the tasks card only, not a card beside it
            with self.subTest(width=width, focus=focus):
                self.assertIn("blocks 2", row("bad"))
                self.assertIn("lag 10m", row("wait"))
                self.assertIn("QUIET", row("hush"))
                self.assertIn("STUCK", row("icy"))
                self.assertIn("STALLED", row("loop"))
                for clean in ("ok", "end", "aft"):
                    for tag in ("blocks", "lag ", "STUCK", "QUIET", "STALLED"):
                        self.assertNotIn(tag, row(clean))

    def test_a_stuck_session_is_drawn_as_quiet(self):
        ctx = view._context(trouble_snapshot(), "", "", ViewState(focus="tasks"))
        node = ctx.graph.by_id["icy"]
        self.assertTrue(node.stuck)
        self.assertEqual(node.liveness, "quiet")
        self.assertEqual({view._glyph(node, t / 2) for t in range(4)}, {"▷"})

    def test_bang_visits_blocked_then_failed_or_stalled_then_quiet_or_stuck_and_cycles(self):
        snap = trouble_snapshot()
        ctx = view._context(snap, "", "", ViewState(focus="tasks"))
        order = [n.id for n in ctx.trouble]
        self.assertEqual(order, ["held", "bad", "loop", "hush", "icy"])
        items = [n.id for n in view._task_items(ctx)]
        seen = []
        for jump in range(1, len(order) + 2):
            canvas = view.render(snap, 100, 24, state=ViewState(focus="tasks", jump=jump))
            text = text_of(canvas)
            title = line_with(text, "trouble ")
            seen.append(title.split("·")[1].strip())
            self.assertIn(f"trouble {(jump - 1) % len(order) + 1}/{len(order)}", title)
            # the target row is on screen, marked and selected
            target = row_of(text, seen[-1])
            self.assertIn(" ! ", target)
            self.assertTrue(target.startswith("│┃"), target)
            self.assertEqual(canvas.scroll, items.index(seen[-1]))
        self.assertEqual(seen, order + order[:1])

    def test_bang_without_trouble_says_so(self):
        nodes = [Node(id="ok", type="implement", agent="impl", goal="done", status="passed")]
        canvas = view.render(snapshot(nodes=nodes), 100, 24, state=ViewState(focus="tasks", jump=1))
        self.assertIn("no blocked", text_of(canvas).splitlines()[2])
        self.assertIn("ok", frame(snapshot(nodes=nodes), focus="tasks"))


class Lists(unittest.TestCase):
    def test_selection_bar_follows_scroll_and_the_window_follows_the_selection(self):
        snap = demo_snapshot(AT)
        for scroll in (0, 4, 10):
            canvas = view.render(snap, 100, 14, state=ViewState(focus="tasks", scroll=scroll))
            text = text_of(canvas)
            selected = [line for line in text.splitlines() if line.startswith("│┃")]
            self.assertEqual(len(selected), 1)
            self.assertIn(f" n{scroll + 1} ", selected[0])
            self.assertEqual((canvas.scroll, canvas.last_line), (scroll, 10))
        clamped = view.render(snap, 100, 14, state=ViewState(focus="tasks", scroll=99))
        self.assertEqual(clamped.scroll, 10)

    def test_list_tabs_show_a_header_and_every_item(self):
        for focus, count in (("agents", 15), ("tasks", 11), ("loops", 11)):
            canvas = view.render(demo_snapshot(AT), 120, 40, state=ViewState(focus=focus))
            self.assertEqual(canvas.last_line, count - 1)
            self.assertIn(f"1/{count}", text_of(canvas))

    def test_no_legend_bars_or_smashed_loop_summary_on_the_overview(self):
        text = text_of(view.render(demo_snapshot(AT), 140, 40, state=ViewState()))
        for gone in ("3 opens them", "loops 8 ·", "✓ passed  ◎ returned", "not in config"):
            self.assertNotIn(gone, text)
        help_text = text_of(view.render(demo_snapshot(AT), 140, 80, state=ViewState(help=True)))
        for legend in ("not in config", "✓ passed", "STALLED", "Claude", "enter"):
            self.assertIn(legend, help_text)


class Roster(unittest.TestCase):
    def test_roster_order_is_dynamic(self):
        roster = [Agent(name=n, model="m", effort="high", group=g) for n, g in (
            ("orchestrator", "hub"), ("modeler", "build"), ("councillor-luna", "council"), ("verifier", "verify"),
            ("councillor-haiku", "council"), ("explorer", "understand"), ("councillor-flash", "council"))]
        snap = Snapshot(now=NOW, roster=roster, root=None, sessions=[], graphs=[])
        ctx = view._context(snap, "", "", ViewState())
        self.assertEqual(ctx.hub.name, "orchestrator")
        self.assertEqual([a.name for a in ctx.agents],
                         ["modeler", "councillor-luna", "verifier", "councillor-haiku", "explorer", "councillor-flash"])
        self.assertEqual([a.name for a in ctx.groups["decide"]], ["councillor-luna", "councillor-haiku", "councillor-flash"])
        self.assertEqual([a.name for a in ctx.groups["verify"]], ["verifier"])
        self.assertEqual([a.name for a in ctx.groups["build"]], ["modeler"])
        text = text_of(view.render(snap, 100, 40, state=ViewState(focus="agents")))
        for name in ("verifier", "modeler", "councillor-haiku", "councillor-luna", "councillor-flash"):
            self.assertIn(name, text)

    def test_unconfigured_agents_sort_by_group_then_casefolded_name(self):
        nodes = [Node(id=f"n{i}", type="implement", agent=a, goal="g", status="pending")
                 for i, a in enumerate(("Zed", "reviewer", "alpha", "explorer"))]
        ctx = view._context(snapshot(liveness=False, nodes=nodes), "", "", ViewState())
        self.assertEqual([a.name for a in ctx.agents], ["explorer", "alpha", "Zed", "reviewer"])

    def test_overview_lists_busy_agents_first(self):
        text = text_of(view.render(demo_snapshot(AT), 80, 30, state=ViewState()))
        lines = [line for line in text.splitlines() if "● busy" in line or "○ idle" in line]
        states = ["busy" if "● busy" in line else "idle" for line in lines]
        self.assertEqual(states, sorted(states))  # every busy row before the first idle one


class Widths(unittest.TestCase):
    def test_no_crash_or_overflow_at_any_width(self):
        snaps = {"demo": demo_with_revision(), "trouble": trouble_snapshot(), "nested": nested_snapshot(),
                 "empty": Snapshot(now=NOW, root=None, sessions=[], graphs=[])}
        for width in WIDTHS:
            for height in (10, 14, 24, 40):
                for name, snap in snaps.items():
                    for state in ([ViewState(focus=p) for p in PANELS]
                                  + [ViewState(help=True), ViewState(focus="tasks", jump=2)]
                                  + [ViewState(focus=p, scroll=2, inspect=True)
                                     for p in ("all", "agents", "tasks", "loops", "graph")]):
                        for telemetry in (None, TELEMETRY, RICH):
                            with self.subTest(width=width, height=height, snap=name, state=state,
                                              telemetry=telemetry is not None):
                                canvas = view.render(snap, width, height, source="live", hint=FOOTER_HINT,
                                                     state=state, telemetry=telemetry)
                                rows = canvas.rows_ansi(color=False)
                                self.assertEqual(len(rows), height)
                                self.assertTrue(all(len(row) <= width for row in rows))

    def test_too_small_says_so(self):
        text = text_of(view.render(demo_snapshot(AT), 39, 20, state=ViewState()))
        self.assertIn("needs at least 40 × 10", text)
        text = text_of(view.render(demo_snapshot(AT), 80, 9, state=ViewState()))
        self.assertIn("needs at least", text)


if __name__ == "__main__":
    unittest.main()
