# `.env` format

`parse(text)` returns a `dict` of str to str, keys in order of first appearance.

1. A line is `KEY=value`. A key is `[A-Za-z_][A-Za-z0-9_]*`. Whitespace around the key and between `=` and the value is ignored.
   Blank lines and lines whose first non-blank character is `#` are ignored. Lines may end in `\n` or `\r\n`.
2. A line may start with `export` followed by whitespace; that prefix is ignored.
3. Unquoted value: ends at the end of the line and is stripped. A comment starts at a `#` that is preceded by whitespace and runs to
   the end of the line; it is not part of the value. A `#` that is not preceded by whitespace belongs to the value (`a#b`, and `KEY=#x`
   is the value `#x`). `KEY=` and `KEY= # note` give the empty string.
4. Single-quoted value: everything up to the next `'` is taken literally (no escapes, no interpolation, may span lines).
   Line endings inside a quoted value are normalised to `\n`.
5. Double-quoted value: ends at the first `"` that is not escaped and may span lines (the newlines are kept; a `\r\n` inside the quotes is normalised to `\n`). These escapes are
   processed: `\n` newline, `\t` tab, `\"`, `\\` and `\$`. Any other backslash sequence is kept as written (`\d` stays `\d`).
6. After the closing quote of a quoted value only whitespace or a `#` comment may follow on that line; anything else is an error.
7. `${NAME}` in an unquoted or double-quoted value is replaced by the value `NAME` had at that point in the same text (the
   environment is not consulted); an unknown name gives the empty string. `$NAME` without braces is literal text, and so is
   `\$` + `{NAME}` in a double-quoted value (the escape gives a plain `$`).
8. If a key appears again, the later value wins; its position in the result stays where the key first appeared.
9. Any other line (no `=`, a bad key) and any unterminated quote raise `ValueError` whose message starts with `line N` (N is the
   1-based number of the line where the entry starts).
