from .money import allocate


def split_invoice(total_cents, parties):
    """`parties` maps a name to its weight; returns a name -> cents dict in the same order."""
    names = list(parties)
    shares = allocate(total_cents, [parties[n] for n in names])
    return dict(zip(names, shares))
