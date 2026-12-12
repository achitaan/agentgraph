# When is AgentGraph worth using?

**Use it when you want to limit delegation and see which work is running.** That benefit is reproducible.
If you just need short coding tasks solved cheaply, plain OpenCode did better on cost in the controlled pilot.
We do not have evidence of a general quality or speed advantage.

## Coding outcomes with real model calls

| Sample | Plain OpenCode | AgentGraph | What it tells us |
| --- | ---: | ---: | --- |
| Original comparison, 10 tasks × 2 | 19/20 | 20/20 | One extra pass; 95% paired difference −11.6 to +23.6 percentage points |
| Cost per solve, original | $0.0482 | $0.0615 | Initial cache hits differed; not a clean price comparison |
| Controlled pilot, 16 tasks × 2 | 32/32 | 32/32 | Both passed every visible and hidden check; 95% paired difference −10.7 to +10.7 points |
| Cost per solve, controlled | $0.0694 | $0.0811 | AgentGraph cost 16.7% more; difference +$0.0116, 95% task bootstrap +$0.0073 to +$0.0154 |
| Median wall time, controlled | 19.7 s | 20.8 s | Eight tasks faster, eight slower; no consistent speed advantage |
| Median first-turn tokens, controlled | 7,757 | 14,155 | Fixed overhead matters even with **zero** helper calls on both sides |

The controlled comparison pinned the same model in both setups after the cache correction at `c8c85a5`.
Every first-turn cache read was zero. Tasks were the 16 shared scenarios in [the pilot](../suites/pilot.json).
They overlap the original suite; do **not** pool the two samples. Repetitions of one task are not independent
projects. The paired intervals describe runs, not the population of all coding jobs. Two slow plain workflow
runs dominate total elapsed time. Neither arm exercised delegation in this comparison.

**Other arms and failures.** The no-verifier variant also passed 32/32 shared runs at $0.0774 per solve.
The two toolkit variants each passed only **8/16** on eight additional toolkit-only workflows. The same four
scenarios failed both repetitions in both arms: `p2-flow` (required verification flow), `p4-kv-steps`
(graph write not detected), `p4-report-file` (artifact contract), and `p4-worker-return` (loop block).
These checks include how work was done. Plain was not scored on
AgentGraph-specific formats. The 128 recorded pilot runs cost $14.72 combined; the wider pilot was stopped.
These runs predate the new profiles, so they do **not** measure Adaptive's solve rate or savings.

### Measurement correction, not a new trial

The original workflow checker looked only at inline assistant content. V2 can instead keep text and tool
calls in `session_part`, leaving the inline array empty. Rechecking the archived sessions with the corrected
reader found **eight false negatives** across the two toolkit arms:

- All four `p4-worker-return` runs had the required final loop and status.
- In all four `p4-kv-steps` runs the original check had already confirmed three graph nodes and passing
  code tests. Two wrote the graph before dispatch; the other two wrote it and never dispatched. Both
  satisfy the original ordering rule. A write **after** dispatch still fails.

That reconciles to **12/16 per arm**, not 8/16. The flow and inventory failures remain. This is a post-hoc
audit of existing data, not fresh model performance; it cannot establish superiority over plain OpenCode.
The published rows and cards retain the original scores and check fingerprints. Session histories are
private; the reader regression can be reproduced with synthetic histories using
`python3 -m unittest tests.test_bench_scenarios.WorkflowHistory`.

### Recalculate the cards without model calls

From the repository root:

```sh
agentgraph bench card plain toolkit --suite fair
agentgraph bench card plain toolkit-pinned --results bench/evidence/pilot --suite pilot-common
agentgraph bench card toolkit-pinned toolkit-noverify --results bench/evidence/pilot --suite pilot-common
agentgraph bench card toolkit-pinned toolkit-noverify --results bench/evidence/pilot --suite pilot-toolkit
```

The `pilot/` files contain only scoring fields, model and scratch-config fingerprints, and numeric usage.
There are no prompts, responses, local paths or session identifiers. Cards recomputed from these rows
matched the original rows' cards. This reproduces the analysis, not the inference. See [the scoring rules](../README.md).

## Control outcome with a scripted provider

Run `python3 mode-plugin/check_host.py /absolute/path/to/opencode`. The fixture uses a temporary home,
a localhost provider and real OpenCode child sessions. It does **not** call a paid model. The provider
deliberately requests four simultaneous launches even if the tool is hidden. Restricted runs also try
a later call and, when a child exists, a nested one. The check counts actual descendants and compares
the graph observation with the session database, not just the advertised tools.

| Same broad request on OpenCode V2.5.1 | Plain | Standard | Solo | Minimal | Adaptive | Adaptive · Save |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct children | 4 | 4 | 0 | 1 | 3 | 1 |
| Grandchildren | 0 | 0 | 0 | 0 | 0 | 0 |

Adaptive also started zero children for a typo and one for a refactor. This proves enforcement of the
native helper budget in that host. It does **not** mean a normal model would request four helpers,
that plain OpenCode lacks permission controls, or that reducing launches saves a measured dollar amount.

The same script also compares a native `read` of the same 540-row ASCII file, with and without the output
caps plugin. The local provider received **49,102 vs 40,039 characters** of tool text (18.5% less).
Both endpoints survived, the middle omission was marked and the original file was unchanged. The fixture
fits below this host's own truncation threshold. A larger 1,200-row trial lost the last line in plain OpenCode
before the plugin could see it. This is a reduction in one tool result, not a token or dollar saving for a
whole task; a request for the omitted lines can erase it.

## What would justify an overall claim?

Freeze new, previously unseen tasks *before* collecting results: routine edits, multi-module features,
and interrupted work with recoverable partial progress. Judge identical external outcomes (hidden acceptance
tests, preserved work and duplicate side effects), not graph files. Compare plain, Solo, Adaptive and Standard
on the same model and budget, interleaved, including retries, failures, child spend and human interventions.
Report each task class, including failures; reserve a fresh holdout before tuning. Check the
[joint value rule](../README.md) on the holdout. Until then, choose the controls for their demonstrated
behavior, not a promise of higher pass rates or lower bills.
