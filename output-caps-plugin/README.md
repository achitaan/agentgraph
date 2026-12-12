# agentgraph-output-caps

An OpenCode 2.3.x (V2 API) server plugin that cuts very long tool output before it enters a chat. Measured on real chats: `read` makes
80% of all tool output characters (mean 74,399 a call, largest 351,752) and `shell` 17.7% (mean 3,137, largest 51,192). Output that is long
is paid for again at every later turn, so cutting it is the cheapest saving left.

**What it does.** After a tool finishes, if its text is longer than the cap, the plugin keeps the start (about 70%) and the end (about 30%),
cuts on line boundaries (a numbered line from `read` is never split) and puts one plain line in the gap, for example
`[31000 characters (620 lines) were left out here to keep the chat short. Read the file again with offset and limit to get them.]`.
Other tools get "Run the command again with a narrower command or filter the output to get them."
It also adds `metadata.capped = {original, kept}` to the result.

**Several parts.** The cap counts the total of the text parts. Each text part gets a share of it in proportion to its length and is cut on its own, with its
own gap line, so `[text, file, text]` stays `[text, file, text]` in the same order with every other field kept, and lines from different parts are never joined.
Normally each part gets at least 500 characters. If those shares and gap lines would overflow the total by more than
three gap lines, the plugin keeps the head and tail across the parts with one gap. File parts stay in place.

**Long lines.** The cap is "about": the result is the cap plus the gap line and at most one line break. A line boundary is used only when it keeps at least half of
that side's share (head or tail). When a line is longer than that (one huge line, or a short line then a very long one), the cut is by characters instead, so the share
is not wasted. A character cut never lands between the two halves of an emoji or other pair of UTF-16 code units. If a text is only just over the cap and a cut would
not make it shorter, it is left as it is. When `content` is empty and `output` is a long string, `output` is capped.

**The two numbers.** `read`: 40,000 characters. Every other tool: 20,000 characters.

**Subagent reports (`return_chars`).** The main chat pays to re-read every subagent report at every later turn, so a long one is kept short there. When the result of
`subagent`, `task_status` or `task_reply` is longer than `return_chars` (default 6000; `0` turns the rule off; otherwise 1000 to 200000) **and the calling session is a root
session** (it has no parent; a child session is never cut by this rule), the full text is written to `<the session's folder>/.opencode/returns/<session id>-<n>.md` (a new file each time:
`<n>` counts up, nothing is overwritten; the folder holds a `.gitignore` of `*`). The chat gets the `<summary>` and `<loop>` blocks whole when the report has them (in their order),
(a single block larger than the limit stays whole, by design: it is what the reader needs), else its first `return_chars` characters (cut at a line end, a CRLF line without its `\r`), then one line: `[full report: .opencode/returns/<id>-<n>.md (<N> chars); read it only if you need the detail]`. `metadata.returned = {original, kept}` is added.
If the session cannot be looked up (a lookup that takes over 2 seconds is given up and logged as an `error` with reason `lookup_timeout`; it is not remembered), has no absolute folder, the file cannot be written, or `.opencode` or `.opencode/returns` is a symbolic link (never followed), the result is left whole; errors and file parts are never touched. These tools stay
exempt from the other two caps; this is a separate rule. The key also goes in the `output_caps` section of the shared settings file. The session lookup makes this rule answer
asynchronously (the hook returns a promise).

**Saved shell output (`archive_chars`, off by default).** A capped `shell` result loses its middle, and the only advice is to run the command again, which costs time and
may not give the same output. With `archive_chars` set (`0` is off and the default; otherwise a whole number from 1000 to 200000: the largest original text that is saved), the
plugin also saves the whole text and the gap line becomes, for example,
`[10000 characters (200 lines) were left out here to keep the chat short. The whole output (30000 characters) is saved: read .opencode/returns/<session>-shell-<stamp>-<random>.txt with offset and limit to get them instead of running the command again.]`
The head and the tail are exactly the ones the ordinary cap keeps; only the advice changes. `metadata.capped` gets `file` (that relative path) besides `original` and `kept`,
and the log gets an `archived` row with the two sizes (no text, no file name). It happens only when all of these hold, else the result is the ordinary capped one, byte for byte:
- the tool is `shell`, the result is completed and was really capped by the ordinary path (not the many-parts fallback), and its whole text is at most `archive_chars`;
- the result has exactly one text (a string `content`, a string `output` used as the text, or a list with one text part; file parts stay where they are). Several text parts
  are not saved, because a file could not say where one part ends and the next begins;
- the host did not cut the output itself: `metadata` is an object, `metadata.truncated` is absent or `false`, and there is no `metadata.outputPath` (a host-cut output is already
  saved by OpenCode, see its [output limits](https://opencode.ai/docs/config#output));
- the text has no lone UTF-16 surrogate (UTF-8 could not give it back exactly);
- the session id is a plain id and the lookup (as for `return_chars`, 2 second limit) says it is a **root** session with an absolute folder; a child session is never saved;
- `.opencode` and `.opencode/returns` are not symbolic links, and `.opencode/returns/.gitignore` is a plain file (not a link, at most 4 KB) in which **every line is exactly
  `*` or empty** (LF or CRLF), with at least one `*`. The plugin creates it as `*` when it is missing. Nothing else is interpreted: a leading or trailing space or tab, a byte
  order mark, a comment, a `!` line or any other pattern means nothing is saved (fail closed; for example ` *` is a different pattern to git and would not ignore the file).
  This checks only that file: a parent `.gitignore`, `.git/info/exclude` or a git config cannot un-ignore files that this file ignores, but a folder that is not in a git
  repository, or a tool other than git, is not protected by it, and `git add -f` still adds it;
- the file is created new (never over a file, never through a link) and private to you, under a random name tried at most three times, and **all of its UTF-8 bytes are written
  in one step**: a short write (fewer bytes than the encoded text, including zero) removes the file and counts as a failure. On POSIX that is `O_EXCL` with mode 0600. On native
  Windows a mode is only the read-only flag, and a file made with the folder's inherited ACL and fixed afterwards would be open to whoever that ACL lets in while it is empty. So one
  fixed Windows PowerShell 5.1 script (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, started with an argument list, no shell, 5 second limit per invocation) creates the file with a .NET
  `FileStream` (`FileMode.CreateNew`, `FileShare.None`) and a **protected** `FileSecurity` holding one full-control entry for your user SID, so no inherited entry ever exists. On that same
  handle it reads the ACL back (protected, exactly one non-inherited Allow entry, your SID, full control) and only then copies the text from stdin and checks the length. The text
  is never on a command line and the path is passed in the child's environment, not in the script. If anything fails (no absolute `SystemRoot`, PowerShell missing or failing, a
  check not met, a short file) nothing is saved. A file is removed only when the plugin knows it made it: the script deletes what its own `CreateNew` created if a later check or the write
  fails, and Node deletes a file of the wrong size only after the script printed its success word. A name that already exists makes the script exit with status 3 without touching it, and
  the plugin tries another random name (three in all, as on POSIX). When the outcome is unknown (PowerShell would not start, timed out or was killed, or printed something else) the file
  is **not** removed, because nothing proves it is the plugin's: a kill or timeout in the middle of a write can therefore leave one partial file with no pointer to it in
  `.opencode/returns/` (it is private and ignored like the others, and is deleted with the rest by hand). No folder's permissions are changed. Each archive starts PowerShell (a few hundred
  milliseconds) and **blocks OpenCode for that long**; the call is cut off after 5 seconds at most. Administrators and SYSTEM are not in the file's ACL, though an administrator can still take ownership;
- while the lookup ran, the event's session id and result stayed the ones checked before it (the lookup uses that checked id), the plugin stayed on, and `archive_chars` was not
  lowered below the text's length (a stale result is never written back).

Any failure (lookup, protection, a short or failed write) keeps the ordinary capped result with its usual advice and logs an `error` row with a class name or code; a partly
written file is removed, so there is never a pointer to a file that does not hold the whole text. The archive rule answers asynchronously (a promise) only for a result that passed the checks above; every other result is answered at once, as before.
**Retention and privacy:** the files hold raw command output, which may include secrets the command printed. They stay in the session's folder, readable only by you (mode 0600 on POSIX, a single-user ACL on native Windows),
ignored by git, and are **never pruned**: delete `.opencode/returns/*-shell-*.txt` when you no longer need them. **Gaps:** only `shell` (other tools have no measured need yet);
a session folder where the plugin cannot write, or whose `returns/.gitignore` holds anything but `*` lines, keeps the old behaviour; the text is at most 200,000 characters; the relative path is relative to the session folder, so a chat working in another folder must join them.
**Origin:** the idea is MiniMax Code's ToolResultArchiver, which replaces large tool results with retrievable handles
([MiniMax Code harness](https://code.minimax.io/docs/techblog/minimax-code-harness)). This is our own adaptation at cap time inside this plugin, not a copy of their internals.
**Turn on:** `"archive_chars": 50000` in `output-caps.json` or in the shared file's `output_caps` section, then restart OpenCode (or edit `output-caps.json`: it is read again when it changes).

**What it never touches:** file parts (images, PDFs), errors, results already under the cap, and the tools in `exempt_tools` (default: `edit`, `write`,
`question`, `skill`, `subagent`, `task_status`, `task_message`, `task_reply`, `task_cancel`, `interview_submit_state`). If anything unexpected
happens, the result is left exactly as it was and an `error` line goes to the log with only the error's class name (for example `TypeError`) or a fixed code, never any part of its message. It never throws into OpenCode.

**Files**

Every setting of the four behaviour plugins can also go in one optional file, `agentgraph-plugins.json`; see [One settings file for all four](../config/PLUGINS.md#one-settings-file-for-all-four) (the variable wins, then this plugin's own file, then the shared file).

- `index.js`: the plugin (`module.exports = {id, setup(ctx)}`); plain Node, no packages.
- `output-caps.json`: your settings. It ships as `{}` on purpose: the defaults live in the code and are listed here, so a key you leave out comes from the shared file (above) or the default. A missing file means the defaults; a bad value means the default for that key plus one `settings_invalid` log line. An older install whose file still lists every key keeps those values: each key in it still wins over the shared file and the default until you remove it.
  Defaults: `enabled` (true), `read_chars` (40000), `other_chars` (20000), `head_share` (0.7: the share kept from the start), `exempt_tools` (the list above),
  `return_chars` (6000: see above), `archive_chars` (0: off; see above), `log_dir` (null: the default folder below). The file is read again when it changes.
- `test.js`: no-network test with made-up results: `node output-caps-plugin/test.js`.

**Log.** `~/.local/share/agentgraph/output-caps/output-caps.log` (`$XDG_DATA_HOME` is honoured; `AGENTGRAPH_OUTPUT_CAPS_HOME` or `log_dir` moves it).
One JSON line per cut: time, session, tool, original size, kept size, event (`capped`, or `returned` for a report moved to disk, or `archived` for a capped shell output also saved whole; also `error` and `settings_invalid`). It holds no output text and no error message.
A log over 5 MB is cut to its last 1 MB at start.

**Turn off:** `"enabled": false` in `output-caps.json`, or `AGENTGRAPH_OUTPUT_CAPS=off` in the environment, or remove the folder.

**Install:** copy this folder to `~/.config/opencode/plugins/agentgraph-output-caps/` and restart OpenCode.
**Remove:** delete that folder and restart OpenCode.

**Where the event shape comes from.** The shape (`event.tool`, `event.status`, `event.result = {output?, content, metadata?}`, where `content` is a string or a list of parts, and
OpenCode reads `event.result` back after the hook) was read from the code inside the installed OpenCode 2.3.2 program, not from a live run with this plugin.
When `content` is missing or empty, OpenCode uses `output` as the text; the plugin caps that case too (only when `output` is a string).
