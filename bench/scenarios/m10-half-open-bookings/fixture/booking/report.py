from .intervals import merge


def utilisation(busy, lo, hi):
    """The share of [lo, hi) that is booked, between 0 and 1."""
    if hi <= lo:
        raise ValueError("empty window")
    booked = sum(min(end, hi) - max(start, lo) for start, end in merge(busy) if end > lo and start < hi)
    return booked / (hi - lo)
