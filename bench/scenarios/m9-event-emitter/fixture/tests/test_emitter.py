import unittest

from events.emitter import Emitter


class EmitterTests(unittest.TestCase):
    def test_listeners_run_in_registration_order(self):
        e, seen = Emitter(), []
        e.on("x", lambda: seen.append(1))
        e.on("x", lambda: seen.append(2))
        e.emit("x")
        self.assertEqual(seen, [1, 2])

    def test_arguments_are_passed_through(self):
        e, got = Emitter(), []
        e.on("x", lambda *a: got.append(a))
        e.emit("x", 1, "two")
        self.assertEqual(got, [(1, "two")])

    def test_once_runs_once_and_does_not_make_emit_skip_the_next_listener(self):
        e, seen = Emitter(), []
        e.once("x", lambda: seen.append("once"))
        e.on("x", lambda: seen.append("on"))
        e.emit("x")
        e.emit("x")
        self.assertEqual(seen, ["once", "on", "on"])

    def test_off_removes_a_listener(self):
        e, seen = Emitter(), []
        f = lambda: seen.append(1)
        e.on("x", f)
        e.off("x", f)
        e.emit("x")
        self.assertEqual(seen, [])
        self.assertEqual(e.listener_count("x"), 0)
