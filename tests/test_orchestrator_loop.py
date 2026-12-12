"""The hub as a judge inside a simple closed loop (`A -> hub -> A`, `A -> B -> hub -> A`): drawn, saved, read back, run
with a scripted reject then repair, and shown as a gate to `agentgraph check`. Every other place the hub could stand
in the middle is still refused, and the hub-led and self loops are unchanged. Runs on every OS (no skip): the check
command is `exit 0`, which sh and Windows cmd (the no-sh fallback) both run."""
import tempfile
import unittest
from pathlib import Path

from agentgraph import check, flowrun, loopapi, looprun, osproc, snapshot_json, structure
from tests.test_structure import graph, make_structure, tree

HUB = "orchestrator"
CHECK = {"command": "exit 0"}  # one line: runs under sh and under `cmd /d /s /c` when there is no sh


class HubJudgedLoop(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="hub loop ")))  # a space, as on Windows profiles
        self.shape_dir = make_structure(base / "structure")
        self.project = base / "work"
        self.project.mkdir()

    def add(self, path):
        flow, _ = structure.add_flow(path, directory=self.shape_dir)
        return flow["id"]

    def loop_row(self, flow_id):
        return next(item for item in loopapi.listing(self.shape_dir, self.project, None)["loops"] if item["flow"] == flow_id)

    def run_loop(self, flow_id, script):
        item = self.loop_row(flow_id)
        loopapi.save(self.shape_dir, flow_id, {"limits": {"attempts": 3}, "check": CHECK}, item["rev"])
        executor = looprun.ScriptedExecutor(script)
        run = looprun.start(self.project, flow_id, structure=self.shape_dir, wait=True, goal="test", executor=executor)
        row = next(r for r in loopapi.listing(self.shape_dir, self.project, None)["runs"] if r["run"] == run)
        return row, executor

    def assert_identities(self, executor, path):
        worker = path[0]
        self.assertEqual(len(set(executor.sessions(worker))), 1, "the worker keeps its one session")
        for judge in path[1:-1]:
            self.assertEqual(len(set(executor.sessions(judge))), len(executor.sessions(judge)), f"{judge} judges fresh each time")
        for a in set(path):
            for b in set(path) - {a}:
                self.assertTrue(set(executor.sessions(a)).isdisjoint(executor.sessions(b)), f"{a} and {b} share a session")

    def test_hub_judge_loops_save_load_and_run_reject_then_repair(self):
        for path in ([("impl-openai"), HUB, "impl-openai"], ["impl-openai", "reviewer", HUB, "impl-openai"]):
            with self.subTest(path=path):
                flow_id = self.add(path)
                loaded = snapshot_json.load_structure(self.shape_dir)
                self.assertEqual(next(f["path"] for f in loaded["flows"] if f["id"] == flow_id), path)  # nothing trimmed
                item = self.loop_row(flow_id)
                self.assertTrue(item["runnable"])
                self.assertEqual(item["path"], path)
                steps = looprun.compile(path, {"check": CHECK})
                self.assertEqual([s["id"] for s in steps], ["work", "check"] + [f"judge:{j}" for j in path[1:-1]])
                hub_step = next(s for s in steps if s.get("agent") == HUB)
                self.assertEqual((hub_step["role"], hub_step["session"], hub_step["on"]["fail"]), ("judge", "fresh", "work"))
                judges = path[1:-1]
                # round 1: work, every judge but the hub passes, the hub rejects; round 2: work, every judge passes
                script = ([{"text": "built"}] + [{"text": "VERDICT: PASS"} for _ in judges[:-1]] + [{"text": "no\nVERDICT: FAIL"}]
                          + [{"text": "fixed"}] + [{"text": "VERDICT: PASS"} for _ in judges])
                row, executor = self.run_loop(flow_id, script)
                self.assertEqual((row["status"], row["attempts"]), ("passed", 2))
                self.assertEqual([c["agent"] for c in executor.calls], (path[:-1]) * 2)
                self.assert_identities(executor, path)

    def test_other_middle_hubs_are_still_refused_and_nothing_is_written(self):
        before = tree(self.shape_dir)
        for path in (["impl-openai", HUB, "reviewer"],                          # open
                     ["impl-openai", HUB, "impl-openai", "reviewer"],           # goes on after the return
                     ["impl-openai", HUB, "reviewer", HUB, "impl-openai"],      # the hub twice
                     ["impl-openai", "reviewer", HUB, "reviewer", "impl-openai"],  # a judge twice
                     [HUB, "impl-openai", HUB, "impl-openai"],                  # the hub starts it
                     [HUB, "reviewer", HUB, "reviewer", HUB]):
            with self.subTest(path=path):
                with self.assertRaises(structure.StructureError) as caught:
                    structure.add_flow(path, directory=self.shape_dir)
                self.assertIn("can only start or end a flow", str(caught.exception))
        self.assertEqual(tree(self.shape_dir), before)

    def test_hub_led_and_self_loops_are_unchanged(self):
        for path, attempts in (([HUB, HUB], 1), ([HUB, "reviewer", HUB], 1)):
            with self.subTest(path=path):
                flow_id = self.add(path)
                script = [{"text": "done"}] + [{"text": "VERDICT: PASS"} for _ in path[1:-1]]
                row, executor = self.run_loop(flow_id, script)
                self.assertEqual((row["status"], row["attempts"]), ("passed", attempts))
                self.assertEqual(executor.calls[0]["agent"], HUB)  # the hub may still be the worker
        self.assertTrue(self.loop_row(self.add([HUB, "impl-openai"]))["runnable"] is False)  # one endpoint: a flow, no loop

    def test_scaffold_makes_the_hub_a_gate_that_check_accepts(self):
        path = ["impl-openai", "reviewer", HUB, "impl-openai"]
        flow_id = self.add(path)
        shape = snapshot_json.load_structure(self.shape_dir)
        hubs = snapshot_json.hub_names(shape)
        flow = next(f for f in shape["flows"] if f["id"] == flow_id)
        message = flowrun.run_message(flow, "Ship it.", hubs)
        self.assertIn(f"3. {HUB}\n", message)  # a step like any judge, not "(the hub: you)"
        self.assertNotIn("(the hub: you)\n", message.split("\n\n")[0])
        built = flowrun.scaffold(flow, shape["flows"], "t", hubs, shape["seats"])
        nodes = built["nodes"]
        self.assertEqual([(n["agent"], n["type"]) for n in nodes], [("impl-openai", "implement"), ("reviewer", "implement"), (HUB, "gate")])
        # the same shape any A -> B -> C -> A gets: B a step forward, the last judge the gate that sends work back
        self.assertEqual(nodes[2]["feedback_to"], [nodes[0]["id"]])
        for item in nodes:
            item.update(goal=item["id"], done_when="tests pass")
        parsed = check.graph_from_raw(graph(nodes), Path("/nonexistent/.opencode/graph/run.json"))
        self.assertEqual(check.validate(parsed) + check.flow_problems(parsed, shape["flows"], hubs, shape["seats"]), [])

    def test_the_check_command_runs_without_sh_on_windows(self):
        args = osproc.shell_command(CHECK["command"], windows=True, which=lambda _: None, comspec="cmd.exe")
        self.assertEqual(args, 'cmd.exe /d /s /c "exit 0"')


if __name__ == "__main__":
    unittest.main()
