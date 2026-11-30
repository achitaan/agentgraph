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
        self.assertEqual(names, ["agentgraph", "graph_check", "task_status", "loop_start", "blocks_start", "run_status", "run_cancel"])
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


if __name__ == "__main__":
    unittest.main()
