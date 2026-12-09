import contextlib
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from agentgraph import status
from tests.launch import bare_env
from tests.test_sources import make_db, row

ROOT = Path(__file__).resolve().parent.parent

NOW = 100_000.0


def node(node_id, status_="pending", depends_on=(), **more):
    return {"id": node_id, "type": "implement", "agent": "impl-openai", "goal": "g " + node_id,
            "status": status_, "depends_on": list(depends_on), "scope": [f"src/{node_id}/"],
            "done_when": "tests pass", **more}


def artifact(path_id, revision):
    return {"id": path_id, "path": f"a/{path_id}/r{revision}", "revision": revision}


GRAPH = {
    "task": "fixture", "goal": "g", "status": "running", "session": "owner", "revision": 1,
    "created": 1, "updated": 2,
    "objectives": [{"id": "o1", "text": "t", "nodes": ["live", "done"]}],
    "nodes": [
        node("done", "passed", artifacts=[artifact("doc", 2)], evidence="ok", attempts=1),
        node("fresh", "pending", ["done"], inputs=[{"from": "done", "artifact": "doc", "revision": 2}]),
        node("old", "pending", ["done"], inputs=[{"from": "done", "artifact": "doc", "revision": 1}]),
        node("blocked-dep", "pending", ["live"]),
        node("live", "running", session="ses_busy"),
        node("quiet", "running", session="ses_idle"),
        node("orphan", "running", session="ses_gone"),
        node("nosession", "running"),
        node("unrep", "pending", session="ses_other_busy"),
        node("back", "returned", session="ses_idle"),
        node("seen", "passed", inputs=[{"from": "done", "artifact": "doc", "revision": 1}], evidence="ok"),
        node("loopy", "failed", attempts=3),
        node("same", "running", session="ses_busy", attempts=2),
    ],
    "events": [
        {"time": 1, "node": "same", "event": "attempt", "note": "tests fail on x"},
        {"time": 2, "node": "same", "event": "retried", "note": "tests fail on x"},
        {"time": 3, "node": "fresh", "event": "attempt", "note": "once"},
    ],
}


class StatusTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        graph_dir = self.dir / ".opencode" / "graph"
        graph_dir.mkdir(parents=True)
        (graph_dir / "fixture.json").write_text(json.dumps(GRAPH), encoding="utf-8")
        self.graph_dir = graph_dir
        self.db = self.dir / "o.db"
        # busy: ses_busy and ses_other_busy; idle since 90s ago: ses_idle; owner idle.
        make_db(self.db, [
            row("owner", updated=1),
            row("ses_busy", "owner", agent="impl-openai", busy=5000, idle=None),
            row("ses_other_busy", "owner", agent="impl-openai", busy=5000, idle=None),
            row("ses_idle", "owner", agent="impl-openai", busy=5000, idle=int((NOW - 90) * 1000)),
        ])

    def run_status(self, *extra):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = status.main(["--task", "fixture", "--dir", str(self.graph_dir), "--db", str(self.db), *extra], now=NOW)
        return code, out.getvalue(), err.getvalue()

    def document(self):
        code, out, _ = self.run_status("--json")
        self.assertEqual(code, 0)
        return json.loads(out)

    def test_lists_what_is_ready_running_and_returned(self):
        doc = self.document()
        self.assertEqual(doc["ready"], ["fresh", "unrep"])  # not `old` (stale input) nor `blocked-dep` (live is running)
        self.assertEqual(doc["returned"], ["back"])
        by_id = {item["id"]: item for item in doc["running"]}
        self.assertEqual({key: item["liveness"] for key, item in by_id.items()},
                         {"live": "live", "quiet": "quiet", "orphan": "orphan", "nosession": "orphan", "same": "live"})
        self.assertAlmostEqual(by_id["quiet"]["idle_since"], NOW - 90)
        self.assertEqual([item["id"] for item in doc["unreported"]], ["unrep"])
        self.assertEqual(doc["liveness"], {"live": 2, "quiet": 1, "orphan": 2, "unreported": 1})
        self.assertTrue(doc["database"])

    def test_stale_inputs_and_passed_nodes_whose_inputs_changed(self):
        doc = self.document()
        self.assertEqual({(item["node"], item["read"], item["current"]) for item in doc["stale_inputs"]},
                         {("old", 1, 2), ("seen", 1, 2)})
        self.assertEqual(doc["passed_inputs_changed"], ["seen"])

    def test_stall_candidates(self):
        doc = self.document()
        stalls = {item["id"]: item["reasons"] for item in doc["stall_candidates"]}
        self.assertEqual(set(stalls), {"loopy", "same"})
        self.assertEqual(stalls["loopy"], ["3 attempts"])
        self.assertEqual(stalls["same"], ["two attempts with the same note"])

    def test_check_result_is_one_line_from_the_existing_check(self):
        doc = self.document()
        self.assertFalse(doc["check"]["ok"])  # the fixture's passed `seen` reads a stale input, which check reports
        self.assertTrue(any("stale input" in problem for problem in doc["check"]["problems"]))
        self.assertTrue(doc["check"]["headline"].startswith("PROBLEMS fixture"))
        self.assertIsInstance(doc["check"]["problems"], list)
        code, text, _ = self.run_status()
        self.assertEqual(code, 0)
        self.assertTrue(any(line.startswith("check: PROBLEMS (3)") for line in text.splitlines()))

    def test_plain_text_is_short_and_names_liveness(self):
        _, text, _ = self.run_status()
        self.assertLess(len(text.splitlines()), 12)
        self.assertIn("ready: fresh unrep", text)
        self.assertIn("quiet 1m", text)  # idle 90 seconds
        self.assertIn("orphan", text)
        self.assertIn("stall candidates: loopy", text)

    def test_header_has_a_progress_bar_and_keeps_json_plain(self):
        _, text, _ = self.run_status()  # a captured stream is not a terminal: ASCII bar, no colour
        first = text.splitlines()[0]
        self.assertTrue(first.startswith("fixture  running  ##........ 2/13 passed"), first)
        self.assertNotIn("\x1b", text)
        doc = self.document()
        self.assertEqual(doc["progress"], {"passed": 2, "total": 13})
        self.assertNotIn("#", json.dumps(doc["progress"]))

    def test_render_draws_unicode_bars_and_colour_only_when_asked(self):
        doc = self.document()
        fancy = status.render(doc, unicode=True)
        self.assertIn("██░░░░░░░░ 2/13 passed", fancy.splitlines()[0])
        self.assertNotIn("\x1b", fancy)
        coloured = status.render(doc, unicode=True, color=True)
        self.assertIn("\x1b[", coloured)
        plain = re.sub(r"\x1b\[[0-9;]*m", "", coloured)
        self.assertEqual(plain, fancy)  # same words with or without colour
        done = dict(doc, progress={"passed": 4, "total": 4})
        self.assertIn("██████████ 4/4 passed", status.render(done, unicode=True))
        empty = dict(doc, progress={"passed": 0, "total": 0})
        self.assertIn("░░░░░░░░░░ 0/0 passed", status.render(empty, unicode=True))

    def test_unreadable_database_leaves_liveness_unknown_not_orphan(self):
        self.db.unlink()
        doc = self.document()
        self.assertFalse(doc["database"])
        states = {item["id"]: item["liveness"] for item in doc["running"]}
        self.assertEqual(states["live"], None)
        self.assertEqual(states["nosession"], "orphan")
        self.assertIn("unreadable", self.run_status()[1])

    def test_is_read_only_and_reports_a_missing_task(self):
        before = (self.graph_dir / "fixture.json").read_bytes(), self.db.read_bytes()
        self.run_status()
        self.assertEqual((self.graph_dir / "fixture.json").read_bytes(), before[0])
        self.assertEqual(self.db.read_bytes(), before[1])
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = status.main(["--task", "nope", "--dir", str(self.graph_dir)])
        self.assertEqual((code, out.getvalue()), (2, ""))
        self.assertIn("not found", err.getvalue())

    def test_graph_flag_appends_the_compact_live_graph_and_leaves_json_alone(self):
        _, plain, _ = self.run_status()
        code, text, err = self.run_status("--graph")
        self.assertEqual((code, err), (0, ""))
        self.assertTrue(text.startswith(plain), "the normal text comes first, unchanged")
        block = text[len(plain):].strip("\n").splitlines()
        self.assertTrue(block[0].startswith("fixture . running . steps 2/13 . "), block)  # ASCII: not a terminal
        self.assertTrue(any(line.startswith("Flow  ") for line in block), block)
        self.assertTrue(any("impl-openai" in line for line in block), block)
        self.assertTrue(all(ord(ch) < 128 for line in block for ch in line))
        self.assertNotIn("\x1b", text)
        self.assertEqual(self.run_status("--json", "--graph")[1], self.run_status("--json")[1])

    def test_graph_snapshot_and_block(self):
        graph, _ = status.find_graph("fixture", self.graph_dir)
        from agentgraph.sources import _read_checked
        sessions, _ = _read_checked(self.db)
        known = {item.id: item for item in sessions}
        snap = status.graph_snapshot(graph, known, now=NOW)
        self.assertEqual(snap.root.id, "owner")
        self.assertEqual({item.id for item in snap.sessions}, {"ses_busy", "ses_other_busy", "ses_idle"})
        self.assertEqual(snap.graphs, [graph])
        bare = status.graph_snapshot(graph, None, now=NOW)
        self.assertEqual((bare.root, bare.sessions, bare.known), (None, [], None))
        for width in (40, 80, 120):
            block = status.graph_block(graph, known, now=NOW, width=width, unicode=True)
            self.assertTrue(all(len(line) <= width for line in block.splitlines()))
            self.assertIn("2 running", block.splitlines()[0])
        self.assertIn("[▶ live]", status.graph_block(graph, known, now=NOW, width=120, unicode=True))


class NarrowStdoutTests(unittest.TestCase):
    """A task name the stdout encoding cannot write (Windows: a cp1252 pipe or file) never ends `status` with
    UnicodeEncodeError, run straight or through the Python launcher (agentgraph.cli)."""

    TASK = "win-\u6d4b\u8bd5"

    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.graph_dir = self.dir / ".opencode" / "graph"
        self.graph_dir.mkdir(parents=True)
        raw = {**GRAPH, "task": self.TASK, "session": None, "objectives": [{"id": "o1", "text": "t", "nodes": ["done"]}],
               "nodes": [node("done", "passed", evidence="ok")], "events": []}
        (self.graph_dir / "win.json").write_text(json.dumps(raw), encoding="utf-8")

    def args(self, *extra):
        return ["--task", self.TASK, "--dir", str(self.graph_dir), "--db", str(self.dir / "none.db"), *extra]

    def test_a_cp1252_child_exits_0_with_the_name_escaped(self):
        env = bare_env(PYTHONIOENCODING="cp1252", PYTHONPATH=str(ROOT))
        for module in (["agentgraph.status"], ["agentgraph.cli", "status"]):
            for extra in ((), ("--graph",)):
                with self.subTest(module=module[0], extra=extra):
                    done = subprocess.run([sys.executable, "-P", "-m", *module, *self.args(*extra)], env=env,
                                          capture_output=True, timeout=60)
                    self.assertEqual(done.returncode, 0, done.stderr.decode("utf-8", "replace")[-400:])
                    self.assertNotIn(b"UnicodeEncodeError", done.stderr)
                    out = done.stdout.decode("utf-8" if os.name == "nt" else "cp1252")
                    self.assertTrue(self.TASK in out or "win-\\u6d4b\\u8bd5" in out, out[:200])
                    self.assertIn("ready:", out)

    def test_the_print_fallback_escapes_what_the_stream_cannot_write(self):
        raw = io.BytesIO()
        narrow = io.TextIOWrapper(raw, encoding="cp1252", newline="\n")
        with contextlib.redirect_stdout(narrow):
            status._print(f"{self.TASK}  done \u2014 ok")
        narrow.flush()
        self.assertEqual(raw.getvalue(), b"win-\\u6d4b\\u8bd5  done \x97 ok\n")  # cp1252 has the em dash

    def test_a_drawing_error_never_breaks_the_text_or_the_exit_code(self):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(status, "graph_block", side_effect=RuntimeError("no room")), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = status.main(self.args("--graph"))
        self.assertEqual((code, err.getvalue()), (0, ""))
        self.assertIn("ready:", out.getvalue())
        self.assertTrue(out.getvalue().rstrip().endswith("(live graph not drawn: no room)"), out.getvalue())


if __name__ == "__main__":
    unittest.main()
