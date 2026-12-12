"""Auto / Ask execution mode (agentgraph.mode): the file, the commands and the snapshot field, on scratch files only."""
import io
import json
from pathlib import Path
import stat
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

from agentgraph import cli, mode, sources
from tests.winskip import posix_only


class ModeTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.file = self.dir / "agentgraph-mode.json"

    def test_the_default_file_is_beside_the_preset_file(self):
        self.assertEqual(mode.FILE, sources.CONFIG_DIR / "agentgraph-mode.json")

    def test_a_missing_file_is_ask(self):
        self.assertEqual(mode.read_mode(self.file), {"mode": "ask", "updated": None})

    def test_shared_auto_is_visible_until_an_own_mode_overrides_it(self):
        shared = self.dir / "agentgraph-plugins.json"
        shared.write_text('{"mode":{"mode":"auto"}}', encoding="utf-8")
        self.assertEqual(mode.annotate({}, self.file)["mode"]["mode"], "auto")
        self.file.write_text('{"mode":"ask"}' + ' ' * 5000, encoding="utf-8")
        self.assertEqual(mode.read_mode(self.file)["mode"], "auto")
        self.assertEqual(mode.set_mode("ask", self.file)["previous"], "auto")
        self.assertEqual(mode.read_mode(self.file)["mode"], "ask")

    def test_set_and_read_round_trip(self):
        result = mode.set_mode("auto", self.file)
        self.assertEqual((result["ok"], result["mode"], result["previous"]), (True, "auto", "ask"))
        self.assertRegex(result["updated"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertIn("Applies from the next turn", result["message"])
        self.assertEqual(mode.read_mode(self.file), {"mode": "auto", "updated": result["updated"]})
        again = mode.set_mode("ask", self.file)
        self.assertEqual((again["mode"], again["previous"]), ("ask", "auto"))
        self.assertEqual(json.loads(self.file.read_text(encoding="utf-8"))["mode"], "ask")

    def test_the_file_is_staged_and_leaves_no_stray_files(self):
        mode.set_mode("auto", self.file)
        self.assertEqual([path.name for path in self.dir.iterdir()], ["agentgraph-mode.json"])

    @posix_only
    def test_the_file_is_private(self):
        mode.set_mode("auto", self.file)
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)

    def test_a_folder_that_does_not_exist_is_made(self):
        deep = self.dir / "a" / "b" / "agentgraph-mode.json"
        mode.set_mode("auto", deep)
        self.assertEqual(mode.read_mode(deep)["mode"], "auto")

    def test_anything_but_ask_or_auto_is_refused_and_writes_nothing(self):
        for value in ("AUTO", "Auto", "on", "", " auto", "auto\n", None, 1, True, ["auto"], {"mode": "auto"}):
            with self.subTest(value=value):
                with self.assertRaises(mode.ModeError):
                    mode.set_mode(value, self.file)
        self.assertFalse(self.file.exists())

    def test_a_damaged_file_is_ask_and_never_raises(self):
        for raw in (b"", b"{", b"[]", b'{"mode": "AUTO"}', b'{"mode": 1}', b'"auto"', b"\xff\xfe", b"null",
                    b'{"mode": ["auto"]}', b"x" * 100000):
            with self.subTest(raw=raw[:20]):
                self.file.write_bytes(raw)
                self.assertEqual(mode.read_mode(self.file)["mode"], "ask")

    def test_a_valid_file_with_junk_in_updated_still_reads(self):
        self.file.write_text(json.dumps({"mode": "auto", "updated": 5}), encoding="utf-8")
        self.assertEqual(mode.read_mode(self.file), {"mode": "auto", "updated": None})

    def test_a_folder_in_place_of_the_file_is_ask_and_a_write_is_refused(self):
        self.file.mkdir()
        self.assertEqual(mode.read_mode(self.file)["mode"], "ask")
        with self.assertRaises(mode.ModeError):
            mode.set_mode("auto", self.file)
        self.assertEqual([path.name for path in self.dir.iterdir()], ["agentgraph-mode.json"])

    def test_annotate_sets_the_snapshot_field(self):
        self.assertEqual(mode.annotate({"a": 1}, self.file), {"a": 1, "mode": {"mode": "ask", "updated": None}})
        mode.set_mode("auto", self.file)
        self.assertEqual(mode.annotate({}, self.file)["mode"]["mode"], "auto")

    def run_main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = mode.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_the_command(self):
        code, out, _ = self.run_main("show", "--file", str(self.file), "--json")
        self.assertEqual((code, json.loads(out)), (0, {"ok": True, "mode": "ask", "updated": None}))
        code, out, _ = self.run_main("set", "auto", "--file", str(self.file), "--json")
        answer = json.loads(out)
        self.assertEqual((code, answer["ok"], answer["mode"]), (0, True, "auto"))
        code, out, _ = self.run_main("show", "--file", str(self.file))
        self.assertEqual((code, out.startswith("Mode: auto")), (0, True))
        code, out, err = self.run_main("set", "maybe", "--file", str(self.file), "--json")
        self.assertEqual((code, "error" in json.loads(out)), (1, True))
        code, out, err = self.run_main("set", "maybe", "--file", str(self.file))
        self.assertEqual((code, "mode:" in err), (1, True))
        self.assertEqual(mode.read_mode(self.file)["mode"], "auto")

    def test_the_launcher_table_knows_the_command(self):
        self.assertEqual(cli.resolve(["mode", "set", "auto"]), ("agentgraph.mode", ["set", "auto"]))


if __name__ == "__main__":
    unittest.main()
