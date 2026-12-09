import re
import unittest

from agentgraph import view
from agentgraph.contract import Agent, Node, Session, Snapshot, TaskGraph
from agentgraph.demo import demo_snapshot
from agentgraph.viewstate import FOOTER_HINT, PANELS, ViewState

NOW = 1_000_000.0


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


def frame(snap, now=NOW, width=160, focus="tasks"):
    snap.now = now
    canvas = view.render(snap, width, 40, state=ViewState(focus=focus))
    return "\n".join("".join(cell.ch for cell in row).rstrip() for row in canvas.rows)


def line_with(text, needle):
    return next(line for line in text.splitlines() if needle in line)


class Liveness(unittest.TestCase):
    def test_only_a_live_node_blinks(self):
        snap = snapshot()
        # the glyph of a live running node alternates; a quiet or orphan one never changes
        glyphs = {"a-live": set(), "b-quiet": set(), "c-orphan": set()}
        for tick in (0.0, 0.5, 1.0, 1.5):
            text = frame(snap, now=NOW + tick)
            for node in glyphs:
                glyphs[node].add(line_with(text, node).split(node)[1].lstrip()[0])
        self.assertEqual(glyphs["a-live"], {"▶", "▷"})
        self.assertEqual(glyphs["b-quiet"], {"▷"})
        self.assertEqual(glyphs["c-orphan"], {"▷"})

    def test_quiet_and_orphan_and_unreported_say_what_they_are(self):
        text = frame(snapshot())
        self.assertIn("REPORTED RUNNING · IDLE 12M", line_with(text, "b-quiet"))
        self.assertIn("REPORTED RUNNING · NO SESSION", line_with(text, "c-orphan"))
        self.assertIn("WORKING · NOT MARKED RUNNING", line_with(text, "d-silent"))
        live = line_with(text, "a-live")
        self.assertIn("RUNNING", live)
        self.assertNotIn("REPORTED", live)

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
        row = line_with(text, "x-run")
        self.assertIn("RUNNING", row)
        for word in ("REPORTED", "IDLE", "NO SESSION", "NOT MARKED"):
            self.assertNotIn(word, row)
        ctx = view._context(snap, "", "", ViewState(focus="tasks"))
        node = ctx.graph.by_id["x-run"]
        self.assertIsNone(getattr(node, "liveness", None))
        self.assertEqual({view._glyph(node, t / 2) for t in range(4)}, {"▶", "▷"})
        self.assertIsNotNone(view._row_bg(node, NOW))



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


def text_of(canvas):
    return "\n".join("".join(cell.ch for cell in row).rstrip() for row in canvas.rows)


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
        self.assertTrue(all(ch < "\x7f" for row in plain for ch in row))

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


class Usage(unittest.TestCase):
    def usage(self, telemetry, width=100, height=30, ascii=False):
        canvas = view.render(demo_snapshot(1795000000.0), width, height, source="live", hint=FOOTER_HINT,
                             state=ViewState(focus="usage"), telemetry=telemetry, ascii=ascii)
        return text_of(canvas)

    def test_usage_panel_with_telemetry(self):
        text = self.usage(TELEMETRY)
        self.assertIn("USAGE", text)
        self.assertIn("stale · 1d ago · plugin", line_with(text, "harvest  "))
        self.assertIn("OpenCode 12 · Claude 4", text)
        spend = line_with(text, "spend")
        self.assertIn("▁▂▂▃▃▄▄▅▅▆▆▇▇█", spend)
        self.assertIn("$45.50 in 14d", spend)
        self.assertIn("—", line_with(text, "cache %"))  # a missing day is a gap, never zero
        self.assertIn("91 in 14d · 13 today", line_with(text, "sessions"))
        self.assertIn("3/3", line_with(text, "tool_errors"))
        self.assertIn("2/5", line_with(text, "cache   "))
        self.assertIn("0/3", line_with(text, "cost "))
        self.assertIn("2/3", line_with(text, "delegation"))
        self.assertIn("tool_errors", line_with(text, "due"))

    def test_usage_panel_without_telemetry_shows_dashes(self):
        for telemetry in (None, {}, {"harvest": None}, {"harvest": "junk", "stale_seconds": "x"}):
            with self.subTest(telemetry=telemetry):
                text = self.usage(telemetry)
                self.assertIn("harvest   —", text)
                self.assertIn("OpenCode — · Claude —", text)
                self.assertIn("— in 14d · — today", text)
                self.assertIn("—/3", line_with(text, "tool_errors"))
                self.assertNotIn("OpenCode 0", text)
                self.assertNotIn("idle", line_with(text, "harvest  "))
                self.assertNotIn("due ", text)

    def test_ascii_ramp_for_a_terminal_without_utf8(self):
        text = self.usage(TELEMETRY, ascii=True)
        for label in ("spend", "sessions", "cache %"):
            line = line_with(text, label)
            cells = line.split(label, 1)[1].strip().split(" ")[0]
            self.assertEqual(len(cells), 14, line)
            self.assertTrue(set(cells) <= set(view.ASCII_RAMP + "-"), line)
        self.assertNotIn("▁", text)

    def test_harvest_error_and_hosts_only_in_the_usage_panel(self):
        telemetry = {**TELEMETRY, "harvest": {**TELEMETRY["harvest"], "state": "error", "last_error": "db locked"}}
        text = self.usage(telemetry)
        self.assertIn("error", line_with(text, "harvest  "))
        self.assertIn("db locked", text)
        dash = text_of(view.render(demo_snapshot(1795000000.0), 140, 40, source="live", hint=FOOTER_HINT,
                                   state=ViewState(), telemetry=telemetry))
        self.assertNotIn("OpenCode", dash)  # hosts and sparklines stay inside the usage panel
        self.assertNotIn("▁▂", dash)
        self.assertIn("harvest err", dash)


class StatusStrip(unittest.TestCase):
    def strip(self, telemetry, width=140, snap=None):
        canvas = view.render(snap or demo_snapshot(1795000000.0), width, 40, source="live", hint=FOOTER_HINT,
                             state=ViewState(), telemetry=telemetry)
        return line_with(text_of(canvas), "blocked ")

    def test_strip_fields(self):
        line = self.strip(TELEMETRY)
        for part in ("blocked 3", "loop active", "lag —", "data 3s", "harvest stale"):
            self.assertIn(part, line)
        self.assertIn("data stale", self.strip({"stale_seconds": 20.0}))
        self.assertIn("data stale", self.strip({"stale_seconds": 1.0, "read_error": "db locked"}))
        absent = self.strip(None)
        self.assertIn("data —", absent)
        self.assertIn("harvest —", absent)

    def test_strip_takes_the_divider_row_and_adds_no_row(self):
        snap = demo_snapshot(1795000000.0)
        rows = view.render(snap, 140, 40, state=ViewState()).rows_ansi(color=False)
        self.assertEqual(len(rows), 40)
        self.assertIn("blocked", rows[4])
        self.assertNotIn("─" * 20, text_of(view.render(snap, 140, 40, state=ViewState())).splitlines()[4])

    def test_narrow_strip_keeps_the_most_important_items(self):
        line = self.strip(TELEMETRY, width=56)
        self.assertIn("blocked 3", line)
        self.assertIn("loop active", line)
        self.assertLessEqual(len(line), 56)

    def test_no_graph_means_dashes_not_zero_or_idle(self):
        snap = Snapshot(now=NOW, root=None, sessions=[], graphs=[])
        line = self.strip(None, snap=snap)
        self.assertIn("blocked —", line)
        self.assertIn("loop —", line)


class Trouble(unittest.TestCase):
    def test_blocks_lag_quiet_and_stuck_tags(self):
        for width, focus in ((160, "all"), (100, "all"), (120, "tasks")):
            text = text_of(view.render(trouble_snapshot(), width, 80 if focus == "tasks" else 40,
                                       state=ViewState(focus=focus)))

            def row(node):  # the task row of a node: after its spine (dashboard) or wave (tasks focus)
                pattern = re.compile(r"(?:[┌├└] |W\d\d  )" + re.escape(node) + r" ")
                line = next(line for line in text.splitlines() if pattern.search(line))
                return line[pattern.search(line).start():].split("│")[0]
            with self.subTest(width=width, focus=focus):
                self.assertIn("blocks 2", row("bad"))
                self.assertIn("lag 10m", row("wait"))
                self.assertIn("quiet", row("hush"))
                self.assertIn("stuck", row("icy"))
                for clean in ("ok", "end", "aft"):
                    for tag in ("blocks", "lag ", "stuck", "quiet"):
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
        seen = []
        for jump in range(1, len(order) + 2):
            canvas = view.render(snap, 100, 24, state=ViewState(focus="tasks", jump=jump))
            text = text_of(canvas)
            title = text.splitlines()[3]
            seen.append(title.split("·")[1].strip())
            self.assertIn(f"trouble {(jump - 1) % len(order) + 1}/{len(order)}", title)
            # the target row is on screen and marked
            self.assertTrue(any(" ! " in line and seen[-1] in line for line in text.splitlines()[4:-4]), text)
        self.assertEqual(seen, order + order[:1])

    def test_bang_without_trouble_says_so(self):
        nodes = [Node(id="ok", type="implement", agent="impl", goal="done", status="passed")]
        text = frame(snapshot(nodes=nodes), focus="tasks")
        canvas = view.render(snapshot(nodes=nodes), 100, 24, state=ViewState(focus="tasks", jump=1))
        self.assertIn("no blocked", text_of(canvas).splitlines()[3])
        self.assertIn("ok", text)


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
        text = text_of(view.render(snap, 100, 120, state=ViewState(focus="agents")))
        for name in ("verifier", "modeler", "councillor-haiku", "councillor-luna", "councillor-flash"):
            self.assertIn(name, text)

    def test_unconfigured_agents_sort_by_group_then_casefolded_name(self):
        nodes = [Node(id=f"n{i}", type="implement", agent=a, goal="g", status="pending")
                 for i, a in enumerate(("Zed", "reviewer", "alpha", "explorer"))]
        ctx = view._context(snapshot(liveness=False, nodes=nodes), "", "", ViewState())
        self.assertEqual([a.name for a in ctx.agents], ["explorer", "alpha", "Zed", "reviewer"])

    def test_roster_legend_lives_in_help(self):
        snap = demo_snapshot(1795000000.0)
        self.assertNotIn("not in config", text_of(view.render(snap, 140, 40, state=ViewState())))
        self.assertIn("not in config", text_of(view.render(snap, 140, 60, state=ViewState(help=True))))


class Widths(unittest.TestCase):
    def test_no_crash_or_overflow_at_any_width(self):
        snaps = {"demo": demo_snapshot(1795000000.0), "trouble": trouble_snapshot(),
                 "empty": Snapshot(now=NOW, root=None, sessions=[], graphs=[])}
        for width in (40, 56, 79, 80, 140):
            for height in (14, 24, 40):
                for name, snap in snaps.items():
                    for state in [ViewState(focus=p) for p in PANELS] + [ViewState(help=True),
                                                                         ViewState(focus="tasks", jump=2)]:
                        for telemetry in (None, TELEMETRY):
                            with self.subTest(width=width, height=height, snap=name, state=state,
                                              telemetry=telemetry is not None):
                                canvas = view.render(snap, width, height, source="live", hint=FOOTER_HINT,
                                                     state=state, telemetry=telemetry)
                                rows = canvas.rows_ansi(color=False)
                                self.assertEqual(len(rows), height)
                                self.assertTrue(all(len(row) <= width for row in rows))

    def test_footer_keeps_q_quit_at_80_columns(self):
        for state in (ViewState(), ViewState(focus="usage"), ViewState(focus="tasks", jump=1)):
            rows = view.render(demo_snapshot(1795000000.0), 80, 24, source="live", hint=FOOTER_HINT,
                               state=state).rows_ansi(color=False)
            self.assertTrue(rows[-1].endswith("q quit"), rows[-1])
        self.assertLessEqual(len(FOOTER_HINT), 50)


if __name__ == "__main__":
    unittest.main()
