"""Scoped procedural recipes: a short, human-approved procedure an agent may load when its role, preset or tags match.

One plain-text card a recipe, `<id>.md`, in the project's `.opencode/recipes/` (or `--dir PATH`), and a generated
`INDEX.md` with one line a recipe, so an agent scans the index and loads only the card that matches. The card is
Markdown: a JSON frontmatter block between `---` lines (JSON is a subset of YAML, so no YAML library is needed) holds
the bookkeeping (id, status, scope, evidence, model fingerprint, times, usage counters, history); the body holds what
a person reads and may edit by hand: the `# title` and the sections Prerequisites, Steps, Check, Stop condition and
Counterexample. A card that no longer validates is reported, never guessed at.

Approval is the user's: `add` writes a `draft` unless `--approve` is given, `approve ID` moves a draft (or a recipe
flagged `needs_recheck`) to `active`, and `match` returns `active` recipes only. `check-drift` flags active recipes
whose stored model fingerprint differs from today's (`needs_recheck`); `retire` ends one (`retired`, or `superseded`
by another) and keeps its card and history. `record-use` counts the three stages apart (surfaced in a match, loaded
into a turn, followed) and the outcome (helped, hurt) in the card and in an append-only `usage.jsonl`.

Writes take the folder's `.lock`, go through a temporary file, fsync and rename; the folder, the cards, the index,
the log and the lock are refused when they are symlinks. Ids are slugs, so no id can name a path outside the folder.
See docs/RECIPES.md.
"""
from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import re
import sys
import tempfile
import time
from pathlib import Path

from . import osfs

ID = re.compile(r"[a-z0-9][a-z0-9-]{1,63}")
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")  # a role, preset or tag
REFERENCE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:#/@+-]{0,127}")  # a task, run, feedback or case id
STATUSES = ("draft", "active", "needs_recheck", "superseded", "retired")
STAGES = ("surfaced", "loaded", "followed")
OUTCOMES = ("helped", "hurt", "neutral")
USAGE_KEYS = ("surfaced", "loaded", "followed", "helped", "hurt")
INDEX = "INDEX.md"
USAGE_LOG = "usage.jsonl"
LOCK = ".lock"
TITLE_MAX = 120
TEXT_MAX = 600
FINGERPRINT_MAX = 200
NOTE_MAX = 200
LIST_MAX = 30
NAMES_MAX = 20
REFS_MAX = 64
HISTORY_MAX = 200
CARD_MAX_BYTES = 256 * 1024
DEFAULT_LIMIT = 3

# body sections: field -> heading as written
SECTIONS = {
    "prerequisites": "Prerequisites",
    "steps": "Steps",
    "check": "Check",
    "stop_condition": "Stop condition",
    "counterexample": "Counterexample (do not use when)",
}
HEADINGS = {**{heading.lower(): field for field, heading in SECTIONS.items()},
            "stop": "stop_condition", "counterexample": "counterexample"}
LISTS = ("prerequisites", "steps")
BODY_KEYS = ("title", *SECTIONS)
FRONT_KEYS = ("id", "status", "applicability", "evidence_ids", "counterevidence_ids", "model_fingerprint",
              "created", "updated", "approved_at", "usage", "superseded_by", "history")
ITEM = re.compile(r"(?:[-*+]|\d{1,3}[.)])\s+(.*)")


class RecipeError(ValueError):
    """A recipe that cannot be written, read or changed as asked."""


class NotFound(RecipeError):
    pass


# --- where -------------------------------------------------------------------------------------------


def default_dir(start: Path | None = None) -> Path:
    """`.opencode/recipes` in the nearest folder from `start` (default: here) up that has `.opencode`, below the home
    folder; else in `start` itself."""
    here = Path(start if start is not None else Path.cwd()).absolute()
    try:
        home = Path.home().absolute()
    except (OSError, RuntimeError):
        home = None
    for folder in (here, *here.parents):
        if home is not None and (folder == home or not folder.is_relative_to(home)):
            break
        if (folder / ".opencode").is_dir():
            return folder / ".opencode" / "recipes"
    return here / ".opencode" / "recipes"


def _is_link(path: Path) -> bool:
    try:
        return osfs.is_link(os.lstat(path))
    except FileNotFoundError:
        return False


def _folder(folder: Path, *, create: bool) -> bool:
    """Whether the recipe folder exists (made when `create`); RecipeError when it is a symlink or not a folder."""
    folder = Path(folder)
    if _is_link(folder):
        raise RecipeError(f"the recipe folder {folder} is a symlink; refused")
    if folder.exists():
        if not folder.is_dir():
            raise RecipeError(f"the recipe folder {folder} is not a folder")
        return True
    if not create:
        return False
    folder.mkdir(parents=True, exist_ok=True)
    if _is_link(folder) or not folder.is_dir():
        raise RecipeError(f"the recipe folder {folder} is not a plain folder; refused")
    return True


def _card_path(folder: Path, recipe_id) -> Path:
    if not isinstance(recipe_id, str) or not ID.fullmatch(recipe_id):
        raise RecipeError(f"{recipe_id!r} is not a recipe id: 2 to 64 lowercase letters, digits and '-', "
                          "starting with a letter or digit")
    return Path(folder) / f"{recipe_id}.md"


@contextlib.contextmanager
def _lock(folder: Path, *, writing: bool):
    """The folder's `.lock`: exclusive to write (folder and lock made when missing), shared to read (nothing made)."""
    if not _folder(folder, create=writing):
        yield False
        return
    path = Path(folder) / LOCK
    flags = (os.O_RDWR | os.O_CREAT) if writing else os.O_RDONLY
    try:
        fd = osfs.open(path, flags | osfs.O_NOFOLLOW | osfs.O_BINARY, 0o600)
    except FileNotFoundError:
        yield False
        return
    except OSError as exc:
        if _is_link(path):
            raise RecipeError(f"{path} is a symlink; refused") from None
        raise
    try:
        osfs.lock(fd, shared=not writing)
        yield True
    finally:
        osfs.close(fd)


def _read_text(path: Path) -> str:
    if _is_link(path):
        raise RecipeError(f"{path.name} is a symlink; refused")
    fd = osfs.open(path, os.O_RDONLY | osfs.O_NOFOLLOW | osfs.O_BINARY)
    with os.fdopen(fd, "rb") as stream:
        data = stream.read(CARD_MAX_BYTES + 1)
    if len(data) > CARD_MAX_BYTES:
        raise RecipeError(f"{path.name} is larger than {CARD_MAX_BYTES} bytes")
    return data.decode("utf-8")


def _fsync_folder(folder: Path) -> None:
    try:
        fd = osfs.open(folder, os.O_RDONLY | osfs.O_DIRECTORY)
    except OSError:
        return
    try:
        osfs.fsync(fd)
    except OSError:
        pass
    finally:
        osfs.close(fd)


def _write_atomic(folder: Path, name: str, text: str) -> None:
    """Write `folder/name` through a temporary file in the same folder: fsync, rename, fsync the folder."""
    target = Path(folder) / name
    if _is_link(target):
        raise RecipeError(f"{name} is a symlink; refused")
    fd, temporary = tempfile.mkstemp(dir=folder, prefix=".recipe-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(text.encode("utf-8"))
            stream.flush()
            osfs.fsync(stream.fileno())
        osfs.chmod(temporary, 0o644)
        osfs.replace(temporary, target)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
    _fsync_folder(Path(folder))


def _append_line(folder: Path, name: str, row: dict) -> None:
    path = Path(folder) / name
    if _is_link(path):
        raise RecipeError(f"{name} is a symlink; refused")
    line = (json.dumps(row, ensure_ascii=False, allow_nan=False, sort_keys=True) + "\n").encode("utf-8")
    fd = osfs.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | osfs.O_NOFOLLOW | osfs.O_BINARY, 0o644)
    try:
        os.write(fd, line)
        osfs.fsync(fd)
    finally:
        osfs.close(fd)


# --- validation --------------------------------------------------------------------------------------


def _text(value, what: str, *, limit: int = TEXT_MAX, required: bool = True) -> str:
    """One line of plain text: runs of whitespace become one space; no control characters, no leading '#'."""
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise RecipeError(f"{what} must be text")
    if any(ord(c) < 32 and c not in "\t\n\r" for c in value) or "\x7f" in value:
        raise RecipeError(f"{what} has a control character")
    clean = " ".join(value.split())
    if required and not clean:
        raise RecipeError(f"{what} is required")
    if len(clean) > limit:
        raise RecipeError(f"{what} is longer than {limit} characters")
    if clean.startswith("#"):
        raise RecipeError(f"{what} must not start with '#'")
    return clean


def _texts(values, what: str, *, minimum: int = 0) -> list[str]:
    if values is None:
        values = []
    if not isinstance(values, list):
        raise RecipeError(f"{what} must be a list")
    items = [_text(value, f"each of {what}") for value in values]
    if len(items) < minimum:
        raise RecipeError(f"{what}: at least {minimum} required")
    if len(items) > LIST_MAX:
        raise RecipeError(f"{what}: at most {LIST_MAX}")
    return items


def _split(values) -> list:
    """List items, each split at commas (`--tags a,b --tags c`)."""
    if values is None:
        return []
    if isinstance(values, str):
        values = [values]
    if not isinstance(values, list):
        return values  # left for the type check
    out = []
    for value in values:
        if isinstance(value, str):
            out.extend(part.strip() for part in value.split(",") if part.strip())
        else:
            out.append(value)
    return out


def _names(values, what: str, *, lower: bool = False) -> list[str]:
    values = _split(values)
    if not isinstance(values, list):
        raise RecipeError(f"{what} must be a list")
    out: list[str] = []
    for value in values:
        if not isinstance(value, str) or not NAME.fullmatch(value):
            raise RecipeError(f"{what}: {value!r} is not a plain name (letters, digits, '.', '_', '-'; at most 64)")
        value = value.lower() if lower else value
        if value not in out:
            out.append(value)
    if len(out) > NAMES_MAX:
        raise RecipeError(f"{what}: at most {NAMES_MAX}")
    return out


def _refs(values, what: str) -> list[str]:
    values = _split(values)
    if not isinstance(values, list):
        raise RecipeError(f"{what} must be a list")
    out: list[str] = []
    for value in values:
        if not isinstance(value, str) or not REFERENCE.fullmatch(value):
            raise RecipeError(f"{what}: {value!r} is not an id (letters, digits and ._:#/@+-; at most 128)")
        if value not in out:
            out.append(value)
    if len(out) > REFS_MAX:
        raise RecipeError(f"{what}: at most {REFS_MAX}")
    return out


def _fingerprint(value) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise RecipeError("model_fingerprint must be text")
    clean = value.strip()
    if clean and not re.fullmatch(r"[\x21-\x7e]{1,%d}" % FINGERPRINT_MAX, clean):
        raise RecipeError(f"model_fingerprint must be printable, without spaces, at most {FINGERPRINT_MAX} characters")
    return clean


def _time(value, what: str, *, optional: bool = False):
    if value is None and optional:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise RecipeError(f"{what} must be a time in seconds")
    return value


def _usage(value) -> dict:
    value = {} if value is None else value
    if not isinstance(value, dict) or set(value) - set(USAGE_KEYS):
        raise RecipeError(f"usage must have only the counters {', '.join(USAGE_KEYS)}")
    out = {}
    for key in USAGE_KEYS:
        count = value.get(key, 0)
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise RecipeError(f"usage.{key} must be a whole number of zero or more")
        out[key] = count
    return out


def _history(value) -> list[dict]:
    value = [] if value is None else value
    if not isinstance(value, list):
        raise RecipeError("history must be a list")
    out = []
    for item in value[-HISTORY_MAX:]:
        if not isinstance(item, dict) or item.get("status") not in STATUSES:
            raise RecipeError("each history entry needs a status")
        out.append({"time": _time(item.get("time"), "history time"), "status": item["status"],
                    "note": _text(item.get("note", ""), "history note", limit=NOTE_MAX, required=False)})
    return out


def validate(card) -> dict:
    """The card in canonical form, or RecipeError naming the first problem."""
    if not isinstance(card, dict):
        raise RecipeError("a recipe is an object")
    unknown = set(card) - set(FRONT_KEYS) - set(BODY_KEYS)
    if unknown:
        raise RecipeError(f"unknown recipe fields: {', '.join(sorted(unknown))}")
    recipe_id = card.get("id")
    _card_path(Path("."), recipe_id)
    status = card.get("status")
    if status not in STATUSES:
        raise RecipeError(f"status must be one of {', '.join(STATUSES)}")
    scope = card.get("applicability") or {}
    if not isinstance(scope, dict) or set(scope) - {"roles", "presets", "tags"}:
        raise RecipeError("applicability has only roles, presets and tags")
    applicability = {"roles": _names(scope.get("roles"), "roles"), "presets": _names(scope.get("presets"), "presets"),
                     "tags": _names(scope.get("tags"), "tags", lower=True)}
    if not applicability["roles"] and not applicability["tags"]:
        raise RecipeError("a recipe needs at least one tag or role: a recipe for every task is not scoped")
    out = {
        "id": recipe_id,
        "title": _text(card.get("title"), "title", limit=TITLE_MAX),
        "status": status,
        "applicability": applicability,
        "prerequisites": _texts(card.get("prerequisites"), "prerequisites"),
        "steps": _texts(card.get("steps"), "steps", minimum=1),
        "check": _text(card.get("check"), "check"),
        "stop_condition": _text(card.get("stop_condition"), "stop_condition"),
        "counterexample": _text(card.get("counterexample"), "counterexample"),
        "evidence_ids": _refs(card.get("evidence_ids"), "evidence_ids"),
        "counterevidence_ids": _refs(card.get("counterevidence_ids"), "counterevidence_ids"),
        "model_fingerprint": _fingerprint(card.get("model_fingerprint")),
        "created": _time(card.get("created"), "created"),
        "updated": _time(card.get("updated"), "updated"),
        "approved_at": _time(card.get("approved_at"), "approved_at", optional=True),
        "usage": _usage(card.get("usage")),
        "superseded_by": card.get("superseded_by"),
        "history": _history(card.get("history")),
    }
    if out["status"] == "active" and out["approved_at"] is None:
        raise RecipeError("an active recipe needs approved_at: approve it with `agentgraph recipe approve ID`")
    if out["superseded_by"] is not None:
        _card_path(Path("."), out["superseded_by"])
        if out["superseded_by"] == recipe_id:
            raise RecipeError("a recipe cannot supersede itself")
    if out["status"] == "superseded" and out["superseded_by"] is None:
        raise RecipeError("a superseded recipe names the recipe that replaced it (superseded_by)")
    return out


# --- the card as text --------------------------------------------------------------------------------


def render(card: dict) -> str:
    card = validate(card)
    # one key a line: still one JSON object, easier to read and to diff than one value a line
    keys = [f"  {json.dumps(key)}: {json.dumps(card[key], ensure_ascii=False, allow_nan=False)}" for key in FRONT_KEYS]
    lines = ["---", "{", ",\n".join(keys), "}", "---", f"# {card['title']}", ""]
    for field, heading in SECTIONS.items():
        lines.append(f"## {heading}")
        lines.append("")
        if field == "prerequisites":
            lines.extend([f"- {item}" for item in card[field]] or ["None."])
        elif field == "steps":
            lines.extend(f"{number}. {item}" for number, item in enumerate(card[field], 1))
        else:
            lines.append(card[field])
        lines.append("")
    return "\n".join(lines)


def parse(text: str, expected_id: str | None = None) -> dict:
    """A card from its text, validated; `expected_id` is the file name's id."""
    lines = text.replace("\r\n", "\n").split("\n")
    if not lines or lines[0].strip() != "---":
        raise RecipeError("a card starts with a '---' line")
    try:
        end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
    except StopIteration:
        raise RecipeError("the card's frontmatter has no closing '---' line") from None
    try:
        front = json.loads("\n".join(lines[1:end]))
    except ValueError as exc:
        raise RecipeError(f"the card's frontmatter is not JSON: {exc}") from None
    if not isinstance(front, dict):
        raise RecipeError("the card's frontmatter is an object")
    misplaced = set(front) & set(BODY_KEYS)
    if misplaced:
        raise RecipeError(f"{', '.join(sorted(misplaced))} belong in the card's body, not its frontmatter")
    title, current, sections = None, None, {}
    for raw in lines[end + 1:]:
        line = raw.rstrip()
        if line.startswith("## "):
            field = HEADINGS.get(line[3:].strip().lower())
            if field is None:
                raise RecipeError(f"unknown section {line[3:].strip()!r}; the sections are {', '.join(SECTIONS.values())}")
            if field in sections:
                raise RecipeError(f"section {SECTIONS[field]!r} appears twice")
            current, sections[field] = field, []
        elif current is None:
            if line.startswith("# ") and title is None:
                title = line[2:].strip()
            elif line.strip():
                raise RecipeError(f"text outside a section: {line.strip()[:60]!r}")
        else:
            sections[current].append(line)
    body: dict = {"title": title}
    for field in SECTIONS:
        content = sections.get(field, [])
        if field in LISTS:
            items: list[str] = []
            for line in content:
                stripped = line.strip()
                if not stripped:
                    continue
                found = ITEM.fullmatch(stripped)
                if found:
                    items.append(found.group(1))
                elif items:
                    items[-1] += " " + stripped
                elif stripped.lower() not in ("none", "none.", "(none)"):
                    raise RecipeError(f"section {SECTIONS[field]!r}: text before the first list item")
            body[field] = items
        else:
            body[field] = " ".join(line.strip() for line in content if line.strip())
    card = validate({**front, **body})
    if expected_id is not None and card["id"] != expected_id:
        raise RecipeError(f"the card's id {card['id']!r} is not its file name's {expected_id!r}")
    return card


# --- reading and writing cards -----------------------------------------------------------------------


def _load(folder: Path, recipe_id: str) -> dict:
    path = _card_path(folder, recipe_id)
    try:
        text = _read_text(path)
    except FileNotFoundError:
        raise NotFound(f"no recipe {recipe_id}") from None
    except (OSError, UnicodeDecodeError) as exc:
        raise RecipeError(f"recipe {recipe_id} cannot be read: {exc}") from None
    try:
        return parse(text, recipe_id)
    except RecipeError as exc:
        raise RecipeError(f"recipe {recipe_id} is damaged: {exc}") from None


def _scan(folder: Path) -> tuple[list[dict], list[dict]]:
    """(cards sorted by id, problems: {"file", "error"})."""
    if not _folder(folder, create=False):
        return [], []
    cards, problems = [], []
    for name in sorted(os.listdir(folder)):
        if not name.endswith(".md") or name == INDEX or name.startswith("."):
            continue
        stem = name[:-3]
        if not ID.fullmatch(stem):
            problems.append({"file": name, "error": "not a recipe id"})
            continue
        try:
            cards.append(_load(folder, stem))
        except RecipeError as exc:
            problems.append({"file": name, "error": str(exc)})
    return cards, problems


def _scope_text(card: dict) -> str:
    scope = card["applicability"]
    parts = [f"{key[0]}:{','.join(scope[key])}" for key in ("tags", "roles", "presets") if scope[key]]
    return " ".join(parts)


def index_text(cards: list[dict], problems: list[dict] | None = None) -> str:
    lines = ["# Recipes",
             "<!-- generated by `agentgraph recipe`; do not edit. One line a recipe: id [status] t:tags r:roles "
             "p:presets: title. The card is <id>.md; `agentgraph recipe match` returns active recipes only. -->"]
    lines += [f"- {card['id']} [{card['status']}] {_scope_text(card)}: {card['title']}" for card in cards]
    lines += [f"- {item['file']} [unreadable]" for item in problems or []]
    return "\n".join(lines) + "\n"


def _save(folder: Path, card: dict, *, reindex: bool = True) -> dict:
    card = validate(card)
    _write_atomic(folder, f"{card['id']}.md", render(card))
    if reindex:
        rebuild_index(folder)
    return card


def rebuild_index(folder: Path) -> str:
    """Rewrite INDEX.md from the cards (the caller holds the write lock)."""
    cards, problems = _scan(folder)
    text = index_text(cards, problems)
    _write_atomic(folder, INDEX, text)
    return text


def _now(now: float | None) -> float:
    return time.time() if now is None else now


def _move(card: dict, status: str, note: str, now: float) -> None:
    card["status"] = status
    card["updated"] = now
    card["history"] = [*card.get("history", []), {"time": now, "status": status,
                                                  "note": _text(note, "note", limit=NOTE_MAX, required=False)}][-HISTORY_MAX:]


def current_fingerprint(explicit: str | None = None) -> str:
    """`explicit` when given; else the models in use (`agentgraph.models`: preset and agent-to-model hash) as
    `PRESET:HASH`; else "" (unknown)."""
    if explicit is not None:
        return _fingerprint(explicit)
    try:
        from . import models, outputs
        found = models.today(outputs.edit_home())
    except Exception:  # noqa: BLE001 - no baseline, no preset, unreadable files: unknown
        return ""
    return f"{found['preset']}:{found['hash']}" if isinstance(found, dict) and models.valid(found) else ""


def _approve_fields(card: dict, fingerprint: str | None, note: str, now: float) -> None:
    if not card["evidence_ids"]:
        raise RecipeError("approval needs at least one evidence id (the task, run, feedback or case it came from)")
    card["approved_at"] = now
    card["model_fingerprint"] = current_fingerprint(fingerprint)
    _move(card, "active", note or "approved", now)


# --- operations --------------------------------------------------------------------------------------


def add(folder: Path, *, recipe_id: str, title: str, tags=None, roles=None, presets=None, prerequisites=None,
        steps=None, check: str = "", stop_condition: str = "", counterexample: str = "", evidence_ids=None,
        approve: bool = False, model_fingerprint: str | None = None, now: float | None = None) -> dict:
    """Write a new card: a `draft`, or `active` when `approve` (the user's explicit approval)."""
    now = _now(now)
    card = {"id": recipe_id, "title": title, "status": "draft",
            "applicability": {"roles": roles or [], "presets": presets or [], "tags": tags or []},
            "prerequisites": prerequisites or [], "steps": steps or [], "check": check,
            "stop_condition": stop_condition, "counterexample": counterexample,
            "evidence_ids": evidence_ids or [], "counterevidence_ids": [],
            "model_fingerprint": _fingerprint(model_fingerprint), "created": now, "updated": now,
            "approved_at": None, "usage": {}, "superseded_by": None,
            "history": [{"time": now, "status": "draft", "note": "drafted"}]}
    card = validate(card)
    if approve:
        _approve_fields(card, model_fingerprint, "approved when added", now)
    path = _card_path(folder, recipe_id)
    with _lock(folder, writing=True):
        if os.path.lexists(path):
            raise RecipeError(f"recipe {recipe_id} already exists")
        return _save(folder, card)


def approve(folder: Path, recipe_id: str, *, model_fingerprint: str | None = None, note: str = "",
            now: float | None = None) -> dict:
    """`draft` or `needs_recheck` -> `active`: sets approved_at and refreshes the model fingerprint."""
    now = _now(now)
    with _lock(folder, writing=True):
        card = _load(folder, recipe_id)
        if card["status"] not in ("draft", "needs_recheck"):
            raise RecipeError(f"recipe {recipe_id} is {card['status']}; only a draft or a needs_recheck recipe is approved")
        _approve_fields(card, model_fingerprint, note, now)
        return _save(folder, card)


def list_recipes(folder: Path, status: str | None = None) -> tuple[list[dict], list[dict]]:
    if status is not None and status not in STATUSES:
        raise RecipeError(f"status must be one of {', '.join(STATUSES)}")
    with _lock(folder, writing=False):
        cards, problems = _scan(folder)
    return [card for card in cards if status is None or card["status"] == status], problems


def show(folder: Path, recipe_id: str) -> dict:
    with _lock(folder, writing=False):
        return _load(folder, recipe_id)


def _score(card: dict, role: str | None, preset: str | None, tags: list[str]) -> tuple[int, dict] | None:
    """(score, what matched) when the card applies, else None. Every dimension both the query and the card name must
    agree (the role is one of its roles, the preset one of its presets, a tag in common); at least one must."""
    scope = card["applicability"]
    matched: dict = {}
    score = 0
    if role is not None and scope["roles"]:
        if role not in scope["roles"]:
            return None
        matched["role"], score = role, score + 2
    if preset is not None and scope["presets"]:
        if preset not in scope["presets"]:
            return None
        matched["preset"], score = preset, score + 1
    if tags and scope["tags"]:
        common = [tag for tag in scope["tags"] if tag in tags]
        if not common:
            return None
        matched["tags"], score = common, score + 2 * len(common)
    return (score, matched) if matched else None


def match(folder: Path, *, role: str | None = None, preset: str | None = None, tags=None,
          limit: int = DEFAULT_LIMIT, record_surfaced: bool = False, now: float | None = None) -> tuple[list[dict], list[dict]]:
    """Active recipes that apply, best first: [{"id", "title", "score", "matched", "path"}], and the problems."""
    role = _names([role], "role")[0] if role is not None else None
    preset = _names([preset], "preset")[0] if preset is not None else None
    tags = _names(tags, "tags", lower=True)
    if role is None and preset is None and not tags:
        raise RecipeError("match needs --role, --preset or --tags: an unscoped match would surface every recipe")
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise RecipeError("limit must be 1 or more")
    with _lock(folder, writing=record_surfaced):
        cards, problems = _scan(folder)
        found = []
        for card in cards:
            if card["status"] != "active":
                continue
            scored = _score(card, role, preset, tags)
            if scored is not None:
                found.append((scored[0], card, scored[1]))
        found.sort(key=lambda item: (-item[0], item[1]["id"]))
        found = found[:limit]
        if record_surfaced and found:
            now = _now(now)
            for _score_value, card, _matched in found:
                _count(folder, card, "surfaced", None, "match", None, now)
                _save(folder, card, reindex=False)
            rebuild_index(folder)
    return [{"id": card["id"], "title": card["title"], "score": score, "matched": matched,
             "path": str(_card_path(folder, card["id"]))} for score, card, matched in found], problems


def _count(folder: Path, card: dict, stage: str, outcome: str | None, note: str, ref: str | None, now: float) -> None:
    card["usage"][stage] += 1
    if outcome in ("helped", "hurt"):
        card["usage"][outcome] += 1
    card["updated"] = now
    row = {"time": now, "id": card["id"], "stage": stage, "outcome": outcome, "status": card["status"],
           "note": _text(note, "note", limit=NOTE_MAX, required=False)}
    if ref is not None:
        row["ref"] = ref
    _append_line(folder, USAGE_LOG, row)


def record_use(folder: Path, recipe_id: str, stage: str, *, outcome: str | None = None, note: str = "",
               ref: str | None = None, now: float | None = None) -> dict:
    """Count one use: the stage (surfaced, loaded, followed) and, when given, the outcome (helped, hurt, neutral).
    `ref` (a task or run id) is added to the evidence when it helped and to the counterevidence when it hurt."""
    if stage not in STAGES:
        raise RecipeError(f"stage must be one of {', '.join(STAGES)}")
    if outcome is not None and outcome not in OUTCOMES:
        raise RecipeError(f"outcome must be one of {', '.join(OUTCOMES)}")
    ref = _refs([ref], "ref")[0] if ref is not None else None
    note = _text(note, "note", limit=NOTE_MAX, required=False)
    now = _now(now)
    with _lock(folder, writing=True):
        card = _load(folder, recipe_id)
        if ref is not None and outcome in ("helped", "hurt"):
            key = "evidence_ids" if outcome == "helped" else "counterevidence_ids"
            if ref not in card[key]:
                card[key] = [*card[key], ref][-REFS_MAX:]
        _count(folder, card, stage, outcome, note, ref, now)
        return _save(folder, card)


def check_drift(folder: Path, *, model_fingerprint: str | None = None, now: float | None = None) -> dict:
    """Mark `needs_recheck` every active recipe whose stored fingerprint differs from today's.
    {"current", "flagged": [ids], "unpinned": [active ids with no stored fingerprint, left as they are]}"""
    current = current_fingerprint(model_fingerprint)
    if not current:
        raise RecipeError("no current model fingerprint (no models baseline found); pass --model-fingerprint FP")
    now = _now(now)
    flagged, unpinned = [], []
    with _lock(folder, writing=True):
        cards, _problems = _scan(folder)
        for card in cards:
            if card["status"] != "active":
                continue
            if not card["model_fingerprint"]:
                unpinned.append(card["id"])
            elif card["model_fingerprint"] != current:
                _move(card, "needs_recheck", "model fingerprint changed", now)
                _save(folder, card, reindex=False)
                flagged.append(card["id"])
        if flagged:
            rebuild_index(folder)
    return {"current": current, "flagged": flagged, "unpinned": unpinned}


def retire(folder: Path, recipe_id: str, *, superseded_by: str | None = None, reason: str = "",
           now: float | None = None) -> dict:
    """`retired`, or `superseded` by another recipe; the card and its history stay."""
    now = _now(now)
    reason = _text(reason, "reason", limit=NOTE_MAX, required=False)
    with _lock(folder, writing=True):
        card = _load(folder, recipe_id)
        if card["status"] in ("retired", "superseded"):
            raise RecipeError(f"recipe {recipe_id} is already {card['status']}")
        if superseded_by is not None:
            if superseded_by == recipe_id:
                raise RecipeError("a recipe cannot supersede itself")
            _load(folder, superseded_by)  # must exist
            card["superseded_by"] = superseded_by
            _move(card, "superseded", reason or f"superseded by {superseded_by}", now)
        else:
            _move(card, "retired", reason or "retired", now)
        return _save(folder, card)


# --- the command -------------------------------------------------------------------------------------


def _line(card: dict) -> str:
    return f"{card['id']}  [{card['status']}]  {_scope_text(card)}  {card['title']}"


def _usage_text(card: dict) -> str:
    return " ".join(f"{key} {card['usage'][key]}" for key in USAGE_KEYS)


def _parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--dir", type=Path, help="recipe folder (default: .opencode/recipes in the project)")
    common.add_argument("--json", action="store_true", help="print JSON")
    parser = argparse.ArgumentParser(prog="agentgraph recipe", description="Scoped procedural recipes: drafted, "
                                     "approved by the user, matched by role, preset and tags (docs/RECIPES.md).")
    commands = parser.add_subparsers(dest="command", required=True)
    add_parser = commands.add_parser("add", parents=[common], help="write a recipe card (a draft unless --approve)")
    add_parser.add_argument("--id", required=True, help="slug: 2 to 64 lowercase letters, digits and '-'")
    add_parser.add_argument("--title", required=True)
    add_parser.add_argument("--tags", action="append", help="tags it applies to (comma-separated, repeatable)")
    add_parser.add_argument("--roles", action="append", help="agent roles it applies to")
    add_parser.add_argument("--presets", action="append", help="presets it applies to")
    add_parser.add_argument("--prereq", action="append", help="a condition before applying (repeatable)")
    add_parser.add_argument("--step", action="append", help="one procedural step, in order (repeatable)")
    add_parser.add_argument("--check", help="the exact verification command or criterion")
    add_parser.add_argument("--stop", help="when to stop and escalate instead of looping")
    add_parser.add_argument("--counterexample", help="when NOT to use this recipe")
    add_parser.add_argument("--evidence", action="append", help="originating task, run, feedback or case id (repeatable)")
    add_parser.add_argument("--approve", action="store_true", help="the user approves it now: written as active")
    add_parser.add_argument("--model-fingerprint", help="the models it was verified with (default: the models in use)")
    approve_parser = commands.add_parser("approve", parents=[common], help="draft or needs_recheck -> active")
    approve_parser.add_argument("recipe_id", metavar="ID")
    approve_parser.add_argument("--model-fingerprint")
    approve_parser.add_argument("--note", default="")
    list_parser = commands.add_parser("list", parents=[common], help="every recipe, one line each")
    list_parser.add_argument("--status", choices=STATUSES)
    show_parser = commands.add_parser("show", parents=[common], help="one recipe card")
    show_parser.add_argument("recipe_id", metavar="ID")
    match_parser = commands.add_parser("match", parents=[common], help="active recipes that apply, best first")
    match_parser.add_argument("--role")
    match_parser.add_argument("--preset")
    match_parser.add_argument("--tags", action="append", help="comma-separated, repeatable")
    match_parser.add_argument("--limit", type=int, default=DEFAULT_LIMIT)
    match_parser.add_argument("--record-surfaced", action="store_true", help="count each returned recipe as surfaced")
    use_parser = commands.add_parser("record-use", parents=[common], help="count one use of a recipe")
    use_parser.add_argument("recipe_id", metavar="ID")
    use_parser.add_argument("--stage", required=True, choices=STAGES)
    use_parser.add_argument("--outcome", choices=OUTCOMES)
    use_parser.add_argument("--note", default="")
    use_parser.add_argument("--ref", help="the task or run id: evidence when it helped, counterevidence when it hurt")
    drift_parser = commands.add_parser("check-drift", parents=[common], help="flag active recipes whose models changed")
    drift_parser.add_argument("--model-fingerprint")
    retire_parser = commands.add_parser("retire", parents=[common], help="retire or supersede a recipe (kept)")
    retire_parser.add_argument("recipe_id", metavar="ID")
    retire_parser.add_argument("--superseded-by", metavar="OTHER")
    retire_parser.add_argument("--reason", default="")
    return parser


def _print_problems(problems: list[dict]) -> None:
    for item in problems:
        print(f"recipe: skipped {item['file']}: {item['error']}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    osfs.utf8_stdout()
    args = _parser().parse_args(argv)
    folder = args.dir if args.dir is not None else default_dir()
    as_json = args.json

    def emit(data, text: str) -> None:
        print(json.dumps(data, ensure_ascii=False, allow_nan=False) if as_json else text)

    try:
        if args.command == "add":
            card = add(folder, recipe_id=args.id, title=args.title, tags=args.tags, roles=args.roles,
                       presets=args.presets, prerequisites=args.prereq, steps=args.step, check=args.check,
                       stop_condition=args.stop, counterexample=args.counterexample, evidence_ids=args.evidence,
                       approve=args.approve, model_fingerprint=args.model_fingerprint)
            emit(card, f"added recipe {card['id']} ({card['status']})"
                 + ("" if card["status"] == "active" else f"; approve it with: agentgraph recipe approve {card['id']}"))
        elif args.command == "approve":
            card = approve(folder, args.recipe_id, model_fingerprint=args.model_fingerprint, note=args.note)
            emit(card, f"approved recipe {card['id']} (active)")
        elif args.command == "list":
            cards, problems = list_recipes(folder, args.status)
            if as_json:
                emit({"recipes": cards, "problems": problems}, "")
            else:
                _print_problems(problems)
                print("\n".join(_line(card) for card in cards) if cards else "no recipes")
        elif args.command == "show":
            card = show(folder, args.recipe_id)
            emit(card, render(card).rstrip("\n") + f"\n\nusage: {_usage_text(card)}")
        elif args.command == "match":
            found, problems = match(folder, role=args.role, preset=args.preset, tags=args.tags, limit=args.limit,
                                    record_surfaced=args.record_surfaced)
            if as_json:
                emit({"matches": found, "problems": problems}, "")
            else:
                _print_problems(problems)
                if not found:
                    print("no active recipe applies")
                for item in found:
                    print(f"{item['id']}  score {item['score']}  {item['title']}  ({item['path']})")
        elif args.command == "record-use":
            card = record_use(folder, args.recipe_id, args.stage, outcome=args.outcome, note=args.note, ref=args.ref)
            emit(card, f"recipe {card['id']}: {_usage_text(card)}")
        elif args.command == "check-drift":
            result = check_drift(folder, model_fingerprint=args.model_fingerprint)
            emit(result, (f"needs_recheck: {', '.join(result['flagged'])}" if result["flagged"] else "no recipe drifted")
                 + (f"\nno stored fingerprint (left active): {', '.join(result['unpinned'])}" if result["unpinned"] else ""))
        else:
            card = retire(folder, args.recipe_id, superseded_by=args.superseded_by, reason=args.reason)
            emit(card, f"recipe {card['id']} is {card['status']}"
                 + (f" (by {card['superseded_by']})" if card["superseded_by"] else ""))
    except (RecipeError, OSError, UnicodeError) as exc:
        print(f"recipe: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
