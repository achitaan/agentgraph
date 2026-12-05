"""Every relative link in the root and docs/ Markdown files points at a real file, and a `#anchor` at a real heading."""
import re
import unittest
from pathlib import Path
from urllib.parse import unquote

REPO = Path(__file__).resolve().parent.parent
LINK = re.compile(r"(?<!\!)\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
FENCE = re.compile(r"^\s*(```|~~~)")
EXTERNAL = ("http://", "https://", "mailto:")


def documents() -> list[Path]:
    return sorted([*REPO.glob("*.md"), *(REPO / "docs").glob("*.md")])


def prose(path: Path):
    """(line number, line) outside fenced code blocks."""
    fenced = False
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if FENCE.match(line):
            fenced = not fenced
        elif not fenced:
            yield number, line


def slug(heading: str) -> str:
    """GitHub's anchor for a heading: lower case, links and code marks dropped, punctuation removed, spaces to hyphens."""
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", heading.strip().rstrip("#").strip()).replace("`", "").replace("*", "").lower()
    return re.sub(r"[^\w\- ]", "", text).replace(" ", "-")


def anchors(path: Path) -> set[str]:
    seen: dict[str, int] = {}
    found = set()
    for _, line in prose(path):
        match = re.match(r"^ {0,3}#{1,6}\s+(.*)$", line)
        if match:
            base = slug(match.group(1))
            found.add(base if base not in seen else f"{base}-{seen[base]}")
            seen[base] = seen.get(base, 0) + 1
    return found


class DocLinks(unittest.TestCase):
    def test_the_slug_follows_github(self):
        self.assertEqual(slug("Commands and the page"), "commands-and-the-page")
        self.assertEqual(slug("`agentgraph mcp`: a (b) & c"), "agentgraph-mcp-a-b--c")

    def test_every_relative_link_and_anchor_resolves(self):
        problems = []
        checked = 0
        for doc in documents():
            for number, line in prose(doc):
                for target in LINK.findall(line):
                    if target.startswith(EXTERNAL):
                        continue
                    path_part, _, anchor = target.partition("#")
                    where = f"{doc.relative_to(REPO)}:{number}: {target}"
                    resolved = doc if not path_part else (doc.parent / unquote(path_part)).resolve()
                    checked += 1
                    if not resolved.is_relative_to(REPO) or not resolved.exists():
                        problems.append(f"{where} does not exist in the repository")
                    elif anchor and resolved.suffix == ".md" and resolved.is_file() and unquote(anchor).lower() not in anchors(resolved):
                        problems.append(f"{where} has no such heading")
        self.assertGreater(checked, 10)
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
