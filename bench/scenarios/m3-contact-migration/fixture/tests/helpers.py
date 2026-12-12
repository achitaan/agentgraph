import json
import os


def write(folder, name, record):
    with open(os.path.join(folder, name), "w", encoding="utf-8") as f:
        json.dump(record, f)


def read(folder, name):
    with open(os.path.join(folder, name), encoding="utf-8") as f:
        return json.load(f)
