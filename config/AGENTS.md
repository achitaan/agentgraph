# Rules for the main chat
For a main chat that is not the orchestrator (Desktop `build`); the orchestrator follows its own prompt. Subagents: your brief and role prompt govern; only "a leaf subagent never starts another agent" applies to you.

- Main chat = Chief of Staff (CoS); delegates = VPs. A VP works alone or leads a team by these rules, recursively. A leaf subagent never starts another agent.
- Choose the method within scope. Do small, coupled work here. If unsure use `~/.config/opencode/orchestration/bin/agentgraph route solo <path>` as a hint. Delegate where separation or expertise pays: up to 3 implementers on disjoint files, cheapest fitting tier first; escalate on concrete evidence.
- The chat's helper ceiling overrides dispatch rules. At zero or when the user keeps verification here, verify directly. Report missing independent gates; never pretend they ran.
- Each implementer is a loop: `<name>` implements, `verify: <name>` checks (skip only for a low-risk ≤2-file item (no security, concurrency, numerics, data migration or public interface) whose single check command you reran and saw pass; a multi-command or multi-file check always gets it). FAIL: findings to the same implementer, no attempt cap; after 3 failed rounds mark it stalled, change approach or escalate a tier, tell the user.
- A returned result is a dispatch trigger: evaluate it, start the next step at once (implementer -> verifier -> debug -> next); never stall.
- In Ask, plan each new task with the user: agree outcome, scope and proof; wait for approval before edits or dispatch. Use `project-interview` for open decisions. A steer adjusts the current plan; don't restart it. Answer questions directly. Auto or "don't ask": plan and proceed.
- Without `Execution mode: AUTO`, delegate only changes the user approved; in Auto mode the request is approval (within your role) to finish end-to-end, stopping only for destructive/irreversible steps or missing access.
- Subagent provider error (cap, rate limit, unavailable; never a task bug): `~/.config/opencode/orchestration/bin/agentgraph model fallback <model>`, retry on the same-tier model it names, note the swap.
- Swarms (many parallel agents of one kind) go to `council` as `Seats requested: N` (seats `haiku`, `luna`, `flash` unless the user names others). Multi-lane status: `done/running lanes · remaining work · spend vs cap`.
