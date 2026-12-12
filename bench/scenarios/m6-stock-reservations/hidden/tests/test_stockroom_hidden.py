import json
import os
import tempfile
import unittest

from stockroom import repo, report
from stockroom.models import Item
from stockroom.service import Inventory, OutOfStock


def inventory():
    return Inventory([Item("b", "Bolt", 10), Item("a", "Apple", 10, 8), Item("c", "Cog", 0)])


class ServiceHidden(unittest.TestCase):
    def test_reserve_rules(self):
        inv = inventory()
        for bad in (0, -1):
            with self.assertRaises(ValueError):
                inv.reserve("b", bad)
        with self.assertRaises(KeyError):
            inv.reserve("zzz", 1)
        inv.reserve("b", 10)
        self.assertEqual(inv.available("b"), 0)
        with self.assertRaises(OutOfStock):
            inv.reserve("b", 1)

    def test_reserve_counts_what_is_already_reserved(self):
        inv = inventory()
        with self.assertRaises(OutOfStock):
            inv.reserve("a", 3)
        inv.reserve("a", 2)
        self.assertEqual(inv.get("a").reserved, 10)

    def test_release_rules(self):
        inv = inventory()
        for bad in (0, -2, 9):
            with self.assertRaises(ValueError):
                inv.release("a", bad)
        inv.release("a", 8)
        self.assertEqual(inv.available("a"), 10)

    def test_fulfil(self):
        inv = inventory()
        inv.fulfil("a", 3)
        item = inv.get("a")
        self.assertEqual((item.on_hand, item.reserved, item.available), (7, 5, 2))
        for bad in (0, -1, 6):
            with self.assertRaises(ValueError):
                inv.fulfil("a", bad)

    def test_remove_cannot_touch_reserved_units(self):
        inv = inventory()
        with self.assertRaises(OutOfStock):
            inv.remove("a", 3)
        inv.remove("a", 2)
        self.assertEqual((inv.get("a").on_hand, inv.available("a")), (8, 0))

    def test_guard_add_stock_and_plain_remove(self):
        inv = Inventory([Item("b", "Bolt", 10)])
        inv.add_stock("n", "New", 4)
        inv.remove("n", 4)
        self.assertEqual(inv.get("n").on_hand, 0)
        with self.assertRaises(ValueError):
            inv.add_stock("n", "New", 0)


class PersistenceHidden(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = os.path.join(self.tmp.name, "s.json")

    def test_reserved_survives_a_round_trip(self):
        repo.save(self.path, inventory().items())
        loaded = repo.load(self.path)
        self.assertEqual([(i.sku, i.on_hand, i.reserved) for i in loaded], [("a", 10, 8), ("b", 10, 0), ("c", 0, 0)])
        with open(self.path) as f:
            self.assertEqual(json.load(f)["items"][0]["reserved"], 8)

    def test_old_files_load_with_nothing_reserved(self):
        with open(self.path, "w") as f:
            json.dump({"items": [{"sku": "q", "name": "Q", "on_hand": 5}]}, f)
        self.assertEqual(repo.load(self.path), [Item("q", "Q", 5, 0)])


class ReportHidden(unittest.TestCase):
    def test_low_stock_is_about_available(self):
        self.assertEqual(report.low_stock(inventory(), 2), ["a", "c"])
        self.assertEqual(report.low_stock(inventory(), 0), ["c"])

    def test_csv(self):
        self.assertEqual(report.to_csv(inventory()),
                         "sku,name,on_hand,reserved,available\na,Apple,10,8,2\nb,Bolt,10,0,10\nc,Cog,0,0,0\n")

    def test_guard_low_stock_sorted_and_inclusive(self):
        inv = Inventory([Item("z", "Z", 1), Item("y", "Y", 1), Item("x", "X", 2)])
        self.assertEqual(report.low_stock(inv, 1), ["y", "z"])
