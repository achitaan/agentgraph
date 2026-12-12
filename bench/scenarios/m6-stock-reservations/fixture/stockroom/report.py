def low_stock(inv, threshold):
    """Skus with at most `threshold` units in stock, sorted."""
    return sorted(i.sku for i in inv.items() if i.on_hand <= threshold)


def to_csv(inv):
    lines = ["sku,name,on_hand"]
    lines += [f"{i.sku},{i.name},{i.on_hand}" for i in inv.items()]
    return "\n".join(lines) + "\n"
