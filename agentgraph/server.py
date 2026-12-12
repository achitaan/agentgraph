"""Serve the agentgraph web view on localhost."""
from __future__ import annotations

import argparse
import dataclasses
import hashlib
import json
import os
import re
import signal
import socket
import socketserver
import stat
import sys
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote

from . import (agentfiles, blocksapi, chatfeed, filesview, flowcommands, flowrun, improve, loopapi, mcpview, mode as modefile, osfs, outputs, roster, setups, sidechat,
               skillfiles, skillset, spend, structure, teams)
from .demo import demo_activity, demo_flows, demo_loop_reads, demo_loops, demo_files, demo_mode, demo_run, demo_setup, demo_sidechat, demo_snapshot, demo_spend
from .snapshot_json import (clock_of, ledger_home, learning_document, live_activity, live_loop_reads, load_structure,
                            skills_document, snapshot_document, without_clock)
from .sources import DB_PATH, ORCHESTRATION_GRAPH_DIR, StampCache, build_snapshot, find_graph_dir, use_cache
from .view import compact_graph

_HOST = "127.0.0.1"
_FLOW_PATH = "/api/structure/flow"
_SKILLS_PATH = "/api/skills"
_SKILLS_BODY_LIMIT = 4096
_ASCII_PATH = "/api/ascii"  # GET only: the compact live graph as plain text (view.compact_graph)
_CHAT_PATH = "/api/chat"  # GET only: one session's recent chat (agentgraph.chatfeed), a session of the shown tree only
_ROSTER_PATH = "/api/roster"
_ROSTER_BODY_LIMIT = 131072  # a prompt of 8000 characters, each up to 12 bytes as escaped JSON, and the rest
_SKILLFILE_PATH = "/api/skillfile"
_SKILLFILE_BODY_LIMIT = 12 * 200_000 + 16384  # a skill's text of 200000 characters as escaped JSON
_TEAM_PATH = "/api/structure/team"
_TEAM_BODY_LIMIT = 32768  # as a flow: an instruction of 2000 characters
_OUTPUT_PATH = "/api/output"  # a step's output: read, diff, write (undoable), restore (agentgraph.outputs)
_OUTPUT_BODY_LIMIT = 12 * outputs.TEXT_LIMIT + 16384  # an output's text as escaped JSON
_SETUP_PATH = "/api/setup"  # the default preset and saved setups: switch, save, restore, undo, remove (agentgraph.setups)
_SETUP_BODY_LIMIT = 4096
_MODE_PATH = "/api/mode"  # Auto / Ask execution mode: show or set (agentgraph.mode)
_MODE_BODY_LIMIT = 1024
_FILES_PATH = "/api/files"  # read-only: list a folder or read a text file of the toolkit or the project (agentgraph.filesview)
_FILES_BODY_LIMIT = 4096
_SPEND_PATH = "/api/spend"  # the project's spend limit: set or remove (agentgraph.spend)
_SPEND_BODY_LIMIT = 4096
_IMPROVE_PATH = "/api/improve"  # improvement proposals: GET list or one, POST approve|reject|reopen|revert (agentgraph.improve; approve and revert carry `confirm`)
_IMPROVE_BODY_LIMIT = 4096
_LOOPS_PATH = "/api/loops"  # GET only: every drawn flow with its saved loop, and the newest runs (agentgraph.loopapi)
_LOOP_RUN_PATH = "/api/loop/run"  # GET only: one run with every attempt
_LOOP_PATH = "/api/loop"  # POST: save|remove a flow's loop, start|cancel a run
_LOOP_BODY_LIMIT = 12 * 20000 + 16384  # a goal of 20000 characters (or a check command) as escaped JSON, and the rest
_BLOCKS_PATH = "/api/blocks"  # GET: every flow with its saved blocks, and the newest runs; POST: save|remove|init blocks, start|cancel a run (agentgraph.blocksapi)
_BLOCKS_RUN_PATH = "/api/blocks/run"  # GET only: one blocks run with every step
_BLOCKS_BODY_LIMIT = 12 * 20000 + 262144  # a goal as escaped JSON, and a body of blocks
_POSTS = (_FLOW_PATH, _SKILLS_PATH, _ROSTER_PATH, _SKILLFILE_PATH, _TEAM_PATH, _OUTPUT_PATH, _SETUP_PATH, _SPEND_PATH,
          _LOOP_PATH, _MODE_PATH, _FILES_PATH)
_LOOPBACK = frozenset({"127.0.0.1", "::1"})
_FLOW_BODY_LIMIT = 32768  # an instruction of 2000 characters, each up to 12 bytes as escaped JSON (and a goal of 4000)
# A write from a view that has not seen a later change (stale-contract.md): every op that names an existing thing
# takes an optional "expect", the `rev` the view was showing; a stale one changes nothing and answers 409 with
# {"error", "rev"}, the current rev. Without "expect" an op works as it always did.
_STALE = (agentfiles.StaleError, structure.StaleError)


def _expect_ok(request: dict) -> bool:
    """A request's "expect", when it has one, looks like a rev (agentfiles.expect_ok: 16 lowercase hex digits).
    Anything else (empty, blank, null, another shape) is bad input (400), never taken as no "expect" and never
    compared; the command lines and the Desktop plugin refuse it alike."""
    return "expect" not in request or (request["expect"] is not None and agentfiles.expect_ok(request["expect"]))
_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".svg": "image/svg+xml",
}


CLOCK_HEADER = "X-Agentgraph-Clock"
_ENTITY_TAG = re.compile(r'(?:W/)?"[^"]*"|\*')


def _document_tag(document: dict) -> str:
    """The validator of a snapshot: the hash of the document with its clock fields left out (snapshot_json.CLOCK_FIELDS),
    a weak one (`W/"<hex>"`: the same document, not the same bytes: the clock fields differ). Equal tags mean documents
    equal apart from those fields; a `304` sends their current values."""
    data = json.dumps(without_clock(document), allow_nan=False).encode("utf-8")
    return 'W/"' + hashlib.sha256(data).hexdigest() + '"'


def _clock_header(document: dict) -> str:
    """The current clock fields as compact JSON, ASCII only (anything else escaped), for `X-Agentgraph-Clock`."""
    return json.dumps(clock_of(document), allow_nan=False, ensure_ascii=True, separators=(",", ":"))


def _tag_matches(header_values: list[str], tag: str) -> bool:
    """Whether an `If-None-Match` (every header line; entity tags, compared weakly: with or without `W/`, or `*`)
    names `tag`, the tag of the document that would be sent."""
    tag = tag.removeprefix("W/")
    return any(found == "*" or found.removeprefix("W/") == tag
               for value in header_values for found in _ENTITY_TAG.findall(value))


def _read_static(directory: Path, filename: str) -> bytes:
    # Refuse symlinks without a check/open race. Nonblocking open also avoids
    # waiting on a named pipe; only regular files can be served.
    root = osfs.open(directory, os.O_RDONLY | osfs.O_DIRECTORY | osfs.O_NOFOLLOW)
    try:
        fd = osfs.open(filename, os.O_RDONLY | osfs.O_NOFOLLOW | osfs.O_NONBLOCK, dir_fd=root)
        try:
            if not stat.S_ISREG(osfs.fstat(fd).st_mode):
                raise OSError("not a regular file")
            with open(fd, "rb", closefd=False) as stream:
                return stream.read()
        finally:
            osfs.close(fd)
    finally:
        osfs.close(root)


def make_server(
    port: int, *, demo: bool = False, graph_dir: Path | None = None,
    session: str | None = None, cwd: Path | None = None, web_dir: Path | None = None,
    structure_dir: Path | None = None, skills_config: Path | None = None, skills_map: Path | None = None,
    skills_backups: Path | None = None, skills_profiles: Path | None = None,
    skills_dir: Path | None = None, skills_bundled: list[Path] | None = None, agents_dir: Path | None = None,
    opencode_dir: Path | None = None, ledger_root: Path | None = None, commands_dir: Path | None = None,
    sessions_db: Path | None = None, setups_dir: Path | None = None, improve_config_root: Path | None = None,
    loops_project: Path | None = None, loop_scratch: Path | None = None, loop_executor_spec: dict | None = None,
    mode_file: Path | None = None, toolkit_dir: Path | None = None,
) -> ThreadingHTTPServer:
    """Bind a server; the caller is responsible for running and closing it.
    `structure_dir` is the folder `POST /api/structure/flow` edits (default: the
    orchestration's own `structure/`). `POST /api/skills` edits `skills_config`
    (the plugin's preset file) and `skills_map` (SKILLS.md), backs up into
    `skills_backups` and reads `skills_profiles`; each defaults to skillset's own. `POST /api/roster` adds,
    removes and restores agents in those files and the structure folder (`agents_dir`: OpenCode's agents folder,
    read only). `POST /api/skillfile` reads and edits the skill files in `skills_dir` (`skills_bundled`: where
    plugins keep the skills they bundle, read only). `POST /api/structure/team` edits the groups in
    `structure_dir`. A snapshot reads `opencode.json` from `opencode_dir` (and the models catalogue only for the
    real folder) and the ledger (`memory-<preset>`) from `ledger_root`; each defaults to the real one. A flow's
    command is written into `commands_dir` (default: OpenCode's commands folder). The sessions come from
    `sessions_db` (default: OpenCode's database), and so do the costs in each flow's `stats`. `POST /api/setup`
    switches the default preset in `skills_config` and saves, restores and removes setups in `setups_dir` (default:
    the orchestration's `setups/`) over the same files, folders and `skills_backups`. `/api/improve` lists, shows,
    approves, rejects and reverts improvement proposals (agentgraph.improve) in the ledger home `ledger_root` gives
    (as `/api/output`'s edit log) and edits files in `improve_config_root` (default: `opencode_dir`, else OpenCode's
    config folder). `/api/loops`, `/api/loop/run` and `/api/loop` (agentgraph.loopapi) save a flow's loop in
    `structure_dir` and start, list, read and cancel its runs under `<loops_project>/.opencode/loops` (default: `cwd`, else
    the current folder); `loop_scratch` (a scratch config folder, default none) is what a started run uses instead of the
    live config, and `loop_executor_spec` (a looprun executor spec, for tests: the scripted one) replaces OpenCode."""
    paths = {"config": skills_config or skillset.CONFIG, "map_path": skills_map or skillset.MAP,
             "backups": skills_backups or skillset.BACKUPS, "profiles": skills_profiles or skillset.PROFILES}
    directory = (web_dir if web_dir is not None else Path(__file__).with_name("web")).resolve()
    structure_root = structure_dir if structure_dir is not None else roster.STRUCTURE_DIR  # what the writers use
    # A group change lets the leads start their members in the preset file: the orchestration's own groups go with
    # OpenCode's own file; another structure folder (a copy, a test) only with a preset file named for it.
    sync_leads = skills_config is not None or structure_dir is None
    # What the snapshot reads from files that rarely change (skills, agent files, the structure folder, the graphs, the
    # preset file) is kept here while the file is unchanged (sources.StampCache); one cache for this server, its own.
    read_cache = StampCache()
    EXPECT = "expect"  # a shape's fourth item: the op takes an optional "expect"

    class Handler(BaseHTTPRequestHandler):
        timeout = 10

        def log_message(self, format, *args):
            pass

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def parse_request(self):
            if not super().parse_request():
                return False
            port = self.server.server_port
            hosts = self.headers.get_all("Host", [])
            if len(hosts) != 1 or hosts[0] not in (f"{_HOST}:{port}", f"localhost:{port}"):
                # BaseHTTPRequestHandler treats a two-token request as HTTP/0.9,
                # which cannot supply Host and would otherwise suppress status and headers.
                if self.request_version == "HTTP/0.9":
                    self.request_version = "HTTP/1.0"
                self._drain_body()
                self.send_error(403)
                return False
            target = self.path.partition("?")[0]
            allowed = ("GET", "HEAD", "POST") if target in (_IMPROVE_PATH, _BLOCKS_PATH) else (
                ("POST",) if target in _POSTS else ("GET", "HEAD"))
            if self.command not in allowed:
                self._drain_body()
                self.send_response(405)
                self.send_header("Allow", ", ".join(allowed))
                self.send_header("Content-Length", "0")
                self.end_headers()
                return False
            return True

        def _drain_body(self, cap: int = 1 << 20):
            """Read and drop a request body the server is not going to use. The connection closes after the answer, and closing with
            request bytes unread makes Windows (and sometimes other systems) reset it, so the client fails before it reads the answer.
            Bounded: at most `cap` bytes, one second of waiting, and nothing for a body that is not announced by a Content-Length."""
            if getattr(self, "_body_drained", False):
                return
            self._body_drained = True
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except (TypeError, ValueError):
                return
            if length <= 0:
                return
            try:
                self.connection.settimeout(1.0)
                length = min(length, cap)
                deadline = time.monotonic() + 3.0
                while length > 0 and time.monotonic() < deadline:
                    chunk = self.rfile.read1(min(length, 65536))
                    if not chunk:
                        break
                    length -= len(chunk)
            except OSError:
                pass

        def _refuse(self, status: int, message: str):
            self._drain_body()
            self._reply(status, "application/json", json.dumps({"error": message}).encode("utf-8"))

        def _stale(self, exc):
            self._reply(409, "application/json", json.dumps({"error": str(exc), "rev": exc.rev}).encode("utf-8"))

        def _json_body(self, what: str, limit: int):
            """The request's JSON body, or None after refusing it. Only this page may change anything: a
            loopback client, a JSON body of bounded length, and an Origin (browsers always send one on a
            POST) that is this server's own. Checked before the body is read."""
            if self.client_address[0] not in _LOOPBACK:
                self._refuse(403, f"only a local client may change {what}")
                return None
            origins = self.headers.get_all("Origin", [])
            if origins and (len(origins) != 1 or origins[0] != "http://" + self.headers["Host"]):
                self._refuse(403, "the request did not come from this page")
                return None
            if self.headers.get_content_type() != "application/json" or len(self.headers.get_all("Content-Type", [])) != 1:
                self._refuse(415, "the body must be JSON")
                return None
            if self.headers.get("Transfer-Encoding"):
                self._refuse(411, "the body needs a Content-Length")
                return None
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                self._refuse(411, "the body needs a Content-Length")
                return None
            if not 0 < length <= limit:
                # Read what arrives of a body up to twice the limit first, while it keeps coming: closing with it
                # unread resets the connection, and the client may never see the answer.
                if limit < length <= 2 * limit:
                    self._drain_body(2 * limit)
                self._refuse(413, "the body is empty or too large")
                return None
            self._body_drained = True  # the body is read here
            try:
                return json.loads(self.rfile.read(length).decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                self._refuse(400, "the body is not valid JSON")
                return None

        def do_POST(self):
            target = self.path.partition("?")[0]
            handler = {_SKILLS_PATH: self._skills, _ROSTER_PATH: self._roster, _SKILLFILE_PATH: self._skillfile,
                       _TEAM_PATH: self._team, _OUTPUT_PATH: self._output, _SETUP_PATH: self._setup,
                       _SPEND_PATH: self._spend, _IMPROVE_PATH: self._improve_post, _LOOP_PATH: self._loop_post,
                       _BLOCKS_PATH: self._blocks_post, _MODE_PATH: self._mode, _FILES_PATH: self._files}.get(target)
            if handler is not None:
                handler()
                return
            request = self._json_body("the structure", _FLOW_BODY_LIMIT)
            if request is None:
                return
            optional = {"text", "name", "command"}
            shapes = {"text": {"op", "id", "text"}, "name": {"op", "id", "name"}, "command": {"op", "id", "on"},
                      "prompt": {"op", "id", "goal"}, "remove": {"op", "id"}}
            op = request.get("op") if isinstance(request, dict) else None
            valid = isinstance(op, str) and (
                (op == "add" and {"op", "path"} <= set(request) <= {"op", "path"} | optional)
                or (op in shapes and shapes[op] <= set(request) <= shapes[op] | {"expect"}))
            if valid:
                kinds = {"id": str, "text": str, "name": str, "goal": str, "path": list, "on": bool, "command": bool,
                         "expect": str}
                valid = all(isinstance(request[key], kinds[key]) for key in request if key in kinds) and _expect_ok(request)
            if not valid:
                self._refuse(400, 'expected {"op": "add", "path": [agents]} (and optional "text", "name", "command"), '
                                  '{"op": "text", "id": flow, "text": text}, {"op": "name", "id": flow, "name": name}, '
                                  '{"op": "command", "id": flow, "on": true|false}, {"op": "prompt", "id": flow, '
                                  '"goal": text} or {"op": "remove", "id": flow}; each but "add" with an optional "expect": rev')
                return
            if demo and op != "prompt":
                self._refuse(403, "the demo cannot change the structure")
                return
            expect = request.get("expect")
            try:
                answer: dict = {}
                if op == "prompt":
                    answer["text"] = structure.flow_prompt(request["id"], request["goal"], structure_dir, expect=expect)
                elif op == "add":
                    answer["flow"], notes = structure.add_flow(
                        request["path"], request.get("text"), structure_dir, name=request.get("name") or None,
                        command=request.get("command", False), commands_dir=commands_dir)
                    if notes:
                        answer["notes"] = notes
                elif op == "text":
                    answer["flow"] = structure.set_flow_text(request["id"], request["text"], structure_dir,
                                                             commands_dir=commands_dir, expect=expect)
                elif op == "name":
                    answer["flow"] = structure.set_flow_name(request["id"], request["name"], structure_dir,
                                                             commands_dir=commands_dir, expect=expect)
                elif op == "command":
                    answer["flow"] = flow = structure.set_flow_command(request["id"], request["on"], structure_dir,
                                                                       commands_dir=commands_dir, expect=expect)
                    answer["applies"] = flowcommands.applies(flow["name"], request["on"])
                    answer["live"] = flowcommands.LIVE
                else:
                    structure.remove_flow(request["id"], structure_dir, commands_dir=commands_dir, expect=expect)
                if op != "prompt":
                    answer["flows"] = structure.drawn_flows(structure_dir)
            except structure.StaleError as exc:
                self._stale(exc)
                return
            except structure.StructureError as exc:
                self._refuse(400, str(exc))
                return
            except OSError as exc:
                self._refuse(500, f"could not change the structure: {exc}")
                return
            self._reply(200, "application/json", json.dumps(answer).encode("utf-8"))

        def _skills(self):
            # {"agent", "skill", "on"} adds (on: true) or removes (on: false) one installed skill;
            # {"agent", "all": true} gives the agent every skill. Same refusals as the flow endpoint.
            request = self._json_body("skills", _SKILLS_BODY_LIMIT)
            if request is None:
                return
            keys = set(request) - {"expect"} if isinstance(request, dict) else None
            valid = (keys == {"agent", "skill", "on"} and isinstance(request["on"], bool)
                     and isinstance(request["skill"], str)) or (keys == {"agent", "all"} and request["all"] is True)
            if not valid or not isinstance(request["agent"], str) or not _expect_ok(request):
                self._refuse(400, 'expected {"agent": name, "skill": name, "on": true|false} or {"agent": name, "all": true}'
                                  ', each with an optional "expect": rev')
                return
            if demo:
                self._refuse(403, "the demo cannot change skills")
                return
            try:
                where = {**paths, "agents_dir": agents_dir or skillset.AGENTS_DIR, "skills_dir": skills_dir,
                         "structure": structure_root}
                expect = request.get("expect")
                if "all" in request:
                    result = skillset.set_all(request["agent"], expect=expect, **where)
                else:
                    result = (skillset.add if request["on"] else skillset.remove)(request["agent"], request["skill"],
                                                                                  expect=expect, **where)
                current = roster.agent_rev(request["agent"], config=paths["config"], map_path=paths["map_path"],
                                           agents_dir=where["agents_dir"], structure=structure_root)
            except agentfiles.StaleError as exc:
                self._stale(exc)
                return
            except skillset.SkillsetError as exc:
                self._refuse(400, str(exc))
                return
            except OSError as exc:
                self._refuse(500, f"could not change the skills: {exc}")
                return
            answer = {"agent": result["agent"], "skills": result["skills"], "warnings": result.get("warnings", []),
                      "changed": bool(result.get("changed")), "message": result.get("message", ""), "rev": current}
            self._reply(200, "application/json", json.dumps(answer).encode("utf-8"))

        def _request(self, what: str, limit: int, shapes: dict, expected: str):
            """The request when its body passes `_json_body` and its keys and types fit one of `shapes`
            ({op: (required keys, allowed keys, {key: types}[, EXPECT])}; with EXPECT the op also takes an optional
            "expect", text), else None after refusing it."""
            request = self._json_body(what, limit)
            if request is None:
                return None
            op = request.get("op") if isinstance(request, dict) else None
            shape = shapes.get(op) if isinstance(op, str) else None
            if (shape is None or not shape[0] <= set(request) <= shape[1] | ({"expect"} if shape[3:] else set())
                    or not all(isinstance(request[key], shape[2].get(key, str)) for key in request if key != "op")
                    or not _expect_ok(request)):
                self._refuse(400, "expected " + expected)
                return None
            if demo:
                self._refuse(403, f"the demo cannot change {what}")
                return None
            return request

        def _answer(self, call, *errors):
            """Run `call`; a stale write is a 409 with the current rev, a refusal (one of `errors`) a 400 with its
            message, a file error a 500."""
            try:
                answer = call()
            except _STALE as exc:
                self._stale(exc)
                return
            except errors as exc:
                self._refuse(400, str(exc))
                return
            except OSError as exc:
                self._refuse(500, f"could not make the change: {exc}")
                return
            self._reply(200, "application/json", json.dumps(answer).encode("utf-8"))

        def _roster(self):
            # Add an agent (an agent file, live at once; from a template, a copy or the fields given), read or
            # replace an added agent's instruction, rename an added agent with its flows, groups and path commands,
            # remove an agent with its flows and groups, or restore what a removal, a rename (or an instruction
            # change) took.
            names = lambda value: isinstance(value, list) and all(isinstance(item, str) for item in value)
            optional = (str, type(None))
            add_keys = {"op", "name", "model", "variant", "description", "prompt", "skills", "read_only", "copy_of",
                        "template"}
            types = {"model": optional, "variant": optional, "description": optional, "prompt": optional,
                     "copy_of": optional, "template": optional, "skills": (list, type(None)),
                     "read_only": (bool, type(None))}
            request = self._request("the agents", _ROSTER_BODY_LIMIT, {
                "add": ({"op", "name"}, add_keys, types), "remove": ({"op", "name"}, {"op", "name"}, {}, EXPECT),
                "restore": ({"op", "record"}, {"op", "record"}, {}), "read": ({"op", "name"}, {"op", "name"}, {}),
                "text": ({"op", "name", "text"}, {"op", "name", "text"}, {}, EXPECT),
                "rename": ({"op", "name", "to"}, {"op", "name", "to"}, {}, EXPECT)},
                '{"op": "add", "name", "model", "description", "prompt"} (or "copy_of" or "template"; optional '
                '"variant", "skills", "read_only"), {"op": "read"|"remove", "name"}, {"op": "text", "name", "text"}, '
                '{"op": "rename", "name", "to"} or {"op": "restore", "record"}; remove, text and rename with an '
                'optional "expect": rev')
            if request is None:
                return
            if request.get("skills") is not None and not names(request["skills"]):
                self._refuse(400, "skills must be a list of names")
                return
            folder = agents_dir or roster.AGENTS_DIR
            files = {"config": paths["config"], "map_path": paths["map_path"], "backups": paths["backups"],
                     "structure": structure_dir, "agents_dir": folder}
            expect = request.get("expect")

            def run():
                op = request["op"]
                if op == "add":
                    result = roster.add_agent(
                        request["name"], model=request.get("model"), variant=request.get("variant"),
                        description=request.get("description"), prompt=request.get("prompt"),
                        skills=request.get("skills"), read_only=request.get("read_only"),
                        copy_of=request.get("copy_of"), template=request.get("template"), skills_dir=skills_dir,
                        **files)
                elif op == "remove":
                    result = roster.remove_agent(request["name"], expect=expect, **files)
                elif op == "rename":
                    result = roster.rename_agent(request["name"], request["to"], commands_dir=commands_dir, expect=expect,
                                                 **files)
                elif op == "restore":
                    result = roster.restore_agent(request["record"], commands_dir=commands_dir, **files)
                elif op == "read":
                    return roster.read_agent(request["name"], agents_dir=folder, config=paths["config"],
                                             map_path=paths["map_path"], structure=structure_root)
                else:
                    result = roster.text_agent(request["name"], request["text"], agents_dir=folder,
                                               backups=paths["backups"], expect=expect, config=paths["config"],
                                               map_path=paths["map_path"], structure=structure_root)
                keys = ("agent", "kind", "action", "presets", "changed", "copy_of", "template", "model", "skills",
                        "permission", "structure_file", "record", "removed", "restored", "renamed", "name", "description",
                        "text", "warnings", "message", "rev")
                return {key: result[key] for key in keys if key in result}

            self._answer(run, skillset.SkillsetError, structure.StructureError)

        def _skillfile(self):
            # Read a skill's text, write it, create a skill (and give it to an agent), delete it or restore it.
            request = self._request("skills", _SKILLFILE_BODY_LIMIT, {
                "read": ({"op", "id"}, {"op", "id"}, {}),
                "write": ({"op", "id", "text"}, {"op", "id", "text", "description"}, {}, EXPECT),
                "create": ({"op", "id", "description", "text"}, {"op", "id", "description", "text", "assign"}, {}),
                "delete": ({"op", "id"}, {"op", "id"}, {}, EXPECT), "restore": ({"op", "record"}, {"op", "record"}, {})},
                '{"op": "read"|"delete", "id"}, {"op": "write", "id", "text"} (optional "description"), '
                '{"op": "create", "id", "description", "text"} (optional "assign") or {"op": "restore", "record"}; '
                'write and delete with an optional "expect": rev')
            if request is None:
                return
            where = {"skills": skills_dir or skillfiles.SKILLS, "backups": paths["backups"]}

            def run():
                op = request["op"]
                if op == "read":
                    return skillfiles.show(request["id"], skills=where["skills"], bundled=skills_bundled)
                if op == "write":
                    done = skillfiles.write(request["id"], body=request["text"], description=request.get("description"),
                                            expect=request.get("expect"), **where)
                    return {"id": done["id"], "description": done["frontmatter"]["description"], "text": done["body"],
                            "changed": done["changed"],
                            **{key: done[key] for key in ("record", "message", "rev") if key in done}}
                if op == "create":
                    done = skillfiles.create_skill(request["id"], request["description"], request["text"],
                                                   request.get("assign"), config=paths["config"],
                                                   map_path=paths["map_path"], profiles=paths["profiles"],
                                                   agents_dir=agents_dir or skillset.AGENTS_DIR, **where)
                    return {"id": done["id"], "description": done["frontmatter"]["description"], "text": done["body"],
                            "changed": True,
                            **{key: done[key] for key in ("assigned", "warnings", "message") if key in done}}
                if op == "delete":
                    return skillfiles.delete(request["id"], config=paths["config"], wildcards_hold=False,
                                             agents_dir=agents_dir or skillset.AGENTS_DIR, expect=request.get("expect"),
                                             **where)
                done = skillfiles.restore(request["record"], **where)
                return {"id": done["id"], "changed": True, **({"record": done["record"]} if "frontmatter" in done else {})}

            self._answer(run, skillset.SkillsetError)

        def _team(self):
            # Add a group (agents that report to one lead), replace its members or instruction, or remove it.
            names = (list,)
            request = self._request("the structure", _TEAM_BODY_LIMIT, {
                "add": ({"op", "lead", "members"}, {"op", "lead", "members", "text"}, {"members": names}),
                "members": ({"op", "id", "members"}, {"op", "id", "members"}, {"members": names}, EXPECT),
                "text": ({"op", "id", "text"}, {"op", "id", "text"}, {}, EXPECT),
                "remove": ({"op", "id"}, {"op", "id"}, {}, EXPECT)},
                '{"op": "add", "lead", "members": [agents]} (and an optional "text"), {"op": "members", "id", '
                '"members": [agents]}, {"op": "text", "id", "text"} or {"op": "remove", "id"}; each but "add" with '
                'an optional "expect": rev')
            if request is None:
                return

            def run():
                answer, notes = {}, []
                if request["op"] == "add":
                    answer["team"], notes = teams.add(request["lead"], request["members"], request.get("text"),
                                                      structure_dir)
                elif request["op"] == "members":
                    answer["team"], notes = teams.set_members(request["id"], request["members"], structure_dir,
                                                              expect=request.get("expect"))
                elif request["op"] == "text":
                    answer["team"] = teams.set_text(request["id"], request["text"], structure_dir,
                                                    expect=request.get("expect"))
                else:
                    answer["team"] = teams.remove(request["id"], structure_dir, expect=request.get("expect"))
                answer["teams"] = teams.teams(structure_dir)
                if request["op"] != "text" and sync_leads:
                    # A group's lead is the orchestrator of the group's own chat: let it start exactly its members.
                    try:
                        synced = teams.sync_permissions(structure_dir, config=paths["config"],
                                                        backups=paths["backups"])
                        notes = [*notes, *synced["notes"]]
                        answer["permissions"] = {key: synced[key] for key in ("changed", "leads", "reverted", "record")}
                    except (skillset.SkillsetError, structure.StructureError, OSError) as exc:
                        notes = [*notes, f"the leads' permission to start their members was not changed: {exc}"]
                if notes:
                    answer["notes"] = notes
                return answer

            self._answer(run, structure.StructureError)

        def _output(self):
            # Read a step's output or its diff from the revision before, save a new text as its next revision (its
            # readers become stale; undoable), or undo that from its record (agentgraph.outputs).
            request = self._request("outputs", _OUTPUT_BODY_LIMIT, {
                "read": ({"op", "task", "node", "artifact"}, {"op", "task", "node", "artifact"}, {}),
                "diff": ({"op", "task", "node", "artifact"}, {"op", "task", "node", "artifact"}, {}),
                "write": ({"op", "task", "node", "artifact", "text"}, {"op", "task", "node", "artifact", "text"}, {},
                          EXPECT),
                "restore": ({"op", "record"}, {"op", "record"}, {})},
                '{"op": "read" | "diff", "task", "node", "artifact"}, {"op": "write", "task", "node", "artifact", "text"} '
                '(with an optional "expect": rev) or {"op": "restore", "record"}')
            if request is None:
                return
            home = outputs.edit_home(root=ledger_root, config_path=paths["config"])  # the edit log's memory home

            def run():
                # The graph folders the server shows; an undo is taken back only for a graph in one of them.
                dirs = [graph_dir] if graph_dir is not None else [
                    folder for folder in (find_graph_dir(Path(cwd) if cwd else Path.cwd()), ORCHESTRATION_GRAPH_DIR)
                    if folder is not None]
                if request["op"] == "restore":
                    return outputs.restore_output(request["record"], backups=paths["backups"], home=home, dirs=dirs)
                if request["op"] == "read":
                    return outputs.read_output(request["task"], request["node"], request["artifact"], dirs=dirs)
                if request["op"] == "diff":  # read only: revision N-1 to N of the output, as lines
                    return outputs.diff_output(request["task"], request["node"], request["artifact"], dirs=dirs)
                return outputs.write_output(request["task"], request["node"], request["artifact"], request["text"],
                                            dirs=dirs, home=home, backups=paths["backups"],
                                            expect=request.get("expect"))

            self._answer(run, outputs.OutputError)

        def _setup_paths(self):
            return {"config": paths["config"], "map_path": paths["map_path"], "backups": paths["backups"],
                    "agents_dir": agents_dir, "structure": structure_root, "commands_dir": commands_dir,
                    "setups": setups_dir}

        def _setup(self):
            # Switch the default preset (applies at the next start of OpenCode) or undo that, save the files the
            # toolkit manages as a named setup, restore, remove or undo one (agentgraph.setups).
            request = self._request("the setups", _SETUP_BODY_LIMIT, {
                "preset-switch": ({"op", "name"}, {"op", "name"}, {}),
                "preset-orchestration": ({"op", "name", "preset", "session"}, {"op", "name", "preset", "session"}, {}, EXPECT),
                "preset-restore": ({"op", "record"}, {"op", "record"}, {}),
                "preset-add": ({"op", "name"}, {"op", "name", "base", "default_model", "models"}, {"models": dict}),
                "preset-remove": ({"op", "name"}, {"op", "name"}, {}),
                "model-set": ({"op", "agent", "model"}, {"op", "agent", "model", "preset"}, {}),
                "seat-add": ({"op", "model"}, {"op", "model", "prompt", "preset"}, {}),
                "seat-remove": ({"op", "agent"}, {"op", "agent", "preset"}, {}),
                "save": ({"op", "name"}, {"op", "name", "replace"}, {"replace": bool}, EXPECT),
                "restore": ({"op", "name"}, {"op", "name"}, {}, EXPECT),
                "undo": ({"op", "record"}, {"op", "record"}, {}),
                "remove": ({"op", "name"}, {"op", "name"}, {}, EXPECT)},
                '{"op": "preset-switch"|"restore"|"remove", "name"}, {"op": "save", "name"} (with an optional '
                '"replace": true), {"op": "preset-orchestration", "session", "preset", "name", "expect"?}, '
                '{"op": "preset-restore"|"undo", "record"}, {"op": "preset-add", "name"} (with an optional "base", '
                '"default_model" and "models": {agent: model}), '
                '{"op": "preset-remove", "name"}, {"op": "model-set", "agent", "model"} (with an optional "preset"), '
                '{"op": "seat-add", "model"} (with an optional "prompt" and "preset"), {"op": "seat-remove", "agent"} (with an optional "preset"); save, restore and remove with an '
                'optional "expect": rev')
            if request is None:
                return
            where = self._setup_paths()
            op = request["op"]

            def run():
                if op == "preset-switch":
                    return setups.switch_preset(request["name"], project=cwd, **where)
                if op == "preset-orchestration":
                    root = self._live_snapshot().root
                    if not root or not root.id or root.id != request["session"]:
                        raise setups.SetupError("the watched chat changed; refresh before editing orchestration")
                    return setups.orchestration(request["name"], preset=request["preset"], project=cwd, session=root.id,
                                                expect=request.get("expect"), **where)
                if op == "preset-restore":
                    return setups.restore_preset(request["record"], **where)
                if op == "undo":
                    return setups.undo(request["record"], **where)
                if op == "preset-add":
                    return setups.preset_add(request["name"], request.get("base"), models=request.get("models"),
                                             default_model=request.get("default_model"), **where)
                if op == "preset-remove":
                    return setups.preset_remove(request["name"], **where)
                if op == "model-set":
                    return setups.set_model(request["agent"], request["model"], preset=request.get("preset"),
                                            **where)
                if op == "seat-add":
                    return setups.council_seat_add(request["model"], prompt=request.get("prompt", ""),
                                                   preset=request.get("preset"), **where)
                if op == "seat-remove":
                    return setups.council_seat_remove(request["agent"], preset=request.get("preset"), **where)
                if op == "save":
                    return setups.save(request["name"], replace=request.get("replace", False),
                                       expect=request.get("expect"), **where)
                return (setups.restore if op == "restore" else setups.remove)(request["name"],
                                                                              expect=request.get("expect"), **where)

            self._answer(run, skillset.SkillsetError)

        def _mode(self):
            # {"op": "show"} or {"op": "set", "mode": "auto"|"ask"} (agentgraph.mode); the agents read it on their next turn.
            request = self._json_body("the mode", _MODE_BODY_LIMIT)
            if request is None:
                return
            op = request.get("op") if isinstance(request, dict) else None
            valid = (op == "show" and set(request) == {"op"}) or (
                op == "set" and set(request) == {"op", "mode"} and request["mode"] in modefile.MODES)
            if not valid:
                self._refuse(400, 'expected {"op": "show"} or {"op": "set", "mode": "auto"|"ask"}')
                return
            if demo:
                if op == "set":
                    self._refuse(403, "the demo cannot change the mode")
                else:
                    self._reply(200, "application/json", json.dumps({"ok": True, **demo_mode()}).encode("utf-8"))
                return
            try:
                answer = modefile.set_mode(request["mode"], mode_file) if op == "set" else {
                    "ok": True, **modefile.read_mode(mode_file)}
            except modefile.ModeError as exc:
                self._refuse(400, str(exc))
                return
            self._reply(200, "application/json", json.dumps(answer).encode("utf-8"))

        def _files(self):
            # {"op": "list"|"read", "root": "toolkit"|"project", "path"}: read only (agentgraph.filesview).
            request = self._json_body("the files", _FILES_BODY_LIMIT)
            if request is None:
                return
            valid = (isinstance(request, dict) and request.get("op") in ("list", "read")
                     and {"op", "root"} <= set(request) <= {"op", "root", "path"}
                     and request["root"] in ("toolkit", "project") and isinstance(request.get("path", ""), str))
            if not valid:
                self._refuse(400, 'expected {"op": "list"|"read", "root": "toolkit"|"project", "path": text}')
                return
            try:
                if demo:
                    answer = demo_files(request["op"], request["root"], request.get("path", ""))
                else:
                    answer = filesview.run(request["op"], request["root"], request.get("path", ""),
                                           toolkit_root=toolkit_dir,
                                           project_root=cwd if cwd is not None else Path.cwd())
            except filesview.FilesError as exc:
                self._refuse(exc.status if exc.status in (400, 403, 404) else 400, str(exc))
                return
            self._reply(200, "application/json", json.dumps(answer).encode("utf-8"))

        def _spend(self):
            # Keep, change or remove the project's spend limit (agentgraph.spend); nothing is enforced by it.
            request = self._request("the spend limit", _SPEND_BODY_LIMIT, {
                "limit": ({"op", "limit"}, {"op", "limit", "warn"}, {"limit": (int, float, str), "warn": (int, float, str)}),
                "off": ({"op"}, {"op"}, {})},
                '{"op": "limit", "limit": dollars} (with an optional "warn": dollars) or {"op": "off"}')
            if request is None:
                return
            project = cwd if cwd is not None else Path.cwd()
            self._answer(lambda: spend.remove(project=project) if request["op"] == "off"
                         else spend.set_limit(request["limit"], request.get("warn"), project=project), spend.SpendError)

        def _improve_where(self):
            root = improve_config_root if improve_config_root is not None else opencode_dir
            return improve.config_root(root), outputs.edit_home(root=ledger_root, config_path=paths["config"])

        def _improve_get(self, query: str):
            """GET /api/improve: every proposal (state, summary, diff sizes); ?id=ID: one with its full text and diffs."""
            params = parse_qs(query, keep_blank_values=True)
            ids = params.get("id", [])
            if len(ids) > 1 or set(params) - {"id", "demo"}:
                self._refuse(400, "give at most one id")
                return
            try:
                if demo or params.get("demo", [None])[0] == "1":
                    answer = {"proposals": []}
                else:
                    root, home = self._improve_where()
                    answer = improve.show(home, root, ids[0]) if ids else {"proposals": improve.list_proposals(home, root)}
            except improve.NotFound as exc:
                self._refuse(404, str(exc))
                return
            except improve.ImproveError as exc:
                self._refuse(400, str(exc))
                return
            except OSError as exc:
                self._refuse(500, f"could not read the proposals: {exc}")
                return
            self._reply(200, "application/json", json.dumps(answer, allow_nan=False).encode("utf-8"))

        def _improve_post(self):
            # Approve (the user's own click: who is "user"), reject, reopen or revert a proposal (agentgraph.improve). An approve or a revert
            # carries `confirm` (`approve:ID`, `revert:ID`), which `improve.page_change` checks before it reads or writes anything. An approval
            # is refused when a file changed since drafting, a revert when a file was edited after applying; neither can be forced from here.
            request = self._json_body("the proposals", _IMPROVE_BODY_LIMIT)
            if request is None:
                return
            valid = (isinstance(request, dict) and {"action", "id"} <= set(request) <= {"action", "id", "note", "confirm"}
                     and request["action"] in improve.PAGE_ACTIONS and isinstance(request["id"], str)
                     and isinstance(request.get("note", ""), str) and isinstance(request.get("confirm", ""), str))
            if not valid:
                self._refuse(400, 'expected {"action": "approve"|"reject"|"revert"|"reopen", "id": proposal, "note"?: text, "confirm": "approve:ID"|"revert:ID"} '
                                  '(a rejection needs a "note": the reason; an approve or a revert needs its "confirm")')
                return
            if demo:
                self._refuse(403, "the demo cannot change the proposals")
                return
            action, note = request["action"], request.get("note", "")

            def run():
                root, home = self._improve_where()
                improve.page_change(home, root, action, request["id"], confirm=request.get("confirm"),
                                    note=(note or "approved in the view") if action == "approve" else note)
                return improve.show(home, root, request["id"])

            self._answer(run, improve.ImproveError, ValueError)

        def _loop_project(self) -> Path:
            return Path(loops_project if loops_project is not None else cwd if cwd is not None else Path.cwd()).absolute()

        def _loop_get(self, path: str, query: str):
            """GET /api/loops, and GET /api/loop/run?id=RUN (the run id is checked before any path is built)."""
            params = parse_qs(query, keep_blank_values=True)
            ids = params.get("id", [])
            if set(params) - {"id", "demo"} or len(ids) > 1 or (ids and path == _LOOPS_PATH) or (not ids and path == _LOOP_RUN_PATH):
                self._refuse(400, "give a run id" if path == _LOOP_RUN_PATH else "no query is expected")
                return
            shown = demo or params.get("demo", [None])[0] == "1"
            try:
                if path == _LOOPS_PATH:
                    answer = demo_loops() if shown else loopapi.listing(structure_root, self._loop_project(), loop_scratch)
                elif shown:
                    answer = demo_run(ids[0])
                    if answer is None:
                        raise loopapi.ApiError(404, f"no run {ids[0][:40]}")
                else:
                    answer = loopapi.run_detail(self._loop_project(), ids[0])
                body = json.dumps(answer, allow_nan=False).encode("utf-8")
            except loopapi.ApiError as exc:
                self._reply(exc.status, "application/json", json.dumps(exc.body()).encode("utf-8"))
                return
            except (OSError, ValueError) as exc:
                self._refuse(500, f"could not read the loops: {exc}")
                return
            self._reply(200, "application/json", body)

        def _blocks_get(self, path: str, query: str):
            """GET /api/blocks, and GET /api/blocks/run?id=RUN."""
            params = parse_qs(query, keep_blank_values=True)
            ids = params.get("id", [])
            if set(params) - {"id"} or len(ids) > 1 or (ids and path == _BLOCKS_PATH) or (not ids and path == _BLOCKS_RUN_PATH):
                self._refuse(400, "give a run id" if path == _BLOCKS_RUN_PATH else "no query is expected")
                return
            try:
                answer = blocksapi.listing(structure_root, self._loop_project()) if path == _BLOCKS_PATH else blocksapi.run_detail(self._loop_project(), ids[0])
                body = json.dumps(answer, allow_nan=False).encode("utf-8")
            except loopapi.ApiError as exc:
                self._reply(exc.status, "application/json", json.dumps(exc.body()).encode("utf-8"))
                return
            except (OSError, ValueError) as exc:
                self._refuse(500, f"could not read the blocks: {exc}")
                return
            self._reply(200, "application/json", body)

        def _blocks_post(self):
            # Save, remove or start blocks from the flow's drawing (with the rev the page read), start a run, cancel one (agentgraph.blocksapi).
            request = self._json_body("the blocks", _BLOCKS_BODY_LIMIT)
            if request is None:
                return
            if not blocksapi.shape_ok(request):
                self._refuse(400, "expected " + blocksapi.SHAPES)
                return
            if demo:
                self._refuse(403, "the demo cannot change the blocks")
                return
            try:
                body = json.dumps(blocksapi.post(request, structure_root, self._loop_project(), executor_spec=loop_executor_spec), allow_nan=False).encode("utf-8")
            except loopapi.ApiError as exc:
                self._reply(exc.status, "application/json", json.dumps(exc.body()).encode("utf-8"))
                return
            except ValueError as exc:
                self._refuse(400, str(exc))
                return
            except OSError as exc:
                self._refuse(500, f"could not make the change: {exc}")
                return
            self._reply(200, "application/json", body)

        def _loop_post(self):
            # Save, remove or restore a flow's loop (with the rev the page read), start a run (or a trial), cancel, pause, resume or answer one (agentgraph.loopapi). A refusal
            # carries the controller's message (400), a stale rev answers 409 with the current one, an unknown run 404.
            request = self._json_body("the loops", _LOOP_BODY_LIMIT)
            if request is None:
                return
            if not loopapi.shape_ok(request):
                self._refuse(400, "expected " + loopapi.SHAPES)
                return
            if demo:
                self._refuse(403, "the demo cannot change the loops")
                return
            try:
                body = json.dumps(loopapi.post(request, structure_root, self._loop_project(), scratch=loop_scratch,
                                               executor_spec=loop_executor_spec), allow_nan=False).encode("utf-8")
            except loopapi.ApiError as exc:
                self._reply(exc.status, "application/json", json.dumps(exc.body()).encode("utf-8"))
                return
            except ValueError as exc:
                self._refuse(400, str(exc))
                return
            except OSError as exc:
                self._refuse(500, f"could not make the change: {exc}")
                return
            self._reply(200, "application/json", body)

        def _reply(self, status: int, content_type: str, body: bytes, tag: str | None = None):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            if tag is not None:
                self.send_header("ETag", tag)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _live_snapshot(self):
            # The roster is read from the same preset file and agents folder the endpoints write.
            where = {**({"roster_config": skills_config} if skills_config is not None else {}),
                     **({"agents_dir": agents_dir} if agents_dir is not None else {}),
                     **({"config_dir": opencode_dir} if opencode_dir is not None else {}),
                     **({"db_path": sessions_db} if sessions_db is not None else {})}
            return build_snapshot(graph_dir=graph_dir, root_id=session, cwd=cwd,
                                  session_graph_dir=None if graph_dir else ORCHESTRATION_GRAPH_DIR, **where)

        def _reply_document(self, body: bytes, document: dict):
            """The snapshot's 200: with an `ETag` (a weak hash of the document without its clock fields); a request whose
            `If-None-Match` names that tag gets `304 Not Modified`, no body, the `ETag` and `X-Agentgraph-Clock` (the
            clock fields' current values, which the client overwrites in the document it keeps)."""
            tag = _document_tag(document)
            if _tag_matches(self.headers.get_all("If-None-Match", []), tag):
                self.send_response(304)
                self.send_header("ETag", tag)
                self.send_header(CLOCK_HEADER, _clock_header(document))
                self.end_headers()
            else:
                self._reply(200, "application/json", body, tag)

        def _snapshot(self, query: str):
            params = parse_qs(query, keep_blank_values=True)
            use_demo = demo or params.get("demo", [None])[0] == "1"
            task = params.get("task", [None])[0]
            try:
                if use_demo:
                    now = time.time()
                    snapshot, activity = demo_snapshot(now), demo_activity(now)
                    reads = demo_loop_reads(now)
                else:
                    snapshot = self._live_snapshot()
                    activity = live_activity(snapshot, sessions_db)
                    reads = live_loop_reads(snapshot, sessions_db)
                document = snapshot_document(snapshot, "demo" if use_demo else "live", task,
                                             session=None if use_demo else session,
                                             structure=None if use_demo else load_structure(structure_dir),
                                             activity=activity, loop_reads=reads)
                if use_demo:
                    document["structure"]["flows"] = demo_flows()  # two loops on one agent each, so the Loop section can be looked at
                    document["setup"] = demo_setup()
                    document["mode"] = demo_mode()
                    document["sidechat"] = demo_sidechat()
                    document["spend"] = demo_spend(document)
                else:
                    from . import snapshot_json
                    snapshot_json.add_cache_totals(document, snapshot, sessions_db)
                    document["learning"] = learning_document(ledger_root, config_path=paths["config"])
                    flowrun.annotate(document, structure_dir=structure_dir,
                                     ledger=ledger_home(ledger_root, config_path=paths["config"]),
                                     graph_paths=[graph.path for graph in snapshot.graphs],
                                     db_path=sessions_db if sessions_db is not None else DB_PATH)
                    document["skills"] = skills_document(skills_dir=skills_dir)
                    skillset.annotate(document, config=paths["config"], profiles=paths["profiles"],
                                      agents_dir=agents_dir or roster.AGENTS_DIR, skills_dir=skills_dir)
                    mcpview.annotate(document, config=paths["config"],
                                     opencode=Path(opencode_dir) / "opencode.json" if opencode_dir is not None else None)
                    roster.annotate(document, config=paths["config"], map_path=paths["map_path"],
                                    agents_dir=agents_dir or roster.AGENTS_DIR, structure=structure_root)
                    skillfiles.annotate(document, skills=skills_dir or skillfiles.SKILLS, bundled=skills_bundled)
                    setups.annotate(document, project=cwd, **self._setup_paths())
                    modefile.annotate(document, mode_file)
                    spend.annotate(document, project=cwd, root=snapshot.root, sessions=snapshot.sessions,
                                   db_path=sessions_db if sessions_db is not None else DB_PATH, now=snapshot.now)
                    sidechat.annotate(document, project=cwd, agents_dir=agents_dir,
                                      db_path=sessions_db if sessions_db is not None else DB_PATH)
                    outputs.annotate(document)  # each output of the shown graph: rev, size, editable, why
                body = json.dumps(document, allow_nan=False).encode("utf-8")
            except Exception as exc:
                body = json.dumps({"version": 1, "error": str(exc)}).encode("utf-8")
                self._reply(500, "application/json", body)
            else:
                self._reply_document(body, document)

        def _ascii(self, query: str):
            """GET /api/ascii[?width=N][&demo=1][&task=NAME][&ascii=1]: the compact live graph (view.compact_graph) as
            plain text, at most `width` columns (20 to 240, default 80), ASCII only with ascii=1. A task the snapshot
            does not show is 404; a malformed parameter is 400."""
            params = parse_qs(query, keep_blank_values=True)
            widths, tasks, asciis = params.get("width", []), params.get("task", []), params.get("ascii", [])
            if len(widths) > 1 or (widths and not (re.fullmatch(r"[0-9]{1,3}", widths[0]) and 20 <= int(widths[0]) <= 240)):
                self._reply(400, "text/plain; charset=utf-8", b"width takes a whole number from 20 to 240\n")
                return
            if len(tasks) > 1 or len(asciis) > 1 or (asciis and asciis[0] not in ("0", "1")):
                self._reply(400, "text/plain; charset=utf-8", b"give at most one task, and ascii=1 or ascii=0\n")
                return
            width = int(widths[0]) if widths else 80
            use_demo = demo or params.get("demo", [None])[0] == "1"
            try:
                if use_demo:
                    now = time.time()
                    snapshot, activity = demo_snapshot(now), demo_activity(now)
                else:
                    snapshot = self._live_snapshot()
                    activity = live_activity(snapshot, sessions_db)
                if tasks:
                    picked = [graph for graph in snapshot.graphs if graph is not None and graph.task == tasks[0]]
                    if not picked:
                        self._reply(404, "text/plain; charset=utf-8", b"no graph with that task is shown\n")
                        return
                    snapshot = dataclasses.replace(snapshot, graphs=picked)
                text = compact_graph(snapshot, width=width, unicode=not (asciis and asciis[0] == "1"),
                                     telemetry={"activity": activity if isinstance(activity, dict) else {}})
            except Exception:  # noqa: BLE001 - a broken read is one line, never a traceback
                self._reply(500, "text/plain; charset=utf-8", b"the live graph could not be drawn\n")
                return
            self._reply(200, "text/plain; charset=utf-8", (text + "\n").encode("utf-8"))

        def _chat(self, query: str):
            """GET /api/chat?session=ID[&limit=N][&first=1][&demo=1]: the chat of one session of the tree the snapshot
            shows (its root and the sessions listed under its agents); any other id is 404, without detail. `first=1`
            gives only the session's first message (the brief it was given, at most 4000 characters), for the
            "Instructions" of the details."""
            params = parse_qs(query, keep_blank_values=True)
            ids, limits = params.get("session", []), params.get("limit", [])
            firsts = params.get("first", [])
            if len(firsts) > 1 or (firsts and firsts[0] != "1"):
                self._refuse(400, "first takes 1")
                return
            first = bool(firsts)
            if len(ids) != 1 or not chatfeed.valid_session(ids[0]) or len(limits) > 1 or (
                    limits and not (re.fullmatch(r"[0-9]{1,4}", limits[0]) and 1 <= int(limits[0]) <= chatfeed.MAX_LIMIT)):
                self._refuse(400, "give one session id (ses_...) and, optionally, a limit from 1 to 200")
                return
            wanted, limit = ids[0], int(limits[0]) if limits else chatfeed.DEFAULT_LIMIT
            use_demo = demo or params.get("demo", [None])[0] == "1"
            try:
                if use_demo:
                    feed = chatfeed.demo_feed(wanted, first=first)
                else:
                    snapshot = self._live_snapshot()
                    document = snapshot_document(snapshot, "live", None, session=session,
                                                 structure=load_structure(structure_dir))
                    tree = {document["root"]["id"]} if document["root"] else set()
                    tree.update(item["id"] for agent in document["agents"] for item in agent["sessions"])
                    # the sessions of the loops the snapshot shows (an idle verifier may be listed under no agent) are in the tree too
                    tree.update(ref["id"] for loop in document.get("implementer_loops", []) for ref in (loop["implementer"], loop["verifier"]) if ref)
                    side = sidechat.side_session(cwd or Path.cwd(), document["root"]["id"]) if document["root"] else None
                    db = sessions_db if sessions_db is not None else DB_PATH
                    feed = (chatfeed.read_first(wanted, db_path=db) if first else chatfeed.read_chat(wanted, limit=limit, db_path=db)) \
                        if wanted in tree or (side is not None and wanted == side and side not in tree) else None
                    if feed is not None and wanted == side and wanted not in tree:
                        feed = sidechat.side_feed(feed)  # only that one session besides the tree; each question cut before its brief
            except Exception:
                self._refuse(500, "the chat could not be read")
                return
            if feed is None:
                self.send_error(404)
                return
            self._reply(200, "application/json", json.dumps(feed, allow_nan=False).encode("utf-8"))

        def do_GET(self):
            # Use the raw target: the base class normalizes leading double slashes.
            target = self.requestline.split()[1]
            raw_path, _, query = target.partition("?")
            if not raw_path.startswith("/") or raw_path.startswith("//"):
                self.send_error(404)
                return
            try:
                path = unquote(raw_path, errors="strict")
            except UnicodeDecodeError:
                self.send_error(404)
                return
            if path == "/api/snapshot":
                with use_cache(read_cache):  # the files that rarely change are read once while they stay as they are
                    self._snapshot(query)
                return
            if path == _CHAT_PATH:
                self._chat(query)
                return
            if path == _ASCII_PATH:
                self._ascii(query)
                return
            if path == _IMPROVE_PATH:
                self._improve_get(query)
                return
            if path in (_LOOPS_PATH, _LOOP_RUN_PATH):
                self._loop_get(path, query)
                return
            if path in (_BLOCKS_PATH, _BLOCKS_RUN_PATH):
                self._blocks_get(path, query)
                return
            filename = path[1:] if path != "/" else "index.html"
            if filename in ("", ".", "..") or any(c in filename for c in ("/", "\\", "\0")):
                self.send_error(404)
                return
            try:
                body = _read_static(directory, filename)
            except OSError:
                self.send_error(404)
                return
            self._reply(200, _TYPES.get(Path(filename).suffix.lower(), "application/octet-stream"), body)

        do_HEAD = do_GET

    httpd = _Server((_HOST, port), Handler)
    httpd.read_cache = read_cache  # for a test or a caller that wants its figures (`hits`, `loads`) or to turn it off (`enabled`)
    return httpd


class _Server(ThreadingHTTPServer):
    """The server socket. It binds without the host-name lookup the standard HTTPServer does (socket.getfqdn can take many seconds
    on a machine whose resolver is slow, and nothing here uses the name). On Windows SO_REUSEADDR lets a second server bind a port
    that is already in use (the opposite of what it means on POSIX), so there the port is taken exclusively and a second `serve`
    on it fails with an error."""

    request_queue_size = 64   # the standard library's 5 resets connections when several tabs and pollers connect at once

    if os.name == "nt":
        allow_reuse_address = False

    def server_bind(self):
        if os.name == "nt":
            exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
            if exclusive is not None:
                self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        socketserver.TCPServer.server_bind(self)  # not HTTPServer.server_bind, which asks the resolver for the host's full name
        self.server_name = self.server_address[0]
        self.server_port = self.server_address[1]


def _interrupt(signum, frame):
    raise KeyboardInterrupt


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="agentgraph serve", description=__doc__)
    parser.add_argument("--port", type=int, default=4747, help="localhost port (default: 4747)")
    parser.add_argument("--demo", action="store_true", help="use sample data")
    parser.add_argument("--dir", type=Path, help="directory of graph JSON files")
    parser.add_argument("--session", metavar="ID", help="orchestrator session to watch")
    parser.add_argument("--open", action="store_true", help="open the view in a browser")
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535")

    previous = signal.signal(signal.SIGTERM, _interrupt)
    try:
        try:
            server = make_server(args.port, demo=args.demo, graph_dir=args.dir, session=args.session)
        except OSError as exc:
            print(f"agentgraph serve: {exc}", file=sys.stderr)
            return 1
        with server:
            address = f"http://{_HOST}:{server.server_port}/"
            print(f"agentgraph is serving at {address}", flush=True)
            if args.open:
                webbrowser.open(address)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        signal.signal(signal.SIGTERM, previous)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
