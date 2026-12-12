---
name: project-interview
description: "Plan a new task with the user before implementing it in Ask mode. Resolve open decisions about scope, experience, constraints and verification. A steer updates an active plan; it does not start a second interview. Auto and explicit no-questions requests proceed directly."
---

# Project interview

In Ask, plan each new task together. A new task has its own outcome and acceptance check. A steer corrects, narrows or extends the current outcome, even if delivered as a new message. Continue that plan without re-interviewing. Confirm only changes to agreed objectives or permissions. Answer information requests directly. Auto or explicit "don't ask": plan internally and proceed; safety and approval boundaries still apply.

## Step 1: Scale the plan to the uncertainty

| Level | What it looks like | What you do |
|---|---|---|
| **0** Explicit edit | Exact location and change | One sentence: change, check, approval. |
| **1** Mostly specified | A clear goal with a few open edges | Propose defaults and ask about consequential choices. |
| **2** Open design | Several plausible outcomes | Compare alternatives before agreeing on scope. |
| **3** New project | Unclear user, workflow or cut line | Explore purpose, constraints and risks until there is a testable plan. |

Do not turn these levels into a questionnaire or ask for information already supplied.

## Step 2: Look up facts first; never ask what you can check

Inspect relevant files and docs yourself. Before approval keep discovery read-only and local; no dispatch. Ask the user only about **decisions, intent, taste, constraints and trade-offs**.

## Step 3: Interview the design tree in rounds

Cover relevant branches, not a fixed number of rounds:

1. **Core intent and trigger.** Who uses it, in which exact moment or workflow, why now, and what success looks like in a live demo.
2. **Scope and a brutal cut line.** The v1 must-haves, the explicit non-goals, and a v2 parking lot.
3. **Experience and feel.** Layout, density, visual vibe, interaction model, keyboard use, narrow panes, error and empty states, and what the user hates or wants to avoid.
4. **Data, state and integrations.** Inputs and outputs, persistence, what existing code, APIs, models or files to reuse versus build new, and backwards compatibility.
5. **Constraints and failure modes.** Cost, latency and compute limits, privacy and public-repo rules, security, undo and rollback, the worst edge cases.
6. **Verification bar.** The exact test, benchmark or manual check that proves it is done.

How to run a round:

- Ask the fewest questions that settle the next decision. If the plan is clear, go straight to approval.
- Give each question a **bold recommended default**, worded so "yes" accepts it. The user can answer "defaults except Q2 and Q5" or diverge freely.
- Watch for whim signals: "idk", "maybe", "whatever feels right", "something like X". When you see one, put **concrete options with trade-offs** on the unexamined branch instead of guessing silently.
- After each round, recompute the frontier: the decisions whose prerequisites are now settled. A question that depends on an open one waits for a later round. Keep going until every load-bearing branch is settled and nothing is silently assumed.
- **Escape hatch.** If the user says "just build it" or "use your defaults for the rest", lock every remaining branch to your stated defaults and go to Step 4.

## Step 4: Freeze the project breakdown

Summarise the settled spec on one clean screen:

- **Objective**: what is being built and why.
- **Must-haves**: v1 scope.
- **Out of scope**: non-goals and the v2 parking lot.
- **Key UX / architecture decisions**: what was chosen, and what was reused.
- **Constraints and failure modes**: limits, privacy, rollback, worst cases.
- **Done when**: the verification bar, as a check someone can run.

This breakdown becomes the frozen `objectives` of the task graph and the base of each worker brief. Do not write code or declare the graph until the user confirms it, except where the escape hatch applies. After that, changing how an objective is met is fine; changing what it is needs the user.
