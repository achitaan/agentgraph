# agentgraph-rollover

An OpenCode 2.3.x (V2 API) server plugin that resets a long worker lane to its own handoff notes, with a summary built by code
and no model call. Full description, settings and measurements: `docs/ROLLOVER.md`.

- `index.js`: the plugin (`module.exports = {id, setup(ctx)}`); plain Node, no packages.
- `rollover.json`: your settings. It ships as `{}` on purpose: every default lives in the code (the table of keys and defaults is in [`docs/ROLLOVER.md`](../docs/ROLLOVER.md)), so a key you leave out comes from the shared file (below) or the default, and a bad value means the default plus one log line. Add only the keys you want to change. An older install whose `rollover.json` still lists every key keeps those values: each key in that file still wins over the shared file and the default until you remove it.
- Every setting of the four behaviour plugins can also go in one optional file, `agentgraph-plugins.json`; see [One settings file for all four](../config/PLUGINS.md#one-settings-file-for-all-four) (the variable wins, then this plugin's own file, then the shared file).
- `test.js`: no-network test with fake events: `node rollover-plugin/test.js`.

**Install:** copy this folder to `<opencode config>/plugins/agentgraph-rollover/`, add the one needed setting
`{"compaction": {"background": false}}` to `opencode.json`, restart OpenCode.

**Where files live.** The lane's notes: `<session folder>/.opencode/handoff/<session id>.md` (`notes_dir` can move them to another folder
**under `.opencode/`**, never elsewhere), beside a `.gitignore` of `*` that the plugin creates. Everything else (`state/<session id>.json`, `rollover.log`): `<data home>/agentgraph/rollover/` (`$XDG_DATA_HOME` or
`~/.local/share`), outside every project. Nothing is written for a session the plugin does not act on.

**Main chats (off by default).** `"chat_agents": ["orchestrator"]` in `rollover.json` covers the root chat of that agent (the child sessions and every other agent keep the rules below):
a chat-shaped ask (what the notes must hold: objective, the user's rules in their words, decisions with what they replaced, work state with subagent ids, next steps, files, expensive facts; if the answer
was finished, notes and one short line), then a summary built by `handoff build --chat`: the user's own messages word for word (capped by `chat_message_chars` / `chat_user_chars`), the chat's
subagent sessions, the open nodes of the task graphs, then the notes. `chat_ask_at` moves the ask for chats only (90,000 is safer when one step can read 24,000 tokens). The summary header says what to do now (rolled at a finished answer: one line, start nothing; rolled mid-turn: carry on);
user messages and subagent reports newer than the notes are quoted and marked; chat notes under 300 characters (or naming fewer than 3 of the ask's topics) are asked for again; an unreadable database (exit 5) is a
one-off model summary, not a switch-off; `unseen_step` in the log marks a step whose end was not seen (the one-step bound). See `docs/ROLLOVER.md`, "Main chats".
**Task close:** when `agentgraph record` in such a chat's shell stores a passed run (it closed a task), it leaves a marker file `<rollover home>/closed/<session>.json` (the shell needs `OPENCODE_SESSION_ID` and the server's `AGENTGRAPH_ROLLOVER_HOME` / `XDG_DATA_HOME`; `state_dir` does not move markers); the chat's next step end decides: at a context of at
least `chat_task_min` (default 100,000; `0` is off) it is asked for notes and rolled over below `ask_at`; a smaller chat is left alone (the close is dropped there, it does not wait for the chat to grow). One marker arms one close, also after a restart. These asks have their own budget (one, plus one if the notes come back thin), do not count toward `max_asks`, and the close expires 4 step ends after the last of them. The plugin reads only the marker's time; it never sees the command or its output. See `docs/ROLLOVER.md`, "Task close".

**What it never touches:** `opencode.json`, the lane's code, git, root sessions (unless listed in `chat_agents`), the agents in `skip_agents` (by default: orchestrator,
build, plan, side-chat, council, reviewer, verifier, researcher, oracle, oracle-lite) and the hubs, council leads and team leads that `agentgraph handoff leads` prints (read once at start;
`skip_leads: false` turns that off). It sets a compaction summary only for a compaction it started; any other compaction gets a normal model summary.

**When it rolls:** the ask goes out at the first step end at or above `ask_at` (150,000 by default). It tells the lane to finish its tool call and write the
notes NOW, because the context is replaced right after. The roll starts at the first step end at or above `ask_at` where the notes cover the context
(written after the previous step ended, grown past by at most `notes_gap`, default 10,000): normally the step in which the lane wrote them. Notes followed by a
big read are not coverage; the lane is asked again. There is no `roll_at` any more (an old `rollover.json` that has it still loads; the key is ignored and logged).
When OpenCode itself starts a compaction (automatic, at about 150k) the plugin supplies the code summary too if the notes written after the last ask are fresh
(the file is read at that moment, and no step that is running began after them); otherwise OpenCode makes its normal model summary. A second compaction that arrives before any step
has ended since a rollover gets the same summary again (no build). A `handoff build` exit 4 (task unreadable) leaves that session alone for the rest of the process. When OpenCode asks for the summary the plugin checks coverage again (`hook_growth`, default 15,000). Several OpenCode processes on one session are safe: the state
file is reloaded when another process changed it.

**Subtask boundary:** a lane whose fresh notes carry a line `Boundary: subtask complete` (or `<!-- rollover:boundary -->`) and cover the context is rolled over at that
step end when the context is at or above `boundary_min` (default 35,000, below `ask_at`; `0` turns it off), with no ask, so the lane does not carry a finished subtask into the next one.
Notes that are only the marker roll nothing, and a marker that already rolled the lane never does again (its hash is kept in the state file; the notes are never edited). `boundary_min` is `0` or at least 20,000. Notes without the marker follow `ask_at` as above; `handoff build` leaves the marker line out of the summary. See `docs/ROLLOVER.md`, "Subtask boundary".

**Turn off:** `"enabled": false`, or `AGENTGRAPH_ROLLOVER=off`, or remove the folder.

**Audit:** `agentgraph handoff log [--session ID]` shows the decision log (asked, rolled, skipped, fell back, compaction_failed, ...);
`agentgraph handoff check --session ID` the notes; `AGENTGRAPH_ROLLOVER_DEBUG=1` also logs every compaction-hook call.

It uses `agentgraph handoff build` (see `agentgraph/handoff.py`) as a child process; that needs Python 3.11 or newer.
