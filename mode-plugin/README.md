# agentgraph-mode

An OpenCode V2 server plugin for the Auto / Ask execution mode and per-preset orchestration.

**What it does.** The toolkit keeps one small file, `agentgraph-mode.json`, beside `oh-my-opencode-slim.json` in OpenCode's config folder:
`{"version": 1, "mode": "ask" | "auto", "updated": "2026-12-05T09:30:00Z"}` (`agentgraph mode show|set auto|ask`, `POST /api/mode`, or the
mode switch in the page). On every turn the plugin's `context` hook reads it:

- **auto**: it adds ONE short text entry at the END of `event.system`: the opt-out of clarifying questions, plan confirmations and permission pauses
  (full approval within the agent's role), with a short delivery rule (see [Auto keeps going](#auto-keeps-going)). It goes last so the start of the
  prompt (the cached prefix) never changes, and it is never added twice.
- **ask** (the default after the shared fallback): no Auto instruction is added. Auto does not bypass host permission checks.

## Auto keeps going

Auto is meant to finish in-scope work, not to stop at the first result. Two parts, both fixed text, both Auto only (Ask is unchanged):

1. **The standing rule** (inside the Auto entry, under 500 characters, the same on every turn so the cached prefix is stable): no clarifying
   questions, plan confirmations, permission pauses or question tool; within the agent's role, full approval to plan, delegate, implement, verify and fix
   the task; edits of prompts/config/settings and pushes only if requested; required CI watched once per pushed commit in the background; continue to
   verified completion and never close on pending. It respects scope, a user stop, host permissions and cost/usage limits, and pauses for
   destructive/irreversible steps or missing access.
2. **A runtime reinforcement** (`RETURN_TEXT`, under 300 characters, one more fixed entry after the Auto entry, saying a return is an action trigger,
   not a stop) on the root chat's calls after a real background delivery. Measured against the local V2 CLI (`check_host.py`): when a background
   `subagent` or `shell` finishes, the host adds a user message to the root with `metadata: {source, state, ...}` (its text is a `<background-result>`
   block). The plugin looks ONLY at that host-written metadata on the newest user message of `event.messages`: `source` must be exactly `subagent` or
   `shell` and `state` exactly `completed`. A command that exits nonzero (a failing CI run) is still delivered as `completed`, so it counts. Anything
   else gets nothing: other sources (the rollover plugin's steer, goals, codemode, unknown ones) and other states (cancelled, interrupted, error, failed,
   unknown: no evidence the host delivers `failed` as a wake-up, so it is not allowed). Message text, tool results and the user's own words are never
   read or copied, so a string typed or printed by a tool cannot trigger or steer it. It applies only when the chat is a root (`ctx.session.get` says it
   has no parent; a failed, missing or slow lookup counts as "not a root" and adds nothing; the answer is kept per chat) and only while no newer real
   user prompt (or other newer user message) follows the delivery.

*Guarantees.* Ask never gets either part. Fixed text, no output interpolation. No timers, daemons or prompts of its own: it only edits the system
prompt of a turn the host already runs. A turn with no delivery is byte for byte the old prompt. The reinforcement is added at most once per event and
stays the same for the rest of that turn's calls (one cache change when it first appears, then stable). The lookup runs only on a turn that follows a
delivery. Host permissions, explicit stops, destructive or access blockers and cost/usage limits still win, and nothing resets or refills a helper budget.

*Limits.* A prompt can steer a model, not force it: it cannot make a stopped session run (nothing runs while the host is idle, and the plugin never
sends a prompt), cannot raise a provider limit, and a model may still stop early. Foreground tool results arrive as tool messages, not deliveries;
the standing rule covers them. A host that does not mark deliveries this way gets the standing rule only. The CI watcher itself is the agent's job
under the standing rule; the plugin starts nothing.

## Orchestration

The [preset command](../COMMANDS.md#presets-and-saved-setups) can explicitly set a shared default beside the preset
config, e.g. `{"version":1,"presets":{"normal":"minimal"}}`. The Run panel edits only the watched chat.
Its override lives in `agentgraph-session-policies/<sha256-of-root-id>.json`. Standard explicitly opts out
in that chat; Use preset clears the override. Child sessions inherit the same root's ceiling, not the last
chat viewed. Missing defaults mean Standard. A malformed policy blocks new native helper calls.

| Profile | Maximum direct calls per admitted request |
| --- | --- |
| `solo` | 0 |
| `minimal` | 1 |
| `adaptive` | 0 for narrow work, 1 for medium scope, 3 for broad work |
| `saver` | 0 except for broad work, where it allows 1 |

This is a heuristic ceiling, not a requirement to spend it. The plugin looks at the first 16,384 UTF-16 code
units of request text, not the repository. Examples: a typo, three named source files or a refactor, five
files or a request for parallel work. Asking to save costs reduces Adaptive to Saver; “main chat only” overrides
restricted profiles. A new admission only resets usage once its message reaches the model. Tool continuations,
synthetic background results and retries do not refill the budget.

On V2 with the plugin enabled, the `context` hook removes exhausted `subagent`/`task` tools and `execute.before`
reserves each call before the host starts it. Reservations include failed calls and follow-ups. Only `build`
and `orchestrator` get an allowance; nested delegation and new councils are blocked under restricted profiles.
Previously started work is not cancelled. Switching restrictions mid-request may require a new prompt.
This is not a sandbox, a dollar cap, or a block on external programs launched from a shell. A missing, disabled
or outdated plugin cannot enforce a saved preference. Use `/reload` after updating the plugin.

The graph shows active and previous workers and their parents, plus eligible standby roles. `agentgraph-routing/` holds
up to 256 shared-default cache slots and one observation per explicitly restricted chat. They contain
a session digest, preset, profile, limit and usage. No prompt text.
The view ignores stale or mismatched entries; missing observations never authorize anything.
Run `python3 mode-plugin/check_host.py /absolute/path/to/opencode` for a local, scripted V2 test of actual child counts and of the background-return reinforcement (Auto subagent and shell returns, and Ask).
See the [evidence and limits](../bench/evidence/README.md).

## Other context hooks

**Council seats.** The same hook tells the `council` agent which seats exist, so seats added, removed or renamed in the page (or with
`agentgraph council add|remove`, `agentgraph model set councillor-KEY M`) need no edit of its prompt. When `event.agent === "council"` it reads
ONLY the key names of the active council preset (`council.presets[council.default_preset]` in `oh-my-opencode-slim.json`, beside the mode file;
names that are not plain ids `^[a-z0-9][a-z0-9-]{0,63}$` are dropped) and adds ONE more entry at the END of `event.system`:
*Active council seats: councillor-fable, councillor-astra. Probe ONLY these seat names in round 1 and assign them fixed letters Seat A, Seat B,
... for all 2 seats. If more seats are requested, reuse these seat agents round-robin for more sessions.* (A seat is a session: the council starts N sessions of these agents when N seats are asked for.) Prompts, models, keys and every other setting are never read out or exposed; the file is checked by modification time and
size like the mode file, and only for the council (other agents cost nothing). No config file, no seats or a damaged file: nothing is added, and
`council.md` falls back to probing the known seat names.

**Group leads.** The same hook tells a group's lead that it leads the group, so a group drawn in the page (or with `agentgraph team add`)
works like the council: the main chat hands the group's work to the lead only, and the lead is the orchestrator of the group's own chat.
When `event.agent` is the `lead:` of a group in the active structure folder's `teams/` (`<id>.md`: `lead:`, `members:`, a blank line,
the group's instruction), it adds ONE block per group at the END of `event.system`: *You lead the group reviewer: members impl-openai,
impl-claude. You are the orchestrator of this group's own chat: ...*, then the rules for running it (plan the split; fan out members in
parallel; a member is a session, so `Members requested: N` means N sessions reusing the members round-robin, distinct parts, batches of up
to 8, never shrinking N silently; each member a work/check loop; evaluate every return and dispatch the next step at once; its own task
graph may be `.opencode/graph/<parent-task>--<lead>.json`; start only its members; never ask the caller to drive; return one settled,
verified result), then *The group's instruction:* and the file's text (control and direction characters dropped, at most 2000 characters).
Only team files are read: names must be agent names (`^[a-z][a-z0-9_-]{0,63}$`), 1 to 12 members, no repeats, the lead not among them; a
file that breaks that, is not UTF-8, is too large or is a symlink is skipped; files go in id order and a lead's first group wins. The
folder is listed again only when it changes and each file is read again only when its modification time or size changes. The structure
folder is found as `agentgraph/paths.py` finds it: `ctx.options.structure`; else the personal folder (`$AGENTGRAPH_PERSONAL` when it is a
folder, else `agentgraph-personal/` in the config folder) when it has a `structure/`; else `orchestration/structure` in the config folder
(the checkout the install puts there). The config folder is the mode file's. A lead also needs the permission to start its members:
`agentgraph team add|members|remove` and the page do that in the preset file (`agentgraph team sync-permissions` on its own).

**Meter line (opt-in, off by default).** The same hook can add ONE more read-only line at the very end of `event.system`, for every agent:
`Meter: ctx 40k/200k (80% cached) · spent $0.25 · elapsed 5m` (at most 100 characters). It states where the session stands and nothing else: no rule, no advice.

*Why it is off by default and rounded.* The system prompt is the start of what a provider's prompt cache matches. A line that changed on every call
(a clock, a token count) would make every message after it miss the cache, and the whole context would be paid at the cache-write price on every call.
So the meter is **opt-in** (`AGENTGRAPH_MODE_METER=on`, `1` or `true`, or a truthy `ctx.options.meter`; `options.meter: false` and `AGENTGRAPH_MODE_METER=off`
always win), and every figure is rounded **down** to a coarse step, so the line is byte for byte the same on every turn until a step is crossed: context
10,000 tokens (`40k`; the window and the cached share belong to it), cached share 10%, spend $0.25, elapsed 5 minutes (`5m`, `10m`, `1h05m`). A figure that is
under its first step (context under 10k, spend under $0.25, elapsed under 5 minutes) or not known is left out, never made up as a zero; with nothing to show no line is
added. Not confirmed by a live cache-read ratio yet: measure it before turning it on in a real run.

*Sources*, in this order for each figure: the hook's event (`tokens` or `usage` as `{input, cache: {read, write}}` or a number, `context` as a
number or `{tokens, limit}`, `window`, `cost` as a number or `{total}`, `elapsedMs`, `startedAt` as epoch ms or a date, or the same inside `event.session`);
`ctx.options.meter` (a function that gets the event and returns such an object, an absolute path of a JSON stats file with the same names, read again only when
it changes and looked at once per 2 seconds, or `{file, window}`); and the step events (`session.step.started` / `session.step.ended`: tokens, `cost`) of the sessions the
host's event stream reports, kept in memory for the last 200 sessions, matched by `event.sessionID` (listened to only when the meter was on at start; `elapsed` counts
from the first step this plugin saw of the session, and `spent` is the sum of the costs the steps reported). Context is plain input + cache read + cache write, the cached share is cache read of that.
An earlier line in the same list is updated in place, never added twice, and a failing source leaves the prompt as it was. `AGENTGRAPH_MODE_PLUGIN=off` removes it with the rest.
The telemetry names the host really passes on the `context` hook are not confirmed by a live run (only `system` and `agent` are).

**Applies at once.** The file is checked with one `stat` per turn (modification time and size) and read again only when that changes, so a
switch made in the page applies on the very next turn, with no restart of OpenCode.

**Never throws into OpenCode.** A missing file, a damaged file, an event without a `system` list, a frozen list, a context without a hook:
each leaves the prompt as it was. Only the exact value `"auto"` turns auto on.

**Files**
- `index.js`: the plugin (`module.exports = {id: "agentgraph-mode", setup(ctx)}`); plain Node, no packages.
- `test.js`: no-network test with a fake context and scratch files: `node mode-plugin/test.js`.

**Where the file is.** `ctx.options.file`, else `$AGENTGRAPH_MODE_FILE`, else `~/.config/opencode/agentgraph-mode.json` (the same default as
`agentgraph/mode.py`).

A mode the file does not give (it is missing, damaged or has no `mode`) can come from the optional shared settings file, `agentgraph-plugins.json`, section `mode` (`{"mode": {"mode": "auto"}}`); see [One settings file for all four](../config/PLUGINS.md#one-settings-file-for-all-four). The mode file wins; without both, the mode is ask.

**Turn off:** `AGENTGRAPH_MODE_PLUGIN=off` disables the plugin including orchestration, seat and group hooks.
To disable only the Auto instruction, set Ask. To lift a preset's delegation limit, choose Standard.

**Install:** copy this folder to `~/.config/opencode/plugins/agentgraph-mode/` and restart OpenCode (once; later switches need no restart).
**Remove:** delete that folder and restart OpenCode.

**Where the hook shape comes from.** `ctx.session.hook("context", handler)` with `event.system` a list of `{type: "text", text}` parts that the
handler may append to: the shape the toolkit's plugin contract describes, not a live run with this plugin.
