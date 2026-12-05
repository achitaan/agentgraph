"""Auto / Ask execution mode: one small file the toolkit writes and a server plugin reads.

`ask` (the default) leaves OpenCode as it is: the agents may ask questions and wait for a go-ahead. `auto` tells the
agents, through one short line at the end of the system prompt, that the user opted out of clarifying questions and
plan confirmations, so they finish end to end. The file is `agentgraph-mode.json` beside `oh-my-opencode-slim.json` in
OpenCode's config folder: `{"version": 1, "mode": "auto", "updated": "2026-12-05T09:30:00Z"}`. The plugin
(`mode-plugin/`) reads it on every turn (cached by modification time), so a change applies on the next turn with no
restart.

    python3 -m agentgraph.mode show [--file F] [--json]
    python3 -m agentgraph.mode set auto|ask [--file F] [--json]

A missing or damaged file means `ask`. A write is staged beside the file and renamed; a value other than `ask` or
`auto` is refused (`ModeError`) and nothing is written. Nothing else is read or written.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import secrets
import stat
import sys

from . import osfs, sources

MODES = ("ask", "auto")
DEFAULT = "ask"
FILE_NAME = "agentgraph-mode.json"
FILE = sources.CONFIG_DIR / FILE_NAME
READ_LIMIT = 4096


class ModeError(ValueError):
    """A refused request; the message says why and nothing was changed."""


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _file(path) -> Path:
    return Path(path) if path is not None else FILE


def read_mode(path=None) -> dict:
    """`{"mode": "ask"|"auto", "updated": str|None}`. A missing, unreadable or damaged file is `ask`. Never raises."""
    result = {"mode": DEFAULT, "updated": None}
    try:
        target = _file(path)
        fd = osfs.open(target, os.O_RDONLY | osfs.O_NOFOLLOW | osfs.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                return result
            data = json.loads(handle.read(READ_LIMIT).decode("utf-8"))
        if isinstance(data, dict) and data.get("mode") in MODES:
            result["mode"] = data["mode"]
            if isinstance(data.get("updated"), str):
                result["updated"] = data["updated"][:40]
    except Exception:
        pass
    return result


def set_mode(mode, path=None) -> dict:
    """Keep `mode` ("ask" or "auto"). `{"ok", "mode", "updated", "previous", "message"}`; `ModeError` for anything
    else. Staged beside the file and renamed."""
    if not isinstance(mode, str) or mode not in MODES:
        raise ModeError('the mode must be "ask" or "auto"')
    target = _file(path)
    previous = read_mode(target)["mode"]
    updated = _now()
    body = (json.dumps({"version": 1, "mode": mode, "updated": updated}, indent=2) + "\n").encode("utf-8")
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        staged = target.with_name(f".{target.name}.{secrets.token_hex(6)}.tmp")
        fd = osfs.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | osfs.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(body)
                stream.flush()
                osfs.fsync(stream.fileno())
            osfs.replace(staged, target)
        except BaseException:
            try:
                osfs.unlink(staged)
            except OSError:
                pass
            raise
    except OSError as exc:
        raise ModeError(f"could not write the mode file: {exc.strerror or exc}") from exc
    note = ("Auto: the agents finish end to end without asking questions or waiting for confirmation."
            if mode == "auto" else "Ask: the agents may ask questions and wait for confirmation.")
    return {"ok": True, "mode": mode, "updated": updated, "previous": previous,
            "message": note + " Applies from the next turn."}


def annotate(document: dict, path=None) -> dict:
    """Add `mode` (`{"mode", "updated"}`) to a snapshot document. Never raises."""
    document["mode"] = read_mode(path)
    return document


def _parser():
    parser = argparse.ArgumentParser(prog="agentgraph mode", description="Auto / Ask execution mode.",
                                     allow_abbrev=False)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--file", type=Path, help="the mode file (default: beside the preset file)")
    common.add_argument("--json", action="store_true")
    ops = parser.add_subparsers(dest="op", required=True)
    ops.add_parser("show", parents=[common], allow_abbrev=False)
    ops.add_parser("set", parents=[common], allow_abbrev=False).add_argument("mode")
    return parser


def main(argv=None) -> int:
    osfs.utf8_stdout()
    args = _parser().parse_args(argv)
    try:
        result = set_mode(args.mode, args.file) if args.op == "set" else {"ok": True, **read_mode(args.file)}
    except ModeError as exc:
        if args.json:
            print(json.dumps({"error": str(exc)}))
        else:
            print(f"mode: {exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(result))
    elif args.op == "set":
        print(result["message"])
    else:
        print(f"Mode: {result['mode']}" + (f" (set {result['updated']})" if result["updated"] else ""))
    return 0


if __name__ == "__main__":
    from agentgraph.mode import main as package_main
    raise SystemExit(package_main())
