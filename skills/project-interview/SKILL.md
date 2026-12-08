---
name: project-interview
description: "Load BEFORE starting any new task, feature, refactor or project, to gauge how much of it is being made up on a whim and to interview the user thoroughly until the full breakdown is settled. Asks far more than a normal assistant: scope, cut line, experience, data, constraints, verification. Skip only for a tiny explicit edit, Auto mode, or when the user says not to ask."
---

# Project interview

Before building, find out how much of the idea is real. Interview the user in rounds until every load-bearing decision is settled, then freeze the breakdown. Ask more than you normally would: a missed decision costs more than one extra question.

## Step 1: Gauge the whim (0 to 3), before asking or coding

| Level | What it looks like | What you do |
|---|---|---|
| **0** Explicit micro-edit or command | A tiny mechanical edit, a one-line bug with the exact location, a git push, or the user says "don't ask" / "just do it", or Auto mode is on | Skip the interview and act. |
| **1** Mostly specified | A clear goal in a known codebase; only the edges are open | **One thorough round**: 4 to 6 targeted questions on edge cases, non-goals, interfaces and UX, failure handling, verification. |
| **2** Half-baked | A direction with major gaps: a feature or refactor with open design | **2 to 3 deep rounds** walking the whole design tree. |
| **3** Pure whim | A brand-new project, a napkin pitch, a spontaneous idea | **A full deep-dive, 3 to 5+ rounds.** Push much deeper than usual and pull out every detail the user has not thought through. |

Say the level you chose in one line, with the reason, so the user can correct it ("treating this as level 3: new project, nothing specified").

## Step 2: Look up facts first; never ask what you can check

Inspect the repo, files, configs and docs yourself. If you are the orchestrator and the recon is non-trivial, dispatch `explorer` and keep going with the questions that do not depend on it. A worker does not start agents: it does the lookup itself or lists it under `Discovered`. Ask the user only about **decisions, intent, taste, constraints and trade-offs**.

## Step 3: Interview the design tree in rounds

Cover every branch that fits the whim level:

1. **Core intent and trigger.** Who uses it, in which exact moment or workflow, why now, and what success looks like in a live demo.
2. **Scope and a brutal cut line.** The v1 must-haves, the explicit non-goals, and a v2 parking lot.
3. **Experience and feel.** Layout, density, visual vibe, interaction model, keyboard use, narrow panes, error and empty states, and what the user hates or wants to avoid.
4. **Data, state and integrations.** Inputs and outputs, persistence, what existing code, APIs, models or files to reuse versus build new, and backwards compatibility.
5. **Constraints and failure modes.** Cost, latency and compute limits, privacy and public-repo rules, security, undo and rollback, the worst edge cases.
6. **Verification bar.** The exact test, benchmark or manual check that proves it is done.

How to run a round:

- Ask **4 to 6 numbered questions** per round (or use the `question` tool where selectable options fit). Do not settle for two surface questions.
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
