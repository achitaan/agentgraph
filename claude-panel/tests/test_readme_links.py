"""The relative links in README.md (read from the README's own folder) point at files and folders that exist, inside this repository.

    uv run --quiet --with pytest python -m pytest -q tests/test_readme_links.py
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
README = ROOT / "README.md"
# [text](target), not an image's `!`-less distinction: both are checked. Anything with a scheme or only a #fragment is not a file.
LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")


def local_links(text: str) -> list[str]:
    out = []
    for target in LINK.findall(re.sub(r"```.*?```", "", text, flags=re.S)):
        if re.match(r"[A-Za-z][A-Za-z0-9+.-]*:", target) or target.startswith(("#", "//")):
            continue
        out.append(target.split("#", 1)[0])
    return [t for t in out if t]


def test_every_relative_link_in_the_readme_resolves_inside_the_plugin():
    text = README.read_text(encoding="utf-8")
    broken = []
    for target in local_links(text):
        path = (README.parent / target).resolve()
        if not path.exists() or not path.is_relative_to(ROOT.parent):
            broken.append(target)
    assert broken == []


def test_the_link_finder_skips_web_links_anchors_and_code():
    text = "[a](https://x.example/y) [b](#top) [c](docs/a.md#s) [d](mailto:a@b.c)\n```\n[e](gone.md)\n```\n"
    assert local_links(text) == ["docs/a.md"]


def test_the_readme_names_how_python_is_found_and_how_to_check_the_plugin():
    text = README.read_text(encoding="utf-8")
    for need in ("AGENTGRAPH_PYTHON", "py -3", "/opt/homebrew/bin/python3", "bin/inline-core.py", "--check", "claude plugin test .", "pytest"):
        assert need in text, need
