import functools

from .core import notify

HANDLERS = {
    "welcome": functools.partial(notify, "Welcome aboard!"),
}


def handle(event, user):
    return HANDLERS[event](user)
