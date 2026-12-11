import unittest

from ttlcache.cache import TTLCache


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class CacheTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.cache = TTLCache(3, 10, clock=self.clock)

    def test_set_and_get(self):
        self.cache.set("a", 1)
        self.assertEqual(self.cache.get("a"), 1)
        self.assertEqual(self.cache.get("zzz", "dflt"), "dflt")

    def test_a_value_expires(self):
        self.cache.set("a", 1)
        self.clock.now += 11
        self.assertIsNone(self.cache.get("a"))
        self.assertEqual(self.cache.get("a", "gone"), "gone")

    def test_overwrite_value(self):
        self.cache.set("a", 1)
        self.cache.set("a", 2)
        self.assertEqual(self.cache.get("a"), 2)

    def test_least_recently_set_is_evicted_when_full(self):
        for k in "abc":
            self.cache.set(k, k)
        self.cache.set("d", "d")
        self.assertEqual(self.cache.keys(), ["b", "c", "d"])

    def test_pop_and_len(self):
        self.cache.set("a", 1)
        self.assertEqual(self.cache.pop("a"), 1)
        self.assertEqual(len(self.cache), 0)
