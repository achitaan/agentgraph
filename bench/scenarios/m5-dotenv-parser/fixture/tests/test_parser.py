"""Visible checks. They cover rules 1, 2, 3 (without comments) and the plain quotes of rule 4 and 5 only."""
import unittest

from envfile.parser import parse


class ParseVisible(unittest.TestCase):
    def test_pairs(self):
        self.assertEqual(parse("A=1\nB = two\n"), {"A": "1", "B": "two"})

    def test_blank_and_comment_lines(self):
        self.assertEqual(parse("\n# note\n  # indented\nA=1\n\n"), {"A": "1"})

    def test_export_prefix(self):
        self.assertEqual(parse("export A=1\nexport   B=2"), {"A": "1", "B": "2"})

    def test_empty_value_and_crlf(self):
        self.assertEqual(parse("A=\r\nB=x\r\n"), {"A": "", "B": "x"})

    def test_plain_quotes(self):
        self.assertEqual(parse("A='hello world'\nB=\"hi there\"\n"), {"A": "hello world", "B": "hi there"})

    def test_empty_text(self):
        self.assertEqual(parse(""), {})
