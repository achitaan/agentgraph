"""agentgraph.benchcard: made-up result rows in a temporary folder; the real results and config are never read."""
import contextlib
import html
import io
import json
import re
import tempfile
import unittest
from pathlib import Path

from agentgraph import bench, benchcard

MODEL = "anthropic/claude-sonnet-5-5"


def row(label, task, passed, cost=0.1, seconds=60.0, turns=4, calls=2, config="c1", model=MODEL, **extra):
    return {"scenario": task, "label": label, "rep": 1, "check": {"passed": passed, "detail": "d"}, "cost": cost, "wall_seconds": seconds,
            "turns": turns, "agent_calls": {"impl": calls} if calls else {}, "config_hash": config, "model": model, **extra}


def lrow(method, task, visible=True, hidden=True, cost=0.05, seconds=30.0, calls=3, sessions=1, **extra):
    return {"method": method, "task": task, "rep": 1, "visible": visible, "hidden": hidden, "cost": cost, "seconds": seconds,
            "calls": calls, "sessions": sessions, "roots": ["x"], "model": MODEL, "config_hash": "h", "fake": False, **extra}


class CardBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)

    def write(self, label, rows):
        (self.dir / f"{label}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))

    def card(self, a="A", b="B", **kw):
        return benchcard.build_card(benchcard.load_runs(a, self.dir, kw.get("suite")), benchcard.load_runs(b, self.dir, kw.get("suite")),
                                    kw.get("suite"))

    def verdicts(self, **kw):
        return {v["measure"]: v["verdict"] for v in self.card(**kw)["verdicts"]}

    def tasks(self, n, a_passes, b_passes, reps=1, **kw):
        """n tasks, `reps` runs each; A passes a_passes[i] of them, B passes b_passes[i]."""
        for label, passes in (("A", a_passes), ("B", b_passes)):
            self.write(label, [row(label, f"t{i}", r < passes[i], **kw.get(label, {})) for i in range(n) for r in range(reps)])


class SignTestTests(unittest.TestCase):
    def test_p_values(self):
        self.assertEqual(benchcard.sign_test_p(0, 0), 1.0)
        self.assertAlmostEqual(benchcard.sign_test_p(0, 5), 0.0625)
        self.assertAlmostEqual(benchcard.sign_test_p(5, 0), 0.0625)
        self.assertAlmostEqual(benchcard.sign_test_p(0, 4), 0.125)
        self.assertAlmostEqual(benchcard.sign_test_p(1, 7), 0.0703125)
        self.assertAlmostEqual(benchcard.sign_test_p(1, 6), 0.125)
        self.assertAlmostEqual(benchcard.sign_test_p(3, 3), 1.0)
        self.assertAlmostEqual(benchcard.sign_test_p(1, 4), 0.375)        # 4 of 5
        self.assertAlmostEqual(benchcard.sign_test_p(1, 5), 0.21875)      # 5 of 6
        self.assertAlmostEqual(benchcard.sign_test_p(0, 6), 0.03125)      # 6 of 6
        self.assertAlmostEqual(benchcard.sign_test_p(1, 7), 0.0703125)    # 7 of 8


class PassingVerdictTests(CardBase):
    def test_five_tasks_won_by_b_is_better_and_by_a_is_worse(self):
        self.tasks(5, [0] * 5, [1] * 5)                      # p = 0.0625
        self.assertEqual(self.verdicts()["passing"], "better")
        self.tasks(5, [1] * 5, [0] * 5)
        self.assertEqual(self.verdicts()["passing"], "worse")

    def test_the_p_value_boundary(self):
        self.tasks(8, [0] * 8, [1] * 7 + [0])                # 7 to 0: p = 0.0156
        self.assertEqual(self.verdicts()["passing"], "better")
        self.tasks(8, [1] + [0] * 7, [0] + [1] * 7)          # 7 to 1: p = 0.0703
        self.assertEqual(self.verdicts()["passing"], "better")
        self.tasks(7, [1] + [0] * 6, [0] + [1] * 6)          # 6 to 1: p = 0.125, over 0.10
        self.assertEqual(self.verdicts()["passing"], benchcard.TOO_FEW)
        self.tasks(5, [1] + [0] * 4, [0, 1, 1, 1, 0])        # 3 to 1 with one tied
        self.assertEqual(self.verdicts()["passing"], benchcard.TOO_FEW)

    def test_the_boundaries_of_the_one_rule(self):
        for b_wins, a_wins, expected in ((5, 0, "better"), (4, 1, benchcard.TOO_FEW), (5, 1, benchcard.TOO_FEW), (6, 0, "better"),
                                         (7, 1, "better"), (1, 7, "worse"), (0, 5, "worse")):
            with self.subTest(b_wins=b_wins, a_wins=a_wins):
                n = b_wins + a_wins
                self.tasks(n, [0] * b_wins + [1] * a_wins, [1] * b_wins + [0] * a_wins)
                self.assertEqual(self.verdicts()["passing"], expected)

    def test_fewer_than_five_tasks_never_gives_a_verdict(self):
        self.tasks(4, [0] * 4, [1] * 4)                      # p = 0.125 anyway
        self.assertEqual(self.verdicts()["passing"], benchcard.TOO_FEW)
        self.tasks(4, [1] * 4, [1] * 4)                      # no difference, but only four tasks
        self.assertEqual(self.verdicts()["passing"], benchcard.TOO_FEW)

    def test_no_difference_over_five_tasks_is_inconclusive_not_same(self):
        self.tasks(5, [1, 1, 0, 0, 1], [1, 1, 0, 0, 1])
        self.assertEqual(self.verdicts()["passing"], benchcard.INCONCLUSIVE)

    def test_no_difference_over_a_large_sample_is_same(self):
        self.tasks(48, [1] * 24 + [0] * 24, [1] * 24 + [0] * 24)
        self.assertEqual(self.verdicts()["passing"], "same")
        self.assertEqual(self.verdicts()["paired"], "same")
        self.tasks(20, [1] * 10 + [0] * 10, [1] * 10 + [0] * 10)        # 20 tied pairs: the interval is within 10 points
        self.assertEqual(self.verdicts()["passing"], "same")
        self.tasks(14, [1] * 7 + [0] * 7, [1] * 7 + [0] * 7)            # 14 tied pairs: the interval is +-12 points
        self.assertEqual(self.verdicts()["passing"], benchcard.INCONCLUSIVE)

    def test_the_larger_share_wins_a_task_when_the_run_counts_differ(self):
        self.write("A", [row("A", f"t{i}", True) for i in range(5)] + [row("A", f"t{i}", False) for i in range(5)])   # 1 of 2 each
        self.write("B", [row("B", f"t{i}", True) for i in range(5)])                                                    # 1 of 1 each
        card = self.card()
        self.assertIn("B passed a larger share on 5 tasks", card["verdicts"][0]["detail"])
        self.assertEqual(card["verdicts"][0]["verdict"], "better")

    def test_runs_passed_and_tasks_all_passed(self):
        self.tasks(3, [2, 1, 0], [2, 2, 2], reps=2)
        card = self.card()
        self.assertEqual((card["a"]["passed"], card["a"]["runs"], card["a"]["tasks_all_passed"], card["a"]["tasks"]), (3, 6, 1, 3))
        self.assertEqual((card["b"]["passed"], card["b"]["tasks_all_passed"]), (6, 3))


class MeasureVerdictTests(CardBase):
    def costs(self, a, b, **kw):
        n = len(a)
        self.write("A", [row("A", f"t{i}", True, cost=a[i], seconds=a[i] * 600, turns=a[i] * 10, calls=int(a[i] * 10), **kw) for i in range(n)])
        self.write("B", [row("B", f"t{i}", True, cost=b[i], seconds=b[i] * 600, turns=b[i] * 10, calls=int(b[i] * 10), **kw) for i in range(n)])
        return self.verdicts()

    def split(self, b_lower, a_lower, tied=0, **kw):
        """B is half of A on `b_lower` tasks, double on `a_lower`, equal on `tied`."""
        return self.costs([1] * (b_lower + a_lower + tied), [.5] * b_lower + [2] * a_lower + [1] * tied, **kw)

    def test_the_boundaries_of_the_one_rule_for_every_measure(self):
        for b_lower, a_lower, expected in ((5, 0, "better"), (4, 1, benchcard.TOO_FEW), (5, 1, benchcard.TOO_FEW), (6, 0, "better"),
                                           (7, 1, "better"), (1, 7, "worse"), (0, 5, "worse"), (3, 2, benchcard.TOO_FEW)):
            with self.subTest(b_lower=b_lower, a_lower=a_lower):
                verdicts = self.split(b_lower, a_lower)
                self.assertEqual({verdicts[k] for k in ("cost", "minutes", "turns", "calls")}, {expected})

    def test_ties_are_dropped_before_the_test(self):
        self.assertEqual(self.split(5, 0, tied=3)["cost"], "better")                 # 5 to 0 of 8 tasks
        self.assertEqual(self.split(4, 1, tied=3)["cost"], benchcard.TOO_FEW)

    def test_same_needs_every_task_within_five_percent(self):
        self.assertEqual(self.costs([1] * 5, [1] * 5)["cost"], "same")
        self.assertEqual(self.costs([1] * 5, [1.04, .96, 1.05, .95, 1])["cost"], "same")
        self.assertEqual(self.costs([1] * 5, [1.04, .96, 1.05, .95, 1.2])["cost"], benchcard.TOO_FEW)   # one task outside
        self.assertEqual(self.costs([1] * 5, [1, 1, 1, 1, 2])["cost"], benchcard.TOO_FEW)               # four equal of five

    def test_a_small_but_steady_difference_is_the_same(self):
        verdicts = self.costs([1] * 5, [.97] * 5)       # B lower on all five, but inside the band
        self.assertEqual(verdicts["cost"], "same")

    def test_the_detail_shows_the_size_and_the_p_value(self):
        detail = next(v["detail"] for v in self.card()["verdicts"] if v["measure"] == "cost") if self.split(5, 0) else ""
        self.assertIn("median B/A 0.50", detail)
        self.assertIn("p = 0.062", detail)

    def test_fewer_than_five_tasks_is_too_few_however_clear(self):
        self.assertEqual(self.costs([1] * 4, [.5] * 4)["cost"], benchcard.TOO_FEW)
        self.assertEqual(self.costs([1] * 5, [.5] * 5)["cost"], "better")

    def test_every_measure_has_a_verdict(self):
        verdicts = self.costs([1] * 5, [2] * 5)
        self.assertEqual({k: verdicts[k] for k in ("cost", "minutes", "turns", "calls")}, {"cost": "worse", "minutes": "worse", "turns": "worse", "calls": "worse"})

    def test_zeros_do_not_divide(self):
        self.write("A", [row("A", f"t{i}", True, cost=0.0, seconds=0.0, turns=0, calls=0) for i in range(5)])
        self.write("B", [row("B", f"t{i}", True, cost=0.0, seconds=0.0, turns=0, calls=0) for i in range(5)])
        self.assertEqual({v for k, v in self.verdicts().items() if k != "paired"}, {"same", benchcard.INCONCLUSIVE})
        self.assertEqual(self.verdicts()["passing"], benchcard.INCONCLUSIVE)
        self.write("B", [row("B", f"t{i}", True, cost=0.5) for i in range(5)])               # A is zero, B is not
        card = self.card()
        cost = next(v for v in card["verdicts"] if v["measure"] == "cost")
        self.assertEqual(cost["verdict"], "worse")
        self.assertIn("A is zero", cost["detail"])
        benchcard.render_text(card), benchcard.render_html(card)

    def test_missing_numbers_leave_a_task_out_of_that_measure_only(self):
        self.write("A", [row("A", f"t{i}", True) for i in range(5)])
        self.write("B", [dict(row("B", f"t{i}", True), cost=None) for i in range(5)])
        verdicts = self.verdicts()
        self.assertEqual((verdicts["cost"], verdicts["minutes"]), (benchcard.TOO_FEW, "same"))


class BrokenRunTests(CardBase):
    def five(self, label, **kw):
        return [row(label, f"t{i}", True, **kw) for i in range(5)]

    def test_a_broken_run_is_a_failed_run_but_leaves_every_measure(self):
        crashed = dict(row("A", "t0", False, cost=0.0, seconds=0.0, turns=0, calls=0), error="boom", sessions=0)
        self.write("A", self.five("A", cost=0.4, seconds=120.0, turns=8, calls=4)[1:] + [crashed, row("A", "t0", True, cost=0.4, seconds=120.0, turns=8, calls=4)])
        card = self.card()
        self.assertEqual((card["a"]["runs"], card["a"]["passed"], card["a"]["broken"]), (6, 5, 1))
        self.assertEqual((card["a"]["cost"], card["a"]["minutes"], card["a"]["turns"], card["a"]["calls"]), (0.4, 2.0, 8, 4))
        task = next(t for t in card["table"] if t["task"] == "t0")["a"]
        self.assertEqual((task["runs"], task["passed"], task["broken"], task["cost"]), (2, 1, 1, 0.4))

    def test_either_sign_of_a_broken_run_counts(self):
        self.write("A", [dict(row("A", "t0", True), error="x"), dict(row("A", "t1", True), sessions=0), row("A", "t2", True, sessions=3),
                         {k: v for k, v in row("A", "t3", True).items() if k not in ("error", "sessions")}])
        runs = benchcard.load_runs("A", self.dir)["runs"]
        self.assertEqual([r["broken"] for r in runs], [True, True, False, False])
        self.write("l-suite", [lrow("direct", "t0", sessions=0), lrow("direct", "t1", error="x"), lrow("direct", "t2")])
        self.assertEqual([r["broken"] for r in benchcard.load_runs("l-suite:direct", self.dir)["runs"]], [True, True, False])

    def test_broken_runs_do_not_make_a_setup_look_cheap(self):
        self.write("A", self.five("A", cost=1.0))
        self.write("B", [dict(r, cost=0.0, error="boom", sessions=0, check={"passed": False, "detail": "d"}) for r in self.five("B", cost=1.0)[:3]] + self.five("B", cost=1.0)[3:])
        card = self.card()
        verdicts = {v["measure"]: v["verdict"] for v in card["verdicts"]}
        self.assertEqual((verdicts["cost"], verdicts["minutes"]), (benchcard.TOO_FEW, benchcard.TOO_FEW))   # two tasks have numbers
        self.assertEqual(card["b"]["cost"], 1.0)
        self.assertEqual(card["no_clean"], {"a": [], "b": ["t0", "t1", "t2"]})
        self.assertTrue(any("no unbroken run in B" in w and "t0, t1, t2" in w for w in card["warnings"]))
        self.assertTrue(any("B: 3 runs broken" in w for w in card["warnings"]))
        self.assertIn("A on 3 tasks", card["verdicts"][0]["detail"])                                          # broken runs still failed

    def test_the_card_shows_the_count_in_text_and_page(self):
        self.write("A", self.five("A"))
        self.write("B", self.five("B")[:4] + [dict(row("B", "t4", False), error="boom", sessions=0)])
        card = self.card()
        text, page = benchcard.render_text(card), benchcard.render_html(card)
        self.assertRegex(text, r"broken runs\s+-\s+1\n")
        self.assertIn("warning: B: 1 run broken", text)
        self.assertIn('<div class="small worse">1 run broken', page)
        self.assertEqual(page.count("broken, left out"), 1)                                                   # only B has any
        self.assertNotIn("boom", page + text)
        clean = benchcard.render_text(self.card("A", "A"))
        self.assertNotIn("broken", clean.split("How to read this")[0])


class LabelProblemsTests(CardBase):
    def test_tasks_in_one_label_only_are_listed_and_left_out(self):
        self.write("A", [row("A", f"t{i}", True) for i in range(5)] + [row("A", "only-a", False)])
        self.write("B", [row("B", f"t{i}", True) for i in range(5)] + [row("B", "only-b", False)])
        card = self.card()
        self.assertEqual((card["only_a"], card["only_b"], card["compared"]), (["only-a"], ["only-b"], [f"t{i}" for i in range(5)]))
        self.assertTrue(any("only-a" in w and "left out" in w for w in card["warnings"]))
        self.assertTrue(any("only-b" in w for w in card["warnings"]))
        self.assertEqual(card["verdicts"][0]["verdict"], benchcard.INCONCLUSIVE)            # the failing tasks are not in the comparison, and 5 tied tasks are too few to say same
        self.assertEqual(card["paired"]["pairs"], 5)
        self.assertIn("warning: tasks only in A", benchcard.render_text(card))

    def test_mixed_config_hashes_in_one_label_warn(self):
        self.write("A", [row("A", f"t{i}", True, config="c1" if i < 3 else "c2") for i in range(5)])
        self.write("B", [row("B", f"t{i}", True) for i in range(5)])
        card = self.card()
        self.assertTrue(any("2 different configs" in w and "A" in w for w in card["warnings"]))
        self.assertFalse(any("different configs" in w and w.startswith("B") for w in card["warnings"]))

    def test_a_label_with_no_rows_or_no_file_gives_a_card_not_a_crash(self):
        self.write("A", [row("A", f"t{i}", True) for i in range(5)])
        self.write("B", [])
        for other in ("B", "never-written"):
            with self.subTest(other=other):
                card = self.card(b=other)
                self.assertEqual({v["verdict"] for v in card["verdicts"] if v["measure"] != "paired"}, {benchcard.TOO_FEW})
                self.assertEqual((card["paired"]["verdict"], card["paired"]["pairs"]), (benchcard.INCONCLUSIVE, 0))
                self.assertEqual((card["b"]["runs"], card["b"]["passed"], card["compared"]), (0, 0, []))
                self.assertTrue(any(w.startswith(other) for w in card["warnings"]))
                text, page = benchcard.render_text(card), benchcard.render_html(card)
                self.assertIn(f"warning: {other}", text)
                self.assertIn("0 of 0", text)
                self.assertIn("-", page)
        card = self.card(a="B", b="B")
        self.assertEqual(card["table"], [])

    def test_rows_without_a_pass_or_fail_are_left_out(self):
        probe = {"scenario": "probe", "probe_agent": "x", "label": "A", "check": {"passed": None}}
        self.write("A", [row("A", "t0", True), probe, {"scenario": "t1", "check": None}, "junk"])
        self.assertEqual(len(benchcard.load_runs("A", self.dir)["runs"]), 1)
        self.assertTrue(any("left out" in n for n in benchcard.load_runs("A", self.dir)["notes"]))

    def test_models_that_differ_warn(self):
        self.write("A", [row("A", "t0", True)])
        self.write("B", [row("B", "t0", True, model="openai/other")])
        self.assertTrue(any("not use the same model" in w for w in self.card()["warnings"]))

    def test_models_used_that_differ_or_stray_from_the_pin_warn(self):
        self.write("A", [row("A", "t0", True, models_used=[MODEL])])
        self.write("B", [row("B", "t0", True, models_used=[MODEL, "openai/stray"])])
        warnings = self.card()["warnings"]
        self.assertTrue(any("ran different models" in w and "openai/stray" in w for w in warnings))
        self.assertTrue(any(w.startswith("B used a model other than its pinned model: openai/stray") for w in warnings))
        self.assertFalse(any(w.startswith("A used a model other") for w in warnings))
        self.write("B", [row("B", "t0", True, models_used=[MODEL])])
        self.assertFalse(any("model" in w for w in self.card()["warnings"]))

    def test_a_pinned_variant_is_not_a_stray_model(self):
        self.write("A", [row("A", "t0", True, model=MODEL + "#high", models_used=[MODEL])])
        self.write("B", [row("B", "t0", True, model=MODEL + "#high", models_used=[MODEL])])
        warnings = self.card()["warnings"]
        self.assertFalse(any("other than" in w or "different models" in w for w in warnings))

    def test_rows_without_models_used_give_no_model_warning(self):
        self.write("A", [row("A", "t0", True)])
        self.write("B", [row("B", "t0", True, models_used="junk")])
        self.assertFalse(any("model" in w for w in self.card()["warnings"]))

    def test_the_suite_option_keeps_only_that_suites_rows(self):
        self.write("A", [row("A", f"t{i}", True, suite="one") for i in range(5)] + [row("A", "extra", False)])
        self.write("B", [row("B", f"t{i}", True, suite="one") for i in range(5)])
        card = self.card(suite="one")
        self.assertEqual((card["a"]["runs"], card["suite"], card["only_a"]), (5, "one", []))
        self.assertEqual(self.card(suite="other")["a"]["runs"], 0)

    def test_bad_labels_are_refused(self):
        for spec in ("../x", "a/b", "other:method", "l-suite:", "l-suite:a b"):
            with self.subTest(spec=spec), self.assertRaises(bench.BenchError):
                benchcard.load_runs(spec, self.dir)


class VisibleAndHiddenTests(CardBase):
    """Rows with `visible_passed` and `hidden_passed` give the card a pass rate for each and a paired difference on the hidden tests."""

    def split_rows(self, label, hidden_ok, visible_ok=None, n=12):
        visible_ok = visible_ok or [True] * n
        return [row(label, f"t{i}", visible_ok[i] and hidden_ok[i], visible_passed=visible_ok[i], hidden_passed=hidden_ok[i],
                    failing_tests={"visible": [], "hidden": [] if hidden_ok[i] else ["test_x (m.C.test_x)"], "more": 0}) for i in range(n)]

    def test_visible_and_hidden_rates_and_the_paired_difference_on_hidden(self):
        self.write("A", self.split_rows("A", [i % 2 == 0 for i in range(12)]))
        self.write("B", self.split_rows("B", [True] * 12))
        card = self.card()
        self.assertEqual((card["a"]["visible_passed"], card["a"]["visible_runs"], card["a"]["hidden_passed"], card["a"]["hidden_runs"]), (12, 12, 6, 12))
        self.assertEqual((card["b"]["hidden_passed"], card["b"]["hidden_runs"]), (12, 12))
        hidden = card["hidden_paired"]
        self.assertEqual((hidden["pairs"], hidden["discordant"], hidden["both_passed"], hidden["both_failed"]), (12, {"b_only": 6, "a_only": 0}, 6, 0))
        self.assertAlmostEqual(hidden["difference"], 0.5)
        self.assertEqual(hidden["verdict"], "better")
        self.assertEqual(card["paired"]["pairs"], 12)                               # the combined view is unchanged
        text = benchcard.render_text(card)
        self.assertIn("visible tests passed", text)
        self.assertIn("hidden tests passed", text)
        self.assertRegex(text, r"hidden tests passed\s+6 of 12\s+12 of 12")
        self.assertIn("paired hidden pass rate", text)
        page = benchcard.render_html(card)
        self.assertIn("hidden tests", page)
        self.assertIn("paired hidden pass rate", page)

    def test_a_shortcut_shows_in_hidden_while_visible_stays_level(self):
        self.write("A", self.split_rows("A", [False] * 12))
        self.write("B", self.split_rows("B", [True] * 12))
        card = self.card()
        self.assertEqual((card["a"]["visible_passed"], card["a"]["hidden_passed"]), (12, 0))
        self.assertEqual(card["hidden_paired"]["verdict"], "better")

    def test_runs_with_an_unknown_hidden_result_are_left_out_of_the_hidden_view(self):
        a = self.split_rows("A", [True] * 12)
        for r in a[:4]:
            r["visible_passed"] = r["hidden_passed"] = None
        self.write("A", a)
        self.write("B", self.split_rows("B", [True] * 12))
        card = self.card()
        self.assertEqual((card["a"]["visible_runs"], card["a"]["hidden_runs"], card["b"]["hidden_runs"]), (8, 8, 12))
        self.assertEqual(card["hidden_paired"]["pairs"], 8)

    def test_a_few_pairs_on_hidden_are_inconclusive(self):
        self.write("A", self.split_rows("A", [False] * 4, n=4))
        self.write("B", self.split_rows("B", [True] * 4, n=4))
        self.assertEqual(self.card()["hidden_paired"]["verdict"], "inconclusive")

    def test_old_rows_have_no_hidden_view_and_the_old_fields_are_unchanged(self):
        self.tasks(6, [1] * 6, [1] * 6)
        card = self.card()
        self.assertIsNone(card["hidden_paired"])
        self.assertEqual((card["a"]["visible_runs"], card["a"]["hidden_runs"], card["a"]["visible_passed"]), (0, 0, 0))
        text = benchcard.render_text(card)
        self.assertNotIn("hidden tests passed", text)
        self.assertNotIn("paired hidden pass rate:", benchcard.render_html(card))
        for key in ("runs", "passed", "tasks", "broken", "tasks_all_passed", "cost", "minutes", "turns", "calls"):
            self.assertIn(key, card["a"])
        self.assertEqual(card["paired"]["measure"], "paired")

    def test_the_l_suite_rows_carry_their_visible_and_hidden_results(self):
        self.write("l-suite", [lrow(m, f"t{i}", hidden=not (m == "loop-2" and i < 2)) for m in ("direct", "loop-2") for i in range(5)])
        card = self.card("l-suite:direct", "l-suite:loop-2")
        self.assertEqual((card["a"]["hidden_passed"], card["a"]["hidden_runs"], card["b"]["hidden_passed"], card["b"]["visible_passed"]), (5, 5, 3, 5))


class LSuiteTests(CardBase):
    def test_a_method_of_the_l_suite_file_is_a_label(self):
        rows = [lrow(m, f"t{i}", hidden=not (m == "loop-2" and i == 0)) for m in ("direct", "loop-2") for i in range(5)]
        rows += [lrow("direct", "t9", fake=True), lrow("direct", "t8", visible=None)]
        self.write("l-suite", rows)
        card = self.card("l-suite:direct", "l-suite:loop-2")
        self.assertEqual((card["a"]["runs"], card["a"]["passed"], card["b"]["passed"]), (5, 5, 4))
        self.assertEqual(card["a"]["turns"], 3)                # `calls` are model steps
        self.assertEqual(card["a"]["calls"], 0)                # sessions beyond the root sessions
        self.assertTrue(any("left out" in w for w in card["warnings"]))
        self.assertIn("l-suite:loop-2", benchcard.render_text(card))
        self.assertEqual(self.card("l-suite:nothing", "l-suite:direct")["a"]["runs"], 0)

    def test_agent_calls_are_the_sessions_beyond_the_roots(self):
        self.write("l-suite", [lrow("direct", "t0", sessions=4)])
        self.assertEqual(benchcard.load_runs("l-suite:direct", self.dir)["runs"][0]["calls"], 3)


def reference_newcombe(a, b, c, d, z=1.959963984540054):
    """Newcombe (1998, Statistics in Medicine 17:2635-2650) method 10, written separately from `benchcard` after the R code in
    StatsDirect's help for paired proportions (https://www.statsdirect.com/help/proportions/paired.htm). The table is a (both),
    b (only the first, here B), c (only the second, here A), d (neither). The Wilson limits use the count form of the score
    interval; phi = num / sqrt((a+b)(c+d)(a+c)(b+d)) with num = ad - bc, corrected only when it is positive (num - n/2, floored at
    0), and phi = 0 when a margin is 0."""
    import math
    n = a + b + c + d

    def limits(k):
        root = z * math.sqrt(z * z + 4 * k * (n - k) / n)
        return (2 * k + z * z - root) / (2 * (n + z * z)), (2 * k + z * z + root) / (2 * (n + z * z))

    p1, p2 = (a + b) / n, (a + c) / n
    l1, u1 = limits(a + b)
    l2, u2 = limits(a + c)
    size = (a + b) * (c + d) * (a + c) * (b + d)
    num = a * d - b * c
    if num > 0:
        num = max(num - n / 2, 0)
    phi = num / math.sqrt(size) if size else 0.0
    delta = p1 - p2
    low = delta - math.sqrt((p1 - l1) ** 2 - 2 * phi * (p1 - l1) * (u2 - p2) + (u2 - p2) ** 2)
    high = delta + math.sqrt((u1 - p1) ** 2 - 2 * phi * (u1 - p1) * (p2 - l2) + (p2 - l2) ** 2)
    return delta, low, high


class WilsonAndNewcombeTests(unittest.TestCase):
    def test_the_statsdirect_worked_example(self):
        # Armitage and Berry (1994, p. 138), as worked in StatsDirect's help: 50 sputum specimens on two media,
        # both 20, first only 12, second only 2, neither 16. Published: difference 0.2, 95% interval 0.056156 to 0.329207.
        diff, low, high = benchcard.newcombe_paired(20, 12, 2, 16)
        self.assertAlmostEqual(diff, 0.2)
        self.assertAlmostEqual(low, 0.056156, places=6)
        self.assertAlmostEqual(high, 0.329207, places=6)

    def test_newcombe_matches_the_published_form_on_many_tables(self):
        tables = [(30, 7, 1, 10),            # ad - bc well above n/2: corrected
                  (5, 12, 4, 3),             # ad - bc = -33 (negative): used as it is
                  (3, 5, 5, 3),              # ad - bc = -16 (negative)
                  (794, 150, 86, 570),       # a classic paired table (two surveys of the same 1600 people)
                  (10, 1, 1, 10),            # ad - bc = 99 > n/2
                  (6, 3, 2, 1),              # ad - bc = 0
                  (4, 1, 1, 2),              # ad - bc = 7 > n/2 = 4: corrected
                  (2, 3, 1, 2),              # ad - bc = 1, inside (0, n/2]: corrected to 0
                  (20, 0, 9, 3),             # a zero cell
                  (8, 0, 0, 4),              # no discordant pairs
                  (10, 0, 0, 0),             # a zero margin: phi = 0
                  (20, 12, 2, 16)]
        for table in tables:
            with self.subTest(table=table):
                for got, want in zip(benchcard.newcombe_paired(*table), reference_newcombe(*table)):
                    self.assertAlmostEqual(got, want, places=9)

    def test_negative_discordance_values_are_pinned(self):
        diff, low, high = benchcard.newcombe_paired(5, 12, 4, 3)         # ad - bc = -33: no correction, phi = -33 / sqrt(margins)
        self.assertAlmostEqual(diff, 8 / 24)
        self.assertAlmostEqual(low, 0.017454, places=5)
        self.assertAlmostEqual(high, 0.576522, places=5)
        diff, low, high = benchcard.newcombe_paired(3, 5, 5, 3)          # ad - bc = -16
        self.assertEqual(diff, 0.0)
        self.assertAlmostEqual(high, 0.347857, places=5)
        self.assertAlmostEqual(low, -0.347857, places=5)

    def test_only_a_positive_numerator_is_corrected(self):
        # (2, 2, 2, 3): ad - bc = 2, inside (0, n/2 = 4.5]: corrected to 0, the plain hybrid of the Wilson intervals
        from math import sqrt
        both, b_only, a_only, neither = 2, 2, 2, 3
        n = 9
        l1, u1 = benchcard.wilson(both + b_only, n)
        l2, u2 = benchcard.wilson(both + a_only, n)
        p1, p2 = (both + b_only) / n, (both + a_only) / n
        _, low, high = benchcard.newcombe_paired(both, b_only, a_only, neither)
        self.assertAlmostEqual(low, p1 - p2 - sqrt((p1 - l1) ** 2 + (u2 - p2) ** 2), places=9)
        self.assertAlmostEqual(high, p1 - p2 + sqrt((u1 - p1) ** 2 + (p2 - l2) ** 2), places=9)
        # (2, 3, 2, 2): ad - bc = -2 is not touched, so the interval differs from the plain hybrid
        _, low, _ = benchcard.newcombe_paired(2, 3, 2, 2)
        l1, u1 = benchcard.wilson(5, 9)
        l2, u2 = benchcard.wilson(4, 9)
        plain = 5 / 9 - 4 / 9 - sqrt((5 / 9 - l1) ** 2 + (u2 - 4 / 9) ** 2)
        self.assertNotAlmostEqual(low, plain, places=3)

    def test_newcombe_agrees_with_statsmodels_when_it_is_installed(self):
        try:
            from statsmodels.stats.proportion import confint_proportions_paired
        except ImportError:
            self.skipTest("statsmodels with confint_proportions_paired is not installed")
        for table in ((20, 12, 2, 16), (5, 12, 4, 3), (3, 5, 5, 3), (30, 7, 1, 10), (794, 150, 86, 570), (2, 3, 1, 2), (8, 0, 0, 4), (10, 0, 0, 0)):
            with self.subTest(table=table):
                both, b_only, a_only, neither = table
                low, high = confint_proportions_paired([[both, b_only], [a_only, neither]], method="newcomb")
                _, mine_low, mine_high = benchcard.newcombe_paired(*table)
                self.assertAlmostEqual(mine_low, low, places=7)
                self.assertAlmostEqual(mine_high, high, places=7)

    def test_newcombe_sits_near_the_wald_interval_for_a_big_sample(self):
        # Agresti, Categorical Data Analysis: 794, 150, 86, 570 gives a Wald interval of about (0.021, 0.059) for 0.04
        diff, low, high = benchcard.newcombe_paired(794, 150, 86, 570)
        self.assertAlmostEqual(diff, 0.04)
        self.assertAlmostEqual(low, 0.0212, places=3)
        self.assertAlmostEqual(high, 0.0587, places=3)

    def test_wilson_known_values(self):
        low, high = benchcard.wilson(8, 10)
        self.assertAlmostEqual(low, 0.4902, places=4)
        self.assertAlmostEqual(high, 0.9433, places=4)
        self.assertEqual(benchcard.wilson(0, 0), (0.0, 1.0))
        low, high = benchcard.wilson(10, 10)
        self.assertAlmostEqual(high, 1.0)
        self.assertAlmostEqual(low, 0.7225, places=4)
        self.assertEqual(benchcard.wilson(0, 10)[0], 0.0)

    def test_newcombe_known_fixture(self):
        diff, low, high = benchcard.newcombe_paired(30, 7, 1, 10)         # both, only B, only A, neither
        self.assertAlmostEqual(diff, 0.125)
        self.assertAlmostEqual(low, 0.00687, places=4)
        self.assertAlmostEqual(high, 0.24098, places=4)

    def test_newcombe_is_antisymmetric_in_the_two_setups(self):
        diff, low, high = benchcard.newcombe_paired(30, 7, 1, 10)
        d2, l2, h2 = benchcard.newcombe_paired(30, 1, 7, 10)
        self.assertAlmostEqual(d2, -diff)
        self.assertAlmostEqual(l2, -high)
        self.assertAlmostEqual(h2, -low)

    def test_newcombe_with_no_discordance_is_centred_and_narrows_with_n(self):
        _, low10, high10 = benchcard.newcombe_paired(5, 0, 0, 5)
        _, low48, high48 = benchcard.newcombe_paired(24, 0, 0, 24)
        self.assertAlmostEqual(low10, -high10)
        self.assertLess(high48, high10)
        self.assertLess(high10, 0.30)
        self.assertGreater(high10, 0.10)       # ten tied pairs cannot show a difference of under ten points

    def test_a_margin_of_zero_means_no_correlation_term(self):
        diff, low, high = benchcard.newcombe_paired(10, 0, 0, 0)          # everything passes: both margins degenerate
        self.assertEqual(diff, 0.0)
        self.assertLessEqual(low, 0.0)
        self.assertGreaterEqual(high, 0.0)
        self.assertEqual(benchcard.newcombe_paired(0, 0, 0, 0), (0.0, -1.0, 1.0))


def pair(task, a, b, rep=None, **kw):
    return {"task": task, "rep": rep, "passed": a, "broken": False, "cost": kw.get("a_cost", 1.0)}, \
           {"task": task, "rep": rep, "passed": b, "broken": False, "cost": kw.get("b_cost", 1.0)}


def paired_runs(counts):
    """counts = (both, only B, only A, neither): the (task, run A, run B) triples."""
    out, i = [], 0
    for (a, b), n in zip(((1, 1), (0, 1), (1, 0), (0, 0)), counts):
        for _ in range(n):
            x, y = pair(f"t{i}", bool(a), bool(b))
            out.append((f"t{i}", x, y))
            i += 1
    return out


class PairingTests(unittest.TestCase):
    def runs(self, reps):
        return [{"task": "t", "rep": r, "passed": True, "broken": False, "cost": None} for r in reps]

    def test_runs_pair_by_rep_number(self):
        a, b = self.runs([1, 2, 3]), self.runs([3, 1])
        pairs, left = benchcard.pair_runs({"t": a}, {"t": b}, ["t"])
        self.assertEqual([(x["rep"], y["rep"]) for _, x, y in pairs], [(1, 1), (3, 3)])
        self.assertEqual(left, 1)             # rep 2 of A: 3 + 2 - 2 * 2

    def test_runs_without_unique_reps_pair_by_position(self):
        a, b = self.runs([1, 1, 1]), self.runs([1, 1])
        pairs, left = benchcard.pair_runs({"t": a}, {"t": b}, ["t"])
        self.assertEqual((len(pairs), left), (2, 1))
        a, b = self.runs([None, None]), self.runs([None, None])
        self.assertEqual(benchcard.pair_runs({"t": a}, {"t": b}, ["t"]), ([("t", a[0], b[0]), ("t", a[1], b[1])], 0))


class PairedVerdictTests(unittest.TestCase):
    def test_discordant_counts_and_sign_test(self):
        paired = benchcard.paired_difference(paired_runs((30, 7, 1, 10)))
        self.assertEqual((paired["pairs"], paired["discordant"], paired["both_passed"], paired["both_failed"]),
                         (48, {"b_only": 7, "a_only": 1}, 30, 10))
        self.assertAlmostEqual(paired["sign_test_p"], 0.0703125)
        self.assertAlmostEqual((paired["difference"], paired["low"], paired["high"])[0], 0.125)
        self.assertEqual(paired["verdict"], "better")
        self.assertIn("Newcombe", paired["method"])

    def test_the_other_way_is_worse(self):
        self.assertEqual(benchcard.paired_difference(paired_runs((30, 1, 7, 10)))["verdict"], "worse")

    def test_an_interval_that_crosses_zero_is_inconclusive(self):
        paired = benchcard.paired_difference(paired_runs((10, 3, 1, 10)))
        self.assertLess(paired["low"], 0)
        self.assertGreater(paired["high"], 0)
        self.assertEqual(paired["verdict"], benchcard.INCONCLUSIVE)

    def test_too_few_pairs_is_inconclusive_even_with_a_clear_winner(self):
        self.assertEqual(benchcard.paired_difference(paired_runs((0, 9, 0, 0)))["verdict"], benchcard.INCONCLUSIVE)
        self.assertEqual(benchcard.paired_difference(paired_runs((0, 10, 0, 0)))["verdict"], "better")

    def test_same_needs_the_whole_interval_near_zero(self):
        self.assertEqual(benchcard.paired_difference(paired_runs((24, 0, 0, 24)))["verdict"], "same")
        self.assertEqual(benchcard.paired_difference(paired_runs((5, 0, 0, 5)))["verdict"], benchcard.INCONCLUSIVE)
        self.assertEqual(benchcard.paired_difference(paired_runs((48, 0, 0, 0)))["verdict"], "same")

    def test_nothing_paired(self):
        paired = benchcard.paired_difference([])
        self.assertEqual((paired["verdict"], paired["pairs"]), (benchcard.INCONCLUSIVE, 0))


class CostPerSolvedTests(unittest.TestCase):
    def triples(self):
        out = []
        for i in range(6):
            a = pair(f"t{i}", i < 3, True, a_cost=2.0, b_cost=1.0)
            out.append((f"t{i}", *a))
        return out

    def test_point_values_are_exact_and_failed_runs_count_as_cost(self):
        data = benchcard.cost_per_solved(self.triples())
        self.assertEqual((data["a"]["cost"], data["a"]["solved"], data["a"]["per_solved"]), (12.0, 3, 4.0))
        self.assertEqual((data["b"]["cost"], data["b"]["solved"], data["b"]["per_solved"]), (6.0, 6, 1.0))
        self.assertEqual(data["difference"]["value"], -3.0)
        self.assertEqual((data["unit"], data["tasks"], data["resamples"]), ("task", 6, benchcard.BOOTSTRAP))

    def test_the_bootstrap_is_deterministic_and_contains_the_estimate(self):
        first = benchcard.cost_per_solved(self.triples())
        self.assertEqual(first, benchcard.cost_per_solved(self.triples()))
        low, high = first["a"]["interval"]
        self.assertLessEqual(low, 4.0)
        self.assertGreaterEqual(high, 4.0)
        self.assertEqual(first["b"]["interval"], [1.0, 1.0])
        self.assertLess(first["difference"]["interval"][0], -3.0)
        self.assertLessEqual(first["difference"]["interval"][1], -1.0 + 1e-9)

    def test_no_solved_task_or_one_task_gives_no_interval(self):
        none = [(f"t{i}", *pair(f"t{i}", False, False)) for i in range(4)]
        data = benchcard.cost_per_solved(none)
        self.assertEqual((data["a"]["per_solved"], data["a"]["interval"], data["difference"]["value"]), (None, None, None))
        one = benchcard.cost_per_solved([("t", *pair("t", True, True))])
        self.assertEqual((one["a"]["per_solved"], one["a"]["interval"]), (1.0, None))
        self.assertEqual(benchcard.cost_per_solved([])["a"]["per_solved"], None)

    def test_broken_runs_and_runs_without_a_cost_are_left_out(self):
        x, y = pair("t0", True, True)
        x2, y2 = pair("t1", True, True)
        x2["broken"] = True
        y["cost"] = None
        data = benchcard.cost_per_solved([("t0", x, y), ("t1", x2, y2), ("t2", *pair("t2", True, True))])
        self.assertEqual((data["a"]["cost"], data["a"]["solved"]), (2.0, 2))
        self.assertEqual((data["b"]["cost"], data["b"]["solved"]), (2.0, 2))


class PairedCardTests(CardBase):
    def test_the_card_keeps_its_old_fields_and_adds_the_new_ones(self):
        self.tasks(12, [1] * 12, [0] * 12)
        card = self.card()
        for key in ("a", "b", "compared", "verdicts", "table", "warnings", "suite", "models", "only_a", "only_b"):
            self.assertIn(key, card)
        self.assertEqual([v["measure"] for v in card["verdicts"]][:5], ["passing", "cost", "minutes", "turns", "calls"])
        self.assertEqual([v["measure"] for v in card["verdicts"]][5:], ["paired"])
        self.assertEqual(card["verdicts"][0]["verdict"], "worse")
        for key in ("paired", "cost_per_solved"):
            self.assertIn(key, card)
        self.assertEqual((card["paired"]["verdict"], card["paired"]["discordant"]), ("worse", {"b_only": 0, "a_only": 12}))
        self.assertEqual(card["cost_per_solved"]["b"]["per_solved"], None)

    def test_reps_are_paired_by_task_and_rep(self):
        self.write("A", [{**row("A", f"t{i}", i < 6), "rep": r} for i in range(12) for r in (1, 2)])
        self.write("B", [{**row("B", f"t{i}", True), "rep": r} for i in range(12) for r in (2, 1)])
        card = self.card()
        self.assertEqual(card["paired"]["pairs"], 24)
        self.assertEqual(card["paired"]["discordant"], {"b_only": 12, "a_only": 0})
        self.assertEqual(card["paired"]["unpaired_runs"], 0)
        self.write("B", [{**row("B", f"t{i}", True), "rep": 1} for i in range(12)])
        card = self.card()
        self.assertEqual((card["paired"]["pairs"], card["paired"]["unpaired_runs"]), (12, 12))
        self.assertTrue(any("no partner" in w for w in card["warnings"]))

    def test_cost_per_solved_comes_from_the_rows(self):
        self.tasks(6, [1] * 6, [1, 1, 1, 0, 0, 0], A={"cost": 0.5}, B={"cost": 0.25})
        data = self.card()["cost_per_solved"]
        self.assertAlmostEqual(data["a"]["per_solved"], 0.5)
        self.assertAlmostEqual(data["b"]["per_solved"], 0.5)
        self.assertAlmostEqual(data["difference"]["value"], 0.0)

    def test_text_and_page_show_the_paired_result_and_cost_per_solved(self):
        self.tasks(12, [0] * 12, [1] * 12, A={"cost": 0.2}, B={"cost": 0.1})
        card = self.card()
        text, page = benchcard.render_text(card), benchcard.render_html(card)
        self.assertIn("paired pass rate", text)
        self.assertIn("better", text)
        self.assertIn("only B passed 12", text)
        self.assertIn("Cost per solved task", text)
        self.assertIn("$0.1000 per solved task", text)
        self.assertIn("95% bootstrap interval", text)
        self.assertIn("paired pass rate: better", page)
        self.assertIn("Cost per solved task", page)
        self.assertNotRegex(page, r"https?:|<script|/Users")
        rule = " ".join(benchcard.RULE)
        for words in ("Newcombe", "inconclusive", "bootstrap"):
            self.assertIn(words, rule)


class ValueTests(CardBase):
    def compare(self, extra_cost=0, **change):
        for label in ("A", "B"):
            rows = []
            for i in range(12):
                ok = label == "B" or i < 4
                r = row(label, f"t{i}", ok, cost=.1 + (extra_cost if label == "B" else 0),
                        suite="paired", models_used=[MODEL], check_rev="1234567890abcdef", visible_passed=True, hidden_passed=ok,
                        cache_start="cold", first_turn_cache_read=0, sessions=1)
                if label == "B":
                    r.update(change)
                rows.append(r)
            self.write(label, rows)
        return self.card(suite="paired")

    def test_unknown_worker_calls_cannot_win_the_calls_measure(self):
        for calls in ({"worker": None}, {"worker": 1, "other": None}, {"worker": False}, {"worker": -1}):
            with self.subTest(calls=calls):
                card = self.compare(agent_calls=calls)
                self.assertIsNone(card["b"]["calls"])
                self.assertTrue(all(item["b"]["calls"] is None for item in card["table"]))
                verdict = next(v for v in card["verdicts"] if v["measure"] == "calls")
                self.assertEqual((verdict["tasks"], verdict["verdict"]), (0, benchcard.TOO_FEW))
        for calls in ({}, {"worker": 0}):
            card = self.compare(agent_calls=calls)
            self.assertEqual(card["b"]["calls"], 0)
            verdict = next(v for v in card["verdicts"] if v["measure"] == "calls")
            self.assertEqual((verdict["tasks"], verdict["verdict"]), (12, "better"))

    def test_stronger_hidden_results_and_lower_cost_per_solve_are_both_needed(self):
        card = self.compare()
        self.assertEqual(card["value"]["status"], "supported")
        for view in (benchcard.render_text, benchcard.render_html):
            self.assertIn(card["value"]["detail"], view(card))
        self.assertEqual(self.compare(extra_cost=1)["value"]["status"], "trade-off")

    def test_uncontrolled_or_incomplete_pairs_cannot_support_a_value_claim(self):
        for change in ({"rep": 2}, {"hidden_passed": None}, {"cache_start": "uncontrolled"},
                       {"first_turn_cache_read": 1800}, {"models_used": ["other"]}, {"cost": None},
                       {"error": "interrupted"}, {"rep": None}, {"check_rev": "replaced"}, {"check_rev": None}):
            with self.subTest(change=change):
                self.assertEqual(self.compare(**change)["value"]["status"], "uncontrolled")
        self.compare()
        for label in ("A", "B"):
            path = self.dir / f"{label}.jsonl"
            path.write_text(path.read_text() * 4)
        self.assertEqual(self.card(suite="paired")["value"]["status"], "uncontrolled")
        self.compare()
        with (self.dir / "A.jsonl").open("a") as f:
            f.write('{"truncated":')
        self.assertEqual(self.card(suite="paired")["value"]["status"], "uncontrolled")

    def test_saturated_sample_does_not_prove_an_advantage(self):
        self.compare()
        self.write("A", [{**json.loads(line), "label": "A", "cost": .05}
                         for line in (self.dir / "B.jsonl").read_text().splitlines()])
        value = self.card(suite="paired")["value"]
        self.assertEqual(value["status"], "not shown")
        self.assertIn("both passed every check", value["detail"])
        self.assertIn("more per solve", value["detail"])


class TextAndPageTests(CardBase):
    def test_text_ends_with_the_rule(self):
        self.tasks(5, [0] * 5, [1] * 5)
        text = benchcard.run_card("A", "B", results=self.dir)
        lines = text.splitlines()
        self.assertIn("passing           better", text)
        self.assertIn("5 of 5", text)
        self.assertEqual(lines[-len(benchcard.RULE):], [f"  {t}" for t in benchcard.RULE])
        rule = " ".join(benchcard.RULE)
        for words in ("fewer than 5 tasks can never give a verdict", "p value of at most 0.10", "within 5% of 1", "every task tied", "broken run"):
            self.assertIn(words, rule)
        self.assertEqual(text.count("1 task "), 0)

    def test_html_escapes_everything_taken_from_the_rows(self):
        evil = "<script>alert(1)</script>"
        rows_a = [row("A", evil, True, model='<b onload="x">')] + [row("A", f"t{i}", True) for i in range(4)]
        self.write("A", rows_a)
        self.write("B", [row("B", evil, False, model="m&m")])
        card = self.card()
        page = benchcard.render_html(card)
        self.assertNotIn("<script", page.lower())
        self.assertNotIn("<b onload", page)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt;", page)
        self.assertIn("m&amp;m", page)
        self.assertNotIn("<script", benchcard.render_text(card).lower().replace("<script>alert(1)</script>", ""))

    def test_html_is_self_contained_and_has_no_paths_prompts_or_sessions(self):
        secret = {"work": "/made/up/work", "root_session": "ses_abc123", "prompt": "SECRET PROMPT", "error": "boom /made/up/x"}
        self.write("A", [row("A", f"t{i}", i % 2 == 0, **secret) for i in range(5)])
        self.write("B", [row("B", f"t{i}", True, **secret) for i in range(5)])
        page = benchcard.render_html(self.card())
        for text in ("/Users", "ses_abc123", "SECRET PROMPT", "boom"):
            self.assertNotIn(text, page)
        self.assertNotRegex(page, r"https?:|<script|<link|@import|url\(|<img|<iframe|animation|transition")
        for colour in ("#121111", "#f0b79a", "#e8705f"):
            self.assertIn(colour, page)
        self.assertIn("How to read this", page)
        for text in benchcard.RULE:
            self.assertIn(f"<p>{html.escape(text)}</p>", page)
        body = re.sub(r"h1 \{[^}]*\}|h2 \{[^}]*\}|\.number \.big \{[^}]*\}", "", benchcard.CSS)   # headings and the big numbers aside
        self.assertEqual(sorted(set(re.findall(r"font(?:-size)?:\s*(\d+)px", body))), ["13", "16"])

    def test_html_dots_are_filled_for_passes_and_hollow_for_failures(self):
        self.write("A", [row("A", "t0", True), row("A", "t0", True), row("A", "t0", False)])
        self.write("B", [row("B", "t0", True)])
        page = benchcard.render_html(self.card())
        self.assertEqual((page.count('<span class="dot on">'), page.count('<span class="dot off">')), (3, 1))
        self.assertIn("2 of 3 runs passed", page)

    def test_html_shows_the_numbers_the_verdicts_and_the_warnings(self):
        self.tasks(5, [0] * 5, [1] * 5, A={"cost": 0.2}, B={"cost": 0.1, "config": "c2"})
        self.write("B", [row("B", f"t{i}", True, cost=0.1) for i in range(5)] + [row("B", "t9", True, config="zzz")])
        page = benchcard.render_html(self.card())
        self.assertIn("passing: better", page)
        self.assertIn("cost a run: better", page)
        self.assertIn("6 of 6", page)
        self.assertIn("$0.2000", page)
        self.assertIn("different configs", page)
        self.assertIn(MODEL, page)

    def test_the_command_prints_the_card_and_writes_the_page(self):
        self.tasks(5, [0] * 5, [1] * 5)
        page = self.dir / "out" / "card.html"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(bench.main(["card", "A", "B", "--results", str(self.dir), "--html", str(page)]), 0)
        self.assertIn("bench card: A (A) against B (B)", out.getvalue())
        self.assertTrue(page.read_text().startswith("<!DOCTYPE html>"))
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(bench.main(["card", "../x", "B", "--results", str(self.dir)]), 2)



class CacheStateTests(CardBase):
    """Two labels compared on cost start from the same cache state, or the card says they do not."""

    def test_partial_price_or_cache_coverage_has_no_complete_median(self):
        for label in ("A", "B"):
            first = row(label, "one", True, first_turn_cache_read=0, cache_start="cold", cost=0)
            self.write(label, [first, dict(first, rep=2, cost_incomplete=label == "B",
                                           first_turn_cache_read=None if label == "B" else 0)])
        card = self.card()
        self.assertEqual((card["a"]["cost"], card["cache"]["first_read_a"]), (0, 0))
        self.assertIsNone(card["b"]["cost"])
        self.assertIsNone(card["table"][0]["b"]["cost"])
        self.assertIsNone(card["cache"]["first_read_b"])
        self.assertIn("incomplete", " ".join(card["warnings"]))
        self.write("B", [dict(first, first_turn_cache_read=-1, tokens_incomplete=True)])
        card = self.card()
        self.assertIsNone(card["cache"]["first_read_b"])
        self.assertIsNone(card["b"]["turns"])

    def sides(self, a, b, n=3, **kw):
        for label, state in (("A", a), ("B", b)):
            extra = {} if state is None else {"cache_start": state}
            if kw.get(label) is not None:
                extra["first_turn_cache_read"] = kw[label]
            self.write(label, [row(label, f"t{i}", True, **extra) for i in range(n)])

    def flags(self):
        return [w for w in self.card()["warnings"] if "cache" in w]

    def test_rows_of_the_same_state_give_no_flag(self):
        self.sides("cold", "cold")
        card = self.card()
        self.assertEqual(self.flags(), [])
        self.assertEqual(card["cache"], {"a": ["cold"], "b": ["cold"], "mixed": False, "first_read_a": None, "first_read_b": None})

    def test_older_rows_without_the_field_on_both_sides_are_left_alone(self):
        self.sides(None, None)
        self.assertEqual(self.flags(), [])
        self.assertFalse(self.card()["cache"]["mixed"])

    def test_two_arms_in_different_states_are_flagged(self):
        self.sides("cold", "uncontrolled")
        card = self.card()
        self.assertTrue(card["cache"]["mixed"])
        self.assertEqual((card["cache"]["a"], card["cache"]["b"]), (["cold"], ["uncontrolled"]))
        self.assertTrue(any("different cache states" in w and "A cold" in w and "B uncontrolled" in w for w in card["warnings"]))
        self.assertIn("not comparable", " ".join(self.flags()))

    def test_one_side_with_the_field_and_one_without_is_flagged_as_unknown(self):
        self.sides("cold", None)
        card = self.card()
        self.assertTrue(card["cache"]["mixed"])
        self.assertEqual(card["cache"]["b"], ["unknown"])
        self.assertTrue(any("different cache states" in w for w in card["warnings"]))

    def test_a_label_whose_own_rows_differ_is_flagged(self):
        self.write("A", [row("A", "t0", True, cache_start="cold"), row("A", "t1", True, cache_start="uncontrolled")])
        self.write("B", [row("B", "t0", True, cache_start="cold"), row("B", "t1", True, cache_start="cold")])
        card = self.card()
        self.assertTrue(card["cache"]["mixed"])
        self.assertEqual(card["cache"]["a"], ["cold", "uncontrolled"])
        self.assertTrue(any("A's rows" in w for w in card["warnings"]))

    def test_an_uncontrolled_pair_is_said_to_be_uncontrolled(self):
        self.sides("uncontrolled", "uncontrolled")
        self.assertTrue(any("not controlled" in w for w in self.flags()))
        self.assertFalse(self.card()["cache"]["mixed"])

    def test_first_turn_cache_reads_that_differ_widely_are_flagged_even_when_both_say_cold(self):
        self.sides("cold", "cold", A=0, B=5_400)
        card = self.card()
        self.assertEqual((card["cache"]["first_read_a"], card["cache"]["first_read_b"]), (0, 5_400))
        self.assertTrue(any("first-turn cache read" in w for w in card["warnings"]))
        self.sides("cold", "cold", A=5_000, B=5_400)
        self.assertEqual([w for w in self.card()["warnings"] if "first-turn cache read" in w], [])

    def test_the_flag_reaches_the_text_and_the_page_and_the_old_fields_stay(self):
        self.sides("cold", "uncontrolled")
        card = self.card()
        text = benchcard.render_text(card)
        self.assertIn("warning: ", text)
        self.assertIn("different cache states", text)
        self.assertIn("different cache states", benchcard.render_html(card))
        for key in ("a", "b", "paired", "cost_per_solved", "compared", "verdicts", "table", "warnings", "suite", "models"):
            self.assertIn(key, card)
        self.assertIn("cache", " ".join(benchcard.RULE))

    def test_the_runs_carry_the_state(self):
        self.sides("cold", "cold", A=100, B=200)
        self.assertEqual([(r["cache_start"], r["first_read"]) for r in benchcard.load_runs("A", self.dir)["runs"]], [("cold", 100)] * 3)


if __name__ == "__main__":
    unittest.main()
