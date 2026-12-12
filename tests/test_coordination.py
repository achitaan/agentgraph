"""graph ready: the graph and its run records are the only checkpoint."""
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from agentgraph import __main__ as entry
from agentgraph import contract, coordination, graphedit, looprun, noderun, sources
from tests.shellskip import TRUE


def node(name, kind="implement", agent="impl-openai", deps=(), **fields):
    return {"id": name, "type": kind, "agent": agent, "goal": "private", "done_when": "private",
            "status": "pending", "depends_on": list(deps), **fields}


def gate(worker, **fields):
    return node("v" + worker, "gate", "verifier", [worker], feedback_to=[worker], **fields)


class Ready(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.folder = self.root / ".opencode" / "graph"
        self.folder.mkdir(parents=True)
        self.file = self.folder / "demo.json"
        self.sessions = self.enterContext(mock.patch.object(sources, "_read_checked", return_value=(None, [])))

    def write(self, *nodes, **fields):
        raw = {"task": "demo", "goal": "private", "created": 1, "updated": 2, "status": "running",
               "nodes": nodes, "objectives": [{"id": "o", "text": "works", "nodes": ["a"]}], **fields}
        self.file.write_text(json.dumps(raw))

    def edit(self, name, status, **change):
        graphedit.edit("demo", name, {"status": status, **change}, dirs=[self.folder])

    def start(self, name, **change):
        self.edit(name, "running", session="ses_private_" + name, attempts="+1", **change)

    def ready(self, *ids):
        def snapshot():
            return {p: p.read_bytes() if p.is_file() else None for p in self.root.rglob("*")}

        before = snapshot()
        for flag in ([], ["--json"]):
            out = io.StringIO()
            with contextlib.redirect_stdout(out), mock.patch("subprocess.Popen", side_effect=AssertionError("executed")):
                code = graphedit.main(["ready", "demo", "--dir", str(self.folder), *flag])
            self.assertEqual(code, 0, out.getvalue())
            self.assertNotIn("private", out.getvalue())
            self.assertNotIn(str(self.root), out.getvalue())
        self.assertEqual(snapshot(), before)
        doc = json.loads(out.getvalue())
        self.assertEqual(doc["ready"], list(ids), doc)
        return {row["id"]: row for row in doc["nodes"]}

    def test_parallel_owners_then_independent_gate_then_join(self):
        def worker(name):
            return node(name, scope=[name], check="echo private", budget={"cost": 1})
        self.write(worker("a"), gate("a"), worker("b"), gate("b"), node("c", deps=["va", "vb"], scope=["a"]))
        rows = self.ready("a", "b")
        self.assertEqual([rows[n]["verifier"] for n in ("a", "b")], ["va", "vb"])
        self.assertEqual(rows["c"]["waiting"], ["va", "vb"])
        for name in ("a", "b"):
            self.start(name)
            self.edit(name, "returned", evidence="private")
        self.assertEqual(self.ready()["a"]["action"], "review")
        for name in ("a", "b"):
            self.edit(name, "passed", evidence="private")
            self.assertEqual(self.ready()["v" + name]["action"], "verify")
            self.start("v" + name)
            self.edit("v" + name, "returned", verdict="confirmed", evidence="private")
            self.assertEqual(self.ready()["v" + name]["action"], "review")
            self.edit("v" + name, "passed")
        self.ready("c")

    def accept_pair(self, *, shared=False):
        self.write(node("a", scope=["a"], check="private", budget={"cost": 1}), gate("a"), node("c", deps=["va"]))
        self.start("a")
        self.edit("a", "passed", evidence="private")
        self.edit("va", "running", session="ses_private_a" if shared else "ses_private_va", attempts="+1")
        self.edit("va", "returned", verdict="confirmed", evidence="private")
        self.edit("va", "passed")

    def test_worker_reopen_requires_fresh_gate_and_acceptance(self):
        self.accept_pair()
        self.ready("c")
        self.start("a", invalidate=True)
        self.ready()
        self.edit("a", "passed", evidence="private v2")
        rows = self.ready()
        self.assertEqual(rows["c"]["waiting"], ["va"])
        self.assertEqual(rows["va"]["reason"], "stale-verification")
        self.edit("va", None, kind="evaluated", note="private")  # no new verification
        self.ready()
        self.start("va", invalidate=True)
        self.edit("va", "returned", verdict="confirmed", evidence="private v2")
        self.assertEqual(self.ready()["va"]["action"], "review")
        self.edit("va", "passed")
        self.ready("c")
        self.assertEqual(coordination.history_issues(json.loads(self.file.read_text())), {})

    def test_a_shared_session_cannot_verify_its_own_work(self):
        self.accept_pair(shared=True)
        rows = self.ready()
        self.assertNotIn("verifier", rows["a"])
        self.assertEqual(rows["va"]["reason"], "verifier")
        self.assertEqual(rows["c"]["action"], "hold")

    def test_legacy_and_atomic_acceptance_with_no_gate_session(self):
        self.write(node("a", scope=["a"], session="ses_private", status="passed", evidence="private"),
                   gate("a", status="passed", evidence="private", verdict="confirmed"), node("c", deps=["va"]))
        self.ready("c")
        raw = json.loads(self.file.read_text())
        # One atomic write can have the same timestamp for every event; only the order is reliable.
        for name, kind in (("a", "invalidated"), ("a", "retried"), ("a", "returned"), ("a", "evaluated"),
                           ("va", "attempt"), ("va", "evaluated")):
            raw.setdefault("events", []).append({"time": 2, "node": name, "event": kind})
        raw["nodes"][1]["attempts"] = 1
        self.file.write_text(json.dumps(raw))
        self.ready("c")
        self.assertEqual(coordination.history_issues(raw), {})
        # A gate attempt *before* this worker's acceptance must not be mistaken for the fresh atomic case.
        raw["events"][3], raw["events"][4] = raw["events"][4], raw["events"][3]
        self.assertEqual(coordination.history_issues(raw), {"va": "stale-verification"})

    def test_attempt_alone_precludes_dispatch_and_verification(self):
        self.write(node("a", scope=["a"]), gate("a"), node("b", status="passed", evidence="private"),
                   gate("b"), node("d", scope=["d"]), gate("d"))
        for name in ("a", "vb", "vd"):
            self.edit(name, None, kind="attempt", note="private")
        rows = self.ready()
        for name in ("a", "vb", "d"):
            self.assertEqual(rows[name]["action"], "inspect")

    def test_history_only_reports_conflicts_not_the_current_claim(self):
        raw = {"nodes": [node("a", loop_run="20260101-120000-abcd"), gate("a")]}
        for change in ({"status": "running"}, {"attempts": "+1"}, {"status": "returned"}):
            graphedit.apply(raw, "a", change, 2)
            self.assertEqual(coordination.history_issues(raw), {})
        graphedit.apply(raw, "a", {"kind": "retried"}, 2)
        self.assertEqual(coordination.history_issues(raw), {"a": "uncertain-delivery"})

    def test_unresolved_retry_cannot_reuse_a_failure(self):
        self.write(node("a", scope=["a"]), gate("a"))
        self.start("a")
        self.edit("a", "failed", failure_kind="code", note="private -> first failure", evidence="private")
        self.assertEqual(self.ready()["a"]["action"], "repair")
        self.edit("a", None, kind="retried", note="private")
        self.edit("a", None, kind="changed", note="unrelated")
        row = self.ready()["a"]
        self.assertEqual(row["action"], "inspect")
        self.assertNotIn("evidence", row)
        self.edit("a", None, kind="attempt", note="private -> ")
        self.assertEqual(self.ready()["a"]["reason"], "evidence")
        self.edit("a", None, kind="attempt", note="private -> different failure")
        self.assertEqual(self.ready()["a"]["evidence"], "events[5]")

    def test_unresolved_gate_retry_is_not_repair_or_verification(self):
        self.write(node("a", scope=["a"]), gate("a"), node("b", deps=["va"]))
        self.start("a")
        self.edit("a", "passed", evidence="private")
        self.start("va")
        self.edit("va", "failed", verdict="refuted", evidence="private")
        self.edit("va", None, kind="retried", note="private")
        self.assertEqual(self.ready()["a"]["action"], "inspect")
        self.start("a", invalidate=True)
        self.edit("a", "passed", evidence="private")
        self.assertNotEqual(self.ready()["va"]["action"], "verify")

    def test_same_worker_on_new_evidence_not_on_repeat(self):
        self.write(node("a", scope=["a"]), node("b", deps=["a"]))
        for i, result in enumerate(["exit 1", "exit 3", "exit 3"]):
            self.start("a")
            self.edit("a", "failed", failure_kind="code", note=f"private edit {i} -> {result}")
            row = self.ready()["a"]
            self.assertEqual(row["action"], "repair" if i < 2 else "intervene")
            self.assertEqual(row["reason"], "same-owner" if i < 2 else "repeat")
            self.assertEqual(row["evidence"], f"events[{i * 2 + 1}]")

    def test_refutation_routes_to_worker_until_repaired(self):
        self.write(node("a", scope=["a"]), gate("a"), node("b", deps=["va"]))
        self.start("a")
        self.edit("a", "passed", evidence="private")
        self.start("va")
        self.edit("va", "failed", verdict="refuted", evidence="private")
        rows = self.ready()
        self.assertEqual(rows["a"]["action"], "repair")
        self.assertEqual(rows["a"]["evidence"], "events[3]")
        self.assertEqual(rows["va"]["action"], "hold")
        self.start("a", invalidate=True)
        self.edit("a", "passed", evidence="fresh")
        self.assertEqual(self.ready()["va"]["action"], "verify")

    def test_scope_conflicts_and_decisions_are_not_dispatches(self):
        self.write(node("a", scope=["./src"]), node("b", scope=["src/x"]), node("c", scope=["other"]),
                   node("d", "decision"), node("h", "human", "user"), node("j", "join", "orchestrator"))
        rows = self.ready("c")
        self.assertEqual(rows["a"]["conflicts"], ["b"])
        self.assertEqual(rows["b"]["conflicts"], ["a"])
        for name in ("a", "b", "d", "h", "j"):
            self.assertEqual(rows[name]["action"], "intervene")

    def test_interface_issues_are_not_local_repairs(self):
        self.write(node("a", scope=["a"], changed_paths=["b"], status="failed", failure_kind="code",
                        evidence="private", session="ses_private"),
                   node("b", deps=["c"]), node("c", deps=["b"]), node("d", deps=["absent"]))
        rows = self.ready()
        self.assertEqual(rows["a"]["reason"], "interface")
        self.assertEqual(rows["b"]["reason"], "cycle")
        self.assertEqual(rows["d"]["waiting"], ["absent"])
        self.write(node("a", scope=["a"]), status="blocked")
        self.assertEqual(self.ready()["a"]["reason"], "graph")

    def test_no_companion_claim_for_ineligible_gates(self):
        for fields in ({"check": "private"}, {"scope": ["other"]}, {"agent": "reviewer"}, {"type": "human"},
                       {"feedback_to": ["a", "b"]}, {"depends_on": ["a", "b"]}, {"agent": "impl-openai"}):
            with self.subTest(fields=fields):
                self.write(node("a", scope=["a"], check="private", budget={"cost": 1}), node("b"), {**gate("a"), **fields})
                self.assertNotIn("verifier", self.ready("a", "b")["a"])
        self.write(node("a", scope=["a"], check="private", budget={"cost": 1}), gate("a"), {**gate("a"), "id": "v2"})
        self.assertEqual(self.ready()["a"]["action"], "intervene")
        for fields in ({"verify": "user"}, {"verify": "impl-openai"}, {"verify": "orchestrator"}):
            self.write(node("a", scope=["a"], check="private", budget={"cost": 1}, **fields))
            self.assertEqual(self.ready()["a"]["reason"], "verifier")
        self.write(node("a", scope=["a"], check="private"), gate("a"))
        self.assertEqual(self.ready()["a"]["reason"], "budget-required")

    def test_no_blind_resend(self):
        failed = dict(status="failed", failure_kind="code", evidence="private", session="ses_private")
        for reason, fields in (("owner", {"session": None}), ("budget", {"spent": 1, "budget": {"cost": 1}}),
                               ("budget", {"attempts": 2, "budget": {"attempts": 2}}), ("unpriced", {"unpriced": 1}),
                               ("stalled", {"stalled": True}), ("evaluation", {"failure_kind": "evaluation"}),
                               ("input", {"failure_kind": "input"}), ("environment", {"failure_kind": "environment"}),
                               ("blocked", {"status": "blocked"}), ("evidence", {"evidence": ""})):
            with self.subTest(reason=reason):
                self.write(node("a", scope=["a"], **{**failed, **fields}))
                row = self.ready()["a"]
                self.assertIn(row["action"], ("inspect", "intervene"))
                self.assertEqual(row["reason"], reason)
        self.write(node("a", scope=["a"], **failed), node("b", scope=["b"], **failed))
        self.assertEqual(self.ready()["a"]["reason"], "owner")

    def test_running_liveness_and_prior_dispatch(self):
        self.write(node("a", status="running", session="ses_private"), node("b", attempts=1))
        self.assertEqual(self.ready()["a"]["reason"], "unknown")
        session = contract.Session("ses_private", None, "impl-openai", "private", "", "", False, 0, 0)
        self.sessions.return_value = ([session], [])
        self.assertEqual(self.ready()["a"]["reason"], "quiet")
        session.busy = True
        self.assertEqual(self.ready()["a"]["action"], "wait")
        setattr(session, sources.STUCK_ATTR, 1)
        self.assertEqual(self.ready()["a"]["reason"], "stuck")

    def test_old_or_missing_inputs_hold_even_passed_intermediates(self):
        path = self.root / "private"
        for revision in (1, 2):
            self.write(node("a", status="passed", evidence="private", scope=["private"],
                            artifacts=[{"id": "spec", "revision": 2, "path": "private"}]),
                       node("b", deps=["a"], status="passed", evidence="private",
                            inputs=[{"from": "a", "artifact": "spec", "revision": revision}]),
                       node("c", deps=["b"]), node("d"))
            self.assertEqual(self.ready("d")["b"]["reason"], "stale" if revision == 1 else "missing")
        path.touch()
        self.ready("c", "d")

    def test_input_needs_a_real_edge_and_an_external_gate_needs_a_separate_agent(self):
        (self.root / "private").touch()
        self.write(node("a", status="passed", evidence="private", scope=["private"],
                        artifacts=[{"id": "spec", "revision": 1, "path": "private"}]),
                   node("b", inputs=[{"from": "a", "artifact": "spec", "revision": 1}]),
                   {**gate("a"), "agent": "impl-openai"})
        rows = self.ready()
        self.assertEqual(rows["b"]["action"], "intervene")
        self.assertEqual(rows["va"]["action"], "intervene")

    def accepted_producer(self):
        """A real scripted pair run writes the artifact; accept-pair then accepts a and its gate."""
        target = self.root / "private"
        spec = {"id": "spec", "path": "private", "revision": 1}
        self.write(node("a", scope=["private"], artifacts=[spec], check=TRUE, budget={"cost": 1}), gate("a"),
                   node("b", deps=["a", "va"], inputs=[{"from": "a", "artifact": "spec", "revision": 1}]))
        executor = looprun.ScriptedExecutor([{"cost": 0}, {"final": "VERDICT: PASS", "cost": 0}],
                                            hook=lambda i, c: target.write_bytes(b"x=1\n") if i == 1 else None)
        run, _ = noderun.run("demo", "a", directory=self.folder, wait=True, executor=executor)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = entry.main(["node", "accept-pair", "--task", "demo", "--node", "a", "--run", run,
                               "--evidence", "private", "--dir", str(self.folder)])
        self.assertEqual(code, 0, out.getvalue())
        return target

    def test_replaced_producer_output_holds_the_consumer(self):
        target = self.accepted_producer()
        self.ready("b")  # unchanged: the accepted bytes still release the consumer
        graph = self.file.read_bytes()
        target.write_bytes(b"x=2\n")  # same length, graph unchanged
        self.assertEqual(self.file.read_bytes(), graph)
        row = self.ready()["b"]
        self.assertEqual((row["action"], row["reason"]), ("intervene", "stale"))
        target.write_bytes(b"x=1\n")
        self.ready("b")  # restoring the accepted bytes restores it

    def test_check_only_run_producer_falls_back_to_manual_pins(self):
        target = self.root / "private"
        self.write(node("a", scope=["private"], artifacts=[{"id": "spec", "path": "private", "revision": 1}],
                        check=TRUE, budget={"cost": 1}),
                   node("b", deps=["a"], inputs=[{"from": "a", "artifact": "spec", "revision": 1}]))
        executor = looprun.ScriptedExecutor([{"cost": 0}], hook=lambda i, c: target.write_bytes(b"x=1\n") if i == 1 else None)
        noderun.run("demo", "a", directory=self.folder, wait=True, executor=executor)  # check-only run: no pair acceptance
        self.edit("a", "passed", evidence="private")
        self.ready("b")  # not a pair-accepted producer: only the manual pin checks apply
        target.write_bytes(b"x=2\n")
        self.ready("b")

    def test_manual_producer_without_a_pair_receipt_is_not_held(self):
        (self.root / "private").write_text("anything")
        self.write(node("a", status="passed", evidence="private", scope=["private"],
                        artifacts=[{"id": "spec", "revision": 2, "path": "private"}]),
                   node("b", deps=["a"], inputs=[{"from": "a", "artifact": "spec", "revision": 2}]))
        self.ready("b")

    def test_real_controller_return_and_uncertain_delivery(self):
        self.write(node("a", scope=["a"], check=TRUE, verify="verifier", budget={"cost": 1}), node("b", deps=["a"]))
        executor = looprun.ScriptedExecutor([{"cost": 0}, {"final": "VERDICT: PASS", "cost": 0}])
        run, _ = noderun.run("demo", "a", directory=self.folder, wait=True, executor=executor)
        row = self.ready()["a"]
        self.assertEqual(row["action"], "review")
        self.assertEqual(row["evidence"], f"node-run-{run}.md")
        folder = looprun.run_dir(self.root, run)
        definition = looprun.read_definition(folder)
        (folder / "definition.json").write_text(json.dumps({**definition, "pins": [{"from": "old"}]}))
        self.assertEqual(self.ready()["a"]["reason"], "stale")
        (folder / "definition.json").write_text(json.dumps(definition))
        state = looprun.read_run(folder)
        for status, reason in (("paused", "paused"), ("running", "uncertain-delivery"), ("cancelled", "cancelled")):
            state.update(status=status, cursor={"step": "work", "phase": "started"})
            (folder / "run.json").write_text(json.dumps(state))
            row = self.ready()["a"]
            self.assertEqual((row["action"], row["reason"]), ("inspect", reason))
        (folder / "definition.json").write_text("{}")
        self.assertEqual(self.ready()["a"]["reason"], "unbound")

    def test_superseded_run_is_not_a_controller_result(self):
        self.write(node("a", scope=["a"], check=TRUE, verify="verifier", budget={"cost": 1}), node("b", deps=["a"]))
        executor = looprun.ScriptedExecutor([{"cost": 0}, {"final": "VERDICT: PASS", "cost": 0}])
        noderun.run("demo", "a", directory=self.folder, wait=True, executor=executor)
        self.assertEqual(self.ready()["a"]["action"], "review")
        self.start("a")  # manual rework after the controller's run
        self.edit("a", "returned", evidence="private")
        row = self.ready()["a"]
        self.assertEqual((row["action"], row["reason"]), ("inspect", "superseded"))
        self.assertNotIn("run", row)
        self.edit("a", "passed", evidence="private")  # re-accepted by hand: the old run no longer blocks
        self.assertEqual(self.ready("b")["a"]["action"], "done")

    def test_prior_judge_does_not_trigger_duplicate_or_replace_external_check(self):
        for judge in (None, "verifier"):
            with self.subTest(judge=judge):
                root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
                self.root, self.folder = root, root / ".opencode" / "graph"
                self.folder.mkdir(parents=True)
                self.file = self.folder / "demo.json"
                self.write(node("a", scope=["a"], check=TRUE, budget={"cost": 1}))
                executor = looprun.ScriptedExecutor([{"cost": 0}, {"final": "VERDICT: PASS", "cost": 0}])
                noderun.run("demo", "a", directory=self.folder, wait=True, executor=executor, verify=judge)
                # A legacy graph adds a gate after the run. A matching role does not prove gate acceptance.
                raw = json.loads(self.file.read_text())
                raw["nodes"].extend([gate("a"), node("b", deps=["va"])])
                self.file.write_text(json.dumps(raw))
                self.assertEqual(self.ready()["va"]["action"], "hold")
                self.edit("a", "passed", evidence="private")
                self.assertEqual(self.ready()["va"]["action"], "inspect" if judge else "verify")
