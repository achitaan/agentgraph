"""Money helpers. Amounts are integer cents."""


def allocate(total, weights):
    """Split `total` cents between parties in proportion to `weights`; returns one integer share per weight."""
    whole = sum(weights)
    return [round(total * w / whole) for w in weights]


def fmt(cents):
    sign = "-" if cents < 0 else ""
    cents = abs(cents)
    return f"{sign}{cents // 100}.{cents % 100:02d}"
