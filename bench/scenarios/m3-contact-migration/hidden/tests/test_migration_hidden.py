import copy
import os
import tempfile
import unittest
from unittest import mock

from contacts import report, store
from contacts.migrate import migrate_dir, migrate_record

from .helpers import read, write


def v1(name, tags="", **extra):
    return {"id": "x", "name": name, "tags": tags, **extra}


class RecordHidden(unittest.TestCase):
    def test_longer_names(self):
        got = migrate_record(v1("Ada King Lovelace"))
        self.assertEqual((got["first"], got["last"]), ("Ada", "King Lovelace"))

    def test_extra_spaces_are_collapsed(self):
        got = migrate_record(v1("  Ada   King \t Lovelace  "))
        self.assertEqual((got["first"], got["last"]), ("Ada", "King Lovelace"))

    def test_one_word_and_empty_names(self):
        got = migrate_record(v1("Madonna"))
        self.assertEqual((got["first"], got["last"]), ("Madonna", ""))
        got = migrate_record(v1("   "))
        self.assertEqual((got["first"], got["last"]), ("", ""))

    def test_tags_cleanup(self):
        self.assertEqual(migrate_record(v1("A B", ""))["tags"], [])
        self.assertEqual(migrate_record(v1("A B", " a ,, b ,"))["tags"], ["a", "b"])
        self.assertEqual(migrate_record(v1("A B", " , "))["tags"], [])

    def test_name_and_string_tags_are_gone_and_other_keys_kept(self):
        got = migrate_record(v1("A B", "x", phone="1", notes={"k": [1, 2]}))
        self.assertNotIn("name", got)
        self.assertEqual(got["version"], 2)
        self.assertEqual(got["phone"], "1")
        self.assertEqual(got["notes"], {"k": [1, 2]})

    def test_the_argument_is_not_changed(self):
        rec = v1("A B", "x, y", extra=[1])
        before = copy.deepcopy(rec)
        migrate_record(rec)
        self.assertEqual(rec, before)

    def test_version_2_comes_back_equal_and_is_idempotent(self):
        rec = {"version": 2, "id": "3", "first": "A", "last": "", "tags": ["t"]}
        self.assertEqual(migrate_record(rec), rec)
        once = migrate_record(v1("A B C", "t"))
        self.assertEqual(migrate_record(once), once)

    def test_other_versions_raise(self):
        with self.assertRaises(ValueError):
            migrate_record({"version": 3, "id": "1"})
        with self.assertRaises(ValueError):
            migrate_record({"version": 1, "id": "1", "name": "A", "tags": ""})


class DirHidden(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.d = self.tmp.name

    def raw(self, name):
        with open(os.path.join(self.d, name), "rb") as f:
            return f.read()

    def test_backup_holds_the_original_bytes(self):
        with open(os.path.join(self.d, "a.json"), "w") as f:
            f.write('{"id":"a",   "name":"A B","tags":"t"}\n')
        original = self.raw("a.json")
        migrate_dir(self.d)
        self.assertEqual(self.raw("a.json.bak"), original)
        self.assertEqual(read(self.d, "a.json")["version"], 2)

    def test_version_2_files_are_not_rewritten(self):
        with open(os.path.join(self.d, "b.json"), "w") as f:
            f.write('{"version":2,   "id":"b","first":"B","last":"","tags":[]}')
        before = self.raw("b.json")
        result = migrate_dir(self.d)
        self.assertEqual(result, {"migrated": 0, "skipped": []})
        self.assertEqual(self.raw("b.json"), before)
        self.assertFalse(os.path.exists(os.path.join(self.d, "b.json.bak")))

    def test_second_run_does_nothing(self):
        write(self.d, "a.json", v1("A B", "t"))
        self.assertEqual(migrate_dir(self.d)["migrated"], 1)
        after = self.raw("a.json")
        self.assertEqual(migrate_dir(self.d), {"migrated": 0, "skipped": []})
        self.assertEqual(self.raw("a.json"), after)

    def test_bad_files_are_skipped_untouched_and_named_sorted(self):
        with open(os.path.join(self.d, "z.json"), "w") as f:
            f.write("{not json")
        write(self.d, "m.json", {"version": 3, "id": "m"})
        write(self.d, "a.json", v1("A B"))
        before = {n: self.raw(n) for n in ("z.json", "m.json")}
        result = migrate_dir(self.d)
        self.assertEqual(result, {"migrated": 1, "skipped": ["m.json", "z.json"]})
        self.assertEqual({n: self.raw(n) for n in before}, before)
        self.assertEqual(sorted(os.listdir(self.d)), ["a.json", "a.json.bak", "m.json", "z.json"])

    def test_the_write_is_atomic_and_leaves_no_temporary_files(self):
        write(self.d, "a.json", v1("A B"))
        with mock.patch("os.replace", wraps=os.replace) as replace:
            migrate_dir(self.d)
        self.assertTrue(replace.called)
        target = os.path.join(self.d, "a.json")
        self.assertTrue(any(os.path.abspath(c.args[1]) == os.path.abspath(target) for c in replace.call_args_list))
        self.assertEqual(sorted(os.listdir(self.d)), ["a.json", "a.json.bak"])

    def test_guard_non_json_names_are_ignored(self):
        with open(os.path.join(self.d, "notes.txt"), "w") as f:
            f.write("hello")
        self.assertEqual(migrate_dir(self.d), {"migrated": 0, "skipped": []})
        self.assertEqual(os.listdir(self.d), ["notes.txt"])


class LoadAndReportHidden(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.d = self.tmp.name

    def test_load_gives_version_2_for_both_and_writes_nothing(self):
        write(self.d, "1.json", v1("Ada King Lovelace", "a"))
        write(self.d, "2.json", {"version": 2, "id": "2", "first": "B", "last": "C", "tags": []})
        self.assertEqual(store.load(self.d + "/1.json")["last"], "King Lovelace")
        self.assertEqual(store.load(self.d + "/2.json")["first"], "B")
        self.assertEqual(sorted(os.listdir(self.d)), ["1.json", "2.json"])

    def test_report_sorts_by_last_then_first_ignoring_case(self):
        write(self.d, "1.json", v1("zed adams"))
        write(self.d, "2.json", v1("Bob Adams", "x"))
        write(self.d, "3.json", {"version": 2, "id": "3", "first": "Cher", "last": "", "tags": []})
        write(self.d, "4.json", v1("Amy Zimmer", "p, q"))
        self.assertEqual(report.summary(self.d), ["Cher", "Adams, Bob [x]", "adams, zed", "Zimmer, Amy [p, q]"])

    def test_report_after_migration_is_the_same(self):
        write(self.d, "1.json", v1("Ada King Lovelace", "math"))
        write(self.d, "2.json", v1("Madonna"))
        before = report.summary(self.d)
        migrate_dir(self.d)
        self.assertEqual(report.summary(self.d), before)
        self.assertEqual(before, ["Madonna", "King Lovelace, Ada [math]"])
