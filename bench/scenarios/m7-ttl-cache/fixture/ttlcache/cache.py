import time
from collections import OrderedDict


class TTLCache:
    """A small cache whose entries expire `ttl` seconds after they were set."""

    def __init__(self, capacity, ttl, clock=time.monotonic):
        self.capacity = capacity
        self.ttl = ttl
        self.clock = clock
        self._data = OrderedDict()          # key -> (value, expires_at), oldest first

    def set(self, key, value, ttl=None):
        if key not in self._data and len(self._data) >= self.capacity:
            self._data.popitem(last=False)
        self._data[key] = (value, self.clock() + (self.ttl if ttl is None else ttl))

    def get(self, key, default=None):
        item = self._data.get(key)
        if item is None:
            return default
        return item[0]

    def pop(self, key, default=None):
        item = self._data.pop(key, None)
        return default if item is None else item[0]

    def keys(self):
        return list(self._data)

    def __len__(self):
        return len(self._data)

    def __contains__(self, key):
        return key in self._data
