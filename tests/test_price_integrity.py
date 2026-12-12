"""Offline price checks at the boundary between bench.read_tree and the standalone l-suite reader."""
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from agentgraph import bench
from tests.test_bench import make_db


class LSuitePrices(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location("l_suite", bench.SCENARIOS / "l-suite" / "run.py")
        self.runner = runner = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runner)
        base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        runner.RESULTS, runner.DISCARDED, runner.WORK = base / "kept", base / "discarded", base / "work"
        runner.verify_frozen = mock.Mock(return_value=[])
        runner.host = mock.Mock(side_effect=AssertionError("unexpected host admission"))
        self.args = SimpleNamespace(results=runner.RESULTS, again=False, fake=False, stop_at=5)
        self.db = base / "test.db"
        make_db(self.db, [(sid, None, "build", "x", price, 1) for sid, price in
                          [("ses_free", 0), ("ses_paid", 0.4), ("ses_gap", None), ("ses_unknown", None)]],
                [("ses_free", "assistant", '{"cost":0}'), ("ses_paid", "assistant", '{"cost":0.4}'),
                 ("ses_gap", "assistant", '{"cost":0.2}'), ("ses_gap", "assistant", '{"tokens":{"input":1}}'),
                 ("ses_unknown", "assistant", '{"tokens":{"input":1}}')])

    def test_measure_keeps_known_roots_on_either_side_of_a_gap(self):
        for roots, cost, incomplete in [([], None, True), (["ses_unknown"], None, True), (["ses_free"], 0, False),
                                        (["ses_gap"], 0.2, True), (["ses_unknown", "ses_paid"], 0.4, True),
                                        (["ses_paid", "ses_missing", "ses_gap"], 0.6, True)]:
            with self.subTest(roots=roots), mock.patch.object(self.runner.time, "sleep"):
                row = self.runner.measure(roots, bench, self.db)
                self.assertAlmostEqual(row["cost"], cost)
                self.assertEqual(row.get("cost_incomplete", False), incomplete)

    def test_spend_reserves_for_each_unpriced_row_in_addition_to_known_charges(self):
        runner = self.runner
        runner.RESULTS.write_text('{"task":"t1","cost":0.7,"cost_incomplete":true}\n{"task":"t2","cost":0}\n'
                                  '{"task":"t1","fake":true,"cost":null}\n{"task":"t5","cost":0.1}\n')
        runner.DISCARDED.write_text('{"task":"t1","cost":null}\n')
        self.assertEqual(runner.spend(1), (1.3, 2))
        self.assertEqual(runner.spend(2), (0.1, 0))
        self.assertEqual(runner.spend(), (1.4, 2))

    def test_legacy_loop_subtotal_survives_a_missing_or_smaller_database_bill(self):
        runner = self.runner
        runner.RESULTS.write_text('{"task":"t1","cost":null,"loop_cost":0.7}\n{"task":"t1","cost":0.2,"loop_cost":0.5}\n')
        self.assertEqual(runner.spend(1), (1.8, 2))
        self.assertEqual([runner.price(row) for row in runner.rows_of(runner.RESULTS)], ["at least 0.700", "at least 0.500"])

    def test_price_floor_of_loop_subtotals_is_independent_of_the_gap_flag(self):
        for cost, floor, prior_gap, gap in [(2, 2.000000001, False, True), (0.3, 0.1 + 0.2, False, False),
                                            (0.3, 0.1 + 0.2, True, True), (0, 5e-324, False, True)]:
            with self.subTest(cost=cost, floor=floor, prior_gap=prior_gap):
                row = {"cost": cost, "loop_cost": floor, "cost_incomplete": prior_gap}
                self.assertEqual(self.runner._bill(row), (floor, gap))

    def test_unknown_stops_admission_even_below_the_stop_line_including_custom_results(self):
        runner = self.runner
        self.args.results = runner.WORK.parent / "other"
        for path, price in [(runner.RESULTS, {"cost": None}), (runner.DISCARDED, {"cost": 0.2, "cost_incomplete": True}),
                            (self.args.results, {"cost": 0, "cost_incomplete": True})]:
            with self.subTest(path=path.name):
                path.write_text(json.dumps({"method": "direct", "task": "t1", "rep": 1, **price}) + "\n")
                with self.assertRaisesRegex(SystemExit, "unknown"):
                    runner.run_cell("direct", "t2", 1, self.args)
                path.write_text("")
        runner.host.assert_not_called()

    def direct(self, session, rep, stream=0):
        """Exercise recording and admission, with the CLI, host config, work folder and checks all stubbed."""
        runner = self.runner
        fake = mock.Mock(read_tree=bench.read_tree, costmod=bench.costmod, reconcile_stream=bench.reconcile_stream)
        fake.open_scratch.return_value = {"hash": "test"}
        event = json.dumps({"type": "step_finish", "sessionID": session, "part": {"cost": stream}})
        fake._spawn.return_value = {"code": 0, "stdout": event, "stderr": "", "timed_out": False, "seconds": 1}
        fake.sidechat = bench.sidechat
        runner.host = mock.Mock(return_value=(fake, SimpleNamespace(DB_PATH=self.db)))
        runner.task_info = mock.Mock(return_value={"goal": "test", "check": "test"})
        runner.prepare_work = mock.Mock(return_value=runner.WORK)
        runner.run_visible = runner.run_hidden = mock.Mock(return_value={"pass": True, "detail": "ok"})
        runner.changed_files = mock.Mock(return_value=[])
        return runner.run_cell("direct", "t1", rep, self.args)

    def test_zero_admits_another_cell_partial_is_visible_in_every_report_table(self):
        runner = self.runner
        self.assertEqual(self.direct("ses_free", 1)["cost"], 0)
        self.assertEqual(self.direct("ses_gap", 2)["cost"], 0.2)
        rows = runner.rows_of(runner.RESULTS)
        self.assertFalse(rows[0].get("cost_incomplete"))
        self.assertTrue(rows[1].get("cost_incomplete"))
        self.assertEqual(runner.spend(), (0.5, 1))
        report = runner.report(rows)
        self.assertIn("0.200 (+1 unknown)", report)
        self.assertEqual(report.count("at least 0.200"), 2)  # per-task and per-row
        self.assertIn("reserve", report)

    def test_independent_charge_is_not_lost_or_added_twice(self):
        self.assertEqual(self.direct("ses_paid", 1, stream=0.4)["cost"], 0.4)
        row = self.direct("ses_free", 2, stream=0.6)
        self.assertEqual(row["cost"], 0.6)
        self.assertTrue(row.get("cost_incomplete"))

    def test_stream_floor_keeps_a_distinct_child_bill_and_blocks_the_next_cell(self):
        self.db = self.runner.WORK.parent / "children.db"
        make_db(self.db, [("ses_root", None, "build", "x", 0, 1), ("ses_child", "ses_root", "work", "y", 0.4, 2)],
                [("ses_root", "assistant", '{"cost":0}'), ("ses_child", "assistant", '{"cost":0.4}')])
        row = self.direct("ses_root", 1, 0.3)
        with self.subTest(recorded=True):
            self.assertEqual((row["cost"], row.get("cost_incomplete")), (0.7, True))
            self.assertEqual(self.runner.spend(1), (1, 1))
        with self.assertRaisesRegex(SystemExit, "unknown"):
            self.direct("ses_free", 2)
        self.runner.host.assert_not_called()

    def test_price_floor_of_a_tiny_extra_root_charge_stops_the_next_cell(self):
        self.db = self.runner.WORK.parent / "increment.db"
        make_db(self.db, [("ses_root", None, "build", "x", 2, 1), ("ses_child", "ses_root", "work", "y", 0.4, 2)],
                [("ses_root", "assistant", '{"cost":2}'), ("ses_child", "assistant", '{"cost":0.4}')])
        self.args.stop_at = 2.400000001
        self.direct("ses_root", 1, stream=2.000000001)
        row, = self.runner.rows_of(self.runner.RESULTS)
        with self.subTest(recorded=True):
            self.assertEqual((row["cost"], row.get("cost_incomplete")), (2.400000001, True))
        with self.assertRaisesRegex(SystemExit, "unknown"):
            self.direct("ses_free", 2)
        self.runner.host.assert_not_called()

    def test_decimal_costs_across_trees_and_roots_stop_before_host_admission(self):
        self.db = self.runner.WORK.parent / "sums.db"
        make_db(self.db, [("ses_root", None, "build", "x", 0.7, 1), ("ses_child", "ses_root", "work", "y", 0.1, 2),
                          ("ses_a", None, "build", "x", 0.7, 3), ("ses_b", None, "build", "x", 0.1, 4)], [])
        self.args.stop_at = 0.8
        for roots in (["ses_root"], ["ses_a", "ses_b"]):
            with self.subTest(roots=roots):
                cost = self.runner.measure(roots, bench, self.db)
                self.runner.RESULTS.write_text(json.dumps(dict(cost, method="loop-2", task="t1", rep=1)) + "\n")
                with self.assertRaisesRegex(SystemExit, "stop line"):
                    self.runner.run_cell("direct", "t2", 1, self.args)
                self.runner.host.assert_not_called()
                self.assertEqual(self.runner.spend(1), (0.8, 0))

    def test_tiny_bills_are_visible_in_each_report_and_stop_message(self):
        self.db = self.runner.WORK.parent / "tiny.db"
        make_db(self.db, [("ses_tiny", None, "build", "x", 1e-7, 1)], [])
        row = self.direct("ses_tiny", 1)
        report = self.runner.report([row])
        with self.subTest(report=True):
            self.assertEqual(report.count("0.0000001"), 5)  # method, task, row, budget total and round
        self.args.stop_at = 1e-7
        with self.assertRaisesRegex(SystemExit, "spend 0.0000001 has reached the stop line 0.0000001"):
            self.direct("ses_free", 2)

    def test_known_spend_still_enforces_the_stop_line(self):
        self.args.stop_at = 0.4
        self.direct("ses_paid", 1)
        with self.assertRaisesRegex(SystemExit, "stop line"):
            self.direct("ses_free", 2)
        self.runner.host.assert_not_called()

    def test_admission_does_not_round_a_small_charge_to_zero(self):
        self.runner.RESULTS.write_text('{"method":"direct","task":"t1","rep":1,"cost":0.00004}\n')
        self.args.stop_at = 0.00004
        with self.assertRaisesRegex(SystemExit, "stop line"):
            self.runner.run_cell("direct", "t2", 1, self.args)
        self.runner.host.assert_not_called()
