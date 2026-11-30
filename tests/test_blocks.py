"""Blocks (agentgraph.blocks): a loop body built from control blocks, repeated until the check passes. Every test runs on the
scripted executor with real check scripts in temp folders; no test starts a host CLI."""
import contextlib
import io
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from agentgraph import blocks, looprun
from tests import shellskip


def sh_or(text: str) -> str:
    """The few checks these tests use, as sh where there is one and the same in Python where there is not."""
    if text == "true":
        return shellskip.sh_or("true", "pass")
    if text == "false":
        return shellskip.sh_or("false", "import sys; sys.exit(1)")
    name = text.removeprefix("test -f ")
    return shellskip.sh_or(text, f"import os, sys; sys.exit(0 if os.path.exists('{name}') else 1)")

PASS = "Looks right.\nVERDICT: PASS"
FAIL = "The header is missing.\nVERDICT: FAIL"


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.structure = self.tmp / "structure"
        (self.structure / "30-build").mkdir(parents=True)
        for name in ("worker", "reviewer", "verifier", "hard", "a", "b", "c"):
            (self.structure / "30-build" / f"{name}.md").write_text(f"{name}.\n")
        (self.structure / "flows").mkdir()
        (self.structure / "flows" / "main.md").write_text("path: worker -> worker\n\nMain.\n")
        (self.structure / "flows" / "duo.md").write_text("path: worker -> reviewer -> worker\n\nDuo.\n")
        (self.structure / "flows" / "fix.md").write_text("path: hard -> hard\n\nFix and verify.\n")
        (self.structure / "flows" / "other.md").write_text("path: a -> a\n\nOther.\n")
        self.project = self.tmp / "project"
        self.project.mkdir()

    def program(self, body, flow="main", check=None, attempts=3, **extra) -> dict:
        out = {"version": 1, "flow": flow, "repeat": {"attempts": attempts, **({"until": extra.pop("until")} if "until" in extra else {})}, "body": body, **extra}
        if check is not None:
            out["check"] = {"command": check, "timeout": 20}
        return out

    def save(self, body, flow="main", **kw) -> dict:
        program = self.program(body, flow, **kw)
        blocks.save(self.structure, flow, program)
        return program

    def go(self, flow, script, goal="Write report.md."):
        executor = script if isinstance(script, looprun.ScriptedExecutor) else looprun.ScriptedExecutor(script)
        run = blocks.start(self.project, flow, structure=self.structure, goal=goal, executor=executor, wait=True)
        folder = blocks.run_dir(self.project, run)
        return blocks.read_run(folder), executor, folder

    def kinds(self, state):
        return [(s["kind"], s.get("agent") or s.get("flow") or s.get("command"), s["outcome"]) for s in state["steps"]]


class Validation(Base):
    def refuse(self, program, words, flow="main"):
        with self.assertRaises(looprun.LoopError) as caught:
            blocks.save(self.structure, flow, program)
        self.assertIn(words, str(caught.exception))

    def test_unknown_key_and_kind(self):
        self.refuse(self.program([{"kind": "agent", "agent": "worker", "task": "x", "colour": "red"}]), "unknown key 'colour'")
        self.refuse(self.program([{"kind": "goto"}]), "kind must be one of")

    def test_until_check_needs_a_check(self):
        self.refuse(self.program([{"kind": "agent", "agent": "worker", "task": "x"}], until="check"), "no check is saved")

    def test_placeholders(self):
        self.refuse(self.program([{"kind": "agent", "agent": "worker", "task": "fix {file}"}]), "{file} is not a name here")
        ok = self.program([{"kind": "for_each", "items": ["a.py"], "as": "file", "body": [{"kind": "agent", "agent": "worker", "task": "fix {file} for {goal}, {{literal}}"}]}])
        blocks.save(self.structure, "main", ok)
        self.assertEqual(blocks.render("fix {file} {{x}}", {"file": "a.py"}), "fix a.py {x}")

    def test_branch_target_must_come_earlier(self):
        self.refuse(self.program([{"kind": "branch", "if": {"block": "later", "is": "fail"}, "then": [{"kind": "check", "command": "true"}]},
                                  {"kind": "check", "id": "later", "command": "true"}]), "not the id of an earlier block")

    def test_ids_unique_and_ladder_order(self):
        self.refuse(self.program([{"kind": "check", "id": "x", "command": "true"}, {"kind": "check", "id": "x", "command": "true"}]), "used twice")
        self.refuse(self.program([{"kind": "escalate", "ladder": [{"after": 1, "body": [{"kind": "check", "command": "true"}]}]}]), "ladder[0].after must be 0")
        self.refuse(self.program([{"kind": "escalate", "ladder": [{"after": 0, "body": [{"kind": "check", "command": "true"}]},
                                                                  {"after": 0, "body": [{"kind": "check", "command": "true"}]}]}]), "more than the rung before")

    def test_unknown_agent(self):
        self.refuse(self.program([{"kind": "agent", "agent": "ghost", "task": "x"}]), "'ghost' is not in the structure")

    def test_parallel_needs_two_lanes(self):
        self.refuse(self.program([{"kind": "parallel", "lanes": [[{"kind": "check", "command": "true"}]]}]), "2 to 8 lanes")

    def test_call_cycle_refused(self):
        blocks.save(self.structure, "other", self.program([{"kind": "check", "command": "true"}], flow="other"))
        blocks.save(self.structure, "main", self.program([{"kind": "call", "flow": "other"}]))
        # other now calls main, which calls other: refused
        self.refuse(self.program([{"kind": "call", "flow": "main"}], flow="other"), "comes back to other", flow="other")

    def test_call_needs_blocks_or_loop(self):
        self.refuse(self.program([{"kind": "call", "flow": "fix"}]), "neither saved blocks nor a saved loop")

    def test_starter_from_drawing(self):
        program = blocks.starter(["worker", "reviewer", "worker"], check="test -f report.md", flow="duo")
        blocks.save(self.structure, "duo", program)
        saved = blocks.load(self.structure, "duo")
        self.assertEqual([(b["agent"], b["verdict"]) for b in saved["body"]], [("worker", False), ("reviewer", True)])
        self.assertEqual(saved["repeat"]["until"], "check")


class Runs(Base):
    def test_repeats_until_the_check_passes(self):
        check = sh_or("test -f done.txt")
        self.save([{"kind": "agent", "agent": "worker", "task": "Do it: {goal}"}], check=check)
        hook = lambda n, call: (self.project / "done.txt").write_text("x") if n == 2 else None
        state, ex, folder = self.go("main", looprun.ScriptedExecutor({"worker": [{"text": "1"}, {"text": "2"}]}, hook=hook))
        self.assertEqual(state["status"], "passed")
        self.assertEqual([a["outcome"] for a in state["attempts"]], ["fail", "pass"])
        second = ex.by_agent("worker")[1]
        self.assertIn("What failed in attempt 1", second["message"])
        self.assertIn("Do it: Write report.md.", second["message"])
        self.assertEqual(ex.sessions("worker")[0], ex.sessions("worker")[1])  # reuse keeps the block's session across attempts
        self.assertFalse(second["first"])

    def test_attempt_limit(self):
        self.save([{"kind": "agent", "agent": "worker", "task": "x"}], check=sh_or("false"), attempts=2)
        state, ex, _ = self.go("main", {"worker": []})
        self.assertEqual(state["status"], "failed")
        self.assertEqual(len(ex.calls), 2)

    def test_judge_fail_skips_check_and_feeds_back(self):
        self.save([{"kind": "agent", "agent": "worker", "task": "work"}, {"kind": "agent", "agent": "reviewer", "task": "judge", "verdict": True, "session": "fresh"}],
                  check=sh_or("true"))
        state, ex, _ = self.go("main", {"worker": [{}, {}], "reviewer": [{"text": FAIL}, {"text": PASS}]})
        self.assertEqual(state["status"], "passed")
        self.assertEqual([k for k in self.kinds(state) if k[0] == "check"], [("check", sh_or("true"), "pass")])
        self.assertIn("The header is missing.", ex.by_agent("worker")[1]["message"])
        self.assertNotEqual(*ex.sessions("reviewer"))

    def test_branch_on_last(self):
        self.save([{"kind": "check", "command": sh_or("false"), "keep_going": True},
                   {"kind": "branch", "if": {"last": "fail"}, "then": [{"kind": "agent", "agent": "hard", "task": "rescue"}],
                    "else": [{"kind": "agent", "agent": "worker", "task": "normal"}]}], attempts=1)
        state, ex, _ = self.go("main", {})
        self.assertEqual(state["status"], "passed")
        self.assertEqual([c["agent"] for c in ex.calls], ["hard"])

    def test_branch_on_block_id(self):
        self.save([{"kind": "check", "id": "tests", "command": sh_or("true")},
                   {"kind": "branch", "if": {"block": "tests", "is": "fail"}, "then": [{"kind": "agent", "agent": "hard", "task": "x"}],
                    "else": [{"kind": "agent", "agent": "worker", "task": "y"}]}], attempts=1)
        _, ex, _ = self.go("main", {})
        self.assertEqual([c["agent"] for c in ex.calls], ["worker"])

    def test_failure_ends_sequence(self):
        self.save([{"kind": "agent", "agent": "worker", "task": "x"}, {"kind": "agent", "agent": "reviewer", "task": "y"}], attempts=1)
        state, ex, _ = self.go("main", {"worker": [{"error": "boom"}]})
        self.assertEqual(state["status"], "failed")
        self.assertEqual([c["agent"] for c in ex.calls], ["worker"])

    def test_parallel_runs_at_once_and_joins(self):
        both = threading.Barrier(2, timeout=5)
        self.save([{"kind": "parallel", "join": "all", "lanes": [[{"kind": "agent", "agent": "a", "task": "left"}], [{"kind": "agent", "agent": "b", "task": "right"}]]}], attempts=1)
        hook = lambda n, call: both.wait()  # each lane waits for the other: only lanes that run at once get past it
        state, ex, _ = self.go("main", looprun.ScriptedExecutor({"a": [{}], "b": [{}]}, hook=hook))
        self.assertEqual(state["status"], "passed")
        self.assertEqual(sorted(c["agent"] for c in ex.calls), ["a", "b"])

    def test_parallel_join_any_and_all(self):
        lanes = [[{"kind": "agent", "agent": "a", "task": "l"}], [{"kind": "agent", "agent": "b", "task": "r"}]]
        self.save([{"kind": "parallel", "join": "any", "lanes": lanes}], attempts=1)
        self.assertEqual(self.go("main", {"a": [{"error": "x"}], "b": [{}]})[0]["status"], "passed")
        self.save([{"kind": "parallel", "join": "all", "lanes": lanes}], attempts=1)
        self.assertEqual(self.go("main", {"a": [{"error": "x"}], "b": [{}]})[0]["status"], "failed")

    def test_for_each_items(self):
        self.save([{"kind": "for_each", "items": ["a.py", "b.py"], "as": "file", "body": [{"kind": "agent", "agent": "worker", "task": "fix {file}"}]}], attempts=1)
        state, ex, _ = self.go("main", {})
        self.assertEqual(state["status"], "passed")
        self.assertEqual([c["message"].count(f"fix {f}") for c, f in zip(ex.calls, ["a.py", "b.py"])], [1, 1])
        self.assertNotEqual(*ex.sessions("worker"))  # one session per item

    def test_for_each_all_stops_at_first_failure(self):
        self.save([{"kind": "for_each", "items": ["1", "2", "3"], "body": [{"kind": "agent", "agent": "worker", "task": "{item}"}]}], attempts=1)
        state, ex, _ = self.go("main", {"worker": [{}, {"error": "no"}, {}]})
        self.assertEqual(state["status"], "failed")
        self.assertEqual(len(ex.calls), 2)

    def test_for_each_parallel(self):
        self.save([{"kind": "for_each", "parallel": True, "items": ["1", "2", "3"], "body": [{"kind": "check", "command": sh_or("true")}]}], attempts=1)
        state, _, _ = self.go("main", {})
        self.assertEqual(state["status"], "passed")
        self.assertEqual(sum(1 for s in state["steps"] if s["kind"] == "check"), 3)

    def test_escalate_after_two_failures(self):
        self.save([{"kind": "escalate", "ladder": [{"after": 0, "body": [{"kind": "agent", "agent": "worker", "task": "try"}]},
                                                   {"after": 2, "body": [{"kind": "agent", "agent": "hard", "task": "take over"}]}]}],
                  check=sh_or("test -f done.txt"), attempts=4)
        hook = lambda n, call: (self.project / "done.txt").write_text("x") if call["agent"] == "hard" else None
        state, ex, _ = self.go("main", looprun.ScriptedExecutor({}, hook=hook))
        self.assertEqual(state["status"], "passed")
        self.assertEqual([c["agent"] for c in ex.calls], ["worker", "worker", "hard"])

    def test_call_a_flow_with_blocks(self):
        blocks.save(self.structure, "fix", self.program([{"kind": "agent", "agent": "hard", "task": "fix: {goal}"}], flow="fix", check=sh_or("test -f fixed"), attempts=3))
        self.save([{"kind": "agent", "agent": "worker", "task": "first"}, {"kind": "call", "flow": "fix", "goal": "repair {goal}"}], attempts=1)
        hook = lambda n, call: (self.project / "fixed").write_text("x") if call["agent"] == "hard" and n == 3 else None
        state, ex, _ = self.go("main", looprun.ScriptedExecutor({}, hook=hook))
        self.assertEqual(state["status"], "passed")
        self.assertEqual([c["agent"] for c in ex.calls], ["worker", "hard", "hard"])
        self.assertIn("fix: repair Write report.md.", ex.calls[1]["message"])
        self.assertEqual([c["outcome"] for c in state["calls"]], ["fail", "pass"])

    def test_call_a_saved_loop(self):
        looprun.save_settings(self.structure, "fix", {"version": 1, "flow": "fix", "check": {"command": sh_or("true")}, "limits": {"attempts": 2}})
        self.save([{"kind": "call", "flow": "fix"}], attempts=1)
        state, ex, _ = self.go("main", {})
        self.assertEqual(state["status"], "passed")
        step = state["steps"][0]
        self.assertEqual(step["status"], "passed")
        self.assertTrue(looprun.run_dir(self.project, step["run"]).is_dir())

    def test_cost_limit_stops_before_next_turn(self):
        self.save([{"kind": "agent", "agent": "worker", "task": "x"}], check=sh_or("false"), attempts=5, limits={"cost": 1.0})
        state, ex, _ = self.go("main", {"worker": [{"cost": 0.6}, {"cost": 0.6}, {"cost": 0.6}]})
        self.assertEqual(state["status"], "limit")
        self.assertEqual(len(ex.calls), 2)

    def test_cancel_stops_a_running_run(self):
        self.save([{"kind": "agent", "agent": "worker", "task": "x"}], check=sh_or("false"), attempts=5)
        result = {}

        def hook(n, call):
            run = blocks.list_runs(self.project)[0]
            result["cancel"] = blocks.cancel(blocks.run_dir(self.project, run))
        state, ex, _ = self.go("main", looprun.ScriptedExecutor({"worker": [{"hang": True}]}, hook=hook))
        self.assertEqual(result["cancel"], "requested")
        self.assertEqual(state["status"], "cancelled")

    def test_no_goal_is_invalid(self):
        self.save([{"kind": "check", "command": sh_or("true")}], attempts=1)
        run = blocks.start(self.project, "main", structure=self.structure, goal="", executor=looprun.ScriptedExecutor({}), wait=True)
        self.assertEqual(blocks.read_run(blocks.run_dir(self.project, run))["status"], "invalid")

    def test_trial_program_is_not_saved(self):
        trial = {"repeat": {"attempts": 1}, "body": [{"kind": "check", "command": sh_or("true")}]}
        run = blocks.start(self.project, "main", structure=self.structure, goal="g", executor=looprun.ScriptedExecutor({}), wait=True, program=trial)
        self.assertEqual(blocks.read_run(blocks.run_dir(self.project, run))["status"], "passed")
        self.assertIsNone(blocks.load(self.structure, "main"))


class Command(Base):
    def cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = blocks.main([*argv, "--structure", str(self.structure), "--project", str(self.project)])
        return code, out.getvalue(), err.getvalue()

    def test_init_show_unset(self):
        code, _, _ = self.cli("init", "duo", "--check", "true")
        self.assertEqual(code, 0)
        code, out, _ = self.cli("show", "duo")
        self.assertIn("judge reviewer", out)
        self.assertIn("repeat up to 5 attempts until the check passes: true", out)
        self.assertEqual(self.cli("init", "duo")[0], 2)
        self.assertEqual(self.cli("unset", "duo")[0], 0)
        self.assertEqual(self.cli("show", "duo")[0], 1)

    def test_set_from_file(self):
        f = self.tmp / "b.json"
        f.write_text(json.dumps({"repeat": {"attempts": 1}, "body": [{"kind": "check", "command": "true"}]}))
        self.assertEqual(self.cli("set", "main", "--file", str(f))[0], 0)
        self.assertEqual(blocks.load(self.structure, "main")["body"][0]["command"], "true")


if __name__ == "__main__":
    unittest.main()


class Endpoints(Base):
    """GET /api/blocks, GET /api/blocks/run and POST /api/blocks on the scripted executor."""

    def setUp(self):
        super().setUp()
        import http.client
        from unittest.mock import patch
        from agentgraph import server
        self.http = http.client
        self.enterContext(patch.object(server, "build_snapshot", side_effect=AssertionError("unexpected live read")))
        self.httpd = server.make_server(0, web_dir=self.tmp, graph_dir=self.tmp / "graphs", cwd=self.project, session="root",
                                        skills_config=self.tmp / "none.json", structure_dir=self.structure,
                                        loop_executor_spec={"kind": "scripted", "attempts": {}})
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(self.httpd.server_close)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.httpd.shutdown)

    def call(self, method, path, body=None):
        port = self.httpd.server_port
        conn = self.http.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            headers = {"Origin": f"http://127.0.0.1:{port}"}
            data = None
            if body is not None:
                data = json.dumps(body).encode()
                headers["Content-Type"] = "application/json"
            conn.request(method, path, body=data, headers=headers)
            response = conn.getresponse()
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
        finally:
            conn.close()

    def row(self, flow):
        status, body = self.call("GET", "/api/blocks")
        self.assertEqual(status, 200, body)
        return next(r for r in body["flows"] if r["flow"] == flow)

    def test_init_save_stale_start(self):
        self.assertIsNone(self.row("duo")["blocks"])
        status, body = self.call("POST", "/api/blocks", {"op": "init", "flow": "duo", "rev": "", "check": sh_or("true")})
        self.assertEqual(status, 200, body)
        self.assertIn("judge reviewer: Judge the work", "\n".join(body["outline"]))
        status, stale = self.call("POST", "/api/blocks", {"op": "save", "flow": "duo", "rev": "", "blocks": body["blocks"]})
        self.assertEqual(status, 409, stale)
        self.assertEqual(stale["rev"], body["rev"])
        status, bad = self.call("POST", "/api/blocks", {"op": "save", "flow": "duo", "rev": body["rev"], "blocks": {"repeat": {"attempts": 1}, "body": [{"kind": "x"}]}})
        self.assertEqual(status, 400, bad)
        trial = {"repeat": {"attempts": 1}, "body": [{"kind": "check", "command": sh_or("true")}]}
        status, started = self.call("POST", "/api/blocks", {"op": "start", "flow": "duo", "goal": "g", "blocks": trial})
        self.assertEqual(status, 200, started)
        end = time.time() + 20
        while time.time() < end:
            status, detail = self.call("GET", "/api/blocks/run?id=" + started["run"])
            if detail["run"]["status"] in blocks.FINAL:
                break
            time.sleep(0.1)
        self.assertEqual(detail["run"]["status"], "passed", detail)
        self.assertTrue(detail["definition"]["trial"])

    def test_refusals(self):
        self.assertEqual(self.call("POST", "/api/blocks", {"op": "nope"})[0], 400)
        self.assertEqual(self.call("GET", "/api/blocks/run?id=20200101-000000-abcd")[0], 404)
        self.assertEqual(self.call("GET", "/api/blocks/run")[0], 400)


class Scopes(Base):
    """A branch on a block id: what it may name, and what it sees after lanes and for-each items (review of PR 3)."""

    def test_branch_sees_a_block_that_failed_inside_a_lane(self):
        self.save([{"kind": "parallel", "join": "any", "lanes": [
                        [{"kind": "agent", "agent": "a", "task": "x"}],
                        [{"kind": "check", "id": "lint", "command": sh_or("false"), "keep_going": True}]]},
                   {"kind": "branch", "if": {"block": "lint", "is": "fail"}, "then": [{"kind": "agent", "agent": "hard", "task": "fix lint"}]}], attempts=1)
        state, ex, _ = self.go("main", {})
        self.assertEqual([c["agent"] for c in ex.calls], ["a", "hard"])
        self.assertEqual(state["status"], "passed")

    def test_for_each_id_fails_when_any_item_failed(self):
        self.save([{"kind": "for_each", "items": ["1", "2"], "join": "any", "body": [{"kind": "agent", "id": "fix", "agent": "worker", "task": "{item}", "keep_going": True}]},
                   {"kind": "branch", "if": {"block": "fix", "is": "fail"}, "then": [{"kind": "agent", "agent": "hard", "task": "x"}],
                    "else": [{"kind": "agent", "agent": "reviewer", "task": "y"}]}], attempts=1)
        _, ex, _ = self.go("main", {"worker": [{"error": "no"}, {}]})
        self.assertEqual([c["agent"] for c in ex.calls], ["worker", "worker", "hard"])

    def test_for_each_id_passes_when_every_item_passed(self):
        self.save([{"kind": "for_each", "items": ["1", "2"], "parallel": True, "body": [{"kind": "check", "id": "t", "command": sh_or("true")}]},
                   {"kind": "branch", "if": {"block": "t", "is": "pass"}, "then": [{"kind": "agent", "agent": "hard", "task": "x"}]}], attempts=1)
        _, ex, _ = self.go("main", {})
        self.assertEqual([c["agent"] for c in ex.calls], ["hard"])

    def refuse(self, body):
        with self.assertRaises(looprun.LoopError) as caught:
            blocks.save(self.structure, "main", self.program(body, attempts=1))
        self.assertIn("not the id of an earlier block", str(caught.exception))

    def test_the_other_arm_and_a_sibling_lane_cannot_be_named(self):
        self.refuse([{"kind": "check", "command": "true", "keep_going": True},
                     {"kind": "branch", "if": {"last": "fail"}, "then": [{"kind": "check", "id": "t", "command": "true"}],
                      "else": [{"kind": "branch", "if": {"block": "t", "is": "pass"}, "then": [{"kind": "check", "command": "true"}]}]}])
        self.refuse([{"kind": "parallel", "lanes": [[{"kind": "check", "id": "t", "command": "true"}],
                                                    [{"kind": "branch", "if": {"block": "t", "is": "pass"}, "then": [{"kind": "check", "command": "true"}]}]]}])

    def test_an_earlier_block_around_the_branch_can_be_named(self):
        blocks.save(self.structure, "main", self.program([{"kind": "check", "id": "t", "command": "true"},
                    {"kind": "parallel", "lanes": [[{"kind": "branch", "if": {"block": "t", "is": "pass"}, "then": [{"kind": "check", "command": "true"}]}],
                                                   [{"kind": "check", "command": "true"}]]}], attempts=1))

    def test_docs_example_runs_the_fix_lint_call(self):
        blocks.save(self.structure, "fix", self.program([{"kind": "agent", "agent": "hard", "task": "fix: {goal}"}], flow="fix", attempts=1))
        self.save([{"kind": "parallel", "join": "all", "lanes": [[{"kind": "agent", "agent": "reviewer", "task": "Review.", "verdict": True, "session": "fresh"}],
                                                                [{"kind": "check", "command": sh_or("true")}]]},
                   {"kind": "check", "id": "lint", "command": sh_or("false"), "keep_going": True},
                   {"kind": "branch", "if": {"block": "lint", "is": "fail"}, "then": [{"kind": "call", "flow": "fix", "goal": "lint errors in {goal}"}]}], attempts=1)
        state, ex, _ = self.go("main", {"reviewer": [{"text": PASS}]})
        self.assertEqual([c["agent"] for c in ex.calls], ["reviewer", "hard"])
        self.assertIn("fix: lint errors in Write report.md.", ex.calls[1]["message"])
        self.assertEqual(state["status"], "passed")

    def test_a_limit_in_one_lane_stops_the_other_lane(self):
        self.save([{"kind": "parallel", "lanes": [[{"kind": "agent", "agent": "a", "task": "x"}],
                                                  [{"kind": "agent", "agent": "b", "task": "1"}, {"kind": "agent", "agent": "b", "task": "2"},
                                                   {"kind": "agent", "agent": "b", "task": "3"}]]}], attempts=1, limits={"cost": 1.0})
        state, ex, _ = self.go("main", {"a": [{"cost": 2.0}], "b": [{"sleep": 0.3, "cost": 0.0}, {"cost": 0.0}, {"cost": 0.0}]})
        self.assertEqual(state["status"], "limit")
        self.assertLess(len(ex.by_agent("b")), 3)

    def test_a_trial_for_another_flow_is_refused(self):
        with self.assertRaises(looprun.LoopError):
            blocks.start(self.project, "main", structure=self.structure, goal="g", executor=looprun.ScriptedExecutor({}), wait=True,
                         program={"flow": "other", "repeat": {"attempts": 1}, "body": [{"kind": "check", "command": "true"}]})
