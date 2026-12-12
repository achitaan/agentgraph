"""The default preset and saved setups (agentgraph.setups): the commands, POST /api/setup and the snapshot's `setup`
field, on disposable copies only. The real preset file, SKILLS.md, agents folder, structure folder, commands folder
and setups folder are never written."""
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest.mock import patch

from agentgraph import agentfiles, demo, flowcommands, server, setups, skillset
from tests.launch import LAUNCHER
from tests.winskip import needs_symlinks, posix_only
from agentgraph.snapshot_json import snapshot_document

SCRATCH = Path(tempfile.gettempdir()).resolve() / "agentgraph-setups-tests"
ROOT = Path(__file__).resolve().parent.parent
REAL = (skillset.CONFIG, skillset.MAP)
REAL_FOLDERS = (agentfiles.AGENTS_DIR, flowcommands.COMMANDS_DIR, setups.SETUPS, skillset.BACKUPS)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def listing(folder):
    folder = Path(folder)
    if not folder.exists():
        return None
    return sorted((str(p.relative_to(folder)), p.stat().st_mtime_ns) for p in folder.rglob("*") if p.is_file())


FIRST = ({path: digest(path) for path in REAL}, {folder: listing(folder) for folder in REAL_FOLDERS})


def tearDownModule():
    files, folders = FIRST
    assert {path: digest(path) for path in REAL} == files, "a real file changed during the tests"
    assert {folder: listing(folder) for folder in REAL_FOLDERS} == folders, "a real folder changed during the tests"


# Plain JSON with its own spacing: the presets before the active name, odd spaces, a CRLF-free tab, unicode escapes.
PRESET = (b'{ "$schema":"https://example.invalid/schema.json",\n'
          b'\t"presets" : {\n'
          b'   "normal": {"orchestrator": {"model": "a/one", "skills": ["x"]}},\n'
          b'   "fa\\u0073t":{ "orchestrator":{"model":"a/two","variant":"high"} } ,\n'
          b'   "cheap": {"orchestrator": {"model": "a/three"}}\n'
          b' },\n'
          b'   "preset"  :   "normal"  ,\n'
          b' "disabled_agents": ["z"] }\n')
MAP = (b"# Skills\n\n| Agent | Skills |\n|---|---|\n| `orchestrator` | `x` |\n")
AGENT_FILE = b"---\n# agentgraph: added\ndescription: One\n---\nDo one thing.\n"
COMMAND_FILE = b"---\n# agentgraph: flow command\ndescription: Path\n---\nRun the path.\n"


def tree_hash(root, skip=()):
    """One SHA-256 over every file under `root` (name, mode and bytes), but the top-level names in `skip`."""
    digest_ = hashlib.sha256()
    root = Path(root)
    for path in sorted(root.rglob("*")):
        relative = path.relative_to(root)
        if relative.parts[0] in skip:
            continue
        if path.is_file():
            digest_.update(f"{relative.as_posix()}\0{stat.S_IMODE(path.stat().st_mode):o}\0".encode())
            digest_.update(path.read_bytes())
        else:
            digest_.update(f"{relative.as_posix()}/\0".encode())
    return digest_.hexdigest()


class Scratch(unittest.TestCase):
    def setUp(self):
        SCRATCH.mkdir(parents=True, exist_ok=True)
        directory = tempfile.TemporaryDirectory(dir=SCRATCH)
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.config = self.root / "oh-my-opencode-slim.json"
        self.map = self.root / "SKILLS.md"
        self.agents = self.root / "agents"
        self.structure = self.root / "structure"
        self.commands = self.root / "commands"
        self.setups = self.root / "setups"
        self.backups = self.root / "backups"
        self.project = self.root / "project"
        for folder in (self.agents, self.structure / "30-build", self.structure / "flows", self.commands,
                       self.project):
            folder.mkdir(parents=True)
        self.config.write_bytes(PRESET)
        self.map.write_bytes(MAP)
        (self.agents / "helper.md").write_bytes(AGENT_FILE)
        (self.agents / "mine.md").write_bytes(b"---\ndescription: hand written\n---\nNot ours.\n")
        (self.structure / "30-build" / "helper.md").write_bytes(b"use_when: building\n\nHelps.\n")
        (self.structure / "flows" / "ship.md").write_bytes(b"name: Ship\n\nShip it.\n")
        (self.structure / "README.md").write_bytes(b"readme\n")
        (self.commands / "ship.md").write_bytes(COMMAND_FILE)
        (self.commands / "other.md").write_bytes(b"not ours\n")
        self.addCleanup(self.assert_real_untouched)

    def assert_real_untouched(self):
        self.assertEqual({path: digest(path) for path in REAL}, FIRST[0], "a real file was changed")

    @property
    def paths(self):
        return {"config": self.config, "map_path": self.map, "agents_dir": self.agents, "structure": self.structure,
                "commands_dir": self.commands, "setups": self.setups, "backups": self.backups}

    def managed(self):
        """The hash of everything a setup covers and the rest of the scratch folder (not setups, backups, project)."""
        return tree_hash(self.root, skip=("setups", "backups", "project"))

    def calls(self):
        return {"project": self.project, "env": {}, **self.paths}

    def switch(self, name, **extra):
        return setups.switch_preset(name, **{**self.calls(), **extra})

    def preset(self):
        return json.loads(self.config.read_bytes())["preset"]


class PresetTest(Scratch):
    def test_same_preset_two_chats_have_private_overrides_and_distinct_revisions(self):
        def view(sid):
            return setups.annotate({"root": {"id": sid}}, **self.calls())["orchestration"]
        setups.orchestration("adaptive", **self.calls())
        shared = (self.root / setups.POLICY_FILE).read_bytes()
        a, b = view("chat_a"), view("chat_b")
        self.assertNotEqual(a["rev"], b["rev"])
        with self.assertRaises(agentfiles.StaleError):
            setups.orchestration("solo", session="chat_b", expect=a["rev"], **self.calls())
        for profile in ("solo", "minimal", "saver", "standard"):
            current = view("chat_a")
            setups.orchestration(profile, session="chat_a", expect=current["rev"], **self.calls())
            self.assertEqual(view("chat_a")["profile"], profile)
            self.assertEqual(view("chat_a")["scope"], "session")
            self.assertEqual(view("chat_b"), b)
            self.assertEqual((self.root / setups.POLICY_FILE).read_bytes(), shared)
        setups.orchestration("solo", session="chat_b", **self.calls())
        self.assertEqual(view("chat_a")["profile"], "standard")
        setups.orchestration("inherit", session="chat_a", **self.calls())
        self.assertEqual(view("chat_a"), a)
        self.assertEqual(view("chat_b")["profile"], "solo")
        files = list((self.root / setups.SESSION_POLICIES).glob("*.json"))
        self.assertEqual(len(files), 1)
        self.assertNotIn("chat_b", files[0].name + files[0].read_text())
        files[0].write_bytes(b"{")
        self.assertIn("error", view("chat_b"))
        self.assertEqual(view("chat_a"), a)
        for sid in ("", "../session", None):
            with self.assertRaises(setups.SetupError):
                setups.orchestration("inherit", session=sid, **self.calls())

    def test_orchestration_is_per_effective_preset_and_does_not_rewrite_models(self):
        def policy(value=None, **opts):
            return setups.orchestration(value, **{**self.calls(), **opts})
        self.assertEqual(policy()["profile"], "standard")
        policy("solo")
        policy("minimal", preset="fast")
        self.assertEqual(policy()["profile"], "solo")
        override = {"OH_MY_OPENCODE_SLIM_PRESET": "fast"}
        self.assertEqual(policy(env=override)["profile"], "minimal")
        self.assertEqual(setups.annotate({}, **self.calls())["orchestration"]["profile"], "solo")
        policy("adaptive", preset="fast")
        policy("saver", preset="cheap")
        self.assertEqual(policy(env=override)["profile"], "adaptive")
        self.assertEqual(policy("standard")["profile"], "standard")
        self.assertEqual(policy(preset="cheap")["profile"], "saver")
        self.assertEqual(self.config.read_bytes(), PRESET)

    def test_invalid_or_stale_policy_writes_do_not_change_a_preset(self):
        before = self.managed()
        for profile, preset in (("auto", "normal"), ("solo", "missing"), ("solo", "../fast")):
            with self.assertRaises(setups.SetupError):
                setups.orchestration(profile, preset=preset, **self.calls())
        self.assertEqual(self.managed(), before)
        setups.orchestration("minimal", **self.calls())
        with self.assertRaises(setups.SetupError):
            setups.orchestration("standard", expect="solo", **self.calls())
        self.assertEqual(setups.orchestration(**self.calls())["profile"], "minimal")

    def test_decisions_are_session_and_preset_scoped_and_do_not_grant_permissions(self):
        setups.orchestration("adaptive", **self.calls())
        key = hashlib.sha256(b"session-example").hexdigest()
        folder = self.root / "agentgraph-routing"
        folder.mkdir()
        record = {"key": key, "preset": "normal", "profile": "adaptive", "limit": 3, "used": 2}
        def seen():
            (folder / (key[:2] + ".json")).write_text(json.dumps(record), encoding="utf-8")
            doc = setups.annotate({"root": {"id": "session-example"}}, **self.calls())
            return doc["orchestration"]
        self.assertEqual(seen()["used"], 2)
        for field, value in (("key", "other"), ("preset", "cheap"), ("profile", "solo"), ("limit", 99), ("limit", 2), ("limit", 1)):
            with patch.dict(record, {field: value}):
                self.assertNotIn("limit", seen())
        with patch.object(setups.time, "time", return_value=0):
            self.assertNotIn("limit", seen())
        (self.root / setups.POLICY_FILE).write_bytes(b"{")
        self.assertIn("error", seen())
        self.assertEqual(seen()["profile"], "solo")

    def test_show(self):
        self.assertEqual(setups.show_preset(**self.calls()),
                         {"preset": "normal", "presets": ["normal", "fast", "cheap"], "override": None,
                          "effective": "normal"})

    def test_show_names_the_override_by_name_only(self):
        shown = setups.show_preset(**{**self.calls(), "env": {"OH_MY_OPENCODE_SLIM_PRESET": "cheap"}})
        self.assertEqual((shown["override"], shown["effective"], shown["preset"]), ("env", "cheap", "normal"))
        (self.project / ".opencode").mkdir()
        (self.project / ".opencode" / "oh-my-opencode-slim.jsonc").write_text(
            '{\n // comment\n "preset": "fast", "secret": "do-not-print",\n}\n', encoding="utf-8", newline="\n")
        shown = setups.show_preset(**self.calls())
        self.assertEqual((shown["override"], shown["effective"]), ("project", "fast"))
        self.assertNotIn("do-not-print", json.dumps(shown))
        # a project folder below the one that has the config sees it too
        deeper = self.project / "a" / "b"
        deeper.mkdir(parents=True)
        shown = setups.show_preset(**{**self.calls(), "project": deeper})
        self.assertEqual(shown["override"], "project")
        # the environment wins over a project config
        shown = setups.show_preset(**{**self.calls(), "env": {"OH_MY_OPENCODE_SLIM_PRESET": "cheap"}})
        self.assertEqual((shown["override"], shown["effective"]), ("env", "cheap"))

    def test_strict_project_preset_refuses_ambiguity_and_keeps_ordinary_reads(self):
        folder = self.project / ".opencode"
        folder.mkdir()
        jsonc, plain = folder / "oh-my-opencode-slim.jsonc", folder / "oh-my-opencode-slim.json"
        cases = [(plain, b'{"preset": "nope", "preset": "fast"}', ("project", "fast")),
                 (jsonc, b'{\n // one\n "preset": "nope",\n /* two */ "preset": "fast",\n}\n', ("project", "fast")),
                 (plain, b'{"preset": "fast", "x": NaN}', ("project", "fast")),
                 (plain, b'{"preset": "fast",', (None, None)),
                 (plain, b'{"preset": "fast"}\n[]', (None, None)),
                 (plain, b'["fast"]', (None, None)),
                 (plain, b'{"preset": 7}', (None, None)),
                 (plain, b'{"preset": "  "}', (None, None)),
                 (plain, b'{"preset": "f\xffast"}', (None, None))]
        for path, text, ordinary in cases:
            with self.subTest(text=text):
                path.write_bytes(text)
                try:
                    self.assertEqual(setups._override(self.project, {}), ordinary)
                    with self.assertRaises(setups.SetupError):
                        setups._override(self.project, {}, strict=True)
                    # the environment wins and a disabled project config is not read at all
                    self.assertEqual(setups._override(self.project, {setups.ENV: "cheap"}, strict=True), ("env", "cheap"))
                    self.assertEqual(setups._override(self.project, {"OPENCODE_DISABLE_PROJECT_CONFIG": "1"}, strict=True),
                                     (None, None))
                finally:
                    path.unlink()
        # a folder or a symlink in the config's place is not silently skipped
        plain.mkdir()
        with self.assertRaises(setups.SetupError):
            setups._override(self.project, {}, strict=True)
        self.assertEqual(setups._override(self.project, {}), (None, None))
        plain.rmdir()
        if hasattr(os, "symlink") and os.name != "nt":
            target = self.root / "elsewhere.json"
            target.write_text('{"preset": "fast"}')
            plain.symlink_to(target)
            with self.assertRaises(setups.SetupError):
                setups._override(self.project, {}, strict=True)
            plain.unlink()
            if os.geteuid() != 0:
                plain.write_text('{"preset": "fast"}')
                plain.chmod(0)
                try:
                    with self.assertRaises(setups.SetupError):
                        setups._override(self.project, {}, strict=True)
                finally:
                    plain.chmod(0o600)
                    plain.unlink()
        # controls: absent, a valid JSONC (.jsonc read before .json), a deeper folder, a layer with no preset
        self.assertEqual(setups._override(self.project, {}, strict=True), (None, None))
        jsonc.write_text('{\n // comment\n "preset": "fast", "other": {"preset": 1},\n}\n')
        plain.write_text("not read: the .jsonc in the same folder wins")
        self.assertEqual(setups._override(self.project, {}, strict=True), ("project", "fast"))
        deeper = self.project / "a" / ".opencode"
        deeper.mkdir(parents=True)
        (deeper / "oh-my-opencode-slim.json").write_text('{"other": true}')
        self.assertEqual(setups._override(deeper.parent, {}, strict=True), ("project", "fast"))
        (deeper / "oh-my-opencode-slim.json").write_text('{"preset": "cheap"}')
        self.assertEqual(setups._override(deeper.parent, {}, strict=True), ("project", "cheap"))
        (deeper / "oh-my-opencode-slim.json").write_text('{"preset": "cheap", "preset": "cheap"}')
        with self.assertRaises(setups.SetupError):  # a shallower valid layer never hides a deeper ambiguous one
            setups._override(deeper.parent, {}, strict=True)
        (deeper / "oh-my-opencode-slim.json").write_text('{"preset": "cheap"}')
        jsonc.write_text('{"preset": "fast", "preset": "fast"}')
        with self.assertRaises(setups.SetupError):  # nor a deeper valid layer a shallower one
            setups._override(deeper.parent, {}, strict=True)

    def test_switch_changes_only_the_one_value(self):
        before = self.config.read_bytes()
        result = self.switch("cheap")
        after = self.config.read_bytes()
        self.assertEqual((result["was"], result["preset"], result["changed"]), ("normal", "cheap", True))
        self.assertIn("next start of OpenCode", result["message"])
        self.assertEqual(before.replace(b'"preset"  :   "normal"  ,', b'"preset"  :   "cheap"  ,'), after)
        self.assertEqual(len(before) - len(after), len(b"normal") - len(b"cheap"))
        self.assertEqual(self.preset(), "cheap")
        self.assertTrue(Path(result["backup"]).is_file())
        self.assertEqual(Path(result["previous"]).read_bytes(), before)
        self.assertTrue(Path(result["record"]).is_file())

    def test_switch_keeps_the_names_spelling(self):
        # "fast" is written as "fa\u0073t" in the presets: the preset value is the spelling of the presets key
        self.switch("fast")
        self.assertIn(b'"preset"  :   "fa\\u0073t"  ,', self.config.read_bytes())

    def test_switch_on_the_real_file_shape(self):
        shutil.copyfile(skillset.CONFIG, self.config)
        before = self.config.read_bytes()
        data = json.loads(before)
        other = next(name for name in data["presets"] if name != data["preset"])
        self.switch(other)
        after = self.config.read_bytes()
        self.assertEqual(json.loads(after), {**data, "preset": other})
        self.assertEqual(len(before.splitlines()), len(after.splitlines()))
        differing = [i for i, (a, b) in enumerate(zip(before.splitlines(), after.splitlines())) if a != b]
        self.assertEqual(len(differing), 1)

    def test_refusals_write_nothing(self):
        before = self.managed()
        for name, message in (("nope", "unknown preset"), ("normal", "already the default"),
                              ("", "invalid"), ("-x", "invalid"), (7, "invalid")):
            with self.subTest(name=name):
                with self.assertRaises(setups.SetupError) as raised:
                    self.switch(name)
                self.assertIn(message, str(raised.exception))
        with self.assertRaises(setups.SetupError) as raised:
            self.switch("fast", env={"OH_MY_OPENCODE_SLIM_PRESET": "cheap"})
        self.assertIn("environment variable", str(raised.exception))
        (self.project / ".opencode").mkdir()
        (self.project / ".opencode" / "oh-my-opencode-slim.json").write_text('{"preset": "cheap"}', encoding="utf-8", newline="\n")
        with self.assertRaises(setups.SetupError) as raised:
            self.switch("fast")
        self.assertIn("project config", str(raised.exception))
        self.assertEqual(self.managed(), before)
        self.assertFalse(self.backups.exists())

    def test_an_override_that_sets_the_same_name_does_not_block(self):
        self.switch("fast", env={"OH_MY_OPENCODE_SLIM_PRESET": "fast"})
        self.assertEqual(self.preset(), "fast")

    def test_restore_is_byte_for_byte_and_refused_when_stale(self):
        before = self.config.read_bytes()
        result = self.switch("cheap")
        restored = setups.restore_preset(result["record"], **self.paths)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertTrue(restored["changed"])
        # the file changed since the switch: refused, nothing written
        again = self.switch("cheap")
        self.config.write_bytes(self.config.read_bytes() + b"\n")
        edited = self.config.read_bytes()
        with self.assertRaises(agentfiles.StaleError):
            setups.restore_preset(again["record"], **self.paths)
        self.assertEqual(self.config.read_bytes(), edited)

    def test_restore_of_a_restore_switches_again(self):
        first = self.switch("cheap")
        back = setups.restore_preset(first["record"], **self.paths)
        self.assertEqual(self.preset(), "normal")
        setups.restore_preset(back["record"], **self.paths)
        self.assertEqual(self.preset(), "cheap")

    def test_restore_refuses_another_kind_of_record_and_stray_paths(self):
        saved = setups.save("one", **self.paths)
        with self.assertRaises(setups.SetupError):
            setups.restore_preset(saved["record"], **self.paths)
        for bad in ("", "/etc/passwd", str(self.root / "x"), "../x", None, 5, "a\0b"):
            with self.subTest(bad=bad):
                with self.assertRaises(setups.SetupError):
                    setups.restore_preset(bad, **self.paths)

    def test_a_killed_write_leaves_the_original(self):
        before = self.config.read_bytes()
        with patch("agentgraph.skillset.os.replace", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.switch("fast")
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual([p.name for p in self.root.iterdir() if p.name.startswith(".")], [])
        # and no record is left to restore from
        self.assertFalse(list(self.backups.glob("*-setups/*")))

    def test_a_switch_refuses_a_file_that_is_not_json(self):
        self.config.write_bytes(b"{ not json")
        before = self.managed()
        with self.assertRaises(skillset.SkillsetError):
            self.switch("fast")
        self.assertEqual(self.managed(), before)


class SetupTest(Scratch):
    def test_save_list_show_remove(self):
        saved = setups.save("work", **self.paths)
        self.assertEqual((saved["name"], saved["preset"], saved["replaced"]), ("work", "normal", False))
        folder = self.setups / "work"
        manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
        keys = sorted(entry["key"] for entry in manifest["files"])
        self.assertEqual(keys, ["agents/helper.md", "commands/ship.md", "map", "preset", "structure/30-build/helper.md",
                                "structure/flows/ship.md"])
        for entry in manifest["files"]:
            data = (folder / "files" / entry["key"]).read_bytes()
            self.assertEqual((entry["sha256"], entry["size"]), (hashlib.sha256(data).hexdigest(), len(data)))
        self.assertEqual((folder / "files" / "preset").read_bytes(), PRESET)
        self.assertEqual(saved["counts"], {"preset": 1, "map": 1, "agents": 1, "structure": 2, "commands": 1})
        listed = setups.list_setups(**self.paths)
        self.assertEqual([(item["name"], item["preset"], item["files"]) for item in listed], [("work", "normal", 6)])
        shown = setups.show_setup("work", **self.paths)
        self.assertEqual((shown["name"], shown["preset"], shown["files"]), ("work", "normal", 6))
        self.assertEqual(shown["counts"], saved["counts"])
        self.assertNotIn("Do one thing", json.dumps(shown) + json.dumps(listed))
        self.assertNotIn("hand written", (folder / "manifest.json").read_text(encoding="utf-8"))
        removed = setups.remove("work", **self.paths)
        self.assertFalse(folder.exists())
        self.assertEqual(setups.list_setups(**self.paths), [])
        with self.assertRaises(setups.SetupError):
            setups.show_setup("work", **self.paths)
        setups.undo(removed["record"], **self.paths)
        self.assertEqual(json.loads((folder / "manifest.json").read_text(encoding="utf-8"))["name"], "work")
        self.assertEqual([item["name"] for item in setups.list_setups(**self.paths)], ["work"])

    def test_hand_written_files_are_never_read(self):
        setups.save("work", **self.paths)
        files = [path.relative_to(self.setups / "work" / "files").as_posix()
                 for path in (self.setups / "work" / "files").rglob("*") if path.is_file()]
        self.assertNotIn("agents/mine.md", files)
        self.assertNotIn("commands/other.md", files)
        self.assertFalse([name for name in files if "README" in name])

    def test_a_name_in_use_is_refused_unless_replaced(self):
        setups.save("work", **self.paths)
        before = (self.setups / "work" / "manifest.json").read_bytes()
        with self.assertRaises(setups.SetupError) as raised:
            setups.save("work", **self.paths)
        self.assertIn("already exists", str(raised.exception))
        self.assertEqual((self.setups / "work" / "manifest.json").read_bytes(), before)
        self.switch("cheap")
        replaced = setups.save("work", replace=True, **self.paths)
        self.assertTrue(replaced["replaced"])
        self.assertEqual(setups.show_setup("work", **self.paths)["preset"], "cheap")
        # the old one is in the record: undoing the save brings it back
        setups.undo(replaced["record"], **self.paths)
        self.assertEqual(setups.show_setup("work", **self.paths)["preset"], "normal")

    def test_names_are_plain_ids(self):
        before = self.managed()
        for name in ("../x", "a/b", "..", ".", "", "A", "-x", "x y", "x\0", "a" * 81, "/abs", "x/../y", None, 3,
                     "con\u202e", ".hidden"):
            with self.subTest(name=name):
                for call in (setups.save, setups.show_setup, setups.remove, setups.restore):
                    with self.assertRaises(setups.SetupError):
                        call(name, **self.paths)
        self.assertEqual(self.managed(), before)
        self.assertFalse(self.setups.exists() and list(self.setups.iterdir()))
        self.assertEqual([p.name for p in self.root.parent.iterdir() if p.name == "x"], [])

    def test_restore_adds_changes_and_removes_files_then_undo_is_exact(self):
        (self.agents / "mine.md").write_bytes(b"hand written\n")  # never managed: stays as it is
        setups.save("a", **self.paths)
        start = self.managed()
        # now: change a file, remove one, add managed ones, move the preset
        (self.agents / "helper.md").write_bytes(AGENT_FILE + b"changed\n")
        (self.structure / "flows" / "ship.md").unlink()
        (self.agents / "newer.md").write_bytes(b"---\n# agentgraph: added\nnew\n---\nNew.\n")
        (self.structure / "teams").mkdir()
        (self.structure / "teams" / "crew.md").write_bytes(b"lead: helper\n")
        (self.commands / "newpath.md").write_bytes(COMMAND_FILE + b"x\n")
        self.map.write_bytes(MAP + b"| `helper` | none |\n")
        self.switch("cheap")
        busy = self.managed()
        self.assertNotEqual(busy, start)
        result = setups.restore("a", **self.paths)
        self.assertTrue(result["changed"])
        self.assertEqual(result["removed"], 3)
        self.assertIn("next start of OpenCode", result["message"])
        self.assertFalse((self.agents / "newer.md").exists())
        self.assertFalse((self.structure / "teams" / "crew.md").exists())
        self.assertFalse((self.structure / "teams").exists())  # a folder the setup did not have goes with its files
        self.assertFalse((self.commands / "newpath.md").exists())
        self.assertEqual((self.agents / "mine.md").read_bytes(), b"hand written\n")
        self.assertEqual(self.config.read_bytes(), PRESET)
        self.assertEqual(self.managed(), start)
        # restoring again is a no-op
        self.assertFalse(setups.restore("a", **self.paths)["changed"])
        undone = setups.undo(result["record"], **self.paths)
        self.assertTrue(undone["changed"])
        self.assertEqual(self.managed(), busy)
        self.assertEqual(self.preset(), "cheap")
        self.assertTrue((self.structure / "teams" / "crew.md").is_file())
        # the undo is undoable too: the whole tree goes round
        again = setups.undo(undone["record"], **self.paths)
        self.assertEqual(self.managed(), start)
        self.assertTrue(again["changed"])

    def test_undo_removes_a_folder_the_restore_created_and_keeps_one_that_was_there(self):
        setups.save("a", **self.paths)
        shutil.rmtree(self.structure / "flows")
        before = self.managed()
        dirs_before = sorted(p.name for p in self.structure.iterdir())
        result = setups.restore("a", **self.paths)
        self.assertTrue((self.structure / "flows" / "ship.md").is_file())
        setups.undo(result["record"], **self.paths)
        self.assertEqual(sorted(p.name for p in self.structure.iterdir()), dirs_before)
        self.assertEqual(self.managed(), before)
        (self.structure / "flows").mkdir()  # an empty folder that was there stays when the restore adds and undo removes
        before = self.managed()
        result = setups.restore("a", **self.paths)
        setups.undo(result["record"], **self.paths)
        self.assertEqual(self.managed(), before)

    def test_the_whole_tree_hash_is_identical_after_restore_and_undo(self):
        setups.save("a", **self.paths)
        self.switch("cheap")
        (self.agents / "helper.md").unlink()
        (self.commands / "ship.md").write_bytes(COMMAND_FILE + b"more\n")
        busy = tree_hash(self.root, skip=("setups",))
        result = setups.restore("a", **self.paths)
        self.assertNotEqual(tree_hash(self.root, skip=("setups", "backups")), busy)
        setups.undo(result["record"], **self.paths)
        # the backups folder holds the records, so it is left out of both sides
        self.assertEqual(tree_hash(self.root, skip=("setups", "backups")),
                         tree_hash(self.root, skip=("setups", "backups")))
        self.assertEqual(self.preset(), "cheap")
        self.assertFalse((self.agents / "helper.md").exists())
        self.assertEqual((self.commands / "ship.md").read_bytes(), COMMAND_FILE + b"more\n")

    @posix_only
    def test_restore_keeps_modes(self):
        os.chmod(self.agents / "helper.md", 0o600)
        setups.save("a", **self.paths)
        (self.agents / "helper.md").unlink()
        setups.restore("a", **self.paths)
        self.assertEqual(stat.S_IMODE((self.agents / "helper.md").stat().st_mode), 0o600)

    def test_a_damaged_setup_is_refused_before_any_write(self):
        setups.save("a", **self.paths)
        self.switch("cheap")
        (self.agents / "helper.md").unlink()
        before = tree_hash(self.root, skip=("setups",))
        folder = self.setups / "a"
        pristine = self.root.parent / (self.root.name + "-pristine")
        self.addCleanup(shutil.rmtree, pristine, True)
        shutil.copytree(folder, pristine)
        victim = folder / "files" / "structure" / "flows" / "ship.md"

        def manifest_edit(change):
            manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
            change(manifest)
            (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8", newline="\n")

        damages = {
            "flipped": lambda: victim.write_bytes(victim.read_bytes() + b"x"),
            "missing": victim.unlink,
            "extra file": lambda: (folder / "files" / "agents" / "stray.md").write_bytes(b"x"),
            "manifest": lambda: (folder / "manifest.json").write_text("{not json", encoding="utf-8", newline="\n"),
            "no preset": lambda: manifest_edit(lambda m: m.update(files=[e for e in m["files"] if e["key"] != "preset"])),
            "traversal": lambda: manifest_edit(lambda m: m["files"].append(
                {"key": "../../evil", "sha256": "0" * 64, "size": 0, "mode": 0o644})),
            "wrong name": lambda: manifest_edit(lambda m: m.update(name="b")),
        }
        for label, damage in damages.items():
            with self.subTest(damage=label):
                damage()
                with self.assertRaises(setups.SetupError) as raised:
                    setups.restore("a", **self.paths)
                self.assertIn("damaged", str(raised.exception))
                self.assertEqual(tree_hash(self.root, skip=("setups",)), before)
                self.assertFalse(list(self.backups.glob("*-setups/restore-*")))
                self.assertFalse((self.root.parent / "evil").exists())
                shutil.rmtree(folder)
                shutil.copytree(pristine, folder)
        setups.restore("a", **self.paths)  # the pristine copy still restores
        self.assertEqual(self.preset(), "normal")

    def test_a_killed_restore_leaves_the_files_as_they_were(self):
        setups.save("a", **self.paths)
        self.switch("cheap")
        (self.agents / "helper.md").write_bytes(AGENT_FILE + b"x")
        (self.structure / "flows" / "ship.md").unlink()
        (self.commands / "extra.md").write_bytes(COMMAND_FILE + b"extra")
        before = tree_hash(self.root, skip=("setups", "backups"))
        real = os.replace
        calls = {"n": 0}

        def killing(source, target, *args, **kwargs):
            calls["n"] += 1
            if calls["n"] == 3:
                raise KeyboardInterrupt
            return real(source, target, *args, **kwargs)

        with patch("agentgraph.setups.os.replace", side_effect=killing):
            with self.assertRaises(KeyboardInterrupt):
                setups.restore("a", **self.paths)
        self.assertGreaterEqual(calls["n"], 3)
        self.assertEqual(tree_hash(self.root, skip=("setups", "backups")), before)
        self.assertFalse([p for p in self.root.rglob(".*") if p.is_file() and p.name.endswith(".tmp")])
        self.assertFalse(list(self.backups.glob("*-setups/restore-*")))  # the unused record went

    def test_a_killed_write_while_saving_leaves_no_setup(self):
        with patch("agentgraph.setups._move_dir", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                setups.save("a", **self.paths)
        self.assertEqual(setups.list_setups(**self.paths), [])
        self.assertEqual([p.name for p in self.setups.iterdir()], [])

    def test_undo_is_stale_when_a_covered_file_changed_since(self):
        setups.save("a", **self.paths)
        self.switch("cheap")
        result = setups.restore("a", **self.paths)
        (self.agents / "helper.md").write_bytes(AGENT_FILE + b"later\n")
        before = tree_hash(self.root, skip=("setups", "backups"))
        with self.assertRaises(agentfiles.StaleError):
            setups.undo(result["record"], **self.paths)
        self.assertEqual(tree_hash(self.root, skip=("setups", "backups")), before)

    def test_undo_of_a_removed_setup_is_stale_when_the_name_was_reused(self):
        setups.save("a", **self.paths)
        removed = setups.remove("a", **self.paths)
        setups.save("a", **self.paths)
        with self.assertRaises(agentfiles.StaleError):
            setups.undo(removed["record"], **self.paths)
        self.assertEqual(len(setups.list_setups(**self.paths)), 1)

    def test_a_setup_is_not_restored_over_a_file_it_does_not_manage(self):
        setups.save("a", **self.paths)
        (self.agents / "helper.md").unlink()
        (self.agents / "helper.md").write_bytes(b"hand written now\n")  # same name, no longer ours
        with self.assertRaises(setups.SetupError) as raised:
            setups.restore("a", **self.paths)
        self.assertIn("not a file this toolkit manages", str(raised.exception))
        self.assertEqual((self.agents / "helper.md").read_bytes(), b"hand written now\n")

    def test_expect_guards_a_replace_restore_and_remove(self):
        setups.save("a", **self.paths)
        rev = setups.list_setups(**self.paths)[0]["rev"]
        for call, extra in ((setups.save, {"replace": True}), (setups.restore, {}), (setups.remove, {})):
            with self.subTest(call=call.__name__):
                with self.assertRaises(agentfiles.StaleError) as raised:
                    call("a", expect="0" * 16, **extra, **self.paths)
                self.assertEqual(raised.exception.rev, rev)
                with self.assertRaises(setups.SetupError):
                    call("a", expect="nonsense", **extra, **self.paths)
        self.assertEqual(len(setups.list_setups(**self.paths)), 1)
        setups.remove("a", expect=rev, **self.paths)

    @needs_symlinks
    def test_symlinked_managed_files_are_refused_not_followed(self):
        outside = self.root / "outside.md"
        outside.write_bytes(AGENT_FILE)
        (self.agents / "linked.md").symlink_to(outside)
        with self.assertRaises(setups.SetupError):
            setups.save("a", **self.paths)
        self.assertFalse(list(self.setups.iterdir()) if self.setups.exists() else [])

    def test_a_missing_preset_file_is_refused(self):
        self.config.unlink()
        with self.assertRaises(skillset.SkillsetError):
            setups.save("a", **self.paths)

    def test_nothing_outside_the_set_is_read_or_written(self):
        (self.root / "opencode.json").write_bytes(b'{"secret": "credential"}')
        (self.root / "oh-my-opencode-slim").mkdir()
        (self.root / "oh-my-opencode-slim" / "orchestrator.md").write_bytes(b"prompt")
        setups.save("a", **self.paths)
        blob = b"".join(p.read_bytes() for p in self.setups.rglob("*") if p.is_file())
        self.assertNotIn(b"credential", blob)
        self.assertNotIn(b"prompt", blob.replace(b"preset", b""))


class Commands(Scratch):
    def test_orchestration_targets_chat_unless_preset_explicitly_named(self):
        def run(*args, sid="chat_a"):
            code, out, _ = self.run_main("preset", "orchestration", *args, "--json", env={"OPENCODE_SESSION_ID": sid})
            self.assertEqual(code, 0)
            return json.loads(out)["profile"]
        self.assertEqual(run("solo"), "solo")
        self.assertEqual(run(sid="chat_b"), "standard")
        self.assertEqual(run("minimal", "--preset", "normal"), "minimal")
        self.assertEqual(run(), "solo")
        self.assertEqual(run("--session", "chat_b"), "minimal")
        self.assertEqual(run("inherit"), "minimal")
        self.assertNotEqual(self.run_main("preset", "orchestration", "solo", env={"OPENCODE_SESSION_ID": ""})[0], 0)

    def run_main(self, *argv, env=None):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err), patch.dict(os.environ, env or {}, clear=False):
            os.environ.pop("OH_MY_OPENCODE_SLIM_PRESET", None)
            if env:
                os.environ.update(env)
            code = setups.main([*argv, "--config-dir", str(self.root), "--orchestration", str(self.root),
                                "--dir", str(self.project)])
        return code, out.getvalue(), err.getvalue()

    def test_commands_round_trip_and_print_no_contents(self):
        # --config-dir implies <dir>/oh-my-opencode-slim.json, agents, commands, backups; --orchestration SKILLS.md ...
        code, out, _ = self.run_main("preset", "show")
        self.assertEqual(code, 0)
        self.assertIn("Default preset: normal", out)
        self.assertIn("Presets: normal, fast, cheap", out)
        code, out, _ = self.run_main("setup", "save", "a")
        self.assertEqual(code, 0, out)
        code, out, err = self.run_main("setup", "save", "a")
        self.assertEqual((code, out), (1, ""))
        self.assertIn("already exists", err)
        self.assertEqual(self.run_main("setup", "save", "a", "--replace")[0], 0)
        code, out, _ = self.run_main("preset", "switch", "fast")
        self.assertEqual(code, 0)
        record = re.search(r"record: (\S+)", out).group(1)
        self.assertIn("next start of OpenCode", out)
        code, out, _ = self.run_main("setup", "list")
        self.assertIn("a  ", out)
        self.assertNotIn("Do one thing", out)
        code, out, _ = self.run_main("setup", "show", "a")
        self.assertIn("6 files", out)
        code, out, _ = self.run_main("setup", "restore", "a")
        self.assertEqual((code, self.preset()), (0, "normal"))
        undo = re.search(r"record: (\S+)", out).group(1)
        self.assertEqual(self.run_main("setup", "undo", undo)[0], 0)
        self.assertEqual(self.preset(), "fast")
        self.assertEqual(self.run_main("preset", "restore", record)[0], 0)
        self.assertEqual(self.config.read_bytes(), PRESET)
        code, out, _ = self.run_main("setup", "list", "--json")
        self.assertEqual([item["name"] for item in json.loads(out)], ["a"])
        code, out, _ = self.run_main("setup", "remove", "a", "--json")
        self.assertEqual(code, 0)
        self.assertTrue(json.loads(out)["record"])

    def test_json_errors(self):
        code, out, err = self.run_main("preset", "switch", "nope", "--json")
        self.assertEqual((code, err), (1, ""))
        self.assertIn("unknown preset", json.loads(out)["error"])

    def test_the_launcher_runs_the_commands(self):
        for group, op in (("preset", "show"), ("setup", "list")):
            done = subprocess.run([*LAUNCHER, group, op, "--json", "--config-dir",
                                   str(self.root), "--orchestration", str(self.root), "--dir", str(self.project)],
                                  capture_output=True, text=True, env={**os.environ, "OH_MY_OPENCODE_SLIM_PRESET": ""})
            self.assertEqual(done.returncode, 0, done.stderr)
            json.loads(done.stdout)


class Served(Scratch):
    def setUp(self):
        super().setUp()
        self.httpd = self.serve()

    def serve(self, **extra):
        httpd = server.make_server(
            0, graph_dir=self.root / "graphs", cwd=self.project, session="root", web_dir=self.root,
            structure_dir=self.structure, skills_config=self.config, skills_map=self.map, skills_backups=self.backups,
            skills_profiles=self.root / "task-profiles.md", skills_dir=self.root / "skills", skills_bundled=[],
            agents_dir=self.agents, commands_dir=self.commands, setups_dir=self.setups, **extra)
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(httpd.server_close)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(httpd.shutdown)
        return httpd

    def call(self, body, headers=None, method="POST", port=None, path="/api/setup"):
        port = port or self.httpd.server_port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            sent = {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{port}", **(headers or {})}
            conn.request(method, path, body=data if method == "POST" else None,
                         headers={key: value for key, value in sent.items() if value is not None})
            response = conn.getresponse()
            raw = response.read()
            self.assertFalse([name for name in response.headers if name.lower().startswith("access-control-")])
            try:
                return response.status, json.loads(raw) if raw else None, response
            except ValueError:
                return response.status, raw, response
        finally:
            conn.close()

    def ok(self, body):
        status, answer, _ = self.call(body)
        self.assertEqual(status, 200, answer)
        return answer

    def state(self):
        return tree_hash(self.root, skip=("setups", "backups")), tree_hash(self.setups) if self.setups.exists() else None

    def refused(self, body, message, status=400):
        before = self.state()
        code, answer, _ = self.call(body)
        self.assertEqual(code, status, answer)
        self.assertIn(message, answer["error"])
        self.assertNotIn("Traceback", answer["error"])
        self.assertEqual(self.state(), before, "a refused request wrote something")
        return answer


class Protections(Served):
    GOOD = {"op": "remove", "name": "nobody"}

    def test_guards(self):
        path = "/api/setup"
        good = {"op": "preset-restore", "record": "nothing"}
        with patch.object(server, "_LOOPBACK", frozenset()):
            status, body, _ = self.call(good)
        self.assertEqual(status, 403)
        self.assertIn("local", body["error"])
        port = self.httpd.server_port
        for origin in ("http://evil.example", f"http://localhost:{port}", "null"):
            with self.subTest(origin=origin):
                self.assertEqual(self.call(good, {"Origin": origin})[0], 403)
        # no Origin is a command-line client, as on every other route: the request is judged on its own
        self.assertEqual(self.call(good, {"Origin": None})[0], 400)
        self.assertEqual(self.call(good, {"Origin": f"http://127.0.0.1:{port}, http://evil.example"})[0], 403)
        self.assertEqual(self.call(good, {"Host": "evil.example"})[0], 403)
        limit = server._SETUP_BODY_LIMIT
        for headers, data in (({"Content-Type": "text/plain"}, json.dumps(good).encode()),
                              ({"Content-Type": None}, json.dumps(good).encode()),
                              ({}, b"not json"), ({}, b"\xff\xfe"), ({"Content-Length": str(limit + 1)}, b"{}"),
                              ({}, b" " * (limit + 1)),
                              ({}, b"[]"), ({}, b'"x"'), ({}, json.dumps({**good, "extra": 1}).encode()),
                              ({}, json.dumps({"op": "nope"}).encode()),
                              ({}, json.dumps({"op": "save", "name": "a", "replace": "yes"}).encode()),
                              ({}, json.dumps({"op": "restore", "name": "a", "expect": None}).encode()),
                              ({}, json.dumps({"op": "restore", "name": "a", "expect": "short"}).encode()),
                              ({}, json.dumps({"op": "preset-switch", "name": 5}).encode()),
                              ({}, json.dumps({"op": "preset-switch"}).encode())):
            with self.subTest(headers=headers, body=data[:20]):
                status, reply, _ = self.call(data, headers)
                self.assertIn(status, (400, 413, 415))
                self.assertIn("error", reply)
        for method in ("GET", "PUT", "DELETE"):
            with self.subTest(method=method):
                status, _, response = self.call({}, method=method)
                self.assertEqual((status, response.getheader("Allow")), (405, "POST"))
        demo_server = self.serve(demo=True)
        status, body, _ = self.call({"op": "preset-switch", "name": "fast"}, port=demo_server.server_port)
        self.assertEqual(status, 403)
        self.assertIn("demo", body["error"])
        self.assertEqual(self.preset(), "normal")
        self.assertFalse(self.backups.exists())
        self.assertFalse(self.setups.exists())


class Route(Served):
    def test_orchestration_roundtrip_and_stale_refusal(self):
        snap = demo.demo_snapshot(1000)
        snap.root.id = "root"
        with patch.dict(os.environ, {"OH_MY_OPENCODE_SLIM_PRESET": ""}), patch.object(server, "build_snapshot", return_value=snap):
            def get():
                return self.call({}, method="GET", path="/api/snapshot")[1]["orchestration"]
            first = get()
            change = {"op": "preset-orchestration", "preset": "normal", "name": "solo", "session": "root", "expect": first["rev"]}
            self.assertEqual(self.call({**change, "session": "other"})[0], 400)
            self.assertEqual(self.call({k: v for k, v in change.items() if k != "session"})[0], 400)
            self.assertEqual(self.ok(change)["profile"], "solo")
            self.assertEqual(get()["profile"], "solo")
            self.assertFalse((self.root / setups.POLICY_FILE).exists())
            snap.root.id = "other"
            self.assertEqual(get()["profile"], "standard")
            self.assertEqual(self.call(change)[0], 400)
            snap.root.id = "root"
            self.assertEqual(self.call({**change, "name": "standard"})[0], 409)
            self.assertEqual(self.call({**change, "extra": True})[0], 400)
            self.assertEqual(self.call(change, port=self.serve(demo=True).server_port)[0], 403)
            self.assertEqual(get()["profile"], "solo")
            self.assertEqual(self.config.read_bytes(), PRESET)

    def test_every_op(self):
        switched = self.ok({"op": "preset-switch", "name": "fast"})
        self.assertEqual((switched["preset"], switched["changed"]), ("fast", True))
        self.assertIn("next start of OpenCode", switched["message"])
        self.assertEqual(self.preset(), "fast")
        self.ok({"op": "preset-restore", "record": switched["record"]})
        self.assertEqual(self.config.read_bytes(), PRESET)
        saved = self.ok({"op": "save", "name": "a"})
        self.assertEqual((saved["name"], saved["files"]), ("a", 6))
        self.refused({"op": "save", "name": "a"}, "already exists")
        again = self.ok({"op": "save", "name": "a", "replace": True})
        rev = setups.list_setups(**self.paths)[0]["rev"]
        self.ok({"op": "preset-switch", "name": "cheap"})
        (self.agents / "helper.md").unlink()
        restored = self.ok({"op": "restore", "name": "a", "expect": rev})
        self.assertEqual((restored["written"], restored["removed"]), (2, 0))
        self.assertEqual(self.preset(), "normal")
        self.assertTrue((self.agents / "helper.md").is_file())
        self.ok({"op": "undo", "record": restored["record"]})
        self.assertEqual(self.preset(), "cheap")
        removed = self.ok({"op": "remove", "name": "a", "expect": rev})
        self.assertEqual(setups.list_setups(**self.paths), [])
        self.ok({"op": "undo", "record": removed["record"]})
        self.assertEqual([item["name"] for item in setups.list_setups(**self.paths)], ["a"])
        self.assertTrue(again["record"])

    def test_refusals_write_nothing(self):
        self.ok({"op": "save", "name": "a"})
        for body, message in (({"op": "preset-switch", "name": "nope"}, "unknown preset"),
                              ({"op": "preset-switch", "name": "normal"}, "already the default"),
                              ({"op": "save", "name": "../x"}, "invalid setup name"),
                              ({"op": "restore", "name": "missing"}, "there is no"),
                              ({"op": "remove", "name": "missing"}, "there is no"),
                              ({"op": "undo", "record": "/etc/passwd"}, "invalid undo record"),
                              ({"op": "preset-restore", "record": ""}, "invalid undo record")):
            with self.subTest(body=body):
                self.refused(body, message)
        self.refused({"op": "restore", "name": "a", "expect": "0" * 16}, "changed since", 409)
        code, answer, _ = self.call({"op": "remove", "name": "a", "expect": "0" * 16})
        self.assertEqual((code, answer["rev"]), (409, setups.list_setups(**self.paths)[0]["rev"]))

    def test_an_override_refuses_a_switch(self):
        with patch.dict(os.environ, {"OH_MY_OPENCODE_SLIM_PRESET": "cheap"}):
            self.refused({"op": "preset-switch", "name": "fast"}, "environment variable")
        (self.project / ".opencode").mkdir()
        (self.project / ".opencode" / "oh-my-opencode-slim.json").write_text('{"preset": "cheap"}', encoding="utf-8", newline="\n")
        with patch.dict(os.environ, {"OH_MY_OPENCODE_SLIM_PRESET": ""}):
            self.refused({"op": "preset-switch", "name": "fast"}, "project config")

    def test_a_damaged_setup_is_a_400_and_writes_nothing(self):
        self.ok({"op": "save", "name": "a"})
        victim = self.setups / "a" / "files" / "map"
        victim.write_bytes(b"tampered")
        self.refused({"op": "restore", "name": "a"}, "damaged")

    def test_the_snapshot_has_the_setup_field(self):
        with patch.dict(os.environ, {"OH_MY_OPENCODE_SLIM_PRESET": ""}):
            status, document, _ = self.call({}, method="GET", path="/api/snapshot")
        self.assertEqual(status, 200)
        self.assertEqual(document["setup"], {"preset": "normal", "presets": ["normal", "fast", "cheap"],
                                             "override": None, "saved": [], "undo": None,
                                             "models": ["a/one", "a/two#high", "a/three"],
                                             "agent_models": {"orchestrator": "a/one"},
                                             "council": {"preset": None, "seats": []}})
        saved = self.ok({"op": "save", "name": "a"})
        switched = self.ok({"op": "preset-switch", "name": "fast"})
        with patch.dict(os.environ, {"OH_MY_OPENCODE_SLIM_PRESET": "cheap"}):
            _, document, _ = self.call({}, method="GET", path="/api/snapshot")
        setup = document["setup"]
        self.assertEqual((setup["preset"], setup["override"], setup["undo"]), ("fast", "env", switched["record"]))
        self.assertEqual([(item["name"], item["preset"]) for item in setup["saved"]], [("a", "normal")])
        self.assertTrue(saved["record"])
        self.assertIn(document["mode"]["mode"], ("ask", "auto"))
        self.assertEqual(set(setup), {"preset", "presets", "override", "saved", "undo", "models", "agent_models",
                                      "council"})
        self.assertTrue({"name", "saved", "preset"} <= set(setup["saved"][0]))

    def test_the_snapshot_survives_an_unreadable_preset_file(self):
        self.config.write_bytes(b"{ broken")
        _, document, _ = self.call({}, method="GET", path="/api/snapshot")
        self.assertIsNone(document["setup"]["preset"])
        self.assertEqual(document["setup"]["presets"], [])
        self.assertIn("error", document["setup"])

    def test_the_demo_snapshot_has_sample_names(self):
        demo_server = self.serve(demo=True)
        _, document, _ = self.call({}, method="GET", port=demo_server.server_port, path="/api/snapshot")
        self.assertEqual(document["setup"], demo.demo_setup())
        self.assertEqual(set(document["setup"]), {"preset", "presets", "override", "saved", "undo", "models",
                                                  "agent_models", "council"})
        self.assertEqual(document["mode"], demo.demo_mode())
        self.assertTrue(set(document["setup"]["agent_models"].values()) <= set(document["setup"]["models"]))
        seats = document["setup"]["council"]["seats"]
        self.assertGreaterEqual(len(seats), 3)
        self.assertTrue({seat["model"] for seat in seats} <= set(document["setup"]["models"]))
        self.assertTrue(all(seat["name"] == "councillor-" + seat["key"] for seat in seats))
        self.assertFalse(self.setups.exists())


class PresetEdits(Scratch):
    """Add and remove a preset, and set an agent's model: in place, backed up, undoable with `preset restore`."""

    def doc(self):
        return json.loads(self.config.read_bytes())

    def test_add_copies_a_preset_and_keeps_every_other_byte(self):
        before = self.config.read_bytes()
        result = setups.preset_add("mine", "fast", **self.paths)
        self.assertEqual((result["ok"], result["preset"], result["presets"]),
                         (True, "mine", ["normal", "fast", "cheap", "mine"]))
        self.assertEqual(result["message"], "Created preset mine from fast.")
        document = self.doc()
        self.assertEqual(document["presets"]["mine"], document["presets"]["fast"])
        self.assertIsNot(document["presets"]["mine"], document["presets"]["fast"])
        self.assertEqual(document["preset"], "normal")
        text = self.config.read_bytes()
        self.assertTrue(text.startswith(before[:before.index(b"\n },\n")]), "the head is as it was")
        self.assertIn(b'"mine":{ "orchestrator":{"model":"a/two","variant":"high"} }', text)
        self.assertEqual(setups.restore_preset(result["record"], **self.paths)["changed"], True)
        self.assertEqual(self.config.read_bytes(), before)

    def test_add_works_on_the_last_preset_and_a_pretty_file(self):
        pretty = {"preset": "a", "presets": {"a": {"x": {"model": "p/m", "skills": []}},
                                             "b": {"x": {"model": "p/n", "variant": "low"}}}}
        self.config.write_text(json.dumps(pretty, indent=2) + "\n", encoding="utf-8", newline="\n")
        setups.preset_add("c", "b", **self.paths)
        text = self.config.read_text(encoding="utf-8")
        self.assertEqual(json.loads(text)["presets"]["c"], pretty["presets"]["b"])
        self.assertIn('    "c": {\n      "x": {', text)

    def test_add_refusals_write_nothing(self):
        before = self.managed()
        for name, base, message in (("normal", "fast", "exists already"), ("mine", "nope", "unknown preset"),
                                    ("Mine", "fast", "invalid preset name"), ("-x", "fast", "invalid preset name"),
                                    ("a" * 65, "fast", "invalid preset name"), ("a/b", "fast", "invalid preset name"),
                                    ("", "fast", "invalid preset name"), (5, "fast", "invalid preset name"),
                                    ("mine", 5, "name the preset"), ("mine", ["fast"], "name the preset")):
            with self.subTest(name=name, base=base):
                with self.assertRaises(setups.SetupError) as caught:
                    setups.preset_add(name, base, **self.paths)
                self.assertIn(message, str(caught.exception))
        self.assertEqual(self.managed(), before)
        self.assertFalse(self.backups.exists())

    def roster(self):
        """A preset file whose active preset has three agents (one with a list of models) and a pretty layout."""
        document = {"preset": "normal", "presets": {
            "normal": {"orchestrator": {"model": "a/one", "skills": ["x"], "prompt": "Lead."},
                       "fixer": {"model": "a/two", "variant": "high", "mcps": ["web"]},
                       "pool": {"model": ["a/one", "a/two"]}},
            "fast": {"orchestrator": {"model": "a/two", "variant": "low"}}}, "disabled_agents": ["z"]}
        self.config.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8", newline="\n")
        return document

    def test_add_from_scratch_starts_from_the_active_agents_with_the_models_picked(self):
        document = self.roster()
        before = self.config.read_bytes()
        result = setups.preset_add("mine", None, default_model="b/base#max", models={"fixer": "c/fix"}, **self.paths)
        self.assertEqual((result["ok"], result["preset"], result["base"], result["from"], result["presets"]),
                         (True, "mine", None, "normal", ["normal", "fast", "mine"]))
        self.assertEqual(result["models"], {"fixer": "c/fix", "orchestrator": "b/base#max"})
        self.assertEqual(result["message"], "Created preset mine from scratch (the agents of normal); 2 model(s) set.")
        mine = self.doc()["presets"]["mine"]
        self.assertEqual(mine["orchestrator"], {"model": "b/base", "skills": ["x"], "prompt": "Lead.", "variant": "max"})
        self.assertEqual(mine["fixer"], {"model": "c/fix", "mcps": ["web"]})
        self.assertEqual(mine["pool"], {"model": ["a/one", "a/two"]}, "a list of models is left as it is")
        self.assertEqual(list(mine), ["orchestrator", "fixer", "pool"])
        self.assertEqual({key: value for key, value in self.doc().items() if key != "presets"},
                         {key: value for key, value in document.items() if key != "presets"})
        self.assertEqual(self.doc()["presets"]["normal"], document["presets"]["normal"])
        self.assertEqual(self.doc()["preset"], "normal", "the new preset is not made the active one")
        self.assertTrue(list(self.backups.iterdir()), "no dated backup")
        self.assertEqual(setups.restore_preset(result["record"], **self.paths)["changed"], True)
        self.assertEqual(self.config.read_bytes(), before, "the undo is not byte for byte")

    def test_add_from_scratch_with_nothing_picked_is_a_copy_of_the_active_preset(self):
        for base in (None, ""):
            with self.subTest(base=base):
                self.config.write_bytes(PRESET)
                result = setups.preset_add("mine", base, **self.paths)
                self.assertEqual((result["from"], result["models"]), ("normal", {}))
                self.assertEqual(result["message"], "Created preset mine from scratch (the agents of normal).")
                self.assertEqual(self.doc()["presets"]["mine"], self.doc()["presets"]["normal"])

    def test_add_a_copy_with_models_changed(self):
        self.roster()
        result = setups.preset_add("quick", "fast", models={"orchestrator": "a/two#low"}, **self.paths)
        self.assertEqual(result["models"], {}, "the same model is no change")
        self.assertEqual(self.doc()["presets"]["quick"], {"orchestrator": {"model": "a/two", "variant": "low"}})
        result = setups.preset_add("quick-2", "fast", default_model="d/four", **self.paths)
        self.assertEqual((result["base"], result["models"]), ("fast", {"orchestrator": "d/four"}))
        self.assertEqual(self.doc()["presets"]["quick-2"], {"orchestrator": {"model": "d/four"}})
        self.assertEqual(self.doc()["presets"]["fast"], {"orchestrator": {"model": "a/two", "variant": "low"}})

    def test_add_with_models_refusals_write_nothing(self):
        self.roster()
        before = self.managed()
        for base, default_model, models, message in (
                (None, "nomodel", None, "provider/model"), (None, "a/b c", None, "spaces"), (None, "a/b#", None, "variant"),
                (None, None, {"ghost": "a/b"}, "no entry"), (None, None, {"pool": "a/b"}, "several models"),
                (None, None, {"fixer": "bad"}, "provider/model"), (None, None, {"fixer": None}, "provider/model"),
                (None, None, ["fixer"], "give the models"), (None, None, {"": "a/b"}, "name each agent"),
                ("fast", None, {"fixer": "a/b"}, "no entry"), ("nope", "a/b", None, "unknown preset")):
            with self.subTest(base=base, default_model=default_model, models=models):
                with self.assertRaises(setups.SetupError) as caught:
                    setups.preset_add("mine", base, default_model=default_model, models=models, **self.paths)
                self.assertIn(message, str(caught.exception))
        self.assertEqual(self.managed(), before)
        self.assertFalse(self.backups.exists())

    def test_remove_drops_one_preset_and_is_undoable(self):
        before = self.config.read_bytes()
        for name in ("fast", "cheap"):
            result = setups.preset_remove(name, **self.paths)
        self.assertEqual((result["ok"], result["preset"], result["presets"]), (True, "normal", ["normal"]))
        self.assertEqual(result["message"], "Removed preset cheap.")
        self.assertEqual(self.doc()["presets"], {"normal": {"orchestrator": {"model": "a/one", "skills": ["x"]}}})
        self.assertEqual(self.doc()["disabled_agents"], ["z"])
        setups.restore_preset(result["record"], **self.paths)
        self.assertEqual(self.doc()["presets"].keys(), {"normal", "cheap"})
        again = setups.preset_remove("cheap", **self.paths)
        setups.restore_preset(again["record"], **self.paths)
        self.assertEqual([item for item in self.doc()["presets"]], ["normal", "cheap"])
        self.assertNotEqual(self.config.read_bytes(), before)

    def test_remove_keeps_the_first_preset_valid_json_whichever_member_goes(self):
        for name in ("normal", "fast", "cheap"):
            self.config.write_bytes(PRESET.replace(b'"preset"  :   "normal"', b'"preset"  :   "' + (b"cheap" if name == "normal" else b"normal") + b'"'))
            setups.preset_remove(name, **self.paths)
            self.assertNotIn(name, self.doc()["presets"])
            self.assertEqual(len(self.doc()["presets"]), 2)

    def test_remove_refusals(self):
        before = self.managed()
        with self.assertRaisesRegex(setups.SetupError, "default preset"):
            setups.preset_remove("normal", **self.paths)
        with self.assertRaisesRegex(setups.SetupError, "unknown preset"):
            setups.preset_remove("nope", **self.paths)
        with self.assertRaises(setups.SetupError):
            setups.preset_remove("", **self.paths)
        self.config.write_bytes(b'{"preset": "only", "presets": {"only": {"x": {"model": "p/m"}}}}')
        with self.assertRaises(setups.SetupError):  # the active one is also the last one
            setups.preset_remove("only", **self.paths)
        self.config.write_bytes(PRESET)
        self.assertEqual(self.managed(), before)

    def test_set_model_changes_the_active_preset_in_place(self):
        before = self.config.read_bytes()
        result = setups.set_model("orchestrator", "b/other#low", **self.paths)
        self.assertEqual((result["ok"], result["agent"], result["preset"], result["model"], result["changed"]),
                         (True, "orchestrator", "normal", "b/other#low", True))
        self.assertIn("orchestrator set to b/other#low in normal. ", result["message"])
        self.assertIn(setups.PRESET_MESSAGE, result["message"])
        entry = self.doc()["presets"]["normal"]["orchestrator"]
        self.assertEqual(entry, {"model": "b/other", "skills": ["x"], "variant": "low"})
        self.assertEqual(self.doc()["presets"]["fast"], json.loads(before)["presets"]["fast"])
        setups.restore_preset(result["record"], **self.paths)
        self.assertEqual(self.config.read_bytes(), before)

    def test_set_model_updates_or_removes_a_variant(self):
        setups.set_model("orchestrator", "a/two#high", preset="fast", **self.paths)  # no change
        self.assertEqual(self.doc()["presets"]["fast"]["orchestrator"], {"model": "a/two", "variant": "high"})
        setups.set_model("orchestrator", "a/two#max", preset="fast", **self.paths)
        self.assertEqual(self.doc()["presets"]["fast"]["orchestrator"], {"model": "a/two", "variant": "max"})
        setups.set_model("orchestrator", "c/three", preset="fast", **self.paths)
        self.assertEqual(self.doc()["presets"]["fast"]["orchestrator"], {"model": "c/three"})
        setups.set_model("orchestrator", "c/three", preset="fast", **self.paths)  # still variantless: unchanged
        self.assertEqual(self.doc()["presets"]["cheap"]["orchestrator"], {"model": "a/three"})

    def test_set_model_unchanged_writes_nothing(self):
        before = self.managed()
        result = setups.set_model("orchestrator", "a/one", **self.paths)
        self.assertEqual(result, {"ok": True, "agent": "orchestrator", "preset": "normal", "model": "a/one",
                                  "changed": False, "message": "No change needed."})
        self.assertEqual(setups.set_model("orchestrator", "a/two#high", preset="fast", **self.paths)["changed"], False)
        self.assertEqual(self.managed(), before)
        self.assertFalse(self.backups.exists())

    def test_set_model_refusals_write_nothing(self):
        before = self.managed()
        for agent, model, preset, message in (
                ("nobody", "a/b", None, "has no entry"), ("orchestrator", "a/b", "nope", "unknown preset"),
                ("orchestrator", "ab", None, "provider/model"), ("orchestrator", "/b", None, "provider/model"),
                ("orchestrator", "a/", None, "provider/model"), ("orchestrator", "a/b#", None, "variant"),
                ("orchestrator", "a/b#x#y", None, "variant"), ("orchestrator", "a/b c", None, "spaces"),
                ("orchestrator", "a/b\n", None, "spaces"), ("orchestrator", "a/b\x00", None, "spaces"),
                ("orchestrator", "", None, "provider/model"), ("orchestrator", None, None, "provider/model"),
                ("", "a/b", None, "name the agent"), (None, "a/b", None, "name the agent")):
            with self.subTest(agent=agent, model=model, preset=preset):
                with self.assertRaises(setups.SetupError) as caught:
                    setups.set_model(agent, model, preset=preset, **self.paths)
                self.assertIn(message, str(caught.exception))
        self.assertEqual(self.managed(), before)

    def test_set_model_refuses_a_model_list(self):
        document = self.doc()
        document["presets"]["normal"]["orchestrator"]["model"] = ["a/one", "a/two"]
        self.config.write_text(json.dumps(document), encoding="utf-8", newline="\n")
        with self.assertRaisesRegex(setups.SetupError, "several models"):
            setups.set_model("orchestrator", "a/b", **self.paths)

    def test_annotate_lists_models_active_preset_first(self):
        shown = setups.annotate({}, **self.calls())["setup"]
        self.assertEqual(shown["models"], ["a/one", "a/two#high", "a/three"])
        self.assertEqual(shown["agent_models"], {"orchestrator": "a/one"})
        setups.switch_preset("fast", **self.calls())
        shown = setups.annotate({}, **self.calls())["setup"]
        self.assertEqual(shown["models"], ["a/two#high", "a/one", "a/three"])
        self.assertEqual(shown["agent_models"], {"orchestrator": "a/two#high"})

    def test_the_commands(self):
        def run(*argv):
            out = io.StringIO()
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                code = setups.main([*argv, "--config", str(self.config), "--backups", str(self.backups), "--json"])
            return code, json.loads(out.getvalue())
        code, answer = run("preset", "add", "mine", "--from", "fast")
        self.assertEqual((code, answer["preset"]), (0, "mine"))
        code, answer = run("model", "set", "orchestrator", "x/y#hi", "--preset", "mine")
        self.assertEqual((code, answer["model"], answer["preset"]), (0, "x/y#hi", "mine"))
        code, answer = run("preset", "remove", "mine")
        self.assertEqual((code, answer["presets"]), (0, ["normal", "fast", "cheap"]))
        code, answer = run("preset", "remove", "normal")
        self.assertEqual(code, 1)
        self.assertIn("default preset", answer["error"])
        code, answer = run("model", "set", "orchestrator", "bad model")
        self.assertEqual(code, 1)

    def test_the_add_command_from_scratch_with_models(self):
        self.roster()
        before = self.config.read_bytes()

        def run(*argv):
            out = io.StringIO()
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                code = setups.main([*argv, "--config", str(self.config), "--backups", str(self.backups), "--json"])
            return code, json.loads(out.getvalue())
        code, answer = run("preset", "add", "mine", "--default-model", "b/base", "--model", "fixer=c/fix#hi")
        self.assertEqual((code, answer["base"], answer["from"]), (0, None, "normal"))
        mine = self.doc()["presets"]["mine"]
        self.assertEqual((mine["orchestrator"]["model"], mine["fixer"]), ("b/base", {"model": "c/fix", "mcps": ["web"], "variant": "hi"}))
        code, answer = run("preset", "restore", answer["record"])
        self.assertEqual((code, self.config.read_bytes()), (0, before))
        code, answer = run("preset", "add", "copy", "--from", "fast", "--model", "orchestrator=x/y")
        self.assertEqual((code, self.doc()["presets"]["copy"]), (0, {"orchestrator": {"model": "x/y"}}))
        for bad in (["--model", "fixer"], ["--model", "=a/b"], ["--model", "fixer=a/b", "--model", "fixer=a/c"],
                    ["--model", "ghost=a/b"], ["--default-model", "bad"]):
            with self.subTest(bad=bad):
                code, answer = run("preset", "add", "other", *bad)
                self.assertEqual(code, 1)
                self.assertIn("error", answer)
        self.assertNotIn("other", self.doc()["presets"])


class PresetEditRoutes(Served):
    def test_ops(self):
        added = self.ok({"op": "preset-add", "name": "mine", "base": "fast"})
        self.assertEqual((added["preset"], added["presets"]), ("mine", ["normal", "fast", "cheap", "mine"]))
        changed = self.ok({"op": "model-set", "agent": "orchestrator", "model": "x/y#z", "preset": "mine"})
        self.assertEqual((changed["changed"], changed["model"]), (True, "x/y#z"))
        _, document, _ = self.call({}, method="GET", path="/api/snapshot")
        self.assertEqual(document["setup"]["agent_models"], {"orchestrator": "a/one"})
        self.assertIn("x/y#z", document["setup"]["models"])
        self.assertEqual(self.ok({"op": "preset-restore", "record": changed["record"]})["changed"], True)
        self.assertEqual(self.ok({"op": "model-set", "agent": "orchestrator", "model": "x/y"})["changed"], True)
        removed = self.ok({"op": "preset-remove", "name": "mine"})
        self.assertEqual(removed["presets"], ["normal", "fast", "cheap"])
        self.ok({"op": "preset-restore", "record": removed["record"]})
        self.assertIn("mine", self.doc()["presets"])

    def doc(self):
        return json.loads(self.config.read_bytes())

    def test_add_from_scratch_with_models_and_undo(self):
        before = self.config.read_bytes()
        added = self.ok({"op": "preset-add", "name": "mine", "default_model": "b/base#max",
                         "models": {"orchestrator": "c/own"}})
        self.assertEqual((added["preset"], added["base"], added["from"], added["models"]),
                         ("mine", None, "normal", {"orchestrator": "c/own"}))
        self.assertEqual(self.doc()["presets"]["mine"], {"orchestrator": {"model": "c/own", "skills": ["x"]}})
        self.assertEqual(self.ok({"op": "preset-restore", "record": added["record"]})["changed"], True)
        self.assertEqual(self.config.read_bytes(), before)
        copied = self.ok({"op": "preset-add", "name": "mine", "base": "", "default_model": "d/four"})
        self.assertEqual((copied["from"], self.doc()["presets"]["mine"]), ("normal", {"orchestrator": {"model": "d/four", "skills": ["x"]}}))
        quick = self.ok({"op": "preset-add", "name": "quick", "base": "fast", "models": {"orchestrator": "e/five"}})
        self.assertEqual((quick["base"], self.doc()["presets"]["quick"]), ("fast", {"orchestrator": {"model": "e/five"}}))

    def test_refusals_write_nothing(self):
        for body, message in (({"op": "preset-add", "name": "normal", "base": "fast"}, "exists already"),
                              ({"op": "preset-add", "name": "Bad", "base": "fast"}, "invalid preset name"),
                              ({"op": "preset-remove", "name": "normal"}, "default preset"),
                              ({"op": "preset-remove", "name": "nope"}, "unknown preset"),
                              ({"op": "model-set", "agent": "orchestrator", "model": "nomodel"}, "provider/model"),
                              ({"op": "model-set", "agent": "ghost", "model": "a/b"}, "has no entry"),
                              ({"op": "preset-add", "name": "x", "base": 5}, "expected"),
                              ({"op": "preset-add", "name": "x", "models": "fixer=a/b"}, "expected"),
                              ({"op": "preset-add", "name": "x", "default_model": ["a/b"]}, "expected"),
                              ({"op": "preset-add", "name": "x", "models": {"ghost": "a/b"}}, "no entry"),
                              ({"op": "preset-add", "name": "x", "models": {"orchestrator": "bad"}}, "provider/model"),
                              ({"op": "preset-add", "name": "x", "default_model": "a/b c"}, "spaces"),
                              ({"op": "preset-add", "name": "x", "base": "fast", "extra": "y"}, "expected"),
                              ({"op": "model-set", "agent": "orchestrator", "model": 5}, "expected"),
                              ({"op": "preset-remove", "name": ["a"]}, "expected")):
            with self.subTest(body=body):
                self.refused(body, message)

    def test_the_demo_cannot_edit(self):
        demo_server = self.serve(demo=True)
        for body in ({"op": "preset-add", "name": "x", "base": "fast"}, {"op": "preset-add", "name": "x", "models": {"orchestrator": "a/b"}},
                     {"op": "preset-remove", "name": "fast"},
                     {"op": "model-set", "agent": "orchestrator", "model": "a/b"}):
            code, _, _ = self.call(body, port=demo_server.server_port)
            self.assertEqual(code, 403)


COUNCIL = {"preset": "normal",
           "presets": {"normal": {"orchestrator": {"model": "a/one"}}},
           "council": {"default_preset": "ideas",
                       "presets": {"ideas": {"fable": {"model": "anthropic/claude-fable-5-2", "variant": "high",
                                                       "prompt": "Pragmatic."},
                                             "astra": {"model": "openai/gpt-6.2-astra", "variant": "high",
                                                       "prompt": "Rigorous."}},
                                   "fast": {"sonnet": {"model": "anthropic/claude-sonnet-5-5", "prompt": "Quick."}}}}}


class SeatSlug(unittest.TestCase):
    def test_known_families_come_first(self):
        for spec, slug in (("anthropic/claude-sonnet-5-5#high", "sonnet"), ("anthropic/claude-opus-5-5", "opus"),
                           ("anthropic/claude-haiku-5-5", "haiku"), ("openai/gpt-6.2-astra-fast", "astra"),
                           ("openai/gpt-6.1-sol-ultrafast", "sol"), ("google/gemini-4-carbon", "carbon"),
                           ("google/gemini-4-neon#max", "neon"), ("google/gemini-4-hydrogen", "hydrogen"),
                           ("google/gemini-2.5-pro", "gemini"), ("anthropic/claude-3", "claude"),
                           ("openai/gpt-5.1", "gpt"), ("x/llama3-70b", "llama"), ("x/Qwen3.5-72B", "qwen"),
                           ("x/deepseek-r1", "deepseek"), ("x/mistral-large", "mistral"),
                           ("openai/gpt-6-luna#max", "luna"), ("openai/gpt-6-terra", "terra"),
                           ("google/gemini-3.5-flash-lite#high", "flash")):
            with self.subTest(spec=spec):
                self.assertEqual(setups.seat_slug(spec, []), slug)

    def test_other_models_get_their_cleanest_word(self):
        self.assertEqual(setups.seat_slug("x/grok-4", []), "grok")
        self.assertEqual(setups.seat_slug("x/Kimi-K2-Instruct#high", []), "kimi")
        self.assertEqual(setups.seat_slug("x/11", []), "seat")
        for spec in ("x/grok-4", "x/" + "z" * 80, "x/a", "x/---", "x/Ünï-code"):
            self.assertRegex(setups.seat_slug(spec, []), r"^[a-z0-9][a-z0-9-]{0,31}$")

    def test_numbers_make_a_name_free(self):
        spec = "anthropic/claude-sonnet-5-5"
        self.assertEqual(setups.seat_slug(spec, ["sonnet"]), "sonnet-2")
        self.assertEqual(setups.seat_slug(spec, ["sonnet", "sonnet-2"]), "sonnet-3")
        self.assertEqual(setups.seat_slug(spec, ["opus"]), "sonnet")
        self.assertRegex(setups.seat_slug("x/" + "q" * 60, ["q" * 28]), r"^[a-z0-9][a-z0-9-]{0,31}$")

    def test_a_current_name_of_that_family_stays(self):
        spec = "anthropic/claude-sonnet-5-5"
        self.assertEqual(setups.seat_slug(spec, ["opus"], "sonnet-2"), "sonnet-2")
        self.assertEqual(setups.seat_slug(spec, ["sonnet"], "sonnet"), "sonnet")
        self.assertEqual(setups.seat_slug(spec, ["astra", "sonnet-2"], "sonnet"), "sonnet")
        self.assertEqual(setups.seat_slug(spec, ["sonnet"], "opus"), "sonnet-2")
        self.assertEqual(setups.seat_slug(spec, [], "sonnet-x"), "sonnet")
        self.assertEqual(setups.seat_slug(spec, [], "fable"), "sonnet")


class CouncilSeats(Scratch):
    def setUp(self):
        super().setUp()
        self.config.write_text(json.dumps(COUNCIL, indent=2) + "\n", encoding="utf-8", newline="\n")

    def doc(self):
        return json.loads(self.config.read_bytes())

    def seats(self, preset="ideas"):
        return self.doc()["council"]["presets"][preset]

    def test_set_model_renames_the_seat_in_place_and_keeps_its_prompt(self):
        before = self.config.read_bytes()
        result = setups.set_model("councillor-fable", "google/gemini-4-neon#max", **self.paths)
        self.assertEqual((result["ok"], result["agent"], result["new_agent"], result["renamed"], result["changed"],
                          result["preset"], result["model"]),
                         (True, "councillor-fable", "councillor-neon", True, True, "ideas", "google/gemini-4-neon#max"))
        self.assertEqual(list(self.seats()), ["neon", "astra"])
        self.assertEqual(self.seats()["neon"], {"model": "google/gemini-4-neon", "variant": "max",
                                                "prompt": "Pragmatic."})
        self.assertEqual(self.doc()["presets"], COUNCIL["presets"])
        self.assertEqual(self.seats("fast"), COUNCIL["council"]["presets"]["fast"])
        self.assertIn("councillor-neon", result["message"])
        setups.restore_preset(result["record"], **self.paths)
        self.assertEqual(self.config.read_bytes(), before)

    def test_set_model_keeps_the_name_for_the_same_family_and_clears_a_variant(self):
        result = setups.set_model("councillor-astra", "openai/gpt-6.3-astra", **self.paths)
        self.assertEqual((result["new_agent"], result["renamed"], result["changed"]),
                         ("councillor-astra", False, True))
        self.assertEqual(self.seats()["astra"], {"model": "openai/gpt-6.3-astra", "prompt": "Rigorous."})
        again = setups.set_model("councillor-astra", "openai/gpt-6.3-astra", **self.paths)
        self.assertEqual((again["changed"], again["renamed"], again["new_agent"], "record" in again),
                         (False, False, "councillor-astra", False))

    def test_set_model_avoids_a_name_in_use(self):
        result = setups.set_model("councillor-fable", "openai/gpt-6.2-astra-fast", **self.paths)
        self.assertEqual(result["new_agent"], "councillor-astra-2")
        self.assertEqual(list(self.seats()), ["astra-2", "astra"])
        again = setups.set_model("councillor-astra-2", "openai/gpt-6.4-astra", **self.paths)
        self.assertEqual((again["new_agent"], again["renamed"]), ("councillor-astra-2", False))

    def test_set_model_takes_the_council_preset_asked_for(self):
        result = setups.set_model("councillor-sonnet", "anthropic/claude-opus-5-5#high", preset="fast", **self.paths)
        self.assertEqual((result["preset"], result["new_agent"]), ("fast", "councillor-opus"))
        self.assertEqual(self.seats("fast"), {"opus": {"model": "anthropic/claude-opus-5-5", "prompt": "Quick.",
                                                         "variant": "high"}})
        self.assertEqual(list(self.seats()), ["fable", "astra"])
        with self.assertRaisesRegex(setups.SetupError, "has no entry"):
            setups.set_model("councillor-sonnet", "a/b", **self.paths)  # not a seat of the default council preset

    def test_set_model_refuses_an_unknown_seat_and_a_model_list_and_writes_nothing(self):
        before = self.config.read_bytes()
        with self.assertRaisesRegex(setups.SetupError, "has no entry"):
            setups.set_model("councillor-ghost", "a/b", **self.paths)
        document = self.doc()
        document["council"]["presets"]["ideas"]["fable"]["model"] = ["a/one", "a/two"]
        self.config.write_text(json.dumps(document), encoding="utf-8")
        with self.assertRaisesRegex(setups.SetupError, "several models"):
            setups.set_model("councillor-fable", "a/b", **self.paths)
        self.config.write_bytes(before)
        self.assertFalse(self.backups.exists())

    def test_set_model_keeps_a_one_line_file_valid(self):
        self.config.write_text(json.dumps(COUNCIL), encoding="utf-8")
        setups.set_model("councillor-fable", "google/gemini-4-neon", **self.paths)
        self.assertEqual(list(self.seats()), ["neon", "astra"])
        self.assertNotIn("\n", self.config.read_text(encoding="utf-8").strip())

    def test_add_names_the_seat_after_the_model(self):
        before = self.config.read_bytes()
        result = setups.council_seat_add("anthropic/claude-opus-5-5#high", **self.paths)
        self.assertEqual((result["ok"], result["seat"], result["key"], result["preset"], result["model"]),
                         (True, "councillor-opus", "opus", "ideas", "anthropic/claude-opus-5-5#high"))
        self.assertEqual(result["seats"], ["councillor-fable", "councillor-astra", "councillor-opus"])
        self.assertEqual(result["message"], "Added councillor-opus (anthropic/claude-opus-5-5#high). "
                         + setups.PRESET_MESSAGE)
        seat = self.seats()["opus"]
        self.assertEqual((seat["model"], seat["variant"]), ("anthropic/claude-opus-5-5", "high"))
        self.assertIn("independent critical angle", seat["prompt"])
        self.assertEqual(list(self.seats()), ["fable", "astra", "opus"])
        self.assertIn('        "opus": {\n          "model"', self.config.read_text(encoding="utf-8"))
        second = setups.council_seat_add("anthropic/claude-opus-5-5", prompt="  Think about cost.  ", **self.paths)
        self.assertEqual(second["key"], "opus-2")
        self.assertEqual(self.seats()["opus-2"], {"model": "anthropic/claude-opus-5-5", "prompt": "Think about cost."})
        setups.restore_preset(second["record"], **self.paths)
        setups.restore_preset(result["record"], **self.paths)
        self.assertEqual(self.config.read_bytes(), before)

    def test_add_takes_a_named_council_preset(self):
        result = setups.council_seat_add("openai/gpt-6.2-sol", preset="fast", **self.paths)
        self.assertEqual((result["preset"], result["seats"]), ("fast", ["councillor-sonnet", "councillor-sol"]))
        self.assertEqual(list(self.seats()), ["fable", "astra"])

    def test_add_refusals_write_nothing(self):
        before = self.config.read_bytes()
        for model, kwargs, message in (("nomodel", {}, "provider/model"), ("a/b#", {}, "variant"),
                                       ("bad model/x", {}, "spaces"), (None, {}, "provider/model"),
                                       ("a/b", {"preset": "nope"}, "unknown council preset"),
                                       ("a/b", {"preset": "normal"}, "unknown council preset"),
                                       ("a/b", {"prompt": 5}, "angle"), ("a/b", {"prompt": "x" * 2001}, "angle"),
                                       ("a/b", {"prompt": "a\x00b"}, "angle")):
            with self.subTest(model=model, kwargs=kwargs):
                with self.assertRaises(setups.SetupError) as caught:
                    setups.council_seat_add(model, **kwargs, **self.paths)
                self.assertIn(message, str(caught.exception))
        self.config.write_text(json.dumps({**COUNCIL, "council": {}}), encoding="utf-8")
        with self.assertRaisesRegex(setups.SetupError, "no council preset"):
            setups.council_seat_add("a/b", **self.paths)
        self.config.write_bytes(before)
        self.assertFalse(self.backups.exists())

    def test_remove_drops_a_seat_by_either_name_and_is_undoable(self):
        before = self.config.read_bytes()
        result = setups.council_seat_remove("councillor-fable", **self.paths)
        self.assertEqual((result["ok"], result["removed"], result["preset"], result["seats"]),
                         (True, "councillor-fable", "ideas", ["councillor-astra"]))
        self.assertEqual(result["message"], "Removed councillor-fable. " + setups.PRESET_MESSAGE)
        self.assertEqual(self.doc()["council"]["presets"]["fast"], COUNCIL["council"]["presets"]["fast"])
        setups.restore_preset(result["record"], **self.paths)
        self.assertEqual(self.config.read_bytes(), before)
        result = setups.council_seat_remove("astra", **self.paths)
        self.assertEqual(result["removed"], "councillor-astra")
        self.assertEqual(list(self.seats()), ["fable"])

    def test_remove_refusals_write_nothing(self):
        before = self.config.read_bytes()
        for seat, kwargs, message in (("councillor-ghost", {}, "unknown seat"), ("ghost", {}, "unknown seat"),
                                      ("", {}, "name the seat"), (None, {}, "name the seat"),
                                      ("councillor-sonnet", {}, "unknown seat"),
                                      ("councillor-sonnet", {"preset": "fast"}, "last seat"),
                                      ("councillor-fable", {"preset": "nope"}, "unknown council preset")):
            with self.subTest(seat=seat, kwargs=kwargs):
                with self.assertRaises(setups.SetupError) as caught:
                    setups.council_seat_remove(seat, **kwargs, **self.paths)
                self.assertIn(message, str(caught.exception))
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse(self.backups.exists())

    def test_annotate_lists_the_seats_and_their_models(self):
        shown = setups.annotate({}, **self.calls())["setup"]
        self.assertEqual(shown["council"], {"preset": "ideas", "seats": [
            {"name": "councillor-fable", "key": "fable", "model": "anthropic/claude-fable-5-2#high"},
            {"name": "councillor-astra", "key": "astra", "model": "openai/gpt-6.2-astra#high"}]})
        self.assertEqual(shown["models"], ["a/one", "anthropic/claude-fable-5-2#high", "openai/gpt-6.2-astra#high"])
        self.assertEqual(shown["agent_models"], {"orchestrator": "a/one"})
        self.assertNotIn("prompt", json.dumps(shown))
        setups.council_seat_add("a/one", **self.paths)
        again = setups.annotate({}, **self.calls())["setup"]
        self.assertEqual(again["models"].count("a/one"), 1)
        self.assertEqual(again["council"]["seats"][-1]["name"], "councillor-one")

    def test_annotate_follows_the_active_preset_when_the_council_has_no_default(self):
        document = self.doc()
        del document["council"]["default_preset"]
        document["preset"] = "fast"
        document["presets"]["fast"] = document["presets"]["normal"]
        self.config.write_text(json.dumps(document), encoding="utf-8")
        shown = setups.annotate({}, **self.calls())["setup"]
        self.assertEqual((shown["council"]["preset"], [s["key"] for s in shown["council"]["seats"]]),
                         ("fast", ["sonnet"]))

    def test_the_commands(self):
        def run(*argv):
            out = io.StringIO()
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                code = setups.main([*argv, "--config", str(self.config), "--backups", str(self.backups), "--json"])
            return code, json.loads(out.getvalue())
        code, answer = run("council", "add", "anthropic/claude-opus-5-5", "--prompt", "Cost.", "--preset", "fast")
        self.assertEqual((code, answer["seat"], answer["preset"]), (0, "councillor-opus", "fast"))
        self.assertEqual(self.seats("fast")["opus"]["prompt"], "Cost.")
        code, answer = run("council", "remove", "councillor-opus", "--preset", "fast")
        self.assertEqual((code, answer["removed"], answer["seats"]), (0, "councillor-opus", ["councillor-sonnet"]))
        code, answer = run("council", "remove", "sonnet", "--preset", "fast")
        self.assertEqual(code, 1)
        self.assertIn("last seat", answer["error"])
        code, answer = run("model", "set", "councillor-astra", "x/y#hi")
        self.assertEqual((code, answer["new_agent"], answer["renamed"]), (0, "councillor-y", True))
        code, _ = run("council", "add", "bad model")
        self.assertEqual(code, 1)


class CouncilSeatRoutes(Served):
    def setUp(self):
        super().setUp()
        self.config.write_text(json.dumps(COUNCIL, indent=2) + "\n", encoding="utf-8", newline="\n")

    def seats(self):
        return list(json.loads(self.config.read_bytes())["council"]["presets"]["ideas"])

    def test_ops(self):
        added = self.ok({"op": "seat-add", "model": "anthropic/claude-opus-5-5#high", "prompt": "Cost."})
        self.assertEqual((added["seat"], added["preset"]), ("councillor-opus", "ideas"))
        self.assertEqual(self.seats(), ["fable", "astra", "opus"])
        _, document, _ = self.call({}, method="GET", path="/api/snapshot")
        self.assertEqual([s["name"] for s in document["setup"]["council"]["seats"]],
                         ["councillor-fable", "councillor-astra", "councillor-opus"])
        self.assertIn("anthropic/claude-opus-5-5#high", document["setup"]["models"])
        renamed = self.ok({"op": "model-set", "agent": "councillor-opus", "model": "google/gemini-4-neon"})
        self.assertEqual((renamed["new_agent"], renamed["renamed"]), ("councillor-neon", True))
        self.assertEqual(self.seats(), ["fable", "astra", "neon"])
        self.ok({"op": "preset-restore", "record": renamed["record"]})
        self.assertEqual(self.seats(), ["fable", "astra", "opus"])
        removed = self.ok({"op": "seat-remove", "agent": "councillor-opus"})
        self.assertEqual((removed["removed"], removed["seats"]), ("councillor-opus", ["councillor-fable",
                                                                                       "councillor-astra"]))
        self.ok({"op": "preset-restore", "record": removed["record"]})
        self.assertEqual(self.seats(), ["fable", "astra", "opus"])
        self.ok({"op": "seat-remove", "agent": "opus", "preset": "ideas"})
        self.assertEqual(self.seats(), ["fable", "astra"])

    def test_refusals_write_nothing(self):
        before = self.config.read_bytes()
        for body, message in (({"op": "seat-add", "model": "nomodel"}, "provider/model"),
                              ({"op": "seat-add", "model": "a/b", "preset": "nope"}, "unknown council preset"),
                              ({"op": "seat-remove", "agent": "councillor-ghost"}, "unknown seat"),
                              ({"op": "seat-remove", "agent": "councillor-sonnet", "preset": "fast"}, "last seat"),
                              ({"op": "seat-add"}, "expected"), ({"op": "seat-remove"}, "expected"),
                              ({"op": "seat-add", "model": 5}, "expected"),
                              ({"op": "seat-add", "model": "a/b", "extra": "x"}, "expected"),
                              ({"op": "seat-remove", "agent": ["a"]}, "expected")):
            with self.subTest(body=body):
                self.refused(body, message)
        self.assertEqual(self.config.read_bytes(), before)

    def test_the_demo_cannot_edit_seats(self):
        demo_server = self.serve(demo=True)
        for body in ({"op": "seat-add", "model": "a/b"}, {"op": "seat-remove", "agent": "councillor-fable"}):
            code, _, _ = self.call(body, port=demo_server.server_port)
            self.assertEqual(code, 403)


class Annotate(Scratch):
    def test_annotate_hashes_nothing_and_lists_names(self):
        setups.save("a", **self.paths)
        with patch("agentgraph.setups._sha", side_effect=AssertionError("hashed")):
            document = setups.annotate({}, **self.calls())
        self.assertEqual(document["setup"]["saved"][0]["name"], "a")
        self.assertEqual(document["setup"]["undo"], setups._newest_record(self.backups))
        self.assertTrue(document["setup"]["undo"])


class WithoutTheModule(unittest.TestCase):
    def test_the_module_is_the_one_under_test(self):
        self.assertEqual(Path(setups.__file__).name, "setups.py")
        for name in ("show_preset", "switch_preset", "restore_preset", "save", "list_setups", "show_setup", "restore",
                     "undo", "remove", "annotate", "main", "preset_add", "preset_remove", "set_model"):
            self.assertTrue(callable(getattr(setups, name)))


if __name__ == "__main__":
    unittest.main()
