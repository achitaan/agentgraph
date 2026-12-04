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
