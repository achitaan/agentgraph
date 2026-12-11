"""The cost signals of the snapshot (spend.signals): cache warmth, the rollover threshold, the cost check and whether
OpenCode's database exists. Every file is a temporary one: a made-up config folder, a made-up database."""
import json
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from agentgraph import spend
from agentgraph.contract import Session
from agentgraph.server import _document_tag


def session(**extra):
    base = dict(id="ses_root", parent_id=None, agent="orchestrator", title="t", model="Opus", effort="", busy=False,
                created=1000.0, updated=2000.0, cost=1.5, context=120_000, idle_since=1990.0,
                model_spec="anthropic/claude-opus-4")
    base.update(extra)
    return Session(**base)


class RolloverSettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.folder = Path(self.tmp.name)
        self.own = self.folder / "plugins" / spend.ROLLOVER_FOLDER / "rollover.json"
        self.shared = self.folder / spend.SHARED_FILE

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, target, data):
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")

    def resolved(self, family=None):
        found = spend.rollover_settings(family, folder=self.folder)
        return found["threshold"], found["source"]

    def test_the_default_without_any_file(self):
        self.assertEqual(self.resolved(), (150_000, "default"))
        self.assertEqual(spend.rollover_settings(folder=self.folder)["cache_seconds"], 300)

    def test_the_shared_section_then_the_own_file_win_per_key(self):
        self.write(self.shared, {"rollover": {"ask_at": 90_000, "cache_seconds": 120}, "mode": {}})
        self.assertEqual(self.resolved(), (90_000, "shared"))
        self.write(self.own, {"ask_at": 110_000})
        self.assertEqual(self.resolved(), (110_000, "rollover.json"))
        self.assertEqual(spend.rollover_settings(folder=self.folder)["cache_seconds"], 120)  # the shared key still counts

    def test_chat_ask_at_is_the_threshold_only_below_hard_at(self):
        self.write(self.shared, {"rollover": {"chat_ask_at": 200_000}})
        self.assertEqual(self.resolved(), (200_000, "shared"))
        self.write(self.own, {"chat_ask_at": 700_000})  # not below hard_at (600,000): ask_at
        self.assertEqual(self.resolved(), (150_000, "default"))
        self.write(self.own, {"chat_ask_at": None})  # null in the own file: ask_at again, the shared value is overridden
        self.assertEqual(self.resolved(), (150_000, "default"))

    def test_bad_values_and_files_fall_back(self):
        self.write(self.own, {"ask_at": 5, "cache_seconds": "300", "chat_ask_at": True})
        self.assertEqual(self.resolved(), (150_000, "default"))
        self.write(self.own, {"ask_at": 700_000})  # not below hard_at: both defaults
        self.assertEqual(self.resolved(), (150_000, "default"))
        self.write(self.own, "{not json")
        self.write(self.shared, "\ufeff" + json.dumps({"rollover": {"ask_at": 80_000}}))  # a BOM is allowed
        self.assertEqual(self.resolved(), (80_000, "shared"))
        self.write(self.shared, json.dumps({"rollover": {"ask_at": 80_000}, "pad": "x" * spend.SHARED_LIMIT}))
        self.assertEqual(self.resolved(), (150_000, "default"))  # over 256 KB: ignored

    def test_a_family_override_applies_when_it_keeps_the_order(self):
        self.write(self.own, {"families": {"opus": {"ask_at": 120_000}, "sonnet": {"ask_at": 650_000}}})
        self.assertEqual(self.resolved("opus"), (120_000, "rollover.json"))
        self.assertEqual(self.resolved("sonnet"), (150_000, "default"))
        self.assertEqual(self.resolved(), (150_000, "default"))

    def test_chat_agents_resolve_like_the_threshold_and_cover_the_main_chat_by_name(self):
        def covered(agent="orchestrator"):
            return spend.chat_covered(session(agent=agent), spend.rollover_settings(folder=self.folder))
        self.assertEqual(spend.rollover_settings(folder=self.folder)["chat_agents"], [])
        self.assertFalse(covered())  # off by default: root chats are left alone
        self.write(self.shared, {"rollover": {"chat_agents": ["Orchestrator"]}})
        self.assertTrue(covered())  # the shared section, matched case-insensitively as the plugin does
        self.assertFalse(covered("build"))
        self.write(self.own, {"chat_agents": ["build"]})  # the own file wins over the shared section
        self.assertEqual((covered(), covered("build")), (False, True))
        self.write(self.own, {"chat_agents": "build"})  # not a list of names: ignored, the shared list counts
        self.assertEqual((covered(), covered("build")), (True, False))
        self.write(self.own, {"chat_agents": ["orchestrator"], "enabled": False})  # the plugin is off: nothing is covered
        self.assertFalse(covered())
        self.write(self.own, {"chat_agents": ["orchestrator"], "families": {"opus": {"chat_agents": []}}})
        self.assertTrue(spend.chat_covered(session(), spend.rollover_settings("opus", folder=self.folder)))  # never per family
        self.assertFalse(spend.chat_covered(None, spend.rollover_settings(folder=self.folder)))

    def test_the_config_folder_follows_the_environment(self):
        self.write(self.shared, {"rollover": {"ask_at": 95_000}})
        with patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": str(self.folder)}):
            self.assertEqual(spend.config_folder(), self.folder)
            self.assertEqual(spend.rollover_settings()["threshold"], 95_000)
        with patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": "relative/dir"}):
            self.assertEqual(spend.config_folder(), Path.home() / ".config" / "opencode")


class CacheSignalTests(unittest.TestCase):
    settings = {"cache_seconds": 300}

    def test_an_idle_chat_sends_its_last_turn_end_and_the_cold_cost(self):
        found = spend.cache_signal(session(), self.settings)
        self.assertEqual(found, {"busy": False, "last_turn_end": 1990.0, "cache_seconds": 300, "context": 120_000,
                                 "cold_cost": 0.48})

    def test_busy_has_no_last_turn_end_and_the_update_time_is_the_fallback(self):
        self.assertIsNone(spend.cache_signal(session(busy=True, idle_since=None), self.settings)["last_turn_end"])
        self.assertEqual(spend.cache_signal(session(idle_since=None), self.settings)["last_turn_end"], 2000.0)

    def test_an_unknown_price_or_context_leaves_the_cost_out(self):
        self.assertIsNone(spend.cache_signal(session(model_spec="x/some-model", model="Some"), self.settings)["cold_cost"])
        found = spend.cache_signal(session(context=None, wear={"context": 50_000}, model_spec="a/claude-sonnet-4"), self.settings)
        self.assertEqual((found["context"], found["cold_cost"]), (50_000, 0.1))
        self.assertIsNone(spend.cache_signal(None, self.settings))


class CostCheckCacheTests(unittest.TestCase):
    RESULT = {"overall": "worse", "worse": ["rollovers"], "checks": [
        {"id": "a", "label": "per turn", "verdict": "same", "line": "per turn: same (x)"},
        {"id": "b", "label": "cold share", "verdict": "better", "line": "cold share: better (y)"},
        {"id": "c", "label": "rollovers", "verdict": "worse", "line": "rollovers: worse (z)"},
        {"id": "d", "label": "long chats", "verdict": "better", "line": "long chats: better (w)"}]}

    def setUp(self):
        self.key = f"/made/up/{self.id()}.db"
        self.calls = []

    def runner(self, db_path, now):
        self.calls.append(now)
        return self.RESULT

    def test_computed_at_most_once_a_minute(self):
        clock = lambda: 5000.0  # noqa: E731
        first = spend.cost_check(self.key, now=1000.0, runner=self.runner, background=False, clock=clock)
        self.assertEqual(first, {"verdict": "worse", "worse": 1, "checked": 5000, "outliers": [
            {"label": "rollovers", "verdict": "worse", "line": "rollovers: worse (z)"},
            {"label": "cold share", "verdict": "better", "line": "cold share: better (y)"}]})
        for moment in (1001.0, 1030.0, 1059.9):
            self.assertEqual(spend.cost_check(self.key, now=moment, runner=self.runner, background=False, clock=clock), first)
        self.assertEqual(self.calls, [1000.0])
        spend.cost_check(self.key, now=1060.0, runner=self.runner, background=False, clock=clock)
        self.assertEqual(self.calls, [1000.0, 1060.0])

    def test_a_failure_leaves_it_out_and_is_tried_again_a_minute_later(self):
        def broken(db_path, now):
            self.calls.append(now)
            raise RuntimeError("no such table")
        self.assertIsNone(spend.cost_check(self.key, now=1000.0, runner=broken, background=False))
        self.assertIsNone(spend.cost_check(self.key, now=1010.0, runner=broken, background=False))
        self.assertEqual(spend.cost_check(self.key, now=1061.0, runner=self.runner, background=False)["verdict"], "worse")
        self.assertEqual(self.calls, [1000.0, 1061.0])

    def test_the_first_runs_at_once_then_a_poll_never_waits_and_never_starts_a_second_run(self):
        gate, started = threading.Event(), []

        def slow(db_path, now):
            started.append(now)
            if len(started) > 1:
                gate.wait(5)
            return self.RESULT
        first = spend.cost_check(self.key, now=1000.0, runner=slow, clock=lambda: 7000.0)
        self.assertEqual(first["verdict"], "worse")  # the first is there at once: the document does not change by itself
        self.assertEqual(spend.cost_check(self.key, now=1060.0, runner=slow), first)  # due: started in the background
        self.assertEqual(spend.cost_check(self.key, now=1200.0, runner=slow), first)  # still running: not started again
        gate.set()
        deadline = time.time() + 5
        while spend._checks[self.key]["running"] and time.time() < deadline:
            time.sleep(0.01)
        self.assertEqual(started, [1000.0, 1060.0])
        self.assertIs(spend.cost_check(self.key, now=1061.0, runner=slow), first)  # the same result keeps its checked time

    def test_a_different_result_has_its_own_checked_time(self):
        spend.cost_check(self.key, now=1000.0, runner=self.runner, background=False, clock=lambda: 7000.0)
        better = {**self.RESULT, "overall": "better", "worse": []}
        found = spend.cost_check(self.key, now=1060.0, runner=lambda db, now: better, background=False, clock=lambda: 7060.0)
        self.assertEqual((found["verdict"], found["checked"]), ("better", 7060))


class AnnotateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "opencode.db"
        with sqlite3.connect(self.db) as conn:
            conn.execute("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INT, data TEXT)")
        conn.close()
        self.config = Path(self.tmp.name) / "config"
        (self.config / "plugins" / spend.ROLLOVER_FOLDER).mkdir(parents=True)
        (self.config / "plugins" / spend.ROLLOVER_FOLDER / "rollover.json").write_text('{"chat_ask_at": 140000}')
        self.env = patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": str(self.config)})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        spend._checks.pop(str(self.db), None)
        self.tmp.cleanup()

    def wait(self):
        deadline = time.time() + 5
        while spend._checks.get(str(self.db), {}).get("running") and time.time() < deadline:
            time.sleep(0.01)

    def test_the_fields_from_fixture_data(self):
        with patch.object(spend, "_run_check", lambda db, now: CostCheckCacheTests.RESULT):
            document = spend.annotate({}, project=self.tmp.name, db_path=self.db, root=session(), sessions=[session(id="w", cost=2.0)],
                                      now=3000.0)
            self.wait()
            document = spend.annotate({}, project=self.tmp.name, db_path=self.db, root=session(), sessions=[session(id="w", cost=2.0)],
                                      now=3001.0)
        self.assertEqual(document["cache"]["last_turn_end"], 1990.0)
        self.assertEqual(document["rollover"], {"threshold": 140_000, "source": "rollover.json", "covered": False})
        self.assertIs(document["store_found"], True)
        self.assertEqual(document["cost_check"]["verdict"], "worse")
        self.assertEqual(set(document["spend"]), {"limit", "warn", "rate", "chat", "workers"})  # spend keeps its keys

    def test_covered_only_when_the_main_chat_agent_is_listed(self):
        (self.config / "plugins" / spend.ROLLOVER_FOLDER / "rollover.json").write_text('{"chat_ask_at": 140000, "chat_agents": ["orchestrator"]}')
        listed = spend.annotate({}, db_path=Path(self.tmp.name) / "missing.db", root=session(), sessions=[])
        other = spend.annotate({}, db_path=Path(self.tmp.name) / "missing.db", root=session(agent="build"), sessions=[])
        self.assertEqual((listed["rollover"]["covered"], other["rollover"]["covered"]), (True, False))

    def test_no_store_and_a_failing_check_leave_the_line_out(self):
        document = spend.annotate({}, db_path=Path(self.tmp.name) / "missing.db", root=None, sessions=[])
        self.assertIs(document["store_found"], False)
        self.assertIsNone(document["cache"])
        self.assertNotIn("cost_check", document)
        spend.annotate({}, db_path=self.db, root=session(), sessions=[])  # the made-up database has no session_v2: the check fails
        self.wait()
        self.assertNotIn("cost_check", spend.annotate({}, db_path=self.db, root=session(), sessions=[]))

    def test_the_tag_stays_the_same_a_few_seconds_later(self):
        with patch.object(spend, "_run_check", lambda db, now: CostCheckCacheTests.RESULT):
            spend.annotate({"version": 1}, db_path=self.db, root=session(), sessions=[], now=time.time())
            self.wait()
            first = spend.annotate({"version": 1}, db_path=self.db, root=session(), sessions=[], now=time.time())
            second = spend.annotate({"version": 1}, db_path=self.db, root=session(), sessions=[], now=time.time() + 4)
        self.assertIn("cost_check", first)
        self.assertEqual(_document_tag(first), _document_tag(second))


if __name__ == "__main__":
    unittest.main()
