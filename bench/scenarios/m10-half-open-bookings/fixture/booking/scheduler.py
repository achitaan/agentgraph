from .intervals import merge


def first_fit(busy, duration, lo, hi):
    """The earliest start for a booking of `duration` inside [lo, hi] that does not touch a busy interval, or None."""
    cursor = lo
    for start, end in merge(busy):
        if start - cursor > duration:
            return cursor
        cursor = max(cursor, end)
    return cursor if hi - cursor > duration else None
