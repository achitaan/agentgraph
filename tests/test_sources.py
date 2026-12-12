import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from agentgraph import sources
from tests.winskip import needs_fifo, needs_symlinks
from agentgraph.sources import (
    StampCache,
    build_snapshot,
    find_graph_dir,
    load_graphs,
    load_roster,
    load_sessions,
    pretty_model,
)

SCHEMA = (
    "CREATE TABLE session_v2 (id TEXT, parent_id TEXT, agent TEXT, model TEXT, title TEXT, "
    "directory TEXT, cost REAL, tokens_input INT, tokens_output INT, time_created INT, "
    "time_updated INT, time_busy INT, time_idle INT)"
)


def make_db(path: Path, rows):
    conn = sqlite3.connect(path)
    conn.execute(SCHEMA)
    conn.executemany("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    conn.commit()
    conn.close()


MODEL = json.dumps({"id": "claude-fable-5-2-fast", "providerID": "anthropic", "variant": "high"})


def row(sid, parent=None, agent="orchestrator", model=MODEL, directory="/p", created=1000, updated=2000, busy=None, idle=None):
    return (sid, parent, agent, model, "t-" + sid, directory, 1.5, 10, 20, created, updated, busy, idle)


class PrettyModel(unittest.TestCase):
    def test_examples(self):
        self.assertEqual(pretty_model("openai/gpt-6.1-sol-ultrafast"), "GPT-6.1 Sol Ultrafast")
        self.assertEqual(pretty_model("anthropic/claude-fable-5-2-fast"), "Claude Fable 5.2 Fast")
        self.assertEqual(pretty_model("google/gemini-4-carbon"), "Gemini 4 Carbon")


def write_config(d: Path):
    (d / "agents").mkdir(parents=True, exist_ok=True)
    cfg = {
        "preset": "p",
        "presets": {
            "p": {
                "impl-openai": {"model": "openai/gpt-6.1-sol-ultrafast", "variant": "low"},
                "orchestrator": {"model": ["anthropic/claude-fable-5-2-fast"], "variant": "high"},
                "oracle": {"model": [{"id": "google/gemini-4-carbon", "variant": "xhigh"}]},
            }
        },
        "council": {
            "default_preset": "c",
            "presets": {"c": {"alpha": {"model": "google/gemini-4-carbon", "variant": "high"}}},
        },
    }
    (d / "oh-my-opencode-slim.json").write_text(json.dumps(cfg), encoding="utf-8")
    (d / "agents" / "reviewer.md").write_text(
        "---\ndescription: x\nmodel: openai/gpt-6.2-astra-ultrafast\nvariant: high\n---\nbody\n",
        encoding="utf-8",
    )


class Roster(unittest.TestCase):
    def test_native_agent_model_variant_and_optional_variant_field(self):
        with tempfile.TemporaryDirectory() as t:
            directory = Path(t)
            write_config(directory)
            (directory / "agents/native.md").write_text("---\nmodel: a/b#high\n---\nNative agent", encoding="utf-8")
            (directory / "agents/explicit.md").write_text("---\nmodel: a/c\nvariant: low\n---\n", encoding="utf-8")
            agents, warnings = load_roster(directory)
        self.assertEqual(warnings, [])
        by_name = {agent.name: agent for agent in agents}
        self.assertEqual((by_name["native"].model, by_name["native"].effort), ("B", "high"))
        self.assertEqual((by_name["explicit"].model, by_name["explicit"].effort), ("C", "low"))

    def test_native_missing_model_duplicate_and_disabled_are_skipped(self):
        with tempfile.TemporaryDirectory() as t:
            directory = Path(t)
            write_config(directory)
            (directory / "agents/no-model.md").write_text("---\ndescription: No model\n---\nmodel: a/body", encoding="utf-8")
            (directory / "agents/impl-openai.md").write_text("---\nmodel: a/replacement#high\n---\n", encoding="utf-8")
            (directory / "agents/disabled.md.disabled").write_text("---\nmodel: a/disabled#high\n---\n", encoding="utf-8")
            agents, warnings = load_roster(directory)
        self.assertEqual(warnings, [])
        self.assertEqual([agent.name for agent in agents],
                         ["orchestrator", "impl-openai", "oracle", "councillor-alpha", "reviewer"])
        implementer, = [agent for agent in agents if agent.name == "impl-openai"]
        self.assertEqual((implementer.model, implementer.effort), ("GPT-6.1 Sol Ultrafast", "low"))

    def test_full(self):
        with tempfile.TemporaryDirectory() as t:
            write_config(Path(t))
            agents, warnings = load_roster(Path(t))
        self.assertEqual(warnings, [])
        self.assertEqual([a.name for a in agents], ["orchestrator", "impl-openai", "oracle", "councillor-alpha", "reviewer"])
        by = {a.name: a for a in agents}
        self.assertEqual(by["orchestrator"].model, "Claude Fable 5.2 Fast")
        self.assertEqual(by["orchestrator"].group, "hub")
        self.assertEqual(by["oracle"].effort, "xhigh")
        self.assertEqual(by["impl-openai"].pool, 3)
        self.assertEqual(by["impl-openai"].group, "build")
        self.assertEqual(by["councillor-alpha"].group, "council")
        self.assertEqual(by["reviewer"].model, "GPT-6.2 Astra Ultrafast")
        self.assertEqual(by["reviewer"].effort, "high")

    def test_reviewer_file_is_optional_and_never_duplicates_the_preset(self):
        with tempfile.TemporaryDirectory() as t:
            directory = Path(t)
            write_config(directory)
            (directory / "agents" / "reviewer.md").unlink()
            agents, warnings = load_roster(directory)
            self.assertEqual(warnings, [])
            self.assertEqual([a.name for a in agents], ["orchestrator", "impl-openai", "oracle", "councillor-alpha"])
            (directory / "agents").rmdir()
            agents, warnings = load_roster(directory)
            self.assertEqual(warnings, [])
            self.assertNotIn("reviewer", [a.name for a in agents])

            write_config(directory)  # restores agents/reviewer.md
            cfg = json.loads((directory / "oh-my-opencode-slim.json").read_text(encoding="utf-8"))
            cfg["presets"]["p"]["reviewer"] = {"model": "anthropic/claude-opus-5-5", "variant": "xhigh"}
            (directory / "oh-my-opencode-slim.json").write_text(json.dumps(cfg), encoding="utf-8")
            agents, warnings = load_roster(directory)
        self.assertEqual(warnings, [])
        reviewers = [a for a in agents if a.name == "reviewer"]
        self.assertEqual([(a.model, a.effort, a.group) for a in reviewers], [("Claude Opus 5.5", "xhigh", "verify")])

    def test_disabled_agents_are_never_in_the_roster(self):
        with tempfile.TemporaryDirectory() as t:
            directory = Path(t)
            write_config(directory)
            cfg = json.loads((directory / "oh-my-opencode-slim.json").read_text(encoding="utf-8"))
            cfg["presets"]["p"]["fixer"] = {"model": "openai/gpt-6.1-sol-ultrafast"}
            cfg["disabled_agents"] = ["fixer", "observer", "native", "councillor-alpha", 7]
            (directory / "oh-my-opencode-slim.json").write_text(json.dumps(cfg), encoding="utf-8")
            (directory / "agents/native.md").write_text("---\nmodel: a/b#high\n---\n", encoding="utf-8")
            agents, warnings = load_roster(directory)
            self.assertEqual(warnings, [])
            self.assertEqual([a.name for a in agents], ["orchestrator", "impl-openai", "oracle", "reviewer"])
            gd = directory / "graphs"
            gd.mkdir()
            snap = build_snapshot(directory, gd, directory / "no.db", now=1.0)
            self.assertEqual(snap.disabled_agents, ["fixer", "observer", "native", "councillor-alpha"])
            cfg["disabled_agents"] = "fixer"
            (directory / "oh-my-opencode-slim.json").write_text(json.dumps(cfg), encoding="utf-8")
            agents, warnings = load_roster(directory)
            self.assertIn("fixer", [a.name for a in agents])
            self.assertEqual(warnings, ["roster: disabled_agents is not a list"])

    def test_missing(self):
        with tempfile.TemporaryDirectory() as t:
            agents, warnings = load_roster(Path(t))
        self.assertEqual(agents, [])
        self.assertTrue(warnings)

    def test_malformed(self):
        with tempfile.TemporaryDirectory() as t:
            (Path(t) / "oh-my-opencode-slim.json").write_text("{nope", encoding="utf-8")
            agents, warnings = load_roster(Path(t))
        self.assertEqual(agents, [])
        self.assertTrue(warnings)


class Graphs(unittest.TestCase):
    def test_graph_record_caps_and_truncation_metadata(self):
        from agentgraph.contract import MAX_NODES, MAX_EVENTS, MAX_OBJECTIVES
        from agentgraph.sources import graph_from_raw

        self.assertEqual((MAX_NODES, MAX_EVENTS, MAX_OBJECTIVES), (1000, 2000, 200))
        for field, limit in (("nodes", MAX_NODES), ("events", MAX_EVENTS), ("objectives", MAX_OBJECTIVES)):
            for count in (limit, limit + 1):
                with self.subTest(field=field, count=count):
                    raw = {field: [{"id": str(i), "note": str(i)} for i in range(count)]}
                    loaded = graph_from_raw(raw, Path("test.json"))
                    records = getattr(loaded, field)
                    self.assertEqual(len(records), min(limit, count))
                    self.assertEqual(loaded.truncated, [f"{field}: kept {limit} of {count}"] if count > limit else [])
                    self.assertEqual(records[-1].note if field == "events" else records[-1].id, str(limit - 1))
                    self.assertEqual(len(raw[field]), count)

    def test_malformed_records_cannot_bypass_caps(self):
        from agentgraph.sources import graph_from_raw

        loaded = graph_from_raw({"nodes": [None] * 1000 + [{"id": "beyond"}]}, Path("test.json"))
        self.assertEqual(loaded.nodes, [])
        self.assertEqual(loaded.truncated, ["nodes: kept 1000 of 1001"])

    def test_loading_truncated_graph_warns_for_each_field(self):
        with tempfile.TemporaryDirectory() as t:
            path = Path(t) / "large.json"
            path.write_text(json.dumps({"nodes": [{}] * 1001, "events": [{}] * 2001,
                                        "objectives": [{}] * 201}), encoding="utf-8")
            graphs, warnings = load_graphs(path.parent)
        self.assertEqual(len(graphs), 1)
        self.assertEqual(graphs[0].truncated, ["nodes: kept 1000 of 1001", "events: kept 2000 of 2001",
                                              "objectives: kept 200 of 201"])
        self.assertEqual(len(warnings), 3)
        for notice, warning in zip(graphs[0].truncated, warnings):
            self.assertIn("large.json", warning)
            self.assertIn(notice, warning)

    def test_truncation_defaults_do_not_share_state(self):
        from agentgraph.sources import graph_from_raw

        first = graph_from_raw({}, Path("first.json"))
        second = graph_from_raw({}, Path("second.json"))
        first.truncated.append("test")
        self.assertEqual(second.truncated, [])

    def test_artifact_loading_skips_malformed_records_without_coercion(self):
        from dataclasses import asdict
        from agentgraph.sources import graph_from_raw

        valid = {"id": " report ", "path": " .opencode/artifacts/report.md ", "revision": 10**100}
        inputs = {"from": " producer ", "artifact": " report ", "revision": 10**100}
        for field, entry in (("artifacts", valid), ("inputs", inputs)):
            malformed = [None, "entry", [], {}]
            for key in entry:
                for value in (None, True, [], "", " \t", 0, -1, 1.5):
                    malformed.append({**entry, key: value})
                malformed.append({k: v for k, v in entry.items() if k != key})
            raw = {"nodes": [{field: [*malformed, {**entry, "unknown": "ignored"}]}, {},
                             {field: None}, {field: entry}, {field: "entry"}]}
            loaded = graph_from_raw(raw, Path("test.json"))
            records = getattr(loaded.nodes[0], field)
            expected = dict(entry)
            if field == "inputs":
                expected["from_node"] = expected.pop("from")
            self.assertEqual([asdict(record) for record in records], [expected])
            for node in loaded.nodes[1:]:
                self.assertEqual(getattr(node, field), [])

    def test_pattern_and_feedback_loading_is_tolerant(self):
        from agentgraph.sources import graph_from_raw

        raw = {"nodes": [{}, {"pattern": "route", "feedback_to": ["n1", "n2"]},
                         {"pattern": 1, "feedback_to": "n1"},
                         {"pattern": None, "feedback_to": ["n1", 2]}]}
        loaded = graph_from_raw(raw, Path("task.json"))
        self.assertEqual([(n.pattern, n.feedback_to) for n in loaded.nodes],
                         [("", []), ("route", ["n1", "n2"]), ("", []), ("", [])])

    def test_graph_from_raw_uses_display_coercions_and_defaults(self):
        from agentgraph.sources import graph_from_raw

        path = Path("/project/.opencode/graph/example.json")
        raw = {"revision": "2", "updated": "15", "session": [], "amendments": [12],
               "nodes": [None, {"id": 1, "depends_on": "missing", "scope": [12], "stalled": "false"}],
               "objectives": [None, {"id": "o1", "nodes": [1]}],
               "events": [None, {"time": "2", "event": "declared"}]}
        graph = graph_from_raw(raw, path)
        self.assertEqual((graph.path, graph.task, graph.status), (str(path), "example", "running"))
        self.assertEqual((graph.created, graph.updated, graph.revision, graph.session), (0, 15, 1, None))
        self.assertEqual(graph.amendments, ["12"])
        self.assertEqual(len(graph.nodes), 1)
        self.assertEqual((graph.nodes[0].id, graph.nodes[0].type, graph.nodes[0].status), ("1", "implement", "pending"))
        self.assertEqual(graph.nodes[0].depends_on, [])
        self.assertEqual(graph.nodes[0].scope, ["12"])
        self.assertTrue(graph.nodes[0].stalled)
        self.assertEqual([o.nodes for o in graph.objectives], [["1"]])
        self.assertEqual([e.time for e in graph.events], [2])

    def test_graph_from_raw_does_not_raise_on_large_numeric_values(self):
        from agentgraph.sources import graph_from_raw

        huge = 10**400
        graph = graph_from_raw({"updated": huge, "nodes": [{"started": huge, "attempts": huge}],
                                "events": [{"time": huge}]}, Path("task.json"))
        self.assertEqual(graph.updated, 0)
        self.assertIsNone(graph.nodes[0].started)
        self.assertEqual(graph.nodes[0].attempts, huge)
        self.assertEqual(graph.events[0].time, 0)

    def test_load(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            (d / "old.json").write_text(json.dumps({"task": "old", "updated": 5, "status": "passed", "extra": 1}), encoding="utf-8")
            (d / "bare.json").write_text(json.dumps({"updated": 9, "nodes": [{"id": "n1", "type": "check", "agent": "x", "goal": "g", "depends_on": None, "scope": None}], "events": None}), encoding="utf-8")
            (d / "bad.json").write_text("{oops", encoding="utf-8")
            graphs, warnings = load_graphs(d)
        self.assertEqual([g.task for g in graphs], ["bare", "old"])
        self.assertEqual(graphs[0].nodes[0].depends_on, [])
        self.assertEqual(graphs[0].nodes[0].scope, [])
        self.assertEqual(graphs[0].events, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("bad.json", warnings[0])

    def test_missing(self):
        self.assertEqual(load_graphs(None), ([], []))
        self.assertEqual(load_graphs(Path("/nonexistent/zzz")), ([], []))

    def test_find(self):
        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            (base / ".opencode" / "graph").mkdir(parents=True)
            sub = base / "a" / "b"
            sub.mkdir(parents=True)
            with patch("agentgraph.sources.Path.home", return_value=base):
                self.assertEqual(find_graph_dir(sub), base / ".opencode" / "graph")


class GraphFileSafety(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))

    @unittest.skipUnless(os.name == "nt", "requires Windows junctions")
    def test_junction_named_as_graph_is_refused(self):
        target = self.directory / "target"
        target.mkdir()
        link = self.directory / "link.json"
        subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(link), str(target)],
                       capture_output=True, check=True)
        try:
            graphs, warnings = load_graphs(self.directory)
            self.assertEqual(graphs, [])
            self.assertEqual(len(warnings), 1)
            self.assertIn(link.name, warnings[0])
        finally:
            os.rmdir(link)

    @needs_symlinks
    def test_symlinks_to_valid_and_oversized_graphs_are_refused(self):
        for size in (0, 2 * 1024 * 1024):
            with self.subTest(size=size):
                target = self.directory / "target.txt"
                target.write_text('{"task":"target"}' + " " * size, encoding="utf-8")
                link = self.directory / "link.json"
                link.symlink_to(target)
                try:
                    graphs, warnings = load_graphs(self.directory)
                    self.assertEqual(graphs, [])
                    self.assertEqual(len(warnings), 1)
                    self.assertIn("link.json", warnings[0])
                finally:
                    link.unlink()

    @needs_fifo
    def test_fifo_is_refused_without_blocking(self):
        fifo = self.directory / "pipe.json"
        os.mkfifo(fifo)
        code = ("import json,sys; from pathlib import Path; from agentgraph.sources import load_graphs; "
                "g,w=load_graphs(Path(sys.argv[1])); print(json.dumps([len(g),w]))")
        try:
            result = subprocess.run([sys.executable, "-c", code, str(self.directory)],
                                    capture_output=True, text=True, timeout=2)
        except subprocess.TimeoutExpired:
            self.fail("loading a graph FIFO blocked")
        self.assertEqual(result.returncode, 0, result.stderr)
        count, warnings = json.loads(result.stdout)
        self.assertEqual(count, 0)
        self.assertEqual(len(warnings), 1)
        self.assertIn("not a regular file", warnings[0])

    def test_byte_limit_accepts_exact_cap_and_rejects_one_extra_byte(self):
        path = self.directory / "size.json"
        cap = 2 * 1024 * 1024
        text = '{"task":"size"}'
        path.write_text(text + " " * (cap - len(text)), encoding="utf-8")
        graphs, warnings = load_graphs(self.directory)
        self.assertEqual([graph.task for graph in graphs], ["size"])
        self.assertEqual(warnings, [])
        with path.open("ab") as stream:
            stream.write(b" ")
        graphs, warnings = load_graphs(self.directory)
        self.assertEqual(graphs, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("2097152", warnings[0])

    def test_growing_file_cannot_bypass_byte_limit(self):
        from agentgraph import sources
        from types import SimpleNamespace

        path = self.directory / "growing.json"
        path.write_text("{}" + " " * (2 * 1024 * 1024), encoding="utf-8")
        actual = path.stat()
        with patch.object(sources.os, "fstat", return_value=SimpleNamespace(st_mode=actual.st_mode, st_size=0)):
            graphs, warnings = load_graphs(self.directory)
        self.assertEqual(graphs, [])
        self.assertTrue(warnings)

    def test_only_200_newest_files_by_mtime_are_read(self):
        for i in range(203):
            path = self.directory / f"{i:03}.json"
            path.write_text(json.dumps({"task": str(i), "updated": 203 - i}), encoding="utf-8")
            # NTFS timestamps have 100 ns resolution.
            os.utime(path, ns=(1_000_000_000 + i * 1000, 1_000_000_000 + i * 1000))
        graphs, warnings = load_graphs(self.directory)
        self.assertEqual({graph.task for graph in graphs}, {str(i) for i in range(3, 203)})
        self.assertEqual(len(warnings), 1)
        self.assertIn("3", warnings[0])
        self.assertIn("200", warnings[0])


class GraphDiscoverySafety(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.base / "home"
        self.home.mkdir()
        self.enterContext(patch("agentgraph.sources.Path.home", return_value=self.home))

    def graph_dir(self, directory):
        graph_dir = directory / ".opencode/graph"
        graph_dir.mkdir(parents=True)
        return graph_dir

    def test_outside_home_does_not_search_shared_ancestors(self):
        self.graph_dir(self.base)
        outside = self.base / "outside/project"
        outside.mkdir(parents=True)
        self.assertIsNone(find_graph_dir(outside))

    def test_walk_includes_home_but_never_its_parent(self):
        self.graph_dir(self.base)
        project = self.home / "project/subdir"
        project.mkdir(parents=True)
        self.assertIsNone(find_graph_dir(project))
        trusted = self.graph_dir(self.home)
        self.assertEqual(find_graph_dir(project), trusted)

    def foreign_owner(self):
        """The directory looks owned by somebody else: another uid on POSIX, another owner SID on Windows."""
        if os.name == "nt":
            return patch("agentgraph.fileio.owned_by_me", return_value=False)
        return patch("agentgraph.sources.os.getuid", return_value=os.getuid() + 1)

    def test_foreign_owned_directory_is_skipped_with_warning(self):
        foreign = self.graph_dir(self.home / "project")
        warnings = []
        with self.foreign_owner():
            self.assertIsNone(find_graph_dir(foreign.parent.parent, warnings=warnings))
        self.assertEqual(len(warnings), 1)
        self.assertIn(str(foreign), warnings[0])
        self.assertIn("owned", warnings[0])

    def test_discovery_warning_reaches_snapshot(self):
        foreign = self.graph_dir(self.home / "project")
        with (self.foreign_owner(),
              patch("agentgraph.sources.load_roster", return_value=([], [])),
              patch("agentgraph.sources._read_checked", return_value=([], []))):
            snapshot = build_snapshot(cwd=foreign.parent.parent, now=1)
        self.assertEqual(snapshot.graphs, [])
        self.assertTrue(any(str(foreign) in warning and "owned" in warning for warning in snapshot.warnings))


class Sessions(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "o.db"
        make_db(
            self.db,
            [
                row("r1", directory="/a", updated=3000),
                row("r2", directory="/b", updated=5000, busy=100, idle=None),
                row("r3", directory="/a", updated=4000),
                row("c1", parent="r1", agent="impl-openai", created=1100, busy=200, idle=100),
                row("c2", parent="r1", agent="impl-openai", created=1050, busy=100, idle=200),
                row("g1", parent="c1", agent="explorer", created=1200, model="not json"),
                row("x1", parent="r2", agent="impl-openai", created=1300),
            ],
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_latest(self):
        root, kids, w = load_sessions(self.db)
        self.assertEqual(root.id, "r2")
        self.assertEqual([k.id for k in kids], ["x1"])
        self.assertEqual(w, [])

    def test_a_side_chat_is_never_the_main_chat(self):
        db = Path(self.tmp.name) / "side.db"
        make_db(db, [row("r1", directory="/a", updated=3000),
                     row("s1", directory="/a", agent="side-chat", updated=9000),
                     row("s2", directory="/b", agent="side-chat", updated=9500)])
        self.assertEqual(load_sessions(db)[0].id, "r1")
        self.assertEqual(load_sessions(db, directory="/a")[0].id, "r1")
        self.assertEqual(load_sessions(db, directory="/b")[0].id, "r1")
        self.assertEqual(load_sessions(db, root_id="s1")[0].id, "s1")
        only = Path(self.tmp.name) / "only.db"
        make_db(only, [row("s3", directory="/a", agent="side-chat", updated=1)])
        self.assertEqual(load_sessions(only)[0].id, "s3")

    def test_directory(self):
        root, kids, _ = load_sessions(self.db, directory="/a")
        self.assertEqual(root.id, "r3")
        root, _, w = load_sessions(self.db, directory="/zzz")
        self.assertEqual(root.id, "r2")
        self.assertEqual(len(w), 1)

    def test_id_and_descendants(self):
        root, kids, _ = load_sessions(self.db, root_id="r1", directory="/b")
        self.assertEqual(root.id, "r1")
        self.assertEqual([k.id for k in kids], ["c2", "c1", "g1"])
        by = {k.id: k for k in kids}
        self.assertTrue(by["c1"].busy)
        self.assertFalse(by["c2"].busy)
        self.assertFalse(by["g1"].busy)
        self.assertEqual(by["c1"].created, 1.1)
        self.assertEqual(root.updated, 3.0)
        self.assertEqual(root.model, "Claude Fable 5.2 Fast")
        self.assertEqual(root.effort, "high")
        self.assertEqual(by["g1"].effort, "")
        self.assertEqual(root.cost, 1.5)
        self.assertEqual((root.tokens_in, root.tokens_out), (10, 20))
        self.assertIsNone(root.parent_id)
        self.assertEqual(by["g1"].parent_id, "c1")

    def test_subagent_id_resolves_to_its_top_level_session(self):
        for requested in ("c1", "g1"):
            with self.subTest(requested=requested):
                root, kids, warnings = load_sessions(self.db, root_id=requested, directory="/b")
                self.assertEqual(root.id, "r1")
                self.assertEqual([k.id for k in kids], ["c2", "c1", "g1"])
                self.assertEqual(warnings, [])

    def test_missing_table_and_db(self):
        empty = Path(self.tmp.name) / "e.db"
        sqlite3.connect(empty).close()
        root, kids, w = load_sessions(empty)
        self.assertEqual((root, kids), (None, []))
        self.assertEqual(len(w), 1)
        root, kids, w = load_sessions(Path(self.tmp.name) / "nope.db")
        self.assertEqual((root, kids), (None, []))
        self.assertEqual(len(w), 1)


class ReadOnlyOpen(unittest.TestCase):
    def test_odd_names(self):
        from agentgraph import sources

        names = ["open#code.db", "p%41.db", "A.db"]
        if os.name != "nt":
            names.append("q?x.db")  # forbidden in Windows filenames
        for name in names:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as t:
                d = Path(t)
                db = d / name
                make_db(db, [row("only", directory="/z")])
                before = sorted(p.name for p in d.iterdir())
                self.assertEqual([s.id for s in sources._read_sessions(db)], ["only"])
                conn = sources._connect(db)
                try:
                    with self.assertRaises(sqlite3.OperationalError):
                        conn.execute("INSERT INTO session_v2 (id) VALUES ('w')")
                finally:
                    conn.close()
                self.assertEqual(sorted(p.name for p in d.iterdir()), before)

    def test_fragment_name_does_not_create_other_file(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            make_db(d / "open", [row("wrong")])  # what '#...' truncation would open
            make_db(d / "open#code.db", [row("right")])
            root, _, w = load_sessions(d / "open#code.db")
            self.assertEqual(root.id, "right")
            self.assertEqual(w, [])


class Fallbacks(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Path(self.tmp.name) / "o.db"
        make_db(
            self.db,
            [
                row("r1", directory="/a", updated=3000),
                row("r2", directory="/b", updated=5000),
                row("r3", directory="/c", updated=4000),
            ],
        )

    def tearDown(self):
        self.tmp.cleanup()

    def test_unknown_root_id(self):
        root, kids, w = load_sessions(self.db, root_id="nope", directory="/a")
        self.assertIsNone(root)
        self.assertEqual(kids, [])
        self.assertEqual(len(w), 1)

    def test_unmatched_directory_warns(self):
        root, _, w = load_sessions(self.db, directory="/zzz")
        self.assertEqual(root.id, "r2")
        self.assertEqual(len(w), 1)
        self.assertIn("/zzz", w[0])
        self.assertIn("most recent", w[0])

    def test_directory_list(self):
        root, _, w = load_sessions(self.db, directory=["/zzz", "/c", "/a"])
        self.assertEqual(root.id, "r3")
        self.assertEqual(w, [])
        root, _, w = load_sessions(self.db, directory=("/a",))
        self.assertEqual(root.id, "r1")


class Snapshots(unittest.TestCase):
    def setUp(self):
        # The fixture projects are inside this test user's simulated home.
        self.enterContext(patch("agentgraph.sources.Path.home", return_value=Path(tempfile.gettempdir()).resolve()))

    def test_subdirectory_uses_project_root(self):
        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            write_config(base / "cfg")
            proj = base / "proj"
            (proj / ".opencode" / "graph").mkdir(parents=True)
            sub = proj / "src" / "deep"
            sub.mkdir(parents=True)
            db = base / "o.db"
            make_db(db, [row("mine", directory=str(proj), updated=1), row("other", directory="/b", updated=9)])
            snap = build_snapshot(base / "cfg", None, db, cwd=sub, now=1.0)
            self.assertEqual(snap.root.id, "mine")
            self.assertEqual(snap.warnings, [])

    def test_snapshot_knows_every_session_and_when_idle_began(self):
        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            write_config(base / "cfg")
            (base / "proj" / ".opencode" / "graph").mkdir(parents=True)
            db = base / "o.db"
            make_db(db, [row("r1", directory=str(base / "proj"), updated=5000),
                         row("elsewhere", directory="/b", updated=1000, busy=3000, idle=2000),
                         row("done", directory="/b", updated=1000, busy=1000, idle=4000),
                         row("never", directory="/b", updated=1000)])
            snap = build_snapshot(base / "cfg", None, db, cwd=base / "proj", now=1.0)
            self.assertEqual(set(snap.known), {"r1", "elsewhere", "done", "never"})  # not only the root's tree
            self.assertTrue(snap.known["elsewhere"].busy)
            self.assertIsNone(snap.known["elsewhere"].idle_since)
            self.assertEqual(snap.known["done"].idle_since, 4.0)
            self.assertIsNone(snap.known["never"].idle_since)
            self.assertIsNone(build_snapshot(base / "cfg", None, base / "no.db", cwd=base / "proj", now=1.0).known)

    def test_unknown_graph_session_warns(self):
        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            write_config(base / "cfg")
            gd = base / "proj" / ".opencode" / "graph"
            gd.mkdir(parents=True)
            (gd / "job.json").write_text(json.dumps({"updated": 10, "session": "ghost"}), encoding="utf-8")
            db = base / "o.db"
            make_db(db, [row("r1", directory=str(base / "proj"), updated=1)])
            snap = build_snapshot(base / "cfg", None, db, cwd=base / "proj", now=1.0)
            self.assertEqual(snap.root.id, "r1")
            self.assertTrue(any("ghost" in w for w in snap.warnings))

    def test_malformed_session_values(self):
        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            write_config(base / "cfg")
            gd = base / "proj" / ".opencode" / "graph"
            gd.mkdir(parents=True)
            (gd / "a.json").write_text(json.dumps({"updated": 10, "session": {"x": 1}, "nodes": [{"id": "n", "session": ["q"]}]}), encoding="utf-8")
            (gd / "b.json").write_text(json.dumps({"updated": 5, "session": ["s"], "nodes": [{"id": "n", "session": 5}]}), encoding="utf-8")
            db = base / "o.db"
            make_db(db, [row("r1", directory=str(base / "proj"), updated=1)])
            graphs, _ = load_graphs(gd)
            for g in graphs:
                self.assertIsNone(g.session)
                self.assertIsNone(g.nodes[0].session)
            snap = build_snapshot(base / "cfg", None, db, cwd=base / "proj", now=1.0)
            self.assertEqual(snap.root.id, "r1")

    def test_reads_database_once(self):
        from unittest import mock
        from agentgraph import sources

        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            db = base / "o.db"
            make_db(db, [row("r1", directory=str(base), updated=1)])
            real = sources._connect
            with mock.patch.object(sources, "_connect", side_effect=real) as m:
                build_snapshot(base / "cfg", base / "nodir", db, cwd=base, now=1.0)
            self.assertEqual(m.call_count, 1)


    def test_end_to_end(self):
        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            write_config(base / "cfg")
            gd = base / "proj" / ".opencode" / "graph"
            gd.mkdir(parents=True)
            (gd / "job.json").write_text(json.dumps({"updated": 10, "session": "r1"}), encoding="utf-8")
            db = base / "o.db"
            make_db(db, [row("r1", directory="/a", updated=1), row("r2", directory="/b", updated=9), row("c", parent="r1", agent="impl-openai")])
            snap = build_snapshot(base / "cfg", None, db, cwd=base / "proj", now=42.0)
            self.assertEqual(snap.now, 42.0)
            self.assertEqual(len(snap.roster), 5)
            self.assertEqual(snap.root.id, "r1")
            self.assertEqual([s.id for s in snap.sessions], ["c"])
            self.assertEqual(snap.graphs[0].task, "job")
            self.assertEqual(snap.warnings, [])
            snap = build_snapshot(base / "cfg", gd, db, root_id="r2", now=1.0)
            self.assertEqual(snap.root.id, "r2")

    def test_roster_carries_each_agents_skills(self):
        with tempfile.TemporaryDirectory() as t:
            cfg = Path(t)
            (cfg / "oh-my-opencode-slim.json").write_text(json.dumps({"preset": "p", "presets": {"p": {
                "orchestrator": {"model": "a/b", "variant": "high", "skills": ["*"]},
                "impl-openai": {"model": "a/b", "skills": ["engineering-delivery", 7, "code-assurance"]},
                "reviewer": {"model": "a/b", "skills": "code-assurance"},
                "explorer": {"model": "a/b"}}}}), encoding="utf-8")
            roster, _ = load_roster(cfg)
            skills = {agent.name: agent.skills for agent in roster}
            self.assertEqual(skills, {"orchestrator": ["*"], "impl-openai": ["engineering-delivery", "code-assurance"],
                                      "reviewer": [], "explorer": []})

    def test_session_graphs_are_found_in_a_second_folder_only_when_owned(self):
        with tempfile.TemporaryDirectory() as t:
            base = Path(t).resolve()
            write_config(base / "cfg")
            here = base / "proj" / ".opencode" / "graph"
            here.mkdir(parents=True)
            elsewhere = base / "tools" / ".opencode" / "graph"
            elsewhere.mkdir(parents=True)
            (elsewhere / "mine.json").write_text(json.dumps({"updated": 5, "session": "r1"}), encoding="utf-8")
            (elsewhere / "other.json").write_text(json.dumps({"updated": 9, "session": "r2"}), encoding="utf-8")
            (elsewhere / "nobody.json").write_text(json.dumps({"updated": 7}), encoding="utf-8")
            db = base / "o.db"
            make_db(db, [row("r1", directory="/a"), row("r2", directory="/b"), row("c", parent="r1", agent="impl-openai"),
                         row("g", parent="c", agent="explorer")])

            def tasks(**kwargs):
                return [g.task for g in build_snapshot(base / "cfg", here, db, now=1.0, **kwargs).graphs]

            # The session, a child and a grandchild all reach the root's graph; nobody else's is shown.
            for requested in ("r1", "c", "g"):
                self.assertEqual(tasks(root_id=requested, session_graph_dir=elsewhere), ["mine"])
            self.assertEqual(tasks(root_id="r2", session_graph_dir=elsewhere), ["other"])
            # Not without a requested session, not without the second folder, not for an unknown session.
            self.assertEqual(tasks(session_graph_dir=elsewhere), [])
            self.assertEqual(tasks(root_id="r1"), [])
            self.assertEqual(tasks(root_id="missing", session_graph_dir=elsewhere), [])
            # Local graphs stay, and the second folder is not read twice when it is the same folder.
            (here / "local.json").write_text(json.dumps({"updated": 6, "session": "r1"}), encoding="utf-8")
            self.assertEqual(tasks(root_id="r1", session_graph_dir=elsewhere), ["local", "mine"])
            self.assertEqual(tasks(root_id="r1", session_graph_dir=here), ["local"])
            # A broken file in the second folder does not warn about someone else's work.
            (elsewhere / "broken.json").write_text("{nope", encoding="utf-8")
            snap = build_snapshot(base / "cfg", here, db, root_id="missing", now=1.0, session_graph_dir=elsewhere)
            self.assertEqual([w for w in snap.warnings if "broken" in w], [])
            snap = build_snapshot(base / "nocfg", base / "nodir", base / "no.db", now=1.0)
            self.assertIsNone(snap.root)
            self.assertTrue(snap.warnings)


MESSAGE_SCHEMA = (
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INT, "
    "time_created INT, time_updated INT, data TEXT)"
)


class Wear(unittest.TestCase):
    """The root session's wear, from temporary files and a temporary database only."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.dir = Path(self._tmp.name)
        self.db = self.dir / "o.db"
        make_db(self.db, [row("root")])
        conn = sqlite3.connect(self.db)
        conn.execute(MESSAGE_SCHEMA)
        conn.commit()
        conn.close()
        self.seq = 0
        sources._MODELS_MEMO.clear()

    def add(self, kind, data):
        self.seq += 1
        conn = sqlite3.connect(self.db)
        conn.execute("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)",
                     (f"m{self.seq}", "root", kind, self.seq, 0, 0, data if isinstance(data, str) else json.dumps(data)))
        conn.commit()
        conn.close()

    def call(self, context, cost=0.0, model="m1", provider="p1"):
        """One assistant message whose prompt is `context` tokens (2 fresh, the rest cache)."""
        self.add("assistant", {"tokens": {"input": 2, "output": 5, "cache": {"read": context - 3, "write": 1}},
                               "cost": cost, "model": {"id": model, "providerID": provider}})

    def summarize(self):
        self.add("compaction", {"summary": "s", "reason": "auto"})

    def config(self, **fields):
        (self.dir / "opencode.json").write_text(json.dumps(fields), encoding="utf-8")

    def catalogue(self, window, provider="p1", model="m1"):
        path = self.dir / "models.json"
        path.write_text(json.dumps({provider: {"models": {model: {"limit": {"context": window}}}}}), encoding="utf-8")
        return path

    def wear(self, cache=None):
        config = None
        try:
            config = json.loads((self.dir / "opencode.json").read_text(encoding="utf-8"))
        except OSError:
            pass
        conn = sqlite3.connect(self.db)
        try:
            return sources.session_wear(conn, "root", config, cache)
        finally:
            conn.close()

    def test_no_model_calls_is_none(self):
        self.assertIsNone(self.wear())
        self.add("user", {"text": "hi"})
        self.add("assistant", {"time": {"created": 1}, "content": []})  # started, no tokens yet
        self.add("assistant", "not json")
        self.assertIsNone(self.wear())

    def test_window_lookup_order(self):
        self.call(100)
        cache = self.catalogue(500_000)
        # Config first, then the catalogue, else 1,000,000 and not known.
        self.config(providers={"p1": {"models": {"m1": {"limit": {"context": 200_000}}}}})
        self.assertEqual((self.wear(cache)["window"], self.wear(cache)["window_known"]), (200_000, True))
        self.config(providers={"p1": {"models": {"other": {"limit": {"context": 1}}}}})
        self.assertEqual((self.wear(cache)["window"], self.wear(cache)["window_known"]), (500_000, True))
        self.config()
        self.assertEqual((self.wear(cache)["window"], self.wear(cache)["window_known"]), (500_000, True))
        for missing in (None, self.dir / "none.json"):
            wear = self.wear(missing)
            self.assertEqual((wear["window"], wear["window_known"]), (1_000_000, False))
        # A provider that does not match does not borrow another provider's model.
        self.config(providers={"p2": {"models": {"m1": {"limit": {"context": 7}}}}})
        self.assertEqual(self.wear()["window"], 1_000_000)
        (self.dir / "bad.json").write_text("{nope", encoding="utf-8")
        self.assertEqual(self.wear(self.dir / "bad.json")["window"], 1_000_000)

    def test_catalogue_is_parsed_again_only_when_the_file_changes(self):
        self.call(100)
        cache = self.catalogue(300_000)
        with patch.object(sources, "_read_json", wraps=sources._read_json) as read:
            self.assertEqual(self.wear(cache)["window"], 300_000)
            self.assertEqual(self.wear(cache)["window"], 300_000)
            self.assertEqual(read.call_count, 1)
            cache.write_text(json.dumps({"p1": {"models": {"m1": {"limit": {"context": 400_000}}, "pad": {}}}}), encoding="utf-8")
            self.assertEqual(self.wear(cache)["window"], 400_000)

    def test_model_falls_back_to_the_session_row(self):
        self.add("assistant", {"tokens": {"input": 2, "cache": {"read": 5, "write": 1}}})
        self.config(providers={"anthropic": {"models": {"claude-fable-5-2-fast": {"limit": {"context": 900}}}}})
        self.assertEqual(self.wear()["window"], 900)

    def test_buffer_forms(self):
        self.call(100)
        window = {"providers": {"p1": {"models": {"m1": {"limit": {"context": 1_000_000}}}}}}
        cases = [
            ({}, 850_000),                                   # absent: 15%
            ({"compaction": {}}, 850_000),
            ({"compaction": {"buffer": 750_000}}, 250_000),  # a token count
            ({"compaction": {"buffer": "20%"}}, 800_000),    # a share
            ({"compaction": {"buffer": "2.5%"}}, 975_000),
            ({"compaction": {"buffer": 1_000_000}}, 850_000),   # not below the window: ignored
            ({"compaction": {"buffer": 5_000_000}}, 850_000),
            ({"compaction": {"buffer": "banana"}}, 850_000),
            ({"compaction": {"buffer": True}}, 850_000),
            ({"compaction": {"buffer": -5}}, 850_000),
            ({"compaction": {"auto": True, "buffer": 100_000}}, 900_000),
            ({"compaction": "nope"}, 850_000),
        ]
        for extra, expected in cases:
            with self.subTest(extra=extra):
                self.config(**window, **extra)
                self.assertEqual(self.wear()["compact_at"], expected)

    def test_default_buffer_is_at_least_16000(self):
        self.call(100)
        self.config(providers={"p1": {"models": {"m1": {"limit": {"context": 40_000}}}}})
        self.assertEqual(self.wear()["compact_at"], 24_000)  # 15% would be 6,000

    def test_auto_false_has_no_compaction_point(self):
        self.call(100)
        self.config(compaction={"auto": False, "buffer": 10})
        wear = self.wear()
        self.assertIsNone(wear["compact_at"])
        self.assertEqual(wear["level"], "fresh")

    def test_summaries_and_turns(self):
        for _ in range(3):
            self.call(100)
        self.summarize()
        self.call(50)
        self.add("assistant", {"time": {"created": 1}, "content": []})  # a turn still in progress
        self.summarize()
        self.call(60)
        self.call(70)
        wear = self.wear()
        self.assertEqual((wear["summaries"], wear["turns"], wear["turns_since_summary"]), (2, 7, 2))
        self.assertEqual(wear["context"], 70)
        self.call(80)
        self.assertEqual(self.wear()["turns_since_summary"], 3)

    def test_no_summary_means_every_turn_is_since_the_summary(self):
        self.call(10)
        self.call(20)
        wear = self.wear()
        self.assertEqual((wear["summaries"], wear["turns"], wear["turns_since_summary"]), (0, 2, 2))

    def test_history_is_bucketed_to_sixty_keeping_the_largest(self):
        for value in (10, 20, 15):
            self.call(value)
        self.assertEqual(self.wear()["history"], [10, 20, 15])
        self.seq = 0
        conn = sqlite3.connect(self.db)
        conn.execute("DELETE FROM session_message")
        conn.commit()
        conn.close()
        values = [1000 + (i % 7) * 3 + i for i in range(150)]
        values[40] = 9999  # a peak inside a bucket survives
        for value in values:
            self.call(value)
        history = self.wear()["history"]
        self.assertEqual(len(history), 60)
        self.assertEqual(max(history), 9999)
        self.assertEqual(history[-1], max(values[-3:]))
        self.assertEqual(history[0], max(values[:2]))
        exact = [1000 + i for i in range(60)]
        self.assertEqual(sources._buckets(exact), exact)
        self.assertEqual(len(sources._buckets(list(range(61)))), 60)

    def test_history_shows_the_drop_at_a_summary(self):
        for value in (100, 200, 300):
            self.call(value)
        self.summarize()
        for value in (40, 50):
            self.call(value)
        self.assertEqual(self.wear()["history"], [100, 200, 300, 40, 50])

    def test_per_turn_over_the_first_and_last_twenty(self):
        for i in range(50):
            self.call(100, cost=1.0 if i < 20 else 5.0 if i < 30 else 3.0)
        wear = self.wear()
        self.assertAlmostEqual(wear["per_turn"]["start"], 1.0)
        self.assertAlmostEqual(wear["per_turn"]["recent"], 3.0)

    def test_per_turn_uses_what_exists_under_forty_turns(self):
        self.call(10, cost=1.0)
        self.assertEqual(self.wear()["per_turn"], {"start": None, "recent": None})
        for cost in (2.0, 3.0, 9.0):
            self.call(10, cost=cost)
        # four turns: the first two against the last two
        self.assertEqual(self.wear()["per_turn"], {"start": 1.5, "recent": 6.0})

    def test_levels(self):
        window = {"providers": {"p1": {"models": {"m1": {"limit": {"context": 1_000_000}}}}},
                  "compaction": {"buffer": 750_000}}  # compact at 250,000
        self.config(**window)
        self.call(149_999)
        self.assertEqual(self.wear()["level"], "fresh")
        self.call(150_000)
        self.assertEqual(self.wear()["level"], "long")
        self.config(providers=window["providers"], compaction={"auto": False})  # 60% of the window
        self.assertEqual(self.wear()["level"], "fresh")
        self.config(**window)
        self.call(10)
        self.summarize()
        self.assertEqual(self.wear()["level"], "long")
        self.summarize()
        self.assertEqual(self.wear()["level"], "long")
        self.summarize()
        self.assertEqual(self.wear()["level"], "worn")
        self.call(5)
        self.assertEqual(self.wear()["level"], "worn")

    def test_build_snapshot_attaches_wear_to_the_root_from_its_own_config(self):
        self.call(200_000, cost=0.5)
        self.summarize()
        self.call(60_000, cost=0.25)
        cfg = self.dir / "cfg"
        cfg.mkdir()
        (cfg / "opencode.json").write_text(json.dumps(
            {"providers": {"p1": {"models": {"m1": {"limit": {"context": 400_000}}}}}, "compaction": {"buffer": "25%"}}), encoding="utf-8")
        snap = build_snapshot(cfg, self.dir / "nograph", self.db, root_id="root", now=1.0)
        self.assertEqual(snap.root.wear["window"], 400_000)
        self.assertEqual(snap.root.wear["compact_at"], 300_000)
        self.assertEqual((snap.root.wear["context"], snap.root.wear["summaries"]), (60_000, 1))
        self.assertEqual(snap.root.context, 60_000)

    def test_a_database_without_messages_still_loads(self):
        conn = sqlite3.connect(self.db)
        conn.execute("DROP TABLE session_message")
        conn.commit()
        conn.close()
        snap = build_snapshot(self.dir / "cfg", self.dir / "nograph", self.db, root_id="root", now=1.0)
        self.assertEqual(snap.root.id, "root")
        self.assertIsNone(getattr(snap.root, "wear", None))


class IncidentLoading(unittest.TestCase):
    """`incident` is read from a graph file as it is (an object), else None; the snapshot shows it only when present."""

    def node(self, **extra):
        return {"id": "n1", "type": "implement", "agent": "impl-openai", "goal": "g", "status": "failed",
                "done_when": "tests pass", **extra}

    def test_an_object_is_kept_and_anything_else_is_none(self):
        incident = {"failure_mode": "no_progress_loop", "confidence": "low"}
        loaded = sources.graph_from_raw({"nodes": [self.node(incident=incident), self.node(), self.node(incident="text"),
                                                   self.node(incident=["x"])]}, Path("t.json"))
        self.assertEqual([node.incident for node in loaded.nodes], [incident, None, None, None])
        self.assertIsNot(loaded.nodes[0].incident, incident)  # a copy, not the decoded object itself

    def test_the_snapshot_lists_incident_only_when_present(self):
        from agentgraph import snapshot_json
        loaded = sources.graph_from_raw({"task": "t", "goal": "g", "status": "running", "created": 1, "updated": 2,
                                         "nodes": [self.node(incident={"failure_mode": "external"}), self.node(id="n2")]},
                                        Path("t.json"))
        document = snapshot_json._graph_document(loaded, set(), set())
        self.assertEqual(document["nodes"][0]["incident"], {"failure_mode": "external"})
        self.assertNotIn("incident", document["nodes"][1])


OLD = 1_000_000_000  # a modification time (seconds) long enough ago for a file to be kept


FS_STEP_NS = 100 if os.name == "nt" else 1  # the smallest difference between two file times that the file system keeps


def age(path, seconds=OLD, *, extra_ns=0):
    """Give the file an old modification time (the file systems' clocks differ, so a test sets its own)."""
    stamp = int((time.time() - seconds) * 1_000_000_000) + extra_ns
    os.utime(path, ns=(stamp, stamp))


class ReadingAReplacedGraph(unittest.TestCase):
    """On Windows a graph that is being replaced cannot be opened for a moment (PermissionError): the read tries again, a few
    times over a short bounded time, on that error only, and with every check of the read on every try."""

    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.path = self.directory / "g.json"
        self.path.write_text('{"task":"g"}', encoding="utf-8")
        self.slept = []
        self.enterContext(patch.object(sources.time, "sleep", self.slept.append))

    def refuse(self, failures, error=PermissionError("denied")):
        """Patch the open of the graph file (not of its folder) to raise `error` the first `failures` times."""
        real, calls = sources.osfs.open, []

        def open_(name, *args, **kwargs):
            if kwargs.get("dir_fd") is not None and name == self.path.name:
                calls.append(name)
                if len(calls) <= failures:
                    raise error
            return real(name, *args, **kwargs)
        self.enterContext(patch.object(sources.osfs, "open", open_))
        return calls

    def test_a_read_refused_twice_gets_the_graph_the_third_time(self):
        calls = self.refuse(2)
        self.assertEqual(sources.read_graph_text(self.path), '{"task":"g"}')
        self.assertEqual((len(calls), len(self.slept)), (3, 2))

    def test_a_read_through_the_cache_is_tried_again_and_the_answer_is_kept_as_before(self):
        calls = self.refuse(2)
        age(self.path, 100)  # old enough to be kept
        cache = StampCache()
        with sources.use_cache(cache):
            self.assertEqual(sources.read_graph_text(self.path), '{"task":"g"}')
            self.assertEqual(len(calls), 3)
            self.assertEqual(sources.read_graph_text(self.path), '{"task":"g"}')
            self.assertEqual(len(calls), 3, "the second look is a hit: no open")
            self.path.write_text('{"task":"h!"}', encoding="utf-8")  # another size: another stamp
            self.assertEqual(sources.read_graph_text(self.path), '{"task":"h!"}')
        self.assertEqual(len(calls), 4)

    def test_the_checks_are_made_after_a_retry(self):
        self.path.write_text(" " * (sources.MAX_GRAPH_BYTES + 1), encoding="utf-8")
        self.refuse(1)
        with sources.use_cache(StampCache()):
            with self.assertRaises(OSError) as caught:
                sources.read_graph_text(self.path)
        self.assertNotIsInstance(caught.exception, PermissionError)
        self.assertIn("exceeds", str(caught.exception))

    def test_a_read_that_is_always_refused_raises_as_before_within_a_bounded_time(self):
        calls = self.refuse(10 ** 6)
        for cache in (None, StampCache()):
            calls.clear()
            self.slept.clear()
            with sources.use_cache(cache), self.assertRaises(PermissionError):
                sources.read_graph_text(self.path)
            self.assertEqual(len(calls), sources.READ_TRIES)
            self.assertLessEqual(sum(self.slept), 1.0)  # about half a second in all

    def test_another_error_is_not_tried_again(self):
        calls = self.refuse(10 ** 6, error=FileNotFoundError("gone"))
        with self.assertRaises(FileNotFoundError):
            sources.read_graph_text(self.path)
        self.assertEqual((len(calls), self.slept), (1, []))

    def test_the_helper_alone(self):
        tries = []

        def refused_twice():
            tries.append(1)
            if len(tries) <= 2:
                raise PermissionError("denied")
            return "ok"
        self.assertEqual(sources.retry_refused(refused_twice), "ok")
        self.assertEqual(len(self.slept), 2)
        self.assertLessEqual(sources.READ_TRIES * sources.READ_PAUSE, 1.0)


class StampCacheTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = StampCache()
        self.calls = []

    def load(self, path):
        self.calls.append(Path(path).name)
        return Path(path).read_text(encoding="utf-8")

    def make(self, name="a.txt", text="one", seconds=100):
        path = self.dir / name
        path.write_text(text, encoding="utf-8")
        age(path, seconds)
        return path

    def test_an_unchanged_file_is_loaded_once(self):
        path = self.make()
        self.assertEqual([self.cache.read(path, self.load) for _ in range(3)], ["one"] * 3)
        self.assertEqual((self.calls, self.cache.loads, self.cache.hits, len(self.cache)), (["a.txt"], 1, 2, 1))

    def test_each_part_of_the_stamp_is_checked(self):
        path = self.make(text="one")
        self.cache.read(path, self.load)
        path.write_text("two", encoding="utf-8")  # another size, a new time
        age(path, 200)
        self.assertEqual(self.cache.read(path, self.load), "two")
        path.write_text("TWO", encoding="utf-8")  # the same size, only the time differs (by one step of the file system: a nanosecond; NTFS keeps 100 ns)
        age(path, 200, extra_ns=FS_STEP_NS)
        self.assertEqual(self.cache.read(path, self.load), "TWO")
        self.assertEqual(len(self.calls), 3)
        path.write_text("tw0", encoding="utf-8")  # the same size and the same time as the kept text
        info = path.stat()
        os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns - FS_STEP_NS))
        self.assertEqual(self.cache.read(path, self.load), "tw0")
        replacement = self.dir / "new.txt"  # another file moved over it: another inode (on POSIX), the same size
        replacement.write_text("abc", encoding="utf-8")
        os.utime(replacement, ns=(path.stat().st_atime_ns, path.stat().st_mtime_ns))
        os.replace(replacement, path)
        self.assertEqual(self.cache.read(path, self.load), "abc")

    def test_a_file_changed_a_moment_ago_is_not_kept(self):
        path = self.dir / "fresh.txt"
        for text in ("aa", "bb", "cc", "dd"):  # the same size, no pause between them: every one is seen
            path.write_text(text, encoding="utf-8")
            self.assertEqual(self.cache.read(path, self.load), text)
        self.assertEqual((len(self.calls), len(self.cache)), (4, 0))
        future = self.make("future.txt")
        os.utime(future, ns=(time.time_ns() + 3_600_000_000_000,) * 2)
        self.cache.read(future, self.load)
        self.cache.read(future, self.load)
        self.assertEqual(self.calls[-2:], ["future.txt", "future.txt"])

    def test_the_bound_is_the_age_given(self):
        cache = StampCache(young=0)
        path = self.dir / "now.txt"
        path.write_text("x", encoding="utf-8")
        cache.read(path, self.load)
        cache.read(path, self.load)
        self.assertEqual(len(self.calls), 1)

    def test_a_file_written_while_it_is_read_is_not_kept(self):
        path = self.make(text="one")

        def racing(found):
            text = Path(found).read_text(encoding="utf-8")
            Path(found).write_text("changed during the read", encoding="utf-8")
            age(found, 300)
            return text

        self.assertEqual(self.cache.read(path, racing), "one")
        self.assertEqual(len(self.cache), 0)
        self.assertEqual(self.cache.read(path, self.load), "changed during the read")

    def test_a_missing_file_a_folder_and_a_loader_error_keep_nothing(self):
        gone = self.dir / "gone.txt"
        with self.assertRaises(FileNotFoundError):
            self.cache.read(gone, self.load)
        folder = self.dir / "folder"
        folder.mkdir()
        with self.assertRaises(OSError):
            self.cache.read(folder, self.load)
        path = self.make()

        def failing(found):
            raise OSError("boom")

        with self.assertRaises(OSError):
            self.cache.read(path, failing)
        self.assertEqual(len(self.cache), 0)
        self.assertEqual(self.cache.read(path, self.load), "one")
        path.unlink()  # a file that went away is dropped, not served
        with self.assertRaises(FileNotFoundError):
            self.cache.read(path, self.load)
        self.assertEqual(len(self.cache), 0)

    @needs_symlinks
    def test_a_link_is_not_followed_when_links_are_refused(self):
        target = self.make("target.txt")
        link = self.dir / "link.txt"
        os.symlink(target, link)
        self.assertEqual(self.cache.read(link, self.load), "one")  # followed: the stamp is the target's
        self.assertEqual(len(self.cache), 1)
        with self.assertRaises(OSError):  # not followed: the link itself is no regular file, the loader refuses it
            self.cache.read(link, sources._read_graph_text, follow=False)
        self.assertEqual(len(self.cache), 1)  # an entry belongs to its loader: the other loader's is not touched
        loads = self.cache.loads
        self.cache.read(link, self.load, follow=False)  # the same loader, not following: the link is never served
        self.assertEqual(self.cache.loads, loads)  # (it is no regular file: the loader ran, nothing was counted or kept)
        self.assertEqual(len(self.cache), 0)  # and the entry that stood for that name and loader is gone


    # -- a file read by its name inside an open folder (`read_at`)

    def need_dir_fd(self):
        if os.stat not in os.supports_dir_fd or not hasattr(os, "O_NOFOLLOW"):
            self.skipTest("no folder handles here (the writers use agentgraph.osfs's portable backend)")

    def folder_reader(self, folder):
        """What a reader of a file inside an open folder gives `read_at`: a probe (lstat through the folder handle), a
        loader that opens without following a link and returns (text, fstat of its handle)."""
        self.need_dir_fd()
        fd = os.open(folder, os.O_RDONLY)
        self.addCleanup(os.close, fd)

        def probe(name):
            return lambda: os.lstat(name, dir_fd=fd)

        def load(name):
            def run():
                self.calls.append(name)
                try:
                    handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                except FileNotFoundError:
                    return None, None
                with os.fdopen(handle, "rb") as stream:
                    return stream.read().decode(), os.fstat(stream.fileno())
            return run

        return lambda name: self.cache.read_at(f"{folder}\0{name}", probe(name), load(name))

    @needs_symlinks
    def test_a_file_read_inside_a_folder_is_opened_once_and_a_link_in_its_place_is_refused(self):
        self.make("a.txt", "one")
        read = self.folder_reader(self.dir)
        self.assertEqual([read("a.txt") for _ in range(3)], ["one"] * 3)
        self.assertEqual(self.calls, ["a.txt"])
        link = self.dir / "a.txt.swap"
        os.symlink(self.dir / "a.txt", link)
        os.replace(link, self.dir / "a.txt")  # a link to the very same bytes: it is no regular file, never served
        with self.assertRaises(OSError):
            read("a.txt")
        self.assertEqual(self.calls, ["a.txt", "a.txt"])
        self.assertEqual(len(self.cache), 0)

    def test_a_missing_file_is_answered_without_an_open_and_a_new_one_is_seen(self):
        read = self.folder_reader(self.dir)
        self.assertIsNone(read("late.txt"))
        self.assertEqual(self.calls, [])  # absent: the probe said so, nothing was opened
        self.make("late.txt", "here")
        self.assertEqual(read("late.txt"), "here")
        (self.dir / "late.txt").unlink()
        self.assertIsNone(read("late.txt"))
        self.assertEqual(self.calls, ["late.txt"])

    def test_a_file_read_inside_a_folder_is_read_again_when_its_stamp_or_age_says_so(self):
        path = self.make("a.txt", "one")
        read = self.folder_reader(self.dir)
        self.assertEqual(read("a.txt"), "one")
        path.write_text("two", encoding="utf-8")
        age(path, 200)
        self.assertEqual(read("a.txt"), "two")
        self.assertEqual(read("a.txt"), "two")
        self.assertEqual(self.calls, ["a.txt", "a.txt"])
        fresh = self.dir / "fresh.txt"
        for text in ("aa", "bb", "cc"):  # changed a moment ago: never kept, so every rewrite of the size is seen
            fresh.write_text(text, encoding="utf-8")
            self.assertEqual(read("fresh.txt"), text)

    def test_what_the_handle_read_must_be_what_the_probe_saw(self):
        self.need_dir_fd()
        path = self.make("a.txt", "one")
        fd = os.open(self.dir, os.O_RDONLY)
        self.addCleanup(os.close, fd)

        def probe():
            return os.lstat("a.txt", dir_fd=fd)

        def other_file():  # the file was replaced between the probe and the open
            return "other", os.stat(self.make("b.txt", "other-longer"))

        self.assertEqual(self.cache.read_at("k", probe, other_file), "other")
        self.assertEqual(len(self.cache), 0)
        self.assertEqual(self.cache.read_at("k", probe, lambda: ("one", os.stat(path))), "one")
        self.assertEqual(len(self.cache), 1)

    def test_without_a_cache_or_with_it_disabled_the_loader_runs_every_time(self):
        self.make("a.txt", "one")
        read = self.folder_reader(self.dir)
        self.cache.enabled = False
        self.assertEqual([read("a.txt"), read("a.txt")], ["one", "one"])
        self.assertEqual(self.calls, ["a.txt", "a.txt"])
        self.need_dir_fd()
        fd = os.open(self.dir, os.O_RDONLY)
        self.addCleanup(os.close, fd)
        calls = []
        load = lambda: (calls.append(1), ("one", None))[1]  # noqa: E731
        self.assertEqual(sources.stamped_at("k", lambda: os.lstat("a.txt", dir_fd=fd), load), "one")  # no current cache
        self.assertEqual(calls, [1])

    def test_two_loaders_of_one_path_do_not_share_an_entry(self):
        path = self.make("a.txt", "one")
        self.assertEqual(self.cache.read(path, self.load), "one")
        self.assertEqual(self.cache.read(path, lambda target: Path(target).read_bytes()), b"one")
        self.assertEqual(self.cache.read(path, self.load), "one")
        self.assertEqual(len(self.cache), 2)

    def test_the_table_is_bounded_in_files_and_in_weight(self):
        small = StampCache(max_entries=3)
        paths = [self.make(f"f{i}.txt", text=str(i)) for i in range(6)]
        for path in paths:
            small.read(path, self.load)
        self.assertEqual(len(small), 3)
        self.calls.clear()
        small.read(paths[5], self.load)  # the newest stayed
        small.read(paths[0], self.load)  # the oldest went
        self.assertEqual(self.calls, ["f0.txt"])
        heavy = StampCache(max_bytes=400)
        for i in range(6):
            path = self.make(f"h{i}.txt", text="x" * 100)
            heavy.read(path, self.load)
            self.assertLessEqual(heavy.weight, 400)
        self.assertLess(len(heavy), 6)
        huge = self.make("huge.txt", text="y" * 1000)
        self.assertEqual(heavy.read(huge, self.load), "y" * 1000)  # too large to keep, still returned
        self.assertLessEqual(heavy.weight, 400)

    def test_the_least_recently_used_goes_first(self):
        cache = StampCache(max_entries=2)
        a, b, c = (self.make(f"{name}.txt", text=name) for name in "abc")
        cache.read(a, self.load)
        cache.read(b, self.load)
        cache.read(a, self.load)  # a is now the newer
        cache.read(c, self.load)  # b goes
        self.calls.clear()
        cache.read(a, self.load)
        cache.read(b, self.load)
        self.assertEqual(self.calls, ["b.txt"])

    def test_disabled_and_cleared_loads_every_time(self):
        path = self.make()
        self.cache.read(path, self.load)
        self.cache.enabled = False
        self.cache.read(path, self.load)
        self.cache.read(path, self.load)
        self.assertEqual(len(self.calls), 3)
        self.cache.enabled = True
        self.cache.read(path, self.load)  # the entry kept before still stands (the file did not change)
        self.assertEqual(len(self.calls), 3)
        self.cache.clear()
        self.assertEqual((len(self.cache), self.cache.weight), (0, 0))
        self.cache.read(path, self.load)
        self.assertEqual(len(self.calls), 4)

    def test_without_a_current_cache_the_loader_runs_every_time(self):
        path = self.make()
        self.assertEqual([sources.stamped(path, self.load) for _ in range(2)], ["one", "one"])
        self.assertEqual(len(self.calls), 2)
        with sources.use_cache(self.cache):
            sources.stamped(path, self.load)
            sources.stamped(path, self.load)
            self.assertEqual(len(self.calls), 3)
        sources.stamped(path, self.load)  # leaving the block leaves the cache
        self.assertEqual(len(self.calls), 4)

    def test_the_current_cache_is_this_threads_own(self):
        path = self.make()
        seen = []
        with sources.use_cache(self.cache):
            thread = threading.Thread(target=lambda: seen.append(sources.stamped(path, self.load)))
            thread.start()
            thread.join()
        self.assertEqual((seen, len(self.cache)), (["one"], 0))

    def test_threads_reading_while_a_file_changes_see_whole_values_and_stay_in_bounds(self):
        cache = StampCache(max_entries=8)
        paths = [self.make(f"t{i}.txt", text="v0" * 5) for i in range(20)]
        written = {"v0" * 5}
        stop = threading.Event()
        errors = []

        def writer():
            n = 0
            while not stop.is_set():
                n += 1
                text = f"v{n % 10}" * 5  # always ten characters
                written.add(text)
                path = paths[n % len(paths)]
                try:
                    path.write_text(text, encoding="utf-8")
                    age(path, 100 + n)
                except OSError as exc:
                    errors.append(exc)
                time.sleep(0.0005)

        def reader():
            for i in range(600):
                path = paths[i % len(paths)]
                try:
                    value = cache.read(path, lambda found: Path(found).read_text(encoding="utf-8"))
                    if len(value) not in (0, 10):  # an empty read is a write caught half way, never kept
                        errors.append(AssertionError(f"torn value {value!r}"))
                    if len(cache) > 8:
                        errors.append(AssertionError("table above its bound"))
                except OSError as exc:
                    errors.append(exc)

        threads = [threading.Thread(target=writer)] + [threading.Thread(target=reader) for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads[1:]:
            thread.join(30)
        stop.set()
        threads[0].join(5)
        self.assertEqual(errors, [])
        self.assertLessEqual(len(cache), 8)
        for path in paths:  # once the writing stops, every file reads as it is on disk
            self.assertEqual(cache.read(path, self.load), path.read_text(encoding="utf-8"))

    def test_graph_text_is_the_same_with_and_without_a_cache(self):
        path = self.make("g.json", text=json.dumps({"task": "t", "nodes": []}))
        plain = sources.read_graph_text(path)
        with sources.use_cache(self.cache):
            cached = [sources.read_graph_text(path) for _ in range(2)]
        self.assertEqual(cached, [plain, plain])
        self.assertEqual(self.cache.hits, 1)
        big = self.dir / "big.json"
        big.write_bytes(b" " * (sources.MAX_GRAPH_BYTES + 1))
        age(big, 100)
        for _ in range(2):
            with sources.use_cache(self.cache), self.assertRaises(OSError) as cached_error:
                sources.read_graph_text(big)
        with self.assertRaises(OSError) as plain_error:
            sources.read_graph_text(big)
        self.assertEqual(str(cached_error.exception), str(plain_error.exception))

    @needs_symlinks
    def test_a_linked_graph_is_still_refused_with_a_cache(self):
        target = self.make("t.json", text="{}")
        link = self.dir / "l.json"
        os.symlink(target, link)
        with sources.use_cache(self.cache):
            with self.assertRaises(OSError) as cached_error:
                sources.read_graph_text(link)
        with self.assertRaises(OSError) as plain_error:
            sources.read_graph_text(link)
        self.assertEqual(str(cached_error.exception), str(plain_error.exception))

    @needs_symlinks
    def test_a_graph_folder_replaced_by_a_link_is_refused_with_the_cache_warm(self):
        graphs = self.dir / "graphs"
        graphs.mkdir()
        path = graphs / "g.json"
        path.write_text(json.dumps({"task": "t", "nodes": []}), encoding="utf-8")
        age(path, 100)
        with sources.use_cache(self.cache):
            first = sources.read_graph_text(path)
            self.assertEqual(sources.read_graph_text(path), first)
            self.assertEqual(self.cache.hits, 1)  # warm: the file is not opened again
            real = self.dir / "real"
            graphs.rename(real)
            os.symlink(real, graphs)  # the same file, reached through a linked folder
            with self.assertRaises(OSError) as cached_error:
                sources.read_graph_text(path)
        with self.assertRaises(OSError) as plain_error:
            sources.read_graph_text(path)
        self.assertEqual(type(cached_error.exception), type(plain_error.exception))
        self.assertEqual(str(cached_error.exception), str(plain_error.exception))
        self.assertEqual(self.cache.hits, 1)  # and nothing was served for it

    def test_a_graph_that_grows_past_the_limit_or_goes_missing_is_refused_with_the_cache_warm(self):
        path = self.make("g.json", text=json.dumps({"task": "t", "nodes": []}))
        with sources.use_cache(self.cache):
            sources.read_graph_text(path)
            sources.read_graph_text(path)
            self.assertEqual(self.cache.hits, 1)
            path.write_bytes(b" " * (sources.MAX_GRAPH_BYTES + 1))
            age(path, 100)
            with self.assertRaises(OSError):
                sources.read_graph_text(path)
            path.unlink()
            with self.assertRaises(FileNotFoundError):
                sources.read_graph_text(path)
            with self.assertRaises(FileNotFoundError):
                sources.read_graph_text(self.dir / "nowhere" / "g.json")

    def test_two_loaders_of_one_name_in_a_folder_do_not_share_an_entry(self):
        self.need_dir_fd()
        path = self.make("a.txt", "x" * 100)
        fd = os.open(self.dir, os.O_RDONLY)
        self.addCleanup(os.close, fd)

        def open_limited(limit):
            self.calls.append(limit)
            handle = os.open("a.txt", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(handle, "rb") as stream:
                data = stream.read(limit + 1)
                if len(data) > limit:
                    raise OSError("too large")
                return data.decode(), os.fstat(stream.fileno())

        def wide():  # two readers of one name with two limits, as agentfiles and roster are
            return open_limited(1000)

        def narrow():
            return open_limited(10)

        def read(load):  # the same folder, the same name: the key the callers give is the same
            return self.cache.read_at(f"{self.dir}\0a.txt", lambda: os.lstat("a.txt", dir_fd=fd), load)

        self.assertEqual(read(wide), "x" * 100)
        self.assertEqual(read(wide), "x" * 100)  # kept for the loader that made it
        self.assertEqual(self.calls, [1000])
        with self.assertRaises(OSError):  # not served to the loader with the smaller limit
            read(narrow)
        self.assertEqual(self.calls, [1000, 10])
        self.assertEqual(read(wide), "x" * 100)  # and its own entry is still there
        self.assertEqual(self.calls, [1000, 10])
        self.assertEqual(path.read_text(), "x" * 100)

    def test_two_loaders_written_alike_in_two_places_do_not_share_an_entry(self):
        path = self.make("a.txt", "one")

        def make_loader():  # one source line, two functions: the name, module and line are the same
            return lambda target: Path(target).read_text(encoding="utf-8")

        first, second = make_loader(), make_loader()
        self.assertEqual(sources._loader_id(first), sources._loader_id(second))
        # the same code is the same loader (it does the same thing), and a different place is a different one:
        other = lambda target: Path(target).read_text(encoding="utf-8")  # noqa: E731
        self.assertNotEqual(sources._loader_id(first), sources._loader_id(other))
        self.assertEqual(self.cache.read(path, first), "one")
        self.assertEqual(self.cache.read(path, other), "one")
        self.assertEqual(len(self.cache), 2)

    def test_a_file_changed_a_moment_ago_is_not_kept_when_read_inside_a_folder(self):
        read = self.folder_reader(self.dir)
        fresh = self.dir / "fresh.txt"
        fresh.write_text("one", encoding="utf-8")  # just now: younger than the bound
        self.assertEqual([read("fresh.txt") for _ in range(3)], ["one"] * 3)
        self.assertEqual(self.calls, ["fresh.txt"] * 3)  # loaded each time: never a hit
        self.assertEqual((len(self.cache), self.cache.hits), (0, 0))
        age(fresh, 100)  # old enough: kept from the next read on
        self.assertEqual([read("fresh.txt") for _ in range(3)], ["one"] * 3)
        self.assertEqual((self.calls.count("fresh.txt"), self.cache.hits), (4, 2))

    def test_the_weight_is_the_size_of_what_is_kept(self):
        self.assertGreaterEqual(sources._weight("x" * 1000), 1000)
        self.assertGreaterEqual(sources._weight("é" * 1000), 2000)  # characters are counted in bytes
        self.assertGreaterEqual(sources._weight(b"x" * 1000), 1000)
        self.assertGreaterEqual(sources._weight(("x" * 1000, "y" * 500)), 1500)  # a tuple is its members, not 2
        self.assertGreaterEqual(sources._weight(["x" * 1000, ("y" * 500, None)]), 1500)
        self.assertGreaterEqual(sources._weight({"k": "x" * 1000}), 1000)
        self.assertGreater(sources._weight(None), 0)

    def test_tuples_are_bounded_by_their_size_not_their_length(self):
        small = StampCache(max_bytes=5000)
        for i in range(10):
            path = self.make(f"t{i}.txt", text=str(i))
            small.read(path, lambda target: (Path(target).read_text(), "y" * 1000))  # two members, 1 KB
            self.assertLessEqual(small.weight, 5000)
        self.assertLessEqual(len(small), 4)  # by member count they would weigh 2 each: all ten would stay
        self.assertGreater(len(small), 0)
        self.assertGreaterEqual(small.weight, 1000)
        big = self.make("big.txt", text="z")
        self.assertEqual(small.read(big, lambda target: ("a" * 6000, "b"))[1], "b")  # too large to keep, returned
        self.assertLessEqual(small.weight, 5000)


if __name__ == "__main__":
    unittest.main()
