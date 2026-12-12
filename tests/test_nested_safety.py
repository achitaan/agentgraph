"""Admission across block calls and partial prices. Scripted turns and synthetic session rows only."""
import itertools
import json
import math
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from agentgraph import blocks, looprun, noderun
from tests import test_blocks, test_looprun3


WORK = {"kind": "agent", "agent": "worker", "task": "work"}
CALL = {"kind": "call", "flow": "trio"}
INLINE = {"kind": "call", "flow": "other"}


def ok(cost, **extra):
    return {"cost": cost, "text": test_blocks.PASS, **extra}


class Calls(test_blocks.Base):
    def setUp(self):
        super().setUp()
        (self.structure / "flows" / "trio.md").write_text("path: worker -> reviewer -> verifier -> worker\n\nReview.\n")
        self.loop()

    def loop(self, **limits):
        looprun.save_settings(self.structure, "trio", {"version": 1, "flow": "trio", "limits": {"attempts": 1, **limits}})

    def main(self, body, script, **limits):
        self.save(body, attempts=1, limits=limits)
        return self.go("main", script)

    def child(self, state):
        call = next(s for s in state["steps"] if s.get("loop"))
        return looprun.read_run(looprun.run_dir(self.project, call["run"]))

    def test_inline_limit_counts_its_attempts_not_work_before_the_call(self):
        self.save([dict(WORK, verdict=True)], flow="other", attempts=3, limits={"cost": 1})
        state, ex, _ = self.main([WORK, INLINE], [ok(2)] + [{"text": test_blocks.FAIL, "cost": .6}] * 3)
        self.assertEqual((state["status"], len(ex.calls), state["totals"]["cost"]), ("limit", 3, 3.2))
        self.assertEqual([c["n"] for c in state["calls"]], [1, 2])

    def test_separate_invocations_have_separate_child_budgets(self):
        self.save([WORK, WORK], flow="other", attempts=1, limits={"cost": 1})
        state, ex, _ = self.main([INLINE, INLINE], [ok(.5)] * 4)
        self.assertEqual((state["status"], len(ex.calls), state["totals"]["cost"]), ("passed", 4, 2))

    def test_saved_loop_obeys_every_enclosing_spend_limit(self):
        for child, middle, root in [(1, 5, 5), (5, 1, 5), (5, 5, 1)]:
            with self.subTest(child=child, middle=middle, root=root):
                self.loop(cost=child)
                self.save([WORK, CALL], flow="other", attempts=1, limits={"cost": middle})
                state, ex, _ = self.main([INLINE], [ok(.6)] * 4, cost=root)
                count = 3 if child == 1 else 2
                self.assertEqual((state["status"], len(ex.calls), state["totals"]["cost"]), ("limit", count, round(.6 * count, 1)))
                self.assertEqual(self.child(state)["status"], "limit")

    def test_parallel_children_see_each_others_completed_turns_before_either_finishes(self):
        both = threading.Barrier(2, timeout=5)
        admit = looprun.Controller._turn_admission

        def meet(controller, step):
            if step["agent"] == "reviewer":
                both.wait()
            admit(controller, step)

        with mock.patch.object(looprun.Controller, "_turn_admission", meet):
            state, ex, _ = self.main([{"kind": "parallel", "lanes": [[CALL], [CALL]]}], [ok(.6)] * 6, cost=1)
        self.assertEqual((state["status"], len(ex.calls), state["totals"]["cost"]), ("limit", 2, 1.2))

    def test_inline_seconds_stop_the_next_saved_turn(self):
        self.save([CALL], flow="other", attempts=1, limits={"seconds": 1})
        clock = mock.Mock(wraps=time)
        clock.monotonic.return_value = 0

        def advance(n, call):
            clock.monotonic.return_value = n

        with mock.patch.object(blocks, "time", clock):
            state, ex, _ = self.main([INLINE], looprun.ScriptedExecutor([ok(0)] * 3, hook=advance), seconds=10)
        self.assertEqual((state["status"], len(ex.calls), self.child(state)["status"]), ("limit", 1, "limit"))
        self.assertIn("seconds", state["reason"])

    def test_smallest_turn_timeout_wins_at_each_depth(self):
        self.loop(attempt_seconds=4)
        self.save([WORK, CALL], flow="other", attempts=1, limits={"turn_seconds": 6})
        for parent in (2, 10):
            with self.subTest(parent=parent):
                state, ex, _ = self.main([WORK, INLINE], [ok(0)] * 5, turn_seconds=parent, cost=1)
                self.assertEqual(state["status"], "passed")
                self.assertEqual([c["timeout"] for c in ex.calls], [parent, min(parent, 6)] + [min(parent, 4)] * 3)
                self.assertEqual((state["totals"]["cost"], state["totals"]["cost_unknown_steps"]), (0, 0))

    def test_cancel_requested_inside_a_saved_turn(self):
        self.save([CALL], flow="other", attempts=1)
        answers = []

        def cancel(n, call):
            if n == 1:
                answers.append(blocks.cancel(blocks.run_dir(self.project, blocks.list_runs(self.project)[0])))

        state, ex, _ = self.main([INLINE], looprun.ScriptedExecutor([ok(.2, sleep=.05), ok(.2), ok(.2)], hook=cancel))
        self.assertEqual(answers, ["requested"])
        self.assertEqual((state["status"], len(ex.calls), self.child(state)["status"]), ("cancelled", 1, "cancelled"))
        self.assertEqual(self.child(state)["attempts"][0]["steps"][0]["outcome"], "cancelled")
        self.assertEqual(state["totals"]["cost"], .2)

    def test_parent_cancel_reaches_the_saved_check_poll(self):
        looprun.save_settings(self.structure, "fix", {"version": 1, "flow": "fix", "check": {"command": "unused"}, "limits": {"attempts": 2}})
        seen = []

        def check(command, limit, work, env, out, poll):
            blocks.cancel(blocks.run_dir(self.project, blocks.list_runs(self.project)[0]))
            seen.append(poll())
            return {"cancelled": True}

        with mock.patch.object(looprun, "run_check", check):
            state, ex, _ = self.main([{"kind": "call", "flow": "fix"}], [ok(0)])
        self.assertEqual((seen, len(ex.calls), state["status"], self.child(state)["status"]), ([True], 1, "cancelled", "cancelled"))

    def test_partial_final_child_turn_blocks_the_parent_tail(self):
        state, ex, _ = self.main([CALL, WORK], [ok(.1), ok(.2), ok(.3, cost_incomplete=True), ok(.4)], cost=2)
        self.assertEqual((state["status"], len(ex.calls)), ("limit", 3))
        self.assertEqual(self.child(state)["status"], "passed")  # no further child turn needed
        for record in (state["steps"][0], state["totals"], self.child(state)["totals"]):
            self.assertEqual((record["cost"], record["cost_unknown_steps"]), (.6, 1))
        self.assertTrue(state["steps"][0].get("cost_incomplete"))

    def test_unlimited_preserves_exact_unknown_count_and_known_subtotal_once(self):
        self.save([CALL, WORK], flow="other", attempts=1)
        state, ex, _ = self.main([INLINE, WORK], [ok(None), ok(.2), ok(None), ok(.4, cost_incomplete=True), ok(.5)])
        self.assertEqual((state["status"], len(ex.calls)), ("passed", 5))
        self.assertEqual((state["totals"]["cost"], state["totals"]["cost_unknown_steps"]), (1.1, 3))
        self.assertEqual(state["steps"][1]["cost_unknown_steps"], 2)
        self.assertTrue(state["steps"][2]["cost_incomplete"])
        state, _, _ = self.main([INLINE], [ok(None)] * 4)
        self.assertEqual((state["totals"]["cost"], state["totals"]["cost_unknown_steps"]), (None, 4))

    def test_partial_step_stops_before_judge_or_child_even_with_known_zero(self):
        for body in ([WORK, CALL], [CALL]):
            with self.subTest(body=body):
                state, ex, _ = self.main(body, [ok(0, cost_incomplete=True)] + [ok(0)] * 3, cost=1)
                self.assertEqual((state["status"], len(ex.calls)), ("limit", 1))
                self.assertEqual((state["totals"]["cost"], state["totals"]["cost_unknown_steps"]), (0, 1))

    def test_unpriced_judge_blocks_its_retry_under_an_ancestor_cap(self):
        state, ex, _ = self.main([CALL], [ok(.1), {"text": "no verdict"}, ok(.2), ok(.3)], cost=1)
        self.assertEqual((state["status"], len(ex.calls), self.child(state)["status"]), ("limit", 2, "limit"))
        self.assertEqual((state["totals"]["cost"], state["totals"]["cost_unknown_steps"]), (.1, 1))

    def test_saved_loop_path_and_full_settings_are_frozen_together(self):
        self.loop(attempts=1, attempt_seconds=4)
        original = looprun.load_settings(self.structure, "trio")

        def change(n, call):
            if n == 1:
                self.loop(attempts=2, attempt_seconds=9)
                (self.structure / "flows" / "trio.md").write_text("path: hard -> reviewer -> verifier -> hard\n\nChanged.\n")

        script = [ok(0), ok(0), {"cost": 0, "text": test_blocks.FAIL}] + [ok(0)] * 3
        state, ex, folder = self.main([WORK, CALL], looprun.ScriptedExecutor(script, hook=change))
        self.assertEqual([c["agent"] for c in ex.calls], ["worker", "worker", "reviewer"])
        child = looprun.read_definition(looprun.run_dir(self.project, self.child(state)["run"]))
        self.assertEqual((child["settings"], child["trial"]), (original, False))
        self.assertEqual(child["path"], ["worker", "reviewer", "verifier", "worker"])
        self.assertEqual(state["tree_sha256"], blocks.tree_hash(blocks.read_definition(folder)["tree"]))
        self.assertNotEqual(state["tree_sha256"], blocks.tree_hash(blocks.compile(self.structure, "main")))

    def test_interrupted_child_cannot_send_again_without_its_controller(self):
        self.save([CALL], attempts=1, limits={"cost": 1})
        ex = looprun.ScriptedExecutor([ok(.3)] * 3, hook=test_looprun3.kill_at(1))
        with self.assertRaises(test_looprun3.Kill):
            self.go("main", ex)
        folder = looprun.run_dir(self.project, looprun.list_runs(self.project)[0])
        before = looprun.read_run(folder)
        self.assertEqual(before["cursor"]["phase"], "started")
        self.assertIn("blocks run", looprun.hint(folder, before))
        for choice in ("", "redo", "accept"):
            with self.subTest(choice=choice), self.assertRaisesRegex(looprun.LoopError, "blocks run"):
                looprun.resume(folder, choice, wait=True, executor=ex)
        self.assertEqual(looprun.read_run(folder), before)
        self.assertEqual(len(ex.calls), 1)
        self.assertEqual(looprun.cancel(folder), "cancelled")

    def test_paused_child_cannot_be_restarted_by_a_parent_retry(self):
        self.save([CALL], attempts=2)

        def pause(n, call):
            if n == 1:
                looprun.pause(looprun.run_dir(self.project, looprun.list_runs(self.project)[0]))

        state, ex, _ = self.go("main", looprun.ScriptedExecutor([ok(.2)] * 4, hook=pause))
        self.assertEqual((state["status"], self.child(state)["status"], len(ex.calls)), ("error", "paused", 1))
        self.assertIn("paused", state["reason"])

    def test_eight_decimal_admission_boundaries(self):
        for prices, exact in [([.1] * 10, 1), ([.7, .1], .8), ([.79999999, .00000001], .8)]:
            self.save([WORK] * len(prices), flow="other", attempts=1)
            for kind in ("standalone", "saved", "inline", "flat"):
                for extra in (0, .00000001):
                    with self.subTest(prices=prices, kind=kind, extra=extra):
                        cap = round(exact + extra, 8)
                        limits = {"attempts": 10, **({"cost": cap} if kind == "standalone" else {})}
                        looprun.save_settings(self.structure, "duo", {"version": 1, "flow": "duo", "limits": limits})
                        ex = looprun.ScriptedExecutor([ok(p, text=test_blocks.FAIL) for p in prices] + [ok(0), ok(0)])
                        if kind == "standalone":
                            run = looprun.start(self.project, "duo", structure=self.structure, goal="Work.", executor=ex, wait=True)
                            state = looprun.read_run(looprun.run_dir(self.project, run))
                        else:
                            body = {"flat": [WORK] * (len(prices) + 1), "inline": [INLINE, WORK], "saved": [dict(CALL, flow="duo")]}[kind]
                            state, _, _ = self.main(body, ex, cost=cap)
                        tail = 2 if kind in ("standalone", "saved") else 1
                        self.assertEqual((state["status"], len(ex.calls), state["totals"]["cost"], state["totals"]["cost_unknown_steps"]),
                                         ("passed" if extra else "limit", len(prices) + (tail if extra else 0), exact, 0))

    def test_admission_keeps_every_supplied_digit(self):
        cases = [([2, 1e-9], 2.000000001, True), ([2, 1e-9], 2.000000002, False), ([1e-9] * 10, 1e-8, True),
                 ([1e-9] * 10, 1.1e-8, False), ([2, 1e-8], 2.00000001, True)]
        for prices, cap, stops in cases:
            exact = float(sum(Decimal(repr(p)) for p in prices))
            self.save([WORK] * len(prices), flow="other", attempts=1)
            for kind in ("standalone", "saved", "inline", "flat"):
                with self.subTest(prices=prices, cap=cap, kind=kind):
                    limits = {"attempts": 10, **({"cost": cap} if kind == "standalone" else {})}
                    looprun.save_settings(self.structure, "duo", {"version": 1, "flow": "duo", "limits": limits})
                    ex = looprun.ScriptedExecutor([ok(p, text=test_blocks.FAIL) for p in prices] + [ok(0), ok(0)])
                    if kind == "standalone":
                        run = looprun.start(self.project, "duo", structure=self.structure, goal="Work.", executor=ex, wait=True)
                        state = looprun.read_run(looprun.run_dir(self.project, run))
                    else:
                        body = {"flat": [WORK] * (len(prices) + 1), "inline": [INLINE, WORK], "saved": [dict(CALL, flow="duo")]}[kind]
                        state, _, _ = self.main(body, ex, cost=cap)
                    tail = 2 if kind in ("standalone", "saved") else 1
                    self.assertEqual((state["status"], len(ex.calls), state["totals"]["cost_unknown_steps"]),
                                     ("limit" if stops else "passed", len(prices) + (0 if stops else tail), 0))
                    if stops:
                        self.assertEqual(state["totals"]["cost"], exact)


class Prices(test_looprun3.Base):
    def test_restarted_session_never_rebills_a_recorded_stream(self):
        self.save()

        def pause(n, call):
            looprun.pause(self.folder(looprun.list_runs(self.project)[0]))

        run = self.start(self.executor([ok(.5)], hook=pause))
        self.assertEqual(self.record(run)["status"], "paused")
        tree = {"tokens": {}, "sessions": 1}
        raw = json.dumps({"type": "step_finish", "part": {"cost": .2}})

        class Local(looprun.OpenCodeExecutor):
            def attempt(self, **kw):
                with mock.patch.object(looprun.subprocess, "Popen") as popen:
                    popen.return_value.communicate.return_value = (raw, "")
                    popen.return_value.returncode = 0
                    return super().attempt(**kw)

        with mock.patch.object(looprun.bench, "executable_path", return_value="unused"):
            ex = Local(db_path=self.tmp / "missing")
        with mock.patch.object(looprun.bench, "read_tree", return_value={**tree, "cost": 0, "cost_incomplete": True}), \
                mock.patch.object(ex, "_tree", return_value={**tree, "cost": .7}):
            self.assertEqual(self.resume(run, ex), "passed")
        self.assertEqual(self.record(run)["totals"]["cost"], .7)

    def test_incomplete_fallback_does_not_admit_a_judge(self):
        self.save("duo", check=None, cost=1)
        ex = self.executor([ok(.2, cost_incomplete=True), ok(.2)])
        state = self.record(self.start(ex, "duo"))
        self.assertEqual((state["status"], len(ex.calls), state["totals"]["cost"]), ("limit", 1, .2))
        self.assertEqual(state["totals"]["cost_unknown_steps"], 1)
        attempt = state["attempts"][0]
        self.assertTrue(attempt["steps"][0]["cost_incomplete"] and attempt["agent"]["cost_incomplete"])
        self.assertEqual(list(state["session_costs"].values()), [None])

    def test_resume_unknown_pauses_and_partial_adoption_sends_nothing(self):
        self.save("duo", check=None, cost=1)
        ex = self.executor([ok(.1), ok(.2)], hook=test_looprun3.kill_at(1), answer="unknown")
        run = self.crash(ex, "duo")
        self.assertEqual(self.resume(run, ex), "paused")
        self.reconcile.write_text(json.dumps({"answer": "finished", "cost": .2, "cost_incomplete": True}))
        self.assertEqual(self.resume(run, ex), "limit")
        self.assertEqual(len(ex.calls), 1)
        state = self.record(run)
        self.assertEqual((state["totals"]["cost"], state["totals"]["cost_unknown_steps"]), (.2, 1))

    def test_reconciled_partial_rows_keep_the_known_amount(self):
        fx = test_looprun3.FixtureDb(self.tmp / "db")
        self.addCleanup(fx.db.close)
        fx.session("root")
        fx.user("root", "work", 1000)
        fx.reply("root", ["one"], 1100, cost=.2)
        fx.reply("root", ["two"], 1200, cost=None)
        fx.idle("root", "succeeded", 1300)
        answer = looprun.OpenCodeExecutor._reconcile_rows(fx.db, "root", test_looprun3.sha("work"), self.fail, users=0)
        self.assertEqual((answer["answer"], answer["cost"], answer.get("cost_incomplete")), ("finished", .2, True))


class Stream(unittest.TestCase):
    def rows(self, snapshots, streams, seen=None):
        ex = object.__new__(looprun.OpenCodeExecutor)
        ex._seen = seen or {}
        trees = [None if t is None else {"tokens": {}, "sessions": 1, **t} for t in snapshots]
        with mock.patch.object(ex, "_tree", side_effect=trees):
            for parts in streams:
                out = "\n".join(json.dumps({"type": "step_finish", "part": part}) for part in parts)
                row = ex._result("root", "returned", 0, time.monotonic(), out)
                yield row["cost"], bool(row.get("cost_incomplete"))

    def test_stale_snapshot_does_not_erase_or_later_rebill_stream(self):
        for first in ({"cost": 0}, {"cost": None, "cost_incomplete": True}, {"cost": .2, "cost_incomplete": True}):
            with self.subTest(first=first):
                rows = self.rows([first, {"cost": .7}, {"cost": .7}], [[{"cost": .5}], [{"cost": .2}], [{"cost": 0}]])
                self.assertEqual(list(rows), [(.5, True), (.2, False), (0, False)])

    def test_no_snapshot_then_catchup_and_tree_including_helpers(self):
        rows = self.rows([None, {"cost": .8}, {"cost": 1, "cost_incomplete": True}],
                         [[{"cost": .5}], [{"cost": .2}], [{"cost": .2}]])
        self.assertEqual(list(rows), [(.5, False), (.3, False), (.2, True)])

    def test_unknown_restart_baseline_then_lagging_snapshot_never_rebills_stream(self):
        rows = self.rows([{"cost": 0, "cost_incomplete": True}, {"cost": .7}],
                         [[{"cost": .5}], [{"cost": .2}]], seen={"root": {"cost": None, "tokens": {}}})
        self.assertEqual(list(rows), [(.5, True), (.2, False)])
        rows = self.rows([None, {"cost": .1}, {"cost": .7}],
                         [[{"cost": .4}], [{"cost": .1}], [{"cost": .2}]], seen={"root": {"cost": None, "tokens": {}}})
        self.assertEqual(list(rows), [(.4, False), (.1, True), (.2, False)])

    def test_no_price_is_not_an_explicit_zero(self):
        rows = self.rows([None, None, None], [[{}], [{"cost": 0}], [{"cost": .2}, {}]])
        self.assertEqual(list(rows), [(None, True), (0, False), (.2, True)])

    def test_only_the_priced_finish_has_usage_in_the_snapshot(self):
        parts = [{"cost": .2, "tokens": {"input": 100, "output": 7}}, {}]
        self.assertEqual(list(self.rows([snapshot(.2)], [parts])), [(.2, True)])

    def test_cumulative_receipts_keep_the_eight_decimal_charge(self):
        for prices in [[.1] * 10, [.7, .1], [.79999999, .00000001]]:
            # `bench.read_tree` adds each row's float in turn; `sum` compensates. Either total is the same receipts.
            for totals in (list(itertools.accumulate(prices)), [sum(prices[:i + 1]) for i in range(len(prices))]):
                rows = self.rows([snapshot(t) for t in totals], [[{"cost": p}] for p in prices])
                self.assertEqual(list(rows), [(p, False) for p in prices])

    def test_a_float_beyond_the_roundoff_of_the_new_prices_is_a_further_charge(self):
        after = math.nextafter(math.nextafter(.6, 1), 1)
        rows = list(self.rows([snapshot(.5), snapshot(after, 2)], [[{"cost": .5}], [{"cost": .1}]]))
        self.assertEqual(rows, [(.5, False), (float(Decimal(repr(after)) - Decimal(".5")), False)])
        self.assertGreater(rows[1][0], .1)

    def test_tiny_receipts_are_not_rounded_away(self):
        tiny = [float(Decimal("1e-9") * (i + 1)) for i in range(10)]
        self.assertEqual(list(self.rows([snapshot(t) for t in tiny], [[{"cost": 1e-9}]] * 10)), [(1e-9, False)] * 10)
        self.assertEqual(list(self.rows([snapshot(t) for t in tiny], [[{"cost": 0}]] * 10)), [(1e-9, False)] * 10)
        rows = self.rows([snapshot(2, root_cost=2), snapshot(2.000000001, root_cost=2.000000001)], [[{"cost": 2}], [{"cost": 1e-9}]])
        self.assertEqual(list(rows), [(2, False), (1e-9, False)])

    def test_a_separate_tiny_helper_is_not_float_noise_on_a_large_root(self):
        for root, helper in [(2000, 1e-9), (2, 1e-12), (2000, 1e-8), (2000, 0)]:
            exact = float(Decimal(repr(float(root))) + Decimal(repr(helper)))
            with self.subTest(root=root, helper=helper):
                rows = self.rows([snapshot(exact, sessions=2, root_cost=root)], [[{"cost": root, "sessionID": "root"}]])
                self.assertEqual(list(rows), [(exact, False)])
                rows = self.rows([snapshot(exact, sessions=2)], [[{"cost": root}]])
                self.assertEqual(list(rows), [(exact, False)])

    def test_only_one_adjacent_float_below_known_spend_is_not_a_contradiction(self):
        seen = {"root": {"cost": .7, "tokens": {"input": 0, "output": 0}}}
        self.assertEqual(list(self.rows([snapshot(.7999999999999999)], [[{"cost": .1}]], seen=dict(seen))), [(.1, False)])
        self.assertEqual(list(self.rows([snapshot(.7999999999999998)], [[{"cost": .1}]], seen=dict(seen))), [(.1, True)])
        self.assertEqual(list(self.rows([snapshot(.79)], [[{"cost": .1}]], seen=dict(seen))), [(.1, True)])


def snapshot(cost, finishes=1, **extra):
    return {"cost": cost, "sessions": 1, "tokens": {"input": 100 * finishes, "output": 7 * finishes}, **extra}


class Receipts(test_looprun3.Base):
    """Drive actual executor retries and restarts, replacing just the CLI and its database."""

    def exercise(self, bills, *, pause=0, baseline=None, cap=.8, retry=False):
        self.save("duo", check=None, attempts=2, steps={"worker": {"retries": 1}}, **({"cost": cap} if cap else {}))
        sends, trees, started = [], {}, []
        helper = looprun.new_session_id()

        def send(cmd, **kw):
            sid = cmd[cmd.index("--session") + 1]
            sends.append(sid)
            events, trees[sid] = bills[len(sends) - 1]
            if len(sends) == pause:
                looprun.pause(self.folder(started[0]))
            text = test_blocks.FAIL if not retry and len(sends) == 2 and len(bills) > 2 else test_blocks.PASS
            raw = [json.dumps({"type": "text", "part": {"text": text, "messageID": "m"}})]
            for who, price in events:
                tag = {"sessionID": sid if who == "root" else helper} if who else {}
                part = {"messageID": "m", "tokens": {"input": 100, "output": 7}, **tag}
                if price is not None:
                    part["cost"] = price
                raw.append(json.dumps({"type": "step_finish", "part": part, **tag}))
            proc = mock.Mock(returncode=int(retry and len(sends) == 1))
            proc.communicate.return_value = ("\n".join(raw), "")
            return proc

        def executor():
            return looprun.OpenCodeExecutor(db_path=self.tmp / "missing")

        with mock.patch.object(looprun.bench, "executable_path", return_value="unused"), \
                mock.patch.object(looprun.bench, "read_tree", side_effect=lambda _, sid, **kw: trees[sid]), \
                mock.patch.object(looprun.subprocess, "Popen", side_effect=send):
            run = self.start(executor(), "duo", started=started.append)
            if pause:
                self.assertEqual(self.record(run)["status"], "paused")
                if baseline:
                    trees[sends[0]] = baseline
                self.resume(run, executor())
        state = self.record(run)
        self.result = (state["status"], len(sends), state["totals"]["cost"], state["totals"]["cost_unknown_steps"])
        self.worker = state["session_costs"][sends[0]]
        return state

    def test_late_helper_counts_once_across_pause_before_admission(self):
        bills = [([(None, .4)], snapshot(.4)), ([(None, 0)], snapshot(0)),
                 ([(None, .2)], snapshot(.9, 2, sessions=2)), ([(None, 0)], snapshot(0))]
        for pause in (0, 1, 2):
            with self.subTest(pause=pause):
                self.exercise(bills, pause=pause, baseline=snapshot(.7, sessions=2))
                self.assertEqual((self.result, self.worker), (("limit", 3, .9, 0), .9))
        for before, cost, unknown in [(snapshot(.9), .9, 0), (snapshot(.7, cost_incomplete=True), .7, 1)]:
            with self.subTest(before=before):
                state = self.exercise(bills, pause=2, baseline=before)
                self.assertEqual(self.result, ("limit", 2, cost, unknown))
                self.assertEqual(self.worker, None if unknown else cost)
                self.assertEqual(state["attempts"][0]["agent"]["cost"], cost)
        self.exercise(bills, pause=1, baseline=snapshot(.9))
        self.assertEqual(self.result, ("limit", 1, .9, 0))
        for old in (snapshot(0, cost_incomplete=True), snapshot(.4)):
            with self.subTest(old=old):
                self.exercise(bills[:2] + [([(None, .2)], snapshot(.6, 2)), bills[-1]], pause=2, baseline=old)
                self.assertEqual(self.result, ("passed", 4, .6, 0))

    def test_retry_needs_coverage_for_each_missing_price(self):
        for parts, tree, expected in [
            ([None], snapshot(.4), ("limit", 2, .4, 1)),
            ([.2, None], snapshot(.6, 2), ("limit", 2, .6, 1)),
            ([None], snapshot(.4, 2, cost_incomplete=True), ("limit", 2, .4, 1)),
            ([None], snapshot(.4, 2, sessions=2), ("limit", 2, .4, 1)),
            ([0], snapshot(.4), ("passed", 3, .4, 0)),
            ([None], snapshot(.4, 2), ("passed", 3, .4, 0)),
            ([.2, None], snapshot(.7, 3), ("passed", 3, .7, 0)),
        ]:
            with self.subTest(parts=parts, tree=tree):
                self.exercise([([(None, .4)], snapshot(.4)), ([(None, p) for p in parts], tree), ([(None, 0)], snapshot(0))], retry=True)
                self.assertEqual(self.result, expected)
                self.assertEqual(self.worker, None if expected[3] else expected[2])

    def test_root_and_helper_are_disjoint_but_mixed_or_untagged_streams_are_not_all_root(self):
        for tags, tree, expected in [
            ([("root", .3)], snapshot(.4, root_cost=0), ("limit", 1, .7, 1)),
            ([("root", .3)], snapshot(.4, root_cost=None, cost_incomplete=True), ("limit", 1, .7, 1)),
            ([("root", .3)], snapshot(.7, root_cost=.3), ("passed", 2, .7, 0)),
            ([("root", .3)], snapshot(.7), ("passed", 2, .7, 0)),
            ([("helper", .4), ("root", .3)], snapshot(.7, root_cost=.3), ("passed", 2, .7, 0)),
            ([(None, .7)], snapshot(.7, root_cost=.3), ("passed", 2, .7, 0)),
        ]:
            with self.subTest(tags=tags, tree=tree):
                self.exercise([(tags, dict(tree, sessions=2)), ([(None, 0)], snapshot(0))])
                self.assertEqual(self.result, expected)

    def test_root_catchup_does_not_rebill_or_erase_late_helper(self):
        for pause in (0, 2):
            with self.subTest(pause=pause):
                state = self.exercise([([("root", .3)], snapshot(.4, sessions=2, root_cost=0)), ([(None, 0)], snapshot(0)),
                                       ([("root", .1)], snapshot(.8, 2, sessions=2, root_cost=.4)), ([(None, 0)], snapshot(0))],
                                      cap=None, pause=pause)
                self.assertEqual(self.result, ("passed", 4, .8, 1))
                self.assertEqual([a["agent"]["cost"] for a in state["attempts"]], [.7, .1])
        self.exercise([([("root", .3)], snapshot(.3, root_cost=.3)), ([(None, 0)], snapshot(0))],
                      cap=.6, pause=1, baseline=snapshot(.4, sessions=2, root_cost=0))
        self.assertEqual(self.result, ("limit", 1, .7, 1))

    def test_a_billionth_over_two_dollars_reaches_the_cap(self):
        bills = [([("root", 2)], snapshot(2, root_cost=2)), ([("root", 1e-9)], snapshot(1e-9, root_cost=1e-9)),
                 ([("root", 0)], snapshot(2, 2, root_cost=2)), ([(None, 0)], snapshot(0))]
        for cap, expected in [(2.000000001, ("limit", 2, 2.000000001, 0)), (2.000000002, ("passed", 4, 2.000000001, 0))]:
            for pause in (0, 2):
                with self.subTest(cap=cap, pause=pause):
                    self.exercise(bills, cap=cap, pause=pause)
                    self.assertEqual(self.result, expected)

    def test_a_billionth_helper_beside_a_large_root_reaches_the_cap(self):
        judge = ([(None, .25)], snapshot(.25))
        for tags, tree, cap, expected in [
            ([("root", 2000)], snapshot(2000.000000001, sessions=2, root_cost=2000), 2000.000000001, ("limit", 1, 2000.000000001, 0)),
            ([("root", 2)], snapshot(2.000000000001, sessions=2, root_cost=2), 2.000000000001, ("limit", 1, 2.000000000001, 0)),
            ([("root", 2000)], snapshot(2000.00000001, sessions=2, root_cost=2000), 2000.00000001, ("limit", 1, 2000.00000001, 0)),
            ([("root", 2000), ("helper", 1e-9)], snapshot(2000.000000001, sessions=2, root_cost=2000), 2000.000000001, ("limit", 1, 2000.000000001, 0)),
            ([("root", 2000)], snapshot(2000, sessions=2, root_cost=2000), 2000.000000001, ("passed", 2, 2000.25, 0)),
        ]:
            with self.subTest(tags=tags, tree=tree, cap=cap):
                self.exercise([(tags, tree), judge], cap=cap)
                self.assertEqual(self.result, expected)


def message(price, amount=100):
    return {"tokens": {"input": amount, "output": 10, "cache": {"read": 0, "write": 0}}, "model": {"providerID": "local", "id": "fake"},
            **({"cost": price} if price is not None else {})}


class Connected(unittest.TestCase):
    """The real executor, session database reader and model fallback at every depth: only the CLI process is replaced. It writes
    to a synthetic database what the send makes visible and prints finishes tagged with the root (`r`), a helper id or nothing."""
    A, B = "ses_helperA", "ses_helperB"

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tmp = Path(folder.name)
        patcher = mock.patch.dict("os.environ", {"HOME": str(self.tmp)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def structure(self, p):
        s = p / "shape"
        (s / "30-build").mkdir(parents=True)
        for name in ("worker", "first", "second", "tail"):
            (s / "30-build" / f"{name}.md").write_text(f"{name}.")
        (s / "flows").mkdir()
        (s / "flows" / "child.md").write_text("path: worker -> first -> second -> worker\n\nChild.\n")
        (s / "flows" / "main.md").write_text("path: worker -> worker\n\nMain.\n")
        (s / "flows" / "middle.md").write_text("path: tail -> tail\n\nMiddle.\n")
        (s / ".loops").mkdir()
        return s

    @staticmethod
    def database(p):
        db = p / "offline.sqlite"
        with closing(sqlite3.connect(db)) as cx:
            cx.executescript("CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, cost REAL); "
                             "CREATE TABLE session_message(id TEXT, session_id TEXT, seq INTEGER, type TEXT, data TEXT);")
        return db

    @staticmethod
    def record(db, sid, bill, prices, parent=None):
        with closing(sqlite3.connect(db)) as cx:
            cx.execute("INSERT OR REPLACE INTO session_v2 VALUES (?,?,?,?)", (sid, parent, "helper" if parent else "worker", bill))
            cx.execute("DELETE FROM session_message WHERE session_id=?", (sid,))
            for i, price in enumerate(prices):
                cx.execute("INSERT INTO session_message VALUES (?,?,?,?,?)", (f"{sid}{i}", sid, i, "assistant", json.dumps(message(price))))
            cx.commit()

    @staticmethod
    def output(sid, steps):
        lines = [{"type": "text", "sessionID": sid, "part": {"text": "VERDICT: PASS", "messageID": "m"}}]
        for tag, price in steps:
            who = {} if not tag else {"sessionID": sid if tag == "r" else tag}
            lines.append({"type": "step_finish", "part": {"messageID": "m", **message(price), **who}, **who})
        return "\n".join(map(json.dumps, lines))

    def exercise(self, root, children, steps, cap, fallback=None, depths=(0, 1, 2), pause=False):
        results = []
        for depth in depths:
            p = Path(tempfile.mkdtemp(dir=self.tmp))
            s = self.structure(p)
            db = self.database(p)
            looprun.settings_path(s, "child").write_text(json.dumps(
                {"version": looprun.VERSION, "flow": "child", "limits": {"attempts": 1, **({"cost": cap} if depth == 0 else {})}}))
            calls = []

            def send(cmd, **kw):
                sid = cmd[cmd.index("--session") + 1]
                calls.append((sid, "--model" in cmd))
                n = len(calls)
                if n == 1:
                    self.record(db, sid, root, [root])
                    for who, price in children:
                        self.record(db, who, price, [price], sid)
                    payload = self.output(sid, steps)
                elif n == 2 and fallback:
                    self.assertEqual((sid, calls[-1][1]), (calls[0][0], True))
                    if fallback in ("free", "text-priced"):
                        price = 0 if fallback == "free" else .1
                        self.record(db, sid, float(Decimal(repr(root)) + Decimal(repr(price))), [root, price])
                    payload = self.output(sid, [] if fallback in ("text-only", "text-priced") else [("r", 0 if fallback == "free" else None)])
                else:
                    self.record(db, sid, 0, [0])
                    payload = self.output(sid, [("r", 0)])
                failed = bool(fallback) and n == 1
                if pause and n == 1:
                    looprun.pause(looprun.run_dir(p, looprun.list_runs(p)[0]))
                return SimpleNamespace(returncode=int(failed), communicate=lambda **kw: (payload, "HTTP 429" if failed else ""))

            with mock.patch.object(looprun.bench, "executable_path", return_value="unused"):
                ex = looprun.OpenCodeExecutor(db_path=db)
            if fallback:
                ex = noderun.ModelFallback(ex, cost_left=cap, model_of=lambda agent: "openai/gpt-6.2-astra")
            with mock.patch.object(looprun.subprocess, "Popen", side_effect=send):
                if depth:
                    body = [{"kind": "call", "flow": "child"}]
                    if depth == 2:
                        blocks.save(s, "middle", {"version": blocks.VERSION, "flow": "middle", "body": body, "repeat": {"attempts": 1},
                                                  "limits": {"cost": cap}})
                        body = [{"kind": "call", "flow": "middle"}]
                    program = {"body": body, "repeat": {"attempts": 1}, "limits": {"cost": cap if depth == 1 else cap + 1}}
                    rid = blocks.start(p, "main", structure=s, goal="offline", program=program, executor=ex, wait=True)
                    parent = blocks.read_run(blocks.run_dir(p, rid))
                else:
                    looprun.start(p, "child", structure=s, goal="offline", executor=ex, wait=True, supervisor=False)
                    if pause:
                        with mock.patch.object(looprun.bench, "executable_path", return_value="unused"):
                            fresh = looprun.OpenCodeExecutor(db_path=db)
                        folder = looprun.run_dir(p, looprun.list_runs(p)[0])
                        self.assertEqual(looprun.read_run(folder)["status"], "paused")
                        looprun.resume(folder, executor=fresh, wait=True, supervisor=False)
            child = looprun.read_run(looprun.run_dir(p, looprun.list_runs(p)[0]))
            got = (child["status"], len(calls), child["totals"]["cost"], child["totals"]["cost_unknown_steps"])
            if depth:
                parent_totals = (parent["status"], parent["totals"]["cost"], parent["totals"]["cost_unknown_steps"])
                self.assertEqual(parent_totals, (got[0], *got[2:]))
            results.append(got)
        return results

    def check(self, expected, *args, **kw):
        for depth, got in enumerate(self.exercise(*args, **kw)):
            with self.subTest(depth=depth):
                self.assertEqual(got, expected)

    def test_distinct_helper_receipts_are_kept_apart_by_session(self):
        A, B = self.A, self.B
        self.check(("limit", 1, 1.1, 1), .3, [(A, 0), (B, .4)], [("r", .3), (A, .4)], .9)
        # controls: the stream repeats a receipt the database holds, by id or untagged, or a known zero helper
        self.check(("passed", 3, .7, 0), .3, [(A, 0), (B, .4)], [("r", .3), (B, .4)], .9)
        self.check(("passed", 3, .7, 0), .3, [(A, .4)], [(None, .7)], .8)
        self.check(("passed", 3, .7, 0), .3, [(A, .4)], [("r", .3), (A, .4)], .8)
        self.check(("limit", 1, .7, 0), .3, [(A, .4)], [("r", .3)], .7)
        self.check(("limit", 1, 2000.000000001, 0), 2000, [(A, 1e-9)], [("r", 2000)], 2000.000000001)
        self.check(("passed", 3, 0, 0), 0, [(A, 0)], [("r", 0), (A, 0)], 1)

    def test_distinct_helpers_survive_a_restart(self):
        A, B = self.A, self.B
        self.check(("limit", 1, 1.1, 1), .3, [(A, 0), (B, .4)], [("r", .3), (A, .4)], .9, depths=(0,), pause=True)
        self.check(("passed", 3, .7, 0), .3, [(A, 0), (B, .4)], [("r", .3), (B, .4)], .9, depths=(0,), pause=True)

    def test_a_text_only_retry_without_a_new_receipt_is_unpriced(self):
        self.check(("limit", 2, .2, 1), .2, [], [("r", .2)], 1, "text-only")
        self.check(("limit", 2, .2, 1), .2, [], [("r", .2)], 1, "unknown")
        self.check(("passed", 4, .2, 0), .2, [], [("r", .2)], 1, "free")
        self.check(("passed", 4, .3, 0), .2, [], [("r", .2)], 1, "text-priced")

    def test_records_without_helper_ids_restore_without_double_counting(self):
        db, root, A, B = self.database(self.tmp), "ses_root", self.A, self.B
        for sid, bill, parent in [(root, .3, None), (A, 0, root), (B, .4, root)]:
            self.record(db, sid, bill, [bill], parent)
        with mock.patch.object(looprun.bench, "executable_path", return_value="unused"):
            ex = looprun.OpenCodeExecutor(db_path=db)
        old = [{"cost": .7, "cost_basis": {"root": .3, "helpers": .4}, "tokens": {}}]
        late, incomplete, parts = ex.restore_cost(root, old)
        self.assertEqual((late, incomplete, parts), (0, False, {"root": .3, "helpers": .4, "sessions": {A: 0, B: .4}}))
        new = [{"cost": 1.1, "cost_basis": {"root": .3, "helpers": .8, "sessions": {A: .4, B: .4}}, "tokens": {}}]
        self.assertIsNone(ex.restore_cost(root, new))  # the database still lacks A's receipt: nothing new, nothing shrinks
        self.assertEqual((ex._seen[root]["cost"], ex._seen[root]["parts"]["sessions"]), (1.1, {A: .4, B: .4}))
        self.record(db, A, .4, [.4], root)
        self.assertEqual(ex.restore_cost(root, old)[:2], (.4, False))  # the old single floor was B's; A's charge is late
        self.assertEqual(ex.restore_cost(root, new)[:2], (0, False))
