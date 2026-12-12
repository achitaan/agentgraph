import io
import itertools
import json
import os
import shutil
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from agentgraph import contract, loop_pairs, snapshot_json
from agentgraph.sources import StampCache, use_cache
from agentgraph.contract import Agent, Event, Node, Objective, Session, Snapshot, TaskGraph
from agentgraph.demo import demo_snapshot


class SnapshotDocumentTests(unittest.TestCase):
    def assertKeys(self, document, keys):
        self.assertEqual(set(document), set(keys.split()))

    def test_document_shape_for_demo_and_empty(self):
        session_keys = "id title model effort busy created updated cost tokens_in tokens_out context"
        group_ids = ["hub", "understand", "decide", "council", "build", "verify"]
        for snapshot, source in ((demo_snapshot(1000), "demo"), (Snapshot(1000), "live")):
            with self.subTest(source=source):
                doc = snapshot_json.snapshot_document(snapshot, source)
                self.assertKeys(doc, "version generated source warnings team totals root structure groups agents implementer_loops loop_health escalation graph graphs")
                self.assertEqual(doc["team"], "main")
                self.assertEqual((doc["version"], doc["generated"], doc["source"], doc["warnings"]),
                                 (1, 1000, source, []))
                self.assertKeys(doc["totals"], "sessions running cost tokens_in tokens_out")
                self.assertEqual([g["id"] for g in doc["groups"]], group_ids)
                for group in doc["groups"]:
                    self.assertKeys(group, "id title agents")
                    self.assertEqual(group["title"], contract.GROUP_TITLES[group["id"]])
                if source == "live":
                    self.assertIsNone(doc["root"])
                    self.assertIsNone(doc["graph"])
                    self.assertEqual(doc["totals"], dict.fromkeys(doc["totals"], 0))
                    self.assertEqual(doc["agents"], [])
                    self.assertEqual(doc["escalation"], [])
                    self.assertEqual(doc["graphs"], [])
                    self.assertTrue(all(group["agents"] == [] for group in doc["groups"]))
                    continue
                self.assertKeys(doc["root"], session_keys + " agent directory wear")
                self.assertEqual(doc["root"]["wear"]["context"], doc["root"]["context"])  # the demo's main chat is long (cost signals)
                self.assertEqual(len(doc["agents"]), 21)  # 15 of the roster and one planet for each demo implementer session
                self.assertEqual(len([a for a in doc["agents"] if a.get("role")]), 6)
                for agent in doc["agents"]:
                    extra = " label role loop" if agent.get("role") else " hidden" if agent.get("hidden") else ""
                    self.assertKeys(agent, "name group model effort pool configured skills about busy sessions team parent" + extra)
                    self.assertEqual(agent["team"], "main")
                    self.assertEqual(agent["parent"], "council" if agent["name"].startswith("councillor-") else "")
                    for session in agent["sessions"]:
                        self.assertKeys(session, session_keys)
                for route in doc["escalation"]:
                    self.assertKeys(route, "from to used")
                for graph in doc["graphs"]:
                    self.assertKeys(graph, "task status updated")
                graph = doc["graph"]
                self.assertKeys(graph, "task goal status revision created updated path progress coverage "
                                         "objectives problems waves nodes edges advice events amendments lessons flows loops work_loops loop_pairs liveness")
                self.assertKeys(graph["progress"], "passed total")
                self.assertKeys(graph["coverage"], "delivered total")
                for objective in graph["objectives"]:
                    self.assertKeys(objective, "id text nodes delivered")
                for node in graph["nodes"]:
                    self.assertKeys(node, "id type agent goal status depends_on scope done_when attempts tiers "
                                          "escalated baseline evidence outputs changed_paths failure_kind stalled "
                                          "verdict session started finished busy liveness idle_since stuck_streaming wave pattern feedback_to artifacts inputs")
                self.assertEqual([node["pattern"] for node in graph["nodes"]], [
                    "parallel", "parallel", "synthesize", "parallel", "parallel", "parallel", "parallel",
                    "synthesize", "evaluate", "chain", "chain",
                ])
                self.assertEqual(graph["nodes"][8]["feedback_to"], ["n4", "n5", "n6", "n7"])
                self.assertEqual(graph["advice"], [])
                self.assertEqual(graph["edges"], [
                    {"from": dep, "to": node["id"], "kind": "depends"}
                    for node in graph["nodes"] for dep in node["depends_on"]
                ] + [{"from": "n3", "to": "n1", "kind": "feedback"}] + [
                    {"from": "n9", "to": target, "kind": "feedback"}
                    for target in ("n4", "n5", "n6", "n7")
                ])
                for event in graph["events"]:
                    self.assertKeys(event, "time node event note")

    def test_root_identity_and_team_preserve_own_sessions(self):
        for root_name in ("orchestrator", "custom-root"):
            with self.subTest(root_name=root_name):
                snap = demo_snapshot(1000)
                snap.root.agent = root_name
                snap.sessions += [replace(snap.root, id="older-root-worker", parent_id=snap.root.id,
                                          updated=0, busy=False)]
                doc = snapshot_json.snapshot_document(snap, "demo")
                agents = {agent["name"]: agent for agent in doc["agents"]}
                self.assertEqual(doc["root"]["agent"], root_name)
                self.assertEqual(doc["team"], "main")
                self.assertEqual(agents[root_name]["team"], "main")
                self.assertEqual(agents[root_name]["configured"], root_name == "orchestrator")
                self.assertEqual([entry["id"] for entry in agents[root_name]["sessions"]],
                                 [snap.root.id, "older-root-worker"])
                self.assertEqual(agents[root_name]["busy"], 1)
                # Whoever runs the watched session is the hub, whatever its name.
                self.assertEqual(agents[root_name]["group"], "hub")
                self.assertEqual(doc["groups"][0]["agents"], [root_name])
                if root_name != "orchestrator":
                    # The configured hub plays no part in this session, so it is left out...
                    self.assertNotIn("orchestrator", agents)
                    # ...unless it is busy itself.
                    snap.sessions += [replace(snap.root, id="busy-orchestrator", agent="orchestrator",
                                              parent_id=snap.root.id, busy=True)]
                    busy = snapshot_json.snapshot_document(snap, "demo")
                    self.assertEqual(busy["groups"][0]["agents"][0], root_name)
                    self.assertIn("orchestrator", busy["groups"][0]["agents"])

    def test_the_graph_follows_the_structure_folder(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            self.assertIsNone(snapshot_json.load_structure(root / "missing"))
            self.assertIsNone(snapshot_json.load_structure(root))  # no group folders
            def agent_file(rel, text=""):
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text(text, encoding="utf-8")
            agent_file("00-hub/orchestrator.md")
            agent_file("10-council/council.md", "seats: councillor-\n\nprose with a colon: ignored\npool: 9\n")
            agent_file("20-build/impl-openai.md", "pool: 3\nescalates_to: impl-claude\n")
            agent_file("20-build/impl-claude.md", "escalates_to: `oracle`\n")
            # `checks: all` is no longer a setting: the line is the start of the description.
            agent_file("30-check/reviewer.md", "checks: all\n")
            agent_file("30-check/notes.txt", "not an agent")
            agent_file("README.md", "not a group")
            (root / ".hidden").mkdir()
            shape = snapshot_json.load_structure(root)
            self.assertEqual(shape["groups"], ["hub", "council", "build", "check"])
            self.assertEqual(shape["titles"]["check"], "Check")
            self.assertEqual(shape["pool"], {"impl-openai": 3})  # a setting after prose does not count
            self.assertEqual(shape["escalation"], [("impl-claude", "oracle"), ("impl-openai", "impl-claude")])
            self.assertEqual(shape["seats"], {"council": "councillor-"})
            self.assertNotIn("checkers", shape)
            self.assertEqual(shape["about"]["reviewer"], "checks: all")

            def document():
                return snapshot_json.snapshot_document(demo_snapshot(1000), "demo", structure=snapshot_json.load_structure(root))
            doc = document()
            agents = {agent["name"]: agent for agent in doc["agents"]}
            # The structure carries its drawn flows only (no default loops); tests/test_structure.py covers them.
            self.assertEqual((doc["structure"]["source"], sorted(doc["structure"])), ("folder", ["flows", "source", "teams"]))
            self.assertEqual([group["id"] for group in doc["groups"]], ["hub", "council", "build", "check"])
            self.assertEqual(agents["reviewer"]["group"], "check")
            self.assertNotIn("checks", agents["reviewer"])
            self.assertEqual((agents["impl-openai"]["pool"], agents["impl-claude"]["pool"]), (3, None))
            self.assertEqual(agents["councillor-fable"]["parent"], "council")
            self.assertEqual(agents["councillor-fable"]["group"], "council")
            # An agent with no file keeps its built-in group when that group exists, else the first group.
            self.assertEqual(agents["designer"]["group"], "build")
            self.assertEqual(agents["explorer"]["group"], "council")
            self.assertEqual([(route["from"], route["to"]) for route in doc["escalation"]],
                             [("impl-claude", "oracle"), ("impl-openai", "impl-claude")])
            # Change the structure and the graph changes with it: move an agent, add a group.
            (root / "20-build/impl-claude.md").rename(root / "30-check/impl-claude.md")
            agent_file("40-scouts/explorer.md")
            doc = document()
            agents = {agent["name"]: agent for agent in doc["agents"]}
            self.assertEqual((agents["impl-claude"]["group"], agents["explorer"]["group"]), ("check", "scouts"))
            self.assertEqual([group["id"] for group in doc["groups"]], ["hub", "council", "build", "check", "scouts"])
            self.assertEqual(doc["groups"][-1], {"id": "scouts", "title": "Scouts", "agents": ["explorer"]})
        # Without a structure the built-in table is used, unchanged.
        plain = snapshot_json.snapshot_document(demo_snapshot(1000), "demo")
        self.assertEqual((plain["structure"]["source"], sorted(plain["structure"])), ("builtin", ["flows", "source", "teams"]))
        self.assertEqual([group["id"] for group in plain["groups"]], ["hub", "understand", "decide", "council", "build", "verify"])

    def test_an_agent_carries_the_description_from_its_structure_file(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            def agent_file(rel, text=""):
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text(text, encoding="utf-8")
            agent_file("00-hub/orchestrator.md", "Plans the work.\nThen dispatches it.\n")
            agent_file("10-build/impl-openai.md", "pool: 3\nescalates_to: impl-claude\n\nBuilds bounded work.  It hands back changes: a diff.\n")
            agent_file("10-build/impl-claude.md", "pool: 2\n")
            agent_file("10-build/reviewer.md")
            shape = snapshot_json.load_structure(root)
            self.assertEqual(shape["about"], {"orchestrator": "Plans the work. Then dispatches it.",
                                              "impl-openai": "Builds bounded work. It hands back changes: a diff."})
            self.assertEqual(shape["pool"], {"impl-openai": 3, "impl-claude": 2})
            doc = snapshot_json.snapshot_document(demo_snapshot(1000), "demo", structure=shape)
            about = {agent["name"]: agent["about"] for agent in doc["agents"]}
            self.assertEqual(about["orchestrator"], "Plans the work. Then dispatches it.")
            self.assertEqual(about["impl-openai"], "Builds bounded work. It hands back changes: a diff.")
            self.assertEqual((about["impl-claude"], about["reviewer"], about["designer"]), ("", "", ""))
        plain = snapshot_json.snapshot_document(demo_snapshot(1000), "demo")
        self.assertEqual({agent["about"] for agent in plain["agents"]}, {""})

    def test_skills_are_listed_with_their_descriptions(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            self.assertEqual(snapshot_json.skills_document(root), [])  # no skills folder
            def skill(name, text):
                (root / "skills" / name).mkdir(parents=True)
                (root / "skills" / name / "SKILL.md").write_text(text, encoding="utf-8")
            skill("plain", "---\nname: plain\ndescription: Does one thing.\n---\nbody description: not this\n")
            skill("folded", "---\r\nname: folded\r\ndescription: >\r\n  Spread over\r\n  two lines.\r\nlicense: MIT\r\n---\r\n")
            skill("bare", "No frontmatter here\n")
            (root / "skills" / "empty").mkdir()
            (root / "skills" / "note.txt").write_text("not a skill", encoding="utf-8")
            self.assertEqual(snapshot_json.skills_document(root), [
                {"name": "bare", "description": ""}, {"name": "folded", "description": "Spread over two lines."},
                {"name": "plain", "description": "Does one thing."}])

    def test_learning_reports_notes_changes_and_what_is_still_pending(self):
        import tempfile
        from agentgraph import ledger
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            self.assertIsNone(snapshot_json.learning_document(root, root))  # no ledger at all
            home = root / "memory"
            home.mkdir()
            def note(time, text, agent):
                with (home / "feedback.jsonl").open("a", encoding="utf-8") as stream:
                    stream.write(json.dumps({"time": time, "text": text, "agent": agent, "task": "t"}) + "\n")
            note(1.0, "Keep diffs small", "impl-openai")
            note(2.0, "No green", "designer")
            ledger.improved(home, 3.0, "prompts/impl.md", "Ask for small diffs")
            note(5.0, "x" * 900, "impl-openai")
            doc = snapshot_json.learning_document(root, root)
            self.assertEqual((doc["total"], doc["pending"], doc["improvements"], doc["last_improvement"]), (3, 1, 1, 3.0))
            self.assertEqual([item["time"] for item in doc["notes"]], [5.0, 2.0, 1.0])  # newest first
            self.assertEqual((doc["notes"][1]["agent"], doc["notes"][1]["text"]), ("designer", "No green"))
            self.assertEqual(len(doc["notes"][0]["text"]), 400)  # long notes are cut, never dropped
            self.assertEqual(doc["changes"], [{"time": 3.0, "summary": "Ask for small diffs", "file": "prompts/impl.md"}])
            self.assertIsInstance(doc["due"], bool)
            # The active preset's own ledger wins when it exists.
            (root / "memory-fast").mkdir()
            (root / "oh-my-opencode-slim.json").write_text(json.dumps({"preset": "fast"}), encoding="utf-8")
            self.assertEqual(snapshot_json.learning_document(root, root)["total"], 0)
            # ultra-fast keeps its ledger under a historical name, the one its improvement skill writes to.
            (root / "memory-o2").mkdir()
            (root / "memory-o2" / "feedback.jsonl").write_text(json.dumps({"time": 9.0, "text": "n", "agent": "a", "task": "t"}) + "\n", encoding="utf-8")
            (root / "oh-my-opencode-slim.json").write_text(json.dumps({"preset": "ultra-fast"}), encoding="utf-8")
            self.assertEqual(snapshot_json.learning_document(root, root)["total"], 1)

    def test_an_idle_root_outside_the_roster_is_still_the_hub(self):
        snap = demo_snapshot(1000)
        snap.root.agent = "build"
        snap.root.busy = False
        doc = snapshot_json.snapshot_document(snap, "demo")
        agents = {agent["name"]: agent for agent in doc["agents"]}
        self.assertEqual(doc["groups"][0]["agents"], ["build"])
        self.assertEqual((agents["build"]["group"], agents["build"]["configured"], agents["build"]["busy"]),
                         ("hub", False, 0))
        self.assertNotIn("orchestrator", agents)

    def test_a_native_root_keeps_the_folder_hub_drawable(self):
        # A watched `build`/`plan` chat with a structure folder: the folder's enabled, configured hub stays listed
        # after the root (so it can be drawn into a flow). build is never renamed; without a folder nothing changes.
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            for rel in ("00-hub/orchestrator.md", "00-hub/ghost-hub.md", "30-build/impl-openai.md"):
                (folder / rel).parent.mkdir(parents=True, exist_ok=True)
                (folder / rel).write_bytes(b"An agent.\r\n")
            shape = snapshot_json.load_structure(folder)
            for root_name in ("build", "plan"):
                with self.subTest(root_name=root_name):
                    snap = demo_snapshot(1000)
                    snap.root.agent, snap.root.busy = root_name, False
                    doc = snapshot_json.snapshot_document(snap, "demo", structure=shape)
                    agents = {agent["name"]: agent for agent in doc["agents"]}
                    self.assertEqual(doc["groups"][0]["agents"], [root_name, "orchestrator"])
                    self.assertEqual(doc["root"]["agent"], root_name)
                    self.assertEqual((agents["orchestrator"]["configured"], agents["orchestrator"]["busy"]), (True, 0))
                    self.assertNotIn("ghost-hub", agents)  # in the folder, not configured
                    snap.disabled_agents = ["orchestrator"]
                    snap.roster = [agent for agent in snap.roster if agent.name != "orchestrator"]
                    disabled = snapshot_json.snapshot_document(snap, "demo", structure=shape)
                    self.assertEqual(disabled["groups"][0]["agents"], [root_name])
            for root_name in ("orchestrator", "custom-hub"):  # a configured root: the other idle hubs still leave
                snap = demo_snapshot(1000)
                snap.root.agent = root_name
                snap.roster.append(replace(snap.roster[0], name="custom-hub"))
                doc = snapshot_json.snapshot_document(snap, "demo", structure=shape)
                self.assertEqual(doc["groups"][0]["agents"], [root_name])
        snap = demo_snapshot(1000)  # no folder: the built-in fallback is unchanged
        snap.root.agent = "build"
        self.assertEqual(snapshot_json.snapshot_document(snap, "demo")["groups"][0]["agents"], ["build"])

    def test_the_hub_carries_its_skills_like_any_agent(self):
        # "*" is kept as written (the view expands it from `skills`), a list is kept in order
        # (an empty one too), and a hub outside the roster may load every skill.
        for root_name, listed, expected in (("orchestrator", ["*"], ["*"]),
                                            ("orchestrator", ["humanizer", "grilling"], ["humanizer", "grilling"]),
                                            ("orchestrator", [], []),
                                            ("build", None, ["*"]), ("plan", None, ["*"])):
            with self.subTest(root_name=root_name, listed=listed):
                snap = demo_snapshot(1000)
                snap.root.agent = root_name
                if listed is not None:
                    next(agent for agent in snap.roster if agent.name == "orchestrator").skills = list(listed)
                doc = snapshot_json.snapshot_document(snap, "demo")
                hub = doc["groups"][0]["agents"][0]
                self.assertEqual(hub, root_name)
                self.assertEqual(next(a for a in doc["agents"] if a["name"] == hub)["skills"], expected)

    def test_only_the_hub_outside_the_roster_gets_every_skill(self):
        snap = demo_snapshot(1000)
        snap.root.agent = "build"
        snap.sessions += [replace(snap.root, id="outsider", agent="stranger", parent_id=snap.root.id, busy=True)]
        for agent in snap.roster:
            agent.skills = ["code-assurance"] if agent.name != "council" else []
        doc = snapshot_json.snapshot_document(snap, "demo")
        skills = {agent["name"]: agent["skills"] for agent in doc["agents"]}
        self.assertEqual(skills["build"], ["*"])        # the hub, not in the roster
        self.assertEqual(skills["stranger"], [])        # a worker outside the roster stays as it was
        self.assertEqual(skills["council"], [])         # an empty roster list stays empty
        self.assertEqual(skills["reviewer"], ["code-assurance"])

    def test_user_or_a_disabled_agent_cannot_be_the_hub(self):
        for root_name, disabled in (("user", []), ("observer", ["observer"])):
            with self.subTest(root_name=root_name):
                snap = demo_snapshot(1000)
                snap.root.agent = root_name
                snap.disabled_agents = disabled
                doc = snapshot_json.snapshot_document(snap, "demo")
                self.assertEqual(doc["groups"][0]["agents"], ["orchestrator"])
                self.assertNotIn(root_name, [agent["name"] for agent in doc["agents"]])

    def test_agents_outside_the_roster_are_listed_only_while_busy(self):
        snap = demo_snapshot(1000)
        snap.sessions += [replace(snap.sessions[0], id="busy-leftover", agent="o2-reviewer", busy=True),
                          replace(snap.sessions[0], id="idle-leftover", agent="fixer-opus", busy=False),
                          replace(snap.sessions[0], id="idle-old-root", agent="orchestrator-2", busy=False)]
        snap.graphs[0].nodes[0].tiers = ["hard-fixer", "explorer"]  # graph-only names are not agents
        doc = snapshot_json.snapshot_document(snap, "demo")
        agents = {agent["name"]: agent for agent in doc["agents"]}
        planets = {name for name, agent in agents.items() if agent.get("role")}  # one planet for each implementer session
        self.assertEqual(set(agents) - {agent.name for agent in snap.roster} - planets, {"o2-reviewer"})
        leftover = agents["o2-reviewer"]
        self.assertEqual((leftover["group"], leftover["team"], leftover["parent"], leftover["configured"],
                          leftover["busy"], leftover["pool"]), ("build", "main", "", False, 1, None))
        self.assertEqual([entry["id"] for entry in leftover["sessions"]], ["busy-leftover"])
        self.assertIn("o2-reviewer", next(group for group in doc["groups"] if group["id"] == "build")["agents"])
        # Totals still count every session, listed or not.
        self.assertEqual(doc["totals"]["sessions"], 1 + len(snap.sessions))
        self.assertEqual(doc["totals"]["cost"], sum(s.cost for s in [snap.root, *snap.sessions]))
        # Once its session finishes the leftover disappears.
        snap.sessions[-3].busy = False
        names = [agent["name"] for agent in snapshot_json.snapshot_document(snap, "demo")["agents"] if not agent.get("role")]
        self.assertEqual(names, [name for group in contract.GROUPS
                                 for name in (a.name for a in snap.roster if contract.group_of(a.name) == group)])

    def test_unnamed_root_falls_back_to_orchestrator(self):
        for root_name in ("", None):
            with self.subTest(root_name=root_name):
                snap = demo_snapshot(1000)
                snap.root.agent = root_name
                doc = snapshot_json.snapshot_document(snap, "demo")
                self.assertEqual(doc["team"], "main")
                orchestrator = next(agent for agent in doc["agents"] if agent["name"] == "orchestrator")
                self.assertEqual([entry["id"] for entry in orchestrator["sessions"]], [snap.root.id])

    def test_group_lookup_overrides_roster_group_and_parents_use_listed_names(self):
        snap = Snapshot(1000, roster=[Agent("reviewer", "R", "high", "build"),
                                      Agent("orchestrator", "O", "high", "build"),
                                      Agent("councillor-astra", "A", "high", "decide"),
                                      Agent("councillor-fable", "F", "high", "decide"),
                                      Agent("impl-claude", "C", "high", "verify")])
        graph = TaskGraph("x", "task", "goal", "running", 1, 2,
                          nodes=[Node("c", "decision", "council", "goal")])
        snap.graphs = [graph]
        doc = snapshot_json.snapshot_document(snap, "live")
        agents = {agent["name"]: agent for agent in doc["agents"]}
        self.assertEqual(doc["team"], "main")
        self.assertEqual(agents["reviewer"]["group"], "verify")
        self.assertEqual(agents["orchestrator"]["group"], "hub")
        self.assertEqual(agents["impl-claude"]["group"], "build")
        # A council named only by a graph node is not listed, so it is no parent.
        self.assertNotIn("council", agents)
        for name in ("councillor-astra", "councillor-fable"):
            self.assertEqual(agents[name]["group"], "council")
            self.assertEqual(agents[name]["parent"], "")
        self.assertEqual([agent["name"] for agent in doc["agents"]],
                         [name for group in doc["groups"] for name in group["agents"]])
        snap.roster.append(Agent("council", "Council", "high", "decide"))
        agents = {agent["name"]: agent for agent in snapshot_json.snapshot_document(snap, "live")["agents"]}
        self.assertEqual(agents["council"]["group"], "council")
        self.assertEqual(agents["council"]["parent"], "")
        for name in ("councillor-astra", "councillor-fable"):
            self.assertEqual(agents[name]["parent"], "council")

    def test_empty_task_graph_has_empty_edges_and_advice(self):
        empty = TaskGraph("x", "task", "goal", "running", 1, 2)
        graph = snapshot_json.snapshot_document(Snapshot(3, graphs=[empty]), "live")["graph"]
        self.assertEqual(graph["nodes"], [])
        self.assertEqual(graph["edges"], [])
        self.assertEqual(graph["advice"], [])
        self.assertEqual(graph["flows"], [])
        self.assertEqual(graph["loops"], [])

    def test_demo_review_loops(self):
        graph = snapshot_json.snapshot_document(demo_snapshot(1000), "demo")["graph"]
        self.assertEqual(graph["problems"], [])
        self.assertEqual(graph["loops"], [
            {"id": "designer~reviewer", "worker": "designer", "evaluator": "reviewer",
             "pairs": [["n7", "n9"]], "rounds": 1, "state": "working", "active": True,
             "artifacts": ["findings"]},
            {"id": "explorer~oracle", "worker": "explorer", "evaluator": "oracle",
             "pairs": [["n1", "n3"]], "rounds": 1, "state": "closed", "active": False,
             "artifacts": []},
            {"id": "impl-claude~reviewer", "worker": "impl-claude", "evaluator": "reviewer",
             "pairs": [["n6", "n9"]], "rounds": 5, "state": "working", "active": True,
             "artifacts": ["findings"]},
            {"id": "impl-openai~reviewer", "worker": "impl-openai", "evaluator": "reviewer",
             "pairs": [["n4", "n9"], ["n5", "n9"]], "rounds": 3, "state": "sent_back", "active": True,
             "artifacts": []},
        ])

    def test_review_loops_and_busy_nodes_ignore_a_reused_session(self):
        snap = demo_snapshot(1000)
        # n1 stays passed while its session is reused for other work: neither n1
        # nor its loop is busy.
        next(session for session in snap.sessions if session.id == "ses_a").busy = True
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        loop = next(loop for loop in graph["loops"] if loop["id"] == "explorer~oracle")
        self.assertEqual((loop["state"], loop["active"]), ("closed", False))
        self.assertFalse(next(node for node in graph["nodes"] if node["id"] == "n1")["busy"])
        # Running again on that session, it is busy and the loop is working.
        snap.graphs[0].nodes[0].status = "running"
        snap.graphs[0].nodes[0].finished = None
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        loop = next(loop for loop in graph["loops"] if loop["id"] == "explorer~oracle")
        self.assertEqual((loop["state"], loop["active"]), ("working", True))
        self.assertTrue(next(node for node in graph["nodes"] if node["id"] == "n1")["busy"])
        # A busy session on a pending node is not busy either.
        snap.graphs[0].nodes[0].status = "pending"
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        self.assertFalse(next(node for node in graph["nodes"] if node["id"] == "n1")["busy"])

    def test_nodes_carry_confirmed_liveness_and_the_graph_counts_it(self):
        snap = demo_snapshot(1000)
        node = snap.graphs[0].nodes[0]
        session = next(item for item in snap.sessions if item.id == node.session)

        def state():
            graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
            doc = next(item for item in graph["nodes"] if item["id"] == node.id)
            return doc["liveness"], doc["idle_since"], doc["busy"], graph["liveness"]

        # Reported passed, session busy elsewhere: nothing is claimed, and the graph file is untouched.
        node.status, session.busy, session.idle_since = "passed", True, None
        self.assertEqual(state()[:3], (None, None, False))
        node.status = "pending"
        self.assertEqual(state()[:3], ("unreported", None, False))
        node.status = "running"
        live = state()
        self.assertEqual(live[:3], ("live", None, True))
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        for kind in contract.LIVENESS:  # the demo has other running nodes; the counts must agree with the nodes
            self.assertEqual(live[3][kind], sum(item["liveness"] == kind for item in graph["nodes"]))
        self.assertGreaterEqual(live[3]["live"], 1)
        session.busy, session.idle_since = False, 900.0
        self.assertEqual(state()[:3], ("quiet", 900.0, False))
        node.session = "no-such-session"
        quiet_counts = state()
        self.assertEqual(quiet_counts[:3], ("orphan", None, False))
        self.assertEqual(set(quiet_counts[3]), {"live", "quiet", "orphan", "unreported"})
        self.assertGreaterEqual(quiet_counts[3]["orphan"], 1)
        # A snapshot that read the whole database decides by it, not by the root's tree alone.
        node.session = "outside"
        snap.known = {"outside": replace(session, id="outside", busy=True)}
        self.assertEqual(state()[:3], ("live", None, True))  # busy and liveness are one answer (a loop run's session is outside the tree)
        snap.known = {}
        self.assertEqual(state()[0], "orphan")

    def test_demo_artifact_handoffs_and_agent_flows(self):
        snap = demo_snapshot(1000)
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        nodes = {node["id"]: node for node in graph["nodes"]}
        self.assertEqual(len(nodes), 11)
        self.assertEqual(graph["problems"], [])
        self.assertEqual(graph["advice"], [])
        for nid in ("n1", "n2", "n3", "n4", "n5"):
            self.assertTrue(nodes[nid]["artifacts"])
        for node in nodes.values():
            for artifact in node["artifacts"]:
                self.assertKeys(artifact, "id path revision")
                self.assertTrue(artifact["path"].startswith(f".opencode/artifacts/add-rate-limit/{node['id']}/r{artifact['revision']}/"))
            for entry in node["inputs"]:
                self.assertKeys(entry, "from artifact revision stale")
                self.assertFalse(entry["stale"])
        self.assertEqual({entry["from"] for entry in nodes["n3"]["inputs"]}, {"n1", "n2"})
        decision = {"from": "n3", "artifact": "decision", "revision": 1, "stale": False}
        findings = {"from": "n9", "artifact": "findings", "revision": 1, "stale": False}
        for nid in ("n4", "n5"):
            self.assertEqual(nodes[nid]["inputs"], [decision])
        for nid in ("n6", "n7"):
            self.assertEqual(nodes[nid]["inputs"], [decision, findings])
        self.assertEqual({entry["from"] for entry in nodes["n8"]["inputs"]},
                         {nid for nid in ("n4", "n5", "n6", "n7") if nodes[nid]["artifacts"]})
        def flow(source, target, kind, pairs, artifacts, active):
            return {"from": source, "to": target, "kind": kind, "pairs": pairs, "artifacts": artifacts,
                    "active": active}

        # Data flows are active only into the busy n6 (ses_g) and n7 (ses_h); the
        # returned n5 does not count. The refuted gate's feedback is active into
        # the running n6 and n7 and carries its findings.
        self.assertEqual(graph["flows"], [
            flow("designer", "orchestrator", "data", [["n7", "n8"]], [], False),
            flow("explorer", "oracle", "data", [["n1", "n3"]], ["route-map"], False),
            flow("impl-claude", "orchestrator", "data", [["n6", "n8"]], [], False),
            flow("impl-openai", "orchestrator", "data", [["n4", "n8"], ["n5", "n8"]],
                 ["configuration", "limiter"], False),
            flow("oracle", "designer", "data", [["n3", "n7"]], ["decision"], True),
            flow("oracle", "explorer", "feedback", [["n3", "n1"]], [], False),
            flow("oracle", "impl-claude", "data", [["n3", "n6"]], ["decision"], True),
            flow("oracle", "impl-openai", "data", [["n3", "n4"], ["n3", "n5"]], ["decision"], False),
            flow("orchestrator", "reviewer", "data", [["n8", "n9"]], [], False),
            flow("researcher", "oracle", "data", [["n2", "n3"]], ["recommendation"], False),
            flow("reviewer", "designer", "feedback", [["n9", "n7"]], ["findings"], True),
            flow("reviewer", "impl-claude", "feedback", [["n9", "n6"]], ["findings"], True),
            flow("reviewer", "impl-openai", "feedback", [["n9", "n4"], ["n9", "n5"]], [], False),
        ])
        # A busy producer (n1, ses_a) activates nothing; once the consumers stop,
        # no data flow stays active.
        for item in snap.sessions:
            item.busy = item.id == "ses_a"
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        self.assertEqual([f["to"] for f in graph["flows"] if f["active"] and f["kind"] == "data"], [])
        self.assertEqual([f["to"] for f in graph["flows"] if f["active"] and f["kind"] == "feedback"],
                         ["designer", "impl-claude"])

    def test_snapshot_inputs_mark_only_older_known_revisions_stale(self):
        from agentgraph.contract import ArtifactInput

        snap = demo_snapshot(1000)
        producer, consumer = snap.graphs[0].nodes[2:4]
        producer.artifacts[0].revision = 2
        consumer.status = "pending"
        consumer.inputs += [ArtifactInput("n3", "decision", 2), ArtifactInput("n3", "decision", 3),
                            ArtifactInput("missing", "decision", 1), ArtifactInput("n3", "missing", 1)]
        doc = snapshot_json.snapshot_document(snap, "demo")
        self.assertEqual([entry["stale"] for entry in doc["graph"]["nodes"][3]["inputs"]],
                         [True, False, False, False, False])
        self.assertEqual(consumer.inputs[0].revision, 1)

    def test_reserved_user_is_never_an_agent(self):
        snap = demo_snapshot(1000)
        snap.roster.append(Agent("user", "U", "", "build"))
        snap.sessions.append(replace(snap.sessions[0], id="manual", agent="user"))
        doc = snapshot_json.snapshot_document(snap, "demo")
        self.assertNotIn("user", [agent["name"] for agent in doc["agents"]])
        self.assertTrue(all("user" not in group["agents"] for group in doc["groups"]))
        self.assertEqual(doc["graph"]["nodes"][9]["agent"], "user")

    def test_roster_order_session_fallback_and_busy_counts(self):
        def session(id, agent, updated, model, busy):
            return Session(id, "root", agent, "<script>untrusted text</script>", model, "high",
                           busy, 1, updated, 2.5, 10, 20)

        snap = Snapshot(100, roster=[Agent("reviewer", "R", "high", "verify"),
                                     Agent("impl-claude", "O", "max", "build", 2),
                                     Agent("explorer", "E", "low", "understand"),
                                     Agent("impl-openai", "F", "low", "build", 3)],
                        root=session("root", "orchestrator", 90, "Root", True),
                        sessions=[session("old", "session-only", 10, "Old", True),
                                  session("fix", "impl-openai", 20, "Ignored", True),
                                  session("new", "session-only", 30, "New", False),
                                  session("idle", "idle-only", 40, "Idle", False)],
                        graphs=[TaskGraph("x", "task", "goal", "running", 1, 50,
                                          nodes=[Node("n", "implement", "graph-only", "goal")])])
        doc = snapshot_json.snapshot_document(snap, "live")
        agents = {a["name"]: a for a in doc["agents"]}
        # The busy root and session-only agents are listed; idle-only (finished
        # sessions only) and graph-only are not.
        # (`impl-openai#fix` is the planet of the implementer session `fix`; the roster's impl-openai is hidden.)
        self.assertEqual(list(agents), ["orchestrator", "explorer", "impl-claude", "impl-openai",
                                        "session-only", "impl-openai#fix", "reviewer"])
        self.assertEqual([a["name"] for a in doc["past_agents"]], ["idle-only"])
        self.assertEqual(doc["past_agents"][0]["sessions"], [
            {"busy": False, "cost": 2.5, "tokens_in": 10, "tokens_out": 20}])
        self.assertFalse(doc["past_agents"][0]["configured"])
        self.assertEqual([name for name, a in agents.items() if a.get("hidden")], ["impl-claude", "impl-openai"])
        self.assertEqual([name for group in doc["groups"] for name in group["agents"]], list(agents))
        self.assertEqual(doc["totals"], {"sessions": 5, "running": 3, "cost": 12.5,
                                         "tokens_in": 50, "tokens_out": 100})
        self.assertEqual(agents["orchestrator"]["busy"], 1)
        self.assertEqual([s["id"] for s in agents["orchestrator"]["sessions"]], [doc["root"]["id"]])
        self.assertEqual(agents["impl-openai"]["model"], "F")
        self.assertEqual(agents["impl-openai"]["busy"], 1)
        self.assertEqual(agents["impl-openai"]["pool"], 3)
        row = agents["session-only"]
        self.assertFalse(row["configured"])
        self.assertEqual((row["model"], row["effort"], row["busy"], row["group"]), ("New", "high", 1, "build"))
        self.assertEqual([s["id"] for s in row["sessions"]], ["new", "old"])
        self.assertEqual(doc["root"]["title"], "<script>untrusted text</script>")

    def test_root_session_model_override_replaces_preset_display(self):
        root = Session("root", None, "orchestrator", "chat", "Gemini 4 Neon", "xhigh", True, 1, 90,
                       model_spec="google/gemini-4-neon#xhigh")
        snap = Snapshot(100, roster=[Agent("orchestrator", "Claude Fable 5.2", "high", "hub")], root=root)
        doc = snapshot_json.snapshot_document(snap, "live")
        orch = next(a for a in doc["agents"] if a["name"] == "orchestrator")
        self.assertEqual((orch["model"], orch["effort"], orch["session_model"]),
                         ("Gemini 4 Neon", "xhigh", "google/gemini-4-neon#xhigh"))

    def test_escalation_busy_waves_and_diagnostics(self):
        snap = demo_snapshot(1000)
        # oracle has only a finished session and graph nodes once it leaves the
        # roster, so it is not listed and its route is not shown.
        snap.roster = [agent for agent in snap.roster if agent.name != "oracle"]
        graph = snap.graphs[0]
        graph.nodes[0].tiers = ["explorer", "explorer"]
        graph.nodes[4].tiers = ["impl-claude", "designer", "impl-hard"]  # Not a direct impl-claude -> impl-hard handoff.
        graph.nodes[5].evidence = ""  # A route needs no text or event to count as used.
        graph.events.clear()
        graph.nodes[0].depends_on = ["n8"]  # A cycle must still be rendered and diagnosed.
        graph.objectives.append(Objective("delivered", "a passed item", ["n1"]))
        with patch.object(contract, "validate", wraps=contract.validate) as validate:
            doc = snapshot_json.snapshot_document(snap, "demo")
            self.assertIs(validate.call_args.args[0], graph)
        self.assertNotIn("oracle", [agent["name"] for agent in doc["agents"]])
        self.assertEqual(doc["escalation"], [{"from": "impl-openai", "to": "impl-claude", "used": True},
                                             {"from": "impl-claude", "to": "impl-hard", "used": False}])
        result = doc["graph"]
        self.assertEqual(result["problems"], contract.validate(graph))
        self.assertTrue(any("cycle" in problem for problem in result["problems"]))
        self.assertEqual(result["waves"], [[node.id for node in layer] for layer in contract.waves(graph)])
        for node in result["nodes"]:
            self.assertIn(node["id"], result["waves"][node["wave"]])
        self.assertEqual([n["id"] for n in result["nodes"] if n["busy"]], ["n6", "n7"])
        self.assertEqual([n["id"] for n in result["nodes"] if n["escalated"]], ["n5", "n6"])
        self.assertEqual(result["coverage"], {"delivered": 1, "total": 5})
        self.assertTrue(result["objectives"][-1]["delivered"])

    def test_task_selection_and_event_limit(self):
        snap = demo_snapshot(1000)
        current = snap.graphs[0]
        current.events = [Event(i, "n1", "attempt", str(i)) for i in range(220)]
        old = replace(current, task="older", updated=100, nodes=[], events=[])
        snap.graphs = [old, current]
        doc = snapshot_json.snapshot_document(snap, "demo")
        self.assertEqual(doc["graph"]["task"], current.task)
        self.assertEqual([g["task"] for g in doc["graphs"]], [current.task, "older"])
        self.assertEqual([event["time"] for event in doc["graph"]["events"]], list(range(20, 220)))
        self.assertEqual(snapshot_json.snapshot_document(snap, "demo", "older")["graph"]["task"], "older")
        self.assertIsNone(snapshot_json.snapshot_document(snap, "demo", "missing")["graph"])

    def test_session_picks_its_own_graph(self):
        snap = demo_snapshot(1000)
        current = snap.graphs[0]  # owned by ses_root, the newest
        other = replace(current, task="other-session", updated=500, session="ses_other", nodes=[], events=[])
        mine = replace(current, task="mine", updated=100, session="ses_root", nodes=[], events=[])
        current.session = "ses_elsewhere"
        snap.graphs = [other, mine, current]

        def task(**kwargs):
            return snapshot_json.snapshot_document(snap, "live", **kwargs)["graph"]["task"]

        # No session requested: the newest graph.
        self.assertEqual(task(), current.task)
        # The requested (top-level) session names an older graph.
        self.assertEqual(task(session="ses_root"), "mine")
        # A sub-agent session resolves to the top-level session it belongs to.
        self.assertEqual(task(session="ses_g"), "mine")
        # A graph naming the requested session itself also counts.
        self.assertEqual(task(session="ses_other"), "other-session")
        # An explicit task still wins.
        self.assertEqual(task(session="ses_root", task=current.task), current.task)
        self.assertEqual(snapshot_json.snapshot_document(snap, "live", current.task, session="ses_root")
                         ["graph"]["task"], current.task)
        # No graph names the session: fall back to the newest.
        mine.session = None
        self.assertEqual(task(session="ses_root"), current.task)
        self.assertEqual(task(session="unknown"), current.task)
        self.assertEqual([g["task"] for g in snapshot_json.snapshot_document(snap, "live")["graphs"]],
                         [current.task, "other-session", "mine"])

    def test_session_fallback_warns_and_ancestors_are_searched_nearest_first(self):
        snap = demo_snapshot(1000)
        # ses_root > ses_c > ses_c2 (a sub-agent that started its own sub-agent).
        snap.sessions.append(replace(snap.sessions[2], id="ses_c2", parent_id="ses_c"))
        base = snap.graphs[0]
        top = replace(base, task="top", updated=900, session="ses_root", nodes=[], events=[])
        middle = replace(base, task="middle", updated=100, session="ses_c", nodes=[], events=[])
        newest = replace(base, task="newest", updated=999, session="ses_elsewhere", nodes=[], events=[])
        snap.graphs = [top, middle, newest]

        def pick(session):
            doc = snapshot_json.snapshot_document(snap, "live", session=session)
            return doc["graph"]["task"], doc["warnings"]

        # The nearest owner wins even when an ancestor's graph is newer.
        self.assertEqual(pick("ses_c2"), ("middle", []))
        self.assertEqual(pick("ses_c"), ("middle", []))
        self.assertEqual(pick("ses_a"), ("top", []))
        self.assertEqual(pick("ses_root"), ("top", []))
        # No graph belongs to the session or any ancestor: newest, with a warning.
        snap.graphs = [middle, newest]
        self.assertEqual(pick("ses_a"), ("newest", ["graph: no graph belongs to session ses_a; showing the newest"]))
        self.assertEqual(pick("unknown"), ("newest", ["graph: no graph belongs to session unknown; showing the newest"]))
        # No warning without a requested session, with an explicit task, or with no graphs at all.
        self.assertEqual(snapshot_json.snapshot_document(snap, "live")["warnings"], [])
        self.assertEqual(snapshot_json.snapshot_document(snap, "live", "middle", session="ses_a")["warnings"], [])
        snap.graphs = []
        self.assertEqual(snapshot_json.snapshot_document(snap, "live", session="ses_a")["warnings"], [])
        # Existing warnings are kept, first.
        snap.graphs = [newest]
        snap.warnings = ["roster: earlier"]
        self.assertEqual(pick("ses_a")[1], ["roster: earlier",
                                            "graph: no graph belongs to session ses_a; showing the newest"])
        # A parent cycle ends the walk.
        snap.sessions[0].parent_id = "ses_a"
        snap.root.parent_id = "ses_a"
        self.assertEqual(pick("ses_a")[0], "newest")

    def test_disabled_agents_are_never_busy_leftovers(self):
        snap = demo_snapshot(1000)
        snap.sessions.append(replace(snap.sessions[0], id="busy-old", agent="fixer", busy=True))
        snap.sessions.append(replace(snap.sessions[0], id="busy-new", agent="newcomer", busy=True))
        names = [agent["name"] for agent in snapshot_json.snapshot_document(snap, "demo")["agents"]]
        self.assertIn("fixer", names)
        snap.disabled_agents = ["fixer", "observer"]
        doc = snapshot_json.snapshot_document(snap, "demo")
        names = [agent["name"] for agent in doc["agents"]]
        self.assertNotIn("fixer", names)
        self.assertIn("newcomer", names)
        self.assertEqual(doc["totals"]["sessions"], 1 + len(snap.sessions))

    def test_demo_work_loops(self):
        snap = demo_snapshot(1000)
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        self.assertEqual(graph["work_loops"], [
            {"agent": "designer", "nodes": ["n7"], "rounds": 1, "state": "working", "active": True},
            {"agent": "impl-claude", "nodes": ["n6"], "rounds": 5, "state": "working", "active": True},
            {"agent": "impl-openai", "nodes": ["n4", "n5"], "rounds": 3, "state": "waiting", "active": False},
        ])
        # Session activity comes from the snapshot: a busy session on a passed
        # node does not make it working.
        n4 = snap.graphs[0].nodes[3]
        n4.session = "ses_g"  # busy, but n4 has passed
        snap.graphs[0].nodes[4].status = "passed"  # n5 evaluated
        snap.graphs[0].nodes[4].evidence = "6 passed"
        graph = snapshot_json.snapshot_document(snap, "demo")["graph"]
        self.assertEqual(graph["work_loops"][2],
                         {"agent": "impl-openai", "nodes": ["n4", "n5"], "rounds": 3, "state": "closed",
                          "active": False})

    def test_edges_are_never_duplicated(self):
        graph = TaskGraph("x", "task", "goal", "running", 1, 2, nodes=[
            Node("a", "check", "explorer", "goal"),
            Node("b", "check", "oracle", "goal", depends_on=["a", "a", "missing", "a"]),
            Node("c", "gate", "reviewer", "goal", depends_on=["b"], feedback_to=["b", "a", "b"]),
        ])
        edges = snapshot_json.snapshot_document(Snapshot(3, graphs=[graph]), "live")["graph"]["edges"]
        self.assertEqual(edges, [{"from": "a", "to": "b", "kind": "depends"},
                                 {"from": "b", "to": "c", "kind": "depends"},
                                 {"from": "c", "to": "b", "kind": "feedback"},
                                 {"from": "c", "to": "a", "kind": "feedback"}])

    def test_nonfinite_numbers_and_null_strings(self):
        snap = demo_snapshot(float("nan"))
        snap.root.cost = float("inf")
        snap.root.title = None
        snap.sessions[0].agent = None
        snap.sessions[0].tokens_out = float("-inf")
        graph = snap.graphs[0]
        graph.path = None
        graph.nodes[0].id = None
        graph.nodes[0].agent = None
        graph.nodes[0].done_when = None
        graph.nodes[0].evidence = None
        graph.nodes[0].scope = [None]
        graph.nodes[0].changed_paths = [None]
        graph.nodes[0].started = float("-inf")
        graph.objectives[0].id = None
        graph.events[0].time = float("inf")
        graph.events[0].note = None
        doc = snapshot_json.snapshot_document(snap, "demo")
        self.assertEqual(json.loads(json.dumps(doc, allow_nan=False)), doc)
        self.assertIsNone(doc["generated"])
        self.assertIsNone(doc["root"]["cost"])
        self.assertIsNone(doc["root"]["title"])
        self.assertIsNone(doc["totals"]["cost"])
        self.assertIsNone(doc["totals"]["tokens_out"])
        self.assertIsNone(doc["graphs"][0]["updated"])
        self.assertIsNone(doc["graph"]["path"])
        self.assertIsNone(doc["graph"]["nodes"][0]["started"])
        self.assertEqual(doc["graph"]["events"][0], {"time": None, "node": "", "event": "declared", "note": None})
        self.assertIsNone(graph.path)
        self.assertEqual(graph.nodes[0].scope, [None])

    def test_duplicate_node_ids_do_not_prevent_a_snapshot(self):
        graph = TaskGraph("x", "task", "goal", "running", 1, 2,
                          nodes=[Node("dup", "check", "explorer", "goal"),
                                 Node("dup", "check", "explorer", "goal", depends_on=["dup"])])
        doc = snapshot_json.snapshot_document(Snapshot(3, graphs=[graph]), "live")
        self.assertEqual(doc["graph"]["problems"], contract.validate(graph))
        self.assertEqual([node["wave"] for node in doc["graph"]["nodes"]], [0, 0])


class NodeRunFieldsTests(unittest.TestCase):
    def document(self, **fields):
        work = Node(id="n1", type="implement", agent="impl-openai", goal="g", status="running", **fields)
        graph = TaskGraph(path="g.json", task="t", goal="g", status="running", created=0, updated=0, nodes=[work], objectives=[])
        owner = Session(id="ses_root", parent_id=None, agent="orchestrator", title="t", model="m", effort="", busy=False, created=1, updated=2)
        return snapshot_json.snapshot_document(Snapshot(now=10, root=owner, graphs=[graph], known={"ses_root": owner}), "live")["graph"]["nodes"][0]

    def test_a_node_whose_loop_run_has_a_live_controller_is_live_and_busy(self):
        # The snapshot reads the runs once (loop_pairs.read_runs) and takes the controlled ones from that read.
        with patch.object(loop_pairs, "controlled", return_value={"20260101-000000-abcd"}):
            item = self.document(loop_run="20260101-000000-abcd")
        self.assertEqual((item["liveness"], item["busy"]), ("live", True))

    def test_without_a_controller_it_is_an_orphan_and_not_busy(self):
        with patch.object(loop_pairs, "controlled", return_value=set()):
            item = self.document(loop_run="20260101-000000-abcd")
        self.assertEqual((item["liveness"], item["busy"]), ("orphan", False))

    def test_a_node_without_a_loop_run_is_as_before(self):
        item = self.document()
        self.assertEqual((item["liveness"], item["busy"]), ("orphan", False))
        self.assertNotIn("loop_run", item)

    def test_e2e_and_review_copy_are_shown_like_the_other_node_run_fields_and_left_out_when_empty(self):
        record = {"result": ".opencode/artifacts/t/n1/review-copy-1.json", "check_exit": 0, "e2e_exit": 0, "tree": "ab", "started": 1.5, "at": 2.5,
                  "project_unchanged": True, "e2e_sha256": "cd"}
        item = self.document(e2e="python3 main.py", review_copy=record)
        self.assertEqual((item["e2e"], item["review_copy"]), ("python3 main.py", record))
        plain = self.document()
        self.assertNotIn("e2e", plain)
        self.assertNotIn("review_copy", plain)

    def test_the_graph_loader_reads_e2e_and_a_plain_review_copy(self):
        from agentgraph.sources import graph_from_raw
        raw = {"task": "t", "goal": "g", "status": "running", "created": 0, "updated": 0, "objectives": [],
               "nodes": [{"id": "n1", "type": "implement", "agent": "impl-openai", "goal": "g", "status": "pending",
                          "e2e": "python3 main.py", "review_copy": {"result": "r", "e2e_exit": 0, "at": 2.5, "nested": {"x": 1}, 3: "k"}},
                         {"id": "n2", "type": "implement", "agent": "impl-openai", "goal": "g", "status": "pending",
                          "e2e": 5, "review_copy": "x"}]}
        first, second = graph_from_raw(raw, Path("t.json")).nodes
        self.assertEqual(first.e2e, "python3 main.py")
        self.assertEqual(first.review_copy, {"result": "r", "e2e_exit": 0, "at": 2.5})  # only plain data, string keys
        self.assertEqual(second.review_copy, None)  # not a record; `check` names it

    def test_an_unknown_spent_is_left_out_and_unpriced_is_shown(self):
        item = self.document(spent=None, unpriced=2)
        self.assertNotIn("spent", item)
        self.assertEqual(item["unpriced"], 2)


class RootWearTests(unittest.TestCase):
    def snapshot(self, **attrs):
        root = Session("root", None, "orchestrator", "Root", "M", "high", False, 1.0, 2.0)
        for name, value in attrs.items():
            setattr(root, name, value)
        return Snapshot(1000, root=root)

    def test_wear_is_passed_through_on_the_root_only(self):
        wear = {"context": 5, "window": 10, "level": "fresh"}
        doc = snapshot_json.snapshot_document(self.snapshot(wear=wear), "live")
        self.assertEqual(doc["root"]["wear"], wear)
        for agent in doc["agents"]:
            for session in agent["sessions"]:
                self.assertNotIn("wear", session)

    def test_wear_is_null_without_it(self):
        doc = snapshot_json.snapshot_document(self.snapshot(), "live")
        self.assertIn("wear", doc["root"])
        self.assertIsNone(doc["root"]["wear"])

    def test_non_finite_numbers_in_wear_become_null(self):
        doc = snapshot_json.snapshot_document(
            self.snapshot(wear={"per_turn": {"start": float("nan"), "recent": 0.5}}), "live")
        self.assertEqual(doc["root"]["wear"]["per_turn"], {"start": None, "recent": 0.5})


class SnapshotCommandTests(unittest.TestCase):
    def run_main(self, argv):
        output = io.StringIO()
        with redirect_stdout(output):
            code = snapshot_json.main(argv)
        lines = output.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        return code, json.loads(lines[0])

    def test_demo(self):
        with patch.object(snapshot_json, "build_snapshot", side_effect=AssertionError("unexpected live read")) as live:
            code, doc = self.run_main(["--demo"])
            live.assert_not_called()
        self.assertEqual(code, 0)
        self.assertEqual(doc["source"], "demo")
        self.assertEqual(doc["graph"]["progress"], {"passed": 4, "total": 11})

    def test_without_a_graph_folder_the_orchestration_folder_is_searched_for_the_session(self):
        with patch.object(snapshot_json, "build_snapshot", return_value=demo_snapshot(1000)) as build:
            with redirect_stdout(io.StringIO()):
                self.assertEqual(snapshot_json.main(["--session", "root"]), 0)
            build.assert_called_once_with(graph_dir=None, root_id="root",
                                          session_graph_dir=snapshot_json.ORCHESTRATION_GRAPH_DIR)

    def test_live_arguments_and_error_json(self):
        with patch.object(snapshot_json, "build_snapshot", return_value=demo_snapshot(1000)) as build:
            code, doc = self.run_main(["--dir", "graphs", "--session", "root", "--task", "unknown"])
            build.assert_called_once_with(graph_dir=Path("graphs"), root_id="root", session_graph_dir=None)
        self.assertEqual(code, 0)
        self.assertEqual(doc["source"], "live")
        self.assertIsNone(doc["graph"])
        snap = demo_snapshot(1000)
        snap.graphs.append(replace(snap.graphs[0], task="older", updated=1, session="ses_mine", nodes=[]))
        snap.graphs[0].session = "ses_someone_else"
        with patch.object(snapshot_json, "build_snapshot", return_value=snap):
            self.assertEqual(self.run_main(["--session", "ses_mine"])[1]["graph"]["task"], "older")
            self.assertEqual(self.run_main([])[1]["graph"]["task"], "add-rate-limit")
        with patch.object(snapshot_json, "build_snapshot", side_effect=RuntimeError("test\nerror")):
            self.assertEqual(self.run_main([]), (1, {"version": 1, "error": "test\nerror"}))


class HarvestAndLoopHealthTests(unittest.TestCase):
    def test_learning_carries_the_harvest_with_its_daily_series(self):
        import tempfile
        import time
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            home = root / "memory"
            home.mkdir()
            doc = snapshot_json.learning_document(root, root)
            self.assertEqual((doc["harvest"]["alive"], doc["harvest"]["total_14d"], doc["harvest"]["source"], doc["harvest"]["last_harvest"]),
                             (False, 0, "none", None))
            self.assertEqual(len(doc["harvest"]["daily"]), 14)
            now = time.time()
            rows = [{"session_id": f"ses_{n}", "updated": now - 60 - n, "agent": "fixer", "tool_error_streak": 3,
                     "tool_error_by_tool": {"bash": 3}, "idle_outcome": "succeeded", "turns": 2, "cost": 0.25,
                     "tokens": {"input": 10, "output": 5}} for n in range(3)]
            (home / "sessions.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            (home / "harvest-heartbeat.json").write_text(
                json.dumps({"last_harvest": now - 30, "db_ok": True, "last_error": None, "last_plugin_tick": now - 30}), encoding="utf-8")
            harvest = snapshot_json.learning_document(root, root)["harvest"]
            self.assertEqual(set(harvest), set("alive last_harvest age_seconds last_error source db_ok today total_14d qa_only_14d "
                                               "in_graph_14d hosts due due_reasons triggers daily agents".split()))
            self.assertEqual(harvest["hosts"], {"opencode": 3, "claude": 0})
            self.assertEqual((harvest["alive"], harvest["db_ok"], harvest["source"], harvest["total_14d"], harvest["today"]),
                             (True, True, "plugin", 3, 3))
            self.assertTrue(harvest["due"])
            self.assertEqual(harvest["due_reasons"], ["tool_errors"])
            self.assertEqual(harvest["triggers"]["tool_errors"]["top_agent"], "fixer")
            self.assertEqual(len(harvest["daily"]), 14)
            self.assertEqual(harvest["daily"][-1]["sessions"], 3)
            self.assertAlmostEqual(harvest["daily"][-1]["cost"], 0.75)
            self.assertEqual(harvest["agents"]["fixer"]["sessions"], 3)
            json.dumps(snapshot_json._json_safe(harvest), allow_nan=False)

    def test_a_harvest_that_cannot_be_built_leaves_learning_intact(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            (root / "memory").mkdir()
            with patch.object(snapshot_json, "_harvest_document", side_effect=ValueError("bad")):
                doc = snapshot_json.learning_document(root, root)
            self.assertIsNone(doc["harvest"])
            self.assertEqual(doc["total"], 0)

    def snapshot(self, nodes=(), sessions=(), now=1000.0, status="running"):
        graph = TaskGraph("x", "task", "goal", status, 1, 2, nodes=list(nodes),
                          events=[Event(now - 12, "a", "dispatched")]) if nodes else None
        return Snapshot(now, sessions=list(sessions), graphs=[graph] if graph else [])

    def session(self, sid, busy, updated=988.0):
        return Session(sid, None, "explorer", "title", "model", "", busy, 900.0, updated)

    def test_loop_health_is_idle_without_work(self):
        health = snapshot_json.snapshot_document(Snapshot(1000.0), "live")["loop_health"]
        self.assertEqual(health, {"state": "idle", "active_loops": 0, "stalled_loops": 0, "quiet_nodes": 0, "max_round": 0,
                                  "last_activity": None, "age_seconds": None, "summary": "Idle · 0 active"})

    def test_loop_health_is_active_while_a_work_loop_is_working(self):
        busy = self.session("ses_a", True)
        node = Node("a", "implement", "impl-openai", "goal", status="running", attempts=3, session="ses_a")
        health = snapshot_json.snapshot_document(self.snapshot([node], [busy]), "live")["loop_health"]
        self.assertEqual((health["state"], health["active_loops"], health["stalled_loops"], health["quiet_nodes"]), ("active", 1, 0, 0))
        self.assertEqual((health["max_round"], health["last_activity"], health["age_seconds"]), (3, 988.0, 12))
        self.assertEqual(health["summary"], "1 active loop · round 3 · 12s ago")

    def test_loop_health_is_stalled_for_a_stuck_loop_or_a_quiet_node(self):
        failed = Node("a", "implement", "impl-openai", "goal", status="failed", attempts=2, session="ses_a")
        health = snapshot_json.snapshot_document(self.snapshot([failed], [self.session("ses_a", False)]), "live")["loop_health"]
        self.assertEqual((health["state"], health["stalled_loops"], health["max_round"]), ("stalled", 1, 2))
        self.assertTrue(health["summary"].startswith("Stalled · 1 stuck"))
        quiet = Node("a", "implement", "impl-openai", "goal", status="running", attempts=1, session="ses_a")
        health = snapshot_json.snapshot_document(self.snapshot([quiet], [self.session("ses_a", False, updated=400.0)]), "live")["loop_health"]
        self.assertEqual((health["state"], health["quiet_nodes"]), ("stalled", 1))  # stalled wins over the running node
        self.assertIn("1 quiet node", health["summary"])

    def test_a_running_node_whose_session_is_stuck_mid_stream_is_quiet_and_the_loop_stalled(self):
        from agentgraph import sources
        node = Node("a", "implement", "impl-openai", "goal", status="running", attempts=1, session="ses_a")
        busy = self.session("ses_a", True)
        document = snapshot_json.snapshot_document(self.snapshot([node], [busy]), "live")
        item = document["graph"]["nodes"][0]
        self.assertEqual((item["liveness"], item["idle_since"], item["stuck_streaming"]), ("live", None, False))
        setattr(busy, sources.STUCK_ATTR, 700.0)
        document = snapshot_json.snapshot_document(self.snapshot([node], [busy]), "live")
        item = document["graph"]["nodes"][0]
        self.assertEqual((item["liveness"], item["idle_since"], item["stuck_streaming"]), ("quiet", 700.0, True))
        self.assertEqual((document["graph"]["liveness"]["live"], document["graph"]["liveness"]["quiet"]), (0, 1))
        self.assertEqual((document["loop_health"]["state"], document["loop_health"]["quiet_nodes"]), ("stalled", 1))
        # Only a running node with a busy session: a finished node, or a session that went idle, keeps its old answer.
        for changed in (replace(node, status="passed"), replace(node, session="ses_b")):
            item = snapshot_json.snapshot_document(self.snapshot([changed], [busy]), "live")["graph"]["nodes"][0]
            self.assertFalse(item["stuck_streaming"])
        busy.busy, busy.idle_since = False, 800.0
        item = snapshot_json.snapshot_document(self.snapshot([node], [busy]), "live")["graph"]["nodes"][0]
        self.assertEqual((item["liveness"], item["idle_since"], item["stuck_streaming"]), ("quiet", 800.0, False))

    def test_a_finished_graph_is_idle_and_the_helper_survives_odd_input(self):
        done = Node("a", "implement", "impl-openai", "goal", status="passed", attempts=1, session="ses_a")
        health = snapshot_json.snapshot_document(self.snapshot([done], [], status="passed"), "live")["loop_health"]
        self.assertEqual((health["state"], health["stalled_loops"]), ("idle", 0))
        self.assertEqual(snapshot_json.loop_health(None, [], [], 50.0)["state"], "idle")
        stuck = [{"state": "stuck", "round": 4, "updated": 30.0}]
        health = snapshot_json.loop_health(None, stuck, [], 50.0)
        self.assertEqual((health["state"], health["stalled_loops"], health["max_round"], health["age_seconds"]), ("stalled", 1, 4, 20))


class CacheTotalsTests(unittest.TestCase):
    def database(self, root, columns=True):
        import sqlite3
        from contextlib import closing
        path = Path(root) / "opencode.db"
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE session_v2 (id TEXT, tokens_cache_read INTEGER, tokens_cache_write INTEGER)" if columns
                       else "CREATE TABLE session_v2 (id TEXT)")
            for name, read, write in (("a", 100, 10), ("b", 50, 5), ("other", 9000, 900)):
                db.execute("INSERT INTO session_v2 VALUES (?, ?, ?)" if columns else "INSERT INTO session_v2 (id) VALUES (?)",
                           (name, read, write) if columns else (name,))
            db.commit()
        return path

    def sessions(self, *ids):
        return [Session(name, None, "explorer", "t", "m", "", False, 1.0, 2.0) for name in ids]

    def test_cache_read_and_write_are_summed_over_the_listed_sessions_only(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            path = self.database(t)
            self.assertEqual(snapshot_json.cache_totals(self.sessions("a", "b", "missing"), path), {"cache_read": 150, "cache_write": 15})
            self.assertEqual(snapshot_json.cache_totals([], path), None)
            self.assertIsNone(snapshot_json.cache_totals(self.sessions("a"), Path(t) / "nope.db"))

    def test_a_database_without_the_columns_leaves_the_totals_alone(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            self.assertIsNone(snapshot_json.cache_totals(self.sessions("a"), self.database(t, columns=False)))

    def test_the_live_document_totals_carry_the_cache_figures(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            path = self.database(t)
            snap = Snapshot(1000.0, root=self.sessions("a")[0], sessions=self.sessions("b"))
            real = snapshot_json.cache_totals
            with patch.object(snapshot_json, "cache_totals", side_effect=lambda sessions, db_path=None: real(sessions, path)), \
                    patch.object(snapshot_json, "learning_document", return_value=None), \
                    patch.object(snapshot_json, "load_structure", return_value=None):
                totals = snapshot_json.live_document(snap, "live")["totals"]
            self.assertEqual((totals["cache_read"], totals["cache_write"]), (150, 15))
            plain = snapshot_json.snapshot_document(snap, "live")["totals"]
            self.assertNotIn("cache_read", plain)  # the plain document keeps its exact keys


class StuckStreamingTests(unittest.TestCase):
    """sources.stuck_since and the read that marks busy sessions stuck mid-stream (a fixture database only)."""
    NOW = 1_800_000_000.0

    def setUp(self):
        import sqlite3
        import tempfile
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.root / "opencode.db"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, model TEXT, title TEXT, directory TEXT,
              cost REAL, tokens_input INTEGER, tokens_output INTEGER, time_created INTEGER, time_updated INTEGER,
              time_busy INTEGER, time_idle INTEGER);
            CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
              time_created INTEGER, time_updated INTEGER, data TEXT);
            CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT,
              time_created INTEGER, time_updated INTEGER, data TEXT, PRIMARY KEY (message_id, ordinal));
        """)

    def ms(self, ago):
        return int((self.NOW - ago) * 1000)

    def session(self, sid, busy=True, parent=None):
        busy_at, idle_at = (self.ms(600), self.ms(900)) if busy else (self.ms(900), self.ms(600))
        self.db.execute("INSERT INTO session_v2 VALUES (?, ?, 'impl-openai', NULL, 't', '', 0, 0, 0, ?, ?, ?, ?)",
                        (sid, parent, self.ms(1000), self.ms(10), busy_at, idle_at))

    def item(self, sid, seq, ordinal, kind, status, ago, message_ago=None):
        mid = f"{sid}-m{seq}"
        self.db.execute("INSERT OR IGNORE INTO session_message VALUES (?, ?, 'assistant', ?, 0, ?, '{}')",
                        (mid, sid, seq, self.ms(ago if message_ago is None else message_ago)))
        data = {"type": kind, "name": "write", "state": {"status": status, "input": {"content": "secret"}}}
        self.db.execute("INSERT INTO session_part VALUES (?, ?, ?, ?, NULL, 0, ?, ?)",
                        (mid, sid, ordinal, kind, self.ms(ago), json.dumps(data)))
        self.db.commit()

    def since(self, sid):
        from agentgraph import sources
        return sources.stuck_since(self.db, sid, self.NOW)

    def test_a_tool_call_still_streaming_past_the_wait_is_stuck_since_its_last_change(self):
        from agentgraph import sources
        self.session("s")
        self.item("s", 0, 0, "text", None, 400)
        self.item("s", 1, 0, "tool", "completed", 350)
        self.item("s", 1, 1, "tool", "streaming", 300)
        self.assertAlmostEqual(self.since("s"), self.NOW - 300)
        self.db.execute("UPDATE session_part SET time_updated = ? WHERE ordinal = 1", (self.ms(sources.STUCK_STREAMING_SECONDS - 5),))
        self.assertIsNone(self.since("s"), "changed within the wait")

    def test_the_status_decides_the_wait_and_a_finished_or_text_item_is_never_stuck(self):
        from agentgraph import sources
        for status, ago, stuck in (("pending", 200, True), ("running", 200, False),
                                   ("running", sources.STUCK_RUNNING_SECONDS + 10, True), ("completed", 5000, False),
                                   ("error", 5000, False)):
            with self.subTest(status=status, ago=ago):
                self.db.execute("DELETE FROM session_part")
                self.db.execute("DELETE FROM session_message")
                self.item("s", 0, 0, "tool", status, ago)
                self.assertEqual(self.since("s") is not None, stuck)
        self.db.execute("DELETE FROM session_part")
        self.item("s", 0, 0, "tool", "streaming", 5000)
        self.item("s", 1, 0, "text", None, 5000)
        self.assertIsNone(self.since("s"), "the newest item is text")

    def test_a_newer_message_counts_as_a_change(self):
        self.item("s", 0, 0, "tool", "streaming", 300, message_ago=30)
        self.assertIsNone(self.since("s"))

    def test_the_read_marks_only_busy_sessions_not_waiting_on_a_busy_child(self):
        from agentgraph import sources
        for sid, busy, parent in (("stuck", True, None), ("idle", False, None), ("lead", True, None),
                                  ("child", True, "lead")):
            self.session(sid, busy, parent)
            self.item(sid, 0, 0, "tool", "streaming" if sid != "lead" else "running", 5000)
        sessions = {item.id: item for item in sources._read_sessions(self.path, now=self.NOW)}
        marked = {sid for sid, item in sessions.items() if hasattr(item, sources.STUCK_ATTR)}
        self.assertEqual(marked, {"stuck", "child"})
        self.assertAlmostEqual(getattr(sessions["stuck"], sources.STUCK_ATTR), self.NOW - 5000)
        self.assertTrue(sessions["stuck"].busy, "the session's own busy flag is left as the database says")
        node = Node("a", "implement", "impl-openai", "goal", status="running", attempts=1, session="stuck")
        graph = TaskGraph("x", "task", "goal", "running", 1, 2, nodes=[node])
        document = snapshot_json.snapshot_document(Snapshot(self.NOW, graphs=[graph], known=sessions), "live")
        item = document["graph"]["nodes"][0]
        self.assertEqual((item["liveness"], item["stuck_streaming"]), ("quiet", True))
        self.assertAlmostEqual(item["idle_since"], self.NOW - 5000)
        self.assertEqual(document["loop_health"]["state"], "stalled")

    def test_a_database_without_session_part_is_read_as_before(self):
        from agentgraph import sources
        self.db.execute("DROP TABLE session_part")
        self.session("s")
        self.db.commit()
        sessions = sources._read_sessions(self.path, now=self.NOW)
        self.assertEqual([(item.id, item.busy, hasattr(item, sources.STUCK_ATTR)) for item in sessions], [("s", True, False)])


_AGED = itertools.count()


def aged(path, seconds=100):
    # Each call gets its own time: on Windows the clock moves in steps of about 15 ms, so two calls right after one
    # another would give a same-size rewrite the very time of the file it replaced (a stamp the cache cannot tell apart).
    stamp = time.time_ns() - seconds * 1_000_000_000 + next(_AGED) * 1000
    os.utime(path, ns=(stamp, stamp))


class ReadsThroughTheCache(unittest.TestCase):
    """The skills, the structure folder (agent files and flows) read through the server's cache give what a plain read
    gives, with the cache cold, warm and after every kind of change."""

    FLOW = "path: orchestrator -> impl-openai\nname: build-it\ncommand: on\n\nBuild it, then report.\n"

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.skills = self.root / "skills"
        self.structure = self.root / "structure"
        source = Path(__file__).resolve().parent.parent / "structure"
        # Not the source's `flows/`: it is git-ignored and, in a checkout, holds the user's own saved flows, which the test must not read.
        shutil.copytree(source, self.structure, ignore=lambda folder, names: ["flows"] if Path(folder) == source else [])
        (self.structure / "flows").mkdir(exist_ok=True)
        for name in ("alpha", "beta", "gamma"):
            self.skill(name, f"Does {name} work.")
        (self.structure / "flows" / "build-it.md").write_text(self.FLOW, encoding="utf-8")
        for path in [*self.skills.rglob("*.md"), *self.structure.rglob("*.md")]:
            aged(path)
        self.cache = StampCache()
        self.opened = []
        real_open = Path.open  # `read_bytes` and `read_text` go through it

        def counting_open(path, *args, **kwargs):
            self.opened.append(path.name if path.name != "SKILL.md" else path.parent.name + "/SKILL.md")
            return real_open(path, *args, **kwargs)

        self.enterContext(patch.object(Path, "open", counting_open))

    def skill(self, name, description, *, old=True):
        folder = self.skills / name
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: {description}\n---\n\nBody.\n", encoding="utf-8")
        if old:
            aged(folder / "SKILL.md")

    def read_all(self, cache):
        with use_cache(cache):
            return (snapshot_json.skills_document(skills_dir=self.skills), snapshot_json.load_structure(self.structure))

    def assertSameAsPlain(self):
        warm = self.read_all(self.cache)
        self.assertEqual(warm, self.read_all(None))
        self.assertEqual(warm, self.read_all(StampCache()))  # cold
        disabled = StampCache()
        disabled.enabled = False
        self.assertEqual(warm, self.read_all(disabled))
        return warm

    def test_a_second_read_opens_none_of_the_files(self):
        skills, shape = self.assertSameAsPlain()
        self.assertEqual([entry["name"] for entry in skills], ["alpha", "beta", "gamma"])
        self.assertEqual([flow["id"] for flow in shape["flows"]], ["build-it"])
        self.opened.clear()
        self.read_all(self.cache)
        self.assertEqual(self.opened, [])
        self.opened.clear()
        self.read_all(None)
        self.assertGreater(len(self.opened), 10)  # what the same read costs without the cache

    def test_a_changed_file_is_read_again_and_only_that_file(self):
        self.read_all(self.cache)
        self.skill("beta", "Now does something else.")
        self.opened.clear()
        skills, _ = self.read_all(self.cache)
        self.assertEqual(self.opened, ["beta/SKILL.md"])
        self.assertEqual([entry["description"] for entry in skills], ["Does alpha work.", "Now does something else.", "Does gamma work."])
        self.opened.clear()
        self.read_all(self.cache)
        self.assertEqual(self.opened, [])
        self.assertSameAsPlain()

    def test_an_agent_file_and_a_flow_change_is_seen(self):
        self.read_all(self.cache)
        agent = next(self.structure.glob("*/impl-openai.md"))
        agent.write_text(agent.read_text(encoding="utf-8") + "\nAnd it now also dances.\n", encoding="utf-8")
        aged(agent, 50)
        flow = self.structure / "flows" / "build-it.md"
        flow.write_text(self.FLOW.replace("Build it", "Make it"), encoding="utf-8")
        aged(flow, 50)
        self.opened.clear()
        _, shape = self.read_all(self.cache)
        self.assertEqual(sorted(self.opened), ["build-it.md", "impl-openai.md"])
        self.assertIn("dances", shape["about"]["impl-openai"])
        self.assertEqual(shape["flows"][0]["text"], "Make it, then report.")
        self.assertSameAsPlain()

    def test_added_removed_and_renamed_files_show_on_the_next_read(self):
        self.read_all(self.cache)
        self.skill("delta", "A new one.")
        self.assertEqual([entry["name"] for entry in self.read_all(self.cache)[0]], ["alpha", "beta", "delta", "gamma"])
        (self.skills / "alpha").rename(self.skills / "omega")
        self.assertEqual([entry["name"] for entry in self.read_all(self.cache)[0]], ["beta", "delta", "gamma", "omega"])
        shutil.rmtree(self.skills / "beta")
        (self.structure / "flows" / "build-it.md").rename(self.structure / "flows" / "make-it.md")
        skills, shape = self.read_all(self.cache)
        self.assertEqual([entry["name"] for entry in skills], ["delta", "gamma", "omega"])
        self.assertEqual([flow["id"] for flow in shape["flows"]], ["make-it"])
        self.assertSameAsPlain()

    def test_same_size_rewrites_are_always_seen(self):
        self.read_all(self.cache)
        for letter in "bcdefg":  # right after one another, with the same size and no pause
            self.skill("alpha", f"Does {letter} work.", old=False)
            self.assertEqual(self.read_all(self.cache)[0][0]["description"], f"Does {letter} work.")



class LedgerHomeThroughTheCache(unittest.TestCase):
    def test_the_preset_file_is_read_again_only_when_it_changes(self):
        root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root, True)
        for name in ("memory", "memory-p", "memory-q"):
            (root / name).mkdir()
        preset = root / "oh-my-opencode-slim.json"
        preset.write_text(json.dumps({"preset": "p"}), encoding="utf-8")
        aged(preset)
        cache, opened = StampCache(), []
        real_read_text = Path.read_text

        def counting(path, *args, **kwargs):
            opened.append(path.name)
            return real_read_text(path, *args, **kwargs)

        with use_cache(cache), patch.object(Path, "read_text", counting):
            homes = [snapshot_json.ledger_home(root, config_path=preset) for _ in range(3)]
            self.assertEqual(homes, [root / "memory-p"] * 3)
            self.assertEqual(opened, [preset.name])
            preset.write_text(json.dumps({"preset": "q"}), encoding="utf-8")
            aged(preset)
            self.assertEqual(snapshot_json.ledger_home(root, config_path=preset), root / "memory-q")
            self.assertEqual(snapshot_json.ledger_home(root, config_path=preset), root / "memory-q")
            self.assertEqual(opened, [preset.name, preset.name])
            preset.unlink()  # gone: the plain `memory` folder, as without a cache
            self.assertEqual(snapshot_json.ledger_home(root, config_path=preset), root / "memory")
        self.assertEqual(snapshot_json.ledger_home(root, config_path=preset), root / "memory")


class ClockFieldsTests(unittest.TestCase):
    """The fields that follow the build clock alone, as data (`CLOCK_FIELDS`), and the three functions over them."""

    def document(self, now, **more):
        document = {"version": 1, "generated": now, "loop_health": {"state": "stalled", "age_seconds": int(now) - 90,
                                                                      "summary": f"Stalled · {int(now) - 90}s quiet"},
                    "learning": {"total": 1, "harvest": {"alive": True, "age_seconds": 30, "last_harvest": 70.0}}, **more}
        return document

    def test_the_list_is_paths_into_the_document(self):
        self.assertEqual(set(snapshot_json.CLOCK_FIELDS), {("generated",), ("loop_health", "age_seconds"),
                                                           ("loop_health", "summary"), ("learning", "harvest", "age_seconds")})

    def test_the_documents_own_clock_fields_are_where_the_list_says(self):
        document = snapshot_json.snapshot_document(demo_snapshot(1000), "demo")
        self.assertEqual(snapshot_json.clock_of(document)["generated"], 1000)
        self.assertEqual(set(snapshot_json.clock_of(document)["loop_health"]), {"age_seconds", "summary"})
        with tempfile.TemporaryDirectory() as root:
            memory = Path(root) / "memory"
            memory.mkdir()
            (memory / "harvest-heartbeat.json").write_text(json.dumps({"last_harvest": 1.0, "db_ok": True}), encoding="utf-8")
            learning = snapshot_json.learning_document(Path(root), Path(root), None)
        self.assertIsNotNone(learning)
        self.assertIsInstance(learning["harvest"]["age_seconds"], int)
        self.assertEqual(snapshot_json.clock_of({"learning": learning}), {"learning": {"harvest": {"age_seconds": learning["harvest"]["age_seconds"]}}})

    def test_without_clock_keeps_every_field_in_place_and_leaves_the_input_alone(self):
        original = self.document(1000.5)
        before = json.dumps(original)
        masked = snapshot_json.without_clock(original)
        self.assertEqual(json.dumps(original), before)
        self.assertEqual(masked["generated"], None)
        self.assertEqual(masked["loop_health"], {"state": "stalled", "age_seconds": None, "summary": None})
        self.assertEqual(masked["learning"]["harvest"]["age_seconds"], None)
        self.assertEqual(masked["learning"]["harvest"]["last_harvest"], 70.0)  # the timestamp is data, not clock
        self.assertEqual(list(masked), list(original))
        self.assertEqual(snapshot_json.without_clock(self.document(2000.25)), masked)  # only the clock differs
        self.assertNotEqual(snapshot_json.without_clock(self.document(1000.5, extra=1)), masked)

    def test_a_missing_field_stays_missing_and_a_null_stays_a_null(self):
        bare = {"version": 1}
        self.assertEqual(snapshot_json.without_clock(bare), bare)
        self.assertEqual(snapshot_json.clock_of(bare), {})
        nulls = {"generated": 1.0, "loop_health": None, "learning": {"harvest": None}}
        self.assertEqual(snapshot_json.without_clock(nulls), {"generated": None, "loop_health": None, "learning": {"harvest": None}})
        self.assertEqual(snapshot_json.clock_of(nulls), {"generated": 1.0})
        self.assertNotEqual(snapshot_json.without_clock({"loop_health": {"age_seconds": None, "summary": None}}),
                            snapshot_json.without_clock({"loop_health": {"summary": None}}))  # presence is part of the tag

    def test_clock_of_gives_the_nesting_of_the_document_and_apply_puts_it_back(self):
        one, two = self.document(1000.5), self.document(1007.75)
        clock = snapshot_json.clock_of(two)
        self.assertEqual(clock, {"generated": 1007.75, "loop_health": {"age_seconds": 917, "summary": "Stalled · 917s quiet"},
                                 "learning": {"harvest": {"age_seconds": 30}}})
        applied = snapshot_json.apply_clock(json.loads(json.dumps(one)), clock)
        self.assertEqual(json.dumps(applied), json.dumps(two))  # the same bytes, the same order
        self.assertEqual(json.dumps(snapshot_json.apply_clock(json.loads(json.dumps(one)), {})), json.dumps(one))

    def test_a_clock_header_value_is_small_and_ascii(self):
        from agentgraph import server
        document = self.document(1000.5)
        document["loop_health"]["summary"] = "Stalled · é\n quiet"
        header = server._clock_header(document)
        header.encode("ascii")
        self.assertNotIn("\n", header)
        self.assertEqual(json.loads(header)["loop_health"]["summary"], "Stalled · é\n quiet")
        self.assertLess(len(server._clock_header(self.document(1.0))), 200)


class CostSignalsInTheDocumentTests(unittest.TestCase):
    """The cost signals (`spend.signals`) send absolute times only: none is a clock field, and an unchanged tree built a
    few seconds later has the same validator. Temp store and temp settings only."""

    def test_the_cost_signals_do_not_move_the_tag(self):
        from agentgraph import server, spend
        with tempfile.TemporaryDirectory() as folder:
            db = Path(folder) / "opencode.db"
            db.write_bytes(b"")
            result = {"overall": "same", "worse": [], "checks": [{"id": "a", "label": "per turn", "verdict": "same", "line": "per turn: same"}]}
            with patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": str(Path(folder) / "config")}), \
                    patch.object(spend, "_run_check", lambda db_path, now: result):
                def build(now):
                    snapshot = demo_snapshot(1000)
                    document = snapshot_json.snapshot_document(snapshot, "demo")
                    document["generated"] = now
                    return spend.signals(document, root=snapshot.root, db_path=db, now=now)
                build(5000.0)
                deadline = time.time() + 5
                while spend._checks.get(str(db), {}).get("running") and time.time() < deadline:
                    time.sleep(0.01)
                first, second = build(5000.0), build(5004.0)
            spend._checks.pop(str(db), None)
        for key in ("cache", "rollover", "store_found", "cost_check"):
            self.assertIn(key, first)
            self.assertNotIn((key,), snapshot_json.CLOCK_FIELDS)
        self.assertEqual(first["rollover"], {"threshold": 150_000, "source": "default", "covered": False})
        self.assertIs(first["store_found"], True)
        self.assertEqual(server._document_tag(first), server._document_tag(second))

    def test_no_store_says_so(self):
        from agentgraph import spend
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": folder}):
            document = spend.signals({}, root=None, db_path=Path(folder) / "missing.db", now=1.0)
        self.assertIs(document["store_found"], False)
        self.assertIsNone(document["cache"])
        self.assertNotIn("cost_check", document)


class FlowFileLineEndingsTests(unittest.TestCase):
    """A flow file saved on Windows (CRLF), or by an old Mac editor (CR), reads as the same flow."""

    LF = b"path: a -> b\nname: Ship\ncommand: on\n\nFirst line.\nSecond line.\n"

    def test_crlf_and_cr_read_as_lf(self):
        want = snapshot_json.flow_fields(self.LF)
        self.assertEqual(want, {"path": ["a", "b"], "text": "First line.\nSecond line.", "name": "Ship", "command": True})
        for ending in (b"\r\n", b"\r"):
            with self.subTest(ending=ending):
                self.assertEqual(snapshot_json.flow_fields(self.LF.replace(b"\n", ending)), want)

    def test_a_mixed_file_and_a_file_without_a_final_newline(self):
        data = b"path: a -> b\r\nname: Ship\n\r\nText\rmore"
        self.assertEqual(snapshot_json.flow_fields(data)["text"], "Text\nmore")
        self.assertEqual(snapshot_json.read_flow(b"path: a -> b\r\n\r\nText\r\n"), (["a", "b"], "Text"))

    def test_a_crlf_flow_file_loads_with_its_text(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            (root / "flows").mkdir()
            (root / "flows" / "ship.md").write_bytes(self.LF.replace(b"\n", b"\r\n"))
            shape = {"seats": {}, "group_of": {"a": "g", "b": "g"}, "warnings": [], "about": {}, "titles": {}}
            snapshot_json.load_flows(root, shape)
            self.assertEqual([(flow["id"], flow["path"], flow["text"]) for flow in shape["flows"]],
                             [("ship", ["a", "b"], "First line.\nSecond line.")])
