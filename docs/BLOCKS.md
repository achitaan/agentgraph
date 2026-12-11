# Blocks: a loop body built from control blocks

A saved loop (`agentgraph loop`, [LOOPS.md](LOOPS.md)) accepts two drawn shapes, `A -> A` and `A -> J1 ... Jk -> A`. Blocks
(`agentgraph blocks`, `agentgraph/blocks.py`) let the body of a loop be built from blocks instead of one prompt, and the whole body
repeats until the loop's check passes or a limit stops it. A controller program walks the blocks; each agent message is built by
code from the block's own fields, the goal and the last failure's evidence.

## The blocks

| Block | What it does | Outcome |
| --- | --- | --- |
| `agent` | One turn of an agent with a task. `verdict: true` makes it a judge (last line `VERDICT: PASS` / `VERDICT: FAIL`). `session: reuse` (default) keeps one session for the block across attempts. | pass when the turn returned (and, for a judge, said PASS) |
| `check` | A command in the work folder. | pass on exit 0 |
| `branch` | `if {"last": "fail"}` (the block before it, which needs `keep_going: true` to fail without ending the sequence) or `if {"block": ID, "is": "pass"}`; then `then` or `else`. | that of the blocks it ran |
| `parallel` | 2 to 8 lanes at once, joined by `all` or `any`. Lanes share the work folder. | the join |
| `for_each` | The body once per item, with `{item}` (or the `as` name) in tasks and goals. In order, or `parallel: true` (8 at a time). | the join (`all` / `any`) |
| `escalate` | A ladder of rungs `{after, body}`: the body for attempt N is the last rung whose `after` is below N. "Hand the work to a stronger agent after two failures" is a rung at `after: 2`. | that of the rung's body |
| `call` | Another flow used as a function. A flow with saved blocks runs as a whole (its own repeat and check) inside this run; a flow with only a saved loop runs that loop. Cycles are refused; calls nest 8 deep. | pass when it passed |

A sequence ends at its first failing block unless that block has `keep_going: true`. An attempt passes when the body passed and,
with `repeat.until: "check"`, the check then exits 0. The next attempt's agents get the failure's evidence (the check output or a
judge's findings) marked as data.

```json
{
  "version": 1, "flow": "ship-parser", "goal": "Ship the parser",
  "check": {"command": "pytest -q"},
  "repeat": {"attempts": 5, "until": "check"},
  "limits": {"cost": 5, "turn_seconds": 900},
  "body": [
    {"kind": "escalate", "ladder": [
      {"after": 0, "body": [{"kind": "agent", "agent": "worker", "task": "Work toward the goal: {goal}"}]},
      {"after": 2, "body": [{"kind": "agent", "agent": "impl-hard", "task": "Take over: {goal}"}]}]},
    {"kind": "parallel", "join": "all", "lanes": [
      [{"kind": "agent", "agent": "reviewer", "task": "Review the diff.", "verdict": true, "session": "fresh"}],
      [{"kind": "check", "command": "mypy ."}]]},
    {"kind": "check", "id": "lint", "command": "ruff check .", "keep_going": true},
    {"kind": "branch", "if": {"block": "lint", "is": "fail"},
     "then": [{"kind": "call", "flow": "fix-lint", "goal": "lint errors in {goal}"}]}
  ]
}
```

A branch may name a block that comes before it in its own sequence or in a sequence around it, including blocks nested inside
those (a lane, a for-each body, an arm). After a `parallel` or a `for_each`, a named block inside it counts as `pass` when it passed
every time it ran and `fail` when it failed in any lane or item. A sibling lane, the other arm of the same branch and later blocks
cannot be named. Note that a failing block with `keep_going` still makes its lane fail when it is the lane's last block.

## Hosts

The engine is host-neutral: it reaches agents only through the executor interface `agentgraph.looprun` already uses
(`attempt(...)`, `env(workdir)`, `spec()`), so the blocks run on any host that supplies an executor. Today that is OpenCode
(`OpenCodeExecutor`) and Claude Code (`ClaudeCodeExecutor`), chosen with `--host` (see `agentgraph/hosts.py`); a Codex or Pi executor
plugs in through the same interface without changes here.

## Commands and the page

    agentgraph blocks init FLOW [--check CMD] [--attempts N]   starter blocks drawn from the flow's path
    agentgraph blocks set FLOW --file F | show FLOW [--json] | unset FLOW
    agentgraph blocks start FLOW [--goal T] [--workdir D] [--wait]
    agentgraph blocks status RUN [--json] | list | cancel RUN

The flow's details on the page have a **Blocks** section (`GET`/`POST /api/blocks`, `GET /api/blocks/run`,
`agentgraph/blocksapi.py`): the body as a tree you edit in place, the same body as JSON, Save / Remove / Start from the drawing,
Run, and the flow's block runs step by step.

- **The tree.** A container's blocks sit under it, one level in per depth with a guide line, each arm labelled: `then` and `else`,
  `lane 1`, `lane 2`, ..., `each`, `rung 1`, `rung 2`, ... (with the attempt the rung starts at). A container folds to one line
  that counts what is inside.
- **On each block:** move up, move down (among its siblings in the same arm; never into or out of a container), duplicate
  (directly below, every id in the copy made new as `ID-2`, `ID-3`, ..., and a branch in the copy that named a block in the copy
  naming that block's copy) and remove, as 24 CSS px buttons (shown a step smaller where a narrow details sheet zooms out). With
  the focus on a block, Alt+Up and Alt+Down move it. Ctrl/Cmd+Z undoes one action; JSON typed after a tree action is a step of its
  own, undone before that action. A successful Save, Remove or Start from the drawing, or Discard edits, clears these steps.
- **Adding:** every arm ends with a slot named after it (**+ Add to then**, **+ Add to lane 2**, **+ Add to rung 1**, ...), which
  opens the palette for that arm; the body ends with **+ Add block**; a `parallel` has **+ Add lane** and an `escalate` **+ Add
  rung** (an empty rung two attempts after the last). A slot is as tall as a block while its arm is empty and a slim line once the
  arm has a block. Removing the last block of an arm leaves the arm, empty, with its slot.
- **Before Save** the page checks what editing the tree can break, as `agentgraph/blocks.py` does: an id used twice, a branch
  naming a block it cannot see (none has that id, a sibling lane, the other arm, another rung, a later block or one inside it),
  an empty lane, for-each body or rung, a branch with both arms empty, a for-each reusing an outer for-each's name, and a new
  for-each, check or call still missing its items, command or flow. Each shows on its block; Save waits, and a count of the
  problems goes to the first one. The server still checks everything on Save and its refusal is shown.
- **The JSON** follows every edit, and the tree follows the JSON as you type. While the JSON is not valid, the tree keeps the last
  valid version (and says so) and cannot be edited. Fields such as a task, a command or a for-each's items are edited there.
  Save sends what the box shows; anything typed while a Save is on its way stays an edit on top of the saved version.
  Save, Remove and Replace name the version the box's text is based on, so a change made elsewhere since is refused, not
  overwritten; an edit you had open is kept, and Save again replaces the other version with yours. A draft brought back by
  undo keeps the version it was based on, so its Save is refused the same way.

Saved blocks live in `<structure>/.blocks/<flow>.json`; a run in `<project>/.opencode/blocks/<run id>/` (`definition.json` pins
the compiled tree with every called flow inlined, `run.json`, `events.jsonl`, `turns/`, `checks/`). Not yet: resuming an
interrupted run (start it again), editing a block's fields outside the JSON, and moving a block into or out of a container (move it
in the JSON).
