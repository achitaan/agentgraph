"""A group's lead may start exactly its members: setups.sync_team_permissions, teams.sync_permissions, the
`team` command's sync and the server's group ops, all on scratch copies (never the real preset file)."""
from __future__ import annotations

import contextlib
import io
import json
import shutil
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from agentgraph import setups, teams
from tests.test_teams import make_structure

ROOT = Path(__file__).resolve().parent.parent
TEMPLATE = ROOT / "config" / "oh-my-opencode-slim.json"


def task_of(config: Path, agent: str, preset: str | None = None):
    doc = json.loads(config.read_bytes())
    entry = doc["presets"][preset or doc["preset"]][agent]
    return entry.get("permission", {}).get("task", "<absent>")


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.structure = make_structure(self.tmp / "structure")
        self.config = self.tmp / "opencode" / "oh-my-opencode-slim.json"
        self.config.parent.mkdir()
        shutil.copyfile(TEMPLATE, self.config)
        self.backups = self.tmp / "opencode" / "backups"
        self.where = {"config": self.config, "backups": self.backups}
        self.original = self.config.read_bytes()
        self.presets = list(json.loads(self.original)["presets"])

    def sync(self):
        return teams.sync_permissions(self.structure, **self.where)


class Sync(Base):
    def test_add_lets_the_lead_start_exactly_its_members_in_every_preset(self):
        teams.add("reviewer", ["impl-openai", "impl-claude"], structure_dir=self.structure)
        result = self.sync()
        self.assertTrue(result["changed"])
        self.assertEqual(sorted(result["leads"]["reviewer"]), sorted(
            name for name in self.presets if "reviewer" in json.loads(self.original)["presets"][name]))
        for preset in result["leads"]["reviewer"]:
            self.assertEqual(task_of(self.config, "reviewer", preset),
                             {"*": "deny", "impl-openai": "allow", "impl-claude": "allow"})
        # nothing else in the file changed
        before, after = json.loads(self.original), json.loads(self.config.read_bytes())
        for preset in self.presets:
            after["presets"][preset].get("reviewer", {}).get("permission", {}).pop("task", None)
            before["presets"][preset].get("reviewer", {}).get("permission", {}).pop("task", None)
        self.assertEqual(after, before)
        # a second sync changes nothing and writes no record
        again = self.sync()
        self.assertFalse(again["changed"])
        self.assertIsNone(again["record"])

    def test_changing_the_members_updates_the_permission(self):
        teams.add("reviewer", ["impl-openai", "impl-claude"], structure_dir=self.structure)
        self.sync()
        teams.set_members("reviewer", ["designer"], self.structure)
        self.sync()
        self.assertEqual(task_of(self.config, "reviewer"), {"*": "deny", "designer": "allow"})

    def test_removing_the_group_reverts_the_permission_and_the_record_file(self):
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        self.sync()
        state = self.config.parent / setups.TEAM_STATE_NAME
        self.assertTrue(state.is_file())
        teams.remove("reviewer", self.structure)
        result = self.sync()
        self.assertIn("reviewer", result["reverted"])
        self.assertEqual(task_of(self.config, "reviewer"), "deny")
        self.assertEqual(json.loads(self.config.read_bytes()), json.loads(self.original))
        self.assertEqual(self.config.read_bytes(), self.original)  # "deny" goes back as the same bytes
        self.assertFalse(state.exists())

    def test_the_undo_record_restores_the_file_byte_for_byte(self):
        teams.add("reviewer", ["impl-openai", "impl-claude"], structure_dir=self.structure)
        result = self.sync()
        self.assertNotEqual(self.config.read_bytes(), self.original)
        setups.restore_preset(result["record"], **self.where)
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_after_a_preset_restore_a_removal_gives_back_quietly(self):
        # `preset restore` puts the preset file back but not the record of old values: the former lead's value is
        # already its old one, so the removal has nothing to give back and is no hand edit.
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        result = self.sync()
        setups.restore_preset(result["record"], **self.where)
        teams.remove("reviewer", self.structure)
        after = self.sync()
        self.assertEqual(after["notes"], [])
        self.assertEqual(self.config.read_bytes(), self.original)
        self.assertFalse((self.config.parent / setups.TEAM_STATE_NAME).exists())

    def test_after_a_preset_restore_a_lead_that_still_leads_gets_its_members_again(self):
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        setups.restore_preset(self.sync()["record"], **self.where)
        self.assertEqual(task_of(self.config, "reviewer"), "deny")
        self.assertTrue(self.sync()["changed"])
        self.assertEqual(task_of(self.config, "reviewer"), {"*": "deny", "impl-openai": "allow"})

    def test_a_lead_keeps_the_patterns_it_allowed(self):
        teams.add("council", ["researcher"], structure_dir=self.structure)
        self.sync()
        self.assertEqual(task_of(self.config, "council"),
                         {"*": "deny", "councillor-*": "allow", "researcher": "allow"})
        teams.remove("council", self.structure)
        self.sync()
        self.assertEqual(task_of(self.config, "council"), {"*": "deny", "councillor-*": "allow"})
        self.assertEqual(json.loads(self.config.read_bytes()), json.loads(self.original))

    def test_a_lead_without_a_task_permission_gets_one_and_loses_it_again(self):
        doc = json.loads(self.original)
        for preset in doc["presets"].values():
            if "designer" in preset:
                preset["designer"].pop("permission", None)
        self.config.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
        start = self.config.read_bytes()
        teams.add("designer", ["impl-openai"], structure_dir=self.structure)
        self.sync()
        self.assertEqual(task_of(self.config, "designer"), {"*": "deny", "impl-openai": "allow"})
        teams.remove("designer", self.structure)
        self.sync()
        self.assertEqual(self.config.read_bytes(), start)

    def test_a_hand_edited_permission_of_a_former_lead_is_left_alone(self):
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        self.sync()
        doc = json.loads(self.config.read_bytes())
        doc["presets"][doc["preset"]]["reviewer"]["permission"]["task"] = {"*": "deny", "verifier": "allow"}
        self.config.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
        teams.remove("reviewer", self.structure)
        result = self.sync()
        self.assertTrue(any("by hand" in note for note in result["notes"]))
        self.assertEqual(task_of(self.config, "reviewer"), {"*": "deny", "verifier": "allow"})

    def test_a_damaged_record_file_refuses_and_changes_nothing(self):
        (self.config.parent / setups.TEAM_STATE_NAME).write_text("{ broken", encoding="utf-8")
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        with self.assertRaises(setups.SetupError):
            self.sync()
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_a_lead_in_no_preset_is_noted(self):
        (self.structure / "30-verify" / "checker.md").write_text("Checks.\n", encoding="utf-8")
        teams.add("checker", ["impl-openai"], structure_dir=self.structure)
        result = self.sync()
        self.assertTrue(any("checker is in no preset" in note for note in result["notes"]))
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_no_structure_folder_refuses_rather_than_reverting_every_lead(self):
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        self.sync()
        with self.assertRaises(teams.TeamError):
            teams.sync_permissions(self.tmp / "missing", **self.where)
        self.assertEqual(task_of(self.config, "reviewer"), {"*": "deny", "impl-openai": "allow"})


class Command(Base):
    def run_main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = teams.main(["--structure", str(self.structure), *argv])
        return code, out.getvalue(), err.getvalue()

    def test_a_structure_copy_without_config_never_touches_a_preset_file(self):
        code, out, _ = self.run_main("add", "reviewer", "impl-openai", "--json")
        self.assertEqual(code, 0)
        self.assertNotIn("permissions", json.loads(out))
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_add_members_remove_with_config_sync_the_lead(self):
        config = ["--config", str(self.config)]
        code, out, _ = self.run_main("add", "reviewer", "impl-openai", *config, "--json")
        self.assertEqual(code, 0)
        answer = json.loads(out)
        self.assertTrue(answer["permissions"]["changed"])
        self.assertTrue((self.config.parent / "backups").is_dir())  # beside --config, never OpenCode's own
        self.assertEqual(task_of(self.config, "reviewer"), {"*": "deny", "impl-openai": "allow"})
        self.assertEqual(self.run_main("members", "reviewer", "designer", *config)[0], 0)
        self.assertEqual(task_of(self.config, "reviewer"), {"*": "deny", "designer": "allow"})
        self.assertEqual(self.run_main("remove", "reviewer", *config)[0], 0)
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_sync_permissions_on_its_own(self):
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        code, out, _ = self.run_main("sync-permissions", "--config", str(self.config))
        self.assertEqual(code, 0)
        self.assertIn("Undo: agentgraph preset restore", out)
        self.assertEqual(task_of(self.config, "reviewer"), {"*": "deny", "impl-openai": "allow"})
        code, out, _ = self.run_main("sync-permissions", "--config", str(self.config), "--json")
        self.assertFalse(json.loads(out)["permissions"]["changed"])

    def test_sync_permissions_on_a_structure_copy_without_config_is_refused_and_touches_no_preset_file(self):
        # The default preset file is a scratch one here, so a wrong write would show in it (never in the real one).
        default = self.tmp / "default" / "oh-my-opencode-slim.json"
        default.parent.mkdir()
        shutil.copyfile(TEMPLATE, default)
        before = default.read_bytes()
        teams.add("reviewer", ["impl-openai"], structure_dir=self.structure)
        with unittest.mock.patch.object(setups.skillset, "CONFIG", default), \
                unittest.mock.patch.object(setups.skillset, "BACKUPS", self.tmp / "default" / "backups"):
            code, out, _ = self.run_main("sync-permissions", "--json")
            self.assertEqual(code, 1)
            self.assertIn("--config", json.loads(out)["error"])
            code, _, err = self.run_main("sync-permissions")
            self.assertEqual(code, 1)
            self.assertIn("--config", err)
        self.assertEqual(default.read_bytes(), before)
        self.assertFalse((default.parent / setups.TEAM_STATE_NAME).exists())
        self.assertEqual(self.config.read_bytes(), self.original)

    def test_a_refused_sync_leaves_the_group_change_standing(self):
        self.config.write_text("{ not json", encoding="utf-8")
        code, out, _ = self.run_main("add", "reviewer", "impl-openai", "--config", str(self.config), "--json")
        self.assertEqual(code, 0)
        answer = json.loads(out)
        self.assertEqual(answer["team"]["lead"], "reviewer")
        self.assertTrue(any("not changed" in note for note in answer["notes"]))
        code, out, _ = self.run_main("sync-permissions", "--config", str(self.config), "--json")
        self.assertEqual(code, 1)
        self.assertIn("error", json.loads(out))


if __name__ == "__main__":
    unittest.main()
