"""The Windows way in matches the shell way in: `bin/agentgraph.cmd` runs `agentgraph.cli`, whose table must say what
`bin/agentgraph`'s `case` says; `install.cmd` installs the same commands as `install.sh`. Nothing here needs Windows:
the shell script and the table are both parsed, and the .cmd files are checked for the few things they must do."""
import importlib.util
import io
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from contextlib import redirect_stdout, redirect_stderr

from agentgraph import cli, helpcli, installcli, installer

ROOT = Path(__file__).resolve().parent.parent


def parse_branches():
    """(commands, viewer, fallback, home) from bin/agentgraph's last `case`: command -> (module, shifted, extra args);
    viewer = (its labels, its module); fallback = the module an unknown first word runs."""
    text = (ROOT / "bin" / "agentgraph").read_text(encoding="utf-8")
    body = text[text.rindex('case "$1" in'):]
    table = {}
    viewer = fallback = None
    for label, block in re.findall(r"^  (\S+)\)\n(.*?);;", body, re.S | re.M):
        run = re.search(r"run_python -P -m (\S+)(.*)", block)
        module, rest = run.group(1), run.group(2)
        extra = tuple(word for word in rest.split() if word.startswith("--") and word != '"$@"')
        shifted = "shift" in block.split("run_python")[0]
        if label == "*":
            fallback = module
            continue
        if label.startswith('""'):
            viewer = (set(label.split("|")), module)
            continue
        for name in label.split("|"):
            table[name] = (module, shifted, extra)
    home = re.search(r'\[ "\$1" = "--home" \].*?\n\s+run_python -P -m (\S+)', text, re.S).group(1)
    return table, viewer, fallback, home


def parse_launcher():
    """(commands, default, home) from bin/agentgraph: command -> (module, shifted, extra args); default is the viewer."""
    table, viewer, _fallback, home = parse_branches()
    return table, viewer[1], home


def parse_verb_routes():
    """From bin/agentgraph's first `case`: the verbs it hands to cli.py whole, the verbs it hands over for some second
    words (and those words), and the one-word commands it points to their verb (word -> verb)."""
    text = (ROOT / "bin" / "agentgraph").read_text(encoding="utf-8")
    body = text[text.index('case "$1" in'):text.rindex('case "$1" in')]
    whole = re.findall(r'^  ([a-z|]+)\)\n    run_python -P -m agentgraph\.cli "\$@" ;;', body, re.M)
    some = re.findall(r'^  ([a-z|]+)\)\n    case "\$2" in\n      ([a-z|-]+)\)\n        run_python -P -m agentgraph\.cli', body,
                      re.M)
    moved = {word: verb for label, verb in re.findall(r'^  ([a-z|]+)\) moved "\$1" ([a-z]+) ;;', body, re.M)
             for word in label.split("|")}
    pointer = re.search(r"echo \"(agentgraph: '\$1' is now 'agentgraph \$2 \$1')\" >&2", text).group(1)
    return ({verb for label in whole for verb in label.split("|")}, some, moved, pointer)


class LauncherTableTests(unittest.TestCase):
    def test_every_command_of_the_shell_launcher_is_in_the_python_table(self):
        table, default, home = parse_launcher()
        self.assertGreater(len(table), 20)
        self.assertEqual(set(table), set(cli.COMMANDS))
        # `python -m agentgraph` runs the package's __main__
        self.assertEqual(default + ".__main__", cli.DEFAULT_MODULE)
        self.assertEqual(home, cli.HOME_MODULE)

    def test_the_viewer_branch_and_the_unknown_word_branch_match_the_table(self):
        _table, (labels, module), fallback, _home = parse_branches()
        # no word, a flag and the viewer's own words run the viewer; anything else goes to cli.py, which says
        # "unknown command" as it does on Windows
        self.assertEqual(labels, {'""', "-*", *cli.VIEWER_WORDS})
        self.assertEqual(module + ".__main__", cli.DEFAULT_MODULE)
        self.assertEqual(fallback, "agentgraph.cli")

    def test_the_verbs_reach_cli_py_from_the_shell_launcher(self):
        whole, some, moved, pointer = parse_verb_routes()
        # verbs that are not one-word commands go to cli.py whole
        self.assertEqual(whole, {verb for verb in cli.VERBS if verb not in cli.COMMANDS})
        # a verb that is also a command goes to cli.py for the words that run another command
        self.assertEqual(len(some), 1)
        verbs, words = some[0]
        expected = {verb for verb, table in cli.VERBS.items() if verb in cli.COMMANDS and any(table.values())}
        self.assertEqual(set(verbs.split("|")), expected)
        self.assertEqual(set(words.split("|")),
                         {word for verb in expected for word, target in cli.VERBS[verb].items() if target})
        # the same old names point to the same verbs, in the same words
        self.assertEqual(moved, cli.MOVED)
        self.assertEqual(pointer.replace("$1", "preset").replace("$2", "config"), cli.pointer("preset"))

    def test_each_command_runs_the_same_module_with_the_same_words(self):
        table, _default, _home = parse_launcher()
        for name, (module, shifted, extra) in table.items():
            with self.subTest(command=name):
                entry = cli.COMMANDS[name]
                self.assertEqual(entry[0], module)
                self.assertEqual(entry[1], shifted)
                self.assertEqual(tuple(entry[2]), extra)
                got = cli.resolve([name, "one", "--two"])
                words = ["one", "--two"] if shifted else [name, "one", "--two"]
                self.assertEqual(got, (module, [*extra, *words]))

    def test_every_module_exists(self):
        modules = {entry[0] for entry in cli.COMMANDS.values()} | {cli.DEFAULT_MODULE, cli.HOME_MODULE}
        for module in sorted(modules):
            with self.subTest(module=module):
                self.assertIsNotNone(importlib.util.find_spec(module))

    def test_resolve_edges_follow_the_script(self):
        self.assertEqual(cli.resolve([]), (cli.DEFAULT_MODULE, []))
        self.assertEqual(cli.resolve(["--json"]), (cli.DEFAULT_MODULE, ["--json"]))
        self.assertEqual(cli.resolve(["handoff", "x"]), (cli.DEFAULT_MODULE, ["handoff", "x"]))
        self.assertEqual(cli.resolve(["--home", "D", "record"]), (cli.HOME_MODULE, ["--home", "D", "record"]))
        # --home with fewer than three words is not the ledger form
        self.assertEqual(cli.resolve(["--home", "D"]), (cli.DEFAULT_MODULE, ["--home", "D"]))
        self.assertEqual(cli.resolve(["snapshot"]), ("agentgraph.snapshot_json", ["--no-activity-detail"]))

    def test_recipe_and_mark_are_routed(self):
        # `recipe` drops its word for agentgraph.recipes; `mark` keeps it, as the ledger's own subcommand
        self.assertEqual(cli.resolve(["recipe", "list"]), ("agentgraph.recipes", ["list"]))
        self.assertEqual(cli.resolve(["mark", "1", "--status", "superseded"]),
                         ("agentgraph.ledger", ["mark", "1", "--status", "superseded"]))
        table, _default, _home = parse_launcher()
        self.assertEqual(table["recipe"], ("agentgraph.recipes", True, ()))
        self.assertEqual(table["mark"], ("agentgraph.ledger", False, ()))

    def test_running_the_module_gives_the_command_its_own_help_and_status(self):
        env = dict(os.environ, PYTHONPATH=str(ROOT))
        done = subprocess.run([sys.executable, "-P", "-m", "agentgraph.cli", "check", "--help"],
                              capture_output=True, text=True, env=env, cwd=tempfile.gettempdir(), timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("usage", (done.stdout + done.stderr).lower())
        bad = subprocess.run([sys.executable, "-P", "-m", "agentgraph.cli", "check", "--no-such-flag"],
                             capture_output=True, text=True, env=env, cwd=tempfile.gettempdir(), timeout=60)
        self.assertNotEqual(bad.returncode, 0)


class HelpCommandTests(unittest.TestCase):
    def run_help(self, *args, environ=None):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = helpcli.main(list(args))
        return code, out.getvalue(), err.getvalue()

    def test_help_is_routed_by_both_launchers(self):
        table, _default, _home = parse_launcher()
        self.assertEqual(table["help"], ("agentgraph.helpcli", True, ()))
        self.assertEqual(cli.resolve(["help", "learning"]), ("agentgraph.helpcli", ["learning"]))

    def test_the_guide_groups_every_command_in_80_columns(self):
        code, text, err = self.run_help()
        self.assertEqual((code, err), (0, ""))
        for verb in cli.VERBS:  # the menu: the twelve verbs (tests/test_cli.py checks its shape)
            self.assertIn(f"  {verb} ", text)
        self.assertNotIn("\x1b", text)  # a captured stream is not a terminal
        for topic, title in (("views", "Live Views"), ("graphs", "Task Graphs"),
                             ("learning", "Self-Learning & Telemetry"), ("config", "Config & Tools")):
            code, group, err = self.run_help(topic)
            self.assertEqual((code, err), (0, ""))
            self.assertIn(title, group)
            self.assertTrue(all(len(line) <= 80 for line in group.splitlines()))
        listed = {name for _title, rows, _examples in helpcli.GROUPS.values() for name, _ in rows}
        self.assertEqual(set(cli.COMMANDS) - listed, {"help"})  # the guide itself
        self.assertTrue({"handoff", "node", "review-copy"} <= listed)  # the viewer's own subcommands

    def test_every_command_has_a_guide_entry_and_help_for_it(self):
        words = [name for name in cli.COMMANDS if name != "help" and not name.startswith("-")]
        words += ["handoff", "node", "review-copy"]
        for name in words:
            with self.subTest(command=name):
                code, text, err = self.run_help(name)
                self.assertEqual((code, err), (0, ""))
                # a verb prints its own words (or, with none, its own line); any other command finds its group
                self.assertTrue(f"  {name} " in text or name in cli.VERBS and text.startswith(f"{name} - "), text)
                self.assertTrue(all(len(line) <= 80 for line in text.splitlines()))

    def test_the_palette_has_no_green(self):
        for name in ("WARM", "DIM", "OK", "HOT"):
            parts = getattr(helpcli, name).split(";")
            if parts[-2:-1] != ["5"] or "38" not in parts:
                continue
            index = int(parts[-1])
            if index >= 232:
                continue
            self.assertGreaterEqual(index, 16, name)
            level = lambda n: (0, 95, 135, 175, 215, 255)[n]
            red, green, blue = level((index - 16) // 36), level((index - 16) // 6 % 6), level((index - 16) % 6)
            self.assertFalse(green > red + 16 and green > blue + 16, f"{name} is xterm {index}: green")
        self.assertNotIn("108", helpcli.OK.split(";"))

    def test_a_topic_prints_one_group_with_examples(self):
        for topic, title, example in (("views", "Live Views", "agentgraph serve"),
                                      ("graphs", "Task Graphs", "agentgraph status --task"),
                                      ("learning", "Self-Learning & Telemetry", "agentgraph harvest --status"),
                                      ("config", "Config & Tools", "agentgraph preset show")):
            with self.subTest(topic=topic):
                code, text, _ = self.run_help(topic)
                self.assertEqual(code, 0)
                self.assertIn(title, text)
                self.assertIn(example, text)
                self.assertNotIn("Config & Tools" if topic != "config" else "Live Views", text)
        self.assertIn("Task Graphs", self.run_help("status")[1])  # a command name finds its group

    def test_an_unknown_topic_exits_2_with_a_hint(self):
        code, out, err = self.run_help("nope")
        self.assertEqual((code, out), (2, ""))
        self.assertIn("unknown topic", err)
        self.assertIn("views", err)
        self.assertEqual(self.run_help("views", "extra")[0], 2)

    def test_colour_needs_a_terminal_and_no_no_color(self):
        class Tty(io.StringIO):
            def isatty(self):
                return True
        with mock.patch.object(helpcli.os, "name", "posix"):  # Windows also asks the console (test_portable_windows)
            self.assertTrue(helpcli.use_color(Tty(), {}))
        self.assertFalse(helpcli.use_color(Tty(), {"NO_COLOR": "1"}))
        self.assertFalse(helpcli.use_color(io.StringIO(), {}))
        self.assertIn("\x1b[", helpcli.render(None, color=True))
        self.assertNotIn("\x1b", helpcli.render("views", color=False))

    def test_bars_are_unicode_on_utf8_and_ascii_otherwise(self):
        self.assertEqual(helpcli.bar(5, 10), "#####.....")
        self.assertEqual(helpcli.bar(5, 10, unicode=True), "█████░░░░░")
        self.assertEqual(helpcli.bar(1, 100), "#.........")  # started is never empty
        self.assertEqual(helpcli.bar(99, 100), "#########.")  # unfinished is never full
        self.assertEqual(helpcli.bar(0, 0), "..........")
        self.assertEqual(helpcli.bar(9, 3), "##########")
        utf8 = io.TextIOWrapper(io.BytesIO(), encoding="utf-8")
        self.assertTrue(helpcli.use_unicode(utf8))
        self.assertFalse(helpcli.use_unicode(io.StringIO()))

    def test_running_the_launcher_prints_the_guide(self):
        env = dict(os.environ, PYTHONPATH=str(ROOT))
        done = subprocess.run([sys.executable, "-P", "-m", "agentgraph.cli", "help", "learning"],
                              capture_output=True, text=True, env=env, cwd=tempfile.gettempdir(), timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("harvest", done.stdout)


@unittest.skipIf(os.name == "nt", "compares with the sh launcher")
class SameAsShellTests(unittest.TestCase):
    def test_check_help_matches_the_shell_launcher(self):
        env = dict(os.environ, PYTHONPATH=str(ROOT))
        cwd = tempfile.gettempdir()
        sh = subprocess.run([str(ROOT / "bin" / "agentgraph"), "spend", "--help"],
                            capture_output=True, text=True, env=env, cwd=cwd, timeout=60)
        py = subprocess.run([sys.executable, "-P", "-m", "agentgraph.cli", "spend", "--help"],
                            capture_output=True, text=True, env=env, cwd=cwd, timeout=60)
        self.assertEqual((sh.returncode, sh.stdout, sh.stderr), (py.returncode, py.stdout, py.stderr))

    def test_verbs_and_an_unknown_command_match_the_shell_launcher(self):
        env = dict(os.environ, PYTHONPATH=str(ROOT))
        cwd = tempfile.gettempdir()
        for words in (["learn", "signals", "--help"], ["graph", "check", "--help"], ["structure", "team", "--help"],
                      ["config", "paths", "--help"], ["run"], ["run", "lop"], ["notacommand"], ["help", "graph"]):
            with self.subTest(words=words):
                sh = subprocess.run([str(ROOT / "bin" / "agentgraph"), *words],
                                    capture_output=True, text=True, env=env, cwd=cwd, timeout=60)
                py = subprocess.run([sys.executable, "-P", "-m", "agentgraph.cli", *words],
                                    capture_output=True, text=True, env=env, cwd=cwd, timeout=60)
                self.assertEqual((sh.returncode, sh.stdout, sh.stderr), (py.returncode, py.stdout, py.stderr))


class WindowsFilesTests(unittest.TestCase):
    def read(self, *parts):
        return (ROOT.joinpath(*parts)).read_bytes().decode()

    def test_cmd_files_are_small_and_use_crlf(self):
        for parts in (("bin", "_python.cmd"), ("bin", "agentgraph.cmd"), ("install.cmd",)):
            with self.subTest(file=parts[-1]):
                text = self.read(*parts)
                self.assertTrue(text.replace("\r\n", "").count("\n") == 0, "every line ends with CRLF")
                self.assertLess(text.count("\r\n"), 20)

    def test_launcher_hands_over_to_the_python_table(self):
        text = self.read("bin", "agentgraph.cmd")
        self.assertIn("-P -m agentgraph.cli %*", text)
        self.assertIn("_python.cmd", text)
        self.assertIn("PYTHONPATH", text)

    def test_python_picker_asks_for_3_11_and_tries_py_then_python(self):
        text = self.read("bin", "_python.cmd")
        self.assertIn("(3, 11)", text)
        self.assertLess(text.index("py -3 -c"), text.index("python -c"))
        self.assertIn("AGENTGRAPH_PYTHON", text)

    def test_a_given_python_has_its_quotes_stripped_and_gets_the_same_version_check(self):
        text = self.read("bin", "_python.cmd")
        lines = text.split("\r\n")
        self.assertIn('%AGENTGRAPH_PYTHON:"=%', text)
        given = [i for i, line in enumerate(lines) if "AGENTGRAPH_CHOSEN%\" -c" in line]
        self.assertEqual(len(given), 1)
        self.assertIn("(3, 11)", lines[given[0]])
        # the answer is only set when that check passes, and is quoted exactly once
        self.assertIn('if not errorlevel 1 set "AGENTGRAPH_PY="%AGENTGRAPH_CHOSEN%""', lines[given[0] + 1])
        # a Python that is too old leaves AGENTGRAPH_PY empty (the launcher then prints its message), never falls through
        self.assertTrue(any(line.strip() == "exit /b 0" for line in lines[given[0] + 2:lines.index(":probe")]))
        self.assertEqual(text.count("(3, 11)"), 3)

    def test_install_cmd_runs_the_installer_front_door(self):
        text = self.read("install.cmd")
        self.assertIn("-P -m agentgraph.installcli %*", text)
        self.assertIn("bin\\_python.cmd", text)
        self.assertTrue((ROOT / "agentgraph" / "installcli.py").is_file())

    def test_gitattributes_keep_scripts_byte_stable(self):
        text = self.read(".gitattributes")
        self.assertIn("*.sh text eol=lf", text)
        self.assertIn("*.cmd text eol=crlf", text)
        self.assertIn("bin/agentgraph text eol=lf", text)


class InstallListTests(unittest.TestCase):
    def test_the_python_list_is_the_one_install_sh_uses(self):
        text = (ROOT / "commands" / ".toolkit.sh").read_text(encoding="utf-8")
        body = re.search(r"toolkit_commands\(\) \{\n\s+printf '%s\\n' (.*)\n\}", text).group(1)
        self.assertEqual(tuple(body.split()), installer.TOOLKIT_COMMANDS)

    def test_every_listed_command_has_a_file_and_no_file_is_missing_from_the_list(self):
        files = sorted(path.stem for path in (ROOT / "commands").glob("*.md"))
        self.assertEqual(files, sorted(installer.TOOLKIT_COMMANDS))


class InstallCliTests(unittest.TestCase):
    def test_target_folder_follows_install_sh(self):
        self.assertEqual(installcli.target_folder({"OPENCODE_CONFIG_DIR": "X"}, "H"), Path("X"))
        self.assertEqual(installcli.target_folder({}, "H"), Path("H") / ".config" / "opencode")
        self.assertEqual(installcli.target_folder({"OPENCODE_CONFIG_DIR": ""}, "H"), Path("H") / ".config" / "opencode")

    def test_both_front_doors_take_the_same_options(self):
        text = (ROOT / "install.sh").read_text(encoding="utf-8")
        sh_usage = re.search(r'echo "usage: sh install\.sh (.*)" >&2', text).group(1)
        self.assertEqual(sh_usage, installcli.USAGE.split("install.cmd ", 1)[1])
        cmd = (ROOT / "install.cmd").read_text(encoding="utf-8")
        for flag in re.findall(r"--[a-z-]+", sh_usage):
            self.assertIn(flag, cmd)

    def test_with_plugins_goes_with_an_install_only(self):
        for args in (["--with-plugins", "--list-backups"], ["--restore", "x", "--with-plugins"]):
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(installcli.main(args, env={}, home="H"), 2)
            self.assertIn("usage: install.cmd", err.getvalue())

    def test_bad_option_prints_usage_and_exits_2(self):
        err = io.StringIO()
        with redirect_stderr(err):
            code = installcli.main(["--nonsense"], env={}, home="H")
        self.assertEqual(code, 2)
        self.assertIn("usage: install.cmd", err.getvalue())

    def test_dry_run_into_a_scratch_folder_writes_nothing(self):
        with tempfile.TemporaryDirectory() as base:
            target = Path(base) / "cfg"
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                code = installcli.main(["--dry-run"], env={"OPENCODE_CONFIG_DIR": str(target)}, home=base)
            self.assertEqual(code, 0, err.getvalue())
            self.assertFalse((target / "commands").exists())

    def test_install_into_a_scratch_folder_puts_the_commands_there(self):
        with tempfile.TemporaryDirectory() as base:
            target = Path(base) / "cfg"
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                code = installcli.main([], env={"OPENCODE_CONFIG_DIR": str(target)}, home=base)
            self.assertEqual(code, 0)
            for name in installer.TOOLKIT_COMMANDS:
                self.assertTrue((target / "commands" / f"{name}.md").is_file(), name)


if __name__ == "__main__":
    unittest.main()
