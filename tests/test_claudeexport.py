"""The Claude Code plugin's agents, skill and commands are rendered from the toolkit's prompts and stay in step with them."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from agentgraph import claudeexport

REPO = Path(__file__).resolve().parent.parent


class Shipped(unittest.TestCase):
    def test_the_plugin_is_what_the_prompts_render_to(self):
        files = claudeexport.render()
        self.assertEqual(claudeexport.stale(files, claudeexport.PLUGIN), [],
                         "the prompts changed: run `agentgraph claude export` and commit claude/ and .claude-plugin/plugin.json")

    def test_the_manifest_names_every_agent_file_and_its_other_parts_exist(self):
        manifest = json.loads((REPO / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["name"], "agentgraph")
        shipped = sorted(f"./claude/agents/{p.name}" for p in (REPO / "claude" / "agents").glob("*.md"))
        self.assertEqual(manifest["agents"], shipped)
        for key in ("skills", "commands", "hooks", "mcpServers"):
            self.assertTrue((REPO / manifest[key]).exists(), key)
        market = json.loads((REPO / ".claude-plugin" / "marketplace.json").read_text(encoding="utf-8"))
        self.assertEqual([p["name"] for p in market["plugins"]], ["agentgraph"])
        servers = json.loads((REPO / manifest["mcpServers"]).read_text(encoding="utf-8"))["mcpServers"]
        server = servers["agentgraph"]
        self.assertEqual(server["command"], "node")
        self.assertEqual(server["args"], ["${CLAUDE_PLUGIN_ROOT}/claude/bin/mcp-launch.mjs"])
        self.assertEqual(server["env"], {"PYTHONPATH": "${CLAUDE_PLUGIN_ROOT}", "AGENTGRAPH_HOST": "claude"})
        self.assertTrue((REPO / "claude" / "bin" / "mcp-launch.mjs").is_file())

    def test_every_agent_file_has_frontmatter_claude_code_reads(self):
        for path in (REPO / "claude" / "agents").glob("*.md"):
            text = path.read_text(encoding="utf-8")
            head = text.split("\n---\n", 1)[0].splitlines()
            self.assertEqual(head[0], "---", path)
            keys = dict(line.split(": ", 1) for line in head[1:])
            self.assertEqual(keys["name"], path.stem)
            json.loads(keys["description"])
            self.assertIn(keys["model"], ("opus", "sonnet", "haiku", "fable", "inherit"))
            self.assertNotIn("~/.config/opencode/orchestration", text, path)

    def test_the_quiz_command_is_ported_standalone(self):
        self.assertIn("quiz", claudeexport.PORTED_COMMANDS)
        shipped = (REPO / "claude" / "commands" / "quiz.md").read_text(encoding="utf-8")
        self.assertEqual(shipped, claudeexport.render()["commands/quiz.md"])
        self.assertTrue(shipped.startswith("---\ndescription: "))
        self.assertTrue(shipped.rstrip().endswith("Argument:\n$ARGUMENTS"))
        self.assertIn("file:line", shipped)  # the workflow is inline, no skill needed
        self.assertNotIn("~/.config/opencode", shipped)
        self.assertEqual(claudeexport.stale(claudeexport.render(), claudeexport.PLUGIN), [])


LAUNCHER = REPO / "claude" / "bin" / "mcp-launch.mjs"


def node_run(*args, stdin="", env=None, cwd=None):
    return subprocess.run(["node", *args], input=stdin, capture_output=True, text=True, timeout=120, cwd=cwd, env=env)


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class Launcher(unittest.TestCase):
    MESSAGES = "\n".join(json.dumps(m) for m in (
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "agentgraph", "arguments": {"args": ["check"]}}})) + "\n"

    def answers(self, *flags, project=None):
        done = node_run(str(LAUNCHER), *flags, stdin=self.MESSAGES, cwd=project)
        self.assertEqual(done.returncode, 0, done.stderr)
        return {a["id"]: a for a in map(json.loads, done.stdout.splitlines())}

    def test_full_mode_through_the_launcher(self):
        project = tempfile.mkdtemp()
        answers = self.answers(project=project)
        names = [t["name"] for t in answers[2]["result"]["tools"]]
        self.assertIn("agentgraph", names)
        self.assertIn("run_cancel", names)
        self.assertIn("$ agentgraph check", answers[3]["result"]["content"][0]["text"])

    def test_read_only_through_the_launcher_refuses_the_generic_tool(self):
        answers = self.answers("--read-only", "--root", ".", project=tempfile.mkdtemp())
        self.assertEqual([t["name"] for t in answers[2]["result"]["tools"]], ["graph_check", "task_status", "run_status", "route"])
        self.assertEqual(answers[3]["error"]["code"], -32602)

    def test_candidate_order_per_platform(self):
        script = ("import {candidates, pythonPath} from %s;"
                  "console.log(JSON.stringify([candidates('win32'), candidates('darwin'), candidates('linux'), pythonPath({PYTHONPATH: 'a'}, '/r'),"
                  "pythonPath({PYTHONPATH: '/r'}, '/r'), pythonPath({}, '/r')]))" % json.dumps(LAUNCHER.as_uri()))
        done = node_run("--input-type=module", "-e", script)
        self.assertEqual(done.returncode, 0, done.stderr)
        win, mac, linux, prepended, once, bare = json.loads(done.stdout)
        self.assertEqual(win, [["py", "-3"], ["python"], ["python3"]])
        self.assertEqual(mac, linux)
        self.assertEqual([c[0] for c in mac], ["python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "python3.13", "python3.12", "python3.11", "python"])
        self.assertEqual((prepended, once, bare), (f"/r{os.pathsep}a", "/r", "/r"))

    def test_a_python_that_is_too_old_or_missing_is_a_clear_error(self):
        for wanted in ("/no/such/python", "false"):
            done = node_run(str(LAUNCHER), env={**os.environ, "AGENTGRAPH_PYTHON": wanted})
            self.assertEqual(done.returncode, 1)
            self.assertIn("AGENTGRAPH_PYTHON", done.stderr)
            self.assertEqual(done.stdout, "")


class Rendering(unittest.TestCase):
    def test_models_and_permissions(self):
        self.assertEqual(claudeexport.model_alias("anthropic/claude-opus-5-5"), "opus")
        self.assertEqual(claudeexport.model_alias("anthropic/claude-fable-5-2-fast"), "fable")
        self.assertEqual(claudeexport.model_alias("openai/gpt-6.2-sol-fast"), "inherit")
        tools, note = claudeexport.disallowed({"edit": "deny", "task": "deny", "bash": {"*": "deny", "git diff*": "allow"}, "websearch": "deny"})
        self.assertEqual(tools, ["Edit", "Write", "NotebookEdit", "Agent", "WebSearch"])
        self.assertIn("`git diff*`", note)
        self.assertEqual(claudeexport.disallowed({"bash": "deny"})[0], ["Bash"])

    def test_a_task_allowlist_is_a_sentence_not_a_denied_agent_tool(self):
        tools, note = claudeexport.disallowed({"edit": "deny", "task": {"*": "deny", "councillor-*": "allow"}})
        self.assertEqual(tools, ["Edit", "Write", "NotebookEdit"])
        self.assertIn("`councillor-*`", note)
        self.assertEqual(claudeexport.disallowed({"task": {"*": "deny"}})[0], ["Agent"])
        self.assertEqual(claudeexport.disallowed({"task": "deny"})[0], ["Agent"])

    def test_the_council_is_exported_as_a_vp_that_may_start_only_its_seats(self):
        files = claudeexport.render()
        council = files["agents/council.md"]
        head = council.split("\n---\n", 1)[0]
        self.assertNotIn("Agent", head)
        self.assertIn("## Council Response", council)
        self.assertIn("`councillor-*`", council)
        self.assertIn("./claude/agents/council.md", claudeexport.manifest_agents(files))

    def test_the_council_runs_n_seat_sessions_and_has_a_design_mode(self):
        council = claudeexport.render()["agents/council.md"]
        for text in ("A seat is a session, not an agent", "Seats requested: N", "round-robin", "batches of up to 8",
                     "Seat AA", "never shrink it silently", "## Design mode", "**Candidates:**", "Active council seats:"):
            self.assertIn(text, council)

    def test_export_to_another_folder_and_check(self):
        target = Path(tempfile.mkdtemp())
        self.assertEqual(claudeexport.main(["export", "--to", str(target), "--check"]), 1)
        self.assertEqual(claudeexport.main(["export", "--to", str(target)]), 0)
        self.assertEqual(claudeexport.main(["export", "--to", str(target), "--check"]), 0)
        self.assertTrue((target / "agents" / "verifier.md").is_file())
        self.assertTrue((target / "skills" / "orchestrate" / "SKILL.md").is_file())
        self.assertEqual(claudeexport.main(["export", "--to", str(target), "--preset", "nope"]), 2)

    def test_outside_the_plugin_names_are_bare_paths_are_real_and_your_own_files_stay(self):
        target = Path(tempfile.mkdtemp())
        (target / "agents").mkdir()
        (target / "agents" / "reviewer.md").write_text("my own reviewer\n", encoding="utf-8")
        self.assertEqual(claudeexport.main(["export", "--to", str(target)]), 0)
        self.assertEqual((target / "agents" / "reviewer.md").read_text(encoding="utf-8"), "my own reviewer\n")
        skill = (target / "skills" / "orchestrate" / "SKILL.md").read_text(encoding="utf-8")
        self.assertNotIn("agentgraph:impl-openai", skill)
        self.assertNotIn("$AGENTGRAPH_ROOT", skill)
        self.assertIn(f"{REPO.as_posix()}/bin/agentgraph", skill)

    def test_the_orchestrator_skill_carries_the_rules_with_the_claude_code_note(self):
        skill = claudeexport.render()["skills/orchestrate/SKILL.md"]
        self.assertTrue(skill.startswith("---\nname: orchestrate\n"))
        self.assertIn("Agent tool", skill)
        self.assertIn("$AGENTGRAPH_ROOT/bin/agentgraph", skill)
        self.assertIn("$AGENTGRAPH_ROOT/config/policy/delegation.md", skill)   # the delegation rules, graph check included



class ProjectInterviewExport(unittest.TestCase):
    def test_the_interview_rule_reaches_the_orchestrator_and_the_skill(self):
        rendered = claudeexport.render()
        for name in ("agents/orchestrator.md", "skills/orchestrate/SKILL.md"):
            self.assertIn("**Pre-task interview.**", rendered[name], name)
            self.assertIn("`project-interview`", rendered[name], name)
            self.assertIn("$AGENTGRAPH_ROOT/skills/project-interview/SKILL.md", rendered[name], name)
            self.assertIn("steer continues", rendered[name], name)
            self.assertIn("agentgraph.cmd", rendered[name], name)
            self.assertIn("verify directly", rendered[name], name)


if __name__ == "__main__":
    unittest.main()
