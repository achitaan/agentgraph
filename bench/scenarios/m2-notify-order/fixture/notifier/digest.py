from .core import notify


def send_digest(users, counts):
    """`counts` maps a user to the number of unread items; one message for every user that has at least one."""
    pending = [u for u in users if counts.get(u)]
    messages = ["You have %d unread items" % counts[u] for u in pending]
    return list(map(notify, messages, pending))
