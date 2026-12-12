"""The twelve verbs: every one-word command keeps working and its two-word form runs exactly the same thing.

Each command runs as a real process, through `python -P -m agentgraph.cli` (what `bin/agentgraph.cmd` runs on Windows)
and, off Windows, through the `bin/agentgraph` shell script, with a scratch HOME, config folder and working folder:
never the user's config or data. `--help` is the harmless form for most words; a few real reads use the toolkit's own
structure folder or the built-in demo chat."""
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

from agentgraph import cli, helpcli

ROOT = Path(__file__).resolve().parent.parent
SHELL = ROOT / "bin" / "agentgraph"
POSIX = os.name != "nt"


def scratch_env(base: Path) -> dict:
    """A small environment: the scratch HOME and config folder, the checkout on PYTHONPATH, nothing of the user's."""
    path = os.environ.get("PATH", "")
    if POSIX:  # the shell launcher runs `python3`: let it be the interpreter running these tests
        (base / "bin").mkdir(exist_ok=True)
        if not (base / "bin" / "python3").exists():
            os.symlink(sys.executable, base / "bin" / "python3")
        path = str(base / "bin") + os.pathsep + path
    env = {"PATH": path, "PYTHONPATH": str(ROOT), "HOME": str(base), "USERPROFILE": str(base),
           "OPENCODE_CONFIG_DIR": str(base / "cfg"), "XDG_CONFIG_HOME": str(base / "xdg-config"),
           "XDG_DATA_HOME": str(base / "xdg-data"), "XDG_STATE_HOME": str(base / "xdg-state"),
           "XDG_CACHE_HOME": str(base / "xdg-cache"), "TMPDIR": str(base), "TEMP": str(base), "TMP": str(base),
           "LANG": "C.UTF-8", "PYTHONIOENCODING": "utf-8"}
    for name in ("SYSTEMROOT", "SystemRoot", "COMSPEC", "PATHEXT", "WINDIR"):  # Windows needs these to start Python
        if name in os.environ:
            env[name] = os.environ[name]
    return env


class Scratch:
    """One scratch folder for the whole module, removed at the end."""
    base: Path
    env: dict


def setUpModule():
    Scratch.base = Path(tempfile.mkdtemp(prefix="agentgraph-cli-"))
    (Scratch.base / "cfg").mkdir()
    (Scratch.base / "work").mkdir()
    Scratch.env = scratch_env(Scratch.base)


def tearDownModule():
    shutil.rmtree(Scratch.base, ignore_errors=True)


def launchers() -> list[str]:
    return ["cli", "sh"] if POSIX else ["cli"]


def command(launcher: str, words) -> list[str]:
    if launcher == "sh":
        return [str(SHELL), *words]
    return [sys.executable, "-P", "-m", "agentgraph.cli", *words]


def run(words, launcher: str = "cli", env: dict | None = None):
    done = subprocess.run(command(launcher, words), capture_output=True, text=True, encoding="utf-8",
                          stdin=subprocess.DEVNULL, env=env or Scratch.env, cwd=Scratch.base / "work", timeout=120)
    return done.returncode, done.stdout, done.stderr


def run_with_tty_stderr(words, launcher: str = "cli"):
    """(exit, stdout, stderr) with stderr a pseudo-terminal, as a person's terminal is; stdout stays a pipe. The test
    keeps its own copy of the terminal's other end open until it has read everything (macOS drops what is unread once
    every copy is closed)."""
    import pty
    master, slave = pty.openpty()
    err = b""
    try:
        process = subprocess.Popen(command(launcher, words), stdout=subprocess.PIPE, stderr=slave,
                                   stdin=subprocess.DEVNULL, env=Scratch.env, cwd=Scratch.base / "work")
        try:
            out = process.stdout.read()
            process.wait(timeout=120)
        finally:
            process.stdout.close()
            if process.poll() is None:
                process.kill()
                process.wait()
        while select.select([master], [], [], 0.3)[0]:
            chunk = os.read(master, 65536)
            if not chunk:
                break
            err += chunk
    finally:
        os.close(slave)
        os.close(master)
    return process.returncode, out.decode("utf-8"), err.decode("utf-8").replace("\r\n", "\n")


def pairs():
    """(verb, word) for every word under a verb that runs a one-word command (`learn signals` -> `signals`)."""
    return [(verb, word) for verb, words in cli.VERBS.items() for word, target in words.items()
            if target and target not in cli.VERB_ONLY]


def in_parallel(jobs):
    with ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(lambda job: job(), jobs))


class TableTests(unittest.TestCase):
    def test_twelve_verbs_and_every_one_word_command_sits_under_one(self):
        self.assertEqual(list(cli.VERBS), ["graph", "run", "structure", "learn", "cost", "view", "config", "install",
                                           "doctor", "mcp", "claude", "bench"])
        under = {target or word for words in cli.VERBS.values() for word, target in words.items()}
        # each one-word command is a verb or runs under one; `help` is the guide itself
        self.assertEqual(set(cli.COMMANDS) - under - set(cli.VERBS), {"help"})
        self.assertTrue(set(cli.VIEWER_WORDS) <= under)

    def test_the_two_word_form_resolves_to_the_one_word_form(self):
        for verb, word in pairs():
            with self.subTest(verb=verb, word=word):
                target = cli.VERBS[verb][word]
                self.assertEqual(cli.resolve([verb, word, "x", "--json"]), cli.resolve([target, "x", "--json"]))

    def test_words_a_verb_command_owns_go_to_that_command(self):
        self.assertEqual(cli.resolve(["graph", "ready", "T"]), ("agentgraph.graphedit", ["ready", "T"]))
        self.assertEqual(cli.resolve(["graph", "set", "T", "N"]), ("agentgraph.graphedit", ["set", "T", "N"]))
        self.assertEqual(cli.resolve(["graph", "event", "T", "k"]), ("agentgraph.graphedit", ["event", "T", "k"]))
        self.assertEqual(cli.resolve(["graph"]), ("agentgraph.graphedit", []))
        self.assertEqual(cli.resolve(["structure", "flows", "--json"]), ("agentgraph.structure", ["flows", "--json"]))
        self.assertEqual(cli.resolve(["structure", "flow", "add", "a", "b"]), cli.resolve(["flow", "add", "a", "b"]))
        self.assertEqual(cli.resolve(["structure", "team", "list"]), ("agentgraph.teams", ["list"]))
        self.assertEqual(cli.resolve(["cost", "--trend"]), ("agentgraph.cost", ["--trend"]))
        self.assertEqual(cli.resolve(["cost", "cost", "--trend"]), ("agentgraph.cost", ["--trend"]))
        self.assertEqual(cli.resolve(["config", "paths", "show"]), ("agentgraph.paths", ["show"]))
        self.assertEqual(cli.resolve(["config", "policy", "check"]), ("agentgraph.policygen", ["check"]))
        self.assertEqual(cli.resolve(["install", "--dry-run"]), ("agentgraph.installcli", ["--dry-run"]))
        self.assertEqual(cli.resolve(["doctor", "--json"]), ("agentgraph.doctor", ["--json"]))
        self.assertEqual(cli.resolve(["graph", "node", "status"]), (cli.DEFAULT_MODULE, ["node", "status"]))

    def test_view_alone_or_with_a_flag_is_the_viewer(self):
        self.assertEqual(cli.resolve(["view"]), (cli.DEFAULT_MODULE, []))
        self.assertEqual(cli.resolve(["view", "--task", "X"]), (cli.DEFAULT_MODULE, ["--task", "X"]))
        self.assertEqual(cli.resolve(["view", "--help"]), (cli.DEFAULT_MODULE, ["--help"]))
        self.assertEqual(cli.resolve(["--task", "X"]), (cli.DEFAULT_MODULE, ["--task", "X"]))

    def test_unknowns_and_bare_verbs_go_to_the_guide(self):
        self.assertEqual(cli.resolve(["notacommand"]), (cli.HELP_MODULE, ["--unknown", "notacommand"]))
        self.assertEqual(cli.resolve(["run"]), (cli.HELP_MODULE, ["--verb", "run"]))
        self.assertEqual(cli.resolve(["run", "--help"]), (cli.HELP_MODULE, ["run"]))
        self.assertEqual(cli.resolve(["run", "nope"]), (cli.HELP_MODULE, ["--unknown-word", "run", "nope"]))
        self.assertEqual(cli.resolve(["view", "nope"]), (cli.HELP_MODULE, ["--unknown-word", "view", "nope"]))

    def test_primary_names_never_point_and_the_rest_do(self):
        self.assertFalse(cli.PRIMARY & set(cli.MOVED))
        self.assertFalse(set(cli.VERBS) & set(cli.MOVED))
        for name in ("record", "check", "cost", "improve", "signals", "improved", "route", "model", "feedback",
                     "graph", "structure", "flow", "skills", "sidechat", "handoff", "harvest", "chat", "loop",
                     "snapshot", "node", "review-copy"):
            self.assertIn(name, cli.PRIMARY)
        self.assertEqual(cli.MOVED["spend"], "cost")
        self.assertEqual(cli.pointer("preset"), "agentgraph: 'preset' is now 'agentgraph config preset'")


class SameOutputTests(unittest.TestCase):
    def test_graph_ready_through_both_launchers(self):
        with tempfile.TemporaryDirectory(dir=Scratch.base) as folder:
            path = Path(folder) / "demo.json"
            path.write_text(json.dumps({"task": "demo", "goal": "demo", "created": 1, "updated": 2, "status": "running",
                                        "nodes": [{"id": "r", "type": "research", "agent": "explorer", "status": "pending",
                                                   "goal": "private", "done_when": "private"}]}))
            for launcher in launchers():
                args = ["graph", "ready", "demo", "--dir", folder]
                code, out, err = run(args + ["--json"], launcher)
                self.assertEqual((code, err), (0, ""))
                self.assertEqual(json.loads(out)["ready"], ["r"])
                self.assertNotIn("private", out)
                self.assertIn("dispatch", run(args, launcher)[1])
                self.assertEqual(run(["graph", "ready", "absent", "--dir", folder], launcher)[0], 2)
            self.assertEqual(list(path.parent.iterdir()), [path])

    def assert_same(self, old, new):
        for launcher in launchers():
            first, second = in_parallel([lambda: run(old, launcher), lambda: run(new, launcher)])
            with self.subTest(launcher=launcher, old=" ".join(old), new=" ".join(new)):
                self.assertEqual(first[:2], second[:2])  # exit code and stdout, byte for byte
                self.assertNotIn("is now", first[2] + second[2])  # stderr is a pipe: no pointer

    def test_every_word_help_is_the_same_in_both_forms(self):
        jobs, labels = [], []
        for verb, word in pairs():
            target = cli.VERBS[verb][word]
            for launcher in launchers():
                labels.append((launcher, verb, word))
                jobs.append(lambda t=target, l=launcher: run([t, "--help"], l))
                jobs.append(lambda v=verb, w=word, l=launcher: run([v, w, "--help"], l))
        results = in_parallel(jobs)
        for index, (launcher, verb, word) in enumerate(labels):
            old, new = results[2 * index], results[2 * index + 1]
            with self.subTest(launcher=launcher, verb=verb, word=word):
                self.assertEqual(old[:2], new[:2])
                self.assertNotIn("is now", old[2] + new[2])
                self.assertNotIn("unknown command", old[2] + new[2])
                self.assertTrue(old[1] or old[2])

    def test_verb_only_words_run_their_module(self):
        for word, (module, _drop, _before) in cli.VERB_ONLY.items():
            for launcher in launchers():
                with self.subTest(word=word, launcher=launcher):
                    self.assertEqual(run(["config", word, "--help"], launcher), run_module(module, "--help"))

    def test_real_reads_are_the_same_in_both_forms(self):
        self.assert_same(["route", "--json"], ["config", "route", "--json"])
        self.assert_same(["chat", "--demo", "--session", "ses_root", "--limit", "3"],
                         ["view", "chat", "--demo", "--session", "ses_root", "--limit", "3"])
        self.assert_same(["structure", "flows", "--json"], ["structure", "flows", "--json"])
        self.assert_same(["status", "--task", "none"], ["graph", "status", "--task", "none"])

    def test_the_viewer_help_is_unchanged(self):
        expected = subprocess.run([sys.executable, "-P", "-m", "agentgraph", "--help"], capture_output=True, text=True,
                                  encoding="utf-8", env=Scratch.env, cwd=Scratch.base / "work", timeout=120)
        for launcher in launchers():
            for words in (["--help"], ["view", "--help"]):
                with self.subTest(launcher=launcher, words=words):
                    self.assertEqual(run(words, launcher), (expected.returncode, expected.stdout, expected.stderr))

    def test_a_verb_command_alone_behaves_as_before(self):
        for launcher in launchers():
            code, out, err = run(["graph"], launcher)
            self.assertEqual((code, out), (2, ""))
            self.assertIn("usage: agentgraph graph", err)


@unittest.skipUnless(POSIX, "a pseudo-terminal needs a POSIX system")
class PointerTests(unittest.TestCase):
    def test_a_moved_name_points_to_its_verb_on_a_terminal_only(self):
        for launcher in launchers():
            for word, verb in sorted(cli.MOVED.items()):
                with self.subTest(launcher=launcher, word=word):
                    code, out, err = run_with_tty_stderr([word, "--help"], launcher)
                    self.assertIn(f"agentgraph: '{word}' is now 'agentgraph {verb} {word}'\n", err)
                    self.assertEqual(err.count("is now"), 1)
                    piped = run([word, "--help"], launcher)
                    self.assertEqual((code, out), piped[:2])  # stdout is the same with or without the pointer
                    self.assertNotIn("is now", piped[2])

    def test_primary_names_verbs_and_two_word_forms_never_point(self):
        words = [[name, "--help"] for name in sorted(cli.PRIMARY)] + [["help"], ["config", "preset", "--help"],
                                                                      ["run", "cases", "--help"]]
        for launcher in launchers():
            for argv in words:
                with self.subTest(launcher=launcher, argv=argv):
                    _code, _out, err = run_with_tty_stderr(argv, launcher)
                    self.assertNotIn("is now", err)


class UnknownCommandTests(unittest.TestCase):
    def test_an_unknown_command_says_so_and_exits_2(self):
        for launcher in launchers():
            with self.subTest(launcher=launcher):
                code, out, err = run(["notacommand"], launcher)
                self.assertEqual((code, out), (2, ""))
                self.assertTrue(err.startswith("agentgraph: unknown command 'notacommand'"), err)
                self.assertIn("run 'agentgraph help' for the list", err)
                self.assertNotIn("usage:", err)
                self.assertNotIn("did you mean", err)

    def test_a_near_name_is_suggested(self):
        for launcher in launchers():
            code, out, err = run(["stauts", "--task", "x"], launcher)
            self.assertEqual((code, out), (2, ""))
            self.assertIn("unknown command 'stauts'; did you mean 'status'?", err)
            code, out, err = run(["confg"], launcher)
            self.assertIn("did you mean 'config'?", err)

    def test_an_unknown_word_under_a_verb_exits_2(self):
        for launcher in launchers():
            code, out, err = run(["run", "lop"], launcher)
            self.assertEqual((code, out), (2, ""))
            self.assertIn("agentgraph run: unknown word 'lop'; did you mean 'loop'?", err)
            self.assertIn("run 'agentgraph help run' for the list", err)


class HelpTests(unittest.TestCase):
    def test_help_lists_the_twelve_verbs_in_40_lines_and_80_columns(self):
        for launcher in launchers():
            code, out, err = run(["help"], launcher)
            self.assertEqual((code, err), (0, ""))
            lines = out.splitlines()
            self.assertLessEqual(len(lines), 40)
            self.assertTrue(all(len(line) <= 80 for line in lines), max(lines, key=len))
            for verb in cli.VERBS:
                self.assertTrue(any(line.startswith(f"  {verb} ") for line in lines), verb)
            for verb, words in cli.VERBS.items():
                if words:
                    self.assertIn("    " + " ".join(words), lines)

    def test_help_help_is_the_menu(self):
        for launcher in launchers():
            with self.subTest(launcher=launcher):
                self.assertEqual(run(["help", "help"], launcher), run(["help"], launcher))
                self.assertEqual(run(["help", "help"], launcher)[0], 0)

    def test_help_for_each_verb_lists_its_words(self):
        for verb, words in cli.VERBS.items():
            with self.subTest(verb=verb):
                code, out, err = run(["help", verb])
                self.assertEqual((code, err), (0, ""))
                self.assertTrue(all(len(line) <= 80 for line in out.splitlines()))
                for word in words:
                    self.assertIn(f"  {word} ", out)
                    self.assertTrue(helpcli._describe(word), word)

    def test_a_verb_that_needs_a_word_lists_them_on_stderr_and_exits_2(self):
        for launcher in launchers():
            for verb in ("run", "learn", "config"):
                with self.subTest(launcher=launcher, verb=verb):
                    code, out, err = run([verb], launcher)
                    self.assertEqual((code, out), (2, ""))
                    self.assertIn(f"usage: agentgraph {verb} WORD", err)
                    code, out, err = run([verb, "--help"], launcher)
                    self.assertEqual((code, err), (0, ""))
                    self.assertIn(f"usage: agentgraph {verb} WORD", out)

    def test_the_old_topics_still_work(self):
        for topic, title in (("views", "Live Views"), ("graphs", "Task Graphs"),
                             ("learning", "Self-Learning & Telemetry"), ("config", "Config & Tools"),
                             ("tools", "Config & Tools"), ("graph", "Task Graphs"), ("status", "Task Graphs")):
            with self.subTest(topic=topic):
                code, out, _err = run(["help", topic])
                self.assertEqual(code, 0)
                self.assertIn(title, out)


class RoutedVerbTests(unittest.TestCase):
    def test_doctor_is_routed(self):
        for launcher in launchers():
            with self.subTest(launcher=launcher):
                code, out, _err = run(["doctor", "--json"], launcher)
                self.assertIn(code, (0, 1))
                document = json.loads(out)
                self.assertIn("checks", document)
                self.assertEqual(run(["doctor", "--help"], launcher)[:2],
                                 run_module("agentgraph.doctor", "--help")[:2])

    def test_install_dry_run_is_routed_and_writes_nothing(self):
        for launcher in launchers():
            with self.subTest(launcher=launcher), tempfile.TemporaryDirectory() as base:
                env = scratch_env(Path(base))
                # (the folder's resolved name: on Windows the temp folder may be given by its 8.3 short name, and the program says the long one)
                target = Path(os.path.realpath(base)) / "cfg"
                code, out, err = run(["install", "--dry-run"], launcher, env=env)
                self.assertEqual(code, 0, err)
                self.assertIn(str(target), out)
                self.assertFalse((target / "commands").exists())
                code, out, err = run(["install", "--nonsense"], launcher, env=env)
                self.assertEqual((code, out), (2, ""))
                self.assertIn("usage:", err)


def run_module(module, *args):
    done = subprocess.run([sys.executable, "-P", "-m", module, *args], capture_output=True, text=True,
                          encoding="utf-8", env=Scratch.env, cwd=Scratch.base / "work", timeout=120)
    return done.returncode, done.stdout, done.stderr


if __name__ == "__main__":
    unittest.main()
