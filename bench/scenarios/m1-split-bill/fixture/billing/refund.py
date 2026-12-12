def refund_shares(refund_cents, paid):
    """Give `refund_cents` back to the parties in proportion to what each of them paid (`paid`: name -> cents)."""
    total_paid = sum(paid.values())
    return {name: round(refund_cents * cents / total_paid) for name, cents in paid.items()}
