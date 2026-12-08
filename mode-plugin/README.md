# agentgraph-mode

An OpenCode 2.3.x (V2 API) server plugin for the Auto / Ask execution mode that the web page and the Desktop app switch.

**What it does.** The toolkit keeps one small file, `agentgraph-mode.json`, beside `oh-my-opencode-slim.json` in OpenCode's config folder:
`{"version": 1, "mode": "ask" | "auto", "updated": "2026-12-05T09:30:00Z"}` (`agentgraph mode show|set auto|ask`, `POST /api/mode`, or the
mode switch in the page). On every turn the plugin's `context` hook reads it:

- **auto**: it adds ONE short text entry at the END of `event.system`: *Execution mode: AUTO. The user explicitly opted out of clarifying
  questions and plan confirmations. Make sensible judgment calls and finish end-to-end (implement, verify, fix) without calling the question
  tool or pausing for confirmation unless an action is destructive/irreversible or genuinely blocked by missing credentials/access.*
  It goes last so the start of the prompt (the cached prefix) never changes, and it is never added twice.
- **ask** (the default; also a missing, empty or damaged file): nothing is added, so the default mode costs nothing.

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

**Meter line.** The same hook adds ONE more read-only line at the very end of `event.system` when it has real figures to show, for every agent:
`Meter: ctx 42k/200k (84% cached) · spent $0.38 · elapsed 2m10s` (at most 100 characters). It states where the session stands and nothing else:
no rule, no advice. Every part is left out when it is not known (never a made-up zero) and with no figures at all no line is added. The figures
come from, in this order for each one: the hook's event (`tokens` or `usage` as `{input, cache: {read, write}}` or a number, `context` as a
number or `{tokens, limit}`, `window`, `cost` as a number or `{total}`, `elapsedMs`, `startedAt` as epoch ms or a date, or the same inside `event.session`); `ctx.options.meter` (a function
that gets the event and returns such an object, an absolute path of a JSON stats file with the same names, read again only when it changes and looked
at once per 2 seconds, or `{file, window}`); and the step events (`session.step.started` / `session.step.ended`: tokens, `cost`) of the sessions the
host's event stream reports, kept in memory for the last 200 sessions, matched by `event.sessionID`; there `elapsed` counts from the first step this
plugin saw of the session, and `spent` is the sum of the costs the steps reported. Context is plain input + cache read + cache write, the cached share is cache read of that. The line
is rebuilt each turn, updated in place if one is already there, and a failing source leaves the prompt as it was. Off: `ctx.options.meter: false` or
`AGENTGRAPH_MODE_METER=off` (`AGENTGRAPH_MODE_PLUGIN=off` removes it with the rest). The telemetry names the host really passes on the `context` hook are
not confirmed by a live run (only `system` and `agent` are), so the meter shows what it is given and nothing otherwise.

**Applies at once.** The file is checked with one `stat` per turn (modification time and size) and read again only when that changes, so a
switch made in the page applies on the very next turn, with no restart of OpenCode.

**Never throws into OpenCode.** A missing file, a damaged file, an event without a `system` list, a frozen list, a context without a hook:
each leaves the prompt as it was. Only the exact value `"auto"` turns auto on.

**Files**
- `index.js`: the plugin (`module.exports = {id: "agentgraph-mode", setup(ctx)}`); plain Node, no packages.
- `test.js`: no-network test with a fake context and scratch files: `node mode-plugin/test.js`.

**Where the file is.** `ctx.options.file`, else `$AGENTGRAPH_MODE_FILE`, else `~/.config/opencode/agentgraph-mode.json` (the same default as
`agentgraph/mode.py`).

**Turn off:** `AGENTGRAPH_MODE_PLUGIN=off` in the environment (checked on every turn; it turns off the seat line and the group block too), or set the mode to ask (the seat line and the group block stay), or remove the folder.

**Install:** copy this folder to `~/.config/opencode/plugins/agentgraph-mode/` and restart OpenCode (once; later switches need no restart).
**Remove:** delete that folder and restart OpenCode.

**Where the hook shape comes from.** `ctx.session.hook("context", handler)` with `event.system` a list of `{type: "text", text}` parts that the
handler may append to: the shape the toolkit's plugin contract describes, not a live run with this plugin.
