from .intervals import free_slots, overlaps
from .scheduler import first_fit


class Conflict(Exception):
    pass


class Calendar:
    def __init__(self):
        self._busy = []

    def book(self, start, end):
        if end < start:
            raise ValueError("end before start")
        interval = (start, end)
        if any(overlaps(interval, other) for other in self._busy):
            raise Conflict(interval)
        self._busy.append(interval)

    def cancel(self, start, end):
        self._busy.remove((start, end))

    def busy(self):
        return sorted(self._busy)

    def free(self, lo, hi):
        return free_slots(self._busy, lo, hi)

    def first_fit(self, duration, lo, hi):
        return first_fit(self._busy, duration, lo, hi)
