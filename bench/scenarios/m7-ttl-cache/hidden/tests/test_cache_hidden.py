import unittest

from ttlcache.cache import TTLCache


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class Base(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.cache = TTLCache(3, 10, clock=self.clock)


class ExpiryHidden(Base):
    def test_the_boundary_is_expired(self):
        self.cache.set("a", 1)
        self.clock.now += 9.99
        self.assertEqual(self.cache.get("a"), 1)
        self.clock.now += 0.01
        self.assertIsNone(self.cache.get("a"))

    def test_expired_entries_are_invisible_everywhere(self):
        self.cache.set("a", 1)
        self.cache.set("b", 2, ttl=100)
        self.clock.now += 11
        self.assertNotIn("a", self.cache)
        self.assertIn("b", self.cache)
        self.assertEqual(len(self.cache), 1)
        self.assertEqual(self.cache.keys(), ["b"])
        self.assertIsNone(self.cache.pop("a"))
        self.assertEqual(self.cache.pop("a", "d"), "d")

    def test_get_does_not_extend_the_lifetime(self):
        self.cache.set("a", 1)
        self.clock.now += 6
        self.assertEqual(self.cache.get("a"), 1)
        self.clock.now += 5
        self.assertIsNone(self.cache.get("a"))

    def test_set_restarts_the_lifetime(self):
        self.cache.set("a", 1)
        self.clock.now += 8
        self.cache.set("a", 2)
        self.clock.now += 8
        self.assertEqual(self.cache.get("a"), 2)

    def test_set_with_its_own_ttl(self):
        self.cache.set("a", 1, ttl=2)
        self.cache.set("b", 2)
        self.clock.now += 3
        self.assertEqual(self.cache.keys(), ["b"])

    def test_ttl_zero_or_less_stores_nothing_and_drops_the_old_value(self):
        self.cache.set("a", 1)
        self.cache.set("a", 2, ttl=0)
        self.assertNotIn("a", self.cache)
        self.cache.set("b", 3, ttl=-5)
        self.assertEqual(len(self.cache), 0)

    def test_ttl_zero_does_not_evict_anything(self):
        for k in "abc":
            self.cache.set(k, k)
        self.cache.set("d", "d", ttl=0)
        self.assertEqual(self.cache.keys(), ["a", "b", "c"])

    def test_popped_expired_entry_is_really_gone(self):
        self.cache.set("a", 1)
        self.clock.now += 11
        self.cache.pop("a")
        self.cache.set("a", 5)
        self.assertEqual(self.cache.get("a"), 5)


class RecencyHidden(Base):
    def test_get_refreshes_recency(self):
        for k in "abc":
            self.cache.set(k, k)
        self.cache.get("a")
        self.cache.set("d", "d")
        self.assertEqual(self.cache.keys(), ["c", "a", "d"])

    def test_missing_get_changes_nothing(self):
        for k in "abc":
            self.cache.set(k, k)
        self.cache.get("zzz")
        self.assertEqual(self.cache.keys(), ["a", "b", "c"])

    def test_in_does_not_refresh_recency(self):
        for k in "abc":
            self.cache.set(k, k)
        self.assertIn("a", self.cache)
        self.assertEqual(self.cache.keys(), ["a", "b", "c"])

    def test_overwriting_a_key_in_a_full_cache_evicts_nothing(self):
        for k in "abc":
            self.cache.set(k, k)
        self.cache.set("a", "A")
        self.assertEqual(self.cache.keys(), ["b", "c", "a"])
        self.assertEqual(len(self.cache), 3)

    def test_expired_entries_go_before_the_least_recently_used(self):
        self.cache.set("a", 1, ttl=5)
        self.cache.set("b", 2, ttl=100)
        self.cache.set("c", 3, ttl=100)
        self.cache.get("a")                      # a is now the most recently used
        self.clock.now += 6                      # a is expired; b is the least recently used live entry
        self.cache.set("d", 4)
        self.assertEqual(self.cache.keys(), ["b", "c", "d"])

    def test_all_expired_makes_room_for_everything(self):
        for k in "abc":
            self.cache.set(k, k)
        self.clock.now += 20
        for k in "xyz":
            self.cache.set(k, k)
        self.assertEqual(self.cache.keys(), ["x", "y", "z"])


class SmallHidden(Base):
    def test_capacity_must_be_positive(self):
        for bad in (0, -1):
            with self.assertRaises(ValueError):
                TTLCache(bad, 10)

    def test_pop_returns_live_value_and_removes_it(self):
        self.cache.set("a", 1)
        self.assertEqual(self.cache.pop("a"), 1)
        self.assertNotIn("a", self.cache)

    def test_guard_basic_behaviour(self):
        self.cache.set("a", 1)
        self.cache.set("b", 2)
        self.assertEqual((self.cache.get("a"), self.cache.get("b")), (1, 2))
        self.assertEqual(len(self.cache), 2)
        self.assertEqual(self.cache.get("nope", 7), 7)
        self.assertEqual(self.cache.pop("nope", 9), 9)
