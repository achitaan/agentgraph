import threading
import time
import unittest

from taskpool import pool
from taskpool.pool import Cancelled, Result, run_all


class Gauge:
    """Counts how many calls are inside `work` at once."""

    def __init__(self):
        self.lock = threading.Lock()
        self.now = 0
        self.peak = 0

    def work(self, value, delay=0.03):
        def call():
            with self.lock:
                self.now += 1
                self.peak = max(self.peak, self.now)
            time.sleep(delay)
            with self.lock:
                self.now -= 1
            return value
        return call


class ConcurrencyHidden(unittest.TestCase):
    def test_never_more_than_workers_at_once(self):
        gauge = Gauge()
        out = run_all([gauge.work(i) for i in range(12)], workers=3)
        self.assertEqual([r.value for r in out], list(range(12)))
        self.assertLessEqual(gauge.peak, 3)

    def test_workers_calls_really_run_together(self):
        barrier = threading.Barrier(3, timeout=3)

        def meet():
            barrier.wait()
            return "met"

        out = run_all([meet, meet, meet, lambda: "after"], workers=3)
        self.assertEqual(out, [Result(True, "met", None)] * 3 + [Result(True, "after", None)])

    def test_one_worker_runs_in_input_order(self):
        started = []
        gauge = Gauge()

        def make(i):
            def call():
                started.append(i)
                return gauge.work(i, 0.01)()
            return call

        run_all([make(i) for i in range(6)], workers=1)
        self.assertEqual(started, list(range(6)))
        self.assertEqual(gauge.peak, 1)

    def test_more_workers_than_calls(self):
        out = run_all([lambda: 1, lambda: 2], workers=50)
        self.assertEqual([r.value for r in out], [1, 2])

    def test_every_thread_has_ended_on_return(self):
        before = threading.active_count()
        run_all([Gauge().work(i, 0.02) for i in range(8)], workers=4)
        self.assertEqual(threading.active_count(), before)

    def test_order_with_reversed_durations(self):
        out = run_all([Gauge().work(i, 0.02 * (6 - i)) for i in range(6)], workers=6)
        self.assertEqual([r.value for r in out], list(range(6)))


class FailureHidden(unittest.TestCase):
    def test_every_call_runs_after_a_failure(self):
        ran = []

        def make(i):
            def call():
                ran.append(i)
                if i % 2:
                    raise KeyError(i)
                return i
            return call

        out = run_all([make(i) for i in range(6)], workers=2)
        self.assertEqual(sorted(ran), list(range(6)))
        self.assertEqual([r.ok for r in out], [True, False, True, False, True, False])
        self.assertIsInstance(out[1].error, KeyError)
        self.assertEqual(out[1].value, None)
        self.assertEqual(out[0].error, None)

    def test_fail_fast_cancels_what_has_not_started(self):
        ran = []

        def ok(i):
            def call():
                ran.append(i)
                return i
            return call

        def bad():
            ran.append("bad")
            raise RuntimeError("x")

        out = run_all([ok(0), bad, ok(2), ok(3)], workers=1, fail_fast=True)
        self.assertEqual(ran, [0, "bad"])
        self.assertEqual([r.ok for r in out], [True, False, False, False])
        self.assertIsInstance(out[1].error, RuntimeError)
        self.assertIsInstance(out[2].error, Cancelled)
        self.assertIsInstance(out[3].error, Cancelled)
        self.assertIsNone(out[3].value)

    def test_cancelled_is_an_exception_class(self):
        self.assertTrue(issubclass(Cancelled, Exception))

    def test_fail_fast_without_a_failure_runs_everything(self):
        out = run_all([lambda: 1, lambda: 2, lambda: 3], workers=2, fail_fast=True)
        self.assertEqual([r.value for r in out], [1, 2, 3])
        self.assertTrue(all(r.ok for r in out))

    def test_fail_fast_lets_running_calls_finish(self):
        gate = threading.Event()

        def slow_ok():
            gate.wait(2)
            return "done"

        def bad():
            gate.set()
            raise RuntimeError("x")

        out = run_all([slow_ok, bad], workers=2, fail_fast=True)
        self.assertEqual(out[0], Result(True, "done", None))
        self.assertFalse(out[1].ok)


class SmallHidden(unittest.TestCase):
    def test_bad_worker_counts(self):
        for bad in (0, -3):
            with self.subTest(workers=bad):
                with self.assertRaises(ValueError):
                    run_all([lambda: 1], workers=bad)

    def test_empty_list_even_with_bad_defaults(self):
        self.assertEqual(run_all([], workers=2), [])

    def test_guard_result_shape(self):
        self.assertEqual(pool.Result._fields, ("ok", "value", "error"))
