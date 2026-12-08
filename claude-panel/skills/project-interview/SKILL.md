---
name: project-interview
description: "Interview the person before building: gauge how much of a project or task is still on a whim, then ask far more questions than usual, round by round across the whole design tree, until the idea is pinned down into a frozen Project Breakdown. Run it before any new project or non-trivial task. Skip it for tiny mechanical edits, when Auto mode is on, or when the person says to just do it or not to ask."
---

# Project interview

Run this before the task breakdown, so the plan is built on what the person wants and not on what you
guessed. The aim is to find out how much of the project is a whim and pin down every decision they have
not looked at yet. Ask more, and more deeply, than you would by default: a wrong guess costs a team's
whole run, a question costs one reply.

## Step 1: Gauge the whim (0 to 3)

Read the request, then score how finished it is before you ask anything.

- **0, skip.** An explicit tiny edit or command, Auto mode on, or the person said "just do it" or "don't
  ask". Do not interview. Act, and state any assumption in one line.
- **1, mostly specified.** One thorough round: 4 to 6 targeted questions on edge cases, non-goals, the
  UX or API contract, and how it will be verified.
- **2, half-baked.** Two to three deep rounds across the full design tree below.
- **3, pure whim.** A napkin pitch or a vibe. A full deep-dive: three to five rounds or more, asking far
  more broadly and deeply than usual, until no decision is left unexamined.

Say the score and why in one line, so the person can correct it ("Reads as a 3: no users, no data, no
cut line yet").

## Step 2: Look up facts first

Never ask what you can check. Before round one, read what is on disk with Read, Grep and Glob, or hand
a wide search to `@explorer`: the repo layout, existing code and conventions, the stack, docs, prior
decisions, the tests. Ask only about intent, taste, priorities and anything the code cannot say. Open
with what you found ("The repo is a Next.js app with Supabase auth, so I will assume that stays").

## Step 3: Design-tree rounds

Work the design tree from its roots outward. Each round is 4 to 6 numbered questions, no more, so they
can be answered in one message. Give every question a **bold recommended default** with a clause on why,
so the person can answer "defaults" or change just one. Put the questions that unlock the most other
decisions first, and let each answer decide what the next round asks.

Cover these branches, in about this order:

1. **Core intent and the demo.** What is it for, who uses it, and what would the person show to say
   "it works"? What does the first minute of use look like?
2. **The v1 and v2 cut line.** The smallest version worth having, what waits for later, and what is
   deliberately never built (non-goals).
3. **UX and feel.** How it should behave and look, and what they have disliked elsewhere:
   anti-preferences are worth as much as preferences.
4. **Data, state and integrations.** What is stored and where, what it talks to, what it reuses from the
   repo, what it must stay compatible with.
5. **Constraints, failure modes and privacy.** Stack, time, cost and size limits; what happens when it
   fails or input is bad; what data is sensitive or must not leave the machine.
6. **The verification bar.** What check proves it is done, what must not break, and what a reviewer
   would reject.

Watch for whim signals: "idk", "maybe", "whatever", "something like", "you pick". When one comes, do not
move on and do not just choose silently. Offer two or three concrete, different options with the
trade-off of each and a recommendation, and let them react ("A: single page, fast to build but
cramped. B: tabs, more work, scales. I would pick A for v1"). Reacting to a concrete option is easier
than inventing one.

Between rounds, restate in a line or two what is now fixed, so errors surface early. Stop a round
early when the answers are clear; add rounds when they open new branches.

**Escape hatch.** If the person says "enough", "build it", or "just do it" at any point, stop at once.
Fill every remaining gap with your recommended default, list those defaults as assumptions in the
breakdown, and go on to Step 4.

## Step 4: The frozen Project Breakdown

End with a one-screen summary the person can read in a minute, and treat it as frozen: later changes
are changes to the plan, said out loud, not drift.

```
## Project Breakdown
**Objective:** one sentence on what exists when this is done, and for whom.
**Must-haves:** the v1 list, each item testable.
**Out of scope:** what is not being built now or ever.
**Decisions:** each choice made, with the reason in a few words (mark defaults you assumed).
**Constraints:** stack, limits, compatibility, privacy.
**Done when:** the checks that prove it, runnable where possible.
```

Show it and ask once for a go-ahead or corrections, unless the person already said to build. Then feed
it straight into the task breakdown: the Objective and Done-when become the goal and evaluation of
each delegated brief, Must-haves and Out of scope become the scope lines, and Decisions are passed to
every agent so nobody reopens them.
