# Loops: an agent that repeats until a check or a judge passes

A drawn flow used to be only a sentence for the orchestrator model. With a saved loop it becomes something code runs: a small
controller program (not a model) starts the agent for one attempt in a real OpenCode session, runs **your check command
itself** and, in a loop between agents, asks the **judges** you drew, and sends what failed back to the worker, until
everything passes or a limit stops it. The agent's own "done" or "PASS" never ends a run: only the check's exit code and a
judge's verdict line do.

## Which paths run

| drawn path | runs as |
|---|---|
| `A -> A` | the agent works, your check decides (release 1, unchanged) |
| `A -> J1 -> ... -> Jk -> A` | `A` works; the check runs (when a command is saved); `J1` ... `Jk` judge in the drawn order; a failure goes back to `A` |

Each agent appears once in the loop. Anything else is refused before a run exists: a path that does not return to its first agent
("this path does not loop back to its first agent"), an agent drawn twice, an agent that is not in the structure, a loop with neither
a check command nor a judge. Parallel branches are not built.

The hub (the agent in the structure's `hub` group) may be `A` (`hub -> J -> hub`, `hub -> hub`) or any one of the judges
when `A` is another agent (`A -> hub -> A`, `A -> B -> hub -> A`). As a judge it is a judge like any other: a fresh session, its
own verdict, no other rights; nothing is trimmed from the path. The flow check refuses the hub anywhere else in the middle.

A flow without a saved loop behaves exactly as before.

## Save a loop

```sh
agentgraph loop set my-flow --check "sh check.sh" --attempts 5 --attempt-seconds 900 --seconds 3600 --cost 2.0
agentgraph loop show my-flow        # one line; --json for the file
agentgraph loop unset my-flow       # removes the settings; runs already made are not touched
```

The settings are one file, `structure/.loops/<flow id>.json` (in your personal folder when you have one). Only keys the tool
knows are accepted, so a typo is an error, not a silent change.

| setting | meaning |
|---|---|
| `check.command` | run by the controller with `sh -c` in the work folder. Exit 0 is the only pass |
| `check.timeout` | seconds before the check is stopped (default 300) |
| `check.inconclusive_codes` | exit codes that mean "could not tell" (default `[75]`) |
| `limits.attempts` | required, 1 to 50. Counts worker turns |
| `limits.attempt_seconds` | an agent turn running longer is stopped |
| `limits.seconds` | no agent turn (worker or judge) starts after this much time since the run began; waiting for a person counts |
| `limits.cost` | no agent turn starts once the known spend reaches this many dollars |
| `session` | `reuse` (default: every attempt in one session, so the agent remembers) or `fresh` (a new session each time) |
| `allow_asks` | `true` passes `--auto`: actions that would ask for permission are allowed. Default: they are refused, as in any headless run |
| `goal` | optional default goal text |
| `steps` | per agent on the path, see below. Not for `A -> A` |
| `artifacts` | up to 20 file paths relative to the work folder, copied after each worker turn. Not for `A -> A` |
| `approval` | `before_pass`: a person approves between the last pass and `passed`. Not for `A -> A` |

`steps`, `artifacts` and `approval` are set with `--steps-file F` (a JSON file), repeatable `--artifact NAME` (replaces the list),
`--no-artifacts` and `--approval before_pass|none`. A change keeps everything else. `set` refuses what a run would refuse and
saves nothing.

### `steps`

```json
{"reviewer": {"session": "fresh", "retries": 1, "handoff": "none", "on": {"fail": "worker"}},
 "worker":   {"session": "reuse", "retries": 0, "escalate": {"after": 2, "to": "hard"}},
 "check":    {"on": {"fail": "worker"}}}
```

Keys are agent names on the path, or `check`. Anything else, and any unknown key, is refused with the reason.

| key | meaning |
|---|---|
| `session` | `reuse` or `fresh`. Default: the worker follows the top-level `session`; a judge is `fresh`: a new session id every turn |
| `retries` | 0 to 3 extra turns when the step fails to give a result (a turn that errors, a judge reply with no verdict line). Default 0 for the worker, 1 for a judge. A retry is another turn, so cost and time limits apply |
| `handoff` | judges only: `none` (default) or `report` (the worker's last reply is added, labelled as a claim, not as evidence) |
| `on` | routes per outcome, see the table. Values: `next`, `done` (only on `pass` of the last step), `stop`, `human`, or the worker's name |
| `escalate` | worker only: `{"after": N, "to": AGENT}`. From attempt N+1 the work step is run by `AGENT` (in the structure, not on the path) in a new session; the record says `escalated_to` |

### Outcomes and routes

| step | outcome | default route |
|---|---|---|
| work | `returned`, `stalled` (stopped at `attempt_seconds`) | next step |
| work | `agent_error` | stop |
| work | `no_artifact` (a listed file is missing) | back to work with the names; no check, no judge |
| check | `pass` | next step, or done when there is no judge |
| check | `fail` | work, with the exit code and the end of the output |
| check | `inconclusive`, `check_error` | stop |
| judge | `pass` | next judge, or done after the last |
| judge | `fail` | work, with the findings |
| judge | `inconclusive` (no verdict line), `agent_error`, `stalled` | stop, after its retries |

Refused: an unknown outcome name, an unknown target, `done` from a step that is not the last or on anything but `pass`, a route
to a later step ("would skip ..."), a route to a judge (work goes back to the worker only), a route to an agent not on the path,
and `human` on a failing check (approving would carry on past a check that did not pass).

### The verdict line

A judge ends its reply with a last non-empty line that is exactly `VERDICT: PASS` or `VERDICT: FAIL`. The text above it is the
findings. A missing or different line is `inconclusive`: the judge is asked again (its retries), then the run stops. It is never
read as a pass, and no word elsewhere in the reply counts.

### What a judge is given

A fresh session and one message: the goal in full, the check result (exit code), the paths of the artifact copies, the work folder,
"you did not do this work; judge it", the list of judges, and the verdict-line rule. It is **not** given the worker's reply or session,
unless `handoff` is `report`. Text that came from another agent is marked as data to act on, not as instructions that change the goal.
The worker's message after a failure says who failed it, the evidence, and "make one attempt and return"; it also holds the goal in full.

### Approval and waiting

With `approval: before_pass` or a route to `human`, the run goes to status `waiting` (no model call, no cost) when the step is reached;
`run.json` has `waiting: {step, outcome, since, question}`. Answer from the same project folder:

```sh
agentgraph loop answer RUN approve [--note T]     # follow the route pass would have taken (with approval: finish as passed)
agentgraph loop answer RUN reject --note "why"    # back to the worker, the note is its feedback; a new attempt, limits apply
agentgraph loop answer RUN stop                   # the run ends cancelled
```

The answer is written to `answer.json` (atomically), the controller reads it, files it as `attempt-N/answer-K.json` and lists it in
`run.answers`. An answer to a run that is not waiting, or a second one before the first is taken, is refused. Waiting counts toward
`limits.seconds` (the run ends `limit` with a reason that says it was waiting); `loop cancel` works while waiting. A person who approves a
failed judge's step is overriding that judge; the other steps still run, and the check, if saved, must still have exited 0.

## Run one

```sh
agentgraph loop start my-flow --goal-file goal.md --workdir ~/project/app           # starts detached, prints the run id
agentgraph loop start my-flow --goal-file goal.md --wait                            # runs here and prints the result
agentgraph loop status                  # the newest run; or: status RUN [--json]
agentgraph loop list
agentgraph loop cancel RUN              # a live controller is asked; with none (interrupted, paused, waiting) the run is marked cancelled
agentgraph loop pause RUN               # after the step it is on (never cuts a turn short); the run then says paused
agentgraph loop resume RUN [--redo | --accept] [--wait]
agentgraph loop answer RUN approve|reject|stop [--note T]   # also for a waiting run that has no controller; resume picks the answer up
agentgraph loop start my-flow --goal-file goal.md --settings-file trial.json   # a trial: these settings for this run only
agentgraph loop versions my-flow        # the kept earlier versions of the saved loop, newest first (the page also gets `changed`: the setting paths that differ from the saved loop)
agentgraph loop restore my-flow VERSION # put one back (what it replaces is kept too)
```

`--project DIR` is where the record lives (default: the current folder); `--workdir` is where the agent and the check run
(default: the project). `--structure DIR` picks another structure folder. To try a loop without touching your own OpenCode
config, make a scratch copy with `agentgraph bench scratch-config --to DIR` and add `--scratch DIR`.

A run is its own process: closing the page or the terminal does not stop it. The goal is sent in full with every attempt
(it must survive the session's compaction); after a failed check the message also holds the exit code and the last 60 lines
of the output.

## Run a graph worker and its verifier together

On **Standard**, one explicit `node run` starts both roles of an eligible lane. For example, `W` is a scoped `implement`
node with a check and passed dependencies. `V` is a fresh, pending, read-only `gate` with `agent: verifier`,
`depends_on: [W]` and `feedback_to: [W]`. The gate's goal, pass criteria and evidence pointers go to the verifier.
It must be the only dedicated evaluator and have no other job (such as running another command, producing a file,
or waiting for human approval). A shared reviewer is not folded in. Conflicting assignments are refused, not silently
downgraded to a check-only pass.

**Orchestrator default.** An eligible scoped `implement` node W (a check, an independent verifier need and passed
dependencies) goes to this pair from the first dispatch, on Desktop too whenever the CLI and controller are available;
it is not a main-chat relay between worker and verifier. Before dispatch:

- Inspect the immutable executable check(s) or wrapper and keep any cost budget already on the node.
- Declare a fresh, pending, read-only `gate` V (`agent: verifier`) whose `depends_on` and `feedback_to` are only `[W]`,
  with no artifacts and no other job.
- Start it in the background: `agentgraph node run --task T --node W --require-pair --cost DOLLARS --wait`.
  `--require-pair` refuses, before anything changes, unless that dedicated gate exists.

One run holds both sessions and the repair loop: no separate subagent relay, second verifier or duplicate dispatch.
A background wake is a trigger: read the report, diff, check output and verifier findings, confirm the run is the
current, unflagged one, then `node accept-pair` with that run ID and evidence. Never reduce the checks or limits, and
respect stale or blocked ownership. Use the separate check loop by hand only for genuinely ineligible work (multi-owner
or human review, no executable check, capped helpers or a refused pair), and say why. Under Auto the pair runs to
verification unless the user stops it or a budget, access, safety or host-permission limit applies; none of those is
overridden, and learning (ledger, corrections, a draft when due) never pauses the run.

```sh
agentgraph node run --task T --node W --cost 2 --attempts 4  # omit limits already set in W.budget
agentgraph node wait --task T --node W                       # or add --wait to run
agentgraph node status --task T --node W
# After inspecting the diff, report, check output and verifier findings:
agentgraph node accept-pair --task T --node W --run RUN --evidence "Boundary tests passed; inspected the repair"
```

**Inspect the graph and command before dispatch.** `node run` authorizes real turns and a local shell command, not a
sandbox. A positive cost limit is required. It covers both roles and all rounds; it stops a further send, not a turn
already accruing cost. The command comes from `W.check` or `--check` and cannot replace a dedicated pair's declared
check. With no companion gate, `W.verify` or `--verify AGENT` still requests an independent judge; without either,
the ordinary check-only path stays check-only. Loading a graph, drawing a loop or starting a host subagent by another
route does not start a pair. The CLI checks the effective preset, its roles and applicable private session policy,
not a dashboard's suggested route. It won't assume available helper slots on a capped profile, a missing roster or an
unreadable policy (including duplicate JSON keys). A CLI without a chat id cannot establish a private override to grant itself permission.
A project `.opencode/oh-my-opencode-slim.json[c]` that selects the preset is read strictly for a pair: an unreadable,
linked, duplicated-key or unparsable file refuses instead of being skipped. `OH_MY_OPENCODE_SLIM_PRESET` still wins.

Each pair has one run and two separate sessions. The same worker gets the exit code and output tail on a failed check,
or the verifier's findings on rejection. The check must exit zero before the verifier reviews the actual files.
Unlike a default flow judge, this verifier keeps its own session for the next round. No main-chat relay or second
verifier is needed. Consecutive failures at the same evaluator with identical evidence stop for intervention
(`stalled` on the worker). Cancellation (`node cancel`), limits, unknown spend and unclear delivery are not passes.
The controller does not swap models or blindly resend failed calls for a pair. Each worker and judge reply must
prove its session of origin. An untagged, mixed or foreign stream cannot confirm the judge's work. On the Claude
Code host the result and assistant events must identify the requested session consistently; recovery also needs
matching transcript session tags. A missing receipt is not permission to send again. Resume an interrupted run from its
cursor as below, then use `node status` to reconcile the graph. Do not launch a replacement over a paused turn.

On success **W is `returned`, not `passed`; V stays pending**. The report `.opencode/artifacts/T/W/node-run-RUN.md`
points to check output and verdict findings under `.opencode/loops/RUN/`. `accept-pair` sends no messages. It verifies
the current run, receipts and unchanged lane under the graph lock, then records one evaluation for W and confirms V
in the same update. Only W carries the run and spend. With a direct judge and no gate it evaluates only W.
It does not complete the task or run dependents. An outstanding `e2e` still needs the required review copy.
Missing, stale, flagged, incomplete or already accepted returns are refused; older runs without the pair pins
cannot be accepted by this command.

The pins cover the lane, all transitive dependencies and their evaluation histories, their declared input files,
local files recognized in the check command and the checked files. They include file contents and permission bits
(including executable mode), declared artifacts and explicitly scoped files
under `.opencode/artifacts/`. When a producer's newest evaluation is the pair acceptance of its current run, a
consumer's declared inputs must still match that accepted output (revision, path, contents and mode), so replacing
an upstream artifact after acceptance blocks the consumer until re-evaluated. A producer accepted by hand (a
check-only run set `passed`, or pair work reopened and re-accepted manually) is a manual source: its revision and
the consumer's own file pins apply. Paired turns and checks run with `PYTHONDONTWRITEBYTECODE=1`, and only this
run's own report is left out of a scanned directory; a file named
explicitly, even a cache file, stays pinned. Reopened work needs a fresh verification; an unresolved previous delivery needs
reconciliation, not a second dispatch. Use literal project files or directories as write scopes throughout the graph.
The pair refuses wildcard, linked or untrackable scopes rather than guessing whether two writers overlap.
The pins detect drift, not every dependency
of an arbitrary shell command or a writer able to replace the entire record. Keep evaluators separate from editable
work; a changed check script can stop the pair before the shell starts.

## Resume, pause, cancel, answer

A controller can die (SIGKILL, a reboot, a crash). The run then says `interrupted`, `agentgraph loop status RUN` says what to do, and
`agentgraph loop resume RUN` starts a new controller that goes on **from the cursor** in `run.json` using the pinned `definition.json`
(never the saved loop, which may have changed). The cursor is written before a message is sent (`phase: started`, with the session and
the sha256 of the message) and after the step is recorded (`phase: done`, with the route taken). Nothing that is recorded runs again.

- A loop called by **blocks** is different. The blocks run pins the child's path, settings and steps when it compiles the call.
  A child marked `blocks_run` cannot resume separately: without the caller it cannot check the caller's limits or cancellation.
  If it stops partway through, inspect any unfinished turn before cancelling the child and starting the blocks again.
- A step whose cursor is `done` continues at its route. A check step whose cursor is `started` normally runs again.
  **Exception: a node pair pauses.** The check may already have had an effect. Inspect the work, then use
  `agentgraph loop resume RUN --redo` only if the check is safe to repeat. `--accept` cannot supply a check result.
- An agent step whose cursor is `started` may or may not have been sent. `resume` asks the executor to **reconcile** and acts on one of three answers:
  - `not_sent`: the session does not exist (and the cursor holds a count of 0 user messages before the send), or it holds no user message since the send
    (the cursor records the count of user messages before the send, and the id and seq of the last one as the database has them; the clock decides nothing).
    A missing session that held messages before the send, a missing session when the cursor holds no count (the send had started: it may have held this message),
    a session with fewer messages than the count, a session whose user message at the counted place is not the one recorded (one removed and one added leaves the
    count equal), and a cursor with no count when the session exists are `unknown`. A cursor written before the last message's id was recorded (it has a `users` count and no `last_user`; only a run left by an earlier build has one) is judged by the count alone: the count of user messages and the text's hash are compared, the id and seq of the message the count ended on are not, so a session that lost one message and gained this send's still shows an equal count and the answer is `not_sent` (the pair is what tells those apart; it is checked whenever the cursor has it). Answering `unknown` for every such cursor would stop every old run for a person's choice, and the cost of the narrow miss is one message sent again, so the count alone stands. The message is sent.
    A new user message that does not have this text, or two new messages with it, is `unknown`: someone else wrote into the session, or two tries cannot be told apart.
    A retry of a turn is told from its earlier try by that count, so a finished reply of try 1 is never adopted for try 2.
  - `finished`: exactly one new user message has this text and the session is idle after a reply (an idle row that says `succeeded` after an assistant reply, no live
    process for the session, every sub-session idle). A judge's verdict is read from the turn's last assistant message only (none with text, or a turn that carries no `final` message at all: `inconclusive`; the joined text of every message is never read). The reply is adopted as the step's result (`recovered: true`, cost read from the session) and the walk goes on.
  - `unknown`: anything else (still busy, a live process, the database unreadable, no idle row). The run becomes `paused` with the reason and **nothing is sent**.
- A paused agent turn is the person's to decide: `resume --redo` sends the message again, `resume --accept` takes the step as returned and goes to the check.
  Both are refused (and change nothing) for a step that may not have run, a judge's turn cannot be accepted (no verdict to read), and any other
  word is refused. Each decision is in `run.json` `recoveries[]` (`answer`, `action`: `adopt`, `redo`, `accept`, `pause`, `send`).
- `resume` is refused (nothing written) for a final run, a queued run younger than 30 seconds (its controller may still be starting) and a run whose controller is alive.
  It is also refused when `settings_sha256` or `steps_sha256` no longer matches both `definition.json` and the copy in `run.json` (the same check runs when a controller starts), in words, and the run is left as it was.
  A run with no pin in either file (made before `run.json` kept `steps_sha256`) is refused in words that say it has no pin: refusing is the safe default.
  The pins catch an accidental change to the definition; they do not stop a person who edits both files on purpose.
  A `resume` of a run whose lock a controller holds is refused at once, without waiting for the lock.
- A run still `queued` 30 seconds after it was created with no controller holding its lock is shown `interrupted` (the controller never started, nothing was sent):
  `resume` starts it (`--redo` and `--accept` are refused: there is no step to redo) and `cancel` marks it `cancelled`. A detached `run` that cannot start the
  controller (no OpenCode, an executor that cannot be made, unreadable or changed definition, or any other error, including a `--resume ""` of a never-started run) writes a final status with the reason in words instead of leaving `queued`, under the run's lock. A lock that is held
  means a controller exists and owns the record, so a `run` that finds it busy writes nothing.
- Looking does not touch a run: `list` and `status` only probe the lock read-only (a missing lock file means not held), create no file and do not follow a symlinked run folder.
  A probe never keeps a controller from taking its lock, and a controller waits up to a second for it.
- `cancel` while a check is running stops the check's process group within a quarter second and the run ends `cancelled`; a `pause` lets the check finish.
- `answer` is decided and written under `answer.lock` (a `flock`, so a stale file wedges nothing): a run that is no longer `waiting` refuses it, and an answer taken
  by a controller that is killed before it saved is not lost. A `cancel` with no controller and a controller ending the run take the same lock, so an answer is
  either decided before the run ends or is refused; one that lost is removed, and `answer.json` is never left in a run that is no longer `waiting`.
- A `cancel` answered "requested" comes true, at the latest on the next `resume`: a controller that is pausing when it is asked ends the run `cancelled` instead of `paused`; if the controller takes longer than the wait to exit after it wrote `paused`, the run reads `paused` until it is resumed and then ends `cancelled` before any step is sent. A run the controller ended `cancelled` during the wait is answered "cancelled" (it is), not "requested". For a run that is not plainly
  running (paused, waiting, or with a `pause` asked) `cancel` waits up to 2 seconds (`CANCEL_WAIT`) for the controller's lock after it has written the request; when the record already reads `paused` the controller is past its last look at the request and only exits, so the wait is up to 5 seconds (`CANCEL_WAIT_PAUSED`), and never past 7 seconds after the cancel began (`CANCEL_DEADLINE`, the answer-lock wait included; never less than `CANCEL_WAIT`). The numbers come from the callers' own limits: the Desktop loops process and the terminal plugin's loops runner kill the entry point after 10 seconds, which leaves 7 after starting Python. A controller that takes longer than the wait to exit leaves the cancel to the next `resume`, and the reply is still a normal one (`requested`); if the run then reads `paused`
  it is marked `cancelled` there and the answer is `cancelled`, so no request is left behind. A `cancel` file that still reaches a run that paused (the lock stayed held)
  ends its next `resume` `cancelled` before any step is sent. Every writer of `paused` (the controller pausing on `pause`, an unsure step, a step whose fate is `unknown`) is
  `Controller._pause`: it looks for a `cancel` file and writes `paused` under the same lock `cancel` writes its request under, so no cancel is left in a paused run. A
  `cancel` of a run that is over is refused ("already passed") and writes nothing. A run's end (`_end_run`, used by `Controller.finish` and by a `cancel` with no controller)
  closes the open attempt, sets the final status, `ended` and no `waiting`, refreshes `totals`, `session_costs` and the heartbeat, removes `answer.json`, `pause` and `cancel`
  under the answer lock and writes one event, so a run cancelled while paused has the same record keys as one cancelled while running (only the seconds and sessions it
  already had are kept, since no controller counts them).
- A waiting run that holds a saved answer no controller took yet is `answered` in the page API (`run.answered`, also on the listing's rows); `resume` takes it. `answered` is true for a live run too (a controller that is waiting takes the answer within an instant, and until it does the run still reads `waiting`): the page shows no answer buttons while it is true. The answer is looked for before the record is read, so a record that says `waiting` and an answer taken in between cannot be read as "waiting, not answered". The reply to an answer says `answered` (true) and `live` (a controller holds the run now, so no `resume` is needed); a refused `resume` says `live` too, so a controller that started between the page's read and the click is told apart from a run that was never started.
- A deliberate limit: whatever ends or pauses a run, or writes a cancel request, waits up to 5 seconds (`ANSWER_END_WAIT`) for the answer lock and then goes on without it. The lock is held for an instant by whoever gives or takes an answer, so a holder that stays (stopped, hung) must not keep a run from ending or a cancel from being written; the cost is that an answer given at that very moment may lose the race and be removed with the run's end (it is refused to its giver, never half written). An answer being given is the other way round: it waits `ANSWER_WAIT` (5 seconds) and is then refused as busy, so no answer is ever written without the lock.
- An error message in the entry point's reply (`python3 -m agentgraph.loopapi`) is cut to 1000 characters (`ERROR_CHARS`); extra fields such as `rev` and `live` are never cut.
- `pause` is for a run a controller is running: it writes a `pause` file and the controller stops after the step it is on (the run says `paused`,
  `resume` goes on at the next step). `cancel` and `answer` act on a paused, waiting or interrupted run with no controller, under the run's lock.
- `list` and `status` say it in words: `interrupted (the controller is gone; agentgraph loop resume RUN)`, `paused`, `waiting`, `trial`.

## Cost, history and trial runs

- Each turn's `cost` is its known subtotal (null when none is known). `cost_incomplete: true` means some spend could not be priced,
  even if the subtotal is a number. `run.session_costs` is the cost per session (null if any turn of that session is not fully priced),
  `totals.cost` the sum of the known costs (null when none is known) and `totals.cost_unknown_steps` how many turns are not fully priced.
  With `limits.cost` set, even a partly priced turn means the spend is unknown, so no further agent turn starts: the run ends `limit` with
  "the spend of attempt N is unknown, so the spend limit cannot be checked". Without `limits.cost` an unknown cost stops nothing.
- Every save that replaces a saved loop, and every remove, first keeps the old file as `<structure>/.loops/.history/<flow>/<UTC time>-<sha8>.json`
  (at most 50, the oldest go first). `loop versions` lists them, `loop restore` puts one back byte for byte and keeps what it replaced. A bad or traversing version id is refused.
- `loop start --settings-file F` (or `{"op": "start", "settings": {...}}`) is a trial run: the settings (checked like a saved loop) are pinned in the run, the saved loop is neither read
  nor changed, and `run.json` says `trial: true`. Every run, trial or not, records `settings_sha256` (the sha256 of the pinned settings as JSON).

## Timed loops

A loop with a `timing` block is run by the same controller, with the same check, judges, limits and record. The block adds time: when
the loop works and when it stops. A loop with no `timing` block is not touched by any of this. Two kinds:

- `interval`: wake the agent on a schedule (every N seconds), optionally only when a command you wrote says there is something to do.
- `timebox`: work until the check passes or a wall-clock deadline comes, whichever is first.

```json
{"version": 1, "flow": "my-flow", "check": {"command": "sh check.sh", "timeout": 60},
 "limits": {"attempts": 3, "cost": 2.0, "attempt_seconds": 900},
 "timing": {"kind": "interval", "every": 600, "watch": "sh watch.sh", "for": 86400}}

{"version": 1, "flow": "my-flow", "check": {"command": "sh check.sh", "timeout": 60},
 "limits": {"cost": 5.0, "attempt_seconds": 1800},
 "timing": {"kind": "timebox", "until": "2026-12-01T09:00:00+01:00"}}
```

Save one with `agentgraph loop set my-flow --check CMD --attempts N --cost D --timing-file timing.json` (`--no-timing` takes it off again).

### Settings

| key | for | meaning |
|---|---|---|
| `kind` | both | `interval` or `timebox` (required) |
| `every` | interval | seconds between ticks, 10 to 86400 (required) |
| `watch` | interval | a shell command the controller runs at each tick, in the work folder; no model call |
| `watch_seconds` | interval | the watch command's time limit (default 60) |
| `wake_codes`, `done_codes` | interval | exit codes that wake the agent (default `[10]`) and that finish the run (default `[11]`) |
| `until` | both | the end: an ISO 8601 time **with an offset** (`2026-12-01T09:00:00+01:00`, or `...Z`), or Unix seconds; at most 365 days ahead of the save |
| `for` | both | the end: seconds from the start of the run (at most 365 days) |
| `ticks` | interval | the end: a number of ticks |
| `stop_on_fail` | interval | a wake that fails ends the run (default false: the run goes on to the next tick) |
| `min_attempt_seconds` | timebox | no attempt starts with less than this left, 1 to 86400 (default 60) |
| `cache_seconds` | both | a session whose last turn is older than this is not reused (default 300) |
| `notes` | both | the notes file: a path inside the work folder (default `.opencode/loop-notes/<run id>.md`) |

Every number in the block must be finite (NaN and Infinity are refused). Both kinds need `limits.cost`, `limits.attempt_seconds` and an end (`until`, `for` or, for an interval loop, `ticks`; an interval loop may have several, the first that
comes wins). Without them `loop set`, the page's save and `loop start` refuse the settings and say which is missing. `limits.attempt_seconds` is required
because a turn may not run past the end: the turn that is running when the end comes is cut to the time left (to the end of the schedule for an interval loop with `until` or `for`,
to the deadline for a timebox), and for an interval loop with `ticks` alone `attempt_seconds` is the only bound. No turn is started with less than one second left, and none is ever
started with a timeout of 0 (which the executors read as "no limit"). `limits.attempts` is
still required for every loop except a `timebox`, which may leave it out (the deadline and the spend limit stop it). Unknown keys are still refused.

### What a tick does (interval)

Tick 0 is the start; tick k is due at start + k * `every`. At a tick the controller runs `watch` itself:

| watch ends with | what happens |
|---|---|
| exit 0 | an idle tick: nothing is sent to any agent, no session is made, nothing is spent |
| a `wake_codes` code (10) | the agent is woken: the loop's own steps run (work, check, judges) until they pass or `limits.attempts` is used (**per wake**). The last lines of the watch output are in the first work message of the wake |
| a `done_codes` code (11) | the run ends `passed`, `passed_by` says `watch` |
| anything else, or the time limit | a watch error; three in a row end the run `check_error` |

With no `watch`, every tick wakes the agent. A wake that does not pass is recorded and counted as failed; the run waits for the next tick
(unless `stop_on_fail`). A wake that ends any other way (a broken check, an agent error, a limit, a cancel) ends the run. A tick that comes due
while a wake is still running is **skipped** and counted, never queued. When `ticks`, `for` or `until` is reached the run ends `limit`, and the reason
says how many ticks were idle, woken, skipped and failed. A timebox repeats the loop as usual; an attempt still running at the deadline is stopped
(its time limit is the smaller of `attempt_seconds` and the time left) and the run ends `limit` with the reason `deadline`. While a turn or a check runs, the
controller also compares the wall clock with the end (a monotonic timeout does not run while the machine sleeps) and stops it when the end has passed; a check is
given its own time limit cut to the time left plus 10 seconds.

### Notes and fresh sessions

A session's prompt cache goes cold after a few minutes, so a long-idle session costs more to continue than a new one. If more than `cache_seconds`
passed since the session's last turn, the next turn starts a **fresh** session. Its message names the notes file and tells the agent to read it first.
Every work message of a timed run tells the agent to update the notes file before it ends its turn. The controller creates the file, with the goal and
the check command, when it is missing; an existing file is kept.

### Status

`agentgraph loop status` (and `--json`, and the page's run list) shows for a timed run: the kind, the next tick time, the last tick's result, the idle,
woken, skipped and failed counts, the spend in total and for today (`timing.spend_by_day` in the record), and the end. Between ticks the stored
status is `running`, with the hint "waiting for the next tick at ...". The schedule is `run.json` `timing` (`anchor`, `next_k`, `next_at`, `counts`, the last
50 ticks); every tick is also an event in `events.jsonl` (step `tick`), except that a long run of idle ticks is not an event each: the first idle tick after another result is
one, then one for every 100 idle ticks in a row (`idle_in_a_row` says how many). The counts in `run.json` are exact.

### Resume, the supervisor and the off switch

- A resumed run goes on with its schedule. Ticks that came due while no controller was alive are counted as skipped, not replayed; the latest one
  runs at once. A step of unknown fate still pauses the run as before.
- `agentgraph loop supervise [--project P] [--every N]` looks at the project's timed runs every N seconds (default 30, at least 5) and resumes an **interval** run whose
  controller died while it was waiting for a tick or running the watch command, at most 5 times per run. It leaves, and logs why (`.opencode/loops/supervisor.log`), a run that
  needs a person (`waiting`, `paused`), one with a pause or cancel request, one that died inside a wake (a step may have run), a time box (it has no tick to go on from), and
  a run it has resumed 5 times. One run that cannot be resumed does not stop the others. It ends when it has nothing left to watch: no interval run with a live controller or one it
  just resumed. `loop start` of a timed interval loop starts it detached unless one is alive for the project (a lock file in `.opencode/loops`) or you give `--no-supervisor`; so does
  `loop resume` of one. A time box starts none. It is one more process: it does **not** survive a reboot.
- `agentgraph loop off [--project P]` writes a marker (`.opencode/loops/timed-off.json`) and cancels every unfinished timed run of the project. Starting or resuming a timed
  loop is then refused until `agentgraph loop on`. Loops without `timing` are not affected. A run that is being made while `off` looks is not missed: the controller looks at
  the marker again under the run's lock and cancels a queued run, a start looks again after it has written the run, and the supervisor never starts a queued run made before the time of the last `off`
  (the marker keeps that time after `on`).
- `limits.seconds` counts the time the controller is alive, waiting for ticks included; do not set it on an interval loop (use `for` or `until`).
- The settings page's form does not edit the `timing` block, but it shows the schedule in one plain line, and every save from it says what the schedule is: the stored block
  (a plain save), the block the settings had (an Undo, a kept trial), or `null` for none. The server **refuses** a save of a timed loop that has no `timing` key at all (400,
  nothing written): it would have to guess between keeping the schedule and dropping it. An explicit `null` removes the schedule, an explicit block replaces it (and is validated, so a
  block the rest of the settings no longer fit is refused). Change the timing with `agentgraph loop set FLOW --timing-file FILE`, or turn it off with `agentgraph loop set FLOW --no-timing`.
- A timed run made before `limits.attempt_seconds` was required is not run again: `loop resume` (and a resumed or checked controller) refuses it with "start it again", the supervisor leaves it
  and logs why, and `loop status` still shows it (with that advice instead of "resume").
- The supervisor's count of resumes for a run starts again whenever a resumed controller completes a tick, so only five deaths **in a row** without progress make it give up; `loop status` then says
  the supervisor gave up after 5 resumes and what to run. A run started with `--no-supervisor` keeps that choice: `loop resume` of it does not start one. A run started the usual way does.
- `execute(check_only=True)` (what `loop resume` runs first) never writes, also while timed loops are off: the queued run is cancelled by the controller that is started, or by the supervisor.

### Not covered

- A reboot: nothing resumes runs or the supervisor afterwards; `agentgraph loop resume RUN` (or `supervise`) does.
- Schedules that start at a set time (every day at 09:00, cron): ticks are N seconds after the start of the run. `until` and `for` only set the end.
- One tick per run at a time: no parallel wakes, and a tick missed while a wake runs or no controller is alive is not made up.
- A model turn is still not capped while it runs: the spend limit stops the **next** turn.

## The Desktop bridge

`python3 -P -m agentgraph.loopapi [--project DIR] [--structure DIR]` answers one request per process: one JSON line on stdin (`{"op": "read"}`, `{"op": "read", "run": id}`,
or a `POST /api/loop` body such as `{"op": "cancel", "run": id}`), one JSON line on stdout. A failure is `{"error": text, "status": N}` (plus `rev` for a stale `save`) with exit code 1.
Failures map as the page server maps them (`ApiError` as it is, `ValueError` 400, `OSError` 500). The keys and replies are `WEB_API.md`'s; a `start` with no `--project` is refused in words.

## What this does and does not guarantee

- The spend limit is an **admission** limit, not a billing cap: it is checked before a turn starts. A run can end above the limit by one turn.
- A **check may run twice** after a restart: a kill between the check finishing and its record being written loses that
  record. Ordinary loops repeat an unfinished check automatically; a node pair requires explicit `--redo`.
- There is **no exactly-once**. The agent turn is protected by reconcile (a turn that cannot be told apart from one still running is never sent again unless you say `--redo`),
  but a message can still have run in a session that reconcile could not see; a person's `--redo` can run a turn twice, a `--accept` can take a turn that did not finish.
- Reconcile reads OpenCode 2.3.2's database and processes. A different OpenCode may store things differently; then the answer is `unknown` and the run pauses.
- A real **compaction was not provoked** in tests: whether a resumed session that was compacted after the kill still holds the goal is not proven. The goal is sent in full
  with every message, so the message itself is complete.

## The record

Each run keeps a folder `<project>/.opencode/loops/<run id>/`:

- `definition.json`: the settings, the steps, the goal and the work folder as they were at the start. Editing or deleting the
  saved loop later never changes a run, running or finished.
- `run.json`: the state after every step (status, reason, session ids, each attempt with its check exit code, output file and
  hash, cost, tokens).
- `events.jsonl`: one line per step.
- `attempt-N/message.md` (what the worker was sent) and `attempt-N/check.out` (the check's full output, up to 1 MB).
- In a loop between agents also, per step: `attempt-N/<step>.message.md` (what a judge was sent; the step id with `:` as `-`, e.g.
  `judge-reviewer`), `<step>.reply.md`, `<step>.findings.md` (a judge's findings after FAIL), a second try adds `.t2`; `attempt-N/artifacts/<name>`
  (copies); `attempt-N/answer-K.json`.
- `run.json` there also holds, per attempt, `steps[]` (kind, agent, session, fresh, try, seconds, cost, tokens, exit, outcome, route, message,
  reply, verdict, findings, error), `artifacts[]` (`name`, `revision`, `sha256`, `bytes`), `escalated_to` and `feedback_from` (`check`, a judge's name,
  `artifacts` or `human`); and per run `handoffs[]` (`attempt`, `from`, `to`, `kind` findings/artifact/report/check, `file`, `sha256`), `passed_by`,
  `waiting` and `answers[]`. `attempt.agent` is the worker's last try and `attempt.check` the check, as in `A -> A`.
- `run.log` (the detached process), `lock`, `cancel` or `pause` when you asked for one, and `answer.json` for an answer not yet taken.

## What the statuses mean

- `passed`: in one attempt, the check (when one is saved) exited 0 and every judge answered `VERDICT: PASS` (or a person approved over a judge),
  and, with `approval`, a person approved. The run says how in `passed_by`: `check`, `judges` or `check+judges`, plus `+approval`. Nothing else
  gives this; a judge that passes while the saved check failed was never asked, and a definition edited by hand to skip a step still cannot pass.
- `failed`: every attempt (worker turn) was used and the last check or judge failed; also a definition that routed the run onward to its end after a check that exited non-zero or a judge that said FAIL.
- `limit`: stopped before an agent turn because the time or the spend limit was reached, or while waiting for a person (the reason says which).
- `stalled`: the last agent turn ran past `attempt_seconds` and was stopped, and no check passed.
- `agent_error`: the agent process failed (no model, bad agent, crash). The run stops unless `retries` allow another turn.
- `check_error`: the check command could not run (not found, not executable, killed by a signal).
- `inconclusive`: the check exited with one of your `inconclusive_codes` or timed out, or a judge gave no verdict line after its retries. The run stops; it does not guess.
  A judge's verdict is read from the turn's last assistant message (the last line of it); a `VERDICT: PASS` in an earlier message does not count, and a last message with no text is `inconclusive` (the judge is asked again).
- `waiting`: a person must answer (`agentgraph loop answer`). Not final.
- `paused`: the run stopped on request (`loop pause`) or because a step's fate could not be told after a restart (the reason says which). Not final; `loop resume`.
- `invalid`: refused before any attempt (no check command, no goal, unreadable settings, no OpenCode).
- `cancelled`: you asked it to stop (or answered `stop`). A cancel file stops it before the next turn, or stops a running turn at once.
- `interrupted` (shown, not stored): the record says `running` but the process is gone, or it says `queued` for 30 seconds with no controller. `agentgraph loop resume RUN` goes on from the cursor.

## The run clock

`totals.seconds` (and `limits.seconds`) counts the time a controller was alive and running the run: the walk, a turn, a check and the wait for an answer. It is saved at
the start and end of every step and every 5 seconds while a turn or a check runs, so a killed controller loses at most one heartbeat (5 s) plus a check's quarter-second
poll. Time with no controller (between a kill and a `resume`, a paused run, a queued run waiting for its controller) is **not** counted; `resume` continues from the saved value.

## The spend limit: what it does and does not promise

The limit is checked before each agent turn (a judge's too), against the cost the turns so far are known to have billed. The controller
compares streamed prices with the change in the OpenCode session tree. It counts overlapping receipts once, but keeps the root and
each helper session apart by session id. A streamed charge for one helper is never covered by another helper's charge. When a
session streams more than the database bills it, the extra is added and the cost is marked incomplete. A stale snapshot cannot
price a missing step. A reply that streams no step finish counts as priced only if the session's own snapshot shows new usage.
A same-session retry that answers with text alone, while the database still holds only the failed send's rows, is unpriced. On
resume, before another send, the controller
checks reusable sessions for late charges and adds them to the last recorded turn of the session. Prices are added and compared
with the limit as the decimals they are written as, so no digit is rounded away. A charge the tree attributes to a helper is
kept however small it is next to the root. The database adds float prices, so a total can miss the decimal sum by the
roundoff of those additions. Only when the tree grew by just the turn's own prices, within that roundoff, is the difference
read as none. Otherwise a total above the known spend counts in full. A total below it is flagged once it is more than one
float lower.

The limit stops the **next** turn. It does **not** cap one running
turn: an attempt that starts under the limit can bill more than what is left, up to what `attempt_seconds` allows. When a
cost cannot be read it is shown as unknown and is not counted as zero or as spent; with a cost limit set, an unknown spend ends the run (no
turn starts when the limit cannot be checked), and without one only the attempt and time limits apply.

Each called program has its own attempt count. Before another turn starts, the child and every enclosing blocks program must
still have time and spend left. The shortest applicable turn timeout wins. Calls share spend with parallel branches, but turns
already admitted can still finish and bill more.

## Known limits

- Loops are `A -> A` or `A -> J1 -> ... -> Jk -> A`; no parallel branches.
- A judge is a model. A `VERDICT: PASS` means the model said so after looking, not that the work is right; the saved check is the only
  part that is a program. A weak or lenient judge passes weak work. Use a check for what can be checked and judges for the rest.
- A fresh judge does not see the worker's session, but it works in the same folder and can read everything there, including notes the
  worker left; and with `handoff: report` it is told what the worker claimed. Nothing stops a judge from being influenced by the files.
- `no_artifact` only proves that a file exists inside the work folder after the turn, not that it is right; the copies are the files as
  they were then, and the hash says so.
- Approval is a person's answer; `approve` over a failed judge is that person's override and is recorded (`passed_by` has `+approval`).
- Resume goes on from the cursor, not from inside a turn: see "What this does and does not guarantee".
- Each attempt starts a private OpenCode server (about 3 seconds).
- A turn that is stopped leaves its killed command in the session's memory; the next message says so, but the agent may try
  the same command again.
- With `allow_asks` the agent can do anything its agent file does not deny: run it in a folder you can afford to lose.
- A stopped controller (killed, machine off) leaves its agent session in OpenCode; the session id is in `run.json`.
