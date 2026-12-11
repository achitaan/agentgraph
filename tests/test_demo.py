"""The demo's cost signals (`agentgraph.demo.demo_signals`): the demo document shows the cache countdown, the rollover
tick, the main chat and workers split and a cost check line, as a live one can. Nothing is read."""
import unittest

from agentgraph import demo
from agentgraph.snapshot_json import live_document

NOW = 1_795_000_000.0  # 160 s after a demo turn ended: 2:20 left


class DemoSignalsTests(unittest.TestCase):
    def document(self, now=NOW):
        return live_document(demo.demo_snapshot(now), "demo")

    def test_the_demo_document_carries_every_signal(self):
        doc = self.document()
        self.assertLessEqual({"cache", "rollover", "store_found", "cost_check", "spend"}, set(doc))
        self.assertIs(doc["store_found"], True)
        self.assertEqual(doc["rollover"], {"threshold": demo.DEMO_ROLLOVER, "source": "default", "covered": True})
        self.assertEqual(doc["cost_check"]["verdict"], "worse")
        self.assertLessEqual(len(doc["cost_check"]["outliers"]), 2)
        self.assertTrue(all(row["line"].startswith(row["label"] + ":") for row in doc["cost_check"]["outliers"]))
        spend = doc["spend"]
        self.assertEqual((spend["chat"], round(spend["chat"] + spend["workers"], 6)), (doc["root"]["cost"], doc["totals"]["cost"]))
        self.assertGreater(spend["workers"], 0)

    def test_the_main_chat_is_near_the_rollover_and_has_a_context_arc(self):
        root = self.document()["root"]
        self.assertEqual(root["context"], root["wear"]["context"])
        self.assertLess(root["context"], demo.DEMO_ROLLOVER)
        self.assertGreater(root["context"], 0.85 * demo.DEMO_ROLLOVER)  # near it: 138k of 150k
        self.assertLess(demo.DEMO_ROLLOVER, root["wear"]["compact_at"])  # the tick is inside the arc

    def test_the_cache_is_warm_and_counts_down_with_the_demo_clock(self):
        lefts = []
        for step in range(0, demo.DEMO_TURN_EVERY * 2, 7):
            now = NOW + step
            cache = self.document(now)["cache"]
            self.assertFalse(cache["busy"])
            self.assertGreaterEqual(cache["context"], 100_000)
            self.assertGreater(cache["cold_cost"], 0)
            left = cache["last_turn_end"] + cache["cache_seconds"] - now
            self.assertTrue(60 <= left <= 300, left)  # always warm, never in its amber last minute
            lefts.append(left)
        self.assertLess(lefts[1], lefts[0])  # counts down between two polls
        self.assertEqual(self.document(NOW + 3)["cache"]["last_turn_end"], self.document(NOW + 4)["cache"]["last_turn_end"])

    def test_demo_spend_writes_the_signals_for_the_server_too(self):
        doc = {"generated": NOW, "root": {"cost": 1.0}, "totals": {"cost": 3.0}}
        spend = demo.demo_spend(doc)
        self.assertEqual((spend["chat"], spend["workers"]), (1.0, 2.0))
        self.assertEqual(doc["cache"]["last_turn_end"], NOW - NOW % demo.DEMO_TURN_EVERY)
        self.assertEqual(doc["cost_check"]["checked"], int(NOW - NOW % 60))


if __name__ == "__main__":
    unittest.main()
