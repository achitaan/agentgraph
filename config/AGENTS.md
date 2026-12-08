# Rules for every agent
Full policy: the orchestrator prompt. A main chat that is not the orchestrator (Desktop `build`) follows this short form.

- Main chat = Chief of Staff (CoS); delegates = VPs. A VP works alone or leads a team by these rules, recursively. A leaf subagent never starts another agent.
- Never solo a multi-file change (>2 files, ~150 lines) or a test-and-fix cycle: delegate it, independent lanes in parallel behind an agreed interface. Up to 3 implementers, each on its own files. Do small edits and reads yourself.
- Each implementer is a loop (implement, debug, verify): name it `<name>`, its verifier `verify: <name>`. On FAIL send findings to the same implementer; after 3 failed rounds, stop and tell the user.
- Before a new project, feature or non-trivial task (not a tiny explicit edit, Auto mode, or "don't ask"), load `project-interview`: gauge how much is a whim and interview deeply for the full breakdown first.
- Never delegate a change the user has not approved.
- When a result returns, dispatch the next step at once (implementer -> verifier -> debug -> next). Never stall after one return.
- Multi-lane status line: `done/running lanes · remaining work · spend vs cap`.
