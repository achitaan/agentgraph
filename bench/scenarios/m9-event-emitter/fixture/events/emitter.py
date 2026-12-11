class Emitter:
    def __init__(self):
        self.handlers = {}

    def on(self, name, fn):
        self.handlers.setdefault(name, []).append(fn)

    def once(self, name, fn):
        def wrapper(*args):
            self.off(name, wrapper)
            fn(*args)

        self.on(name, wrapper)

    def off(self, name, fn):
        handlers = self.handlers.get(name, [])
        if fn in handlers:
            handlers.remove(fn)

    def emit(self, name, *args):
        for fn in self.handlers.get(name, []):
            fn(*args)

    def listener_count(self, name):
        return len(self.handlers.get(name, []))
