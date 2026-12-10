import unittest
from dataclasses import replace

from agentgraph.viewstate import (FOOTER_HINT, GRAPH_MODES, KEY_HELP, LIST_PANELS, PANELS, ViewState, clamp,
                                  decode_keys, handle_key, jump_to_blocker)

# The documented keys (KEY_HELP), written out literally so that reordering
# PANELS or the key handling cannot pass unnoticed.
NUMBER_KEYS = {"1": "agents", "2": "tasks", "3": "loops", "4": "events", "5": "issues", "6": "usage", "7": "graph",
               "0": "all"}
TAB_ORDER = ["agents", "tasks", "loops", "events", "issues", "usage", "graph", "all"]
SHIFT_TAB_ORDER = ["graph", "usage", "issues", "events", "loops", "tasks", "agents", "all"]


class HandleKey(unittest.TestCase):
    def test_scroll_never_goes_negative(self):
        state = handle_key(ViewState(), "k")
        self.assertEqual(state.scroll, 0)
        self.assertEqual(handle_key(handle_key(state, "j"), "down").scroll, 2)
        self.assertEqual(handle_key(ViewState(scroll=3), "pgup", page=20).scroll, 0)
        self.assertEqual(handle_key(ViewState(scroll=3), " ", page=20).scroll, 23)

    def test_number_keys_follow_the_documented_mapping(self):
        for key, panel in NUMBER_KEYS.items():
            with self.subTest(key=key):
                start = ViewState(focus="tasks" if panel != "tasks" else "loops", scroll=7)
                state = handle_key(start, key)
                self.assertEqual((state.focus, state.scroll), (panel, 0))
                label = "dashboard" if panel == "all" else panel
                self.assertIn(f"{key} {label}", KEY_HELP)
        for key in ("a", "esc"):
            self.assertEqual(handle_key(ViewState(focus="loops", scroll=4, help=True), key), ViewState())

    def test_tab_and_shift_tab_visit_every_panel_in_order(self):
        for key, order in (("tab", TAB_ORDER), ("shift-tab", SHIFT_TAB_ORDER)):
            state = ViewState(scroll=3)
            for expected in order:
                state = handle_key(state, key)
                self.assertEqual((key, state.focus, state.scroll), (key, expected, 0))

    def test_unknown_key_and_help(self):
        self.assertEqual(handle_key(ViewState(scroll=2), "x"), ViewState(scroll=2))
        self.assertTrue(handle_key(ViewState(), "?").help)

    def test_clamp(self):
        self.assertEqual(clamp(handle_key(ViewState(), "G"), 12).scroll, 12)
        self.assertEqual(clamp(ViewState(focus="nope", scroll=-3), 5), ViewState())

    def test_panels_are_the_documented_ones(self):
        self.assertEqual(PANELS, ("all", "agents", "tasks", "loops", "events", "issues", "usage", "graph"))
        self.assertEqual(PANELS.index("graph"), 7)  # 0..6 keep their keys

    def test_u_opens_usage_like_6(self):
        for start in (ViewState(), ViewState(focus="loops", scroll=5), ViewState(focus="tasks", jump=2)):
            with self.subTest(start=start):
                self.assertEqual(handle_key(start, "u"), ViewState(focus="usage"))
                self.assertEqual(handle_key(start, "6"), ViewState(focus="usage"))
        self.assertIn("u usage", KEY_HELP)

    def test_bang_focuses_tasks_and_cycles_through_trouble(self):
        state = handle_key(ViewState(focus="loops", scroll=7, help=True), "!")
        self.assertEqual(state, ViewState(focus="tasks", jump=1))
        state = handle_key(state, "!")
        self.assertEqual(state, ViewState(focus="tasks", jump=2))
        self.assertEqual(jump_to_blocker(state), ViewState(focus="tasks", jump=3))
        # scrolling keeps the panel and drops the cursor; the next ! starts again at the first trouble node
        moved = handle_key(ViewState(focus="tasks", scroll=12, jump=3), "j")
        self.assertEqual(moved, ViewState(focus="tasks", scroll=13))
        self.assertEqual(handle_key(moved, "!"), ViewState(focus="tasks", jump=1))
        # from another panel ! always starts at the first one
        self.assertEqual(handle_key(ViewState(focus="usage", jump=4), "!"), ViewState(focus="tasks", jump=1))
        self.assertIn("! blocker", KEY_HELP)

    def test_footer_hint_is_short_and_keeps_quit(self):
        self.assertLessEqual(len(FOOTER_HINT), 50)
        self.assertTrue(FOOTER_HINT.endswith("q quit"))
        for key in ("?", "u", "!"):
            self.assertIn(key, FOOTER_HINT)

    def test_tab_from_an_unknown_focus_does_not_raise(self):
        self.assertEqual(handle_key(ViewState(focus="nope"), "tab").focus, "agents")

    def test_footer_hint_fits_80_columns_with_the_new_keys(self):
        self.assertEqual(len(FOOTER_HINT), 49)
        for key in ("1-7", "v graph", "! jump", "↵ open", "? help", "q quit"):
            self.assertIn(key, FOOTER_HINT)
        self.assertIn("enter inspect", KEY_HELP)
        self.assertIn("esc back", KEY_HELP)


class Inspect(unittest.TestCase):
    def test_enter_toggles_the_drawer_in_the_overview_and_the_list_tabs(self):
        self.assertEqual(LIST_PANELS, ("agents", "tasks", "loops", "graph"))
        for focus in ("all",) + LIST_PANELS:
            with self.subTest(focus=focus):
                opened = handle_key(ViewState(focus=focus, scroll=3), "enter")
                self.assertEqual(opened, ViewState(focus=focus, scroll=3, inspect=True))  # the selection stays
                self.assertEqual(handle_key(opened, "enter"), ViewState(focus=focus, scroll=3))

    def test_enter_does_nothing_where_there_is_nothing_to_inspect(self):
        for state in (ViewState(focus="events"), ViewState(focus="issues"), ViewState(focus="usage"),
                      ViewState(help=True)):
            with self.subTest(state=state):
                self.assertEqual(handle_key(state, "enter"), state)

    def test_esc_and_backspace_close_the_drawer_first_then_go_back(self):
        for key in ("esc", "backspace"):
            with self.subTest(key=key):
                opened = ViewState(focus="tasks", scroll=4, inspect=True)
                closed = handle_key(opened, key)
                self.assertEqual(closed, ViewState(focus="tasks", scroll=4))  # only the drawer closes
                self.assertEqual(handle_key(closed, key), ViewState())  # then back to the overview, as before

    def test_moving_keeps_the_drawer_open_and_moves_the_selection(self):
        state = ViewState(focus="agents", scroll=2, inspect=True)
        self.assertEqual(handle_key(state, "j"), ViewState(focus="agents", scroll=3, inspect=True))
        self.assertEqual(handle_key(state, "up"), ViewState(focus="agents", scroll=1, inspect=True))
        self.assertEqual(handle_key(state, "G").inspect, True)

    def test_changing_tabs_closes_the_drawer(self):
        state = ViewState(focus="tasks", scroll=2, inspect=True)
        for key, focus in (("1", "agents"), ("u", "usage"), ("tab", "loops"), ("shift-tab", "agents"), ("0", "all")):
            with self.subTest(key=key):
                self.assertEqual(handle_key(state, key), ViewState(focus=focus))

    def test_bang_keeps_an_open_drawer_on_the_trouble_step(self):
        self.assertEqual(handle_key(ViewState(focus="tasks", inspect=True), "!"),
                         ViewState(focus="tasks", jump=1, inspect=True))


class GraphTab(unittest.TestCase):
    def test_7_and_v_open_the_graph_from_anywhere(self):
        for start in (ViewState(), ViewState(focus="loops", scroll=5), ViewState(focus="tasks", jump=2),
                      ViewState(focus="agents", scroll=3, inspect=True)):
            for key in ("7", "v"):
                with self.subTest(start=start, key=key):
                    self.assertEqual(handle_key(start, key), ViewState(focus="graph"))
        self.assertIn("7 graph", KEY_HELP)
        self.assertIn("v graph", KEY_HELP)

    def test_g_still_scrolls_to_the_top_and_never_opens_the_graph(self):
        for focus in ("all", "tasks", "graph"):
            with self.subTest(focus=focus):
                self.assertEqual(handle_key(ViewState(focus=focus, scroll=9), "g"), ViewState(focus=focus))
        self.assertEqual(handle_key(ViewState(focus="graph"), "G").scroll, 10**9)

    def test_select_inspect_and_close_inside_the_graph(self):
        state = handle_key(ViewState(), "v")
        state = handle_key(handle_key(handle_key(state, "j"), "j"), "down")
        self.assertEqual(state, ViewState(focus="graph", scroll=3))
        state = handle_key(state, "k")
        self.assertEqual(state, ViewState(focus="graph", scroll=2))
        opened = handle_key(state, "enter")
        self.assertEqual(opened, ViewState(focus="graph", scroll=2, inspect=True))
        self.assertEqual(handle_key(opened, "j"), ViewState(focus="graph", scroll=3, inspect=True))  # moves with it open
        for key in ("esc", "backspace", "enter"):
            with self.subTest(key=key):
                closed = handle_key(opened, key)
                self.assertEqual(closed, ViewState(focus="graph", scroll=2))  # only the drawer closes
        self.assertEqual(handle_key(ViewState(focus="graph", scroll=2), "esc"), ViewState())  # then back home
        self.assertEqual(handle_key(ViewState(focus="graph", scroll=2), "backspace"), ViewState())


class DecodeKeys(unittest.TestCase):
    def test_sequences_and_plain_keys(self):
        self.assertEqual(decode_keys(b"j\x1b[A\x1b[6~q"), ["j", "up", "pgdn", "q"])
        self.assertEqual(decode_keys(b"\x1b"), ["esc"])
        self.assertEqual(decode_keys(b"\t\x1b[Z\x03"), ["tab", "shift-tab", "ctrl-c"])

    def test_unknown_sequences_and_control_bytes_are_dropped(self):
        self.assertEqual(decode_keys(b"\x1b[1;5Cx\x00\x01"), ["x"])
        self.assertEqual(decode_keys(b""), [])

    def test_enter_and_backspace(self):
        self.assertEqual(decode_keys(b"\r"), ["enter"])
        self.assertEqual(decode_keys(b"\n"), ["enter"])
        self.assertEqual(decode_keys(b"\r\n"), ["enter"])  # CR LF is one press
        self.assertEqual(decode_keys(b"\x1bOM"), ["enter"])  # keypad Enter
        self.assertEqual(decode_keys(b"\x7f\x08"), ["backspace", "backspace"])
        self.assertEqual(decode_keys(b"j\rk\x1b"), ["j", "enter", "k", "esc"])


class GraphKeys(unittest.TestCase):
    """The 7 Graph tab's own keys: f (the active-only spotlight) and z (the zoom level); s is the live loop's."""

    def test_the_new_fields_default_so_old_states_compare_equal(self):
        self.assertEqual(ViewState(), ViewState(focus="all", scroll=0, help=False, jump=0, inspect=False,
                                                active_only=False, graph_mode="both"))
        self.assertEqual(GRAPH_MODES, ("both", "dag", "topology"))

    def test_f_toggles_the_spotlight_on_the_graph_tab_and_resets_the_selection(self):
        state = handle_key(ViewState(focus="graph", scroll=5, inspect=True), "f")
        self.assertEqual(state, ViewState(focus="graph", scroll=0, inspect=True, active_only=True))
        self.assertEqual(handle_key(state, "f"), ViewState(focus="graph", inspect=True))

    def test_z_cycles_both_dag_topology_and_back(self):
        state = ViewState(focus="graph", scroll=3)
        seen = []
        for _ in range(4):
            state = handle_key(state, "z")
            seen.append((state.graph_mode, state.scroll))
            state = replace(state, scroll=2)
        self.assertEqual(seen, [("dag", 0), ("topology", 0), ("both", 0), ("dag", 0)])
        self.assertEqual(handle_key(ViewState(focus="graph", graph_mode="nonsense"), "z").graph_mode, "both")

    def test_f_and_z_do_nothing_elsewhere_or_under_help(self):
        for start in (ViewState(), ViewState(focus="tasks", scroll=2), ViewState(focus="usage"),
                      ViewState(focus="graph", help=True)):
            for key in ("f", "z", "s"):
                with self.subTest(start=start, key=key):
                    self.assertEqual(handle_key(start, key), start)
        self.assertEqual(handle_key(ViewState(focus="graph", scroll=4), "s"), ViewState(focus="graph", scroll=4))

    def test_the_spotlight_and_zoom_survive_a_trip_to_another_tab(self):
        state = handle_key(handle_key(ViewState(focus="graph"), "f"), "z")
        state = handle_key(handle_key(state, "2"), "7")
        self.assertEqual((state.focus, state.active_only, state.graph_mode), ("graph", True, "dag"))

    def test_the_keymap_names_the_new_keys_and_the_footer_still_fits(self):
        for words in ("f active", "z zoom", "s sidechat"):
            self.assertIn(words, KEY_HELP)
        self.assertTrue(KEY_HELP.endswith("q quit"))
        self.assertLessEqual(len(FOOTER_HINT), 50)
        self.assertTrue(FOOTER_HINT.endswith("q quit"))


class ParityKeys(unittest.TestCase):
    """The CLI parity pack: `t` (Tasks timeline) and `d` (split diff in the drawer); every other key as before."""

    def test_new_fields_default_off_and_old_states_compare_equal(self):
        self.assertEqual(ViewState(), ViewState(focus="all", scroll=0, help=False, jump=0, inspect=False,
                                                active_only=False, graph_mode="both"))
        self.assertFalse(ViewState().tasks_timeline)
        self.assertFalse(ViewState().split_diff)

    def test_t_toggles_the_timeline_on_the_tasks_tab_only_and_keeps_the_selection(self):
        state = handle_key(ViewState(focus="tasks", scroll=4, inspect=True), "t")
        self.assertEqual((state.focus, state.scroll, state.inspect, state.tasks_timeline), ("tasks", 4, True, True))
        self.assertFalse(handle_key(state, "t").tasks_timeline)
        for focus in PANELS:
            if focus == "tasks":
                continue
            with self.subTest(focus=focus):
                start = ViewState(focus=focus, scroll=2)
                self.assertEqual(handle_key(start, "t"), start)
        under_help = ViewState(focus="tasks", help=True)
        self.assertEqual(handle_key(under_help, "t"), under_help)

    def test_the_timeline_survives_a_trip_to_another_tab_and_moving(self):
        state = handle_key(ViewState(focus="tasks"), "t")
        state = handle_key(handle_key(state, "3"), "2")
        self.assertTrue(state.tasks_timeline)
        state = handle_key(handle_key(state, "j"), "enter")
        self.assertEqual((state.scroll, state.inspect, state.tasks_timeline), (1, True, True))

    def test_d_toggles_the_split_diff_only_with_the_drawer_open(self):
        for focus in ("all", "agents", "tasks", "loops", "graph"):
            with self.subTest(focus=focus):
                start = ViewState(focus=focus, scroll=3, inspect=True)
                state = handle_key(start, "d")
                self.assertEqual(state, replace(start, split_diff=True))
                self.assertEqual(handle_key(state, "d"), start)
        for start in (ViewState(focus="tasks", scroll=3), ViewState(), ViewState(focus="usage"),
                      ViewState(focus="tasks", inspect=True, help=True)):
            with self.subTest(start=start):
                self.assertEqual(handle_key(start, "d"), start)

    def test_every_existing_key_still_does_what_it_did(self):
        start = ViewState(focus="tasks", scroll=5, tasks_timeline=True, split_diff=True)
        self.assertEqual(handle_key(start, "j").scroll, 6)
        self.assertEqual(handle_key(start, "k").scroll, 4)
        self.assertEqual(handle_key(start, "g").scroll, 0)
        self.assertEqual(handle_key(start, "G").scroll, 10**9)
        self.assertEqual(handle_key(start, "u").focus, "usage")
        self.assertEqual(handle_key(start, "v").focus, "graph")
        self.assertEqual(handle_key(start, "!").jump, 1)
        self.assertTrue(handle_key(start, "?").help)
        self.assertTrue(handle_key(start, "enter").inspect)
        self.assertEqual(handle_key(replace(start, inspect=True), "esc").inspect, False)
        self.assertEqual(handle_key(start, "backspace").focus, "all")
        for key, panel in NUMBER_KEYS.items():
            self.assertEqual(handle_key(start, key).focus, panel)
        graph = ViewState(focus="graph")
        self.assertTrue(handle_key(graph, "f").active_only)
        self.assertEqual(handle_key(graph, "z").graph_mode, GRAPH_MODES[1])
        self.assertEqual(handle_key(start, "s"), start)  # the live loop owns s; the state does not change

    def test_the_keymap_names_t_and_d_and_the_footer_still_fits(self):
        self.assertIn("t timeline", KEY_HELP)
        self.assertIn("d split diff", KEY_HELP)
        self.assertTrue(KEY_HELP.endswith("q quit"))
        self.assertLessEqual(len(FOOTER_HINT), 50)
        self.assertTrue(FOOTER_HINT.endswith("q quit"))


if __name__ == "__main__":
    unittest.main()
