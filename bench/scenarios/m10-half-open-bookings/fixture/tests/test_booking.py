import unittest

from booking.calendar import Calendar, Conflict
from booking.intervals import free_slots, merge, overlaps
from booking.report import utilisation


class TouchingVisible(unittest.TestCase):
    def test_touching_intervals_do_not_overlap(self):
        self.assertFalse(overlaps((9, 10), (10, 11)))
        self.assertFalse(overlaps((10, 11), (9, 10)))

    def test_back_to_back_bookings_are_fine(self):
        cal = Calendar()
        cal.book(9, 10)
        cal.book(10, 11)
        cal.book(8, 9)
        self.assertEqual(cal.busy(), [(8, 9), (9, 10), (10, 11)])


class UnchangedTests(unittest.TestCase):
    def test_real_overlaps_still_conflict(self):
        cal = Calendar()
        cal.book(9, 11)
        for start, end in ((10, 12), (8, 10), (9, 11), (9.5, 10)):
            with self.assertRaises(Conflict):
                cal.book(start, end)

    def test_merge(self):
        self.assertEqual(merge([(5, 7), (1, 3), (2, 4), (4, 5)]), [(1, 7)])
        self.assertEqual(merge([(1, 2), (3, 4)]), [(1, 2), (3, 4)])

    def test_free_slots(self):
        self.assertEqual(free_slots([(9, 10), (12, 13)], 8, 14), [(8, 9), (10, 12), (13, 14)])

    def test_utilisation(self):
        self.assertEqual(utilisation([(9, 10), (12, 13)], 8, 16), 0.25)

    def test_cancel(self):
        cal = Calendar()
        cal.book(9, 10)
        cal.cancel(9, 10)
        self.assertEqual(cal.busy(), [])
