"""The Claude Code plugin's agents, skill and commands are rendered from the toolkit's prompts and stay in step with them."""
import json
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
        self.assertEqual(servers["agentgraph"]["args"][-1], "agentgraph.mcpserver")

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
        self.assertIn("$AGENTGRAPH_ROOT/bin/agentgraph check", skill)


if __name__ == "__main__":
    unittest.main()
