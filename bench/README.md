# Toolkit bench

Fixed tasks, run on an isolated scratch copy of the OpenCode config, to measure the toolkit before and after a change
(tokens, cache reads and writes, cost, time, agent calls, correctness, recovery). Code and the full description of
isolation, rows and recovery: `agentgraph/bench.py` (module docstring).

## Offline Standard ownership screen

**Synthetic rehearsal only.** This path needs neither OpenCode nor a scratch config. It never starts a model, reads sessions
or executes submitted code. From the checkout, with a new output directory:

```sh
out="$(mktemp -d)"
./bin/agentgraph bench standard plan "$out/plan.json"
./bin/agentgraph bench standard dry-run "$out/plan.json" "$out/evidence.json"
./bin/agentgraph bench standard validate "$out/plan.json" "$out/evidence.json"
```

`plan` freezes `standard-screen-v1` before outcomes: two new [data tasks](standard/tasks.json), each run twice per arm.
Each task/rep pair goes back to back, alternating which arm goes first. `standard` and `mapped` have the same main,
two workers, reviewer, pinned model and variant per role, plugin and policy identifiers, cold start, per-task deadline
and whole-task budget. **Only `mapped` gets a dependency/ownership map**: build the stop-to-line index before the
line-to-fare index; room and hours directories can proceed independently. All identifiers and amounts are fixture
stand-ins, not observations of an installation. The seed, source, external check and evaluator revisions are fixed.
Keep the printed manifest digest. `plan` and `dry-run` refuse to overwrite files. Even a newly hashed altered plan
won't validate against the local design; freeze a new one after a fixture or evaluator change.

`dry-run` emits the example evidence file and prints the same JSON report as `validate`. It simulates edits, decision
receipts, timings, usage and bills. In **both** arms a reviewer catches a coupled omission and orders repair; a separate
shortcut passes visible examples but misses a hidden requirement. The figures exercise the accounting, not performance.
There is **no** live mode, winner, causal inference or holdout here. Any later study needs a fresh untouched holdout.

- **Replay contract:** use the generated file as a template. Supply all eight `rows` in plan order and the separate `probe`.
  An edited identity or setup, missing/duplicate/extra cell, unpinned role or model, or anything but an explicit zero
  `first_turn_cache_read` is broken evidence (exit 2). Receipts in `attempts` are in completion order with consecutive
  `seq` numbers and start/end offsets in seconds. `edits` replace named JSON indexes only. No submitted path, check
  command or self-reported test result is used. The evaluator replays changes into fresh scratch files, checks the
  visible examples, then independently compares the full result with [external expectations](standard/hidden.json).
  Hidden means outside the workers' inputs, not secret from readers. This verifies synthetic replay, not receipt provenance.
- **Outcomes:** exit 0 means a valid report, not a successful task. Both workers must contribute actual changes,
  with no main/reviewer implementation. Mapped edits must also follow ownership and dependency order. The reviewer
  must approve after the last worker attempt, then the main must accept. `review_decision` and `main_decision` are
  separate; `returned`, unresolved rejection and failed runs don't qualify.
  `accepted` also requires completion, no known limit breach and both checks. If a bill is incomplete and no breach is
  observed, `limit_exceeded` stays `null` for that cell. `failed` counts all other cells; `noncompliant`
  is a subset, not an exclusion. First-pass accepts, extra worker attempts, reviews and worker interval overlap are
  reported separately. Elapsed median and interpolated p95 include failures. Unknown starts make overlap unknown.
- **Coverage:** the inclusive controller `cost` must reconcile with disjoint attempt costs (including main, reviewer,
  retries and failures). Never add a reviewer again. A missing (`null`), flagged or contradictory price retains the
  known subtotal but suppresses the arm total and `cost_per_accepted`; explicit zero is a price. Divide **all** complete
  charges by accepts, or return `null` for no accepts. Weighted usage uses `bench.weighted_tokens`. Screen receipts
  require explicit reasoning and cache counts, even for zero. Arm `cost_incomplete` and `tokens_incomplete` count affected runs.
- **Interruption:** outside the eight cells, the mapped directory task stops after the first worker publishes once.
  Restore its checkpoint into a fresh folder. Compare the tested file before, immediately after and through completion;
  count publication effects in a separate append-only log. A correct final directory alone cannot pass the probe.
  Recovery seconds include the pause; probe costs cover both sides of the interruption and never enter arm totals.

## Config-based bench (not the offline screen)

```
agentgraph bench scratch-config --to DIR                 # DIR new and empty, inside the system temp folder
agentgraph bench probe orchestrator impl-openai explorer --label base --config DIR
agentgraph bench run s1-simple s2-parallel s3-workflow --label base --config DIR --reps 3 --budget 6
agentgraph bench run s3-workflow --label base-rec --config DIR --interrupt-after 50       # recovery variant (stop at 50 s, resume the same session)
agentgraph bench report base                              # medians over reps, per scenario
agentgraph bench report base after                        # two labels: the change in percent
agentgraph bench fingerprint                              # hashes of the live config + ledgers (before/after a bench: equal)
```

- A scratch copy is a scratch HOME (`DIR/home`): `~/.config/opencode` resolves to the copy, so prompt text is unchanged
  and `agentgraph record` hits an empty scratch ledger. Make one copy per configuration under test (the "before" copy
  and the "after" copy); `--pin-model` (default `anthropic/claude-sonnet-5-5`) makes prompt text the only difference.
- Sessions are stored in the real database as archived sessions titled `agentgraph-bench: <scenario> <label> rN`, so
  they count against the spend limit. Each row has the cost; `--budget` stops a run before it starts a rep past the amount.
- `bench/scenarios/<id>/`: `scenario.json` (agent, prompt, check, timeouts), `fixture/` (copied to a fresh git folder per
  rep), `hidden/` (copied in after the run, then `check` runs). `s1-simple` one bug; `s2-parallel` two independent
  features; `s3-workflow` a dependent three-step task asked to run as a task graph (the recovery variant stops it with
  `--interrupt-after` and resumes the same session).
- Results: `bench/results/<label>.jsonl`, one row per rep. Never compare rows made with different `config_hash` values
  as "the same config"; the hash is what changed.

## Plain OpenCode against this toolkit

Three commands answer "on the same fixed tasks, is setup A better than setup B?":

```
agentgraph bench plain-config --to DIR                    # plain OpenCode: provider entries and pinned model only, agent build
agentgraph bench suite compare --setup toolkit=DIR1 --setup plain=DIR2 --reps 3 --budget 10
agentgraph bench card toolkit plain --suite compare --html card.html
```

- `plain-config` makes a scratch HOME like `scratch-config`, but keeps only an allow-list of settings keys (`PLAIN_KEYS`
  in `bench.py`). No agent files, prompts, plugins, skills, `AGENTS.md`, MCP servers or commands. It takes `--pin-model` too.
  From the app's `OPENCODE_CONFIG_CONTENT` a plain run keeps the same keys plus any key that starts with `provider`
  (the app's provider table: without it the pinned model is unavailable).
- Each copy holds a `bench-setup.json` marker (`plain` or `toolkit`). For a plain copy the runner uses its agent (`build`)
  instead of the scenario's agent. Copies never include `bench/scenarios` (the hidden checks).
- `suite NAME` runs every scenario in `bench/suites/<name>.json` on every `--setup LABEL=DIR`, interleaved (task 1 rep 1
  on A, then B, task 1 rep 2 ...) with the first setup alternating. `--budget` is one total over all setups; when it is
  reached the suite stops before the next run, says so and exits with code 3. Rows go to `bench/results/<LABEL>.jsonl`
  with a `suite` field.
- `card A B` reads existing rows and prints a scorecard; `--html FILE` also writes a self-contained page. `l-suite:METHOD`
  names the rows of `l-suite.jsonl` for one method. `--suite NAME` keeps only rows made by that suite.
- **Value** is a stricter joint claim about B: higher overall and hidden pass rates **and** lower cost per solve.
  It requires a named suite, matched unique reps and check revisions, one recorded config per arm, the same pinned model, complete
  cold runs with zero initial cache reads, costs and both checks. Warnings block the claim. Both pass-rate
  intervals must be above zero and both task-level sign tests must give p ≤ .05. The whole-task bootstrap
  interval for the cost difference must be below zero. A quality gain without proven savings is a `trade-off`.
  `not shown` is not equivalence; `uncontrolled` means evidence is missing or not comparable. The separate
  measures below remain descriptive even then. The card scores the submitted sample: independently check
  that every planned task and repetition is present, including any missing from **both** arms. See
  [results, scope and reproduction](evidence/README.md).
- Every verdict (passing, cost, time, turns, agent calls) uses one rule over the tasks both setups have: a task goes to the
  setup that is better on it (passing: the larger share of runs passed; the others: the lower median), ties go to neither,
  and an exact two-sided sign test must give p <= 0.10 (5 of 5 tasks is enough, 4 of 5 or 5 of 6 is not). `same` means
  every task tied (passing) or within 5 percent (the others). At least 5 tasks are needed, so `hard` (4 tasks) and `basic`
  (3 tasks) can never give a verdict on their own; use `compare` (six tasks, plain unit-test checks only) for plain against
  toolkit. A run with an error or no session is broken: it counts as failed but is left out of cost, time, turns and calls.
  Anything else says "too few runs to say". A sample where every task tied is no longer `same` on its own: that needs the
  paired interval below to sit inside plus or minus 10 points, otherwise the passing verdict is `inconclusive` (about 20 tied
  pairs are enough, 5 are not).
- The card pairs by task and integer rep only when the key is unique on **both** sides. Missing, duplicate and unmatched
  reps stay unpaired; the card never falls back to position. Missing prices suppress affected cost medians and a missing
  initial read suppresses the corresponding cache median. `bench report` also withholds incomplete token and context
  medians rather than comparing subtotals or just the measured repetitions. The paired pass
  rate, B minus A, comes with a 95% interval (Newcombe's paired Wilson-score interval, method 10, 1998: Wilson intervals for both
  rates joined with the correlation of the pairs, with Newcombe's continuity correction of the correlation when it is positive), the discordant counts (only B passed, only A passed) and an exact sign test
  on them. `better` or `worse` needs at least 10 pairs and an interval that excludes zero; `same` needs the interval inside
  plus or minus 10 points; anything else, including fewer than 10 pairs, is `inconclusive`. Reps of one task are not
  independent, so the interval is optimistic when the reps agree. The same card shows the cost per solved task for each
  setup (the cost of its unbroken paired runs, failed runs included, divided by the runs that passed) with a 95% percentile
  bootstrap interval that resamples whole tasks (2000 resamples, fixed seed), and the interval for B minus A. The JSON card
  keeps all earlier fields and adds `paired` and `cost_per_solved`.

## Cache state: every run starts cold

Cost depends on what the first request finds in the provider's prompt cache. Plain OpenCode sends the same system prompt in
every session, so a plain run reads about 5,000 tokens of it from the cache a toolkit run has to pay to write. Left alone, a
"toolkit against plain" cost comparison is biased against the toolkit by that first write, and by whatever else earlier runs left in the cache.

**Same environment in both arms (the routing header).** The app that starts OpenCode passes a config in the environment
(`OPENCODE_CONFIG_CONTENT`): the provider table with its headers, a few app settings (`experimental`, `share`, `autoupdate`) and
`plugins`, the app's own plugin, which gives every session its own cache-routing header. The plain run used to drop all of it but the
providers, so every plain run kept the one static header and landed on the same cache route, while every toolkit run was routed
on its own. A first fair run showed it: with the system prompt made cold, plain still read its 4.7k-token tool list from the cache on
18 of 20 runs and the toolkit on 9 of 20. Now a plain run keeps what the toolkit run keeps from that environment: the provider
table, `experimental`, `share`, `autoupdate` and every plugin entry that does not point into this repository or the real config folder;
only the toolkit's own entries are dropped. The two arms get the same environment, variable for variable, apart from `HOME`,
`XDG_CONFIG_HOME` and `AGENTGRAPH_HOME` (which point at their own scratch copy); `tests/test_bench.py` checks that.

**Design: cold for every arm, by a per-run nonce.** `bench run` and `bench suite` give every run, of every setup, its own random
value (16 hex digits, in the environment as `AGENTGRAPH_BENCH_NONCE`) and write one small plugin into that run's scratch config
(`plugins/agentgraph-bench-cache/index.js`, the same file for a toolkit copy and a plain copy). It hooks the `context` event
and puts `bench run <nonce>` in front of the description of the first tool and in front of the first system block. A provider's cache
matches on a prefix and the request sends the tool definitions before the system prompt, so a change at the very start of the tools
means no earlier run, of either setup, can match the tools, the system prompt or the messages after them, whatever cache route the
request takes: the first request pays the full write, as a new user's first chat does. The plugin adds no tool, no setting and no prompt text of its own beyond that line, and does nothing when the variable is
not set. The prompt hash does not change.

Why cold and not a warm-up turn for every arm: a warm-up can only warm a prefix that repeats, and the toolkit's does not
(the header differs in every session), so "both warm" cannot be reached; "both cold" can, and it is what a first chat costs. The nonce goes
into the tool list as well as the system prompt for the reason above: with only the system prompt cold, a stable tool list could still be read from the
cache, and by one arm far more often than by the other. Both changes are the one plugin and the same in both arms; the evidence that
both arms really started cold is `first_turn_cache_read` in each row, which should be small for both.

- `--cache-start cold` (the default) or `--cache-start none` (nothing is injected; the rows say `uncontrolled`). Probes always
  use `none`: they count the prompt as it is, and a nonce would add a few tokens.
- Each row has `cache_start` (`cold` or `uncontrolled`) and `first_turn_cache_read`: the cache read of the first
  request of the root session, the state the run really started from. Compare it with the nonce's promise: with the nonce at work it should be small for both arms.
- `cache_start` says what the harness asked for (it is set from the nonce it put in the environment), not what it saw: nothing
  in a row proves the plugin ran. The evidence is `first_turn_cache_read` in each row, and the check is the card's warning for a gap of
  more than 1,000 tokens between the setups' median reads. A plugin that did not run shows up there, not in `cache_start`.
- The plugin never throws into OpenCode: with no nonce, no session API, a missing or frozen system list or tool list, a first block or first tool that
  is not text, it changes nothing; run twice on one request it adds its line once to each. `tests/test_bench.py` runs it in `node` (skipped when `node` is absent).
- The hook name (`context`, with the system blocks in `event.system` and the tool definitions in `event.tools`, an object of
  `{description, input}` by tool name) was read from the OpenCode 2.5.1 app, and no model was run to try it. If a later version stops passing
  them, the plugin does nothing and the rows show it in `first_turn_cache_read`.
- `bench card` flags, and does not refuse, a comparison in which the setups started from different states (or one side's rows
  differ among themselves, or one side has no state because its rows are older: two sides without it are left alone), a pair of
  `uncontrolled` setups, and a gap of more than 1,000 tokens between the setups' median first-turn cache reads. The JSON card adds
  a `cache` section (the states per side, `mixed`, the median reads) and the warnings carry the text.

## Visible and hidden results, and model variants

- A row's `check` stays the combined result (`passed`, `detail`). From the same single run of the check each row also records
  `visible_passed`, `hidden_passed` (true, false, or null when it cannot be told) and `failing_tests` (`visible` and `hidden`: test
  names only, at most 10 each, and `more` for the rest). For a `unittest` check the failing tests are read from the `FAIL:` and `ERROR:` lines of
  its output and sorted by module: a test from a file that came from the scenario's `hidden/` folder is a hidden failure, any other is a visible one.
  A passing check passed both; a failing check with no test names in its output, or a check that is not `unittest` (the `p2check.py` and `p4check.py`
  ones), gives null. A scenario with no `hidden/` files has no hidden result.
- `bench card` shows the visible and the hidden pass rate of each setup (runs with a known result only) and, as `hidden_paired` in the JSON
  card, the paired difference on the hidden tests with the same interval and verdict rules as the combined paired view. Rows from before
  the split show neither. This is where a quick fix that passes what the agent could see and fails the hidden tests shows up.
- `--pin-model` and a model for a run take `provider/model` or `provider/model#variant`. The whole string goes to `opencode run --model`;
  in the scratch config the `model` is `provider/model` and the `variant` is its own key (a plugin config entry, an agent in `opencode.json`,
  the `variant:` line of an agent file); the top-level `model` and `small_model` of `opencode.json` stay `provider/model`. A row's `model` holds the
  string as given, and the card compares the models seen in the database with the part before the `#`.

## Hard tasks (`bench/suites/hard.json`)

Four small projects where the quick fix passes the visible check and fails the hidden one:

- `h1-page-count`: a page-count bug whose obvious fix in the shared helper breaks the outbox, a second caller.
- `h2-contact-shape`: a three-step change (new record shape, migrate old data, update the report) that has to be done in order.
- `h3-todo-flags`: two features that both change one shared render file, without changing how existing tasks look or load.
- `h4-duration-spec`: one function with a ten-rule spec in the fixture; the visible tests cover three rules.

Each task folder also has `solutions/reference/` (a correct solution) and `solutions/naive/` (the hurried fix); both hold only
the files that differ from `fixture/`. They are never copied into a run's work folder (`prepare_work` copies `fixture/`
only); `tests/test_bench_hard.py` uses them to prove that the fixture fails the visible check, the naive fix passes it
and fails the hidden check, and the reference passes both. Hidden checks only test what the prompt or the fixture's own
spec states. The suite has 4 tasks, too few for a verdict alone.

## Medium tasks (`m1` to `m10`) and the pilot suite (`bench/suites/pilot.json`)

The first four suites topped out: every setup passed every task. The ten `m*` tasks are small self-contained Python
projects meant to be solved about half the time by a strong model: a realistic change with edge cases, a visible
check that passes for the plausible shortcut and sealed hidden tests that do not.

- `m1-split-bill`: split a total of cents over parties by weight with the remainder allocated fairly. Catches: the remainder dumped on the last party.
- `m2-notify-order`: swap the argument order of `notify` and update every caller, including callers that reach it through `map`, `partial`, a registry and the command line. Catches: only the callers the visible tests cover.
- `m3-contact-migration`: migrate version 1 contact records to version 2 and a whole folder of them, atomically, with a backup, skipping files that are not records. Catches: a naive name split, tags left dirty, no atomic write or skip handling.
- `m4-task-pool`: a thread pool that keeps result order, caps concurrency, supports `fail_fast` and `Cancelled`. Catches: running everything serially (a barrier test needs real concurrency).
- `m5-dotenv-parser`: a `.env` parser with a nine-rule spec (quotes, comments, escapes, interpolation, errors with line numbers). Catches: crude quote and inline-comment handling.
- `m6-stock-reservations`: reserved quantity carried through model, service, storage and report. Catches: a change in the service only, with no persistence, report or removal rules.
- `m7-ttl-cache`: expiry and least-recently-used eviction with precise rules. Catches: only expiring on `get`.
- `m8-task-order`: a stable dependency order with `CycleError.cycle` and `UnknownDependency`. Catches: `graphlib` (its order and errors differ from the spec).
- `m9-event-emitter`: `once`, `off`, listener snapshots, errors and unsubscribe functions. Catches: iterating over a copy and nothing else.
- `m10-half-open-bookings`: move a whole package to half-open intervals. Catches: changing only `overlaps`.

Each task folder holds `fixture/` (what the agent sees), `hidden/` (the sealed tests, copied in only for the check),
`reference.patch` (a correct solution) and `shortcut.patch` (the hurried one). Patches are never copied into a run's work
folder, like `hidden/`. Both sit in the scenario folder, outside the work folder, so they are sealed only where the sandbox hides that folder from the agent
(macOS); on another host or with `--no-sandbox` the agent can read `hidden/` and the patches. `tests/test_bench_scenarios.py` proves for each task, with no model run: the fixture fails the
visible and the hidden check; the reference passes both; the shortcut passes the visible check and fails the hidden one; and
the hidden `guard` tests (behaviour that already works) pass on the fixture, so unrelated behaviour stays green.

The `pilot` suite has 24 tasks: the ten `m*`, the four `h*` and ten existing ones, each with its reason in the suite file.
Be clear about the last ten: they test how a setup is organised (graph, delegation, artifact), not only whether code is
right, and will mostly stay saturated on correctness; the `p2-` and `p4-` ones can only be run with the toolkit, since their
checks read the graph or the sessions. The tasks that compare any two setups on plain correctness are `m1` to `m10`, `h1` to
`h4`, `s2-parallel` and `s3-workflow`. `s1-simple` and `p4-solo` are left out: a one-line bug every setup passes. The suite
file also lists strata: `ambiguous` (tasks with a real design choice; several designs are valid and the hidden tests only
check the stated behaviour: `m3`, `m6`, `m10`, `h2`, `h3`) is meant for the council arm, to see whether several opinions
help, and `toolkit_only`. With 24 tasks and one rep each the paired interval is still wide; use reps for a tighter one.

## What a run can touch

Shared with the real install: the scratch HOME links three real folders, so sessions are stored and costed in the real
database (`~/.local/share/opencode`), and OpenCode's state (`~/.local/state/opencode`), plugin package cache
(`~/.cache/opencode`) and logs (kept under those folders) are the real ones. Everything else a run sees is a scratch copy.

Each run works in a new temporary folder of its own, outside the scratch folder. The hidden check runs in a throwaway copy
of it (same path, symlinks left out, `hidden/` added), so the model's folder never holds `hidden/`. Both are deleted once the
row is written. `--keep-work` keeps the model's folder only; remove kept folders before another run. `run`, `suite` and `probe`
refuse to start if the scratch folder still has a `work/` folder from the old layout (delete it).

On macOS the host runs under `sandbox-exec` unless `--no-sandbox` is given (rows record `"sandbox": true` or `false`; without
`/usr/bin/sandbox-exec` the run is not sandboxed). The profile denies:

- reading any `bench/scenarios` folder, and the git folder, of this checkout, of every `git worktree list` path and of the live toolkit checkout;
- writing anywhere under the real config folder or under those checkouts.

It does not block the real database (OpenCode needs it, so a run can read other sessions' text: a known gap), the network,
running programs, or reading the rest of the home folder. Environment variables that point into a checkout or the config
folder are dropped, and the check runs with a minimal environment.

Run the suite from a work copy (a git worktree), not from the live install: the sandbox protects the checkout it runs from, and the live install is the one place a mistake would cost.

New flags: `--keep-work` and `--no-sandbox` (`run`, `probe`, `suite`); `--append` (`suite`: add rows to labels that already have
rows of that suite; rep numbers continue). A suite stops with exit code 3 when the budget is spent between rounds and 4 when two
runs in a row leave no session in the database.
