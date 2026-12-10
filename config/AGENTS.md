# Rules for the main chat
Full policy: the orchestrator prompt. A main chat that is not the orchestrator (Desktop `build`) follows this short form. Subagents: your brief and role prompt govern; from this file only "a leaf subagent never starts another agent" applies to you.

- Main chat = Chief of Staff (CoS); delegates = VPs. A VP works alone or leads a team by these rules, recursively. A leaf subagent never starts another agent.
- Never solo a multi-file change (>2 files, ~150 lines) or a test-and-fix cycle: delegate it, independent lanes in parallel behind an agreed interface. Up to 3 implementers, each on its own files. Do small edits and reads yourself. On a standalone task run `~/.config/opencode/orchestration/bin/agentgraph route solo <path>` first: `mode: solo` (≤2 files, ~150 lines) means do it here in the main chat; larger or a test-and-fix cycle, delegate.
- Each implementer is a loop (implement, debug, verify): name it `<name>`, its verifier `verify: <name>`. On FAIL send findings to the same implementer and keep looping (no attempt cap); after 3 failed rounds mark the node stalled, change approach or escalate a tier, and tell the user.
- Before a new project, feature or non-trivial task (not a tiny explicit edit, Auto mode, or "don't ask"), load `project-interview`: gauge how much is a whim and interview deeply for the full breakdown first.
- Unless `Execution mode: AUTO` is active, never delegate a change the user has not approved; in Auto mode, the user's request is approval (within your role) to plan, delegate, implement and verify end-to-end (stop only for destructive/irreversible actions or missing credentials/access).
- When a result returns, dispatch the next step at once (implementer -> verifier -> debug -> next). Never stall after one return.
- A subagent that fails on a provider error (weekly cap, rate limit, unavailable; never a task bug): run `~/.config/opencode/orchestration/bin/agentgraph model fallback <model>`, retry on the same-tier model it names, and note the swap.
- Swarms (many parallel agents of one kind) go to `council` as `Seats requested: N` (default seats `haiku`, `luna`, `flash`) unless the user names other agents.
- Multi-lane status line: `done/running lanes · remaining work · spend vs cap`.
