"""Synthetic Standard screen only: no host, sessions, config, or commands in the input."""
import contextlib
import io
import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest import mock

from agentgraph import bench, standardbench as screen


class StandardScreen(unittest.TestCase):
    def setUp(self):
        self.plan = screen.manifest()
        self.data = screen.exercise(self.plan)
        self.rows = self.data["rows"]

    def report(self):
        return screen.validate(self.plan, self.data)

    def test_ordered_pairs_are_frozen_before_replay(self):
        cells = self.plan["cells"]
        self.assertEqual(len(cells), 8)
        self.assertEqual({c["class"] for c in cells}, {"coupled", "separable"})
        self.assertEqual(len({c["scenario"] for c in cells}), 2)
        for i in range(0, 8, 2):
            a, b = cells[i:i+2]
            self.assertEqual(a["rep"], (i // 2) % 2 + 1)
            self.assertEqual({a["arm"], b["arm"]}, {"standard", "mapped"})
            self.assertEqual({k: a[k] for k in a if k != "arm"}, {k: b[k] for k in b if k != "arm"})
            self.assertNotEqual(a["arm"], cells[(i+2) % 8]["arm"])
        self.assertEqual(self.data, screen.exercise(screen.manifest()))
        self.plan["cells"].pop()
        with self.assertRaises(ValueError):
            screen.exercise(self.plan)
        with self.assertRaises(ValueError):
            self.report()

    def test_reject_missing_even_from_both_arms_duplicate_foreign_or_reordered_cells(self):
        for rows in (self.rows[:-2], self.rows + self.rows[:1], self.rows[1:] + self.rows[:1],
                     self.rows[:1] + self.rows[:1] + self.rows[2:]):
            with self.assertRaises(ValueError):
                screen.validate(self.plan, dict(self.data, rows=rows))
        for key, value in (("scenario", "other"), ("rep", True), ("arm", "solo"), ("check_rev", "old")):
            with self.subTest(key=key), self.assertRaises(ValueError):
                data = deepcopy(self.data)
                data["rows"][0]["cell"][key] = value
                screen.validate(self.plan, data)
        with self.assertRaises(ValueError):
            screen.validate(self.plan, dict(self.data, manifest_sha256="different"))

    def test_profile_and_observed_model_and_cache_are_not_just_labels(self):
        for key in ("roles", "plugins", "policy", "cache_start", "deadline_seconds", "budget", "ownership"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                data = deepcopy(self.data)
                data["rows"][1]["setup"][key] = "other"
                screen.validate(self.plan, data)
        for read in (None, False, 1):
            with self.subTest(read=read), self.assertRaises(ValueError):
                data = deepcopy(self.data)
                data["rows"][0]["first_turn_cache_read"] = read
                screen.validate(self.plan, data)
        for attempt in self.rows[0]["attempts"]:
            self.assertIn("#", attempt["model"])
            with mock.patch.dict(attempt, model=attempt["model"].split("#")[0]), self.assertRaises(ValueError):
                self.report()
        self.rows[0]["attempts"][0]["tokens"]["cache_read"] = 1
        with self.assertRaises(ValueError):
            self.report()

    def test_external_checks_and_all_attempts_including_the_failure_and_repair(self):
        report = self.report()
        self.assertTrue(report["synthetic"] and report["claim_blockers"])
        for arm in ("standard", "mapped"):
            summary = report["arms"][arm]
            self.assertEqual((summary["runs"], summary["visible_passed"], summary["hidden_passed"]), (4, 4, 3))
            self.assertEqual((summary["accepted"], summary["failed"], summary["noncompliant"]), (3, 1, 0))
            self.assertEqual((summary["first_pass"], summary["worker_retries"], summary["reviews"]), (2, 1, 5))
            self.assertAlmostEqual(summary["review_cost"], .05)
            self.assertAlmostEqual(summary["cost"], .22)
            self.assertAlmostEqual(summary["cost_per_accepted"], .22 / 3)
            self.assertEqual(summary["median_wall_seconds"], 7.5)
            self.assertAlmostEqual(summary["p95_wall_seconds"], 10.55)
            self.assertEqual(summary["overlap_seconds"], 4)
        # A correct-looking single example is not the hidden contract.
        for row in self.rows[:2]:
            del row["attempts"][1]["edits"]["lines"]["Quay"]
        for row in self.report()["rows"][:2]:
            self.assertEqual(row["main_decision"], "accepted")
            self.assertTrue(row["visible_passed"])
            self.assertFalse(row["hidden_passed"] or row["accepted"])

    def test_missing_edit_main_only_change_and_missing_decision_are_kept_in_both_arms(self):
        for row in self.rows[:2]:
            attempts = row["attempts"]
            attempts[-1]["edits"] = attempts[1]["edits"]
            attempts[1]["edits"] = {}
        for item in self.report()["rows"][:2]:
            self.assertTrue(item["hidden_passed"] and item["noncompliant"])
            self.assertFalse(item["accepted"])
        for row in self.rows[2:]:
            row["attempts"][-1]["outcome"] = "returned"
        for summary in self.report()["arms"].values():
            self.assertEqual((summary["runs"], summary["noncompliant"], summary["accepted"]), (4, 4, 0))
            self.assertIsNone(summary["cost_per_accepted"])
            self.assertAlmostEqual(summary["cost"], .22)

    def test_rejected_failed_and_early_dependency_are_not_accepted(self):
        ordinary, mapped = self.rows[:2]
        ordinary["attempts"][-1]["outcome"] = "rejected"
        mapped["attempts"][2]["start"] = 2
        self.rows[2]["status"] = "failed"
        items = self.report()["rows"][:3]
        self.assertFalse(any(r["accepted"] for r in items))
        self.assertEqual(sum(r["noncompliant"] for r in items), 1)
        self.assertTrue(all(r["hidden_passed"] for r in items))

    def test_final_review_rejection_blocks_acceptance_but_a_reviewed_repair_can_pass(self):
        self.rows[0]["attempts"][-2]["outcome"] = "rejected"
        self.data["probe"]["attempts"][-2]["outcome"] = "rejected"
        report = self.report()
        arm = report["arms"]["standard"]
        self.assertEqual((arm["runs"], arm["accepted"], arm["failed"], arm["cost"]), (4, 2, 2, .22))
        self.assertEqual(arm["cost_per_accepted"], .11)
        for item in (report["rows"][0], report["probe"]):
            self.assertEqual((item["review_decision"], item["main_decision"]), ("rejected", "accepted"))
            self.assertTrue(item["hidden_passed"])
            self.assertFalse(item["accepted"])
        self.assertFalse(report["probe"]["passed"])
        for repaired in report["rows"][2:4]:
            self.assertEqual((repaired["worker_retries"], repaired["review_decision"], repaired["accepted"]), (1, "accepted", True))

    def test_earlier_approval_does_not_cover_a_later_worker_attempt(self):
        parts = self.rows[2]["attempts"]
        parts[-4]["outcome"] = "accepted"
        parts[-2]["outcome"] = "returned"
        item = self.report()["rows"][2]
        self.assertIsNone(item["review_decision"])
        self.assertTrue(item["noncompliant"])
        self.assertFalse(item["accepted"])

    def test_worker_implementation_must_follow_dispatch_and_precede_review(self):
        for index, start in ((1, 0), (3, 5), (4, 6)):
            with self.subTest(index=index), mock.patch.dict(self.rows[0]["attempts"][index], start=start):
                item = self.report()["rows"][0]
                self.assertTrue(item["hidden_passed"] and item["noncompliant"])
                self.assertFalse(item["accepted"])
        self.rows[0]["attempts"][1]["edits"]["lines"] = {"North": "red"}
        self.assertTrue(self.report()["rows"][0]["noncompliant"])

    def test_no_worker_or_unknown_price_is_not_a_free_success_or_a_dropped_row(self):
        self.rows[0].update(status="failed", attempts=[], cost=None)
        self.rows[1].update(status="timeout", wall_seconds=61)
        report = self.report()
        failed, timed_out = report["rows"][:2]
        self.assertIsNone(failed["cost"])
        self.assertIsNone(failed["known_cost"])
        self.assertIsNone(failed["limit_exceeded"])
        self.assertTrue(timed_out["limit_exceeded"])
        self.assertTrue(all(s["runs"] == 4 and s["failed"] == 2 for s in report["arms"].values()))
        self.assertIn("cost_incomplete", report["claim_blockers"])

    def test_missing_attempts_and_conflicting_intervals_are_broken_receipts(self):
        for change in ({"seq": True}, {"end": 8}, {"start": -1}, {"start": False}, {"cost": float("nan")}):
            with self.subTest(change=change), mock.patch.dict(self.rows[0]["attempts"][1], change), self.assertRaises(ValueError):
                self.report()
        del self.rows[0]["attempts"][1]
        with self.assertRaises(ValueError):
            self.report()

    def test_unknowns_subtotals_and_billed_zero_do_not_conflate(self):
        row = self.rows[0]
        arm = row["cell"]["arm"]
        row["attempts"][1].update(cost=None, tokens=None, start=None)
        row["cost"] = None
        summary = self.report()["arms"][arm]
        self.assertAlmostEqual(summary["known_cost"], .21)
        self.assertEqual((summary["cost_incomplete"], summary["tokens_incomplete"]), (1, 1))
        for key in ("cost", "cost_per_accepted", "weighted_tokens", "overlap_seconds"):
            self.assertIsNone(summary[key])
        row["cost"] = .50
        summary = self.report()["arms"][arm]
        self.assertAlmostEqual(summary["known_cost"], .67)
        self.assertIsNone(summary["cost"])
        for item in self.rows:
            item["cost"] = 0
            for part in item["attempts"]:
                part["cost"] = 0
        self.assertEqual(self.report()["arms"][arm]["cost_per_accepted"], 0)
        row["attempts"][2]["cost_incomplete"] = True
        self.assertIsNone(self.report()["arms"][arm]["cost_per_accepted"])

    def test_controller_is_not_added_twice_and_a_conflict_is_not_complete(self):
        self.rows[0]["cost"] = 0
        summary = self.report()["arms"][self.rows[0]["cell"]["arm"]]
        self.assertAlmostEqual(summary["known_cost"], .22)
        self.assertIsNone(summary["cost_per_accepted"])
        self.rows[0]["attempts"][1]["cost"] = False
        with self.assertRaises(ValueError):
            self.report()

    def test_reasoning_must_be_measured_even_when_zero(self):
        tokens = self.rows[0]["attempts"][1]["tokens"]
        del tokens["reasoning"]
        report = self.report()
        arm = report["arms"]["standard"]
        self.assertIsNone(report["rows"][0]["weighted_tokens"])
        self.assertEqual((arm["tokens_incomplete"], arm["weighted_tokens"], arm["cost"]), (1, None, .22))
        self.assertIn("tokens_incomplete", report["claim_blockers"])
        tokens["reasoning"] = 0
        arm = self.report()["arms"]["standard"]
        self.assertEqual((arm["tokens_incomplete"], arm["weighted_tokens"]), (0, 655))

    def test_recovery_preservation_and_duplicate_effects_are_independent_of_final_pass(self):
        probe = self.report()["probe"]
        self.assertTrue(probe["passed"] and probe["retained"])
        self.assertEqual((probe["duplicate_effects"], probe["cost"]), (0, .05))
        self.assertGreater(probe["recovery_seconds"], 0)
        self.data["probe"]["attempts"][2]["publish"] = True
        probe = self.report()["probe"]
        self.assertTrue(probe["retained"] and probe["hidden_passed"])
        self.assertEqual(probe["duplicate_effects"], 1)
        self.assertFalse(probe["passed"])
        self.data["probe"]["attempts"][2]["publish"] = False
        self.data["probe"]["resume"]["checkpoint"] = {}
        probe = self.report()["probe"]
        self.assertFalse(probe["retained"] or probe["passed"])
        self.assertEqual(probe["duplicate_effects"], 0)
        self.data["probe"]["resume"]["resumed_at"] = 4
        with self.assertRaises(ValueError):
            self.report()
        del self.data["probe"]
        with self.assertRaises(ValueError):
            self.report()

    def test_cli_refuses_overwrite_bad_json_drift_and_embedded_commands(self):
        def call(*args, code=0):
            with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(bench.main(["standard", *map(str, args)]), code, err.getvalue())
            return json.loads(out.getvalue()) if code == 0 else err.getvalue()

        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        plan, evidence = root / "plan", root / "evidence"
        with mock.patch.object(bench, "_spawn", side_effect=AssertionError), \
                mock.patch.object(bench, "read_tree", side_effect=AssertionError), \
                mock.patch.object(bench.subprocess, "run", side_effect=AssertionError):
            call("plan", plan)
            call("plan", plan, code=2)
            dry = call("dry-run", plan, evidence)
            self.assertEqual(call("validate", plan, evidence), dry)
            call("dry-run", plan, evidence, code=2)
            for text in ('{"a":1,"a":2}', '[]', 'null', '{"bad":NaN}', '{'):
                evidence.write_text(text)
                call("validate", plan, evidence, code=2)
            self.rows[0]["attempts"][1]["edits"]["../escape"] = {}
            evidence.write_text(json.dumps(self.data))
            call("validate", plan, evidence, code=2)
            evidence.write_text(json.dumps(dict(screen.exercise(self.plan), check="unused")))
            call("validate", plan, evidence, code=2)
            plan.write_text(json.dumps(dict(self.plan, seed=0)))
            call("dry-run", plan, root / "other", code=2)
            self.assertFalse((root / "other").exists())
