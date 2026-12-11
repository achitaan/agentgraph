"""Install or update the toolkit in an OpenCode config folder without losing the user's own changes.

`install.sh` is the front door; it calls this file. Standard library only, no relative imports, so it also
runs with an older python3 than the rest of the package.

What it keeps: a manifest (`<config folder>/.toolkit-install.json`) records the hash of every file the last
install wrote, and the toolkit's last `oh-my-opencode-slim.json` (the merge base). On the next run:

- a file the user never changed is replaced by the toolkit's new version (the old one is backed up);
- a file the user changed is kept, and when the toolkit's version moved on, it is written beside it as
  `<name>.toolkit-new` (listed at the end);
- a file the user created is never touched or deleted;
- `oh-my-opencode-slim.json` is merged three ways (base, toolkit, user): the toolkit's new agents and keys
  arrive, what the user changed or removed stays;
- a file that differs and has no manifest entry (a first run over an older install) counts as changed.

Backups go to `<config folder>/backups/<time>-pre-toolkit.*`; `list-backups` and `restore` read them. Each backup
also keeps the manifest as it was before that run, so a restore puts the install's record of those files back too.

On a first install (no manifest yet) the personal folder is made the way `python3 -m agentgraph.paths init` does.

`--with-plugins` (opt-in) also sets up the six OpenCode plugins the way config/PLUGINS.md does by hand: the Desktop
panel in `opencode.json` and the terminal sidebar in `cli.json` (an entry added to `plugins`, nothing else in the file
changed), and the four server plugins copied to `plugins/agentgraph-<name>/` (with the rules above; a settings file
there is replaced only while you have never changed it, else kept), plus `"compaction": {"background": false}` for the
rollover plugin. A config file with comments, or one this cannot edit safely, is left alone: the run says what to add
by hand and exits with MANUAL_EXIT.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path, PureWindowsPath

try:
    from . import osfs, portable
except ImportError:  # install.sh runs this file as a script
    import osfs
    import portable
try:
    from . import paths as personal_paths
except ImportError:
    try:
        import paths as personal_paths
    except ImportError:  # a partial copy of the toolkit: the personal folder is then left to `paths init`
        personal_paths = None

MANIFEST = ".toolkit-install.json"
NEW_SUFFIX = ".toolkit-new"
PRESET_FILE = "oh-my-opencode-slim.json"
RESTORABLE = ("-pre-toolkit.", "-pre-restore.")
SKIP_NAMES = {".DS_Store", "__pycache__"}
# The commands the toolkit installs: the same list as toolkit_commands in commands/.toolkit.sh (a test compares them).
# install.sh passes it as --commands; installcli.py (install.cmd) uses it directly.
TOOLKIT_COMMANDS = ("agent-skills", "flow", "flows", "graph-check", "learn", "note", "quiz", "spend")
_MISSING = object()
MANUAL_EXIT = 3  # a run that left a config file for you to edit by hand
# The six plugins, by their folder in the checkout. The first two are entries in a config file; the other four are
# copied to <config folder>/plugins/agentgraph-<name>/, where OpenCode loads server plugins from.
PLUGINS = ("desktop-plugin", "tui-plugin", "harvest-plugin", "mode-plugin", "output-caps-plugin", "rollover-plugin")
ENTRY_PLUGINS = {"desktop-plugin": "opencode.json", "tui-plugin": "cli.json"}
FOLDER_PLUGINS = {"harvest-plugin": "agentgraph-harvest", "mode-plugin": "agentgraph-mode",
                  "output-caps-plugin": "agentgraph-output-caps", "rollover-plugin": "agentgraph-rollover"}
SERVER_CONFIG = "opencode.json"
PERSONAL_NAME = "agentgraph-personal"


class InstallError(Exception):
    pass


def _front_door() -> str:
    """What the user types to run the installer: install.cmd on Windows, `sh install.sh` elsewhere."""
    return "install.cmd" if os.name == "nt" else "sh install.sh"


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def is_link(path: Path) -> bool:
    """Whether `path` is a link: a symlink, or on Windows also a directory junction or any other reparse point
    (osfs.is_link), which `Path.is_symlink` does not see. A path that is not there is no link."""
    try:
        return osfs.is_link(os.lstat(path))
    except (OSError, ValueError):
        return False


def no_links(path: Path, root: Path | None = None) -> None:
    """Refuse a path with a symlink (on Windows also a junction) in it (the same rule as commands/.toolkit.sh).
    With `root` (the config folder, already resolved) the check stops there: the folder itself and what is above
    it may be links."""
    for part in (path, *path.parents):
        if str(part) in ("", ".", "/") or str(part) == part.anchor or part == root:
            break
        if is_link(part):
            raise InstallError(f"refusing symlink: {part}")


def atomic_write(path: Path, data: bytes) -> None:
    """Write beside the file, then swap it in: a failure leaves the old file whole. Keeps an existing file's mode."""
    fd, name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        osfs.chmod(name, stat.S_IMODE(path.stat().st_mode) if path.is_file() else 0o644)  # no mode bits on Windows
        osfs.replace(name, path)
    except BaseException:
        Path(name).unlink(missing_ok=True)
        raise


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def atomic_copy(src: Path, dst: Path, data: bytes | None = None, keep_mode: bool = False) -> None:
    """`shutil.copy2` that swaps the finished copy in, so a failure leaves the old file whole. With `data` the
    copy holds those bytes instead of the file's (the same mode and times). With `keep_mode` a file already at
    `dst` keeps its mode (a new one gets the source's)."""
    fd, name = tempfile.mkstemp(prefix=f".{dst.name}.", dir=dst.parent)
    os.close(fd)
    try:
        shutil.copy2(src, name)
        if data is not None:
            with open(name, "wb") as handle:
                handle.write(data)
        if keep_mode and dst.is_file():
            osfs.chmod(name, stat.S_IMODE(dst.stat().st_mode))  # no mode bits on Windows
        osfs.replace(name, dst)
    except BaseException:
        Path(name).unlink(missing_ok=True)
        raise


def merge3(base, theirs, mine):
    """Three-way merge of parsed JSON: `theirs` is the toolkit's new value, `mine` the user's, `base` what the
    toolkit wrote last time (`_MISSING` when unknown). The user's changes and deletions win; a value the user
    never changed follows the toolkit; keys only the toolkit has (and had not before) are added."""
    if mine == theirs:
        return mine
    if isinstance(mine, dict) and isinstance(theirs, dict):
        old = base if isinstance(base, dict) else {}
        out = {}
        for key, value in mine.items():
            out[key] = merge3(old.get(key, _MISSING), theirs[key], value) if key in theirs else value
        for key, value in theirs.items():
            if key not in mine and key not in old:
                out[key] = value
        return out
    if base is not _MISSING and mine == base:
        return theirs
    return mine


def toolkit_files(source: Path, commands: list[str]) -> list[tuple[str, Path]]:
    """(path relative to the config folder, toolkit file) for everything but the preset file."""
    found = []
    for name in commands:
        path = source / "commands" / f"{name}.md"
        if not path.is_file():
            raise InstallError(f"missing toolkit command: {name}")
        found.append((f"commands/{name}.md", path))
    skills = source / "skills"
    for skill in sorted(skills.iterdir(), key=lambda path: path.name) if skills.is_dir() else []:
        if skill.is_dir() and skill.name != "licenses":
            found += _tree(skill, f"skills/{skill.name}")
    found += _tree(source / "config" / "oh-my-opencode-slim", "oh-my-opencode-slim")
    found.append(("AGENTS.md", source / "config" / "AGENTS.md"))
    return found


def _walk(folder: Path, *, links: bool) -> list[Path]:
    """Every regular file below `folder`, sorted, without following a link: a symlink, or on Windows a directory
    junction or other reparse point (osfs.is_link on each entry's own lstat), is never descended into, which
    `Path.rglob` does for a junction. With `links` each link found (file or folder) is listed too, for the caller to
    refuse; otherwise it is left out. A folder that cannot be read gives nothing."""
    found, pending = [], [folder]
    while pending:
        try:
            with os.scandir(pending.pop()) as listing:
                entries = list(listing)
        except OSError:
            continue
        for entry in entries:
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            if osfs.is_link(info):
                if links:
                    found.append(Path(entry.path))
            elif stat.S_ISDIR(info.st_mode):
                pending.append(Path(entry.path))
            elif stat.S_ISREG(info.st_mode):
                found.append(Path(entry.path))
    return sorted(found, key=lambda path: path.parts)  # by name, case and all, on every system (a WindowsPath
    # compares without case, so `sorted(found)` put deep/ before SKILL.md there and after it on POSIX)


def _tree(folder: Path, rel: str) -> list[tuple[str, Path]]:
    """(path relative to the config folder, file) of each plain file below `folder`; links are left out."""
    found = []
    for path in _walk(folder, links=False) if folder.is_dir() else []:
        parts = path.relative_to(folder).parts
        if not SKIP_NAMES.intersection(parts):
            found.append((f"{rel}/{'/'.join(parts)}", path))
    return sorted(found, key=lambda item: item[0].split("/"))


# ---------------------------------------------------------------- the plugins: Python, entries, config files

# The same search as claude/bin/mcp-launch.mjs (a test compares them): AGENTGRAPH_PYTHON when set (3.11+ or nothing),
# else the first of these that runs as Python 3.11 or newer.
_PROBE = "import sys; sys.exit(1) if sys.version_info < (3, 11) else print(sys.executable)"


def python_candidates(platform: str | None = None) -> list[tuple[str, ...]]:
    platform = sys.platform if platform is None else platform
    if platform == "win32":
        return [("py", "-3"), ("python",), ("python3",)]
    return [("python3",), ("/opt/homebrew/bin/python3",), ("/usr/local/bin/python3",), ("python3.13",),
            ("python3.12",), ("python3.11",), ("python",)]


def probe_python(cmd: tuple[str, ...]) -> str | None:
    """The absolute path of the interpreter `cmd` starts, when it is Python 3.11 or newer; else None."""
    try:
        proc = subprocess.run([*cmd, "-c", _PROBE], capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    found = proc.stdout.strip()
    return found if proc.returncode == 0 and found and os.path.isabs(found) else None


def find_python(env=None, platform: str | None = None, probe=probe_python) -> str | None:
    env = os.environ if env is None else env
    given = env.get("AGENTGRAPH_PYTHON")
    if given:
        return probe((given,))
    for cmd in python_candidates(platform):
        found = probe(cmd)
        if found:
            return found
    return None


def plugin_entry(name: str, source: str, python: str | None, windows: bool | None = None) -> dict:
    """The `plugins` entry for the Desktop panel (opencode.json) or the terminal sidebar (cli.json): the plugin
    folder's absolute path (on Windows a full Windows path for the Desktop, a file:/// address for the terminal),
    the absolute Python 3.11+ it runs the toolkit with, and the checkout (`home`)."""
    windows = os.name == "nt" if windows is None else windows
    if windows:
        package = PureWindowsPath(source) / name
        package = package.as_uri() if name == "tui-plugin" else str(package)
    else:
        package = posixpath.join(source, name)
    options = {"python": python} if python else {}
    options["home"] = source
    return {"package": package, "options": options}


class _Duplicate(ValueError):
    pass


def _no_duplicates(pairs):
    seen = {}
    for key, value in pairs:
        if key in seen:
            raise _Duplicate(key)
        seen[key] = value
    return seen


def lenient_json(text: str):
    """Parse JSON that may hold // and /* */ comments and trailing commas (OpenCode accepts both); for reading only.
    Raises ValueError when it is still not JSON."""
    text = text.lstrip("\ufeff")
    out, i, n = [], 0, len(text)
    while i < n:  # drop the comments, never inside a string
        c = text[i]
        if c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i:j + 1])
            i = j + 1
        elif text.startswith("//", i):
            j = text.find("\n", i)
            i = n if j < 0 else j
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            i = n if j < 0 else j + 2
        else:
            out.append(c)
            i += 1
    text, out, i, n = "".join(out), [], 0, None
    n = len(text)
    while i < n:  # drop a comma before } or ], never inside a string
        c = text[i]
        if c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i:j + 1])
            i = j + 1
            continue
        if c == ",":
            j = i + 1
            while j < n and text[j] in " \t\r\n":
                j += 1
            if j < n and text[j] in "}]":
                i += 1
                continue
        out.append(c)
        i += 1
    return json.loads("".join(out))


# How each plugin names itself: the desktop and terminal plugins by their package.json "name" (the desktop app takes
# the plugin id from it, see desktop-plugin/README.md), the four server plugins by the `id:` in their index.js.
IDENTITY = {"desktop-plugin": "agentgraph-desktop", "tui-plugin": "agentgraph-tui", **FOLDER_PLUGINS}
CHECKOUT = Path(__file__).resolve().parent.parent
_DRIVE = re.compile(r"^[A-Za-z]:")
_MARKER_LIMIT = 1 << 20  # only this much of a package.json or index.js is read
# A server plugin's id, as the plugins write it: a line that is only `id: "agentgraph-<name>"` (and a comma).
_ID_LINE = re.compile(r"""^[ \t]*id[ \t]*:[ \t]*(["'])(agentgraph-[A-Za-z0-9_.-]+)\1[ \t]*,?[ \t]*\r?$""", re.M)


def _address(entry) -> str | None:
    """The address of a plugin entry: a string, {"package": ...} or [address, options]."""
    if isinstance(entry, dict):
        entry = entry.get("package")
    elif isinstance(entry, list) and entry:
        entry = entry[0]
    return entry if isinstance(entry, str) and entry.strip() else None


def _local_path(address: str) -> str | None:
    """The file system path an address names (a file URL is decoded, its query and fragment dropped), or None when
    the address is a package specifier."""
    if address.startswith("file:"):
        parts = urllib.parse.urlsplit(address)
        path = urllib.parse.unquote(parts.path)
        if parts.netloc and parts.netloc.lower() != "localhost":
            path = "//" + parts.netloc + path
        if re.match(r"^/[A-Za-z]:([/\\]|$)", path):
            path = path[1:]
        return path
    if address.startswith(("/", "\\", "~", "./", "../", ".\\", "..\\")) or address in (".", "..") \
            or _DRIVE.match(address):
        return address
    return None


def _package_name(spec: str) -> str:
    """A package specifier without its version or tag: `@scope/name@1` -> `@scope/name`, `name@latest` -> `name`."""
    if spec.startswith("@"):
        scope, slash, rest = spec.partition("/")
        return f"{scope}/{rest.split('@', 1)[0]}" if slash else spec
    return spec.split("@", 1)[0]


def _read_marker(path: Path) -> str | None:
    """The text of a package.json or index.js, None when there is none. Raises OSError when it cannot be read."""
    if not path.is_file():
        return None
    with open(path, "rb") as handle:
        return handle.read(_MARKER_LIMIT).decode("utf-8", errors="replace")


def _marker(path: Path, seen: dict | None):
    """What a package.json says its name is, or the ids an index.js declares (a frozenset); _MISSING when the file is
    not there. Worked out once per file within a run when `seen` (that run's dictionary) is given. Raises OSError
    when the file cannot be read."""
    key = str(path)
    if seen is not None and key in seen:
        fact = seen[key]
    else:
        try:
            text = _read_marker(path)
            if text is None:
                fact = _MISSING
            elif path.name == "index.js":
                text = text[1:] if text.startswith("\ufeff") else text  # a byte order mark is not part of line 1
                fact = frozenset(match.group(2) for match in _ID_LINE.finditer(text))
            else:
                try:
                    data = json.loads(text)
                except ValueError:
                    data = None
                fact = data.get("name") if isinstance(data, dict) else None
        except OSError as exc:
            fact = exc
        if seen is not None:
            seen[key] = fact
    if isinstance(fact, OSError):
        raise fact
    return fact


def _says_it_is(folder: Path, plugin: str, seen: dict | None = None) -> bool | None:
    """Whether `folder` identifies itself as `plugin` (True), as something else (False), or not at all (None)."""
    wanted = IDENTITY[plugin]
    name = _marker(folder / "package.json", seen)
    ids = _marker(folder / "index.js", seen) if plugin in FOLDER_PLUGINS else _MISSING
    if name is _MISSING and ids is _MISSING:
        return None
    return name == wanted or (ids is not _MISSING and wanted in ids)


def entry_owner(entry, plugin: str, base, source=None, seen: dict | None = None) -> str:
    """Whose plugin a config file entry is, for `plugin` (a folder name in PLUGINS): "ours", "missing" or "other".

    - A path (absolute, `~`, `./`, `../`, a drive letter, or a `file:` URL, percent-encoded or with a query) is ours
      when its real location is this checkout's plugin folder or a file inside it, compared as the file system does
      (letter case on a case-insensitive system, `..`, a trailing separator and links all count as the same place;
      a path under the plugin folder's `node_modules` does not count). Relative paths are taken from `base`, the
      config folder. Elsewhere it is ours only when the nearest folder at or above it that names itself (by the
      `name` in its package.json or, for a server plugin, a line of its index.js that is only `id: "<id>"`; the
      first 1 MiB of each is read; the walk stops at a `node_modules` folder) names itself as this plugin: a second
      checkout of the toolkit, a fork, an npm-installed copy. A path that is not there, or cannot be read, is
      "missing".
    - A package specifier is ours only when its package name, without a version or tag, is the plugin's own name.
    - Anything else is "other": someone else's plugin.
    `source` is the checkout (by default the one this file is in); `seen` a dictionary for one run, so that each
    package.json and index.js is read once."""
    address = _address(entry)
    if address is None:
        return "other"
    path = _local_path(address)
    if path is None:
        return "ours" if _package_name(address) == IDENTITY[plugin] else "other"
    try:
        given = Path(os.path.expanduser(path))
        if not given.is_absolute():
            given = Path(base if base is not None else ".") / given
        real = Path(os.path.realpath(given))
        if not real.exists():
            return "missing"
        mine = Path(source if source is not None else CHECKOUT) / plugin
        chain = [real, *real.parents]
        if mine.is_dir():
            for place in chain:
                if place.name == "node_modules":
                    break
                if os.path.samefile(place, mine):
                    return "ours"
        for place in chain if real.is_dir() else chain[1:]:
            if place.name == "node_modules":
                break
            said = _says_it_is(place, plugin, seen)
            if said is not None:
                return "ours" if said else "other"
        return "other"
    except (OSError, ValueError):
        return "missing"


def _segments(address: str) -> set[str]:
    return {part for part in address.replace("\\", "/").split("/") if part}


OLD_KEY_PROBLEM = "listed only under the old plugin key"
READ_ONLY = "it is read-only"
MISSING_PROBLEM = "listed at a missing place"


def listed_under(data, plugin: str, base=None, source=None, seen=None) -> str | None:
    """Where a parsed config file lists `plugin`: "plugins" (the key OpenCode 2 reads), "plugin" (the V1 key, which
    OpenCode 2 no longer reads; see desktop-plugin/README.md) or None. Which entries are the plugin's: entry_owner."""
    if not isinstance(data, dict):
        return None
    for key in ("plugins", "plugin"):
        items = data.get(key)
        if isinstance(items, list) and any(entry_owner(item, plugin, base, source, seen) == "ours" for item in items):
            return key
    return None


def lists_plugin(data, plugin: str, base=None, source=None, seen=None) -> bool:
    """Whether a parsed config file registers `plugin` under "plugins" (see listed_under)."""
    return listed_under(data, plugin, base, source, seen) == "plugins"


def lists_missing(data, plugin: str, base=None, source=None, seen=None) -> bool:
    """Whether a parsed config file has, under "plugins", an entry that points at a missing or unreadable place and
    whose address carries the plugin's folder name or id (so it was likely meant for it). Such an entry is not ours."""
    items = data.get("plugins") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return False
    names = {plugin, IDENTITY[plugin]}
    for item in items:
        address = _address(item)
        path = _local_path(address) if address else None
        if path is not None and _segments(path) & names and entry_owner(item, plugin, base, source, seen) == "missing":
            return True
    return False


def read_only(path: Path) -> bool:
    """Whether an existing file is one the user made read-only (no write bit for its owner, which is also how the
    Windows read-only attribute shows, or no write access for us). Such a file is never changed."""
    try:
        mode = path.stat().st_mode
    except (OSError, ValueError):
        return False
    return not mode & stat.S_IWUSR or not os.access(path, os.W_OK)


def _read_config(path: Path):
    """(parsed or None, problem or None) for a config file, read leniently; never raises."""
    try:
        if not path.exists():
            return None, "file missing"
        text = path.read_bytes().decode("utf-8")
    except (OSError, ValueError):
        return None, "file unreadable"
    try:
        return lenient_json(text), None
    except (ValueError, RecursionError):
        return None, "not valid JSON"


def _config_path(config_dir: Path, name: str) -> Path:
    """`opencode.json`, or the `.jsonc` form when only that one is there."""
    path = config_dir / name
    jsonc = config_dir / (name + "c")
    return jsonc if not path.exists() and jsonc.exists() else path


def _folder_plugin_where(config_dir: Path, plugin: str, source=None, seen=None) -> str | None:
    """Where a server plugin is set up, as a name relative to the config folder: `plugins/agentgraph-<name>` (the
    folder the installer copies it to), another folder under `plugins/` whose index.js declares the plugin's id, or
    the config file that lists it (see entry_owner). None when it is not set up."""
    folder = FOLDER_PLUGINS[plugin]
    plugins = config_dir / "plugins"
    if (plugins / folder / "index.js").is_file():
        return f"plugins/{folder}"
    try:
        others = sorted(p for p in plugins.iterdir() if p.name != folder) if plugins.is_dir() else []
    except OSError:
        others = []
    for other in others:
        try:
            if other.is_dir() and _says_it_is(other, plugin, seen):
                return f"plugins/{other.name}"
        except OSError:
            continue
    path = _config_path(config_dir, SERVER_CONFIG)
    data, _ = _read_config(path)
    if lists_plugin(data, plugin, config_dir, source, seen):
        return path.name
    return None


def _compaction_state(data) -> str:
    """"false" (what the rollover plugin needs), "absent", "other" (background set to another value) or "bad"
    ("compaction" is there but is not an object, so nothing can be added to it)."""
    compaction = data.get("compaction", _MISSING) if isinstance(data, dict) else _MISSING
    if compaction is not _MISSING and not isinstance(compaction, dict):
        return "bad"
    if compaction is _MISSING or "background" not in compaction:
        return "absent"
    if isinstance(compaction, dict) and compaction["background"] is False:
        return "false"
    return "other"


def plugin_status(config_dir) -> list:
    """Which of the six plugins are set up in the OpenCode config folder `config_dir`; read-only, never raises.

    One dict per plugin, in PLUGINS order: {"plugin": <folder name in the checkout>, "file": <where it is registered,
    relative to the config folder: a file's name or "plugins/<folder>", never a full path>, "registered": bool}, and
    "problem" (one fixed phrase: "file missing", "file unreadable", "not valid JSON", "compaction.background is not
    set", "compaction.background is not false", "listed only under the old plugin key", "listed at a missing place",
    "check failed") when something stood in the way. Nothing else from the files is returned. Files with comments or
    trailing commas are read too.
    `config_dir` None means the folder the installer uses: $OPENCODE_CONFIG_DIR, else ~/.config/opencode. Anything
    else that is not a usable path (an empty string, a number) gives all six registered False, problem "check failed".
    What "registered" means:

    - desktop-plugin: `opencode.json` (or `opencode.jsonc` when only that exists) has an entry under `plugins` (string,
      {"package": ...} or [address, options] form) that is the plugin by identity, never by a name in its address
      (entry_owner): a path whose real location is the plugin folder of the checkout this module is in, or a file
      inside it (compared as the file system does: letter case where the disk ignores it, `..`, a trailing separator,
      links, `file:` URLs with percent-encoding or a query; relative paths from `config_dir`; nothing under
      `node_modules`); or a path elsewhere whose nearest self-naming folder names itself `agentgraph-desktop` in its
      package.json (a second checkout); or the package name `agentgraph-desktop`, with or without a version or tag.
      An entry only under the V1 key `plugin`, which OpenCode 2 no longer reads, is not registered: problem "listed
      only under the old plugin key". An entry whose path holds the plugin's folder name or id but leads to a missing
      or unreadable place is not registered either: problem "listed at a missing place".
    - tui-plugin: the same in `cli.json` (or `cli.jsonc`), with the package.json name `agentgraph-tui`.
    - harvest-plugin, mode-plugin, output-caps-plugin, rollover-plugin: `plugins/agentgraph-<name>/index.js` exists
      (file "plugins/agentgraph-<name>"), else the index.js of another folder under `plugins/` declares the plugin's
      id (`id: "agentgraph-<name>"`; file "plugins/<that folder>": that folder's name, whatever it is), else
      opencode.json lists it under `plugins` by the same identity rule, the id in index.js standing for the
      package.json name (file "opencode.json"). Unregistered ones report "plugins/agentgraph-<name>", with the old-key
      or missing-place problem as above.
    - rollover-plugin also needs `"compaction": {"background": false}` in opencode.json: when it is registered and that
      is missing or another value, "problem" says so ("registered" still says only whether it is set up).
    """
    try:
        if config_dir is None:  # the installer's own default (installcli.target_folder)
            given = os.environ.get("OPENCODE_CONFIG_DIR")
            config_dir = Path(given) if given else Path.home() / ".config" / "opencode"
        elif isinstance(config_dir, str) and not config_dir:
            raise ValueError("no folder")
        config_dir = Path(config_dir)
    except Exception:  # noqa: BLE001 - the doctor must always get an answer
        config_dir = None
    found = []
    seen: dict = {}  # each package.json and index.js is read once for this call
    for plugin in PLUGINS:
        default = ENTRY_PLUGINS.get(plugin) or f"plugins/{FOLDER_PLUGINS[plugin]}"
        try:
            if config_dir is None:
                raise ValueError("no usable folder")
            found.append(_status_one(config_dir, plugin, seen))
        except Exception:  # noqa: BLE001 - the doctor must always get an answer
            found.append({"plugin": plugin, "file": default, "registered": False, "problem": "check failed"})
    return found


def _status_one(config_dir: Path, plugin: str, seen: dict) -> dict:
    if plugin in ENTRY_PLUGINS:
        path = _config_path(config_dir, ENTRY_PLUGINS[plugin])
        data, problem = _read_config(path)
        key = listed_under(data, plugin, config_dir, seen=seen)
        status = {"plugin": plugin, "file": path.name, "registered": key == "plugins"}
        if problem or key == "plugin":
            status["problem"] = problem or OLD_KEY_PROBLEM
        elif key is None and lists_missing(data, plugin, config_dir, seen=seen):
            status["problem"] = MISSING_PROBLEM
        return status
    where = _folder_plugin_where(config_dir, plugin, seen=seen)
    status = {"plugin": plugin, "file": where or f"plugins/{FOLDER_PLUGINS[plugin]}", "registered": where is not None}
    if where is None:
        server = _read_config(_config_path(config_dir, SERVER_CONFIG))[0]
        if listed_under(server, plugin, config_dir, seen=seen) == "plugin":
            status["problem"] = OLD_KEY_PROBLEM
        elif lists_missing(server, plugin, config_dir, seen=seen):
            status["problem"] = MISSING_PROBLEM
    if plugin == "rollover-plugin" and where is not None:
        data, problem = _read_config(_config_path(config_dir, SERVER_CONFIG))
        state = _compaction_state(data)
        if problem and problem != "file missing":
            status["problem"] = problem
        elif state != "false":
            status["problem"] = f"compaction.background is not {'false' if state == 'other' else 'set'}"
    return status


# Editing a config file: text is inserted, nothing else is touched. Only strict JSON (no comments, no trailing commas,
# no repeated keys) is edited; anything else is left for a hand edit.
_WS = " \t\r\n"
_DECODER = json.JSONDecoder()


def _skip(text: str, i: int) -> int:
    while i < len(text) and text[i] in _WS:
        i += 1
    return i


def _members(text: str, start: int):
    """For the object at text[start] ('{'): [(key, start, value start, end)] of its members, and the '}' index."""
    i = _skip(text, start + 1)
    found = []
    if text[i] == "}":
        return found, i
    while True:
        begin = i
        key, i = json.decoder.scanstring(text, i + 1)
        i = _skip(text, _skip(text, i) + 1)  # past the ':'
        value = i
        _, i = _DECODER.raw_decode(text, i)
        found.append((key, begin, value, i))
        i = _skip(text, i)
        if text[i] != ",":
            return found, i
        i = _skip(text, i + 1)


def _elements(text: str, start: int):
    """For the array at text[start] ('['): [(start, end)] of its elements, and the ']' index."""
    i = _skip(text, start + 1)
    found = []
    if text[i] == "]":
        return found, i
    while True:
        begin = i
        _, i = _DECODER.raw_decode(text, i)
        found.append((begin, i))
        i = _skip(text, i)
        if text[i] != ",":
            return found, i
        i = _skip(text, i + 1)


def _indent(text: str, at: int) -> str:
    line = text[text.rfind("\n", 0, at) + 1:at]
    return line[:len(line) - len(line.lstrip(" \t"))]


def _insert(text: str, opening: int, spans, closing: int, snippet: str, newline: str) -> str:
    """Insert `snippet` as the last item of the object or array that opens at `opening`, in the container's style:
    on its own line with the last item's indent when the items are on their own lines, else after ', '."""
    if spans:
        last_start, last_end = spans[-1]
        if "\n" in text[opening:last_start]:
            add = "," + newline + _indent(text, last_start) + snippet
        else:
            add = ", " + snippet
        return text[:last_end] + add + text[last_end:]
    if "\n" in text[opening:closing]:
        indent = _indent(text, closing)
        add = newline + indent + ("\t" if "\t" in indent else "  ") + snippet
    else:
        add = snippet
    return text[:opening + 1] + add + text[opening + 1:]


def edit_config(text: str, entry: dict | None, compaction: bool) -> str | None:
    """`text` with `entry` added to "plugins" and/or `"background": false` added to "compaction", by inserting text
    only; None when the file is not plain JSON this can edit that way (comments, trailing commas, a repeated key, a
    top level that is not an object, "plugins" not a list, "compaction" not an object, or "compaction" already has a
    "background" key: this never adds a key that is there)."""
    bom = "\ufeff" if text.startswith("\ufeff") else ""
    body = text[len(bom):]
    try:
        data = json.loads(body, object_pairs_hook=_no_duplicates)
    except (ValueError, RecursionError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("plugins", []), list):
        return None
    if not isinstance(data.get("compaction", {}), dict):
        return None
    if compaction and "background" in data.get("compaction", {}):
        return None
    newline = "\r\n" if "\r\n" in body else "\n"
    expected = data
    try:
        start = _skip(body, 0)
        if entry is not None:
            members, closing = _members(body, start)
            plugins = [m for m in members if m[0] == "plugins"]
            snippet = json.dumps(entry, ensure_ascii=False)
            if plugins:
                elements, end = _elements(body, plugins[0][2])
                body = _insert(body, plugins[0][2], elements, end, snippet, newline)
            else:
                body = _insert(body, start, [(m[1], m[3]) for m in members], closing, '"plugins": [' + snippet + "]",
                               newline)
            expected.setdefault("plugins", []).append(entry)
        if compaction:
            members, closing = _members(body, start)
            found = [m for m in members if m[0] == "compaction"]
            if found:
                inner, end = _members(body, found[0][2])
                body = _insert(body, found[0][2], [(m[1], m[3]) for m in inner], end, '"background": false', newline)
            else:
                body = _insert(body, start, [(m[1], m[3]) for m in members], closing,
                               '"compaction": {"background": false}', newline)
            expected.setdefault("compaction", {})["background"] = False
        if json.loads(body, object_pairs_hook=_no_duplicates) != expected:  # a last check: only the additions
            return None
    except (ValueError, IndexError, RecursionError):
        return None
    return bom + body


def blocked_folders(ops) -> list[Path]:
    """The folders a run would write into or remove from that do not allow it: for each file in `ops`, the nearest
    folder at or above it that exists."""
    found: list[Path] = []
    for path in ops:
        place = path.parent
        while not place.exists() and place.parent != place:
            place = place.parent
        if not os.access(place, os.W_OK | os.X_OK) and place not in found:
            found.append(place)
    return found


def _are_read_only(folders: list[Path]) -> str:
    return f"{', '.join(map(str, folders))} {'is' if len(folders) == 1 else 'are'} read-only"


class Installer:
    def __init__(self, source: Path, target: Path, commands: list[str], dry: bool = False, out=print,
                 with_plugins: bool = False, env=None):
        config_dir = os.path.abspath(target)  # what portable.TOKEN becomes: the path as the user gave it
        target = target.resolve()  # the config folder may be a link (a dotfiles repo); links below it are refused
        self.source, self.target, self.commands, self.dry, self.out = source, target, commands, dry, out
        self.with_plugins = with_plugins
        self.env = os.environ if env is None else env
        self.manual = 0  # files left for you: a hand edit, or a read-only file not changed
        self.ops: list[Path] = []  # every file this run writes, replaces or removes (a dry run lists them too)
        self.seen: dict = {}  # what each plugin folder says it is, worked out once in this run (see entry_owner)
        self.written = 0  # files written into the config folder so far (a failure message counts them)
        self.fresh = not (target / MANIFEST).exists()  # a first install: no record of an earlier one
        self.config_dir = config_dir
        self.backup_root = target / "backups"
        self.backup: Path | None = None
        self.changed = 0
        self.removed = 0  # stale `.toolkit-new` copies removed (or, dry, that would be)
        self.recorded = False  # the manifest is written (or, dry, would be)
        self.beside: list[Path] = []
        self.added: set[str] = set()
        self.manifest = self._read_manifest()
        self.files: dict = dict(self.manifest.get("files", {}))
        self.base = self.manifest.get("merge_base", _MISSING)

    # -- manifest
    def _read_manifest(self) -> dict:
        path = self.target / MANIFEST
        if not path.is_file():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("files", {}), dict):
                return data
        except (OSError, ValueError):
            pass
        self.out(f"note    {path} could not be read; every differing file counts as changed by you")
        return {}

    def _manifest_data(self, base) -> dict:
        data = {"version": 1, "files": dict(sorted(self.files.items()))}
        if base is not _MISSING:
            data["merge_base"] = base
        return data

    def _write_manifest(self, base) -> None:
        data = self._manifest_data(base)
        if data == self.manifest:
            return
        path = self.target / MANIFEST
        no_links(path, self.target)
        self.out(f"record  {path}")
        self.recorded = True
        self._write(path, (json.dumps(data, indent=2) + "\n").encode("utf-8"))

    # -- writing
    def _backup(self, rel: str, dst: Path) -> None:
        self.ops.append((self.backup or self.backup_root / "new") / rel)
        self.out(f"backup  {dst}")
        if self.dry:
            return
        if self.backup is None:
            no_links(self.backup_root, self.target)
            self.backup_root.mkdir(parents=True, exist_ok=True)
            self.backup = Path(tempfile.mkdtemp(prefix=time.strftime("%Y-%m-%d-%H%M%S") + "-pre-toolkit.",
                                                dir=self.backup_root))
            _keep_manifest(self.target, self.backup)
        keep = self.backup / rel
        no_links(keep, self.target)
        keep.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(dst, keep)

    def _data(self, rel: str, src: Path) -> bytes:
        """The bytes to install: the toolkit file, with portable.TOKEN made this folder's absolute path in the
        preset file and the prompt files (the only files sync.sh tokenizes)."""
        data = src.read_bytes()
        if rel == PRESET_FILE or rel.startswith("oh-my-opencode-slim/"):
            try:
                text = data.decode("utf-8")
            except UnicodeDecodeError:
                return data
            if portable.TOKEN in text:
                data = portable.render(text, self.config_dir, rel.endswith(".json")).encode("utf-8")
        return data

    def _copy(self, src: Path, dst: Path, data: bytes | None = None) -> None:
        self.ops.append(dst)
        if self.dry:
            return
        no_links(dst, self.target)
        dst.parent.mkdir(parents=True, exist_ok=True)
        atomic_copy(src, dst, data, keep_mode=True)
        self.written += 1

    def _write(self, path: Path, data: bytes) -> None:
        self.ops.append(path)
        if self.dry:
            return
        atomic_write(path, data)
        self.written += 1

    def _say(self, verb: str, dst: Path) -> None:
        self.out(f"{verb:<7} {dst}")
        self.changed += 1

    def _add(self, rel: str, dst: Path) -> None:
        """One line per skill, prompt folder or file, as a first install always reported."""
        parts = rel.split("/")
        unit = "/".join(parts[:2] if parts[0] in ("skills", "plugins") else parts[:1])
        if unit not in self.added:
            self.added.add(unit)
            self._say("add", self.target / unit)

    def _beside(self, src: Path, dst: Path, data: bytes) -> None:
        new = dst.with_name(dst.name + NEW_SUFFIX)
        self.beside.append(new)
        if new.is_file() and digest(new) == sha(data):
            return
        if new.is_file():  # an earlier copy you may have started merging into: keep it in this run's backup
            self._backup(new.relative_to(self.target).as_posix(), new)
            self.out(f"note    {new} held other text; your earlier copy goes to backups/ with the replaced files")
        self._say("new", new)
        self._copy(src, new, data)

    def _drop_stale(self, dst: Path, sh: str) -> None:
        """The toolkit's copy beside a file that now matches it is no longer needed."""
        new = dst.with_name(dst.name + NEW_SUFFIX)
        if new.is_file() and not is_link(new) and digest(new) == sh:
            self.ops.append(new)
            self.out(f"remove  {new}  (it equals the file beside it)")
            self.removed += 1
            if not self.dry:
                new.unlink()

    # -- one file
    def file(self, rel: str, src: Path) -> None:
        dst = self.target / rel
        no_links(dst, self.target)
        data = self._data(rel, src)
        sh = sha(data)
        old = self.files.get(rel)
        if not dst.exists():
            if old is None:
                self._add(rel, dst)
                self._copy(src, dst, data)
                self.files[rel] = sh
            elif old != sh:  # you removed it and the toolkit has changed it since
                self._beside(src, dst, data)
            return
        if not dst.is_file():
            raise InstallError(f"refusing non-regular file: {dst}")
        have = digest(dst)
        if have == sh:
            self.files[rel] = sh
            self._drop_stale(dst, sh)
        elif old is not None and have == old and read_only(dst):  # never changed by you, but made read-only
            self.manual += 1
            self.out(f"manual  {dst}: kept (it is read-only); the toolkit's version is beside it. Make it writable "
                     "and run the install again.")
            self._beside(src, dst, data)
        elif old is not None and have == old:  # never changed by you
            self._say("update", dst)
            self._backup(rel, dst)
            self._copy(src, dst, data)
            self.files[rel] = sh
        elif old is not None and sh == old:  # you changed it, the toolkit did not
            return
        else:  # you changed it and the toolkit moved on, or it is unknown which
            self._beside(src, dst, data)

    # -- the plugins (--with-plugins)
    def plugin_file(self, rel: str, src: Path, settings: bool) -> None:
        """A server plugin's file. Code (index.js) follows the rules above, except that a copy the manifest does not
        know (put there by hand from an older checkout) is replaced, after a backup. A settings file is replaced, after
        a backup, only while it is exactly the last toolkit copy the manifest recorded (you never changed it) and is
        not read-only; one you changed, or one the manifest does not know, is never overwritten: when the toolkit's
        differs, it is written beside it, once per toolkit change."""
        dst = self.target / rel
        no_links(dst, self.target)
        if not settings and dst.is_file() and read_only(dst) and digest(dst) != digest(src) \
                and self.files.get(rel) in (None, digest(dst)):  # it would be replaced, but you made it read-only
            self.manual += 1
            self.out(f"manual  {dst}: not changed (it is read-only). Make it writable and run the install again, "
                     f"or copy {src} over it")
            return
        if not settings:
            if dst.is_file() and self.files.get(rel) is None and digest(dst) != digest(src):
                self._say("update", dst)
                self._backup(rel, dst)
                self._copy(src, dst)
                self.files[rel] = digest(src)
                return
            self.file(rel, src)
            return
        data = src.read_bytes()
        sh, old = sha(data), self.files.get(rel)
        if not dst.exists():
            if old is None:
                self._add(rel, dst)
                self._copy(src, dst, data)
                self.files[rel] = sh
            elif old != sh:
                self._beside(src, dst, data)
                self.files[rel] = sh
            return
        if not dst.is_file():
            raise InstallError(f"refusing non-regular file: {dst}")
        have = digest(dst)
        if have == sh:
            self.files[rel] = sh
            self._drop_stale(dst, sh)
        elif old is not None and have == old and read_only(dst):  # never changed by you, but made read-only
            self.manual += 1
            self.out(f"manual  {dst}: kept (it is read-only); the toolkit's version is beside it. Make it writable "
                     "and run the install again.")
            self._beside(src, dst, data)  # the record stays, so the next run replaces it once it is writable
        elif old is not None and have == old:  # exactly the last toolkit copy: you never changed it
            self._say("update", dst)
            self._backup(rel, dst)
            self._copy(src, dst, data)
            self.files[rel] = sh
            self._drop_stale(dst, sh)  # the toolkit's copy kept beside it (it was read-only) is no longer needed
        elif old != sh:
            self._beside(src, dst, data)
            self.files[rel] = sh

    def plugins(self) -> None:
        """Set up the six plugins: copy the four server plugins, then add the Desktop and terminal entries (and the
        compaction setting the rollover plugin needs) to opencode.json and cli.json."""
        start = self.changed
        missing = [name for name in PLUGINS if not (self.source / name).is_dir()]
        if missing:
            raise InstallError(f"missing toolkit plugin folder(s): {', '.join(missing)}")
        rollover = False
        server = _config_path(self.target, SERVER_CONFIG)
        for plugin, folder in FOLDER_PLUGINS.items():
            where = _folder_plugin_where(self.target, plugin, self.source, self.seen)
            if where is not None and where != f"plugins/{folder}":
                self.out(f"already {self.target / where}: {plugin} is already set up there; left alone, not copied")
                continue
            if where is None:
                data = _read_config(server)[0]
                if listed_under(data, plugin, self.target, self.source, self.seen) == "plugin":
                    self.out(f'note    {server}: {plugin} is listed under "plugin", a key OpenCode 2 no longer reads; '
                             f"that entry is left alone and the plugin is copied to plugins/{folder}")
                elif lists_missing(data, plugin, self.target, self.source, self.seen):
                    self.out(f"note    {server}: an entry for {plugin} points at a place that is missing or cannot be "
                             f"read; it is left alone and the plugin is copied to plugins/{folder}")
            files = sorted(p for p in (self.source / plugin).iterdir()
                           if p.is_file() and (p.name == "index.js" or p.suffix == ".json"))
            try:
                for src in files:
                    self.plugin_file(f"plugins/{folder}/{src.name}", src, settings=src.suffix == ".json")
            except PermissionError as exc:
                self.manual += 1
                why = exc.strerror or "permission denied"
                self.out(f"manual  {self.target / 'plugins' / folder}: not set up ({why}); copy index.js and the "
                         f".json files of {self.source / plugin} into it")
                continue
            rollover = rollover or plugin == "rollover-plugin"  # only once its files are in place
        python = find_python(self.env)
        if python is None:
            self.out("note    no Python 3.11 or newer was found (or AGENTGRAPH_PYTHON names an older one): the entries "
                     "have no \"python\" option; add it by hand (see config/PLUGINS.md)")
        windows = os.name == "nt"
        source = str(self.source.resolve())
        self._config_file(SERVER_CONFIG, "desktop-plugin", plugin_entry("desktop-plugin", source, python, windows),
                          rollover)
        self._config_file("cli.json", "tui-plugin", plugin_entry("tui-plugin", source, python, windows), False)
        home = self.target / "orchestration"
        if self.changed > start and (not home.exists() or home.resolve() != self.source.resolve()):
            self.out(f"note    the harvest and rollover plugins look for the toolkit in {home}; this checkout is "
                     f"elsewhere, so set AGENTGRAPH_BIN={self.source.resolve() / 'bin' / 'agentgraph'} for OpenCode")

    def _config_file(self, name: str, plugin: str, entry: dict, rollover: bool) -> None:
        """Add `entry` (and, for the rollover plugin, compaction.background false) to one config file, by inserting
        text. Nothing from the file is printed. A file this cannot edit safely is left for a hand edit."""
        path = self.target / name
        jsonc = self.target / (name + "c")
        known = [data for data, _ in (_read_config(path), _read_config(jsonc)) if data is not None]
        keys = {listed_under(data, plugin, self.target, self.source, self.seen) for data in known}
        if "plugins" in keys:
            self.out(f"already {path}: {plugin} is already registered; left alone")
            entry = None
        elif "plugin" in keys:
            self.out(f'note    {path}: {plugin} is listed under "plugin", a key OpenCode 2 no longer reads; that '
                     f'entry is left alone and the plugin is added under "plugins"')
        elif any(lists_missing(data, plugin, self.target, self.source, self.seen) for data in known):
            self.out(f"note    {path}: an entry for {plugin} points at a place that is missing or cannot be read; "
                     f"it is left alone and this checkout's is added")
        compaction = False
        state = _compaction_state(known[0]) if known else "absent"
        if rollover:
            if state == "other":
                self.out(f"note    {path}: compaction.background is set to something else; left alone. The rollover "
                         f"plugin needs it false (\"compaction\": {{\"background\": false}})")
            compaction = state in ("absent", "bad")
        if entry is None and not compaction:
            return
        what = ", ".join(([f"{plugin} entry in plugins"] if entry else []) +
                         (["compaction.background false"] if compaction else []))
        if not path.exists() and not is_link(path):
            if jsonc.exists():
                return self._by_hand(jsonc, entry, compaction, f"{jsonc.name} is used instead of {name}")
            data = {"plugins": [entry]} if entry else {}
            if compaction:
                data["compaction"] = {"background": False}
            self._say("add", f"{path}: {what}")
            self._write(path, (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
            return
        if is_link(path) or not path.is_file():
            return self._by_hand(path, entry, compaction, "it is a link or not a regular file")
        try:
            text = path.read_bytes().decode("utf-8")
        except OSError as exc:
            return self._by_hand(path, entry, compaction, f"it could not be read: {exc.strerror or exc}")
        except ValueError:
            return self._by_hand(path, entry, compaction, "it is not UTF-8 text")
        if read_only(path):
            return self._by_hand(path, entry, compaction, READ_ONLY)
        if state == "bad":
            return self._by_hand(path, entry, compaction, '"compaction" in it is not an object')
        new = edit_config(text, entry, compaction)
        if new is None:
            return self._by_hand(path, entry, compaction,
                                 "it has comments, trailing commas or another form this does not edit")
        self._say("add", f"{path}: {what}")
        self._backup(name, path)
        self._write(path, new.encode("utf-8"))

    def _by_hand(self, path: Path, entry: dict | None, compaction: bool, why: str) -> None:
        self.manual += 1
        if why == READ_ONLY:
            self.out(f"manual  {path}: not changed ({why}). Make it writable and run the install again, "
                     "or add by hand:")
        else:
            self.out(f"manual  {path}: not changed ({why}). Add by hand:")
        if entry:
            self.out(f'          to the "plugins" list: {json.dumps(entry, ensure_ascii=False)}')
        if compaction:
            self.out('          at the top level: "compaction": {"background": false}'
                     '   (or "background": false inside your "compaction")')

    # -- the personal folder
    def personal_folder(self) -> None:
        """On a first install, make the personal folder the way `python3 -m agentgraph.paths init` does, so your edits
        in the view stay out of the checkout. An existing folder is never touched."""
        if personal_paths is None:
            self.out("note    the personal folder was not made (agentgraph/paths.py is missing); "
                     "run: python3 -m agentgraph.paths init")
            return
        if not any((self.source / name).exists() for name in ("structure", "SKILLS.md", "task-profiles.md")):
            return
        raw = self.env.get(personal_paths.ENV)
        folder = Path(raw).expanduser().absolute() if raw else self.target / PERSONAL_NAME
        if folder.exists() or is_link(folder):
            self.out(f"note    {folder} already exists; your personal folder was left as it is")
            return
        self._say("add", f"{folder}  (your personal folder, as `python3 -m agentgraph.paths init` makes it)")
        self.ops.append(folder / "structure")  # made inside a new folder
        if self.dry:
            return
        if self.target in folder.parents:
            no_links(folder, self.target)
        personal_paths.init(self.env, None, self.source, out=lambda line: None, folder=folder)
        self.written += 1
        if personal_paths.personal_folder(self.env)[0] != folder:
            self.out(f"note    it is used once you set {personal_paths.ENV}={folder} (the toolkit looks in "
                     f"{personal_paths.default_folder()} otherwise)")

    # -- the preset file
    def preset_file(self) -> object:
        src = self.source / "config" / PRESET_FILE
        dst = self.target / PRESET_FILE
        no_links(dst, self.target)
        data = self._data(PRESET_FILE, src)
        sh = sha(data)
        try:
            theirs = json.loads(data.decode("utf-8"))
        except ValueError as exc:
            raise InstallError(f"toolkit {PRESET_FILE} is not valid JSON: {exc}")
        if not dst.exists():
            self._say("add", dst)
            self._copy(src, dst, data)
            self.files[PRESET_FILE] = sh
            return theirs
        if not dst.is_file():
            raise InstallError(f"refusing non-regular file: {dst}")
        try:
            mine = json.loads(dst.read_text(encoding="utf-8"))
        except ValueError:
            mine = _MISSING
        if mine is _MISSING or not isinstance(mine, dict) or not isinstance(theirs, dict):
            if digest(dst) != sh:
                self.out(f"note    {dst} is not a JSON object; it was left alone")
                self._beside(src, dst, data)
            return self.base
        merged = merge3(self.base, theirs, mine)
        if merged != mine and read_only(dst):  # held back: the merge base stays, so a later run still merges
            self.manual += 1
            self.out(f"manual  {dst}: not changed ({READ_ONLY}). Make it writable and run the install again.")
            return self.base
        if merged != mine:
            self._say("merge", dst)
            self._backup(PRESET_FILE, dst)
            self._write(dst, (json.dumps(merged, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
        self.files[PRESET_FILE] = sh
        return theirs

    def _blocked(self) -> list[Path]:
        return blocked_folders(self.ops)

    def run(self) -> int:
        if not self.dry:  # a silent dry run first: stop before the first write if a folder would refuse one
            probe = Installer(self.source, self.target, self.commands, dry=True, out=lambda *_: None,
                              with_plugins=self.with_plugins, env=self.env)
            probe.seen = self.seen
            probe._run()
            blocked = probe._blocked()
            if blocked:
                raise InstallError(f"{_are_read_only(blocked)}, so nothing was changed. Make it writable and run the "
                                   "install again.")
        code = self._run()
        blocked = self._blocked() if self.dry else []
        if blocked:
            self.out(f"The real run would stop before its first write: {_are_read_only(blocked)}. Make it writable "
                     "first.")
            return 1
        return code

    def _run(self) -> int:
        items = toolkit_files(self.source, self.commands)
        if not (self.source / "config" / PRESET_FILE).is_file():
            raise InstallError(f"missing toolkit file: config/{PRESET_FILE}")
        for rel, src in items:
            if rel != "AGENTS.md":
                self.file(rel, src)
        base = self.preset_file()
        self.file("AGENTS.md", self.source / "config" / "AGENTS.md")
        before_plugins = self.changed
        if self.with_plugins:
            self.plugins()
        wired = self.changed > before_plugins
        if self.fresh:
            self.personal_folder()
        if not self.dry:
            self.target.mkdir(parents=True, exist_ok=True)
        self._write_manifest(base)  # the last write of a run; a dry run only lists it
        total = self.changed + self.removed + self.recorded  # so "Nothing to change." means nothing is written
        if total == 0:
            self.out("Nothing to change.")
        elif self.dry:
            self.out(f"{total} item(s) would change. Nothing was written.")
        else:
            self.out(f"{total} item(s) installed.")
        if self.beside:
            self.out("You changed these files, so they were kept. The toolkit's newer version is beside each one;")
            self.out("merge what you want, then delete the .toolkit-new file:")
            for path in self.beside:
                self.out(f"  {path}")
        if not self.dry:
            if self.backup is not None:
                self.out(f"Replaced files are in {self.backup}. Undo with: {_front_door()} --restore {self.backup.name}")
            if self.changed and not self.with_plugins:
                self.out("See config/PLUGINS.md to turn the visualizer on, then reload OpenCode.")
        if self.manual:
            self.out(f"{self.manual} file(s) need your hand, as shown above (exit code {MANUAL_EXIT}).")
        if wired and not self.dry:
            self.out("The plugins take effect after you restart OpenCode.")
        return MANUAL_EXIT if self.manual else 0


# ---------------------------------------------------------------- backups


def _keep_manifest(target: Path, folder: Path) -> None:
    """Keep the manifest as it is now in a backup folder, so a restore of that backup can put the record back too.
    With no manifest yet, an empty record is kept (nothing was tracked)."""
    path = target / MANIFEST
    keep = folder / MANIFEST
    if path.is_file() and not is_link(path):
        shutil.copy2(path, keep)
    else:
        keep.write_text(json.dumps({"version": 1, "files": {}}, indent=2) + "\n", encoding="utf-8")


def _backup_files(folder: Path) -> list[Path]:
    """The files a backup puts back: all but its copy of the manifest."""
    return [path for path in _files(folder) if path != folder / MANIFEST]


def backups(target: Path) -> list[Path]:
    root = target.resolve() / "backups"
    if not root.is_dir() or is_link(root):
        return []
    return sorted((p for p in root.iterdir() if p.is_dir() and not is_link(p)
                   and any(mark in p.name for mark in RESTORABLE)), key=lambda path: path.name)


def _files(folder: Path) -> list[Path]:
    """The files of a backup, and any link in it (a file link, or a linked or junctioned folder, never descended),
    which `restore` refuses."""
    return _walk(folder, links=True)


def list_backups(target: Path, out=print) -> int:
    found = backups(target)
    if not found:
        out("No toolkit backups.")
        return 0
    for folder in found:
        out(f"{folder.name}  ({len(_backup_files(folder))} file(s))")
    out(f"Put one back with: {_front_door()} --restore <name>   (add --dry-run to look first)")
    return 0


def restore(target: Path, name: str, dry: bool = False, out=print) -> int:
    target = target.resolve()
    root = target / "backups"
    if is_link(root):
        raise InstallError(f"refusing symlink: {root}")
    folder = Path(name) if "/" in name or os.sep in name else root / name
    if is_link(folder):
        raise InstallError(f"refusing symlink: {folder}")
    folder = folder.resolve() if folder.exists() else folder
    if not folder.is_dir() or folder.parent != root or not any(m in folder.name for m in RESTORABLE):
        raise InstallError(f"not a toolkit backup of {root}: {name} (see --list-backups)")
    saved: Path | None = None
    files = _files(folder)
    kept_record = folder / MANIFEST
    for path in files:  # all checked first: a refused backup restores nothing
        if is_link(path):
            raise InstallError(f"refusing symlink in backup: {path}")
    todo: list[tuple[str, Path, Path]] = []  # what the restore writes, worked out before it writes anything
    for path in files:
        if path == kept_record:
            continue
        rel = path.relative_to(folder)
        dst = target / rel
        no_links(dst, target)
        if dst.exists() and (not dst.is_file() or digest(dst) == digest(path)):
            if not dst.is_file():
                raise InstallError(f"refusing non-regular file: {dst}")
            continue
        todo.append((rel.as_posix(), path, dst))
    restored = [rel for rel, _, _ in todo]
    record = _read_record(kept_record) if kept_record.is_file() and not is_link(kept_record) else None
    manifest = None
    if restored:
        manifest = _forget_data(target, restored) if record is None else _retrack_data(target, restored, record)
    ops = [dst for _, _, dst in todo] + [root / "pre-restore" / rel for rel, _, dst in todo if dst.exists()]
    ops += [target / MANIFEST] if manifest is not None else []
    blocked = blocked_folders(ops)
    if blocked and not dry:
        raise InstallError(f"{_are_read_only(blocked)}, so nothing was changed. Make it writable and run the "
                           "restore again.")
    for rel, path, dst in todo:
        out(f"restore {dst}")
        if dst.exists():
            out(f"backup  {dst}")
        if dry:
            continue
        if dst.exists():
            if saved is None:
                saved = Path(tempfile.mkdtemp(prefix=time.strftime("%Y-%m-%d-%H%M%S") + "-pre-restore.", dir=root))
                _keep_manifest(target, saved)
            keep = saved / rel
            keep.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(dst, keep)
        dst.parent.mkdir(parents=True, exist_ok=True)
        atomic_copy(path, dst)
    if manifest is not None:
        out(f"record  {target / MANIFEST}")
        if not dry:
            no_links(target / MANIFEST, target)
            atomic_write(target / MANIFEST, manifest)
    if blocked:
        out(f"The real restore would stop before its first write: {_are_read_only(blocked)}. Make it writable "
            "first.")
        return 1
    count = len(restored)
    if count == 0:
        out("Nothing to restore: every file already matches the backup.")
    elif dry:
        out(f"{count} file(s) would be restored. Nothing was written.")
    else:
        out(f"{count} file(s) restored from {folder.name}.")
        if saved is not None:
            out(f"What they replaced is in {saved}.")
    if count and record is not None:
        out("The install's record of these files is put back as it was when the backup was made, so the next install")
        out("treats them as it did then.")
    elif count:
        out("Restored files now differ from the toolkit's current version. The next install keeps them and puts")
        out("the toolkit's version beside each one as <name>.toolkit-new" +
            (" (oh-my-opencode-slim.json is merged instead)." if PRESET_FILE in restored else "."))
    return 0


def _read_record(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and isinstance(data.get("files", {}), dict) else None


def _retrack_data(target: Path, restored: list[str], record: dict) -> bytes:
    """The manifest with the entries of restored files put back as `record` (the manifest kept in the backup) had
    them; the merge base too when the preset file was restored. Entries of other files stay as they are."""
    path = target / MANIFEST
    data = _read_record(path) if path.is_file() else None
    data = dict(data) if data is not None else {"version": 1, "files": {}}
    files, kept = dict(data.get("files", {})), record.get("files", {})
    for rel in restored:
        if rel in kept:
            files[rel] = kept[rel]
        else:
            files.pop(rel, None)
    data["files"] = dict(sorted(files.items()))
    if PRESET_FILE in restored:
        if "merge_base" in record:
            data["merge_base"] = record["merge_base"]
        else:
            data.pop("merge_base", None)
    return (json.dumps(data, indent=2) + "\n").encode("utf-8")


def _forget_data(target: Path, restored: list[str]) -> bytes | None:
    """The manifest without the entries of restored files (the install then counts them as yours, as the output
    says), or None when it has none of them."""
    path = target / MANIFEST
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        files = data["files"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(files, dict) or not any(rel in files for rel in restored):
        return None
    data["files"] = {rel: value for rel, value in files.items() if rel not in restored}
    return (json.dumps(data, indent=2) + "\n").encode("utf-8")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="installer", description=__doc__.split("\n")[0])
    parser.add_argument("mode", choices=("install", "list-backups", "restore"))
    parser.add_argument("--target", type=Path, required=True)
    parser.add_argument("--source", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--commands", default="", help="comma separated toolkit command names")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--backup", help="the backup to restore")
    parser.add_argument("--with-plugins", action="store_true", help="also set up the six OpenCode plugins")
    args = parser.parse_args(argv)
    if args.with_plugins and args.mode != "install":
        print("--with-plugins goes with an install, not with list-backups or restore", file=sys.stderr)
        return 2
    inst = None
    try:
        if args.mode == "list-backups":
            return list_backups(args.target)
        if args.mode == "restore":
            if not args.backup:
                raise InstallError("restore needs a backup name")
            return restore(args.target, args.backup, args.dry_run)
        commands = [name for name in args.commands.split(",") if name]
        inst = Installer(args.source, args.target, commands, args.dry_run, with_plugins=args.with_plugins)
        return inst.run()
    except (InstallError, OSError) as exc:  # an expected failure: a plain message, never a traceback
        print(str(exc) if isinstance(exc, InstallError) else f"Stopped: {exc}", file=sys.stderr)
        if inst is not None and inst.backup is not None and not inst.dry:
            print(f"Files replaced so far are in {inst.backup}. Undo with: {_front_door()} --restore "
                  f"{inst.backup.name}", file=sys.stderr)
        elif inst is not None and not inst.dry and inst.written:
            n = inst.written
            print(f"Nothing was replaced, so there is nothing to undo. {n} file(s) {'was' if n == 1 else 'were'} "
                  "written before it stopped; fix the cause and run the install again: it continues from there.",
                  file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
