#!/usr/bin/env python3
"""Copies hooks/graph.ts, the pure core, into hooks/canvas.tsx between its markers,
and gives the canvas its key.

The desktop app loads a Client module (canvas.tsx) on its own, so the canvas may
import nothing but types. graph.ts stays the one place the core is written, with
no Claude Code import, so it can be carried to another harness as it is; this
script puts the same text into the canvas.

The app keeps a canvas running, its code with it, for as long as a Client under
the same key stays in the pane, a reload of the plugin included. So the key is
made from the canvas's own text (hooks/canvas-key.ts): new code, a new key, and
the app starts the new code. The canvas's VERSION line is the plugin's version.

    python3 bin/inline-core.py          # rewrite the copy, the version and the key
    python3 bin/inline-core.py --check  # exit 1 if any of them is out of date
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

HOOKS = Path(__file__).resolve().parent.parent / "hooks"
CORE = HOOKS / "graph.ts"
CANVAS = HOOKS / "canvas.tsx"
BEGIN = "// ---- core: a copy of graph.ts made by bin/inline-core.py; edit graph.ts, then run it ----\n"
END = "// ---- end of core ----\n"
KEY = HOOKS / "canvas-key.ts"
MANIFEST = HOOKS.parent / ".claude-plugin" / "plugin.json"
VERSION = re.compile(r"^const VERSION = '[^']*'", re.M)


def block(core: str) -> str:
    return BEGIN + core.rstrip("\n") + "\n" + END


def split(canvas: str) -> tuple[str, str, str]:
    start = canvas.find(BEGIN)
    stop = canvas.find(END)
    if start < 0 or stop < start:
        raise SystemExit(f"{CANVAS}: the core markers are missing")
    return canvas[:start], canvas[start : stop + len(END)], canvas[stop + len(END) :]


def key_file(canvas: str, version: str) -> str:
    digest = hashlib.sha256(canvas.encode("utf-8")).hexdigest()[:12]
    return (
        "// Made by bin/inline-core.py from canvas.tsx; do not edit. The app keeps a canvas running while its key\n"
        "// stays the same, a reload of the plugin included, so the key changes with the canvas's code.\n"
        f"export const CANVAS = 'canvas-{digest}'\n"
        "// The plugin's version, from plugin.json: the panel's header shows it, so a reload can be seen.\n"
        f"export const VERSION = '{version}'\n"
    )


def main(argv: list[str]) -> int:
    core = CORE.read_text(encoding="utf-8")
    canvas = CANVAS.read_text(encoding="utf-8")
    version = json.loads(MANIFEST.read_text(encoding="utf-8"))["version"]
    if not VERSION.search(canvas):
        raise SystemExit(f"{CANVAS}: the VERSION line is missing")
    head, _, tail = split(VERSION.sub(f"const VERSION = '{version}'", canvas, count=1))
    want = head + block(core) + tail
    key = KEY.read_text(encoding="utf-8") if KEY.exists() else ""
    if "--check" in argv:
        if canvas != want:
            print(f"{CANVAS.name}: its copy of {CORE.name} or its version is out of date; run bin/inline-core.py", file=sys.stderr)
            return 1
        if key != key_file(want, version):
            print(f"{KEY.name}: the canvas's key is out of date; run bin/inline-core.py", file=sys.stderr)
            return 1
        return 0
    if canvas != want:
        CANVAS.write_text(want, encoding="utf-8")
        print(f"{CANVAS.name}: core and version {version} written")
    if key != key_file(want, version):
        KEY.write_text(key_file(want, version), encoding="utf-8")
        print(f"{KEY.name}: key written")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
