"""Real graph, node runner, checks, loop records and acceptance; only the agent turns are synthetic."""
import concurrent.futures
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from unittest import mock

from tests import fakehome  # Install before sources binds its paths, including in top-level discovery.
from agentgraph import __main__ as entry
from agentgraph import brief, claudecode, graphedit, hosts, looprun, noderun, pairedrun, setups, sources
from tests.shellskip import FALSE, TRUE, python_command
from tests.test_noderun import Base, TASK, graph

# These tests start runs, which a nested agent turn refuses; when the suite itself runs inside a turn the marker is
# removed for the whole process (it is only inherited, never set by a test), so later modules also see a plain shell.
os.environ.pop(hosts.TURN_ENV, None)

WORK = "impl-openai"
JUDGE = "verifier"
OK = {"cost": 0.1, "text": "Reviewed the boundary.\nVERDICT: PASS"}
NO = {"cost": 0.1, "text": "Missing the empty case.\nVERDICT: FAIL"}
EDIT = {"cost": 0.2, "text": "Worker claim only"}


def lane(**changes):
    data = graph(check=TRUE, budget={"cost": 3, "attempts": 5})
    data["nodes"][1].update(changes)
    data["nodes"][2]["depends_on"] = ["v1"]
    data["nodes"].append({"id": "v1", "type": "gate", "agent": JUDGE, "goal": "Audit first lane",
                          "done_when": "Probe the empty case", "status": "pending", "scope": [],
                          "depends_on": ["n1"], "feedback_to": ["n1"]})
    return data


class Paired(Base):
    def setUp(self):
        super().setUp()
        self.config = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        (self.config / fakehome.TEMPLATE.name).write_bytes(fakehome.TEMPLATE.read_bytes())
        self.enterContext(mock.patch.object(sources, "CONFIG_DIR", self.config))
        self.enterContext(mock.patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": str(self.config)}))
        for key in (setups.ENV, "OPENCODE_DISABLE_PROJECT_CONFIG", "OPENCODE_SESSION_ID", hosts.TURN_ENV):
            os.environ.pop(key, None)
        self.write(lane())
        (self.project / "src").mkdir()

    def start(self, turns=(EDIT, OK), *, node="n1", hook=None, **kw):
        ex = looprun.ScriptedExecutor(turns, hook=hook)
        run, line = noderun.run(TASK, node, directory=self.directory, wait=True, executor=ex, **kw)
        return looprun.run_dir(self.project, run), line, ex

    def cli(self, command, *args, node="n1"):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = entry.main(["node", command, "--task", TASK, "--node", node, "--dir", str(self.directory), *args])
        return code, out.getvalue()

    def accept(self, folder, node="n1", expected=0):
        before = self.path.read_bytes()
        code, text = self.cli("accept-pair", "--run", folder.name, "--evidence", "Inspected the receipts", node=node)
        self.assertEqual(code, expected, text)
        if expected:
            self.assertEqual(self.path.read_bytes(), before)
        return text

    def test_real_cli_one_dispatch_rejection_repair_awaits_acceptance(self):
        script = self.project / "turns.json"
        script.write_text(json.dumps([EDIT, NO, EDIT, OK]))
        code, text = self.cli("run", "--executor", "scripted:" + str(script), "--wait")
        self.assertEqual(code, 0, text)
        self.assertIn("passed-check attempts=2 cost=$0.6000", text)
        worker = self.node()
        self.assertEqual((worker["verify"], worker["status"]), (JUDGE, "returned"))
        self.assertEqual(self.node("v1"), lane()["nodes"][-1])
        folder = looprun.run_dir(self.project, worker["loop_run"])
        self.assertEqual(looprun.read_definition(folder)["node"]["pair_gate"], "v1")
        state = looprun.read_run(folder)
        self.assertEqual(state["passed_by"], "check+judges")
        self.assertEqual(len(set(state["sessions"])), 2)
        self.assertEqual([a["steps"][-1]["verdict"] for a in state["attempts"]], ["fail", "pass"])
        self.assertIn("Missing the empty case", (folder / "attempt-2/message.md").read_text())
        self.assertIn("has not passed", self.refused(node="n2", check=TRUE, cost=1))
        self.assertEqual(self.check_graph(history=True)[0], 0)
        with mock.patch.object(looprun, "make_executor", side_effect=AssertionError("another send")):
            self.accept(folder)
            self.accept(folder, expected=1)
        self.assertEqual(self.check_graph(history=True)[0], 0)
        self.assertEqual((self.node()["status"], self.node("v1")["verdict"]), ("passed", "confirmed"))
        self.assertEqual(self.node("v1")["attempts"], 2)
        self.assertNotIn("spent", self.node("v1"))
        self.assertNotIn("loop_run", self.node("v1"))
        self.assertIn("Inspected the receipts", self.node()["evidence"])
        self.assertEqual(self.read()["status"], "running")

    def test_concurrent_pairs_have_distinct_stable_sessions_and_truthful_cursors(self):
        data = lane()
        data["nodes"][2]["depends_on"].append("v3")
        data["nodes"] += [dict(data["nodes"][1], id="n3", scope=["src/b.py"]),
                          dict(data["nodes"][-1], id="v3", goal="Audit second lane", depends_on=["n3"], feedback_to=["n3"])]
        self.write(data)
        both = threading.Barrier(2, timeout=10)
        phases = {name: [] for name in ("n1", "n3")}
        real_check = looprun.run_check

        def check(*args):
            folder = args[4].parent.parent
            worker = looprun.read_definition(folder)["node"]["node"]
            phases[worker].append(looprun.read_run(folder)["cursor"]["step"])
            return real_check(*args)

        def run(worker):
            target = self.project / self.node(worker)["scope"][0]

            def hook(index, call):
                folder = looprun.run_dir(self.project, self.node(worker)["loop_run"])
                phases[worker].append(looprun.read_run(folder)["cursor"]["step"])
                if index == 1:
                    both.wait()
                    target.write_text("seed")
                if index == 3:
                    target.write_text(target.read_text() + "+repair")

            return self.start([EDIT, NO, EDIT, OK] if worker == "n1" else [EDIT, OK], node=worker, hook=hook)

        with mock.patch.object(looprun, "run_check", check), concurrent.futures.ThreadPoolExecutor(2) as pool:
            first, second = list(pool.map(run, phases))
        self.assertEqual(phases["n1"], ["work", "check", "judge:verifier"] * 2)
        self.assertEqual(phases["n3"], ["work", "check", "judge:verifier"])
        self.assertEqual((self.project / "src/a.py").read_text(), "seed+repair")
        self.assertEqual((self.project / "src/b.py").read_text(), "seed")
        self.assertEqual(len(set(looprun.read_run(first[0])["sessions"] + looprun.read_run(second[0])["sessions"])), 4)
        self.assertIn("Missing the empty case", first[2].by_agent(WORK)[1]["message"])
        for worker, gate, (folder, line, ex) in (("n1", "v1", first), ("n3", "v3", second)):
            self.assertTrue(line.startswith("passed-check "), line)
            self.assertEqual(len(set(ex.sessions(WORK))), 1)
            self.assertEqual(len(set(ex.sessions(JUDGE))), 1)
            judge = ex.by_agent(JUDGE)[0]["message"]
            self.assertIn(self.node(gate)["goal"], judge)
            self.assertIn("Probe the empty case", judge)
            self.assertNotIn("Worker claim only", judge)
            waiting = "v1, v3 have not passed" if worker == "n1" else "v3 has not passed"
            self.assertIn(waiting, self.refused(node="n2", check=TRUE, cost=1))
            self.accept(folder, worker)
            for name in (worker, gate):
                self.assertEqual(self.events().count((name, "evaluated")), 1)
        self.assertEqual(self.check_graph(history=True)[0], 0)
        self.assertTrue(self.start([EDIT], node="n2", check=TRUE, cost=1)[1].startswith("passed-check "))

    def test_check_failure_before_verifier_and_same_failure_intervention(self):
        self.write(lane(check=python_command("print('missing edge'); raise SystemExit(1)")))
        folder, line, ex = self.start([EDIT] * 5)
        self.assertEqual(len(ex.calls), 2)
        self.assertIn("missing edge", ex.calls[-1]["message"])
        self.assertFalse(ex.by_agent(JUDGE))
        self.assertTrue(self.node()["stalled"])
        self.assertIn("same", looprun.read_run(folder)["reason"])
        self.accept(folder, expected=1)

    def test_one_claim_and_one_acceptance_win_the_race(self):
        original = noderun._edit
        both = threading.Barrier(2, timeout=10)

        def edit(*args, **kwargs):
            if kwargs.get("strict"):
                both.wait()
            return original(*args, **kwargs)

        def race(action):
            try:
                action()
            except noderun.NodeRefused:
                return False
            return True

        with mock.patch.object(noderun, "_edit", edit), concurrent.futures.ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(race, [self.start] * 2)), [False, True])
            self.assertEqual(len(self.runs()), 1)
            accept = lambda: noderun.accept_pair(TASK, "n1", self.node()["loop_run"], "Verified", self.directory)
            self.assertEqual(sorted(pool.map(race, [accept] * 2)), [False, True])
        self.assertEqual(self.check_graph(history=True)[0], 0)
        self.assertEqual(self.events().count(("n1", "dispatched")), 1)
        for name in ("n1", "v1"):
            self.assertEqual(self.events().count((name, "evaluated")), 1)

    def test_direct_verify_remains_a_pair_without_an_extra_gate(self):
        self.write(graph(budget={"cost": 1}, verify=JUDGE, check=TRUE))
        folder, line, ex = self.start([EDIT, NO, EDIT, OK])
        self.assertTrue(line.startswith("passed-check "), line)
        self.assertEqual(ex.sessions(JUDGE)[0], ex.sessions(JUDGE)[1])
        self.accept(folder)
        self.assertEqual(self.events().count(("n1", "evaluated")), 1)
        self.assertEqual(self.check_graph(history=True)[0], 0)

    def test_require_pair_fails_closed_without_a_dedicated_gate_and_keeps_defaults(self):
        for label, data, extra in (("no gate", graph(budget={"cost": 1}, check=TRUE), ()),
                                   ("bare verify", graph(budget={"cost": 1}, check=TRUE), ("--verify", JUDGE)),
                                   ("declared verify", graph(budget={"cost": 1}, check=TRUE, verify=JUDGE), ())):
            with self.subTest(label), mock.patch.object(looprun, "make_executor", side_effect=AssertionError("dispatched")):
                self.write(data)
                before = self.path.read_bytes()
                code, text = self.cli("run", "--require-pair", "--wait", *extra)
                self.assertEqual(code, 1, text)
                self.assertIn("--require-pair", text)
                self.assertEqual(self.path.read_bytes(), before)
                self.assertFalse(self.runs())
        data = lane()
        data["nodes"].append(dict(data["nodes"][-1], id="other"))  # an ambiguous gate is refused too
        self.write(data)
        before = self.path.read_bytes()
        code, text = self.cli("run", "--require-pair", "--wait")
        self.assertEqual(code, 1, text)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse(self.runs())
        self.write(graph(budget={"cost": 1}, check=TRUE))  # the default is unchanged: a bare run still works
        folder, line, _ = self.start([EDIT])
        self.assertTrue(line.startswith("passed-check "), line)

    def test_require_pair_with_a_gate_is_the_normal_pair_with_one_verifier(self):
        script = self.project / "turns.json"
        script.write_text(json.dumps([EDIT, NO, EDIT, OK]))
        code, text = self.cli("run", "--require-pair", "--executor", "scripted:" + str(script), "--wait")
        self.assertEqual(code, 0, text)
        self.assertIn("passed-check attempts=2 cost=$0.6000", text)
        folder = looprun.run_dir(self.project, self.node()["loop_run"])
        state = looprun.read_run(folder)
        self.assertEqual(state["passed_by"], "check+judges")
        self.assertEqual([a["steps"][-1]["verdict"] for a in state["attempts"]], ["fail", "pass"])
        self.assertEqual(looprun.read_definition(folder)["node"]["pair_gate"], "v1")
        self.assertEqual(len(self.runs()), 1)
        self.assertEqual(self.node("v1"), lane()["nodes"][-1])  # no extra orchestrator or gate dispatch
        self.assertIn("cannot replace", self.refused(verify="reviewer", require_pair=True))

    def test_judge_repeating_same_finding_stalls_without_dispatching_again(self):
        folder, line, ex = self.start([EDIT, NO, EDIT, NO, EDIT, OK])
        self.assertTrue(line.startswith("failed "), line)
        self.assertEqual(len(ex.calls), 4)
        self.assertTrue(self.node()["stalled"])
        self.assertIn("same", looprun.read_run(folder)["reason"])
        self.refused()
        self.accept(folder, expected=1)

    def test_spurious_or_flagged_evidence_is_not_accepted(self):
        def outside(index, call):
            if index == 1:
                (self.project / "out-of-scope").write_text("flag")

        folder, line, _ = self.start(hook=outside)
        self.assertTrue(line.startswith("passed-check-flagged "), line)
        self.accept(folder, expected=1)
        (folder / "assessment.json").unlink()
        self.accept(folder, expected=1)
        self.assertFalse((folder / "assessment.json").exists())

    def test_gate_cannot_edit_after_the_check(self):
        def edit(index, call):
            (self.project / "src/a.py").write_text(str(index))

        folder, line, _ = self.start(hook=edit)
        self.assertIn("changed since", looprun.read_run(folder)["reason"])
        self.assertTrue(line.startswith("blocked "), line)
        self.accept(folder, expected=1)

    def test_changed_executable_input_never_runs(self):
        path = self.project / "check.py"
        path.write_text("raise SystemExit(1)")
        self.write(lane(check="python3 check.py"))
        with mock.patch.object(looprun, "run_check", side_effect=AssertionError("replaced check executed")) as run:
            folder, line, ex = self.start(hook=lambda *args: path.write_text("raise SystemExit(0)"))
        self.assertEqual(run.call_count, 0)
        self.assertEqual(len(ex.calls), 1)
        self.assertTrue(line.startswith("blocked "), line)
        self.accept(folder, expected=1)

    def test_completed_check_resumes_without_repeating_effects(self):
        original = looprun.run_check

        def pause(*args):
            result = original(*args)
            looprun.pause(self.runs()[0])
            return result

        with mock.patch.object(looprun, "run_check", pause):
            folder, _, ex = self.start()
        self.assertEqual(looprun.read_run(folder)["status"], "paused")
        self.assertEqual(len(ex.calls), 1)
        self.refused()
        ex = looprun.ScriptedExecutor([NO, EDIT, OK])
        with mock.patch.object(looprun, "run_check", wraps=original) as check:
            self.assertEqual(looprun.resume(folder, wait=True, executor=ex), "passed")
        self.assertEqual(check.call_count, 1)  # only for the second round
        self.assertEqual([c["agent"] for c in ex.calls], [JUDGE, WORK, JUDGE])
        self.assertIn("Missing the empty case", ex.by_agent(WORK)[0]["message"])
        self.assertEqual(len(set(ex.sessions(JUDGE))), 1)
        self.assertEqual(self.cli("status")[0], 0)
        self.accept(folder)

    def test_reopening_a_paused_worker_fences_the_old_driver(self):
        def pause(index, call):
            looprun.pause(self.runs()[0])

        folder, _, ex = self.start(hook=pause)
        self.assertEqual(looprun.read_run(folder)["status"], "paused")
        graphedit.edit(TASK, "n1", {"invalidate": True, "note": "reopened"}, dirs=[self.directory])
        with mock.patch.object(looprun, "run_check", side_effect=AssertionError("stale check")) as run:
            self.assertEqual(looprun.resume(folder, wait=True, executor=ex), "invalid")
        self.assertEqual(run.call_count, 0)
        self.assertEqual(len(ex.calls), 1)
        self.accept(folder, expected=1)

    def pinned(self):
        data = lane(inputs=[{"from": "n0", "artifact": "notes", "revision": 1}])
        name = "src/notes"
        data["nodes"][0].update(artifacts=[{"id": "notes", "revision": 1, "path": name}], scope=[name])
        self.write(data)
        return self.project / name

    def test_missing_and_changed_input_cannot_reach_a_judge(self):
        path = self.pinned()
        self.refused()
        path.write_text("frozen")
        folder, line, ex = self.start(hook=lambda *args: path.write_text("drift"))
        self.assertTrue(line.startswith("blocked "), line)
        self.assertFalse(ex.by_agent(JUDGE))
        self.accept(folder, expected=1)

    def test_input_and_judge_finding_are_still_pinned_at_acceptance(self):
        path = self.pinned()
        path.write_text("frozen")
        folder, line, ex = self.start()
        self.assertTrue(line.startswith("passed-check "), line)
        self.assertIn("src/notes", ex.by_agent(JUDGE)[0]["message"])
        path.write_text("drift")
        self.accept(folder, expected=1)
        path.write_text("frozen")
        (folder / looprun.read_run(folder)["attempts"][0]["steps"][-1]["findings"]).unlink()
        self.accept(folder, expected=1)

    def test_no_delivery_after_authorization_changes(self):
        policy = self.config / setups.POLICY_FILE
        solo = json.dumps({"version": 1, "presets": {"normal": "solo"}})
        folder, line, ex = self.start(hook=lambda *args: policy.write_text(solo))
        self.assertEqual(len(ex.calls), 1)
        self.assertTrue(line.startswith("blocked "), line)
        self.accept(folder, expected=1)

    def test_filtered_discovery_leaves_outer_policy_untouched(self):
        # Discovery imports test_pair_run directly, not through tests.__init__. Never point the
        # subprocess at this process's home, even if the fixture under test is broken.
        home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        config = home / ".config/opencode"
        config.mkdir(parents=True)
        (config / fakehome.TEMPLATE.name).write_bytes(fakehome.TEMPLATE.read_bytes())
        policy = config / setups.POLICY_FILE
        sentinel = b'{"version":1,"presets":{"normal":"standard"}}\n'
        policy.write_bytes(sentinel)
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT") if k in os.environ}
        env.update(HOME=str(home), USERPROFILE=str(home))
        for key in ("TMPDIR", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
                    "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"):
            (home / key).mkdir()
            env[key] = str(home / key)
        result = subprocess.run([sys.executable, "-B", "-m", "unittest", "discover", "-s", "tests",
                                 "-p", "test_pair_run.py", "-k", "test_no_delivery_after_authorization_changes"],
                                cwd=fakehome.ROOT, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Ran 1 test", result.stderr)
        self.assertTrue(policy.is_file())
        self.assertEqual(policy.read_bytes(), sentinel)

    def test_inconclusive_is_not_a_verdict_and_sessions_cannot_alias(self):
        folder, line, ex = self.start([EDIT, {"cost": 0.1, "text": "PASS, I guess"}, {"cost": 0.1, "text": "OK"}])
        self.assertTrue(line.startswith("blocked "), line)
        self.assertEqual(len(ex.by_agent(WORK)), 1)
        self.accept(folder, expected=1)
        self.clear_history()
        self.write(lane())
        with mock.patch.object(hosts, "new_session", return_value="same-session"):
            folder, line, ex = self.start()
        self.assertTrue(line.startswith("blocked "), line)
        self.assertFalse(ex.by_agent(JUDGE))
        self.accept(folder, expected=1)

    def test_no_unpriced_or_limit_or_cancelled_pass(self):
        for turns, count in (([{"cost": 3}], 1), ([{}], 1), ([EDIT, dict(OK, cost=None)], 2),
                             ([EDIT, dict(OK, cost=3)], 2), ([EDIT, dict(OK, exit=1)], 2),
                             ([EDIT, {"cost": 0, "error": "unknown delivery"}], 2)):
            with self.subTest(turns=turns):
                self.write(lane())
                folder, line, ex = self.start(turns)
                self.assertEqual(len(ex.calls), count)
                self.assertFalse(line.startswith("passed-check"), line)
                self.accept(folder, expected=1)
                self.clear_history()

    def clear_history(self):
        # Each subcase is a new synthetic graph, not a rewrite of a previously recorded history.
        self.path.unlink()
        self.path = self.directory / (self.path.stem + "x.json")

    def test_fast_cancel_at_the_verdict(self):
        def cancel(index, call):
            if index == 2:
                looprun.request_cancel(self.runs()[0])

        folder, _, ex = self.start(hook=cancel)
        self.assertEqual(looprun.read_run(folder)["status"], "cancelled")
        self.assertEqual(self.node()["status"], "blocked")
        self.accept(folder, expected=1)

    def test_refuse_invalid_pair_before_any_send(self):
        for fields in ({"agent": "user"}, {"agent": "reviewer"}, {"status": "passed"}, {"status": "failed"},
                       {"verdict": "refuted"}, {"session": "old"}, {"attempts": 1}, {"loop_run": "old"},
                       {"check": FALSE}, {"approval": True}, {"e2e": FALSE}, {"scope": ["src"]},
                       {"feedback_to": []}, {"feedback_to": ["n1", "n0"]}, {"depends_on": ["n1", "n0"]}):
            with self.subTest(fields=fields):
                data = lane()
                data["nodes"][-1].update(fields)
                self.write(data)
                self.refused()
        data = lane()
        data["nodes"].append(dict(data["nodes"][-1], id="other"))
        self.write(data)
        self.refused()
        data = lane()
        data["nodes"].append(dict(data["nodes"][1], id="n3", scope=["src"]))
        self.write(data)
        self.assertIn("share write scope", self.refused())
        for fields in ({"scope": []}, {"verify": "reviewer"}, {"agent": JUDGE}, {"check": None},
                       {"scope": ["../outside"]}, {"check": "  "}, {"agent": "human"}, {"budget": {}},
                       {"budget": {"cost": -1}}, {"unpriced": 1}):
            self.write(lane(**fields))
            self.refused()
        self.write(lane())
        self.refused(verify="reviewer")
        self.refused(check=FALSE)
        self.refused(cost=float("nan"), raise_budget=True)
        with mock.patch.dict(os.environ, {hosts.TURN_ENV: "1"}):
            self.refused()
        self.assertFalse(self.runs())

    def test_policy_and_roster_are_not_read_from_the_graph_or_display(self):
        policy = self.config / setups.POLICY_FILE
        for profile in ("solo", "minimal", "saver", "adaptive", "unrecognized"):
            policy.write_text(json.dumps({"version": 1, "presets": {"normal": profile}}))
            self.refused()
        policy.write_text("!")
        self.refused()
        policy.unlink()
        with mock.patch.dict(os.environ, {"OPENCODE_SESSION_ID": "synthetic"}):
            path = setups._session_file(self.config, "synthetic")
            path.parent.mkdir(exist_ok=True)
            path.write_text(json.dumps({"version": 1, "profile": "solo"}))
            self.refused()
        self.write(lane(agent="not-in-preset"))
        self.refused()
        self.assertFalse(self.runs())

    def test_cannot_accept_an_invalidated_or_tampered_or_unrelated_result(self):
        folder, _, ex = self.start()
        original = self.read()
        self.refused()
        self.accept(folder, node="n2", expected=1)
        for node, changes in ((1, {"session": "different"}), (1, {"spent": 0}), (1, {"scope": ["src/b.py"]}),
                              (1, {"budget": {"cost": 10}}), (1, {"verify": "other"}), (1, {"check": FALSE}),
                              (-1, {"goal": "another criterion"}), (-1, {"status": "running"}), (0, {"status": "blocked"})):
            data = self.read()
            data["nodes"][node].update(changes)
            self.write(data)
            self.accept(folder, expected=1)
            self.write(original)
        for target in (folder / "attempt-1/check.out", folder / "assessment.json", folder / "definition.json", folder / "run.json",
                       self.project / noderun.report_path(TASK, "n1", folder.name)):
            before = target.read_bytes()
            target.write_bytes(b"{}")
            self.accept(folder, expected=1)
            target.write_bytes(before)
        (self.project / "src/a.py").write_text("changed after verification")
        self.accept(folder, expected=1)
        (self.project / "src/a.py").unlink()
        graphedit.edit(TASK, "n1", {"invalidate": True}, dirs=[self.directory])
        self.accept(folder, expected=1)

    def test_foreign_or_changed_claim_never_executes(self):
        original = noderun._edit

        def race(*args, **kw):
            data = self.read()
            data["nodes"][-1]["goal"] = "different"
            self.write(data)
            return original(*args, **kw)

        with mock.patch.object(noderun, "_edit", race):
            self.refused()
        self.assertFalse(self.runs())

    def test_abandoned_send_requires_reconciliation(self):
        class Interrupt(BaseException):
            pass

        def interrupt(index, call):
            if index == 2:
                raise Interrupt()

        with self.assertRaises(Interrupt):
            self.start(hook=interrupt)
        folder = self.runs()[0]
        ex = looprun.ScriptedExecutor([OK])
        self.assertEqual(looprun.resume(folder, wait=True, executor=ex), "paused")
        self.assertFalse(ex.calls)
        self.assertEqual(looprun.read_run(folder)["recoveries"][-1]["answer"], "unknown")
        self.refused()
        self.accept(folder, expected=1)

    def test_verdict_origin_must_be_the_judge_on_the_wire(self):
        class Wire(looprun.ScriptedExecutor):
            def _tree(self, *args, **kw):
                return None  # synthetic stream only, no backing database

            def attempt(self, **kw):
                self.calls.append(kw)
                session = kw["session"]
                worker = self.calls[0]["session"]
                text = (OK if kw["agent"] == JUDGE else EDIT)["text"]
                events = [{"type": kind, "sessionID": session, "part": {"sessionID": session, "messageID": "m", **part}}
                          for kind, part in (("text", {"text": text}), ("step_finish", {"cost": 0.15, "tokens": {"input": 1}}))]
                if kw["agent"] == JUDGE:
                    if case == "foreign":
                        for event in events:
                            event["sessionID"] = event["part"]["sessionID"] = worker
                    if case == "conflict":
                        events[0]["part"]["sessionID"] = worker
                    if case == "mixed":
                        events[0]["sessionID"] = events[0]["part"]["sessionID"] = worker
                    if case == "missing":
                        del events[0]["sessionID"], events[0]["part"]["sessionID"]
                stream = "\n".join(map(json.dumps, events))
                if case == "duplicate" and kw["agent"] == JUDGE:
                    stream = stream.replace('"sessionID":', f'"sessionID": "{worker}", "sessionID":', 1)
                return looprun.OpenCodeExecutor._result(self, session, "returned", 0, time.monotonic(), stream)

        for case in ("foreign", "conflict", "mixed", "missing", "duplicate", "own"):
            self.write(lane())
            with self.subTest(origin=case):
                ex = Wire([])
                ex._seen = {}
                run, line = noderun.run(TASK, "n1", directory=self.directory, wait=True, executor=ex)
                self.assertEqual(len(ex.calls), 2)
                self.assertEqual(line.startswith("passed-check "), case == "own", line)
                self.accept(looprun.run_dir(self.project, run), expected=0 if case == "own" else 1)
            self.clear_history()

    def test_uncertain_check_requires_explicit_redo(self):
        class PowerLoss(BaseException):
            pass

        self.write(lane(check=python_command("import os; open(os.environ['NODE_TEST_COUNT'], 'a').write('x')")))
        count = Path(os.environ["NODE_TEST_COUNT"])
        real = looprun.run_check

        def crash(*args):
            self.assertEqual(real(*args)["exit"], 0)
            raise PowerLoss()

        with mock.patch.object(looprun, "run_check", crash), self.assertRaises(PowerLoss):
            self.start()
        folder = self.runs()[0]
        self.assertEqual(count.read_text(), "x")
        ex = looprun.ScriptedExecutor([OK])
        for _ in range(2):
            self.assertEqual(looprun.resume(folder, wait=True, executor=ex), "paused")
            self.assertEqual(count.read_text(), "x")
            self.assertFalse(ex.calls)
        with self.assertRaises(looprun.LoopError):
            looprun.resume(folder, choice="accept", wait=True, executor=ex)
        self.assertEqual(looprun.resume(folder, choice="redo", wait=True, executor=ex), "passed")
        self.assertEqual(count.read_text(), "xx")
        self.assertEqual([c["agent"] for c in ex.calls], [JUDGE])
        self.assertEqual(self.cli("status")[0], 0)
        self.accept(folder)

    def test_explicit_artifact_scope_outside_snapshot_is_pinned(self):
        name = f".opencode/artifacts/{TASK}/n1/r1/result.md"
        target = self.project / name
        target.parent.mkdir(parents=True)
        self.write(lane(scope=[name]))
        folder, line, _ = self.start(hook=lambda i, _: target.write_text("tested") if i == 1 else None)
        self.assertTrue(line.startswith("passed-check "), line)
        target.write_text("not tested")
        self.accept(folder, expected=1)
        target.write_text("tested")
        self.accept(folder)

    def test_directory_scope_inside_ignored_tree_pins_the_entire_tree(self):
        name = f".opencode/artifacts/{TASK}/n1/r2"
        root = self.project / name
        nested = root / "detail"
        nested.mkdir(parents=True)
        file = nested / "answer"
        file.write_text("tested")
        self.write(lane(scope=[name]))
        folder, line, _ = self.start()
        self.assertTrue(line.startswith("passed-check "), line)
        file.rename(root / "answer")
        self.accept(folder, expected=1)
        (root / "answer").rename(file)
        self.accept(folder)

    def test_python_discovery_does_not_change_checked_trees(self):
        checks = self.project / "tests"
        checks.mkdir()
        (self.project / "src/a.py").write_text("value = 42")
        test = checks / "test_ok.py"
        test.write_text("import unittest, src.a\nclass Ok(unittest.TestCase):\n def test_import(self): self.assertEqual(src.a.value, 42)")
        self.write(lane(scope=["src/"], check=f'"{Path(sys.executable).as_posix()}" -m unittest discover -s tests'))
        with mock.patch.dict(os.environ):
            for key in ("PYTHONDONTWRITEBYTECODE", "PYTHONPYCACHEPREFIX"):
                os.environ.pop(key, None)
            folder, line, ex = self.start()
        self.assertTrue(line.startswith("passed-check "), line)
        self.assertEqual(len(ex.by_agent(JUDGE)), 1)
        self.assertIn("Ran 1 test", (folder / "attempt-1/check.out").read_text())
        checked = test.read_bytes()
        test.write_text("pass")
        self.accept(folder, expected=1)
        test.write_bytes(checked)
        self.accept(folder)

    def test_python_in_agent_turns_does_not_change_checked_trees(self):
        (self.project / "src/a.py").write_text("value = 42")
        (self.project / "src/b.py").write_text("value = 7")
        self.write(lane(scope=["src/"]))

        class Importing(looprun.ScriptedExecutor):
            # Like a real host: the turn's tools inherit the environment the controller hands over.
            def attempt(self, **kw):
                module = "src.a" if kw["agent"] == WORK else "src.b"  # the verifier's import comes after the check
                subprocess.run([sys.executable, "-c", f"import {module}"], cwd=kw["cwd"], env=kw["env"], check=True)
                return super().attempt(**kw)

        with mock.patch.dict(os.environ):
            for key in ("PYTHONDONTWRITEBYTECODE", "PYTHONPYCACHEPREFIX"):
                os.environ.pop(key, None)
            ex = Importing([EDIT, OK])
            run, line = noderun.run(TASK, "n1", directory=self.directory, wait=True, executor=ex)
        self.assertTrue(line.startswith("passed-check "), line)
        self.assertEqual([c["agent"] for c in ex.calls], [WORK, JUDGE])
        self.assertFalse(list(self.project.rglob("__pycache__")))
        self.accept(looprun.run_dir(self.project, run))

    def test_explicit_cache_file_is_still_checked(self):
        name = "src/__pycache__/explicit.pyc"
        cache = self.project / name
        cache.parent.mkdir()
        cache.write_bytes(b"declared")
        self.write(lane(scope=[name]))
        folder, _, _ = self.start()
        cache.write_bytes(b"changed")
        self.accept(folder, expected=1)
        cache.write_bytes(b"declared")
        self.accept(folder)

    def test_worker_artifact_directory_accepts_only_its_own_report(self):
        for case in ("empty", "written"):
            name = f".opencode/artifacts/{TASK}/n1"
            root = self.project / name
            self.write(lane(scope=[name]))

            def deliver(index, call):
                if index == 1 and case == "written":
                    root.mkdir(parents=True, exist_ok=True)
                    (root / "answer.md").write_text("reviewed")

            with self.subTest(case=case):
                folder, line, _ = self.start(hook=deliver)
                self.assertTrue(line.startswith("passed-check "), line)
                report = self.project / noderun.report_path(TASK, "n1", folder.name)
                original = report.read_bytes()
                report.write_text("rewritten")
                self.accept(folder, expected=1)
                report.write_bytes(original)
                other = root / "node-run-other.md"
                other.write_text("unreviewed")
                self.accept(folder, expected=1)
                other.unlink()
                self.accept(folder)
            self.clear_history()

    def test_another_writer_cannot_acquire_an_alias_after_claim(self):
        data = lane()
        data["nodes"].append(dict(data["nodes"][1], id="n3", scope=["alias/a.py"]))
        self.write(data)
        folder, _, ex = self.start(hook=lambda *_: (self.project / "alias").symlink_to(self.project / "src", target_is_directory=True))
        self.assertFalse(ex.by_agent(JUDGE))
        self.accept(folder, expected=1)

    def test_alias_and_pattern_owners_are_refused_before_either_worker(self):
        (self.project / "alias").symlink_to(self.project / "src", target_is_directory=True)
        for scope in ("alias/a.py", "src/*.py", "SRC/A.py", "SRC"):
            data = lane()
            data["nodes"] += [dict(data["nodes"][1], id="n3", scope=[scope]),
                              dict(data["nodes"][-1], id="v3", depends_on=["n3"], feedback_to=["n3"])]
            self.write(data)
            for worker in ("n1", "n3"):
                with self.subTest(scope=scope, worker=worker):
                    self.refused(node=worker)
            self.assertFalse(self.runs())

    def test_conflicting_policy_keys_never_grant_permission(self):
        preset = self.config / setups.POLICY_FILE
        private = setups._session_file(self.config, "synthetic")
        private.parent.mkdir(exist_ok=True)
        with mock.patch.dict(os.environ, {"OPENCODE_SESSION_ID": "synthetic"}):
            for path, text in ((preset, '{"version":1,"presets":{"normal":"solo","normal":"standard"}}'),
                               (private, '{"version":1,"profile":"solo","profile":"standard"}')):
                with self.subTest(record=path.name):
                    path.write_text(text)
                    try:
                        self.refused()
                    finally:
                        path.unlink()
        self.assertFalse(self.runs())

    def test_ambiguous_project_preset_never_selects_the_roster(self):
        folder = self.project / ".opencode"
        folder.mkdir(exist_ok=True)
        jsonc, plain = folder / "oh-my-opencode-slim.jsonc", folder / "oh-my-opencode-slim.json"
        for path, text in ((plain, '{"preset": "missing", "preset": "normal"}'),
                           (jsonc, '{\n // same key twice\n "preset": "missing",\n "preset": "normal",\n}'),
                           (plain, '{"preset": "missing",'), (plain, '{"preset": 7}')):
            with self.subTest(text=text):
                path.write_text(text)
                try:
                    self.refused()
                    self.assertFalse(self.runs())
                    with mock.patch.dict(os.environ, {setups.ENV: "normal"}):  # the environment wins, as in OpenCode
                        self.assertTrue(pairedrun.authorize(self.read(), self.project, [WORK, JUDGE]))
                finally:
                    path.unlink()
        jsonc.write_text('{\n // a valid project preset\n "preset": "normal",\n}')
        folder, line, _ = self.start()
        self.assertTrue(line.startswith("passed-check "), line)
        self.accept(folder)
        self.clear_history()
        self.write(lane())
        # every guard reads it again: no verifier send once it turns ambiguous mid-run
        folder, line, ex = self.start(hook=lambda *args: jsonc.write_text('{"preset": "normal", "preset": "normal"}'))
        self.assertEqual(len(ex.calls), 1)
        self.assertTrue(line.startswith("blocked "), line)
        self.accept(folder, expected=1)

    def edit(self, node, **change):
        graphedit.edit(TASK, node, change, dirs=[self.directory])

    def manual(self, node, session, revision):
        self.edit(node, status="running", session=session, attempts="+1", invalidate=revision > 1)
        if node == "v1":
            self.edit(node, status="returned", verdict="confirmed", evidence=f"checked r{revision}")
        self.edit(node, status="passed", evidence=f"accepted r{revision}")

    def downstream(self):
        data = lane()
        data["nodes"][2].update(check=TRUE, scope=["src/b.py"], budget={"cost": 1, "attempts": 3})
        data["nodes"].append(dict(data["nodes"][-1], id="v2", goal="Audit B", depends_on=["n2"], feedback_to=["n2"]))
        self.write(data)

    def test_producer_accepted_without_a_pair_receipt_uses_revision_pins(self):
        for case in ("check-only", "reworked", "pair-replaced"):
            self.downstream()
            data = self.read()
            source = self.project / "src/a.py"
            source.write_text("reviewed")
            data["nodes"][1]["artifacts"] = [{"id": "out", "revision": 1, "path": "src/a.py"}]
            data["nodes"][2].update(depends_on=["n1", "v1"], inputs=[{"from": "n1", "artifact": "out", "revision": 1}])
            if case == "check-only":
                del data["nodes"][3]  # n1 has no companion gate: an ordinary check-only run
                data["nodes"][2]["depends_on"] = ["n1"]
            self.write(data)
            with self.subTest(case=case):
                if case == "check-only":
                    folder, line, ex = self.start([EDIT])
                    self.assertFalse(ex.by_agent(JUDGE), line)
                    self.assertNotIn("pair_sha256", looprun.read_run(folder))
                    self.assertEqual(self.node()["status"], "returned")
                    self.edit("n1", status="passed", evidence="Accepted the check-only run by hand")
                    self.assertEqual(self.node()["loop_run"], folder.name)
                else:
                    self.accept(self.start()[0])
                    if case == "reworked":
                        source.write_text("reworked")
                        self.manual("n1", self.node()["session"], 2)
                        self.manual("v1", "ses_fresh", 2)
                        self.assertTrue(self.node()["loop_run"])  # still names the superseded pair run
                    else:
                        source.write_text("replaced")
                pins = brief.resolve_pins(self.read(), self.node("n2"))
                released = case != "pair-replaced"
                self.assertEqual(pairedrun.producer_outputs_current(self.read(), pins, self.project), released)
                self.assertEqual(self.check_graph(history=True)[0], 0)
                if released:
                    self.accept(self.start(node="n2")[0], "n2")
                else:
                    self.refused(node="n2")
                    self.assertFalse(self.node("n2").get("spent"))
            self.clear_history()

    def test_graph_ready_tracks_acceptance_and_a_fresh_gate_after_rework(self):
        def ready(*expected):
            out = io.StringIO()
            before = self.path.read_bytes()
            with contextlib.redirect_stdout(out), mock.patch.object(sources, "_read_checked", return_value=(None, [])):
                code = graphedit.main(["ready", TASK, "--dir", str(self.directory), "--json"])
            self.assertEqual(code, 0, out.getvalue())
            self.assertEqual(before, self.path.read_bytes())
            doc = json.loads(out.getvalue())
            self.assertEqual(doc["ready"], list(expected), doc)
            return {row["id"]: row for row in doc["nodes"]}

        self.downstream()
        self.assertEqual(ready("n1")["n1"]["verifier"], "v1")
        script = self.project / "turns.json"
        script.write_text(json.dumps([EDIT, NO, EDIT, OK]))
        self.assertEqual(self.cli("run", "--executor", "scripted:" + str(script), "--wait")[0], 0)
        self.assertEqual(ready()["n1"]["reason"], "awaiting-acceptance")
        self.accept(self.runs()[0])
        self.assertEqual(ready("n2")["v1"]["action"], "done")
        self.manual("n1", self.node()["session"], 2)
        self.assertEqual(ready()["v1"]["reason"], "stale-verification")
        self.refused(node="n2")
        self.manual("v1", "ses_fresh", 2)
        self.assertEqual(ready("n2")["n2"]["verifier"], "v2")
        second, _, ex = self.start(node="n2")
        self.assertEqual([turn["agent"] for turn in ex.calls], [WORK, JUDGE])
        self.assertEqual(ready()["n2"]["action"], "review")
        self.accept(second, "n2")
        self.assertEqual(ready()["v2"]["action"], "done")
        self.assertEqual(self.check_graph(history=True)[0], 0)

    def test_prerequisites_require_current_independent_evaluations(self):
        for case in ("current", "waiting", "reopened", "reworked", "shared", "reverified"):
            self.downstream()
            with self.subTest(case=case):
                if case in ("shared", "reverified"):
                    self.manual("n1", "ses_a", 1)
                    self.manual("v1", "ses_a" if case == "shared" else "ses_v", 1)
                    if case == "reverified":
                        self.manual("n1", "ses_a", 2)
                        self.manual("v1", "ses_v", 2)
                else:
                    first = self.start()[0]
                    if case != "waiting":
                        self.accept(first)
                    if case == "reopened":
                        self.edit("n1", invalidate=True)
                    if case == "reworked":
                        self.manual("n1", self.node()["session"], 2)
                self.assertEqual(self.check_graph(history=True)[0], 0)
                if case in ("current", "reverified"):
                    self.accept(self.start(node="n2")[0], "n2")
                else:
                    self.refused(node="n2")
                    self.assertFalse(self.node("n2").get("spent"))
                self.assertEqual(self.check_graph(history=True)[0], 0)
            self.clear_history()

    def test_prerequisite_authority_is_pinned_during_and_after_the_run(self):
        for case in ("during", "after-return", "fresh-replacement", "distant-ancestor"):
            self.downstream()
            self.accept(self.start()[0])

            def rework(i, call):
                if i == 1:
                    self.manual("n1", self.node()["session"], 2)

            with self.subTest(case=case):
                folder, _, ex = self.start(node="n2", hook=rework if case == "during" else None)
                if case == "during":
                    self.assertFalse(ex.by_agent(JUDGE))
                elif case == "distant-ancestor":
                    self.edit("n0", evidence="replaced evidence", note="different input authority")
                elif case == "fresh-replacement":
                    # No node field changed; the evaluation chronology alone changed.
                    self.edit("v1", kind="evaluated", note="reconfirmed")
                else:
                    rework(1, None)
                self.assertEqual(self.check_graph(history=True)[0], 0)
                self.accept(folder, "n2", expected=1)
            self.clear_history()

    def test_unresolved_delivery_blocks_claim_including_under_lock(self):
        for event in ("dispatched", "attempt", "retried", "race"):
            self.write(lane())
            if event == "retried":
                self.edit("n1", status="running", attempts="+1")
                self.edit("n1", status="failed", failure_kind="code", evidence="failed")
            original = noderun._edit

            def race(*args, **kw):
                if kw.get("strict"):
                    self.edit("n1", kind="dispatched", note="sent just before claim")
                return original(*args, **kw)

            with self.subTest(event=event):
                if event == "race":
                    with mock.patch.object(noderun, "_edit", race):
                        self.refused()
                else:
                    self.edit("n1", kind=event, note="sent; no receipt yet")
                    self.refused()
                self.assertFalse(self.node().get("loop_run"))
                self.assertFalse(self.node().get("spent"))
                self.assertEqual(self.check_graph(history=True)[0], 0)
            self.clear_history()

    def test_prior_activity_requires_a_matching_completion_receipt(self):
        for row, event in (({"attempts": 1}, None), ({"status": "blocked", "evidence": "held"}, "dispatched"),
                           ({"status": "failed", "evidence": "rejected", "failure_kind": "code", "attempts": 1}, "attempt")):
            self.write(lane(**row))
            with self.subTest(event=event):
                if event:
                    self.edit("n1", kind=event, note="sent; no receipt")
                self.refused()
            self.clear_history()
        self.write(lane(budget={"cost": 1, "attempts": 1}))
        self.assertTrue(self.start([EDIT, NO])[1].startswith("failed "))
        self.edit("n1", kind="attempt", note="sent; no receipt")
        self.refused(attempts=2, raise_budget=True)

    def test_own_progress_is_not_mistaken_for_another_attempt(self):
        updated = threading.Event()
        original = noderun._edit

        def record(path, node_id, change, *args, **kw):
            result = original(path, node_id, change, *args, **kw)
            if not change.get("status") and change.get("attempts") == "1":
                updated.set()
            return result

        def wait(index, call):
            if index == 1:
                self.assertTrue(updated.wait(5))

        with mock.patch.object(noderun, "_edit", record), mock.patch.object(noderun, "POLL", 0.01):
            folder, _, ex = self.start([EDIT, NO, EDIT, OK], hook=wait)
        self.assertTrue(updated.is_set())
        self.assertIn(("n1", "attempt"), self.events())
        self.assertEqual(len(ex.calls), 4)
        self.accept(folder)

    def test_newer_send_fences_active_driver_and_acceptance(self):
        for event in ("dispatched", "attempt", "retried"):
            for active in (True, False):
                self.write(lane())

                def send(i, call):
                    if i == 1:
                        self.edit("n1", kind=event, note="new delivery")

                with self.subTest(event=event, active=active):
                    folder, _, ex = self.start(hook=send if active else None)
                    if active:
                        self.assertFalse(ex.by_agent(JUDGE))
                    else:
                        send(1, None)
                    self.accept(folder, expected=1)
                self.clear_history()

    def test_upstream_input_files_remain_authoritative_through_acceptance(self):
        for case in ("missing", "changed", "undeclared", "claim", "during", "removed-after", "changed-after", "current"):
            self.downstream()
            data = self.read()
            data["nodes"][0].update(scope=["src/source"], artifacts=[{"id": "source", "path": "src/source", "revision": 1}])
            data["nodes"][1]["inputs"] = [{"from": "n0", "artifact": "source", "revision": 1}]
            self.write(data)
            source = self.project / "src/source"
            source.write_text("tested input")
            self.accept(self.start()[0])
            original = noderun._edit

            def race(*args, **kw):
                if kw.get("strict"):
                    source.unlink()
                return original(*args, **kw)

            with self.subTest(case=case):
                if case in ("missing", "changed", "undeclared", "claim"):
                    if case == "claim":
                        with mock.patch.object(noderun, "_edit", race):
                            self.refused(node="n2")
                    else:
                        if case == "changed":
                            source.write_text("replacement")
                        elif case == "undeclared":
                            data = self.read()
                            del data["nodes"][1]["inputs"]
                            self.write(data)
                        else:
                            source.unlink()
                        self.refused(node="n2")
                    self.assertFalse(self.node("n2").get("spent"))
                else:
                    folder, _, ex = self.start(node="n2", hook=lambda i, _: source.unlink() if i == 1 and case == "during" else None)
                    if case == "during":
                        self.assertEqual([c["agent"] for c in ex.calls], [WORK])
                    elif case == "removed-after":
                        source.unlink()
                    elif case == "changed-after":
                        source.write_text("replacement")
                    self.accept(folder, "n2", expected=0 if case == "current" else 1)
            self.clear_history()

    def test_consumed_outputs_must_match_the_accepted_producer(self):
        cases = ["replaced", "revision", "no-run", "edited-run", "other-output", "current"]
        if os.name != "nt":
            cases.append("mode")
        for case in cases:
            self.downstream()
            data = self.read()
            source = self.project / "src/a.py"
            other = self.project / "src/extra"
            source.write_text("reviewed")
            source.chmod(0o644)
            other.write_text("other")
            data["nodes"][1].update(scope=["src/a.py", "src/extra"], artifacts=[
                {"id": "out", "revision": 1, "path": "src/a.py"}, {"id": "other", "revision": 1, "path": "src/extra"}])
            data["nodes"][2].update(depends_on=["n1", "v1"], inputs=[{"from": "n1", "artifact": "out", "revision": 1}])
            self.write(data)
            folder = self.start()[0]
            self.accept(folder)
            with self.subTest(case=case):
                if case == "replaced":
                    source.write_text("replaced")
                elif case == "mode":
                    source.chmod(0o755)
                elif case == "revision":
                    data = self.read()
                    data["nodes"][1]["artifacts"][0]["revision"] = data["nodes"][2]["inputs"][0]["revision"] = 2
                    self.write(data)
                elif case == "no-run":
                    data = self.read()
                    del data["nodes"][1]["loop_run"]
                    self.write(data)
                    source.write_text("replaced")
                elif case == "edited-run":
                    state = looprun.read_run(folder)
                    state["attempts"][-1]["work_sha256"] = "0" * 64
                    (folder / "run.json").write_bytes(looprun._json(state))
                elif case == "other-output":
                    other.write_text("unconsumed")
                current = case in ("other-output", "current")
                if not current:
                    self.refused(node="n2")
                    self.assertFalse(self.node("n2").get("spent"))
                before = self.path.read_bytes()
                pins = brief.resolve_pins(self.read(), self.node("n2"))
                with mock.patch.object(pairedrun, "authorize", side_effect=AssertionError("policy read")):
                    self.assertEqual(pairedrun.producer_outputs_current(self.read(), pins, self.project), current)
                self.assertEqual(self.path.read_bytes(), before)
                if current:
                    self.accept(self.start(node="n2")[0], "n2")
            self.clear_history()

    def test_claude_pair_requires_a_session_bound_result(self):
        exe = self.project / "unused"
        exe.touch()
        for case in ("worker", "missing", "mixed", "foreign-init", "duplicate", "own"):
            self.write(lane())
            assigned = []

            def popen(cmd, **kwargs):
                sid = cmd[cmd.index("--session-id") + 1]
                assigned.append(sid)
                judge = cmd[cmd.index("--agent") + 1] == JUDGE
                result = dict(type="result", subtype="success", result=(OK if judge else EDIT)["text"], is_error=False, total_cost_usd=0.15)
                if not judge or case != "missing":
                    result["session_id"] = assigned[0] if judge and case in ("worker", "mixed") else sid
                wire = json.dumps(result)
                if judge and case in ("mixed", "foreign-init"):
                    wire = json.dumps(dict(type="system", session_id=assigned[0] if case == "foreign-init" else sid)) + "\n" + wire
                if judge and case == "duplicate":
                    wire = wire.replace('"session_id":', f'"session_id": "{assigned[0]}", "session_id":', 1)
                proc = mock.Mock(returncode=0)
                proc.communicate.return_value = (wire, "")
                return proc

            with self.subTest(case=case), mock.patch.object(claudecode, "subprocess", mock.Mock(PIPE=subprocess.PIPE, Popen=popen)), \
                    mock.patch.object(claudecode, "transcript_path", return_value=None):
                code, line = self.cli("run", "--wait", "--host", "claude", "--executable", str(exe))
                self.assertEqual(len(assigned), 2)
                self.assertEqual(len(set(assigned)), 2)
                self.assertEqual(code == 0, case == "own", line)
                self.accept(looprun.run_dir(self.project, self.node()["loop_run"]), expected=0 if case == "own" else 1)
            self.clear_history()

    def test_an_unproven_executor_result_is_not_a_judge_receipt(self):
        class Unknown(looprun.ScriptedExecutor):
            def attempt(self, **kw):
                result = super().attempt(**kw)
                if kw["agent"] == JUDGE:
                    result.pop("verified_origin", None)
                return result

        ex = Unknown([EDIT, OK, OK])
        run, line = noderun.run(TASK, "n1", directory=self.directory, wait=True, executor=ex)
        self.assertEqual(len(ex.calls), 2)
        self.assertTrue(line.startswith("blocked "), line)
        self.accept(looprun.run_dir(self.project, run), expected=1)

    def test_permission_drift_fences_scoped_work_and_check_inputs(self):
        if os.name == "nt":
            self.skipTest("requires POSIX execute permissions")
        for case in ("scoped-during", "scoped-return", "check-before", "check-return", "unchanged"):
            # For scoped-only coverage, do not give _watched a literal path.
            target = self.project / ("check.sh" if case.startswith("check") else "src/a.py")
            target.write_text("#!/bin/sh\nexit 0\n")
            target.chmod(0o755)
            self.write(lane(check="test -x check.sh" if case.startswith("check") else 'file=s; test -x "${file}rc/a.py"'))

            def chmod(i, call):
                if (i == 1 and case == "check-before") or (i == 2 and case == "scoped-during"):
                    target.chmod(0o644)

            with self.subTest(case=case), mock.patch.object(looprun, "run_check", wraps=looprun.run_check) as check:
                folder, _, ex = self.start(hook=chmod)
                if case == "check-before":
                    self.assertEqual(check.call_count, 0)
                    self.assertEqual(len(ex.calls), 1)
                elif case.endswith("return"):
                    target.chmod(0o644)
                self.accept(folder, expected=0 if case == "unchanged" else 1)
            self.clear_history()

    def test_watched_directory_permission_is_a_check_input(self):
        if os.name == "nt":
            self.skipTest("requires POSIX directory permissions")
        watched = self.project / "evaluator"
        watched.mkdir()
        watched.chmod(0o755)
        self.write(lane(check="test -x evaluator"))
        folder, line, _ = self.start()
        self.assertTrue(line.startswith("passed-check "), line)
        watched.chmod(0o700)
        self.accept(folder, expected=1)
        watched.chmod(0o755)
        self.accept(folder)
