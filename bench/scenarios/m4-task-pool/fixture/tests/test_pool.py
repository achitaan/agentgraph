import time
import unittest

from taskpool.pool import Result, run_all


def slow(value, delay):
    def call():
        time.sleep(delay)
        return value
    return call


class PoolTests(unittest.TestCase):
    def test_results_follow_the_input_order(self):
        out = run_all([slow("a", 0.15), slow("b", 0.01), slow("c", 0.08)], workers=3)
        self.assertEqual(out, [Result(True, "a", None), Result(True, "b", None), Result(True, "c", None)])

    def test_a_failing_call_is_reported_and_the_rest_still_run(self):
        boom = ValueError("boom")

        def bad():
            raise boom

        out = run_all([slow(1, 0.01), bad, slow(3, 0.01)], workers=2)
        self.assertEqual(out, [Result(True, 1, None), Result(False, None, boom), Result(True, 3, None)])

    def test_empty(self):
        self.assertEqual(run_all([]), [])

    def test_bad_worker_count(self):
        with self.assertRaises(ValueError):
            run_all([slow(1, 0)], workers=0)
