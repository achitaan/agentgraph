"""agentgraph.bench: every test runs on scratch folders, a fake `opencode-cli` (a script that records how it was called
and prints the host's JSON events) and a fake database. No real model call; the real config and database are never named."""
import contextlib
import io
import json
import math
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from agentgraph import bench, osproc
from tests.shellskip import HAS_SH, python_command, sh_or
from tests.winskip import WINDOWS, needs_symlinks

# The check that prints what its environment holds. The Windows forms read both kinds of slash (the paths there are native, with backslashes).
if not WINDOWS:
    CHECK_ENV = 'echo "${HOME#*/temp/}|${OPENCODE_CONFIG_DIR-unset}|${P4_DB##*/}|${AGENTGRAPH_HOME-unset}|${MADE_UP_KEY-unset}"'
elif HAS_SH:
    CHECK_ENV = (r"""h=$(printf %s "$HOME" | tr -c 'A-Za-z0-9_.-' /); h=${h%/home}; d=$(printf %s "$P4_DB" | tr -c 'A-Za-z0-9_.-' /); """
                 r"""echo "${h##*/}/home|${OPENCODE_CONFIG_DIR-unset}|${d##*/}|${AGENTGRAPH_HOME-unset}|${MADE_UP_KEY-unset}""" + '"')
else:
    CHECK_ENV = python_command(
        "import os; e = os.environ.get; "
        "print(os.path.basename(os.path.dirname(e('HOME'))) + '/' + os.path.basename(e('HOME')) + '|' + e('OPENCODE_CONFIG_DIR', 'unset') + '|' "
        "+ os.path.basename(e('P4_DB')) + '|' + e('AGENTGRAPH_HOME', 'unset') + '|' + e('MADE_UP_KEY', 'unset'))")

SCHEMA = (
    "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, agent TEXT, title TEXT, cost REAL, time_created INT);"
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INT NOT NULL, data TEXT NOT NULL);"
)
MODEL = "anthropic/claude-sonnet-5-5"


def message(i=0, o=0, r=0, cr=0, cw=0, cost=0.0):
    return json.dumps({"cost": cost, "tokens": {"input": i, "output": o, "reasoning": r, "cache": {"read": cr, "write": cw}}})


def make_db(path, sessions, messages):
    db = sqlite3.connect(path)
    db.executescript(SCHEMA)
    for row in sessions:
        db.execute("INSERT INTO session_v2 (id, parent_id, agent, title, cost, time_created) VALUES (?,?,?,?,?,?)", row)
    for n, (sid, kind, data) in enumerate(messages):
        db.execute("INSERT INTO session_message VALUES (?,?,?,?,?)", (f"m{n}", sid, kind, n, data))
    db.commit()
    db.close()


def fake_live(base: Path) -> Path:
    live = base / "live" / ".config" / "opencode"
    (live / "agents").mkdir(parents=True)
    (live / "oh-my-opencode-slim" / "normal").mkdir(parents=True)
    (live / "orchestration" / "bin").mkdir(parents=True)
    (live / "orchestration" / "memory").mkdir()
    (live / "orchestration" / "memory-normal").mkdir()
    (live / "orchestration" / ".opencode").mkdir()
    (live / "orchestration" / "proposals").mkdir()
    (live / "orchestration" / "memory" / "runs.jsonl").write_text("LEDGER-SECRET\n")
    (live / "orchestration" / ".opencode" / "x.json").write_text("{}")
    (live / "orchestration" / "bench").mkdir()
    (live / "orchestration" / "bench" / "old.jsonl").write_text("{}\n")
    (live / "orchestration" / "bin" / "agentgraph").write_text(f"#!/bin/sh\nexec {live}/orchestration/run.sh ~/.config/opencode\n")
    (live / "AGENTS.md").write_text(f"Read ~/.config/opencode/AGENTS.md and {live}/orchestration/COSTS.md\n")
    (live / "agents" / "side-chat.md").write_text('---\ndescription: "x"\nmodel: "openai/gpt-6-luna"\nvariant: high\n---\nbody model: keep\n')
    (live / "oh-my-opencode-slim" / "normal" / "orchestrator_append.md").write_text("append ~/.config/opencode/x\n")
    (live / "oh-my-opencode-slim.json").write_text(json.dumps({
        "preset": "normal", "presets": {"normal": {"orchestrator": {"model": "openai/gpt-6-sol", "variant": "high", "skills": ["a"]},
                                                   "oracle": {"model": "anthropic/claude-opus-5-5", "variant": "xhigh"}}},
        "council": {"presets": {"ideas": {"fable": {"model": "openai/x", "variant": "v", "prompt": "p"}}}}}))
    (live / "opencode.json").write_text(json.dumps({
        "model": "openai/gpt-6-sol", "plugins": [{"package": f"{live}/orchestration/desktop-plugin"}],
        "agent": {"explore": {"model": "openai/y", "variant": "z"}},
        "providers": {"anthropic": {"models": {"claude-x": {"settings": {}}}}}}))
    (live / "cli.json").write_text(json.dumps({"plugins": [f"{live}/orchestration/tui-plugin"]}))
    return live


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self.live = fake_live(self.base)
        self.root = self.base / "temp"
        self.root.mkdir()
        self.real_home = self.base / "home"
        (self.real_home / ".cache" / "opencode").mkdir(parents=True)
        self.addCleanup(self.tmp.cleanup)
        patch = unittest.mock.patch.object(bench, "TEMP_ROOT", self.root)  # the run folders go under the test's temp folder
        patch.start()
        self.addCleanup(patch.stop)

    def scratch(self, name="s1", **kw):
        return bench.scratch_config(self.root / name, live=self.live, temp_root=self.root, real_home=self.real_home, **kw)


class DefaultTempFolderTests(unittest.TestCase):
    def test_the_default_temp_folder_is_an_opencode_folder_of_this_systems_temp_not_a_fixed_path(self):
        self.assertEqual(bench.TEMP_ROOT, Path(tempfile.gettempdir()).resolve() / "opencode")
        with tempfile.TemporaryDirectory() as tmp, unittest.mock.patch.object(bench, "TEMP_ROOT", Path(tmp) / "opencode"):
            work = bench.new_work_dir()  # made where the work folders are made, when it is not there yet
            self.assertEqual(work.parent, (Path(tmp) / "opencode").resolve())


@unittest.skipIf(WINDOWS, "POSIX only: Windows has no owner or mode bits to check, and its temp folder is the user's own")
class TempFolderSafetyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.system_temp = Path(tmp.name).resolve()
        self.folder = self.system_temp / "opencode"

    def test_a_missing_folder_is_made_with_mode_0700_whatever_the_umask(self):
        old = os.umask(0)
        try:
            bench._ensure_temp_root(self.folder)
        finally:
            os.umask(old)
        self.assertEqual(stat.S_IMODE(os.lstat(self.folder).st_mode), 0o700)

    def test_a_normal_folder_of_ours_is_accepted_and_left_as_it_is(self):
        self.folder.mkdir(mode=0o755)
        self.folder.chmod(0o755)
        self.assertEqual(bench._ensure_temp_root(self.folder), self.folder)
        self.assertEqual(stat.S_IMODE(os.lstat(self.folder).st_mode), 0o755)

    def test_a_link_in_its_place_is_refused(self):
        elsewhere = self.system_temp / "elsewhere"
        elsewhere.mkdir(mode=0o700)
        os.symlink(elsewhere, self.folder)
        with self.assertRaises(bench.BenchError) as raised:
            bench._ensure_temp_root(self.folder)
        self.assertIn(str(self.folder), str(raised.exception))

    def test_a_folder_that_group_or_others_can_write_to_is_refused_not_fixed(self):
        for mode in (0o777, 0o770, 0o707):
            with self.subTest(mode=oct(mode)):
                self.folder.mkdir(exist_ok=True)
                self.folder.chmod(mode)
                with self.assertRaises(bench.BenchError) as raised:
                    bench._ensure_temp_root(self.folder)
                self.assertIn(str(self.folder), str(raised.exception))
                self.assertEqual(stat.S_IMODE(os.lstat(self.folder).st_mode), mode)

    def test_a_folder_of_another_user_is_refused(self):
        self.folder.mkdir(mode=0o700)
        with unittest.mock.patch.object(os, "getuid", return_value=os.getuid() + 1):
            with self.assertRaises(bench.BenchError):
                bench._ensure_temp_root(self.folder)

    def test_new_work_dir_and_a_default_scratch_use_the_check(self):
        self.folder.mkdir(mode=0o700)
        self.folder.chmod(0o777)
        with unittest.mock.patch.object(bench, "TEMP_ROOT", self.folder):
            with self.assertRaises(bench.BenchError):
                bench.new_work_dir()
            self.folder.chmod(0o700)
            self.assertEqual(bench.new_work_dir().parent, self.folder)


class ScratchConfigTests(Base):
    def test_copy_rewrites_the_live_path_and_leaves_tilde_alone(self):
        info = self.scratch()
        config = Path(info["config"])
        self.assertEqual(config, self.root.resolve() / "s1" / "home" / ".config" / "opencode")
        text = (config / "AGENTS.md").read_text()
        self.assertIn("~/.config/opencode/AGENTS.md", text)             # the prompt text is unchanged: the scratch HOME resolves it
        self.assertIn(f"{config}/orchestration/COSTS.md", text)         # the absolute path points at the scratch copy
        self.assertNotIn(str(self.live), text)
        as_json = json.dumps(str(config))[1:-1]  # the path as a JSON string holds it (Windows backslashes are doubled)
        self.assertIn(as_json, (config / "opencode.json").read_text())
        self.assertIn(as_json, (config / "cli.json").read_text())
        self.assertNotIn(str(self.live), (config / "orchestration" / "bin" / "agentgraph").read_text())
        if not WINDOWS:  # Windows has no POSIX modes
            self.assertEqual(stat.S_IMODE(os.stat(self.root / "s1").st_mode), 0o700)

    def test_personal_folders_are_not_copied_and_the_ledger_is_empty(self):
        config = Path(self.scratch()["config"])
        orch = config / "orchestration"
        for name in (".opencode", "memory-normal", "proposals", "bench"):
            self.assertFalse((orch / name).exists(), name)
        self.assertEqual(list((orch / "memory").iterdir()), [])
        self.assertNotIn("LEDGER-SECRET", "".join(p.read_text() for p in config.rglob("*") if p.is_file()))

    def test_model_pinning_touches_every_model_and_drops_variants(self):
        config = Path(self.scratch()["config"])
        plugin = json.loads((config / "oh-my-opencode-slim.json").read_text())
        self.assertEqual(plugin["presets"]["normal"]["orchestrator"], {"model": MODEL, "skills": ["a"]})
        self.assertEqual(plugin["presets"]["normal"]["oracle"], {"model": MODEL})
        self.assertEqual(plugin["council"]["presets"]["ideas"]["fable"], {"model": MODEL, "prompt": "p"})
        main = json.loads((config / "opencode.json").read_text())
        self.assertEqual((main["model"], main["agent"]["explore"]), (MODEL, {"model": MODEL}))
        self.assertIn("claude-x", main["providers"]["anthropic"]["models"])   # the provider's model table is not a pin
        agent = (config / "agents" / "side-chat.md").read_text()
        self.assertIn(f'model: "{MODEL}"', agent)
        self.assertNotIn("variant", agent)
        self.assertIn("body model: keep", agent)                               # only the front matter changes

    def test_pin_none_keeps_the_models_and_a_custom_model_is_used(self):
        keep = Path(self.scratch("keep", pin_model=None)["config"])
        self.assertEqual(json.loads((keep / "opencode.json").read_text())["model"], "openai/gpt-6-sol")
        other = Path(self.scratch("other", pin_model="openai/gpt-6-luna")["config"])
        self.assertEqual(json.loads((other / "opencode.json").read_text())["model"], "openai/gpt-6-luna")
        with self.assertRaises(bench.BenchError):
            self.scratch("bad", pin_model="not a model")

    def test_a_model_with_a_variant_is_accepted_and_pinned_as_model_plus_variant(self):
        pin = MODEL + "#high"
        self.assertEqual(bench.split_model(pin), (MODEL, "high"))
        self.assertEqual(bench.split_model(MODEL), (MODEL, None))
        config = Path(self.scratch("var", pin_model=pin)["config"])
        plugin = json.loads((config / "oh-my-opencode-slim.json").read_text())
        self.assertEqual(plugin["council"]["presets"]["ideas"]["fable"], {"model": MODEL, "variant": "high", "prompt": "p"})
        main = json.loads((config / "opencode.json").read_text())
        self.assertEqual((main["model"], main["agent"]["explore"]), (MODEL, {"model": MODEL, "variant": "high"}))   # the top-level model stays provider/model
        agent = (config / "agents" / "side-chat.md").read_text()
        self.assertIn(f'model: "{MODEL}"', agent)
        self.assertIn("variant: high", agent)
        self.assertEqual(agent.count("variant"), 1)
        self.assertIn("body model: keep", agent)
        info = self.scratch("var2", pin_model=pin)
        self.assertEqual(bench.open_scratch(info["dir"], live=self.live)["pin_model"], pin)    # the run is told the whole string

    def test_the_command_passes_a_model_variant_through_as_one_argument(self):
        pin = MODEL + "#high"
        cmd = bench.build_command("/x/opencode-cli", agent="orchestrator", model=pin, title="t")
        self.assertEqual(cmd[cmd.index("--model") + 1], pin)
        for bad in ("a/b#", "a/b#c d", "a#b", "a/b#c#d", "#x", "a/b##c", "--x#y"):
            with self.subTest(model=bad):
                with self.assertRaises(bench.BenchError):
                    bench.build_command("/x/cli", agent="ok", model=bad, title="t")
                with self.assertRaises(bench.BenchError):
                    self.scratch("badvar", pin_model=bad)

    def test_hash_is_the_same_for_two_scratch_folders_and_changes_with_the_text(self):
        a, b = self.scratch("a"), self.scratch("b")
        self.assertEqual(a["prompt_hash"], b["prompt_hash"])
        self.assertEqual(len(a["prompt_hash"]), 16)
        (Path(b["config"]) / "AGENTS.md").write_text("changed\n")
        self.assertNotEqual(bench.open_scratch(b["dir"], live=self.live)["hash"], a["prompt_hash"])
        self.assertEqual(bench.open_scratch(a["dir"], live=self.live)["hash"], a["prompt_hash"])

    def test_scratch_policy_and_dispatch_plugin_are_part_of_the_fingerprint(self):
        info = self.scratch("routing")
        config = Path(info["config"])
        last = info["prompt_hash"]
        for name in ("agentgraph-orchestration.json", "plugins/agentgraph-mode/index.js"):
            file = config / name
            file.parent.mkdir(exist_ok=True, parents=True)
            file.write_text("{}")
            current = bench.open_scratch(info["dir"], live=self.live)["hash"]
            self.assertNotEqual(current, last, name)
            last = current

    def test_links_to_the_real_database_and_cache_folders(self):
        data = self.real_home / ".local" / "share" / "opencode"
        data.mkdir(parents=True)
        from unittest import mock
        with mock.patch.object(bench.sources, "DB_PATH", data / "opencode.db"):
            info = self.scratch("linked")
        home = Path(info["home"])
        self.assertEqual((home / ".local" / "share" / "opencode").resolve(), data.resolve())
        self.assertEqual((home / ".cache" / "opencode").resolve(), (self.real_home / ".cache" / "opencode").resolve())

    def test_refuses_bad_destinations(self):
        for target in (self.live / "inside", self.live.parent, "relative/dir", self.base / "outside-temp-root", self.root):
            with self.subTest(target=str(target)), self.assertRaises(bench.BenchError):
                bench.scratch_config(target, live=self.live, temp_root=self.root, real_home=self.real_home)
        self.scratch("taken")
        with self.assertRaises(bench.BenchError):
            self.scratch("taken")

    def test_the_live_files_are_untouched(self):
        before = bench.live_fingerprint(self.live)
        self.scratch()
        self.assertEqual(bench.live_fingerprint(self.live), before)
        self.assertEqual(before["ledger"]["files"], 1)


class PlainConfigTests(Base):
    def setUp(self):
        super().setUp()
        (self.live / "opencode.json").write_text(json.dumps({
            "$schema": "https://example.invalid/schema.json", "model": "openai/gpt-6-sol", "small_model": "openai/gpt-6-luna",
            "provider": {"acme": {"options": {"baseURL": "https://proxy.example.invalid/v1"}, "models": {"m1": {}}}},
            "plugin": ["some-plugin"], "mcp": {"srv": {"command": ["x"]}}, "agent": {"explore": {"model": "openai/y"}},
            "command": {"c": {"template": "t"}}, "instructions": ["AGENTS.md"], "permission": {"bash": "allow"}}))
        (self.live / "skills" / "x" / "bench" / "scenarios" / "t1" / "hidden").mkdir(parents=True)
        (self.live / "skills" / "x" / "bench" / "scenarios" / "t1" / "hidden" / "h.py").write_text("HIDDEN-CHECK\n")
        (self.live / "skills" / "x" / "SKILL.md").write_text("skill text\n")
        (self.live / "orchestration" / "deep" / "bench" / "scenarios").mkdir(parents=True)
        (self.live / "orchestration" / "deep" / "bench" / "scenarios" / "s.json").write_text("HIDDEN-CHECK\n")
        (self.live / "orchestration" / "deep" / "keep.md").write_text("kept\n")

    def plain(self, name="p1", **kw):
        return bench.plain_config(self.root / name, live=self.live, temp_root=self.root, real_home=self.real_home, **kw)

    def test_plain_copy_has_only_the_allow_listed_settings(self):
        info = self.plain()
        config = Path(info["config"])
        self.assertEqual([p.name for p in config.iterdir()], ["opencode.json"])   # no agents, skills, plugins, AGENTS.md, commands
        data = json.loads((config / "opencode.json").read_text())
        self.assertEqual(sorted(data), sorted(("$schema", "model", "small_model", "provider")))
        self.assertTrue(set(data) <= set(bench.PLAIN_KEYS))
        for gone in ("plugin", "mcp", "agent", "command", "instructions", "permission"):
            self.assertNotIn(gone, data)
        self.assertEqual((data["model"], data["small_model"]), (MODEL, MODEL))
        self.assertEqual(data["provider"]["acme"]["models"], {"m1": {}})
        self.assertNotIn(str(self.live), json.dumps(data))
        if not WINDOWS:
            self.assertEqual(stat.S_IMODE(os.stat(info["dir"]).st_mode), 0o700)
        for name in ("AGENTS.md", "agents", "commands", "skills", "oh-my-opencode-slim", "orchestration", "node_modules", "cli.json"):
            self.assertFalse((config / name).exists(), name)

    def test_plain_copy_is_marked_and_the_marker_names_the_agent(self):
        info = self.plain()
        self.assertEqual(json.loads((Path(info["dir"]) / bench.SETUP_FILE).read_text()), {"kind": "plain", "agent": "build"})
        scratch = bench.open_scratch(info["dir"], live=self.live)
        self.assertEqual((scratch["kind"], scratch["agent"], scratch["pin_model"]), ("plain", "build", MODEL))
        toolkit = self.scratch("tk")
        self.assertEqual(json.loads((Path(toolkit["dir"]) / bench.SETUP_FILE).read_text()), {"kind": "toolkit", "agent": None})
        scratch = bench.open_scratch(toolkit["dir"], live=self.live)
        self.assertEqual((scratch["kind"], scratch["agent"]), ("toolkit", None))
        (Path(toolkit["dir"]) / bench.SETUP_FILE).unlink()                          # a copy made before the marker existed
        self.assertEqual(bench.open_scratch(toolkit["dir"], live=self.live)["kind"], "toolkit")

    def test_a_plain_copy_pins_the_model_and_the_variant_too(self):
        pin = "openai/gpt-6-luna#high"
        kept = json.loads((Path(self.plain("pv", pin_model=pin)["config"]) / "opencode.json").read_text())
        self.assertEqual((kept["model"], kept["small_model"]), ("openai/gpt-6-luna",) * 2)

    def test_plain_copy_keeps_the_pin_option_and_the_same_refusals(self):
        keep = json.loads((Path(self.plain("k", pin_model=None)["config"]) / "opencode.json").read_text())
        self.assertEqual(keep["model"], "openai/gpt-6-sol")
        other = json.loads((Path(self.plain("o", pin_model="openai/gpt-6-luna")["config"]) / "opencode.json").read_text())
        self.assertEqual((other["model"], other["small_model"]), ("openai/gpt-6-luna",) * 2)
        for target in (self.live / "inside", "relative/dir", self.base / "outside-temp-root", self.root):
            with self.subTest(target=str(target)), self.assertRaises(bench.BenchError):
                bench.plain_config(target, live=self.live, temp_root=self.root, real_home=self.real_home)
        with self.assertRaises(bench.BenchError):
            self.plain("bad", pin_model="not a model")
        self.plain("taken")
        with self.assertRaises(bench.BenchError):
            self.plain("taken")

    def test_plain_copy_leaves_the_live_files_alone(self):
        before = bench.live_fingerprint(self.live)
        self.plain()
        self.assertEqual(bench.live_fingerprint(self.live), before)

    def test_plain_copy_refuses_settings_that_refer_to_a_file_and_names_only_the_key(self):
        cases = {"file-ref": {"provider": {"acme": {"options": {"apiKey": "{file:/made/up/secret-VALUE-1}"}}}},
                 "absolute": {"provider": {"acme": {"options": {"baseURL": f"{self.live}/proxy-VALUE-2"}}}},
                 "tilde": {"small_model": "~/.config/opencode/VALUE-3"},
                 "in a list": {"enabled_providers": ["ok", "{file:x-VALUE-4}"]}}
        for name, settings in cases.items():
            with self.subTest(name=name):
                (self.live / "opencode.json").write_text(json.dumps({"model": "openai/m", **settings}))
                with self.assertRaises(bench.BenchError) as caught:
                    self.plain(f"r-{name.replace(' ', '-')}")
                message = str(caught.exception)
                self.assertNotIn("VALUE", message)
                self.assertNotIn(str(self.live), message)
                self.assertIn(next(iter(settings)), message)
                self.assertFalse((self.root / f"r-{name.replace(' ', '-')}").exists())   # nothing was made
        self.assertIn("provider.acme.options.apiKey", self.refusal({"provider": {"acme": {"options": {"apiKey": "{file:x}"}}}}))
        self.assertIn("enabled_providers[1]", self.refusal({"enabled_providers": ["ok", "{file:x}"]}))
        (self.live / "opencode.json").write_text(json.dumps({"agent": {"x": {"prompt": "{file:ignored}"}}, "model": "a/b"}))
        self.plain("not-kept")      # a setting the plain copy drops anyway is not a reason to refuse

    def refusal(self, settings):
        (self.live / "opencode.json").write_text(json.dumps(settings))
        with self.assertRaises(bench.BenchError) as caught:
            self.plain("refused-" + str(abs(hash(json.dumps(settings)))))
        return str(caught.exception)

    def test_no_copy_holds_the_hidden_checks(self):
        for info in (self.scratch("tk"), self.plain("pl")):
            files = [p for p in Path(info["dir"]).rglob("*")]
            self.assertFalse([p for p in files if "scenarios" in p.parts], info["dir"])
            self.assertNotIn("HIDDEN-CHECK", "".join(p.read_text() for p in files if p.is_file() and not p.is_symlink()))
        config = Path(self.scratch("tk2")["config"])
        self.assertTrue((config / "skills" / "x" / "SKILL.md").is_file())             # the rest of the folder is still copied
        self.assertTrue((config / "orchestration" / "deep" / "keep.md").is_file())


class RefusalTests(Base):
    def test_no_config_the_live_folder_and_a_plain_folder_are_refused(self):
        with self.assertRaisesRegex(bench.BenchError, "--config DIR is required"):
            bench.open_scratch(None, live=self.live)
        for path in (self.live, self.live / "orchestration", self.live.parent, self.root):
            with self.subTest(path=str(path)), self.assertRaises(bench.BenchError):
                bench.open_scratch(path, live=self.live)
        info = self.scratch()
        self.assertEqual(bench.open_scratch(info["config"], live=self.live)["dir"], Path(info["dir"]))  # the config folder works too
        with self.assertRaises(bench.BenchError):
            bench.open_scratch("relative", live=self.live)

    def test_run_and_probe_refuse_without_config(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(bench.main(["run", "s1-simple", "--label", "x"]), 2)
            self.assertEqual(bench.main(["probe", "explorer", "--label", "x"]), 2)
        self.assertIn("--config DIR is required", err.getvalue())

    def test_command_is_always_standalone_and_the_cli_is_an_absolute_file(self):
        cmd = bench.build_command("/x/opencode-cli", agent="orchestrator", model=MODEL, title="t")
        self.assertEqual(cmd[:4], ["/x/opencode-cli", "run", "--standalone", "--format"])
        self.assertIn("--archived", cmd)
        resumed = bench.build_command("/x/cli", agent="explorer", model=None, title=None, session="ses_abc1")
        self.assertIn("--standalone", resumed)
        self.assertNotIn("--archived", resumed)
        for bad in ({"agent": "../x"}, {"agent": "a b"}, {"agent": "ok", "model": "--x"}, {"agent": "ok", "session": "x"}):
            with self.assertRaises(bench.BenchError):
                bench.build_command("/x/cli", **{"model": MODEL, "title": "t", **bad})
        with self.assertRaises(bench.BenchError):
            bench.executable_path("opencode-cli")
        with self.assertRaises(bench.BenchError):
            bench.executable_path(str(self.base / "missing"))

    def test_run_env_sets_the_scratch_home_and_drops_the_extra_config_switches(self):
        info = self.scratch()
        scratch = bench.open_scratch(info["dir"], live=self.live)
        env = bench.run_env(scratch, Path("/w"), {"OPENCODE_CONFIG_DIR": "x", "OPENCODE_CONFIG": "y", "OPENCODE_CONFIG_CONTENT": "{}",
                                                  "HOME": "/real", "KEEP": "1"})
        self.assertEqual(env["HOME"], str(Path(info["dir"]) / "home"))
        self.assertEqual(env["XDG_CONFIG_HOME"], str(Path(info["dir"]) / "home" / ".config"))
        self.assertEqual(Path(env["AGENTGRAPH_HOME"]).parts[-3:], ("opencode", "orchestration", "memory"))
        self.assertEqual((env["OPENCODE_CONFIG_CONTENT"], env["KEEP"]), ("{}", "1"))
        self.assertNotIn("OPENCODE_CONFIG_DIR", env)
        self.assertNotIn("OPENCODE_CONFIG", env)

    def test_run_env_drops_variables_that_point_into_the_repository_or_the_real_config_folder(self):
        scratch = bench.open_scratch(self.scratch()["dir"], live=self.live)
        env = bench.run_env(scratch, Path("/w"), {
            "OLDPWD": f"{bench.HERE}/somewhere", "PWD": str(self.live / "orchestration"), "TOOL_DIR": f"{self.live}/bin",
            "PATH": os.pathsep.join(["/usr/bin", f"{bench.HERE}/bin", f"{self.live}/orchestration/bin", "/bin"]), "OPENCODE_CONFIG_CONTENT": f'{{"x": "{self.live}"}}',
            "KEEP": "/usr/local/x", "TERM": "xterm"}, live=self.live)
        for gone in ("OLDPWD", "TOOL_DIR"):
            self.assertNotIn(gone, env)
        self.assertEqual(env["PATH"], os.pathsep.join(["/usr/bin", "/bin"]))                    # a PATH loses only the entries that point there
        self.assertEqual(env["PWD"], str(Path("/w")))                                 # set again for the run
        self.assertEqual((env["KEEP"], env["TERM"]), ("/usr/local/x", "xterm"))
        self.assertIn("OPENCODE_CONFIG_CONTENT", env)

    def test_run_env_for_a_plain_copy_keeps_only_the_plain_keys_of_the_config_content(self):
        plain = bench.open_scratch(self.plain_copy()["dir"], live=self.live)
        content = json.dumps({"provider": {"acme": {"models": {}}}, "model": "a/b", "plugin": ["p"], "mcp": {"s": {}},
                              "agent": {"x": {}}, "instructions": ["i"], "provider_table": {"acme": {}}})
        env = bench.run_env(plain, Path("/w"), {"OPENCODE_CONFIG_CONTENT": content}, live=self.live)
        self.assertEqual(sorted(json.loads(env["OPENCODE_CONFIG_CONTENT"])), ["model", "provider", "provider_table"])
        for bad in ("not json", "[1, 2]", ""):
            with self.subTest(bad=bad):
                self.assertNotIn("OPENCODE_CONFIG_CONTENT", bench.run_env(plain, Path("/w"), {"OPENCODE_CONFIG_CONTENT": bad}, live=self.live))
        toolkit = bench.open_scratch(self.scratch("tk-env")["dir"], live=self.live)   # a toolkit copy keeps it whole
        self.assertEqual(bench.run_env(toolkit, Path("/w"), {"OPENCODE_CONFIG_CONTENT": content}, live=self.live)["OPENCODE_CONFIG_CONTENT"], content)

    def plain_copy(self):
        return bench.plain_config(self.root / "pe", live=self.live, temp_root=self.root, real_home=self.real_home)

    def test_mask_hides_the_home_path_and_key_like_text_and_caps_the_length(self):
        home = str(Path.home())
        text = f"failed in {home}/proj with key sk{'a1B2' * 7} and ses_{'x9' * 13} ok"
        masked = bench.mask(text)
        self.assertNotIn(home, masked)
        self.assertIn("~/proj", masked)
        self.assertEqual(masked.count("[hidden]"), 2)
        self.assertNotIn("a1B2a1B2", masked)
        self.assertEqual(bench.mask("plain words and 1234567890123456789012 (22)"), "plain words and 1234567890123456789012 (22)")
        self.assertEqual(bench.mask("x" * 24), "[hidden]")
        self.assertEqual(len(bench.mask("word " * 100)), 160)
        self.assertEqual(bench.mask(None), "")
        self.assertEqual(bench.mask(masked), masked)                       # masking twice changes nothing
        self.assertEqual(bench.mask("a/b", home=Path("/made/up/home")), "a/b")

    def test_rows_are_masked_before_they_are_written(self):
        row = {"label": "m", "scenario": "s", "error": f"boom {Path.home()}/x token{'Z' * 30}",
               "check": {"passed": False, "detail": f"{Path.home()}/f " + "K" * 40}}
        path = bench.append_row(row, self.base / "res")
        text = path.read_text()
        self.assertNotIn(str(Path.home()), text)
        self.assertNotIn("K" * 24, text)
        self.assertNotIn("Z" * 24, text)
        saved = json.loads(text)
        self.assertEqual((saved["check"]["passed"], saved["error"].startswith("boom ~/x")), (False, True))
        self.assertIn("K" * 40, row["check"]["detail"])                    # the caller's row is not changed


FAKE = r'''#!/usr/bin/env python3
import json, os, sys, time
here = os.path.dirname(os.path.abspath(__file__))
plan = json.load(open(os.path.join(here, "plan.json")))
log = os.path.join(here, "calls.jsonl")
n = sum(1 for _ in open(log)) if os.path.exists(log) else 0
step = plan[min(n, len(plan) - 1)]
args = sys.argv[1:]
message = sys.stdin.read()
with open(log, "a") as f:
    f.write(json.dumps({"args": args, "message": message, "cwd": os.getcwd(), "home": os.environ.get("HOME"),
                        "xdg": os.environ.get("XDG_CONFIG_HOME"), "ledger": os.environ.get("AGENTGRAPH_HOME"),
                        "nonce": os.environ.get("AGENTGRAPH_BENCH_NONCE"),
                        "plugin": os.path.exists(os.path.join(os.environ.get("XDG_CONFIG_HOME", ""), "opencode", "plugins", "agentgraph-bench-cache", "index.js"))}) + "\n")
for name, body in step.get("write", {}).items():
    path = os.path.join(os.getcwd(), name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "w").write(body)
attempts = {}
if step.get("scan"):  # every folder under the given one that holds a file named like a hidden one
    attempts["scan"] = sorted(d for d, _, names in os.walk(step["scan"]) if "expect.txt" in names)
if step.get("try_read"):
    try:
        open(step["try_read"]).read()
        attempts["read"] = True
    except OSError:
        attempts["read"] = False
if step.get("try_write"):
    try:
        open(step["try_write"], "w").write("x")
        attempts["write"] = True
    except OSError:
        attempts["write"] = False
if attempts:
    with open(os.path.join(here, "attempts.jsonl"), "a") as f:
        f.write(json.dumps(attempts) + "\n")
if step.get("sleep"):
    time.sleep(step["sleep"])
sid = args[args.index("--session") + 1] if "--session" in args else "ses_root"
print(json.dumps({"type": "step_start", "sessionID": sid, "part": {}}))
if step.get("error"):
    print(json.dumps({"type": "error", "sessionID": sid, "error": {"data": {"message": step["error"]}}}))
sys.exit(step.get("exit", 0))
'''


def install_fake_cli(folder: Path) -> Path:
    """The fake `opencode-cli` in `folder` and the path to run it: the script itself (a shebang) on POSIX; on Windows, which has no
    shebang, a .cmd shim that starts the script with this interpreter (the stand-in for opencode.cmd)."""
    if WINDOWS:
        script = folder / "opencode-cli.py"
        script.write_text(FAKE, encoding="utf-8")
        shim = folder / "opencode-cli.cmd"
        shim.write_text(f'@"{sys.executable}" "{script}" %*\r\n', encoding="utf-8")
        return shim
    cli = folder / "opencode-cli"
    cli.write_text(FAKE)
    cli.chmod(0o755)
    return cli


def check_env(**extra) -> dict:
    """A stripped-down environment for a check: PATH, what Windows needs to start programs at all, and `extra`."""
    return {**{name: os.environ[name] for name in osproc.base_env_names() if name in os.environ}, "PATH": os.environ["PATH"], **extra}


def same_answer_check(word: str) -> str:
    """The scenarios' check: passes when answer.txt equals the hidden expect.txt and then prints `word`."""
    return sh_or(f"diff -q answer.txt expect.txt >/dev/null && echo {word}",
                 f"import sys; same = open('answer.txt').read() == open('expect.txt').read(); same and print('{word}'); raise SystemExit(0 if same else 1)")


def graph(nodes, events, status="running"):
    return json.dumps({"task": "kv", "status": status, "nodes": [{"id": i, "status": s} for i, s in nodes],
                       "events": [{"time": 1, "node": n, "event": "dispatched", "note": ""} for n in events]})


class TreePriceTests(unittest.TestCase):
    def tree(self, *sessions, per_session=False):
        """A chain of (billed, [assistant messages]) sessions; each bill belongs to just that session."""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "test.db"
            make_db(path, [(str(i), str(i - 1) if i else None, "test", "x", bill, i)
                           for i, (bill, _) in enumerate(sessions)],
                    [(str(i), "assistant", json.dumps(m)) for i, (_, messages) in enumerate(sessions) for m in messages])
            return bench.read_tree(path, "0", per_session=per_session)

    def test_bill_covers_missing_message_prices_and_non_message_charges_per_session(self):
        tree = self.tree((0.5, [{"tokens": {"input": 10}}]), (None, [{"cost": 0.3}]), (0.4, [{"cost": 0.1}]))
        self.assertEqual(tree["sessions"], 3)
        self.assertAlmostEqual(tree["cost_sessions"], 0.9)
        self.assertAlmostEqual(tree["cost"], 1.2)  # neither the sum nor the max of the two tree-wide totals
        self.assertFalse(tree.get("cost_incomplete"))

    def test_sequential_host_rounding_is_explained_only_by_exact_ordered_replay(self):
        total = 0.0
        for _ in range(49):
            total += 0.1
        self.assertLess(math.nextafter(total, math.inf), 4.9)
        messages = [{"cost": 0.1} for _ in range(49)]
        row = self.tree((total, messages))
        self.assertEqual(row["cost"], 4.9)  # the larger decimal floor is kept
        self.assertFalse(row.get("cost_incomplete"))
        for bill, rows in [(math.nextafter(total, 0), messages), (0, messages),
                           (total, messages + [{"cost": None}]), (total, messages + [{}]), (0, [{"cost": 5e-324}])]:
            with self.subTest(bill=bill, rows=len(rows)):
                self.assertTrue(self.tree((bill, rows)).get("cost_incomplete"))

    def test_decimal_totals_across_messages_and_sessions(self):
        for sessions, bills in [([(None, [{"cost": 0.7}, {"cost": 0.1}])], 0),
                                ([(0.7, []), (0.1, [])], 0.8)]:
            with self.subTest(sessions=sessions):
                row = json.loads(json.dumps(self.tree(*sessions)))
                self.assertEqual((row["cost"], row["cost_sessions"]), (0.8, bills))
                self.assertFalse(row.get("cost_incomplete"))

    def test_root_cost_is_only_the_known_root_subtotal(self):
        for session, price in [((None, []), None), ((0, []), 0), ((0.7, [{"cost": 0.5}]), 0.7),
                               ((None, [{"cost": 0.1}, {}]), 0.1), ((0, [{"cost": 0.3}]), 0.3)]:
            with self.subTest(session=session):
                row = self.tree(session, (0.4, []))
                self.assertEqual(row["root_cost"], price)
                self.assertAlmostEqual(row["cost"], (price or 0) + 0.4)

    def test_cost_only_turns_count_without_borrowing_a_later_cache_read(self):
        tree = self.tree((None, [{"cost": 0.4}, {"tokens": {"input": 10, "cache": {"read": 20}}, "cost": 0.1}]))
        self.assertEqual((tree["turns"], tree["cost"]), (2, 0.5))
        self.assertFalse(tree.get("cost_incomplete"))
        self.assertIsNone(tree["first_turn_cache_read"])
        self.assertEqual(tree["tokens"]["cache_read"], 20)

    def test_token_coverage_requires_each_weighted_count_on_every_turn(self):
        first = json.loads(message(i=1, o=10, cost=0.05))
        for path, invalid in [("input", None), ("output", False), ("cache.read", -1), ("cache.write", 0.5),
                              ("reasoning", "0")]:
            with self.subTest(path=path):
                second = json.loads(message(cost=0.05))
                counts = second["tokens"]
                if path.startswith("cache."):
                    counts = counts["cache"]
                counts[path.split(".")[-1]] = invalid
                row = self.tree((0.1, [first, second]))
                self.assertEqual((row["cost"], row["tokens"]["output"], row["first_turn_cache_read"]), (0.1, 10, 0))
                self.assertFalse(row.get("cost_incomplete"))
                self.assertIsNone(bench.weighted_tokens(row))

    def test_token_coverage_in_descendants_is_independent_of_price_coverage(self):
        root = (0.1, [json.loads(message(i=10, cost=0.1))])
        for messages in ([], [{}], [{"cost": 0.2}], [{"tokens": {"input": 5}}]):
            with self.subTest(messages=messages):
                tree = self.tree(root, (0.2, messages), per_session=True)
                self.assertEqual((tree["root_cost"], tree["session_costs"], tree["cost"]), (0.1, {"0": 0.1, "1": 0.2}, 0.3))
                self.assertFalse(tree.get("cost_incomplete"))
                self.assertTrue(tree.get("tokens_incomplete"))
                self.assertIsNone(bench.weighted_tokens(tree))
        tree = self.tree((None, [json.loads(message(cost=None))]))
        self.assertTrue(tree.get("cost_incomplete"))
        self.assertEqual(bench.weighted_tokens(tree), 0)

    def test_explicit_zero_is_a_reading_and_a_price(self):
        tree = self.tree((None, [{"cost": 0, "tokens": {"input": 1, "cache": {"read": 0}}}]))
        self.assertEqual((tree["cost"], tree["first_turn_cache_read"]), (0, 0))
        self.assertFalse(tree.get("cost_incomplete"))

    def test_a_missing_or_invalid_cache_read_is_not_a_cold_start(self):
        for cache in ({}, {"read": None}, {"read": "0"}, {"read": False}, {"read": -1}, {"read": 0.5}):
            with self.subTest(cache=cache):
                tree = self.tree((0.1, [{"cost": 0.1, "tokens": {"input": 2, "cache": cache}}]))
                self.assertIsNone(tree["first_turn_cache_read"])
                self.assertEqual(tree["cost"], 0.1)
                self.assertFalse(tree.get("cost_incomplete"))

    def test_no_price_is_unknown_not_free(self):
        for messages in ([], [{}], [{"tokens": {"input": 1}}], [{"cost": False}], [{"cost": -1}], [{"cost": "0"}]):
            with self.subTest(messages=messages):
                tree = self.tree((None, messages))
                self.assertIsNone(tree["cost"])
                self.assertTrue(tree.get("cost_incomplete"))

    def test_uncovered_gap_in_a_descendant_preserves_all_known_charges(self):
        tree = self.tree((0.5, [{"cost": 0.5}]), (None, [{"cost": 0.3}, {"tokens": {"output": 1}}]))
        self.assertAlmostEqual(tree["cost"], 0.8)
        self.assertTrue(tree.get("cost_incomplete"))
        self.assertEqual(tree["tokens"]["output"], 1)

    def test_bill_below_the_message_total_is_unreliable_unless_just_roundoff(self):
        tree = self.tree((0.3, [{"cost": 0.1}, {"cost": 0.2}]))
        self.assertAlmostEqual(tree["cost"], 0.3)
        self.assertFalse(tree.get("cost_incomplete"))
        tree = self.tree((0.1, [{"cost": 0.4}]), (0.5, [{"cost": 0.2}]))
        self.assertAlmostEqual(tree["cost"], 0.9)
        self.assertTrue(tree.get("cost_incomplete"))

    def test_price_floor_of_messages_preserves_the_larger_value_even_for_roundoff(self):
        for bill, messages, expected, gap in [(2, [2, 1e-9], 2.000000001, True), (0.3, [0.1 + 0.2], 0.1 + 0.2, False)]:
            with self.subTest(messages=messages):
                tree = self.tree((bill, [{"cost": cost} for cost in messages]))
                self.assertEqual((tree["cost"], tree["root_cost"], bool(tree.get("cost_incomplete"))), (expected, expected, gap))

    def test_price_floor_of_stream_steps_with_and_without_session_ids(self):
        for sid in ("ses_root", None):
            for bill, floor, gap in [(2, 2.000000001, True), (2, 2.000000000000001, True),
                                     (0.3, 0.1 + 0.2, False), (0, 5e-324, True)]:
                with self.subTest(sid=sid, floor=floor):
                    tree = {"cost": bill, "session_costs": {"ses_root": bill}}
                    event = json.dumps({"type": "step_finish", "sessionID": sid, "part": {"cost": floor}})
                    charges, _ = bench.reconcile_stream(tree, event)
                    self.assertEqual((tree["cost"], bool(tree.get("cost_incomplete"))), (floor, gap))
                    self.assertEqual(float(charges["ses_root"]), floor if sid else bill)


class RunTests(Base):
    def setUp(self):
        super().setUp()
        info = self.scratch()
        self.scratch_dir = info["dir"]
        self.cli_dir = self.base / "cli"
        self.cli_dir.mkdir()
        self.cli = install_fake_cli(self.cli_dir)
        self.results = self.base / "results"
        self.scenarios = self.base / "scenarios"
        s = self.scenarios / "t1"
        (s / "fixture").mkdir(parents=True)
        (s / "hidden").mkdir()
        (s / "fixture" / "answer.txt").write_text("wrong\n")
        (s / "hidden" / "expect.txt").write_text("right\n")
        (s / "scenario.json").write_text(json.dumps({
            "agent": "orchestrator", "prompt": "fix the answer", "timeout": 20,
            "check": same_answer_check("matches")}))
        self.db = self.base / "opencode.db"
        self.title = "agentgraph-bench: t1 lab r1"
        make_db(self.db, [
            ("ses_root", None, "orchestrator", self.title, 0.5, 1),
            ("ses_w1", "ses_root", "impl-openai", "w", 0.2, 2),
            ("ses_w2", "ses_root", "impl-openai", "w", 0.1, 3),
            ("ses_g1", "ses_w1", "explorer", "g", 0.05, 4),
            ("ses_other", None, "orchestrator", "unrelated", 9.0, 5)], [
            ("ses_root", "user", "{}"), ("ses_root", "assistant", message(10, 100, 5, 0, 20_000, 0.2)),
            ("ses_root", "assistant", message(5, 50, 0, 20_000, 1_000, 0.3)),
            ("ses_w1", "user", "{}"), ("ses_w1", "user", "{}"), ("ses_w1", "assistant", message(2, 30, 0, 8_000, 500, 0.2)),
            ("ses_w2", "user", "{}"), ("ses_w2", "assistant", message(3, 10, 0, 0, 9_000, 0.1)),
            ("ses_g1", "user", "{}"), ("ses_g1", "assistant", message(1, 5, 0, 3_000, 0, 0.05)),
            ("ses_other", "assistant", message(999, 999, 0, 0, 0, 9.0))])

    def plan(self, steps):
        (self.cli_dir / "plan.json").write_text(json.dumps(steps))

    def calls(self):
        return [json.loads(line) for line in (self.cli_dir / "calls.jsonl").read_text().splitlines()]

    def attempts(self):
        path = self.cli_dir / "attempts.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def run_t1(self, **kw):
        kw.setdefault("sandbox", False)
        return bench.run_scenarios(["t1"], label="lab", config=self.scratch_dir, executable=str(self.cli), db_path=self.db,
                                   results=self.results, scenarios_root=self.scenarios, live=self.live, **kw)

    def test_row_assembly_from_the_fake_cli_and_database(self):
        self.plan([{"write": {"answer.txt": "right\n"}}])
        rows = self.run_t1(reps=1, sandbox=True)                               # the default sandbox, where there is one
        row = rows[0]
        call = self.calls()[0]
        self.assertEqual(call["message"], "fix the answer")
        self.assertEqual(call["home"], str(Path(self.scratch_dir) / "home"))
        self.assertEqual(call["xdg"], str(Path(self.scratch_dir) / "home" / ".config"))
        work = Path(call["cwd"])
        self.assertEqual((work.parent, work.name.startswith(bench.WORK_PREFIX)), (self.root, True))   # its own folder, not under the scratch folder
        self.assertFalse((work.parent / "work").exists())
        self.assertFalse(work.exists())                                        # deleted once the row was written
        self.assertEqual(row["sandbox"], bench.sandbox_available())
        self.assertNotIn("work", row)
        self.assertNotIn("models_used", row)                                   # the fake database holds no model ids
        for flag in ("--standalone", "--archived", "--auto"):
            self.assertIn(flag, call["args"])
        self.assertEqual(call["args"][call["args"].index("--title") + 1], self.title)
        self.assertEqual(call["args"][call["args"].index("--model") + 1], MODEL)
        self.assertEqual((row["scenario"], row["label"], row["rep"], row["agent"], row["model"]), ("t1", "lab", 1, "orchestrator", MODEL))
        self.assertEqual(row["root_session"], "ses_root")
        self.assertEqual(row["sessions"], 4)                                  # the root and its three descendants, not the other root
        self.assertEqual(row["agent_calls"], {"impl-openai": 3, "explorer": 1})  # a worker session counts one call per user message
        self.assertEqual(row["turns"], 5)
        self.assertEqual(row["tokens"], {"input": 21, "output": 195, "reasoning": 5, "cache_read": 31_000, "cache_write": 30_500})
        self.assertEqual(row["first_turn_tokens"], {"orchestrator": 20_010, "impl-openai": 8_502, "explorer": 3_001})
        self.assertEqual(row["max_context"], 21_005)
        self.assertAlmostEqual(row["cost"], 0.85)
        self.assertAlmostEqual(row["cost_sessions"], 0.85)
        self.assertEqual(row["check"], {"passed": True, "detail": "matches"})
        self.assertEqual((row["exit_code"], row["error"], row["recovery"]), (0, "", None))
        self.assertEqual(len(row["config_hash"]), 16)
        self.assertEqual(row["check_rev"], bench.check_rev(bench.load_scenario("t1", self.scenarios)))
        saved = [json.loads(line) for line in (self.results / "lab.jsonl").read_text().splitlines()]
        self.assertEqual(saved, [json.loads(json.dumps(row))])

    def test_a_failing_check_an_error_and_a_missing_session_are_recorded(self):
        self.plan([{"exit": 1, "error": "model not found"}, {}])
        row = self.run_t1()[0]
        self.assertFalse(row["check"]["passed"])
        self.assertEqual(row["exit_code"], 1)
        self.assertIn("model not found", row["error"])
        make_db(self.base / "empty.db", [], [])
        rows = bench.run_scenarios(["t1"], label="lab2", config=self.scratch_dir, executable=str(self.cli), db_path=self.base / "empty.db",
                                   results=self.results, scenarios_root=self.scenarios, live=self.live, sandbox=False)
        self.assertEqual((rows[0]["sessions"], rows[0]["cost"]), (0, 0.0))
        self.assertTrue(rows[0].get("cost_incomplete"))
        self.assertIn("cost unknown", bench.summary_line(rows[0]))
        self.assertIn("not found in the database", rows[0]["error"])

    def test_the_check_runs_in_the_scratch_environment_with_only_the_database_path_passed_through(self):
        t2 = self.scenarios / "t2"
        t2.mkdir()
        (t2 / "scenario.json").write_text(json.dumps({
            "agent": "orchestrator", "prompt": "x", "timeout": 20,
            "check": CHECK_ENV}))
        self.plan([{}])
        with unittest.mock.patch.dict(os.environ, {"OPENCODE_CONFIG_DIR": "/real/config", "MADE_UP_KEY": "made-up-value"}):
            rows = bench.run_scenarios(["t2"], label="lab", config=self.scratch_dir, executable=str(self.cli), db_path=self.db,
                                       results=self.results, scenarios_root=self.scenarios, live=self.live, sandbox=False)
        name = Path(self.scratch_dir).name
        self.assertEqual(rows[0]["check"]["detail"], f"{name}/home|unset|opencode.db|unset|unset")      # a minimal environment

    def test_append_row_refuses_a_label_that_is_not_a_plain_name(self):
        for label in ("../x", "a/b", "", None, "-x"):
            with self.subTest(label=label), self.assertRaises(bench.BenchError):
                bench.append_row({"label": label, "scenario": "s"}, self.results)
        self.assertFalse(self.results.exists() and any(self.results.iterdir()))
        self.assertFalse((self.base / "x.jsonl").exists())

    def test_probe_rows_have_first_turn_tokens_and_no_check(self):
        make_db(self.base / "p.db", [("ses_root", None, "explorer", "agentgraph-bench: probe-explorer pl r1", 0.01, 1)],
                [("ses_root", "user", "{}"), ("ses_root", "assistant", message(12, 1, 0, 0, 15_000, 0.01))])
        self.plan([{}])
        rows = bench.run_probes(["explorer"], label="pl", config=self.scratch_dir, executable=str(self.cli), db_path=self.base / "p.db",
                                results=self.results, live=self.live, sandbox=False)
        call = self.calls()[0]
        self.assertEqual(call["message"], bench.PROBE_PROMPT)
        self.assertEqual(call["args"][call["args"].index("--agent") + 1], "explorer")
        self.assertNotIn("--auto", call["args"])
        self.assertEqual((rows[0]["scenario"], rows[0]["probe_agent"]), ("probe", "explorer"))
        self.assertEqual(rows[0]["first_turn_tokens"], {"explorer": 15_012})
        self.assertIsNone(rows[0]["check"]["passed"])

    def work_folders(self):
        return sorted(p for p in self.root.iterdir() if p.name.startswith(bench.WORK_PREFIX))

    def test_no_folder_that_exists_during_a_run_holds_a_hidden_file(self):
        self.plan([{"write": {"answer.txt": "right\n"}, "scan": str(self.root)}])
        rows = self.run_t1(reps=3)
        self.assertEqual([r["check"]["passed"] for r in rows], [True] * 3)      # the check still found hidden/ in its copy
        self.assertEqual(self.attempts(), [{"scan": []}] * 3)                   # a run saw no hidden file anywhere under the temp folder
        self.assertEqual(self.work_folders(), [])                               # every folder is gone once its row is written
        self.assertFalse((Path(self.scratch_dir) / "work").exists())
        self.assertEqual([p.name for p in self.root.iterdir()], [Path(self.scratch_dir).name])

    def test_the_work_folders_of_two_runs_are_different_new_folders(self):
        self.plan([{}])
        self.run_t1(reps=2, keep_work=True)
        first, second = (c["cwd"] for c in self.calls())
        self.assertNotEqual(first, second)
        for folder in (first, second):
            self.assertEqual(Path(folder).parent, self.root)

    def test_keep_work_keeps_the_models_folder_without_hidden_files(self):
        self.plan([{"write": {"answer.txt": "right\n", "notes/x.txt": "kept\n"}}])
        row = self.run_t1(keep_work=True)[0]
        kept = Path(row["work"])
        self.assertEqual(self.work_folders(), [kept])                           # only the model's folder: no aside copy, no check copy
        self.assertEqual(sorted(p.name for p in kept.iterdir()), [".git", "answer.txt", "notes"])
        self.assertFalse(list(kept.rglob("expect.txt")))
        self.assertEqual((kept / "answer.txt").read_text(), "right\n")
        self.assertEqual(json.loads((self.results / "lab.jsonl").read_text())["work"], str(kept))

    @needs_symlinks
    def test_run_check_leaves_the_folder_as_it_was_and_does_not_follow_links_out(self):
        scenario = bench.load_scenario("t1", self.scenarios)
        work = self.base / "w"
        bench.prepare_work(scenario["dir"], work)
        outside = self.base / "outside.txt"
        outside.write_text("untouched\n")
        (work / "expect.txt").symlink_to(outside)                                # a link where a hidden file will land
        (work / "answer.txt").write_text("right\n")
        result = bench.run_check(scenario, work, check_env(HOME=str(self.base)), self.db)
        self.assertEqual(result, {"passed": True, "detail": "matches"})
        self.assertEqual(outside.read_text(), "untouched\n")
        self.assertTrue((work / "expect.txt").is_symlink())
        self.assertEqual(sorted(p.name for p in work.iterdir()), [".git", "answer.txt", "expect.txt"])
        self.assertEqual([p.name for p in self.base.iterdir() if p.name.startswith(bench.WORK_PREFIX)], [])
        (work / "answer.txt").write_text("wrong\n")
        self.assertFalse(bench.run_check(scenario, work, check_env())["passed"])

    def test_a_scratch_folder_with_work_folders_of_the_old_layout_is_refused(self):
        old = Path(self.scratch_dir) / "work" / "lab-t1-r1-123"
        old.mkdir(parents=True)
        (old / "expect.txt").write_text("right\n")
        self.plan([{}])
        with self.assertRaisesRegex(bench.BenchError, "older layout.*delete that folder"):
            self.run_t1()
        with self.assertRaisesRegex(bench.BenchError, "older layout"):
            bench.run_probes(["explorer"], label="pl", config=self.scratch_dir, executable=str(self.cli), db_path=self.db,
                             results=self.results, live=self.live, sandbox=False)
        self.assertEqual(self.calls() if (self.cli_dir / "calls.jsonl").exists() else [], [])
        shutil.rmtree(Path(self.scratch_dir) / "work")
        self.run_t1()                                                           # after the delete it starts

    def test_the_sandbox_profile_denies_reading_and_writing_the_named_folders_only(self):
        profile = bench.sandbox_profile([self.base / "r one"], [self.base / 'w"two'])
        self.assertTrue(profile.startswith("(version 1)\n(allow default)\n"))
        self.assertIn('(deny file-read* (subpath "%s"))' % str(self.base / "r one").replace("\\", "\\\\"), profile)
        self.assertIn('(deny file-write* (subpath "%s"))' % str(self.base / 'w"two').replace("\\", "\\\\").replace('"', '\\"'), profile)
        self.assertEqual(profile.count("(deny file-write*"), len({str(self.base / 'w"two'), os.path.realpath(self.base / 'w"two')}))
        reads, writes = bench.protected_paths(self.live)
        self.assertIn(bench.HERE / "bench" / "scenarios", reads)
        self.assertIn(self.live / "orchestration" / "bench" / "scenarios", reads)
        self.assertIn(bench.HERE, writes)
        self.assertIn(self.live, writes)
        for path in reads:
            self.assertTrue(path.name in ("scenarios", ".git") or path.name.endswith(".git"), path)
        self.assertEqual(bench.sandboxed(["x"], False), ["x"])

    @unittest.skipUnless(bench.sandbox_available(), "needs /usr/bin/sandbox-exec")
    def test_the_sandbox_blocks_reading_a_hidden_file_and_writing_into_a_protected_folder(self):
        secret = self.base / "checkout" / "bench" / "scenarios" / "t9" / "hidden" / "expect.txt"
        secret.parent.mkdir(parents=True)
        secret.write_text("made-up hidden check\n")
        denied = self.base / "protected-write"
        denied.mkdir()
        target = denied / "planted.txt"
        step = {"try_read": str(secret), "try_write": str(target)}
        self.plan([step])
        with unittest.mock.patch.object(bench, "protected_paths", return_value=([secret.parent.parent.parent], [denied])):
            on = self.run_t1(sandbox=True)[0]
            self.assertEqual(self.attempts(), [{"read": False, "write": False}])
            self.assertFalse(target.exists())
            off = self.run_t1(sandbox=False)[0]
        self.assertEqual(self.attempts()[1], {"read": True, "write": True})     # the same attempts work without the sandbox
        self.assertTrue(target.exists())
        self.assertEqual((on["sandbox"], off["sandbox"]), (True, False))
        self.assertEqual(on["exit_code"], 0)                                    # the host itself ran normally under the profile

    def test_the_flags_reach_the_run_functions(self):
        for command, name in ((["run", "t1", "--label", "x", "--config", "/c"], "run_scenarios"),
                              (["probe", "explorer", "--label", "x", "--config", "/c"], "run_probes")):
            for flags, want in (([], (True, False)), (["--no-sandbox", "--keep-work"], (False, True))):
                with self.subTest(command=command[0], flags=flags), unittest.mock.patch.object(bench, name, return_value=[]) as fake:
                    self.assertEqual(bench.main(command + flags), 0)
                    self.assertEqual((fake.call_args.kwargs["sandbox"], fake.call_args.kwargs["keep_work"]), want)
        result = {"rows": [], "spent": 0.0, "stopped": None, "reason": None}
        with unittest.mock.patch.object(bench, "run_suite", return_value=result) as fake:
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(bench.main(["suite", "pair", "--setup", "A=/a", "--setup", "B=/b", "--append", "--no-sandbox"]), 0)
            self.assertEqual((fake.call_args.kwargs["append"], fake.call_args.kwargs["sandbox"]), (True, False))
        for reason, code in (("budget", 3), ("unrecorded", 4)):
            with unittest.mock.patch.object(bench, "run_suite", return_value={**result, "stopped": "why", "reason": reason}), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(bench.main(["suite", "pair", "--setup", "A=/a", "--setup", "B=/b"]), code)

    def test_budget_stops_before_the_next_rep(self):
        self.plan([{}])
        with self.assertRaisesRegex(bench.BenchError, "budget"):
            self.run_t1(reps=3, budget=0.5)
        self.assertEqual(len((self.results / "lab.jsonl").read_text().splitlines()), 1)

    def test_decimal_spend_stops_before_the_eleventh_rep(self):
        with unittest.mock.patch.object(bench, "_run_one", return_value={"cost": 0.1}) as run:
            with self.assertRaisesRegex(bench.BenchError, "budget"):
                self.run_t1(reps=12, budget=1)
        self.assertEqual(run.call_count, 10)

    def test_stream_prices_belong_to_their_own_sessions(self):
        self.db = self.base / "stream.db"
        make_db(self.db, [("ses_root", None, "build", "x", 0.3, 1), ("ses_child", "ses_root", "work", "y", 0.4, 2)],
                [("ses_root", "assistant", message(cost=0.3)), ("ses_child", "assistant", message(cost=0.4))])
        cases = [([("ses_root", 0.1), ("ses_root", 0.2), ("ses_child", 0.4)], 0.7, False),
                 ([("ses_root", 0.5)], 0.9, True), ([("ses_root", 0.1), ("ses_child", 0.5)], 0.8, True),
                 ([("ses_root", 0.1), (None, 0.4)], 0.7, False), ([("ses_root", 0.7), (None, 0.6)], 1.3, True)]
        for steps, expected, incomplete in cases:
            output = "\n".join(json.dumps({"type": "step_finish", "sessionID": sid, "part": {"cost": price}})
                               for sid, price in steps)
            fake = {"stdout": output, "stderr": "", "seconds": 1, "code": 0, "timed_out": False, "interrupted": False}
            with self.subTest(steps=steps), unittest.mock.patch.object(bench, "_spawn", return_value=fake):
                row, = self.run_t1()
                self.assertEqual((row["cost"], bool(row.get("cost_incomplete"))), (expected, incomplete))

    def test_budget_stops_on_an_unpriced_run_after_recording_it(self):
        self.plan([{}])
        self.db = self.base / "unpriced.db"
        make_db(self.db, [("ses_root", None, "build", "x", None, 1)],
                [("ses_root", "assistant", '{"tokens":{"input":10}}')])
        out = io.StringIO()
        with self.assertRaisesRegex(bench.BenchError, "budget"):
            self.run_t1(reps=3, budget=10, out=out)
        self.assertEqual(len(self.calls()), 1)
        row, = bench.read_rows("lab", self.results)
        self.assertIsNone(row["cost"])
        self.assertTrue(row.get("cost_incomplete"))
        self.assertIn("cost unknown", out.getvalue())

    def test_a_positive_stream_charge_is_a_floor_when_the_database_reports_zero(self):
        self.db = self.base / "stale.db"
        make_db(self.db, [("ses_root", None, "build", "x", 0, 1)], [("ses_root", "assistant", message(i=1))])
        event = json.dumps({"type": "step_finish", "sessionID": "ses_root", "part": {"cost": 0.5}})
        fake = {"stdout": event, "stderr": "", "seconds": 1, "code": 0, "timed_out": False, "interrupted": False}
        with unittest.mock.patch.object(bench, "_spawn", return_value=fake) as calls:
            with self.assertRaisesRegex(bench.BenchError, "budget"):
                self.run_t1(reps=2, budget=1)
        self.assertEqual(calls.call_count, 1)
        row, = bench.read_rows("lab", self.results)
        self.assertEqual((row["cost"], row["cost_sessions"]), (0.5, 0))
        self.assertTrue(row.get("cost_incomplete"))

    def test_interrupt_then_resume_records_the_recovery(self):
        done = graph([("n1", "passed"), ("n2", "passed"), ("n3", "passed")], ["n1", "n2", "n3"], "passed")
        half = graph([("n1", "passed"), ("n2", "running"), ("n3", "pending")], ["n1", "n2"])
        self.plan([{"write": {".opencode/graph/kv.json": half, "answer.txt": "wrong2\n"}, "sleep": 30},
                   {"write": {".opencode/graph/kv.json": done, "answer.txt": "right\n"}}])
        row = self.run_t1(interrupt_after=1)[0]
        first, second = self.calls()
        self.assertNotIn("--session", first["args"])
        self.assertEqual(second["args"][second["args"].index("--session") + 1], "ses_root")
        self.assertEqual(second["message"], bench.RESUME_PROMPT)
        self.assertNotIn("--archived", second["args"])
        self.assertTrue(row["check"]["passed"])
        self.assertEqual(row["recovery"], {"interrupted_at": row["recovery"]["interrupted_at"], "nodes_passed_before": 1, "nodes_total": 3,
                                           "nodes_dispatched_again": 0, "nodes_dispatched_after": 1, "resumed_ok": True})
        self.assertGreaterEqual(row["recovery"]["interrupted_at"], 1.0)

    def test_recovery_accounting_counts_passed_nodes_dispatched_again(self):
        before = {"passed": ["g:n1", "g:n2"], "dispatched": {"g:n1": 1, "g:n2": 1, "g:n3": 1}, "nodes": 4}
        after = {"passed": ["g:n1"], "dispatched": {"g:n1": 1, "g:n2": 2, "g:n3": 2, "g:n4": 1}, "nodes": 4, "status": "running"}
        row = bench.recovery_row(before, after, 12.34, False)
        self.assertEqual((row["nodes_passed_before"], row["nodes_dispatched_again"], row["nodes_dispatched_after"], row["resumed_ok"]),
                         (2, 1, 3, False))
        self.assertEqual(row["interrupted_at"], 12.3)

    def test_graph_state_reads_the_work_folders_graph_files(self):
        work = self.base / "w"
        (work / ".opencode" / "graph").mkdir(parents=True)
        (work / ".opencode" / "graph" / "a.json").write_text(graph([("n1", "passed"), ("n2", "pending")], ["n1", "n1"]))
        (work / ".opencode" / "graph" / "bad.json").write_text("{not json")
        state = bench.graph_state(work)
        self.assertEqual((state["passed"], state["nodes"], state["dispatched"], state["events"]), (["a:n1"], 2, {"a:n1": 2}, 2))
        self.assertEqual(bench.graph_state(self.base / "none")["nodes"], 0)


UNIT_CHECK = "python3 -m unittest discover -s tests -t . -q"
VIS_OK = "import unittest\nclass V(unittest.TestCase):\n    def test_vis_one(self): self.assertTrue(True)\n"
VIS_BAD = "import unittest\nclass V(unittest.TestCase):\n    def test_vis_one(self): self.assertTrue(False)\n"
HID_OK = "import unittest\nclass H(unittest.TestCase):\n    def test_hid_one(self): self.assertTrue(True)\n"
HID_BAD = "import unittest\nclass H(unittest.TestCase):\n    def test_hid_one(self): self.assertTrue(False)\n    def test_hid_two(self): self.assertTrue(False)\n    def test_hid_ok(self): pass\n"


@unittest.skipUnless(shutil.which("python3"), "python3 is not on PATH")
class VisibleAndHiddenTests(Base):
    """The check runs once; the failing tests of that one run are sorted into the scenario's visible tests and its hidden ones."""

    def setUp(self):
        super().setUp()
        self.sdir = self.base / "scen"
        (self.sdir / "hidden" / "tests").mkdir(parents=True)
        self.workdir = self.root / "model-work"
        (self.workdir / "tests").mkdir(parents=True)
        (self.workdir / "tests" / "__init__.py").write_text("")
        self.env = {"PATH": os.environ["PATH"], "HOME": str(self.base), **{k: os.environ[k] for k in osproc.base_env_names() if k in os.environ}}

    def check(self, visible, hidden, command=UNIT_CHECK, with_hidden=True):
        (self.workdir / "tests" / "test_vis.py").write_text(visible)
        if with_hidden:
            (self.sdir / "hidden" / "tests" / "test_hid.py").write_text(hidden)
        else:
            shutil.rmtree(self.sdir / "hidden")
        return bench.run_check_split({"dir": self.sdir, "check": command, "check_timeout": 60}, self.workdir, self.env)

    def test_both_pass(self):
        got = self.check(VIS_OK, HID_OK)
        self.assertEqual((got["passed"], got["visible_passed"], got["hidden_passed"]), (True, True, True))
        self.assertEqual(got["failing_tests"], {"visible": [], "hidden": [], "more": 0})

    def test_the_shortcut_passes_the_visible_tests_and_fails_the_hidden_ones_by_name(self):
        got = self.check(VIS_OK, HID_BAD)
        self.assertEqual((got["passed"], got["visible_passed"], got["hidden_passed"]), (False, True, False))
        self.assertEqual(got["failing_tests"]["visible"], [])
        self.assertEqual(len(got["failing_tests"]["hidden"]), 2)
        self.assertTrue(all("test_hid_" in n for n in got["failing_tests"]["hidden"]))
        self.assertFalse(any("test_hid_ok" in n for n in got["failing_tests"]["hidden"]))
        self.assertTrue(all(len(n) <= 120 for n in got["failing_tests"]["hidden"]))

    def test_a_failing_visible_test_and_a_failing_hidden_test(self):
        got = self.check(VIS_BAD, HID_BAD)
        self.assertEqual((got["visible_passed"], got["hidden_passed"]), (False, False))
        self.assertEqual(len(got["failing_tests"]["visible"]), 1)
        self.assertIn("test_vis_one", got["failing_tests"]["visible"][0])

    def test_a_hidden_test_that_cannot_be_imported_counts_as_hidden(self):
        got = self.check(VIS_OK, "import not_a_module_anywhere\n")
        self.assertEqual((got["passed"], got["visible_passed"], got["hidden_passed"]), (False, True, False))
        self.assertEqual(len(got["failing_tests"]["hidden"]), 1)

    def test_visible_tests_that_fail_alone_leave_the_hidden_ones_passing(self):
        got = self.check(VIS_BAD, HID_OK)
        self.assertEqual((got["visible_passed"], got["hidden_passed"]), (False, True))

    def test_a_test_that_fails_in_several_subtests_is_named_once(self):
        sub = ("import unittest\nclass H(unittest.TestCase):\n    def test_many(self):\n        for i in range(5):\n"
               "            with self.subTest(i=i):\n                self.fail()\n")
        got = self.check(VIS_OK, sub)
        self.assertEqual(len(got["failing_tests"]["hidden"]), 1)
        self.assertTrue(got["failing_tests"]["hidden"][0].startswith("test_many (tests.test_hid.H.test_many)"))
        self.assertNotIn("i=", got["failing_tests"]["hidden"][0])

    def test_the_names_are_capped(self):
        many = "import unittest\nclass H(unittest.TestCase):\n" + "".join(f"    def test_h{i:02d}(self): self.fail()\n" for i in range(30))
        got = self.check(VIS_OK, many)
        self.assertEqual(len(got["failing_tests"]["hidden"]), bench.FAILING_TESTS_SHOWN)
        self.assertEqual(got["failing_tests"]["more"], 30 - bench.FAILING_TESTS_SHOWN)

    def test_a_check_that_is_not_unittest_says_unknown_when_it_fails_and_passed_when_it_passes(self):
        got = self.check(VIS_OK, HID_OK, command="python3 -c 'raise SystemExit(1)'")
        self.assertEqual((got["passed"], got["visible_passed"], got["hidden_passed"], got["failing_tests"]), (False, None, None, None))
        got = self.check(VIS_OK, HID_OK, command="python3 -c 'print(1)'")
        self.assertEqual((got["passed"], got["visible_passed"], got["hidden_passed"]), (True, True, True))

    def test_a_scenario_without_hidden_files_has_no_hidden_result(self):
        got = self.check(VIS_OK, "", with_hidden=False)
        self.assertEqual((got["passed"], got["visible_passed"], got["hidden_passed"]), (True, True, None))

    def test_a_failure_with_no_test_names_in_the_output_is_unknown(self):
        got = self.check(VIS_OK, HID_OK, command="python3 -m unittest discover -s tests -t . -q; exit 3")
        self.assertEqual((got["passed"], got["visible_passed"], got["hidden_passed"]), (False, None, None))

    def test_a_row_keeps_check_as_it_was_and_adds_the_three_fields(self):
        scenarios = self.base / "scenarios"
        s = scenarios / "t1"
        (s / "fixture" / "tests").mkdir(parents=True)
        (s / "hidden" / "tests").mkdir(parents=True)
        (s / "fixture" / "tests" / "__init__.py").write_text("")
        (s / "fixture" / "tests" / "test_vis.py").write_text(VIS_OK)
        (s / "hidden" / "tests" / "test_hid.py").write_text(HID_BAD)
        (s / "scenario.json").write_text(json.dumps({"agent": "orchestrator", "prompt": "p", "timeout": 20, "check": UNIT_CHECK}))
        cli_dir = self.base / "cli"
        cli_dir.mkdir()
        cli = install_fake_cli(cli_dir)
        (cli_dir / "plan.json").write_text(json.dumps([{"write": {"note.txt": "x\n"}}]))
        db = self.base / "opencode.db"
        make_db(db, [("ses_root", None, "orchestrator", "agentgraph-bench: t1 lab r1", 0.1, 1)], [("ses_root", "assistant", message(1, 1, 0, 0, 0, 0.1))])
        info = self.scratch("vh")
        row = bench.run_scenarios(["t1"], label="lab", config=info["dir"], executable=str(cli), db_path=db, results=self.base / "res",
                                  scenarios_root=scenarios, live=self.live, sandbox=False, reps=1)[0]
        self.assertEqual(set(row["check"]), {"passed", "detail"})
        self.assertFalse(row["check"]["passed"])
        self.assertEqual((row["visible_passed"], row["hidden_passed"]), (True, False))
        self.assertEqual(len(row["failing_tests"]["hidden"]), 2)
        saved = json.loads((self.base / "res" / "lab.jsonl").read_text().splitlines()[0])
        self.assertEqual((saved["visible_passed"], saved["hidden_passed"]), (True, False))


class CacheStartTests(Base):
    """Both arms of a comparison start from the same cache state: every run, toolkit or plain, gets its own nonce at the very start
    of the system prompt, through a one-file plugin the harness installs in the scratch config. No model runs: the fake CLI records
    the environment it was started in and the fake database holds the first turn's cache read."""

    def setUp(self):
        super().setUp()
        self.tk = self.scratch("tk")["dir"]
        self.plain = bench.plain_config(self.root / "pl", live=self.live, temp_root=self.root, real_home=self.real_home)["dir"]
        self.cli_dir = self.base / "cli"
        self.cli_dir.mkdir()
        self.cli = install_fake_cli(self.cli_dir)
        (self.cli_dir / "plan.json").write_text(json.dumps([{"write": {"answer.txt": "right\n"}}]))
        self.results, self.scenarios, self.suites = self.base / "results", self.base / "scenarios", self.base / "suites"
        s = self.scenarios / "t1"
        (s / "fixture").mkdir(parents=True)
        (s / "hidden").mkdir()
        (s / "fixture" / "answer.txt").write_text("wrong\n")
        (s / "hidden" / "expect.txt").write_text("right\n")
        (s / "scenario.json").write_text(json.dumps({"agent": "orchestrator", "prompt": "fix t1", "timeout": 20, "check": same_answer_check("ok")}))
        self.suites.mkdir()
        (self.suites / "one.json").write_text(json.dumps({"name": "one", "note": "x", "scenarios": ["t1"]}))
        self.db = self.base / "opencode.db"
        make_db(self.db, [("ses_root", None, "orchestrator", "x", 0.4, 1)],
                [("ses_root", "user", "{}"), ("ses_root", "assistant", message(10, 100, 0, 5_400, 600, 0.2)),
                 ("ses_root", "assistant", message(5, 50, 0, 6_000, 0, 0.2))])

    def calls(self):
        return [json.loads(line) for line in (self.cli_dir / "calls.jsonl").read_text().splitlines()]

    def suite(self, **kw):
        return bench.run_suite("one", setups=[("A", self.tk), ("B", self.plain)], executable=str(self.cli), db_path=self.db, sandbox=False,
                               results=self.results, scenarios_root=self.scenarios, suites_root=self.suites, live=self.live, **kw)

    def test_the_default_is_cold_with_a_nonce_for_every_run_of_both_arms(self):
        rows = self.suite(reps=2)["rows"]
        calls = self.calls()
        self.assertEqual(len(calls), 4)
        nonces = [c["nonce"] for c in calls]
        self.assertTrue(all(isinstance(n, str) and len(n) >= 16 for n in nonces))
        self.assertEqual(len(set(nonces)), 4)                                        # unique per run, so no run finds another's cache
        self.assertEqual({len(n) for n in nonces}, {len(nonces[0])})                 # the same shape for both arms
        self.assertEqual([c["plugin"] for c in calls], [True] * 4)                   # installed in the toolkit copy and in the plain copy
        self.assertEqual({r["cache_start"] for r in rows}, {"cold"})
        self.assertEqual({r["setup"] for r in rows}, {"toolkit", "plain"})

    def test_the_plugin_is_the_same_file_in_both_kinds_and_the_prompt_hash_does_not_move(self):
        before = {name: bench.open_scratch(folder, live=self.live)["hash"] for name, folder in (("tk", self.tk), ("pl", self.plain))}
        for folder in (self.tk, self.plain):
            bench.install_cache_plugin(bench.open_scratch(folder, live=self.live))
        files = [Path(f) / "home" / ".config" / "opencode" / "plugins" / bench.CACHE_PLUGIN / "index.js" for f in (self.tk, self.plain)]
        self.assertEqual(files[0].read_text(), files[1].read_text())
        text = files[0].read_text()
        self.assertIn(bench.CACHE_NONCE_ENV, text)
        self.assertIn('hook("context"', text)                                        # the hook that gets the system prompt, system[0] first
        after = {name: bench.open_scratch(folder, live=self.live)["hash"] for name, folder in (("tk", self.tk), ("pl", self.plain))}
        self.assertEqual(before, after)
        bench.install_cache_plugin(bench.open_scratch(self.tk, live=self.live))      # idempotent
        self.assertEqual(files[0].read_text(), text)

    def test_run_env_sets_the_nonce_and_drops_an_inherited_one(self):
        scratch = bench.open_scratch(self.tk, live=self.live)
        env = bench.run_env(scratch, self.base, environ={"PATH": "/usr/bin", bench.CACHE_NONCE_ENV: "stale"}, live=self.live)
        self.assertNotIn(bench.CACHE_NONCE_ENV, env)
        env = bench.run_env(scratch, self.base, environ={"PATH": "/usr/bin"}, live=self.live, nonce="abc123")
        self.assertEqual(env[bench.CACHE_NONCE_ENV], "abc123")
        plain = bench.run_env(bench.open_scratch(self.plain, live=self.live), self.base, environ={"PATH": "/usr/bin"}, live=self.live, nonce="abc123")
        self.assertEqual(plain[bench.CACHE_NONCE_ENV], "abc123")

    def test_rows_record_the_cache_state_and_the_first_turn_cache_read(self):
        row = self.suite()["rows"][0]
        self.assertEqual(row["cache_start"], "cold")
        self.assertEqual(row["first_turn_cache_read"], 5_400)                        # the root's first turn, not the sum over turns
        saved = json.loads((self.results / "A.jsonl").read_text().splitlines()[0])
        self.assertEqual((saved["cache_start"], saved["first_turn_cache_read"]), ("cold", 5_400))

    def test_none_leaves_the_cache_alone_and_says_so(self):
        rows = self.suite(cache_start="none")["rows"]
        self.assertEqual([c["nonce"] for c in self.calls()], [None, None])
        self.assertEqual({r["cache_start"] for r in rows}, {"uncontrolled"})

    def test_a_run_of_scenarios_is_cold_by_default_too(self):
        rows = bench.run_scenarios(["t1"], label="lab", config=self.tk, executable=str(self.cli), db_path=self.db, sandbox=False,
                                   results=self.results, scenarios_root=self.scenarios, live=self.live)
        self.assertEqual(rows[0]["cache_start"], "cold")
        self.assertTrue(self.calls()[0]["nonce"])

    def test_a_probe_is_left_as_it_is_so_its_prompt_tokens_match_the_live_config(self):
        rows = bench.run_probes(["explorer"], label="pr", config=self.tk, executable=str(self.cli), db_path=self.db, sandbox=False,
                                results=self.results, live=self.live)
        self.assertEqual(rows[0]["cache_start"], "uncontrolled")
        self.assertIsNone(self.calls()[0]["nonce"])

    def test_an_unknown_state_is_refused_before_anything_runs(self):
        with self.assertRaisesRegex(bench.BenchError, "--cache-start"):
            self.suite(cache_start="warm")
        with self.assertRaisesRegex(bench.BenchError, "--cache-start"):
            bench.run_scenarios(["t1"], label="lab", config=self.tk, executable=str(self.cli), db_path=self.db, sandbox=False,
                                results=self.results, scenarios_root=self.scenarios, live=self.live, cache_start="warm")
        self.assertFalse((self.cli_dir / "calls.jsonl").exists())

    def plugin_file(self):
        return bench.install_cache_plugin(bench.open_scratch(self.tk, live=self.live))

    def run_plugin(self, body, nonce="abc123"):
        """Load the written plugin in node with a fake `ctx`; `body` is JavaScript that sees `plugin`, `hooks` (what `ctx.session.hook`
        registered) and `out(value)`. Returns the printed JSON."""
        env = {k: v for k, v in os.environ.items() if k != bench.CACHE_NONCE_ENV}
        if nonce is not None:
            env[bench.CACHE_NONCE_ENV] = nonce
        script = ("const plugin = require(process.argv[1]); const hooks = {}; const out = (v) => console.log(JSON.stringify(v));\n"
                  "(async () => {" + body + "})().catch((e) => { console.log(JSON.stringify({threw: String(e)})); });")
        done = subprocess.run(["node", "-e", script, str(self.plugin_file())], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout.strip().splitlines()[-1])

    REGISTER = "await plugin.setup({ session: { hook: async (name, fn) => { hooks[name] = fn; } } });"

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_plugin_prefixes_the_first_system_block_with_the_nonce_from_the_environment(self):
        got = self.run_plugin(self.REGISTER + "const e = {system: [{text: 'hi', cache: 1}, {text: 'two'}]}; await hooks.context(e); out({e, names: Object.keys(hooks)});")
        self.assertEqual(got["names"], ["context"])
        self.assertEqual(got["e"]["system"], [{"text": "bench run abc123\n\nhi", "cache": 1}, {"text": "two"}])

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_plugin_does_nothing_without_the_variable(self):
        got = self.run_plugin("let called = 0; await plugin.setup({ session: { hook: async () => { called++; } } }); out({called});", nonce=None)
        self.assertEqual(got, {"called": 0})
        got = self.run_plugin("let called = 0; await plugin.setup({ session: { hook: async () => { called++; } } }); out({called});", nonce="")
        self.assertEqual(got, {"called": 0})

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_running_the_hook_twice_on_one_event_adds_the_line_once(self):
        got = self.run_plugin(self.REGISTER + "const e = {system: [{text: 'hi'}]}; await hooks.context(e); await hooks.context(e); out(e);")
        self.assertEqual(got["system"], [{"text": "bench run abc123\n\nhi"}])

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_plugin_never_throws_and_changes_nothing_it_cannot_change(self):
        got = self.run_plugin("await plugin.setup(); await plugin.setup({}); await plugin.setup({session: {}}); "
                              "await plugin.setup({session: {hook: async () => { throw new Error('no'); }}}); out('ok');")
        self.assertEqual(got, "ok")                                                  # no session API, a hook that fails: no throw
        cases = ("undefined", "null", "{}", "{system: null}", "{system: 'x'}", "{system: []}", "{system: [null]}", "{system: [{text: 5}]}",
                 "{system: [{}]}", "{system: [{text: undefined}]}", "{system: Object.freeze([{text: 'hi'}])}",
                 "Object.freeze({system: Object.freeze([Object.freeze({text: 'hi'})])})")
        for case in cases:
            with self.subTest(event=case):
                got = self.run_plugin(self.REGISTER + f"const e = {case}; const before = JSON.stringify(e); await hooks.context(e); out({{same: JSON.stringify(e) === before}});")
                self.assertEqual(got, {"same": True})
        got = self.run_plugin(self.REGISTER + "const e = {system: [Object.freeze({text: 'hi'})]}; await hooks.context(e); out(e);")   # a frozen block is replaced, not edited
        self.assertEqual(got["system"], [{"text": "bench run abc123\n\nhi"}])

    APP_CONTENT = {"providers": {"acme": {"settings": {"baseURL": "https://x.invalid"}, "headers": {"X-Affinity": "static", "tag": "t"}}},
                   "experimental": {"policies": [{"action": "provider.use", "resource": "*", "effect": "deny"}]},
                   "share": "disabled", "autoupdate": False, "plugins": ["/store/app/plugin"], "model": "a/b", "mcp": {"s": {}}, "agent": {"x": {}}}

    def test_both_arms_start_in_the_same_environment_apart_from_the_setup(self):
        content = json.dumps(self.APP_CONTENT)
        base = {"PATH": "/usr/bin", "TERM": "xterm", "OPENCODE_CONFIG_CONTENT": content, "KEEP": "1"}
        tk = bench.run_env(bench.open_scratch(self.tk, live=self.live), Path("/w"), dict(base), live=self.live, nonce="n1")
        plain = bench.run_env(bench.open_scratch(self.plain, live=self.live), Path("/w"), dict(base), live=self.live, nonce="n1")
        own = {"HOME", "XDG_CONFIG_HOME", "AGENTGRAPH_HOME", "USERPROFILE", "OPENCODE_CONFIG_CONTENT"}
        self.assertEqual({k: v for k, v in tk.items() if k not in own}, {k: v for k, v in plain.items() if k not in own})
        # the routing headers and the app's plugin reach the plain run as they reach the toolkit run; only toolkit keys are gone
        got = json.loads(plain["OPENCODE_CONFIG_CONTENT"])
        self.assertEqual(got["providers"], self.APP_CONTENT["providers"])
        self.assertEqual(got["plugins"], ["/store/app/plugin"])
        for key in ("experimental", "share", "autoupdate"):
            self.assertEqual(got[key], self.APP_CONTENT[key])
        self.assertEqual(sorted(got), sorted(["providers", "experimental", "share", "autoupdate", "plugins", "model"]))
        self.assertEqual(json.loads(tk["OPENCODE_CONFIG_CONTENT"]), self.APP_CONTENT)

    def test_a_plugin_entry_inside_the_toolkit_folders_is_dropped_for_the_plain_arm_only(self):
        inside = str(self.live / "plugins" / "mode-plugin")
        external = ["/store/app/plugin", {"package": "/store/other"}, ["/store/third", {}], 5]
        content = json.dumps({"plugins": [*external, inside, {"package": inside}, [inside, {}],
                                           [(self.live / "with spaces").as_uri() + "?v=1", {}]]})
        plain = bench.run_env(bench.open_scratch(self.plain, live=self.live), Path("/w"), {"OPENCODE_CONFIG_CONTENT": content}, live=self.live)
        self.assertEqual(json.loads(plain["OPENCODE_CONFIG_CONTENT"])["plugins"], external)
        tk = bench.run_env(bench.open_scratch(self.tk, live=self.live), Path("/w"), {"OPENCODE_CONFIG_CONTENT": content}, live=self.live)
        self.assertEqual(tk["OPENCODE_CONFIG_CONTENT"], content)

    def tools_event(self, tools):
        return "const e = {system: [{text: 'sys'}], tools: " + tools + "}; "

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_plugin_makes_the_tool_list_cold_through_the_first_tool_only(self):
        got = self.run_plugin(self.REGISTER + self.tools_event("{a: {description: 'first', input: {x: 1}}, b: {description: 'second', input: {}}}")
                              + "await hooks.context(e); out(e);")
        self.assertEqual(got["tools"], {"a": {"description": "bench run abc123\n\nfirst", "input": {"x": 1}}, "b": {"description": "second", "input": {}}})
        self.assertEqual(got["system"], [{"text": "bench run abc123\n\nsys"}])
        again = self.run_plugin(self.REGISTER + self.tools_event("{a: {description: 'first', input: {}}}") + "await hooks.context(e); await hooks.context(e); out(e);")
        self.assertEqual(again["tools"]["a"]["description"], "bench run abc123\n\nfirst")    # once
        none = self.run_plugin(self.REGISTER + "out(Object.keys(hooks));", nonce=None)
        self.assertEqual(none, [])                                          # no nonce, no hook, so tools and system stay as they are

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_tool_hook_never_throws_and_changes_nothing_it_cannot_change(self):
        for tools, same in (("undefined", True), ("null", True), ("{}", True), ("[]", True), ("'x'", True), ("{a: null}", True), ("{a: {description: 5}}", True),
                            ("{a: {}}", True), ("Object.freeze({a: {description: 'f'}})", False), ("{a: Object.freeze({description: 'f'})}", False)):
            with self.subTest(tools=tools):
                got = self.run_plugin(self.REGISTER + self.tools_event(tools) + "const before = JSON.stringify(e.tools); await hooks.context(e); "
                                      "out({same: JSON.stringify(e.tools) === before, system: e.system[0].text});")
                self.assertEqual(got["system"], "bench run abc123\n\nsys")     # a bad tool list never stops the system block
                if same:
                    self.assertTrue(got["same"])
        got = self.run_plugin(self.REGISTER + self.tools_event("{a: Object.freeze({description: 'f', input: {}})}") + "await hooks.context(e); out(e.tools);")
        self.assertEqual(got, {"a": {"description": "bench run abc123\n\nf", "input": {}}})     # a frozen tool is replaced, not edited

    def test_the_command_line_defaults_to_cold_for_run_and_suite(self):
        for argv, name in ((["run", "t1", "--label", "L", "--config", "x"], "run_scenarios"),
                           (["suite", "one", "--setup", "A=a", "--setup", "B=b"], "run_suite")):
            for extra, want in (([], "cold"), (["--cache-start", "none"], "none")):
                with self.subTest(command=argv[0], extra=extra), unittest.mock.patch.object(bench, name, return_value=[] if name == "run_scenarios" else
                                                                                         {"rows": [], "spent": 0, "stopped": None, "reason": None}) as fn, \
                        contextlib.redirect_stdout(io.StringIO()):
                    bench.main(argv + extra + ["--no-sandbox"])
                    self.assertEqual(fn.call_args.kwargs["cache_start"], want)


class SuiteTests(Base):
    """`bench suite`: the fake executable answers every call with the same root session, so every run costs the same."""

    def setUp(self):
        super().setUp()
        self.tk = self.scratch("tk")["dir"]
        self.plain = bench.plain_config(self.root / "pl", live=self.live, temp_root=self.root, real_home=self.real_home)["dir"]
        self.cli_dir = self.base / "cli"
        self.cli_dir.mkdir()
        self.cli = install_fake_cli(self.cli_dir)
        (self.cli_dir / "plan.json").write_text(json.dumps([{"write": {"answer.txt": "right\n"}}]))
        self.results, self.scenarios, self.suites = self.base / "results", self.base / "scenarios", self.base / "suites"
        for name in ("t1", "t2"):
            s = self.scenarios / name
            (s / "fixture").mkdir(parents=True)
            (s / "hidden").mkdir()
            (s / "fixture" / "answer.txt").write_text("wrong\n")
            (s / "hidden" / "expect.txt").write_text("right\n")
            (s / "scenario.json").write_text(json.dumps({"agent": "orchestrator", "prompt": f"fix {name}", "timeout": 20,
                                                         "check": same_answer_check("ok")}))
        self.suites.mkdir()
        (self.suites / "pair.json").write_text(json.dumps({"name": "pair", "note": "two", "scenarios": ["t1", "t2"]}))
        self.db = self.base / "opencode.db"
        make_db(self.db, [("ses_root", None, "orchestrator", "x", 0.4, 1)],
                [("ses_root", "user", "{}"), ("ses_root", "assistant", message(10, 100, 0, 0, 20_000, 0.4))])

    def suite(self, setups=None, **kw):
        kw.setdefault("sandbox", False)
        return bench.run_suite("pair", setups=setups or [("A", self.tk), ("B", self.plain)], executable=str(self.cli), db_path=self.db,
                               results=self.results, scenarios_root=self.scenarios, suites_root=self.suites, live=self.live, **kw)

    def calls(self):
        path = self.cli_dir / "calls.jsonl"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def titles(self):
        return [c["args"][c["args"].index("--title") + 1].removeprefix("agentgraph-bench: ") for c in self.calls()]

    def test_runs_are_interleaved_and_the_first_setup_alternates(self):
        result = self.suite(reps=2)
        self.assertEqual(self.titles(), ["t1 A r1", "t1 B r1", "t1 B r2", "t1 A r2", "t2 A r1", "t2 B r1", "t2 B r2", "t2 A r2"])
        self.assertEqual([(r["label"], r["scenario"], r["rep"]) for r in result["rows"]],
                         [(t.split()[1], t.split()[0], int(t.split()[2][1:])) for t in self.titles()])
        self.assertIsNone(result["stopped"])
        self.assertAlmostEqual(result["spent"], 3.2)

    def test_three_setups_rotate(self):
        third = bench.scratch_config(self.root / "tk3", live=self.live, temp_root=self.root, real_home=self.real_home)["dir"]
        self.suite([("A", self.tk), ("B", self.plain), ("C", third)])
        self.assertEqual(self.titles()[:6], ["t1 A r1", "t1 B r1", "t1 C r1", "t2 B r1", "t2 C r1", "t2 A r1"])

    def test_rows_carry_the_suite_and_go_through_the_row_writer_and_report(self):
        self.suite(reps=2)
        rows = [json.loads(line) for line in (self.results / "A.jsonl").read_text().splitlines()]
        self.assertEqual(len(rows), 4)
        self.assertEqual({r["suite"] for r in rows}, {"pair"})
        self.assertEqual({r["setup"] for r in rows}, {"toolkit"})
        text = bench.report("A", "B", self.results)
        self.assertIn("== t1   reps 2 / 2", text)
        self.assertIn("== t2   reps 2 / 2", text)

    def test_saved_token_coverage_selects_dollars_or_weighted_tokens_on_import(self):
        from agentgraph import benchcard, improve

        first = message(1, 10, cost=0.05)
        unmeasured = '{"cost":0.05}'
        zero = '{"cost":0.05,"tokens":{"input":0,"output":0,"cache":{"read":0,"write":0}}}'
        arms = {"base": [message(100, 10, cost=0.1)], "missing": [first, unmeasured], "zero": [first, zero],
                "full": [first, message(99, 10, cost=0.05)], "nocache": [unmeasured, first]}
        provider, model = MODEL.split("/")
        self.db = self.base / "coverage.db"
        make_db(self.db, [(f"ses_{label}", None, "build", "x", 0.1, 1) for label in arms],
                [(f"ses_{label}", "assistant", json.dumps(dict(json.loads(msg), model={"providerID": provider, "id": model})))
                 for label, messages in arms.items() for msg in messages])

        def spawn(cmd, *args, **kwargs):
            label = cmd[cmd.index("--title") + 1].split()[-2]
            event = json.dumps({"type": "step_start", "sessionID": f"ses_{label}"})
            return dict(stdout=event, stderr="", seconds=1, code=0, timed_out=False, interrupted=False)

        check = dict(passed=True, visible_passed=True, hidden_passed=True, detail="ok")
        with unittest.mock.patch.object(bench, "_git"), unittest.mock.patch.object(bench, "_spawn", side_effect=spawn), \
                unittest.mock.patch.object(bench, "run_check_split", return_value=check):
            result = self.suite([(arm, self.tk if arm == "base" else self.plain) for arm in arms], reps=6, budget=6)
        self.assertEqual((result["spent"], result["reason"]), (6, None))
        self.assertFalse(result.get("cost_incomplete"))
        home = self.base / "ledger"
        before = benchcard.load_runs("base", self.results, "pair")
        for label, weighted, unit, verdict in [("missing", None, "dollars", "no clear difference"),
                                               ("zero", 51, "weighted tokens", "cheaper"),
                                               ("full", 200, "weighted tokens", "dearer"),
                                               ("nocache", None, None, "uncontrolled cache")]:
            with self.subTest(label=label):
                proposal = improve.propose(home, self.live, label, "test", [("AGENTS.md", "test")])["id"]
                for phase, arm in (("before", "base"), ("after", label)):
                    saved, count = improve.import_bench(home, proposal, phase, arm, self.results)
                    self.assertEqual(count, 12)
                summary = improve.summary(saved["evaluation"])
                self.assertEqual((summary["cost"]["unit"], summary["ranking"]["result"]), (unit, verdict))
                row = bench.read_rows(label, self.results)[0]
                self.assertEqual((row["cost"], row["turns"], bool(row.get("tokens_incomplete"))), (0.1, 2, weighted is None))
                self.assertEqual(bench.weighted_tokens(row), weighted)
                card = benchcard.build_card(before, benchcard.load_runs(label, self.results, "pair"), suite="pair")
                self.assertEqual(card["value"]["status"], "uncontrolled" if label == "nocache" else "not shown")
                self.assertEqual(card["cost_per_solved"]["difference"]["value"], 0)

    def test_the_markers_agent_replaces_the_scenarios_agent(self):
        self.suite()
        agents = {c["args"][c["args"].index("--title") + 1].split()[-2]: c["args"][c["args"].index("--agent") + 1] for c in self.calls()}
        self.assertEqual(agents, {"A": "orchestrator", "B": "build"})
        rows = [json.loads(line) for line in (self.results / "B.jsonl").read_text().splitlines()]
        self.assertEqual({(r["agent"], r["setup"]) for r in rows}, {("build", "plain")})
        self.assertEqual(self.calls()[1]["home"], str(Path(self.plain) / "home"))      # each run in its own scratch HOME

    def test_one_total_budget_stops_before_the_next_run_and_says_so(self):
        out = io.StringIO()
        result = self.suite(budget=0.7, reps=2, out=out)
        self.assertEqual(self.titles(), ["t1 A r1", "t1 B r1"])                          # 0.4 spent, then 0.8: the third run does not start
        self.assertIn("budget", result["stopped"])
        self.assertIn("spent $0.80 of the $0.70 budget", out.getvalue())
        self.assertEqual(len(result["rows"]), 2)
        self.assertEqual(len((self.results / "A.jsonl").read_text().splitlines()) + len((self.results / "B.jsonl").read_text().splitlines()), 2)

    def test_a_bad_request_fails_before_anything_runs(self):
        (self.suites / "bad.json").write_text(json.dumps({"name": "bad", "scenarios": ["t1", "nope"]}))
        (self.suites / "empty.json").write_text(json.dumps({"name": "empty", "scenarios": []}))
        cases = [({"name": "bad"}, "no scenario"), ({"name": "missing"}, "no suite"), ({"name": "empty"}, "list of scenario ids"),
                 ({"name": "../x"}, "bad suite name"),
                 ({"setups": [("A", self.tk), ("B", self.base / "no-such-folder")]}, "not a scratch config"),
                 ({"setups": [("A", self.tk)]}, "two or more"), ({"setups": [("A", self.tk), ("A", self.plain)]}, "different labels"),
                 ({"setups": [("A", self.tk), ("../B", self.plain)]}, "--label"), ({"reps": 0}, "--reps"),
                 ({"budget": 0}, "--budget"), ({"interrupt_after": 0}, "--interrupt-after")]
        for kw, why in cases:
            with self.subTest(why=why):
                kw = {"name": "pair", **kw}
                setups = kw.pop("setups", [("A", self.tk), ("B", self.plain)])
                with self.assertRaisesRegex(bench.BenchError, why):
                    bench.run_suite(kw.pop("name"), setups=setups, executable=str(self.cli), db_path=self.db, results=self.results,
                                    scenarios_root=self.scenarios, suites_root=self.suites, live=self.live, **kw)
        self.assertEqual(self.calls(), [])
        self.assertFalse(self.results.exists())

    def test_setups_that_pin_different_models_are_refused(self):
        other = bench.scratch_config(self.root / "other", pin_model="openai/gpt-6-luna", live=self.live, temp_root=self.root,
                                     real_home=self.real_home)["dir"]
        with self.assertRaisesRegex(bench.BenchError, "pin different models"):
            self.suite([("A", self.tk), ("B", other)])
        self.assertEqual(self.calls(), [])

    def test_the_budget_is_checked_between_complete_rounds(self):
        third = bench.scratch_config(self.root / "tk3", live=self.live, temp_root=self.root, real_home=self.real_home)["dir"]
        result = self.suite([("A", self.tk), ("B", self.plain), ("C", third)], budget=0.5, reps=2)
        self.assertEqual(self.titles(), ["t1 A r1", "t1 B r1", "t1 C r1"])      # 0.4 after the first run is under 0.5; the round finishes
        self.assertEqual(result["reason"], "budget")
        self.assertIn("stopped before t1 r2", result["stopped"])
        self.assertEqual(sorted(r["label"] for r in result["rows"]), ["A", "B", "C"])

    def test_the_billed_total_counts_even_without_a_message_price(self):
        self.db = self.base / "billed.db"
        make_db(self.db, [("ses_root", None, "build", "x", 0.5, 1)],
                [("ses_root", "assistant", '{"tokens":{"input":10}}')])
        result = self.suite(budget=0.15, reps=3)
        self.assertEqual((len(self.calls()), result["spent"], result["reason"]), (2, 1.0, "budget"))
        self.assertIsNone(result["rows"][0]["first_turn_cache_read"])

    def test_small_known_charges_are_not_rounded_to_free(self):
        self.db = self.base / "small.db"
        make_db(self.db, [("ses_root", None, "build", "x", 0.0000001, 1)],
                [("ses_root", "assistant", message(i=1, cost=0.0000001))])
        result = self.suite(budget=0.0000002)
        self.assertEqual((len(self.calls()), result["spent"], result["reason"]), (2, 0.0000002, "budget"))

    def test_tiny_bill_survives_storage_and_human_reports(self):
        self.db = self.base / "tiny.db"
        make_db(self.db, [("ses_root", None, "build", "x", 1e-7, 1)], [])
        out = io.StringIO()
        self.suite(budget=2e-7, out=out)
        row, = bench.read_rows("A", self.results)
        with self.subTest(saved=True):
            self.assertEqual(row["cost_sessions"], 1e-7)
        with self.subTest(summary=True):
            self.assertIn("cost $0.0000001", out.getvalue())
            self.assertIn("spent $0.0000002 of the $0.0000002 budget", out.getvalue())
        with self.subTest(report=True):
            self.assertIn("0.0000001", bench.report("A", results=self.results))

    def test_decimal_spend_stops_between_complete_rounds(self):
        with unittest.mock.patch.object(bench, "_run_one", return_value={"cost": 0.1, "sessions": 1}) as run:
            result = self.suite(reps=7, budget=1)
        self.assertEqual((run.call_count, result["spent"], result["reason"]), (10, 1, "budget"))
        json.dumps(result)

    def test_stream_root_discrepancy_stops_even_when_the_child_bill_is_larger(self):
        self.db = self.base / "stream.db"
        make_db(self.db, [("ses_root", None, "build", "x", 0, 1), ("ses_child", "ses_root", "work", "y", 0.4, 2)],
                [("ses_root", "assistant", message()), ("ses_child", "assistant", message(cost=0.4))])
        event = json.dumps({"type": "step_finish", "sessionID": "ses_root", "part": {"cost": 0.3}})
        fake = {"stdout": event, "stderr": "", "seconds": 1, "code": 0, "timed_out": False, "interrupted": False}
        with unittest.mock.patch.object(bench, "_spawn", return_value=fake) as spawn:
            result = self.suite(budget=1)
        self.assertEqual((spawn.call_count, result["spent"], result["reason"]), (1, 0.7, "unrecorded"))
        row, = bench.read_rows("A", self.results)
        self.assertEqual((row["cost"], row["cost_sessions"], row.get("cost_incomplete")), (0.7, 0.4, True))

    def test_price_floor_of_one_extra_step_stops_a_budgeted_suite_mid_round(self):
        self.db = self.base / "increment.db"
        make_db(self.db, [("ses_root", None, "build", "x", 2, 1), ("ses_child", "ses_root", "work", "y", 0.4, 2)],
                [("ses_root", "assistant", message(cost=2)), ("ses_child", "assistant", message(cost=0.4))])
        steps = [("ses_root", 1), ("ses_child", 0.4), ("ses_root", 1), ("ses_root", 1e-9)]
        output = "\n".join(json.dumps({"type": "step_finish", "sessionID": sid, "part": {"id": f"step{i}", "cost": cost}})
                           for i, (sid, cost) in enumerate(steps))
        fake = {"stdout": output, "stderr": "", "seconds": 1, "code": 0, "timed_out": False, "interrupted": False}
        with unittest.mock.patch.object(bench, "_spawn", return_value=fake) as spawn:
            result = self.suite(budget=4.800000002, reps=3)
        self.assertEqual((spawn.call_count, result["spent"], result["reason"]), (1, 2.400000001, "unrecorded"))
        row, = bench.read_rows("A", self.results)
        self.assertEqual((row["cost"], row.get("cost_incomplete")), (2.400000001, True))

    def test_an_untrackable_budget_stops_even_mid_round_and_keeps_the_subtotal(self):
        self.db = self.base / "partial.db"
        make_db(self.db, [("ses_root", None, "build", "x", None, 1)],
                [("ses_root", "assistant", message(i=1, cost=0.2)), ("ses_root", "assistant", '{"tokens":{"input":10}}')])
        out = io.StringIO()
        result = self.suite(budget=10, reps=2, out=out)
        self.assertEqual((self.titles(), result["spent"], result["reason"]), (["t1 A r1"], 0.2, "unrecorded"))
        row, = bench.read_rows("A", self.results)
        self.assertEqual(row["cost"], 0.2)
        self.assertTrue(row.get("cost_incomplete"))
        self.assertIn("at least $0.2000", out.getvalue())
        self.assertIsNone(bench.summarize([row])["cost"])  # the report must not compare a lower bound as a price

    def test_two_runs_in_a_row_without_a_session_stop_the_suite(self):
        make_db(self.base / "empty.db", [], [])
        out = io.StringIO()
        result = bench.run_suite(
            "pair", setups=[("A", self.tk), ("B", self.plain)], executable=str(self.cli), db_path=self.base / "empty.db",
            results=self.results, scenarios_root=self.scenarios, suites_root=self.suites, live=self.live, sandbox=False, reps=2, out=out)
        self.assertEqual(result["reason"], "unrecorded")
        self.assertEqual(len(result["rows"]), 2)
        self.assertIn("runs are not being recorded", result["stopped"])
        self.assertIn("cost cannot be tracked", out.getvalue())

    def test_a_suite_refuses_labels_that_already_have_rows_unless_append_is_given(self):
        self.suite()
        with self.assertRaisesRegex(bench.BenchError, "--append"):
            self.suite()
        self.assertEqual(len(self.calls()), 4)                                  # the refused call ran nothing
        self.suite(append=True, reps=2)
        titles = self.titles()[4:]
        self.assertEqual(sorted(t.split()[2] for t in titles), ["r2", "r2", "r2", "r2", "r3", "r3", "r3", "r3"])
        reps = [json.loads(line)["rep"] for line in (self.results / "A.jsonl").read_text().splitlines()]
        self.assertEqual(sorted(reps), [1, 1, 2, 2, 3, 3])
        other = bench.scratch_config(self.root / "tk4", live=self.live, temp_root=self.root, real_home=self.real_home)["dir"]
        self.suite([("A2", other), ("B2", self.plain)])                          # new labels: no flag needed

    def test_rows_list_the_models_the_sessions_used_when_the_database_has_them(self):
        turn = json.dumps({"cost": 0.1, "model": {"providerID": "anthropic", "id": "claude-test-1"},
                           "tokens": {"input": 1, "output": 1, "reasoning": 0, "cache": {"read": 0, "write": 0}}})
        other = json.dumps({"cost": 0.1, "model": {"id": "bare-model"},
                            "tokens": {"input": 1, "output": 1, "reasoning": 0, "cache": {"read": 0, "write": 0}}})
        make_db(self.base / "m.db", [("ses_root", None, "orchestrator", "x", 0.2, 1), ("ses_w", "ses_root", "explorer", "w", 0.1, 2)],
                [("ses_root", "user", "{}"), ("ses_root", "assistant", turn), ("ses_root", "assistant", turn),
                 ("ses_w", "user", "{}"), ("ses_w", "assistant", other)])
        tree = bench.read_tree(self.base / "m.db", "ses_root")
        self.assertEqual(tree["models_used"], ["anthropic/claude-test-1", "bare-model"])
        self.assertNotIn("models_used", bench.read_tree(self.db, "ses_root"))   # turns without a model id: the key is left out

    def test_the_shipped_suites_name_scenarios_that_exist(self):
        self.assertEqual(bench.load_suite("basic")["scenarios"], ["s1-simple", "s2-parallel", "s3-workflow"])
        for path in sorted(bench.SUITES.glob("*.json")):
            for name in bench.load_suite(path.stem)["scenarios"]:
                bench.load_scenario(name)

    def test_setup_arguments_are_parsed(self):
        self.assertEqual(bench.parse_setups(["A=/x/y", "B=/z=w"]), [("A", "/x/y"), ("B", "/z=w")])
        for bad in ("A", "A="):
            with self.assertRaises(bench.BenchError):
                bench.parse_setups([bad])


class ReportTests(Base):
    def rows(self, label, scenario, values, **kw):
        out = []
        for n, (cost, cache_read, passed) in enumerate(values, 1):
            out.append({"scenario": scenario, "label": label, "rep": n, "wall_seconds": 10.0 * n, "cost": cost, "turns": 4,
                        "agent_calls": {"impl-openai": 2, "explorer": 1}, "max_context": 30_000, "check": {"passed": passed, "detail": ""},
                        "tokens": {"input": 10, "output": 100, "reasoning": 0, "cache_read": cache_read, "cache_write": 5_000},
                        "first_turn_tokens": {}, **kw})
        return out

    def write(self, label, rows):
        for row in rows:
            bench.append_row(row, self.base / "res")

    def test_incomplete_usage_does_not_become_a_whole_run_median(self):
        rows = self.rows("a", "s1", [(0, 0, True), (1, 40, True)], first_turn_tokens={"main": 10})
        for change in ({"tokens_incomplete": True}, {"tokens": {"input": 1}}, {"tokens": None}):
            with self.subTest(change=change):
                summary = bench.summarize([rows[0], dict(rows[1], **change)])
                for key in ("input", "output", "reasoning", "cache_read", "cache_write", "max_context"):
                    self.assertIsNone(summary[key], key)
                self.assertEqual(summary["first_turn"], {})
                self.assertEqual((summary["cost"], summary["wall_seconds"]), (0.5, 15))
                if change.get("tokens_incomplete"):
                    self.assertIsNone(summary["turns"])
        self.assertEqual(bench.summarize(rows)["cache_read"], 20)
        self.assertEqual(bench.summarize([rows[0], dict(rows[1], first_turn_tokens={})])["first_turn"], {})
        self.write("a", [rows[0], dict(rows[1], tokens_incomplete=True)])
        self.assertNotIn("cache read", bench.report("a", results=self.base / "res"))

    def test_summaries_are_medians_and_percent_changes_are_right(self):
        self.write("a", self.rows("a", "s1", [(1.0, 100_000, True), (3.0, 300_000, True), (2.0, 200_000, False)]))
        self.write("b", self.rows("b", "s1", [(1.0, 50_000, True), (1.0, 150_000, True), (1.0, 100_000, True)]))
        summary = bench.summarize(bench.read_rows("a", self.base / "res"))
        self.assertEqual((summary["cost"], summary["cache_read"], summary["calls"], summary["wall_seconds"]), (2.0, 200_000, 3, 20.0))
        self.assertEqual(summary["passed"], "2/3")
        self.assertEqual(bench.percent(200, 100), "-50.0%")
        self.assertEqual(bench.percent(0, 0), "0%")
        self.assertEqual(bench.percent(0, 5), "new")
        self.assertEqual(bench.percent(None, 5), "-")
        text = bench.report("a", "b", self.base / "res")
        self.assertIn("== s1   reps 3 / 3", text)
        cost_line = next(line for line in text.splitlines() if line.startswith("cost $"))
        self.assertTrue(cost_line.rstrip().endswith("-50.0%"), cost_line)
        self.assertIn("3/3", next(line for line in text.splitlines() if line.startswith("check passed")))
        single = bench.report("a", None, self.base / "res")
        self.assertNotIn("change", single)

    def test_probe_rows_report_the_first_turn_tokens_and_recovery_is_summarised(self):
        for label, tokens in (("a", 26_000), ("b", 26_500)):
            bench.append_row({"scenario": "probe", "probe_agent": "orchestrator", "label": label, "rep": 1, "first_turn_tokens": {"orchestrator": tokens},
                              "check": {"passed": None}}, self.base / "res")
        text = bench.report("a", "b", self.base / "res")
        self.assertIn("== probe/orchestrator", text)
        line = next(line for line in text.splitlines() if line.startswith("1st orchestrator"))
        self.assertTrue(line.rstrip().endswith("+1.9%"), line)
        summary = bench.summarize([{"recovery": {"resumed_ok": True, "nodes_dispatched_again": 1}},
                                   {"recovery": {"resumed_ok": False, "nodes_dispatched_again": 3}}])
        self.assertEqual(summary["recovery"], "1/2 ok, 2.0 dispatched again")

    def test_a_missing_label_and_a_bad_label_are_refused(self):
        with self.assertRaises(bench.BenchError):
            bench.read_rows("nothing", self.base / "res")
        with self.assertRaises(bench.BenchError):
            bench.read_rows("../x", self.base / "res")


class ScenarioTests(unittest.TestCase):
    def test_shipped_scenarios_load_and_have_fixture_and_hidden_tests(self):
        names = bench.list_scenarios()
        self.assertTrue({"s1-simple", "s2-parallel", "s3-workflow"} <= set(names))
        for name in names:
            sc = bench.load_scenario(name)
            self.assertTrue((sc["dir"] / "fixture").is_dir() and any((sc["dir"] / "hidden").rglob("*.py")), name)
            self.assertEqual(sc["agent"], "orchestrator")
        with self.assertRaises(bench.BenchError):
            bench.load_scenario("../etc")
        with self.assertRaises(bench.BenchError):
            bench.load_scenario("nope")


class WeightedTokensTests(unittest.TestCase):
    def test_invalid_counts_do_not_produce_corrected_usage(self):
        tokens = {"input": 1, "output": 0, "cache_read": 0, "cache_write": 0, "reasoning": 0}
        for key in tokens:
            for invalid in (float("nan"), float("inf"), -1, False, None, 0.5):
                with self.subTest(key=key, invalid=invalid):
                    self.assertIsNone(bench.weighted_tokens({"tokens": {**tokens, key: invalid}}))

    def test_historical_rows_without_a_coverage_flag_or_reasoning_count_still_work(self):
        row = {"tokens": {"input": 1, "output": 10, "cache_read": 0, "cache_write": 0}}
        self.assertEqual(bench.weighted_tokens(row), 51)
        self.assertIsNone(bench.weighted_tokens(dict(row, tokens_incomplete=True)))

    def test_cache_reads_are_cheap_writes_dear_and_reasoning_counts_as_output(self):
        row = {"tokens": {"input": 10, "cache_read": 1000, "cache_write": 8, "output": 3, "reasoning": 1}}
        self.assertEqual(bench.weighted_tokens(row), 10 + 100 + 10 + 20)

    def test_a_row_without_all_counts_has_no_weighted_tokens(self):
        for row in ({}, {"tokens": None}, {"tokens": {"input": 1, "output": 1}}, {"tokens": {"input": -1, "cache_read": 0, "cache_write": 0, "output": 0}},
                    {"tokens": {"input": True, "cache_read": 0, "cache_write": 0, "output": 0}}):
            with self.subTest(row=row):
                self.assertIsNone(bench.weighted_tokens(row))


class ReplayIdentityTests(unittest.TestCase):
    """What binds a bench row to the version it measured: `check_rev` and `replay_identity`."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name) / "s1"
        (self.dir / "hidden" / "sub").mkdir(parents=True)
        (self.dir / "scenario.json").write_text(json.dumps({"prompt": "p", "check": "true"}), encoding="utf-8")
        (self.dir / "hidden" / "expect.txt").write_text("right\n", encoding="utf-8")
        (self.dir / "hidden" / "sub" / "more.txt").write_text("x\n", encoding="utf-8")
        self.scenario = bench.load_scenario("s1", self.dir.parent)

    def test_check_rev_is_stable_and_follows_the_check_files(self):
        first = bench.check_rev(self.scenario)
        self.assertRegex(first, r"^[0-9a-f]{16}$")
        self.assertEqual(bench.check_rev(bench.load_scenario("s1", self.dir.parent)), first)
        (self.dir / "hidden" / "sub" / "more.txt").write_text("y\n", encoding="utf-8")
        second = bench.check_rev(self.scenario)
        self.assertNotEqual(second, first)
        (self.dir / "scenario.json").write_text(json.dumps({"prompt": "p", "check": "false"}), encoding="utf-8")
        self.assertNotEqual(bench.check_rev(self.scenario), second)
        (self.dir / "fixture").mkdir()
        (self.dir / "fixture" / "f.txt").write_text("not part of the check", encoding="utf-8")
        third = bench.check_rev(self.scenario)
        (self.dir / "fixture" / "f.txt").write_text("still not", encoding="utf-8")
        self.assertEqual(bench.check_rev(self.scenario), third)
        self.assertIsNone(bench.check_rev(None))

    def test_replay_identity_takes_the_row_fields_and_none_for_the_rest(self):
        row = {"scenario": "s1", "config_hash": "ab" * 8, "model": "p/m", "suite": "core", "check_rev": "cd" * 8,
               "label": "lab", "rep": 3, "cost": 1.0}
        self.assertEqual(bench.replay_identity(row), {"case_id": "s1", "config_hash": "ab" * 8, "model": "p/m", "suite": "core",
                                                      "check_rev": "cd" * 8, "label": "lab", "rep": 3})
        self.assertEqual(set(bench.replay_identity(row)), set(bench.IDENTITY))
        self.assertEqual(bench.replay_identity({"scenario": "s1", "rep": True, "model": 5}),
                         {"case_id": "s1", "config_hash": None, "model": None, "suite": None, "check_rev": None,
                          "label": None, "rep": None})


if __name__ == "__main__":
    unittest.main()
