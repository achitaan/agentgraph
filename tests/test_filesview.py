"""The read-only files view (agentgraph.filesview), on scratch folders: allowlists, hidden names, traversal, symlinks,
binary files and the size caps."""
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

from agentgraph import cli, filesview
from tests.winskip import needs_symlinks


class FilesViewTests(unittest.TestCase):
    def setUp(self):
        base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.toolkit = base / "toolkit"
        self.project = base / "project"
        self.outside = base / "outside"
        for folder in (self.toolkit / "config", self.toolkit / "docs", self.toolkit / "agentgraph", self.toolkit / "skills" / "one",
                       self.toolkit / "structure", self.project / "src", self.project / ".git", self.project / "node_modules",
                       self.project / "secrets-dir", self.outside):
            folder.mkdir(parents=True)
        files = {
            self.toolkit / "README.md": "# Hello\n", self.toolkit / "AGENTS.md": "agents\n",
            self.toolkit / "LESSONS.md": "lessons\n", self.toolkit / "setup.py": "not on the allowlist\n",
            self.toolkit / "agentgraph" / "x.py": "code\n", self.toolkit / "docs" / "a.md": "doc\n",
            self.toolkit / "docs" / "api_token.md": "named like a token\n", self.toolkit / "docs" / ".env": "A=1\n",
            self.toolkit / "config" / "task-profiles.md": "profiles\n",
            self.toolkit / "config" / "oh-my-opencode-slim.json": '{"key": "sk-live"}\n',
            self.toolkit / "config" / "oh-my-opencode-slim.json.bak": "{}\n",
            self.toolkit / "config" / "opencode.json": '{"mcp": {}}\n', self.toolkit / "config" / "opencode.jsonc": "{}\n",
            self.toolkit / "config" / "server.pem": "-----BEGIN-----\n", self.toolkit / "config" / "my.key": "k\n",
            self.toolkit / "skills" / "one" / "SKILL.md": "skill\n",
            self.project / "README.md": "project\n", self.project / "src" / "app.py": "print(1)\n",
            self.project / ".env": "SECRET=1\n", self.project / ".env.local": "SECRET=2\n",
            self.project / "opencode.json": "{}\n", self.project / "opencode.jsonc": "{}\n",
            self.project / "oh-my-opencode-slim.jsonc": "{}\n", self.project / ".git" / "config": "x\n",
            self.project / "node_modules" / "m.js": "x\n", self.project / "id_rsa": "k\n", self.project / "id_ed25519.pub": "k\n",
            self.project / "cert.pem": "c\n", self.project / "a.key": "k\n", self.project / "b.p12": "k\n",
            self.project / "c.pfx": "k\n", self.project / "data.sqlite3": "x\n", self.project / "d.db": "x\n",
            self.project / "aws-credentials.txt": "x\n", self.project / "my_secret.txt": "x\n",
            self.project / "secrets-dir" / "a.txt": "x\n", self.project / ".DS_Store": "x\n",
            self.outside / "stolen.txt": "outside the root\n",
        }
        for path, text in files.items():
            path.write_text(text, encoding="utf-8", newline="\n")
        self.roots = {"toolkit_root": self.toolkit, "project_root": self.project}

    def list(self, root="project", path=""):
        return filesview.list_dir(root, path, **self.roots)

    def read(self, root, path):
        return filesview.read_file(root, path, **self.roots)

    def names(self, root="project", path=""):
        return [entry["name"] for entry in self.list(root, path)["entries"]]

    def refused(self, call, status):
        with self.assertRaises(filesview.FilesError) as caught:
            call()
        self.assertEqual(caught.exception.status, status, str(caught.exception))
        return str(caught.exception)

    # -- listing --

    def test_the_toolkit_lists_only_its_allowlist(self):
        self.assertEqual(self.names("toolkit"), ["config", "docs", "skills", "structure", "AGENTS.md", "LESSONS.md", "README.md"])
        shown = self.list("toolkit")
        self.assertEqual((shown["ok"], shown["root"], shown["path"], shown["label"]), (True, "toolkit", "", "Toolkit"))
        self.assertEqual(shown["entries"][0], {"name": "config", "path": "config", "kind": "dir"})
        self.assertEqual(shown["entries"][-1], {"name": "README.md", "path": "README.md", "kind": "file", "size": 8})

    def test_a_toolkit_path_outside_the_allowlist_is_refused(self):
        for path in ("agentgraph", "agentgraph/x.py", "setup.py"):
            with self.subTest(path=path):
                self.refused(lambda: self.read("toolkit", path) if "." in path else self.list("toolkit", path), 403)

    def test_toolkit_secrets_are_hidden_in_listings_and_refused_to_read(self):
        self.assertEqual(self.names("toolkit", "config"), ["task-profiles.md"])  # no opencode.json*, no preset file
        self.assertEqual(self.names("toolkit", "docs"), ["a.md"])
        for path in ("config/oh-my-opencode-slim.json", "config/oh-my-opencode-slim.json.bak", "config/opencode.json", "config/opencode.jsonc", "config/server.pem",
                     "config/my.key", "docs/api_token.md", "docs/.env"):
            with self.subTest(path=path):
                self.refused(lambda: self.read("toolkit", path), 403)
        self.assertEqual(self.read("toolkit", "config/task-profiles.md")["text"], "profiles\n")

    def test_the_project_hides_noise_and_secrets(self):
        self.assertEqual(self.names(), ["src", "README.md"])
        for path in (".git/config", ".git", "node_modules", ".env", ".env.local", "opencode.json", "opencode.jsonc",
                     "oh-my-opencode-slim.jsonc", "id_rsa", "id_ed25519.pub", "cert.pem", "a.key", "b.p12", "c.pfx",
                     "data.sqlite3", "d.db", "aws-credentials.txt", "my_secret.txt", "secrets-dir/a.txt", ".DS_Store"):
            with self.subTest(path=path):
                self.refused(lambda: self.read("project", path), 403)
        self.assertEqual(self.read("project", "src/app.py")["text"], "print(1)\n")

    def test_names_match_case_insensitively(self):
        (self.project / "OpenCode.JSON").write_text("{}", encoding="utf-8")
        (self.project / "ID_RSA").write_text("k", encoding="utf-8")
        self.assertEqual(self.names(), ["src", "README.md"])
        self.refused(lambda: self.read("project", "OpenCode.JSON"), 403)

    def test_the_listing_is_folders_first_then_by_name_and_capped(self):
        many = self.project / "many"
        many.mkdir()
        for index in range(250):
            (many / f"f{index:03}.txt").write_text("x", encoding="utf-8")
        (many / "zdir").mkdir()
        shown = self.list("project", "many")
        self.assertEqual(len(shown["entries"]), filesview.LIST_LIMIT)
        self.assertEqual(shown["entries"][0]["name"], "zdir")
        self.assertEqual(shown["entries"][1]["name"], "f000.txt")
        self.assertTrue(shown["truncated"])
        self.assertFalse(self.list("project", "src")["truncated"])
        self.assertEqual(self.list("project", "src/")["path"], "src")
        self.assertEqual(self.list("project", "./src/./")["path"], "src")

    def test_listing_a_file_or_a_missing_folder(self):
        self.refused(lambda: self.list("project", "README.md"), 400)
        self.refused(lambda: self.list("project", "nope"), 404)
        self.refused(lambda: self.list("project", "README.md/x"), 404)

    # -- traversal and odd paths --

    def test_bad_paths_are_refused(self):
        for path in ("..", "../outside/stolen.txt", "src/../../outside", "/etc/passwd", "~/x", "a\\b", "..\\x",
                     "src\\..\\README.md", "a\x00b", "C:/x", "c:", "src/ ", " src", "a\nb", "x" * 300, "." * 2 + "/x"):
            for call in (self.list, self.read):
                with self.subTest(path=path, call=call.__name__):
                    self.refused(lambda: call("project", path), 400)
        self.assertEqual(self.list("project", None)["path"], "")
        self.refused(lambda: filesview.list_dir("project", 5, **self.roots), 400)
        self.refused(lambda: filesview.list_dir("home", "", **self.roots), 400)
        self.refused(lambda: self.read("project", ""), 400)
        self.refused(lambda: filesview.read_file("project", "x" * 2000, **self.roots), 400)

    def test_a_missing_root_is_not_found(self):
        self.refused(lambda: filesview.list_dir("project", "", project_root=self.project / "gone"), 404)

    # -- symlinks --

    @needs_symlinks
    def test_symlinks_are_never_followed(self):
        os.symlink(self.outside, self.project / "link-dir")
        os.symlink(self.outside / "stolen.txt", self.project / "link.txt")
        os.symlink(self.project / "README.md", self.project / "inside.txt")
        os.symlink(self.outside / "stolen.txt", self.project / "src" / "deep.txt")
        os.symlink(self.outside, self.toolkit / "docs" / "out")
        self.assertEqual(self.names(), ["src", "README.md"])
        self.assertEqual(self.names("project", "src"), ["app.py"])
        for path in ("link-dir", "link-dir/stolen.txt", "link.txt", "inside.txt", "src/deep.txt"):
            for call in (self.list, self.read):
                with self.subTest(path=path, call=call.__name__):
                    self.refused(lambda: call("project", path), 403)
        self.assertEqual(self.names("toolkit", "docs"), ["a.md"])
        self.refused(lambda: self.read("toolkit", "docs/out/stolen.txt"), 403)

    @needs_symlinks
    def test_a_symlinked_root_is_resolved_once_and_kept_inside(self):
        link = self.project.parent / "project-link"
        os.symlink(self.project, link)
        shown = filesview.list_dir("project", "", project_root=link, toolkit_root=self.toolkit)
        self.assertEqual([entry["name"] for entry in shown["entries"]], ["src", "README.md"])
        os.symlink(self.outside, self.project / "escape")
        self.refused(lambda: filesview.read_file("project", "escape/stolen.txt", project_root=link,
                                                 toolkit_root=self.toolkit), 403)

    # -- reading --

    def test_read_a_file(self):
        shown = self.read("toolkit", "README.md")
        self.assertEqual(shown, {"ok": True, "root": "toolkit", "path": "README.md", "size": 8, "truncated": False,
                                 "text": "# Hello\n"})

    def test_a_folder_is_not_read(self):
        self.refused(lambda: self.read("project", "src"), 400)

    def test_a_folder_the_system_will_not_open_is_still_a_folder(self):
        # Windows refuses to open a folder at all, where POSIX opens it and fstat tells
        def refuse(*args, **kwargs):
            raise PermissionError(13, "Permission denied")
        with mock.patch.object(filesview.osfs, "open", refuse):
            self.refused(lambda: self.read("project", "src"), 400)
            self.refused(lambda: self.read("project", "README.md"), 403)  # a file that cannot be opened stays 403
            self.refused(lambda: self.read("project", "nothing.txt"), 404)

    @needs_symlinks
    def test_a_link_to_a_folder_is_never_a_plain_folder(self):
        os.symlink(self.outside, self.project / "link-dir")
        self.assertTrue(filesview._plain_folder(self.project / "src"))
        self.assertFalse(filesview._plain_folder(self.project / "link-dir"))
        self.assertFalse(filesview._plain_folder(self.project / "README.md"))
        self.assertFalse(filesview._plain_folder(self.project / "nothing"))

    def test_binary_and_non_utf8_files_are_refused(self):
        (self.project / "blob.bin").write_bytes(b"abc\x00def")
        (self.project / "latin.txt").write_bytes(b"caf\xe9\n")
        (self.project / "late-nul.txt").write_bytes(b"a" * 9000 + b"\x00")
        self.assertIn("binary", self.refused(lambda: self.read("project", "blob.bin"), 400))
        self.assertIn("UTF-8", self.refused(lambda: self.read("project", "latin.txt"), 400))
        self.assertEqual(self.read("project", "late-nul.txt")["size"], 9001, "a NUL after the first 8 KiB is not binary")

    def test_a_big_file_is_cut_at_128_kib_on_a_character_boundary(self):
        (self.project / "big.txt").write_text("é" * 100000, encoding="utf-8")  # 200000 bytes, two per character
        shown = self.read("project", "big.txt")
        self.assertEqual((shown["size"], shown["truncated"]), (200000, True))
        self.assertLessEqual(len(shown["text"].encode("utf-8")), filesview.READ_LIMIT)
        self.assertGreater(len(shown["text"].encode("utf-8")), filesview.READ_LIMIT - 4)
        self.assertTrue(set(shown["text"]) <= {"é"})
        exact = self.project / "exact.txt"
        exact.write_text("a" * filesview.READ_LIMIT, encoding="utf-8")
        self.assertFalse(self.read("project", "exact.txt")["truncated"])
        exact.write_text("a" * (filesview.READ_LIMIT + 1), encoding="utf-8")
        self.assertTrue(self.read("project", "exact.txt")["truncated"])

    def test_nothing_is_written(self):
        before = sorted(path.relative_to(self.project.parent).as_posix() for path in self.project.parent.rglob("*"))
        self.list("project")
        self.read("project", "README.md")
        self.list("toolkit", "config")
        after = sorted(path.relative_to(self.project.parent).as_posix() for path in self.project.parent.rglob("*"))
        self.assertEqual(before, after)

    # -- the command --

    def run_main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = filesview.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_the_command(self):
        code, out, _ = self.run_main("list", "--root", "project", "--dir", str(self.project), "--json")
        self.assertEqual((code, [e["name"] for e in json.loads(out)["entries"]]), (0, ["src", "README.md"]))
        code, out, _ = self.run_main("read", "--root", "project", "--path", "src/app.py", "--dir", str(self.project))
        self.assertEqual((code, out), (0, "print(1)\n"))
        code, out, _ = self.run_main("read", "--root", "project", "--path", ".env", "--dir", str(self.project), "--json")
        self.assertEqual((code, json.loads(out)["status"]), (1, 403))
        code, _, err = self.run_main("list", "--root", "project", "--path", "../x", "--dir", str(self.project))
        self.assertEqual((code, "files:" in err), (1, True))
        code, out, _ = self.run_main("list", "--root", "toolkit", "--toolkit", str(self.toolkit))
        self.assertEqual(code, 0)
        self.assertIn("d config", out)

    def test_the_launcher_table_knows_the_command(self):
        self.assertEqual(cli.resolve(["files", "list", "--root", "toolkit"]),
                         ("agentgraph.filesview", ["list", "--root", "toolkit"]))

    def test_the_real_toolkit_shows_no_preset_file(self):
        shown = filesview.list_dir("toolkit", "config")
        self.assertFalse([entry for entry in shown["entries"] if "oh-my-opencode-slim.json" in entry["name"]])
        self.assertTrue(any(entry["name"] == "README.md" for entry in filesview.list_dir("toolkit")["entries"]))


if __name__ == "__main__":
    unittest.main()
