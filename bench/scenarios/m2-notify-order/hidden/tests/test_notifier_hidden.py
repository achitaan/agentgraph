import unittest

from notifier import billing, cli, core, digest, jobs, plugins


class Base(unittest.TestCase):
    def setUp(self):
        core.SENT.clear()


class CoreHidden(Base):
    def test_level_is_keyword_only(self):
        with self.assertRaises(TypeError):
            core.notify("ann", "hi", "error")

    def test_history_follows_the_new_order(self):
        core.notify("ann", "x")
        self.assertEqual(core.history("ann"), ["x"])
        self.assertEqual(core.history("nobody"), [])


class CallersHidden(Base):
    def test_cli_with_a_level(self):
        cli.main(["bob", "disk full", "--level", "error"])
        self.assertEqual(core.SENT, [{"user": "bob", "message": "disk full", "level": "error"}])

    def test_job_failure_tells_the_user_at_error_level(self):
        def nightly():
            raise RuntimeError("boom")

        self.assertFalse(jobs.run_job(nightly, "ann"))
        self.assertEqual(core.SENT, [{"user": "ann", "message": "Job nightly failed: boom", "level": "error"}])

    def test_job_success_sends_nothing(self):
        self.assertTrue(jobs.run_job(lambda: None, "ann"))
        self.assertEqual(core.SENT, [])

    def test_digest_goes_to_each_user_with_unread_items(self):
        out = digest.send_digest(["ann", "bob", "cy"], {"ann": 2, "cy": 1})
        self.assertEqual([(r["user"], r["message"]) for r in core.SENT],
                         [("ann", "You have 2 unread items"), ("cy", "You have 1 unread items")])
        self.assertEqual(out, core.SENT)

    def test_welcome_handler(self):
        plugins.handle("welcome", "dee")
        self.assertEqual(core.SENT, [{"user": "dee", "message": "Welcome aboard!", "level": "info"}])

    def test_welcome_handler_for_two_users(self):
        plugins.handle("welcome", "dee")
        plugins.handle("welcome", "eli")
        self.assertEqual([r["user"] for r in core.SENT], ["dee", "eli"])

    def test_guard_billing_alert(self):
        billing.alert_overdue("ann", 5)
        self.assertEqual(core.SENT[0]["message"], "Invoice overdue: 0.05")
