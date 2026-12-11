import unittest

from booking.calendar import Calendar, Conflict
from booking.intervals import contains, free_slots, merge, overlaps
from booking.report import utilisation
from booking.scheduler import first_fit


class IntervalsHidden(unittest.TestCase):
    def test_contains_excludes_the_end(self):
        self.assertTrue(contains((9, 10), 9))
        self.assertTrue(contains((9, 10), 9.99))
        self.assertFalse(contains((9, 10), 10))
        self.assertFalse(contains((9, 10), 8.99))

    def test_empty_intervals_contain_nothing(self):
        self.assertFalse(contains((5, 5), 5))

    def test_merge_drops_empty_intervals(self):
        self.assertEqual(merge([(5, 5)]), [])
        self.assertEqual(merge([(1, 1), (1, 3)]), [(1, 3)])
        self.assertEqual(merge([(1, 2), (2, 2), (3, 4)]), [(1, 2), (3, 4)])

    def test_merge_still_joins_touching(self):
        self.assertEqual(merge([(2, 3), (1, 2)]), [(1, 3)])

    def test_merge_rejects_inverted(self):
        with self.assertRaises(ValueError):
            merge([(1, 2), (5, 4)])

    def test_free_slots_ignore_empty_busy_intervals(self):
        self.assertEqual(free_slots([(5, 5)], 0, 10), [(0, 10)])
        self.assertEqual(free_slots([(3, 3), (6, 7), (7, 7)], 0, 10), [(0, 6), (7, 10)])

    def test_overlap_of_nested_and_identical(self):
        self.assertTrue(overlaps((1, 10), (3, 4)))
        self.assertTrue(overlaps((3, 4), (3, 4)))

    def test_guard_free_slots_basic(self):
        self.assertEqual(free_slots([], 0, 5), [(0, 5)])
        self.assertEqual(free_slots([(0, 5)], 0, 5), [])


class SchedulerHidden(unittest.TestCase):
    def test_exact_fit_between_bookings(self):
        self.assertEqual(first_fit([(9, 10), (11, 12)], 1, 9, 17), 10)

    def test_starts_right_where_a_busy_interval_ends(self):
        self.assertEqual(first_fit([(9, 10)], 2, 9, 17), 10)

    def test_fit_at_the_window_start_and_end(self):
        self.assertEqual(first_fit([(10, 12)], 2, 8, 17), 8)
        self.assertEqual(first_fit([(9, 15)], 2, 9, 17), 15)

    def test_exactly_fills_the_window(self):
        self.assertEqual(first_fit([], 4, 9, 13), 9)

    def test_no_fit(self):
        self.assertIsNone(first_fit([(9, 10), (11, 12)], 2, 9, 12))
        self.assertIsNone(first_fit([], 5, 9, 13))

    def test_busy_before_the_window_and_unsorted_input(self):
        self.assertEqual(first_fit([(14, 15), (1, 3), (9, 10)], 2, 5, 20), 5)
        self.assertEqual(first_fit([(14, 15), (1, 3), (5, 8)], 2, 5, 20), 8)

    def test_empty_busy_interval_does_not_block(self):
        self.assertEqual(first_fit([(10, 10)], 3, 9, 12), 9)

    def test_a_fit_must_end_inside_the_window_even_when_busy_starts_later(self):
        self.assertIsNone(first_fit([(30, 31)], 5, 8, 10))
        self.assertEqual(first_fit([(30, 31)], 2, 8, 10), 8)

    def test_bad_duration(self):
        for bad in (0, -1):
            with self.assertRaises(ValueError):
                first_fit([], bad, 0, 10)

    def test_calendar_first_fit(self):
        cal = Calendar()
        cal.book(9, 10)
        cal.book(11, 12)
        self.assertEqual(cal.first_fit(1, 9, 17), 10)


class CalendarHidden(unittest.TestCase):
    def test_empty_and_inverted_bookings_are_refused(self):
        cal = Calendar()
        for start, end in ((9, 9), (10, 9)):
            with self.assertRaises(ValueError):
                cal.book(start, end)
        self.assertEqual(cal.busy(), [])

    def test_a_booking_inside_another_conflicts_but_a_neighbour_does_not(self):
        cal = Calendar()
        cal.book(9, 12)
        with self.assertRaises(Conflict):
            cal.book(10, 11)
        cal.book(12, 13)
        cal.book(8, 9)

    def test_free_after_touching_bookings(self):
        cal = Calendar()
        cal.book(9, 10)
        cal.book(10, 11)
        self.assertEqual(cal.free(8, 12), [(8, 9), (11, 12)])

    def test_cancel_then_rebook(self):
        cal = Calendar()
        cal.book(9, 10)
        cal.cancel(9, 10)
        cal.book(9.5, 10.5)
        self.assertEqual(cal.busy(), [(9.5, 10.5)])


class ReportHidden(unittest.TestCase):
    def test_touching_and_empty_bookings_count_once(self):
        self.assertEqual(utilisation([(9, 10), (10, 11), (5, 5)], 8, 12), 0.5)

    def test_clipped_to_the_window(self):
        self.assertEqual(utilisation([(0, 10)], 8, 12), 0.5)
        self.assertEqual(utilisation([(11, 20)], 8, 12), 0.25)

    def test_guard_empty_window(self):
        with self.assertRaises(ValueError):
            utilisation([], 5, 5)
