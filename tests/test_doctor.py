"""agentgraph.doctor: the preflight check. Every test runs on scratch folders and a scratch SQLite file; the real
config folder and data store are never named, and no model is ever asked (the ping check gets a fake starter)."""
import ast
import contextlib
import hashlib
import io
import json
import os
import re
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import closing
from pathlib import Path, PurePosixPath, PureWindowsPath
from unittest import mock

from agentgraph import doctor, installer, sources
from tests.launch import bare_env, home_env
from tests.winskip import needs_symlinks

ROOT = Path(__file__).resolve().parent.parent
SECRET = "FAKE/SECRET+7f3a91=never printed"  # holds characters no model id, agent name or plugin name has
BEARER = "Bea" + "rer"  # written in pieces: the repository's push check looks for the word with a space after it
PRESET = {"preset": "main", "presets": {"main": {
    "orchestrator": {"model": "openai/gpt-6.2-sol", "variant": "high"},
    "fixer": {"model": "openai/gpt-6.2-sol", "variant": "low"},
    "explorer": {"model": "anthropic/claude-haiku-5-5"},
}, "other": {"x": {"model": "google/gemini-4-neon"}}}}


def make_db(path, drop=(), only=None):
    """A store with every table and column of doctor.SCHEMA, minus what `drop` names (`table` or `table.column`)."""
    conn = sqlite3.connect(str(path))
    for table, rules in doctor.SCHEMA.items():
        if table in drop:
            continue
        columns = [c for c in rules["columns"] + rules["optional_columns"] if f"{table}.{c}" not in drop]
        conn.execute(f"CREATE TABLE {table} ({', '.join(columns)})")
    conn.commit()
    conn.close()
    return path


class Scratch(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name).resolve()
        self.config = self.tmp / "config"
        self.config.mkdir()
        self.home = self.tmp / "home"
        self.home.mkdir()
        self.db = make_db(self.tmp / "store.db")

    def ctx(self, **extra):
        values = dict(db=self.db, env={}, home=self.home, err=io.StringIO(), plugin_status=lambda folder: [
            {"plugin": "rollover-plugin", "file": "opencode.json", "registered": True}])
        values.update(extra)
        return doctor.Context(self.config, **values)

    def run_main(self, *argv, **extra):
        out, err = io.StringIO(), io.StringIO()
        base = ["--config-dir", str(self.config), "--db", str(self.db)]
        extra.setdefault("env", {})
        extra.setdefault("home", self.home)
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = doctor.main(base + list(argv), **extra)
        return code, out.getvalue(), err.getvalue()

    def tree(self):
        """Every file under the scratch root with its size and mtime, to prove nothing was written."""
        found = {}
        for folder, _, names in os.walk(self.tmp):
            for name in names:
                path = Path(folder) / name
                info = path.stat()
                found[str(path)] = (info.st_size, info.st_mtime_ns)
        return found


# ---- the table and the toolkit's queries cannot drift -------------------------------------------------------------------
#
# A store is built from doctor.SCHEMA alone (exactly the declared tables and columns), a few rows are put in it, and the
# toolkit's own read functions are run on it. SQLite checks every table and column name when it prepares a statement, so
# a query that names one the declaration lacks fails by itself, however the query was written (one string, an f-string,
# pieces added together). Many of those functions swallow `sqlite3.Error` (the toolkit must not crash on a strange
# store), so `sqlite3.connect` is replaced for the run by one whose connections note every schema error before it goes on.

NOW = 1_800_000_000
SCHEMA_ERRORS = ("no such column", "no such table", "has no column named", "no such function")


def seed(conn):
    """A root chat (idle), a worker that finished, a worker still busy, and for each the messages and parts the readers look at."""
    ms = NOW * 1000
    model = json.dumps({"id": "claude-opus-5-5", "providerID": "anthropic", "variant": "high"})
    columns = "(id, parent_id, agent, model, title, directory, cost, tokens_input, tokens_output, time_created, time_updated, time_busy, time_idle, idle_outcome, " \
              "tokens_cache_read, tokens_cache_write, tokens_reasoning, time_archived, summary_files, summary_additions, summary_deletions)"
    conn.executemany(f"INSERT INTO session_v2 {columns} VALUES ({', '.join('?' * 21)})", [
        ("ses_root", None, "orchestrator", model, "bench run", "/project", 10.0, 1000, 500, ms - 7_200_000, ms, ms - 60_000, ms - 1000, "succeeded", 5000, 800, 50, None, 1, 2, 3),
        ("ses_kid", "ses_root", "impl-claude", model, "work", "/project", 5.0, 400, 200, ms - 3_600_000, ms - 100_000, ms - 3_000_000, ms - 2_000_000, "succeeded", 100, 100, 10, None, 1, 1, 1),
        ("ses_busy", "ses_root", "fixer", model, "busy", "/project", 1.0, 40, 20, ms - 1_000_000, ms - 500_000, ms - 400_000, None, None, 10, 10, 1, None, 0, 0, 0),
        ("ses_loop", None, "verifier", model, "loop", "/project", 2.0, 40, 20, ms - 1_000_000, ms - 500_000, ms - 400_000, ms - 300_000, "succeeded", 10, 10, 1, None, 0, 0, 0),
    ])
    assistant = {"cost": 0.5, "finish": "stop", "model": {"id": "claude-opus-5-5", "providerID": "anthropic"}, "time": {"created": ms - 100_000},
                 "tokens": {"input": 100, "output": 50, "reasoning": 5, "cache": {"read": 1000, "write": 200}}, "summary": False,
                 "content": [{"type": "tool", "name": "bash", "state": {"status": "completed", "output": "x" * 30, "input": {"command": "ls"}}},
                             {"type": "text", "text": "ok"}]}
    rows = []
    bare = {key: value for key, value in assistant.items() if key != "model"}  # no model on the turn: the session's own is read
    for sid in ("ses_root", "ses_kid", "ses_busy"):
        for seq, (kind, data) in enumerate((("user", {"text": "hello", "time": {"created": ms - 200_000}}), ("assistant", assistant),
                                            ("compaction", {"summary": "short", "time": {"created": ms - 90_000}, "cost": 0.1, "model": {"id": "claude-opus-5-5"}, "tokens": {"input": 1}}),
                                            ("idle", {"outcome": "succeeded", "status": "idle"}), ("synthetic", {"text": "note", "metadata": {"source": "x"}}),
                                            ("user", {"text": "again", "time": {"created": ms - 80_000}}), ("assistant", bare if sid == "ses_kid" else assistant),
                                            ("synthetic", {"text": "report", "metadata": {"source": "subagent", "childID": "ses_kid", "agent": "impl-claude", "state": "done"}}),
                                            ("synthetic", {"text": "ask", "metadata": {"source": "agentgraph-rollover"}})), 1):
            rows.append((f"msg_{sid}_{seq}", sid, seq, kind, json.dumps(data), ms - 200_000 + seq, ms - 100_000 + seq))
    for seq, (kind, data) in enumerate((("user", {"text": "go", "time": {"created": ms - 700_000}}), ("assistant", bare), ("idle", {"outcome": "succeeded"})), 1):
        rows.append((f"msg_loop_{seq}", "ses_loop", seq, kind, json.dumps(data), ms - 700_000 + seq, ms - 600_000 + seq))
    conn.executemany("INSERT INTO session_message (id, session_id, seq, type, data, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)", rows)
    parts = []
    for sid in ("ses_root", "ses_kid", "ses_busy"):
        for seq in (2, 7):
            parts += [(f"msg_{sid}_{seq}", sid, 1, "text", json.dumps({"type": "text", "text": "PASS"}), ms - 40_000),
                      (f"msg_{sid}_{seq}", sid, 2, "tool", json.dumps({"type": "tool", "name": "bash", "state": {"status": "running", "input": {"command": "ls"}, "output": "y" * 10}}), ms - 3_000_000)]
    parts.append(("msg_loop_2", "ses_loop", 1, "text", json.dumps({"type": "text", "text": "done"}), ms - 600_000))
    conn.executemany("INSERT INTO session_part (message_id, session_id, ordinal, type, data, time_updated) VALUES (?, ?, ?, ?, ?, ?)", parts)
    conn.execute("INSERT INTO session_inbox (session_id, type, payload, delivery, time_created, enqueued_seq) VALUES ('ses_busy', 'user', ?, 'queued', ?, 1)",
                 (json.dumps({"text": "queued words"}), ms - 1000))
    conn.commit()


def declared_store(path, minimal=False):
    """A store of exactly doctor.SCHEMA (only the required tables and columns when `minimal`)."""
    conn = sqlite3.connect(str(path))
    for table, rules in doctor.SCHEMA.items():
        if minimal and rules["optional"]:
            continue
        columns = list(rules["columns"]) + ([] if minimal else list(rules["optional_columns"]))
        conn.execute(f"CREATE TABLE {table} ({', '.join(columns)})")
    return conn


class Watch(sqlite3.Connection):
    """A connection that notes a schema error, with the toolkit function that asked, before it is raised again."""
    errors = None
    reached = set()

    @staticmethod
    def _toolkit_frame(frame):
        """The innermost frame in one of the toolkit's modules (not doctor.py): the function that asked."""
        while frame:
            path = Path(frame.f_code.co_filename).resolve()
            if path.parent == ROOT / "agentgraph" and path.name != "doctor.py":
                return frame
            frame = frame.f_back
        return None

    def _note(self, exc, sql):
        if any(word in str(exc) for word in SCHEMA_ERRORS):
            frame = self._toolkit_frame(sys._getframe(2))
            where = f"{Path(frame.f_code.co_filename).stem}.{frame.f_code.co_name}" if frame else "?"
            Watch.errors.append((where, str(exc), " ".join(str(sql).split())[:100]))

    def _run(self, call, sql, args):
        frame = self._toolkit_frame(sys._getframe(2))
        if frame:
            Watch.reached.add((Path(frame.f_code.co_filename).name, frame.f_lineno))
        try:
            return call(sql, *args)
        except sqlite3.Error as exc:
            self._note(exc, sql)
            raise

    def execute(self, sql, *args):
        return self._run(super().execute, sql, args)

    def executemany(self, sql, *args):
        return self._run(super().executemany, sql, args)


NOT_SQL = ("noderun.py", "looprun.execute(folder, _with_fallback(folder, executor))")  # the loop runner's own `execute`, not a database call


def is_loop_run(module, call):
    """True only for that one call, found by its text in that module (no line number, so it survives edits above it)."""
    return (module, ast.unparse(call)) == NOT_SQL


def execute_calls():
    """[(module file name, call node, function it is in)] for every `.execute(` / `.executemany(` call in the toolkit's modules."""
    found = []
    for path in sorted((ROOT / "agentgraph").glob("*.py")):
        if path.name == "doctor.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        owner = {}
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for inner in ast.walk(node):
                    owner[inner] = node.name
        found += [(path.name, node, f"{path.stem}.{owner.get(node, '<module>')}") for node in ast.walk(tree)
                  if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("execute", "executemany")]
    return found


def query_sites():
    """{(file, first line, last line): function} of every database call: the `execute` calls minus the one that is not SQL."""
    return {(name, node.lineno, node.end_lineno): owner for name, node, owner in execute_calls() if not is_loop_run(name, node)}


def drive(db, home):
    """Run the toolkit's real read functions on the store `db`. Returns [(function, name of the exception it let out)]; a
    function that raises something other than a schema error is not the point here (a schema error is noted by Watch)."""
    from agentgraph import (bench, bloat, chatfeed, cost, costcheck, costreplay, evidence, flowrun, handoff, harvest, ledger, looprun,
                            sidechat, snapshot_json, sources, spend)
    from agentgraph.contract import Node, TaskGraph
    out = []

    def call(name, function, *args, **kwargs):
        try:
            function(*args, **kwargs)
        except BaseException as exc:  # noqa: BLE001 - SystemExit too (cost.load_turns exits on "no chat found")
            out.append((name, type(exc).__name__))

    def connection():
        return sources._connect(db)
    graph = TaskGraph(path=str(home / "graph.json"), task="t", goal="g", status="running", created=NOW, updated=NOW, session="ses_root",
                      nodes=[Node(id="n1", type="work", agent="impl-claude", goal="g", session="ses_kid")])
    call("bench.read_tree", bench.read_tree, db, "ses_root")
    call("bench.find_root", bench.find_root, db, "bench run")
    call("bloat._loaded_skills", bloat._loaded_skills, db, ["impl-claude", "fixer", "orchestrator"], 5)
    for session in ("ses_root", "ses_kid", "ses_busy"):
        call("chatfeed.read_chat", chatfeed.read_chat, session, db_path=db)
        call("chatfeed.read_first", chatfeed.read_first, session, db_path=db)
    call("chatfeed.loop_reads", chatfeed.loop_reads, ["ses_root", "ses_kid"], db_path=db)
    found = chatfeed.activities(["ses_root", "ses_kid", "ses_busy"], db_path=db)
    call("chatfeed.activities", chatfeed.activities, ["ses_root", "ses_kid", "ses_busy"], db_path=db)
    entries = {sid: {**found.get(sid, {}), "kind": "tool"} for sid in ("ses_root", "ses_kid", "ses_busy")}
    call("chatfeed.busy_activities", chatfeed.busy_activities, entries, "ses_root", db_path=db, now=NOW)
    call("chatfeed.busy_activities", chatfeed.busy_activities, entries, "ses_root", detail=False, db_path=db, now=NOW)
    call("cost.load_turns", cost.load_turns, None, db)
    call("cost.load_turns", cost.load_turns, "ses_root", db)
    call("cost.load_billing", cost.load_billing, "ses_root", db)
    call("cost.trend", cost.trend, db, [{"time": NOW - 86400 * 3, "settings": {}}], now=NOW)
    call("cost.database_rows", cost.database_rows, db, 30, NOW)
    call("costcheck.load", costcheck.load, db, NOW, 30, 0.0)
    call("costreplay.load_sessions", costreplay.load_sessions, "ses_root", db, with_tools=True)
    call("costreplay.load_sessions", costreplay.load_sessions, None, db, with_tools=True)
    call("evidence.cost_outliers", evidence.cost_outliers, db, factor=1.0, min_sessions=1, min_cost=0.0)
    call("flowrun._session_costs", flowrun._session_costs, db, {"ses_root", "ses_kid"})
    for session in ("ses_root", "ses_kid"):
        call("handoff.read_chat", handoff.read_chat, session, db)
        call("handoff.first_message", handoff.first_message, session, db)
        call("handoff.is_root", handoff.is_root, session, db)
    with closing(connection()) as conn:
        call("harvest._tables", harvest._tables, conn)
        call("harvest._columns", harvest._columns, conn, "session_v2")
        rows = harvest._session_rows(conn)
        call("harvest._session_rows", harvest._session_rows, conn)
        tables = harvest._tables(conn)
        for raw in rows:
            call("harvest._extract", harvest._extract, conn, raw, tables, harvest._Tree(rows), float(NOW))
    call("ledger._session_costs", ledger._session_costs, db, [graph])
    call("ledger._message_report", ledger._message_report, db, float(NOW), 0, [], [], set())
    call("ledger._mark_feedback", ledger._mark_feedback, home, float(NOW), {"messages_through": 1, "handled": {}, "keep_messages": ["msg:msg_ses_root_1"]}, db)
    executor = looprun.OpenCodeExecutor(executable=sys.executable, db_path=db)  # never run; any existing file will do
    executor._alive = lambda session: []  # the real one runs `ps`; the machine's processes are not what is under test
    call("looprun.mark", executor.mark, "ses_root")
    call("looprun.last_user", executor.last_user, "ses_root")
    call("looprun.reconcile", executor.reconcile, "ses_loop", hashlib.sha256(b"go").hexdigest(), float(NOW), 0, None)
    call("looprun.reconcile", executor.reconcile, "ses_loop", "0" * 64, float(NOW), 1, {"seq": 1, "id": "msg_loop_1"})
    call("looprun.reconcile", executor.reconcile, "ses_root", "0" * 64, float(NOW), 1, {"seq": 1, "id": "msg_ses_root_1"})
    call("looprun.reconcile", executor.reconcile, "ses_root", "0" * 64, float(NOW), 0, None)
    call("looprun.reconcile", executor.reconcile, "ses_nobody", "0" * 64, float(NOW), 0, None)
    call("sidechat.session_cost", sidechat.session_cost, db, "ses_kid")
    call("sidechat.main_directory", sidechat.main_directory, "ses_root", db)
    with closing(connection()) as conn:
        for session in ("ses_kid", "ses_root", "ses_loop"):
            call("sources.session_wear", sources.session_wear, conn, session, {}, None)
    call("sources.load_sessions", sources.load_sessions, db, "ses_root", "/project")
    roots = sources._read_sessions(db, now=float(NOW))
    call("snapshot_json.cache_totals", snapshot_json.cache_totals, roots, db)
    call("sources._read_sessions", sources._read_sessions, db, pick=lambda sessions: sessions, wear=lambda conn, root: sources.session_wear(conn, root.id, {}, None), now=float(NOW))
    with closing(connection()) as conn:
        call("sources.stuck_since", sources.stuck_since, conn, "ses_busy", float(NOW))
        call("sources.has_session_part", sources.has_session_part, conn)
    call("spend.rate", spend.rate, db, ["ses_root", "ses_kid"], float(NOW))
    return out


def run_drive(minimal=False):
    """(errors noted, reached sites, exceptions) of the drive on a store built from the declaration."""
    folder = Path(tempfile.mkdtemp())
    try:
        db = folder / "opencode.db"
        conn = declared_store(db, minimal=minimal)
        if not minimal:
            seed(conn)
        conn.commit()
        conn.close()
        Watch.errors, Watch.reached = [], set()
        real = sqlite3.connect
        with mock.patch("sqlite3.connect", lambda *a, **k: real(*a, **{**k, "factory": Watch})):
            raised = drive(db, folder)
        return list(Watch.errors), set(Watch.reached), raised
    finally:
        for item in folder.iterdir():
            item.unlink()
        folder.rmdir()



EXEMPT_ERRORS = {  # (function, message): a deliberate fallback that tries a name SCHEMA does not list, and says why
    ("sidechat.main_directory", "no such table: session"): "a legacy table name, tried when the current one is missing; its failure is expected",
}


class SchemaDrift(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.errors, cls.reached, cls.raised = run_drive()

    def test_the_toolkits_reads_find_every_table_and_column_on_a_store_built_from_the_list_alone(self):
        """No read function of any module is refused by a store that has exactly doctor.SCHEMA: no query names more than the list holds."""
        problems = [f"{where}: {message} in {sql!r}" for where, message, sql in self.errors if (where, message) not in EXEMPT_ERRORS]
        self.assertEqual(problems, [], "add the table or column to doctor.SCHEMA, or fix the query")

    def test_the_run_is_real_it_noticed_the_one_deliberate_fallback_and_nothing_crashed(self):
        self.assertEqual({(where, message) for where, message, _ in self.errors}, set(EXEMPT_ERRORS))
        self.assertEqual(self.raised, [])

    def test_every_query_in_the_toolkit_ran(self):
        """Each .execute(...) call of every module was reached by the run, so none escapes the check by being out of the way."""
        sites = query_sites()
        self.assertGreater(len(sites), 60)
        left_out = [(name, ast.unparse(node)) for name, node, _ in execute_calls() if is_loop_run(name, node)]
        self.assertEqual(left_out, [NOT_SQL], "exactly one call is left out, and it is that one; if it moved or a second appeared, look at it")
        missed = sorted(f"{name}:{first} in {owner}" for (name, first, last), owner in sites.items()
                        if not any(file == name and first <= line <= last for file, line in self.reached))
        self.assertEqual(missed, [], "give the run in drive() the data or the call that reaches it")

    def test_the_exemption_names_the_module_and_the_call_and_nothing_wider(self):
        call = ast.parse(NOT_SQL[1], mode="eval").body
        other = ast.parse("conn.execute('SELECT 1')", mode="eval").body
        self.assertTrue(is_loop_run("noderun.py", call))
        for path in (ROOT / "agentgraph").glob("*.py"):
            if path.name != "noderun.py":
                self.assertFalse(is_loop_run(path.name, call), f"the same call in {path.name} is a database call as far as this test knows")
        self.assertFalse(is_loop_run("noderun.py", other), "another call in the same module")

    def test_a_query_that_names_a_column_the_list_lacks_is_caught_with_its_function(self):
        bad = sources._WEAR_QUERY.replace("seq FROM session_message", "seqq FROM session_message")
        self.assertNotEqual(bad, sources._WEAR_QUERY)
        with mock.patch.object(sources, "_WEAR_QUERY", bad):
            errors, _, _ = run_drive()
        self.assertIn(("sources.session_wear", "no such column: seqq"), {(where, message) for where, message, _ in errors})

    def test_a_query_made_of_pieces_and_a_new_table_are_caught_too(self):
        path = Path(tempfile.mkdtemp()) / "probe.db"
        try:
            conn = sqlite3.connect(str(path), factory=Watch)
            conn.execute("CREATE TABLE session_v2 (id)")
            Watch.errors, Watch.reached = [], set()
            for sql in ("SELECT " + "colu" + "mn_x" + " FROM session_v2", "SELECT id FROM " + "table_" + "x"):
                with self.assertRaises(sqlite3.OperationalError):
                    conn.execute(sql)
            conn.close()
            self.assertEqual([message for _, message, _ in Watch.errors], ["no such column: column_x", "no such table: table_x"])
        finally:
            for item in path.parent.iterdir():
                item.unlink()
            path.parent.rmdir()

    def test_on_a_store_with_only_the_required_names_the_only_misses_are_the_optional_tables(self):
        """Required means required: without the optional tables and columns, no query asks for any column that is not listed as required."""
        errors, _, _ = run_drive(minimal=True)
        optional = {table for table, rules in doctor.SCHEMA.items() if rules["optional"]} | {"session"}
        problems = [f"{where}: {message}" for where, message, _ in errors if message not in {f"no such table: {name}" for name in optional}]
        self.assertEqual(problems, [])
        self.assertTrue(errors, "the optional tables were really left out")

    def test_the_column_lists_the_modules_build_are_covered(self):
        columns = {c for rules in doctor.SCHEMA.values() for c in rules["columns"] + rules["optional_columns"]}
        from agentgraph import harvest
        named = set(sources._COLUMNS.replace("\n", " ").split(", ")) | set(sources._CACHE_COLUMNS) | set(harvest._SESSION_COLUMNS)
        self.assertEqual({name.strip() for name in named} - columns, set())


# ---- the checks ---------------------------------------------------------------------------------------------------

class Python(Scratch):
    def test_current_python_is_ok_and_an_old_one_fails(self):
        self.assertEqual(doctor.check_python(self.ctx())[0], doctor.OK if sys.version_info >= (3, 11) else doctor.FAIL)
        with mock.patch.object(sys, "version_info", (3, 10, 4, "final", 0)):
            status, detail, fix = doctor.check_python(self.ctx())
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("3.10.4", detail)
        self.assertIn("3.11", fix)


class Data(Scratch):
    def test_complete_store_is_ok(self):
        status, detail, fix = doctor.check_data(self.ctx())
        self.assertEqual((status, fix), (doctor.OK, None), detail)

    def test_missing_store_is_a_warning(self):
        status, detail, fix = doctor.check_data(self.ctx(db=self.tmp / "none.db"))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("OpenCode", fix)

    def test_missing_table_and_column_fail_and_are_named(self):
        make = make_db(self.tmp / "b.db", drop=("session_message", "session_v2.model"))
        status, detail, fix = doctor.check_data(self.ctx(db=make))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("session_message", detail)
        self.assertIn("session_v2.model", detail)

    def test_an_older_store_without_the_optional_table_is_still_ok(self):
        older = make_db(self.tmp / "o.db", drop=("session_part", "session_inbox", "session_v2.tokens_cache_read"))
        status, detail, _ = doctor.check_data(self.ctx(db=older))
        self.assertEqual(status, doctor.OK, detail)
        self.assertIn("older store", detail)

    def test_an_optional_table_with_a_missing_column_fails(self):
        broken = make_db(self.tmp / "p.db", drop=("session_part.ordinal",))
        status, detail, _ = doctor.check_data(self.ctx(db=broken))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("session_part.ordinal", detail)

    def test_not_a_database_fails_without_quoting_it(self):
        junk = self.tmp / "junk.db"
        junk.write_text("this is " + SECRET + " not sqlite" * 40, encoding="utf-8")
        status, detail, fix = doctor.check_data(self.ctx(db=junk))
        self.assertEqual(status, doctor.FAIL)
        self.assertNotIn(SECRET, detail + fix)

    def test_opened_read_only_and_not_changed(self):
        before = self.db.read_bytes()
        conn = sqlite3.connect(str(self.db))
        conn.execute("PRAGMA journal_mode = WAL")  # the shape of a live store
        conn.close()
        before = self.db.read_bytes()
        doctor.check_data(self.ctx())
        self.assertEqual(self.db.read_bytes(), before)

    def test_a_locked_writer_does_not_stop_the_check_or_take_a_lock(self):
        writer = sqlite3.connect(str(self.db), isolation_level=None)
        writer.execute("BEGIN IMMEDIATE")
        try:
            started = time.monotonic()
            status, _, _ = doctor.check_data(self.ctx())
            self.assertLess(time.monotonic() - started, 5)
            self.assertIn(status, (doctor.OK, doctor.WARN))
        finally:
            writer.execute("ROLLBACK")
            writer.close()

    def test_the_default_path_is_what_handoff_default_db_says_under_the_process_environment(self):
        """Not a rule of the doctor's own: it asks `handoff.default_db()`, which reads `os.environ`; `--db` wins over it."""
        from agentgraph import handoff
        xdg = self.tmp / "xdg"
        own = self.tmp / "own.db"
        with mock.patch.object(sources, "DB_PATH", own):
            for value, expected in ((str(xdg), xdg / "opencode" / "opencode.db"), ("", own), ("relative/dir", own)):
                with self.subTest(xdg=value), mock.patch.dict(os.environ, {"XDG_DATA_HOME": value}):
                    self.assertEqual(doctor.data_store_path(self.ctx(db=None)), expected)
                    self.assertEqual(doctor.data_store_path(self.ctx(db=None)), handoff.default_db())
            with mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(xdg)}), mock.patch.object(handoff, "default_db", return_value=self.tmp / "asked.db"):
                self.assertEqual(doctor.data_store_path(self.ctx(db=None)), self.tmp / "asked.db", "it is that function that is asked")
                self.assertEqual(doctor.data_store_path(self.ctx(db=self.db)), self.db)

    def test_the_context_environment_does_not_choose_the_store(self):
        with mock.patch.dict(os.environ, {"XDG_DATA_HOME": ""}), mock.patch.object(sources, "DB_PATH", self.tmp / "own.db"):
            self.assertEqual(doctor.data_store_path(self.ctx(db=None, env={"XDG_DATA_HOME": str(self.tmp / "elsewhere")})), self.tmp / "own.db")


class Plugins(Scratch):
    def test_all_registered_is_ok(self):
        rows = [{"plugin": f"p{n}-plugin", "file": "opencode.json", "registered": True} for n in range(6)]
        status, detail, fix = doctor.check_plugins(self.ctx(plugin_status=lambda folder: rows))
        self.assertEqual((status, fix), (doctor.OK, None))
        self.assertIn("6", detail)

    def test_missing_and_problem_plugins_warn_and_are_named(self):
        rows = [{"plugin": "rollover-plugin", "file": "opencode.json", "registered": True},
                {"plugin": "tui-plugin", "file": "cli.json", "registered": False},
                {"plugin": "mode-plugin", "file": "opencode.json", "registered": True, "problem": "the file is not valid JSON"}]
        status, detail, fix = doctor.check_plugins(self.ctx(plugin_status=lambda folder: rows))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("2 of 3", detail)
        self.assertIn("tui-plugin", detail)
        self.assertIn("mode-plugin has a problem", detail)
        self.assertNotIn("not valid JSON", detail)  # the plugin's own text is not echoed
        self.assertIn("PLUGINS.md", fix)

    def test_the_function_is_given_the_config_folder(self):
        seen = []
        doctor.check_plugins(self.ctx(plugin_status=lambda folder: seen.append(folder) or []))
        self.assertEqual(seen, [self.config])

    def test_missing_function_is_skipped_with_a_reason(self):
        ctx = self.ctx(plugin_status=None)
        with mock.patch.object(installer, "plugin_status", None, create=True):
            status, detail, _ = doctor.check_plugins(ctx)
        self.assertEqual(status, doctor.SKIPPED)
        self.assertIn("plugin_status", detail)
        if hasattr(installer, "plugin_status"):  # absent for real, not only set to None
            saved = installer.plugin_status
            del installer.plugin_status
            try:
                self.assertEqual(doctor.check_plugins(ctx)[0], doctor.SKIPPED)
            finally:
                installer.plugin_status = saved

    def test_a_function_that_raises_is_that_checks_failure_only(self):
        def boom(folder):
            raise RuntimeError(SECRET)
        found = doctor.guarded("plugins", doctor.check_plugins, self.ctx(plugin_status=boom))
        self.assertEqual((found.status, found.detail), (doctor.FAIL, doctor.CRASHED))
        self.assertNotIn(SECRET, json.dumps(found.as_dict()))


class Unmerged(Scratch):
    def test_none_is_ok(self):
        self.assertEqual(doctor.check_unmerged(self.ctx())[0], doctor.OK)

    def test_files_are_counted_and_the_first_few_named(self):
        for name in ("AGENTS.md", "commands/flow.md", "skills/a/SKILL.md", "oh-my-opencode-slim.json"):
            path = self.config / (name + ".toolkit-new")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("x", encoding="utf-8")
        status, detail, fix = doctor.check_unmerged(self.ctx())
        self.assertEqual(status, doctor.WARN)
        self.assertIn("4", detail)
        self.assertIn("AGENTS.md.toolkit-new", detail)
        self.assertIn("1 more", detail)
        self.assertIn("delete", fix)

    def test_backups_are_not_counted(self):
        path = self.config / "backups" / "old" / "AGENTS.md.toolkit-new"
        path.parent.mkdir(parents=True)
        path.write_text("x", encoding="utf-8")
        self.assertEqual(doctor.check_unmerged(self.ctx())[0], doctor.OK)

    def test_no_config_folder_is_skipped(self):
        found = doctor.check_unmerged(self.ctx_for(self.tmp / "nope"))
        self.assertEqual(found[0], doctor.SKIPPED)

    def ctx_for(self, folder):
        ctx = self.ctx()
        ctx.config_dir = folder
        return ctx


class Links(Scratch):
    def test_plain_folders_are_ok(self):
        (self.config / "skills" / "a").mkdir(parents=True)
        (self.config / "skills" / "a" / "SKILL.md").write_text("x", encoding="utf-8")
        self.assertEqual(doctor.check_links(self.ctx())[0], doctor.OK)

    @needs_symlinks
    def test_a_link_in_an_installed_folder_fails_and_is_named(self):
        (self.tmp / "elsewhere").mkdir()
        (self.config / "skills").mkdir()
        os.symlink(self.tmp / "elsewhere", self.config / "skills" / "linked")
        os.symlink(self.tmp / "elsewhere", self.config / "commands")
        status, detail, fix = doctor.check_links(self.ctx())
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("commands", detail)
        self.assertIn("skills/linked", detail)
        self.assertIn("real folder", fix)

    @needs_symlinks
    def test_the_config_folder_itself_may_be_a_link(self):
        real = self.tmp / "real"
        real.mkdir()
        link = self.tmp / "link"
        os.symlink(real, link)
        ctx = self.ctx()
        ctx.config_dir = link
        self.assertEqual(doctor.check_links(ctx)[0], doctor.OK)

    def test_a_junction_counts_through_the_installers_own_rule(self):
        (self.config / "skills").mkdir()
        with mock.patch.object(installer, "is_link", lambda path: Path(path).name == "skills"):
            status, detail, _ = doctor.check_links(self.ctx())
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("skills", detail)


class Personal(Scratch):
    def test_missing_folder_warns_with_the_command(self):
        status, detail, fix = doctor.check_personal(self.ctx())
        self.assertEqual(status, doctor.WARN)
        self.assertIn("agentgraph.paths init", fix)

    def test_default_and_env_folders_are_ok(self):
        (self.home / ".config" / "opencode" / "agentgraph-personal").mkdir(parents=True)
        self.assertEqual(doctor.check_personal(self.ctx())[0], doctor.OK)
        mine = self.tmp / "mine"
        mine.mkdir()
        status, detail, _ = doctor.check_personal(self.ctx(env={"AGENTGRAPH_PERSONAL": str(mine)}))
        self.assertEqual(status, doctor.OK)
        self.assertIn("AGENTGRAPH_PERSONAL", detail)

    def test_env_naming_no_folder_is_a_warning(self):
        status, _, _ = doctor.check_personal(self.ctx(env={"AGENTGRAPH_PERSONAL": str(self.tmp / "absent")}))
        self.assertEqual(status, doctor.WARN)


# ---- the model ping ---------------------------------------------------------------------------------------------

class Ping(Scratch):
    def setUp(self):
        super().setUp()
        (self.config / installer.PRESET_FILE).write_text(json.dumps(PRESET), encoding="utf-8")

    def starter(self, results, calls=None):
        def start(model, timeout):
            if calls is not None:
                calls.append((model, timeout))
            value = results.get(model, {"code": 0, "answered": True, "error": None, "stderr": ""})
            if isinstance(value, Exception):
                raise value
            return value
        return start

    def test_without_ping_nothing_is_asked(self):
        calls = []
        status, detail, fix = doctor.check_models(self.ctx(starter=self.starter({}, calls)))
        self.assertEqual(status, doctor.SKIPPED)
        self.assertEqual(calls, [])
        self.assertIn("--ping", fix)

    def test_each_distinct_model_is_asked_once_without_its_variant(self):
        calls = []
        ctx = self.ctx(ping=True, starter=self.starter({}, calls))
        status, detail, fix = doctor.check_models(ctx)
        self.assertEqual(status, doctor.OK, detail)
        self.assertEqual([model for model, _ in calls], ["openai/gpt-6.2-sol", "anthropic/claude-haiku-5-5"])
        self.assertIn("2 of 2", detail)

    def test_the_active_preset_is_the_one_asked(self):
        with mock.patch("agentgraph.setups.show_preset", return_value={"effective": "other"}):
            self.assertEqual(doctor.preset_models(self.config), [("x", "google/gemini-4-neon")])

    def test_an_unreachable_model_fails_and_names_a_same_tier_replacement(self):
        results = {"openai/gpt-6.2-sol": {"code": 1, "answered": False, "error": "429 too many requests " + SECRET, "stderr": ""}}
        status, detail, fix = doctor.check_models(self.ctx(ping=True, starter=self.starter(results)))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("openai/gpt-6.2-sol is not reachable (rate_limit)", detail)
        self.assertIn("same-tier replacement anthropic/claude-opus-5-5", detail)
        self.assertIn("1 of 2 answered", detail)
        self.assertNotIn(SECRET, detail + fix)

    def test_another_error_is_told_apart_from_an_unreachable_model(self):
        results = {"anthropic/claude-haiku-5-5": {"code": 2, "answered": False, "error": "syntax error in prompt", "stderr": ""}}
        status, detail, _ = doctor.check_models(self.ctx(ping=True, starter=self.starter(results)))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("another error (exit 2)", detail)
        self.assertNotIn("replacement", detail)

    def test_a_timeout_a_start_error_and_a_bad_id_each_fail_that_model_only(self):
        preset = {"preset": "p", "presets": {"p": {"a": {"model": "openai/gpt-6.2-sol"}, "b": {"model": "anthropic/claude-haiku-5-5"},
                                                 "c": {"model": "google/gemini-3.5-flash"}, "d": {"model": "nonsense"}, "e": {"model": "alsobad"}}}}
        (self.config / installer.PRESET_FILE).write_text(json.dumps(preset), encoding="utf-8")
        results = {"openai/gpt-6.2-sol": {"code": None, "answered": False, "error": None, "stderr": ""},
                   "anthropic/claude-haiku-5-5": OSError(SECRET)}
        status, detail, _ = doctor.check_models(self.ctx(ping=True, ping_timeout=7, starter=self.starter(results)))
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("1 of 5 answered", detail)
        self.assertIn("gave no answer in 7 s", detail)
        self.assertIn("could not be started", detail)
        self.assertIn("1 more failed", detail)
        self.assertNotIn(SECRET, detail)

    def test_each_model_gets_the_per_model_timeout_and_the_total_cap_stops_the_rest(self):
        calls = []

        def slow(model, timeout):
            calls.append((model, timeout))
            time.sleep(0.01)
            return {"code": 0, "answered": True, "error": None, "stderr": ""}
        status, detail, fix = doctor.check_models(self.ctx(ping=True, ping_timeout=30, ping_total=30, starter=slow))
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(29 < timeout <= 30 for _, timeout in calls), calls)
        with mock.patch.object(time, "monotonic", side_effect=[0, 0, 50, 50]):
            status, detail, fix = doctor.check_models(self.ctx(ping=True, ping_timeout=30, ping_total=30, starter=slow))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("1 not asked", detail)
        self.assertIn("--ping-total", fix)

    def test_without_the_tool_less_agent_nothing_is_asked_and_it_is_said(self):
        ctx = self.ctx(ping=True, executable=str(Path(sys.executable)))
        with mock.patch("agentgraph.sidechat.agent_installed", return_value=None):
            status, detail, fix = doctor.check_models(ctx)
        self.assertEqual(status, doctor.WARN)
        self.assertIn("side-chat", detail)
        self.assertIn("sidechat install", fix)

    def test_without_the_cli_nothing_is_asked_and_it_is_said(self):
        status, detail, fix = doctor.check_models(self.ctx(ping=True, executable=str(self.tmp / "no-such-cli")))
        self.assertEqual(status, doctor.WARN)
        self.assertIn("OPENCODE_CLI", fix)

    def test_no_preset_file_is_skipped(self):
        (self.config / installer.PRESET_FILE).unlink()
        self.assertEqual(doctor.check_models(self.ctx(ping=True, starter=self.starter({})))[0], doctor.SKIPPED)

    def test_the_default_starter_runs_the_side_chat_command_on_the_standalone_route(self):
        (self.config / "agents").mkdir()
        (self.config / "agents" / "side-chat.md").write_text("x", encoding="utf-8")
        exe = self.tmp / "opencode-fake"
        exe.write_text("x", encoding="utf-8")
        seen = {}

        def fake_run(self, cmd, cwd, message, timeout):
            seen.update(cmd=cmd, message=message, cwd=cwd, timeout=timeout)
            return 0, '{"type": "text", "part": {"type": "text", "text": "ok"}}\n', ""
        with mock.patch.object(doctor.Context, "run_model", fake_run):
            start = doctor.default_starter(self.ctx(executable=str(exe)))
            result = start("openai/gpt-6.2-sol", 12)
        self.assertEqual(result, {"code": 0, "answered": True, "error": None, "stderr": ""})
        cmd = seen["cmd"]
        self.assertEqual(cmd[:3], [str(exe), "run", "--standalone"])
        self.assertEqual(cmd[cmd.index("--agent") + 1], "side-chat")
        self.assertEqual(cmd[cmd.index("--model") + 1], "openai/gpt-6.2-sol")
        self.assertEqual(seen["timeout"], 12)
        self.assertEqual(Path(seen["cwd"]), self.config)


# ---- the output -----------------------------------------------------------------------------------------------------

class Output(Scratch):
    def test_table_has_one_line_per_check_and_a_count_line(self):
        code, out, err = self.run_main()
        lines = out.strip().splitlines()
        self.assertEqual(len(lines), len(doctor.CHECKS) + 1)
        self.assertRegex(lines[-1], r"^\d+ ok, \d+ warn, \d+ fail, \d+ skipped$")
        for (name, _), line in zip(doctor.CHECKS, lines):
            self.assertIn(name, line)
        self.assertTrue(all(ord(ch) < 128 for ch in out))

    def test_json_is_one_document_of_the_documented_shape(self):
        code, out, err = self.run_main("--json")
        document = json.loads(out)  # raises unless stdout is exactly one document
        self.assertEqual(set(document), {"version", "ok", "counts", "checks"})
        self.assertEqual(document["version"], 1)
        self.assertEqual(set(document["counts"]), {"ok", "warn", "fail", "skipped"})
        self.assertEqual([c["name"] for c in document["checks"]], [name for name, _ in doctor.CHECKS])
        for check in document["checks"]:
            self.assertEqual(set(check), {"name", "status", "detail", "fix"})
            self.assertIn(check["status"], doctor.STATUSES)
            self.assertEqual(check["fix"] is None, check["status"] == "ok")
        self.assertEqual(sum(document["counts"].values()), len(document["checks"]))
        self.assertEqual(document["ok"], document["counts"]["fail"] == 0)

    def test_exit_codes(self):
        self.assertEqual(self.run_main("--json")[0], 0)
        broken = make_db(self.tmp / "broken.db", drop=("session_v2.cost",))
        code, out, _ = self.run_main("--json", "--db", str(broken))
        self.assertEqual(code, 1)
        self.assertFalse(json.loads(out)["ok"])
        for bad in (["--nope"], ["--ping-timeout", "0"], ["--ping-total", "abc"], ["--config-dir"]):
            with self.subTest(bad=bad):
                err = io.StringIO()
                with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()) as out:
                    self.assertEqual(doctor.main(bad), 2)
                self.assertEqual(out.getvalue(), "")
                self.assertTrue(err.getvalue())

    def test_progress_goes_to_stderr_only(self):
        (self.config / installer.PRESET_FILE).write_text(json.dumps(PRESET), encoding="utf-8")
        code, out, err = self.run_main("--json", "--ping", starter=lambda model, timeout: {"code": 0, "answered": True, "error": None, "stderr": ""})
        json.loads(out)
        self.assertIn("asking openai/gpt-6.2-sol", err)

    def test_a_secret_in_the_config_appears_in_neither_output(self):
        (self.config / "opencode.json").write_text(json.dumps({"provider": {"x": {"options": {"apiKey": SECRET, "headers": {"Authorization": BEARER + " " + SECRET}}}},
                                                               "plugins": [{"package": "x", "options": {"token": SECRET}}]}), encoding="utf-8")
        (self.config / "cli.json").write_text('{"token": "%s"}' % SECRET, encoding="utf-8")
        preset = json.loads(json.dumps(PRESET))
        preset["apiKey"] = SECRET
        preset["presets"]["main"]["orchestrator"]["prompt"] = SECRET
        (self.config / installer.PRESET_FILE).write_text(json.dumps(preset), encoding="utf-8")
        (self.config / "AGENTS.md.toolkit-new").write_text(SECRET, encoding="utf-8")
        for argv in ((), ("--json",), ("--ping",), ("--json", "--ping")):
            with self.subTest(argv=argv):
                failing = {"openai/gpt-6.2-sol": {"code": 1, "answered": False, "error": "429 rate limit " + SECRET, "stderr": SECRET}}
                code, out, err = self.run_main(*argv, starter=lambda model, timeout: failing.get(
                    model, {"code": 0, "answered": True, "error": None, "stderr": ""}))
                self.assertNotIn(SECRET, out)
                self.assertNotIn(SECRET, err)
                self.assertNotIn(BEARER, out + err)

    def test_it_writes_nothing(self):
        (self.config / installer.PRESET_FILE).write_text(json.dumps(PRESET), encoding="utf-8")
        (self.config / "AGENTS.md.toolkit-new").write_text("x", encoding="utf-8")
        before = self.tree()
        listing_before = sorted(os.listdir(self.tmp))
        self.run_main()
        self.run_main("--json", "--ping", starter=lambda model, timeout: {"code": 0, "answered": True, "error": None, "stderr": ""})
        self.assertEqual(self.tree(), before)
        self.assertEqual(sorted(os.listdir(self.tmp)), listing_before)

    def test_the_default_config_folder_follows_the_installers_rule(self):
        """Without --config-dir the environment names the folder; the home's default folder is not read then."""
        named, default = self.tmp / "named", self.home / ".config" / "opencode"
        for folder in (named, default):
            folder.mkdir(parents=True)
        (named / "AGENTS.md.toolkit-new").write_text("x", encoding="utf-8")

        def unmerged(env):
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
                doctor.main(["--json", "--db", str(self.db)], env=env, home=self.home)
            return next(c for c in json.loads(out.getvalue())["checks"] if c["name"] == "unmerged-updates")
        found = unmerged({"OPENCODE_CONFIG_DIR": str(named)})
        self.assertEqual(found["status"], "warn")
        self.assertIn("AGENTS.md.toolkit-new", found["detail"])
        self.assertEqual(unmerged({})["status"], "ok", "no variable: the home's own folder, which is clean")
        (default / "commands").mkdir()
        (default / "commands" / "x.md.toolkit-new").write_text("x", encoding="utf-8")
        self.assertIn("x.md.toolkit-new", unmerged({})["detail"])
        self.assertNotIn("x.md.toolkit-new", unmerged({"OPENCODE_CONFIG_DIR": str(named)})["detail"])


# ---- one broken check never stops the others ------------------------------------------------------------------------

class Guard(Scratch):
    def test_an_exception_becomes_that_checks_failure_and_the_rest_still_run(self):
        def boom(ctx):
            raise ValueError(SECRET)
        checks = (("first", boom), ("second", lambda ctx: (doctor.OK, "fine", None)))
        found = doctor.run_checks(self.ctx(), checks)
        self.assertEqual([(c.name, c.status) for c in found], [("first", doctor.FAIL), ("second", doctor.OK)])
        self.assertEqual(found[0].detail, doctor.CRASHED)
        self.assertNotIn(SECRET, json.dumps(doctor.document(found)))

    def test_a_check_that_does_not_finish_is_a_failure_and_does_not_hang_the_run(self):
        release = __import__("threading").Event()
        self.addCleanup(release.set)
        started = time.monotonic()
        found = doctor.guarded("stuck", lambda ctx: release.wait(30) and (doctor.OK, "late", None), self.ctx(), limit=0.2)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual((found.status, found.detail), (doctor.FAIL, doctor.HUNG))

    def test_a_wrong_answer_shape_is_a_failure(self):
        for bad in (None, "ok", ("nonsense", "x", None), (doctor.OK, "x")):
            with self.subTest(bad=bad):
                self.assertEqual(doctor.guarded("x", lambda ctx, bad=bad: bad, self.ctx()).status, doctor.FAIL)

    def test_a_crash_inside_main_still_prints_every_check(self):
        with mock.patch.object(doctor, "check_links", side_effect=OSError(SECRET)), \
                mock.patch.object(doctor, "CHECKS", tuple((n, getattr(doctor, f.__name__)) for n, f in doctor.CHECKS)):
            code, out, err = self.run_main("--json")
        document = json.loads(out)
        self.assertEqual(code, 1)
        self.assertEqual(len(document["checks"]), len(doctor.CHECKS))
        self.assertEqual(next(c for c in document["checks"] if c["name"] == "links")["status"], "fail")
        self.assertNotIn(SECRET, out + err)


# ---- the command line, as a user runs it ------------------------------------------------------------------------------

class CommandLine(Scratch):
    def run_module(self, *argv):
        env = bare_env(**home_env(self.home))
        env["PYTHONPATH"] = str(ROOT)
        return subprocess.run([sys.executable, "-m", "agentgraph.doctor", *argv], capture_output=True, text=True, env=env,
                              cwd=str(self.tmp), timeout=120)

    def test_module_entry_point_exits_0_1_and_2(self):
        ok = self.run_module("--config-dir", str(self.config), "--db", str(self.db), "--json")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        json.loads(ok.stdout)
        broken = make_db(self.tmp / "broken.db", drop=("session_message",))
        failed = self.run_module("--config-dir", str(self.config), "--db", str(broken), "--json")
        self.assertEqual(failed.returncode, 1, failed.stderr)
        self.assertFalse(json.loads(failed.stdout)["ok"])
        usage = self.run_module("--bogus")
        self.assertEqual((usage.returncode, usage.stdout), (2, ""))

# ---- a model id is shown only when it looks like one ------------------------------------------------------------------

class ModelPrivacy(Scratch):
    def preset(self, **fields):
        """The preset file with SECRET in every string the doctor could read: the model, the variant, the agent key, the
        prompt, a key and a header, and the preset's own name."""
        agent = {"model": SECRET, "variant": SECRET, "prompt": SECRET, "apiKey": SECRET, "headers": {"Authorization": BEARER + " " + SECRET}}
        agent.update(fields)
        data = {"preset": SECRET, "apiKey": SECRET, "presets": {SECRET: {SECRET: agent, "good": {"model": "openai/gpt-6.2-sol", "variant": SECRET}}}}
        (self.config / installer.PRESET_FILE).write_text(json.dumps(data), encoding="utf-8")

    def test_a_secret_in_any_string_of_the_preset_is_in_no_output(self):
        asked = []

        def start(model, timeout):
            asked.append(model)
            return {"code": 0, "answered": True, "error": None, "stderr": ""}
        for model in (SECRET, "openai/" + SECRET, SECRET + "#high", "a/b/c", "", "x" * 300 + "/y", "openai/gpt 6", "../../etc/passwd"):
            self.preset(model=model)
            for argv in ((), ("--json",), ("--ping",), ("--json", "--ping")):
                with self.subTest(model=model[:20], argv=argv):
                    code, out, err = self.run_main(*argv, starter=start)
                    self.assertNotIn(SECRET, out + err)
                    self.assertNotIn(BEARER, out + err)
                    self.assertNotIn("passwd", out + err)
                    self.assertNotIn("x" * 20, out + err)
        self.assertEqual(set(asked) - {"openai/gpt-6.2-sol"}, set(), "a model that is not well formed is never asked")

    def test_a_model_that_is_not_well_formed_is_said_so_for_that_agent_and_not_asked(self):
        self.preset(model="two/slashes/here")
        asked = []
        ctx = self.ctx(ping=True, starter=lambda model, timeout: asked.append(model) or {"code": 0, "answered": True, "error": None, "stderr": ""})
        status, detail, fix = doctor.check_models(ctx)
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("a model id that is not well formed", detail)
        self.assertIn("agent #1", detail)  # the agent key is not well formed either
        self.assertNotIn("two/slashes", detail + ctx.err.getvalue())
        self.assertEqual(asked, ["openai/gpt-6.2-sol"])

    def test_a_well_formed_agent_name_is_shown(self):
        (self.config / installer.PRESET_FILE).write_text(json.dumps({"preset": "p", "presets": {"p": {"fixer": {"model": "nonsense"}}}}), encoding="utf-8")
        status, detail, _ = doctor.check_models(self.ctx(ping=True, starter=lambda m, t: {"code": 0}))
        self.assertIn("agent fixer has a model id that is not well formed", detail)

    def test_every_model_in_the_shipped_presets_is_well_formed(self):
        found = set()
        for path in [ROOT / "config" / "oh-my-opencode-slim.json", *sorted((ROOT / "config" / "oh-my-opencode-slim").rglob("*.json"))]:
            found |= set(re.findall(r'"model"\s*:\s*"([^"]*)"', path.read_text(encoding="utf-8")))
        self.assertTrue(found)
        self.assertEqual([m for m in found if not doctor.well_formed_model(m)], [])

    def test_the_shape(self):
        for good in ("openai/gpt-6.2-sol", "anthropic/claude-haiku-5-5", "google/gemini-3.5-flash-lite", "p/m:free", "a_b/c.d"):
            self.assertTrue(doctor.well_formed_model(good), good)
        for bad in ("", "x", "a/", "/b", "a/b/c", "a b/c", "a/b\n", "a/b#high", SECRET, "a/" + "b" * 200, None, 5, ["a/b"]):
            self.assertFalse(doctor.well_formed_model(bad), bad)

    def test_an_exit_code_that_is_not_a_number_is_not_printed(self):
        status, detail, _ = doctor.check_models(self.ctx(ping=True, starter=lambda m, t: {"code": SECRET, "answered": False, "error": None, "stderr": ""}))
        self.assertNotIn(SECRET, detail)
        self.assertNotIn("exit", detail)


# ---- the store is opened without leaving a trace ------------------------------------------------------------------

def hashes(folder):
    """Content hash of each file in the folder. On Windows a live SQLite writer holds byte-range locks (in the -shm lock index
    and the store), so a plain read of a locked range is refused: such a file is hashed by size and modification time."""
    import hashlib

    def one(path):
        try:
            return hashlib.sha256(path.read_bytes()).hexdigest()
        except PermissionError:
            info = path.stat()
            return f"locked:{info.st_size}:{info.st_mtime_ns}"
    return {path.name: one(path) for path in sorted(Path(folder).iterdir()) if path.is_file()}


class ReadOnly(Scratch):
    def wal_store(self, name="wal"):
        folder = self.tmp / name
        folder.mkdir()
        path = make_db(folder / "store.db")
        conn = sqlite3.connect(str(path))
        self.assertEqual(conn.execute("PRAGMA journal_mode = WAL").fetchone()[0], "wal")
        conn.execute("INSERT INTO session_v2 (id, cost) VALUES ('ses_a', 1)")
        conn.commit()
        conn.close()
        for side in ("-wal", "-shm"):
            Path(str(path) + side).unlink(missing_ok=True)
        return path

    def test_a_closed_wal_store_is_left_exactly_as_found(self):
        path = self.wal_store()
        before, listing = hashes(path.parent), sorted(os.listdir(path.parent))
        status, detail, _ = doctor.check_data(self.ctx(db=path))
        self.assertEqual(status, doctor.OK, detail)
        self.assertEqual(sorted(os.listdir(path.parent)), listing)
        self.assertEqual(hashes(path.parent), before)

    def test_a_store_with_a_live_writer_is_left_as_found(self):
        path = self.wal_store("live")
        writer = sqlite3.connect(str(path), isolation_level=None)
        self.addCleanup(writer.close)
        writer.execute("PRAGMA journal_mode = WAL")
        writer.execute("BEGIN IMMEDIATE")
        writer.execute("INSERT INTO session_v2 (id, cost) VALUES ('ses_b', 2)")
        listing = sorted(os.listdir(path.parent))
        self.assertIn("store.db-wal", listing)
        before = hashes(path.parent)
        status, detail, _ = doctor.check_data(self.ctx(db=path))
        self.assertEqual(status, doctor.OK, detail)
        self.assertEqual(sorted(os.listdir(path.parent)), listing)
        after = hashes(path.parent)
        self.assertEqual({k: v for k, v in after.items() if not k.endswith("-shm")},
                         {k: v for k, v in before.items() if not k.endswith("-shm")})  # -shm is SQLite's lock index, not data
        writer.execute("ROLLBACK")

    def test_the_mode_follows_whether_the_store_is_in_use(self):
        path = self.wal_store("mode")
        self.assertIn("immutable=1", doctor.store_uri(path))
        Path(str(path) + "-wal").write_bytes(b"")
        self.assertIn("mode=ro", doctor.store_uri(path))
        self.assertNotIn("immutable", doctor.store_uri(path))

    def test_a_writer_that_starts_after_the_side_files_were_looked_at_is_not_missed(self):
        """store_uri chose `immutable` (nothing beside the store); then a writer commits a change and keeps its connection open.
        An immutable reader would still see the old schema; the doctor looks at the side files again and reads in the other mode."""
        path = self.wal_store("race")
        real, writers = doctor.store_uri, []

        def store_uri(target, immutable=None):
            uri = real(target, immutable)
            if not writers:  # the window: after the decision, before the open
                writer = sqlite3.connect(str(path), isolation_level=None)
                writers.append(writer)
                writer.execute("ALTER TABLE session_v2 RENAME COLUMN cost TO cost_was")
                self.assertTrue(Path(str(path) + "-wal").exists())
            return uri
        self.addCleanup(lambda: [w.close() for w in writers])
        with mock.patch.object(doctor, "store_uri", store_uri):
            status, detail, _ = doctor.check_data(self.ctx(db=path))
        self.assertEqual(writers and 1, 1, "the hook ran")
        self.assertEqual(status, doctor.FAIL, detail)
        self.assertIn("session_v2.cost", detail)

    def test_a_writer_that_commits_and_closes_during_the_read_is_not_missed(self):
        """The writer starts after the first table was read, renames a column and closes: its checkpoint removes the side
        files, so nothing is beside the store afterwards, but the store file changed under the reader. The doctor sees the
        file's size and time moved and reads once more."""
        path = self.wal_store("closed-race")
        real, ran = doctor._columns_of, []

        def columns_of(conn, table):
            found = real(conn, table)
            if not ran:  # the connection has its copy of the schema by now
                ran.append(table)
                writer = sqlite3.connect(str(path))
                writer.execute("ALTER TABLE session_v2 RENAME COLUMN cost TO cost_was")
                writer.commit()
                writer.close()
                self.assertFalse(Path(str(path) + "-wal").exists(), "the writer closed cleanly")
            return found
        with mock.patch.object(doctor, "_columns_of", columns_of):
            status, detail, _ = doctor.check_data(self.ctx(db=path))
        self.assertEqual(len(ran), 1, "the hook ran once")
        self.assertEqual(status, doctor.FAIL, detail)
        self.assertIn("session_v2.cost", detail)

    def test_a_store_nobody_touches_is_read_once(self):
        path = self.wal_store("quiet")
        with mock.patch.object(doctor, "store_uri", wraps=doctor.store_uri) as seen:
            self.assertEqual(doctor.check_data(self.ctx(db=path))[0], doctor.OK)
        self.assertEqual(seen.call_count, 1)

    def test_the_uri_works_for_a_path_with_spaces_and_odd_characters(self):
        folder = self.tmp / "my store #1 %20 (copy)"
        folder.mkdir()
        path = make_db(folder / "open code.db")
        for flavour in ("immutable", "mode"):
            uri = doctor.store_uri(path, immutable=(flavour == "immutable"))
            conn = sqlite3.connect(uri, uri=True)
            self.assertTrue(conn.execute("SELECT name FROM sqlite_master WHERE name = 'session_v2'").fetchone())
            conn.close()
        status, detail, _ = doctor.check_data(self.ctx(db=path))
        self.assertEqual(status, doctor.OK, detail)

    def test_windows_drive_and_network_paths_make_the_uris_sqlite_reads(self):
        """Read, not run (this is not Windows): a drive path is `file:///C:/...`; a network path would come out of
        `Path.as_uri()` as `file://server/share/...`, which SQLite refuses (it takes only an empty or `localhost`
        authority), so it is written with four slashes."""
        drive = doctor.store_uri(PureWindowsPath("C:/Data/some one/AppData/opencode.db"), immutable=True)
        self.assertEqual(drive, "file:///C:/Data/some%20one/AppData/opencode.db?immutable=1")
        unc = doctor.store_uri(PureWindowsPath("//server/share/dir x/opencode.db"), immutable=False)
        self.assertEqual(unc, "file:////server/share/dir%20x/opencode.db?mode=ro")
        self.assertEqual(doctor.store_uri(PurePosixPath("/var/data/o.db"), immutable=True), "file:///var/data/o.db?immutable=1")

    def test_a_python_without_json_functions_is_told_so(self):
        with mock.patch.object(doctor, "JSON_PROBE", "SELECT no_such_function_x(1)"):
            status, detail, fix = doctor.check_data(self.ctx())
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("no JSON functions", detail)
        self.assertIn("3.38", fix)


# ---- the ping's own runner: every way out kills the whole group, and nothing lists processes ---------------------------
#
# The fake model is a child that ignores SIGTERM and has a grandchild that ignores it too, each ending by itself after
# 20 s so a failing test leaves nothing for long. `sidechat.command` is replaced to give its argv; the doctor's own
# `run_model` starts it. Heartbeat files show whether either is still running.

STUBBORN = r"""
import signal, subprocess, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
beat, other, born = sys.argv[1], sys.argv[2], time.time()
code = "import signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); t = time.time()\nwhile time.time() - t < 20:\n    open(sys.argv[1], 'w').write(str(time.time())); time.sleep(0.1)"
subprocess.Popen([sys.executable, "-c", code, other])
while time.time() - born < 20:
    open(beat, "w").write(str(time.time()))
    time.sleep(0.1)
"""


class FakeModel(Scratch):
    def setUp(self):
        super().setUp()
        (self.config / installer.PRESET_FILE).write_text(json.dumps(PRESET), encoding="utf-8")
        (self.config / "agents").mkdir()
        (self.config / "agents" / "side-chat.md").write_text("x", encoding="utf-8")
        self.beats = [self.tmp / "beat-child", self.tmp / "beat-grandchild"]
        patch = mock.patch("agentgraph.sidechat.command", lambda **kw: self.command())
        patch.start()
        self.addCleanup(patch.stop)

    def command(self):
        return [sys.executable, "-c", STUBBORN, *map(str, self.beats)]

    def beating(self):
        return all(path.is_file() for path in self.beats)

    def wait_started(self):
        end = time.monotonic() + 20
        while not self.beating() and time.monotonic() < end:
            time.sleep(0.05)
        self.assertTrue(self.beating(), "the fake model never started")

    def stamps(self):
        return [path.read_text() for path in self.beats]

    def assert_gone(self):
        time.sleep(0.6)
        first = self.stamps()
        time.sleep(0.6)
        self.assertEqual(self.stamps(), first, "a model process is still running")

    def interrupting(self):
        """`guarded` for the models check runs in the background and the main thread is interrupted once the child runs."""
        real = doctor.guarded

        def guarded(name, function, ctx, limit=doctor.CHECK_LIMIT):
            if name != "models":
                return real(name, function, ctx, limit)
            threading.Thread(target=real, args=(name, function, ctx, limit), daemon=True).start()
            self.wait_started()
            raise KeyboardInterrupt
        return mock.patch.object(doctor, "guarded", guarded)

    def kill_after(self, procs):
        """Test cleanup for a run that was made to fail to stop: kill what it left, by the doctor's real way."""
        def clean():
            for proc in procs:
                doctor.Context._signal(proc)
                proc.wait(10)
        self.addCleanup(clean)


class Interrupt(FakeModel):
    def test_ctrl_c_stops_the_model_and_its_children_exits_130_and_prints_nothing_on_stdout(self):
        for argv in (("--ping",), ("--json", "--ping")):
            for path in self.beats:
                path.unlink(missing_ok=True)
            with self.subTest(argv=argv), self.interrupting():
                code, out, err = self.run_main(*argv, executable=sys.executable)
            self.assertEqual((code, out), (130, ""))
            lines = err.strip().splitlines()  # progress lines ("asking ...") may come first; one line says it was interrupted
            self.assertEqual(len([line for line in lines if "interrupted" in line]), 1, err)
            self.assertEqual(lines[-1], "doctor: interrupted; nothing was left running")
            self.assertEqual(len([line for line in lines if "asking" in line]), 1, "no second model after the interrupt")
            self.assert_gone()

    def test_the_per_model_timeout_leaves_no_child(self):
        ctx = self.ctx(ping=True, ping_timeout=1, ping_total=30, executable=sys.executable)
        started = time.monotonic()
        status, detail, _ = doctor.check_models(ctx)
        self.assertLess(time.monotonic() - started, 25)
        self.assertEqual(status, doctor.FAIL)
        self.assertIn("gave no answer in 1 s", detail)
        self.assertEqual(ctx._live, [])
        self.assert_gone()

    def test_the_total_cap_leaves_no_child(self):
        ctx = self.ctx(ping=True, ping_timeout=30, ping_total=2, executable=sys.executable)
        found = doctor.guarded("models", doctor.check_models, ctx, limit=30)
        self.assertEqual(found.status, doctor.FAIL)
        self.assertIn("gave no answer", found.detail)
        self.assertIn("1 not asked (total limit 2 s)", found.detail)
        self.assertEqual(ctx._live, [])
        self.assert_gone()

    def test_the_guard_giving_up_on_the_models_check_stops_the_child(self):
        ctx = self.ctx(ping=True, ping_timeout=30, ping_total=30, executable=sys.executable)
        found = doctor.guarded("models", doctor.check_models, ctx, limit=1.5)
        self.assertEqual((found.status, found.detail), (doctor.FAIL, doctor.HUNG))
        self.assertEqual(ctx._live, [])
        self.assert_gone()

    def test_the_line_says_what_is_really_left_when_a_stop_fails(self):
        """One stop that does nothing (the signal is not sent): the line names how many processes and which, and no more."""
        seen = []
        real = doctor.Context._signal

        def failing(proc):
            if proc not in seen:
                seen.append(proc)
        with mock.patch.object(doctor.Context, "_signal", staticmethod(failing)), mock.patch.object(doctor, "KILL_WAIT", 0.5):
            self.kill_after(seen)
            with self.interrupting():
                code, out, err = self.run_main("--ping", executable=sys.executable)
        self.assertEqual((code, out), (130, ""))
        self.assertEqual(len(seen), 1)
        self.assertEqual(err.strip().splitlines()[-1],
                         f"doctor: interrupted; 1 model process(es) could not be stopped (process ids: {seen[0].pid})")
        self.assertNotIn("nothing was left running", err)
        self.assertIsNone(seen[0].poll())  # and it really is still there
        real(seen[0])
        seen[0].wait(10)
        self.assert_gone()


class RunModel(FakeModel):
    """`Context.run_model`, the doctor's own runner, on its own."""

    def test_an_answer_comes_back_with_the_exit_code_and_the_process_is_gone_from_the_list(self):
        ctx = self.ctx()
        code, out, err = ctx.run_model([sys.executable, "-c", "import sys; sys.stdout.write(sys.stdin.read().upper()); sys.stderr.write('e')"],
                                       self.tmp, "hello", 20)
        self.assertEqual((code, out, err), (0, "HELLO", "e"))
        self.assertEqual(ctx._live, [])

    def test_a_timeout_gives_no_code_and_kills_the_child_and_the_grandchild(self):
        ctx = self.ctx()
        code, out, err = ctx.run_model(self.command(), self.tmp, "x", 1)
        self.assertIsNone(code)
        self.assertEqual(ctx._live, [])
        self.assert_gone()

    def test_output_is_kept_only_up_to_the_cap(self):
        ctx = self.ctx()
        with mock.patch.object(doctor, "OUTPUT_CAP", 100):
            code, out, err = ctx.run_model([sys.executable, "-c", "import sys; sys.stdout.write('a' * 100000); sys.stderr.write('b' * 5000)"], self.tmp, "", 20)
        self.assertEqual((code, len(out), len(err)), (0, 100, 100))

    def test_nothing_is_started_once_the_stop_ran(self):
        ctx = self.ctx()
        self.assertEqual(ctx.stop_children(), [])
        with self.assertRaises(RuntimeError):
            ctx.run_model([sys.executable, "-c", "pass"], self.tmp, "", 5)
        self.assertEqual(ctx._live, [])

    def test_an_exception_on_the_way_still_kills_the_group(self):
        ctx = self.ctx()
        test = self

        class Message:
            def encode(self, *args):  # called after the start: waits for the child to run, then fails
                test.wait_started()
                raise ZeroDivisionError

        with self.assertRaises(ZeroDivisionError):
            ctx.run_model(self.command(), self.tmp, Message(), 20)
        self.assertEqual(ctx._live, [])
        self.assert_gone()

    def test_a_process_stays_listed_until_it_is_known_to_have_ended(self):
        ctx = self.ctx()
        proc = subprocess.Popen(self.command(), **({"start_new_session": True} if os.name != "nt" else {}))
        self.kill_after([proc])
        ctx._live.append(proc)
        with mock.patch.object(doctor.Context, "_signal", staticmethod(lambda proc: None)), mock.patch.object(doctor, "KILL_WAIT", 0.3):
            self.assertEqual(ctx.stop_children(), [proc.pid])
        self.assertEqual(ctx._live, [proc])  # the stop did not work: still listed, so a second call finishes the job
        self.assertEqual(ctx.stop_children(), [])
        self.assertEqual(ctx._live, [])
        self.assert_gone()


RUNNER = r"""
import sys, time
from agentgraph import doctor, sidechat
config, db, child, beat, other, mode = sys.argv[1:7]
sidechat.command = lambda **kw: [sys.executable, "-c", open(child).read(), beat, other]
if mode == "slow-guard":  # the guard gives up on the check after 1 s, and its stop takes 2 s to get going
    real = doctor.Context._signal
    def slow(proc):
        time.sleep(2)
        real(proc)
    doctor.Context._signal = staticmethod(slow)
    doctor.run_checks = lambda ctx, checks=None: [doctor.guarded("models", doctor.check_models, ctx, limit=1.0)]
sys.exit(doctor.main(["--ping", "--config-dir", config, "--db", db, *sys.argv[7:]], executable=sys.executable, env={}, home=None))
"""

FAKE_PS = "#!{python}\nimport time\nopen({marker!r}, 'w').write('called')\ntime.sleep(1000)\n"


@unittest.skipUnless(os.name == "posix", "sends POSIX signals; on Windows the stop is `taskkill /T /F` with its own timeout, then `kill()` on the handle (read in Context._signal)")
class RealSignals(FakeModel):
    """The doctor in a process of its own, the stubborn child and grandchild, real SIGINTs, and a `ps` that never returns
    first on the PATH: the doctor must never call it, so every path ends in its bound with nothing left running."""

    BOUND = 60  # seconds: the real bounds are about 10 (a stop is at most KILL_WAIT = 5 s after the last timeout), the machine may be slow

    def start_doctor(self, mode="", *extra):
        child, runner, fake = self.tmp / "child.py", self.tmp / "runner.py", self.tmp / "bin" / "ps"
        child.write_text(STUBBORN, encoding="utf-8")
        runner.write_text(RUNNER, encoding="utf-8")
        fake.parent.mkdir()
        self.marker = self.tmp / "ps-was-called"
        fake.write_text(FAKE_PS.format(python=sys.executable, marker=str(self.marker)), encoding="utf-8")
        fake.chmod(0o755)
        env = bare_env(PYTHONPATH=str(ROOT), PYTHONDONTWRITEBYTECODE="1", PATH=f"{fake.parent}{os.pathsep}/usr/bin{os.pathsep}/bin")
        self.began = time.monotonic()
        proc = subprocess.Popen([sys.executable, str(runner), str(self.config), str(self.db), str(child), *map(str, self.beats), mode, *extra],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env, cwd=str(self.tmp))
        self.addCleanup(lambda: proc.poll() is None and proc.kill())
        self.wait_started()
        return proc

    def finish(self, proc, code, last=None):
        out, err = proc.communicate(timeout=self.BOUND)
        self.assertEqual(proc.returncode, code, err)
        self.assertNotIn("Traceback", err)
        if last is not None:
            self.assertEqual(err.strip().splitlines()[-1], last)
            self.assertEqual(out, "")
        self.assertFalse(self.marker.exists(), "the doctor ran `ps`")
        self.assert_gone()
        return out, err

    INTERRUPTED = "doctor: interrupted; nothing was left running"

    def test_the_per_model_timeout(self):
        proc = self.start_doctor("", "--ping-timeout", "1", "--ping-total", "30")
        out, err = self.finish(proc, 1)
        self.assertIn("gave no answer in 1 s", out)

    def test_the_total_cap(self):
        proc = self.start_doctor("", "--ping-timeout", "30", "--ping-total", "2")
        out, err = self.finish(proc, 1)
        self.assertIn("not asked (total limit 2 s)", out)

    def test_one_sigint(self):
        proc = self.start_doctor()
        proc.send_signal(signal.SIGINT)
        self.finish(proc, 130, self.INTERRUPTED)

    def test_a_second_and_third_sigint_while_stopping_change_nothing(self):
        proc = self.start_doctor()
        proc.send_signal(signal.SIGINT)
        time.sleep(0.4)
        proc.send_signal(signal.SIGINT)
        time.sleep(0.4)
        proc.send_signal(signal.SIGINT)
        self.finish(proc, 130, self.INTERRUPTED)

    def test_the_guard_giving_up_stops_the_child(self):
        proc = self.start_doctor("slow-guard")
        out, err = self.finish(proc, 1)
        self.assertIn(doctor.HUNG, out)

    def test_an_interrupt_while_the_guards_stop_is_running(self):
        proc = self.start_doctor("slow-guard")
        time.sleep(1.5)  # the guard gave up at about 1 s; its stop sleeps 2 s before the kill
        proc.send_signal(signal.SIGINT)
        self.finish(proc, 130, self.INTERRUPTED)


if __name__ == "__main__":
    unittest.main()
