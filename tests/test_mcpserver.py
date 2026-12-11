"""`agentgraph mcp`: the toolkit's commands as MCP tools over stdio."""
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from agentgraph import cli, mcpserver

REPO = Path(__file__).resolve().parent.parent

# The raw `agentgraph` tool refuses what never ends on its own: a live view, a server, a --wait run. Each one-word spelling,
# and then each spelling the verbs give it (`view serve`, `run loop ... --wait`, `graph node wait` ...).
NEVER_ENDS = (["serve"], ["serve", "--port", "0"], ["--demo"], ["--task", "t"], ["--home", "X"],
              ["loop", "start", "f", "--wait"], ["blocks", "start", "f", "--wait"], ["node", "wait"], ["node", "wait", "t"],
              ["node", "t", "--wait"])


def verb_spellings(args):
    """Every spelling of a one-word command under a verb (`serve ...` -> `view serve ...`), and the viewer's as `view ...`."""
    if args[0].startswith("-"):
        return [["view", *args]]
    return [[verb, *args] for verb, words in cli.VERBS.items() if words.get(args[0]) == args[0]]


REFUSED = [*NEVER_ENDS, ["view"], *(spelled for args in NEVER_ENDS for spelled in verb_spellings(args))]
# What ends: the same commands without --wait, and the verbs' other words, still run.
ALLOWED = (["learn", "signals", "--json"], ["run", "loop", "list"], ["run", "loop", "start", "f"], ["run", "blocks", "status", "r"],
           ["graph", "node", "t"], ["graph", "check", "--task", "t"], ["view", "snapshot"], ["view", "chat", "--limit", "3"],
           ["cost", "spend", "show"], ["config", "paths", "show"], ["--home", "D", "record"], ["node", "t"], ["handoff", "leads"])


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
        for args in REFUSED:
            with self.subTest(args=args):
                result = self.call("agentgraph", {"args": args})
                self.assertTrue(result["isError"], args)
                self.assertIn("does not end on its own", result["content"][0]["text"])
        self.assertTrue(self.call("agentgraph", {"args": []})["isError"])
        self.assertTrue(self.call("task_status", {})["isError"])
        self.assertTrue(self.call("run_status", {"kind": "other"})["isError"])
        self.assertTrue(self.call("graph_check", {"project": "/no/such/folder"})["isError"])
        self.assertEqual(self.calls, [])

    def test_every_verb_spelling_of_a_refused_command_is_in_the_table(self):
        # each verb that holds serve, loop, blocks or node, and the viewer's own `view`
        spelled = {tuple(args[:2]) for args in REFUSED if args[0] in cli.VERBS}
        self.assertTrue({("view", "serve"), ("run", "loop"), ("run", "blocks"), ("graph", "node"), ("view", "--demo")} <= spelled)

    def test_commands_that_end_run_as_given_in_either_spelling(self):
        for args in ALLOWED:
            with self.subTest(args=args):
                self.assertFalse(self.call("agentgraph", {"args": args})["isError"], args)
        self.assertEqual([c[0] for c in self.calls], [list(args) for args in ALLOWED])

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

    def test_v11_under_a_root_the_catch_all_tool_is_refused_and_says_how_to_opt_in(self):
        for arguments in ({"args": ["check"]}, {"args": ["feedback", "--file", "/etc/hosts"]}, {}):
            with self.subTest(arguments=arguments):
                result = self.handle("agentgraph", arguments, root=self.root)["result"]
                self.assertTrue(result["isError"])
                self.assertIn("--allow-raw-args", result["content"][0]["text"])
                self.assertIn("--root", result["content"][0]["text"])
        self.assertEqual(self.calls, [])  # nothing was run
        self.assertTrue(mcpserver.call("agentgraph", {"args": ["check"]}, self.runner, root=self.root)["isError"])
        self.assertFalse(self.handle("graph_check", {}, root=self.root)["result"]["isError"])  # the specific tools stay
        self.assertIn("agentgraph", {t["name"] for t in mcpserver.handle(rpc("tools/list"), root=self.root)["result"]["tools"]})

    def test_v11_under_a_root_the_opt_in_flag_allows_the_catch_all_tool(self):
        result = self.handle("agentgraph", {"args": ["check"]}, root=self.root, allow_raw=True)["result"]
        self.assertFalse(result["isError"])
        self.assertEqual(self.calls, [(["check"], self.root)])
        self.assertFalse(mcpserver.call("agentgraph", {"args": ["check"]}, self.runner, root=self.root, allow_raw=True)["isError"])

    def test_a_root_and_read_only_refuse_the_verb_spellings_as_the_one_word_ones(self):
        for args in (["view", "serve"], ["run", "loop", "start", "f", "--wait"], ["learn", "signals"], ["graph", "check"]):
            with self.subTest(args=args):
                self.assertIn("disabled in read-only mode",
                              self.handle("agentgraph", {"args": args}, read_only=True)["error"]["message"])
                self.assertIn("--allow-raw-args", self.handle("agentgraph", {"args": args}, root=self.root)["result"]["content"][0]["text"])
        # the opt-in allows the raw tool, not what never ends
        for args in REFUSED:
            with self.subTest(args=args, allow_raw=True):
                result = self.handle("agentgraph", {"args": args}, root=self.root, allow_raw=True)["result"]
                self.assertIn("does not end on its own", result["content"][0]["text"])
        self.assertEqual(self.calls, [])

    def test_v11_without_a_root_the_catch_all_tool_works_as_before(self):
        self.assertFalse(self.handle("agentgraph", {"args": ["check"]})["result"]["isError"])
        self.assertFalse(self.handle("agentgraph", {"args": ["check"]}, allow_raw=True)["result"]["isError"])
        self.assertEqual([c[0] for c in self.calls], [["check"], ["check"]])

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


class RootFlagProcess(unittest.TestCase):
    def ask(self, *flags, root=True):
        folder = Path(tempfile.mkdtemp())
        messages = [rpc("initialize", {}), rpc("tools/call", {"name": "agentgraph", "arguments": {"args": ["check"]}}, 2)]
        env = {k: v for k, v in os.environ.items() if k != "AGENTGRAPH_MCP_ROOT"}
        env["PYTHONPATH"] = str(REPO)
        argv = [sys.executable, "-P", "-m", "agentgraph.mcpserver", *(["--root", str(folder)] if root else []), *flags]
        done = subprocess.run(argv, input="\n".join(json.dumps(m) for m in messages) + "\n", capture_output=True, text=True, env=env, timeout=120, cwd=folder)
        return {a["id"]: a for a in map(json.loads, done.stdout.splitlines())}[2]["result"]

    def test_v11_the_flag_is_read_from_the_command_line(self):
        refused = self.ask()
        self.assertTrue(refused["isError"])
        self.assertIn("--allow-raw-args", refused["content"][0]["text"])
        self.assertIn("$ agentgraph check", self.ask("--allow-raw-args")["content"][0]["text"])
        self.assertIn("$ agentgraph check", self.ask(root=False)["content"][0]["text"])


if __name__ == "__main__":
    unittest.main()
