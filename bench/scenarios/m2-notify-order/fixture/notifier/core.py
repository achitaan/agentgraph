"""The one place messages are sent from. `SENT` stands in for the real transport."""

SENT = []


def notify(message, user, level="info"):
    record = {"user": user, "message": message, "level": level}
    SENT.append(record)
    return record


def history(user):
    return [r["message"] for r in SENT if r["user"] == user]
