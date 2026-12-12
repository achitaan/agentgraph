# Which recorded tasks finished?

`record` adds an `observation` to each saved task. `signals` groups the pending
tasks by graph structure and observed work. `--all` includes tasks seen before
the improvement watermark. Use `--json` for the `strategies.groups` rows:

```sh
agentgraph record --home "$ledger" --dir "$graphs" --db "$db" --no-harvest
agentgraph record --home "$ledger" --dir "$graphs" --db "$db" --no-harvest --task unfinished --abandoned
agentgraph signals --home "$ledger" --all --json --no-cost --no-harvest
```

The second command is for a task actually abandoned, not a routine way to
sample running tasks. Only checked passes and explicitly recorded abandonments
enter the ledger. A group with 7 passes, 2 abandonments and 1 unknown outcome
shows **7/10 recorded runs**, not 7/9 or a prediction about unrecorded work.
Re-recording the same graph path and creation time updates its row. Old rows
need no migration: missing observations go under `unknown`, not “unpaired.”
The new observation stores fixed labels, counts, flags and amounts, not node or
session identifiers, paths, prompts, replies or check output. The existing
[ledger](../GRAPH_FORMAT.md) still contains task details; keep it private.

## How to read a group

- **Task type** describes `implement` and `design` nodes. `single_work` has
  one; `dependent_work` has a dependency path between at least two, even
  through a gate or join; `separate_work` has multiple with no such path.
  Missing work or unusable topology is `unknown`. This is the recorded graph,
  not a judgment about inherent complexity or proof of parallel execution.
- **Strategy** is the strongest recorded activity, not an experimental arm.
  `worker` means work attempts without an observed review. `graph_pair` needs
  a distinct one-to-one gate with both dependency and feedback, an attempted
  worker and a gate result or return. `review` covers other gate activity,
  including multi-target reviews. `controller_pair` needs a judge verdict in
  the worker's bound run; `mixed` has several review modes. `declared_pairs` counts
  workers naming a judge or having a companion, not pairs that ran. Observed
  pair counts use distinct review receipts, not additional tasks. A recorded attempt does not prove
  that a particular agent edited a file.
- **Outcome** is the graph decision. `returned_runs` still await acceptance
  on at least one worker. `rejected_runs` have a failed node, refuted gate or
  observed judge refusal, possibly followed by a pass. Abandonment alone is
  not rejection. For abandoned work, `abandoned_with_delivery` counts tasks
  with at least one delivered objective. The delivered/total objective counts
  exclude `abandoned_coverage_unknown_runs`. This is progress at record time,
  not proof that a restart reused it.
- **Rework** sums recorded work/check attempts beyond the first on each
  worker. Accepted runs split into first round, after rework and unknown.
  Missing attempts and ambiguous first rounds are flagged, not filled from
  dispatch events. `no_progress_runs` needs a stall or explicit incident.
  `overturned_runs` uses the existing verifier summary at record time (which
  includes heuristic signals); false-fail incidents are separate. These
  counts cannot establish that a retry was unnecessary.
- **Verification** counts graph gate attempts and distinct controller rounds
  with a pass or fail after returned work. Explicit checks must pass before
  review; older receipts without check steps have incomplete coverage.
  `judge_turns` includes provider retries within those rounds. Main roles and
  the main session are not independent reviewers. A pinned companion, a gate
  repeating a controller session, or a companion whose controller receipts
  disappeared is not another review. The controller pin selects its gate
  before considering other assignments. Copies of a session under other gate
  IDs do not add evidence. Reusing a judge within a run preserves its rounds;
  across graph or controller lanes the same judge session counts once, with
  incomplete coverage. For duplicate assignments use the largest observed
  round count, not the sum. Older gates without session IDs use the gate ID
  within the graph.
  Only the current bound run supplies judge detail; prior runs, inaccessible
  receipts and missing reviews can leave counts incomplete. Null means no
  known rounds. Zero event counts mean none **observed**.
- **Time and money**: `mean_wall_seconds` uses nonnegative graph lifetimes
  (`updated - created`), including waits. Each mean has a corresponding
  `*_runs` sample size. `mean_known_node_cost` averages per-run known node
  subtotals, including partial ones and real zeroes. Node `spent` covers
  prior runs and controller verification. Uncovered session prices count
  once per graph. Where sessions overlap, use the largest observed subtotal
  per session instead of adding cumulative lane prices and flag the result
  incomplete. A session shared by worker and gate cannot be priced as an
  independent graph review. The verifier
  subtotal is a **component**, never an extra charge. `unpriced_turns` is
  the graph's recorded count; incomplete-run counters also cover missing
  prices or conflicting evidence. No receipt apportions the main chat or
  guarantees full recovery costs. Whole-task `cost` is therefore null and
  `cost_incomplete_runs` includes every run. Do not add these means to the
  older worker-session metric or treat shared sessions as separate bills.

These are descriptive frequencies, not a ranking, recommendation or savings
claim. Neither this observation nor the report proposes or applies edits.
Only the existing `improve` comparison can verify an improvement, with
matched held-out evidence and its regression checks. Different task mixes,
unmatched repetitions and self-reported strategies cannot do that.
