import unittest

from notifier import billing, cli, core


class Base(unittest.TestCase):
    def setUp(self):
        core.SENT.clear()


class CoreTests(Base):
    def test_notify_takes_the_user_first(self):
        record = core.notify("ann", "hello")
        self.assertEqual(record, {"user": "ann", "message": "hello", "level": "info"})

    def test_level_by_keyword(self):
        self.assertEqual(core.notify("ann", "hello", level="warn")["level"], "warn")

    def test_history(self):
        core.notify("ann", "one")
        core.notify("bob", "two")
        core.notify("ann", "three")
        self.assertEqual(core.history("ann"), ["one", "three"])


class CallerTests(Base):
    def test_billing_alert(self):
        billing.alert_overdue("ann", 1250)
        self.assertEqual(core.SENT, [{"user": "ann", "message": "Invoice overdue: 12.50", "level": "warn"}])

    def test_cli(self):
        cli.main(["ann", "hello"])
        self.assertEqual(core.SENT, [{"user": "ann", "message": "hello", "level": "info"}])
