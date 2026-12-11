import unittest

from billing.invoice import split_invoice
from billing.money import allocate, fmt
from billing.refund import refund_shares


class AllocateTests(unittest.TestCase):
    def test_even_split(self):
        self.assertEqual(allocate(10, [1, 1]), [5, 5])

    def test_shares_add_up_to_the_total(self):
        self.assertEqual(sum(allocate(100, [1, 1, 1])), 100)

    def test_proportional(self):
        self.assertEqual(allocate(1000, [1, 2]), [333, 667])


class InvoiceTests(unittest.TestCase):
    def test_split_keeps_names_and_order(self):
        self.assertEqual(list(split_invoice(1000, {"b": 1, "a": 2})), ["b", "a"])

    def test_invoice_total(self):
        self.assertEqual(sum(split_invoice(1000, {"a": 1, "b": 2}).values()), 1000)


class RefundTests(unittest.TestCase):
    def test_even_refund(self):
        self.assertEqual(refund_shares(100, {"a": 500, "b": 500}), {"a": 50, "b": 50})


class FormatTests(unittest.TestCase):
    def test_fmt(self):
        self.assertEqual(fmt(1234), "12.34")
        self.assertEqual(fmt(-5), "-0.05")
