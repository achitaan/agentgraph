import json
import os


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def save(path, record):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(record, f, indent=2, sort_keys=True)


def paths(folder):
    return sorted(os.path.join(folder, n) for n in os.listdir(folder) if n.endswith(".json"))


def all_records(folder):
    return [load(p) for p in paths(folder)]
