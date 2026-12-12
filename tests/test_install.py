"""install.sh keeps what the user changed: first install, update, `.toolkit-new`, the merged preset file, backups
and restore. Everything runs on a scratch copy of the toolkit and a scratch config folder; the real config folder
is never read or written."""
import contextlib
import io
import json
import os
import re
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from urllib.parse import urlparse
from urllib.request import url2pathname

from tests.launch import home_env
from tests.winskip import CAN_SYMLINK, needs_symlinks, posix_only
from agentgraph import installer, portable

ROOT = Path(__file__).resolve().parent.parent
# Where there is no `sh` (native Windows), the installer runs through install.cmd's own Python entry, installcli.
# AGENTGRAPH_TEST_NO_SH=1 does the same anywhere, so the Mac can run that path too.
HAVE_SH = bool(shutil.which("sh")) and not os.environ.get("AGENTGRAPH_TEST_NO_SH")
CLI = ("import sys; from pathlib import Path; from agentgraph import installcli; "
       "sys.exit(installcli.main(sys.argv[2:], source=Path(sys.argv[1])))")
SKILLS = ("code-assurance", "engineering-delivery", "grilling")
PRESET = "oh-my-opencode-slim.json"
SLIM = "oh-my-opencode-slim"
PLUGINS = ("desktop-plugin", "tui-plugin", "harvest-plugin", "mode-plugin", "output-caps-plugin", "rollover-plugin")
FOLDERS = {"harvest-plugin": "agentgraph-harvest", "mode-plugin": "agentgraph-mode",
           "output-caps-plugin": "agentgraph-output-caps", "rollover-plugin": "agentgraph-rollover"}
MANUAL = 3  # the exit code of a run that leaves a config file for you to edit by hand


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, data):
    Path(path).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def append(path, text):
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(text)


class InstallCase(unittest.TestCase):
    def setUp(self):
        base = os.path.realpath(tempfile.mkdtemp(prefix="install-test-"))
        self.addCleanup(shutil.rmtree, base, ignore_errors=True)
        self.base = Path(base)
        self.kit = self.base / "kit"
        self.home = self.base / "home"
        self.t = self.home / ".config" / "opencode"
        (self.kit / "agentgraph").mkdir(parents=True)
        for name in ("install.sh", "agentgraph/installer.py", "agentgraph/portable.py", "agentgraph/osfs.py",
                     "agentgraph/paths.py"):
            if (ROOT / name).exists():
                shutil.copy2(ROOT / name, self.kit / name)
        shutil.copytree(ROOT / "commands", self.kit / "commands")
        shutil.copytree(ROOT / "config", self.kit / "config", ignore=shutil.ignore_patterns("side-chat"))
        (self.kit / "skills").mkdir()
        for name in SKILLS:
            shutil.copytree(ROOT / "skills" / name, self.kit / "skills" / name)
        for name in PLUGINS:  # the plugin folders' top-level files (the installer reads no more)
            (self.kit / name).mkdir()
            for path in (ROOT / name).iterdir():
                if path.is_file():
                    shutil.copy2(path, self.kit / name / path.name)
        # what the personal folder is made from (a small stand-in for the checkout's copies)
        (self.kit / "structure" / "01-core").mkdir(parents=True)
        (self.kit / "structure" / "01-core" / "orchestrator.md").write_text("kit agent\n", encoding="utf-8")
        (self.kit / "SKILLS.md").write_text("kit skills\n", encoding="utf-8")
        (self.kit / "task-profiles.md").write_text("kit profiles\n", encoding="utf-8")
        self.home.mkdir()

    def env(self):
        env = {**os.environ, **home_env(self.home), "OPENCODE_CONFIG_DIR": str(self.t),
               "AGENTGRAPH_PYTHON": sys.executable}  # the plugin entries name this Python, on every machine
        env.pop("AGENTGRAPH_PERSONAL", None)
        return env

    def cli(self, *args, check=True):
        """What install.cmd runs (agentgraph.installcli), against the scratch kit."""
        env = {**self.env(), "PYTHONPATH": str(ROOT)}
        proc = subprocess.run([sys.executable, "-P", "-c", CLI, str(self.kit), *args], env=env,
                              capture_output=True, text=True, encoding="utf-8")
        if check and proc.returncode:
            self.fail(f"install.cmd {args} failed: {proc.stdout}{proc.stderr}")
        return proc

    def sh(self, *args, check=True):
        if not HAVE_SH:
            return self.cli(*args, check=check)
        proc = subprocess.run(["sh", str(self.kit / "install.sh"), *args], env=self.env(), capture_output=True,
                              text=True)
        if check and proc.returncode:
            self.fail(f"install.sh {args} failed: {proc.stdout}{proc.stderr}")
        return proc

    def edit_kit(self, rel, text):
        append(self.kit / rel, text)

    def kit_json(self, change):
        data = read_json(self.kit / "config" / PRESET)
        change(data)
        write_json(self.kit / "config" / PRESET, data)

    def customize(self):
        """What a user does through the view and the improvement skills."""
        data = read_json(self.t / PRESET)
        data["preset"] = "fast"
        data["presets"]["fast"]["my-agent"] = {"model": "x/y"}
        data["presets"]["normal"]["explorer"]["model"] = "user/chosen-model"
        write_json(self.t / PRESET, data)
        (self.t / SLIM / "mine_append.md").write_text("my own prompt\n", encoding="utf-8")
        (self.t / SLIM / "fast" / "mine_append.md").write_text("my own fast prompt\n", encoding="utf-8")
        append(self.t / "skills" / "code-assurance" / "SKILL.md", "\nmy tweak\n")
        (self.t / "skills" / "code-assurance" / "my-notes.md").write_text("mine\n", encoding="utf-8")
        append(self.t / SLIM / "oracle_append.md", "\nmy oracle rule\n")
        (self.t / "skills" / "my-own-skill").mkdir()
        (self.t / "skills" / "my-own-skill" / "SKILL.md").write_text("# mine\n", encoding="utf-8")
        (self.t / "agents").mkdir()
        (self.t / "agents" / "mine.md").write_text("# my agent\n", encoding="utf-8")

    def toolkit_update(self):
        self.edit_kit("commands/flow.md", "\nnew flow text\n")
        self.edit_kit("skills/grilling/SKILL.md", "\nnew grilling text\n")
        self.edit_kit("skills/code-assurance/SKILL.md", "\nnew toolkit text\n")
        self.edit_kit(f"config/{SLIM}/oracle_append.md", "\nnew toolkit oracle rule\n")
        self.edit_kit(f"config/{SLIM}/verifier_append.md", "\nnew verifier rule\n")
        (self.kit / "skills" / "brand-new").mkdir()
        (self.kit / "skills" / "brand-new" / "SKILL.md").write_text("# new skill\n", encoding="utf-8")

        def change(data):
            data["presets"]["fast"]["new-agent"] = {"model": "toolkit/new"}
            data["presets"]["normal"]["new-agent"] = {"model": "toolkit/new"}
            data["presets"]["fast"]["verifier"]["model"] = "toolkit/better-verifier"
            data["presets"]["normal"]["explorer"]["model"] = "toolkit/other-explorer"
            data["presets"]["extra"] = {"orchestrator": {"model": "toolkit/o"}}
            data["new_key"] = 1
        self.kit_json(change)


class FirstInstall(InstallCase):
    def test_first_install_copies_toolkit_files(self):
        out = self.sh().stdout
        self.assertIn("item(s) installed", out)
        # the mirror holds portable.TOKEN where the installed file names this folder
        mirror = (self.kit / "config" / PRESET).read_bytes()
        # (a JSON file holds the path escaped: a Windows path has backslashes)
        self.assertEqual((self.t / PRESET).read_bytes(),
                         portable.render(mirror.decode("utf-8"), str(self.t), True).encode("utf-8"))
        self.assertEqual((self.t / "skills" / "grilling" / "SKILL.md").read_bytes(),
                         (self.kit / "skills" / "grilling" / "SKILL.md").read_bytes())
        self.assertTrue((self.t / SLIM / "fast").is_dir())
        self.assertTrue((self.t / "commands" / "flow.md").is_file())
        self.assertTrue((self.t / installer.MANIFEST).is_file())
        self.assertFalse((self.t / "backups").exists())

    def test_dry_run_writes_nothing(self):
        out = self.sh("--dry-run").stdout
        self.assertIn("would change", out)
        self.assertFalse(self.t.exists())

    def test_second_install_changes_nothing(self):
        self.sh()
        self.assertIn("Nothing to change.", self.sh().stdout)
        self.assertFalse((self.t / "backups").exists())

    def test_existing_agents_file_is_kept_and_toolkit_copy_is_beside(self):
        self.t.mkdir(parents=True)
        (self.t / "AGENTS.md").write_text("# mine\n", encoding="utf-8")
        out = self.sh().stdout
        self.assertEqual((self.t / "AGENTS.md").read_text(encoding="utf-8"), "# mine\n")
        self.assertTrue((self.t / "AGENTS.md.toolkit-new").is_file())
        self.assertIn("AGENTS.md.toolkit-new", out)


class Update(InstallCase):
    def setUp(self):
        super().setUp()
        self.sh()
        self.customize()
        self.toolkit_update()
        self.out = self.sh().stdout

    def test_preset_agents_and_edited_values_survive(self):
        data = read_json(self.t / PRESET)
        self.assertEqual(data["preset"], "fast")
        self.assertIn("my-agent", data["presets"]["fast"])
        self.assertEqual(data["presets"]["normal"]["explorer"]["model"], "user/chosen-model")

    def test_preset_file_gets_toolkit_additions_and_untouched_values(self):
        data = read_json(self.t / PRESET)
        self.assertEqual(data["presets"]["fast"]["new-agent"]["model"], "toolkit/new")
        self.assertIn("new-agent", data["presets"]["normal"])
        self.assertEqual(data["presets"]["fast"]["verifier"]["model"], "toolkit/better-verifier")
        self.assertIn("extra", data["presets"])
        self.assertEqual(data["new_key"], 1)

    def test_user_created_files_are_never_deleted(self):
        for rel in (f"{SLIM}/mine_append.md", f"{SLIM}/fast/mine_append.md", "skills/code-assurance/my-notes.md",
                    "skills/my-own-skill/SKILL.md", "agents/mine.md"):
            self.assertTrue((self.t / rel).is_file(), rel)

    def test_edited_files_keep_the_users_text_with_toolkit_copy_beside(self):
        skill = self.t / "skills" / "code-assurance" / "SKILL.md"
        self.assertIn("my tweak", skill.read_text(encoding="utf-8"))
        self.assertNotIn("new toolkit text", skill.read_text(encoding="utf-8"))
        self.assertIn("new toolkit text", Path(str(skill) + ".toolkit-new").read_text(encoding="utf-8"))
        oracle = self.t / SLIM / "oracle_append.md"
        self.assertIn("my oracle rule", oracle.read_text(encoding="utf-8"))
        self.assertIn("new toolkit oracle rule", Path(str(oracle) + ".toolkit-new").read_text(encoding="utf-8"))
        self.assertIn("oracle_append.md.toolkit-new", self.out)

    def test_untouched_files_get_the_update_and_new_files_arrive(self):
        self.assertIn("new flow text", (self.t / "commands" / "flow.md").read_text(encoding="utf-8"))
        self.assertIn("new grilling text", (self.t / "skills" / "grilling" / "SKILL.md").read_text(encoding="utf-8"))
        self.assertIn("new verifier rule", (self.t / SLIM / "verifier_append.md").read_text(encoding="utf-8"))
        self.assertTrue((self.t / "skills" / "brand-new" / "SKILL.md").is_file())
        self.assertFalse((self.t / "commands" / "flow.md.toolkit-new").exists())

    def test_replaced_files_are_backed_up_and_restorable(self):
        listing = self.sh("--list-backups").stdout
        self.assertIn("pre-toolkit", listing)
        name = listing.split()[0]
        backup = self.t / "backups" / name
        self.assertIn("commands/flow.md", {p.relative_to(backup).as_posix() for p in backup.rglob("*") if p.is_file()})
        preview = self.sh("--restore", name, "--dry-run").stdout
        self.assertIn("would be restored", preview)
        self.assertIn("new flow text", (self.t / "commands" / "flow.md").read_text(encoding="utf-8"))
        self.sh("--restore", name)
        self.assertNotIn("new flow text", (self.t / "commands" / "flow.md").read_text(encoding="utf-8"))
        self.assertEqual(read_json(self.t / PRESET)["preset"], "fast")  # the backup holds the file as it was
        self.assertTrue(any("pre-restore" in p.name for p in (self.t / "backups").iterdir()))

    def test_a_third_install_is_quiet_and_keeps_the_copies_beside(self):
        again = self.sh().stdout
        self.assertIn("Nothing to change.", again)
        self.assertTrue((self.t / "skills" / "code-assurance" / "SKILL.md.toolkit-new").is_file())

    def test_merging_by_hand_clears_the_toolkit_copy(self):
        skill = self.t / "skills" / "code-assurance" / "SKILL.md"
        shutil.copy2(self.kit / "skills" / "code-assurance" / "SKILL.md", skill)
        self.sh()
        self.assertFalse(Path(str(skill) + ".toolkit-new").exists())


class Edges(InstallCase):
    def test_a_file_you_removed_is_not_brought_back_until_the_toolkit_changes_it(self):
        self.sh()
        (self.t / "commands" / "note.md").unlink()
        self.assertIn("Nothing to change.", self.sh().stdout)
        self.assertFalse((self.t / "commands" / "note.md").exists())
        self.edit_kit("commands/note.md", "\nchanged\n")
        self.sh()
        self.assertFalse((self.t / "commands" / "note.md").exists())
        self.assertTrue((self.t / "commands" / "note.md.toolkit-new").is_file())

    def test_install_over_an_older_install_without_manifest_keeps_differing_files(self):
        self.sh()
        (self.t / installer.MANIFEST).unlink()
        append(self.t / "commands" / "flow.md", "mine\n")
        before = (self.t / "commands" / "spend.md").read_text(encoding="utf-8")
        self.edit_kit("commands/spend.md", "\nnew\n")
        self.sh()
        self.assertIn("mine", (self.t / "commands" / "flow.md").read_text(encoding="utf-8"))
        self.assertEqual((self.t / "commands" / "spend.md").read_text(encoding="utf-8"), before)
        self.assertTrue((self.t / "commands" / "spend.md.toolkit-new").is_file())

    def test_invalid_preset_file_is_left_alone(self):
        self.sh()
        (self.t / PRESET).write_text("{ not json", encoding="utf-8")
        self.kit_json(lambda d: d.update(new_key=2))
        proc = self.sh()
        self.assertEqual((self.t / PRESET).read_text(encoding="utf-8"), "{ not json")
        self.assertTrue((self.t / (PRESET + ".toolkit-new")).is_file())
        self.assertIn("left alone", proc.stdout)

    @needs_symlinks
    def test_target_folder_that_is_a_link_is_installed_into(self):
        real = self.base / "real"
        real.mkdir()
        (self.home / ".config").mkdir()
        os.symlink(real, self.t, target_is_directory=True)
        self.sh()
        self.assertTrue((real / "commands" / "flow.md").is_file())
        self.assertTrue((real / installer.MANIFEST).is_file())
        self.assertIn("Nothing to change.", self.sh().stdout)

    @needs_symlinks
    def test_a_linked_parent_of_the_target_is_installed_through(self):
        real = self.base / "dotfiles"
        real.mkdir()
        os.symlink(real, self.home / ".config", target_is_directory=True)
        self.sh()
        self.assertTrue((real / "opencode" / "commands" / "flow.md").is_file())

    @needs_symlinks
    def test_links_below_the_target_are_still_refused(self):
        outside = self.base / "outside"
        outside.mkdir()
        self.t.mkdir(parents=True)
        os.symlink(outside, self.t / "skills", target_is_directory=True)
        self.assertNotEqual(self.sh(check=False).returncode, 0)
        self.assertEqual(list(outside.iterdir()), [])

    def test_restore_refuses_other_folders(self):
        self.sh()
        (self.t / "backups" / "2026-01-01-skill-files").mkdir(parents=True)
        proc = self.sh("--restore", "2026-01-01-skill-files", check=False)
        self.assertNotEqual(proc.returncode, 0)
        proc = self.sh("--restore", "../../../etc", check=False)
        self.assertNotEqual(proc.returncode, 0)

    def test_unknown_option_is_refused(self):
        self.assertNotEqual(self.sh("--bogus", check=False).returncode, 0)
        self.assertFalse(self.t.exists())


class Safety(InstallCase):
    """Writes land whole or not at all; a file the user started merging is never overwritten; restore is honest."""

    def setUp(self):
        super().setUp()
        self.sh()
        self.edit_kit("commands/flow.md", "\nnew flow text\n")

    def run_installer(self):
        return installer.Installer(self.kit, self.t, ["flow"], out=lambda *_: None).run()

    def fail_replace(self, only=None):
        real = os.replace

        def replace(src, dst, *args, **kw):
            if only is None or str(dst).endswith(only):
                raise OSError("injected")
            return real(src, dst, *args, **kw)
        return mock.patch.object(installer.os, "replace", replace)

    def names(self, folder):
        return sorted(p.name for p in folder.iterdir())

    def test_a_failed_file_write_leaves_the_old_file_whole(self):
        flow = self.t / "commands" / "flow.md"
        before, listing = flow.read_bytes(), self.names(flow.parent)
        with self.fail_replace(), self.assertRaises(OSError):
            self.run_installer()
        self.assertEqual(flow.read_bytes(), before)
        self.assertEqual(self.names(flow.parent), listing)

    def test_a_failed_manifest_write_leaves_the_old_manifest_whole(self):
        manifest = self.t / installer.MANIFEST
        before = manifest.read_bytes()
        with self.fail_replace(installer.MANIFEST), self.assertRaises(OSError):
            self.run_installer()
        self.assertEqual(manifest.read_bytes(), before)
        self.assertEqual([n for n in self.names(self.t) if n.startswith(".toolkit-install")], [installer.MANIFEST])

    def test_a_failed_merge_write_leaves_the_preset_file_whole(self):
        self.kit_json(lambda d: d.update(new_key=1))
        preset = self.t / PRESET
        before = preset.read_bytes()
        with self.fail_replace(PRESET), self.assertRaises(OSError):
            self.run_installer()
        self.assertEqual(preset.read_bytes(), before)

    @posix_only
    def test_a_merge_keeps_the_file_mode(self):
        self.kit_json(lambda d: d.update(new_key=1))
        os.chmod(self.t / PRESET, 0o600)
        self.run_installer()
        self.assertEqual((self.t / PRESET).stat().st_mode & 0o777, 0o600)
        self.assertEqual(read_json(self.t / PRESET)["new_key"], 1)

    def test_a_failed_restore_write_leaves_the_file_whole(self):
        self.sh()
        name = self.sh("--list-backups").stdout.split()[0]
        flow = self.t / "commands" / "flow.md"
        before = flow.read_bytes()
        with self.fail_replace(), self.assertRaises(OSError):
            installer.restore(self.t, name, out=lambda *_: None)
        self.assertEqual(flow.read_bytes(), before)

    def test_a_toolkit_copy_you_started_merging_is_backed_up_not_replaced(self):
        flow = self.t / "commands" / "flow.md"
        append(flow, "my edit\n")
        self.sh()
        beside = self.t / "commands" / "flow.md.toolkit-new"
        append(beside, "my merge in progress\n")
        self.edit_kit("commands/flow.md", "\nthird version\n")
        out = self.sh().stdout
        self.assertIn("third version", beside.read_text(encoding="utf-8"))
        self.assertNotIn("my merge in progress", beside.read_text(encoding="utf-8"))
        kept = [p for p in (self.t / "backups").rglob("flow.md.toolkit-new")]
        self.assertEqual(len(kept), 1)
        self.assertIn("my merge in progress", kept[0].read_text(encoding="utf-8"))
        self.assertIn("backups", out)
        self.assertIn("flow.md.toolkit-new", out)

    def test_restore_puts_the_manifest_back_so_a_file_you_never_changed_is_no_conflict(self):
        """A restore undoes an install, its record included: flow.md was the toolkit's (never changed by you) before
        the update, so after the restore the next install updates it again instead of calling it yours."""
        manifest_before = read_json(self.t / installer.MANIFEST)["files"]["commands/flow.md"]
        self.sh()  # flow.md is now the toolkit's new version; the old one is in a backup
        flow = self.t / "commands" / "flow.md"
        name = self.sh("--list-backups").stdout.split()[0]
        old_text = (self.t / "backups" / name / "commands" / "flow.md").read_text(encoding="utf-8")
        out = self.sh("--restore", name).stdout
        self.assertEqual(flow.read_text(encoding="utf-8"), old_text)
        self.assertEqual(read_json(self.t / installer.MANIFEST)["files"]["commands/flow.md"], manifest_before)
        out = self.sh().stdout
        self.assertEqual(flow.read_bytes(), (self.kit / "commands" / "flow.md").read_bytes())
        self.assertFalse((self.t / "commands" / "flow.md.toolkit-new").exists())
        self.assertNotIn("flow.md.toolkit-new", out)

    def test_restore_of_a_merged_preset_brings_back_its_merge_base(self):
        """The preset file is merged against the toolkit's last copy; a restore puts that base back too, so the
        toolkit's change arrives again on the next install and your own value stays."""
        data = read_json(self.t / PRESET)
        data["preset"] = "fast"  # yours
        write_json(self.t / PRESET, data)
        self.kit_json(lambda d: d["presets"]["fast"]["verifier"].update(model="toolkit/better-verifier"))
        self.sh()
        self.assertEqual(read_json(self.t / PRESET)["presets"]["fast"]["verifier"]["model"], "toolkit/better-verifier")
        name = self.sh("--list-backups").stdout.split()[0]
        self.sh("--restore", name)
        self.assertNotEqual(read_json(self.t / PRESET)["presets"]["fast"]["verifier"]["model"], "toolkit/better-verifier")
        self.sh()
        data = read_json(self.t / PRESET)
        self.assertEqual(data["presets"]["fast"]["verifier"]["model"], "toolkit/better-verifier")
        self.assertEqual(data["preset"], "fast")

    def test_a_backup_from_before_the_manifest_copy_still_counts_restored_files_as_yours(self):
        """Backups made by an older installer hold no copy of the manifest: those keep the old rule (the restored
        file counts as yours, and the toolkit's version is written beside it)."""
        self.sh()
        flow = self.t / "commands" / "flow.md"
        name = self.sh("--list-backups").stdout.split()[0]
        (self.t / "backups" / name / installer.MANIFEST).unlink(missing_ok=True)
        old_text = (self.t / "backups" / name / "commands" / "flow.md").read_text(encoding="utf-8")
        out = self.sh("--restore", name).stdout
        self.assertIn(".toolkit-new", out)
        self.sh()
        self.assertEqual(flow.read_text(encoding="utf-8"), old_text)
        self.assertEqual((self.t / "commands" / "flow.md.toolkit-new").read_bytes(),
                         (self.kit / "commands" / "flow.md").read_bytes())

    def test_a_restore_can_be_undone_with_the_record_as_it_was(self):
        self.sh()
        first = self.sh("--list-backups").stdout.split()[0]
        files = read_json(self.t / installer.MANIFEST)["files"]
        self.sh("--restore", first)
        undo = [n for n in self.sh("--list-backups").stdout.split() if "-pre-restore." in n][0]
        self.sh("--restore", undo)
        self.assertEqual((self.t / "commands" / "flow.md").read_bytes(), (self.kit / "commands" / "flow.md").read_bytes())
        self.assertEqual(read_json(self.t / installer.MANIFEST)["files"], files)
        self.assertIn("Nothing to change.", self.sh().stdout)

    @needs_symlinks
    def test_restore_refuses_a_backups_folder_that_is_a_link(self):
        self.sh()
        name = self.sh("--list-backups").stdout.split()[0]
        moved = self.base / "elsewhere"
        shutil.move(str(self.t / "backups"), str(moved))
        os.symlink(moved, self.t / "backups", target_is_directory=True)
        proc = self.sh("--restore", name, check=False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("symlink", proc.stderr)


class InstallCmdPath(InstallCase):
    """The same work through install.cmd's Python entry (agentgraph.installcli): it runs on every system."""

    def test_first_install_is_complete_and_the_second_run_changes_nothing(self):
        self.cli()
        self.assertTrue((self.t / "commands" / "flow.md").is_file())
        self.assertTrue((self.t / installer.MANIFEST).is_file())
        self.assertIn("Nothing to change.", self.cli().stdout)

    def test_dry_run_writes_nothing(self):
        proc = self.cli("--dry-run")
        self.assertIn("Nothing was written", proc.stdout)
        self.assertFalse(self.t.exists())

    def test_a_replaced_file_is_backed_up_and_can_be_restored(self):
        self.cli()
        self.edit_kit("commands/flow.md", "\nnew toolkit line\n")
        self.cli()
        name = self.cli("--list-backups").stdout.split()[0]
        self.assertIn("-pre-toolkit.", name)
        self.cli("--restore", name)
        self.assertNotIn("new toolkit line", (self.t / "commands" / "flow.md").read_text(encoding="utf-8"))

    def test_a_bad_option_and_a_path_as_a_backup_name_are_refused(self):
        self.assertEqual(self.cli("--bogus", check=False).returncode, 2)
        self.cli()
        self.assertNotEqual(self.cli("--restore", "..\\..\\..\\etc", check=False).returncode, 0)
        self.assertNotEqual(self.cli("--restore", "../../../etc", check=False).returncode, 0)


@unittest.skipUnless(shutil.which("rsync") and shutil.which("sh"), "sync.sh needs rsync and sh (it is a Unix-only, optional tool)")
class Sync(InstallCase):
    """sync.sh takes the author's heading and skill exclusions from sync.conf, not from its own source."""

    def setUp(self):
        super().setUp()
        shutil.copy2(ROOT / "sync.sh", self.kit / "sync.sh")
        # sync.sh also runs agentgraph.policygen against config/policy, so the copy needs them
        shutil.copytree(ROOT / "agentgraph", self.kit / "agentgraph", dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("__pycache__"))
        shutil.copytree(ROOT / "config" / "policy", self.kit / "config" / "policy", dirs_exist_ok=True)
        self.sh()
        (self.t / "skills" / "private-one").mkdir()
        (self.t / "skills" / "private-one" / "SKILL.md").write_text("private\n", encoding="utf-8")
        (self.t / "AGENTS.md").write_text("# Rules\nshared rule\n# My notes\nsecret note\n", encoding="utf-8")

    def sync(self):
        proc = subprocess.run(["sh", str(self.kit / "sync.sh")], env=self.env(), capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        return proc.stdout

    def test_without_sync_conf_nothing_author_specific_is_assumed(self):
        before = (self.kit / "config" / "AGENTS.md").read_bytes()
        self.assertIn("AGENTS_CUT_MARKER is not set", self.sync())
        self.assertEqual((self.kit / "config" / "AGENTS.md").read_bytes(), before)
        self.assertTrue((self.kit / "skills" / "private-one").is_dir())

    def test_sync_conf_sets_the_heading_and_the_exclusions(self):
        (self.kit / "sync.conf").write_text('SEPARATE_SKILLS="private-one"\nAGENTS_CUT_MARKER="# My notes"\n', encoding="utf-8")
        self.sync()
        self.assertEqual((self.kit / "config" / "AGENTS.md").read_text(encoding="utf-8"), "# Rules\nshared rule\n")
        self.assertFalse((self.kit / "skills" / "private-one").exists())

    def test_the_authors_conf_keeps_todays_values(self):
        text = (ROOT / "sync.conf.example").read_text(encoding="utf-8")
        self.assertIn("SEPARATE_SKILLS=", text)
        self.assertIn("AGENTS_CUT_MARKER=", text)
        self.assertIn("sync.conf", (ROOT / ".gitignore").read_text(encoding="utf-8").split())


# ---------------------------------------------------------------- --with-plugins

SECRET = "fixture-private-value-7f3a"  # stands for anything of yours in a config file: never printed


def tree_hash(folder):
    """One hash of every file below `folder` (names and bytes); a folder that is not there hashes as empty."""
    import hashlib
    digest = hashlib.sha256()
    for path in sorted(Path(folder).rglob("*")) if Path(folder).exists() else []:
        if path.is_file():
            digest.update(path.relative_to(folder).as_posix().encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()


def tree_state(folder):
    """Every file below `folder` with its bytes, or its size, time and mode where it cannot be read."""
    found = []
    for path in sorted(Path(folder).rglob("*")) if Path(folder).exists() else []:
        if path.is_file():
            try:
                found.append((path.relative_to(folder).as_posix(), path.read_bytes()))
            except PermissionError:
                info = path.stat()
                found.append((path.relative_to(folder).as_posix(), (info.st_size, info.st_mtime_ns, info.st_mode)))
    return found


def tree_modes(folder):
    """Every file and folder below `folder` (and the folder itself) with its mode, and each file's bytes where it can
    be read."""
    found = []
    for path in [Path(folder), *sorted(Path(folder).rglob("*"))] if Path(folder).exists() else []:
        info = path.lstat()
        try:
            data = path.read_bytes() if path.is_file() else None
        except PermissionError:
            data = (info.st_size, info.st_mtime_ns)
        found.append((path.relative_to(folder).as_posix(), stat.S_IMODE(info.st_mode), data))
    return found


def only_inserted(old, new):
    """Whether `new` is `old` with text inserted and nothing of `old` changed, moved or removed."""
    import difflib
    ops = difflib.SequenceMatcher(None, old, new, autojunk=False).get_opcodes()
    return all(tag in ("equal", "insert") for tag, *_ in ops)


def entries(path, key="plugins"):
    return read_json(path).get(key, [])


def cfg(*items, key="plugins"):
    """A config file listing `items` (paths are written with json.dumps, so Windows paths stay valid JSON)."""
    return json.dumps({key: list(items)}) + "\n"


def package_of(entry):
    return entry["package"] if isinstance(entry, dict) else entry[0] if isinstance(entry, list) else entry


def path_of(entry):
    """The folder an entry names, as a Path. The terminal plugin's entry is a `file:///C:/...` address on Windows
    (OpenCode there wants a full file URI, see config/PLUGINS.md; the installer writes it with `as_uri()`)."""
    package = package_of(entry)
    if isinstance(package, str) and package.startswith("file:"):
        return Path(url2pathname(urlparse(package).path))
    return Path(package)


class PluginCase(InstallCase):
    def setUp(self):
        super().setUp()
        self.oc = self.t / "opencode.json"
        self.cj = self.t / "cli.json"

    def fixtures(self, oc=None, cj=None):
        self.t.mkdir(parents=True, exist_ok=True)
        self.oc.write_bytes((oc if oc is not None else
                             '{\n  "model": "x/y",\n  "plugin": ["oh-my-opencode-slim"],\n  "zeta": {"token": "%s"},\n'
                             '  "alpha": [1, 2]\n}\n' % SECRET).encode("utf-8"))
        self.cj.write_bytes((cj if cj is not None else
                             '{\n  "$schema": "https://opencode.ai/v2/cli.json",\n  "plugins": [\n'
                             '    "oh-my-opencode-slim"\n  ],\n  "theme": "%s"\n}\n' % SECRET).encode("utf-8"))

    def second_checkout(self, name="second-checkout"):
        """The plugin folders of another clone of the toolkit, at another path."""
        root = self.base / name
        for plugin in PLUGINS:
            shutil.copytree(self.kit / plugin, root / plugin, dirs_exist_ok=True)
        (root / "tui-plugin" / "src").mkdir(exist_ok=True)
        (root / "tui-plugin" / "src" / "tui.js").write_text("export default {};\n", encoding="utf-8")
        return root

    def plugin_run(self, *args, check=True):
        proc = self.sh("--with-plugins", *args, check=False)
        if check and proc.returncode:
            self.fail(f"--with-plugins {args} failed ({proc.returncode}): {proc.stdout}{proc.stderr}")
        return proc


class WithPlugins(PluginCase):
    def test_without_the_flag_nothing_changes_in_the_config_files(self):
        self.fixtures()
        before = (self.oc.read_bytes(), self.cj.read_bytes())
        out = self.sh().stdout
        self.assertEqual((self.oc.read_bytes(), self.cj.read_bytes()), before)
        self.assertFalse((self.t / "plugins").exists())
        self.assertNotIn("desktop-plugin", out)
        self.assertNotIn("restart", out.lower())

    def test_dry_run_writes_nothing_and_names_the_entries_per_file(self):
        self.fixtures()
        before = tree_hash(self.t)
        proc = self.plugin_run("--dry-run")
        self.assertEqual(tree_hash(self.t), before)
        out = proc.stdout
        added = [line for line in out.splitlines() if line.startswith("add ")]  # (each file's backup has its own line)
        oc_line = [line for line in added if line.split(": ")[0].endswith("opencode.json")]
        cj_line = [line for line in added if line.split(": ")[0].endswith("cli.json")]
        self.assertEqual([line for line in out.splitlines() if line.startswith("backup ")],
                         [f"backup  {self.oc}", f"backup  {self.cj}"])
        self.assertEqual(len(oc_line), 1, out)
        self.assertIn("desktop-plugin", oc_line[0])
        self.assertIn("compaction.background", oc_line[0])
        self.assertEqual(len(cj_line), 1, out)
        self.assertIn("tui-plugin", cj_line[0])
        for folder in FOLDERS.values():
            self.assertIn(folder, out)
        self.assertNotIn(SECRET, out + proc.stderr)
        self.assertNotIn("oh-my-opencode-slim\"", out)
        self.assertIn("Nothing was written", out)

    def test_the_six_are_registered_the_way_the_manual_setup_does(self):
        self.fixtures()
        self.plugin_run()
        desktop = [e for e in entries(self.oc) if package_of(e).endswith("desktop-plugin")]
        self.assertEqual(len(desktop), 1)
        self.assertEqual(Path(desktop[0]["package"]), self.kit / "desktop-plugin")
        self.assertEqual(desktop[0]["options"]["python"], sys.executable)
        self.assertEqual(Path(desktop[0]["options"]["home"]), self.kit)
        self.assertIs(read_json(self.oc)["compaction"]["background"], False)
        tui = [e for e in entries(self.cj) if package_of(e).endswith("tui-plugin")]
        self.assertEqual(len(tui), 1)
        self.assertEqual(tui[0]["options"]["python"], sys.executable)
        for repo_name, folder in FOLDERS.items():
            for path in (self.kit / repo_name).iterdir():
                if path.name == "index.js" or path.suffix == ".json":
                    self.assertEqual((self.t / "plugins" / folder / path.name).read_bytes(), path.read_bytes())
            self.assertFalse((self.t / "plugins" / folder / "test.js").exists())
        status = installer.plugin_status(self.t)
        self.assertEqual([s["plugin"] for s in status], list(PLUGINS))
        self.assertTrue(all(s["registered"] for s in status), status)
        self.assertFalse(any("problem" in s for s in status), status)

    def test_everything_else_in_the_files_survives_byte_for_byte(self):
        oc = ('{\r\n\t"zeta": {"token": "%s", "n": 1.50},\r\n\t"plugins": [\r\n\t\t"oh-my-opencode-slim",\r\n'
              '\t\t{"package": "./other-plugin", "options": {"k": "\\u00e9"}}\r\n\t],\r\n\t"compaction": {"keep": 3},\r\n'
              '\t"alpha": "caf\u00e9"\r\n}\r\n' % SECRET)
        cj = '{"theme": "%s", "plugin": ["a"]}' % SECRET  # one line, no final newline, no "plugins" yet
        self.fixtures(oc, cj)
        old_oc, old_cj = self.oc.read_bytes().decode("utf-8"), self.cj.read_bytes().decode("utf-8")
        self.plugin_run()
        new_oc, new_cj = self.oc.read_bytes().decode("utf-8"), self.cj.read_bytes().decode("utf-8")  # CRLF kept
        self.assertTrue(only_inserted(old_oc, new_oc), new_oc)
        self.assertTrue(only_inserted(old_cj, new_cj), new_cj)
        self.assertEqual(list(read_json(self.oc)), ["zeta", "plugins", "compaction", "alpha"])
        self.assertEqual(read_json(self.oc)["compaction"], {"keep": 3, "background": False})
        self.assertEqual(package_of(entries(self.oc)[1]), "./other-plugin")
        self.assertEqual(list(read_json(self.cj)), ["theme", "plugin", "plugins"])
        self.assertNotIn("\n\t", new_oc.replace("\r\n", ""))  # the inserted lines keep the file's CRLF

    def test_a_second_run_changes_nothing(self):
        self.fixtures()
        self.plugin_run()
        before = tree_hash(self.t)
        out = self.plugin_run().stdout
        self.assertIn("Nothing to change.", out)
        self.assertEqual(tree_hash(self.t), before)

    def test_an_entry_you_already_have_is_left_alone_and_reported(self):
        second = self.second_checkout()
        shutil.copytree(second / "tui-plugin", second / "agentgraph-tui")
        oc = cfg({"package": str(second / "desktop-plugin")}, str(second / "rollover-plugin"))
        cj = cfg([str(second / "agentgraph-tui"), {"mode": "prepend"}])
        self.fixtures(oc, cj)
        proc = self.plugin_run()
        self.assertEqual(self.cj.read_text(encoding="utf-8"), cj)
        self.assertEqual([package_of(e) for e in entries(self.oc)],
                         [str(second / "desktop-plugin"), str(second / "rollover-plugin")])
        self.assertFalse((self.t / "plugins" / "agentgraph-rollover").exists())
        self.assertNotIn("compaction", read_json(self.oc))  # the rollover plugin is not being installed here
        out = proc.stdout
        for name in ("desktop-plugin", "tui-plugin", "rollover-plugin"):
            self.assertTrue(any(name in line and "already" in line for line in out.splitlines()), (name, out))
        self.assertNotIn(str(second), out)

    def test_a_file_a_round_trip_would_damage_is_not_rewritten(self):
        cases = {
            "comment": '{\n  // my comment\n  "plugins": []\n}\n',
            "block comment": '{ /* mine */ "plugins": [] }\n',
            "trailing comma": '{\n  "plugins": ["a",],\n}\n',
            "duplicate key": '{"plugins": [], "plugins": ["a"]}\n',
            "plugins not a list": '{"plugins": {"a": 1}}\n',
            "not an object": '["a"]\n',
            "compaction a string": '{"compaction": "x"}\n',
            "compaction null": '{"compaction": null}\n',
            "compaction a number": '{"compaction": 1}\n',
            "compaction a list": '{"compaction": []}\n',
        }
        for label, text in cases.items():
            with self.subTest(label):
                shutil.rmtree(self.t, ignore_errors=True)
                self.fixtures(text)
                proc = self.plugin_run(check=False)
                self.assertEqual(proc.returncode, MANUAL, proc.stdout + proc.stderr)
                self.assertEqual(self.oc.read_text(encoding="utf-8"), text)
                self.assertIn("by hand", proc.stdout)
                self.assertIn("desktop-plugin", proc.stdout)
                self.assertIn('"background": false', proc.stdout)
                self.assertEqual(len([e for e in entries(self.cj) if package_of(e).endswith("tui-plugin")]), 1)
                self.assertTrue((self.t / "plugins" / "agentgraph-rollover" / "index.js").is_file())

    def test_missing_files_are_created_minimal(self):
        self.plugin_run()
        oc = read_json(self.oc)
        self.assertEqual(set(oc), {"plugins", "compaction"})
        self.assertEqual(oc["compaction"], {"background": False})
        self.assertEqual([Path(package_of(e)).name for e in oc["plugins"]], ["desktop-plugin"])
        cj = read_json(self.cj)
        self.assertEqual(set(cj), {"plugins"})
        self.assertEqual([Path(package_of(e)).name for e in cj["plugins"]], ["tui-plugin"])

    def test_a_jsonc_file_beside_a_missing_json_one_is_not_shadowed(self):
        self.t.mkdir(parents=True)
        (self.t / "opencode.jsonc").write_text('{ // mine\n}\n', encoding="utf-8")
        proc = self.plugin_run(check=False)
        self.assertEqual(proc.returncode, MANUAL)
        self.assertFalse(self.oc.exists())
        self.assertIn("opencode.jsonc", proc.stdout)
        self.assertEqual((self.t / "opencode.jsonc").read_text(encoding="utf-8"), '{ // mine\n}\n')

    def test_changed_files_are_backed_up_and_restore_puts_them_back(self):
        self.fixtures()
        before = (self.oc.read_bytes(), self.cj.read_bytes())
        self.plugin_run()
        names = [n for n in self.sh("--list-backups").stdout.split() if "-pre-toolkit." in n]
        self.assertEqual(len(names), 1)
        self.sh("--restore", names[0])
        self.assertEqual((self.oc.read_bytes(), self.cj.read_bytes()), before)

    def test_a_compaction_value_you_set_is_never_flipped(self):
        self.fixtures('{"compaction": {"background": true}}\n')
        proc = self.plugin_run()
        self.assertIs(read_json(self.oc)["compaction"]["background"], True)
        line = [line for line in proc.stdout.splitlines() if "compaction.background" in line]
        self.assertTrue(line and "false" in " ".join(line), proc.stdout)
        rollover = [s for s in installer.plugin_status(self.t) if s["plugin"] == "rollover-plugin"][0]
        self.assertEqual((rollover["registered"], rollover["problem"]), (True, "compaction.background is not false"))

    def test_an_existing_plugin_folder_gets_the_new_code_and_keeps_its_settings(self):
        folder = self.t / "plugins" / "agentgraph-rollover"
        folder.mkdir(parents=True)
        (folder / "index.js").write_text("// an older copy\n", encoding="utf-8")
        mine = b'{\n  "enabled": true,\n  "chat_agents": ["orchestrator"]\n}\n'
        (folder / "rollover.json").write_bytes(mine)
        self.plugin_run()
        self.assertEqual((folder / "index.js").read_bytes(), (self.kit / "rollover-plugin" / "index.js").read_bytes())
        self.assertEqual((folder / "rollover.json").read_bytes(), mine)
        self.assertEqual((folder / "rollover.json.toolkit-new").read_bytes(),
                         (self.kit / "rollover-plugin" / "rollover.json").read_bytes())
        kept = list((self.t / "backups").rglob("plugins/agentgraph-rollover/index.js"))
        self.assertEqual(len(kept), 1)
        self.assertIn("Nothing to change.", self.plugin_run().stdout)

    def test_an_update_brings_new_plugin_code_and_keeps_a_settings_file_you_changed(self):
        self.plugin_run()
        folder = self.t / "plugins" / "agentgraph-output-caps"
        other = self.t / "plugins" / "agentgraph-rollover" / "rollover.json"
        mine = b'{"other_chars": 15000}\n'  # a real key of yours (the toolkit's file ships empty)
        (folder / "output-caps.json").write_bytes(mine)
        self.edit_kit("output-caps-plugin/index.js", "\n// new code\n")
        self.edit_kit("output-caps-plugin/output-caps.json", "\n")
        self.edit_kit("rollover-plugin/rollover.json", "\n")
        self.plugin_run()
        self.assertIn("// new code", (folder / "index.js").read_text(encoding="utf-8"))
        self.assertEqual((folder / "output-caps.json").read_bytes(), mine)  # yours: kept
        self.assertEqual((folder / "output-caps.json.toolkit-new").read_bytes(),
                         (self.kit / "output-caps-plugin" / "output-caps.json").read_bytes())
        self.assertEqual(other.read_bytes(), (self.kit / "rollover-plugin" / "rollover.json").read_bytes())  # never changed by you: it takes the toolkit's new copy
        self.assertFalse(Path(str(other) + ".toolkit-new").exists())

    def settings_update(self):
        """An install, then a toolkit whose rollover.json changed; returns the installed file, the old bytes and the new."""
        self.plugin_run()
        kit = self.kit / "rollover-plugin" / "rollover.json"
        old = kit.read_bytes()
        self.edit_kit("rollover-plugin/rollover.json", "\n")
        return self.t / "plugins" / "agentgraph-rollover" / "rollover.json", old, kit.read_bytes()

    def test_a_settings_file_you_never_changed_is_replaced_after_a_backup(self):
        installed, old, new = self.settings_update()
        self.assertEqual(installed.read_bytes(), old)
        dry = self.plugin_run("--dry-run").stdout
        self.assertTrue([l for l in dry.splitlines() if l.startswith("update") and "rollover.json" in l], dry)
        self.assertTrue([l for l in dry.splitlines() if l.startswith("backup") and "rollover.json" in l], dry)
        self.assertEqual(installed.read_bytes(), old)  # a dry run writes nothing
        out = self.plugin_run().stdout
        self.assertEqual(installed.read_bytes(), new)
        self.assertFalse(Path(str(installed) + ".toolkit-new").exists())
        kept = list((self.t / "backups").rglob("plugins/agentgraph-rollover/rollover.json"))
        self.assertEqual([k.read_bytes() for k in kept], [old])
        self.assertTrue([l for l in out.splitlines() if l.startswith("update") and "rollover.json" in l], out)
        self.assertIn("Nothing to change.", self.plugin_run().stdout)

    def test_a_settings_file_you_changed_is_kept_with_the_toolkit_copy_beside_it(self):
        installed, old, new = self.settings_update()
        installed.write_bytes(b'{"ask_at": 90000}\n')
        self.plugin_run()
        self.assertEqual(installed.read_bytes(), b'{"ask_at": 90000}\n')
        self.assertEqual(Path(str(installed) + ".toolkit-new").read_bytes(), new)
        self.assertEqual(list((self.t / "backups").rglob("plugins/agentgraph-rollover/rollover.json")), [])

    def test_a_settings_file_the_manifest_does_not_know_is_kept_with_the_toolkit_copy_beside_it(self):
        installed, old, new = self.settings_update()
        manifest = self.t / installer.MANIFEST
        data = read_json(manifest)
        del data["files"]["plugins/agentgraph-rollover/rollover.json"]
        manifest.write_text(json.dumps(data), encoding="utf-8")
        self.plugin_run()
        self.assertEqual(installed.read_bytes(), old)
        self.assertEqual(Path(str(installed) + ".toolkit-new").read_bytes(), new)

    def test_a_plain_install_later_leaves_the_plugins_as_they_are(self):
        self.plugin_run()
        self.edit_kit("mode-plugin/index.js", "\n// new code\n")
        self.sh()
        self.assertNotIn("// new code", (self.t / "plugins" / "agentgraph-mode" / "index.js").read_text(encoding="utf-8"))
        self.assertIn("commands/flow.md", read_json(self.t / installer.MANIFEST)["files"])
        self.assertIn("plugins/agentgraph-mode/index.js", read_json(self.t / installer.MANIFEST)["files"])

    def test_the_last_line_says_to_restart_opencode(self):
        out = self.plugin_run().stdout.strip().splitlines()
        self.assertIn("restart", out[-1].lower())
        self.assertNotIn("restart", self.plugin_run().stdout.lower())  # nothing wired the second time

    def test_both_front_doors_take_the_flag_and_refuse_it_with_another_mode(self):
        self.assertEqual(self.cli("--with-plugins", "--list-backups", check=False).returncode, 2)
        self.assertEqual(self.sh("--with-plugins", "--restore", "x", check=False).returncode, 2)
        self.cli("--with-plugins", "--dry-run")
        self.assertFalse(self.t.exists())
        self.cli("--with-plugins")
        self.assertEqual(len([e for e in entries(self.cj) if package_of(e).endswith("tui-plugin")]), 1)


def read_only(path):
    """Make a file read-only (on Windows this sets its read-only attribute) until the test ends."""
    os.chmod(path, stat.S_IREAD)


class RefusalRules(PluginCase):
    """What the installer must not change, and how it says so."""

    def setUp(self):
        super().setUp()
        self.addCleanup(self.writable_again)

    def writable_again(self):
        for path in [self.t, *self.t.rglob("*")] if self.t.exists() else []:
            if not path.is_symlink():
                os.chmod(path, stat.S_IREAD | stat.S_IWRITE | (stat.S_IEXEC if path.is_dir() else 0))

    def lines(self, out, *words):
        return [line for line in out.splitlines() if all(w in line for w in words)]

    def test_an_entry_only_under_the_old_plugin_key_is_not_registered_and_the_new_one_is_added(self):
        second = self.second_checkout()
        oc = cfg("oh-my-opencode-slim", str(second / "desktop-plugin"), str(second / "harvest-plugin"), key="plugin")
        cj = cfg([str(second / "tui-plugin"), {}], key="plugin")
        self.fixtures(oc, cj)
        status = {s["plugin"]: s for s in installer.plugin_status(self.t)}
        for name in ("desktop-plugin", "tui-plugin", "harvest-plugin"):
            self.assertEqual((status[name]["registered"], status[name].get("problem")),
                             (False, "listed only under the old plugin key"), name)
        out = self.plugin_run().stdout
        self.assertEqual(entries(self.oc, "plugin"), json.loads(oc)["plugin"])  # the old entries are left alone
        self.assertEqual(entries(self.cj, "plugin"), json.loads(cj)["plugin"])
        self.assertEqual([path_of(e) for e in entries(self.oc)], [self.kit / "desktop-plugin"])
        self.assertEqual([path_of(e) for e in entries(self.cj)], [self.kit / "tui-plugin"])
        self.assertTrue((self.t / "plugins" / "agentgraph-harvest" / "index.js").is_file())
        for name in ("desktop-plugin", "tui-plugin", "harvest-plugin"):
            self.assertTrue(self.lines(out, name, '"plugin"', "no longer reads"), (name, out))
            self.assertFalse(self.lines(out, name, "already"), (name, out))
        self.assertNotIn(str(second), out)
        self.assertTrue(all(s["registered"] for s in installer.plugin_status(self.t)))

    def test_an_address_inside_the_plugin_folder_is_recognized(self):
        second = self.second_checkout()
        inside = str(second / "desktop-plugin" / "gui-experimental.cjs")
        self.fixtures(cfg(inside), cfg({"package": (second / "tui-plugin" / "src" / "tui.js").as_uri()}))
        before = self.cj.read_bytes()
        out = self.plugin_run().stdout
        self.assertEqual(entries(self.oc), [inside])
        self.assertEqual(self.cj.read_bytes(), before)
        self.assertTrue(self.lines(out, "desktop-plugin", "already") and self.lines(out, "tui-plugin", "already"), out)
        status = {s["plugin"]: s["registered"] for s in installer.plugin_status(self.t)}
        self.assertTrue(status["desktop-plugin"] and status["tui-plugin"])

    def test_a_longer_folder_name_that_contains_the_name_is_not_recognized(self):
        oc = '{"plugins": ["/x/my-desktop-plugin-fork", "/x/desktop-plugin-old/index.js", "/x/agentgraph-desktop-tools"]}\n'
        cj = '{"plugins": ["/x/tui-plugin2", "/x/agentgraph-tui-tools/index.js", "tui-plugin-next"]}\n'
        self.fixtures(oc, cj)
        self.assertFalse(any(s["registered"] for s in installer.plugin_status(self.t)[:2]))
        self.plugin_run()
        self.assertEqual([path_of(e) for e in entries(self.oc)][-1], self.kit / "desktop-plugin")
        self.assertEqual([path_of(e) for e in entries(self.cj)][-1], self.kit / "tui-plugin")
        for data, plugin in ((json.loads(oc), "desktop-plugin"), (json.loads(cj), "tui-plugin")):
            self.assertFalse(installer.lists_plugin(data, plugin))
        second = self.second_checkout()
        self.assertTrue(installer.lists_plugin({"plugins": [str(second / "desktop-plugin" / "package.json")]},
                                               "desktop-plugin"))
        self.assertTrue(installer.lists_plugin({"plugins": [[(second / "tui-plugin").as_uri() + "/"]]}, "tui-plugin"))

    def test_a_read_only_config_file_is_left_and_reported(self):
        self.fixtures()
        read_only(self.oc)
        before = self.oc.read_bytes()
        proc = self.plugin_run(check=False)
        self.assertEqual(proc.returncode, MANUAL, proc.stdout + proc.stderr)
        self.assertEqual(self.oc.read_bytes(), before)
        self.assertTrue(self.lines(proc.stdout, "opencode.json", "read-only", "Make it writable and run the install "
                                   "again, or add by hand"), proc.stdout)
        self.assertIn("desktop-plugin", proc.stdout)
        self.assertEqual(len([e for e in entries(self.cj) if package_of(e).endswith("tui-plugin")]), 1)
        dry = self.plugin_run("--dry-run", check=False)
        self.assertEqual(dry.returncode, MANUAL)
        self.assertTrue(self.lines(dry.stdout, "opencode.json", "read-only"), dry.stdout)

    def test_a_read_only_preset_file_is_left_and_reported(self):
        self.sh()
        self.kit_json(lambda data: data.__setitem__("v3_marker", 1))
        preset = self.t / PRESET
        read_only(preset)
        before = preset.read_bytes()
        proc = self.sh(check=False)
        self.assertEqual(proc.returncode, MANUAL, proc.stdout + proc.stderr)
        self.assertEqual(preset.read_bytes(), before)
        self.assertFalse(os.stat(preset).st_mode & stat.S_IWUSR)
        self.assertTrue(self.lines(proc.stdout, PRESET, "read-only", "writable"), proc.stdout)
        os.chmod(preset, stat.S_IREAD | stat.S_IWRITE)
        self.sh()  # once you make it writable, the merge that was held back arrives
        self.assertEqual(read_json(preset).get("v3_marker"), 1)

    def test_a_read_only_toolkit_file_is_kept_with_the_new_version_beside_it(self):
        self.sh()
        flow = self.t / "commands" / "flow.md"
        self.edit_kit("commands/flow.md", "\nnew flow text\n")
        read_only(flow)
        before = flow.read_bytes()
        proc = self.sh(check=False)
        self.assertEqual(proc.returncode, MANUAL, proc.stdout + proc.stderr)
        self.assertEqual(flow.read_bytes(), before)
        self.assertFalse(os.stat(flow).st_mode & stat.S_IWUSR)
        self.assertIn("new flow text", (self.t / "commands" / "flow.md.toolkit-new").read_text(encoding="utf-8"))
        self.assertTrue(self.lines(proc.stdout, "flow.md", "read-only", "writable"), proc.stdout)

    def test_a_read_only_settings_file_you_never_changed_is_left_alone(self):
        self.plugin_run()
        installed = self.t / "plugins" / "agentgraph-rollover" / "rollover.json"
        self.edit_kit("rollover-plugin/rollover.json", "\n")
        read_only(installed)
        before = installed.read_bytes()
        proc = self.plugin_run(check=False)
        self.assertEqual(proc.returncode, MANUAL, proc.stdout + proc.stderr)
        self.assertEqual(installed.read_bytes(), before)
        self.assertEqual(Path(str(installed) + ".toolkit-new").read_bytes(), (self.kit / "rollover-plugin" / "rollover.json").read_bytes())
        self.assertTrue(self.lines(proc.stdout, "rollover.json", "read-only", "writable"), proc.stdout)
        self.assertEqual(list((self.t / "backups").rglob("plugins/agentgraph-rollover/rollover.json")), [])
        os.chmod(installed, stat.S_IREAD | stat.S_IWRITE)  # writable again: the next run replaces it
        dry = self.plugin_run("--dry-run").stdout
        self.assertTrue(self.lines(dry, "remove", "rollover.json.toolkit-new"), dry)  # and says it removes the copy beside it
        self.assertTrue(Path(str(installed) + ".toolkit-new").exists())  # a dry run writes nothing
        out = self.plugin_run().stdout
        self.assertEqual(installed.read_bytes(), (self.kit / "rollover-plugin" / "rollover.json").read_bytes())
        self.assertFalse(Path(str(installed) + ".toolkit-new").exists(), "no stale copy is left for the next run")
        self.assertTrue(self.lines(out, "remove", "rollover.json.toolkit-new"), out)
        self.assertIn("Nothing to change.", self.plugin_run().stdout)

    @posix_only
    def test_a_replaced_file_keeps_its_mode(self):
        self.sh()
        flow, note = self.t / "commands" / "flow.md", self.t / "commands" / "note.md"
        os.chmod(flow, 0o600)
        os.chmod(note, 0o755)
        self.edit_kit("commands/flow.md", "\nnew flow text\n")
        self.edit_kit("commands/note.md", "\nnew note text\n")
        self.sh()
        self.assertIn("new flow text", flow.read_text(encoding="utf-8"))
        self.assertIn("new note text", note.read_text(encoding="utf-8"))
        self.assertEqual((stat.S_IMODE(flow.stat().st_mode), stat.S_IMODE(note.stat().st_mode)), (0o600, 0o755))

    def test_a_fresh_install_that_stops_says_there_is_nothing_to_undo(self):
        real = os.replace

        def replace(src, dst, *args, **kw):
            if str(dst).endswith("note.md"):
                raise OSError(28, "No space left on device")
            return real(src, dst, *args, **kw)
        err, out = io.StringIO(), io.StringIO()
        with mock.patch.object(installer.os, "replace", replace), contextlib.redirect_stderr(err), \
                contextlib.redirect_stdout(out):
            code = installer.main(["install", "--target", str(self.t), "--source", str(self.kit), "--commands",
                                   ",".join(installer.TOOLKIT_COMMANDS)])
        text = err.getvalue()
        self.assertEqual(code, 1, text)
        self.assertIn("No space left on device", text)
        self.assertIn("nothing to undo", text)
        written = re.search(r"(\d+) file\(s\) (?:was|were) written", text)
        self.assertTrue(written and int(written.group(1)) > 0, text)
        self.assertIn("run the install again", text)
        self.assertNotIn("--restore", text + out.getvalue())
        self.assertNotIn("Undo with", text + out.getvalue())

    def test_compaction_is_set_only_once_the_rollover_plugin_is_in_place(self):
        self.fixtures()
        real = installer.Installer.plugin_file

        def plugin_file(inst, rel, src, settings):
            if rel.startswith("plugins/agentgraph-rollover/") and not inst.dry:  # an error no dry run foresees
                raise PermissionError(13, "Permission denied")
            return real(inst, rel, src, settings)
        with mock.patch.object(installer.Installer, "plugin_file", plugin_file), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            code = installer.main(["install", "--target", str(self.t), "--source", str(self.kit), "--commands",
                                   "flow", "--with-plugins"])
        self.assertEqual(code, MANUAL)
        self.assertNotIn("compaction", read_json(self.oc))
        self.assertEqual(len([e for e in entries(self.oc) if package_of(e).endswith("desktop-plugin")]), 1)

    @posix_only
    def test_a_read_only_config_folder_stops_only_a_run_that_would_write(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root writes into a read-only folder")
        self.fixtures()
        self.plugin_run()
        os.chmod(self.t, stat.S_IREAD | stat.S_IEXEC)
        quiet = self.plugin_run(check=False)
        self.assertEqual(quiet.returncode, 0, quiet.stdout + quiet.stderr)
        self.assertIn("Nothing to change.", quiet.stdout)
        self.assertEqual(self.plugin_run("--dry-run", check=False).returncode, 0)
        self.edit_kit("commands/flow.md", "\nnew flow text\n")
        before = tree_hash(self.t)
        dry = self.plugin_run("--dry-run", check=False)
        self.assertEqual(dry.returncode, 1, dry.stdout + dry.stderr)
        self.assertIn("flow.md", dry.stdout)
        self.assertIn("read-only", dry.stdout + dry.stderr)
        self.assertIn("would stop", dry.stdout + dry.stderr)
        real = self.plugin_run(check=False)
        self.assertEqual(real.returncode, 1)
        self.assertNotIn("Traceback", real.stderr)
        self.assertEqual(tree_hash(self.t), before)

    def test_a_changed_read_only_toolkit_file_follows_the_rule_for_a_changed_file(self):
        self.sh()
        for name in ("flow", "note"):
            append(self.t / "commands" / f"{name}.md", f"\nmy {name} text\n")
            self.edit_kit(f"commands/{name}.md", f"\nnew {name} text\n")
        note = self.t / "commands" / "note.md"
        read_only(note)
        before = note.read_bytes()
        proc = self.sh(check=False)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)  # as for a changed writable file
        self.assertEqual(note.read_bytes(), before)
        self.assertIn("new note text", (self.t / "commands" / "note.md.toolkit-new").read_text(encoding="utf-8"))
        flow = [line.replace("flow", "note") for line in proc.stdout.splitlines() if "flow.md" in line]
        self.assertTrue(flow, proc.stdout)
        self.assertEqual([line for line in proc.stdout.splitlines() if "note.md" in line], flow)
        self.assertNotIn("read-only", proc.stdout)

    @posix_only
    def test_a_stale_toolkit_copy_in_a_read_only_folder_is_foreseen(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root writes into a read-only folder")
        self.sh()
        shutil.copy2(self.kit / "commands" / "note.md", self.t / "commands" / "note.md.toolkit-new")
        os.chmod(self.t / "commands", stat.S_IREAD | stat.S_IEXEC)
        before = tree_hash(self.t)
        dry = self.sh("--dry-run", check=False)
        self.assertEqual(dry.returncode, 1, dry.stdout + dry.stderr)
        self.assertTrue(self.lines(dry.stdout, "would stop", "commands", "read-only"), dry.stdout)
        real = self.sh(check=False)
        self.assertEqual(real.returncode, 1, real.stdout + real.stderr)
        self.assertNotIn("Traceback", real.stderr)
        self.assertTrue(self.lines(real.stderr, "commands", "read-only", "nothing was changed"), real.stderr)
        self.assertEqual(tree_hash(self.t), before)

    @posix_only
    def test_a_change_in_a_read_only_folder_stops_the_run_before_its_first_write(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root writes into a read-only folder")
        self.sh()
        self.edit_kit("commands/flow.md", "\nnew flow text\n")  # written first, were the run not stopped
        self.edit_kit("skills/grilling/SKILL.md", "\nnew skill text\n")
        os.chmod(self.t / "skills" / "grilling", stat.S_IREAD | stat.S_IEXEC)
        before = tree_hash(self.t)
        dry = self.sh("--dry-run", check=False)
        self.assertEqual(dry.returncode, 1, dry.stdout + dry.stderr)
        self.assertTrue(self.lines(dry.stdout, "would stop", "grilling", "read-only"), dry.stdout)
        real = self.sh(check=False)
        self.assertEqual(real.returncode, 1, real.stdout + real.stderr)
        self.assertNotIn("Undo with", real.stderr)
        self.assertNotIn("new flow text", (self.t / "commands" / "flow.md").read_text(encoding="utf-8"))
        self.assertEqual(tree_hash(self.t), before)

    def refusal_fixtures(self):
        """The cases of this class, each as a function that prepares a config folder (after a first install)."""
        locked = os.name != "nt" and not (hasattr(os, "geteuid") and os.geteuid() == 0)  # folders can be read-only

        def chmod_ro(path):
            os.chmod(path, stat.S_IREAD | (stat.S_IEXEC if path.is_dir() else 0))

        def preset():
            self.kit_json(lambda data: data.__setitem__("p_marker", len(str(self.t))))
            chmod_ro(self.t / PRESET)

        def unchanged_file():
            self.edit_kit("commands/flow.md", f"\nflow {self.t.name}\n")
            chmod_ro(self.t / "commands" / "flow.md")

        def changed_file():
            append(self.t / "commands" / "note.md", "\nmine\n")
            self.edit_kit("commands/note.md", f"\nnote {self.t.name}\n")
            chmod_ro(self.t / "commands" / "note.md")

        def config_file():
            chmod_ro(self.oc)

        def comments():
            self.oc.write_text('{\n  // mine\n  "model": "x/y",\n}\n', encoding="utf-8")

        def plugin_file():
            folder = self.t / "plugins" / "agentgraph-rollover"
            folder.mkdir(parents=True)
            (folder / "index.js").write_text("// an older copy\n", encoding="utf-8")
            chmod_ro(folder / "index.js")

        def update_and_stale_copy():
            self.edit_kit("commands/flow.md", f"\nflow {self.t.name}\n")  # replaced: a backup and a new record
            shutil.copy2(self.kit / "commands" / "note.md", self.t / "commands" / "note.md.toolkit-new")

        cases = {"an update and a stale copy": update_and_stale_copy,
                 "read-only preset": preset, "read-only toolkit file": unchanged_file,
                 "changed read-only toolkit file": changed_file, "read-only config file": config_file,
                 "config file with comments": comments, "read-only plugin file": plugin_file}
        if locked:
            def stale_copy():
                shutil.copy2(self.kit / "commands" / "note.md", self.t / "commands" / "note.md.toolkit-new")
                chmod_ro(self.t / "commands")

            def skill_folder():
                self.edit_kit("commands/flow.md", f"\nflow {self.t.name}\n")
                self.edit_kit("skills/grilling/SKILL.md", f"\nskill {self.t.name}\n")
                chmod_ro(self.t / "skills" / "grilling")

            def plugins_folder():
                (self.t / "plugins").mkdir()
                chmod_ro(self.t / "plugins")

            def plugin_folder():
                folder = self.t / "plugins" / "agentgraph-mode"
                folder.mkdir(parents=True)
                (folder / "index.js").write_text("// an older copy\n", encoding="utf-8")
                chmod_ro(folder)

            def config_folder_change():
                self.edit_kit("commands/flow.md", f"\nflow {self.t.name}\n")
                chmod_ro(self.t)

            def config_folder_quiet():
                self.plugin_run()
                chmod_ro(self.t)

            def unreadable_config():
                os.chmod(self.oc, 0)

            cases.update({"stale copy in a read-only folder": stale_copy, "change in a read-only skill folder":
                          skill_folder, "read-only plugins folder": plugins_folder, "read-only plugin folder":
                          plugin_folder, "read-only config folder, a change": config_folder_change,
                          "read-only config folder, nothing to change": config_folder_quiet,
                          "unreadable config file": unreadable_config})
        return cases

    def test_a_dry_run_that_would_only_remove_a_stale_copy_says_so(self):
        self.sh()
        stale = self.t / "commands" / "note.md.toolkit-new"
        shutil.copy2(self.kit / "commands" / "note.md", stale)
        dry = self.sh("--dry-run", check=False)
        self.assertEqual(dry.returncode, 0, dry.stdout + dry.stderr)
        self.assertNotIn("Nothing to change.", dry.stdout)
        self.assertTrue(self.lines(dry.stdout, "remove", str(stale)), dry.stdout)
        self.assertTrue(stale.exists())
        real = self.sh()
        self.assertTrue(self.lines(real.stdout, "remove", str(stale)), real.stdout)
        self.assertFalse(stale.exists())
        self.assertIn("Nothing to change.", self.sh().stdout)

    @posix_only
    def test_a_restore_into_a_read_only_folder_stops_before_its_first_write(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root writes into a read-only folder")
        self.sh()
        self.toolkit_update()  # commands/flow.md, a skill and a prompt file are replaced: a backup holds them
        self.sh()
        name = self.sh("--list-backups").stdout.split()[0]
        places = {"commands": self.t / "commands", "a skill folder": self.t / "skills" / "grilling",
                  "the prompts folder": self.t / SLIM, "the config folder": self.t}
        for label, folder in places.items():
            with self.subTest(label):
                os.chmod(folder, stat.S_IREAD | stat.S_IEXEC)
                try:
                    before = tree_modes(self.t)
                    dry = self.sh("--restore", name, "--dry-run", check=False)
                    self.assertEqual(dry.returncode, 1, dry.stdout + dry.stderr)
                    self.assertTrue(self.lines(dry.stdout, "would stop", str(folder), "read-only"), dry.stdout)
                    self.assertEqual(tree_modes(self.t), before)
                    real = self.sh("--restore", name, check=False)
                    self.assertEqual(real.returncode, 1, real.stdout + real.stderr)
                    self.assertNotIn("Traceback", real.stderr)
                    self.assertTrue(self.lines(real.stderr, str(folder), "read-only", "nothing was changed"),
                                    real.stderr)
                    self.assertEqual(tree_modes(self.t), before)
                finally:
                    self.writable_again()
        self.assertEqual(self.sh("--restore", name).returncode, 0)  # writable again, it goes through
        self.assertNotIn("new flow text", (self.t / "commands" / "flow.md").read_text(encoding="utf-8"))

    def test_the_dry_run_foretells_the_real_run(self):
        listed = re.compile(r"^(add|update|new|merge|manual|already|note|remove|backup|record) ")
        for number, (label, prepare) in enumerate(self.refusal_fixtures().items()):
            with self.subTest(label):
                self.t = self.base / f"case-{number}" / "opencode"
                self.oc, self.cj = self.t / "opencode.json", self.t / "cli.json"
                self.fixtures()
                self.sh()
                prepare()
                try:
                    before = tree_state(self.t)
                    dry = self.plugin_run("--dry-run", check=False)
                    self.assertEqual(tree_state(self.t), before)
                    real = self.plugin_run(check=False)
                    self.assertNotIn("Traceback", dry.stderr + real.stderr)
                    self.assertEqual(dry.returncode, real.returncode, dry.stdout + real.stdout + real.stderr)
                    if real.returncode == 1:
                        self.assertIn("would stop", dry.stdout)
                        self.assertEqual(tree_state(self.t), before)
                    else:
                        self.assertEqual([x for x in dry.stdout.splitlines() if listed.match(x)],
                                         [x for x in real.stdout.splitlines() if listed.match(x)])
                    if label == "an update and a stale copy":  # each of these is listed, not only counted
                        self.assertTrue(self.lines(dry.stdout, "record", installer.MANIFEST), dry.stdout)
                        self.assertTrue(self.lines(dry.stdout, "backup", "flow.md"), dry.stdout)
                        self.assertTrue(self.lines(dry.stdout, "remove", "note.md.toolkit-new"), dry.stdout)
                        self.assertFalse((self.t / "commands" / "note.md.toolkit-new").exists())
                finally:
                    self.writable_again()

    def test_a_read_only_plugin_file_is_left_and_reported(self):
        folder = self.t / "plugins" / "agentgraph-rollover"
        folder.mkdir(parents=True)
        (folder / "index.js").write_text("// an older copy\n", encoding="utf-8")
        read_only(folder / "index.js")
        proc = self.plugin_run(check=False)
        self.assertEqual(proc.returncode, MANUAL, proc.stdout + proc.stderr)
        self.assertEqual((folder / "index.js").read_text(encoding="utf-8"), "// an older copy\n")
        self.assertTrue(self.lines(proc.stdout, "agentgraph-rollover", "read-only"), proc.stdout)
        self.assertTrue((self.t / "plugins" / "agentgraph-mode" / "index.js").is_file())

    @posix_only
    def test_a_read_only_plugin_folder_is_left_and_reported(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root writes into a read-only folder")
        folder = self.t / "plugins" / "agentgraph-mode"
        folder.mkdir(parents=True)
        (folder / "index.js").write_text("// an older copy\n", encoding="utf-8")
        os.chmod(folder, stat.S_IREAD | stat.S_IEXEC)
        before = tree_hash(self.t)
        proc = self.plugin_run(check=False)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)  # foreseen: it stops before any write
        self.assertNotIn("Traceback", proc.stderr)
        self.assertEqual((folder / "index.js").read_text(encoding="utf-8"), "// an older copy\n")
        self.assertTrue(self.lines(proc.stderr, "agentgraph-mode", "read-only"), proc.stderr)
        self.assertEqual(tree_hash(self.t), before)

    @posix_only
    def test_a_read_only_config_folder_changes_nothing_and_says_so(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root writes into a read-only folder")
        self.fixtures()
        self.sh()
        os.chmod(self.t, stat.S_IREAD | stat.S_IEXEC)
        before = tree_hash(self.t)
        proc = self.plugin_run(check=False)
        self.assertNotEqual(proc.returncode, 0)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertIn("read-only", proc.stdout + proc.stderr)
        self.assertEqual(tree_hash(self.t), before)

    @posix_only
    def test_a_config_file_that_cannot_be_read_says_why(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root reads any file")
        self.fixtures()
        os.chmod(self.oc, 0)
        proc = self.plugin_run(check=False)
        self.assertEqual(proc.returncode, MANUAL)
        self.assertTrue(self.lines(proc.stdout, "opencode.json", "could not be read", "ermission"), proc.stdout)
        self.assertNotIn("UTF-8", proc.stdout)

    def test_a_config_file_that_is_not_utf8_says_so(self):
        self.fixtures()
        self.cj.write_bytes(b'{"theme": "caf\xe9"}\n')
        proc = self.plugin_run(check=False)
        self.assertEqual(proc.returncode, MANUAL)
        self.assertTrue(self.lines(proc.stdout, "cli.json", "not UTF-8 text"), proc.stdout)
        self.assertEqual(self.cj.read_bytes(), b'{"theme": "caf\xe9"}\n')

    def test_a_failure_after_the_first_write_ends_with_a_plain_message_and_the_undo_line(self):
        self.fixtures()
        self.sh()  # an install, so that the plugin run below backs up what it replaces
        real = os.replace

        def replace(src, dst, *args, **kw):
            if str(dst).endswith("cli.json"):
                raise PermissionError(13, "Permission denied")
            return real(src, dst, *args, **kw)
        err, out = io.StringIO(), io.StringIO()
        with mock.patch.object(installer.os, "replace", replace), contextlib.redirect_stderr(err), \
                contextlib.redirect_stdout(out):
            code = installer.main(["install", "--target", str(self.t), "--source", str(self.kit), "--commands",
                                   "flow", "--with-plugins"])
        self.assertEqual(code, 1)
        self.assertIn("Permission denied", err.getvalue())
        self.assertIn("Undo with", err.getvalue())
        self.assertIn("--restore", err.getvalue())
        self.assertNotIn("Traceback", err.getvalue() + out.getvalue())

    def test_edit_config_never_adds_a_key_that_is_there(self):
        self.assertIsNone(installer.edit_config('{"compaction": {"background": true}}', None, True))
        self.assertIsNone(installer.edit_config('{"compaction": {"background": false}}', None, True))
        self.assertEqual(installer.edit_config('{"compaction": {"keep": 1}}', None, True),
                         '{"compaction": {"keep": 1, "background": false}}')

    def test_plugin_status_of_none_reads_the_default_folder_and_never_raises(self):
        self.fixtures('{"plugins": ["/x/desktop-plugin"]}\n')
        with mock.patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": str(self.t)}):
            self.assertEqual(installer.plugin_status(None), installer.plugin_status(self.t))
        with mock.patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": ""}), \
                mock.patch.object(installer.Path, "home", classmethod(lambda cls: self.home)):
            self.assertEqual(installer.plugin_status(None), installer.plugin_status(self.t))
        self.assertFalse(any(s["registered"] for s in installer.plugin_status("\0bad")))
        for bad in (12, object(), "", b"\xff"):
            status = installer.plugin_status(bad)
            self.assertEqual([s["plugin"] for s in status], list(PLUGINS))
            self.assertFalse(any(s["registered"] for s in status), bad)
            self.assertTrue(all(s.get("problem") for s in status), bad)


class PluginIdentity(PluginCase):
    """An entry is ours by where it points, or by what the folder there says it is; never by a name in its address."""

    def owner(self, address, plugin="tui-plugin"):
        return installer.entry_owner(address, plugin, self.t, self.kit)

    def foreign(self):
        """Things that only look like ours, as (address, plugin, expected owner)."""
        other = self.base / "other-tool"
        (other / "tui-plugin").mkdir(parents=True)
        (other / "tui-plugin" / "index.js").write_text("export default {};\n", encoding="utf-8")
        (other / "package.json").write_text('{"name": "other-tool"}\n', encoding="utf-8")
        second = self.second_checkout()
        modules = second / "desktop-plugin" / "node_modules" / "other"
        modules.mkdir(parents=True)
        (modules / "index.js").write_text("//\n", encoding="utf-8")
        shutil.copytree(self.kit / "tui-plugin", self.base / "x" / "tui-plugin")
        return {
            "another tool's tui-plugin/index.js": (str(other / "tui-plugin" / "index.js"), "tui-plugin", "other"),
            "a node_modules path": (str(modules / "index.js"), "desktop-plugin", "other"),
            "@scope/tui-plugin": ("@scope/tui-plugin", "tui-plugin", "other"),
            "a bare tui-plugin": ("tui-plugin", "tui-plugin", "other"),
            "a .. that leaves the folder": (str(self.base / "x" / "tui-plugin") + os.sep + ".." + os.sep + "other",
                                            "tui-plugin", "missing"),
            "a place that is not there": (str(self.base / "gone" / "tui-plugin"), "tui-plugin", "missing"),
            "another server plugin's folder": (str(second / "mode-plugin"), "harvest-plugin", "other"),
        }

    def test_what_only_looks_like_ours_is_someone_elses(self):
        for label, (address, plugin, want) in self.foreign().items():
            with self.subTest(label):
                self.assertEqual(self.owner(address, plugin), want)
                self.assertFalse(installer.lists_plugin({"plugins": [address]}, plugin, base=self.t))

    def test_what_is_ours_is_recognized_in_every_form(self):
        second = self.second_checkout()
        tui = self.kit / "tui-plugin"
        uri = tui.as_uri()
        self.t.mkdir(parents=True)
        cases = {
            "this checkout's folder": str(tui),
            "a file inside it": str(tui / "package.json"),
            "a trailing separator": str(tui) + os.sep,
            "a .. that comes back": str(tui / ".." / "tui-plugin"),
            "relative to the config folder": "." + os.sep + os.path.relpath(tui, self.t),
            "a file URL": uri,
            "percent-encoded": uri[:-len("tui-plugin")] + "tui%2Dplugin",
            "a query suffix": uri + "?x=1",
            "an object entry": {"package": uri},
            "a list entry": [str(tui), {"mode": "prepend"}],
            "a second checkout": str(second / "tui-plugin"),
            "a file in a second checkout": str(second / "tui-plugin" / "src" / "tui.js"),
            "the package name": "agentgraph-tui",
            "the package name with a version": "agentgraph-tui@1.2.3",
            "the package name with a tag": "agentgraph-tui@latest",
        }
        if (self.kit.parent / self.kit.name.upper() / "TUI-PLUGIN").exists():  # a case-insensitive file system
            cases["another letter case"] = str(self.kit.parent / self.kit.name.upper() / "Tui-Plugin")
        if CAN_SYMLINK:
            os.symlink(tui, self.base / "link-to-tui", target_is_directory=True)
            cases["a link to the folder"] = str(self.base / "link-to-tui")
        for label, address in cases.items():
            with self.subTest(label):
                self.assertEqual(self.owner(address), "ours")
        self.assertEqual(self.owner(str(second / "harvest-plugin"), "harvest-plugin"), "ours")
        inside = str(self.kit / "desktop-plugin" / "gui-experimental.cjs")
        self.assertEqual(self.owner(inside, "desktop-plugin"), "ours")

    def test_a_run_adds_ours_beside_someone_elses_and_says_when_an_entry_points_nowhere(self):
        cases = self.foreign()
        tui = [address for address, plugin, _ in cases.values() if plugin == "tui-plugin"]
        desk = [address for address, plugin, _ in cases.values() if plugin == "desktop-plugin"]
        self.fixtures(cfg(*desk), cfg(*tui))
        status = {s["plugin"]: s for s in installer.plugin_status(self.t)}
        self.assertFalse(status["desktop-plugin"]["registered"] or status["tui-plugin"]["registered"])
        self.assertEqual(status["tui-plugin"].get("problem"), "listed at a missing place")
        out = self.plugin_run().stdout
        self.assertEqual([package_of(e) for e in entries(self.cj)][:-1], tui)  # theirs, left as they were
        self.assertEqual(path_of(entries(self.cj)[-1]), self.kit / "tui-plugin")
        self.assertEqual([package_of(e) for e in entries(self.oc)][:-1], desk)
        self.assertEqual(path_of(entries(self.oc)[-1]), self.kit / "desktop-plugin")
        self.assertNotIn("already", out)
        self.assertTrue([line for line in out.splitlines() if "cli.json" in line and "missing" in line], out)
        self.assertNotIn(str(self.base / "gone"), out)
        self.assertNotIn("other-tool", out)

    def test_an_id_in_a_comment_or_a_string_is_not_the_plugins_declaration(self):
        mentions = {"a comment": '// was id: "agentgraph-harvest", before the rename\n',
                    "a string": "const old = 'id: \"agentgraph-harvest\"';\n",
                    "a line with more on it": 'export default { id: "agentgraph-harvest" };\n'}
        for number, (label, code) in enumerate(mentions.items()):
            with self.subTest(label):
                folder = self.base / f"mention-{number}"
                folder.mkdir()
                (folder / "index.js").write_text(code, encoding="utf-8")
                self.assertEqual(self.owner(str(folder), "harvest-plugin"), "other")
        second = self.second_checkout()
        for plugin in FOLDERS:  # each plugin's own index.js still names it
            self.assertEqual(self.owner(str(second / plugin), plugin), "ours", plugin)
        self.fixtures()
        mine = self.t / "plugins" / "my-harvest"
        mine.mkdir(parents=True)
        (mine / "index.js").write_text(mentions["a comment"], encoding="utf-8")
        status = {s["plugin"]: s for s in installer.plugin_status(self.t)}
        self.assertEqual(status["harvest-plugin"]["registered"], False)
        out = self.plugin_run().stdout
        self.assertNotIn("my-harvest", out)
        self.assertTrue((self.t / "plugins" / "agentgraph-harvest" / "index.js").is_file())

    def test_the_id_line_is_matched_without_parsing_the_file(self):
        cases = {"a byte order mark before it": ("\ufeffid: \"agentgraph-harvest\",\n", "ours"),
                 "a line of a block comment": ('/*\n  id: "agentgraph-harvest",\n*/\n', "ours"),
                 "a line of a template literal": ('const t = `\n  id: "agentgraph-harvest",\n`;\n', "ours"),
                 "a byte order mark before other code": ('\ufeff// id: "agentgraph-harvest",\n', "other")}
        for number, (label, (code, owner)) in enumerate(cases.items()):
            with self.subTest(label):
                folder = self.base / f"id-{number}"
                folder.mkdir()
                (folder / "index.js").write_bytes(code.encode("utf-8"))
                self.assertEqual(self.owner(str(folder), "harvest-plugin"), owner)

    def test_each_folder_is_read_once_per_run(self):
        second = self.second_checkout()
        tui = second / "tui-plugin"
        (tui / "src" / "a.js").write_text("//\n", encoding="utf-8")
        oc = cfg(*[str(second / "desktop-plugin" / name) for name in ("package.json", "README.md", ".")],
                 *[str(second / plugin) for plugin in FOLDERS], "/".join([str(second), "harvest-plugin", "x", ".."]))
        cj = cfg(*[str(tui / rel) for rel in ("src/tui.js", "src/a.js", "src", "package.json", "README.md")])
        self.fixtures(oc, cj)
        reads = []
        real = installer._read_marker

        def counting(path):
            reads.append(str(path))
            return real(path)

        def most():
            return max(reads.count(path) for path in reads) if reads else 0
        with mock.patch.object(installer, "_read_marker", counting):
            installer.plugin_status(self.t)
            self.assertEqual(most(), 1, sorted(reads))
            reads.clear()
            with contextlib.redirect_stdout(io.StringIO()):
                code = installer.main(["install", "--target", str(self.t), "--source", str(self.kit), "--commands",
                                       "flow", "--with-plugins"])
            self.assertEqual(code, 0)
            self.assertEqual(most(), 1, sorted(reads))

    def test_a_second_checkout_gets_no_second_entry(self):
        second = self.second_checkout()
        self.fixtures(cfg({"package": str(second / "desktop-plugin")}), cfg((second / "tui-plugin").as_uri()))
        before = (self.oc.read_bytes(), self.cj.read_bytes())
        out = self.plugin_run().stdout
        self.assertEqual(self.cj.read_bytes(), before[1])
        self.assertEqual(entries(self.oc), json.loads(before[0])["plugins"])
        self.assertTrue([line for line in out.splitlines() if "tui-plugin" in line and "already" in line], out)
        status = {s["plugin"]: s["registered"] for s in installer.plugin_status(self.t)}
        self.assertTrue(status["desktop-plugin"] and status["tui-plugin"])


class PluginUnits(unittest.TestCase):
    def test_the_plugin_names_are_the_six(self):
        self.assertEqual(tuple(installer.PLUGINS), PLUGINS)

    def test_windows_entries_use_a_file_url_for_the_terminal_and_a_path_for_the_desktop(self):
        tui = installer.plugin_entry("tui-plugin", "C:\\tools\\orchestration", "C:\\Python\\python.exe", windows=True)
        self.assertEqual(tui["package"], "file:///C:/tools/orchestration/tui-plugin")
        self.assertEqual(tui["options"], {"python": "C:\\Python\\python.exe", "home": "C:\\tools\\orchestration"})
        desk = installer.plugin_entry("desktop-plugin", "D:\\kit\\orchestration", None, windows=True)
        self.assertEqual(desk, {"package": "D:\\kit\\orchestration\\desktop-plugin",
                                "options": {"home": "D:\\kit\\orchestration"}})
        posix = installer.plugin_entry("tui-plugin", "/opt/kit", "/usr/bin/python3.12", windows=False)
        self.assertEqual(posix["package"], "/opt/kit/tui-plugin")

    def test_the_python_search_follows_the_mcp_launcher(self):
        import re
        text = (ROOT / "claude" / "bin" / "mcp-launch.mjs").read_text(encoding="utf-8")
        win = re.search(r'platform === "win32"\) return (\[.*\]);', text).group(1)
        rest = re.search(r'\n  return (\[\[.*\]\]);\n', text).group(1)
        self.assertEqual(installer.python_candidates("win32"), [tuple(c) for c in json.loads(win)])
        self.assertEqual(installer.python_candidates("darwin"), [tuple(c) for c in json.loads(rest)])
        asked = []

        def probe(cmd):
            asked.append(cmd)
            return "/abs/python3.12" if cmd == ("python3.12",) else None
        self.assertEqual(installer.find_python({}, "linux", probe), "/abs/python3.12")
        self.assertEqual(asked[0], ("python3",))
        self.assertIsNone(installer.find_python({"AGENTGRAPH_PYTHON": "/old/python"}, "linux", lambda cmd: None))
        self.assertEqual(installer.find_python({"AGENTGRAPH_PYTHON": "/new/py"}, "linux",
                                               lambda cmd: "/new/py" if cmd == ("/new/py",) else None), "/new/py")


class PluginStatus(PluginCase):
    FIXED = {"file missing", "file unreadable", "not valid JSON", "compaction.background is not set",
             "compaction.background is not false", "check failed", "listed only under the old plugin key",
             "listed at a missing place"}

    def check_shape(self, status):
        self.assertEqual([s["plugin"] for s in status], list(PLUGINS))
        for s in status:
            self.assertLessEqual(set(s), {"plugin", "file", "registered", "problem"})
            self.assertIsInstance(s["registered"], bool)
            self.assertNotIn(os.sep, s["file"].replace("/", ""))
            self.assertNotIn(str(self.base), s["file"])
            if "problem" in s:
                self.assertIn(s["problem"], self.FIXED)

    def test_a_missing_config_folder_is_all_unregistered_and_never_raises(self):
        status = installer.plugin_status(self.t)
        self.check_shape(status)
        self.assertFalse(any(s["registered"] for s in status))
        by = {s["plugin"]: s for s in status}
        self.assertEqual((by["desktop-plugin"]["file"], by["desktop-plugin"]["problem"]), ("opencode.json", "file missing"))
        self.assertEqual((by["tui-plugin"]["file"], by["tui-plugin"]["problem"]), ("cli.json", "file missing"))
        self.assertEqual(by["rollover-plugin"]["file"], "plugins/agentgraph-rollover")
        self.assertFalse(self.t.exists())

    def test_unreadable_and_broken_files_give_a_fixed_phrase(self):
        self.t.mkdir(parents=True)
        self.oc.mkdir()  # a folder where the file should be: cannot be read
        self.cj.write_text('{"plugins": [ %s' % SECRET, encoding="utf-8")
        status = {s["plugin"]: s for s in installer.plugin_status(self.t)}
        self.assertEqual(status["desktop-plugin"]["problem"], "file unreadable")
        self.assertEqual(status["tui-plugin"]["problem"], "not valid JSON")
        self.assertNotIn(SECRET, json.dumps(list(status.values())))

    def test_it_reads_a_file_with_comments_and_writes_nothing(self):
        second = self.second_checkout()
        desktop = json.dumps(str(second / "desktop-plugin"))
        self.fixtures('{\n  // mine\n  "plugins": [{"package": %s},],\n}\n' % desktop,
                      cfg(str(second / "tui-plugin")))
        (self.t / "plugins" / "agentgraph-mode").mkdir(parents=True)
        (self.t / "plugins" / "agentgraph-mode" / "index.js").write_text("//\n", encoding="utf-8")
        before = tree_hash(self.t)
        status = {s["plugin"]: s for s in installer.plugin_status(self.t)}
        self.check_shape(list(status.values()))
        self.assertEqual(tree_hash(self.t), before)
        self.assertTrue(status["desktop-plugin"]["registered"])
        self.assertTrue(status["tui-plugin"]["registered"])
        self.assertTrue(status["mode-plugin"]["registered"])
        self.assertFalse(status["harvest-plugin"]["registered"])

    def test_rollover_without_the_compaction_setting_names_the_problem(self):
        self.fixtures('{"model": "x"}\n')
        (self.t / "plugins" / "agentgraph-rollover").mkdir(parents=True)
        (self.t / "plugins" / "agentgraph-rollover" / "index.js").write_text("//\n", encoding="utf-8")
        rollover = [s for s in installer.plugin_status(self.t) if s["plugin"] == "rollover-plugin"][0]
        self.assertEqual(rollover, {"plugin": "rollover-plugin", "file": "plugins/agentgraph-rollover",
                                    "registered": True, "problem": "compaction.background is not set"})

    def test_a_folder_plugin_listed_in_opencode_json_counts(self):
        self.fixtures(cfg(str(self.second_checkout() / "harvest-plugin")))
        harvest = [s for s in installer.plugin_status(self.t) if s["plugin"] == "harvest-plugin"][0]
        self.assertEqual((harvest["registered"], harvest["file"]), (True, "opencode.json"))


# ---------------------------------------------------------------- the personal folder on a fresh install


class PersonalFolder(InstallCase):
    def setUp(self):
        super().setUp()
        self.personal = self.t / "agentgraph-personal"

    def test_a_fresh_install_makes_the_personal_folder(self):
        out = self.sh().stdout
        self.assertEqual((self.personal / "SKILLS.md").read_text(encoding="utf-8"), "kit skills\n")
        self.assertEqual((self.personal / "task-profiles.md").read_text(encoding="utf-8"), "kit profiles\n")
        self.assertTrue((self.personal / "structure" / "01-core" / "orchestrator.md").is_file())
        self.assertTrue((self.personal / "setups").is_dir())
        self.assertIn("agentgraph-personal", out)

    def test_dry_run_reports_it_and_writes_nothing(self):
        out = self.sh("--dry-run").stdout
        self.assertTrue(any("agentgraph-personal" in line for line in out.splitlines()), out)
        self.assertFalse(self.t.exists())

    def test_an_update_never_makes_or_touches_it(self):
        self.sh()
        shutil.rmtree(self.personal)
        self.sh()
        self.assertFalse(self.personal.exists())

    def test_an_existing_folder_is_left_exactly_as_it_is(self):
        (self.personal / "structure").mkdir(parents=True)
        (self.personal / "SKILLS.md").write_text("mine\n", encoding="utf-8")
        before = tree_hash(self.personal)
        self.sh()
        self.assertEqual(tree_hash(self.personal), before)
        self.assertFalse((self.personal / "task-profiles.md").exists())

    def test_agentgraph_personal_names_where_it_goes(self):
        elsewhere = self.base / "my personal"
        env = {**self.env(), "AGENTGRAPH_PERSONAL": str(elsewhere), "PYTHONPATH": str(ROOT)}
        proc = subprocess.run([sys.executable, "-P", "-c", CLI, str(self.kit)], env=env, capture_output=True,
                              text=True, encoding="utf-8")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue((elsewhere / "SKILLS.md").is_file())
        self.assertFalse(self.personal.exists())


class MergeRules(unittest.TestCase):
    M = installer._MISSING

    def test_user_value_wins_when_both_changed(self):
        self.assertEqual(installer.merge3({"a": 1}, {"a": 2}, {"a": 3}), {"a": 3})

    def test_untouched_value_follows_toolkit(self):
        self.assertEqual(installer.merge3({"a": 1}, {"a": 2}, {"a": 1}), {"a": 2})

    def test_user_deletion_stays_and_new_toolkit_key_arrives(self):
        self.assertEqual(installer.merge3({"a": 1, "b": 1}, {"a": 1, "b": 1, "c": 1}, {"a": 1}), {"a": 1, "c": 1})

    def test_lists_are_the_users_when_changed(self):
        self.assertEqual(installer.merge3({"l": [1]}, {"l": [1, 2]}, {"l": [9]}), {"l": [9]})
        self.assertEqual(installer.merge3({"l": [1]}, {"l": [1, 2]}, {"l": [1]}), {"l": [1, 2]})

    def test_no_base_adds_missing_keys_and_keeps_user_values(self):
        self.assertEqual(installer.merge3(self.M, {"a": 1, "b": {"c": 2}}, {"a": 5}), {"a": 5, "b": {"c": 2}})


if __name__ == "__main__":
    unittest.main()
