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
        self.assertRegex(claude, r"├[─●]{2}▸ ✳ impl-claude\s+Opus 5\.5F · xhi\s+● shell python3 -m…\s")  # cut at a word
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
        self.assertRegex(kid, r"    ╰[─●]▸ ⬡ verifier\s+Astra 6\.2 · hi\s+● verify: Build the…\s")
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
        self.assertRegex(hero, r"\|[=@]{5}\+[-@]{2}> A explorer")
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
                        self.assertRegex(line_with(plain, "A council "), r"\[(Ax8 Hx8 \+x8|24 seats|24)\]")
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
        braille = {chr(c) for c in range(0x2801, 0x2900)}  # the charts are drawn in Braille, 2 x 4 dots a cell
        spend_cols = max(sum(ch in braille for ch in line[: len(line) // 2]) for line in chart)
        self.assertGreater(spend_cols, 28, "each day spans more than one column")
        self.assertFalse(set("▁▂▃▄▅▆▇█") & set("".join(chart)), "no coarse block bars are left")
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


def non_ascii(text):
    return [ch for ch in text if ord(ch) > 0x7E or (ord(ch) < 0x20 and ch != "\n")]


BRAILLE = {chr(c) for c in range(0x2801, 0x2900)}


class Braille(unittest.TestCase):
    def test_each_pixel_lights_its_own_dot(self):
        expected = {(0, 0): 0x01, (0, 1): 0x02, (0, 2): 0x04, (0, 3): 0x40,
                    (1, 0): 0x08, (1, 1): 0x10, (1, 2): 0x20, (1, 3): 0x80}
        for (px, py), bit in expected.items():
            grid = view.BrailleGrid(1, 1)
            grid.dot(px, py)
            self.assertEqual(grid.cells()[0][0][0], chr(0x2800 + bit), (px, py))
        grid = view.BrailleGrid(2, 2)
        for px in range(4):
            for py in range(8):
                grid.dot(px, py, view.WORK)
        self.assertEqual([[ch for ch, _ in row] for row in grid.cells()], [["⣿", "⣿"], ["⣿", "⣿"]])
        self.assertEqual(grid.cells()[1][1][1], view.WORK)  # a cell takes the colour of its last dot
        grid.dot(-1, 0)
        grid.dot(4, 8)  # off the grid: ignored
        self.assertEqual(grid.width, 4)

    def test_line_arc_and_curve(self):
        grid = view.BrailleGrid(4, 2)
        grid.line(0, 0, 7, 7)
        lit = [(x, y) for y in range(8) for x in range(8) if grid.bits[y // 4][x // 2] & view._BRAILLE_BITS[x % 2][y % 4]]
        self.assertEqual(lit, [(i, i) for i in range(8)])  # Bresenham: the diagonal, both ends
        arc = view.BrailleGrid(10, 5)
        points = arc.arc(10, 18, 8, 16, 0, 180)
        self.assertAlmostEqual(points[0][0], 18)
        self.assertAlmostEqual(points[-1][0], 2)
        self.assertAlmostEqual(min(y for _, y in points), 2)  # the top of the semicircle
        curve = view.BrailleGrid(10, 5).curve(0, 10, 5, 0, 18, 0)
        self.assertEqual((curve[0], curve[-1]), ((0, 10), (18, 0)))

    def test_ascii_shapes_and_flush(self):
        shapes = {0: " ", 0xFF: "#", 0x40 | 0x80: ".", 0x01 | 0x08: "-", 0x01 | 0x02 | 0x20 | 0x80: "\\",
                  0x08 | 0x10 | 0x04 | 0x40: "/", 0x04 | 0x40 | 0x20 | 0x80: ":"}
        for bits, ch in shapes.items():
            self.assertEqual(view._braille_ascii(bits), ch, hex(bits))
        self.assertTrue(all(32 <= ord(view._braille_ascii(b)) < 127 for b in range(256)))
        self.assertEqual(view._ascii("⣿"), "#")  # a Braille cell that reaches an ASCII canvas
        canvas = view.Canvas(6, 2)
        canvas.ascii = True
        grid = view.BrailleGrid(6, 2)
        grid.line(0, 0, 11, 7, view.WORK)
        grid.flush(canvas, 0, 0)
        self.assertEqual(non_ascii("\n".join(canvas.rows_ansi(color=False))), [])
        self.assertIn("\\", canvas.plain())
        plain = view.Canvas(6, 2)
        grid.flush(plain, 0, 0)
        self.assertTrue(set(plain.plain()) & BRAILLE)


def graph_frame(snap, state, width=110, height=36, telemetry=None, ascii=False):
    canvas = view.render(snap, width, height, source="live", hint=FOOTER_HINT, state=state, telemetry=telemetry,
                         ascii=ascii)
    return canvas, ("\n".join(canvas.rows_ansi(color=False)) if ascii else text_of(canvas))


def items_of(snap, **state):
    ctx = view._context(snap, "", "", ViewState(focus="graph", **state))
    return [item_key(item) for item in view._graph_items(ctx)]


class CompactGraph(unittest.TestCase):
    def test_the_demo_card(self):
        text = view.compact_graph(demo_snapshot(AT), width=100, telemetry={"activity": ACTIVITY})
        lines = text.splitlines()
        self.assertEqual(lines[0], "add-rate-limit · running · steps 4/11 · 6 running")
        self.assertTrue(lines[1].startswith("✳ orchestrator"), lines[1])
        branches = [line for line in lines if line.startswith(("├─▸", "╰─▸"))]
        self.assertEqual(len(branches), 5)  # at most five agent rows, then the idle count
        self.assertIn("✳ impl-claude", text)
        self.assertIn("r5 ↺ STALLED", text)
        self.assertIn("⇄ reviewer", text)
        self.assertIn("● shell python3 -m unittest", text)  # the live tool call from the telemetry
        self.assertIn("╰─ +9 idle", text)
        flow = [line for line in lines if line.startswith("Flow")]
        self.assertEqual(len(flow), 1)
        self.assertIn("[✓ n1, n2] ──▶", flow[0])
        self.assertIn("[▶ n6 STALLED]", text)
        self.assertIn("[✗ n9 !2]", text)
        self.assertLessEqual(len(lines), 12)

    def test_fits_every_width_with_no_escape_and_ascii_when_asked(self):
        snaps = (demo_snapshot(AT), delegation_snapshot(seats=24), trouble_snapshot(), snapshot(),
                 Snapshot(now=NOW, roster=[], root=None, sessions=[], graphs=[]))
        for snap in snaps:
            for width in (20, 40, 56, 80, 110, 140):
                for unicode in (True, False):
                    with self.subTest(width=width, unicode=unicode, task=getattr(snap.graphs[0], "task", None)
                                      if snap.graphs else None):
                        text = view.compact_graph(snap, width=width, unicode=unicode)
                        self.assertNotIn("\x1b", text)
                        self.assertTrue(all(len(line) <= width for line in text.splitlines()), text)
                        if not unicode:
                            self.assertEqual(non_ascii(text), [], text)
                            self.assertEqual(text.encode("ascii").decode("ascii"), text)
        ascii = view.compact_graph(demo_snapshot(AT), width=100, unicode=False)
        self.assertIn("+-> A impl-claude", ascii)
        self.assertIn("Flow  [v n1, n2] --> [v n3]", ascii)

    def test_idle_and_empty_snapshots(self):
        text = view.compact_graph(Snapshot(now=NOW, roster=[], root=None, sessions=[], graphs=[]))
        self.assertEqual(text.splitlines()[0], "no active graph · all idle")
        self.assertIn("no hub session", text)
        quiet = snapshot()
        for s in quiet.sessions:
            s.busy = False
        idle = view.compact_graph(quiet)
        self.assertIn("all idle", idle.splitlines()[0])
        self.assertNotIn("├─▸", idle)

    def test_motion_is_left_out_and_data_text_is_made_safe(self):
        a, b = demo_snapshot(AT), demo_snapshot(AT)
        b.now = AT + 0.5  # the animation clock moves: the text does not
        self.assertEqual(view.compact_graph(a), view.compact_graph(b))
        snap = demo_snapshot(AT)
        snap.graphs[0].task = "evil\x1b[31mtask\x07"
        text = view.compact_graph(snap)
        self.assertNotIn("\x1b", text)
        self.assertNotIn("\x07", text)
        self.assertIn("evil", text)

    def test_seats_and_selection_brief(self):
        text = view.compact_graph(delegation_snapshot(seats=9), width=100)
        self.assertIn("9/9 seats", text)
        target, question = view.selection_brief(demo_snapshot(AT), ViewState(focus="graph", scroll=10))
        self.assertEqual(target, "agent impl-claude")
        self.assertIn("open steps: n6 running r5", question)
        self.assertIn("Live graph (compact):\nadd-rate-limit . running", question)  # the ASCII card
        index = items_of(demo_snapshot(AT)).index(("task", "n9"))
        target, question = view.selection_brief(demo_snapshot(AT), ViewState(focus="graph", scroll=index))
        self.assertEqual(target, "step n9")
        self.assertIn("step n9 [", question)
        self.assertIn("marks:", question)
        self.assertLessEqual(len(question), 3800)
        self.assertIsNone(view.selection_brief(Snapshot(now=NOW, roster=[], root=None, sessions=[], graphs=[]),
                                               ViewState(focus="graph")))


class GraphModes(unittest.TestCase):
    def test_active_only_keeps_working_agents_and_open_steps_in_stable_order(self):
        snap = demo_snapshot(AT)
        every = items_of(snap)
        active = items_of(snap, active_only=True)
        self.assertEqual(active, [item for item in every if item in active])  # a subset, in the same order
        agents = [name for kind, name in active if kind == "agent"]
        self.assertEqual(agents, ["orchestrator", "explorer", "impl-openai", "impl-claude", "designer", "verifier"])
        steps = [name for kind, name in active if kind == "task"]
        self.assertEqual(steps, ["n5", "n6", "n7", "n8", "n9", "n10", "n11"])  # every step not passed
        _, text = graph_frame(snap, ViewState(focus="graph", active_only=True))
        self.assertIn("7 Graph · active", text)
        self.assertIn("Live agents · active only", text)
        self.assertNotIn("researcher", text)
        self.assertNotIn(" n1 ", text)
        self.assertIn("Task dependency DAG · open steps", text)

    def test_active_only_without_active_work_says_so(self):
        snap = demo_snapshot(AT)
        for n in snap.graphs[0].nodes:
            n.status, n.stalled = "passed", False
        for s in [snap.root] + list(snap.sessions):
            s.busy = False
        _, text = graph_frame(snap, ViewState(focus="graph", active_only=True), width=140)
        self.assertIn("no working, quiet or stuck agent · f shows all", text)
        self.assertIn("every step passed · 11/11 · f shows them all", text)

    def test_dag_zoom_is_the_dag_alone(self):
        snap = demo_snapshot(AT)
        items = items_of(snap, graph_mode="dag")
        self.assertEqual(items, [("task", f"n{i}") for i in range(1, 12)])
        _, text = graph_frame(snap, ViewState(focus="graph", graph_mode="dag", scroll=5, inspect=True), width=140)
        self.assertIn("7 Graph · dag", text)
        self.assertNotIn("Live agents", text)
        self.assertIn("Inspect n6", text)
        self.assertEqual(items_of(snap, graph_mode="dag", active_only=True),
                         [("task", f"n{i}") for i in range(5, 12)])

    def test_topology_items_and_frames(self):
        snap = demo_snapshot(AT)
        items = items_of(snap, graph_mode="topology")
        self.assertEqual(items, [item for item in items_of(snap) if item[0] == "agent"])
        self.assertEqual(items_of(snap, graph_mode="topology", active_only=True)[1:],
                         [("agent", n) for n in ("explorer", "impl-openai", "impl-claude", "designer", "verifier")])
        for width, height in ((110, 36), (80, 24)):
            with self.subTest(width=width):
                canvas, text = graph_frame(snap, ViewState(focus="graph", graph_mode="topology"), width, height)
                lines = text.splitlines()
                self.assertIn("7 Graph · topology", lines[2])
                hub = line_with(text, "✳ orchestrator ◉")
                self.assertTrue(set(hub) & BRAILLE, hub)  # the spokes leave the hub in Braille
                self.assertIn("● 6 running", text)
                for name in ("explorer", "impl-claude", "verifier", "reviewer"):
                    self.assertIn(f" {name}", text)
                self.assertTrue(sum(ch in BRAILLE for ch in text) > 80)
                self.assertTrue(all(len(line) <= width for line in lines))
                self.assertIn("r5 ↺ STALLED", line_with(text, "✳ impl-claude"))
        _, text = graph_frame(snap, ViewState(focus="graph", graph_mode="topology", scroll=10, inspect=True),
                              width=140, height=40)
        self.assertIn("Inspect impl-claude", text)
        self.assertIn("▸● ✳ impl-claude", text)  # the selection shows without colour too

    def test_labels_sit_clear_of_the_spokes(self):
        snap = demo_snapshot(AT)
        for width, height in ((110, 36), (80, 24), (140, 40)):
            _, text = graph_frame(snap, ViewState(focus="graph", graph_mode="topology"), width, height)
            for line in text.splitlines()[3:-2]:
                match = re.search(r"[●◌○] [✳⬡✦○] (\S+)", line)
                if match:
                    label = line[match.start():].rstrip("│ ")
                    self.assertFalse(set(label) & BRAILLE, f"a spoke crosses {label!r}")

    def test_a_council_sits_in_a_semicircle_of_seats(self):
        canvas, text = graph_frame(delegation_snapshot(seats=9), ViewState(focus="graph", graph_mode="topology"))
        lines = text.splitlines()
        self.assertIn("◆ 9/9", text)
        caption = next(i for i, line in enumerate(lines) if "◆ 9/9" in line)
        column = lines[caption].index("◆")
        self.assertIn("council", lines[caption + 1][column - 6: column + 12])
        seats = [(y, x) for y, line in enumerate(lines[:caption + 1]) for x, ch in enumerate(line)
                 if ch in "✳⬡✦" and x > column - 30 and y >= 3]
        self.assertEqual(len(seats), 9)
        top = min(y for y, _ in seats)
        self.assertLess(top, caption - 2)  # the arc rises above the rostrum
        left, right = min(x for _, x in seats), max(x for _, x in seats)
        self.assertLess(left, column - 8)
        self.assertGreater(right, column + 8)
        feet = [x for y, x in seats if y >= caption - 1]
        self.assertTrue(any(x < column for x in feet) and any(x > column for x in feet), seats)
        self.assertTrue(set("".join(lines[top:caption + 1])) & BRAILLE)
        two_rows = graph_frame(delegation_snapshot(seats=14), ViewState(focus="graph", graph_mode="topology"))[1]
        self.assertIn("◆ 14/14", two_rows)

    def test_twenty_four_seats_are_grouped_by_provider(self):
        for width, height in ((110, 36), (80, 24)):
            with self.subTest(width=width):
                _, text = graph_frame(delegation_snapshot(seats=24), ViewState(focus="graph", graph_mode="topology"),
                                      width, height)
                for mark in ("✳×8", "⬡×8", "✦×8"):
                    self.assertIn(mark, text)
                self.assertIn("◆ 24/24", text)
        narrow = graph_frame(delegation_snapshot(seats=24), ViewState(focus="graph", graph_mode="topology"), 60, 20)[1]
        self.assertRegex(line_with(narrow, "✳ council"), r"● 24/24.*\[24( seats)?\]")  # no room for the semicircle
        self.assertNotIn("◆ 24/24", narrow)

    def test_packets_move_along_busy_spokes(self):
        a = graph_frame(demo_snapshot(AT), ViewState(focus="graph", graph_mode="topology"))[0]
        snap = demo_snapshot(AT)
        snap.now = AT + 0.8
        b = graph_frame(snap, ViewState(focus="graph", graph_mode="topology"))[0]
        packets = lambda c: {(x, y) for y, row in enumerate(c.rows) for x, cell in enumerate(row)  # noqa: E731
                             if cell.fg == view.PACKET and cell.ch in BRAILLE}
        self.assertTrue(packets(a))
        self.assertNotEqual(packets(a), packets(b))

    def test_many_agents_scroll_with_the_selection(self):
        snap = demo_snapshot(AT)
        last = len(items_of(snap, graph_mode="topology")) - 1
        canvas, text = graph_frame(snap, ViewState(focus="graph", graph_mode="topology", scroll=last), 80, 14)
        self.assertIn("reviewer", text)
        self.assertIn("above", text)
        self.assertEqual(canvas.scroll, last)


class GraphAscii(unittest.TestCase):
    def test_every_tab_and_mode_is_pure_ascii(self):
        states = [ViewState(focus=p) for p in PANELS] + [
            ViewState(focus="graph", graph_mode=m, active_only=a, inspect=i, scroll=s)
            for m in ("both", "dag", "topology") for a in (False, True) for i in (False, True) for s in (0, 3)]
        side = {"sidechat": {"target": "agent impl-claude", "status": "ready", "text": "n6 loops → fix it", "updated": 1}}
        for snap in (demo_snapshot(AT), delegation_snapshot(seats=9), delegation_snapshot(seats=24)):
            for width, height in ((110, 36), (80, 24), (40, 12)):
                for state in states:
                    with self.subTest(width=width, state=state):
                        canvas = view.render(snap, width, height, source="live", hint=FOOTER_HINT, state=state,
                                             telemetry={**RICH, **side}, ascii=True)
                        out = "\n".join(canvas.rows_ansi(color=False))
                        self.assertEqual(out.encode("utf-8"), out.encode("ascii", "strict"))
                        self.assertNotIn("?", out.replace("? help", ""))  # every glyph has its ASCII shape

    def test_no_text_is_cut_mid_word_at_any_width(self):
        original = view._clip_segments
        cut = []

        def spy(segs, width):
            text = "".join(view._s(seg[0]) for seg in segs)
            if len(text) > width and text[width:].strip():
                cut.append((width, text))
            return original(segs, width)

        states = [ViewState(focus="graph", graph_mode=m, active_only=a, inspect=i)
                  for m in ("both", "dag", "topology") for a in (False, True) for i in (False, True)]
        states.append(ViewState(focus="usage"))
        with mock.patch.object(view, "_clip_segments", spy):
            for snap in (demo_snapshot(AT), delegation_snapshot(seats=24)):
                for width in (40, 56, 80, 100, 110, 140):
                    for state in states:
                        view.render(snap, width, 36, source="live", hint=FOOTER_HINT, state=state,
                                    telemetry={**RICH, "activity": ACTIVITY})
        self.assertEqual(cut[:3], [])


class UsageBraille(unittest.TestCase):
    def chart(self, values, width=40, height=3, ascii=False):
        days = [f"2026-11-{d:02}" for d in range(26, 31)] + [f"2026-12-{d:02}" for d in range(1, 10)]
        return view._chart("14d Spend", values, days[: len(values)], width, height, lambda v: f"${v:,.0f}",
                           view.WORK, "x", ascii=ascii)

    def test_four_levels_a_row_and_two_samples_a_cell(self):
        rows = self.chart([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 12], width=40, height=3)
        plot = ["".join(view._seg(seg)[0] for seg in row) for row in rows[1:4]]
        self.assertTrue(all(len(line) <= 40 for line in plot), plot)
        self.assertEqual(len(plot[0]), 40)
        heights = []
        for col in range(34):
            lit = 0
            for r, line in enumerate(plot):
                ch = line[col]
                if ch in BRAILLE:
                    bits = ord(ch) - 0x2800
                    lit = max(lit, max((2 - r) * 4 + (4 - py) for px in (0, 1) for py in range(4)
                                       if bits & view._BRAILLE_BITS[px][py]))
            heights.append(lit)
        self.assertEqual(max(heights), 12)  # 3 rows x 4 dots: 12 levels
        self.assertGreater(len(set(heights)), 8)  # a smooth ramp, not three coarse steps
        self.assertEqual(heights, sorted(heights))
        self.assertIn("$12", plot[0])
        self.assertIn("$0", plot[2])

    def test_missing_days_are_gaps_and_the_dates_stay(self):
        rows = self.chart([5, None, None, 5, 0, 5, 5, 5, 5, 5, 5, 5, 5, 5], width=60, height=4)
        plot = ["".join(view._seg(seg)[0] for seg in row) for row in rows[1:5]]
        self.assertIn("——", plot[-1])
        self.assertNotIn("—", "".join(plot[:-1]))
        dates = "".join(view._seg(seg)[0] for seg in rows[5])
        self.assertTrue(dates.startswith("Nov 26") and dates.rstrip().endswith("Dec 09"), dates)
        ascii = self.chart([5, None, None, 5, 0, 5, 5, 5, 5, 5, 5, 5, 5, 5], width=60, height=4, ascii=True)
        text = "".join(view._seg(seg)[0] for row in ascii for seg in row)
        self.assertEqual(non_ascii(text), [])
        self.assertIn("--", text)
        self.assertIn("#", text)

    def test_usage_tab_charts_in_braille_and_ascii(self):
        for width in (40, 80, 110, 140):
            with self.subTest(width=width):
                text = text_of(view.render(demo_snapshot(AT), width, 60, source="live", hint=FOOTER_HINT,
                                           state=ViewState(focus="usage"), telemetry=RICH))
                self.assertTrue(set(text) & BRAILLE)
                self.assertFalse(set("▁▂▃▄▅▆▇") & set(text))
                self.assertIn("Nov 26", text)
                self.assertIn("Dec 09", text)
                self.assertTrue(all(len(line) <= width for line in text.splitlines()))
                ascii = "\n".join(view.render(demo_snapshot(AT), width, 60, source="live", hint=FOOTER_HINT,
                                              state=ViewState(focus="usage"), telemetry=RICH,
                                              ascii=True).rows_ansi(color=False))
                self.assertEqual(non_ascii(ascii), [])
                self.assertNotIn("?", ascii.replace("? help", ""))


class SideChatDrawer(unittest.TestCase):
    def drawer(self, side, focus="graph", width=140):
        state = ViewState(focus=focus, scroll=10, inspect=True)
        return text_of(view.render(demo_snapshot(AT), width, 44, source="live", hint=FOOTER_HINT, state=state,
                                   telemetry={"sidechat": side}))

    def test_asking_then_the_wrapped_reply(self):
        text = self.drawer({"target": "agent impl-claude", "status": "asking", "text": "", "updated": 1})
        self.assertIn("── Side Chat · agent impl-claude", text)
        self.assertIn("asking sidechat…", text)
        reply = "n6 repeats the same failing test. " * 8 + "\nNext: give it to impl-hard."
        text = self.drawer({"target": "agent impl-claude", "status": "ready", "text": reply, "updated": 2})
        self.assertNotIn("asking sidechat", text)
        self.assertIn("Next: give it to impl-hard.", text)
        self.assertIn("Inspect impl-claude", text)
        for width in (140, 80):
            lines = self.drawer({"target": "agent impl-claude", "status": "ready", "text": reply * 5}, width=width)
            self.assertTrue(all(len(line) <= width for line in lines.splitlines()))
            self.assertIn("…", lines)  # capped at SIDE_LINES

    def test_errors_and_the_demo_hint_and_only_on_the_graph_tab(self):
        text = self.drawer({"target": "step n6", "status": "error", "text": "side chat: refused"})
        self.assertIn("side chat: refused", text)
        text = self.drawer({"target": "step n6", "status": "demo", "text": "not asked in --demo"})
        self.assertIn("not asked in --demo", text)
        self.assertNotIn("Side Chat", self.drawer({"target": "x", "status": "ready", "text": "hi"}, focus="agents"))
        self.assertNotIn("Side Chat", self.drawer("junk"))


class Polish(unittest.TestCase):
    """Prose cut at a word, one meaning per count, ASCII legend glyphs that never share a character, and busy
    topology spokes that keep their amber where they meet idle ones."""

    def test_prose_is_cut_at_a_word_with_no_space_before_the_ellipsis(self):
        self.assertEqual(view._short_prose("Map every public route handler", 12), "Map every…")
        self.assertEqual(view._short_prose("Choose the algorithm", 12), "Choose the…")
        self.assertEqual(view._short_prose("Choose  the  algorithm", 13), "Choose  the…")  # no stranded space
        self.assertEqual(view._short_prose("ab cdefghijklmnop", 10), "ab cdefgh…")  # the last space is too early
        self.assertEqual(view._short_prose("supercalifragilistic", 8), "superca…")
        self.assertEqual(view._short_prose("fits", 8), "fits")
        self.assertEqual(view._short_prose("long words", 1), "…")
        self.assertEqual(view._short_prose("long words", 0), "")
        self.assertEqual(view._short("impl-claude-long-name", 8), "impl-cl…")  # ids keep the hard cut

    def test_goals_in_the_tables_end_on_a_whole_word(self):
        snap = demo_snapshot(AT)
        goals = [n.goal for n in snap.graphs[0].nodes if n.goal]
        seen = 0
        for state in (ViewState(), ViewState(focus="tasks"), ViewState(focus="graph")):
            for width in (80, 110, 140):
                text = text_of(view.render(snap, width, 36, source="live", hint=FOOTER_HINT, state=state))
                for goal in goals:
                    for match in re.finditer(re.escape(goal[:10]) + r"[^…│]*…", text):
                        cut = match.group(0)[:-1]
                        with self.subTest(state=state.focus, width=width, cut=cut):
                            seen += 1
                            self.assertFalse(cut.endswith(" "), cut)
                            self.assertTrue(goal.startswith(cut), cut)
                            self.assertEqual(goal[len(cut)], " ", f"{cut!r} breaks a word of {goal!r}")
        self.assertGreater(seen, 0)

    def test_graph_counts_agents_working_beside_the_sessions_running(self):
        _, text = graph_frame(demo_snapshot(AT), ViewState(focus="graph"), 110, 36)
        self.assertIn("6 running", text.splitlines()[2])  # sessions, the hub's among them
        self.assertIn("5 agents working", line_with(text, "Live agents"))
        self.assertNotRegex(line_with(text, "Live agents"), r"  \d+ working")

    def test_ascii_legend_glyphs_never_share_a_character(self):
        glyphs = []
        for legend in (view.LEGEND_TASKS, view.LEGEND_ROSTER, view.LEGEND_PROVIDERS):
            for text, _ in legend:
                mark = text.split()[0] if text.split() else ""
                if len(mark) == 1 and mark not in glyphs:
                    glyphs.append(mark)
        self.assertGreaterEqual(len(glyphs), 12, glyphs)
        mapped = {g: view._ascii(g) for g in glyphs}
        self.assertTrue(all(0x20 < ord(ch) < 0x7F and ch != "?" for ch in mapped.values()), mapped)
        self.assertEqual(len(set(mapped.values())), len(mapped), mapped)
        for glyph in ("✳", "⬡", "✦"):  # a provider never reads as busy (*), idle (o) or a corner (+ is Gemini's)
            self.assertNotIn(view._ascii(glyph), ("*", "o", "O"), glyph)

    def test_idle_spokes_are_muted_and_busy_spokes_stay_amber_where_they_meet(self):
        canvas, _ = graph_frame(demo_snapshot(AT), ViewState(focus="graph", graph_mode="topology", scroll=3), 110, 36)
        hx, hy = next((x, y) for y, row in enumerate(canvas.rows) for x, cell in enumerate(row) if cell.ch == "◉")
        spokes = [cell.fg for row in canvas.rows for cell in row if cell.ch in BRAILLE]
        self.assertIn(view.RULE, spokes)  # the idle ones
        self.assertIn(view.WORK, spokes)
        self.assertIn(view.PACKET, spokes)
        near = [canvas.rows[y][x].fg for y in (hy - 1, hy, hy + 1) for x in (hx + 1, hx + 2)
                if canvas.rows[y][x].ch in BRAILLE]
        self.assertTrue(near)
        self.assertTrue(set(near) <= {view.WORK, view.PACKET}, near)  # an idle spoke never paints over a busy one


# --- the CLI parity pack: mode badge, needs-attention strip, burn rate, hand-offs, timeline, split diff ------------

PARITY_WIDTHS = (40, 56, 79, 80, 99, 100, 109, 110, 125, 140)
SPEND = {"rate": 25.2, "limit": 20.0, "spent": 7.36}  # $25.20/hr -> $0.42/min; $12.64 left -> about 30 minutes
PARITY = {**RICH, "mode": {"mode": "auto", "preset": "normal"}, "spend": SPEND, "diff": lambda *a: DIFF,
          "activity": ACTIVITY}


def parity_rows(snap, width, state=ViewState(), telemetry=PARITY, height=30, ascii=False):
    return view.render(snap, width, height, source="live", hint=FOOTER_HINT, state=state, telemetry=telemetry,
                       ascii=ascii).rows_ansi(color=False)


def timed_snapshot():
    """A small graph with timestamps: two parallel lanes after a plan, one reworked, one dispatched late, a check
    that sends findings back to the reworked lane, and a join. Every step is owned by its own agent."""
    t0 = NOW - 1200

    def node(nid, agent, status, deps=(), start=None, end=None, attempts=1, **extra):
        n = Node(id=nid, type=extra.pop("type", "implement"), agent=agent, goal=f"goal of {nid}", status=status,
                 depends_on=list(deps), attempts=attempts, started=None if start is None else t0 + start,
                 finished=None if end is None else t0 + end)
        for key, value in extra.items():
            setattr(n, key, value)
        return n

    nodes = [node("p1", "orchestrator", "passed", (), 0, 60, type="decision"),
             node("a1", "impl-claude", "passed", ("p1",), 62, 700, attempts=3,
                  artifacts=[Artifact("spec", "out/a1/r2/spec.md", 2)]),
             node("b1", "impl-openai", "passed", ("p1",), 300, 500),
             node("v1", "verifier", "passed", ("a1",), 710, 800, attempts=3, type="gate", verdict="confirmed",
                  feedback_to=["a1"]),
             node("j1", "orchestrator", "running", ("v1", "b1"), 805, None, type="join"),
             node("h1", "user", "pending", ("j1",), type="human")]
    graph = TaskGraph(path="g.json", task="timed", goal="g", status="running", created=t0, updated=NOW - 5, nodes=nodes)
    return Snapshot(now=NOW, root=None, sessions=[], graphs=[graph])


def untimed_snapshot():
    nodes = [Node(id="a", type="implement", agent="x", goal="first", status="passed"),
             Node(id="b", type="implement", agent="y", goal="second", status="running", depends_on=["a"]),
             Node(id="c", type="check", agent="z", goal="third", status="pending", depends_on=["b"], feedback_to=["a"])]
    graph = TaskGraph(path="g.json", task="plain", goal="g", status="running", created=None, updated=None, nodes=nodes)
    return Snapshot(now=NOW, root=None, sessions=[], graphs=[graph])


def cycle_snapshot():
    """A malformed graph: c1 and c2 depend on each other; c2 also sends feedback to c1."""
    nodes = [Node(id="c1", type="implement", agent="x", goal="one", status="running", depends_on=["c2"],
                  started=NOW - 300),
             Node(id="c2", type="implement", agent="y", goal="two", status="passed", depends_on=["c1"],
                  started=NOW - 600, finished=NOW - 400, feedback_to=["c1"])]
    graph = TaskGraph(path="g.json", task="loop", goal="g", status="running", created=NOW - 700, updated=NOW, nodes=nodes)
    return Snapshot(now=NOW, root=None, sessions=[], graphs=[graph])


def attention_snapshot(**kinds):
    """One step of each kind asked for: stalled, failed, a ready human gate, or a busy step on its fifth try."""
    nodes = [Node(id="ok", type="implement", agent="impl", goal="done", status="passed")]
    if kinds.get("stalled"):
        nodes.append(Node(id="st", type="implement", agent="impl", goal="loops", status="running", stalled=True))
    if kinds.get("failed"):
        nodes.append(Node(id="fa", type="check", agent="impl", goal="broke", status="failed"))
    if kinds.get("human"):
        nodes.append(Node(id="hu", type="human", agent="user", goal="approve", status="pending", depends_on=["ok"]))
    if kinds.get("blocked_human"):
        nodes.append(Node(id="hb", type="human", agent="user", goal="later", status="pending", depends_on=["wip"]))
        nodes.append(Node(id="wip", type="implement", agent="impl", goal="wip", status="running"))
    if kinds.get("retries"):
        nodes.append(Node(id="re", type="implement", agent="impl", goal="again", status="running", attempts=5))
    graph = TaskGraph(path="g.json", task="t", goal="g", status="running", created=NOW - 900, updated=NOW, nodes=nodes)
    return Snapshot(now=NOW, root=None, sessions=[], graphs=[graph])


def ctx_with(telemetry, snap=None):
    return view._context(snap or demo_snapshot(AT), "live", FOOTER_HINT, ViewState(), telemetry)


class BurnRate(unittest.TestCase):
    def test_rate_over_sixty_and_the_minutes_to_the_cap(self):
        burn = view._burn(ctx_with({"spend": SPEND}))
        self.assertAlmostEqual(burn["per_min"], 0.42)
        self.assertAlmostEqual(burn["cap"], (20.0 - 7.36) / 0.42)
        self.assertFalse(burn["over"])
        self.assertEqual(view._burn_words(burn), "≈$0.42/min · cap ~30m")
        self.assertEqual(view._burn_words(view._burn(ctx_with({"spend": {"rate": 25.2}}))), "≈$0.42/min")

    def test_zero_missing_or_impossible_rates_are_none_never_nan(self):
        for rate in (0, 0.0, -3.0, None, "4.2", True, float("nan"), float("inf"), float("-inf")):
            with self.subTest(rate=rate):
                burn = view._burn(ctx_with({"spend": {"rate": rate, "limit": 20.0, "spent": 1.0}}))
                self.assertIsNone(burn["per_min"])
                self.assertIsNone(burn["cap"])
                self.assertEqual(view._burn_words(burn), "—")
        self.assertIsNone(view._burn(ctx_with({})))
        self.assertIsNone(view._burn(ctx_with({"spend": "junk"})))

    def test_over_cap_once_the_spend_reaches_the_limit(self):
        for spend in ({"rate": 6.0, "limit": 5.0, "spent": 5.0}, {"rate": None, "limit": 5.0, "total": 9.0},
                      {"rate": 1.0, "limit": 5.0, "chat": 3.0, "workers": 2.5}):
            with self.subTest(spend=spend):
                burn = view._burn(ctx_with({"spend": spend}))
                self.assertTrue(burn["over"])
                self.assertEqual(view._burn_words(burn), "over cap")
        # no limit (or a zero one) is never over; the spend falls back to the sessions' own cost
        self.assertFalse(view._burn(ctx_with({"spend": {"rate": 6.0, "limit": 0, "spent": 99.0}}))["over"])
        self.assertAlmostEqual(view._burn(ctx_with({"spend": {"rate": 6.0, "limit": 100.0}}))["spent"], 7.36, places=2)

    def test_time_to_cap_words(self):
        self.assertEqual(view._cap_text(0.4), "cap <1m")
        self.assertEqual(view._cap_text(18.2), "cap ~18m")
        self.assertEqual(view._cap_text(65), "cap ~1h 05m")
        self.assertEqual(view._cap_text(900), "cap >10h")
        self.assertEqual(view._per_min_text(0.001), "≈<$0.01/min")
        self.assertEqual(view._per_min_text(12.345), "≈$12.3/min")

    def test_kpi_strip_shows_the_rate_and_the_cap_by_width(self):
        wide = parity_rows(demo_snapshot(AT), 140)[1]
        self.assertIn("≈$0.42/min · cap ~30m", wide)
        mid = parity_rows(demo_snapshot(AT), 100)[1]
        self.assertIn("≈$0.42/min", mid)
        self.assertNotIn("cap ~", mid)
        over = parity_rows(demo_snapshot(AT), 80, telemetry={**PARITY, "spend": {"rate": 1.0, "limit": 5.0, "spent": 6.0}})
        self.assertIn("over cap", over[1])
        self.assertNotIn("≈", over[1])
        self.assertNotIn("≈", parity_rows(demo_snapshot(AT), 140, telemetry=TELEMETRY)[1])
        self.assertNotIn("≈", parity_rows(demo_snapshot(AT), 140, telemetry={**PARITY, "spend": {"rate": 0}})[1])

    def test_burn_chips_are_whole_at_every_width(self):
        ctx = view._context(demo_snapshot(AT), "live", FOOTER_HINT, ViewState(), PARITY)
        whole = {"".join(view._seg(seg)[0] for seg in chip[2]).strip() for chip in view._kpi_chips(ctx, 140)}
        for width in PARITY_WIDTHS:
            with self.subTest(width=width):
                strip = parity_rows(demo_snapshot(AT), width)[1]
                self.assertLessEqual(len(strip), width)
                for piece in (p.strip() for p in strip.strip().split(" · ")):
                    self.assertIn(piece, whole, strip)

    def test_usage_summary_says_the_burn_or_a_dash(self):
        text = "\n".join(parity_rows(demo_snapshot(AT), 110, ViewState(focus="usage"), height=40))
        self.assertIn("Burn (last 30m)  ≈$0.42/min · cap ~30m · $7.36 of $20.00 limit", text)
        for telemetry in (None, RICH, {**RICH, "spend": {"rate": 0, "limit": None}}):
            with self.subTest(telemetry=telemetry is None):
                dash = "\n".join(parity_rows(demo_snapshot(AT), 110, ViewState(focus="usage"), telemetry, height=40))
                self.assertIn("Burn (last 30m)  —", dash)
        over = "\n".join(parity_rows(demo_snapshot(AT), 110, ViewState(focus="usage"),
                                     {**RICH, "spend": {"rate": 3.0, "limit": 5.0, "spent": 6.0}}, height=40))
        self.assertIn("Burn (last 30m)  over cap · $6.00 of $5.00 limit", over)


class ModeBadge(unittest.TestCase):
    def test_full_badge_from_110_short_from_80_none_below(self):
        for width in PARITY_WIDTHS:
            with self.subTest(width=width):
                top = parity_rows(demo_snapshot(AT), width, ViewState(focus="tasks"))[0]
                self.assertLessEqual(len(top), width)
                self.assertIn("Tasks", top)  # the active tab keeps its name
                if width >= 110:
                    self.assertIn("[Auto·normal]", top)
                elif width >= 80:
                    self.assertIn("[Auto]", top)
                    self.assertNotIn("normal", top)
                else:
                    self.assertNotIn("[", top)
                if width >= 80:
                    self.assertIn("LIVE", top)  # the live state stays beside the badge

    def test_ask_unknown_preset_and_no_mode(self):
        ask = parity_rows(demo_snapshot(AT), 140, telemetry={**PARITY, "mode": {"mode": "ask"}})[0]
        self.assertIn("[Ask]", ask)
        self.assertIn("[Ask·fast]", parity_rows(demo_snapshot(AT), 140, telemetry={**PARITY, "mode": "ask",
                                                                                      "setup": {"preset": "fast"}})[0])
        for mode in (None, "junk", {"mode": "maybe"}, 3):
            with self.subTest(mode=mode):
                self.assertNotIn("[", parity_rows(demo_snapshot(AT), 140, telemetry={**PARITY, "mode": mode})[0])
        self.assertNotIn("[", parity_rows(demo_snapshot(AT), 140, telemetry=None)[0])

    def test_badge_is_read_only_and_ascii(self):
        rows = parity_rows(demo_snapshot(AT), 110, ascii=True)
        self.assertIn("[Auto.normal]", rows[0])
        self.assertFalse(hasattr(view, "set_mode"))


class NeedsAttention(unittest.TestCase):
    def strip(self, snap, width=110, state=ViewState()):
        return parity_rows(snap, width, state, telemetry=TELEMETRY)[2]

    def test_fires_on_stalled_failed_and_a_ready_human_gate(self):
        for kind, word in (("stalled", "st STALLED"), ("failed", "fa FAILED"), ("human", "hu NEEDS YOU")):
            with self.subTest(kind=kind):
                for state in (ViewState(), ViewState(focus="tasks")):
                    row = self.strip(attention_snapshot(**{kind: True}), state=state)
                    self.assertIn(" ! ", row)
                    self.assertIn(word, row)
                    self.assertIn("press !", row)

    def test_quiet_for_retries_alone_and_for_a_gate_that_is_not_ready(self):
        for kinds in ({"retries": True}, {"blocked_human": True}, {}):
            with self.subTest(kinds=kinds):
                for state in (ViewState(), ViewState(focus="tasks")):
                    row = self.strip(attention_snapshot(**kinds), state=state)
                    self.assertNotIn("press !", row)
                    self.assertNotIn(" ! ", row)

    def test_quiet_for_a_skipped_or_cancelled_human_gate(self):
        for status in ("skipped", "cancelled", "passed"):
            with self.subTest(status=status):
                snap = attention_snapshot(human=True)
                gate = next(n for n in snap.graphs[0].nodes if n.id == "hu")
                gate.status = status
                self.assertEqual(view._urgent(view._context(snap, "", "", ViewState())), [])
                for state in (ViewState(), ViewState(focus="tasks")):
                    row = self.strip(snap, state=state)
                    self.assertNotIn("press !", row)
                    self.assertNotIn("NEEDS YOU", row)
        for status in ("pending", "blocked", "running", "returned", "open", ""):  # still waiting: it needs you
            with self.subTest(status=status):
                snap = attention_snapshot(human=True)
                next(n for n in snap.graphs[0].nodes if n.id == "hu").status = status
                self.assertIn("hu NEEDS YOU", self.strip(snap))

    def test_the_demo_names_its_stalled_and_failed_steps(self):
        row = self.strip(demo_snapshot(AT))
        self.assertIn("n6 STALLED · n9 FAILED · press !", row)
        self.assertTrue(row.startswith("╭─ Live Graph"))  # the title and the right note stay whole
        self.assertIn("v full graph", row)
        alert = view._urgent(view._context(demo_snapshot(AT), "", "", ViewState()))
        self.assertEqual([(n.id, word) for n, word, _ in alert], [("n6", "STALLED"), ("n9", "FAILED")])

    def test_the_strip_fits_whole_at_every_width_and_only_where_it_belongs(self):
        snap = attention_snapshot(stalled=True, failed=True, human=True)
        texts = {"".join(view._seg(seg)[0] for seg in variant).strip()
                 for variant in view._alert_variants(view._urgent(view._context(snap, "", "", ViewState())))}
        for width in PARITY_WIDTHS:
            for state in (ViewState(), ViewState(focus="tasks"), ViewState(inspect=True)):
                with self.subTest(width=width, state=state):
                    row = self.strip(snap, width, state)
                    self.assertLessEqual(len(row), width)
                    if "!" in row:
                        found = [t for t in texts if t in row]
                        self.assertTrue(found, row)
        for state in (ViewState(focus="usage"), ViewState(focus="tasks", jump=1), ViewState(help=True)):
            with self.subTest(state=state):
                self.assertNotIn("press !", self.strip(snap, 140, state))

    def test_strip_colours_are_crimson_and_sand(self):
        canvas = view.render(attention_snapshot(stalled=True, human=True), 140, 30, source="live", hint=FOOTER_HINT,
                             state=ViewState(), telemetry=TELEMETRY)
        row = canvas.rows[2]
        text = "".join(cell.ch for cell in row)
        self.assertEqual(row[text.index("STALLED")].fg, view.FAIL)
        self.assertEqual(row[text.index("NEEDS YOU")].fg, view.WARN)
        self.assertEqual(row[text.index(" ! ") + 1].bg, view.FAIL)


class Handoffs(unittest.TestCase):
    def drawer(self, snap, state, width=140, height=60, telemetry=None):
        return "\n".join(parity_rows(snap, width, state, telemetry if telemetry is not None else TELEMETRY, height))

    def test_task_drawer_shows_inputs_feeds_feedback_and_rounds(self):
        items = [n.id for n in view._task_items(view._context(demo_snapshot(AT), "", "", ViewState()))]
        text = self.drawer(demo_snapshot(AT), ViewState(focus="tasks", scroll=items.index("n6"), inspect=True))
        self.assertIn("Handoff & Contracts", text)
        self.assertIn("inputs    ✓ n3 (oracle)", text)
        self.assertRegex(text, r"reads     n3:decision r1  n9:findings r1")
        self.assertIn("feeds     ○ n8 (orchestrator)", text)
        self.assertIn("feedback  ⇄ ✗ n9 (reviewer) · REFUTED", text)
        self.assertIn("rounds    r1 → r2 → r3 → r4 → r5  REFUTED by n9", text)
        self.assertLess(text.index("Handoff & Contracts"), text.index("── Evidence"))  # right above the evidence
        n3 = self.drawer(demo_snapshot(AT), ViewState(focus="tasks", scroll=items.index("n3"), inspect=True))
        self.assertIn("inputs    ✓ n1 (explorer)  ✓ n2 (researcher)", n3)
        self.assertIn("↺ → n1 (explorer)", n3)
        self.assertIn("out decision r1", n3)

    def test_rounds_verdicts_and_artifact_revisions(self):
        snap = timed_snapshot()
        items = [n.id for n in view._task_items(view._context(snap, "", "", ViewState()))]
        a1 = self.drawer(snap, ViewState(focus="tasks", scroll=items.index("a1"), inspect=True))
        self.assertIn("feedback  ⇄ ✓ v1 (verifier) r3 · CONFIRMED", a1)
        self.assertIn("rounds    r1 → r2 → r3  CONFIRMED by v1  out spec r2", a1)
        v1 = self.drawer(snap, ViewState(focus="tasks", scroll=items.index("v1"), inspect=True))
        self.assertIn("↺ → a1 (impl-claude)", v1)
        self.assertIn("rounds    r1 → r2 → r3  CONFIRMED", v1)
        p1 = self.drawer(snap, ViewState(focus="tasks", scroll=items.index("p1"), inspect=True))
        self.assertIn("inputs    none: it starts the work", p1)
        self.assertIn("feeds     ✓ a1 (impl-claude) r3  ✓ b1 (impl-openai)", p1)
        long = view._rounds_chip(9)
        self.assertEqual("".join(seg[0] for seg in long), "r1 → … → r7 → r8 → r9")
        self.assertEqual(view._rounds_chip(0)[0][0], "not started")

    def test_agent_drawer_lists_incoming_and_outgoing_handoffs_once(self):
        roster = [a.name for a in view._roster_list(view._context(demo_snapshot(AT), "", "", ViewState()))]
        text = self.drawer(demo_snapshot(AT), ViewState(focus="agents", scroll=roster.index("impl-openai"),
                                                         inspect=True))
        self.assertIn("── Handoffs", text)
        self.assertIn("incoming  ← oracle (n3)  ⇄ reviewer (n9)", text)
        self.assertIn("outgoing  → orchestrator (n8)", text)
        self.assertEqual(text.count("← oracle (n3)"), 1)
        hub = self.drawer(demo_snapshot(AT), ViewState(focus="agents", scroll=0, inspect=True))
        self.assertIn("← impl-openai (n4 r3)", hub)
        self.assertIn("→ reviewer (n9)", hub)
        verifier = self.drawer(timed_snapshot(), ViewState(focus="agents", scroll=[
            a.name for a in view._roster_list(view._context(timed_snapshot(), "", "", ViewState()))].index("verifier"),
            inspect=True))
        self.assertIn("← impl-claude (a1 r3)", verifier)
        self.assertIn("↺ impl-claude (a1 r3)", verifier)
        self.assertIn("→ orchestrator (j1)", verifier)
        empty = self.drawer(Snapshot(now=NOW, roster=[Agent(name="orchestrator", model="m", effort="", group="hub")],
                                     root=None, sessions=[], graphs=[]), ViewState(focus="agents", inspect=True))
        self.assertIn("no task graph, so no hand-offs", empty)

    def test_chips_wrap_whole_in_a_narrow_drawer(self):
        snap = demo_snapshot(AT)
        items = [n.id for n in view._task_items(view._context(snap, "", "", ViewState()))]
        text = self.drawer(snap, ViewState(focus="tasks", scroll=items.index("n8"), inspect=True), width=44)
        block = text[text.index("Handoff & Contracts"): text.index("── Evidence")]
        for chip in ("✓ n4 (impl-openai) r3", "◎ n5 (impl-openai)", "▶ n6 (impl-claude) r5", "▶ n7 (designer)"):
            self.assertIn(chip, block)


def first_bar(row):
    return min(i for i, ch in enumerate(row) if ch in "━█")


class Timeline(unittest.TestCase):
    def rows(self, snap, width=140, height=30, **state):
        return parity_rows(snap, width, ViewState(focus="tasks", tasks_timeline=True, **state), TELEMETRY, height)

    def test_parallel_lanes_on_one_axis_at_110_and_140(self):
        for width in (110, 140):
            with self.subTest(width=width):
                rows = self.rows(demo_snapshot(AT), width)
                text = "\n".join(rows)
                self.assertIn("╭─ 2 Tasks · timeline", rows[2])
                self.assertIn("t0", rows[3])
                self.assertIn("12m", rows[3])  # the axis runs to now: 13 minutes minus the 10 s before n1 started
                self.assertIn("Critical path · 12m (n2 → n3 → n6)", text)
                n4, n5, n6, n7 = (row_of(text, n) for n in ("n4", "n5", "n6", "n7"))
                self.assertEqual(first_bar(n4), first_bar(n5))  # the wave runs in parallel from the same start
                self.assertEqual(first_bar(n4), first_bar(n6))
                self.assertIn("█", n6)  # on the critical path
                self.assertNotIn("━", n6)
                self.assertIn("r5", n6)
                self.assertIn("━", n4)
                self.assertIn("(reworked)", n4)
                self.assertIn("r3", n4)
                self.assertIn("╌", n7)  # dispatched 2 minutes after its dependency ended
                self.assertNotIn("╌", n5)  # dispatched 5 s after: no lead-in
                self.assertIn("···", row_of(text, "n8"))  # not started yet
                self.assertGreater(first_bar(n7), first_bar(n4))

    def test_rows_stay_selectable_and_inspectable(self):
        rows = self.rows(demo_snapshot(AT), 140, scroll=5)
        text = "\n".join(rows)
        self.assertTrue(row_of(text, "n6").startswith("│┃"))
        inspect = "\n".join(self.rows(demo_snapshot(AT), 140, height=40, scroll=5, inspect=True))
        self.assertIn("2 Tasks · timeline", inspect)
        self.assertIn("Inspect n6", inspect)
        jump = "\n".join(self.rows(demo_snapshot(AT), 140, jump=1))
        self.assertIn("trouble 1/2 · n6 · ! next", jump)
        self.assertTrue(row_of(jump, "n6").startswith("│┃"))  # `!` selects the trouble step in the timeline too

    def test_critical_path_walks_depends_on_only(self):
        ctx = view._context(timed_snapshot(), "", "", ViewState())
        spans = {id(n): view._node_span(ctx, n, view._last_events(ctx.graph)) for n in ctx.graph.flat}
        spans = {k: v for k, v in spans.items() if v is not None}
        self.assertEqual([n.id for n in view._critical_path(ctx.graph, spans)], ["p1", "a1", "v1", "j1"])
        text = "\n".join(self.rows(timed_snapshot(), 140))
        self.assertIn("Critical path · 20m (p1 → a1 → v1 → j1)", text)  # j1 still runs: the path ends now
        # a step whose check sends it findings is never reached through feedback_to
        snap = timed_snapshot()
        nodes = snap.graphs[0].nodes
        nodes[1].finished = NOW  # a1, reworked after its check, ends last; v1 (feedback_to a1) must not join it
        nodes[4].status, nodes[4].started = "pending", None
        ctx = view._context(snap, "", "", ViewState())
        spans = {id(n): s for n in ctx.graph.flat if (s := view._node_span(ctx, n, {})) is not None}
        self.assertEqual([n.id for n in view._critical_path(ctx.graph, spans)], ["p1", "a1"])

    def test_a_dependency_cycle_cannot_loop(self):
        ctx = view._context(cycle_snapshot(), "", "", ViewState())
        spans = {id(n): s for n in ctx.graph.flat if (s := view._node_span(ctx, n, {})) is not None}
        path = view._critical_path(ctx.graph, spans)
        self.assertEqual(sorted(n.id for n in path), ["c1", "c2"])
        self.assertEqual([n.id for n in view._critical_path(ctx.graph, {})], ["c2", "c1"][: len(path)] or [])
        text = "\n".join(self.rows(cycle_snapshot(), 120))
        self.assertIn("Critical path", text)

    def test_without_timestamps_each_wave_is_a_column(self):
        text = "\n".join(self.rows(untimed_snapshot(), 120))
        self.assertIn("W01", line_with(text, "step  W01"))
        self.assertIn("Critical path · 3 waves (a → b → c)", text)
        a, b, c = (row_of(text, n) for n in ("a", "b", "c"))
        self.assertLess(first_bar(a), first_bar(b))
        self.assertIn("···", c)  # pending: dots in its wave's column

    def test_narrow_terminals_keep_the_list_with_a_note(self):
        for width in (40, 56, 80, 99):
            with self.subTest(width=width):
                rows = self.rows(demo_snapshot(AT), width)
                self.assertNotIn("timeline ─", rows[2])
                self.assertNotIn("Critical path", "\n".join(rows))
                if width >= 46:
                    self.assertIn("2 Tasks · List", rows[2])
                if width == 99:
                    self.assertIn("2 Tasks · List (timeline >=100 cols)", rows[2])
                    self.assertIn("status", rows[3])
        self.assertIn("2 Tasks · timeline", self.rows(demo_snapshot(AT), 100)[2])

    def test_timeline_colours(self):
        canvas = view.render(demo_snapshot(AT), 140, 30, source="live", hint=FOOTER_HINT,
                             state=ViewState(focus="tasks", tasks_timeline=True), telemetry=TELEMETRY)
        solid = {cell.fg for row in canvas.rows for cell in row if cell.ch == "█"}
        self.assertEqual(solid, {view.WORK})
        lead = {cell.fg for row in canvas.rows for cell in row if cell.ch == "╌"}
        self.assertEqual(lead, {view.FAINT})
        for row in canvas.rows:
            for cell in row:
                for colour in (cell.fg, cell.bg):
                    self.assertGreaterEqual(colour[0], colour[1], colour)
                    self.assertGreaterEqual(colour[0], colour[2], colour)


class SplitDiff(unittest.TestCase):
    def drawer(self, width, split=True, focus="tasks", height=60, diff=DIFF):
        canvas = view.render(demo_with_revision(), width, height, source="live", hint=FOOTER_HINT,
                             state=ViewState(focus=focus, scroll=3, inspect=True, split_diff=split),
                             telemetry={**RICH, "diff": lambda *a: diff})
        return canvas, text_of(canvas)

    def test_unified_by_default_with_the_toggle_in_the_header(self):
        _, text = self.drawer(140, split=False)
        self.assertIn("Diff r1→r2 limiter  [Unified] · d split", text)
        self.assertIn("- bucket size 10", line_with(text, "- bucket"))
        self.assertNotIn("+ bucket size 20", line_with(text, "- bucket"))

    def test_split_pairs_removed_and_added_lines_side_by_side(self):
        for width in (140, 64, 80):  # a split drawer at 140; the drawer takes the screen below 100
            with self.subTest(width=width):
                canvas, text = self.drawer(width)
                self.assertIn("Diff r1→r2 limiter  [Split] · d unified", text)
                pair = line_with(text, "- bucket size 10")
                self.assertRegex(pair, r"- bucket size 10\s+│ \+ bucket size 20")
                alone = line_with(text, "+ refill one token a second")
                self.assertRegex(alone, r"│\s+│ \+ refill one token a second")
                self.assertRegex(line_with(text, "# Limiter"), r"# Limiter\s+│   # Limiter")
                self.assertIn("@@ -1,2 +1,3 @@", text)
                y = text.splitlines().index(pair)
                row = canvas.rows[y]
                line = "".join(cell.ch for cell in row)
                self.assertEqual(row[line.index("bucket size 10")].fg, view.FAIL)
                self.assertEqual(row[line.index("bucket size 20")].fg, view.WORK)

    def test_long_lines_wrap_in_their_own_column(self):
        long = {**DIFF, "lines": DIFF["lines"] + [{"kind": "del", "text": "an old line long enough to wrap inside "
                                                                         "its own column of the split view"}]}
        _, text = self.drawer(140, diff=long)
        joined = " ".join(line.split("│")[-3].strip() for line in text.splitlines()
                          if line.count("│") >= 4 and ("old line" in line or "own column" in line or "split view" in line))
        self.assertIn("an old line long enough to wrap inside its own column of the split view",
                      re.sub(r"^- ", "", joined).replace("  ", " "))

    def test_narrow_drawers_fall_back_to_unified_with_a_note(self):
        for width in (56, 63, 110):  # 110 splits the screen: the drawer is 57 columns inside
            with self.subTest(width=width):
                _, text = self.drawer(width)
                self.assertIn("(unified: narrow)", text)
                self.assertNotIn("[Split]", text)
                self.assertNotIn("+ bucket size 20", line_with(text, "- bucket size 10"))

    def test_split_is_left_alone_without_a_diff(self):
        _, text = self.drawer(140, diff={"has_diff": False, "error": "diff not available: missing"})
        self.assertIn("diff not available: missing", text)
        self.assertNotIn("[Split]", text)


class ParityFit(unittest.TestCase):
    """No new mode ever has to cut text at draw time, and --ascii stays pure ASCII."""

    SNAPS = {"demo": demo_with_revision, "trouble": trouble_snapshot, "nested": nested_snapshot, "timed": timed_snapshot,
             "untimed": untimed_snapshot, "cycle": cycle_snapshot,
             "attention": lambda: attention_snapshot(stalled=True, failed=True, human=True),
             "empty": lambda: Snapshot(now=NOW, root=None, sessions=[], graphs=[])}
    STATES = [ViewState(), ViewState(inspect=True, split_diff=True), ViewState(focus="usage"),
              ViewState(focus="tasks", tasks_timeline=True), ViewState(focus="tasks", tasks_timeline=True, scroll=4),
              ViewState(focus="tasks", tasks_timeline=True, scroll=3, inspect=True, split_diff=True),
              ViewState(focus="tasks", scroll=3, inspect=True, split_diff=True),
              ViewState(focus="tasks", tasks_timeline=True, jump=1), ViewState(focus="agents", scroll=1, inspect=True),
              ViewState(focus="agents", scroll=0, inspect=True), ViewState(help=True)]
    TELEMETRIES = (None, PARITY, {**PARITY, "spend": {"rate": 1.0, "limit": 2.0, "spent": 9.0},
                                  "mode": {"mode": "ask", "preset": "a-rather-long-preset-name"}})

    def test_no_new_mode_cuts_text_at_any_width(self):
        original = view._clip_segments
        cut = []

        def spy(segs, width):
            text = "".join(view._s(seg[0]) for seg in segs)
            if len(text) > width and text[width:].strip():
                cut.append((width, text))
            return original(segs, width)

        widths = sorted(set(range(40, 141, 10)) | {56, 79, 99, 109})  # 40..140, and each side of every break
        with mock.patch.object(view, "_clip_segments", spy):
            for width in widths:
                for height in (12, 30):
                    for name, make in self.SNAPS.items():
                        for state in self.STATES:
                            for telemetry in (self.TELEMETRIES if name == "demo" else self.TELEMETRIES[:2]):
                                rows = view.render(make(), width, height, source="live", hint=FOOTER_HINT, state=state,
                                                   telemetry=telemetry).rows_ansi(color=False)
                                self.assertTrue(all(len(row) <= width for row in rows))
        self.assertEqual(cut[:3], [])

    def test_ascii_is_pure_for_every_new_mode(self):
        for width in (40, 64, 80, 100, 110, 140):
            for name, make in self.SNAPS.items():
                for state in self.STATES:
                    with self.subTest(width=width, snap=name, state=state):
                        canvas = view.render(make(), width, 30, source="live", hint=FOOTER_HINT, state=state,
                                             telemetry=PARITY, ascii=True)
                        out = "\n".join(canvas.rows_ansi(color=False))
                        self.assertEqual(len(out.encode("utf-8")), len(out))
                        canvas.ascii = False  # the same cells in Unicode: every "?" must be the data's own
                        self.assertEqual(out.count("?"), "\n".join(canvas.rows_ansi(color=False)).count("?"))
        self.assertEqual(view._ascii("≈"), "~")
        self.assertEqual(view._ascii("╌"), "-")


if __name__ == "__main__":
    unittest.main()
