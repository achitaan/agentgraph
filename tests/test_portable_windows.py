"""portable.tokenize also knows a Windows config folder: backslashes, forward slashes, JSON escapes. And the Windows
console and file system as the CLI meets them, with fakes so every system runs it: UTF-8 streams before a command
runs, colour only where the console takes ANSI, and a directory junction refused wherever a link is."""
import io
import os
import stat
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from agentgraph import cli, harvest, helpcli, installer, portable, winconsole

FOLDER = "C:\\Users\\NAME\\.config\\opencode"


class WindowsPathTests(unittest.TestCase):
    def test_both_spellings_become_the_token(self):
        text = ("run C:\\Users\\NAME\\.config\\opencode\\orchestration\\bin\\agentgraph.cmd and "
                "C:/Users/NAME/.config/opencode/orchestration/bin/agentgraph")
        out = portable.tokenize(text, [FOLDER], False)
        self.assertEqual(out, "run @OPENCODE_CONFIG_DIR@\\orchestration\\bin\\agentgraph.cmd and "
                              "@OPENCODE_CONFIG_DIR@/orchestration/bin/agentgraph")

    def test_json_escaped_path(self):
        text = '"C:\\\\Users\\\\NAME\\\\.config\\\\opencode\\\\orchestration\\\\bin\\\\agentgraph.cmd review-copy *"'
        out = portable.tokenize(text, [FOLDER], True)
        self.assertEqual(out, '"@OPENCODE_CONFIG_DIR@\\\\orchestration\\\\bin\\\\agentgraph.cmd review-copy *"')

    def test_a_longer_folder_name_is_left_alone(self):
        text = "C:\\Users\\NAME\\.config\\opencode-old\\x"
        self.assertEqual(portable.tokenize(text, [FOLDER], False), text)

    def test_trailing_separator_and_posix_unchanged(self):
        self.assertEqual(portable.tokenize("C:\\Users\\NAME\\.config\\opencode\\x", [FOLDER + "\\"], False),
                         "@OPENCODE_CONFIG_DIR@\\x")
        # a backslash inside a POSIX folder name is not a Windows path: no "/" spelling is invented
        self.assertEqual(portable.tokenize("/h/a/b", ["/h/a\\b"], False), "/h/a/b")


class LauncherStreamTests(unittest.TestCase):
    def run_cli(self, name):
        calls = []
        with mock.patch.object(cli.sys, "argv", ["agentgraph"]), mock.patch.object(cli.os, "name", name), \
                mock.patch.object(winconsole, "utf8_streams", side_effect=lambda: calls.append("utf8")), \
                mock.patch.object(cli.runpy, "run_module", side_effect=lambda module, **kw: calls.append(module)):
            self.assertEqual(cli.main(["status", "--task", "t"]), 0)
        return calls

    def test_every_command_gets_utf8_streams_first_on_windows_only(self):
        self.assertEqual(self.run_cli("nt"), ["utf8", "agentgraph.status"])
        self.assertEqual(self.run_cli("posix"), ["agentgraph.status"])

    def test_a_failing_reconfigure_still_runs_the_command(self):
        with mock.patch.object(cli.sys, "argv", ["agentgraph"]), mock.patch.object(cli.os, "name", "nt"), \
                mock.patch.object(winconsole, "utf8_streams", side_effect=OSError("closed")), \
                mock.patch.object(cli.runpy, "run_module") as run:
            self.assertEqual(cli.main(["cost"]), 0)
        run.assert_called_once()


class Tty(io.StringIO):
    def isatty(self):
        return True


class FakeConsole:
    """winconsole's console calls: stdout's mode is `mode` (None: no console), and SetConsoleMode works when `settable`."""

    def __init__(self, mode, settable):
        self.mode, self.settable, self.set = mode, settable, []

    def std_handle(self, which):
        return 7

    def get_mode(self, handle):
        return self.mode

    def set_mode(self, handle, mode):
        self.set.append(mode)
        if self.settable:
            self.mode = mode
        return self.settable


class ColourTests(unittest.TestCase):
    VT = winconsole.ENABLE_VIRTUAL_TERMINAL_PROCESSING

    def colour(self, console, environ=None, stream=None):
        with mock.patch.object(helpcli.os, "name", "nt"):
            return helpcli.use_color(Tty() if stream is None else stream, environ or {}, console=console)

    def test_a_classic_console_without_ansi_gets_no_colour(self):
        old = FakeConsole(0x3, settable=False)
        self.assertFalse(self.colour(old))
        self.assertEqual(old.set, [0x3 | self.VT])  # it was asked to switch ANSI on, and refused
        self.assertFalse(self.colour(FakeConsole(None, settable=False)))  # stdout is no console at all
        self.assertFalse(self.colour(None))

    def test_a_console_that_takes_ansi_gets_colour(self):
        self.assertTrue(self.colour(FakeConsole(0x3, settable=True)))
        already = FakeConsole(0x3 | self.VT, settable=False)
        self.assertTrue(self.colour(already))
        self.assertEqual(already.set, [])  # on already: nothing changed

    def test_no_color_and_a_pipe_still_win(self):
        able = FakeConsole(0x3, settable=True)
        self.assertFalse(self.colour(able, {"NO_COLOR": "1"}))
        self.assertFalse(self.colour(able, stream=io.StringIO()))
        self.assertEqual(able.set, [])  # the console is not even asked

    def test_posix_is_unchanged(self):
        with mock.patch.object(helpcli.os, "name", "posix"):
            self.assertTrue(helpcli.use_color(Tty(), {}, console=FakeConsole(None, settable=False)))
            self.assertFalse(helpcli.use_color(Tty(), {"NO_COLOR": "1"}))

    def test_the_real_console_is_asked_once_and_put_back_at_exit(self):
        self.addCleanup(setattr, helpcli, "_VT", helpcli._VT)
        helpcli._VT = None
        console = FakeConsole(0x3, settable=True)
        with mock.patch.object(winconsole, "load_console", return_value=console) as load, \
                mock.patch("atexit.register") as register, mock.patch.object(helpcli.os, "name", "nt"):
            self.assertTrue(helpcli.use_color(Tty(), {}))
            self.assertTrue(helpcli.use_color(Tty(), {}))
        load.assert_called_once()
        register.assert_called_once()
        restore, target, state = register.call_args.args
        self.assertIs(restore, winconsole.restore)
        self.assertIs(target, console)
        restore(target, state)
        self.assertEqual(console.mode, 0x3)  # the mode the console had


# A Windows directory junction as lstat reports it: a folder with FILE_ATTRIBUTE_REPARSE_POINT (0x400) and the mount
# point tag. DirEntry.is_dir(follow_symlinks=False) and Path.is_symlink() both miss it.
DIRECTORY, REPARSE, MOUNT_POINT, CLOUD = 0x10, 0x400, 0xA0000003, 0x9000001A


def reparse_stat(real, tag=MOUNT_POINT):
    return types.SimpleNamespace(st_mode=real.st_mode, st_mtime=real.st_mtime, st_size=real.st_size,
                                 st_file_attributes=DIRECTORY | REPARSE, st_reparse_tag=tag)


class Entry:
    """A scandir entry whose own lstat is that of a junction, as Windows reports it."""

    def __init__(self, entry, tag):
        self._entry, self._tag = entry, tag
        self.name, self.path = entry.name, entry.path

    def is_dir(self, *, follow_symlinks=True):
        return True

    def is_file(self, *, follow_symlinks=True):
        return False

    def stat(self, *, follow_symlinks=True):
        return reparse_stat(self._entry.stat(follow_symlinks=False), self._tag)


class JunctionTests(unittest.TestCase):
    UUID = "0123abcd-0000-4000-8000-000000000001"
    NOW = 1_800_000_000.0

    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.claude = self.dir / "claude"
        for folder, index in (("plain", 1), ("junction", 2), ("cloud", 3)):
            path = self.claude / "projects" / folder / f"{self.UUID[:-1]}{index}.jsonl"
            path.parent.mkdir(parents=True)
            path.write_text("{}\n")
            os.utime(path, (self.NOW - 3600, self.NOW - 3600))

    def scandir_with(self, junctions):
        real = os.scandir

        class Listing:
            def __init__(self, path):
                self._it = real(path)

            def __enter__(self):
                return (Entry(item, junctions[item.name]) if item.name in junctions else item for item in self._it)

            def __exit__(self, *exc):
                self._it.close()

        return mock.patch.object(harvest.os, "scandir", side_effect=Listing)

    def found(self):
        return sorted(folder for _, _, folder, _ in harvest._claude_files(self.claude, 0, self.NOW))

    def test_harvest_never_follows_a_junctioned_project_folder(self):
        self.assertEqual(self.found(), ["cloud", "junction", "plain"])
        with self.scandir_with({"junction": MOUNT_POINT, "cloud": CLOUD}):
            self.assertEqual(self.found(), ["cloud", "plain"])  # a cloud-files placeholder is no link

    def test_harvest_reads_nothing_when_the_projects_folder_is_a_junction(self):
        projects = str(self.claude / "projects")
        real = os.lstat

        def lstat(path, *args, **kw):
            info = real(path, *args, **kw)
            return reparse_stat(info) if os.fspath(path) == projects else info

        with mock.patch.object(harvest.os, "lstat", side_effect=lstat):
            self.assertEqual(self.found(), [])

    def test_installer_refuses_a_junction_in_the_path(self):
        target = self.dir / "config"
        (target / "agents").mkdir(parents=True)
        dst = target / "agents" / "x.md"
        installer.no_links(dst, target)  # plain folders: accepted
        junction = str(target / "agents")
        real = os.lstat

        def lstat(path, *args, **kw):
            info = real(path, *args, **kw)
            return reparse_stat(info) if os.fspath(path) == junction else info

        with mock.patch.object(installer.os, "lstat", side_effect=lstat):
            self.assertFalse((target / "agents").is_symlink())  # what the old check asked
            with self.assertRaisesRegex(installer.InstallError, "refusing symlink"):
                installer.no_links(dst, target)
            self.assertTrue(installer.is_link(target / "agents"))
            self.assertFalse(installer.is_link(target / "missing"))

    def junction_lstat(self, *junctions):
        real, linked = os.lstat, {str(path) for path in junctions}

        def lstat(path, *args, **kw):
            info = real(path, *args, **kw)
            return reparse_stat(info) if os.fspath(path) in linked else info

        return mock.patch.object(installer.os, "lstat", side_effect=lstat)

    def test_installer_never_copies_a_file_from_inside_a_junctioned_source_folder(self):
        skill = self.dir / "kit" / "skills" / "demo"
        (skill / "deep" / "inside").mkdir(parents=True)
        (skill / "SKILL.md").write_text("plain\n")
        (skill / "deep" / "inside" / "elsewhere.md").write_text("behind a junction\n")
        names = lambda: [rel for rel, _ in installer._tree(skill, "skills/demo")]  # noqa: E731
        self.assertEqual(names(), ["skills/demo/SKILL.md", "skills/demo/deep/inside/elsewhere.md"])
        for folder in ("deep", "inside"):  # the junction first below the skill, then one level deeper
            with self.subTest(junction=folder), self.scandir_with({folder: MOUNT_POINT}):
                self.assertEqual(names(), ["skills/demo/SKILL.md"])
        with self.scandir_with({"deep": CLOUD}):  # a cloud-files placeholder is no link
            self.assertEqual(len(names()), 2)

    def test_the_installer_lists_files_in_one_order_whatever_the_path_type_compares(self):
        # a WindowsPath compares without case: sorting paths put deep/ before SKILL.md there, after it on POSIX
        class Caseless(type(Path())):
            def __lt__(self, other):
                return str(self).lower() < str(other).lower()

            def __gt__(self, other):
                return str(self).lower() > str(other).lower()

        skill = self.dir / "kit" / "skills" / "demo"
        (skill / "deep" / "inside").mkdir(parents=True)
        (skill / "SKILL.md").write_text("plain\n")
        (skill / "deep" / "inside" / "elsewhere.md").write_text("deep\n")
        (skill / "a-b.md").write_text("dash\n")
        expected = ["skills/demo/SKILL.md", "skills/demo/a-b.md", "skills/demo/deep/inside/elsewhere.md"]
        self.assertEqual([rel for rel, _ in installer._tree(skill, "skills/demo")], expected)
        with mock.patch.object(installer, "Path", Caseless):
            self.assertEqual([rel for rel, _ in installer._tree(skill, "skills/demo")], expected)

    def test_restore_refuses_a_backup_with_a_junction_in_it(self):
        target = self.dir / "config"
        backup = target / "backups" / "2026-01-01-000000-pre-toolkit.abc"
        (backup / "skills" / "nested").mkdir(parents=True)
        (backup / "AGENTS.md").write_text("mine\n")
        (backup / "skills" / "nested" / "x.md").write_text("behind a junction\n")
        self.assertEqual(installer._files(backup), [backup / "AGENTS.md", backup / "skills" / "nested" / "x.md"])
        junction = backup / "skills" / "nested"
        with self.scandir_with({"nested": MOUNT_POINT}), self.junction_lstat(junction):
            self.assertEqual(installer._files(backup), [backup / "AGENTS.md", junction])  # listed, never descended
            with self.assertRaisesRegex(installer.InstallError, "refusing symlink in backup"):
                installer.restore(target, backup.name, out=lambda line: None)
        self.assertFalse((target / "skills").exists())  # nothing from behind it was written
        self.assertFalse((target / "AGENTS.md").exists())  # nor anything else: a refused backup restores nothing


if __name__ == "__main__":
    unittest.main()
