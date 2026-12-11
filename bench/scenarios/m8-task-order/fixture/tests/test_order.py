import unittest

from plan.order import CycleError, order


class OrderVisible(unittest.TestCase):
    def test_chain(self):
        self.assertEqual(order({"c": ["b"], "b": ["a"], "a": []}), ["a", "b", "c"])

    def test_independent_tasks_keep_their_order(self):
        self.assertEqual(order({"x": [], "y": [], "z": []}), ["x", "y", "z"])

    def test_empty(self):
        self.assertEqual(order({}), [])

    def test_a_cycle_is_an_error(self):
        with self.assertRaises(CycleError):
            order({"a": ["b"], "b": ["a"]})
