import tempfile
import unittest

from contacts import report, store
from contacts.migrate import migrate_dir, migrate_record

from .helpers import read, write

V1 = {"id": "1", "name": "Ada Lovelace", "tags": "math, poetry", "phone": "555"}
V2 = {"version": 2, "id": "2", "first": "Alan", "last": "Turing", "tags": [], "phone": "556"}


class MigrateRecordTests(unittest.TestCase):
    def test_two_word_name_and_tags(self):
        self.assertEqual(migrate_record(V1), {"version": 2, "id": "1", "first": "Ada", "last": "Lovelace",
                                              "tags": ["math", "poetry"], "phone": "555"})

    def test_version_2_is_unchanged(self):
        self.assertEqual(migrate_record(V2), V2)


class MigrateDirTests(unittest.TestCase):
    def test_a_folder(self):
        with tempfile.TemporaryDirectory() as d:
            write(d, "1.json", V1)
            write(d, "2.json", V2)
            self.assertEqual(migrate_dir(d), {"migrated": 1, "skipped": []})
            self.assertEqual(read(d, "1.json")["first"], "Ada")
            self.assertEqual(read(d, "1.json.bak"), V1)


class LoadAndReportTests(unittest.TestCase):
    def test_load_upgrades_in_memory(self):
        with tempfile.TemporaryDirectory() as d:
            write(d, "1.json", V1)
            self.assertEqual(store.load(d + "/1.json")["last"], "Lovelace")
            self.assertEqual(read(d, "1.json"), V1)

    def test_summary(self):
        with tempfile.TemporaryDirectory() as d:
            write(d, "1.json", V1)
            write(d, "2.json", V2)
            self.assertEqual(report.summary(d), ["Lovelace, Ada [math, poetry]", "Turing, Alan"])
