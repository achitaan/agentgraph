"""`agentgraph mcp`: the toolkit's commands as MCP tools over stdio."""
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from agentgraph import mcpserver

REPO = Path(__file__).resolve().parent.parent


def rpc(method, params=None, mid=1):
    message = {"jsonrpc": "2.0", "method": method, "id": mid}
    if params is not None:
        message["params"] = params
    return message


class Protocol(unittest.TestCase):
    def test_initialize_list_and_ping(self):
        init = mcpserver.handle(rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t"}}))
        self.assertEqual(init["result"]["protocolVersion"], "2025-03-26")
        self.assertIn("tools", init["result"]["capabilities"])
        self.assertEqual(mcpserver.handle(rpc("initialize", {"protocolVersion": "1999-01-01"}))["result"]["protocolVersion"], mcpserver.PROTOCOLS[0])
        self.assertIsNone(mcpserver.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        self.assertEqual(mcpserver.handle(rpc("ping"))["result"], {})
        names = [tool["name"] for tool in mcpserver.handle(rpc("tools/list"))["result"]["tools"]]
        self.assertEqual(names, ["agentgraph", "graph_check", "task_status", "loop_start", "blocks_start", "run_status", "route", "run_cancel"])
        self.assertEqual(mcpserver.handle(rpc("nope"))["error"]["code"], -32601)
        self.assertEqual(mcpserver.handle(rpc("tools/call", {"name": "rm"}))["error"]["code"], -32602)

    def test_serve_answers_line_by_line(self):
        lines = "\n".join(json.dumps(m) for m in (rpc("initialize", {}), {"jsonrpc": "2.0", "method": "notifications/initialized"},
                                                  rpc("tools/list", mid=2))) + "\nnot json\n"
        out = io.StringIO()
        mcpserver.serve(io.StringIO(lines), out)
        answers = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertEqual([a.get("id") for a in answers], [1, 2, None])
        self.assertEqual(answers[2]["error"]["code"], -32700)


class Tools(unittest.TestCase):
    def setUp(self):
        self.project = tempfile.mkdtemp()
        self.calls = []

    def runner(self, args, stdin, project):
        self.calls.append((args, stdin, project))
        return {"code": 0, "out": "fine\n", "err": ""}

    def call(self, name, arguments):
        return mcpserver.handle(rpc("tools/call", {"name": name, "arguments": {"project": self.project, **arguments}}), self.runner)["result"]

    def test_typed_tools_are_the_commands_they_name(self):
        self.call("graph_check", {"task": "t1"})
        self.call("task_status", {"task": "t1"})
        self.call("loop_start", {"flow": "f", "goal": "g", "workdir": "w"})
        self.call("blocks_start", {"flow": "f"})
        self.call("run_status", {"kind": "loop"})
        self.call("run_status", {"kind": "blocks", "run": "r1"})
        self.call("run_cancel", {"kind": "loop", "run": "r1"})
        self.call("agentgraph", {"args": ["feedback", "--stdin"], "stdin": "words"})
        self.assertEqual([c[0] for c in self.calls], [
            ["check", "--task", "t1"], ["status", "--task", "t1"], ["loop", "start", "f", "--goal", "g", "--workdir", "w"],
            ["blocks", "start", "f"], ["loop", "list"], ["blocks", "status", "r1"], ["loop", "cancel", "r1"], ["feedback", "--stdin"]])
        self.assertEqual(self.calls[-1][1], "words")
        self.assertEqual(self.calls[0][2], Path(self.project).absolute())

    def test_commands_that_never_end_and_bad_calls_are_refused_without_running(self):
        for args in (["serve"], ["--demo"], ["loop", "start", "f", "--wait"], ["node", "wait"], ["--home", "X"]):
            result = self.call("agentgraph", {"args": args})
            self.assertTrue(result["isError"], args)
        self.assertTrue(self.call("agentgraph", {"args": []})["isError"])
        self.assertTrue(self.call("task_status", {})["isError"])
        self.assertTrue(self.call("run_status", {"kind": "other"})["isError"])
        self.assertTrue(self.call("graph_check", {"project": "/no/such/folder"})["isError"])
        self.assertEqual(self.calls, [])

    def test_the_answer_carries_output_and_exit_status(self):
        result = mcpserver.call("graph_check", {"project": self.project}, lambda a, s, p: {"code": 1, "out": "bad edge\n", "err": "oops\n"})
        self.assertTrue(result["isError"])
        self.assertIn("exit: 1", result["content"][0]["text"])
        self.assertIn("bad edge", result["content"][0]["text"])
        self.assertIn("stderr:\noops", result["content"][0]["text"])


class ReadOnlyAndRoot(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp()).resolve()
        self.root = self.base / "root"
        self.root.mkdir()
        self.calls = []

    def runner(self, args, stdin, project):
        self.calls.append((args, project))
        return {"code": 0, "out": "ok\n", "err": ""}

    def handle(self, name, arguments, **kw):
        return mcpserver.handle(rpc("tools/call", {"name": name, "arguments": arguments}), self.runner, **kw)

    def test_read_only_lists_only_the_read_tools_and_annotates_them(self):
        tools = mcpserver.handle(rpc("tools/list"), read_only=True)["result"]["tools"]
        self.assertEqual([t["name"] for t in tools], ["graph_check", "task_status", "run_status", "route"])
        for tool in tools:
            self.assertTrue(tool["annotations"]["readOnlyHint"], tool["name"])
        full = {t["name"]: t["annotations"] for t in mcpserver.handle(rpc("tools/list"))["result"]["tools"]}
        self.assertEqual(sorted(n for n, a in full.items() if a["readOnlyHint"]), ["route", "run_status", "task_status"])
        self.assertTrue(full["run_cancel"]["destructiveHint"])
        self.assertEqual(set(full), {t["name"] for t in mcpserver.TOOLS})

    def test_read_only_refuses_every_other_tool_on_the_server_side(self):
        for name, arguments in (("agentgraph", {"args": ["check"]}), ("loop_start", {"flow": "f"}), ("blocks_start", {"flow": "f"}),
                                ("run_cancel", {"kind": "loop", "run": "r"}), ("rm", {})):
            answer = self.handle(name, arguments, read_only=True)
            self.assertEqual(answer["error"]["code"], -32602, name)
        self.assertIn("disabled in read-only mode", self.handle("agentgraph", {"args": ["check"]}, read_only=True)["error"]["message"])
        self.assertTrue(mcpserver.call("agentgraph", {"args": ["check"]}, self.runner, read_only=True)["isError"])
        self.assertEqual(self.calls, [])

    def test_read_only_check_never_writes_history_and_route_is_json(self):
        self.handle("graph_check", {"task": "t", "project": str(self.root)}, read_only=True)
        self.handle("graph_check", {"project": str(self.root)})
        self.handle("route", {"project": str(self.root)}, read_only=True)
        self.assertEqual([c[0] for c in self.calls], [["check", "--no-history", "--task", "t"], ["check"], ["route", "--json"]])

    def test_the_instructions_describe_the_mode(self):
        read_only = mcpserver.handle(rpc("initialize", {}), read_only=True)["result"]["instructions"]
        self.assertIn("read-only", read_only)
        self.assertNotIn("`agentgraph` tool", read_only)
        self.assertIn("`agentgraph` tool", mcpserver.handle(rpc("initialize", {}))["result"]["instructions"])

    def test_the_root_is_the_default_and_the_limit(self):
        (self.root / "sub").mkdir()
        (self.base / "sibling").mkdir()
        (self.base / "out").mkdir()
        try:
            (self.root / "link").symlink_to(self.base / "out", target_is_directory=True)
            link = True
        except OSError:
            link = False
        self.assertEqual(mcpserver.project_dir(None, root=self.root), self.root)
        self.assertEqual(mcpserver.project_dir(str(self.root / "sub"), root=self.root), self.root / "sub")
        self.assertEqual(mcpserver.project_dir("sub", root=self.root), self.root / "sub")
        outside = [str(self.base / "sibling"), str(self.root / ".." / "sibling"), "../sibling", str(self.root / "sub" / ".." / ".." / "out"), "/"]
        if link:
            outside.append(str(self.root / "link"))
        for given in outside:
            with self.assertRaises(mcpserver.ToolError, msg=given):
                mcpserver.project_dir(given, root=self.root)
        self.assertEqual(mcpserver.call("graph_check", {}, self.runner, root=self.root)["isError"], False)
        self.assertEqual(self.calls[-1][1], self.root)
        self.assertTrue(mcpserver.call("graph_check", {"project": str(self.base / "sibling")}, self.runner, root=self.root)["isError"])
        self.assertTrue(mcpserver.call("loop_start", {"flow": "f", "workdir": "../out"}, self.runner, root=self.root)["isError"])
        self.assertEqual(len(self.calls), 1)

    def test_main_rejects_a_missing_root(self):
        self.assertEqual(mcpserver.main(["--root", str(self.base / "nope")]), 2)
        self.assertEqual(mcpserver.pinned_root(None), None)
        self.assertEqual(mcpserver.pinned_root(str(self.root)), self.root)
        with self.assertRaises(mcpserver.ToolError):
            mcpserver.pinned_root(__file__)


class RealProcess(unittest.TestCase):
    def test_the_server_runs_a_real_command(self):
        project = tempfile.mkdtemp()
        messages = [rpc("initialize", {"protocolVersion": "2025-06-18"}), rpc("tools/call", {"name": "graph_check", "arguments": {"project": project}}, 2)]
        env = {**os.environ, "PYTHONPATH": str(REPO)}
        done = subprocess.run([sys.executable, "-P", "-m", "agentgraph.mcpserver"], input="\n".join(json.dumps(m) for m in messages) + "\n",
                              capture_output=True, text=True, env=env, timeout=120, cwd=project)
        answers = [json.loads(line) for line in done.stdout.splitlines()]
        self.assertEqual(len(answers), 2, done.stderr)
        text = answers[1]["result"]["content"][0]["text"]
        self.assertIn("$ agentgraph check", text)
        self.assertIn("no .opencode/graph directory", text)

    def test_the_read_only_server_pins_its_root_end_to_end(self):
        root = Path(tempfile.mkdtemp())
        messages = [rpc("initialize", {}), rpc("tools/list", mid=2), rpc("tools/call", {"name": "agentgraph", "arguments": {"args": ["check"]}}, 3),
                    rpc("tools/call", {"name": "graph_check", "arguments": {"project": str(root.parent)}}, 4),
                    rpc("tools/call", {"name": "graph_check", "arguments": {}}, 5)]
        env = {**os.environ, "PYTHONPATH": str(REPO), "AGENTGRAPH_MCP_ROOT": str(root)}
        done = subprocess.run([sys.executable, "-P", "-m", "agentgraph.mcpserver", "--read-only"], input="\n".join(json.dumps(m) for m in messages) + "\n",
                              capture_output=True, text=True, env=env, timeout=120)
        answers = {a["id"]: a for a in map(json.loads, done.stdout.splitlines())}
        self.assertEqual([t["name"] for t in answers[2]["result"]["tools"]], ["graph_check", "task_status", "run_status", "route"])
        self.assertEqual(answers[3]["error"]["code"], -32602)
        self.assertTrue(answers[4]["result"]["isError"])
        self.assertIn("agentgraph check --no-history", answers[5]["result"]["content"][0]["text"])
        self.assertFalse((root / ".opencode").exists())


if __name__ == "__main__":
    unittest.main()
