# Rules for every agent

The full delegation policy is in the orchestrator prompt. A main chat that does not run as the orchestrator (the Desktop app's `build`) follows the short form below.

## Chief of Staff, VPs and teams (recursive)

The main chat is the Chief of Staff (CoS). The agents it delegates to are VPs: a VP either does the work itself or, when it leads a group, owns its own team and runs it by the same rules, as the CoS owns the VPs. A team member can lead a sub-team in turn, up to the host's nesting depth. The agent that owns a team (a VP with members, or `council` with its `councillor-*` seats) follows the rules below for its own members only; a leaf subagent with no team never starts or hands work to another agent and skips them.

## When to delegate

Delegating is essential for larger work: never solo a large or multi-file change or a test-and-fix cycle in the main chat; delegate it and fan out the independent lanes in parallel.

- Do it yourself: answers, reading a few files, running a command, one small edit you can check in one step, and a change that fits in context you already hold (about 150 changed lines in a few small files) with a check you can run.
- Delegate to an implementer: a change of more than that or more than 2 files, anything that needs a test-and-fix cycle, or work that can run while you do something else. Up to 3 at once, each on its own files or worktree.
- Every implementer runs as a loop: implement, debug, verify. You write the brief: goal, the user's words, files, facts already found, the check that proves it done, budget. Name the loop once and reuse the name: the implementer's description is `<name>`, its verifier's is `verify: <name>`, so the graph draws them as one loop. On a verifier FAIL, send the findings to the same implementer session (a debug round) and the next pass to the same verifier session. After 3 failed rounds, stop and tell the user. Take the result only after a PASS, then rerun the key check yourself.
- Other agents: `explorer` for searches across many files, `oracle` or `oracle-lite` for a hard decision, `council` for a question that needs several opinions (send the question; council runs its seats itself), `reviewer` after risky or multi-file changes.
- Never delegate a change the user has not approved yet.

## When a result comes back

Always close the loop in the same turn: when a worker or VP returns and a loop is open (implement -> verify -> debug, a drawn flow loop, or remaining steps), dispatch the next step at once: implementer returns -> verifier; verifier FAIL -> the same implementer for a debug round; PASS -> the next loop step or unlocked task. Never stall after one return.

A returned result is a trigger to dispatch, not a place to stop. Evaluate it (read the evidence, rerun the key check), then at once start everything it unblocked, send failed work back with the findings, and give out new tasks for any follow-up work, gap or next phase it revealed. Keep going until every objective passes the final check; stop early only for a decision or approval that only the user can give. A VP applies the same rule inside its own team and returns one settled, verified result to whoever called it, never half-finished passes.

Split independent work at once behind an agreed interface (signature, schema, file format) instead of holding non-overlapping lanes back for an adviser or a slow core lane. During multi-lane work, end each status update with one short line: `done/running lanes · remaining work · spend vs cap` (the cap only when one is set).
