"""A read-only view of two folders, for the web page and the Desktop app: the toolkit's own files and the session's
project. It lists a folder and reads one text file; it never writes, never follows a symlink and never shows a secret.

    python3 -m agentgraph.filesview list --root toolkit|project [--path P] [--dir PROJECT] [--json]
    python3 -m agentgraph.filesview read --root toolkit|project --path P [--dir PROJECT] [--json]

**Roots.** `toolkit` is this checkout, but only an allowlist of its top-level entries (`structure`, `skills`, `config`,
`docs`, `claude` and the main documents); inside `config/` the plugin's preset file is never shown. `project` is the
session's folder (`--dir`), without noise and secret folders and files (`.git`, `node_modules`, caches, `.env*`,
`opencode.json*`, the preset file, keys and certificates, databases, anything named like a secret or credentials).
A path is relative, with `/` between names: `..`, a leading `/`, a backslash, a drive, a null byte or a name that is
hidden is refused, and so is a path through a symlink (or a junction) at any step. A hidden name is as good as absent.

**List.** At most 200 entries, folders first, then by name: `{"ok", "root", "path", "label", "entries": [{"name",
"path", "kind": "dir"|"file", "size" (files)}], "truncated"}`. Symlinks are left out.

**Read.** At most 128 KiB of a regular UTF-8 text file (`truncated` says there was more); a folder, a symlink, a hidden
name, a binary file (a NUL byte in the first 8 KiB, or not UTF-8) is refused:
`{"ok", "root", "path", "size", "truncated", "text"}`.

A refusal is `FilesError` with `status` 400 (a bad request), 403 (not shown) or 404 (not there).
"""
from __future__ import annotations

import argparse
from fnmatch import fnmatchcase
import json
import os
from pathlib import Path
import re
import stat
import sys

from . import osfs, paths

LIST_LIMIT = 200
READ_LIMIT = 128 * 1024
BINARY_PROBE = 8 * 1024
LABELS = {"toolkit": "Toolkit", "project": "Project"}

TOOLKIT_TOP = ("structure", "skills", "config", "docs", "claude", "AGENTS.md", "README.md", "SKILLS.md",
               "GRAPH_FORMAT.md", "COMMANDS.md", "WEB_API.md", "LESSONS.md", "PROGRESS.md", "task-profiles.md")
_NOISE_NAMES = frozenset({".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache",
                          ".ruff_cache", "dist", "build", ".ds_store"})
_SECRET_GLOBS = (".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.sqlite*", "*.db", "*credentials*",
                 "*secret*", "id_rsa*", "id_ed25519*", ".npmrc", ".netrc", ".pypirc", "*.keystore", "*.p8")
_CONFIG_NAMES = ("opencode.json*", "oh-my-opencode-slim.json*")
_TOOLKIT_GLOBS = _SECRET_GLOBS + ("*token*",) + _CONFIG_NAMES
_PROJECT_GLOBS = _SECRET_GLOBS + _CONFIG_NAMES
_DRIVE = re.compile(r"^[A-Za-z]:")


class FilesError(Exception):
    """A refused request: `status` is 400, 403 or 404 and the message says why."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _hidden(name: str, root_kind: str) -> bool:
    lower = name.lower()
    if lower in _NOISE_NAMES:
        return True
    globs = _TOOLKIT_GLOBS if root_kind == "toolkit" else _PROJECT_GLOBS
    return any(fnmatchcase(lower, pattern) for pattern in globs)


def _clean(rel_path) -> list[str]:
    """The names of a relative path, or FilesError. Hidden names are checked by the caller (they depend on the root)."""
    if rel_path is None:
        return []
    if not isinstance(rel_path, str):
        raise FilesError("the path must be text")
    if len(rel_path) > 1024:
        raise FilesError("the path is too long")
    if "\x00" in rel_path or any(ord(char) < 32 for char in rel_path) or "\\" in rel_path:
        raise FilesError("the path has a character that is not allowed")
    if rel_path.startswith("/") or rel_path.startswith("~"):
        raise FilesError("the path must be relative to the folder shown")
    parts = [part for part in rel_path.split("/") if part not in ("", ".")]
    for part in parts:
        if part == ".." or _DRIVE.match(part) or part.strip() != part or len(part) > 255:
            raise FilesError("the path has a name that is not allowed")
    return parts


def _root(root_kind, toolkit_root, project_root) -> Path:
    if root_kind not in LABELS:
        raise FilesError('the root must be "toolkit" or "project"')
    base = toolkit_root if root_kind == "toolkit" else project_root
    base = Path(base) if base is not None else (paths.REPO if root_kind == "toolkit" else Path.cwd())
    try:
        real = Path(os.path.realpath(base))
        if not real.is_dir():
            raise OSError
    except OSError:
        raise FilesError(f"the {root_kind} folder is not there", 404) from None
    return real


def _walk(root: Path, root_kind: str, parts: list[str]) -> Path:
    """The path under `root` for `parts`, checked name by name: allowed, not hidden, not a symlink, there."""
    if parts and root_kind == "toolkit" and parts[0] not in TOOLKIT_TOP:
        raise FilesError("that is not part of the toolkit's shown files", 403)
    current = root
    for part in parts:
        if _hidden(part, root_kind):
            raise FilesError("that name is not shown", 403)
        current = current / part
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            raise FilesError("there is no such file or folder", 404) from None
        except (NotADirectoryError, OSError):
            raise FilesError("there is no such file or folder", 404) from None
        if stat.S_ISLNK(info.st_mode) or osfs.is_link(info):
            raise FilesError("a symlink is not followed", 403)
    return current


def _normal(parts: list[str]) -> str:
    return "/".join(parts)


def list_dir(root_kind, rel_path="", *, toolkit_root=None, project_root=None) -> dict:
    root = _root(root_kind, toolkit_root, project_root)
    parts = _clean(rel_path)
    folder = _walk(root, root_kind, parts)
    try:
        if not stat.S_ISDIR(os.lstat(folder).st_mode):
            raise FilesError("that is a file, not a folder")
        listing = sorted(os.listdir(folder))
    except FilesError:
        raise
    except OSError:
        raise FilesError("the folder cannot be read", 403) from None
    entries = []
    for name in listing:
        if _hidden(name, root_kind) or (not parts and root_kind == "toolkit" and name not in TOOLKIT_TOP):
            continue
        try:
            info = os.lstat(folder / name)
        except OSError:
            continue
        if stat.S_ISLNK(info.st_mode) or osfs.is_link(info):
            continue
        if stat.S_ISDIR(info.st_mode):
            entries.append({"name": name, "path": _normal([*parts, name]), "kind": "dir"})
        elif stat.S_ISREG(info.st_mode):
            entries.append({"name": name, "path": _normal([*parts, name]), "kind": "file", "size": info.st_size})
    entries.sort(key=lambda item: (item["kind"] != "dir", item["name"].lower(), item["name"]))
    return {"ok": True, "root": root_kind, "path": _normal(parts), "label": LABELS[root_kind],
            "entries": entries[:LIST_LIMIT], "truncated": len(entries) > LIST_LIMIT}


def _plain_folder(path: Path) -> bool:
    """Whether `path` itself (not followed) is a folder that is no symlink, junction or other reparse point."""
    try:
        info = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISDIR(info.st_mode) and not (stat.S_ISLNK(info.st_mode) or osfs.is_link(info))


def read_file(root_kind, rel_path, *, toolkit_root=None, project_root=None) -> dict:
    root = _root(root_kind, toolkit_root, project_root)
    parts = _clean(rel_path)
    if not parts:
        raise FilesError("name a file")
    target = _walk(root, root_kind, parts)
    try:
        fd = osfs.open(target, os.O_RDONLY | osfs.O_NOFOLLOW | osfs.O_NONBLOCK)
    except OSError:
        if _plain_folder(target):  # Windows will not open a folder at all; POSIX opens it and fstat says so below
            raise FilesError("that is a folder or a special file, not a text file") from None
        raise FilesError("the file cannot be read", 403) from None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise FilesError("that is a folder or a special file, not a text file")
    except BaseException:
        os.close(fd)
        raise
    with os.fdopen(fd, "rb") as handle:
        data = handle.read(READ_LIMIT + 1)
    truncated = len(data) > READ_LIMIT
    data = data[:READ_LIMIT]
    if b"\x00" in data[:BINARY_PROBE]:
        raise FilesError("that is a binary file; only text is shown")
    text = None
    for cut in range(0, 4 if truncated else 1):  # a cut may fall inside a multi-byte character
        try:
            text = (data[:len(data) - cut] if cut else data).decode("utf-8")
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        raise FilesError("that is not UTF-8 text; only text is shown")
    return {"ok": True, "root": root_kind, "path": _normal(parts), "size": info.st_size, "truncated": truncated,
            "text": text}


def run(op, root_kind, rel_path="", *, toolkit_root=None, project_root=None) -> dict:
    """`list` or `read` as a request names them; FilesError for anything else."""
    if op == "list":
        return list_dir(root_kind, rel_path, toolkit_root=toolkit_root, project_root=project_root)
    if op == "read":
        return read_file(root_kind, rel_path, toolkit_root=toolkit_root, project_root=project_root)
    raise FilesError('the op must be "list" or "read"')


def _parser():
    parser = argparse.ArgumentParser(prog="agentgraph files", description="A read-only view of the toolkit's files "
                                     "and the project's.", allow_abbrev=False)
    ops = parser.add_subparsers(dest="op", required=True)
    for op in ("list", "read"):
        sub = ops.add_parser(op, allow_abbrev=False)
        sub.add_argument("--root", required=True, choices=sorted(LABELS))
        sub.add_argument("--path", default="")
        sub.add_argument("--dir", type=Path, help="the project folder (default: here)")
        sub.add_argument("--toolkit", type=Path, help="the toolkit folder (default: this checkout)")
        sub.add_argument("--json", action="store_true")
    return parser


def main(argv=None) -> int:
    osfs.utf8_stdout()
    args = _parser().parse_args(argv)
    try:
        result = run(args.op, args.root, args.path, toolkit_root=args.toolkit, project_root=args.dir)
    except FilesError as exc:
        if args.json:
            print(json.dumps({"error": str(exc), "status": exc.status}))
        else:
            print(f"files: {exc}", file=sys.stderr)
        return 1
    if args.json:
        print(json.dumps(result))
    elif args.op == "list":
        for item in result["entries"]:
            print(("d " if item["kind"] == "dir" else "f ") + item["path"]
                  + (f"  {item['size']}" if item["kind"] == "file" else ""))
        if result["truncated"]:
            print(f"(only the first {LIST_LIMIT} are shown)")
    else:
        sys.stdout.write(result["text"])
        if result["truncated"]:
            print(f"\n(only the first {READ_LIMIT} of {result['size']} bytes are shown)")
    return 0


if __name__ == "__main__":
    from agentgraph.filesview import main as package_main
    raise SystemExit(package_main())
