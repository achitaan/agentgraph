from .core import notify


def alert_overdue(user, amount_cents):
    return notify("Invoice overdue: %d.%02d" % divmod(amount_cents, 100), user, level="warn")
