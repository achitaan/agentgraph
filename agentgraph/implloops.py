"""The implementer loops of a session tree: an implementer, its `verify: <same name>` sibling, and where the loop stands.

How the main chat runs implementers (the orchestrator's rule): it dispatches an implementer (`impl-*`) whose
description is the session title `<name>`; when it returns, it dispatches a `verifier` titled `verify: <name>`; on a
FAIL it sends the findings to the SAME implementer session (a debug round) and the next pass to the SAME verifier
session; at most three rounds; the result is taken only after a PASS. This module reads that from the sessions the
snapshot already has plus two small facts about each verifier session (`chatfeed.loop_reads`: how many passes were
sent to it, and the verdict word at the end of its last reply). The reply's text is never kept: only `PASS`, `FAIL` or
nothing leaves `verdict_of`.

`build()` gives the snapshot's `implementer_loops` (WEB_API.md): [{id, name, label, planet, implementer, verifier,
stage, round, verdict, state, updated}], where an implementer session with no verifier yet is a loop of its own.
"""
from __future__ import annotations

import re

IMPLEMENTER_PREFIX = "impl-"
VERIFIER_AGENT = "verifier"
MAX_ROUNDS = 3          # FAIL rounds before a loop is stuck
STALL_SECONDS = 600     # a loop between steps this long (neither session working) is stuck
SHOWN_SECONDS = 1800    # a loop with nothing working is listed this long after its last activity
LABEL_CAP = 20          # characters of a session's title in a label
NAME_CAP = 160
LABEL_PREFIX = "impl · "
STAGES = ("implement", "debug", "verify")

_SUFFIX = re.compile(r"\s*\(@[A-Za-z0-9_.-]+ subagent\)\s*$")
_VERIFY = re.compile(r"(?i)^\s*verify\s*:\s*(.+)$")
_EXPLICIT = re.compile(r"(?i)\bverdict[*_`]*\s*[:=]\s*[*_`]*\s*(PASS|FAIL)\b")
_BARE = re.compile(r"(?i)^[\s*_`>#.!-]*(PASS|FAIL)[\s*_`.!]*$")


def is_implementer(agent) -> bool:
    return isinstance(agent, str) and agent.startswith(IMPLEMENTER_PREFIX)


def clean_title(title) -> str:
    """A session title without the host's ` (@agent subagent)` tail, on one line. Not cut: titles are compared whole
    (`display_name` cuts what is shown)."""
    return _SUFFIX.sub("", " ".join(str(title or "").split()))


def display_name(title) -> str:
    return clean_title(title)[:NAME_CAP]


def short(title, cap: int = LABEL_CAP) -> str:
    """`title` cut to `cap` characters with an ellipsis."""
    text = clean_title(title)
    return text if len(text) <= cap else text[:max(1, cap - 1)].rstrip() + "…"


def label_of(title) -> str:
    """How an implementer is named in every view: `impl · Limiter core` (the task cut to LABEL_CAP characters with `…`; the
    stage, the round and the spend are in the details only)."""
    name = short(title)
    return LABEL_PREFIX + name if name else "impl"


def verified_name(title) -> str | None:
    """`X` for a title `verify: X`, else None."""
    match = _VERIFY.match(clean_title(title))
    return match.group(1).strip() if match and match.group(1).strip() else None


def verdict_of(text) -> str | None:
    """`PASS` or `FAIL` from the end of a verifier's reply, and nothing guessed: the last `VERDICT: PASS|FAIL` (any case),
    or a reply whose LAST LINE is just PASS or FAIL (markdown marks and a full stop allowed). Anything else (a reply that
    only mentions the words, "3 FAIL, 0 PASS") is None."""
    if not isinstance(text, str) or not text.strip():
        return None
    found = _EXPLICIT.findall(text)
    if found:
        return found[-1].upper()
    last = next((line for line in reversed(text.splitlines()) if line.strip()), "")
    match = _BARE.match(last)
    return match.group(1).upper() if match else None


def planet_name(agent: str, session_id: str) -> str:
    """The key of an implementer's own planet: the agent and the session, so two sessions of one agent are two planets."""
    return f"{agent}#{session_id}"


def _ref(session) -> dict:
    return {"id": session.id, "agent": session.agent, "title": display_name(session.title), "busy": bool(session.busy),
            "model": session.model, "effort": session.effort, "cost": session.cost, "updated": session.updated}


def _stage(implementer, verifier, passes: int, verdict, now: float, updated: float) -> tuple[str, str, int]:
    """(stage, state, round) of one loop. round: verifier passes so far, one more while a session works. A debug round that
    has finished (the implementer was last to act after a FAIL) waits for the next check: verify, waiting, not stalled."""
    if verifier is not None and verifier.busy:
        return "verify", "working", passes + 1
    if implementer.busy:
        return ("implement" if passes == 0 else "debug"), "working", passes + 1
    if passes >= 1 and verdict == "PASS":
        return "done", "done", max(1, passes)
    if passes >= MAX_ROUNDS and verdict == "FAIL":
        return "stuck", "stuck", passes
    if verifier is not None and passes >= 1 and verdict == "FAIL" and (implementer.updated or 0) > (verifier.updated or 0):
        return "verify", "waiting", passes + 1
    stalled = now - updated > STALL_SECONDS
    if verifier is None or passes == 0:
        stage, number = "verify", max(1, passes)
    elif verdict == "FAIL":
        stage, number = "debug", passes + 1
    else:
        stage, number = "verify", max(1, passes)
    return (stage, "stuck", number) if stalled else (stage, "waiting", number)


def build(sessions, now: float, reads: dict | None = None, links: dict | None = None) -> list[dict]:
    """The loops of `sessions` (the session tree), newest first. `reads` maps a verifier session id to
    {"passes": int, "verdict": "PASS"|"FAIL"|None} (`chatfeed.loop_reads`); a verifier without one has no passes.

    `links` maps a verifier session id to its implementer's session id as the task graph records it (a pair's gate and worker
    nodes, `snapshot_json._pair_sessions`): such a verifier belongs to that implementer whatever the titles say. Any other verifier
    pairs by title: with the implementer of its name and parent that it can only mean, i.e. the one session of that name started
    before it that no earlier verifier took (a later check of the same implementer goes to the newest one before it). Two or more
    such sessions of one name (parallel lanes with the same title) leave the verifier unpaired: nothing is guessed."""
    reads = reads or {}
    links = links if isinstance(links, dict) else {}
    implementers = sorted((s for s in sessions if is_implementer(s.agent) and s.id), key=lambda s: s.created)
    by_id = {s.id: s for s in implementers}
    verifiers = [s for s in sessions if s.agent == VERIFIER_AGENT and s.id and verified_name(s.title)]
    owned: dict[str, object] = {}  # implementer id -> its verifier (the newest, if there are several)
    pinned: set[str] = set()  # implementers whose verifier the graph names
    for verifier in sorted(verifiers, key=lambda s: s.created):
        linked = by_id.get(links.get(verifier.id))
        if linked is not None and linked.parent_id == verifier.parent_id:
            owned[linked.id] = verifier
            pinned.add(linked.id)
    taken = {v.id for v in owned.values()}
    for verifier in sorted(verifiers, key=lambda s: s.created):
        if verifier.id in taken:
            continue
        name = verified_name(verifier.title)
        mates = [s for s in implementers if s.parent_id == verifier.parent_id and clean_title(s.title) == name and s.id not in pinned]
        if not mates:
            continue
        before = [s for s in mates if s.created <= verifier.created]
        free = [s for s in before if s.id not in owned]
        if len(free) == 1:
            owned[free[0].id] = verifier
        elif not free and before:
            owned[before[-1].id] = verifier
        elif not before and len(mates) == 1:
            owned[mates[0].id] = verifier
    found = []
    for implementer in implementers:
        verifier = owned.get(implementer.id)
        read = reads.get(verifier.id) if verifier is not None else None
        passes = max(0, int(read.get("passes") or 0)) if isinstance(read, dict) else 0
        if verifier is not None and verifier.busy and passes:
            passes -= 1  # the pass under way is counted by the reader as sent; only finished ones count
        verdict = read.get("verdict") if isinstance(read, dict) and read.get("verdict") in ("PASS", "FAIL") else None
        if verifier is not None and verifier.busy:
            verdict = None  # the last reply is the pass before the one under way
        updated = max(implementer.updated or 0, verifier.updated or 0 if verifier is not None else 0)
        working = implementer.busy or (verifier is not None and verifier.busy)
        if not working and now - updated > SHOWN_SECONDS:
            continue
        stage, state, number = _stage(implementer, verifier, passes, verdict, now, updated)
        found.append({
            "id": implementer.id, "name": display_name(implementer.title) or implementer.id,
            "label": label_of(implementer.title), "planet": planet_name(implementer.agent, implementer.id),
            "implementer": _ref(implementer), "verifier": _ref(verifier) if verifier is not None else None,
            "stage": stage, "round": number, "verdict": verdict, "state": state, "updated": updated,
        })
    found.sort(key=lambda item: (-item["updated"], item["id"]))
    return found
