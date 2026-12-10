"""agentgraph.harvest: settled OpenCode sessions -> privacy-safe counters, the heartbeat, and the session signals.

Every database here is a small fixture built in a temporary folder; nothing reads the real OpenCode database."""
import io
import json
import os
import re
import sqlite3
import tempfile
import time
import unittest
import unittest.mock
from contextlib import redirect_stdout
from pathlib import Path

from agentgraph import harvest

NOW = 1_800_000_000.0  # fixed clock (seconds)
DAY = 86400
SECRET_TITLE = "Secret title about payroll"
SECRET_DIR = "/srv/example-user/secret-project"
SECRET_TEXT = "the secret message text"

SCHEMA = """
CREATE TABLE session_v2 (
  id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT NOT NULL, title TEXT,
  summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER,
  cost REAL DEFAULT 0 NOT NULL, tokens_input INTEGER DEFAULT 0 NOT NULL, tokens_output INTEGER DEFAULT 0 NOT NULL,
  tokens_reasoning INTEGER DEFAULT 0 NOT NULL, tokens_cache_read INTEGER DEFAULT 0 NOT NULL,
  tokens_cache_write INTEGER DEFAULT 0 NOT NULL, agent TEXT, model TEXT,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER, idle_outcome TEXT
);
CREATE TABLE session_message (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL
);
CREATE TABLE session_part (
  message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
  call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
  PRIMARY KEY (message_id, ordinal)
);
"""


def model_json(model="anthropic/claude-x"):
    provider, name = model.split("/", 1)
    return json.dumps({"id": name, "providerID": provider, "variant": "high"})


class Fixture:
    """A fixture OpenCode database."""

    def __init__(self, path: Path, schema: str = SCHEMA):
        self.path = path
        self.conn = sqlite3.connect(path)
        self.conn.executescript(schema)
        self.seq = {}

    def session(self, sid, *, agent="orchestrator", model="anthropic/claude-x", parent=None, updated=NOW - 3600,
                created=None, outcome="succeeded", title=SECRET_TITLE, directory=SECRET_DIR, archived=None,
                cost=0.5, tokens=(100, 50, 10, 800, 100), files=0, adds=0, dels=0, ms=True):
        scale = 1000 if ms else 1
        created = updated - 600 if created is None else created
        self.conn.execute(
            "INSERT OR REPLACE INTO session_v2 (id, project_id, parent_id, directory, title, summary_additions, "
            "summary_deletions, summary_files, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read,"
            " tokens_cache_write, agent, model, time_created, time_updated, time_archived, idle_outcome) "
            "VALUES (?, 'p', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (sid, parent, directory, title, adds, dels, files, cost, *tokens, agent,
             model_json(model) if model else None, int(created * scale), int(updated * scale),
             None if archived is None else int(archived * scale), outcome))
        self.conn.commit()
        return sid

    def message(self, sid, kind="assistant", data=None, raw=None):
        seq = self.seq.get(sid, 0)
        self.seq[sid] = seq + 1
        mid = f"{sid}-m{seq}"
        body = raw if raw is not None else json.dumps(data if data is not None else {"content": []})
        self.conn.execute("INSERT INTO session_message VALUES (?, ?, ?, ?, 0, 0, ?)", (mid, sid, kind, seq, body))
        self.conn.commit()
        return mid

    def part_tool(self, sid, mid, ordinal, name, status="completed"):
        data = {"type": "tool", "id": f"c{ordinal}", "name": name,
                "state": {"status": status, "input": {"command": SECRET_TEXT}, "content": [{"text": SECRET_TEXT}]}}
        self.conn.execute("INSERT INTO session_part VALUES (?, ?, ?, 'tool', NULL, 0, 0, ?)",
                          (mid, sid, ordinal, json.dumps(data)))
        self.conn.commit()

    def close(self):
        self.conn.close()


def legacy_tool(name, status="completed"):
    return {"type": "tool", "id": "x", "name": name, "state": {"status": status, "input": {"q": SECRET_TEXT}}}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(self._cleanup)
        self.db = Fixture(self.tmp / "opencode.db")
        self.home = self.tmp / "home"
        self.config = self.tmp / "missing-config.json"
        claude_patch = unittest.mock.patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(self.tmp / "no-claude")})
        claude_patch.start()
        self.addCleanup(claude_patch.stop)

    def _cleanup(self):
        self.db.close()
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_harvest(self, home=None, now=NOW, **kw):
        kw.setdefault("config_path", self.config)
        kw.setdefault("root", self.tmp / "root")
        return harvest.harvest(self.home if home is None else home, db_path=self.db.path, now=now, **kw)

    def rows(self, home=None):
        return {row["session_id"]: row for row in harvest.load_sessions(self.home if home is None else home)}

    def beat(self, home=None):
        return json.loads(((self.home if home is None else home) / harvest.HEARTBEAT_FILE).read_text())


class ExtractionTests(Base):
    def test_record_fields_counts_and_flags(self):
        db = self.db
        db.session("root", agent="orchestrator", tokens=(100, 50, 10, 700, 200), cost=1.25, files=1, adds=3, dels=2)
        db.message("root", "user", {"content": [{"type": "text", "text": SECRET_TEXT}]})
        db.message("root", "user", {"content": []})
        m1 = db.message("root", "assistant", {"tokens": {"input": 10, "cache": {"read": 900, "write": 90}},
                                              "content": [{"type": "text", "text": SECRET_TEXT}]})
        db.part_tool("root", m1, 0, "shell", "error")
        db.part_tool("root", m1, 1, "glob", "error")
        m2 = db.message("root", "assistant", {"tokens": {"input": 5, "cache": {"read": 100}},
                                              "content": [legacy_tool("read", "error"), legacy_tool("shell", "error")]})
        db.part_tool("root", m2, 5, "shell", "completed")  # after the legacy items of the same message
        db.message("root", "assistant", {"error": {"name": "APIError", "data": {"message": SECRET_TEXT}},
                                         "content": [legacy_tool("subagent")]})
        db.message("root", "compaction", {"summary": SECRET_TEXT})
        db.message("root", "compaction", {"summary": SECRET_TEXT})
        db.session("impl", agent="impl-claude", parent="root", outcome="succeeded")
        result = self.run_harvest()
        self.assertTrue(result["db_ok"])
        row = self.rows()["root"]
        self.assertEqual(set(row), {
            "session_id", "parent_id", "host", "is_root", "project_hash", "agent", "model", "preset", "created", "updated",
            "idle_outcome", "turns", "user_turns", "cost", "tokens", "cache_share", "peak_context", "compactions",
            "assistant_errors", "tool_calls", "tool_errors", "tool_error_streak", "tool_error_by_tool",
            "summary_files", "summary_lines", "has_subagent", "has_verifier", "is_qa_only", "in_graph", "over_solo",
            "unverified_impl"})
        self.assertEqual(row["parent_id"], None)
        self.assertEqual(row["host"], "opencode")
        self.assertTrue(row["is_root"])
        self.assertEqual(len(row["project_hash"]), 12)
        self.assertEqual(row["agent"], "orchestrator")
        self.assertEqual(row["model"], "anthropic/claude-x")
        self.assertEqual(row["preset"], "unknown")
        self.assertEqual(row["idle_outcome"], "succeeded")
        self.assertEqual((row["turns"], row["user_turns"]), (3, 2))
        self.assertEqual(row["cost"], 1.25)
        self.assertEqual(row["tokens"], {"input": 100, "output": 50, "reasoning": 10, "cache_read": 700,
                                         "cache_write": 200})
        self.assertEqual(row["cache_share"], round(700 / 1000, 4))
        self.assertEqual(row["peak_context"], 1000)
        self.assertEqual(row["compactions"], 2)
        self.assertEqual(row["assistant_errors"], 1)
        self.assertEqual(row["tool_calls"], 6)
        self.assertEqual(row["tool_errors"], 4)
        # parts 0,1 of m1 then legacy items 0,1 of m2: four errors in a row; the completed part 5 ends the streak
        self.assertEqual(row["tool_error_streak"], 4)
        self.assertEqual(row["tool_error_by_tool"], {"glob": 1, "read": 1, "shell": 2})
        self.assertEqual((row["summary_files"], row["summary_lines"]), (1, 5))
        self.assertTrue(row["has_subagent"])
        self.assertFalse(row["has_verifier"])
        self.assertFalse(row["is_qa_only"])
        self.assertFalse(row["over_solo"])
        self.assertTrue(row["unverified_impl"])
        self.assertEqual(self.rows()["impl"]["parent_id"], "root")
        self.assertFalse(self.rows()["impl"]["is_root"])

    def test_verifier_in_tree_clears_unverified_impl(self):
        self.db.session("root")
        self.db.session("vp", agent="vp", parent="root")
        self.db.session("impl", agent="impl-openai", parent="vp")
        self.db.session("ver", agent="verifier", parent="root")
        self.run_harvest()
        rows = self.rows()
        self.assertFalse(rows["vp"]["unverified_impl"])
        self.assertTrue(rows["root"]["has_verifier"])
        self.assertFalse(rows["vp"]["has_verifier"])

    def test_over_solo_and_qa_only(self):
        self.db.session("solo", agent="build", files=3)
        m = self.db.message("solo", "assistant")
        self.db.part_tool("solo", m, 0, "edit")
        self.db.session("lines", agent="orchestrator", files=1, adds=100, dels=51)
        self.db.session("small", agent="orchestrator", files=2, adds=100, dels=50)
        self.db.session("qa", agent="orchestrator")
        self.db.session("child", agent="build", files=9, parent="qa")
        self.run_harvest()
        rows = self.rows()
        self.assertTrue(rows["solo"]["over_solo"])
        self.assertTrue(rows["lines"]["over_solo"])
        self.assertFalse(rows["small"]["over_solo"])
        self.assertFalse(rows["child"]["over_solo"])  # not a root
        self.assertTrue(rows["qa"]["is_qa_only"])
        self.assertTrue(rows["qa"]["has_subagent"])  # has a child session
        self.assertFalse(rows["solo"]["is_qa_only"])

    def test_odd_names_models_and_outcomes_are_normalised(self):
        self.db.session("a", agent="Not A Name!", model=None, outcome="weird", directory="", tokens=(0, 0, 0, 0, 0))
        self.db.conn.execute("UPDATE session_v2 SET model = 'plain-model-id' WHERE id = 'a'")
        self.db.session("b", agent=None, outcome="failed")
        self.db.conn.execute("UPDATE session_v2 SET model = ? WHERE id = 'b'", ("bad model with spaces " * 10,))
        self.db.conn.commit()
        self.run_harvest()
        rows = self.rows()
        self.assertEqual(rows["a"]["agent"], "unknown")
        self.assertEqual(rows["a"]["model"], "plain-model-id")
        self.assertEqual(rows["a"]["idle_outcome"], "unknown")
        self.assertEqual(rows["a"]["project_hash"], "")
        self.assertIsNone(rows["a"]["cache_share"])
        self.assertEqual(rows["b"]["agent"], "unknown")
        self.assertEqual(rows["b"]["model"], "")
        self.assertEqual(rows["b"]["idle_outcome"], "failed")

    def test_seconds_timestamps_are_read_as_seconds(self):
        self.db.session("s", updated=NOW - 7200, ms=False)
        self.run_harvest()
        self.assertEqual(self.rows()["s"]["updated"], NOW - 7200)

    def test_no_text_title_or_path_is_stored(self):
        self.db.session("root", title=SECRET_TITLE, directory=SECRET_DIR)
        m = self.db.message("root", "assistant", {"content": [{"type": "text", "text": SECRET_TEXT},
                                                              legacy_tool("shell", "error")],
                                                  "error": {"message": SECRET_TEXT}})
        self.db.part_tool("root", m, 3, "shell", "error")
        self.db.message("root", "user", {"content": [{"type": "text", "text": SECRET_TEXT}]})
        self.run_harvest()
        for name in (harvest.SESSIONS_FILE, harvest.HEARTBEAT_FILE):
            text = (self.home / name).read_text()
            for secret in (SECRET_TITLE, SECRET_DIR, SECRET_TEXT, "secret", "payroll", "example-user", "/srv"):
                self.assertNotIn(secret, text, name)


class FilterTests(Base):
    def test_bench_archived_and_active_sessions_are_left_out(self):
        self.db.session("bench", title="agentgraph-bench: run 1")
        self.db.session("archived", archived=NOW - 100)
        self.db.session("active", outcome=None, updated=NOW - 60)
        self.db.session("empty-outcome", outcome="", updated=NOW - 60)
        self.db.session("recent-done", outcome="succeeded", updated=NOW - 60)
        self.db.session("quiet", outcome=None, updated=NOW - harvest.IDLE_SETTLE_SECONDS - 5)
        self.run_harvest()
        self.assertEqual(set(self.rows()), {"recent-done", "quiet"})
        self.assertEqual(self.rows()["quiet"]["idle_outcome"], "unknown")

    def test_backfill_window(self):
        self.db.session("old", updated=NOW - 20 * DAY)
        self.db.session("recent", updated=NOW - 10 * DAY)
        self.run_harvest()
        self.assertEqual(set(self.rows()), {"recent"})
        other = self.tmp / "other"
        self.run_harvest(home=other, backfill_days=30)
        self.assertEqual(set(self.rows(other)), {"old", "recent"})

    def test_incremental_watermark(self):
        self.db.session("first", updated=NOW - 2 * DAY)
        self.db.session("newest", updated=NOW - 3600)
        result = self.run_harvest()
        self.assertEqual((result["scanned"], result["added"]), (2, 2))
        # a session the first run never saw, older than the watermark, is not read again
        self.db.session("late-old", updated=NOW - 3 * DAY)
        self.db.session("new", updated=NOW + 1800)  # settled later
        result = self.run_harvest(now=NOW + 3600 + 600)
        self.assertEqual(set(self.rows()), {"first", "newest", "new"})
        self.assertEqual(result["added"], 1)
        self.assertEqual(result["scanned"], 2)  # newest (unchanged, skipped) and new
        self.assertEqual(self.beat()["total_sessions"], 3)

    def test_session_open_at_last_run_is_picked_up_when_it_settles_by_age(self):
        self.db.session("done", updated=NOW - 100)
        self.db.session("open", outcome=None, updated=NOW - 200)
        self.run_harvest()
        self.assertEqual(set(self.rows()), {"done"})
        self.run_harvest(now=NOW + 600)
        self.assertEqual(set(self.rows()), {"done", "open"})

    def test_resumed_session_replaces_its_row(self):
        self.db.session("s", updated=NOW - 7200)
        self.db.message("s", "assistant")
        self.run_harvest()
        self.assertEqual(self.rows()["s"]["turns"], 1)
        self.db.session("s", updated=NOW - 600)
        self.db.message("s", "assistant")
        result = self.run_harvest()
        self.assertEqual((result["added"], result["updated"]), (0, 1))
        lines = (self.home / harvest.SESSIONS_FILE).read_text().splitlines()
        self.assertEqual([json.loads(line)["session_id"] for line in lines], ["s"])
        self.assertEqual(self.rows()["s"]["turns"], 2)
        again = self.run_harvest()
        self.assertEqual((again["added"], again["updated"]), (0, 0))

    def test_future_timestamps_are_clamped(self):
        self.db.session("future", updated=NOW + 30 * DAY, created=NOW + 30 * DAY)
        self.db.session("normal", updated=NOW - 3600)
        self.run_harvest()
        row = self.rows()["future"]
        self.assertEqual((row["updated"], row["created"]), (NOW, NOW))
        # the watermark stays at the real clock: a later normal session is still harvested
        self.db.session("later", updated=NOW + 600)
        self.run_harvest(now=NOW + 1200)
        self.assertIn("later", self.rows())
        self.assertTrue(all(r["updated"] <= NOW + 1200 for r in self.rows().values()))


class RoutingTests(Base):
    def setUp(self):
        super().setUp()
        self.root = self.tmp / "root"
        for name in ("memory", "memory-fast", "memory-normal"):
            (self.root / name).mkdir(parents=True)
        self.config.write_text(json.dumps({"preset": "normal", "presets": {
            "fast": {"orchestrator": {"model": "openai/fast-model"}, "explorer": {"model": "openai/small"}},
            "normal": {"orchestrator": {"model": "anthropic/big"}, "explorer": {"model": "openai/small"}},
            "ultra-fast": {"orchestrator": {"model": "google/quick"}},
        }}))

    def test_sessions_go_to_their_preset_home(self):
        self.db.session("f", model="openai/fast-model")
        self.db.session("n", model="anthropic/big")
        self.db.session("both", agent="explorer", model="openai/small")  # in two presets: the active one wins
        self.db.session("u", model="google/quick")  # memory-o2 does not exist: the active home
        self.db.session("x", model="other/model")
        harvest.harvest(None, db_path=self.db.path, now=NOW, root=self.root, config_path=self.config)
        fast, normal = self.rows(self.root / "memory-fast"), self.rows(self.root / "memory-normal")
        self.assertEqual(set(fast), {"f"})
        self.assertEqual(set(normal), {"n", "both", "u", "x"})
        self.assertEqual(fast["f"]["preset"], "fast")
        self.assertEqual(normal["both"]["preset"], "normal")
        self.assertEqual(normal["u"]["preset"], "ultra-fast")
        self.assertEqual(normal["x"]["preset"], "unknown")
        self.assertFalse((self.root / "memory-o2").exists())
        for name in ("memory-fast", "memory-normal"):
            self.assertTrue(self.beat(self.root / name)["db_ok"])
        self.assertFalse((self.root / "memory" / harvest.SESSIONS_FILE).exists())

    def test_home_override_takes_every_session(self):
        self.db.session("f", model="openai/fast-model")
        self.db.session("n", model="anthropic/big")
        harvest.harvest(self.home, db_path=self.db.path, now=NOW, root=self.root, config_path=self.config)
        self.assertEqual(set(self.rows()), {"f", "n"})
        self.assertEqual(self.rows()["f"]["preset"], "fast")
        self.assertFalse((self.root / "memory-fast" / harvest.SESSIONS_FILE).exists())

    def test_missing_preset_home_falls_back_to_memory(self):
        self.config.write_text(json.dumps({"preset": "nothing-here", "presets": {}}))
        self.db.session("s")
        harvest.harvest(None, db_path=self.db.path, now=NOW, root=self.root, config_path=self.config)
        self.assertEqual(set(self.rows(self.root / "memory")), {"s"})


class GraphTagTests(Base):
    def test_in_graph_from_runs_and_given_ids(self):
        self.db.session("a")
        self.db.session("b")
        self.db.session("c")
        self.home.mkdir()
        (self.home / "runs.jsonl").write_text(
            json.dumps({"task": "t", "nodes": [{"id": "n1", "session": "a"}]}) + "\nnot json\n")
        self.run_harvest(graph_session_ids=["b"])
        rows = self.rows()
        self.assertEqual({sid: row["in_graph"] for sid, row in rows.items()}, {"a": True, "b": True, "c": False})
        # a run recorded later tags an already harvested session
        with (self.home / "runs.jsonl").open("a") as stream:
            stream.write(json.dumps({"sessions": ["c"]}) + "\n")
        self.run_harvest()
        self.assertTrue(self.rows()["c"]["in_graph"])
        self.assertFalse(self.rows()["b"]["in_graph"])
        self.assertEqual(harvest.session_signals(self.home, NOW)["in_graph_14d"], 2)


class ResilienceTests(Base):
    def test_missing_database_never_raises(self):
        self.db.close()
        os.unlink(self.db.path)
        result = self.run_harvest()
        self.assertFalse(result["db_ok"])
        beat = self.beat()
        self.assertFalse(beat["db_ok"])
        self.assertTrue(beat["last_error"])
        self.assertIsNone(beat["last_harvest"])

    def test_corrupt_database_then_recovery_clears_the_error(self):
        self.db.session("s")
        self.run_harvest(plugin_tick=True)
        first = self.beat()
        good = self.db.path.read_bytes()
        self.db.close()
        self.db.path.write_bytes(b"this is not a database at all" * 100)
        result = self.run_harvest(now=NOW + 60)
        self.assertFalse(result["db_ok"])
        beat = self.beat()
        self.assertEqual((beat["db_ok"], beat["last_harvest"], beat["last_plugin_tick"]),
                         (False, first["last_harvest"], first["last_plugin_tick"]))
        self.assertLessEqual(len(beat["last_error"]), 200)
        self.assertEqual(beat["total_sessions"], 1)
        report = harvest.session_signals(self.home, NOW + 60)
        self.assertFalse(report["heartbeat"]["alive"])
        self.assertFalse(report["heartbeat"]["db_ok"])
        self.assertIn("session harvest: not running", "\n".join(harvest.signal_lines(report)))
        self.db.path.write_bytes(good)
        self.assertTrue(self.run_harvest(now=NOW + 120)["db_ok"])
        beat = self.beat()
        self.assertEqual((beat["db_ok"], beat["last_error"], beat["last_harvest"]), (True, None, NOW + 120))
        self.assertTrue(harvest.session_signals(self.home, NOW + 120)["heartbeat"]["alive"])

    def test_corrupt_row_is_skipped_and_counted(self):
        self.db.session("good")
        self.db.message("good", "assistant")
        self.db.session("bad")
        self.db.message("bad", "assistant", raw="{not json")
        self.db.session("bad-time")
        self.db.conn.execute("UPDATE session_v2 SET time_updated = 'garbage' WHERE id = 'bad-time'")
        self.db.conn.commit()
        result = self.run_harvest()
        self.assertTrue(result["db_ok"])
        self.assertEqual(set(self.rows()), {"good"})
        self.assertEqual(result["skipped_errors"], 1)
        self.assertEqual(self.beat()["skipped_errors"], 1)

    def test_corrupt_sessions_file_and_heartbeat(self):
        self.home.mkdir()
        good = {"session_id": "kept", "updated": NOW - 5000, "agent": "orchestrator"}
        (self.home / harvest.SESSIONS_FILE).write_text(
            "{broken\n" + json.dumps(good) + "\n[1, 2]\n" + json.dumps({"session_id": 5, "updated": 1}) + "\n\x00\n")
        (self.home / harvest.HEARTBEAT_FILE).write_text("{not json")
        report = harvest.session_signals(self.home, NOW)
        self.assertEqual(report["total_14d"], 1)
        self.assertFalse(report["heartbeat"]["alive"])
        self.db.session("s")
        result = self.run_harvest(plugin_tick=True)
        self.assertTrue(result["db_ok"])
        self.assertEqual(set(self.rows()), {"kept", "s"})
        self.assertEqual(self.beat()["last_plugin_tick"], NOW)
        for line in (self.home / harvest.SESSIONS_FILE).read_text().splitlines():
            json.loads(line)

    def test_missing_optional_tables(self):
        db = Fixture(self.tmp / "old.db", SCHEMA.split("CREATE TABLE session_message")[0])
        db.session("s")
        db.close()
        result = harvest.harvest(self.home, db_path=self.tmp / "old.db", now=NOW, config_path=self.config,
                                 root=self.tmp / "root")
        self.assertTrue(result["db_ok"])
        row = self.rows()["s"]
        self.assertEqual((row["turns"], row["tool_calls"], row["compactions"]), (0, 0, 0))

    def test_missing_optional_columns(self):
        conn = sqlite3.connect(self.tmp / "thin.db")
        conn.execute("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_updated INTEGER)")
        conn.execute("INSERT INTO session_v2 VALUES ('s', ?)", (int((NOW - 3600) * 1000),))
        conn.commit()
        conn.close()
        result = harvest.harvest(self.home, db_path=self.tmp / "thin.db", now=NOW, config_path=self.config,
                                 root=self.tmp / "root")
        self.assertTrue(result["db_ok"])
        row = self.rows()["s"]
        self.assertEqual((row["agent"], row["model"], row["cost"], row["idle_outcome"]), ("unknown", "", 0.0, "unknown"))

    def test_database_without_sessions_table(self):
        conn = sqlite3.connect(self.tmp / "foreign.db")
        conn.execute("CREATE TABLE other (x)")
        conn.close()
        result = harvest.harvest(self.home, db_path=self.tmp / "foreign.db", now=NOW, config_path=self.config,
                                 root=self.tmp / "root")
        self.assertFalse(result["db_ok"])
        self.assertIn("session_v2", self.beat()["last_error"])

    @unittest.skipIf(os.name == "nt", "symlinks need privileges on Windows")
    def test_symlinked_sessions_file_is_refused(self):
        self.home.mkdir()
        target = self.tmp / "elsewhere.txt"
        target.write_text("keep me\n")
        os.symlink(target, self.home / harvest.SESSIONS_FILE)
        self.db.session("s")
        result = self.run_harvest()
        self.assertIn("error", result["homes"][self.home.name])
        self.assertEqual(target.read_text(), "keep me\n")
        self.assertTrue((self.home / harvest.SESSIONS_FILE).is_symlink())

    def test_result_names_homes_by_folder_name_never_by_path(self):
        self.db.session("s")
        result = self.run_harvest()
        self.assertEqual(list(result["homes"]), [self.home.name])
        self.assertNotIn(str(self.tmp), json.dumps(result))
        # two homes with one folder name are told apart by their parent's name
        names = harvest._home_names([self.tmp / "a" / "memory", self.tmp / "b" / "memory", self.tmp / "c" / "other"])
        self.assertEqual(sorted(names.values()), ["a/memory", "b/memory", "other"])

    def test_an_oversized_sessions_file_is_never_rewritten(self):
        self.db.session("s")
        self.run_harvest()
        before = (self.home / harvest.SESSIONS_FILE).read_bytes()
        self.db.session("t", updated=NOW - 1800)
        original = harvest.READ_LIMIT
        harvest.READ_LIMIT = len(before) - 1
        try:
            result = self.run_harvest()
        finally:
            harvest.READ_LIMIT = original
        self.assertIn("larger than", result["homes"][self.home.name]["error"])
        self.assertEqual((self.home / harvest.SESSIONS_FILE).read_bytes(), before)
        self.assertEqual((result["added"], result["updated"]), (0, 0))  # nothing was written
        self.assertEqual(result["homes"][self.home.name]["added"], 0)
        status = harvest.status_report(self.home, NOW)
        self.assertIn("larger than", status["heartbeat"]["last_error"])
        self.assertFalse(status["heartbeat"]["alive"])
        self.assertIn("larger than", harvest.format_status(status))
        self.assertIsNotNone(status["heartbeat"]["last_harvest"])  # the earlier harvest time is kept

    def test_errors_never_carry_an_absolute_path(self):
        self.db.session("s")
        self.home.write_text("a file, not a folder\n")  # the home cannot be made
        result = self.run_harvest()
        self.assertIn("error", result["homes"][self.home.name])
        self.assertIn(self.home.name, json.dumps(result))
        self.assertNotIn(str(self.tmp), json.dumps(result))
        for argv in (["--json"], []):
            out = io.StringIO()
            with redirect_stdout(out):
                harvest.main(["--home", str(self.home), "--db", str(self.db.path), *argv])
            self.assertNotIn(str(self.tmp), out.getvalue())
            self.assertNotIn("/private/", out.getvalue())
        # a database that cannot be opened reports no path either
        gone = self.tmp / "nowhere" / "opencode.db"
        result = harvest.harvest(self.tmp / "home2", db_path=gone, now=NOW, config_path=self.config, root=self.tmp / "root")
        self.assertFalse(result["db_ok"])
        self.assertNotIn(str(self.tmp), json.dumps(result))
        beat = json.loads((self.tmp / "home2" / harvest.HEARTBEAT_FILE).read_text())
        self.assertNotIn(str(self.tmp), json.dumps(beat))
        permission = PermissionError(13, "Permission denied", str(self.home / "sessions.jsonl"))
        self.assertEqual(harvest._safe_error(permission, self.home), "Permission denied: sessions.jsonl")


def row(sid, agent="orchestrator", updated=NOW - 3600, **fields):
    base = {"session_id": sid, "parent_id": None, "is_root": True, "project_hash": "", "agent": agent, "model": "",
            "preset": "unknown", "created": updated - 60, "updated": updated, "idle_outcome": "succeeded",
            "turns": 10, "user_turns": 1, "cost": 0.5, "tokens": {"input": 100, "output": 10, "reasoning": 0,
                                                                  "cache_read": 900, "cache_write": 0},
            "cache_share": 0.9, "peak_context": 1000, "compactions": 0, "assistant_errors": 0, "tool_calls": 5,
            "tool_errors": 0, "tool_error_streak": 0, "tool_error_by_tool": {}, "summary_files": 0,
            "summary_lines": 0, "has_subagent": True, "has_verifier": False, "is_qa_only": False, "in_graph": False,
            "over_solo": False, "unverified_impl": False}
    base.update(fields)
    return base


class SignalTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        self.home = self.tmp / "home"
        self.home.mkdir()

    def write(self, rows, beat=None):
        (self.home / harvest.SESSIONS_FILE).write_text("".join(json.dumps(r) + "\n" for r in rows))
        if beat is not None:
            (self.home / harvest.HEARTBEAT_FILE).write_text(json.dumps(beat))

    def test_empty_home(self):
        report = harvest.session_signals(self.tmp / "nothing", NOW)
        self.assertEqual((report["total_14d"], report["today"], report["due"]), (0, 0, False))
        self.assertEqual(report["heartbeat"], {"alive": False, "last_harvest": None, "age_seconds": None,
                                               "last_error": None, "source": "none", "db_ok": False})
        self.assertEqual(len(report["daily"]), 14)
        self.assertEqual(set(report), {"total_14d", "today", "qa_only_14d", "in_graph_14d", "hosts", "heartbeat", "due",
                                       "due_reasons", "triggers", "daily", "agents"})
        self.assertEqual(report["hosts"], {"opencode": 0, "claude": 0})
        self.assertEqual(harvest.signal_lines(report), [])

    def test_days_before_1970_never_reach_gmtime(self):
        # Windows' gmtime refuses a moment before 1970; a window that ends near a small `now` reaches one
        def refuse(*args):
            raise OSError(22, "Invalid argument")
        with unittest.mock.patch.object(harvest.time, "gmtime", refuse), \
                unittest.mock.patch.object(harvest.time, "localtime", refuse):
            self.assertEqual(harvest._day(-1_200_000), "1969-12-18")
            self.assertEqual(harvest._day(-0.5), "1969-12-31")
            self.assertEqual(harvest._day(86399.9), "1970-01-01")  # whole seconds, as gmtime counted them
            for odd in (float("nan"), float("inf"), float("-inf"), 1e300, -1e300):
                self.assertRegex(harvest._day(odd), r"^\d{4}-\d{2}-\d{2}$")
            report = harvest.session_signals(self.home, 10, [])
        days = [entry["day"] for entry in report["daily"]]
        self.assertEqual(len(days), 14)
        self.assertEqual((days[0], days[-1]), ("1969-12-19", "1970-01-01"))
        for day in days:
            self.assertRegex(day, r"^\d{4}-\d{2}-\d{2}$")

    def test_tool_errors_trigger_and_silencing(self):
        rows = [row(f"e{i}", "impl-claude", NOW - (i + 1) * 3600, tool_error_streak=3, tool_errors=3,
                    tool_error_by_tool={"shell": 3}) for i in range(2)]
        rows.append(row("f", "impl-claude", NOW - 5 * 3600, idle_outcome="failed",
                        tool_error_by_tool={"glob": 1}, tool_errors=1))
        rows.append(row("qa", "impl-claude", NOW - 3600, idle_outcome="failed", is_qa_only=True, tool_calls=0))
        rows.append(row("o", "oracle", NOW - 3600, assistant_errors=2))
        self.write(rows)
        report = harvest.session_signals(self.home, NOW)
        trigger = report["triggers"]["tool_errors"]
        self.assertEqual(trigger, {"count": 3, "threshold": 3, "due": True, "top_agent": "impl-claude",
                                   "top_tool": "shell"})
        self.assertIn("tool_errors", report["due_reasons"])
        self.assertTrue(report["due"])
        self.assertIn("impl-claude", "\n".join(harvest.signal_lines(report)))
        self.assertEqual(report["qa_only_14d"], 1)
        self.assertEqual(report["total_14d"], 5)
        # an improvement naming the agent after two of its three sessions silences those two
        improvements = [{"time": NOW - 1.5 * 3600, "summary": "tightened impl-claude retries"}]
        silenced = harvest.session_signals(self.home, NOW, improvements)
        self.assertFalse(silenced["triggers"]["tool_errors"]["due"])
        self.assertEqual(silenced["triggers"]["tool_errors"]["count"], 1)
        # a mention inside another word does not count
        other = harvest.session_signals(self.home, NOW, [{"time": NOW, "file": ["agents/impl-claude-extra.md"]}])
        self.assertTrue(other["triggers"]["tool_errors"]["due"])
        # nor an improvement through signals naming another agent
        self.assertTrue(harvest.session_signals(self.home, NOW, [{"time": NOW, "signals": ["oracle"]}])["due"])

    def test_cache_compaction_trigger(self):
        bad = [row(f"c{i}", "explorer", NOW - (i + 1) * 3600, compactions=2) for i in range(3)]
        bad += [row(f"l{i}", "explorer", NOW - (i + 10) * 3600, cache_share=0.2,
                    tokens={"input": 9000, "output": 0, "reasoning": 0, "cache_read": 3000, "cache_write": 0})
                for i in range(2)]
        small = row("small", "explorer", NOW - 3600, cache_share=0.1,
                    tokens={"input": 90, "output": 0, "reasoning": 0, "cache_read": 10, "cache_write": 0})
        self.write(bad + [small])
        trigger = harvest.session_signals(self.home, NOW)["triggers"]["cache_compaction"]
        self.assertEqual((trigger["count"], trigger["threshold"], trigger["due"], trigger["top_agent"]),
                         (5, 5, True, "explorer"))
        self.assertEqual(trigger["median_cache_share"], 0.55)  # of 0.1, 0.2, 0.2, 0.9, 0.9, 0.9

    def test_cache_drop_against_the_agents_earlier_baseline(self):
        earlier = [row(f"b{i}", "oracle", NOW - (20 + i) * DAY, cache_share=0.95) for i in range(3)]
        recent = [row(f"r{i}", "oracle", NOW - (i + 1) * 3600, cache_share=0.75) for i in range(5)]
        self.write(earlier + recent)
        report = harvest.session_signals(self.home, NOW)
        self.assertTrue(report["triggers"]["cache_compaction"]["due"])
        self.assertEqual(report["total_14d"], 5)
        self.write(recent)  # no baseline, 0.75 is fine
        self.assertFalse(harvest.session_signals(self.home, NOW)["triggers"]["cache_compaction"]["due"])

    def test_cost_outliers(self):
        rows = [row(f"n{i}", "reviewer", NOW - (i + 1) * 3600, cost=0.4, turns=10, is_qa_only=True)
                for i in range(6)]
        rows += [row(f"x{i}", "reviewer", NOW - (i + 10) * 3600, cost=2.0, turns=10) for i in range(3)]
        rows.append(row("cheap", "reviewer", NOW - 3600, cost=0.9, turns=1))  # below the $1 floor
        rows += [row(f"few{i}", "oracle", NOW - 3600, cost=50.0) for i in range(3)]  # too few sessions
        self.write(rows)
        trigger = harvest.session_signals(self.home, NOW)["triggers"]["cost_outliers"]
        self.assertEqual(trigger, {"count": 3, "threshold": 3, "due": True, "top_agent": "reviewer"})
        # cost per turn alone also counts
        rows = [row(f"n{i}", "reviewer", NOW - (i + 1) * 3600, cost=1.0, turns=10) for i in range(6)]
        rows += [row(f"t{i}", "reviewer", NOW - (i + 10) * 3600, cost=1.5, turns=1) for i in range(3)]
        self.write(rows)
        self.assertEqual(harvest.session_signals(self.home, NOW)["triggers"]["cost_outliers"]["count"], 3)

    def test_non_caching_agent_does_not_trigger_low_cache_alert(self):
        # An agent whose sessions never use prompt caching (0 cache_read & 0 cache_write) shouldn't trip low-cache alerts
        rows = [row(f"nc{i}", "nocache", NOW - (i + 1) * 3600, cache_share=0.0,
                    tokens={"input": 20000, "output": 100, "reasoning": 0, "cache_read": 0, "cache_write": 0})
                for i in range(6)]
        self.write(rows)
        trigger = harvest.session_signals(self.home, NOW)["triggers"]["cache_compaction"]
        self.assertEqual((trigger["count"], trigger["due"]), (0, False))

    def test_a_mostly_non_caching_agent_with_a_stray_cache_hit_is_not_a_low_cache_alert(self):
        plain = {"input": 20000, "output": 100, "reasoning": 0, "cache_read": 0, "cache_write": 0}
        for hits in (1, 2):
            rows = [row(f"nc{i}", "councillor-flash", NOW - (i + 1) * 3600, cache_share=0.0, tokens=plain)
                    for i in range(8 - hits)]
            rows += [row(f"hit{i}", "councillor-flash", NOW - (i + 20) * 3600, cache_share=0.1,
                         tokens={**plain, "cache_read": 2000}) for i in range(hits)]
            self.write(rows)
            trigger = harvest.session_signals(self.home, NOW)["triggers"]["cache_compaction"]
            self.assertEqual((trigger["count"], trigger["due"]), (0, False), hits)
        # compactions still count for every agent, caching or not
        rows = [row(f"c{i}", "councillor-flash", NOW - (i + 1) * 3600, cache_share=0.0, tokens=plain, compactions=2)
                for i in range(5)]
        self.write(rows)
        self.assertTrue(harvest.session_signals(self.home, NOW)["triggers"]["cache_compaction"]["due"])
        # an agent that caches in at least half of its sessions is still checked for a low share
        rows = [row(f"l{i}", "oracle", NOW - (i + 1) * 3600, cache_share=0.2,
                    tokens={**plain, "cache_read": 5000}) for i in range(5)]
        self.write(rows)
        self.assertTrue(harvest.session_signals(self.home, NOW)["triggers"]["cache_compaction"]["due"])

    def test_zero_cost_baseline_does_not_make_all_paid_sessions_outliers(self):
        rows = [row(f"z{i}", "local", NOW - (i + 1) * 3600, cost=0.0, turns=2) for i in range(6)]
        rows += [row(f"p{i}", "local", NOW - (i + 10) * 3600, cost=1.5, turns=2) for i in range(3)]
        self.write(rows)
        trigger = harvest.session_signals(self.home, NOW)["triggers"]["cost_outliers"]
        self.assertEqual((trigger["count"], trigger["due"]), (0, False))

    def test_delegation(self):
        rows = [row(f"s{i}", "orchestrator", NOW - (i + 1) * 3600, over_solo=True) for i in range(3)]
        rows.append(row("qa", over_solo=True, is_qa_only=True))
        rows += [row(f"u{i}", "vp", NOW - (i + 1) * 3600, unverified_impl=True) for i in range(2)]
        self.write(rows)
        trigger = harvest.session_signals(self.home, NOW)["triggers"]["delegation"]
        self.assertEqual(trigger, {"over_solo": 3, "unverified_impl": 2, "threshold": 3, "due": True})
        self.write(rows[1:])
        self.assertFalse(harvest.session_signals(self.home, NOW)["triggers"]["delegation"]["due"])

    def test_nothing_due_below_thresholds(self):
        self.write([row("a", tool_error_streak=5), row("b", compactions=4), row("c", over_solo=True)])
        report = harvest.session_signals(self.home, NOW)
        self.assertFalse(report["due"])
        self.assertEqual(report["due_reasons"], [])
        self.assertEqual(harvest.signal_lines(report), [])

    def test_daily_series_and_agents(self):
        midnight = NOW - NOW % DAY
        rows = [
            row("t1", updated=midnight + 60, cost=1.0, tool_errors=2, assistant_errors=1),
            row("t2", "oracle", updated=midnight + 120, cost=0.5, cache_share=None,
                tokens={"input": 0, "output": 5, "reasoning": 0, "cache_read": 0, "cache_write": 0}),
            row("y", updated=midnight - 3600, idle_outcome="failed"),
            row("gone", updated=NOW - 15 * DAY),
        ]
        self.write(rows)
        report = harvest.session_signals(self.home, NOW)
        daily = report["daily"]
        self.assertEqual(len(daily), 14)
        self.assertEqual(daily[-1]["day"], time.strftime("%Y-%m-%d", time.gmtime(NOW)))
        self.assertEqual(daily[0]["day"], time.strftime("%Y-%m-%d", time.gmtime(NOW - 13 * DAY)))
        self.assertEqual(daily[-1], {"day": daily[-1]["day"], "sessions": 2, "cost": 1.5, "tokens": 1015,
                                     "cache_share": 0.9, "errors": 3})
        self.assertEqual(daily[-2]["sessions"], 1)
        self.assertIsNone(daily[0]["cache_share"])  # no tokens that day: unknown, never 0
        self.assertEqual((report["total_14d"], report["today"]), (3, 2))
        self.assertEqual(report["agents"]["orchestrator"], {"sessions": 2, "tool_error_sessions": 1,
                                                            "failed_sessions": 1, "avg_cache_share": 0.9,
                                                            "compactions": 0, "total_cost": 1.5})
        self.assertIsNone(report["agents"]["oracle"]["avg_cache_share"])

    def test_heartbeat_liveness_and_source(self):
        self.write([], {"last_harvest": NOW - 100, "last_plugin_tick": NOW - 100, "last_error": None, "db_ok": True})
        beat = harvest.session_signals(self.home, NOW)["heartbeat"]
        self.assertEqual(beat, {"alive": True, "last_harvest": NOW - 100, "age_seconds": 100, "last_error": None,
                                "source": "plugin", "db_ok": True})
        self.write([], {"last_harvest": NOW - 100, "last_plugin_tick": NOW - 2 * DAY, "db_ok": True})
        self.assertEqual(harvest.session_signals(self.home, NOW)["heartbeat"]["source"], "cli")
        self.write([], {"last_harvest": NOW - 2 * DAY, "db_ok": True})
        beat = harvest.session_signals(self.home, NOW)["heartbeat"]
        self.assertFalse(beat["alive"])
        self.assertIn("not running", "\n".join(harvest.signal_lines(harvest.session_signals(self.home, NOW))))
        self.write([], {"last_harvest": NOW + 500, "db_ok": True})  # a clock ahead never gives a negative age
        self.assertEqual(harvest.session_signals(self.home, NOW)["heartbeat"]["age_seconds"], 0)
        self.write([], {"last_harvest": NOW - 10, "db_ok": True, "last_error": "boom"})
        self.assertFalse(harvest.session_signals(self.home, NOW)["heartbeat"]["alive"])

    def test_status_report_reads_the_homes_improvements(self):
        rows = [row(f"e{i}", "impl-claude", NOW - (i + 1) * 3600, idle_outcome="failed") for i in range(3)]
        self.write(rows)
        self.assertTrue(harvest.status_report(self.home, NOW)["due"])
        (self.home / "improvements.jsonl").write_text(
            "garbage\n" + json.dumps({"time": NOW - 60, "file": "agents/impl-claude.md"}) + "\n")
        report = harvest.status_report(self.home, NOW)
        self.assertFalse(report["due"])
        text = harvest.format_status(report)
        self.assertIn("sessions: 3 in 14 days", text)
        self.assertIn("nothing due", text)


class BudgetAndRetentionTests(Base):
    def test_a_run_cut_short_keeps_what_it_read_and_the_next_run_goes_on(self):
        from unittest.mock import patch
        for n in range(6):
            self.db.session(f"s{n}", updated=NOW - (6 - n) * 3600)
        ticks = iter(range(1_000_000))
        with patch.object(harvest.time, "monotonic", side_effect=lambda: float(next(ticks))):
            first = self.run_harvest(time_budget=3)
        self.assertTrue(first["partial"])
        kept = set(self.rows())
        self.assertTrue(0 < len(kept) < 6, kept)
        self.assertEqual(kept, {f"s{n}" for n in range(len(kept))})  # oldest first, so the watermark advances
        beat = self.beat()
        self.assertTrue(beat["partial"] and beat["db_ok"] and beat["last_harvest"] == NOW)
        self.assertEqual(beat["added"], len(kept))
        # the cut-short run's own time does not hide the sessions it never reached
        second = self.run_harvest(now=NOW + 60)
        self.assertFalse(second["partial"])
        self.assertEqual(set(self.rows()), {f"s{n}" for n in range(6)})
        self.assertFalse(self.beat()["partial"])

    def test_a_cut_short_first_run_with_nothing_read_still_backfills_next_time(self):
        from unittest.mock import patch
        self.db.session("s0", updated=NOW - 3600)
        ticks = iter(range(1_000_000))
        with patch.object(harvest.time, "monotonic", side_effect=lambda: float(next(ticks))):
            self.assertTrue(self.run_harvest(time_budget=0.5)["partial"])
        self.assertEqual(self.rows(), {})
        self.run_harvest(now=NOW + 60)
        self.assertEqual(set(self.rows()), {"s0"})

    def test_rows_older_than_the_retention_are_pruned_and_baseline_rows_kept(self):
        self.home.mkdir()
        old = {"session_id": "ancient", "updated": NOW - (harvest.RETENTION_DAYS + 5) * DAY}
        baseline = {"session_id": "baseline", "updated": NOW - 20 * DAY}
        (self.home / harvest.SESSIONS_FILE).write_text("".join(json.dumps(r) + "\n" for r in (old, baseline)))
        self.db.session("new", updated=NOW - 3600)
        self.run_harvest()
        self.assertEqual(set(self.rows()), {"baseline", "new"})
        self.assertEqual(harvest.RETENTION_DAYS, 90)


UUID = "0123abcd-0000-4000-8000-00000000000{}"
SECRET_FOLDER = "-srv-example-user-secret-project"
SECRET_NAME = "payroll-fix-session"


def iso(ts):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(ts))


def transcript(start=NOW - 7200, error_last=False):
    """A Claude Code transcript's rows: prompts, a streamed reply split over two rows, tool calls and results (two
    errors in a row, then a success), a compaction, a running cost and a session name."""
    usage = {"input_tokens": 10, "output_tokens": 20, "cache_read_input_tokens": 900, "cache_creation_input_tokens": 90,
             "output_tokens_details": {"thinking_tokens": 5}}
    rows = [
        {"type": "agent-name", "agentName": SECRET_NAME, "sessionId": "x"},
        {"type": "user", "isSidechain": False, "cwd": SECRET_DIR, "timestamp": iso(start),
         "message": {"role": "user", "content": SECRET_TEXT}},
        {"type": "assistant", "timestamp": iso(start + 10), "cwd": SECRET_DIR,
         "message": {"id": "msg_1", "model": "claude-opus-x", "usage": usage,
                     "content": [{"type": "text", "text": SECRET_TEXT}]}},
        {"type": "assistant", "timestamp": iso(start + 11),
         "message": {"id": "msg_1", "model": "claude-opus-x", "usage": usage,
                     "content": [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": SECRET_TEXT}}]}},
        {"type": "user", "timestamp": iso(start + 12), "toolUseResult": SECRET_TEXT,
         "message": {"content": [{"type": "tool_result", "tool_use_id": "t1", "is_error": True, "content": SECRET_TEXT}]}},
        {"type": "assistant", "timestamp": iso(start + 13),
         "message": {"id": "msg_2", "model": "claude-opus-x", "usage": {**usage, "cache_read_input_tokens": 2000},
                     "content": [{"type": "tool_use", "id": "t2", "name": "Edit", "input": {"file_path": SECRET_DIR}}]}},
        {"type": "user", "timestamp": iso(start + 14),
         "message": {"content": [{"type": "tool_result", "tool_use_id": "t2", "is_error": True, "content": SECRET_TEXT}]}},
        {"type": "assistant", "timestamp": iso(start + 15),
         "message": {"id": "msg_3", "model": "claude-opus-x", "usage": usage,
                     "content": [{"type": "tool_use", "id": "t3", "name": "Task", "input": {"prompt": SECRET_TEXT}}]}},
        {"type": "user", "timestamp": iso(start + 16),
         "message": {"content": [{"type": "tool_result", "tool_use_id": "t3", "content": SECRET_TEXT}]}},
        {"type": "system", "subtype": "compact_boundary", "timestamp": iso(start + 17), "content": SECRET_TEXT},
        {"type": "user", "isCompactSummary": True, "timestamp": iso(start + 18),
         "message": {"content": [{"type": "text", "text": SECRET_TEXT}]}},
        {"type": "user", "timestamp": iso(start + 19), "message": {"content": [{"type": "text", "text": SECRET_TEXT}]}},
        {"type": "user", "isMeta": True, "timestamp": iso(start + 20), "message": {"content": SECRET_TEXT}},
        {"type": "cost-state", "totalCostUSD": 1.5},
        {"type": "custom-title", "customTitle": SECRET_TITLE},
    ]
    if error_last:
        rows.append({"type": "assistant", "isApiErrorMessage": True, "timestamp": iso(start + 30),
                     "message": {"id": "msg_err", "model": "<synthetic>", "content": [{"type": "text", "text": SECRET_TEXT}]}})
    return rows


class ClaudeCodeTests(Base):
    def setUp(self):
        super().setUp()
        self.claude = self.tmp / "claude"
        self.projects = self.claude / "projects"
        self.projects.mkdir(parents=True)

    def put(self, index=0, rows=None, mtime=NOW - 3600, folder=SECRET_FOLDER, raw=None):
        path = self.projects / folder / f"{UUID.format(index)}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw if raw is not None else
                         "".join(json.dumps(item) + "\n" for item in (transcript() if rows is None else rows)).encode())
        os.utime(path, (mtime, mtime))
        return path

    def claude_rows(self):
        return {sid: item for sid, item in self.rows().items() if sid.startswith("claude:")}

    def test_a_settled_transcript_becomes_a_row_of_counters_only(self):
        self.db.session("ses_open", updated=NOW - 5000)
        self.put()
        result = self.run_harvest(claude_dir=self.claude)
        self.assertTrue(result["db_ok"])
        rows = self.rows()
        self.assertEqual(rows["ses_open"]["host"], "opencode")
        item = rows["claude:" + UUID.format(0)]
        self.assertEqual(set(item), set(rows["ses_open"]))
        self.assertEqual((item["host"], item["agent"], item["preset"], item["model"]),
                         ("claude", "claude-code", "claude", "claude-opus-x"))
        self.assertEqual((item["is_root"], item["parent_id"], item["idle_outcome"]), (True, None, "succeeded"))
        self.assertEqual(item["project_hash"], __import__("hashlib").sha256(SECRET_FOLDER.encode()).hexdigest()[:12])
        self.assertEqual((item["created"], item["updated"]), (NOW - 7200, NOW - 3600))
        self.assertEqual((item["turns"], item["user_turns"], item["compactions"]), (3, 2, 1))
        self.assertEqual(item["tokens"], {"input": 30, "output": 60, "reasoning": 15, "cache_read": 3800,
                                          "cache_write": 270})
        self.assertEqual(item["cache_share"], round(3800 / 4100, 4))
        self.assertEqual(item["peak_context"], 2100)
        self.assertEqual(item["cost"], 1.5)
        self.assertEqual((item["tool_calls"], item["tool_errors"], item["tool_error_streak"]), (3, 2, 2))
        self.assertEqual(item["tool_error_by_tool"], {"Bash": 1, "Edit": 1})
        self.assertEqual((item["has_subagent"], item["has_verifier"], item["is_qa_only"]), (True, False, False))
        self.assertEqual((item["summary_files"], item["summary_lines"], item["over_solo"], item["unverified_impl"]),
                         (0, 0, False, False))
        self.assertEqual(result["homes"]["home"]["added"], 2)
        for name in (harvest.SESSIONS_FILE, harvest.HEARTBEAT_FILE):
            text = (self.home / name).read_text()
            for secret in (SECRET_TITLE, SECRET_DIR, SECRET_TEXT, SECRET_FOLDER, SECRET_NAME, "secret", "payroll",
                           "example-user", "/srv", str(self.tmp)):
                self.assertNotIn(secret, text, name)

    def test_only_settled_recent_plain_transcripts_are_read(self):
        self.put(0, mtime=NOW - 30)  # still being written
        self.put(1, mtime=NOW - 20 * DAY)  # older than the first run's window
        self.put(2, folder="other")  # read
        (self.projects / "other" / "notes.jsonl").write_text("{}\n")  # not a session's name
        (self.projects / "other" / "notes.jsonl").touch()
        linked = False
        if hasattr(os, "symlink"):
            outside = self.tmp / "outside"
            outside.mkdir()
            target = outside / f"{UUID.format(3)}.jsonl"
            target.write_text("".join(json.dumps(item) + "\n" for item in transcript()))
            os.utime(target, (NOW - 3600, NOW - 3600))
            try:
                os.symlink(target, self.projects / "other" / f"{UUID.format(4)}.jsonl")  # a linked transcript
                os.symlink(outside, self.projects / "linked", target_is_directory=True)  # a linked project folder
                linked = True
            except OSError:
                pass
        self.run_harvest(claude_dir=self.claude)
        self.assertEqual(set(self.claude_rows()), {"claude:" + UUID.format(2)})
        if linked:  # the linked transcript is read once it is a plain file in a plain folder
            os.rename(outside, self.projects / "plain")
            found = {uuid for _, uuid, _, _ in harvest._claude_files(self.claude, 0, NOW)}
            self.assertEqual(found, {UUID.format(1), UUID.format(2), UUID.format(3)})  # 1: old, but `since` is 0 here


    def test_one_broken_transcript_never_stops_the_others(self):
        self.put(0, raw=b"\xff\xfe not json\n[1, 2]\n" + json.dumps(transcript()[1]).encode() + b"\n{\"type\": \"assi")
        self.put(1)
        result = self.run_harvest(claude_dir=self.claude)
        rows = self.claude_rows()
        self.assertEqual(set(rows), {"claude:" + UUID.format(0), "claude:" + UUID.format(1)})
        self.assertEqual((rows["claude:" + UUID.format(0)]["user_turns"], rows["claude:" + UUID.format(0)]["tool_calls"]), (1, 0))
        self.assertTrue(rows["claude:" + UUID.format(0)]["is_qa_only"])
        self.assertEqual(result["skipped_errors"], 0)
        real = harvest._claude_record
        calls = []

        def flaky(path, *args):
            calls.append(path)
            if len(calls) == 1:
                raise ValueError("broken")
            return real(path, *args)
        self.put(2, mtime=NOW - 1000)
        self.put(3, mtime=NOW - 900)
        with unittest.mock.patch.object(harvest, "_claude_record", flaky):
            result = self.run_harvest(claude_dir=self.claude)
        self.assertTrue(result["db_ok"])
        self.assertEqual(result["skipped_errors"], 1)
        self.assertEqual(len([sid for sid in self.claude_rows() if sid.endswith(("2", "3"))]), 1)

    def test_a_missing_folder_is_no_error_and_no_claude_skips_it(self):
        self.db.session("ses_open")
        result = self.run_harvest(claude_dir=self.tmp / "not-installed")
        self.assertEqual((result["db_ok"], result["last_error"]), (True, None))
        self.assertTrue(self.beat()["db_ok"])
        self.put()
        self.run_harvest(claude_dir=self.claude, claude=False, now=NOW + 10)
        self.assertEqual(self.claude_rows(), {})
        self.run_harvest(claude_dir=self.claude, now=NOW + 20)
        self.assertEqual(len(self.claude_rows()), 1)

    def test_the_default_folder_is_claude_config_dir(self):
        self.put()
        with unittest.mock.patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(self.claude)}):
            self.run_harvest()
        self.assertEqual(len(self.claude_rows()), 1)

    def test_an_unchanged_transcript_is_not_read_again_and_a_resumed_one_replaces_its_row(self):
        path = self.put()
        self.run_harvest(claude_dir=self.claude)
        result = self.run_harvest(claude_dir=self.claude, now=NOW + 60)
        self.assertEqual((result["added"], result["updated"]), (0, 0))
        path.write_text("".join(json.dumps(item) + "\n" for item in transcript(error_last=True)))
        os.utime(path, (NOW + 100, NOW + 100))
        result = self.run_harvest(claude_dir=self.claude, now=NOW + 1000)
        self.assertEqual((result["added"], result["updated"]), (0, 1))
        item = self.claude_rows()["claude:" + UUID.format(0)]
        self.assertEqual((item["idle_outcome"], item["assistant_errors"], item["updated"]), ("failed", 1, NOW + 100))

    def test_a_sidechain_transcript_is_not_a_root(self):
        rows = transcript()
        rows[1] = {**rows[1], "isSidechain": True}
        self.put(rows=rows)
        self.run_harvest(claude_dir=self.claude)
        self.assertFalse(self.claude_rows()["claude:" + UUID.format(0)]["is_root"])

    def test_a_long_transcript_is_read_in_part_and_its_end_gives_cost_and_outcome(self):
        rows = transcript() + [{"type": "user", "message": {"content": "x" * 400}} for _ in range(20)]
        rows += [{"type": "cost-state", "totalCostUSD": 9.25}, transcript(error_last=True)[-1]]
        self.put(rows=rows)
        with unittest.mock.patch.object(harvest, "CLAUDE_READ_LIMIT", 6000), \
                unittest.mock.patch.object(harvest, "CLAUDE_TAIL", 1500):
            self.run_harvest(claude_dir=self.claude)
        item = self.claude_rows()["claude:" + UUID.format(0)]
        self.assertEqual((item["cost"], item["idle_outcome"]), (9.25, "failed"))
        self.assertLess(item["user_turns"], 22)

    def test_a_time_budget_cut_keeps_the_queue_in_time_order(self):
        self.db.session("ses_new", updated=NOW - 600)
        self.put(0, mtime=NOW - 5000)
        clock = {"now": 0.0}
        real = harvest._claude_record

        def slow(*args):  # the budget runs out while the older transcript is read
            clock["now"] = 1e9
            return real(*args)
        with unittest.mock.patch.object(harvest.time, "monotonic", lambda: clock["now"]), \
                unittest.mock.patch.object(harvest, "_claude_record", slow):
            result = self.run_harvest(claude_dir=self.claude, time_budget=1.0)
        self.assertTrue(result["partial"])
        self.assertEqual(set(self.rows()), {"claude:" + UUID.format(0)}, "the older of the two kinds came first")
        self.run_harvest(claude_dir=self.claude, now=NOW + 10)
        self.assertEqual(set(self.rows()), {"ses_new", "claude:" + UUID.format(0)})

    def test_claude_rows_count_in_the_triggers_daily_series_and_hosts(self):
        rows = [row(f"claude:{i}", "claude-code", NOW - (i + 1) * 3600, host="claude", tool_error_streak=3,
                    tool_errors=3, tool_error_by_tool={"Bash": 3}) for i in range(3)]
        rows.append(row("ses_a", "orchestrator", NOW - 7200, host="opencode"))
        rows.append(row("ses_old_style", "orchestrator", NOW - 7200))  # written before rows had a host
        (self.home).mkdir(parents=True, exist_ok=True)
        (self.home / harvest.SESSIONS_FILE).write_text("".join(json.dumps(item) + "\n" for item in rows))
        report = harvest.session_signals(self.home, NOW)
        self.assertEqual(report["hosts"], {"opencode": 2, "claude": 3})
        self.assertEqual((report["triggers"]["tool_errors"]["top_agent"], report["triggers"]["tool_errors"]["due"],
                          report["triggers"]["tool_errors"]["top_tool"]), ("claude-code", True, "Bash"))
        self.assertEqual(report["daily"][-1]["sessions"], 5)
        self.assertEqual(report["agents"]["claude-code"]["sessions"], 3)
        self.assertIn("hosts: OpenCode 2, Claude Code 3", harvest.format_status(report))


class StatusLayoutTests(unittest.TestCase):
    REPORT = {
        "heartbeat": {"alive": True, "age_seconds": 30, "source": "plugin", "last_harvest": 1, "db_ok": True},
        "total_14d": 12, "today": 2, "qa_only_14d": 1, "in_graph_14d": 3,
        "triggers": {
            "tool_errors": {"count": 3, "threshold": 3, "due": True, "top_agent": "impl-claude"},
            "cache_compaction": {"count": 1, "threshold": 5, "due": False},
            "cost_outliers": {"count": 0, "threshold": 3, "due": False},
            "delegation": {"over_solo": 1, "unverified_impl": 2, "threshold": 4, "due": False},
        },
    }

    def test_ascii_meters_are_aligned_and_never_empty_when_counted(self):
        text = harvest.format_status(self.REPORT)
        self.assertNotIn("\x1b", text)
        rows = {line.split()[0]: line for line in text.splitlines() if line.startswith("  ") and "/" in line}
        self.assertEqual(set(rows), {"tool_errors", "cache_compaction", "cost_outliers", "delegation"})
        self.assertIn("##########  3/3  DUE  top impl-claude", rows["tool_errors"])
        self.assertIn("##........  1/5", rows["cache_compaction"])
        self.assertIn("..........  0/3", rows["cost_outliers"])
        self.assertIn("#####.....  2/4", rows["delegation"])
        self.assertIn("over_solo 1, unverified_impl 2", rows["delegation"])
        self.assertEqual(len({line.index("/") for line in rows.values()}), 1)  # one column of ratios

    def test_unicode_and_colour_are_opt_in_and_keep_the_words(self):
        fancy = harvest.format_status(self.REPORT, unicode=True)
        self.assertIn("██████████  3/3  DUE", fancy)
        self.assertNotIn("\x1b", fancy)
        coloured = harvest.format_status(self.REPORT, unicode=True, color=True)
        self.assertIn("\x1b[", coloured)
        self.assertEqual(re.sub(r"\x1b\[[0-9;]*m", "", coloured), fancy)

    def test_a_null_delegation_count_does_not_break_the_meter(self):
        report = dict(self.REPORT, triggers=dict(
            self.REPORT["triggers"], delegation={"over_solo": None, "unverified_impl": None, "threshold": 3}))
        text = harvest.format_status(report)
        self.assertIn("over_solo 0, unverified_impl 0", text)

    def test_a_sparse_report_still_formats(self):
        text = harvest.format_status({})
        self.assertIn("harvest: never run", text)
        self.assertIn("delegation", text)
        self.assertIn("nothing due", text)


class CommandTests(Base):
    def main(self, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            code = harvest.main([*args])
        return code, out.getvalue()

    def test_harvest_status_json_quiet_and_plugin_tick(self):
        self.db.session("s", updated=time.time() - 3600)
        self.config.write_text("{}")
        code, out = self.main("--home", str(self.home), "--db", str(self.db.path))
        self.assertEqual(code, 0)
        self.assertIn("added 1", out)
        self.assertNotIn(str(self.tmp), out)
        self.assertIsNone(self.beat()["last_plugin_tick"])
        code, out = self.main("--home", str(self.home), "--db", str(self.db.path), "--quiet", "--plugin-tick")
        self.assertEqual((code, out), (0, ""))
        self.assertIsNotNone(self.beat()["last_plugin_tick"])
        code, out = self.main("--home", str(self.home), "--status")
        self.assertEqual(code, 0)
        self.assertIn("harvest: alive", out)
        self.assertIn("via plugin", out)
        self.assertIn("sessions: 1 in 14 days", out)
        code, out = self.main("--home", str(self.home), "--status", "--json")
        report = json.loads(out)
        self.assertEqual(report["heartbeat"]["source"], "plugin")
        self.assertEqual(report["total_14d"], 1)
        code, out = self.main("--home", str(self.home), "--db", str(self.db.path), "--json")
        self.assertTrue(json.loads(out)["db_ok"])

    def test_missing_database_exits_cleanly(self):
        code, out = self.main("--home", str(self.home), "--db", str(self.tmp / "nope.db"))
        self.assertEqual(code, 0)
        self.assertIn("database not read", out)
        self.assertFalse(self.beat()["db_ok"])

    def test_bad_backfill_days(self):
        with self.assertRaises(SystemExit), redirect_stdout(io.StringIO()):
            import contextlib
            with contextlib.redirect_stderr(io.StringIO()):
                harvest.main(["--home", str(self.home), "--backfill-days", "0"])

    def test_time_budget_option_is_passed_on_and_must_be_positive(self):
        import contextlib
        from unittest.mock import patch
        with patch.object(harvest, "harvest", return_value={"db_ok": True, "homes": {}, "last_error": None}) as run:
            self.assertEqual(self.main("--home", str(self.home), "--quiet")[0], 0)
            self.assertEqual(run.call_args.kwargs["time_budget"], harvest.TIME_BUDGET)
            self.assertEqual(self.main("--home", str(self.home), "--quiet", "--time-budget", "7.5")[0], 0)
            self.assertEqual(run.call_args.kwargs["time_budget"], 7.5)
            for bad in ("0", "-3", "nan", "inf"):
                with self.subTest(bad=bad), self.assertRaises(SystemExit) as stop, \
                        contextlib.redirect_stderr(io.StringIO()), redirect_stdout(io.StringIO()):
                    harvest.main(["--home", str(self.home), "--time-budget", bad])
                self.assertEqual(stop.exception.code, 2)

    def test_claude_options_are_passed_on(self):
        from unittest.mock import patch
        with patch.object(harvest, "harvest", return_value={"db_ok": True, "homes": {}, "last_error": None}) as run:
            self.main("--home", str(self.home), "--quiet")
            self.assertEqual((run.call_args.kwargs["claude_dir"], run.call_args.kwargs["claude"]), (None, True))
            self.main("--home", str(self.home), "--quiet", "--claude-dir", str(self.tmp / "c"), "--no-claude")
            self.assertEqual((run.call_args.kwargs["claude_dir"], run.call_args.kwargs["claude"]), (self.tmp / "c", False))

    def test_launcher_routes_harvest(self):
        from agentgraph import cli
        self.assertEqual(cli.resolve(["harvest", "--status"]), ("agentgraph.harvest", ["--status"]))


if __name__ == "__main__":
    unittest.main()
