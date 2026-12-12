"""Exercise the public ledger commands with scratch graphs, prices and node-run receipts."""
import hashlib
import json

from agentgraph import graphedit, looprun, noderun
from tests.test_ledger import LedgerFixture, node
from tests.test_pair_run import EDIT, NO, OK, lane


def gate(**changes):
    return node("review", **{"type": "gate", "agent": "verifier", "verdict": "confirmed",
                             "depends_on": ["n1"], "feedback_to": ["n1"], **changes})


class Strategy(LedgerFixture):
    def save(self, *args):
        code, out, err = self.record("--no-harvest", *args)
        self.assertEqual(code, 0, (out, err))

    def groups(self, *args):
        signal = self.report("--no-cost", "--no-harvest", *args)["strategies"]
        self.assertEqual(signal["runs"], sum(row["runs"] for row in signal["groups"]))
        self.assertIn("descriptive", signal["limitations"])
        return {(row["task_type"], row["strategy"]): row for row in signal["groups"]}

    def test_topology_including_transitive_edges_not_pattern_role_or_free_text(self):
        self.write_graph("one", goal="parallel paired run", nodes=[node(pattern="parallel", verify="verifier")])
        self.write_graph("two", nodes=[node(), node("n2", pattern="chain")])
        self.write_graph("three", nodes=[node(), gate(), node("n2", depends_on=["review"])])
        self.write_graph("four", nodes=[node(), node("n2"), gate(depends_on=["n1", "n2"], feedback_to=["n1", "n2"])])
        self.save()
        groups = self.groups()
        self.assertEqual(set(groups), {("single_work", "worker"), ("separate_work", "worker"),
                                       ("dependent_work", "graph_pair"), ("separate_work", "review")})
        self.assertEqual(groups["single_work", "worker"]["declared_pairs"], 1)
        self.assertEqual(groups["separate_work", "review"]["graph_pairs"], 0)
        self.assertEqual(groups["dependent_work", "graph_pair"]["graph_pairs"], 1)
        self.assertEqual(groups["separate_work", "worker"]["accepted_first_round"], 1)
        self.assertNotIn("parallel", json.dumps(list(groups.values())))
        self.assertFalse((self.home / "improvements.jsonl").exists())

    def test_returned_or_planned_is_not_acceptance_or_pair_execution(self):
        self.write_graph("pending", status="running", nodes=[node(status="returned", verify="verifier"),
                         gate(status="pending", verdict="", attempts=0)])
        self.save("--task", "pending", "--abandoned")
        self.write_graph("declared", status="blocked", nodes=[node(status="pending", attempts=0),
                         gate(status="pending", verdict="", attempts=0)])
        self.save("--task", "declared", "--abandoned")
        groups = self.groups()
        row = groups["single_work", "worker"]
        self.assertEqual((row["runs"], row["passed"], row["abandoned"], row["returned_runs"]), (1, 0, 1, 1))
        self.assertEqual(row["abandoned_without_rejection"], 1)
        self.assertEqual((row["declared_pairs"], row["graph_pairs"], row["controller_pairs"]), (1, 0, 0))
        self.assertIsNone(row["verifier_rounds"])
        self.assertEqual(row["verifier_rounds_incomplete_runs"], 1)
        self.assertEqual(groups["single_work", "unknown"]["worker_rounds_unknown_runs"], 1)

    def test_abandoned_objectives_rejections_stalls_and_verifier_mistakes_stay_in_the_group(self):
        self.write_graph("ok", nodes=[node(), gate()])
        self.write_graph("later", nodes=[node(attempts=3), gate(attempts=2, incident={"failure_mode": "verifier_false_pass"})],
                         events=[{"node": "n1", "time": 1, "event": "retried"}] * 5)
        self.save()
        self.write_graph("partial", status="blocked", nodes=[
            node(attempts=2, stalled=True), gate(status="failed", verdict="refuted", incident={"failure_mode": "verifier_false_fail"})],
            objectives=[{"id": "o1", "text": "First", "nodes": ["n1"]},
                        {"id": "o2", "text": "Second", "nodes": ["review"]}])
        self.save("--task", "partial", "--abandoned")
        row, = self.groups().values()
        self.assertEqual((row["runs"], row["passed"], row["abandoned"], row["rejected_runs"]), (3, 2, 1, 1))
        self.assertEqual((row["accepted_first_round"], row["accepted_after_rework"], row["extra_worker_rounds"]), (1, 1, 3))
        self.assertEqual((row["no_progress_runs"], row["overturned_runs"], row["false_fail_runs"]), (1, 1, 1))
        self.assertEqual((row["abandoned_objectives_delivered"], row["abandoned_objectives_total"]), (1, 2))
        self.assertEqual(row["abandoned_with_delivery"], 1)
        self.assertEqual(row["verifier_rounds"], 4)
        self.assertEqual(row["mean_wall_seconds"], 1)
        self.assertNotIn("unnecessary", row)
        code, out, _ = self.cli("signals", "--no-cost", "--no-harvest")
        self.assertEqual(code, 0)
        for word in ("single_work", "graph_pair", "2/3", "abandoned", "extra worker", "verification", "unknown"):
            self.assertIn(word, out)

    def test_unique_session_subtotals_real_zero_negative_and_unknown_do_not_price_whole_tasks(self):
        self.make_db(("root", None, 100), ("w", "root", 2), ("v", "root", 0), ("bad", "root", -4), ("null", "root", None))
        self.write_graph("some", session="root", nodes=[node(session="w"), node("n2", session="w"), gate(session="v"),
                         node("n3", session="bad"), node("n4", session="null")])
        self.save()
        row, = self.groups().values()
        self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (2, 0))
        self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (1, 0))
        self.assertIsNone(row["cost"])
        self.assertEqual(row["cost_incomplete_runs"], 1)
        self.write_graph("some", updated=3, session="root", nodes=[node(session="w"), gate(session="w")])
        self.save()
        row, = self.groups().values()
        self.assertEqual(row["mean_known_node_cost"], 2)
        self.assertIsNone(row["mean_known_verifier_cost"])
        self.assertEqual(row["verifier_cost_incomplete_runs"], 1)
        self.assertEqual(row["graph_pairs"], 0)

    def controller(self, *, mirror=True, mutate=None):
        run = "20260101-120000-ab12"
        worker = node(loop_run=run, verify="verifier", check="test", started=1.5,
                      attempts=3, spent=6, unpriced=1, session="w")
        path = self.write_graph("controlled", nodes=[worker, gate(attempts=9)] if mirror else [worker])
        pin = {"task": "controlled", "node": "n1", "graph": str(path.resolve()), "before": 1,
               "check_sha256": hashlib.sha256(b"test").hexdigest(), "spent_before": 2, "unpriced_before": 0}
        if mirror:
            pin["pair_gate"] = "review"
        definition = {"run": run, "created": 1.5, "node": pin, "path": ["fixer", "verifier", "fixer"]}
        work = {"kind": "agent", "role": "work", "agent": "fixer", "session": "w", "cost": 1, "outcome": "returned"}
        judge = {"kind": "agent", "role": "judge", "agent": "verifier", "session": "judge-private",
                 "cost": 1, "outcome": "fail", "findings": "private/report"}
        state = {"run": run, "created": 1.5, "status": "passed", "totals": {"cost": 4, "cost_unknown_steps": 1},
                 "attempts": [{"n": 1, "steps": [work, dict(judge, cost=0, outcome="agent_error"), judge]},
                              {"n": 2, "steps": [work, dict(judge, outcome="pass", cost_incomplete=True)]}]}
        if mutate:
            mutate(definition, state)
        folder = self.project / ".opencode" / "loops" / run
        folder.mkdir(parents=True, exist_ok=True)
        for name, data in (("definition", definition), ("run", state)):
            (folder / f"{name}.json").write_text(json.dumps(data), encoding="utf-8")
        return folder

    def test_bound_controller_counts_judge_cycles_not_provider_retries_or_gate_mirrors(self):
        self.make_db(("w", None, 2))
        folder = self.controller()
        self.save()
        saved, = self.records("runs.jsonl")
        self.assertEqual(saved["worker_cost"], 2)  # legacy metric has not changed meaning
        (folder / "run.json").unlink()  # signals needs no project files
        row = self.groups()["single_work", "controller_pair"]
        self.assertEqual((row["graph_pairs"], row["controller_pairs"], row["declared_pairs"]), (0, 1, 1))
        self.assertEqual((row["verifier_rounds"], row["judge_turns"], row["judge_refusals"]), (2, 3, 1))
        self.assertEqual(row["verifier_rounds_incomplete_runs"], 1)  # no judge breakdown before this run
        self.assertEqual((row["accepted_after_rework"], row["extra_worker_rounds"]), (1, 2))
        self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (6, 2))
        self.assertEqual((row["unpriced_turns"], row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (1, 1, 1))
        for private in ("judge-private", "private/report", "controlled", "fixer", "ab12", str(self.project)):
            self.assertNotIn(private, json.dumps([row, saved["observation"]]))
        self.controller(mirror=False)
        self.save()
        self.assertEqual(self.groups()["single_work", "controller_pair"]["verifier_rounds"], 2)

    def test_conflicting_mirror_and_unpriced_judge_do_not_become_additional_or_complete_spend(self):
        self.controller()
        path = self.directory / "controlled.json"
        graph = json.loads(path.read_text(encoding="utf-8"))
        worker, mirror = graph["nodes"]
        del worker["unpriced"]
        mirror.update(spent=6, session="judge-private")
        path.write_text(json.dumps(graph), encoding="utf-8")
        self.save()
        row, = self.groups().values()
        self.assertEqual((row["known_node_cost_runs"], row["mean_known_node_cost"]), (1, 6))
        self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (1, 1))
        self.assertEqual((row["controller_pairs"], row["graph_pairs"], row["verifier_rounds"]), (1, 0, 2))
        del worker["spent"]
        path.write_text(json.dumps(graph), encoding="utf-8")
        self.save()
        row, = self.groups().values()
        self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (6, 2))
        self.assertEqual(row["node_cost_incomplete_runs"], 1)

    def test_unobserved_judge_and_missing_run_are_not_a_controller_pair(self):
        def no_judge(_definition, state):
            for attempt in state["attempts"]:
                attempt["steps"] = attempt["steps"][:1]
        folder = self.controller(mutate=no_judge)
        self.save()
        row, = self.groups().values()
        self.assertEqual((row["controller_pairs"], row["graph_pairs"], row["verifier_rounds"]), (0, 0, None))
        (folder / "run.json").unlink()
        self.save()
        row, = self.groups().values()
        self.assertEqual((row["controller_pairs"], row["graph_pairs"], row["verifier_rounds"]), (0, 0, None))
        self.assertEqual(row["node_cost_incomplete_runs"], 1)

    def test_multiple_lanes_with_identical_roles_still_make_one_task(self):
        self.write_graph("lanes", nodes=[node(), gate(), node("n2", attempts=2),
                         gate(id="g2", depends_on=["n2"], feedback_to=["n2"], attempts=2)])
        self.save()
        self.save()
        row = self.groups()["separate_work", "graph_pair"]
        self.assertEqual((row["runs"], row["declared_pairs"], row["graph_pairs"]), (1, 2, 2))
        self.assertEqual((row["verifier_rounds"], row["extra_worker_rounds"]), (3, 1))

    def test_scripted_pair_reuses_its_judge_then_main_accepts_and_records_once(self):
        data = lane(depends_on=[])
        data["nodes"] = [data["nodes"][1], data["nodes"][-1]]
        data["objectives"][0]["nodes"] = ["n1", "v1"]
        task = data.pop("task")
        path = self.write_graph(task, **data)
        (self.project / "src").mkdir()
        executor = looprun.ScriptedExecutor([EDIT, NO, EDIT, OK])
        run, line = noderun.run(task, "n1", directory=self.directory, executor=executor, wait=True)
        self.assertTrue(line.startswith("passed-check "), line)
        self.assertEqual(len(set(executor.sessions("verifier"))), 1)
        noderun.accept_pair(task, "n1", run, "Checked both results", self.directory)
        graphedit.edit(task, None, {"kind": "completed"}, dirs=[self.directory])
        worker, mirror = json.loads(path.read_text(encoding="utf-8"))["nodes"]
        self.assertEqual((worker["spent"], mirror["status"], mirror["attempts"]), (0.6, "passed", 2))
        self.save()
        row = self.groups()["single_work", "controller_pair"]
        self.assertEqual((row["passed"], row["controller_pairs"], row["graph_pairs"]), (1, 1, 0))
        self.assertEqual((row["verifier_rounds"], row["judge_turns"], row["judge_refusals"]), (2, 2, 1))
        self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (0.6, 0.2))
        self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (0, 0))

    def receipt(self, index=1, *, work="sw", judge="sj", agent="verifier", pin=False, change=None):
        key, run = f"n{index}", f"20260101-120000-aa{index:02d}"
        worker = node(key, verify=agent, session=work, loop_run=run, started=1.5, check="test", spent=3)
        info = {"task": "lanes", "node": key, "graph": str((self.directory / "lanes.json").resolve()),
                "before": 0, "spent_before": None, "unpriced_before": 0,
                "check_sha256": hashlib.sha256(b"test").hexdigest()}
        if pin:
            info["pair_gate"] = "review"
        definition = {"run": run, "created": 1.5, "path": ["fixer", agent, "fixer"], "node": info}
        steps = [{"kind": "agent", "agent": "fixer", "role": "work", "session": work, "outcome": "returned", "cost": 1},
                 {"kind": "check", "role": "check", "outcome": "pass", "exit": 0},
                 {"kind": "agent", "agent": agent, "role": "judge", "session": judge, "outcome": "pass", "cost": 2}]
        attempt = {"n": 1, "steps": steps}
        if change:
            change(attempt)
        state = {"run": run, "created": 1.5, "attempts": [attempt], "status": "passed",
                 "totals": {"cost": 3, "cost_unknown_steps": 0}}
        folder = looprun.run_dir(self.project, run)
        folder.mkdir(parents=True, exist_ok=True)
        for name, doc in (("definition", definition), ("run", state)):
            (folder / f"{name}.json").write_text(json.dumps(doc), encoding="utf-8")
        return worker

    def observe_lanes(self, *nodes):
        self.write_graph("lanes", session="main-session", nodes=list(nodes))
        self.save()
        row, = self.groups().values()
        self.assertEqual(row["passed"], 1)
        return row

    def test_matching_session_is_a_mirror_even_without_pin_and_lost_files_cannot_promote_it(self):
        mirror = gate(session="sj", spent=2)
        row = self.observe_lanes(self.receipt(), mirror)
        self.assertEqual((row["strategy"], row["graph_pairs"], row["verifier_rounds"]), ("controller_pair", 0, 1))
        self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (3, 2))
        self.assertEqual(row["node_cost_incomplete_runs"], 1)
        for lost in (("run",), ("definition",), ("definition", "run")):
            with self.subTest(lost=lost):
                worker = self.receipt(pin=True)
                self.observe_lanes(worker, mirror)
                for name in lost:
                    (looprun.run_dir(self.project, worker["loop_run"]) / f"{name}.json").unlink()
                row = self.observe_lanes(worker, mirror)
                self.assertEqual((row["graph_pairs"], row["controller_pairs"], row["verifier_rounds"]), (0, 0, None))
                self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (3, None))
                self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (1, 1))
        row = self.observe_lanes(self.receipt(), gate(session="external", spent=1))
        self.assertEqual((row["strategy"], row["graph_pairs"], row["verifier_rounds"]), ("mixed", 1, 2))
        self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (4, 3))

    def test_session_overlap_across_controllers_is_not_an_extra_bill(self):
        for work, judge, nodes, verification in (("sw2", "sj2", 6, 4), ("sw", "sj", 3, 2),
                                                  ("sw2", "sj", 4, 2), ("sw", "sj2", 5, 4)):
            with self.subTest(work=work, judge=judge):
                row = self.observe_lanes(self.receipt(), self.receipt(2, work=work, judge=judge))
                self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (nodes, verification))
                incomplete = int(nodes != 6)
                self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (incomplete, incomplete))
                self.assertEqual(row["verifier_rounds"], 1 if judge == "sj" else 2)

    def test_pinned_mirror_precedes_singleton_lookup_and_covers_duplicate_assignments(self):
        worker = self.receipt(pin=True)
        mirror = gate(session="sj", spent=2)
        copy = dict(mirror, id="copy")
        for gates in ((mirror,), (mirror, copy), (copy, mirror), (gate(), copy)):
            with self.subTest(gates=gates):
                row = self.observe_lanes(worker, *gates)
                self.assertEqual((row["strategy"], row["controller_pairs"], row["graph_pairs"]), ("controller_pair", 1, 0))
                self.assertEqual((row["verifier_rounds"], row["judge_turns"]), (1, 1))
                self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (3, 2))
                self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"],
                                  row["verifier_rounds_incomplete_runs"]), (1, 1, 1))
        row = self.observe_lanes(worker, gate(), dict(copy, session="separate"))
        self.assertEqual((row["strategy"], row["controller_pairs"], row["graph_pairs"]), ("mixed", 1, 1))
        self.assertEqual((row["verifier_rounds"], row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (2, 5, 4))
        (looprun.run_dir(self.project, worker["loop_run"]) / "run.json").unlink()
        row = self.observe_lanes(worker, mirror, copy)
        self.assertEqual((row["verifier_rounds"], row["mean_known_node_cost"], row["mean_known_verifier_cost"]), (None, 3, None))
        self.assertEqual(row["verifier_rounds_incomplete_runs"], 1)

    def test_graph_lanes_count_one_receipt_per_judge_session_not_per_gate(self):
        for sid, attempts, expected in (("sj2", 1, 2), ("sj", 1, 1), ("sj2", 3, 4), ("sj", 3, 3)):
            with self.subTest(sid=sid, attempts=attempts):
                shared = sid == "sj"
                nodes = [node(session="sw", spent=1), gate(session="sj", spent=2),
                         node("n2", session="sw2", spent=1),
                         gate(id="other", depends_on=["n2"], feedback_to=["n2"], session=sid, spent=2, attempts=attempts)]
                for order in (nodes, nodes[2:] + nodes[:2]):
                    row = self.observe_lanes(*order)
                    self.assertEqual((row["strategy"], row["declared_pairs"], row["graph_pairs"]),
                                     ("graph_pair", 2, 1 if shared else 2))
                    self.assertEqual((row["verifier_rounds"], row["verifier_rounds_incomplete_runs"]), (expected, int(shared)))
                    self.assertEqual((row["mean_known_node_cost"], row["mean_known_verifier_cost"]),
                                     (4, 2) if shared else (6, 4))
                    self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]),
                                     (int(shared), int(shared)))

    def test_main_role_or_session_is_not_independent_verification(self):
        for agent, sid in (("orchestrator", "other"), ("main", "other"), ("verifier", "main-session")):
            for controller in (False, True):
                with self.subTest(agent=agent, sid=sid, controller=controller):
                    nodes = ([self.receipt(agent=agent, judge=sid)] if controller else
                             [node(session="sw", spent=1), gate(agent=agent, session=sid, spent=2)])
                    row = self.observe_lanes(*nodes)
                    self.assertEqual((row["controller_pairs"], row["graph_pairs"], row["verifier_rounds"]), (0, 0, None))
                    self.assertIsNone(row["mean_known_verifier_cost"])
                    self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (1, 1))

    def test_incomplete_or_contradictory_steps_are_not_reviews(self):
        for change in (lambda a: a["steps"][0].update(outcome="pending"),
                       lambda a: a["steps"][2].update(outcome="pending"),
                       lambda a: a["steps"][2].update(verdict="fail"),
                       lambda a: a["steps"][1].update(outcome="fail", exit=1),
                       lambda a: a["steps"][1].update(exit=1),
                       lambda a: a.update(check={"outcome": "fail", "exit": 1}),
                       lambda a: a["steps"].append(a["steps"].pop(1))):
            with self.subTest(change=change):
                row = self.observe_lanes(self.receipt(change=change))
                self.assertEqual((row["controller_pairs"], row["judge_turns"], row["verifier_rounds"]), (0, 0, None))
                self.assertIsNone(row["mean_known_verifier_cost"])
                self.assertEqual((row["node_cost_incomplete_runs"], row["verifier_cost_incomplete_runs"]), (1, 1))

    def test_unbound_stale_unreadable_or_unused_controller_never_promotes_the_gate(self):
        for mutate in (lambda d, s: d["node"].update(node="foreign"),
                       lambda d, s: d["node"].update(pair_gate="other"),
                       lambda d, s: d.update(created=0),
                       lambda d, s: s.update(run="other"),
                       lambda d, s: s.update(attempts=[None]),
                       lambda d, s: s.update(attempts=[]),
                       lambda d, s: s["attempts"][0]["steps"][1].update(agent="fixer")):
            with self.subTest(mutate=mutate):
                self.controller(mutate=mutate)
                self.save()
                row, = self.groups().values()
                self.assertEqual((row["graph_pairs"], row["controller_pairs"]), (0, 0))
                self.assertIsNone(row["verifier_rounds"])
                self.assertIsNone(row["mean_known_verifier_cost"])

    def test_legacy_and_corrupt_additions_do_not_drop_tasks_leak_text_or_bypass_watermarks(self):
        self.write_graph("old")
        self.write_graph("new")
        self.save()
        old, new = self.records("runs.jsonl")
        del old["observation"], old["outcome"]
        new["observation"].update(task_type=["private"], strategy="private", known_node_cost=-1)
        file = self.home / "runs.jsonl"
        file.write_text("".join(json.dumps(row) + "\n" for row in (old, new)), encoding="utf-8")
        before = file.read_bytes()
        self.cli("improved", "--file", "example", "--summary", "Synthetic", now=101)
        self.assertFalse(self.groups())
        row = self.groups("--all")["unknown", "unknown"]
        self.assertEqual((row["runs"], row["passed"], row["outcome_unknown"]), (2, 1, 1))
        self.assertIsNone(row["mean_known_node_cost"])
        self.assertEqual(row["node_cost_incomplete_runs"], 2)
        self.assertNotIn("private", json.dumps(row))
        self.assertEqual(file.read_bytes(), before)
