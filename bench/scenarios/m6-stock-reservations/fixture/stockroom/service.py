from .models import Item


class OutOfStock(Exception):
    pass


class Inventory:
    def __init__(self, items=()):
        self._items = {item.sku: item for item in items}

    def get(self, sku):
        return self._items[sku]

    def items(self):
        return [self._items[sku] for sku in sorted(self._items)]

    def add_stock(self, sku, name, n):
        if n <= 0:
            raise ValueError("n must be positive")
        item = self._items.get(sku)
        if item is None:
            self._items[sku] = Item(sku, name, n)
        else:
            item.on_hand += n

    def remove(self, sku, n):
        if n <= 0:
            raise ValueError("n must be positive")
        item = self.get(sku)
        if n > item.on_hand:
            raise OutOfStock(sku)
        item.on_hand -= n

    def available(self, sku):
        return self.get(sku).available
