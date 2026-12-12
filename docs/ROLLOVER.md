# Rollover: reset a long worker lane to its own notes, with no model call

A worker lane that has read a lot carries all of it on every later step, and every step pays for that again. The rollover
plugin (`rollover-plugin/`) watches the size of a lane's context. When it is large, it asks the lane to write short handoff
notes, and then replaces the whole conversation with a summary that code builds from those notes. The summary costs nothing:
no model writes it. The lane keeps its session id and carries on with the next step.

## What it does

1. **Ask** (`ask_at`, default 150,000 tokens). At the first step end where the context is at or above `ask_at` and the lane's notes do not
   cover it, the plugin sends the lane one steering message. It says: finish the tool call you are in, write the notes NOW, read and
   start nothing else first, because the context is replaced right after the notes are saved and anything done after writing them is
   lost. It names the notes file (`<work folder>/.opencode/handoff/<session id>.md`), says what to put in it (the task, decisions, what
   failed, what is done including what was already read, the exact next step in the last lines, the files that matter) and says the
   folder holds a `.gitignore` of `*`. The message is sent only while the lane's turn is still going, so the turn is not cut short.
   If the notes still do not cover the context later, the plugin asks again, at most once per `reask_steps` (2) steps and per
   `reask_growth` (10,000) tokens of growth, and at most `max_asks` (4) times between two rollovers.
2. **Roll** (no threshold of its own). At the first step end at or above `ask_at` where the notes cover the context, the plugin starts a
   compaction itself (`session.compact`): in the normal case the step in which the lane wrote its notes. There is no `roll_at` any
   more; an old `rollover.json` that still has it loads, the key is ignored and one log line says so. OpenCode then asks the plugin for the
   summary; the plugin runs
   `agentgraph handoff build --newer-than <the later of the last rollover and the first request>`, which prints the lane's first
   user message, the work folder, the files changed, the task-graph node (with its check command and reserved pointer block of pinned input artifacts and writer output path) if there is one, and the lane's notes word for word.
   OpenCode uses that text and makes no model call. The lane continues in the same run.

   **Why ask late and roll at once.** A lane reads in steps of about 25,000 tokens, one module each. Measured per-step contexts (k tokens):
   - Round-4 plugin (ask 105k, roll 120k, gap 40k), 45 turns: `... 105 106 [ask] 106 108 131 132 [roll] 8 32 ...`. The lane wrote its notes at once (106 to 108k),
     then read the next module (131k) and worked on it, and the roll at 132k used notes that end at 108k. That module's work was lost
     and read again after every rollover (cache write 358k against 308k), and the last cycle read four modules instead of two, which
     pushed it past `ask_at` for a third ask. Three off/on pairs of this plugin saved only 6.3%.
   - First plugin, 31 turns: `... 105 106 [ask] 130 132 [roll] 8 9 33 ...`. The lane happened to read first and write its notes just before the
     roll, so nothing was lost. That was luck, not design.
   - Rolling as soon as the ask is answered, with the ask at 105k, rolled at about 110k: four modules per cycle and a third rollover.
   So now the ask comes later (115k, so with 25k steps it lands between 115k and 140k) and the answer is used the moment it arrives. Notes
   that are followed by a big read are *not* an answer: the gap to the context is limited to `notes_gap`, 10,000, well under one reading
   step, so the lane is asked again instead of being rolled on notes that miss a module.
3. **Pause** (`cache_seconds`, default 300; `pause_min`, default 60,000). A new turn that starts more than `cache_seconds` after the
   lane's last step has lost its prompt cache, so it would pay full price to re-read a big context. If the context is over
   `pause_min` and the notes cover it (the same rule as the roll), the plugin rolls over before the first model step of that turn.
4. **Subtask boundary** (`boundary_min`, default 35,000). A lane that has just finished a subtask can say so in the notes it writes, with one
   line on its own: `Boundary: subtask complete` or `<!-- rollover:boundary -->` (any case; a sentence that merely contains the words
   is not a marker). At the first step end where those notes cover the context (the rule below) and the context is at or above
   `boundary_min` and still below `ask_at`, the plugin starts the same compaction as the roll, with no ask: the lane is rolled over where one
   task ends instead of 80,000 tokens later, in the middle of the next. Below `boundary_min` nothing happens, so a small chat is never
   compacted for a marker (notes written at 30,000 tokens that still cover the context at 35,000 roll then; notes that fall more than
   `notes_gap` behind do not, and the lane would have to write new ones). The notes must be written after the lane's previous step and after
   the last rollover, and notes that hold nothing but marker lines never trigger it (`handoff build` would answer exit 3 and a model summary would be paid for).
   **An old marker never rolls a lane twice.** The plugin never edits the lane's notes (a write could race the lane's own). Instead it
   keeps, in the session's state file, a hash of the notes up to and including the last marker line of the notes that rolled the lane
   (`rolledMark`, saved only when the compaction ended well, so a failed one leaves the marker armed). Notes that only get text added below
   that marker hash the same and do not roll the lane again; a new marker appended later, or notes rewritten before it, hash differently and do.
   The marker line stays in the notes file and `build` leaves it out of each summary. The summary is the usual `handoff build` text (task, node with its pointer
   block, notes), and `build` leaves the marker line out of it (the marker is a signal, not content; notes that hold only the marker are exit 3).
   Notes without a marker follow `ask_at` exactly as before. Lanes only: a root chat in `chat_agents` ignores the marker. `boundary_min: 0`
   turns it off; any other value must be 20,000 or more (a value from 1 to 19,999, or not a number, gives the default and a `settings_invalid` line). The lane is told to write the marker by its brief or prompt; the plugin never asks for it (it asks for notes only at `ask_at`).
5. **Give up** (`hard_at`, default 600,000). If the notes still do not cover the context, the plugin logs why once and goes on asking
   (up to `max_asks`); notes that arrive late are still used. OpenCode's own compaction is the backstop.

**One rule for "the notes cover the context".** The notes cover it when they were written after the previous step ended (never merely
because the file exists, and never from before the last rollover or the first request) and the context has grown past them by at most
`notes_gap` (default 10,000) tokens, well under one reading step. The plugin saves, per session,
when the notes were written and how big the context was then, so a restart of OpenCode loses nothing.

**The hook checks again.** Coverage is decided when the plugin requests the compaction, but the compaction runs at a later step
boundary. When OpenCode asks for the summary, the plugin checks again: the notes must still count, and the context may have grown at
most `hook_growth` (default 15,000) since the request. If not, it sets nothing, logs why (`fell_back`), and OpenCode makes a model
summary. If OpenCode's own compaction runs first while the plugin's request is queued, the plugin answers that one (the notes cover
it); the queued request then compacts a small context and gets a normal model summary, because the first compaction's end cleared the
request. There is no API to withdraw a queued compaction (`session.compact` and `session.wait` are all there is), so the cost is one
model summary of a small context, about $0.01 to $0.03.

**Several processes.** The desktop server and a CLI run (`opencode run --session X`) can work on one session. Before every decision the
plugin compares the state file with what this process last wrote or read (inode, size, mtime); when another process changed it, it
reloads it, drops what only this process remembered (the hard_at note; its own pending request only when the other process has rolled the session over since or has none pending), and logs `state_reloaded`. An ask and a compaction request are saved (`asked`, `rollingAt`) before they are sent, so a second process that handles the same step does not ask or compact again; another process's request blocks a new one for `compaction_patience_ms` at most. State is written to
a temp file and renamed, so a reader never sees half a file, and a torn or empty file is ignored.

**Several locations in one process.** OpenCode loads the plugin once per open location (`ctx.location`: folder, optional workspace) in one
server process, and every instance receives the events of all sessions. An instance acts only on a session whose folder is its location's
(compared as real paths, without a trailing separator, case-insensitively on Windows) and, when both name one, whose workspace is the same;
for any other session it asks nothing, requests nothing, answers no hook, writes no state and never removes its state file. A second setup for the same location and state
folder in one process (a plugin reload that did not dispose the first) stops the earlier instance (`instance_replaced`). An OpenCode without
`ctx.location` gets the earlier behaviour: every instance acts on every session.

A `compaction.unavailable` failure that arrives right after a rollover (no step has ended since it, within `compaction_patience_ms`) means a
second, queued compaction found nothing to compact yet: it is logged as `compaction_skipped` and is not counted as a failure (no waiting, no giving
up). Anywhere else it counts as before.

A session idle for 24 hours leaves the plugin's memory (swept hourly); its state comes back from the file when it next works.

**A compaction OpenCode starts itself (automatic, or a manual one) gets the code summary too, when the notes are fresh.** Measured in round 5
(child lane): the ask went out at 129k, the step that answers it carried a 25k read already in flight, so its prompt was 154k, and OpenCode's own
automatic compaction fired at that step end, before the plugin had seen the step end. The old hook answered only compactions the plugin had
requested, so OpenCode made a model summary of 153k tokens ($0.40) and the plugin's request then queued a second one ($0.02). Now, for a compaction the plugin
did not request, the hook reads the notes file itself (the plugin's state is one step behind in that race) and supplies the code summary when and only when:
the plugin has seen a step end (no saved state and a first event that is not a step end: left), the notes exist, are newer than the last rollover and the last ask,
and cover the context (written after the last step end the plugin saw, i.e. in the step that is ending, or within `notes_gap` of the context at the last step end),
and no step has started and not ended since the notes were written (notes from before a step that is running do not cover its growth: left. This rule is for OpenCode's own compaction only: a first version applied it to the plugin's own
request too, and the round 7 run showed why that is wrong: the next step normally starts before the hook of a requested compaction runs, so the requested summary fell back to a model summary, $0.40), and `handoff build --newer-than` exits 0. Notes and events are compared in whole milliseconds, so notes written in the same millisecond as an event count as older (the safe side). In every other case `event.result` stays unset and
OpenCode's normal model summary is the fallback. One log line each: `own_compaction`, reason `own-compaction: supplied` or `own-compaction: left, <reason>`.
Root chats and `skip_agents` (and the leads) stay out as before, unless an agent is named in `chat_agents` (see "Main chats"): the hook checks the scope rules again each time (a settings edit that moves a session out of scope stops the summary at once). After the hook answers, the plugin holds that
compaction as its pending request (so the step end that follows requests no second one) and ignores the one step end that carries a context at least as large
as the one that was replaced (it can arrive after the compaction ended); the next step counts normally. This applies whenever the hook supplies a summary, also for a compaction the plugin requested.
A compaction that then fails clears both, so the next end is not logged as a rollover and the next step counts.
If the plugin's *own* request is already queued when OpenCode's compaction fires first, the queued request cannot be withdrawn (the API has `session.compact` and `session.wait`
only): the first compaction gets the code summary, and the queued one, which arrives before any step has ended since the rollover, gets **the same summary again with no build**
(round 5 measured a model summary of it, $0.02, which only paraphrased the notes). The summary is kept in memory only, and given again only when no step has ended since the rollover, within `compaction_patience_ms`
of it, while the notes file is still the one it was built from, and no model-summary compaction or failure came in between; a reload of the state from another process drops it. It would be wrong if the lane had
written something new that the summary lacks: then a step would have ended (the case is excluded) or the notes would have changed (excluded too); user messages typed in between stay in OpenCode's own tail of recent messages. A request that fails the freshness check is never queued twice.

**`handoff build` exit 4 (the task cannot be read from the database)** marks the session as left alone for the rest of the process (`task_unreadable`, one log line): no more asks and no more requests, which would each end in a model summary at about 117k.

**Not done:** asking one step earlier when the observed step growth would put the answering step above `hard_at`. It needs a growth estimate in the state machine; with the own-compaction path the late answer
is now rolled with a code summary instead, so it was left out.

**A compaction that fails.** A requested compaction that ends in `session.compaction.failed` is not a rollover. The plugin then waits
5 steps before trying again, 10 after the second failure in a row; after 3 failures in a row it leaves the session alone (one
`gave_up` line in the log) until a compaction ends well. A failed `compact` call is treated the same, never retried on every step.

**Where it acts.** Only on sessions that have a parent, that is, lanes started by another agent (`workers_only`), whose agent is not
in `skip_agents` (default: `orchestrator`, `build`, `plan`, `side-chat`, `council`, `reviewer`, `verifier`, `researcher`, `oracle`, `oracle-lite`: the root agents, the council and the read-only agents of this setup; the
names come from the config layout, not from reading `opencode.json`), is not a lead that runs child sessions of its own (see below) and, when `only_agents` is not empty, is in `only_agents`. A session whose agent is
not known is left alone when either list is not empty, and so is a session that cannot be looked up (retried at most every 60 s).

**Leads.** Hubs, council leads and team leads (`structure/teams/*.md`, `agentgraph/teams.py`) run child sessions of their own and must
not be rolled over. At start the plugin runs `agentgraph handoff leads` once (a child process, never at an event), which prints their
names from the structure folder (`--structure-dir`, or the `structure_dir` setting, replaces the folder agentgraph uses), and adds them to
`skip_agents`. They are read once per process: a team added later is seen after a restart of OpenCode. If the command cannot be run the plugin logs
one line (`leads_unreadable`) and only `skip_agents` applies. `skip_leads: false` turns this off.

## Where files live, and what is never touched

- **The lane's notes**: `<session folder>/.opencode/handoff/<session id>.md`, the only file the plugin has the lane write inside a
  project. When the plugin creates that folder it also creates `.opencode/handoff/.gitignore` containing `*`, so neither the notes
  nor the `.gitignore` can be committed. (`handoff build` leaves that folder out of the changed-files list; other files under
  `.opencode/` are listed.)
- **Everything else** (per-session state `state/<session id>.json`, and the decision log `rollover.log`): one folder outside every
  project, `<data home>/agentgraph/rollover/`, where the data home is `$XDG_DATA_HOME` or `~/.local/share`
  (`AGENTGRAPH_ROLLOVER_HOME` or the `state_dir` setting replaces the whole folder; `state_dir` does not move the task-close markers, see
  [Task close](#task-close-chat_task_min)). State files older than 30 days are deleted when
  the plugin starts, and a `rollover.log` over 5 MB is cut to its last 1 MB (from a whole line; one `log_cut` line says so); a session's file goes when OpenCode reports the session deleted.
- **Nothing at all is written for a session the plugin does not act on** (a root session, a skipped agent, an unknown session): no
  state, no log line, no folder, no `.gitignore`.
- Never touched: `opencode.json` (apart from the one line you add by hand, below), the lane's code and tests, git (no commit, no stash,
  no checkout), any session the plugin does not act on. Message text is never logged; a failed compaction is logged by error type only.

## Settings

The defaults live in the plugin's code, so the `rollover.json` that ships beside it is empty (`{}`) on purpose: put in it only the keys you want to change; a missing file means these defaults. Edits are picked up without a restart. A key can also come from the optional shared file, `agentgraph-plugins.json` (section `rollover`; see "One settings file for all four" in [config/PLUGINS.md](../config/PLUGINS.md#one-settings-file-for-all-four)): per key the order is the `AGENTGRAPH_ROLLOVER*` variable, then `rollover.json`, then the shared file, then the default. An older install whose `rollover.json` still lists every key keeps those values until the keys are removed.

| key | default | meaning |
|---|---|---|
| `enabled` | `true` | `false` turns it all off |
| `ask_at`, `hard_at` | 150000, 600000 | tokens of context (plain input + cache read + cache write of the last step); each at least 20,000 and `ask_at < hard_at`. `ask_at` is where the ask goes out and the first step end where a rollover can start. `roll_at` of earlier versions is ignored with one log line |
| `boundary_min` | 35000 | tokens of context from which fresh notes with the subtask-boundary marker (see "Subtask boundary") roll the lane over below `ask_at`; `0` is off, otherwise 20,000 or more. Can be set per family |
| `families` | `{}` | overrides per model family, e.g. `{"opus": {"ask_at": 140000, "hard_at": 170000}}` (`opus`, `sonnet`, `other`) |
| `skip_agents` | orchestrator, build, plan, side-chat, council, reviewer, verifier, researcher, oracle, oracle-lite | agent names never touched. The last five are the read-only agents: they cannot write handoff notes, so an ask would only interrupt them |
| `skip_leads` | `true` | also skip the hubs, council leads and team leads that `agentgraph handoff leads` prints (read once at start) |
| `only_agents` | `[]` | when not empty, act only on these agents |
| `chat_agents` | `[]` | agents whose **root chat** is covered too (see "Main chats"); empty means root chats stay untouched. Their child sessions follow the rules above |
| `chat_ask_at` | `null` | `ask_at` for those chats (`null` = `ask_at`; ignored when it is not below `hard_at`) |
| `chat_task_min` | 100000 | tokens of context from which such a chat that has just recorded a task as closed is asked and rolled over below `ask_at` (see "Task close"); `0` is off, otherwise 20,000 or more. Can be set per family |
| `chat_message_chars`, `chat_user_chars` | 4000, 12000 | the chat summary carries the user's messages word for word: at most this many characters of one message (the middle is cut) and in all (the first and the newest are kept) |
| `workers_only` | `true` | only sessions that have a parent; `false` also acts on a top-level session |
| `notes_gap` | 10000 | the notes cover the context (roll and pause) when it grew at most this much since they were written |
| `hook_growth` | 15000 | how much the context may grow between the request for a compaction and OpenCode's call for the summary |
| `compaction_patience_ms` | 180000 | a requested compaction that has not ended after this long counts as failed |
| `reask_steps`, `reask_growth`, `max_asks` | 2, 10000, 4 | how often the lane is asked again |
| `cache_seconds`, `pause_min` | 300, 60000 | the pause trigger |
| `notes_dir` | `.opencode/handoff` | a relative folder **under `.opencode/`** of the lane's work folder, no `..`; anything else (`.`, `src`, `.opencode` itself) gives the default and one log line, because the plugin puts a `.gitignore` of `*` there. `handoff` applies the same rule to `--notes-dir` |
| `structure_dir` | found | absolute path of the structure folder the lead names are read from |
| `build_timeout_ms` | 15000 | how long `handoff build` may take |
| `agentgraph_bin` | found | path of `bin/agentgraph`; found beside the plugin or in `<config>/orchestration/bin` |
| `state_dir` | `<data home>/agentgraph/rollover` | where the state and the log live (not the task-close markers) |

**A bad value never breaks it.** A key that is not a number in its range (a string, null, too small), a malformed `rollover.json`, a
bad family override, or thresholds that are not in order give the defaults (both thresholds, `ask_at` and `hard_at`, when the order is wrong) and one
`settings_invalid` line in the log that names the keys. One setting that is valid but cannot work as meant gets a warning on the same line and is kept as
written: `chat_task_min` above 0 and at or above the chat's ask threshold (`chat_ask_at` when it is below `hard_at`, else `ask_at`) while `chat_agents`
is not empty, since every task close would then be dropped.

## Install and turn off

**Name the agent your chats really run as.** `chat_agents` is matched against the agent of the root session (the newest `agent-switched` row,
or the session's `agent`). OpenCode Desktop chats run as `build` unless another primary agent was picked; a chat run with `--agent orchestrator`
is `orchestrator`. All measured chat runs were `orchestrator`; a first live install listed only that name and did not cover the user's `build`
chats while the global setting was on. Check with `agentgraph handoff log` after the first long chat: a covered chat shows `asked`.

Copy `rollover-plugin/` to `<opencode config>/plugins/agentgraph-rollover/`; OpenCode loads it at the next start. **One setting is
needed**, one line in `opencode.json`:

```json
{ "compaction": { "background": false } }
```

Without it OpenCode writes a speculative model summary early (at about 80,000 tokens with the usual `buffer`), which it then
reuses when the plugin asks for a compaction, so the hook is never asked and the rollover costs what a normal compaction costs
(measured: $0.21 per compaction, 0 rollovers). The plugin works without any other key; the default `keep.tokens` is
left alone (the context right after a rollover was about 9,000 tokens, most of it the system prompt).

**Turn it off** with `"enabled": false`, with the environment variable `AGENTGRAPH_ROLLOVER=off`, or by removing the folder. Notes
files are not deleted; delete `.opencode/handoff/` when you want them gone.

**Audit a rollover.** `agentgraph handoff log` prints the decision log as a table (`--session ID` for one session, `--last N`):
asked, rolled, compacted (someone else's), fell back, skipped, compaction_failed, compaction_skipped, gave_up, task_closed, task_close_renewed, task_close_dropped, settings_invalid, state_reloaded, instance_replaced, leads_unreadable, log_cut, error; each with the
session, the context size, the time and a reason, never message text. `agentgraph handoff check --session ID` says whether a lane's
notes are fresh; `handoff path` and `handoff build` are what the plugin calls. To see exactly what a rollover put into the lane,
read `<project>/.opencode/handoff/<session id>.md` (the lane's own words) and run `handoff build` by hand for the same session
(`--newer-than 0`; `handoff leads` lists the agents the plugin leaves alone): the summary is the code-written parts plus those notes. Set `AGENTGRAPH_ROLLOVER_DEBUG=1` to log every
compaction-hook call too.

## Main chats (`chat_agents`)

Off by default: with `chat_agents` empty a root chat gets no ask, no state file and no summary (a test says so). With `"chat_agents": ["orchestrator"]`
the **root** session of that agent (matched by name, any case) is covered even though the agent is in `skip_agents` and `workers_only` is true; its
child sessions and every other agent follow the old rules. Nothing is added to an agent file: the ask carries everything.

**The ask** (at `chat_ask_at`, else `ask_at`) tells the orchestrator that code will build the new context from three things only (its notes, the user's own
messages, the list of its subagent sessions with the task graphs), so anything else is lost, and what the notes must hold: the objective; the user's
requirements and limits with the user's words quoted where they set a rule, a name or a number; the decisions and approvals, each with the one it replaced;
the work state (done, running with each subagent's session id and what it was asked, blocked and on what); the next steps in order; the files that matter;
facts that were expensive to find. If the answer to the user was already finished it writes the notes and ends with one short line; mid-work it writes them
and carries on. A chat is asked at the end of an answer as well as mid-turn. **Measured in a headless multi-message run: both happen.** Mid-turn the ask
arrives between two steps and the notes are one more step; after an answer it starts a new turn (also after the turn went idle), with the notes and the
one line. Both ended in a rollover with the work resumed.

**The summary** (`handoff build --chat`; chosen by the plugin, and by the database for a session with no parent when no flag is given) is, in order:
a header with **what to do now** (below); the user's messages word for word, oldest first (per message and in all capped by the two settings above, and
both clamped to the limit: the messages never take more than half the room, one message never more than half of that; the first, the newest and any that arrived
after the notes are kept and one line says how many were left out; a message newer than the notes is always kept and marked "arrived after the notes were
written"); the subagent reports that arrived after the notes were written (word for word, up to `--report-chars`, 8,000); the sessions this chat started (id, agent, what it was asked, running or finished; the newest report of a resumed child decides its state (`ORDER BY seq`); running first, "(the oldest finished ones)" are the ones cut); the sessions this chat started (id, agent, what it was asked, running or finished; running first); the task graphs of the project
(`.opencode/graph/*.json`: the nodes that are not passed with their status; graphs that passed are only counted); then the notes. The notes come last, so
that their next steps are at the end. Limit 30,000 characters; the user's messages and the notes get their room first.

- **Which messages count as the user's.** Only stored rows of type `user`. A subagent's report, a shell job, a goal and the plugin's own ask are rows of type `synthetic`
  (with `metadata.source`), a reminder is `system`: all left out. Not told apart: a `user` row made by a command or skill expansion or sent by a script looks like typing.
- **After a second rollover.** The earlier user messages are not gone: OpenCode keeps every row in its database (only the model stops seeing them), and the build reads
  all rows of the session each time, so each summary carries them again. Nothing is copied forward and no extra file exists (tested: a message from before a
  compaction row is in the summary).
- **State at the roll (the header).** The build reads the stored rows: this cycle's **last** ask (a `synthetic` row from the plugin, after the last compaction; the last
  one is the ask the notes answer, a thin-notes re-ask included) and the assistant row before it. *Answered* (that row finished with `stop` and is newer than the last user message): "reply with one short line, start no work, call no tool, wait"; a chat that was
  asked at a finished answer must not start unrequested work after the roll. *Mid-turn* (any other finish): "carry on from the next steps in the notes", so a chat rolled mid-work
  is not stopped. *Late* (a user message stored after the notes file was written): "read it and act on it first". *During* (a user message stored after the
  step that wrote the notes had started and before the file was saved; an assistant row is made when its step starts, so the model may never have seen the message): "unless the
  notes show it was handled, act on it first"; without this case such a message got the *answered* header ("start no work, wait") and the user's new request sat unanswered.
  *Unknown* (OpenCode's own compaction, no ask this cycle): either, as the notes say. Tests:
  `test_the_header_says_what_to_do_at_a_finished_answer_...`.
- **Running subagents and late reports.** A child is "running" until its report is in the chat (or the session row says it finished). A subagent report (a `synthetic` row,
  `metadata.source` subagent) whose time is later than the notes file, or whose row comes after the last ask, or (no ask in the cycle) which was stored after the step that
  wrote the notes had started (the notes step was running, so the model never saw it), is **quoted word for word** in its own section ("arrived after the notes were written") above the notes,
  so a chat with several workers does not fall back to a paid model summary each time; it is exit 3 only when the late reports are more than `--report-chars` (or a third of the
  room). A user message newer than the notes is always quoted and marked the same way; one typed while the notes were being written is always quoted and marked "the notes may not
  mention it". Reports from before the last ask are not quoted (the notes have them). A report that arrives
  between the ask and the roll is also a step that grew the context: inside `notes_gap` the roll goes on, beyond it the chat is asked again or, at OpenCode's own compaction, gets
  a model summary.
- **Notes floor.** Chat notes are valid only with at least 300 characters and at least 3 of the 6 topics the ask names (objective, requirements/limits, decisions, work state,
  next steps, files; matched by words, so this is a cheap check and not proof of quality). Under it the build exits 3; the plugin applies the same floor (it reads the notes file; a test compares the two), counts such notes as no notes,
  asks again at the next step end (not after `reask_steps`; the ask limits still hold) with a line saying they were too short, and at OpenCode's own compaction gives no code summary.
  Lanes keep any non-empty notes.
- **One step not seen.** The compaction hook measures growth as `lastCtx - roll.ctx` from the step ends it saw. A step that began after the request and whose end was not seen
  counts as 0 growth, so what it added is not checked; the summary replaces it (the user's messages and late reports are read from the database, not from the steps). The bound is
  one step. `summary_supplied` and `own_compaction` log `unseen_step` (true when the last step started after the request and has not ended).
- **Exit codes** as for a lane: 3 stale or thin notes, or late reports that do not fit; 4 for a lane whose task cannot be read (the plugin then leaves the session alone); **5** for a
  chat whose database or user messages (or the child list) cannot be read: a one-off, the compaction gets a model summary and the chat is asked and rolled again later.
- **Real layout.** OpenCode stores a compaction summary as a `compaction` row (text in `data.summary`, never a `user` row), no message is stored to continue after a compaction, the
  plugin's ask and a subagent's report are `synthetic` rows; so the second summary carries no earlier summary inside a "### Message" block (`RealLayout` tests, built on the real columns).

**Measured** (scripted 6-message chat with the `orchestrator` agent, Sonnet 5.5 as stored in the turns; sign-off word, a rule, a number that is later changed, one worker; reads to about 146k; `r1/measure.py --chat`, `r1/runs.jsonl`):

| run | dollars | weighted tokens | asks / rollovers / compactions (model summaries) | largest context | recall of word, rule, number, worker | code summary |
|---|---|---|---|---|---|---|
| plugin off | 0.7271 | 363,572 | 0 / 0 / 1 (1) | 146,617 | 4 of 4 | none |
| on, default `ask_at` (run 1) | 0.7877 | 393,857 | 1 / 1 / 1 (0) | 147,767 | 4 of 4 | 6,453 chars |
| on, default `ask_at` (run 2) | 0.9723 | 486,133 | 1 / 0 / 1 (1) | 146,621 | 4 of 4 | none |
| on, `chat_ask_at` 90000 (run 1) | 0.7168 | 358,381 | 2 / 2 / 2 (0) | 105,525 | 4 of 4 | 3,475 and 5,611 chars |
| on, `chat_ask_at` 90000 (run 2) | 0.7211 | 360,569 | 2 / 2 / 2 (0) | 105,510 | 4 of 4 | 3,394 and 5,252 chars |

The notes turn cost $0.05 to $0.10 (25,656 to 48,496 weighted tokens). **Run 2 at the default failed**: the ask went out at 122,791, but the next read added
about 24,000 tokens and OpenCode started its own compaction before the chat had written anything, so the code summary could not be used and a model summary
($0.43) was made. A chat that reads big files in one step needs `chat_ask_at` lower: at 90,000 both runs got code summaries and no model summary, at the
price of one more roll. On this short chat the plugin is only level with the plugin off (-1.4% and -0.9% weighted tokens, one run each at 90,000 against one off run);
what it removes is the model summary and the dependence on what that summary keeps. A longer chat is not measured.

### Task close (`chat_task_min`)

A listed chat would otherwise carry every finished task until `chat_ask_at`. When `agentgraph record` (the ledger command the orchestrator runs
when it closes a task graph), run in the chat's own shell, stores a passed run, it leaves a marker file; at the chat's next step end the plugin
reads it and notes the time of that close (`taskClosedAt` in the state file; `task_closed` in the log, with the session and nothing else). The
size is decided at that same step end, the one that reads the marker: with the context at or above `chat_task_min` (default 100,000) and still
below `ask_at`, the chat gets the usual chat ask with one sentence in front saying a task was just recorded as closed; with the context below
`chat_task_min`, the close is dropped right there (`task_close_dropped`), so a small chat is never asked for it and a close does not wait for the
chat to grow. Once asked, at the first step end where its notes cover the context the compaction is requested (reason `task closed <context>`)
through the same path, guards and `handoff build --chat` summary as any chat rollover. The chat keeps its session. At or above `ask_at` a pending
close is ignored and the chat is asked and rolled exactly as before.

- **What counts.** One `agentgraph record` call that stores at least one run with the outcome `passed`. Nothing stored (`skipped <task>:
  unfinished`, `not recorded <task>: unchanged`, a graph `check` rejects, no graph found), a run stored with `--abandoned`, `--help` or a failed
  call writes no marker. A call that stores one passed graph and rejects another (exit code 1) writes one: a task did close. The plugin never sees
  a command or its output.
- **The marker.** `<rollover home>/closed/<session>.json`, holding `{"t": <time in ms>}` and nothing else, written atomically. The session is the
  shell's `OPENCODE_SESSION_ID` (OpenCode sets it for its shell tool); a missing one, or one that is not `ses_` followed by letters, digits, `_` or
  `-` (at most 100 characters in all), writes nothing. Writing it is best effort: it never changes what `agentgraph record` prints or its exit
  code. The folder is fixed by one rule on both sides: `AGENTGRAPH_ROLLOVER_HOME` when it is set to an absolute path, else
  `<data home>/agentgraph/rollover` (the data home is `$XDG_DATA_HOME` when absolute, else `~/.local/share`), then `closed/`. Absolute means a
  leading `/`; on Windows exactly two forms: a drive letter followed by `\` or `/` (`C:\x`, `C:/x`), or two separators (`\` or `/`, mixed or not)
  followed by any character that is not one (`\\server\share`, `//server/share`, and so also `\\server` alone, `\\?\C:\x` and `\\.\x`). Anything
  else counts as not set on both sides, whatever the Python version: a path rooted without a drive (`\x`, `/x`), a drive without a separator
  (`C:x`), three separators (`\\\x`). The same rule picks the folder of the state files and
  the log when `state_dir` is not set. The plugin's
  `state_dir` setting moves the state files and the log only and has no effect on where markers are written or looked for. Each write removes markers and leftover temporary files (`tmp` and eight letters, digits or `_`, as an
  interrupted write leaves them) older than a day, for chats that never had another step end: plain files with those names only, never a link, a
  folder or any other file in the folder. The test suites clear `OPENCODE_SESSION_ID`, so a
  test run from a chat's shell marks nothing.
- **Reading it.** At every step end of a listed chat with `chat_task_min` above 0 (and only by the plugin instance whose location owns the session)
  the plugin opens the file: one failed open, nothing more, when there is none. A lane, an unlisted chat or `chat_task_min: 0` never looks, and its
  marker stays until the next write sweeps it. A marker whose time is within 10 minutes of now arms the close; the state is saved before the file is
  removed. The ten minutes run from the `record` to the end of the step it ran in: a step that runs on for more than ten minutes after the
  `record` drops the close with `marker_stale`. Everything is decided on that one handle, and no path is checked
  first: the open does not wait for a pipe and, on POSIX, refuses a link (Windows has neither flag; a link is followed there, and only a time is
  ever taken from the file); the handle must be a plain file of at most 4 KB, and at most 4 KB and one byte is read from it. A marker that is
  stale (its time more than 10 minutes from now, either way), unreadable (its content is not a marker: not a plain file, a link on POSIX, over
  4 KB from the start or grown past it, not JSON, no positive `t`) or no newer than the last rollover (that rollover already covered the task) is
  removed with one `task_close_dropped` row whose reason is `marker_stale`, `marker_unreadable`, `marker_before_rollover` or `marker_not_later`. An I/O error while
  opening, checking or reading it (`EMFILE`, `EIO`, `EACCES` and anything else that is not about its content) is not `marker_unreadable`: the
  file is left, nothing is armed, and it is tried again at the next step end; the first such error writes one `error` row per plugin instance,
  later ones none. So that a marker that can never be read does not stay, one whose modification time is more than 10 minutes from now is then
  removed as `marker_stale`. A drop row is written only once the marker is gone (one already gone when it is removed counts): a
  marker that cannot be removed writes none. On the content paths such a marker is acted on once per process; on the I/O path its removal is
  tried again, silently, at each step end. A marker that armed a close never arms another, in any process or after a restart: the state file keeps
  the time of the last marker that armed one (`markerTaken`), which no drop, rollover or reset clears, and only a later time (a later `record`) arms
  again. A marker whose time is not later is removed with one `task_close_dropped` row, reason `marker_not_later`, with the marker's time
  (`marker`) and the armed one (`armed`). Expected failures are handled where they happen;
  an unexpected throw anywhere in the marker check (for example the home folder cannot be found) writes one `error` row, and the step end goes
  on as if there were no marker.
- **What the host needs.** The shell that runs `agentgraph record` must carry `OPENCODE_SESSION_ID`, and it must have the same
  `AGENTGRAPH_ROLLOVER_HOME` and `XDG_DATA_HOME` as the OpenCode server (both unset is the same), since those two decide the marker folder on
  each side.
  **How to tell it is not working:** an `agentgraph record` that recorded a task in a listed chat, and no `task_closed` row for that chat at its next
  step end (`agentgraph handoff log --session ID`); then check the two points above and `ls <rollover home>/closed/`. With `state_dir` set (and
  `AGENTGRAPH_ROLLOVER_HOME` not), the log is `<state_dir>/rollover.log`, which `handoff log` does not find by itself: add `--home <state_dir>`.
- **Rows.** `task_closed` (a close armed), `task_close_renewed` (a marker while a close was pending: only its time moved), `task_close_dropped`
  (reason `marker_stale`, `marker_unreadable`, `marker_before_rollover`, `marker_not_later`, `window_passed`, or the `chat_task_min` / off text). Each has the usual
  fields; the reason is a fixed text.
- **Its own budget, and the close expires.** Task-close asks have their own budget and do not count toward `max_asks`: one ask with the lead
  sentence, then one more (the thin-notes text, without the lead) only if the notes that come back are thin. If the notes do not cover the
  context within 4 step ends after the last task-close ask, the close is dropped (`task_close_dropped`, reason `window_passed`) and all its state is
  cleared; it is also cleared by a rollover and dropped at a step end below `chat_task_min`. A second close while one is pending only moves its time;
  a close after a drop is a new one with a fresh budget.
- Lanes are never affected (a lane that runs the same command is left as it is); with `chat_agents` empty nothing changes. Several processes share the
  pending close through the state file, and the existing rules (an ask and a request are saved before they are sent) keep it from being acted on twice.
- **Known limits.** A bare `agentgraph record` stores every changed passed graph (an old graph with refreshed cost fields, another chat's graph in
  the same project), so it can mark a close that is not the chat's current work; the presets run `agentgraph record --task <task>`, which limits it
  to that task. The feature relies on OpenCode giving each session's shell its own `OPENCODE_SESSION_ID`: if a subagent's shell carried the root
  chat's id, a team lead recording its own sub-graph would roll the chat over in the middle of a task (to check on a host: the value in a
  subagent's shell differs from the root chat's). Two processes that own one location can both read a marker before either removes it, and both
  ask. A clock stepped back after a close was armed hides the next close until the clock passes the armed marker's time: its marker is dropped
  (`marker_not_later`, both times in the row), so the loss shows in the log.

## `handoff build`: exit codes and size

0 summary printed; 3 notes missing, empty, or written before `--newer-than` (without it: older than `--max-age`, default 1800 s);
**4 the task (the lane's first user message) could not be read** from the database (locked, unreadable or absent): no summary is
printed, the plugin falls back to a normal model summary, because a summary without the task is worse than none; 1 other failure;
2 bad arguments. The database is found like the rest of `agentgraph` finds it (`sources.DB_PATH`), or under `$XDG_DATA_HOME/opencode/`
when that is set. The summary stays under `--limit` (24,000 characters): the task keeps its room first (up to 6,000 characters), the
other code-written parts and the notes share the rest, and notes that are too long keep their head and their last 2,000 characters
(where the next step is), with the cut marked. A git command that times out is said (`git timed out`) and the build carries on
without the list of files.

## Fallback

If the notes are missing or old, the task cannot be read, the build fails or takes too long, or the plugin errors, nothing is set and
OpenCode makes its own model summary as before. If `handoff build` cannot start at all (exit 2, or the command is missing; `bin/agentgraph`
needs Python 3.11 or newer), the plugin logs one line, `build_unavailable`, and asks no lane for notes in that process. Every handler
catches and logs its own errors; the plugin never throws into OpenCode. Events are queued per session, so a slow call for one session
does not hold up another, and nothing waits on the compaction itself (`compact` returns when the request is queued: 2 ms measured).

**A request queued behind a compaction the hook was never asked about.** Seen at the first rollover of a real main chat (2026-11-22,
agent `build`): the plugin requested its compaction at 148,227 tokens, and within 10 ms OpenCode recorded an `auto` compaction that
completed in 2 ms: it applied a model summary it had prepared about two hours earlier, a minute before `compaction.background: false`
was installed ($1.18, most likely paid then). The hook was not called for it. The plugin's own request ran 8 seconds later on a
context of 58,945 tokens; the notes were 29 ms older than the rollover just recorded, so the hook left it and OpenCode wrote a second
model summary ($0.76). Since then the plugin remembers such a request (`queued`): when an `auto` compaction ends that the hook was
not asked about while a request of the plugin's is pending, the next hook call is answered from the same notes, built against the old
cycle's time. The bounds: the notes file is unchanged, at most one step since (ended or still running), that step wrote no more than
`hook_growth` tokens when its end was seen, within `compaction_patience_ms`, and never behind a `manual` compaction (which may be the
request itself). Not measurable at a step boundary, as on the normal path: the tool results of that one step, and the output of a
step that is still running when the hook fires. The log line is `own_compaction` with `supplied, the request queued behind a
compaction the hook was not asked about`. Covered by the tests named `live:`; not yet seen in a real run.

The second rollover of the same chat, asked at 91,013 tokens with nothing prepared beforehand, went as designed: `asked`, `roll_requested`,
`summary_supplied`, `rolled`, cost 0, the compaction row completed in 122 ms, and the chat carried on from its notes.

## What was measured

OpenCode 2.3.2, Sonnet 5.5, one task of 12 generated modules (about 280,000 tokens of reading, a sign-off word given only in the
first message). Single runs, on a scratch config:

| | dollars | weighted tokens | turns | largest context | compactions |
|---|---|---|---|---|---|
| off, as the live config is | 1.36 | 679,817 | 27 | 154,672 | 2 (model summaries, $0.43) |
| off, with `background:false` | 1.79 | 895,851 | 31 | 156,364 | 2 (model summaries, $0.78) |
| on | 1.02 | 511,344 | 31 | 134,383 | 2 rollovers, $0 |

After the second round of fixes (hook only for the plugin's own compaction, one coverage rule, state outside the project, back-off, validated
settings), the same task with the plugin on and `compaction.background: false`, one full run: 511,666 weighted tokens ($1.02, 31 turns,
largest context 134,395, 2 asks, 2 rollovers at $0, check passed, sign-off word right) against the 3-run mean of 689,268 with the plugin
off: -25.8%. A child lane through the task tool: 603,921 weighted tokens ($1.21, 3 asks, 2 rollovers, check passed, word right). Writing
the notes took 2,777 output tokens in the full run (3,991 in the child run); the step that answers an ask, all counted, was 85,990
weighted tokens (69,411), most of it the cache read every step pays anyway. A manual compaction with the context past `ask_at` and no
notes got a normal model summary ($0.21) and the log said why. A compaction that failed shows as `session.compaction.failed` with an
`error.type`; a compaction that ended well as `session.compaction.ended`, which has no status field.

Round 7, one run (`--plugin on --child`, label `r1fix7`, $1.46): 729,925 weighted tokens; cycle 1 fell back to a model summary ($0.40) because of a guard that was then removed (see the item-1 note above), cycle 2 got the code summary from the own-compaction path at 157k. Not repeated after the fix.

Round 6 (the hook also answers OpenCode's own compaction when the notes are fresh), label `r1fix6`, `compaction.background: false`, one run each:

| run | weighted tokens | dollars | turns | asks | plugin rollovers | compactions (model summaries) | largest context | cache write |
|---|---|---|---|---|---|---|---|---|
| off, child | 739,594 | 1.48 | 34 | 0 | 0 | 2 (2) | 157,425 | 481,927 |
| on, child 1 | 530,060 | 1.06 | 32 | 2 | 2 (own-compaction supplied) | 2 (0) | 157,860 | 318,101 |
| on, child 2 | 541,877 | 1.08 | 45 | 2 | 2 | 2 (0) | 134,500 | 281,536 |
| on, full | 567,917 | 1.14 | 42 | 2 | 2 | 2 (0) | 134,507 | 308,839 |

All passed the check and the sign-off word. Child on against child off (mean of the two on runs, 535,969 weighted tokens, $1.07): -27.5% in weighted tokens and in dollars. The full run
(567,917) is -17.5% against the off mean of 688,209. Child-on run 1 had the round-5 failure shape: `19 20 20 8 32 32 56 57 81 82 106 106 130 131 [ask] 155 [roll] 9 10 34 34 59 59 83 84 108 109 133 133 [ask] 158 [roll] 9 10 10 10`:
the answering step at 155k and 158k, OpenCode's own compaction first, and now the hook gave it the code summary (log: `own_compaction: supplied`, 2 times; model summaries 0). In the off child run both compactions are OpenCode's own model summaries at 153k and 157k ($0.42).
Run 2 rolled at 132k and 133k by the plugin's own request. The context of 155k to 158k in run 1 is the step before the roll, not a step after it; it is the size the lane had when the ask was answered.

Round 5 (ask late at 115k, roll at the step end that holds the answer, `notes_gap` 10,000, `hook_growth` 15,000, no `roll_at`), label `r1fix5`, plugin on,
`compaction.background: false`. Three full runs: 569,763 / 569,025 / 568,718 weighted tokens ($1.14 each, 42 turns, 2 asks, 2 rollovers at $0, largest context
134,260 / 134,471 / 134,625, cache write 311,448 / 308,782 / 309,043). Mean 569,169 against the off mean of all six off runs, 688,209: **-17.3%**, and the three
runs are within 0.2% of each other. No module was read again after a rollover. Per-step context of the first run (k tokens):
`8 31 32 56 57 57 81 82 82 106 106 106 130 131 [ask] 131 133 [roll] 9 33 33 34 58 58 58 82 83 83 107 108 108 132 132 [ask] 133 134 [roll] 9 33 33 34 58 58 58 59 59`
(five modules, then five, then two: twelve reads, the notes are written in the step right after the ask and the roll follows at once).
**The child-lane run did not work:** 945,992 weighted tokens ($1.89, 33 turns, 2 asks, 0 plugin rollovers, 4 compactions, largest context 156,774).
Its lane's steps fall on other sizes: `8 31 32 56 56 81 81 105 105 129 129 [ask] 154 [roll] 9 [roll] 9 33 33 58 58 82 83 107 107 132 132 [ask] 157 [roll] 9 [roll] 8 8 9 9`.
The ask went out at 129k; the step that answers it carries the 25k read that was already in flight, so its prompt is 154k, and at the end of that step OpenCode's
own automatic compaction started (reason `auto`, 4 ms before the plugin's request) and made a model summary of 153k tokens ($0.40); the plugin's request then
queued a second compaction on the small context ($0.02, also a model summary). Same in the second cycle (157k). The plugin's hook correctly gave
neither a code summary (the first was not its own, the second had its request cleared), as designed in round 3; the cost of that design is these $0.83. In the earlier child runs the plugin's own
request won this race at 158k (round 2) or the lane's steps landed lower. So the limit of this design is a lane whose step sizes put the answering step at about 150k or more.

Round 4 (the early roll removed: a rollover needs the context at or above `roll_at` and the notes within `notes_gap`), label `r1fix3`, plugin on,
`compaction.background: false`: full run 1 648,452 weighted tokens ($1.30, 45 turns, 3 asks, 2 rollovers, largest context 133,790); full run 2 572,437
($1.14, 37 turns, 2 asks, 2 rollovers, 134,187); child lane 543,425 ($1.09, 34 turns, 2 asks, 2 rollovers, 134,612). All passed check and sign-off word.
Mean of the two full runs 610,445 against the off mean of 689,268: -11.4%. Two rollovers again, no context over 135k, but the saving
did not come back to round 2's -25.8%: the two full runs differ by 76,000 tokens from each other (the task's own length varies, 37 vs 45 turns), so with
three or four runs a mean is needed before comparing rounds. Round 3 (with the early roll) is kept below for the record.

Round 3 (state reload, roll at the answered ask, hook re-check, leads, `notes_dir` rule), label `r1fix2`, one run each, plugin on, `compaction.background: false`:
full 607,051 weighted tokens ($1.21, 37 turns, 3 asks, 3 rollovers at $0, largest context 133,005); child lane 620,699 ($1.24, 44 turns, 3 asks, 3
rollovers, largest context 132,223); both passed the check and the sign-off word. Against round 2 (511,666 / 134,395 full; 603,921 / 158,029 child)
rolling earlier made the full run **dearer** (+18.6%: three rollovers, not two, each paying the roughly 8,900-token restart and a cache write)
and the child run about the same (+2.8%), but the largest context fell by 25,000 tokens in the child run. Against the off mean of 689,268 the
full run is -11.9% and the child run -9.9%. These are single runs; round 2's 511,666 was likely the low end. The notes-writing step cost 3,801 / 3,921
output tokens and 37,458 / 38,094 weighted tokens in all. If the extra rollover is not worth it for your tasks, raise `ask_at`.

Both tasks passed their check and the sign-off word was right in all three. A killed process during a rollover left a session that
finished. A lane started through the task tool is seen, rolled over and finishes, and its parent gets the result.

## Not covered

- Main chats: single runs; a chat whose single step adds more tokens than the room between the ask and OpenCode's own compaction (a 24,000-token read at 122,791 against a compaction at about 146,000) can still get a
  model summary; the `user` rows that are really a command or skill expansion are carried as typing; a chat whose notes the model writes thinly loses what is not in them (the user's messages and the subagent list are carried by code); the plugin does not read the subagents' results, only the notes can carry them.

- Single runs; the spread between runs is not known. The 3-against-3 comparison is separate.
- The lane's own decisions survive only if it writes them into the notes (the first user message is always kept). A lane told
  to keep something out of files lost it in a probe.
- The summary replaces only the old part; the last `keep.tokens` of messages stay word for word.
- A boundary roll depends on the lane writing the marker itself (nothing in the plugin asks for it below `ask_at`), and on the notes being written in the step that finishes the subtask; it is covered by the fake-event tests, not by a live run.
- A rollover starts at a step boundary at or above `ask_at`, so the context can pass it by one step (about 10,000 to 25,000 tokens).
- After a kill during a rollover, OpenCode may re-run the queued compaction in the next process with a model summary of the small
  context ($0.03 measured).
- Only the model families and settings above; nothing tested with another provider or with `compaction.auto: false`.
