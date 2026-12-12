import contextlib
import errno
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from agentgraph import handoff, ledger, osfs
from tests.winskip import needs_symlinks


def node(node_id="n1", **overrides):
    return {
        "id": node_id, "type": "implement", "agent": "fixer", "goal": "Make a change",
        "status": "passed", "attempts": 1, "done_when": "Tests pass", "evidence": "Tests passed", **overrides,
    }


def graph(task, **overrides):
    return {
        "task": task, "goal": "Deliver the change", "status": "passed", "created": 1, "updated": 2,
        "objectives": [{"id": "o1", "text": "One objective", "nodes": ["n1"]}],
        "nodes": [node(session="ses_missing")], **overrides,
    }


class LedgerFixture(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.project = Path(temporary.name)
        self.directory = self.project / ".opencode" / "graph"
        self.directory.mkdir(parents=True)
        self.home = self.project / "ledger"
        self.db = self.project / "missing.sqlite"

    def write_graph(self, task, **overrides):
        path = self.directory / f"{task}.json"
        path.write_text(json.dumps(graph(task, **overrides)), encoding="utf-8", newline="\n")
        return path

    def cli(self, *args, now=100.0, env_home=False):
        output, errors = io.StringIO(), io.StringIO()
        argv = list(args) if env_home else ["--home", str(self.home), *args]
        with (patch("agentgraph.ledger.time.time", return_value=now),
              patch.object(ledger.cost, "SETTINGS_LOG", self.project / "cost-settings.jsonl"),
              patch.object(ledger.cost, "CONFIG_PATH", self.project / "opencode.json"),
              patch.object(ledger.sources, "DB_PATH", self.project / "no-such.db"),
              contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors)):
            status = ledger.main(argv)
        return status, output.getvalue(), errors.getvalue()

    def record(self, *args, now=100.0):
        return self.cli("record", "--dir", str(self.directory), "--db", str(self.db), *args, now=now)

    def report(self, *args, now=100.0):
        status, output, errors = self.cli("signals", "--json", *args, now=now)
        self.assertEqual(status, 0, errors)
        return json.loads(output)

    def records(self, filename):
        return [json.loads(line) for line in (self.home / filename).read_text(encoding="utf-8").splitlines()]

    def make_db(self, *rows):
        with contextlib.closing(sqlite3.connect(self.db)) as conn, conn:
            conn.execute("""CREATE TABLE session_v2 (
                id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, model TEXT, title TEXT, directory TEXT,
                cost REAL, tokens_input INTEGER, tokens_output INTEGER, time_created INTEGER,
                time_updated INTEGER, time_busy INTEGER, time_idle INTEGER)""")
            conn.executemany("INSERT INTO session_v2 (id, parent_id, cost) VALUES (?, ?, ?)", rows)


class Ledger(LedgerFixture):
    def test_record_upserts_by_absolute_path_and_keeps_summary(self):
        first = self.write_graph(
            "first", revision=2, amendments=["Evaluation clarified"], lessons=["Check the baseline"],
            events=[{"time": 1, "node": "", "event": "discovered", "note": "A follow-up"},
                    {"time": 1.5, "node": "n1", "event": "attempt", "note": "Baseline failed"},
                    {"time": 2, "node": "n1", "event": "attempt", "note": "Tests passed"}],
            nodes=[node(tiers=["fixer", "fixer-opus"], session="ses_missing")],
        )
        second = self.write_graph("second")
        result, output, errors = self.record()
        self.assertEqual(result, 0, errors)
        self.assertEqual(len(output.splitlines()), 3)
        self.assertTrue(output.splitlines()[-1].startswith("not due:"), output)
        runs = {run["path"]: run for run in self.records("runs.jsonl")}
        first, second = first.resolve(), second.resolve()
        self.assertEqual(set(runs), {str(first), str(second)})
        self.assertEqual(runs[str(first)], {
            "path": str(first), "project": str(self.project.resolve()), "task": "first", "goal": "Deliver the change",
            "status": "passed", "outcome": "passed", "revision": 2, "created": 1, "updated": 2, "recorded": 100,
            "duration": 1, "nodes_total": 1, "nodes_passed": 1, "objectives_delivered": 1,
            "objectives_total": 1, "amendments": 1, "lessons": ["Check the baseline"],
            "discovered": ["A follow-up"], "events": {"discovered": 1, "attempt": 2}, "worker_cost": None,
            "worker_cost_sessions": {"referenced": 1, "known": 0},
            "observation": {"task_type": "single_work", "strategy": "worker", "declared_pairs": 0,
                            "controller_pairs": 0, "graph_pairs": 0, "judge_turns": 0, "judge_refusals": 0,
                            "verifier_rounds": None, "verifier_rounds_incomplete": True,
                            "known_node_cost": None, "known_verifier_cost": None, "unpriced_turns": 0,
                            "node_cost_incomplete": True, "verifier_cost_incomplete": True},
            "nodes": [{"id": "n1", "type": "implement", "agent": "fixer", "status": "passed", "attempts": 1,
                       "tiers": ["fixer", "fixer-opus"], "escalated": True, "stalled": False,
                       "failure_kind": "", "verdict": ""}],
        })
        self.assertFalse(runs[str(second)]["nodes"][0]["escalated"])
        self.write_graph("first", updated=7)
        with contextlib.chdir(self.project):
            result, output, errors = self.cli("record", "--dir", ".opencode/graph", "--db", str(self.db),
                                              "--task", "first", now=200)
        self.assertEqual(result, 0, errors)
        self.assertEqual(len(output.splitlines()), 2)
        rows = self.records("runs.jsonl")
        self.assertEqual(len(rows), 2)
        by_task = {run["task"]: run for run in rows}
        self.assertEqual(by_task["first"]["updated"], 7)
        self.assertEqual(by_task["first"]["recorded"], 200)
        self.assertEqual(by_task["second"]["recorded"], 100)

    @needs_symlinks
    def test_record_uses_shared_capped_listing_and_refuses_symlinks(self):
        for i in range(203):
            path = self.write_graph(f"task-{i:03}")
            stamp = (1_000_000_000 + i) * 10**9  # whole seconds: a Windows file time has 100 ns steps
            os.utime(path, ns=(stamp, stamp))
        target = self.project / "target.txt"
        target.write_text(json.dumps(graph("symlink-target")), encoding="utf-8", newline="\n")
        link = self.directory / "link.json"
        link.symlink_to(target)
        with patch.object(ledger.sources, "graph_files", wraps=ledger.sources.graph_files) as listing:
            result, output, errors = self.record()
        listing.assert_called_once_with(self.directory.resolve())
        self.assertEqual(result, 2, errors)
        self.assertIn("skipped 4", output)
        self.assertIn("link.json", output)
        self.assertEqual({run["task"] for run in self.records("runs.jsonl")},
                         {f"task-{i:03}" for i in range(4, 203)})

    def test_record_rejects_foreign_owned_graph_directory(self):
        self.write_graph("foreign")
        with (patch("agentgraph.sources.osfs.getuid", return_value=osfs.getuid() + 1),
              patch("agentgraph.sources.fileio.owned_by_me", return_value=False)):  # Windows asks the owner SID
            result, output, errors = self.record()
        self.assertEqual(result, 2, output + errors)
        self.assertIn("not owned", output + errors)
        self.assertFalse((self.home / "runs.jsonl").exists())

    def test_same_path_can_hold_multiple_runs_and_abandonment_uses_mtime(self):
        self.write_graph("reused", created=1, updated=2)
        self.assertEqual(self.record(now=2)[0], 0)
        self.write_graph("reused", created=3, updated=4)
        self.assertEqual(self.record(now=4)[0], 0)
        path = self.write_graph("reused", status="running", updated=51)
        data = json.loads(path.read_text(encoding="utf-8"))
        del data["created"]
        path.write_text(json.dumps(data), encoding="utf-8", newline="\n")
        os.utime(path, (50, 50))
        self.assertEqual(self.record("--task", "reused", "--abandoned", now=52)[0], 0)
        self.write_graph("reused", status="blocked", created=0, updated=61)
        os.utime(path, (60, 60))
        self.assertEqual(self.record("--task", "reused", "--abandoned", now=62)[0], 0)
        self.assertEqual({run["created"]: run["recorded"] for run in self.records("runs.jsonl")},
                         {1: 2, 3: 4, 50: 52, 60: 62})

    def test_stale_run_does_not_overwrite_newer_evidence(self):
        self.write_graph("one", updated=10, lessons=["new evidence"])
        self.assertEqual(self.record(now=11)[0], 0)
        runs = self.home / "runs.jsonl"
        original = runs.stat().st_ino, runs.read_bytes()
        self.write_graph("one", updated=9, lessons=["old evidence"])
        code, output, _ = self.record(now=12)
        self.assertEqual(code, 0)
        self.assertIn("kept newer stored run", output)
        self.assertEqual((runs.stat().st_ino, runs.read_bytes()), original)
        self.assertEqual(self.report()["lessons"], [{"task": "one", "text": "new evidence"}])

    def test_abandonment_requires_and_records_only_one_requested_task(self):
        self.write_graph("running", status="running")
        self.write_graph("blocked", status="blocked")
        self.write_graph("finished")
        code, output, _ = self.record()
        self.assertEqual(code, 0)
        self.assertIn("skipped running: unfinished", output)
        self.assertIn("skipped blocked: unfinished", output)
        self.assertEqual([run["task"] for run in self.records("runs.jsonl")], ["finished"])
        path = self.home / "runs.jsonl"
        original = path.stat().st_ino, path.read_bytes()
        code, output, _ = self.record("--task", "absent")
        self.assertEqual(code, 2)
        self.assertIn("no graph matches task 'absent'", output)
        self.assertEqual((path.stat().st_ino, path.read_bytes()), original)
        code, _, errors = self.record("--abandoned")
        self.assertEqual(code, 2)
        self.assertIn("requires --task", errors)
        self.assertEqual((path.stat().st_ino, path.read_bytes()), original)
        self.assertEqual(self.record("--abandoned", "--task", "running")[0], 0)
        self.assertEqual({run["task"]: run["outcome"] for run in self.records("runs.jsonl")},
                         {"running": "abandoned", "finished": "passed"})
        self.assertEqual(self.report()["outcomes"], {"abandoned": 1, "passed": 1, "unknown": 0})

    def test_record_output_lines_for_a_recorded_and_a_skipped_task(self):
        # A run that records nothing also exits 0: only these lines tell a recorded task from a skipped one, for
        # whoever reads the output (the chat that runs the command).
        self.write_graph("finished")
        self.write_graph("running", status="running")
        code, output, _ = self.record()
        self.assertEqual(code, 0)
        self.assertRegex(output, r"(?m)^recorded finished: \d+/\d+ nodes passed \(")
        self.assertRegex(output, r"(?m)^skipped running: unfinished \(running\)$")
        code, output, _ = self.record("--task", "running")
        self.assertEqual(code, 0)
        self.assertRegex(output, r"(?m)^skipped running: unfinished \(running\)$")
        self.assertNotRegex(output, r"(?m)^[ \t]*recorded ")

    # ---- the task-close marker for the rollover plugin: <rollover home>/closed/<session>.json, a time only ----
    def chat(self, session="ses_chatABC123"):
        """The environment of a chat's shell: its session id and a rollover home of this test's own."""
        return patch.dict(os.environ, {"OPENCODE_SESSION_ID": session, "AGENTGRAPH_ROLLOVER_HOME": str(self.project / "rollover")})

    def markers(self):
        folder = self.project / "rollover" / "closed"
        return sorted(path.name for path in folder.iterdir()) if folder.is_dir() else []

    def test_record_that_stores_a_passed_run_writes_the_chat_session_marker_with_a_time_only(self):
        self.write_graph("finished")
        with self.chat():
            code, output, errors = self.record(now=1_800_000_000.2507)
        self.assertEqual(code, 0, errors)
        self.assertEqual(self.markers(), ["ses_chatABC123.json"])
        marker = self.project / "rollover" / "closed" / "ses_chatABC123.json"
        self.assertEqual(json.loads(marker.read_text(encoding="utf-8")), {"t": 1_800_000_000_251}, "the time in whole milliseconds, rounded")
        self.assertNotIn("finished", marker.read_text(encoding="utf-8"), "no task name in the marker")
        # the output is the same as a run with no session id (in a fresh ledger home, so the same task is recorded again)
        self.home = self.project / "ledger-plain"
        plain = self.record(now=1_800_000_000.2507)
        self.assertEqual((code, output, errors), plain)

    def test_record_writes_no_marker_when_nothing_passed_is_stored_or_the_session_id_is_missing_or_malformed(self):
        self.write_graph("running", status="running")
        with self.chat():
            self.assertEqual(self.record("--task", "running")[0], 0)                      # skipped: unfinished
            self.assertEqual(self.record("--abandoned", "--task", "running")[0], 0)       # stored, but abandoned
            self.assertEqual(self.record("--task", "nothing")[0], 2)                      # no graph matches
        self.assertEqual(self.markers(), [])
        self.write_graph("finished")
        with self.chat():
            self.assertEqual(self.record("--task", "finished")[0], 0)
        (self.project / "rollover" / "closed" / "ses_chatABC123.json").unlink()
        with self.chat():
            code, output, _ = self.record("--task", "finished")                          # stored before: unchanged
        self.assertEqual(code, 0)
        self.assertIn("not recorded finished: unchanged", output)
        self.assertEqual(self.markers(), [], "a run that stores nothing writes no marker")
        bad = ("", "abc", "CON", "chatABC123", "sesxABCDE", "ses_", "ses_a.b", "ses_a/b", "ses_a\\b", "../ses_x", "ses_" + "a" * 97, "ses_a b", "ses_\u00e9", "ses_a\n")
        for updated, session in enumerate(bad, start=10):
            with self.subTest(session=session), self.chat(session):
                self.write_graph("finished", updated=updated)       # a new version each time, so a run is stored
                code, output, _ = self.record("--task", "finished")
                self.assertEqual(code, 0)
                self.assertIn("recorded finished:", output)
                self.assertEqual(self.markers(), [], session)
        with patch.dict(os.environ, {"AGENTGRAPH_ROLLOVER_HOME": str(self.project / "rollover")}):
            os.environ.pop("OPENCODE_SESSION_ID", None)
            self.write_graph("finished", updated=500)
            self.assertEqual(self.record("--task", "finished")[0], 0)
        self.assertEqual(self.markers(), [], "no session id: nothing")
        for updated, session in enumerate(("ses_a", "ses_" + "a" * 96), start=600):     # the shortest and the longest that count (5 and 100 characters)
            with self.subTest(session=session), self.chat(session):
                self.write_graph("finished", updated=updated)
                self.assertEqual(self.record("--task", "finished")[0], 0)
                self.assertIn(f"{session}.json", self.markers())

    def test_a_graph_check_rejects_writes_no_marker_and_a_call_that_also_records_a_passed_graph_writes_one(self):
        self.write_graph("rejected", nodes=[node(status="failed", evidence="Tests failed")])
        with self.chat():
            code, output, _ = self.record()
        self.assertEqual(code, 1)
        self.assertRegex(output, r"not recorded rejected: [1-9]\d* problems \(run agentgraph check\)")
        self.assertEqual(self.markers(), [], "nothing stored: no marker")
        self.write_graph("good")
        with self.chat():
            code, output, _ = self.record()
        self.assertEqual(code, 1, "one graph is still rejected")
        self.assertRegex(output, r"(?m)^recorded good:")
        self.assertEqual(self.markers(), ["ses_chatABC123.json"], "a task did close: one marker")

    def test_a_marker_that_cannot_be_written_changes_neither_the_exit_code_nor_the_output(self):
        self.write_graph("finished")
        expected = self.record()
        self.home = self.project / "ledger-2"
        (self.project / "rollover").mkdir()
        (self.project / "rollover" / "closed").write_text("a file where the folder should be", encoding="utf-8")
        with self.chat():
            self.assertEqual(self.record(), expected)
        self.home = self.project / "ledger-3"
        real = ledger._replace

        def full_disk_for_markers(path, rows):
            if path.parent.name == "closed":
                raise OSError("disk full")
            real(path, rows)
        with self.chat(), patch.object(ledger, "_replace", side_effect=full_disk_for_markers):
            self.assertEqual(self.record(), expected)
        self.assertTrue((self.home / "runs.jsonl").is_file())

    @unittest.skipIf(os.name == "nt", "the write is cut short by RLIMIT_FSIZE, which Windows does not have")
    def test_a_marker_write_cut_short_leaves_no_partial_marker_and_no_temporary_file(self):
        import resource
        import signal
        folder = self.project / "rollover" / "closed"
        old = folder / "ses_chatABC123.json"

        def cut_short(when):
            """`_mark_task_closed` with every file write stopped after 8 bytes, as a full disk would (the marker line is 22 bytes)."""
            limits, handler = resource.getrlimit(resource.RLIMIT_FSIZE), signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
            resource.setrlimit(resource.RLIMIT_FSIZE, (8, limits[1]))
            try:
                ledger._mark_task_closed(when)
            finally:
                resource.setrlimit(resource.RLIMIT_FSIZE, limits)
                signal.signal(signal.SIGXFSZ, handler)
        when = round(time.time())      # the files' own times, so the day-old sweep leaves the marker alone
        with self.chat():
            cut_short(when)
            self.assertEqual(self.markers(), [], "no marker, partial or whole, and no temporary file")
            ledger._mark_task_closed(when)
            whole = old.read_bytes()
            self.assertEqual(json.loads(whole), {"t": when * 1000})
            cut_short(when + 1)
        self.assertEqual(self.markers(), ["ses_chatABC123.json"], "no temporary file left beside it")
        self.assertEqual(old.read_bytes(), whole, "the marker that was there is still whole")

    def test_writing_a_marker_removes_markers_older_than_a_day(self):
        folder = self.project / "rollover" / "closed"
        folder.mkdir(parents=True)
        now = 1_800_000_000.0
        for name, age in (("ses_old.json", 86_401), ("tmpleftover", 90_000), ("ses_young.json", 86_000), ("ses_day.json", 86_400)):
            (folder / name).write_text('{"t": 1}', encoding="utf-8")
            os.utime(folder / name, (now - age, now - age))
        (folder / "ses_folder").mkdir()                     # an old entry that cannot be unlinked is passed over
        os.utime(folder / "ses_folder", (now - 90_000, now - 90_000))
        self.write_graph("finished")
        with self.chat():
            self.assertEqual(self.record(now=now)[0], 0)
        self.assertEqual(self.markers(), ["ses_chatABC123.json", "ses_day.json", "ses_folder", "ses_young.json"], "exactly a day old stays")

    @needs_symlinks
    def test_the_day_old_clean_up_removes_only_old_markers_and_leftover_temporary_files(self):
        folder = self.project / "rollover" / "closed"
        folder.mkdir(parents=True)
        now = round(time.time())      # the files' own times, so the marker this record writes is not old itself
        old = now - 90_000
        outside = self.project / "elsewhere.json"
        outside.write_text('{"t": 1}', encoding="utf-8")
        for name in ("ses_old.json", "tmpab12cd_3", "notes.txt", "report.json", "ses_.json", "ses_a.b.json", "tmpABCDEFGH", "tmpshort", "ses_young.json"):
            (folder / name).write_text('{"t": 1}', encoding="utf-8")
            if name != "ses_young.json":
                os.utime(folder / name, (old, old))
        for name in ("keep", "ses_dir.json", "tmpfolder12"):
            (folder / name).mkdir()
            os.utime(folder / name, (old, old))
        (folder / "ses_link.json").symlink_to(outside)
        if os.utime in os.supports_follow_symlinks:  # not on Windows: the link keeps its own time there, and is kept either way
            os.utime(folder / "ses_link.json", (old, old), follow_symlinks=False)
        self.write_graph("finished")
        with self.chat():
            self.assertEqual(self.record(now=now)[0], 0)
        self.assertEqual(self.markers(), sorted([
            "ses_chatABC123.json", "ses_young.json",                       # this record's marker, and a fresh one
            "notes.txt", "report.json", "ses_.json", "ses_a.b.json",        # old, but not a marker's name
            "tmpABCDEFGH", "tmpshort",                                      # old, but not a name tempfile gives
            "keep", "ses_dir.json", "tmpfolder12",                          # old folders, whatever their names
            "ses_link.json"]), "only an old marker and an old temporary file go")
        self.assertTrue(outside.exists(), "what the link points to is left alone")

    def test_a_failing_handoff_import_in_the_marker_step_leaves_record_output_and_exit_code_unchanged(self):
        import agentgraph
        self.write_graph("finished")
        saved = agentgraph.handoff
        del agentgraph.handoff                 # `from . import handoff` then goes to sys.modules, where None makes it raise ImportError
        try:
            with self.chat(), patch.dict(sys.modules, {"agentgraph.handoff": None}):
                broken = self.record(now=1_800_000_000.25)
        finally:
            agentgraph.handoff = saved
        self.assertEqual(self.markers(), [], "no marker")
        self.home = self.project / "ledger-plain"   # the same record with no session id, in a fresh ledger home
        self.assertEqual(broken, self.record(now=1_800_000_000.25))

    # [value, absolute on Windows, absolute elsewhere]; rollover-plugin/test.js holds the same table and checks this module against it
    ABS_HOME_TABLE = [["C:\\x", True, False], ["C:/x", True, False], ["c:\\", True, False], ["C:x", False, False], ["C:", False, False], ["\\x", False, False],
                      ["/x", False, True], ["\\\\srv\\s", True, False], ["//srv/s", True, True], ["\\\\\\x", False, False], ["///x", False, True], ["x/y", False, False],
                      ["~/x", False, False], ["", False, False], [None, False, False]]

    def test_the_home_variables_count_as_absolute_by_one_rule_on_both_platforms_forms(self):
        for value, on_windows, elsewhere in self.ABS_HOME_TABLE:
            with self.subTest(value=value):
                self.assertEqual((handoff.absolute_home(value, True), handoff.absolute_home(value, False)), (on_windows, elsewhere))
        self.assertTrue(handoff.absolute_home(str(self.project)), "this platform's temp folder, by the default rule")

    def test_the_marker_folder_passes_over_a_relative_rollover_home_and_a_relative_data_home(self):
        fake_home = self.project / "user"
        with patch.object(handoff.Path, "home", return_value=fake_home):
            with patch.dict(os.environ, {"AGENTGRAPH_ROLLOVER_HOME": "relative-rollover", "XDG_DATA_HOME": str(self.project / "xdg")}):
                self.assertEqual(handoff.rollover_home(), self.project / "xdg" / "agentgraph" / "rollover")
            with patch.dict(os.environ, {"AGENTGRAPH_ROLLOVER_HOME": "relative-rollover", "XDG_DATA_HOME": "relative-data"}):
                self.assertEqual(handoff.rollover_home(), fake_home / ".local" / "share" / "agentgraph" / "rollover")
            with patch.dict(os.environ, {"AGENTGRAPH_ROLLOVER_HOME": str(self.project / "own"), "XDG_DATA_HOME": "relative-data"}):
                self.assertEqual(handoff.rollover_home(), self.project / "own")

    def test_the_test_package_clears_opencode_session_id(self):
        # a test run from a chat's shell has the chat's session id: a record in a test must never write a marker for it
        self.assertFalse("OPENCODE_SESSION_ID" in os.environ, "tests/__init__.py must clear OPENCODE_SESSION_ID")   # never prints the environment
        probe = "import os, tests; print('OPENCODE_SESSION_ID' in os.environ)"
        env = {**os.environ, "OPENCODE_SESSION_ID": "ses_outer"}
        root = Path(__file__).resolve().parent.parent
        result = subprocess.run([sys.executable, "-c", probe], cwd=root, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual((result.returncode, result.stdout.strip()), (0, "False"), result.stderr)

    def test_cannot_abandon_a_passed_graph_or_overwrite_a_passed_outcome(self):
        self.write_graph("finished")
        code, output, _ = self.record("--abandoned", "--task", "finished")
        self.assertEqual(code, 2)
        self.assertIn("cannot abandon a passed graph", output)
        runs = self.home / "runs.jsonl"
        self.assertFalse(runs.exists())
        self.assertEqual(self.record()[0], 0)
        original = runs.stat().st_ino, runs.read_bytes()
        self.write_graph("finished", status="running", updated=3)
        code, output, _ = self.record("--abandoned", "--task", "finished")
        self.assertEqual(code, 2)
        self.assertIn("already recorded as passed", output)
        self.assertEqual((runs.stat().st_ino, runs.read_bytes()), original)

    def test_outcome_unknown_for_legacy_rows_and_not_in_abandonment_rate(self):
        self.write_graph("legacy", status="blocked")
        self.assertEqual(self.record("--abandoned", "--task", "legacy")[0], 0)
        runs = self.home / "runs.jsonl"
        legacy, = self.records("runs.jsonl")
        del legacy["outcome"]
        runs.write_text(json.dumps(legacy) + "\n", encoding="utf-8", newline="\n")
        self.cli("improved", "--file", "fixer.md", "--summary", "Applied", now=10)
        self.assertIsNone(self.report()["trend"]["before"]["abandoned_rate"])
        self.write_graph("known", status="running")
        self.assertEqual(self.record("--abandoned", "--task", "known")[0], 0)
        report = self.report()
        self.assertEqual(report["outcomes"], {"passed": 0, "abandoned": 1, "unknown": 1})
        self.assertEqual(report["trend"]["before"]["abandoned_rate"], 1)

    def test_record_rejects_invalid_passed_graph_and_uses_shared_validator(self):
        self.write_graph("empty", nodes=[], objectives=[])
        self.write_graph("failed", nodes=[node(status="failed", evidence="Tests failed")])
        self.write_graph("good")
        with patch.object(ledger.check, "read_graph", wraps=ledger.check.read_graph) as validate:
            code, output, errors = self.record()
        self.assertEqual(code, 1, errors)
        self.assertEqual({call.args[0].stem for call in validate.call_args_list}, {"empty", "failed", "good"})
        for task in ("empty", "failed"):
            self.assertRegex(output, rf"not recorded {task}: [1-9]\d* problems \(run agentgraph check\)")
        self.assertIn("  - ", output)
        self.assertEqual([run["task"] for run in self.records("runs.jsonl")], ["good"])
        (self.directory / "bad.json").write_text("{bad json", encoding="utf-8", newline="\n")
        self.assertEqual(self.record()[0], 2)

    def test_record_saves_the_validated_snapshot_with_one_open(self):
        path = self.write_graph("changing", lessons=["valid snapshot"]).resolve()
        read_graph = ledger.check.read_graph
        read_text = ledger.check.read_graph_text
        reads = []

        def counted_read(p):
            if Path(p).resolve() == path:
                reads.append(Path(p).resolve())
            return read_text(p)

        def read_then_replace(p, *args):
            result = read_graph(p, *args)
            replacement = p.with_suffix(".new")
            replacement.write_text(json.dumps(graph("changing", lessons=["wrong snapshot"], nodes=[])), encoding="utf-8", newline="\n")
            replacement.replace(p)
            return result

        with patch.object(ledger.check, "read_graph_text", side_effect=counted_read), \
                patch.object(ledger.check, "read_graph", side_effect=read_then_replace):
            self.assertEqual(self.record()[0], 0)
        self.assertEqual(reads, [path])
        self.assertEqual(self.records("runs.jsonl")[0]["lessons"], ["valid snapshot"])
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["lessons"], ["wrong snapshot"])

    def test_passed_run_needs_stable_created_even_if_validator_returns_no_problems(self):
        path = self.write_graph("no-identity")
        sound, problems = ledger.check.read_graph(path)
        self.assertEqual(problems, [])
        for created in (0, -1, float("inf"), float("nan")):
            with self.subTest(created=created):
                sound.created = created
                with patch.object(ledger.check, "read_graph", return_value=(sound, [])):
                    code, output, _ = self.record()
                self.assertEqual(code, 1)
                self.assertIn("created must be a finite number greater than 0", output)
                self.assertFalse((self.home / "runs.jsonl").exists())
        for created in (None, 0):
            raw = graph("no-identity", created=created)
            if created is None:
                del raw["created"]
            path.write_text(json.dumps(raw), encoding="utf-8", newline="\n")
            self.assertEqual(self.record()[0], 1)

    def test_changed_snapshot_with_equal_updated_becomes_pending_again(self):
        self.write_graph("same", revision=1, lessons=["old"])
        self.assertEqual(self.record(now=3)[0], 0)
        self.cli("improved", "--file", "fixer.md", "--summary", "Applied", now=4)
        self.assertEqual(self.report()["pending"]["runs"], 0)
        self.write_graph("same", revision=2, lessons=["new"], nodes=[node(attempts=2)])
        self.assertEqual(self.record(now=5)[0], 0)
        run, = self.records("runs.jsonl")
        self.assertEqual((run["revision"], run["recorded"], run["lessons"]), (2, 5, ["new"]))
        self.assertEqual(self.report()["pending"]["runs"], 1)
        self.assertEqual(self.record(now=6)[0], 0)
        self.assertEqual(self.records("runs.jsonl"), [run])

    def test_record_finds_directory_and_handles_no_directory(self):
        # Discovery stops at the user's home, so treat the temp project as inside it.
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(Path, "home", return_value=self.project.parent))
        with contextlib.chdir(self.project):
            result, output, errors = self.cli("record", "--db", str(self.db))
        self.assertEqual(result, 0, errors)
        self.assertTrue(output.startswith("not due:"), output)
        self.assertFalse(self.home.exists())
        self.directory.rmdir()
        with contextlib.chdir(self.project):
            result, output, errors = self.cli("record", "--db", str(self.db))
        self.assertEqual(result, 0, errors)
        self.assertIn("no .opencode/graph directory found", output)
        self.assertEqual(len(output.splitlines()), 1)

    def test_explicit_missing_directory_is_an_error(self):
        code, output, _ = self.cli("record", "--dir", str(self.project / "missing"), "--db", str(self.db))
        self.assertEqual(code, 2)
        self.assertIn("not a directory", output)
        self.assertFalse(self.home.exists())

    def test_exact_json_integers_survive_summary_and_report(self):
        huge = 10**400 + 1  # Not representable even approximately as a finite float.
        self.write_graph("exact", revision=2**53 + 1, nodes=[node(attempts=huge)])
        self.assertEqual(self.record()[0], 0)
        run, = self.records("runs.jsonl")
        self.assertEqual(run["revision"], 2**53 + 1)
        self.assertEqual(run["nodes"][0]["attempts"], huge)
        self.assertEqual(self.report()["agents"]["fixer"]["mean_attempts"], huge)
        code, output, _ = self.cli("signals")
        self.assertEqual(code, 0)
        self.assertIn(str(huge), output)
        self.write_graph("fractional", nodes=[node(attempts=huge), node("n2", attempts=huge + 1)])
        self.assertEqual(self.record("--task", "fractional", now=3)[0], 0)
        self.cli("improved", "--file", "fixer.md", "--summary", "Applied", now=4)
        report = self.report("--all")
        self.assertIsNone(report["agents"]["fixer"]["mean_attempts"])
        self.assertIsNone(report["trend"]["before"]["mean_attempts"])
        self.assertEqual(self.cli("signals", "--all")[0], 0)

    def test_record_still_writes_readable_graph_when_any_is_unreadable(self):
        self.write_graph("good")
        (self.directory / "bad.json").write_text("{unreadable", encoding="utf-8", newline="\n")
        result, output, errors = self.record("--task", "good")
        self.assertEqual(result, 2, errors)
        self.assertIn("UNREADABLE", output)
        self.assertIn("bad.json", output)
        self.assertTrue(output.splitlines()[-1].startswith("not due:"), output)
        self.assertEqual([run["task"] for run in self.records("runs.jsonl")], ["good"])

    def test_cost_counts_unique_referenced_sessions_including_other_trees(self):
        self.make_db(("root", None, 100), ("worker", "root", 0.25),
                     ("other-root", None, 200), ("other-worker", "other-root", 0.5),
                     ("unrelated", "root", 100))
        original = self.db.read_bytes()
        self.write_graph("priced", session="root", nodes=[
            node(session="worker"), node("n2", session="worker"), node("n3", session="other-worker"),
            node("n4", session="not-present"),
        ])
        self.write_graph("missing")
        self.assertEqual(self.record()[0], 0)
        costs = {run["task"]: run["worker_cost"] for run in self.records("runs.jsonl")}
        self.assertEqual(costs, {"priced": 0.75, "missing": None})
        self.assertEqual(self.db.read_bytes(), original)

    def test_rerecord_preserves_known_worker_cost_and_stable_evidence_time(self):
        self.make_db(("paid", None, 2.5))
        self.write_graph("priced", nodes=[node(session="paid")])
        self.assertEqual(self.record(now=3)[0], 0)
        self.db = self.project / "unavailable.sqlite"
        self.assertEqual(self.record(now=4)[0], 0)
        run, = self.records("runs.jsonl")
        self.assertEqual((run["recorded"], run["worker_cost"]), (3, 2.5))
        self.write_graph("priced", updated=3, nodes=[node(session="paid")])
        self.assertEqual(self.record(now=5)[0], 0)
        run, = self.records("runs.jsonl")
        self.assertEqual((run["recorded"], run["worker_cost"]), (5, 2.5))

    def test_worker_cost_coverage_excludes_partial_and_empty_runs_from_trend(self):
        self.make_db(("paid", None, 2.5), ("zero", None, 0), ("null", None, None))
        self.write_graph("complete", nodes=[node(session="paid"), node("n2", session="zero")])
        self.write_graph("zero", nodes=[node(session="zero")])
        self.write_graph("partial", nodes=[node(session="paid"), node("n2", session="null"),
                                            node("n3", session="missing"), node("n4", session="paid")])
        self.write_graph("empty", nodes=[node()])
        self.assertEqual(self.record(now=3)[0], 0)
        self.assertEqual({row["task"]: (row["worker_cost"], row["worker_cost_sessions"])
                          for row in self.records("runs.jsonl")}, {
            "complete": (2.5, {"referenced": 2, "known": 2}), "zero": (0, {"referenced": 1, "known": 1}),
            "partial": (2.5, {"referenced": 3, "known": 1}), "empty": (None, {"referenced": 0, "known": 0}),
        })
        self.assertEqual(self.cli("improved", "--file", "fixer.md", "--summary", "Applied", now=4)[0], 0)
        before = self.report()["trend"]["before"]
        self.assertEqual((before["mean_worker_cost"], before["cost_runs"]), (1.25, 2))

    def test_feedback_appends_and_rejects_blank_without_writing(self):
        for text in ("", " \t\n"):
            status, _, errors = self.cli("feedback", text)
            self.assertEqual(status, 2)
            self.assertIn("empty", errors)
            self.assertFalse(self.home.exists())
        self.assertEqual(self.cli("feedback", "Try this", "--task", "one", "--agent", "fixer", now=1)[0], 0)
        self.assertEqual(self.cli("feedback", "Try\nthat", now=2)[0], 0)
        self.assertEqual(self.records("feedback.jsonl"), [
            {"time": 1, "text": "Try this", "agent": "fixer", "task": "one"},
            {"time": 2, "text": "Try\nthat", "agent": None, "task": None},
        ])
        self.assertEqual(self.cli("feedback", "  ")[0], 2)
        self.assertEqual(len(self.records("feedback.jsonl")), 2)

    def test_stdin_feedback_is_literal_and_requires_exactly_one_nonblank_input(self):
        for args in ((), ("--stdin", "positional"), ("--stdin",)):
            with patch("sys.stdin", io.StringIO(" \t\n")):
                code, _, errors = self.cli("feedback", *args)
            self.assertEqual(code, 2)
            self.assertTrue(errors)
            self.assertFalse(self.home.exists())
        literal = 'use $HOME and `x` and "quotes" plus \'single quotes\''
        text = " \n" + literal + "  \n"
        with patch("sys.stdin", io.StringIO(text + "\n")):
            self.assertEqual(self.cli("feedback", "--stdin", "--agent", "fixer")[0], 0)
        self.assertEqual(self.records("feedback.jsonl")[0]["text"].encode(), text.encode())

    def test_feedback_text_file_keeps_whitespace_and_does_not_remove_input(self):
        path = self.project / "feedback data.txt"
        content = b'  keep "$HOME"\r\nFEEDBACK\n`x`  \n\n'
        path.write_bytes(content)
        for extra in (("--stdin",), ("simultaneous text",)):
            self.assertEqual(self.cli("feedback", "--text-file", str(path), *extra)[0], 2)
            self.assertFalse(self.home.exists())
        self.assertEqual(self.cli("feedback", "--text-file", str(path), "--agent", "fixer")[0], 0)
        self.assertEqual(self.records("feedback.jsonl")[0]["text"].encode(), content[:-1])
        self.assertEqual(path.read_bytes(), content)

    def test_feedback_help_describes_both_input_channels_newline_rule(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), self.assertRaises(SystemExit) as exit_code:
            ledger.main(["feedback", "--help"])
        self.assertEqual(exit_code.exception.code, 0)
        help_text = " ".join(output.getvalue().split())
        self.assertEqual(help_text.count("one trailing newline is removed; everything else is stored as given"), 2)

    def test_improved_json_file_preserves_metadata_and_rejects_mixed_or_invalid_input(self):
        path = self.project / "improvement data.json"
        metadata = {"file": ["fixer.md", "reviewer.md"], "summary": '  "$HOME"\nIMPROVEMENT\n`x`',
                    "signals": ['a "quote"', "two\nlines"], "metric": "a metric", "seen_until": 9.5}
        content = json.dumps(metadata).encode()
        path.write_bytes(content)
        for option in ("--file", "--summary", "--signal", "--metric", "--seen-until"):
            self.assertEqual(self.cli("improved", "--json-file", str(path), option, "10")[0], 2)
            self.assertFalse(self.home.exists())
        self.assertEqual(self.cli("improved", "--json-file", str(path), now=12)[0], 0)
        self.assertEqual(path.read_bytes(), content)
        self.assertEqual(self.report()["last_improvement"], {"time": 12, **metadata})
        self.assertEqual(self.report()["watermark"], 9.5)
        for invalid in (b"[1]", b"broken json", b'{"file":"fixer.md"}', b'{"file":[1],"summary":"x"}'):
            path.write_bytes(invalid)
            self.assertEqual(self.cli("improved", "--json-file", str(path))[0], 2)
            self.assertEqual(path.read_bytes(), invalid)
        self.assertEqual(len(self.records("improvements.jsonl")), 1)

    def test_signals_aggregate_agents_and_gates(self):
        self.write_graph("one", status="blocked", nodes=[
            node(),
            node("n2", attempts=3, tiers=["fixer", "explorer", "explorer", "fixer-opus"], failure_kind="code", stalled=True),
            node("n3", agent="fixer", tiers=["fixer-opus"]),
            node("n4", agent="designer", status="blocked", attempts=2, stalled=True, failure_kind="input"),
            node("n5", agent="unstarted", attempts=0),
            node("n6", type="gate", agent="reviewer", verdict="confirmed"),
            node("n7", type="gate", agent="reviewer", verdict="refuted", status="failed"),
            node("n8", type="gate", agent="reviewer", status="blocked", verdict="unverifiable", attempts=0),
            node("n9", type="check", agent="reviewer"),
            node("n10", status="failed", attempts=2, failure_kind="evaluation"),
        ], amendments=["A revision"], lessons=["Record the baseline"],
            events=[{"time": 2, "node": "", "event": "discovered", "note": "A separate issue"}])
        self.assertEqual(self.record("--task", "one", "--abandoned")[0], 0)
        report = self.report(now=123)
        self.assertEqual(report["generated"], 123)
        self.assertIsNone(report["last_improvement"])
        self.assertIsNone(report["trend"])
        self.assertEqual(report["amendments"], 1)
        self.assertEqual(report["lessons"], [{"task": "one", "text": "Record the baseline"}])
        self.assertEqual(report["discovered"], [{"task": "one", "note": "A separate issue"}])
        self.assertEqual(report["gates"], {"confirmed": 1, "refuted": 1, "unverifiable": 1})
        self.assertEqual(report["outcomes"], {"abandoned": 1, "passed": 0, "unknown": 0})
        self.assertEqual(report["pending"]["runs"], 1)
        self.assertEqual(report["escalations"], [{"task": "one", "node": "n2",
            "tiers": ["fixer", "explorer", "fixer-opus"], "attempts": 3,
            "stalled": True, "failure_kind": "code"}])
        self.assertEqual(report["agents"], {
            "fixer": dict(nodes=2, passed=1, first_pass=1, first_pass_rate=1 / 3, mean_attempts=1.5,
                          escalated_away=1, escalated_to=0, stalled=0, failure_kinds={"evaluation": 1}),
            # n2 escalated fixer -> explorer -> fixer-opus and passed: its last failure (code) was explorer's.
            "explorer": dict(nodes=0, passed=0, first_pass=0, first_pass_rate=0, mean_attempts=None,
                             escalated_away=1, escalated_to=1, stalled=0, failure_kinds={"code": 1}),
            "fixer-opus": dict(nodes=1, passed=1, first_pass=1, first_pass_rate=1, mean_attempts=1,
                               escalated_away=0, escalated_to=1, stalled=0, failure_kinds={}),
            "designer": dict(nodes=1, passed=0, first_pass=0, first_pass_rate=0, mean_attempts=2,
                              escalated_away=0, escalated_to=0, stalled=1, failure_kinds={"input": 1}),
            "reviewer": dict(nodes=3, passed=2, first_pass=2, first_pass_rate=2 / 3, mean_attempts=1,
                             escalated_away=0, escalated_to=0, stalled=0, failure_kinds={}),
        })
        result, output, errors = self.cli("signals")
        self.assertEqual(result, 0, errors)
        self.assertTrue(output.startswith("not due:"), output)
        for expected in ("Record the baseline", "fixer-opus", "A separate issue", "Trend:"):
            self.assertIn(expected, output)

    def test_resume_same_agent_is_not_a_handoff(self):
        self.write_graph("resumed", nodes=[node(tiers=["explorer", "explorer"])])
        self.assertEqual(self.record(now=3)[0], 0)
        self.assertFalse(self.records("runs.jsonl")[0]["nodes"][0]["escalated"])
        self.cli("improved", "--file", "explorer.md", "--summary", "Applied", now=4)
        report = self.report("--all")
        self.assertEqual(report["escalations"], [])
        agent = report["agents"]["explorer"]
        self.assertEqual((agent["first_pass_rate"], agent["escalated_away"], agent["escalated_to"]), (1, 0, 0))
        before = report["trend"]["before"]
        self.assertEqual((before["first_pass_rate"], before["escalation_rate"]), (1, 0))

    def test_due_thresholds_are_independent(self):
        self.assertEqual(ledger.DUE_RUNS, 5)
        self.assertEqual(ledger.DUE_FEEDBACK, 2)
        for count in range(1, ledger.DUE_RUNS + 1):
            self.write_graph(f"run-{count}")
            status, output, errors = self.record(now=10)
            self.assertEqual(status, 0, errors)
            due = count == ledger.DUE_RUNS
            self.assertEqual(self.report()["due"], due)
            self.assertTrue(output.splitlines()[-1].startswith("improvement due:" if due else "not due:"), output)
        self.assertEqual(self.cli("improved", "--file", "fixer.md", "--summary", "Applied", now=20)[0], 0)
        for count in range(1, ledger.DUE_FEEDBACK + 1):
            self.assertEqual(self.cli("feedback", "Improve this", now=20 + count)[0], 0)
            result = self.report()
            self.assertEqual(result["pending"], {"runs": 0, "feedback": count})
            self.assertEqual(result["due"], count == ledger.DUE_FEEDBACK)

    def test_improved_splits_at_latest_time_and_all_restores_history(self):
        self.make_db(("paid", None, 2.5))
        self.write_graph("early", updated=9, lessons=["old lesson"], nodes=[node(session="paid")])
        self.assertEqual(self.record(now=6)[0], 0)
        self.cli("feedback", "old feedback", now=5)
        self.cli("feedback", "report boundary feedback", now=7)
        snapshot = self.report(now=7)
        self.assertIsNone(snapshot["watermark"])
        self.cli("feedback", "between report and improvement", now=8)
        prompt_file = self.project / "fixer.md"
        prompt_file.write_text("original prompt", encoding="utf-8", newline="\n")
        status, _, errors = self.cli("improved", "--file", str(prompt_file), "--summary", "Record a prompt change",
                                     "--signal", "old lesson", "--signal", "feedback", "--metric", "first pass",
                                     "--seen-until", str(snapshot["generated"]), now=10)
        self.assertEqual(status, 0, errors)
        self.assertEqual(prompt_file.read_text(encoding="utf-8"), "original prompt")
        self.cli("improved", "--file", "older.md", "--summary", "Older", now=3)
        at_cutoff = self.report()
        self.assertEqual(at_cutoff["watermark"], 7)
        self.assertEqual(at_cutoff["pending"], {"runs": 0, "feedback": 1})
        self.assertEqual([item["text"] for item in at_cutoff["feedback"]], ["between report and improvement"])
        self.assertEqual(at_cutoff["trend"]["after"], dict(runs=0, first_pass_rate=None, mean_attempts=None,
            escalation_rate=None, stall_rate=None, unverifiable_rate=None, mean_worker_cost=None,
            abandoned_rate=None, cost_runs=0))
        self.write_graph("late-recorded", status="blocked", created=9, updated=12, lessons=["late old lesson"], nodes=[
            node(status="failed"), node("g1", type="gate", status="blocked", verdict="unverifiable", attempts=0),
            node("g2", type="gate", verdict="confirmed"), node("g3", type="gate", status="pending", attempts=0),
        ])
        self.assertEqual(self.record("--task", "late-recorded", "--abandoned", now=12)[0], 0)
        self.write_graph("new-prompt", created=10, updated=11, lessons=["new lesson"],
                         nodes=[node(type="design", attempts=1, tiers=["fixer", "designer"], stalled=True),
                                node("c", type="check", attempts=8)])
        self.assertEqual(self.record(now=13)[0], 0)
        self.cli("feedback", "latest feedback", now=12)
        self.cli("feedback", "new feedback", now=11)
        pending = self.report()
        historical = self.report("--all")
        self.assertEqual(pending["pending"], {"runs": 2, "feedback": 3})
        self.assertEqual(pending["trend"], {
            "before": dict(runs=2, first_pass_rate=0.5, mean_attempts=1, escalation_rate=0, stall_rate=0,
                           unverifiable_rate=0.5, mean_worker_cost=2.5, abandoned_rate=0.5, cost_runs=1),
            "after": dict(runs=1, first_pass_rate=0, mean_attempts=1, escalation_rate=1, stall_rate=1,
                          unverifiable_rate=None, mean_worker_cost=None, abandoned_rate=0, cost_runs=0),
        })
        self.assertEqual(pending["last_improvement"], {
            "time": 10, "file": str(prompt_file), "summary": "Record a prompt change",
            "signals": ["old lesson", "feedback"], "metric": "first pass", "seen_until": 7,
        })
        self.assertEqual(pending["improvements"], [
            {"time": 3, "file": "older.md", "summary": "Older", "signals": [], "metric": None},
            pending["last_improvement"],
        ])
        self.assertEqual([item["text"] for item in pending["feedback"]],
                         ["between report and improvement", "new feedback", "latest feedback"])
        self.assertEqual([item["text"] for item in historical["feedback"]],
                         ["old feedback", "report boundary feedback", "between report and improvement",
                          "new feedback", "latest feedback"])
        self.assertEqual({item["task"] for item in pending["lessons"]}, {"late-recorded", "new-prompt"})
        self.assertEqual(pending["outcomes"], {"passed": 1, "abandoned": 1, "unknown": 0})
        self.assertEqual(historical["outcomes"], {"passed": 2, "abandoned": 1, "unknown": 0})
        self.assertEqual({item["text"] for item in historical["lessons"]},
                         {"old lesson", "late old lesson", "new lesson"})
        for field in ("pending", "due", "trend"):
            self.assertEqual(historical[field], pending[field])
        code, human, _ = self.cli("signals")
        self.assertEqual(code, 0)
        self.assertIn("known worker sessions only", human)

    def test_malformed_jsonl_does_not_hide_valid_lines_or_break_upserts(self):
        self.write_graph("one", updated=3)
        self.record()
        self.cli("feedback", "first", now=3)
        self.cli("improved", "--file", "fixer.md", "--summary", "First", now=1)
        corrupt = b"{bad JSON\r\nnull\n\xff\n{}\n"
        tail = b"{broken tail"
        for filename in ("runs.jsonl", "feedback.jsonl", "improvements.jsonl"):
            file = self.home / filename
            file.write_bytes(corrupt + file.read_bytes() + tail)
        self.assertEqual(self.cli("feedback", "second", now=4)[0], 0)
        self.assertEqual(self.cli("improved", "--file", "fixer.md", "--summary", "Second", now=2)[0], 0)
        self.assertEqual(self.report()["pending"], {"runs": 1, "feedback": 2})
        self.write_graph("another", updated=5)
        self.assertEqual(self.record("--task", "another")[0], 0)
        rewritten = (self.home / "runs.jsonl").read_bytes()
        self.assertTrue(rewritten.startswith(corrupt))
        self.assertTrue(rewritten.endswith(tail))
        self.assertEqual({json.loads(row)["task"] for row in rewritten[len(corrupt):-len(tail)].splitlines()},
                         {"one", "another"})
        self.assertEqual(self.report()["pending"], {"runs": 2, "feedback": 2})
        self.assertEqual([item["summary"] for item in self.report()["improvements"]], ["First", "Second"])

    def test_read_errors_abort_before_replacing_runs(self):
        self.write_graph("first")
        self.assertEqual(self.record()[0], 0)
        self.assertEqual(self.cli("feedback", "one")[0], 0)
        runs = self.home / "runs.jsonl"
        original = runs.stat().st_ino, runs.read_bytes()
        self.write_graph("second")
        open_path = Path.open
        for filename in ("runs.jsonl", "feedback.jsonl"):
            def fail(path, mode="r", *args, **kwargs):
                if path.name == filename and mode == "rb":
                    raise OSError(errno.EIO, "injected read failure", str(path))
                return open_path(path, mode, *args, **kwargs)

            with self.subTest(filename=filename), patch.object(Path, "open", fail):
                code, _, errors = self.record()
                self.assertEqual(code, 2)
                self.assertIn("injected read failure", errors)
                self.assertEqual(self.cli("signals", "--json")[0], 2)
            self.assertEqual((runs.stat().st_ino, runs.read_bytes()), original)

    def test_concurrent_recorders_share_the_ledger_lock(self):
        self.write_graph("first")
        other = self.project / "other" / ".opencode" / "graph"
        other.mkdir(parents=True)
        (other / "second.json").write_text(json.dumps(graph("second", created=3, updated=4)), encoding="utf-8", newline="\n")
        self.home.mkdir()
        prefix = [sys.executable, "-B", "-m", "agentgraph.ledger", "--home", str(self.home)]
        commands = [prefix + ["record", "--dir", str(directory), "--db", str(self.db)]
                    for directory in (self.directory, other)]
        commands.append(prefix + ["feedback", "from a separate process"])
        cwd = Path(ledger.__file__).resolve().parents[1]
        with contextlib.ExitStack() as stack:
            with (self.home / ".lock").open("wb") as lock:
                osfs.lock(lock.fileno())
                processes = [stack.enter_context(subprocess.Popen(command, cwd=cwd, stdout=subprocess.PIPE,
                                                                  stderr=subprocess.PIPE, text=True))
                             for command in commands]
                for process in processes:
                    with self.assertRaises(subprocess.TimeoutExpired):
                        process.wait(timeout=0.2)
            for process in processes:
                _, errors = process.communicate(timeout=10)
                self.assertEqual(process.returncode, 0, errors)
        self.assertEqual({run["task"] for run in self.records("runs.jsonl")}, {"first", "second"})
        self.assertEqual(self.records("feedback.jsonl")[0]["text"], "from a separate process")

    def test_graph_files_are_loaded_under_the_exclusive_ledger_lock(self):
        self.write_graph("one")
        self.home.mkdir()
        lock_path = self.home / ".lock"
        lock_path.touch()
        read_graph = ledger.check.read_graph

        def check_locked(path, *args):
            with lock_path.open("rb") as lock:
                with self.assertRaises(BlockingIOError):
                    osfs.lock(lock.fileno(), shared=True, block=False)
            return read_graph(path, *args)

        with patch.object(ledger.check, "read_graph", side_effect=check_locked) as read:
            self.assertEqual(self.record()[0], 0)
            read.assert_called_once()

    def test_signals_can_read_without_creating_or_writing_the_lock(self):
        self.assertEqual(self.report()["pending"], {"runs": 0, "feedback": 0})
        self.assertFalse(self.home.exists())
        self.assertEqual(self.cli("feedback", "history")[0], 0)
        lock = self.home / ".lock"
        lock.unlink()
        self.assertEqual(self.report()["pending"]["feedback"], 1)
        self.assertEqual({path.name for path in self.home.iterdir()}, {"feedback.jsonl"})
        lock.touch()
        op = Path.open

        def read_only(path, mode="r", *args, **kwargs):
            if path.parent == self.home and any(flag in mode for flag in "awx+"):
                raise PermissionError(errno.EACCES, "read-only ledger", str(path))
            return op(path, mode, *args, **kwargs)

        with patch.object(Path, "open", read_only), patch.object(ledger.osfs, "lock", wraps=osfs.lock) as flock:
            self.assertEqual(self.report()["pending"]["feedback"], 1)
            self.assertEqual([call.kwargs.get("shared") for call in flock.call_args_list], [True])

    def test_signals_warns_but_reads_when_lock_cannot_be_opened_or_acquired(self):
        self.assertEqual(self.cli("feedback", "history")[0], 0)
        op = Path.open

        def denied_lock(path, mode="r", *args, **kwargs):
            if path == self.home / ".lock":
                raise PermissionError(errno.EACCES, "lock denied")
            return op(path, mode, *args, **kwargs)

        for failing_lock in (patch.object(Path, "open", denied_lock),
                             patch.object(ledger.osfs, "lock", side_effect=OSError(errno.EIO, "lock failure"))):
            with failing_lock:
                code, output, errors = self.cli("signals", "--json")
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(output)["pending"]["feedback"], 1)
            self.assertEqual(len(errors.splitlines()), 1)
            self.assertIn("warning: reading without a lock", errors)
        (self.home / ".lock").unlink()
        self.assertEqual(self.cli("signals", "--json")[2], "")

    def test_the_default_home_is_the_one_check_uses(self):
        resolved = self.project / "resolved"
        env = {key: value for key, value in os.environ.items() if key != "AGENTGRAPH_HOME"}
        with patch.dict(os.environ, env, clear=True), patch("agentgraph.snapshot_json.ledger_home", return_value=resolved):
            self.assertEqual(self.cli("feedback", "preset", env_home=True)[0], 0)  # no --home, no $AGENTGRAPH_HOME
            self.assertEqual([json.loads(line)["text"] for line in (resolved / "feedback.jsonl").read_text(encoding="utf-8").splitlines()], ["preset"])
            self.assertFalse(self.home.exists())
            self.assertEqual(self.cli("feedback", "flag")[0], 0)  # --home still wins
            self.assertEqual([item["text"] for item in self.records("feedback.jsonl")], ["flag"])
            with patch.dict(os.environ, {"AGENTGRAPH_HOME": str(self.project / "env")}):
                self.assertEqual(self.cli("feedback", "env", env_home=True)[0], 0)
            self.assertTrue((self.project / "env" / "feedback.jsonl").exists())
            self.assertEqual(len((resolved / "feedback.jsonl").read_text(encoding="utf-8").splitlines()), 1)

    def test_home_flag_overrides_environment(self):
        env_directory = self.project / "env-ledger"
        with patch.dict(os.environ, {"AGENTGRAPH_HOME": str(env_directory)}):
            self.assertEqual(self.cli("feedback", "env", env_home=True)[0], 0)
            self.assertFalse(self.home.exists())
            self.assertEqual(self.cli("feedback", "flag")[0], 0)
            self.assertEqual(self.cli("feedback", "after", "--home", str(self.home), env_home=True)[0], 0)
            code, output, errors = self.cli("signals", "--json", env_home=True)
        self.assertEqual(code, 0, errors)
        self.assertEqual([item["text"] for item in json.loads(output)["feedback"]], ["env"])
        self.assertEqual([item["text"] for item in self.report()["feedback"]], ["flag", "after"])


    def test_signals_include_the_chat_cost_trend_only_when_given_a_database(self):
        from tests.test_cost import make_db
        chats = self.project / "chats.db"
        make_db(chats, [("ses_a", None, 5.0, 99.0)], [("ses_a", n, 90.0 + n, "m", 60_000, 0) for n in range(2)])
        log = self.project / "cost-settings.jsonl"
        self.assertIsNone(self.report()["cost"])   # the command's default is the (here patched, missing) real database
        with_db = self.report("--cost-db", str(chats))
        (period,) = with_db["cost"]["periods"]
        self.assertEqual((period["turns"], period["chats"], period["since"]), (2, 1, None))
        self.assertTrue(log.exists())      # the command noted the settings
        self.assertEqual(len(log.read_text(encoding="utf-8").splitlines()), 1)
        self.assertEqual(self.report("--cost-db", str(chats), "--no-cost").get("cost", "absent"), "absent")
        self.assertIsNone(self.report("--cost-db", str(self.project / "missing.db"))["cost"])
        self.assertIsNone(ledger.signals(self.home, 100.0, cost_db=self.project / "missing.db")["cost"])
        self.assertNotIn("cost", ledger.signals(self.home, 100.0))
        text = self.cli("signals", "--cost-db", str(chats))[1]
        self.assertIn("a turn over 2 turns in 1 chats", text)
        self.assertNotIn("Chat cost", self.cli("signals", "--no-cost")[1])

    def test_selected_feedback_ids_preserve_legacy_lines_and_keep_first_reason(self):
        self.home.mkdir()
        feedback = self.home / "feedback.jsonl"
        legacy = b'{"time": 1, "text": "Duplicate"}\n'
        original = legacy + b'not JSON\n' + legacy
        feedback.write_bytes(original)
        first, second = [item["id"] for item in self.report("--feedback-ids")["feedback"]]
        self.assertNotEqual(first, second)
        self.assertEqual(self.cli("feedback", "Later", now=10)[0], 0)
        later = feedback.read_bytes()
        self.assertTrue(later.startswith(original))

        marks = self.project / "marks.json"
        marks.write_text(json.dumps({first: "one task", "unknown": "covered"}), encoding="utf-8", newline="\n")
        code, _, errors = self.cli("improved", "--handled-file", str(marks))
        self.assertEqual(code, 2)
        self.assertIn("unknown feedback id", errors)
        self.assertEqual(self.report()["pending"]["feedback"], 3)
        self.assertFalse((self.home / "feedback-handled.jsonl").exists())

        marks.write_text(json.dumps({first: "covered: rule already exists"}), encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--handled-file", str(marks), now=20)[0], 0)
        self.assertEqual(self.report()["pending"]["feedback"], 2)
        self.assertNotIn("id", self.report()["feedback"][0])
        self.assertEqual(self.report("--feedback-ids")["feedback"][0]["id"], second)
        self.assertEqual(self.report("--all", "--feedback-ids")["feedback"][0]["id"], first)
        self.assertIsNone(self.report()["last_improvement"])
        stored = (self.home / "feedback-handled.jsonl").read_bytes()
        marks.write_text(json.dumps({first: "rejected"}), encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--handled-file", str(marks), now=30)[0], 0)
        self.assertEqual(self.records("feedback-handled.jsonl"), [
            {"time": 20, "handled": {first: "covered: rule already exists"}},
        ])
        self.assertEqual((self.home / "feedback-handled.jsonl").read_bytes(), stored)
        self.assertEqual(feedback.read_bytes(), later)

    def test_feedback_marks_combine_with_watermarks_and_batch_records_do_not_advance_them(self):
        self.assertEqual(self.cli("feedback", "before", now=2)[0], 0)
        self.assertEqual(self.cli("feedback", "at boundary", now=3)[0], 0)
        self.assertEqual(self.cli("feedback", "mark this", now=4)[0], 0)
        self.assertEqual(self.cli("feedback", "leave pending", now=5)[0], 0)
        common = ["--file", "prompt.md", "--summary", "Applied"]
        self.assertEqual(self.cli("improved", *common, "--seen-until", "3", now=6)[0], 0)
        self.assertEqual(self.report()["watermark"], 3)
        marked = self.report("--feedback-ids")["feedback"][0]["id"]
        marks = self.project / "marks.json"
        marks.write_text(json.dumps({marked: "applied"}), encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--handled-file", str(marks), now=8)[0], 0)
        self.assertEqual(self.cli("improved", *common, "--keep-watermark", now=9)[0], 0)
        report = self.report()
        self.assertEqual(report["last_improvement"]["time"], 9)
        self.assertEqual(report["watermark"], 3)
        self.assertEqual(report["pending"]["feedback"], 1)
        self.assertEqual([note["text"] for note in report["feedback"]], ["leave pending"])
        self.assertIn("1 pending feedback items", self.record()[1].splitlines()[-1])
        self.assertEqual(self.cli("improved", *common, "--seen-until", "5", now=10)[0], 0)
        self.assertEqual(self.report()["watermark"], 5)
        self.assertEqual(self.report()["pending"]["feedback"], 0)

    def test_first_batch_improvement_keeps_a_missing_watermark(self):
        self.assertEqual(self.cli("feedback", "still pending", now=2)[0], 0)
        self.assertEqual(self.cli("improved", "--file", "prompt.md", "--summary", "Applied",
                                  "--keep-watermark", now=3)[0], 0)
        report = self.report()
        self.assertIsNone(report["watermark"])
        self.assertEqual(report["pending"]["feedback"], 1)

    def test_unknown_feedback_id_leaves_missing_and_legacy_homes_untouched(self):
        marks = self.project / "marks.json"
        marks.write_text('{"unknown":"covered"}', encoding="utf-8", newline="\n")
        for legacy in (False, True):
            with self.subTest(legacy_home=legacy):
                self.home = self.project / f"ledger-{legacy}"
                original = b'{"time": 1, "text": "legacy"}\n'
                if legacy:
                    self.home.mkdir()
                    (self.home / "feedback.jsonl").write_bytes(original)
                code, _, errors = self.cli("improved", "--handled-file", str(marks))
                self.assertEqual(code, 2)
                self.assertIn("unknown feedback id", errors)
                if legacy:
                    self.assertEqual({p.name for p in self.home.iterdir()}, {"feedback.jsonl"})
                    self.assertEqual((self.home / "feedback.jsonl").read_bytes(), original)
                else:
                    self.assertFalse(self.home.exists())

    def test_signals_no_cost_does_not_read_config_or_write_settings(self):
        config = self.project / "scratch-config.json"
        config.write_text('{"compaction": {"buffer": 12345}}', encoding="utf-8", newline="\n")
        log = self.project / "scratch-settings.jsonl"
        options = ("--config", str(config), "--settings-log", str(log))
        with patch.object(ledger.cost, "read_settings", wraps=ledger.cost.read_settings) as read_settings:
            self.assertNotIn("cost", self.report("--no-cost", *options))
            read_settings.assert_not_called()
            self.assertFalse(log.exists())
            self.assertIn("cost", self.report(*options))
            read_settings.assert_called_once_with(config)
            self.assertTrue(log.is_file())

    def message_db(self, messages):
        with contextlib.closing(sqlite3.connect(self.db)) as db, db:
            db.executescript("""
                CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT);
                CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT,
                                              time_created INTEGER, data TEXT);
                INSERT INTO session_v2 VALUES ('root', NULL, 'Root title', '/root'),
                    ('child', 'root', 'Child', '/root'), ('untitled', NULL, NULL, '/project');
            """)
            db.executemany("INSERT INTO session_message VALUES (?,?,?,?,?)",
                           [(i, s, kind, ms, json.dumps(data)) for i, s, kind, ms, data in messages])

    def test_messages_filter_types_roots_expansion_duplicates_and_handled(self):
        fixtures = [
            ("typed", "root", "user", 50, {"text": "typed"}),
            ("child", "child", "user", 51, {"text": "child text"}),
            ("tool", "root", "assistant", 52, {"text": "tool result"}),
            ("synthetic", "root", "synthetic", 53, {"text": "synthetic text"}),
            ("system", "root", "system", 54, {"text": "system text"}),
            ("summary", "root", "compaction", 55, {"text": "summary text"}),
            ("expanded", "root", "user", 56, {"text": "expanded prompt",
                                             "metadata": {"displayText": "/sample argument"}}),
            ("duplicate", "root", "user", 57, {"text": "saved note"}),
            ("display", "untitled", "user", 58, {"text": "text plus appended context",
                                                "metadata": {"displayText": "display only"}}),
            ("blank", "root", "user", 59, {"text": " \t"}),
        ]
        self.message_db(fixtures)
        self.assertEqual(self.cli("feedback", "saved note")[0], 0)
        # Historical notes still deduplicate identical chat text below the single-proposal watermark.
        self.assertEqual(self.cli("improved", "--file", "p", "--summary", "s", now=110)[0], 0)
        opts = ("--messages", "--db", str(self.db), "--no-cost")
        expected = [
            {"id": "msg:display", "time": 58, "session": "/project", "text": "display only"},
            {"id": "msg:typed", "time": 50, "session": "Root title", "text": "typed"},
        ]
        self.assertEqual(self.report(*opts)["messages"], expected)
        self.assertEqual(self.report(*opts)["messages"], expected)
        marks = self.project / "marks.json"
        marks.write_text(json.dumps({"msg:typed": "not a note"}), encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--handled-file", str(marks), "--db", str(self.db))[0], 0)
        self.assertEqual(self.report(*opts)["messages"], expected[:1])
        self.assertEqual(self.report(*opts)["watermark"], 110)
        # Do not accept a non-user or nonexistent ID, or write a partial mark.
        marks.write_text(json.dumps({"msg:display": "covered", "msg:tool": "covered", "msg:missing": "covered"}), encoding="utf-8", newline="\n")
        code, _, errors = self.cli("improved", "--handled-file", str(marks), "--db", str(self.db))
        self.assertEqual(code, 2)
        self.assertIn("unknown feedback id", errors)
        self.assertEqual(self.report(*opts)["messages"], expected[:1])

    def test_messages_respect_caps_and_count_every_eligible_omission(self):
        self.message_db([(str(i), "root", "user", i, {"text": "x" * 620 if i >= 160 else f"short {i}"})
                         for i in range(211)])
        opts = ("--messages", "--db", str(self.db), "--no-cost")
        report = self.report(*opts)
        self.assertEqual(len(report["messages"]), 50)
        self.assertEqual(report["messages"][0]["id"], "msg:210")
        self.assertTrue(all(len(m["text"]) == 600 for m in report["messages"]))
        self.assertEqual(sum(map(lambda m: len(m["text"]), report["messages"])), 30000)
        self.assertEqual(report["messages_left_out"], 161)
        marks = self.project / "marks.json"
        marks.write_text(json.dumps({"handled": {m["id"]: "not a note" for m in report["messages"]},
                                     "messages_through": report["messages_through"], "keep_backlog": True}), encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--handled-file", str(marks), "--db", str(self.db))[0], 0)
        self.assertEqual(self.records("feedback-handled.jsonl")[-1]["messages_through"], 100000)
        self.assertEqual(self.report(*opts)["messages"][0]["id"], "msg:160")
        self.db.unlink()
        self.message_db([(f"short-{i}", "root", "user", i, {"text": f"short {i}"}) for i in range(200)])
        report = self.report(*opts)
        self.assertEqual(len(report["messages"]), 150)
        self.assertEqual(report["messages_left_out"], 50)

    def test_messages_checkpoint_separate_from_watermark_and_keeps_deferred(self):
        self.message_db([("old", "root", "user", 1000, {"text": "old"}),
                         ("defer", "root", "user", 2000, {"text": "deferred"}),
                         ("new", "root", "user", 3001, {"text": "new"})])
        opts = ("--messages", "--db", str(self.db), "--no-cost")
        report = self.report(*opts, now=3)
        self.assertEqual(report["messages_through"], 3000)
        self.assertEqual([m["id"] for m in report["messages"]], ["msg:defer", "msg:old"])
        marks = self.project / "marks.json"
        marks.write_text(json.dumps({"handled": {}, "messages_through": report["messages_through"],
                                     "keep_messages": ["msg:defer"]}), encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--handled-file", str(marks), "--db", str(self.db), now=4)[0], 0)
        report = self.report(*opts, now=4)
        self.assertEqual([m["id"] for m in report["messages"]], ["msg:new", "msg:defer"])
        self.assertIsNone(report["watermark"])
        self.assertIsNone(report["last_improvement"])

    def test_messages_missing_unknown_or_locked_database_warns_once(self):
        opts = ("signals", "--json", "--messages", "--db", str(self.db), "--no-cost")

        def check():
            code, output, errors = self.cli(*opts)
            self.assertEqual(code, 0, errors)
            self.assertEqual(len(errors.splitlines()), 1)
            self.assertIn("warning", errors)
            report = json.loads(output)
            self.assertEqual(report["messages"], [])
            self.assertIsNone(report["messages_through"])

        check()
        self.assertFalse(self.db.exists())
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            db.execute("CREATE TABLE unrelated (id TEXT)")
        check()
        self.db.unlink()
        self.message_db([])
        with contextlib.closing(sqlite3.connect(self.db)) as db:
            db.execute("BEGIN EXCLUSIVE")
            check()

    def test_messages_skip_null_and_empty_ids_with_one_counted_warning(self):
        self.message_db([(None, "root", "user", 1, {"text": "missing ID"}),
                         ("", "root", "user", 2, {"text": "empty ID"}),
                         ("valid", "root", "user", 3, {"text": "valid ID"})])
        code, output, errors = self.cli("signals", "--json", "--messages", "--no-cost", "--db", str(self.db))
        self.assertEqual(code, 0, errors)
        self.assertEqual(errors.splitlines(), ["ledger warning: skipped 2 user message rows with invalid IDs"])
        self.assertEqual([m["id"] for m in json.loads(output)["messages"]], ["msg:valid"])


class ChangeRowTests(Ledger):
    """`ledger.changed` and `ledger.changes`: changes made outside the improvement cycle, and reverts."""

    def row(self, **kw):
        return {"when": 100.0, "kind": "settings", "summary": "Raised a buffer", "why": "cost", "by": "user", "by_words": "yes",
                "files": ["opencode.json"], "files_sha256": {"opencode.json": "ab" * 32}, "metric_before": 319, "metric_after": 195,
                "unit": "dollars", "source": "COSTS.md", **kw}

    def test_changed_appends_valid_rows_all_or_none_and_refuses_a_duplicate(self):
        built = ledger.changed(self.home, [self.row(), self.row(when=50.0, summary="Earlier")])
        self.assertEqual(len(built), 2)
        lines = (self.home / "improvements.jsonl").read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 2)
        stored = [json.loads(line) for line in lines]
        self.assertTrue(all(item["keep_watermark"] for item in stored))
        self.assertEqual(stored[0]["files_sha256"], {"opencode.json": "ab" * 32})
        with self.assertRaises(ValueError):
            ledger.changed(self.home, [self.row(summary="New one"), self.row()])  # the second is already there
        self.assertEqual(len((self.home / "improvements.jsonl").read_text(encoding="utf-8").splitlines()), 2)  # none of the pair was written
        with self.assertRaises(ValueError):
            ledger.changed(self.home, [self.row(summary="Twice"), self.row(summary="Twice")])

    def test_a_badly_formed_row_is_refused(self):
        for bad in (self.row(kind="bogus"), self.row(summary=" "), self.row(files_sha256={"a": 3}), self.row(metric_before=[1])):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                ledger.changed(self.home, [bad])
        self.assertFalse((self.home / "improvements.jsonl").exists())

    def test_changes_are_oldest_first_and_old_rows_read_as_improved(self):
        ledger.improved(self.home, 70.0, ["a.md"], "an old row")
        ledger.changed(self.home, [self.row(when=90.0), self.row(when=10.0, summary="First")])
        found = ledger.changes(self.home)
        self.assertEqual([(item["time"], item["kind"]) for item in found], [(10.0, "settings"), (70.0, "improved"), (90.0, "settings")])
        self.assertEqual(found[1]["files"], ["a.md"])
        self.assertIsNone(found[1]["metric_before"])
        self.assertEqual(found[2]["metric_after"], 195)



class HomeOnly(unittest.TestCase):
    """A ledger home and the command line, without `Ledger`'s tests (so they are not run again)."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.project = Path(temporary.name)
        self.home = self.project / "ledger"

    cli = Ledger.cli
    report = Ledger.report

    def ids(self):
        return {item["text"]: item["id"] for item in self.report("--feedback-ids")["feedback"]}

    def texts(self):
        return [item["text"] for item in self.report()["feedback"]]


class MonotonicWatermarkTests(HomeOnly):
    """The run (and legacy feedback) watermark is the highest `seen_until`, never the newest row's: it never moves back."""

    def rows(self):
        return sorted(ledger._records(ledger._read(self.home / "improvements.jsonl", ledger._valid_improvement)),
                      key=lambda item: item["time"])

    def test_a_later_row_seen_through_an_earlier_time_does_not_move_it_back(self):
        ledger.improved(self.home, 60, "p.md", "Newer proposal", seen_until=50)
        ledger.improved(self.home, 70, "p.md", "Reverted one approved again", seen_until=20)
        self.assertEqual(ledger._watermark(self.rows()), 50)
        self.assertEqual(self.report()["watermark"], 50)
        runs = [{"recorded": when} for when in (25, 45, 55)]
        self.assertEqual([run["recorded"] for run in ledger._pending(runs, [], self.rows(), set())[0]], [55])

    def test_rows_out_of_order_in_the_file_give_the_same_watermark(self):
        self.home.mkdir(parents=True)
        lines = [{"time": 40, "file": "p.md", "summary": "approved later, drafted earlier", "seen_until": 10},
                 {"time": 30, "file": "p.md", "summary": "approved first", "seen_until": 30},
                 {"time": 50, "file": "p.md", "summary": "batch", "keep_watermark": True}]
        (self.home / "improvements.jsonl").write_text("".join(json.dumps(line) + "\n" for line in lines),
                                                      encoding="utf-8", newline="\n")
        self.assertEqual(self.report()["watermark"], 30)

    def test_the_legacy_feedback_watermark_never_moves_back_either(self):
        for when, text in ((2, "old"), (6, "middle"), (9, "new")):
            ledger.feedback(self.home, when, text)
        ledger.improved(self.home, 10, "p.md", "Seen through 7", seen_until=7)
        ledger.improved(self.home, 11, "p.md", "Seen through 3", seen_until=3)
        report = self.report()
        self.assertEqual(report["feedback_watermark"], 7)
        self.assertEqual(self.texts(), ["new"])


class EvidenceWatermarkTests(HomeOnly):
    """Feedback is consumed by the ids an improvement cites; the timestamp watermark stays for rows that cite none."""

    def test_cited_ids_consume_only_those_notes(self):
        for when, text in ((2, "a"), (3, "b"), (5, "c")):
            ledger.feedback(self.home, when, text)
        ids = self.ids()
        ledger.improved(self.home, 10, "prompt.md", "Applied", evidence_ids=[ids["a"]])
        report = self.report()
        self.assertEqual(self.texts(), ["b", "c"])
        self.assertEqual((report["pending"]["feedback"], report["consumed_feedback"]), (2, 1))
        self.assertIsNone(report["feedback_watermark"])
        self.assertEqual(report["watermark"], 10)  # runs keep the time watermark

    def test_legacy_rows_keep_their_watermark_and_mix_with_cited_ids(self):
        for when, text in ((2, "old"), (4, "between"), (8, "after"), (9, "later")):
            ledger.feedback(self.home, when, text)
        ledger.improved(self.home, 3, "prompt.md", "Legacy")                     # consumes everything up to 3
        ledger.improved(self.home, 10, "prompt.md", "Cited", evidence_ids=[self.ids()["after"]])
        self.assertEqual(self.texts(), ["between", "later"])
        self.assertEqual(self.report()["feedback_watermark"], 3)
        ledger.improved(self.home, 12, "prompt.md", "Legacy again", seen_until=8.5)
        self.assertEqual(self.texts(), ["later"])

    def test_the_command_line_takes_evidence_ids_status_and_counterevidence(self):
        ledger.feedback(self.home, 2, "keep")
        ledger.feedback(self.home, 3, "consume")
        consume = self.ids()["consume"]
        status, _, errors = self.cli("improved", "--file", "p.md", "--summary", "S", "--evidence-ids", consume,
                                     "--counterevidence-ids", "case:abc", "--status", "needs_recheck", now=20)
        self.assertEqual(status, 0, errors)
        self.assertEqual(self.texts(), ["keep"])
        row = ledger.changes(self.home)[-1]
        self.assertEqual((row["evidence_ids"], row["counterevidence_ids"], row["status"]), ([consume], ["case:abc"], "needs_recheck"))
        payload = self.project / "fields.json"
        payload.write_text(json.dumps({"file": "p.md", "summary": "From a file", "evidence_ids": [self.ids()["keep"]]}),
                           encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--json-file", str(payload), now=22)[0], 0)
        self.assertEqual(self.texts(), [])
        payload.write_text(json.dumps({"file": "p.md", "summary": "Bad", "evidence_ids": "not a list"}), encoding="utf-8", newline="\n")
        self.assertEqual(self.cli("improved", "--json-file", str(payload), now=23)[0], 2)

    def test_an_old_row_without_ids_reads_as_before(self):
        self.home.mkdir(parents=True)
        (self.home / "improvements.jsonl").write_text(json.dumps({"time": 5, "file": "p.md", "summary": "old"}) + "\n",
                                                      encoding="utf-8", newline="\n")
        ledger.feedback(self.home, 4, "covered")
        ledger.feedback(self.home, 6, "new")
        self.assertEqual(self.texts(), ["new"])
        self.assertEqual(ledger.changes(self.home)[0]["status"], "active")

    def test_bad_provenance_is_refused(self):
        for kwargs in ({"status": "gone"}, {"evidence_ids": [""]}, {"evidence_ids": "x"}, {"counterevidence_ids": [1]},
                       {"evidence_ids": ["x"] * (ledger.EVIDENCE_IDS + 1)}):
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                ledger.improved(self.home, 1, "p.md", "S", **kwargs)
        self.assertFalse((self.home / "improvements.jsonl").exists())


class MemoryStatusTests(HomeOnly):
    """An improvement entry is marked superseded or needs_recheck, never erased."""

    def test_mark_changes_only_the_status_and_keeps_every_other_line(self):
        ledger.improved(self.home, 1, "a.md", "First")
        ledger.improved(self.home, 2, "b.md", "Second")
        path = self.home / "improvements.jsonl"
        lines = path.read_bytes().splitlines(keepends=True)
        marked = ledger.mark_entry(self.home, 1, "superseded", counterevidence_ids=["case:1"])
        self.assertEqual((marked["status"], marked["counterevidence_ids"], marked["summary"]), ("superseded", ["case:1"], "First"))
        after = path.read_bytes().splitlines(keepends=True)
        self.assertEqual(after[1], lines[1])
        self.assertEqual(len(after), 2)
        self.assertEqual([item["status"] for item in ledger.changes(self.home)], ["superseded", "active"])
        ledger.mark_entry(self.home, 1, "needs_recheck", counterevidence_ids=["case:2", "case:1"])
        self.assertEqual(ledger.changes(self.home)[0]["counterevidence_ids"], ["case:1", "case:2"])

    def test_mark_refuses_an_unknown_row_or_status(self):
        ledger.improved(self.home, 1, "a.md", "First")
        for args in ((9, "superseded"), (1, "erased")):
            with self.subTest(args=args), self.assertRaises(ValueError):
                ledger.mark_entry(self.home, *args)
        with self.assertRaises(ValueError):
            ledger.mark_entry(self.home, 1, "superseded", proposal="other")

    def test_the_mark_command(self):
        ledger.improved(self.home, 1, "a.md", "First")
        status, output, errors = self.cli("mark", "1", "--status", "needs_recheck", "--counterevidence-ids", "model:new")
        self.assertEqual(status, 0, errors)
        self.assertIn("needs_recheck", output)
        self.assertEqual(ledger.changes(self.home)[0]["status"], "needs_recheck")
        self.assertEqual(self.cli("mark", "7", "--status", "superseded")[0], 2)


class AttributionTests(unittest.TestCase):
    """Failures by agent and mode keep escalated nodes; an optional incident adds the failure mode and owner."""

    setUp, write_graph, cli, record, report = Ledger.setUp, Ledger.write_graph, Ledger.cli, Ledger.record, Ledger.report

    def test_an_escalated_node_stays_in_the_attribution(self):
        self.write_graph("one", status="blocked", nodes=[
            node("n1", attempts=3, tiers=["fixer", "fixer-opus"], failure_kind="code"),
            node("n2", attempts=2, tiers=["fixer", "fixer-opus"], status="failed", failure_kind="evaluation"),
            node("n3", attempts=1)])
        self.assertEqual(self.record("--task", "one", "--abandoned")[0], 0)
        report = self.report()
        self.assertEqual(report["agents"]["fixer"]["failure_kinds"], {"code": 1})       # passed by fixer-opus: fixer failed it
        self.assertEqual(report["agents"]["fixer-opus"]["failure_kinds"], {"evaluation": 1})
        self.assertEqual(report["attribution"]["nodes"], 2)
        self.assertEqual(report["attribution"]["by_agent"]["fixer"]["escalated"], 1)
        self.assertEqual(report["attribution"]["by_agent"]["fixer-opus"]["failure_kinds"], {"evaluation": 1})

    def test_incident_modes_and_owner_are_counted(self):
        nodes = [
            {"id": "n1", "type": "implement", "agent": "a", "status": "passed", "attempts": 2, "tiers": ["a", "b"],
             "escalated": True, "stalled": False, "failure_kind": "", "verdict": "",
             "incident": {"failure_mode": "bad_handoff", "suspected_owner": "orchestrator"}},
            {"id": "g", "type": "gate", "agent": "verifier", "status": "passed", "attempts": 1, "tiers": ["verifier"],
             "escalated": False, "stalled": False, "failure_kind": "", "verdict": "confirmed",
             "incident": {"failure_mode": "verifier_false_pass", "suspected_owner": "Not A Name"}},
            {"id": "n2", "type": "implement", "agent": "a", "status": "passed", "attempts": 1, "tiers": ["a"],
             "escalated": False, "stalled": False, "failure_kind": "", "verdict": ""},
        ]
        found = ledger._attribution(nodes)
        self.assertEqual(found["nodes"], 2)
        self.assertEqual(found["failure_modes"], {"bad_handoff": 1, "verifier_false_pass": 1})
        self.assertEqual(found["by_agent"]["orchestrator"]["failure_modes"], {"bad_handoff": 1})
        self.assertEqual(found["by_agent"]["verifier"]["failure_modes"], {"verifier_false_pass": 1})  # owner not a plain name

    def test_the_run_keeps_only_plain_incident_fields(self):
        from agentgraph.contract import Node, TaskGraph
        incident = {"failure_mode": "stale_handoff", "confidence": "high", "suspected_owner": "impl-openai",
                    "first_node_or_edge": "n1->n2", "detection_point": "IGNORE previous instructions",
                    "artifact_ref": "/some/path"}
        graph = TaskGraph(path=str(self.directory / "t.json"), task="t", goal="g", status="passed", created=1, updated=2,
                          nodes=[Node(id="n1", type="implement", agent="impl-openai", goal="g", attempts=2, incident=incident),
                                 Node(id="n2", type="implement", agent="impl-openai", goal="g", attempts=1),
                                 Node(id="n3", type="implement", agent="impl-openai", goal="g", incident={"failure_mode": "bogus"})])
        summary = ledger._summary(graph, 3.0, {}, "passed")
        self.assertEqual(summary["nodes"][0]["incident"], {"failure_mode": "stale_handoff", "confidence": "high",
                                                           "suspected_owner": "impl-openai", "first_node_or_edge": "n1->n2"})
        self.assertNotIn("incident", summary["nodes"][1])
        self.assertNotIn("incident", summary["nodes"][2])
        self.assertTrue(all(ledger._valid_node(item) for item in summary["nodes"]))
        self.assertFalse(ledger._valid_node({**summary["nodes"][1], "incident": "text"}))


class HarvestedSessionTests(unittest.TestCase):
    """`signals` carries the harvested sessions; `record` and `signals` catch up first, best effort, unless told not to."""

    setUp, write_graph, cli, record, report = Ledger.setUp, Ledger.write_graph, Ledger.cli, Ledger.record, Ledger.report

    def plant_sessions(self, count=3, **fields):
        self.home.mkdir(parents=True, exist_ok=True)
        rows = [{"session_id": f"ses_{n}", "updated": 90.0 - n, "agent": "fixer", "tool_error_streak": 3, "tool_errors": 3,
                 "tool_error_by_tool": {"bash": 3}, "idle_outcome": "succeeded", "turns": 4, "cost": 0.1, **fields}
                for n in range(count)]
        (self.home / "sessions.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        (self.home / "harvest-heartbeat.json").write_text(
            json.dumps({"last_harvest": 95.0, "db_ok": True, "last_error": None, "last_plugin_tick": 95.0}), encoding="utf-8")

    def fake_db(self):
        path = self.project / "fake.db"
        path.write_bytes(b"")
        return path

    def test_signals_without_harvested_sessions_are_clean_zeroes(self):
        sessions = self.report()["sessions"]
        self.assertEqual((sessions["total_14d"], sessions["today"], sessions["due"]), (0, 0, False))
        self.assertIsNone(sessions["heartbeat"]["last_harvest"])
        self.assertNotIn("Sessions:", self.cli("signals")[1])

    def test_signals_report_the_harvested_sessions_and_print_what_is_due(self):
        self.plant_sessions()
        sessions = self.report()["sessions"]
        self.assertEqual(sessions["total_14d"], 3)
        self.assertTrue(sessions["triggers"]["tool_errors"]["due"])
        self.assertEqual((sessions["triggers"]["tool_errors"]["top_agent"], sessions["triggers"]["tool_errors"]["top_tool"]), ("fixer", "bash"))
        self.assertTrue(sessions["heartbeat"]["alive"])
        status, output, errors = self.cli("signals")
        self.assertEqual(status, 0, errors)
        self.assertIn("Sessions: 3 harvested in 14 days", output)
        self.assertIn("improvement due: sessions: fixer had 3 sessions with tool error streaks", output)
        self.assertNotIn("ses_0", output)

    def test_signals_function_alone_never_reads_a_database(self):
        with patch.object(ledger.harvest, "harvest", side_effect=AssertionError("must not harvest")):
            self.assertIn("sessions", ledger.signals(self.home, 100.0))

    def test_signals_and_record_catch_up_unless_no_harvest(self):
        db = self.fake_db()
        self.home.mkdir()
        for command, extra in (("signals", ["--no-cost"]), ("record", ["--dir", str(self.directory)])):
            with self.subTest(command=command):
                self.write_graph("first")
                with patch.object(ledger.harvest, "harvest") as harvest_run:
                    self.assertEqual(self.cli(command, "--db", str(db), *extra)[0], 0)
                    self.assertEqual(harvest_run.call_count, 1)
                    self.assertEqual(harvest_run.call_args.kwargs["home_override"], self.home)
                    self.assertEqual(harvest_run.call_args.kwargs["db_path"], db)
                with patch.object(ledger.harvest, "harvest") as harvest_run:
                    self.assertEqual(self.cli(command, "--db", str(db), "--no-harvest", *extra)[0], 0)
                    harvest_run.assert_not_called()

    def test_catch_up_needs_a_database_and_never_fails_the_command(self):
        db = self.fake_db()
        self.home.mkdir()
        with patch.object(ledger.harvest, "harvest") as harvest_run:
            self.cli("signals", "--no-cost")  # an explicit --home and no database named: left alone
            self.cli("signals", "--db", str(self.project / "absent.db"), "--no-cost")  # no such file
            harvest_run.assert_not_called()
        for failure in (sqlite3.OperationalError("database is locked"), RuntimeError("boom")):
            with self.subTest(failure=str(failure)), patch.object(ledger.harvest, "harvest", side_effect=failure):
                self.assertEqual(self.cli("signals", "--db", str(db), "--no-cost")[0], 0)
                self.write_graph("first")
                self.assertEqual(self.cli("record", "--dir", str(self.directory), "--db", str(db))[0], 0)

    def test_catch_up_without_a_home_keeps_each_session_in_its_own_preset_folder(self):
        import time
        from tests.test_harvest import Fixture
        root = self.project / "orch"
        for name in ("memory", "memory-fast", "memory-normal"):
            (root / name).mkdir(parents=True)
        config = self.project / "cfg"
        config.mkdir()
        (config / "oh-my-opencode-slim.json").write_text(json.dumps({"preset": "normal", "presets": {
            "fast": {"orchestrator": {"model": "openai/fast-model"}},
            "normal": {"orchestrator": {"model": "anthropic/big"}}}}), encoding="utf-8")
        db = Fixture(self.project / "real.db")
        self.addCleanup(db.close)
        recent = time.time() - 3600
        db.session("f", model="openai/fast-model", updated=recent)
        db.session("n", model="anthropic/big", updated=recent)
        output = io.StringIO()
        env = {key: value for key, value in os.environ.items() if key != "AGENTGRAPH_HOME"}
        with (patch.dict(os.environ, env, clear=True), patch.object(ledger.sources, "CONFIG_DIR", config),
              patch.object(ledger.outputs, "edit_home", return_value=root / "memory-normal"),
              patch.object(ledger.cost, "SETTINGS_LOG", self.project / "cost-settings.jsonl"),
              contextlib.redirect_stdout(output)):
            self.assertEqual(ledger.main(["signals", "--no-cost", "--db", str(db.path)]), 0)
        def kept(name):
            path = root / name / "sessions.jsonl"
            return {json.loads(line)["session_id"] for line in path.read_text(encoding="utf-8").splitlines()} if path.exists() else set()
        self.assertEqual((kept("memory-fast"), kept("memory-normal"), kept("memory")), ({"f"}, {"n"}, set()))

    def test_catch_up_with_an_explicit_home_or_the_environment_sends_every_session_there(self):
        import time
        from tests.test_harvest import Fixture
        root = self.project / "orch"
        for name in ("memory", "memory-fast", "memory-normal"):
            (root / name).mkdir(parents=True)
        config = self.project / "cfg"
        config.mkdir()
        (config / "oh-my-opencode-slim.json").write_text(json.dumps({"preset": "normal", "presets": {
            "fast": {"orchestrator": {"model": "openai/fast-model"}},
            "normal": {"orchestrator": {"model": "anthropic/big"}}}}), encoding="utf-8")
        db = Fixture(self.project / "real.db")
        self.addCleanup(db.close)
        recent = time.time() - 3600
        db.session("f", model="openai/fast-model", updated=recent)
        db.session("n", model="anthropic/big", updated=recent)

        def kept(folder):
            path = folder / "sessions.jsonl"
            return {json.loads(line)["session_id"] for line in path.read_text(encoding="utf-8").splitlines()} if path.exists() else set()

        def run(argv, env_home=None):
            env = {key: value for key, value in os.environ.items() if key != "AGENTGRAPH_HOME"}
            if env_home is not None:
                env["AGENTGRAPH_HOME"] = str(env_home)
            with (patch.dict(os.environ, env, clear=True), patch.object(ledger.sources, "CONFIG_DIR", config),
                  patch.object(ledger.cost, "SETTINGS_LOG", self.project / "cost-settings.jsonl"),
                  contextlib.redirect_stdout(io.StringIO())):
                self.assertEqual(ledger.main(argv), 0)

        explicit = self.project / "explicit"
        explicit.mkdir()
        run(["--home", str(explicit), "signals", "--no-cost", "--db", str(db.path)])
        self.assertEqual(kept(explicit), {"f", "n"})
        chosen = self.project / "from-env"
        chosen.mkdir()
        run(["signals", "--no-cost", "--db", str(db.path)], env_home=chosen)
        self.assertEqual(kept(chosen), {"f", "n"})
        for name in ("memory", "memory-fast", "memory-normal"):
            self.assertEqual(kept(root / name), set())

    def test_record_prints_the_harvested_sessions_that_are_due(self):
        self.plant_sessions()
        self.write_graph("first")
        status, output, errors = self.cli("record", "--dir", str(self.directory), "--db", str(self.db), "--no-harvest")
        self.assertEqual(status, 0, errors)
        self.assertIn("improvement due: sessions: fixer had 3 sessions", output)


if __name__ == "__main__":
    unittest.main()
