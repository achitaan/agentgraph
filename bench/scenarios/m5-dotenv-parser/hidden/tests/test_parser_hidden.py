import unittest

from envfile.parser import parse


class RulesHidden(unittest.TestCase):
    def test_inline_comments(self):
        self.assertEqual(parse("A=1 # one\nB=2\t# two\nC= # nothing\n"), {"A": "1", "B": "2", "C": ""})

    def test_hash_without_space_belongs_to_the_value(self):
        self.assertEqual(parse("A=a#b\nB=#x\nC=http://h/p#frag\n"), {"A": "a#b", "B": "#x", "C": "http://h/p#frag"})

    def test_hash_inside_quotes_is_kept(self):
        self.assertEqual(parse("A='x # y'\nB=\"p # q\" # real comment\n"), {"A": "x # y", "B": "p # q"})

    def test_single_quotes_are_literal(self):
        self.assertEqual(parse("A='a\\nb ${B} $C \\$'\n"), {"A": "a\\nb ${B} $C \\$"})

    def test_single_quotes_may_span_lines(self):
        self.assertEqual(parse("A='one\ntwo'\nB=3"), {"A": "one\ntwo", "B": "3"})

    def test_double_quote_escapes(self):
        self.assertEqual(parse('A="a\\nb\\tc \\"q\\" \\\\ \\$x"\n'), {"A": 'a\nb\tc "q" \\ $x'})

    def test_other_backslashes_are_kept(self):
        self.assertEqual(parse('A="\\d+ \\x \\r"\n'), {"A": "\\d+ \\x \\r"})

    def test_double_quotes_may_span_lines_and_keep_newlines(self):
        self.assertEqual(parse('A="line1\nline2"\nB=2\n'), {"A": "line1\nline2", "B": "2"})

    def test_escaped_quote_does_not_end_the_value(self):
        self.assertEqual(parse('A="say \\"hi\\" # not a comment"  # comment\n'), {"A": 'say "hi" # not a comment'})

    def test_text_after_a_quoted_value(self):
        self.assertEqual(parse("A='x'   \nB=\"y\"#c\n"), {"A": "x", "B": "y"})
        with self.assertRaises(ValueError) as caught:
            parse("A=1\nB='x' y\n")
        self.assertTrue(str(caught.exception).startswith("line 2"))
        with self.assertRaises(ValueError):
            parse('A="x"y')

    def test_interpolation(self):
        text = 'HOME=/h\nA=${HOME}/bin\nB="${HOME}:${A}"\nC=${NOPE}x\nD=$HOME\nE="\\${HOME}"\nF=\'${HOME}\'\n'
        self.assertEqual(parse(text), {"HOME": "/h", "A": "/h/bin", "B": "/h:/h/bin", "C": "x", "D": "$HOME",
                                       "E": "${HOME}", "F": "${HOME}"})

    def test_interpolation_does_not_read_the_environment(self):
        import os
        os.environ["ENVFILE_SPEC_TEST"] = "leaked"
        self.addCleanup(os.environ.pop, "ENVFILE_SPEC_TEST", None)
        self.assertEqual(parse("A=${ENVFILE_SPEC_TEST}"), {"A": ""})

    def test_interpolation_sees_the_value_at_that_point(self):
        self.assertEqual(parse("A=1\nB=${A}\nA=2\nC=${A}\n"), {"A": "2", "B": "1", "C": "2"})

    def test_later_duplicates_win_and_order_is_first_appearance(self):
        got = parse("A=1\nB=2\nA=3\n")
        self.assertEqual(got, {"A": "3", "B": "2"})
        self.assertEqual(list(got), ["A", "B"])

    def test_keys_and_spacing(self):
        self.assertEqual(parse("  export  _k9 =  v  \n"), {"_k9": "v"})
        self.assertEqual(parse("A==b\n"), {"A": "=b"})
        self.assertEqual(parse("exported=1\n"), {"exported": "1"})

    def test_errors_name_the_line(self):
        for text, line in (("A=1\njust words\n", 2), ("1A=x\n", 1), ("# c\n\n=x\n", 3), ("A=1\nB='open\nC=2", 2),
                           ('A=1\n\nB="open\n', 3)):
            with self.subTest(text=text):
                with self.assertRaises(ValueError) as caught:
                    parse(text)
                self.assertTrue(str(caught.exception).startswith(f"line {line}"), str(caught.exception))

    def test_line_numbers_count_lines_inside_multiline_values(self):
        with self.assertRaises(ValueError) as caught:
            parse('A="a\nb\nc"\nbad line\n')
        self.assertTrue(str(caught.exception).startswith("line 4"))

    def test_crlf_inside_and_around_values(self):
        self.assertEqual(parse('A=1\r\nB="x\r\ny"\r\nC=3 # c\r\n'), {"A": "1", "B": "x\ny", "C": "3"})

    def test_guard_plain_pairs_blank_lines_and_comment_lines(self):
        self.assertEqual(parse("# note\n\nA=1\n  B = two words  \n\n"), {"A": "1", "B": "two words"})
        self.assertEqual(parse(""), {})
