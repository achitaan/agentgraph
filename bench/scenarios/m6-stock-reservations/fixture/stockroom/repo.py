import json

from .models import Item


def save(path, items):
    data = {"items": [{"sku": i.sku, "name": i.name, "on_hand": i.on_hand} for i in items]}
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)


def load(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    return [Item(d["sku"], d["name"], d["on_hand"]) for d in data["items"]]
