"""Only synthetic scorecards and proposal evaluations; no inference or saved results."""
import importlib.util
import json
import unittest
from pathlib import Path

from agentgraph import bench, benchcard, improve
from tests import test_benchcard as cards, test_improve as proposals


class CardEvidenceTests(cards.CardBase):
    def test_l_suite_prices_follow_the_runner_even_for_legacy_loop_floors(self):
        spec = importlib.util.spec_from_file_location("l_suite", bench.SCENARIOS / "l-suite" / "run.py")
        runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
        for price in ({"cost": .2, "loop_cost": .5}, {"cost": None, "loop_cost": .5},
                      {"cost": 0, "loop_cost": 5e-324}, {"cost": 2, "loop_cost": 2.000000001},
                      {"cost": .3, "loop_cost": .1 + .2}, {"cost": .3, "loop_cost": .1 + .2, "cost_incomplete": True},
                      {"cost": 0, "loop_cost": 0}, {"cost": .4, "loop_cost": .2}, {"cost": .2}):
            with self.subTest(price=price):
                row = cards.lrow("loop-1", "t", **price)
                self.write("l-suite", [row])
                total, incomplete = runner._bill(row)
                converted = benchcard.load_runs("l-suite:loop-1", self.dir)["runs"][0]
                self.assertEqual(converted["cost"], None if incomplete else total)

    def test_a_legacy_loop_floor_cancels_the_entire_cost_per_solve_in_either_direction(self):
        self.write("l-suite", [cards.lrow("direct", "a"), cards.lrow("direct", "b"),
                               cards.lrow("loop-1", "a", cost=.2, loop_cost=.5), cards.lrow("loop-1", "b")])
        for order, side in ((("direct", "loop-1"), "b"), (("loop-1", "direct"), "a")):
            with self.subTest(order=order):
                card = self.card(*("l-suite:" + method for method in order))
                self.assertIsNone(card[side]["cost"])
                solved = card["cost_per_solved"]
                self.assertTrue(solved[side]["incomplete"])
                self.assertIsNone(solved[side]["per_solved"])
                self.assertIsNone(solved[side]["interval"])
                self.assertEqual(solved["difference"], {"value": None, "interval": None})
                self.assertIn("incomplete cost", " ".join(card["warnings"]))

    def write_arm(self, label, reps, **first):
        rows = []
        for i in range(12):
            passed = label == "B" or i >= 8
            for rep in reps:
                rows.append(cards.row(label, f"t{i}", passed, rep=rep, suite="toy", config=label,
                                      models_used=[cards.MODEL], check_rev="abcd", sessions=1, cache_start="cold",
                                      first_turn_cache_read=0, visible_passed=True, hidden_passed=passed))
        rows[0].update(first)
        self.write(label, rows)

    def test_a_duplicate_on_either_arm_cannot_create_pairs_in_any_view(self):
        self.write_arm("A", [1, 2])
        self.write_arm("B", [1, 1])
        for a, b in (("A", "B"), ("B", "A")):
            with self.subTest(order=a + b):
                card = self.card(a, b, suite="toy")
                self.assertEqual(card["value"]["status"], "uncontrolled")
                self.assertEqual((card["paired"]["pairs"], card["paired"]["unpaired_runs"]), (0, 48))
                self.assertIsNone(card["hidden_paired"])
                self.assertEqual(card["cost_per_solved"]["tasks"], 0)
                self.assertIn("duplicate", " ".join(card["warnings"]))

    def test_only_unambiguous_keys_survive_and_order_does_not_matter(self):
        self.write_arm("A", [1, 2, 3])
        for reps, n in (([3, 1, 1], 12), ([3, None, 2], 24), ([3, 4, 2], 24), ([3, True, 2], 24), ([3, 1, 2], 36)):
            with self.subTest(reps=reps):
                self.write_arm("B", reps)
                card = self.card(suite="toy")
                self.assertEqual((card["paired"]["pairs"], card["paired"]["unpaired_runs"]), (n, 72 - 2 * n))
                self.assertEqual(card["hidden_paired"]["pairs"], n)
                self.assertAlmostEqual(card["cost_per_solved"]["b"]["cost"], n * .1)
                self.assertEqual(card["value"]["status"], "supported" if n == 36 else "uncontrolled")

    def test_a_subtotal_or_missing_price_is_not_a_total_even_for_one_failed_run(self):
        self.write_arm("B", [1])
        for change in ({"cost": 0, "cost_incomplete": True}, {"cost": .01, "cost_incomplete": True},
                       {"cost": None}, {"cost": -1}, {"cost": False}):
            with self.subTest(change=change):
                self.write_arm("A", [1], **change)
                card = self.card(suite="toy")
                self.assertEqual(card["value"]["status"], "uncontrolled")
                self.assertIsNone(card["cost_per_solved"]["a"]["per_solved"])
                self.assertEqual(card["cost_per_solved"]["difference"], {"value": None, "interval": None})
                self.assertTrue(any("cost" in w and "incomplete" in w for w in card["warnings"]))

    def test_legacy_price_below_the_bill_blocks_value_but_keeps_descriptive_numbers(self):
        self.write_arm("A", [1])
        self.write_arm("B", [1], cost=0, cost_sessions=.5)
        card = self.card(suite="toy")
        self.assertEqual(card["value"]["status"], "uncontrolled")
        self.assertTrue(any("cost" in w and "session" in w for w in card["warnings"]))
        self.assertEqual(card["table"][0]["b"]["cost"], 0)
        self.write_arm("B", [1], cost=.1, cost_sessions=.1000005)
        self.assertEqual(self.card(suite="toy")["value"]["status"], "supported")

    def test_a_missing_cache_read_or_a_nonzero_one_cannot_hide_in_a_zero_median(self):
        self.write_arm("A", [1])
        for read in (None, 1, False):
            with self.subTest(read=read):
                self.write_arm("B", [1], first_turn_cache_read=read)
                card = self.card(suite="toy")
                self.assertEqual(card["value"]["status"], "uncontrolled")
                self.assertTrue(any("first-turn cache" in w for w in card["warnings"]))
        self.write_arm("B", [1], cost=0, cost_incomplete=False, first_turn_cache_read=0)
        self.assertEqual(self.card(suite="toy")["value"]["status"], "supported")


class LearningEvidenceTests(proposals.Base):
    def setUp(self):
        super().setUp()
        self.a, self.b, self.c = [proposals.case_id("held-out", 1000 * i) for i in (1, 2, 3)]

    def phase(self, name, *runs):
        return [improve._result_row(case, outcome, .1, 1, f"bench:{name}:{case}:r{rep}",
                                    identity=dict(model="local/fake", check_rev="abcd", config_hash=name, suite="toy", rep=rep))
                for case, rep, outcome in runs]

    def test_reweighting_unchanged_cases_cannot_improve_the_verdict(self):
        a, b = self.a, self.b
        before = self.phase("old", (a, 1, "pass"), (b, 1, "fail"), (b, 2, "fail"))
        after = self.phase("new", (a, 1, "pass"), (a, 2, "pass"), (b, 1, "fail"))
        for manual in (False, True):
            if manual:
                before, after = [[improve._result_row(r["case"], r["outcome"], None, None, None) for r in side]
                                 for side in (before, after)]
            with self.subTest(manual=manual):
                found = improve.summary(dict(before=before, after=after))
                self.assertEqual(found["held_out"], {"before": [1, 3], "after": [2, 3]})
                self.assertNotEqual(found["verdict"], "better")
                self.assertNotEqual(found["verification"], "verified")
                self.assertEqual(found["paired"]["gained"], [])

    def test_unique_matched_reps_can_verify_but_duplicates_gaps_or_missing_ids_cannot(self):
        a = self.a
        before = self.phase("old", (a, 1, "fail"), (a, 2, "fail"))
        after = self.phase("new", (a, 2, "pass"), (a, 1, "pass"))
        good = improve.summary(dict(before=before, after=after))
        self.assertEqual((good["verdict"], good["verification"]), ("better", "verified"))
        for phase in ("before", "after"):
            for rep in (None, True, "2", 3, 1 if phase == "before" else 2):
                with self.subTest(phase=phase, rep=rep):
                    evaluation = {"before": list(before), "after": list(after)}
                    evaluation[phase][1] = dict(evaluation[phase][1], rep=rep)
                    found = improve.summary(evaluation)
                    self.assertNotEqual(found["verdict"], "better")
                    self.assertNotEqual(found["verification"], "verified")
                    self.assertTrue(found["paired"]["unpaired"])

    def test_partial_passes_and_tune_gains_are_not_held_out_case_gains(self):
        a, tune = self.a, proposals.case_id("tune")
        before = self.phase("old", (a, 1, "fail"), (a, 2, "fail"), (tune, 1, "fail"))
        after = self.phase("new", (a, 1, "pass"), (a, 2, "fail"), (tune, 1, "pass"))
        found = improve.summary(dict(before=before, after=after))
        self.assertEqual(found["paired"]["gained"], [tune])
        self.assertNotEqual(found["verdict"], "better")
        self.assertNotEqual(found["verification"], "verified")

    def test_an_otherwise_real_gain_does_not_verify_incomplete_evidence(self):
        a, b, c = self.a, self.b, self.c
        before = self.phase("old", (a, 1, "fail"), (b, 1, "fail"), (c, 1, "pass"))
        after = self.phase("new", (a, 1, "pass"), (b, 1, "pass"), (c, 1, "pass"))
        for bad in (after[:2], after + [after[2]], after[:2] + [dict(after[2], split="tune")]):
            with self.subTest(rows=len(bad)):
                found = improve.summary(dict(before=before, after=bad))
                self.assertNotEqual(found["verification"], "verified")
                self.assertTrue(found["paired"]["unpaired"])

    def test_import_cannot_promote_a_subtotal(self):
        proposal = self.propose()["id"]
        row = dict(scenario=self.a, rep=1, check={"passed": True}, cost=.02, cost_incomplete=True)
        path = self.tmp / "toy.jsonl"
        path.write_text(json.dumps(row) + "\n")
        saved, _ = improve.import_bench(self.home, proposal, "before", "toy", self.tmp)
        self.assertIsNone(saved["evaluation"]["before"][0]["cost"])
        self.assertTrue(saved["evaluation"]["before"][0]["cost_incomplete"])

    def test_import_blocks_savings_from_partial_prices_but_not_real_zero(self):
        proposal = self.propose()["id"]

        def load(phase, price, change):
            rows = [dict(scenario=self.a, rep=rep, check={"passed": True}, cost=price, cost_sessions=price,
                         config_hash=phase, model="local/fake", check_rev="abcd") for rep in range(1, 5)]
            rows[0].update(change)
            (self.tmp / f"{phase}.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows))
            saved, _ = improve.import_bench(self.home, proposal, phase, phase, self.tmp)
            return saved["evaluation"]

        load("before", .1, {})
        for change in ({"cost": .01, "cost_incomplete": True}, {"cost_incomplete": True}, {"cost_sessions": .5},
                       {"cost": None}):
            with self.subTest(change=change):
                evaluation = load("after", 0, change)
                found = improve.summary(evaluation)
                self.assertNotEqual(found["ranking"]["result"], "cheaper")
                self.assertIn("incomplete", found["cost"]["text"])
                self.assertIsNone(found["cost"]["change"])
                self.assertIsNone(evaluation["after"][0]["cost"])
                self.assertIsNone(improve.evaluation_metric(evaluation)[1]["mean_cost"])
        for change in ({"cost_incomplete": False}, {"cost_sessions": .0000005}):
            with self.subTest(change=change):
                found = improve.summary(load("after", 0, change))
                self.assertEqual((found["cost"]["verdict"], found["cost"]["after"]["mean"]), ("cheaper", 0))

    def test_import_cannot_silently_replace_duplicates(self):
        proposal = self.propose()["id"]
        row = dict(scenario=self.a, rep=1, check={"passed": True})
        path = self.tmp / "toy.jsonl"
        path.write_text(json.dumps(dict(row, check={"passed": False})) + "\n" + json.dumps(row) + "\n")
        with self.assertRaisesRegex(improve.ImproveError, "duplicate"):
            improve.import_bench(self.home, proposal, "after", "toy", self.tmp)
        self.assertEqual(improve._load(self.home, proposal)["evaluation"]["after"], [])


class ImportedEvidenceTests(proposals.Base):
    def setUp(self):
        super().setUp()
        self.proposal = self.propose()["id"]
        self.a, self.b = [proposals.case_id("held-out", i) for i in (1000, 2000)]

    def runs(self, case, n, price=.1, passed=True, **more):
        return [dict(scenario=case, rep=i + 1, model="local/fake", suite="toy", check_rev="check",
                     check={"passed": passed}, cost=price, cost_sessions=price, sessions=1,
                     cache_start="cold", first_turn_cache_read=0, **more) for i in range(n)]

    def load(self, phase, rows, refused=False):
        path = self.tmp / f"{phase}.jsonl"
        path.write_text("".join(json.dumps(dict(r, label=phase, config_hash=phase)) + "\n" for r in rows))
        before = improve._load(self.home, self.proposal)
        code, _, err = self.cli("import-bench", self.proposal, "--phase", phase, "--label", phase, "--results", str(self.tmp))
        if refused:
            self.assertEqual(code, 1, err)
            self.assertEqual(improve._load(self.home, self.proposal), before)
        else:
            self.assertEqual(code, 0, err)

    def shown(self):
        code, out, err = self.cli("show", self.proposal, "--json")
        self.assertEqual(code, 0, err)
        shown = json.loads(out)
        self.assertEqual((shown["state"], shown["applications"]), ("evaluated", []))
        self.assertEqual(self.file.read_bytes(), self.original)
        self.assertEqual(improve.cost_comparison(shown["evaluation"]), shown["summary"]["cost"])
        return shown["summary"]

    def test_different_checks_are_per_case_not_per_rep(self):
        before = self.runs(self.a, 2, passed=False)
        after = self.runs(self.a, 2)
        before[1]["check_rev"] = after[1]["check_rev"] = "other"
        after[1]["check"]["passed"] = False
        self.load("before", before)
        self.load("after", after)
        found = self.shown()
        self.assertNotEqual(found["verification"], "verified")
        self.assertEqual(found["paired"]["gained"], [])
        self.assertTrue(found["paired"]["unpaired"])

    def test_observed_model_drift_rejects_the_entire_import_on_either_arm(self):
        for phase in ("before", "after"):
            for observed in (["local/different"], ["local/fake", "local/different"]):
                with self.subTest(phase=phase, observed=observed):
                    rows = self.runs(self.a, 4, price=0, passed=phase == "after")
                    rows[-1]["models_used"] = observed
                    self.load(phase, rows, refused=True)

    def test_pinned_variant_and_legacy_missing_observations_remain_comparable(self):
        for phase in ("before", "after"):
            rows = self.runs(self.a, 4, price=.1 if phase == "before" else 0)
            for row in rows:
                row["model"] = "local/fake#high"
            rows[0]["models_used"] = ["local/fake"]
            self.load(phase, rows)
        self.assertEqual(self.shown()["ranking"]["result"], "cheaper")

    def test_documented_show_command_and_genuine_gain_on_distinct_checks(self):
        for phase in ("before", "after"):
            rows = self.runs(self.a, 1, passed=phase == "after") + self.runs(self.b, 1, passed=phase == "after")
            rows[1]["check_rev"] = "other"
            self.load(phase, rows)
        self.assertEqual(self.shown()["verification"], "verified")
        code, text, err = self.cli("show", self.proposal)
        self.assertEqual(code, 0, err)
        self.assertIn("verification: verified", text)
        docs = (Path(__file__).resolve().parents[1] / "COMMANDS.md").read_text(encoding="utf-8")
        self.assertFalse("`improve summary`" in docs, "COMMANDS.md advertises an invalid subcommand")
        self.assertIn("`improve show ID", docs)

    def test_invalid_rep_cannot_replace_a_failure_or_incomplete_bill(self):
        after = self.runs(self.a, 4, price=0)
        self.load("after", after)
        for rep in ("1", True, None, 1.0):
            with self.subTest(rep=rep):
                bad = dict(after[0], rep=rep, check={"passed": False}, cost_incomplete=True)
                self.load("after", [bad, *after], refused=True)

    def test_broken_runs_refused_even_when_checks_fail(self):
        for passed in (True, False):
            for change in ({"sessions": 0}, {"error": "lost session"}):
                with self.subTest(passed=passed, change=change):
                    after = self.runs(self.a, 4, price=0, passed=passed)
                    after[-1].update(change)
                    self.load("after", after, refused=True)

    def test_bulk_overflow_cannot_discard_first_failure(self):
        rows = self.runs(self.a, improve.RESULTS_LIMIT + 1)
        rows[0]["check"]["passed"] = False
        self.load("after", rows, refused=True)

    def test_cumulative_overflow_cannot_discard_first_failure(self):
        rows = self.runs(self.a, improve.RESULTS_LIMIT + 1)
        rows[0]["check"]["passed"] = False
        self.load("after", rows[:-1])
        self.load("after", rows[:-1])  # re-importing at the cap does not grow the sample
        self.load("after", rows[-2:], refused=True)
        saved = improve._load(self.home, self.proposal)["evaluation"]["after"]
        self.assertEqual((len(saved), saved[0]["outcome"]), (improve.RESULTS_LIMIT, "fail"))

    def test_reweighted_case_counts_cannot_rank_passes_or_costs(self):
        for passed in (True, False):
            with self.subTest(passed=passed):
                self.proposal = self.propose()["id"]
                self.load("before", self.runs(self.a, 5, price=1, passed=passed) + self.runs(self.b, 1, price=.01))
                self.load("after", self.runs(self.a, 1, price=1, passed=passed) + self.runs(self.b, 5, price=.01))
                found = self.shown()
                self.assertIsNone(found["ranking"]["by"])
                self.assertIsNone(found["cost"]["change"])

    def test_partial_token_coverage_uses_only_matched_dollars(self):
        tokens = dict(input=100, output=0, cache_read=0, cache_write=0)
        a = self.runs(self.a, 3, price=1)
        b = self.runs(self.b, 3, price=.01)
        self.load("before", [dict(r, tokens=tokens) for r in a] + b)
        self.load("after", a + [dict(r, tokens=dict(tokens, input=1)) for r in b])
        cost = self.shown()["cost"]
        self.assertEqual((cost["unit"], cost["verdict"], cost["change"]), ("dollars", "no clear difference", 0))
        self.load("before", [dict(r, tokens=tokens) for r in a + b])
        self.load("after", [dict(r, tokens=dict(tokens, input=1)) for r in reversed(a + b)])
        cost = self.shown()["cost"]
        self.assertEqual((cost["unit"], cost["verdict"]), ("weighted tokens", "cheaper"))

    def test_uncontrolled_cache_prevents_savings_even_with_valid_costs(self):
        self.load("before", self.runs(self.a, 4))
        for change in ({"first_turn_cache_read": None}, {"first_turn_cache_read": 1}, {"cache_start": "uncontrolled"}, {}):
            with self.subTest(change=change):
                after = self.runs(self.a, 4, price=0)
                if change:
                    after[0].update(change)
                else:
                    del after[0]["first_turn_cache_read"]
                self.load("after", after)
                found = self.shown()
                self.assertIsNone(found["cost"]["change"])
                self.assertIn("cache", found["ranking"]["text"])


if __name__ == "__main__":
    unittest.main()
