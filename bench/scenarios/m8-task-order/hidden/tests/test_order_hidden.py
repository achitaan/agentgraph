import copy
import unittest

from plan.order import CycleError, UnknownDependency, order


class OrderHidden(unittest.TestCase):
    def test_ready_tasks_go_in_dict_order(self):
        self.assertEqual(order({"a": ["c"], "b": [], "c": []}), ["b", "c", "a"])

    def test_a_task_that_becomes_ready_goes_before_later_ready_ones(self):
        tasks = {"deploy": ["build", "test"], "lint": [], "build": [], "test": ["build"], "docs": []}
        self.assertEqual(order(tasks), ["lint", "build", "test", "deploy", "docs"])

    def test_diamond(self):
        tasks = {"d": ["b", "c"], "c": ["a"], "b": ["a"], "a": []}
        self.assertEqual(order(tasks), ["a", "c", "b", "d"])

    def test_a_task_is_released_as_soon_as_it_is_ready(self):
        tasks = {"z": [], "a": [], "m": ["z"], "b": ["a"]}
        self.assertEqual(order(tasks), ["z", "a", "m", "b"])

    def test_duplicates_none_and_the_argument_is_kept(self):
        tasks = {"b": ["a", "a"], "a": None, "c": ()}
        before = copy.deepcopy(tasks)
        self.assertEqual(order(tasks), ["a", "b", "c"])
        self.assertEqual(tasks, before)

    def test_tuple_dependencies(self):
        self.assertEqual(order({"b": ("a",), "a": ()}), ["a", "b"])


class ErrorsHidden(unittest.TestCase):
    def test_unknown_dependency(self):
        with self.assertRaises(UnknownDependency) as caught:
            order({"a": [], "b": ["a", "nope", "nada"], "c": ["zip"]})
        self.assertEqual((caught.exception.task, caught.exception.dependency), ("b", "nope"))
        self.assertIsInstance(caught.exception, KeyError)

    def test_unknown_dependency_wins_over_a_cycle(self):
        with self.assertRaises(UnknownDependency):
            order({"a": ["b"], "b": ["a"], "c": ["ghost"]})

    def test_cycle_path_and_message(self):
        with self.assertRaises(CycleError) as caught:
            order({"a": ["b"], "b": ["c"], "c": ["a"]})
        self.assertEqual(caught.exception.cycle, ["a", "b", "c", "a"])
        self.assertIn("a -> b -> c -> a", str(caught.exception))
        self.assertIsInstance(caught.exception, ValueError)

    def test_self_dependency(self):
        with self.assertRaises(CycleError) as caught:
            order({"x": [], "a": ["a"]})
        self.assertEqual(caught.exception.cycle, ["a", "a"])

    def test_the_cycle_starts_where_the_search_meets_it(self):
        with self.assertRaises(CycleError) as caught:
            order({"s": ["t"], "t": ["u"], "u": ["v"], "v": ["t"]})
        self.assertEqual(caught.exception.cycle, ["t", "u", "v", "t"])

    def test_a_cycle_beside_valid_tasks(self):
        with self.assertRaises(CycleError) as caught:
            order({"ok": [], "p": ["ok", "q"], "q": ["p"]})
        self.assertEqual(caught.exception.cycle, ["p", "q", "p"])

    def test_guard_linear_orders_unchanged(self):
        self.assertEqual(order({"b": ["a"], "a": []}), ["a", "b"])
        self.assertEqual(order({"only": []}), ["only"])
