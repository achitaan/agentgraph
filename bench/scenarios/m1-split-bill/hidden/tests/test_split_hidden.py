import itertools
import unittest

from billing.invoice import split_invoice
from billing.money import allocate
from billing.refund import refund_shares


class AllocateHidden(unittest.TestCase):
    def test_leftover_goes_to_the_earliest_on_a_tie(self):
        self.assertEqual(allocate(100, [1, 1, 1]), [34, 33, 33])
        self.assertEqual(allocate(2, [1, 1, 1]), [1, 1, 0])

    def test_half_cent_does_not_round_to_even(self):
        self.assertEqual(allocate(1, [1, 1]), [1, 0])
        self.assertEqual(allocate(3, [1, 1]), [2, 1])

    def test_largest_remainder_wins_over_position(self):
        self.assertEqual(allocate(5, [2, 3, 3]), [1, 2, 2])
        self.assertEqual(allocate(10, [1, 1, 8]), [1, 1, 8])
        self.assertEqual(allocate(7, [5, 1, 1]), [5, 1, 1])
        self.assertEqual(allocate(11, [1, 1, 1, 1, 7]), [1, 1, 1, 1, 7])

    def test_remainder_not_given_to_the_last_party_by_default(self):
        self.assertEqual(allocate(101, [1, 1, 1, 1]), [26, 25, 25, 25])
        self.assertEqual(allocate(10, [3, 3, 3]), [4, 3, 3])

    def test_sum_is_exact_for_many_inputs(self):
        for total in range(0, 60):
            for weights in itertools.product([0, 1, 2, 3, 7], repeat=3):
                if not any(weights):
                    continue
                with self.subTest(total=total, weights=weights):
                    shares = allocate(total, list(weights))
                    self.assertEqual(sum(shares), total)
                    self.assertTrue(all(isinstance(s, int) for s in shares))
                    for share, w in zip(shares, weights):
                        if w == 0:
                            self.assertEqual(share, 0)

    def test_exact_arithmetic_on_huge_totals(self):
        total = 10 ** 18 + 1
        self.assertEqual(allocate(total, [1, 1, 1]), [333333333333333334, 333333333333333334, 333333333333333333])
        self.assertEqual(sum(allocate(10 ** 30 + 7, [3, 5, 11])), 10 ** 30 + 7)

    def test_zero_weight_gets_nothing(self):
        self.assertEqual(allocate(1, [0, 1, 0]), [0, 1, 0])
        self.assertEqual(allocate(100, [0, 1, 1, 1]), [0, 34, 33, 33])

    def test_negative_total_mirrors_the_positive_one(self):
        self.assertEqual(allocate(-100, [1, 1, 1]), [-34, -33, -33])
        self.assertEqual(allocate(-5, [2, 3, 3]), [-1, -2, -2])

    def test_zero_total(self):
        self.assertEqual(allocate(0, [1, 2]), [0, 0])

    def test_bad_weights_raise_value_error(self):
        for bad in ([], [0, 0], [1, -1], [-1, -2]):
            with self.subTest(weights=bad):
                with self.assertRaises(ValueError):
                    allocate(100, bad)

    def test_guard_even_split_unchanged(self):
        self.assertEqual(allocate(10, [1, 1]), [5, 5])
        self.assertEqual(allocate(1000, [1, 2]), [333, 667])


class CallersHidden(unittest.TestCase):
    def test_invoice_split(self):
        self.assertEqual(split_invoice(100, {"a": 1, "b": 1, "c": 1}), {"a": 34, "b": 33, "c": 33})

    def test_refund_adds_up(self):
        self.assertEqual(refund_shares(100, {"a": 100, "b": 100, "c": 100}), {"a": 34, "b": 33, "c": 33})
        self.assertEqual(sum(refund_shares(1, {"a": 3, "b": 3, "c": 4}).values()), 1)

    def test_refund_largest_remainder(self):
        self.assertEqual(refund_shares(5, {"a": 2, "b": 3, "c": 3}), {"a": 1, "b": 2, "c": 2})

    def test_refund_with_nothing_paid_raises(self):
        with self.assertRaises(ValueError):
            refund_shares(100, {"a": 0, "b": 0})

    def test_guard_refund_even(self):
        self.assertEqual(refund_shares(100, {"a": 500, "b": 500}), {"a": 50, "b": 50})

    def test_guard_invoice_order(self):
        self.assertEqual(list(split_invoice(1000, {"b": 1, "a": 2})), ["b", "a"])
