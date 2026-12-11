import os
import tempfile
import unittest

from stockroom import repo, report
from stockroom.models import Item
from stockroom.service import Inventory, OutOfStock


def inventory():
    return Inventory([Item("a", "Apple", 10), Item("b", "Bolt", 2), Item("c", "Cog", 0)])


class ReservationTests(unittest.TestCase):
    def test_available_follows_reservations(self):
        inv = inventory()
        inv.reserve("a", 4)
        self.assertEqual(inv.available("a"), 6)
        self.assertEqual(inv.get("a").on_hand, 10)

    def test_reserving_too_much(self):
        inv = inventory()
        with self.assertRaises(OutOfStock):
            inv.reserve("b", 3)

    def test_release(self):
        inv = inventory()
        inv.reserve("a", 4)
        inv.release("a", 1)
        self.assertEqual(inv.available("a"), 7)

    def test_item_default(self):
        self.assertEqual(Item("x", "X", 5).reserved, 0)


class UnchangedTests(unittest.TestCase):
    def test_add_and_remove(self):
        inv = inventory()
        inv.add_stock("b", "Bolt", 3)
        inv.remove("b", 4)
        self.assertEqual(inv.available("b"), 1)

    def test_remove_too_much(self):
        with self.assertRaises(OutOfStock):
            inventory().remove("b", 3)

    def test_low_stock_without_reservations(self):
        self.assertEqual(report.low_stock(inventory(), 2), ["b", "c"])

    def test_save_and_load_plain_items(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "s.json")
            repo.save(path, inventory().items())
            self.assertEqual(repo.load(path), inventory().items())
