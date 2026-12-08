"""The panel's own agent files, as shipped.

    uv run --quiet --with pytest python -m pytest -q tests/test_agents.py
"""
from __future__ import annotations

from pathlib import Path

AGENTS = Path(__file__).resolve().parent.parent / "agents"


def front_matter(name: str) -> dict[str, str]:
    head = (AGENTS / f"{name}.md").read_text(encoding="utf-8").split("\n---\n")[0]
    assert head.startswith("---\n"), f"{name}.md has no front matter"
    pairs = [line.split(":", 1) for line in head.splitlines()[1:] if line and not line[0].isspace() and ":" in line]
    return {k.strip(): v.strip() for k, v in pairs}


def test_the_verifier_runs_on_opus_at_high_effort() -> None:
    meta = front_matter("verifier")
    assert meta["model"] == "opus"
    assert meta["effort"] == "high"
    assert meta["disallowedTools"] == "Edit, Write, NotebookEdit, Agent, WebFetch, WebSearch"


def body(name: str) -> str:
    return (AGENTS / f"{name}.md").read_text(encoding="utf-8").split("\n---\n", 1)[1]


def denied(name: str) -> list[str]:
    return [t.strip() for t in front_matter(name).get("disallowedTools", "").split(",") if t.strip()]


LEAVES = ["councillor-haiku", "councillor-haiku-2", "councillor-haiku-3", "explorer", "researcher", "oracle", "oracle-lite", "designer", "implementer", "verifier", "reviewer"]


def test_the_council_is_a_vp_that_can_start_its_seats_and_edit_nothing() -> None:
    assert "Agent" not in denied("council")
    assert denied("council") == ["Edit", "Write", "NotebookEdit"]


def test_the_council_runs_its_own_debate_and_returns_one_council_response() -> None:
    text = body("council")
    for seat in ("councillor-haiku", "councillor-haiku-2", "councillor-haiku-3"):
        assert f"agentgraph-panel:{seat}" in text
    assert "Round 1, alone" in text
    assert "Round 2, critique" in text
    assert "Round 3 only if it is worth it" in text
    assert "Seat A" in text
    for field in ("## Council Response", "**Answer:**", "**Why:**", "**Where seats disagreed and how it was resolved:**", "**Confidence:**"):
        assert field in text
    assert "VP" in text and "Chief of Staff" in text
    # Its caller asks once and never starts a councillor.
    assert "Do not start the councillors yourself" in front_matter("council")["description"]


def test_the_council_runs_any_number_of_seat_sessions_and_returns_candidates_in_design_mode() -> None:
    text = body("council")
    description = front_matter("council")["description"]
    # Every council request goes to the council head, with the seat count it asks for.
    assert "Seats requested: N" in description
    assert "never stand in for a council with other agents" in description
    # A seat is a session: seat agents are reused round-robin, in batches, never shrinking N.
    assert "A seat is a session, not an agent." in text
    assert "round-robin" in text and "batches of up to 8" in text
    assert "AA, AB" in text
    assert "Never refuse or quietly shrink the number asked for" in text
    # Design mode keeps several candidates for the caller to build and benchmark.
    assert "**Design mode.**" in text and "**Candidates:**" in text
    assert "how to benchmark it" in text


def test_the_council_is_the_orchestrator_of_its_own_chat_and_reads_its_team_from_the_graph() -> None:
    text = body("council")
    # Like any manager of a team, the council runs its seats as the Chief of Staff runs the whole graph.
    assert "You are the orchestrator of your own chat" in text
    assert "never ask whoever started you to drive" in text
    assert "return one settled, verified result" in text
    # Its seats come from the team the panel puts under its brief, or from graph show.
    assert "`# Agent graph: your team`" in text
    assert "call `graph` with action show" in text


def test_every_leaf_agent_denies_the_agent_tool_and_says_it_is_a_leaf() -> None:
    for name in LEAVES:
        assert "Agent" in denied(name), f"{name} can start agents"
        assert "You are a leaf" in body(name), f"{name} does not say it is a leaf"
        assert "Chief of Staff" in body(name)
        assert "report to the orchestrator" not in body(name)


def test_councillors_read_the_others_only_in_a_critique_round() -> None:
    for name in ("councillor-haiku", "councillor-haiku-2", "councillor-haiku-3"):
        text = body(name)
        assert "In the first round you do not see the other councillors' answers" in text
        assert "A critique round." in text
        assert "overrides the instruction above not to look" in text


SEATS = ("councillor-haiku", "councillor-haiku-2", "councillor-haiku-3")


def test_the_default_council_seats_are_three_haiku_seats_with_three_lenses() -> None:
    assert {p.stem for p in AGENTS.glob("councillor-*.md")} == set(SEATS)
    for seat, lens in zip(SEATS, ("strongest version", "risk", "practical route")):
        assert front_matter(seat)["model"] == "haiku"
        assert front_matter(seat)["name"] == seat
        assert f"Your angle is" in body(seat) and lens in body(seat).split("Your angle is", 1)[1].split(".", 1)[0]
    for gone in ("councillor-fable", "councillor-opus", "councillor-sonnet"):
        assert f"agentgraph-panel:{gone}" not in body("council")
        assert gone not in front_matter("council")["description"]
    assert "Haiku" in body("council")


def test_the_council_runs_an_equal_number_of_sessions_from_each_model() -> None:
    text = body("council")
    assert "Equal seats per model" in text
    assert "the same number of seat sessions from each distinct model" in text
    assert "round N up to the next multiple of M" in text
    assert "23 becomes 24: 8 per model" in text
    assert "N never shrinks" in text and "say the adjusted count" in text
    assert "balance the sessions per distinct model rather than cycling agent names" in text


def test_the_council_and_its_seats_argue_adversarially_instead_of_agreeing_politely() -> None:
    text = body("council")
    assert "Round 2, critique: a fight to the death" in text
    assert 'Forbid polite filler ("great point"' in text and "diplomatic hedging" in text and "averaging" in text
    assert "Every seat MUST attack the strongest rival position or positions by seat letter" in text
    assert "load-bearing assumptions" in text and "Seat B's claim about X fails because" in text
    assert "a concrete counterexample, a math or complexity flaw, or a failure mode designed to kill it" in text
    assert "concedes a point only when an actual refutation kills it, naming the exact proof or evidence" in text
    assert "A seat never caves to a majority" in text
    assert "Do not skip round 2 on a non-trivial question" in text
    assert "must have survived direct attempts to kill it" in text
    assert "every candidate is attacked directly by the other seats, with the aim of killing it" in text
    for seat in SEATS:
        seat_text = body(seat)
        assert "adversarial argument, not a polite review: ruthless intellectual combat" in seat_text
        assert 'Polite filler is forbidden: no "great point", no diplomatic hedging' in seat_text and "no averaging, no caving to the majority" in seat_text
        assert "Challenge at least one specific peer by letter" in seat_text
        assert "load-bearing assumptions" in seat_text and "failure mode designed to kill it" in seat_text
        assert "Concede a point only when an actual refutation kills it, and name the exact proof or evidence" in seat_text
        assert "Never cave to the majority without concrete counter-evidence or a stronger proof" in seat_text


def test_the_project_interview_skill_ships_and_the_chief_of_staff_is_told_to_run_it() -> None:
    root = AGENTS.parent
    skill = (root / "skills" / "project-interview" / "SKILL.md").read_text(encoding="utf-8")
    head = skill.split("\n---\n")[0]
    assert head.startswith("---\n") and "name: project-interview" in head and "description:" in head
    for part in ("Step 1", "Step 2", "Step 3", "Step 4", "Project Breakdown", "enough"):
        assert part in skill
    routing = (root / "hooks" / "register.tsx").read_text(encoding="utf-8")
    assert "agentgraph-panel:project-interview" in routing
    assert "Pre-task interview" in routing
    assert "project-interview" in (root / "README.md").read_text(encoding="utf-8")


# council.md as it was before it was tightened: 10562 bytes. The tightened one keeps every rule above in at least 30% less.
COUNCIL_BYTES_BEFORE = 10562


def test_the_council_brief_is_at_least_30_percent_leaner_and_keeps_its_rules() -> None:
    size = len((AGENTS / "council.md").read_bytes())
    assert size <= COUNCIL_BYTES_BEFORE * 0.70, f"council.md is {size} bytes, not 30% under {COUNCIL_BYTES_BEFORE}"
    text = body("council")
    for rule in (
        "Seats requested: N",
        "round N up to the next multiple of M",
        "Never refuse or quietly shrink the number asked for",
        "If zero seat sessions are still running",
        "A seat never caves to a majority",
        "Do not skip round 2 on a non-trivial question",
        "**Candidates:**",
        "**Confidence:**",
    ):
        assert rule in text or rule in front_matter("council")["description"], rule


def test_the_meter_is_a_bare_readout_in_the_panel_hook() -> None:
    hook = (AGENTS.parent / "hooks" / "register.tsx").read_text(encoding="utf-8")
    assert "export function meterLine" in hook
    assert "Meter: ${bits.join(' · ')}" in hook
