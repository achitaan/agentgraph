import unittest

from events.emitter import Emitter


class EmitterHidden(unittest.TestCase):
    def test_off_removes_a_once_listener_by_its_original_function(self):
        e, seen = Emitter(), []
        f = lambda: seen.append(1)
        e.once("x", f)
        e.off("x", f)
        e.emit("x")
        self.assertEqual(seen, [])
        self.assertEqual(e.listener_count("x"), 0)

    def test_off_removes_the_earliest_registration_only(self):
        e, seen = Emitter(), []
        f = lambda: seen.append("f")
        e.on("x", f)
        e.on("x", lambda: seen.append("g"))
        e.on("x", f)
        e.off("x", f)
        e.emit("x")
        self.assertEqual(seen, ["g", "f"])

    def test_the_same_function_twice_is_called_twice(self):
        e, seen = Emitter(), []
        f = lambda: seen.append(1)
        e.on("x", f)
        e.on("x", f)
        e.emit("x")
        self.assertEqual(seen, [1, 1])

    def test_off_for_an_unknown_event_or_function_does_nothing(self):
        e = Emitter()
        e.off("nope", lambda: None)
        e.on("x", lambda: None)
        e.off("x", lambda: None)
        self.assertEqual(e.listener_count("x"), 1)

    def test_listeners_added_during_an_emit_wait_for_the_next_one(self):
        e, seen = Emitter(), []

        def first():
            seen.append("a")
            e.on("x", lambda: seen.append("late"))

        e.on("x", first)
        e.emit("x")
        self.assertEqual(seen, ["a"])
        e.emit("x")
        self.assertEqual(seen, ["a", "a", "late"])

    def test_a_listener_removed_during_an_emit_before_its_turn_is_not_called(self):
        e, seen = Emitter(), []
        b = lambda: seen.append("b")

        def a():
            seen.append("a")
            e.off("x", b)

        e.on("x", a)
        e.on("x", b)
        e.on("x", lambda: seen.append("c"))
        e.emit("x")
        self.assertEqual(seen, ["a", "c"])

    def test_a_once_listener_that_emits_the_same_event_runs_only_once(self):
        e, calls = Emitter(), []

        def f():
            calls.append(1)
            if len(calls) < 5:
                e.emit("x")

        e.once("x", f)
        e.emit("x")
        self.assertEqual(len(calls), 1)
        self.assertEqual(e.listener_count("x"), 0)

    def test_emit_returns_whether_there_were_listeners(self):
        e = Emitter()
        self.assertIs(e.emit("x"), False)
        e.on("x", lambda: None)
        self.assertIs(e.emit("x"), True)
        o = Emitter()
        o.once("y", lambda: None)
        self.assertIs(o.emit("y"), True)
        self.assertIs(o.emit("y"), False)

    def test_on_and_once_return_an_unsubscribe_for_exactly_that_registration(self):
        e, seen = Emitter(), []
        f = lambda: seen.append("f")
        off1 = e.on("x", f)
        e.on("x", f)
        off2 = e.once("x", lambda: seen.append("once"))
        off1()
        off1()
        off2()
        e.emit("x")
        self.assertEqual(seen, ["f"])
        self.assertEqual(e.listener_count("x"), 1)

    def test_a_raising_listener_does_not_stop_the_others_and_the_first_error_is_reraised(self):
        e, seen = Emitter(), []

        def bad(tag):
            def run():
                seen.append(tag)
                raise RuntimeError(tag)
            return run

        e.on("x", bad("first"))
        e.on("x", lambda: seen.append("mid"))
        e.on("x", bad("second"))
        with self.assertRaises(RuntimeError) as caught:
            e.emit("x")
        self.assertEqual(str(caught.exception), "first")
        self.assertEqual(seen, ["first", "mid", "second"])

    def test_a_raising_once_listener_is_still_removed(self):
        e = Emitter()

        def boom():
            raise ValueError("boom")

        e.once("x", boom)
        with self.assertRaises(ValueError):
            e.emit("x")
        self.assertEqual(e.listener_count("x"), 0)
        self.assertIs(e.emit("x"), False)

    def test_guard_events_are_independent_and_counts_are_per_event(self):
        e, seen = Emitter(), []
        e.on("a", lambda: seen.append("a"))
        e.on("b", lambda: seen.append("b"))
        e.emit("a")
        self.assertEqual(seen, ["a"])
        self.assertEqual((e.listener_count("a"), e.listener_count("zzz")), (1, 0))
