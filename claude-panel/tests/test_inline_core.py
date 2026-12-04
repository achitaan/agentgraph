"""The canvas is a Client module, which the desktop app loads on its own: it may import types and nothing else.

    uv run --quiet --with pytest python -m pytest -q tests/test_inline_core.py
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CANVAS = ROOT / "hooks" / "canvas.tsx"
CORE = ROOT / "hooks" / "graph.ts"
IMPORT = re.compile(r"^\s*(import|export\s+(\*|\{[^}]*\})\s+from)\b", re.M)


def statements(path: Path) -> list[str]:
    return [m.group(0) + path.read_text(encoding="utf-8")[m.end() :].split("\n", 1)[0] for m in IMPORT.finditer(path.read_text(encoding="utf-8"))]


def test_canvas_imports_only_types() -> None:
    found = statements(CANVAS)
    assert found, "canvas.tsx should import its types from claude-code"
    for line in found:
        assert re.match(r"^\s*import\s+type\s", line), f"canvas.tsx may import only types: {line!r}"
    text = CANVAS.read_text(encoding="utf-8")
    assert not re.search(r"\brequire\s*\(|\bimport\s*\(", text), "canvas.tsx loads no module at run time"


def test_core_imports_nothing() -> None:
    assert statements(CORE) == [], "graph.ts is the pure core: no import, so it can be copied anywhere"


def test_canvas_copy_of_the_core_is_current() -> None:
    ran = subprocess.run([sys.executable, str(ROOT / "bin" / "inline-core.py"), "--check"], capture_output=True, text=True)
    assert ran.returncode == 0, ran.stderr
