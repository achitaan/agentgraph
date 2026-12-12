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

**What it never touches:** file parts (images, PDFs), errors, results already under the cap, and the tools in `exempt_tools` (default: `edit`, `write`,
`question`, `skill`, `subagent`, `task_status`, `task_message`, `task_reply`, `task_cancel`, `interview_submit_state`). If anything unexpected
happens, the result is left exactly as it was and an `error` line goes to the log with only the error's class name (for example `TypeError`) or a fixed code, never any part of its message. It never throws into OpenCode.

**Files**

Every setting of the four behaviour plugins can also go in one optional file, `agentgraph-plugins.json`; see [One settings file for all four](../config/PLUGINS.md#one-settings-file-for-all-four) (the variable wins, then this plugin's own file, then the shared file).

- `index.js`: the plugin (`module.exports = {id, setup(ctx)}`); plain Node, no packages.
- `output-caps.json`: your settings. It ships as `{}` on purpose: the defaults live in the code and are listed here, so a key you leave out comes from the shared file (above) or the default. A missing file means the defaults; a bad value means the default for that key plus one `settings_invalid` log line. An older install whose file still lists every key keeps those values: each key in it still wins over the shared file and the default until you remove it.
  Defaults: `enabled` (true), `read_chars` (40000), `other_chars` (20000), `head_share` (0.7: the share kept from the start), `exempt_tools` (the list above),
  `return_chars` (6000: see above), `log_dir` (null: the default folder below). The file is read again when it changes.
- `test.js`: no-network test with made-up results: `node output-caps-plugin/test.js`.

**Log.** `~/.local/share/agentgraph/output-caps/output-caps.log` (`$XDG_DATA_HOME` is honoured; `AGENTGRAPH_OUTPUT_CAPS_HOME` or `log_dir` moves it).
One JSON line per cut: time, session, tool, original size, kept size, event (`capped`, or `returned` for a report moved to disk; also `error` and `settings_invalid`). It holds no output text and no error message.
A log over 5 MB is cut to its last 1 MB at start.

**Turn off:** `"enabled": false` in `output-caps.json`, or `AGENTGRAPH_OUTPUT_CAPS=off` in the environment, or remove the folder.

**Install:** copy this folder to `~/.config/opencode/plugins/agentgraph-output-caps/` and restart OpenCode.
**Remove:** delete that folder and restart OpenCode.

**Where the event shape comes from.** The shape (`event.tool`, `event.status`, `event.result = {output?, content, metadata?}`, where `content` is a string or a list of parts, and
OpenCode reads `event.result` back after the hook) was read from the code inside the installed OpenCode 2.3.2 program, not from a live run with this plugin.
When `content` is missing or empty, OpenCode uses `output` as the text; the plugin caps that case too (only when `output` is a string).
