"""`graph.loop_pairs`: the paired lanes of a task graph, read from the graph and from the loop controller's own run folders.

Every case builds a throwaway project with a `.opencode/graph/<task>.json` graph and `.opencode/loops/<run>/` folders in the formats
`agentgraph node run` writes (definition.json with `run`, `path` and `node`; run.json with `status`, `cursor` and `attempts`). A live
controller is a real lock on the run folder's `lock` file, taken the way the controller takes it."""
import json
import os
import tempfile
import time
import unittest
from pathlib import Path

from agentgraph import coordination, graphedit, implloops, loop_pairs, looprun, noderun, snapshot_json, sources
from agentgraph.contract import Session, Snapshot
from tests import test_noderun
from tests.shellskip import TRUE

TASK = "pairs"
SECRET_GOAL = "goal text that must never reach the pair"
SECRET_SESSION_TITLE = "session title that must never reach the pair"
KEYS = {"id", "worker", "verifier", "worker_agent", "verifier_agent", "mode", "phase", "round", "last_verdict", "automatic", "run_status"}


def node(node_id, agent, *, type="implement", status="pending", **more):
    return {"id": node_id, "type": type, "agent": agent, "goal": SECRET_GOAL, "status": status, **more}


def gate(node_id, agent, worker, *, status="pending", **more):
    return node(node_id, agent, type="verify", status=status, depends_on=[worker], feedback_to=[worker], **more)


def work(n, outcome="returned"):
    return {"step": "work", "kind": "agent", "role": "work", "agent": "impl-a", "session": "ses_hidden", "outcome": outcome}


def check(outcome):
    return {"step": "check", "kind": "check", "role": "check", "agent": None, "session": None, "outcome": outcome}


def judge(outcome, agent="verify-a"):
    return {"step": f"judge:{agent}", "kind": "agent", "role": "judge", "agent": agent, "session": "ses_judge", "outcome": outcome}


class Base(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())) / "project"
        (self.root / ".opencode" / "graph").mkdir(parents=True)
        self.path = self.root / ".opencode" / "graph" / f"{TASK}.json"
        self.counter = 0

    def run_id(self):
        self.counter += 1
        return f"20261211-1000{self.counter:02d}-{self.counter:04x}"

    def run_folder(self, run, node_id, *, status, cursor=None, attempts=(), worker="impl-a", judge_agent="verify-a", before=0,
                   retry=False, task=TASK, graph=None, held=False, definition_run=None):
        folder = self.root / ".opencode" / "loops" / run
        folder.mkdir(parents=True)
        definition = {"version": 1, "run": definition_run or run, "created": 1.0, "flow": f"node-{task}-{node_id}",
                      "path": [worker, judge_agent, worker] if judge_agent else [worker, worker], "goal": SECRET_GOAL,
                      "node": {"task": task, "node": node_id, "graph": str(graph or self.path), "before": before, "retry": retry, "scope": []}}
        (folder / "definition.json").write_text(json.dumps(definition), encoding="utf-8")
        state = {"version": 1, "run": run, "flow": definition["flow"], "status": status, "reason": None, "goal": SECRET_GOAL,
                 "created": time.time(), "heartbeat": time.time(), "sessions": ["ses_hidden"], "cursor": cursor,
                 "attempts": [{"n": n, "steps": list(steps)} for n, steps in enumerate(attempts, 1)]}
        (folder / "run.json").write_text(json.dumps(state), encoding="utf-8")
        if held:  # the controller's own lock on the run
            stream = open(folder / "lock", "a+b")
            self.addCleanup(stream.close)
            self.assertTrue(looprun._flock(stream))
        return folder

    def graph(self, nodes, status="running", events=()):
        raw = {"task": TASK, "goal": SECRET_GOAL, "status": status, "revision": 1, "created": 1, "updated": 2, "nodes": nodes, "objectives": [],
               "events": [{"time": 10.0 + index, "node": n, "event": e, "note": note} for index, (n, e, note) in enumerate(events)]}
        self.path.write_text(json.dumps(raw), encoding="utf-8")
        return sources.graph_from_raw(json.loads(self.path.read_text(encoding="utf-8")), self.path)

    def pairs(self, nodes, known=None):
        graph = self.graph(nodes)
        doc = snapshot_json._graph_document(graph, set(), set(), known if known is not None else {})
        for pair in doc["loop_pairs"]:
            self.assertEqual(set(pair), KEYS)
            self.assertIn(pair["phase"], loop_pairs.PHASES)
            self.assertGreaterEqual(pair["round"], 1)
        return {pair["id"]: pair for pair in doc["loop_pairs"]}, doc

    def controller(self, *, status="running", cursor=None, attempts=(), held=True, node_status="running", **more):
        run = self.run_id()
        self.run_folder(run, "w1", status=status, cursor=cursor, attempts=attempts, held=held, **more)
        found, doc = self.pairs([node("w1", "impl-a", status=node_status, loop_run=run, verify="verify-a", attempts=1)])
        return found.get("w1"), doc


class ControllerPairTests(Base):
    def test_working_first_attempt(self):
        pair, doc = self.controller(cursor={"attempt": 1, "step": "work", "phase": "started", "next": None}, attempts=[[work(1, None)]])
        self.assertEqual(pair, {"id": "w1", "worker": "w1", "verifier": None, "worker_agent": "impl-a", "verifier_agent": "verify-a",
                                "mode": "controller", "phase": "working", "round": 1, "last_verdict": None, "automatic": False,
                                "run_status": "running"})
        self.assertEqual(doc["nodes"][0]["liveness"], "live")

    def test_checking_and_verifying_follow_the_cursor(self):
        pair, _ = self.controller(cursor={"attempt": 1, "step": "check", "phase": "started"}, attempts=[[work(1), check(None)]])
        self.assertEqual((pair["phase"], pair["round"]), ("checking", 1))

    def test_verifying(self):
        pair, _ = self.controller(cursor={"attempt": 1, "step": "judge:verify-a", "phase": "started"}, attempts=[[work(1), check("pass")]])
        self.assertEqual((pair["phase"], pair["round"], pair["last_verdict"]), ("verifying", 1, None))

    def test_a_step_done_with_the_next_one_named_is_the_next_one(self):
        pair, _ = self.controller(cursor={"attempt": 1, "step": "check", "phase": "done", "next": "judge:verify-a"},
                                  attempts=[[work(1), check("pass")]])
        self.assertEqual(pair["phase"], "verifying")

    def test_repairing_after_the_judge_refused_is_round_two_and_automatic(self):
        attempts = [[work(1), check("pass"), judge("fail")], [work(2, None)]]
        pair, doc = self.controller(cursor={"attempt": 2, "step": "work", "phase": "started"}, attempts=attempts)
        self.assertEqual((pair["phase"], pair["round"], pair["last_verdict"], pair["automatic"]), ("repairing", 2, "refuted", True))
        health = snapshot_json.loop_health(doc, [], [], 0.0)
        self.assertEqual((health["state"], health["active_loops"], health["stalled_loops"], health["max_round"]), ("active", 1, 0, 2))

    def test_judge_done_with_work_next_is_already_the_repair(self):
        attempts = [[work(1), check("pass"), judge("fail")]]
        pair, _ = self.controller(cursor={"attempt": 1, "step": "judge:verify-a", "phase": "done", "next": "work"}, attempts=attempts)
        self.assertEqual((pair["phase"], pair["round"], pair["last_verdict"]), ("repairing", 2, "refuted"))

    def test_a_check_failure_sends_the_work_back_with_a_refuted_verdict(self):
        attempts = [[work(1), check("fail")], [work(2, None)]]
        pair, _ = self.controller(cursor={"attempt": 2, "step": "work", "phase": "started"}, attempts=attempts)
        self.assertEqual((pair["phase"], pair["round"], pair["last_verdict"]), ("repairing", 2, "refuted"))

    def test_a_retry_of_a_node_that_ran_before_counts_the_earlier_rounds_and_is_a_repair(self):
        pair, _ = self.controller(cursor={"attempt": 1, "step": "work", "phase": "started"}, attempts=[[work(1, None)]], before=2, retry=True)
        self.assertEqual((pair["phase"], pair["round"], pair["automatic"]), ("repairing", 3, True))

    def test_a_run_without_its_controller_is_stalled_never_active(self):
        attempts = [[work(1), check("pass"), judge("fail")], [work(2, None)]]
        pair, doc = self.controller(cursor={"attempt": 2, "step": "work", "phase": "started"}, attempts=attempts, held=False)
        self.assertEqual((pair["phase"], pair["round"], pair["automatic"], pair["run_status"]), ("stalled", 2, False, "interrupted"))
        self.assertEqual(doc["nodes"][0]["liveness"], "orphan")
        health = snapshot_json.loop_health(doc, [], [], 0.0)
        self.assertEqual((health["state"], health["active_loops"], health["stalled_loops"], health["quiet_nodes"]), ("stalled", 0, 1, 0))

    def test_paused_and_waiting_runs_are_paused(self):
        for status in ("paused", "waiting"):
            with self.subTest(status=status):
                self.setUp()
                pair, _ = self.controller(status=status, cursor={"attempt": 1, "step": "judge:verify-a", "phase": "done"},
                                          attempts=[[work(1), check("pass"), judge("pass")]], held=False)
                self.assertEqual((pair["phase"], pair["automatic"], pair["run_status"]), ("paused", False, status))

    def test_queued_run(self):
        pair, _ = self.controller(status="queued", attempts=[], held=True)
        self.assertEqual((pair["phase"], pair["round"]), ("queued", 1))

    def test_a_run_over_before_the_node_is_brought_up_to_date(self):
        pair, _ = self.controller(status="passed", attempts=[[work(1), check("pass"), judge("pass")]], held=False)
        self.assertEqual((pair["phase"], pair["round"], pair["last_verdict"], pair["automatic"]), ("returned", 1, "confirmed", False))
        failed, _ = (self.setUp(), self.controller(status="limit", attempts=[[work(1), judge("fail")], [work(2), judge("fail")]], held=False))[1]
        self.assertEqual((failed["phase"], failed["round"], failed["last_verdict"]), ("failed", 2, "refuted"))

    def test_a_passed_node_keeps_its_rounds_and_verdict(self):
        pair, _ = self.controller(status="passed", attempts=[[work(1), judge("fail")], [work(2), judge("pass")]], held=False,
                                  node_status="passed")
        self.assertEqual((pair["phase"], pair["round"], pair["last_verdict"]), ("passed", 2, "confirmed"))

    def test_a_check_only_loop_is_no_pair(self):
        pair, _ = self.controller(cursor={"attempt": 1, "step": "work", "phase": "started"}, attempts=[[work(1, None)]], judge_agent=None)
        self.assertIsNone(pair)

    def test_a_definition_of_another_task_node_run_or_graph_binds_nothing(self):
        other = self.root.parent / "elsewhere.json"
        other.write_text("{}", encoding="utf-8")
        for more in ({"task": "other"}, {"graph": other}, {"definition_run": "20261211-235959-ffff"}):
            with self.subTest(more=sorted(more)):
                self.setUp()
                pair, doc = self.controller(cursor={"attempt": 1, "step": "work", "phase": "started"}, attempts=[[work(1, None)]], **more)
                self.assertIsNone(pair)
        run = self.run_id()  # a definition written for another node of this graph
        self.run_folder(run, "w2", status="running", attempts=[[work(1, None)]], held=True)
        found, _ = self.pairs([node("w1", "impl-a", status="running", loop_run=run)])
        self.assertEqual(found, {})

    def test_a_missing_record_or_a_linked_folder_is_no_controller_pair(self):
        found, doc = self.pairs([node("w1", "impl-a", status="running", loop_run="20261211-100000-dead")])
        self.assertEqual(found, {})
        real = self.run_folder(self.run_id(), "w1", status="running", attempts=[[work(1, None)]], held=True)
        link = self.root / ".opencode" / "loops" / "20261211-100099-beef"
        os.symlink(real, link)
        found, doc = self.pairs([node("w1", "impl-a", status="running", loop_run=link.name)])
        self.assertEqual(found, {})
        self.assertEqual(doc["nodes"][0]["liveness"], "orphan")

    def test_an_unsafe_run_id_reads_nothing(self):
        found, _ = self.pairs([node("w1", "impl-a", status="running", loop_run="../../../etc")])
        self.assertEqual(found, {})

    def test_an_old_run_of_a_node_that_is_now_pending_again_is_not_live(self):
        run = self.run_id()
        self.run_folder(run, "w1", status="running", cursor={"attempt": 1, "step": "work", "phase": "started"}, attempts=[[work(1, None)]],
                        held=True)
        found, _ = self.pairs([node("w1", "impl-a", status="pending", loop_run=run, attempts=1)])
        self.assertNotIn(found["w1"]["phase"], loop_pairs.ACTIVE)
        self.assertFalse(found["w1"]["automatic"])


class OrchestratedPairTests(Base):
    def test_the_screenshot_case_a_refuted_gate_with_its_worker_running_again_is_repairing_round_two(self):
        nodes = [node("cost", "impl-openai", status="running", session="ses_w", attempts=2),
                 gate("vcost", "verifier", "cost", status="failed", verdict="refuted", attempts=1)]
        known = {"ses_w": Session("ses_w", None, "impl-openai", SECRET_SESSION_TITLE, "m", "", True, 1.0, time.time())}
        found, doc = self.pairs(nodes, known)
        self.assertEqual(found["cost"], {"id": "cost", "worker": "cost", "verifier": "vcost", "worker_agent": "impl-openai",
                                         "verifier_agent": "verifier", "mode": "orchestrated", "phase": "repairing", "round": 2,
                                         "last_verdict": "refuted", "automatic": False, "run_status": None})
        health = snapshot_json.loop_health(doc, [], [], time.time())
        self.assertEqual((health["state"], health["active_loops"], health["stalled_loops"], health["max_round"]), ("active", 1, 0, 2))

    def test_a_worker_whose_session_went_quiet_is_stalled(self):
        nodes = [node("cost", "impl-openai", status="running", session="ses_w", attempts=2),
                 gate("vcost", "verifier", "cost", status="failed", verdict="refuted", attempts=1)]
        known = {"ses_w": Session("ses_w", None, "impl-openai", "t", "m", "", False, 1.0, 2.0)}
        found, doc = self.pairs(nodes, known)
        self.assertEqual(found["cost"]["phase"], "stalled")
        health = snapshot_json.loop_health(doc, [], [], time.time())
        self.assertEqual((health["state"], health["active_loops"], health["stalled_loops"], health["quiet_nodes"]), ("stalled", 0, 1, 0))

    def test_the_phases_from_the_node_statuses(self):
        cases = [("pending", "pending", "", 0, "queued", 1, None),
                 ("passed", "pending", "", 0, "returned", 1, None),
                 ("passed", "running", "", 1, "verifying", 1, None),
                 ("passed", "passed", "confirmed", 1, "passed", 1, "confirmed"),
                 ("pending", "failed", "refuted", 1, "queued", 2, "refuted"),
                 ("passed", "failed", "refuted", 2, "failed", 2, "refuted"),
                 ("passed", "blocked", "unverifiable", 1, "blocked", 1, None)]
        busy = {"ses_g": Session("ses_g", None, "verifier", "t", "m", "", True, 1.0, time.time())}
        for worker, gate_status, verdict, attempts, phase, number, last in cases:
            with self.subTest(worker=worker, gate=gate_status):
                found, _ = self.pairs([node("w", "impl-a", status=worker, attempts=1),
                                       gate("g", "verifier", "w", status=gate_status, verdict=verdict, attempts=attempts, session="ses_g")], busy)
                self.assertEqual((found["w"]["phase"], found["w"]["round"], found["w"]["last_verdict"]), (phase, number, last))

    def test_a_check_gate_running_is_checking(self):
        nodes = [node("w", "impl-a", status="passed"), {**gate("g", "verifier", "w", status="running", attempts=1, session="ses_g"), "type": "check"}]
        busy = {"ses_g": Session("ses_g", None, "verifier", "t", "m", "", True, 1.0, time.time())}
        self.assertEqual(self.pairs(nodes, busy)[0]["w"]["phase"], "checking")
        self.assertEqual(self.pairs(nodes, {})[0]["w"]["phase"], "stalled")  # a running gate with no session the database knows

    def test_three_lanes_with_the_same_roles_are_three_pairs(self):
        nodes = []
        for n in (1, 2, 3):
            nodes += [node(f"w{n}", "impl-openai", status="running" if n != 3 else "passed", session=f"ses_{n}", attempts=n),
                      gate(f"g{n}", "verifier", f"w{n}", status="failed" if n == 1 else ("running" if n == 3 else "pending"),
                           verdict="refuted" if n == 1 else "", attempts=1 if n != 2 else 0, session="ses_g3" if n == 3 else None)]
        known = {sid: Session(sid, None, "impl-openai", "same title", "m", "", True, 1.0, time.time()) for sid in ("ses_1", "ses_2", "ses_3", "ses_g3")}
        found, _ = self.pairs(nodes, known)
        self.assertEqual({k: (v["verifier"], v["phase"]) for k, v in found.items()},
                         {"w1": ("g1", "repairing"), "w2": ("g2", "working"), "w3": ("g3", "verifying")})

    def test_a_reviewer_of_several_nodes_is_nobodys_companion(self):
        nodes = [node("a", "impl-a"), node("b", "impl-b"),
                 node("r", "verifier", type="verify", depends_on=["a", "b"], feedback_to=["a", "b"])]
        self.assertEqual(self.pairs(nodes)[0], {})

    def test_a_gate_must_depend_on_its_worker_and_be_another_agent(self):
        self.assertEqual(self.pairs([node("a", "impl-a"), node("g", "verifier", type="verify", feedback_to=["a"])])[0], {})
        self.assertEqual(self.pairs([node("a", "impl-a"), gate("g", "impl-a", "a")])[0], {})
        self.assertEqual(self.pairs([node("a", "orchestrator", type="plan"), gate("g", "verifier", "a")])[0], {})

    def test_two_gates_are_settled_by_the_pinned_verifier_or_not_at_all(self):
        both = [gate("g1", "verifier", "a"), gate("g2", "reviewer", "a")]
        found, _ = self.pairs([node("a", "impl-a", verify="reviewer"), *both])
        self.assertEqual(found["a"]["verifier"], "g2")
        self.assertEqual(self.pairs([node("a", "impl-a"), *both])[0], {})



class ControllerAndGateTests(Base):
    """A bound controller run and an explicit gate on the same worker: the gate is the pair's verifier only when it is the run's own
    judge (same agent). Otherwise the pair shows who really took part, and the gate keeps its own state and verdict."""

    REFUSED = [[work(1), check("pass"), judge("fail", "reviewer")], [work(2, None)]]

    def lane(self, *, judge_agent, gate_agent="verifier", gate_fields=None, status="running", attempts=None, held=True, node_status="running",
             cursor=None, known=None):
        run = self.run_id()
        steps = attempts if attempts is not None else (
            [[work(1), check("pass"), judge("fail", judge_agent)], [work(2, None)]] if judge_agent else [[work(1), check("fail")], [work(2, None)]])
        self.run_folder(run, "w1", status=status, cursor=cursor or {"attempt": 2, "step": "work", "phase": "started"}, attempts=steps,
                        held=held, judge_agent=judge_agent)
        found, doc = self.pairs([node("w1", "impl-a", status=node_status, loop_run=run, attempts=2),
                                 gate("g1", gate_agent, "w1", **(gate_fields or {}))], known)
        return found.get("w1"), doc

    def test_control_the_runs_judge_is_the_gates_agent(self):
        pair, _ = self.lane(judge_agent="verifier")
        self.assertEqual(pair, {"id": "w1", "worker": "w1", "verifier": "g1", "worker_agent": "impl-a", "verifier_agent": "verifier",
                                "mode": "controller", "phase": "repairing", "round": 2, "last_verdict": "refuted", "automatic": True,
                                "run_status": "running"})

    def test_a_check_only_run_with_a_gate_that_took_no_part_is_no_pair_while_it_runs(self):
        pair, doc = self.lane(judge_agent=None)  # (A) the check refused; the gate never ran
        self.assertIsNone(pair)
        self.assertEqual(doc["loop_pairs"], [])
        gate_doc = next(item for item in doc["nodes"] if item["id"] == "g1")
        self.assertEqual((gate_doc["status"], gate_doc["verdict"]), ("pending", ""))
        ended, _ = self.lane(judge_agent=None, status="passed", attempts=[[work(1), check("pass")]], held=False)  # over, node not updated yet
        self.assertIsNone(ended)

    def test_a_run_judged_by_another_agent_shows_that_judge_not_the_gate(self):
        pair, doc = self.lane(judge_agent="reviewer")  # (B)
        self.assertEqual(pair, {"id": "w1", "worker": "w1", "verifier": None, "worker_agent": "impl-a", "verifier_agent": "reviewer",
                                "mode": "controller", "phase": "repairing", "round": 2, "last_verdict": "refuted", "automatic": True,
                                "run_status": "running"})
        health = snapshot_json.loop_health(doc, [], [], time.time())
        self.assertEqual((health["active_loops"], health["stalled_loops"], health["max_round"]), (1, 0, 2))

    def test_the_gates_own_old_verdict_is_not_the_runs(self):
        pair, doc = self.lane(judge_agent="reviewer", attempts=[[work(1, None)]], cursor={"attempt": 1, "step": "work", "phase": "started"},
                              gate_fields={"status": "failed", "verdict": "refuted", "attempts": 1})
        self.assertEqual((pair["verifier"], pair["verifier_agent"], pair["phase"], pair["last_verdict"]), (None, "reviewer", "working", None))
        gate_doc = next(item for item in doc["nodes"] if item["id"] == "g1")
        self.assertEqual((gate_doc["status"], gate_doc["verdict"]), ("failed", "refuted"))

    def test_after_the_run_a_gate_that_has_not_run_is_still_not_credited(self):
        attempts = [[work(1), check("pass"), judge("fail", "reviewer")], [work(2), check("pass"), judge("pass", "reviewer")]]
        pair, _ = self.lane(judge_agent="reviewer", status="passed", attempts=attempts, held=False, node_status="passed")
        self.assertEqual((pair["mode"], pair["verifier"], pair["verifier_agent"], pair["phase"], pair["round"], pair["last_verdict"]),
                         ("controller", None, "reviewer", "passed", 2, "confirmed"))

    def test_once_the_gate_really_runs_it_is_an_ordinary_orchestrated_pair(self):
        busy = {"ses_g": Session("ses_g", None, "verifier", "t", "m", "", True, 1.0, time.time())}
        for judge_agent, attempts in ((None, [[work(1), check("pass")]]), ("reviewer", [[work(1), check("pass"), judge("pass", "reviewer")]])):
            with self.subTest(judge=judge_agent):
                self.setUp()
                pair, _ = self.lane(judge_agent=judge_agent, status="passed", attempts=attempts, held=False, node_status="passed",
                                    gate_fields={"status": "running", "attempts": 1, "session": "ses_g"}, known=busy)
                self.assertEqual(pair, {"id": "w1", "worker": "w1", "verifier": "g1", "worker_agent": "impl-a", "verifier_agent": "verifier",
                                        "mode": "orchestrated", "phase": "verifying", "round": 1, "last_verdict": None, "automatic": False,
                                        "run_status": None})

    def test_after_a_check_only_run_the_gate_still_to_run_is_the_orchestrated_next_step(self):
        pair, _ = self.lane(judge_agent=None, status="passed", attempts=[[work(1), check("pass")]], held=False, node_status="passed")
        self.assertEqual((pair["mode"], pair["verifier"], pair["phase"], pair["automatic"], pair["run_status"]),
                         ("orchestrated", "g1", "returned", False, None))


class SupersededRunTests(Base):
    """A run that the graph's event log shows was superseded (the worker was started again or reopened after the run's own claim) is
    not the pair's current run: neither its phase, verdict, judge nor its controller's heartbeat is evidence any more."""

    def test_a_live_controller_whose_node_was_reworked_by_hand_is_not_the_lane(self):
        for with_gate in (False, True):
            with self.subTest(gate=with_gate):
                self.setUp()
                run = self.run_id()
                self.run_folder(run, "w1", status="running", cursor={"attempt": 2, "step": "work", "phase": "started"}, held=True,
                                attempts=[[work(1), check("pass"), judge("fail")], [work(2, None)]])
                nodes = [node("w1", "impl-a", status="running", loop_run=run, verify="verify-a", attempts=3, session="ses_hand")]
                if with_gate:
                    nodes.append(gate("g1", "verify-a", "w1"))
                claim = [("w1", "dispatched", f"loop run {run} pair {'0' * 64}")]
                graph = self.graph(nodes, events=claim + [("w1", "invalidated", "reopened"), ("w1", "retried", "by hand")])
                runs = loop_pairs.read_runs(graph)
                self.assertTrue(runs["w1"].superseded)
                self.assertEqual(loop_pairs.controlled(graph, runs), set())
                doc = snapshot_json._graph_document(graph, set(), set(), {})
                self.assertEqual(next(item for item in doc["nodes"] if item["id"] == "w1")["liveness"], "orphan")  # no heartbeat credit
                expected = [{"id": "w1", "worker": "w1", "verifier": "g1", "worker_agent": "impl-a", "verifier_agent": "verify-a",
                             "mode": "orchestrated", "phase": "stalled", "round": 1, "last_verdict": None, "automatic": False,
                             "run_status": None}] if with_gate else []
                self.assertEqual(doc["loop_pairs"], expected)
                fresh = self.graph(nodes, events=[("w1", "invalidated", "reopened")] + claim)  # the run's own claim came last
                self.assertFalse(loop_pairs.read_runs(fresh)["w1"].superseded)

    def test_without_a_claim_the_runs_start_time_decides_and_a_cut_log_proves_nothing(self):
        run = self.run_id()
        folder = self.run_folder(run, "w1", status="passed", attempts=[[work(1), check("pass"), judge("pass")]])
        created = json.loads((folder / "run.json").read_text())["created"]
        nodes = [node("w1", "impl-a", status="passed", loop_run=run, verify="verify-a", attempts=1)]
        legacy = self.graph(nodes, events=[("w1", "dispatched", "an older note")])
        legacy.events[0] = legacy.events[0].__class__(created + 1, "w1", "dispatched", "an older note")
        self.assertFalse(loop_pairs.read_runs(legacy)["w1"].superseded)
        legacy.events.append(legacy.events[0].__class__(created + 2, "w1", "invalidated", "reopened"))
        self.assertTrue(loop_pairs.read_runs(legacy)["w1"].superseded)
        self.assertFalse(loop_pairs.read_runs(self.graph(nodes))["w1"].superseded)  # no log at all (a hand-built graph): trusted
        cut = self.graph(nodes, events=[("w1", "dispatched", f"loop run {run}")])
        cut.truncated.append("events: kept 2000 of 2001")
        self.assertTrue(loop_pairs.read_runs(cut)["w1"].superseded)


class ReworkAfterAcceptanceTests(test_noderun.Base):
    """The real controller (scripted turns only), the protected acceptance (`node accept-pair`), then a manual rework and a manual
    re-check through `graph edit`, each read back through the snapshot. The old run stays named by the node's `loop_run`."""

    OK = {"cost": 0.1, "text": "Reviewed the boundary.\nVERDICT: PASS"}
    NO = {"cost": 0.1, "text": "Missing the empty case.\nVERDICT: FAIL"}
    EDIT = {"cost": 0.2, "text": "Worker claim only"}

    def setUp(self):
        super().setUp()
        data = test_noderun.graph(check=TRUE, budget={"cost": 3, "attempts": 5})
        data["nodes"][2]["depends_on"] = ["v1"]
        data["nodes"].append({"id": "v1", "type": "gate", "agent": "verifier", "goal": "Audit first lane", "done_when": "Probe the empty case",
                              "status": "pending", "scope": [], "depends_on": ["n1"], "feedback_to": ["n1"]})
        self.write(data)
        (self.project / "src").mkdir()

    def edit(self, node_id, **change):
        graphedit.edit(test_noderun.TASK, node_id, change, dirs=[self.directory])

    def controller_run(self, turns, node_id="n1"):
        run, _ = noderun.run(test_noderun.TASK, node_id, directory=self.directory, wait=True, executor=looprun.ScriptedExecutor(turns))
        return looprun.run_dir(self.project, run)

    def accept(self, folder, node_id="n1"):
        noderun.accept_pair(test_noderun.TASK, node_id, folder.name, "Inspected the receipts", directory=self.directory)

    def pairs(self):
        raw = self.read()
        busy = {n["session"]: Session(n["session"], None, n["agent"], "t", "m", "", True, 1.0, time.time())
                for n in raw["nodes"] if n.get("status") == "running" and n.get("session")}
        doc = snapshot_json._graph_document(sources.graph_from_raw(raw, self.path), set(), set(), busy)
        return {pair["id"]: tuple(pair[key] for key in ("mode", "verifier", "phase", "round", "last_verdict", "run_status", "automatic"))
                for pair in doc["loop_pairs"]}

    def pair(self):
        (pair,) = self.pairs().values()
        return pair

    def stale(self):
        return coordination.history_issues(self.read()).get("v1") == "stale-verification"

    def test_a_manual_rework_after_an_accepted_pair_is_not_the_old_runs_pass(self):
        folder = self.controller_run([self.EDIT, self.NO, self.EDIT, self.OK])
        seen = [("returned", self.pair())]
        self.accept(folder)
        seen.append(("accepted", self.pair(), self.stale()))
        self.edit("n1", status="running", session="ses_manual", attempts="+1", invalidate=True)
        self.assertEqual(self.node()["loop_run"], folder.name)  # the old run is still named
        seen.append(("reopened", self.pair()))
        self.edit("n1", status="passed", evidence="accepted r2")
        seen.append(("manual pass", self.pair(), self.stale()))
        self.edit("v1", status="running", session="ses_fresh", attempts="+1", invalidate=True)
        self.edit("v1", status="returned", verdict="confirmed", evidence="checked r2")
        self.edit("v1", status="passed", evidence="accepted r2")
        seen.append(("re-verified", self.pair(), self.stale()))
        self.assertEqual(seen, [
            ("returned", ("controller", "v1", "returned", 2, "confirmed", "passed", False)),
            ("accepted", ("controller", "v1", "passed", 2, "confirmed", "passed", False), False),
            ("reopened", ("orchestrated", "v1", "working", 3, None, None, False)),
            ("manual pass", ("orchestrated", "v1", "returned", 3, None, None, False), True),  # graph ready calls v1 stale too
            ("re-verified", ("orchestrated", "v1", "passed", 3, "confirmed", None, False), False)])

    def test_after_the_re_check_a_new_controller_run_is_shown_as_the_controllers(self):
        data = self.read()
        data["nodes"][2].update(check=TRUE, scope=["src/b.py"], budget={"cost": 1, "attempts": 3})
        data["nodes"].append(dict(data["nodes"][-1], id="v2", goal="Audit B", depends_on=["n2"], feedback_to=["n2"]))
        self.write(data)
        self.accept(self.controller_run([self.EDIT, self.OK]))
        self.edit("n1", status="running", session="ses_manual", attempts="+1", invalidate=True)
        self.edit("n1", status="passed", evidence="accepted r2")
        self.assertEqual(self.pairs()["n1"], ("orchestrated", "v1", "returned", 2, None, None, False))
        with self.assertRaises(noderun.NodeRefused):  # the controller agrees: n1's check is stale
            self.controller_run([self.EDIT, self.OK], "n2")
        self.edit("v1", status="running", session="ses_fresh", attempts="+1", invalidate=True)
        self.edit("v1", status="returned", verdict="confirmed", evidence="checked r2")
        self.edit("v1", status="passed", evidence="accepted r2")
        second = self.controller_run([self.EDIT, self.NO, self.EDIT, self.OK], "n2")
        self.assertEqual(self.pairs(), {"n1": ("orchestrated", "v1", "passed", 2, "confirmed", None, False),
                                        "n2": ("controller", "v2", "returned", 2, "confirmed", "passed", False)})
        self.accept(second, "n2")
        self.assertEqual(self.pairs()["n2"], ("controller", "v2", "passed", 2, "confirmed", "passed", False))
        self.assertEqual(coordination.history_issues(self.read()), {})


class ReopenedGateTests(test_noderun.Base):
    """A gate reopened (`graph edit --invalidate`) after a confirmed pass, through the real writer: its verdict is dropped and it is
    `pending` with attempts, which is not a refusal. Only a refusal the log records (an `attempt` event with nothing after) is one."""

    def setUp(self):
        super().setUp()
        data = test_noderun.graph(check=TRUE)
        data["nodes"][2]["depends_on"] = ["v1"]
        data["nodes"].append({"id": "v1", "type": "gate", "agent": "verifier", "goal": "Audit", "done_when": "Probe", "status": "pending",
                              "scope": [], "depends_on": ["n1"], "feedback_to": ["n1"]})
        self.write(data)

    def edit(self, node_id, **change):
        graphedit.edit(test_noderun.TASK, node_id, change, dirs=[self.directory])

    def shown(self):
        raw = self.read()
        busy = {n["session"]: Session(n["session"], None, n["agent"], "t", "m", "", True, 1.0, time.time())
                for n in raw["nodes"] if n.get("status") == "running" and n.get("session")}
        doc = snapshot_json._graph_document(sources.graph_from_raw(raw, self.path), set(), set(), busy)
        (pair,) = doc["loop_pairs"]
        return pair["phase"], pair["round"], pair["last_verdict"], pair["mode"]

    def work(self, *, refuse_first):
        self.edit("n1", status="running", session="ses_w", attempts="+1")
        self.edit("n1", status="passed", evidence="done")
        self.edit("v1", status="running", session="ses_v", attempts="+1")
        if refuse_first:
            self.edit("v1", status="failed", verdict="refuted", evidence="missing the empty case")
            self.edit("n1", status="running", attempts="+1", invalidate=True)
            self.edit("n1", status="passed", evidence="repaired")
            self.edit("v1", status="running", attempts="+1", invalidate=True)
        self.edit("v1", status="returned", verdict="confirmed", evidence="checked")
        self.edit("v1", status="passed", evidence="accepted")

    def test_a_gate_reopened_after_a_confirmed_pass_shows_no_invented_refusal(self):
        for refuse_first, cycles in ((False, 1), (True, 2)):
            with self.subTest(refused_before=refuse_first):
                self.setUp()
                self.work(refuse_first=refuse_first)
                before = self.shown()
                self.assertEqual(before[:3], ("passed", cycles, "confirmed"))
                self.edit("v1", invalidate=True, note="reopened")
                self.assertEqual(self.node("v1")["status"], "pending")
                self.assertEqual(self.shown(), ("returned", cycles, None, "orchestrated"))  # no verdict; no cycle ran
                self.edit("v1", status="running", session="ses_v2", attempts="+1")
                self.assertEqual(self.shown()[:2], ("verifying", cycles + 1))

    def test_a_refusal_the_log_records_is_still_one_after_the_gate_is_reset(self):
        self.edit("n1", status="running", session="ses_w", attempts="+1")
        self.edit("n1", status="passed", evidence="done")
        self.edit("v1", status="running", session="ses_v", attempts="+1")
        self.edit("v1", status="failed", verdict="refuted", evidence="no")
        self.assertEqual(self.shown(), ("failed", 1, "refuted", "orchestrated"))
        self.edit("v1", status="pending", verdict="", invalidate=True)
        self.assertEqual(self.shown()[2], "refuted")


class RepairSequenceTests(Base):
    """One orchestrated repair, T0 to T5, with the graph's own event log (what `agentgraph graph edit` appends): the round never goes
    back and a finished repair is `returned` (awaiting the gate again), never `failed`."""

    def graph_at(self, worker, gate_node, events):
        raw = {"task": TASK, "goal": SECRET_GOAL, "status": "running", "revision": 1, "created": 1, "updated": 2, "objectives": [],
               "nodes": [worker, gate_node], "events": [{"time": float(t), "node": n, "event": e, "note": ""} for t, n, e in events]}
        self.path.write_text(json.dumps(raw), encoding="utf-8")
        return sources.graph_from_raw(json.loads(self.path.read_text(encoding="utf-8")), self.path)

    def pair(self, graph, known=None):
        doc = snapshot_json._graph_document(graph, set(), set(), known or {})
        (pair,) = doc["loop_pairs"]
        return pair["phase"], pair["round"], pair["last_verdict"], pair["automatic"]

    def test_t0_to_t5_with_events(self):
        now = time.time()
        busy = {sid: Session(sid, None, "impl-a", "t", "m", "", True, 1.0, now) for sid in ("ses_w", "ses_g")}
        # the worker took three internal tries before it first passed: its attempts are no sign of a repair
        log = [(10, "w", "dispatched"), (11, "w", "attempt"), (12, "w", "attempt"), (13, "w", "returned"), (14, "w", "evaluated"),
               (15, "g", "dispatched"), (16, "g", "attempt")]
        w = node("w", "impl-a", status="passed", attempts=3, session="ses_w", started=10, finished=14)
        g = gate("g", "verifier", "w", status="failed", verdict="refuted", attempts=1, session="ses_g", started=15)
        seen = [("T0", self.pair(self.graph_at(w, g, log), busy))]
        log.append((17, "w", "retried"))
        seen.append(("T1", self.pair(self.graph_at({**w, "status": "running", "attempts": 4, "finished": None}, g, log), busy)))
        log.append((18, "w", "returned"))
        seen.append(("T2", self.pair(self.graph_at({**w, "status": "returned", "attempts": 4, "finished": None}, g, log), busy)))
        log.append((19, "w", "evaluated"))
        repaired = {**w, "attempts": 4, "finished": 19}
        seen.append(("T3", self.pair(self.graph_at(repaired, g, log), busy)))
        log.append((20, "g", "changed"))
        reset = {**g, "status": "pending", "verdict": ""}  # an invalidated reset drops the verdict too
        seen.append(("T3'", self.pair(self.graph_at(repaired, reset, log), busy)))
        log.append((21, "g", "dispatched"))
        seen.append(("T4", self.pair(self.graph_at(repaired, {**reset, "status": "running", "attempts": 2}, log), busy)))
        log.append((22, "g", "evaluated"))
        seen.append(("T5", self.pair(self.graph_at(repaired, {**reset, "status": "passed", "verdict": "confirmed", "attempts": 2}, log), busy)))
        self.assertEqual(seen, [("T0", ("failed", 1, "refuted", False)), ("T1", ("repairing", 2, "refuted", False)),
                                ("T2", ("returned", 2, "refuted", False)), ("T3", ("returned", 2, "refuted", False)),
                                ("T3'", ("returned", 2, "refuted", False)), ("T4", ("verifying", 2, None, False)),
                                ("T5", ("passed", 2, "confirmed", False))])

    def test_a_gate_that_did_not_bump_its_attempts_when_it_reran_still_counts_its_runs(self):
        log = [(10, "w", "dispatched"), (14, "w", "evaluated"), (15, "g", "dispatched"), (16, "g", "attempt"), (17, "w", "retried"),
               (19, "w", "evaluated"), (21, "g", "retried")]
        graph = self.graph_at(node("w", "impl-a", status="passed", attempts=2),
                              gate("g", "verifier", "w", status="running", attempts=1, session="ses_g"), log)
        busy = {"ses_g": Session("ses_g", None, "verifier", "t", "m", "", True, 1.0, time.time())}
        self.assertEqual(self.pair(graph, busy)[:2], ("verifying", 2))

    def test_a_second_refusal_after_a_repair_is_a_fresh_refusal(self):
        log = [(10, "w", "dispatched"), (14, "w", "evaluated"), (15, "g", "dispatched"), (16, "g", "attempt"), (17, "w", "retried"),
               (19, "w", "evaluated"), (21, "g", "retried"), (22, "g", "attempt")]
        graph = self.graph_at(node("w", "impl-a", status="passed", attempts=2, started=10, finished=19),
                              gate("g", "verifier", "w", status="failed", verdict="refuted", attempts=2, started=15), log)
        self.assertEqual(self.pair(graph), ("failed", 2, "refuted", False))

    def test_without_events_the_first_cycle_uses_the_finish_time_and_later_cycles_do_not_guess(self):
        w = node("w", "impl-a", status="passed", attempts=5, started=10, finished=14)
        g = gate("g", "verifier", "w", status="failed", verdict="refuted", attempts=1, started=15)
        self.assertEqual(self.pair(self.graph_at(w, g, [])), ("failed", 1, "refuted", False))  # many tries, one refusal: fresh
        self.assertEqual(self.pair(self.graph_at({**w, "finished": 19}, g, [])), ("returned", 2, "refuted", False))  # passed again since
        later = {**g, "attempts": 2}  # the gate's `started` is its first dispatch only: a later cycle cannot be timed
        self.assertEqual(self.pair(self.graph_at({**w, "finished": 30}, later, [])), ("failed", 2, "refuted", False))
        self.assertEqual(self.pair(self.graph_at({**w, "status": "returned", "finished": None}, later, [])), ("returned", 3, "refuted", False))

    def test_a_cut_event_log_is_not_evidence(self):
        w = node("w", "impl-a", status="passed", attempts=2)
        g = gate("g", "verifier", "w", status="failed", verdict="refuted", attempts=1)
        graph = self.graph_at(w, g, [(15, "g", "dispatched"), (17, "w", "retried")])
        graph.truncated.append("events: kept 2000 of 2001")
        self.assertEqual(self.pair(graph)[0], "failed")
        self.assertEqual(self.pair(self.graph_at(w, g, [(15, "g", "dispatched"), (17, "w", "retried")]))[:2], ("returned", 2))


class ReloadAndBoundsTests(Base):
    def nodes(self):
        run = self.run_id()
        self.run_folder(run, "w1", status="running", cursor={"attempt": 2, "step": "work", "phase": "started"},
                        attempts=[[work(1), check("pass"), judge("fail")], [work(2, None)]], held=True)
        return [node("w1", "impl-a", status="running", loop_run=run, attempts=2),
                node("w2", "impl-a", status="running", session="ses_2", attempts=2),
                gate("g2", "verifier", "w2", status="failed", verdict="refuted", attempts=1)]

    def test_reading_twice_gives_the_same_pairs(self):
        nodes = self.nodes()
        known = {"ses_2": Session("ses_2", None, "impl-a", "t", "m", "", True, 1.0, time.time())}
        first, _ = self.pairs(nodes, known)
        second, _ = self.pairs(nodes, known)
        self.assertEqual(first, second)
        graph = self.graph(nodes)
        self.assertEqual(loop_pairs.build(graph, {}, loop_pairs.read_runs(graph)), loop_pairs.build(graph, {}, loop_pairs.read_runs(graph)))

    def test_no_goal_session_or_path_text_is_kept(self):
        found, doc = self.pairs(self.nodes())
        text = json.dumps(found)
        for secret in (SECRET_GOAL, "ses_hidden", "ses_judge", "ses_2", str(self.root), "/"):
            self.assertNotIn(secret, text)

    def test_runs_are_read_once_and_bounded(self):
        graph = self.graph(self.nodes())
        calls = []
        real = loop_pairs._load
        loop_pairs._load = lambda path: calls.append(path.name) or real(path)
        try:
            snapshot_json._graph_document(graph, set(), set(), {})
        finally:
            loop_pairs._load = real
        self.assertEqual(sorted(calls), ["definition.json", "run.json"])
        many = [node(f"n{i}", "impl-a", status="passed", loop_run=f"20261211-1100{i % 60:02d}-{i:04x}") for i in range(loop_pairs.MAX_RUNS + 20)]
        calls.clear()
        loop_pairs._load = lambda path: calls.append(path.name) or real(path)
        try:
            loop_pairs.read_runs(self.graph(many))
        finally:
            loop_pairs._load = real
        self.assertLessEqual(len(calls), 2 * loop_pairs.MAX_RUNS)

    def test_an_oversized_record_is_not_read(self):
        run = self.run_id()
        folder = self.run_folder(run, "w1", status="running", attempts=[[work(1, None)]], held=True)
        with open(folder / "run.json", "ab") as stream:
            stream.write(b" " * (loop_pairs.RUN_BYTES + 1))
        found, _ = self.pairs([node("w1", "impl-a", status="running", loop_run=run)])
        self.assertEqual(found, {})

    def test_a_graph_outside_a_project_reads_no_runs(self):
        graph = sources.graph_from_raw({"task": TASK, "nodes": [node("w1", "impl-a", status="running", loop_run="20261211-100001-0001")]},
                                       Path("loose.json"))
        self.assertEqual(loop_pairs.read_runs(graph), {})


class LoopHealthTests(Base):
    """loop_health counts a pair once, as the pair, and everything else as before."""

    def test_three_same_role_pairs_and_an_unrelated_legacy_node(self):
        now = time.time()
        nodes = []
        for n in (1, 2, 3):
            nodes += [node(f"w{n}", "impl-openai", status="running" if n != 3 else "passed", session=f"ses_{n}", attempts=n + 1),
                      gate(f"g{n}", "verifier", f"w{n}", status="failed" if n == 1 else ("running" if n == 3 else "pending"),
                           verdict="refuted" if n == 1 else "", attempts=0 if n == 2 else 1, session=f"ses_g{n}" if n == 3 else None)]
        nodes.append(node("solo", "impl-openai", status="running", session="ses_solo", attempts=1))  # a legacy lane: no gate, no run
        busy = {sid: Session(sid, None, "impl-openai", "same title", "m", "", True, 1.0, now)
                for sid in ("ses_1", "ses_2", "ses_3", "ses_g3", "ses_solo")}
        found, doc = self.pairs(nodes, busy)
        self.assertEqual({k: v["phase"] for k, v in found.items()}, {"w1": "repairing", "w2": "working", "w3": "verifying"})
        # the per-agent work loop of impl-openai holds all four workers; without the pairs it would be one loop for everyone
        impl = [{"id": f"ses_{n}", "state": "working", "round": 1, "pair": f"w{n}"} for n in (1, 2, 3)]
        impl.append({"id": "ses_other", "state": "working", "round": 1})  # an implementer session no graph node names
        health = snapshot_json.loop_health(doc, impl, [], now)
        self.assertEqual((health["state"], health["active_loops"], health["stalled_loops"], health["quiet_nodes"], health["max_round"]),
                         ("active", 3 + 1 + 1, 0, 0, 2))  # rounds are verifier cycles: w1 is in its second; worker attempts do not count
        # the legacy lane stalls on its own; the pairs stay active
        nodes[-1]["stalled"] = True
        _, doc = self.pairs(nodes, busy)
        health = snapshot_json.loop_health(doc, impl, [], now)
        self.assertEqual((health["active_loops"], health["stalled_loops"]), (5, 1))

    def test_a_graph_without_pairs_is_counted_as_before(self):
        nodes = [node("solo", "impl-openai", status="running", session="ses_solo", attempts=1)]
        busy = {"ses_solo": Session("ses_solo", None, "impl-openai", "t", "m", "", True, 1.0, time.time())}
        _, doc = self.pairs(nodes, busy)
        self.assertEqual(doc["loop_pairs"], [])
        health = snapshot_json.loop_health(doc, [], [], time.time())
        self.assertEqual((health["state"], health["active_loops"]), ("active", 1))


class EndToEndTests(Base):
    """snapshot_document: the implementer session loops of a pair's sessions are marked with the pair and paired as the graph says."""

    def test_duplicate_titles_pair_by_the_graph_and_count_once(self):
        now = time.time()
        nodes = []
        for n in (1, 2):
            nodes += [node(f"w{n}", "impl-openai", status="running", session=f"ses_i{n}", attempts=2),
                      gate(f"g{n}", "verifier", f"w{n}", status="failed", verdict="refuted", attempts=1, session=f"ses_v{n}")]
        graph = self.graph(nodes)
        root = Session("ses_root", None, "orchestrator", "root", "m", "", True, 1.0, now)
        sessions = [root,
                    Session("ses_i1", "ses_root", "impl-openai", "Same task", "m", "", True, 10.0, now),
                    Session("ses_i2", "ses_root", "impl-openai", "Same task", "m", "", True, 20.0, now),
                    Session("ses_v2", "ses_root", "verifier", "verify: Same task", "m", "", False, 30.0, now - 5),
                    Session("ses_v1", "ses_root", "verifier", "verify: Same task", "m", "", False, 40.0, now - 5)]
        snap = Snapshot(now, root=root, sessions=sessions, graphs=[graph], known={s.id: s for s in sessions})
        doc = snapshot_json.snapshot_document(snap, "live")
        loops = {item["id"]: item for item in doc["implementer_loops"]}
        self.assertEqual({k: (v.get("pair"), (v.get("verifier") or {}).get("id")) for k, v in loops.items()},
                         {"ses_i1": ("w1", "ses_v1"), "ses_i2": ("w2", "ses_v2")})
        self.assertEqual({p["id"]: p["phase"] for p in doc["graph"]["loop_pairs"]}, {"w1": "repairing", "w2": "repairing"})
        health = doc["loop_health"]
        self.assertEqual((health["active_loops"], health["stalled_loops"], health["max_round"]), (2, 0, 2))
        self.assertEqual(snapshot_json.snapshot_document(snap, "live")["graph"]["loop_pairs"], doc["graph"]["loop_pairs"])


class ImplementerTitleTests(unittest.TestCase):
    """implloops.build never pairs a verifier by title with one of several implementers of the same title."""

    @staticmethod
    def sess(sid, agent, title, created):
        return Session(sid, "ses_root", agent, title, "m", "", False, created, 9_000.0, 0.1, 1, 2)

    def loops(self, sessions, links=None):
        return {item["id"]: (item.get("verifier") or {}).get("id") for item in implloops.build(sessions, 10_000.0, None, links=links)}

    def test_two_free_implementers_of_one_title_leave_the_verifier_unpaired(self):
        sessions = [self.sess("a", "impl-x", "Same", 1), self.sess("b", "impl-x", "Same", 2), self.sess("v", "verifier", "verify: Same", 3)]
        self.assertEqual(self.loops(sessions), {"a": None, "b": None})

    def test_the_graph_link_decides(self):
        sessions = [self.sess("a", "impl-x", "Same", 1), self.sess("b", "impl-x", "Same", 2), self.sess("v", "verifier", "verify: Same", 3)]
        self.assertEqual(self.loops(sessions, {"v": "a"}), {"a": "v", "b": None})

    def test_one_after_another_each_verifier_takes_the_free_one(self):
        sessions = [self.sess("a", "impl-x", "Same", 1), self.sess("v1", "verifier", "verify: Same", 2),
                    self.sess("b", "impl-x", "Same", 3), self.sess("v2", "verifier", "verify: Same", 4)]
        self.assertEqual(self.loops(sessions), {"a": "v1", "b": "v2"})

    def test_a_second_check_of_the_same_implementer_is_its_newer_verifier(self):
        sessions = [self.sess("a", "impl-x", "Only", 1), self.sess("v1", "verifier", "verify: Only", 2), self.sess("v2", "verifier", "verify: Only", 3)]
        self.assertEqual(self.loops(sessions), {"a": "v2"})


if __name__ == "__main__":
    unittest.main()
