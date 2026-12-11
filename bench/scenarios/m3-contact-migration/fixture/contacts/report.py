from .store import all_records


def summary(folder):
    """One line per contact."""
    lines = []
    for rec in sorted(all_records(folder), key=lambda r: r["name"].lower()):
        tags = [t.strip() for t in rec["tags"].split(",") if t.strip()]
        lines.append(rec["name"] + (" [%s]" % ", ".join(tags) if tags else ""))
    return lines
