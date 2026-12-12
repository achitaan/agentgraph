"""Helpers for (start, end) intervals of numbers. Today both ends are included in an interval."""


def overlaps(a, b):
    return a[0] <= b[1] and b[0] <= a[1]


def contains(interval, t):
    return interval[0] <= t <= interval[1]


def merge(intervals):
    """Join intervals that overlap or touch; returns them sorted."""
    out = []
    for start, end in sorted(intervals):
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


def free_slots(busy, lo, hi):
    """The gaps inside [lo, hi] that no busy interval covers, as (start, end) pairs."""
    slots, cursor = [], lo
    for start, end in merge(busy):
        if start > cursor:
            slots.append((cursor, min(start, hi)))
        cursor = max(cursor, end)
        if cursor >= hi:
            break
    if cursor < hi:
        slots.append((cursor, hi))
    return slots
