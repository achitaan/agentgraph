import http.client
import io
import json
import os
import shutil
import signal
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import agentgraph
from agentgraph import demo as demo_module, mode as modefile, server, snapshot_json, sources
from agentgraph.demo import demo_snapshot
from tests.shellskip import CHECK_SECOND, TRUE
from tests.winskip import CAN_SYMLINK


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.cwd = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.web_dir = self.cwd / "web"
        self.web_dir.mkdir()
        (self.web_dir / "index.html").write_bytes(b"<title>agentgraph test</title>")
        self.live = self.enterContext(patch.object(server, "build_snapshot",
                                                   side_effect=AssertionError("unexpected live read")))
        # The demo snapshots are dated 900: against the user's real database the spend rate would read every row of it.
        self.enterContext(patch.object(server, "DB_PATH", self.cwd / "no-sessions.db"))
        self.httpd = server.make_server(0, web_dir=self.web_dir, graph_dir=self.cwd / "graphs",
                                        cwd=self.cwd, session="root")
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(self.httpd.server_close)
        self.thread.start()
        self.addCleanup(self.thread.join, 2)
        self.addCleanup(self.httpd.shutdown)

    def request(self, method, path, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_port, timeout=2)
        try:
            conn.request(method, path, headers=headers or {})
            response = conn.getresponse()
            body = response.read()
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
            return response.status, response.headers, body
        finally:
            conn.close()

    def test_loopback_and_index(self):
        self.assertEqual(self.httpd.server_address[0], "127.0.0.1")
        for path in ("/", "/index.html"):
            with self.subTest(path=path):
                status, headers, body = self.request("GET", path, {"Host": f"localhost:{self.httpd.server_port}"})
                self.assertEqual(status, 200)
                self.assertEqual(headers.get_content_type(), "text/html")
                self.assertEqual(body, b"<title>agentgraph test</title>")

    def test_handler_sets_ten_second_socket_timeout(self):
        handler = self.httpd.RequestHandlerClass
        self.assertEqual(handler.timeout, 10)
        accepted, client = socket.socketpair()
        self.addCleanup(accepted.close)
        self.addCleanup(client.close)
        observed = []
        with patch.object(handler, "handle", lambda instance: observed.append(instance.connection.gettimeout())):
            handler(accepted, ("127.0.0.1", 0), self.httpd)
        self.assertEqual(observed, [10])

    def test_stalled_requests_are_closed_on_timeout(self):
        self.assertEqual(self.httpd.RequestHandlerClass.timeout, 10)
        with patch.object(self.httpd.RequestHandlerClass, "timeout", 0.05):
            for request in (b"", b"GET / HTTP/1.1\r\nHost:"):
                with self.subTest(request=request), socket.create_connection(self.httpd.server_address, timeout=1) as client:
                    if request:
                        client.sendall(request)
                    self.assertEqual(client.recv(1), b"")

    def test_static_types(self):
        for ext, content_type in (("js", "text/javascript"), ("css", "text/css"),
                                  ("json", "application/json"), ("svg", "image/svg+xml")):
            with self.subTest(ext=ext):
                filename = f"asset.{ext}"
                (self.web_dir / filename).write_bytes(b"test file")
                status, headers, body = self.request("GET", f"/{filename}?ignored=1")
                self.assertEqual(status, 200)
                self.assertEqual(headers.get_content_type(), content_type)
                self.assertEqual(body, b"test file")

    def test_static_cannot_escape_or_descend(self):
        sub = self.web_dir / "sub"
        sub.mkdir()
        (sub / "file.js").write_bytes(b"nested file")
        (self.cwd / "agentgraph").mkdir()
        (self.cwd / "agentgraph" / "contract.py").write_bytes(b"outside file")
        (self.cwd / "x").write_bytes(b"outside file")
        if CAN_SYMLINK:  # without the right to make links the request below is still refused, there is just no link to follow
            (self.web_dir / "link.js").symlink_to(self.cwd / "x")
        for path in ("/../agentgraph/contract.py", "/%2e%2e/x", "/sub/file.js", "/sub%2ffile.js",
                     f"http://127.0.0.1:{self.httpd.server_port}/index.html", str(self.cwd / "x"),
                     "//index.html", "/link.js", "/sub", "/missing.js"):
            with self.subTest(path=path):
                self.assertEqual(self.request("GET", path)[0], 404)

    def test_snapshot_demo_and_task_selection(self):
        status, headers, body = self.request("GET", "/api/snapshot?demo=1&task=add-rate-limit")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get_content_type(), "application/json")
        doc = json.loads(body)
        self.assertEqual((doc["version"], doc["source"], len(doc["agents"])), (1, "demo", 21))
        self.assertEqual(doc["graph"]["task"], "add-rate-limit")
        status, _, body = self.request("GET", "/api/snapshot?demo=1&task=unknown%20task")
        self.assertEqual(status, 200)
        self.assertIsNone(json.loads(body)["graph"])
        self.live.assert_not_called()

    def test_ascii_graph_demo(self):
        status, headers, body = self.request("GET", "/api/ascii?demo=1")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "text/plain; charset=utf-8")
        text = body.decode("utf-8")
        lines = text.rstrip("\n").splitlines()
        self.assertTrue(lines[0].startswith("add-rate-limit · running · steps 4/11"), lines[0])
        self.assertTrue(any(line.startswith("Flow  [✓ n1, n2]") for line in lines), text)
        self.assertTrue(all(len(line) <= 80 for line in lines))
        self.assertNotIn("\x1b", text)
        status, _, body = self.request("GET", "/api/ascii?demo=1&width=40&ascii=1")
        self.assertEqual(status, 200)
        self.assertTrue(body.isascii())
        self.assertTrue(all(len(line) <= 40 for line in body.decode().splitlines()))
        self.assertEqual(self.request("GET", "/api/ascii?demo=1&task=add-rate-limit")[0], 200)
        self.assertEqual(self.request("GET", "/api/ascii?demo=1&task=nope")[0], 404)
        for bad in ("width=10", "width=x", "width=80&width=90", "ascii=2", "task=a&task=b"):
            with self.subTest(bad=bad):
                status, headers, _ = self.request("GET", f"/api/ascii?demo=1&{bad}")
                self.assertEqual((status, headers.get_content_type()), (400, "text/plain"))
        status, headers, body = self.request("HEAD", "/api/ascii?demo=1")
        self.assertEqual((status, body), (200, b""))
        self.assertGreater(int(headers["Content-Length"]), 0)
        self.assertEqual(self.request("POST", "/api/ascii?demo=1")[0], 405)
        self.live.assert_not_called()

    def test_width_and_limit_take_only_a_few_ascii_digits(self):
        # "²" passes str.isdigit and a 5000-digit number is past int()'s limit: both were a ValueError outside the
        # handler's try. Each is a 400 now, and an /api/chat limit the same way.
        for bad in ("width=%C2%B2", "width=%D9%A8%D9%A0", "width=" + "9" * 5000, "width=0080", "width=+80", "width=%2080"):
            with self.subTest(bad=bad[:20]):
                status, headers, body = self.request("GET", f"/api/ascii?demo=1&{bad}")
                self.assertEqual((status, headers.get_content_type()), (400, "text/plain"))
                self.assertIn(b"width takes a whole number", body)
        self.assertEqual(self.request("GET", "/api/ascii?demo=1&width=080")[0], 200)
        for bad in ("limit=%C2%B2", "limit=" + "9" * 5000, "limit=00001", "limit=-1"):
            with self.subTest(bad=bad[:20]):
                status, _, body = self.request("GET", f"/api/chat?demo=1&session=ses_root&{bad}")
                self.assertEqual(status, 400)
                self.assertIn(b"limit from 1 to 200", body)
        self.live.assert_not_called()

    def test_ascii_graph_live(self):
        snapshot = demo_snapshot(900)
        self.live.side_effect = None
        self.live.return_value = snapshot
        activity = {"ses_g": {"kind": "tool", "tool": "shell", "target": "npm test", "zone": "terminal",
                              "status": "running"}}
        with patch.object(server, "live_activity", return_value=activity) as read:
            status, _, body = self.request("GET", "/api/ascii?width=100")
        self.assertEqual(status, 200)
        self.assertIn("● shell npm test", body.decode("utf-8"))
        self.assertIs(read.call_args.args[0], snapshot)
        with patch.object(server, "live_activity", side_effect=OSError("locked")):
            status, headers, body = self.request("GET", "/api/ascii")
        self.assertEqual((status, headers.get_content_type()), (500, "text/plain"))
        self.assertEqual(body, b"the live graph could not be drawn\n")

    def test_live_snapshot_shows_the_requested_sessions_graph(self):
        from dataclasses import replace

        snapshot = demo_snapshot(900)
        current = snapshot.graphs[0]
        current.session = "ses_someone_else"  # the newest graph belongs to another session
        snapshot.graphs.append(replace(current, task="mine", updated=1, session="root", nodes=[], events=[]))
        self.live.side_effect = None
        self.live.return_value = snapshot
        status, _, body = self.request("GET", "/api/snapshot")
        self.assertEqual(status, 200)
        doc = json.loads(body)
        self.assertEqual(doc["graph"]["task"], "mine")
        self.assertEqual(self.live.call_args.kwargs["root_id"], "root")
        # An explicit task still wins, and demo data ignores the session.
        status, _, body = self.request("GET", "/api/snapshot?task=add-rate-limit")
        self.assertEqual(json.loads(body)["graph"]["task"], "add-rate-limit")
        status, _, body = self.request("GET", "/api/snapshot?demo=1")
        self.assertEqual(json.loads(body)["graph"]["task"], "add-rate-limit")
        self.assertEqual(json.loads(body)["warnings"], [])

    def test_each_live_request_gets_a_fresh_snapshot(self):
        self.live.side_effect = [demo_snapshot(900), demo_snapshot(901)]
        for timestamp in (900, 901):
            status, _, body = self.request("GET", "/api/snapshot")
            self.assertEqual(status, 200)
            doc = json.loads(body)
            self.assertEqual((doc["source"], doc["generated"]), ("live", timestamp))
        self.assertEqual(self.live.call_count, 2)
        for call in self.live.call_args_list:
            # An explicit graph folder is the only one read.
            self.assertEqual(call.kwargs, {"graph_dir": self.cwd / "graphs", "root_id": "root", "cwd": self.cwd,
                                           "session_graph_dir": None})

    def test_host_header_and_allowed_methods(self):
        for host in ("example.com", "127.0.0.1", "localhost:0"):
            with self.subTest(host=host):
                self.assertEqual(self.request("GET", "/api/snapshot?demo=1", {"Host": host})[0], 403)
        for method in ("POST", "OPTIONS", "UNRECOGNIZED"):
            with self.subTest(method=method):
                status, headers, _ = self.request(method, "/api/snapshot?demo=1")
                self.assertEqual(status, 405)
                self.assertEqual(headers["Allow"], "GET, HEAD")

    def test_head(self):
        for path, content_type in (("/", "text/html"), ("/api/snapshot?demo=1", "application/json")):
            with self.subTest(path=path):
                status, headers, body = self.request("HEAD", path)
                self.assertEqual(status, 200)
                self.assertEqual(headers.get_content_type(), content_type)
                self.assertGreater(int(headers["Content-Length"]), 0)
                self.assertEqual(body, b"")

    def test_document_error(self):
        stderr = io.StringIO()
        with patch.object(server, "snapshot_document", side_effect=ValueError("document failed")), redirect_stderr(stderr):
            status, headers, body = self.request("GET", "/api/snapshot?demo=1")
        self.assertEqual(status, 500)
        self.assertEqual(headers.get_content_type(), "application/json")
        self.assertEqual(json.loads(body), {"version": 1, "error": "document failed"})
        self.assertEqual(stderr.getvalue(), "")

    def test_cli_reports_port_already_in_use(self):
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(server.main(["--port", str(self.httpd.server_port)]), 1)
        self.assertTrue(err.getvalue().startswith("agentgraph serve:"))
        self.assertEqual(len(err.getvalue().splitlines()), 1)


class ModeAndFilesEndpointTests(unittest.TestCase):
    """POST /api/mode and POST /api/files on scratch folders (the mode file, a toolkit copy and a project)."""

    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.mode_file = self.root / "cfg" / "agentgraph-mode.json"
        self.toolkit = self.root / "toolkit"
        self.project = self.root / "project"
        (self.toolkit / "docs").mkdir(parents=True)
        (self.toolkit / "docs" / "a.md").write_text("doc\n", encoding="utf-8", newline="\n")
        (self.toolkit / "README.md").write_text("readme\n", encoding="utf-8", newline="\n")
        (self.project / "src").mkdir(parents=True)
        (self.project / "src" / "app.py").write_text("print(1)\n", encoding="utf-8", newline="\n")
        (self.project / ".env").write_text("SECRET=1\n", encoding="utf-8", newline="\n")
        self.live = self.enterContext(patch.object(server, "build_snapshot", side_effect=AssertionError("live read")))
        self.enterContext(patch.object(server, "DB_PATH", self.root / "no-sessions.db"))
        self.httpd = self.serve()

    def serve(self, **extra):
        httpd = server.make_server(0, web_dir=self.root, graph_dir=self.root / "graphs", cwd=self.project,
                                   session="root", mode_file=self.mode_file, toolkit_dir=self.toolkit, **extra)
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(httpd.server_close)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(httpd.shutdown)
        return httpd

    def call(self, path, body=None, method="POST", headers=None, httpd=None):
        httpd = httpd or self.httpd
        conn = http.client.HTTPConnection("127.0.0.1", httpd.server_port, timeout=5)
        try:
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            sent = {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{httpd.server_port}", **(headers or {})}
            conn.request(method, path, body=data if method == "POST" else None, headers=sent)
            response = conn.getresponse()
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
        finally:
            conn.close()

    def test_mode_show_set_and_the_snapshot_field(self):
        self.assertEqual(self.call("/api/mode", {"op": "show"}), (200, {"ok": True, "mode": "ask", "updated": None}))
        status, answer = self.call("/api/mode", {"op": "set", "mode": "auto"})
        self.assertEqual((status, answer["ok"], answer["mode"], answer["previous"]), (200, True, "auto", "ask"))
        self.assertTrue(answer["updated"] and answer["message"])
        self.assertEqual(modefile.read_mode(self.mode_file)["mode"], "auto")
        self.assertEqual(self.call("/api/mode", {"op": "show"})[1]["mode"], "auto")
        self.assertEqual(self.call("/api/mode", {"op": "set", "mode": "ask"})[1]["mode"], "ask")

    def test_mode_refusals(self):
        for body in ({"op": "set", "mode": "AUTO"}, {"op": "set"}, {"op": "set", "mode": 1}, {"op": "show", "mode": "auto"},
                     {"op": "toggle"}, {"mode": "auto"}, [], {"op": "set", "mode": "auto", "extra": 1}):
            with self.subTest(body=body):
                status, answer = self.call("/api/mode", body)
                self.assertEqual(status, 400)
                self.assertIn("error", answer)
        self.assertFalse(self.mode_file.exists())
        self.assertEqual(self.call("/api/mode", {"op": "show"}, headers={"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.call("/api/mode", {"op": "set", "mode": "auto"}, headers={"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.call("/api/mode", b"{}", headers={"Content-Type": "text/plain"})[0], 415)
        self.assertEqual(self.call("/api/mode", method="GET")[0], 405)
        self.assertFalse(self.mode_file.exists())

    def test_the_demo_shows_ask_and_cannot_set(self):
        demo = self.serve(demo=True)
        self.assertEqual(self.call("/api/mode", {"op": "show"}, httpd=demo)[1]["mode"], "ask")
        self.assertEqual(self.call("/api/mode", {"op": "set", "mode": "auto"}, httpd=demo)[0], 403)
        self.assertFalse(self.mode_file.exists())
        status, document = self.call("/api/snapshot", method="GET", httpd=demo)
        self.assertEqual((status, document["mode"]), (200, {"mode": "ask", "updated": None}))

    def test_files_list_and_read(self):
        status, answer = self.call("/api/files", {"op": "list", "root": "toolkit"})
        self.assertEqual(status, 200)
        self.assertEqual([entry["name"] for entry in answer["entries"]], ["docs", "README.md"])
        status, answer = self.call("/api/files", {"op": "list", "root": "project", "path": "src"})
        self.assertEqual((status, answer["entries"][0]["path"], answer["label"]), (200, "src/app.py", "Project"))
        status, answer = self.call("/api/files", {"op": "read", "root": "project", "path": "src/app.py"})
        self.assertEqual((status, answer["text"], answer["truncated"]), (200, "print(1)\n", False))
        self.assertEqual(self.call("/api/files", {"op": "list", "root": "project"})[1]["entries"][0]["name"], "src")

    def test_files_refusals_are_400_403_404(self):
        cases = (({"op": "read", "root": "project", "path": ".env"}, 403), ({"op": "read", "root": "project", "path": "../x"}, 400),
                 ({"op": "read", "root": "project", "path": "/etc/passwd"}, 400), ({"op": "list", "root": "project", "path": "nope"}, 404),
                 ({"op": "read", "root": "toolkit", "path": "setup.py"}, 403), ({"op": "read", "root": "project", "path": "src"}, 400),
                 ({"op": "write", "root": "project"}, 400), ({"op": "list", "root": "home"}, 400), ({"op": "list"}, 400),
                 ({"op": "list", "root": "project", "path": 5}, 400), ({"op": "list", "root": "project", "extra": 1}, 400),
                 ({"op": "read", "root": "project", "path": "a\\b"}, 400))
        for body, expected in cases:
            with self.subTest(body=body):
                status, answer = self.call("/api/files", body)
                self.assertEqual(status, expected, answer)
                self.assertIn("error", answer)
                self.assertNotIn(str(self.root), answer["error"])
        self.assertEqual(self.call("/api/files", {"op": "list", "root": "project"}, headers={"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.call("/api/files", method="GET")[0], 405)
        self.assertEqual((self.project / ".env").read_text(encoding="utf-8"), "SECRET=1\n")

    def test_the_demo_files_are_a_fixed_tree_and_read_nothing(self):
        demo = self.serve(demo=True)
        status, answer = self.call("/api/files", {"op": "list", "root": "project"}, httpd=demo)
        self.assertEqual((status, [e["name"] for e in answer["entries"]]), (200, ["src", "tests", "README.md", "pyproject.toml"]))
        status, answer = self.call("/api/files", {"op": "read", "root": "project", "path": "src/api.py"}, httpd=demo)
        self.assertEqual(status, 200)
        self.assertIn("Sample file", answer["text"])
        self.assertEqual(self.call("/api/files", {"op": "list", "root": "toolkit", "path": "nope"}, httpd=demo)[0], 404)
        self.assertEqual(self.call("/api/files", {"op": "read", "root": "project", "path": "../x"}, httpd=demo)[0], 404)


class ServeCommandTests(unittest.TestCase):
    def test_cli_opens_browser_and_handles_both_interrupts(self):
        for interrupt in (signal.SIGINT, signal.SIGTERM):
            with self.subTest(interrupt=interrupt):
                stdout, stderr = io.StringIO(), io.StringIO()
                previous = signal.getsignal(signal.SIGTERM)
                with (patch.object(server.ThreadingHTTPServer, "serve_forever", side_effect=lambda: signal.raise_signal(interrupt)),
                      patch.object(server.webbrowser, "open") as open_browser,
                      redirect_stdout(stdout), redirect_stderr(stderr)):
                    self.assertEqual(server.main(["--port", "0", "--demo", "--open"]), 0)
                address, = open_browser.call_args.args
                self.assertRegex(address, r"^http://127\.0\.0\.1:[1-9][0-9]*/$")
                self.assertEqual(stdout.getvalue(), f"agentgraph is serving at {address}\n")
                self.assertEqual(stderr.getvalue(), "")
                self.assertEqual(signal.getsignal(signal.SIGTERM), previous)


class LoopEndpointTests(unittest.TestCase):
    """GET /api/loops, GET /api/loop/run and POST /api/loop on temporary folders and the scripted executor (no OpenCode)."""
    SETTINGS = {"check": {"command": CHECK_SECOND, "timeout": 20}, "limits": {"attempts": 4}}

    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.structure, self.project, self.work = self.tmp / "structure", self.tmp / "project", self.tmp / "work"
        (self.structure / "30-build").mkdir(parents=True)
        (self.structure / "30-build" / "worker.md").write_text("Does the work.\n")
        (self.structure / "30-build" / "reviewer.md").write_text("Reviews.\n")
        (self.structure / "flows").mkdir()
        (self.structure / "flows" / "self.md").write_text("path: worker -> worker\n\nCheck its own work.\n")
        (self.structure / "flows" / "pair.md").write_text("path: worker -> reviewer\n\nNever returns to the worker.\n")
        self.project.mkdir()
        self.work.mkdir()
        self.httpd = self.serve()

    def serve(self, **extra):
        self.enterContext(patch.object(server, "build_snapshot", side_effect=AssertionError("unexpected live read")))
        httpd = server.make_server(0, web_dir=self.tmp, graph_dir=self.tmp / "graphs", cwd=self.project, session="root",
                                   skills_config=self.tmp / "none.json", structure_dir=self.structure,
                                   **{"loop_executor_spec": {"kind": "scripted", "attempts": [{}] * 6}, **extra})
        thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(httpd.server_close)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(httpd.shutdown)
        return httpd

    def call(self, method, path, body=None, headers=None, httpd=None):
        port = (httpd or self.httpd).server_port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            sent = {"Origin": f"http://127.0.0.1:{port}", **(headers or {})}
            data = None
            if body is not None:
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                sent.setdefault("Content-Type", "application/json")
            conn.request(method, path, body=data, headers=sent)
            response = conn.getresponse()
            raw = response.read()
            return response.status, json.loads(raw) if raw else None, raw
        finally:
            conn.close()

    def post(self, op, expect=200, **fields):
        status, body, _ = self.call("POST", "/api/loop", {"op": op, **fields})
        self.assertEqual(status, expect, body)
        return body

    def loops(self):
        status, body, _ = self.call("GET", "/api/loops")
        self.assertEqual(status, 200, body)
        return body

    def entry(self, flow="self"):
        return next(item for item in self.loops()["loops"] if item["flow"] == flow)

    def save(self, rev="", **settings):
        return self.post("save", flow="self", settings={**self.SETTINGS, **settings}, rev=rev)

    def wait(self, run, *final, seconds=30):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            row = next((r for r in self.loops()["runs"] if r["run"] == run), None)
            if row and row["status"] in final:
                return row
            time.sleep(0.05)
        self.fail(f"run {run} did not reach {final}: {self.loops()['runs']}")

    def test_listing_shape_before_anything_is_saved(self):
        doc = self.loops()
        self.assertEqual((doc["project"], doc["scratch"], doc["orphans"], doc["runs"]), (str(self.project), False, [], []))
        pair, own = doc["loops"]
        self.assertEqual((own["runnable"], own["settings"], own["rev"], own["problem"]), (True, None, "", ""))
        self.assertEqual((pair["runnable"], pair["settings"]), (False, None))
        self.assertIn("does not loop back", pair["reason"])
        self.assertEqual([loop["flow"] for loop in self.call("GET", "/api/loops?demo=1")[1]["loops"]], ["watch-build", "nightly-review"])  # made up, never this folder's

    def test_save_round_trip_with_before_and_undo(self):
        first = self.save()
        self.assertEqual((first["ok"], first["before"], first["settings"]["flow"]), (True, None, "self"))
        self.assertEqual(self.entry()["rev"], first["rev"])
        second = self.save(first["rev"], goal="Do it.")
        self.assertEqual(second["before"], first["settings"])
        self.assertEqual(self.entry()["settings"]["goal"], "Do it.")
        undone = self.post("save", flow="self", settings=second["before"], rev=second["rev"])
        self.assertEqual(undone["rev"], first["rev"])
        gone = self.post("remove", flow="self", rev=undone["rev"])
        self.assertEqual(gone["before"], first["settings"])
        self.assertIsNone(self.entry()["settings"])
        self.assertEqual(self.post("save", flow="self", settings=gone["before"], rev="")["rev"], first["rev"])

    def test_stale_rev_is_409_with_the_current_rev(self):
        first = self.save()
        status, body, _ = self.call("POST", "/api/loop", {"op": "save", "flow": "self", "settings": self.SETTINGS, "rev": ""})
        self.assertEqual((status, body["rev"]), (409, first["rev"]))
        self.assertEqual(self.call("POST", "/api/loop", {"op": "remove", "flow": "self", "rev": "ff"})[0], 409)
        self.assertEqual(self.entry()["rev"], first["rev"])

    def test_refusals_are_400_with_the_controllers_words(self):
        status, body, _ = self.call("POST", "/api/loop", {"op": "save", "flow": "self", "rev": "", "settings": {**self.SETTINGS, "x": 1}})
        self.assertEqual(status, 400)
        self.assertIn("unknown key 'x'", body["error"])
        self.assertEqual(self.call("POST", "/api/loop", {"op": "save", "flow": "pair", "rev": "", "settings": self.SETTINGS})[2].count(b"does not loop back"), 1)
        for body in ({"op": "nope"}, {"op": "save", "flow": "self"}, {"op": "start"}, {"op": "start", "flow": "self", "x": 1},
                     {"op": "cancel", "run": 3}, {"op": "save", "flow": "self", "rev": "", "settings": []}, [1], {"op": "start", "flow": "self", "goal": None}):
            with self.subTest(body=body):
                self.assertEqual(self.call("POST", "/api/loop", body)[0], 400)
        self.assertEqual(self.post("start", expect=400, flow="self", goal="g")["error"].count("no loop is saved"), 1)
        self.assertEqual(self.post("start", expect=400, flow="ghost", goal="g")["error"].count("ghost"), 1)
        self.assertEqual(self.post("start", expect=400, flow="self", goal="g", workdir="relative")["error"].count("absolute"), 1)
        self.assertFalse((self.structure / ".loops").exists())

    def test_a_loop_runs_fail_then_pass_over_http(self):
        self.save()
        started = self.post("start", flow="self", goal="Make the check pass.", workdir=str(self.work))
        run = started["run"]
        self.assertEqual((started["ok"], started["status"], started["reason"]), (True, "running", ""))
        row = self.wait(run, "passed")
        # The controller records the final status and then exits, releasing its lock: `live` is False a moment after
        # the status turns "passed", so wait for the lock to go before asserting that it is released.
        end = time.monotonic() + 10
        while row["live"] and time.monotonic() < end:
            time.sleep(0.05)
            row = self.wait(run, "passed")
        self.assertEqual((row["flow"], row["attempts"], row["limit"], row["live"]), ("self", 2, 4, False))
        self.assertEqual(row["last_check"], {"outcome": "pass", "exit": 0})
        self.assertIsNone(row["cost"])
        status, doc, raw = self.call("GET", f"/api/loop/run?id={run}")
        self.assertEqual(status, 200)
        self.assertEqual((doc["run"]["status"], doc["run"]["live"]), ("passed", False))
        first, second = doc["attempts"]
        self.assertIn("check call 1", first["check_output"])
        self.assertIn("check call 2", second["check_output"])
        self.assertIn("Make the check pass.", first["message"])
        self.assertIn("check call 1", second["message"])
        self.assertEqual((doc["definition"]["workdir"], doc["definition"]["goal"]), (str(self.work), "Make the check pass."))
        self.assertIn(b'"cost": null', raw)  # unknown is null in the JSON, never 0
        self.assertEqual((self.work / ".count").read_text().strip(), "2")

    def test_no_check_is_an_invalid_run_with_no_attempt(self):
        self.post("save", flow="self", settings={"limits": {"attempts": 3}}, rev="")
        started = self.post("start", flow="self", goal="Do it.")
        self.assertEqual(started["status"], "invalid")
        self.assertIn("no check command", started["reason"])
        row, = self.loops()["runs"]
        self.assertEqual((row["status"], row["attempts"]), ("invalid", 0))
        doc = self.call("GET", f"/api/loop/run?id={started['run']}")[1]
        self.assertEqual(doc["attempts"], [])

    def test_cancel_a_running_loop(self):
        hanging = self.serve(loop_executor_spec={"kind": "scripted", "attempts": [{"hang": True}]})  # the agent turn waits for a cancel
        self.save()
        run = self.call("POST", "/api/loop", {"op": "start", "flow": "self", "goal": "g", "workdir": str(self.work)}, httpd=hanging)[1]["run"]
        row = self.wait(run, "running")
        end = time.monotonic() + 10
        while not row["live"] and time.monotonic() < end:  # the controller takes the run's lock a moment after it starts
            time.sleep(0.05)
            row = self.wait(run, "running")
        self.assertEqual(self.post("cancel", run=run), {"ok": True, "run": run})
        self.assertEqual(self.wait(run, "cancelled")["attempts"], 1)
        self.assertEqual(self.post("cancel", expect=409, run=run)["error"].count("already cancelled"), 1)

    def settle(self, run, *final, seconds=30):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            detail = self.call("GET", f"/api/loop/run?id={run}")[1]
            if detail["run"]["status"] in final:
                return detail
            time.sleep(0.05)
        self.fail(f"run {run} did not reach {final}")

    def test_release_3_listing_run_detail_and_ops_over_http(self):
        first = self.save()
        self.save(first["rev"], goal="Second.")
        self.assertEqual(len(self.entry()["versions"]), 1)
        version = self.entry()["versions"][0]["version"]
        rev = self.entry()["rev"]
        self.assertEqual(self.post("restore", expect=409, flow="self", version=version, rev="ff")["rev"], rev)
        self.assertIn("not a version", self.post("restore", expect=400, flow="self", version="../x", rev=rev)["error"])
        restored = self.post("restore", flow="self", version=version, rev=rev)
        self.assertEqual((restored["rev"], restored["before"]["goal"]), (first["rev"], "Second."))
        trial = self.post("start", flow="self", goal="g", workdir=str(self.work), settings={"check": {"command": TRUE, "timeout": 20}, "limits": {"attempts": 1}})["run"]
        detail = self.settle(trial, "passed")
        row = next(r for r in self.loops()["runs"] if r["run"] == trial)
        self.assertEqual((row["trial"], row["passed_by"], row["waiting"], len(row["settings_sha256"])), (True, "check", None, 64))
        step = detail["attempts"][0]["steps"][0]
        self.assertEqual(set(step), {"step", "try", "message", "reply", "findings"})
        self.assertIn("g", step["message"])
        self.assertEqual(self.entry()["rev"], first["rev"])  # the saved loop is the restored one; the trial changed nothing
        self.assertEqual(self.post("pause", expect=409, run=trial)["error"].count("passed"), 1)
        self.assertEqual(self.post("resume", expect=409, run=trial)["error"].count("passed"), 1)
        self.assertEqual(self.post("resume", expect=400, run=trial, choice="maybe")["error"].count("choice"), 1)
        self.assertEqual(self.post("answer", expect=409, run=trial, answer="approve")["error"].count("passed"), 1)
        self.assertEqual(self.post("pause", expect=404, run="20261121-043755-90a7")["error"].count("no run"), 1)
        for body in ({"op": "pause"}, {"op": "resume", "run": "r", "choice": 1}, {"op": "answer", "run": "r"}, {"op": "restore", "flow": "self"}):
            self.assertEqual(self.call("POST", "/api/loop", body)[0], 400)
        demo = self.serve(demo=True)
        for body in ({"op": "pause", "run": trial}, {"op": "restore", "flow": "self", "version": version, "rev": ""}):
            self.assertEqual(self.call("POST", "/api/loop", body, httpd=demo)[0], 403)

    def test_run_ids_are_validated(self):
        for bad in ("..%2Fx", "x", "", "20261121-043755-90AZ"):
            with self.subTest(bad=bad):
                self.assertEqual(self.call("GET", f"/api/loop/run?id={bad}")[0], 400)
        self.assertEqual(self.call("GET", "/api/loop/run")[0], 400)
        self.assertEqual(self.call("GET", "/api/loop/run?id=20261121-043755-90a7")[0], 404)
        self.assertEqual(self.call("GET", "/api/loop/run?id=20261121-043755-90a7&id=20261121-043755-90a8")[0], 400)
        self.assertEqual(self.post("cancel", expect=400, run="../x")["error"].count("not a run id"), 1)
        self.assertEqual(self.post("cancel", expect=404, run="20261121-043755-90a7")["error"].count("no run"), 1)

    def test_demo_mode_refuses_posts_and_lists_made_up_loops_only(self):
        demo = self.serve(demo=True)
        for body in ({"op": "save", "flow": "self", "settings": self.SETTINGS, "rev": ""}, {"op": "start", "flow": "self", "goal": "g"},
                     {"op": "pause", "run": "20261123-080000-a1b2"}, {"op": "cancel", "run": "20261123-080000-a1b2"}):
            self.assertEqual(self.call("POST", "/api/loop", body, httpd=demo)[0], 403)
        listing = self.call("GET", "/api/loops", httpd=demo)[1]
        self.assertEqual([loop["flow"] for loop in listing["loops"]], ["watch-build", "nightly-review"])  # nothing of the project's own
        self.assertEqual([(row["flow"], row["status"], row["timing"]["kind"]) for row in listing["runs"]],
                         [("watch-build", "running", "interval"), ("nightly-review", "paused", "timebox")])
        self.assertEqual(self.call("GET", "/api/loop/run?id=20261121-043755-90a7", httpd=demo)[0], 404)
        status, detail, _ = self.call("GET", f"/api/loop/run?id={listing['runs'][0]['run']}", httpd=demo)
        self.assertEqual((status, detail["run"]["status"], detail["run"]["timing"]["wakes"]), (200, "running", 3))
        self.assertFalse((self.structure / ".loops").exists())

    def test_the_demo_snapshot_draws_the_two_demo_loops_as_flows(self):
        demo = self.serve(demo=True)
        flows = self.call("GET", "/api/snapshot", httpd=demo)[1]["structure"]["flows"]
        self.assertEqual([(flow["id"], flow["path"][0] == flow["path"][1]) for flow in flows], [("watch-build", True), ("nightly-review", True)])

    def test_protections_like_the_other_endpoints(self):
        body = {"op": "save", "flow": "self", "settings": self.SETTINGS, "rev": ""}
        self.assertEqual(self.call("POST", "/api/loop", body, headers={"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.call("POST", "/api/loop", b"{}", headers={"Content-Type": "text/plain"})[0], 415)
        self.assertEqual(self.call("POST", "/api/loop", b"{not json")[0], 400)
        self.assertEqual(self.call("GET", "/api/loop")[0], 405)
        self.assertEqual(self.call("POST", "/api/loops", body)[0], 405)
        self.assertEqual(self.call("POST", "/api/loop/run", body)[0], 405)
        self.assertFalse((self.structure / ".loops").exists())

    def test_a_valueerror_is_answered_not_dropped(self):
        from agentgraph import loopapi
        with patch.object(loopapi, "save", side_effect=ValueError("surrogates not allowed")):
            status, body, _ = self.call("POST", "/api/loop", {"op": "save", "flow": "self", "settings": self.SETTINGS, "rev": ""})
        self.assertEqual(status, 400)
        self.assertIn("surrogates", body["error"])

    def test_scratch_is_reported(self):
        scratched = self.serve(loop_scratch=self.tmp / "scratch")
        self.assertTrue(self.call("GET", "/api/loops", httpd=scratched)[1]["scratch"])


class ImproveEndpointTests(unittest.TestCase):
    """GET and POST /api/improve on temporary folders only (config root, ledger root, preset file)."""

    def setUp(self):
        from agentgraph import improve
        self.improve = improve
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.root, self.ledger = self.tmp / "config", self.tmp / "ledgers"
        (self.root / "oh-my-opencode-slim").mkdir(parents=True)
        self.ledger.mkdir()
        self.rel = "oh-my-opencode-slim/designer_append.md"
        self.file = self.root / self.rel
        self.original = b"Be brief.\n"
        self.file.write_bytes(self.original)
        self.home = self.ledger / "memory"
        self.record = improve.propose(self.home, self.root, "Shorter", "too long", [(self.rel, "Be briefer.\n")])
        self.enterContext(patch.object(server, "build_snapshot", side_effect=AssertionError("unexpected live read")))
        self.httpd = server.make_server(0, web_dir=self.tmp, graph_dir=self.tmp / "graphs", cwd=self.tmp, session="root",
                                        skills_config=self.tmp / "none.json", ledger_root=self.ledger,
                                        improve_config_root=self.root)
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(self.httpd.server_close)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.httpd.shutdown)

    def call(self, method, path="/api/improve", body=None, headers=None):
        port = self.httpd.server_port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            sent = {"Origin": f"http://127.0.0.1:{port}", **(headers or {})}
            data = None
            if body is not None:
                data = body if isinstance(body, bytes) else json.dumps(body).encode()
                sent.setdefault("Content-Type", "application/json")
            conn.request(method, path, body=data, headers=sent)
            response = conn.getresponse()
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
        finally:
            conn.close()

    def act(self, action, **extra):
        """As the page sends it: an approve or a revert carries its confirmation unless the test overrides it (`confirm=None` leaves it out)."""
        body = {"action": action, "id": self.record["id"], **extra}
        if action in ("approve", "revert") and "confirm" not in extra:
            body["confirm"] = f"{action}:{self.record['id']}"
        if body.get("confirm", 0) is None:
            del body["confirm"]
        return self.call("POST", body=body)

    def untouched(self):
        self.assertEqual(self.file.read_bytes(), self.original)
        self.assertEqual(self.improve.show(self.home, self.root, self.record["id"])["state"], "drafted")
        self.assertFalse((self.home / "improvements.jsonl").exists())

    def test_v11_approve_without_or_with_a_wrong_confirmation_is_refused_and_changes_nothing(self):
        for confirm in (None, "", "approve", "revert:" + self.record["id"], "approve:other", "approve:" + self.record["id"] + " "):
            with self.subTest(confirm=confirm):
                status, body = self.act("approve", note="yes", confirm=confirm)
                self.assertEqual(status, 400)
                self.assertIn("confirm", body["error"])
                self.assertIn("approve:" + self.record["id"], body["error"])  # it says what to send
                self.untouched()
        status, body = self.act("approve", confirm=7)  # not text: the body is not what the endpoint expects
        self.assertEqual(status, 400)
        self.untouched()

    def test_v11_revert_without_or_with_a_wrong_confirmation_is_refused_and_changes_nothing(self):
        self.assertEqual(self.act("approve")[0], 200)
        rows = (self.home / "improvements.jsonl").read_text()
        for confirm in (None, "", "approve:" + self.record["id"], "revert:other"):
            with self.subTest(confirm=confirm):
                status, body = self.act("revert", confirm=confirm)
                self.assertEqual(status, 400)
                self.assertIn("revert:" + self.record["id"], body["error"])
                self.assertEqual(self.file.read_bytes(), b"Be briefer.\n")
                self.assertEqual(self.improve.show(self.home, self.root, self.record["id"])["state"], "applied")
                self.assertEqual((self.home / "improvements.jsonl").read_text(), rows)

    def test_v11_a_revert_through_the_endpoint_writes_a_ledger_row_after_the_approve_row(self):
        self.act("approve", note="yes")
        self.act("revert", note="worse")
        rows = [json.loads(line) for line in (self.home / "improvements.jsonl").read_text().splitlines()]
        self.assertEqual([row["kind"] for row in rows], ["proposal", "revert"])
        self.assertEqual((rows[1]["by"], rows[1]["by_words"], rows[1]["proposal"]), ("user", "worse", self.record["id"]))

    def test_v11_reject_and_reopen_need_no_confirmation(self):
        self.assertEqual(self.act("reject", note="not now")[0], 200)
        self.assertEqual(self.act("reopen")[0], 200)

    def test_list_and_show(self):
        status, body = self.call("GET")
        self.assertEqual(status, 200)
        item, = body["proposals"]
        self.assertEqual((item["id"], item["state"], item["files"], item["added"], item["removed"]),
                         (self.record["id"], "drafted", [self.rel], 1, 1))
        self.assertEqual(item["summary"]["verdict"], "not enough runs")
        self.assertNotIn("changes", item)
        status, body = self.call("GET", f"/api/improve?id={self.record['id']}")
        self.assertEqual(status, 200)
        self.assertIn("+Be briefer.", body["files"][0]["diff"])
        self.assertEqual(body["changes"][0]["new_text"], "Be briefer.\n")
        self.assertEqual(self.call("GET", "/api/improve?id=nope")[0], 404)
        self.assertEqual(self.call("GET", "/api/improve?id=../x")[0], 400)

    def test_approve_then_revert(self):
        status, body = self.act("approve", note="yes please")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["state"], "applied")
        self.assertEqual((body["history"][-1]["who"], body["history"][-1]["note"]), ("user", "yes please"))
        self.assertEqual(self.file.read_bytes(), b"Be briefer.\n")
        self.assertTrue((self.home / "improvements.jsonl").is_file())
        self.assertEqual(self.call("GET")[1]["proposals"][0]["state"], "applied")
        status, body = self.act("revert")
        self.assertEqual((status, body["state"]), (200, "reverted"))
        self.assertEqual(self.file.read_bytes(), self.original)

    def test_approve_refused_when_the_file_changed_and_revert_when_edited(self):
        self.file.write_bytes(b"edited\n")
        status, body = self.act("approve")
        self.assertEqual(status, 400)
        self.assertIn("changed since", body["error"])
        self.assertEqual(self.file.read_bytes(), b"edited\n")
        self.file.write_bytes(self.original)
        self.assertEqual(self.act("approve")[0], 200)
        self.file.write_bytes(b"hand edit\n")
        status, body = self.act("revert")
        self.assertEqual(status, 400)
        self.assertEqual(self.file.read_bytes(), b"hand edit\n")

    def test_a_valueerror_from_the_proposal_code_is_answered_not_dropped(self):
        with patch.object(self.improve, "approve", side_effect=ValueError("surrogates not allowed")):
            status, body = self.act("approve", note="yes")
        self.assertEqual(status, 400)
        self.assertIn("surrogates", body["error"])

    def test_reject_changes_no_file_and_needs_a_reason(self):
        self.assertEqual(self.act("reject")[0], 400)
        status, body = self.act("reject", note="not now")
        self.assertEqual((status, body["state"]), (200, "rejected"))
        self.assertEqual(self.file.read_bytes(), self.original)
        self.assertEqual(self.act("approve")[0], 400)

    def test_reopen_undoes_a_reject(self):
        self.assertEqual(self.act("reopen")[0], 400)  # not rejected
        self.act("reject", note="not now")
        status, body = self.act("reopen")
        self.assertEqual((status, body["state"], body["history"][-1]["who"]), (200, "drafted", "user"))
        self.assertEqual(self.act("approve")[0], 200)
        self.assertEqual(self.file.read_bytes(), b"Be briefer.\n")

    def test_bad_requests_and_protections(self):
        for body in ({"action": "approve"}, {"action": "force", "id": self.record["id"]},
                     {"action": "approve", "id": 3}, {"action": "approve", "id": "x", "force": True},
                     {"action": "approve", "id": "x", "note": 1}, [1]):
            with self.subTest(body=body):
                self.assertEqual(self.call("POST", body=body)[0], 400)
        self.assertEqual(self.act("approve", note="x", **{"extra": 1})[0], 400)
        self.assertEqual(self.call("POST", headers={"Origin": "http://evil.example"},
                                   body={"action": "approve", "id": self.record["id"]})[0], 403)
        self.assertEqual(self.call("POST", body=b"{}", headers={"Content-Type": "text/plain"})[0], 415)
        self.assertEqual(self.call("DELETE")[0], 405)
        self.assertEqual(self.file.read_bytes(), self.original)


class SetupPresetAddEndpointTests(unittest.TestCase):
    """POST /api/setup op "preset-add" builds a preset from scratch (the active preset's agents, the models picked) or
    copies one, on temporary folders only; preset-restore undoes it byte for byte."""

    PRESET = {"preset": "normal", "presets": {
        "normal": {"orchestrator": {"model": "a/one", "prompt": "Lead."}, "fixer": {"model": "a/two", "variant": "high"}},
        "fast": {"orchestrator": {"model": "a/three"}, "fixer": {"model": "a/three"}}}}

    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.config = self.tmp / "oh-my-opencode-slim.json"
        self.config.write_text(json.dumps(self.PRESET, indent=2) + "\n", encoding="utf-8", newline="\n")
        for folder in ("agents", "structure", "commands"):
            (self.tmp / folder).mkdir()
        self.enterContext(patch.object(server, "build_snapshot", side_effect=AssertionError("unexpected live read")))
        self.httpd = server.make_server(0, web_dir=self.tmp, graph_dir=self.tmp / "graphs", cwd=self.tmp, session="root",
                                        skills_config=self.config, skills_map=self.tmp / "SKILLS.md",
                                        skills_backups=self.tmp / "backups", agents_dir=self.tmp / "agents",
                                        structure_dir=self.tmp / "structure", commands_dir=self.tmp / "commands",
                                        setups_dir=self.tmp / "setups")
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(self.httpd.server_close)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.httpd.shutdown)

    def post(self, body):
        port = self.httpd.server_port
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("POST", "/api/setup", body=json.dumps(body).encode(),
                         headers={"Origin": f"http://127.0.0.1:{port}", "Content-Type": "application/json"})
            response = conn.getresponse()
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    def presets(self):
        return json.loads(self.config.read_bytes())["presets"]

    def test_from_scratch_with_a_default_and_one_agent_and_undo(self):
        before = self.config.read_bytes()
        status, body = self.post({"op": "preset-add", "name": "mine", "default_model": "b/base#max",
                                  "models": {"fixer": "c/fix"}})
        self.assertEqual(status, 200, body)
        self.assertEqual((body["base"], body["from"], body["models"]),
                         (None, "normal", {"fixer": "c/fix", "orchestrator": "b/base#max"}))
        self.assertEqual(self.presets()["mine"], {"orchestrator": {"model": "b/base", "prompt": "Lead.", "variant": "max"},
                                                  "fixer": {"model": "c/fix"}})
        self.assertEqual(json.loads(self.config.read_bytes())["preset"], "normal")
        status, _ = self.post({"op": "preset-restore", "record": body["record"]})
        self.assertEqual((status, self.config.read_bytes()), (200, before))

    def test_a_copy_with_one_agent_changed(self):
        status, body = self.post({"op": "preset-add", "name": "quick", "base": "fast", "models": {"fixer": "d/four"}})
        self.assertEqual(status, 200, body)
        self.assertEqual(self.presets()["quick"], {"orchestrator": {"model": "a/three"}, "fixer": {"model": "d/four"}})

    def test_refusals_write_nothing(self):
        before = self.config.read_bytes()
        for body, message in (({"op": "preset-add", "name": "x", "models": {"ghost": "a/b"}}, "no entry"),
                              ({"op": "preset-add", "name": "x", "models": {"fixer": "nomodel"}}, "provider/model"),
                              ({"op": "preset-add", "name": "x", "default_model": "a/b#"}, "variant"),
                              ({"op": "preset-add", "name": "x", "models": ["fixer"]}, "expected"),
                              ({"op": "preset-add", "name": "x", "base": "nope"}, "unknown preset"),
                              ({"op": "preset-add", "name": "normal"}, "exists already")):
            with self.subTest(body=body):
                status, answer = self.post(body)
                self.assertEqual(status, 400, answer)
                self.assertIn(message, answer["error"])
        self.assertEqual(self.config.read_bytes(), before)


# --- the snapshot poll: the cache of small files, and the validator -------------------------------------------------

_PACKAGE = os.path.dirname(os.path.abspath(agentgraph.__file__)) + os.sep
_OPENS = None  # while a list: every file opened (path, names of the package's functions on the stack)


def _watch_opens(event, args):
    if _OPENS is None or event != "open" or not isinstance(args[0], (str, bytes, os.PathLike)):
        return
    names = set()
    frame = sys._getframe(1)
    while frame is not None:
        if frame.f_code.co_filename.startswith(_PACKAGE):
            names.add(frame.f_code.co_name)
        frame = frame.f_back
    _OPENS.append((os.fsdecode(args[0]), names))


sys.addaudithook(_watch_opens)  # a hook cannot be removed: it does nothing unless a test is counting

FROZEN_NOW = 1_900_000_000.0
FLOW_TEXT = "path: orchestrator -> impl-openai\nname: build-it\ncommand: on\n\nBuild it, then report.\n"
SESSION_TABLES = (
    "CREATE TABLE session_v2 (id TEXT, parent_id TEXT, agent TEXT, model TEXT, title TEXT, directory TEXT, cost REAL, "
    "tokens_input INT, tokens_output INT, time_created INT, time_updated INT, time_busy INT, time_idle INT, "
    "tokens_cache_read INT, tokens_cache_write INT)",
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INT, time_created INT, "
    "time_updated INT, data TEXT)",
)


def settle(path, seconds=3600):
    """A file as old as one that has been there a while (the cache keeps no file changed in the last moments)."""
    stamp = time.time_ns() - int(seconds * 1_000_000_000)
    os.utime(path, ns=(stamp, stamp))


CLOCK_HEADER_NAME = server.CLOCK_HEADER


class SnapshotPollTests(unittest.TestCase):
    """GET /api/snapshot against a real fixture (a structure folder, skills, agents, graphs, a sessions database), with
    the build's clock held still so that two polls of the same inputs are the same bytes."""

    SKILLS = 12

    def setUp(self):
        self.clock = FROZEN_NOW
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        home = self.root / "home"
        self.config = home / "config"
        self.graphs, self.project, self.structure = self.root / "graphs", self.root / "project", self.root / "structure"
        for folder in (self.config / "agents", self.config / "skills", home / "ledger" / "memory-p", self.graphs,
                       self.project):
            folder.mkdir(parents=True)
        shutil.copytree(Path(__file__).resolve().parent.parent / "structure", self.structure)
        (self.structure / "flows").mkdir(exist_ok=True)
        (self.structure / "flows" / "build-it.md").write_text(FLOW_TEXT, encoding="utf-8")
        names = ("orchestrator", "impl-openai", "impl-claude", "verifier", "reviewer", "explorer", "oracle", "designer")
        self.preset = self.config / "oh-my-opencode-slim.json"
        self.preset.write_text(json.dumps({"preset": "p", "presets": {"p": {n: {"model": "openai/gpt-6.1"} for n in names}}}))
        self.opencode_json = self.config / "opencode.json"
        self.opencode_json.write_text(json.dumps({"mcp": {"one": {"type": "local", "command": ["true"]}}}))
        for number in range(self.SKILLS):
            self.skill(f"skill-{number:02d}", f"Skill number {number}.")
        for name in ("added-one", "added-two"):
            self.agent(name, "openai/x")
        for number in range(2):
            self.graph(f"task{number}", goal="go")
        self.db = self.root / "sessions.db"
        conn = sqlite3.connect(self.db)
        for statement in SESSION_TABLES:
            conn.execute(statement)
        conn.commit()
        conn.close()
        self.session("root", None, "orchestrator")
        for number in range(4):
            self.session(f"s{number}", "root", ("impl-openai", "verifier")[number % 2])
        for path in self.root.rglob("*"):
            if path.is_file():
                settle(path)
        real_build = self.real_build = server.build_snapshot
        self.enterContext(patch.object(server, "build_snapshot",
                                       side_effect=lambda **kwargs: real_build(**kwargs, now=FROZEN_NOW)))
        self.httpd = server.make_server(
            0, web_dir=Path(__file__).resolve().parent.parent / "agentgraph" / "web", graph_dir=self.graphs,
            cwd=self.project, session="root", structure_dir=self.structure, skills_config=self.preset,
            skills_map=self.root / "SKILLS.md", skills_backups=self.root / "backups", skills_profiles=self.root / "profiles",
            skills_dir=self.config / "skills", agents_dir=self.config / "agents", opencode_dir=self.config,
            ledger_root=home / "ledger", commands_dir=self.root / "commands", sessions_db=self.db,
            setups_dir=self.root / "setups", mode_file=self.root / "mode.json",
            toolkit_dir=Path(__file__).resolve().parent.parent)
        self.cache = getattr(self.httpd, "read_cache", None)
        thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.addCleanup(self.httpd.server_close)
        thread.start()
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.httpd.shutdown)

    # -- the fixture's parts, each one changeable

    def skill(self, name, description, *, old=True):
        path = self.config / "skills" / name / "SKILL.md"
        path.parent.mkdir(exist_ok=True)
        path.write_text(f"---\nname: {name}\ndescription: {description}\n---\n\nBody.\n" + "text\n" * 20, encoding="utf-8")
        if old:
            settle(path, 3000)
        return path

    def agent(self, name, model):
        path = self.config / "agents" / f"{name}.md"
        path.write_text(f"---\n# agentgraph: added (test)\nmodel: {model}\n---\nAn agent.\n", encoding="utf-8")
        settle(path, 3000)

    def graph(self, task, *, goal, old=True, session=None):
        nodes = [{"id": f"n{k}", "agent": "impl-openai", "goal": "g", "status": "passed" if k < 2 else "running",
                  "depends_on": [f"n{k - 1}"] if k else [], "scope": ["a.py"], "done_when": "tests pass",
                  "evidence": "ok" if k < 2 else "",
                  **({"session": session} if session and k == 2 else {})} for k in range(3)]
        events = [{"time": self.clock - 500 + e, "node": "n0", "kind": "note", "text": f"e{e}"} for e in range(20)]
        path = self.graphs / f"{task}.json"
        path.write_text(json.dumps({"task": task, "goal": goal, "status": "running", "created": self.clock - 5000,
                                    "updated": self.clock - 5, "session": "root", "revision": 1, "nodes": nodes,
                                    "events": events}), encoding="utf-8")
        if old:
            settle(path, 3000)

    def session(self, ident, parent, agent):
        model = json.dumps({"id": "gpt-6.1", "providerID": "openai"})
        conn = sqlite3.connect(self.db)
        conn.execute("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,1.0,1,1,?,?,?,?,0,0)",
                     (ident, parent, agent, model, f"title {ident}", str(self.project), int(self.clock * 1000) - 9000,
                      int(self.clock * 1000) - 10, int(self.clock * 1000), None))
        conn.commit()
        conn.close()

    # -- polling

    def test_cache_usage_reaches_the_browser_as_well_as_the_cli(self):
        with patch.object(snapshot_json, "cache_totals", return_value={"cache_read": 811, "cache_write": 19}) as totals:
            doc = json.loads(self.body())
        self.assertEqual(doc["totals"]["cache_read"], 811)
        self.assertEqual(doc["totals"]["cache_write"], 19)
        self.assertEqual(totals.call_args.args[1], self.db)
        self.assertEqual({s.id for s in totals.call_args.args[0]}, {"root", "s0", "s1", "s2", "s3"})

    def get(self, headers=None, method="GET", query=""):
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_port, timeout=60)
        try:
            conn.request(method, "/api/snapshot" + query, headers=headers or {})
            response = conn.getresponse()
            body = response.read()
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            return response.status, response.headers, body
        finally:
            conn.close()

    def body(self, **kwargs):
        status, headers, body = self.get(**kwargs)
        self.assertEqual(status, 200, body[:300])
        return body

    def counted_poll(self, everywhere=False):
        """The opens of one poll: (path, the package's functions on the stack). A file opened by its name inside an
        open folder (`dir_fd`) shows with that bare name, so `everywhere` keeps those too."""
        global _OPENS
        _OPENS = []
        try:
            self.body()
            return [(path, names) for path, names in _OPENS if everywhere or path.startswith(str(self.root))]
        finally:
            _OPENS = None

    def markdown_opens(self):
        """What one poll opens of skills, agent files and the structure folder's files (all `.md`, by path or by name
        inside a folder): the fixture's SKILLS.md is not one of them (there is none: the open fails)."""
        return sorted(os.path.basename(path) for path, _ in self.counted_poll(everywhere=True)
                      if path.endswith(".md") and os.path.basename(path) != "SKILLS.md")

    def cached_opens(self, opens):
        """The opens of the files the cache stands for (the skills' heads, the structure's agent files and flows, the
        graphs, the preset and agent files of the roster)."""
        kinds = {"skills_document", "load_structure", "load_flows", "read_graph_text", "_load_roster"}
        # A folder opened to look a file up in it without following a link (the graphs' folder, on every call: that
        # check is never skipped) is not a file read.
        return [path for path, names in opens if names & kinds and not os.path.isdir(path)]

    def need_cache(self):
        self.assertIsNotNone(self.cache, "the server keeps no read cache")
        return self.cache

    # -- the tests

    def test_the_second_poll_of_unchanged_files_opens_none_of_the_cached_kinds(self):
        self.need_cache()
        first, second, third = (self.counted_poll(everywhere=True) for _ in range(3))
        for opens in (first,):
            self.assertGreaterEqual(len(self.cached_opens(opens)), self.SKILLS + 2 + 2, "the detector sees nothing")
        self.assertEqual(self.cached_opens(second), [])
        self.assertEqual(self.cached_opens(third), [])
        skills = [path for path, _ in second if path.endswith("SKILL.md")]
        self.assertLessEqual(len(skills), self.SKILLS)  # only the readers outside the cache are left
        self.cache.enabled = False
        self.assertGreaterEqual(len(self.cached_opens(self.counted_poll())), self.SKILLS + 4)  # the detector sees them again

    def settings_opens(self):
        """What one poll opens of the preset file and of opencode.json (by path: the readers use no folder handle)."""
        return sorted(os.path.basename(path) for path, _ in self.counted_poll(everywhere=True)
                      if os.path.basename(path) in (self.preset.name, self.opencode_json.name))

    def test_the_second_poll_opens_neither_the_preset_file_nor_opencode_json(self):
        self.need_cache()
        first = self.settings_opens()
        self.assertTrue({self.preset.name, self.opencode_json.name} <= set(first), "the detector sees nothing")
        self.assertEqual(self.settings_opens(), [])
        self.assertEqual(self.settings_opens(), [])
        self.assertNotIn(b'"two"', self.body())
        self.opencode_json.write_text(json.dumps({"mcp": {"two": {"type": "remote", "url": "https://x.invalid"}}}))
        settle(self.opencode_json, 100)
        self.assertEqual(set(self.settings_opens()), {self.opencode_json.name})  # that file alone, once
        self.assertIn(b'"two"', self.body())
        self.assertEqual(self.settings_opens(), [])
        self.preset.write_text(json.dumps({"preset": "q", "presets": {"q": {"orchestrator": {"model": "openai/gpt-6.1"}}}}))
        settle(self.preset, 100)
        self.assertIn(self.preset.name, self.settings_opens())
        self.assertEqual(self.settings_opens(), [])
        self.cache.enabled = False
        self.assertTrue({self.preset.name, self.opencode_json.name} <= set(self.settings_opens()))  # and it sees them again

    def test_one_changed_file_is_read_again_alone(self):
        self.need_cache()
        self.body()
        self.body()
        self.skill("skill-03", "Changed.", old=False)
        settle(self.config / "skills" / "skill-03" / "SKILL.md", 100)
        opens = self.counted_poll()
        self.assertEqual([Path(path).parent.name for path in self.cached_opens(opens)], ["skill-03"])
        self.assertIn(b"Changed.", self.body())
        self.assertEqual(self.cached_opens(self.counted_poll()), [])
        self.graph("task1", goal="a new goal", old=False)
        settle(self.graphs / "task1.json", 100)
        self.assertEqual([os.path.basename(path) for path in self.cached_opens(self.counted_poll(everywhere=True))],
                         ["task1.json"])  # one graph, opened by its name inside its folder
        self.assertIn(b"a new goal", self.body())

    def test_added_removed_and_renamed_files_show_on_the_next_poll(self):
        self.need_cache()
        self.body()
        self.body()
        self.skill("skill-99", "Brand new skill.")
        self.assertIn(b"Brand new skill.", self.body())
        (self.config / "skills" / "skill-99").rename(self.config / "skills" / "skill-98")
        body = self.body()
        self.assertIn(b"skill-98", body)
        self.assertNotIn(b"skill-99", body)
        shutil.rmtree(self.config / "skills" / "skill-98")
        self.assertNotIn(b"skill-98", self.body())
        self.graph("task9", goal="far away goal")
        self.assertIn(b"far away goal", self.body())
        (self.graphs / "task9.json").unlink()
        self.assertNotIn(b"far away goal", self.body())
        self.agent("added-three", "openai/y")
        self.assertIn(b"added-three", self.body())
        (self.config / "agents" / "added-three.md").rename(self.config / "agents" / "added-four.md")
        body = self.body()
        self.assertIn(b"added-four", body)
        self.assertNotIn(b"added-three", body)
        flows = self.structure / "flows"
        (flows / "build-it.md").rename(flows / "make-it.md")
        self.assertIn(b"make-it", self.body())

    def test_files_rewritten_with_the_same_size_at_once_are_all_seen(self):
        self.need_cache()
        self.body()
        for letter in "bcdefg":  # no pause, no change of size, no backdating: the worst case for a stamp
            self.skill("skill-00", f"Skill number {letter}.", old=False)
            self.graph("task0", goal=f"goal {letter}", old=False)
            body = self.body()
            self.assertIn(f"Skill number {letter}.".encode(), body)
            self.assertIn(f"goal {letter}".encode(), body)

    def test_the_second_poll_opens_no_skill_agent_or_structure_file(self):
        self.need_cache()
        first = self.markdown_opens()
        second = self.markdown_opens()
        self.assertGreater(len(first), 40, "the detector sees nothing")
        self.assertEqual(second, [])
        self.assertEqual(self.markdown_opens(), [])
        self.cache.enabled = False
        plain = self.markdown_opens()  # no cache: every reader opens its file again, the skills and agents several times
        self.assertGreaterEqual(len(plain), len(first))
        self.assertTrue(set(first) <= set(plain))

    def test_a_changed_file_is_the_only_one_opened_again(self):
        self.need_cache()
        self.markdown_opens()
        self.markdown_opens()
        changes = {"skill": (self.skill, ("skill-04", "Rewritten line.")),
                   "agent": (self.agent, ("added-one", "openai/other-model"))}
        for name, (write, args) in changes.items():
            with self.subTest(change=name):
                write(*args)
                again = self.markdown_opens()
                self.assertTrue(again and set(again) == {"SKILL.md" if name == "skill" else "added-one.md"}, again)
                self.assertEqual(self.markdown_opens(), [])
        agent = next(self.structure.glob("*/impl-openai.md"))
        agent.write_text(agent.read_text(encoding="utf-8") + "\nAnd more words.\n", encoding="utf-8")
        settle(agent, 500)
        self.assertEqual(set(self.markdown_opens()), {"impl-openai.md"})
        self.assertEqual(self.markdown_opens(), [])
        flow = self.structure / "flows" / "build-it.md"
        flow.write_text(FLOW_TEXT.replace("Build it", "Make it"), encoding="utf-8")
        settle(flow, 500)
        self.assertEqual(set(self.markdown_opens()), {"build-it.md"})
        self.assertEqual(self.markdown_opens(), [])

    def test_a_new_removed_or_renamed_agent_file_shows_on_the_next_poll(self):
        self.need_cache()
        self.markdown_opens()
        self.markdown_opens()
        group = next(self.structure.glob("*/impl-openai.md")).parent
        cache = self.cache

        def same_as_uncached():
            warm = self.body()
            cache.enabled = False
            plain = self.body()
            cache.enabled = True
            self.assertEqual(warm, plain)
            return warm

        before = same_as_uncached()
        (group / "newcomer.md").write_text((group / "impl-openai.md").read_text(encoding="utf-8"), encoding="utf-8")
        settle(group / "newcomer.md", 500)
        self.assertIn("newcomer.md", sorted(os.path.basename(path) for path, _ in self.counted_poll(everywhere=True)))
        same_as_uncached()
        (group / "newcomer.md").rename(group / "renamed.md")
        self.assertIn("renamed.md", self.markdown_opens())  # a name not seen before is read; nothing else is
        self.assertEqual(self.markdown_opens(), [])
        same_as_uncached()
        (group / "renamed.md").unlink()
        self.assertEqual(same_as_uncached(), before)
        self.assertEqual(self.markdown_opens(), [])
        self.agent("added-five", "openai/z")
        self.assertIn(b"added-five", self.body())
        (self.config / "agents" / "added-five.md").unlink()
        self.assertNotIn(b"added-five", self.body())

    def links(self):
        """Swaps of a file or a folder for a link, each one a file the readers open without following a link."""
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir(exist_ok=True)

        def swap(path, target):
            path = Path(path)
            temp = path.with_name(path.name + ".swap")
            os.symlink(target, temp)
            os.replace(temp, path)

        def skill():
            copy = elsewhere / "SKILL.md"
            shutil.copyfile(self.config / "skills" / "skill-02" / "SKILL.md", copy)
            swap(self.config / "skills" / "skill-02" / "SKILL.md", copy)

        def agent_file():
            copy = elsewhere / "added-two.md"
            shutil.copyfile(self.config / "agents" / "added-two.md", copy)
            swap(self.config / "agents" / "added-two.md", copy)

        def structure_file():
            path = next(self.structure.glob("*/impl-openai.md"))
            copy = elsewhere / "impl-openai.md"
            shutil.copyfile(path, copy)
            swap(path, copy)

        def agents_folder():
            moved = self.root / "agents-moved"
            shutil.copytree(self.config / "agents", moved)
            shutil.rmtree(self.config / "agents")
            os.symlink(moved, self.config / "agents")

        def group_folder():
            group = next(self.structure.glob("*/impl-openai.md")).parent
            moved = self.root / "group-moved"
            shutil.copytree(group, moved)
            shutil.rmtree(group)
            os.symlink(moved, group)

        def preset_file():
            copy = elsewhere / "preset.json"
            shutil.copyfile(self.preset, copy)
            swap(self.preset, copy)

        return dict(skill=skill, agent_file=agent_file, structure_file=structure_file, agents_folder=agents_folder,
                    group_folder=group_folder, preset_file=preset_file)

    @unittest.skipUnless(CAN_SYMLINK, "needs symbolic links")
    def test_a_file_or_folder_replaced_by_a_link_is_seen_with_the_cache_warm(self):
        cache = self.need_cache()
        for name, change in self.links().items():
            with self.subTest(link=name):
                cache.clear()
                cache.enabled = True
                before = self.body()
                self.assertEqual(before, self.body())
                self.assertGreater(cache.hits, 0)
                self.assertGreater(len(cache), 30, "the cache is not warm")
                change()
                warm = self.body()
                cache.enabled = False
                plain = self.body()
                cache.enabled = True
                self.assertEqual(warm, plain, "the cache served what the uncached readers refuse or read differently")
                self.assertNotEqual(warm, before, "the link changed nothing in the document: the case proves nothing")

    def test_the_comparison_fails_when_an_entry_is_served_stale(self):
        cache = self.need_cache()
        real_read, real_read_at = sources.StampCache.read, sources.StampCache.read_at
        kept, kept_at = {}, {}

        def stale_read(self_, path, loader, **kwargs):  # first answer for a path, whatever happens to the file
            if not self_.enabled:
                return real_read(self_, path, loader, **kwargs)
            return kept.setdefault((loader.__qualname__, os.fspath(path)), real_read(self_, path, loader, **kwargs))

        def stale_read_at(self_, key, probe, load, **kwargs):
            if not self_.enabled:
                return real_read_at(self_, key, probe, load, **kwargs)
            return kept_at.setdefault(key, real_read_at(self_, key, probe, load, **kwargs))

        self.body()
        with patch.object(sources.StampCache, "read", stale_read), patch.object(sources.StampCache, "read_at", stale_read_at):
            self.body()  # fills what the stale versions keep
            seen = 0
            for name, change in self.mutations().items():
                if name in ("database", "mcp", "preset"):
                    continue  # (the readers that are not the cache's, or not read by name inside a folder)
                with self.subTest(change=name):
                    change()
                    warm = self.body()
                    cache.enabled = False
                    plain = self.body()
                    cache.enabled = True
                    if warm != plain:
                        seen += 1
        self.assertGreaterEqual(seen, 3, "the same-bytes comparison does not notice a stale entry")

    def test_the_comparison_fails_when_a_file_read_inside_a_folder_is_served_stale(self):
        cache = self.need_cache()
        real = sources.StampCache.read_at
        kept = {}

        def stale(self_, key, probe, load, **kwargs):
            if not self_.enabled:
                return real(self_, key, probe, load, **kwargs)
            return kept.setdefault(key, real(self_, key, probe, load, **kwargs))

        self.body()
        with patch.object(sources.StampCache, "read_at", stale):
            self.body()
            for name in ("native_agent", "structure_agent"):  # the agent file and the structure folder's agent file
                with self.subTest(change=name):
                    self.mutations()[name]()
                    warm = self.body()
                    cache.enabled = False
                    plain = self.body()
                    cache.enabled = True
                    self.assertNotEqual(warm, plain, "a stale agent file is not noticed")

    def mutations(self):
        def skill():
            self.skill("skill-01", "A different line.")

        def graph():
            self.graph("task0", goal="a different goal")

        def structure_agent():
            agent = next(self.structure.glob("*/impl-openai.md"))
            agent.write_text(agent.read_text(encoding="utf-8") + "\nAnd more words about it.\n", encoding="utf-8")
            settle(agent, 500)

        def flow():
            path = self.structure / "flows" / "build-it.md"
            path.write_text(FLOW_TEXT.replace("Build it", "Make it"), encoding="utf-8")
            settle(path, 500)

        def database():
            self.session("s-new", "root", "explorer")

        def mcp():
            self.opencode_json.write_text(json.dumps({"mcp": {"one": {"type": "local", "command": ["true"]},
                                                              "two": {"type": "local", "command": ["true"]}}}))
            settle(self.opencode_json, 500)

        def preset():
            data = json.loads(self.preset.read_text())
            data["presets"]["p"]["verifier"]["model"] = "openai/gpt-7-other"
            self.preset.write_text(json.dumps(data))
            settle(self.preset, 500)

        def native_agent():
            self.agent("added-one", "openai/other-model")

        def new_skill():
            self.skill("skill-50", "Another.")

        return dict(skill=skill, graph=graph, structure_agent=structure_agent, flow=flow, database=database, mcp=mcp,
                    preset=preset, native_agent=native_agent, new_skill=new_skill)

    def test_the_same_bytes_cold_warm_and_without_the_cache(self):
        cache = self.need_cache()

        def three():
            cache.enabled = True
            cache.clear()
            cold = self.body()
            warm = self.body()
            again = self.body()
            cache.enabled = False
            plain = self.body()
            cache.enabled = True
            self.assertEqual(cold, warm)
            self.assertEqual(warm, again)
            self.assertEqual(warm, plain)
            return warm

        seen = [three()]
        cache.enabled = True
        cache.clear()
        self.body()  # the cache stays warm from here, across the changes
        for name, change in self.mutations().items():
            with self.subTest(change=name):
                change()
                cache.enabled = True
                warm = self.body()
                cache.enabled = False
                plain = self.body()
                cache.enabled = True
                self.assertEqual(warm, plain)
                self.assertEqual(warm, self.body())
                self.assertNotIn(warm, seen, "the change does not reach the document")
                seen.append(warm)
        self.assertEqual(three(), seen[-1])

    def test_polls_at_the_same_time_while_files_change(self):
        cache = self.need_cache()
        # The server listens with the standard library's backlog of 5; six clients that connect at once on a busy
        # machine overflow it and are reset by the system before the server sees them. That is not what this test
        # is about (the cache under threads), so give the socket room.
        self.httpd.socket.listen(64)
        stop = threading.Event()
        failures = []

        def mutator():
            number = 0
            while not stop.is_set():
                number += 1
                try:
                    self.skill(f"skill-{number % self.SKILLS:02d}", f"Round {number % 7}.", old=bool(number % 2))
                    self.graph("task0", goal=f"goal {number % 5}", old=bool(number % 3))
                    if number % 4 == 0:
                        self.skill(f"extra-{number % 3}", "Extra.")
                    if number % 4 == 1:
                        shutil.rmtree(self.config / "skills" / f"extra-{(number - 1) % 3}", ignore_errors=True)
                except OSError as exc:
                    failures.append(repr(exc))
                time.sleep(0.002)

        def poller():
            for _ in range(15):
                try:
                    status, headers, body = self.get()
                    if status != 200:
                        failures.append(f"status {status}: {body[:100]!r}")
                    else:
                        json.loads(body)
                except Exception as exc:  # noqa: BLE001
                    failures.append(repr(exc))

        writer = threading.Thread(target=mutator)
        pollers = [threading.Thread(target=poller) for _ in range(6)]
        writer.start()
        for thread in pollers:
            thread.start()
        for thread in pollers:
            thread.join(120)
        stop.set()
        writer.join(10)
        self.assertEqual(failures, [])
        self.assertLessEqual(len(cache), cache.max_entries)
        for path in self.root.rglob("*"):
            if path.is_file():
                settle(path, 600)
        warm = self.body()
        cache.enabled = False
        self.assertEqual(warm, self.body())

    # -- the validator

    def test_every_snapshot_carries_a_weak_tag_of_the_document_without_its_clock(self):
        status, headers, body = self.get()
        tag = headers["ETag"]
        self.assertEqual(status, 200)
        self.assertRegex(tag, r'^W/"[0-9a-f]{64}"$')
        import hashlib
        document = json.loads(body)
        self.assertEqual(tag, 'W/"' + hashlib.sha256(json.dumps(snapshot_json.without_clock(document)).encode()).hexdigest() + '"')
        self.assertNotEqual(tag, 'W/"' + hashlib.sha256(body).hexdigest() + '"')  # not the hash of the bytes sent
        self.assertEqual(self.get()[1]["ETag"], tag)
        _, plain_headers, _ = self.get(headers={"If-None-Match": '"0000"'})
        self.assertEqual(plain_headers["ETag"], tag)
        self.assertIsNone(plain_headers["X-Agentgraph-Clock"])  # only a 304 carries it

    def test_a_matching_validator_gets_304_with_the_clock_and_no_body(self):
        _, headers, body = self.get()
        tag = headers["ETag"]
        opaque = tag.removeprefix("W/")
        clock = json.dumps(snapshot_json.clock_of(json.loads(body)), separators=(",", ":"))
        for value in (tag, opaque, f'"nope", {tag}', f'"nope",{opaque} , "x"', "*"):
            with self.subTest(if_none_match=value):
                status, answer, empty = self.get(headers={"If-None-Match": value})
                self.assertEqual((status, empty), (304, b""))
                self.assertEqual(answer["ETag"], tag)
                self.assertEqual(answer["Cache-Control"], "no-store")
                self.assertEqual(answer["X-Agentgraph-Clock"], clock)
                self.assertIsNone(answer["Content-Type"])
        other = opaque[:-2] + ("1" if opaque[-2] == "0" else "0") + '"'  # the tag with its last digit changed (never the tag itself)
        for value in ('"0000"', other, opaque.strip('"'), "", "W/"):
            with self.subTest(if_none_match=value):
                status, _, full = self.get(headers={"If-None-Match": value})
                self.assertEqual((status, full), (200, body))
        status, answer, empty = self.get(method="HEAD", headers={"If-None-Match": tag})
        self.assertEqual((status, empty, answer["ETag"], answer["X-Agentgraph-Clock"]), (304, b"", tag, clock))
        status, answer, empty = self.get(method="HEAD")
        self.assertEqual((status, empty, answer["ETag"]), (200, b"", tag))

    def test_a_tag_whose_last_digit_is_zero_is_handled_like_any_other(self):
        # One tag in sixteen ends in 0; the test of the matching validator once built its "other tag" by writing a 0
        # over the last digit, which is the tag itself for those (a 304 where a 200 was expected, one run in sixteen).
        for last in "0f":
            with self.subTest(last=last), patch.object(server, "_document_tag", return_value='W/"' + "a" * 63 + last + '"'):
                self.test_a_matching_validator_gets_304_with_the_clock_and_no_body()

    def raw(self, method, headers=None, query=""):
        """The bytes the server writes for one request, to the end of the connection: (the head, what follows it). The
        server speaks HTTP/1.0, so the answer ends when it closes the connection: anything it wrote after the header
        block, which an HTTP client discards for a 304, is in the second part."""
        lines = [f"{method} /api/snapshot{query} HTTP/1.1", f"Host: 127.0.0.1:{self.httpd.server_port}", "Connection: close"]
        lines += [f"{name}: {value}" for name, value in (headers or {}).items()]
        with socket.create_connection(("127.0.0.1", self.httpd.server_port), timeout=60) as sock:
            sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("ascii"))
            chunks = []
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
        head, divider, rest = b"".join(chunks).partition(b"\r\n\r\n")
        self.assertEqual(divider, b"\r\n\r\n")
        return head.decode("iso-8859-1"), rest

    def test_a_304_writes_nothing_after_its_header_block(self):
        _, headers, body = self.get()
        tag = headers["ETag"]
        for method in ("GET", "HEAD"):
            head, rest = self.raw(method, {"If-None-Match": tag})
            self.assertTrue(head.startswith("HTTP/1.0 304 ") or head.startswith("HTTP/1.1 304 "), head[:40])
            self.assertIn(CLOCK_HEADER_NAME.lower(), head.lower())
            self.assertEqual(rest, b"", (method, rest[:100]))
        head, rest = self.raw("HEAD")  # the control: a 200 to HEAD has no body either
        self.assertEqual(rest, b"")
        head, rest = self.raw("GET")  # and a 200 to GET has the whole body after its header block
        self.assertEqual(rest, body)
        self.assertIn("200", head.split("\r\n")[0])

    def test_the_validator_follows_the_query(self):
        for name in ("demo_snapshot", "demo_activity", "demo_loop_reads"):  # the demo's own clock held still too
            self.enterContext(patch.object(server, name, return_value=getattr(demo_module, name)(900)))
        _, plain, plain_body = self.get()
        _, demo, demo_body = self.get(query="?demo=1")
        self.assertNotEqual(plain["ETag"], demo["ETag"])
        self.assertEqual(self.get(headers={"If-None-Match": plain["ETag"]}, query="?demo=1")[0], 200)
        self.assertEqual(self.get(headers={"If-None-Match": demo["ETag"]}, query="?demo=1")[0], 304)
        self.assertEqual(self.get(headers={"If-None-Match": demo["ETag"]})[0], 200)
        # The two fixture graphs carry the same `updated`, and their files can carry equal mtimes (a coarse clock), so which one the
        # plain request shows is the server's pick, not the test's: read it from the body, then compare.
        tags = {name: self.get(query=f"?task={name}") for name in ("task0", "task1")}
        self.assertNotEqual(tags["task0"][1]["ETag"], tags["task1"][1]["ETag"])  # the query is in the tag: each task has its own
        picked = json.loads(plain_body)["graph"]["task"]
        self.assertIn(picked, tags)
        self.assertEqual(plain["ETag"], tags[picked][1]["ETag"])  # the default request is the pick's request
        other = "task1" if picked == "task0" else "task0"
        self.assertNotEqual(plain["ETag"], tags[other][1]["ETag"])
        for name, (_, head, _) in tags.items():
            self.assertEqual(self.get(headers={"If-None-Match": head["ETag"]}, query=f"?task={name}")[0], 304)
        self.assertEqual(self.get(headers={"If-None-Match": tags[other][1]["ETag"]})[0], 200)

    def test_a_change_of_any_input_changes_the_tag(self):
        self.need_cache()
        tag = self.get()[1]["ETag"]
        self.assertEqual(self.get()[1]["ETag"], tag)  # no change: the same tag
        for name, change in self.mutations().items():
            with self.subTest(change=name):
                change()
                status, headers, _ = self.get(headers={"If-None-Match": tag})
                self.assertEqual(status, 200, "the old tag still matches after the change")
                self.assertNotEqual(headers["ETag"], tag)
                tag = headers["ETag"]
                self.assertEqual(self.get(headers={"If-None-Match": tag})[0], 304)

    def test_the_clock_alone_does_not_change_the_tag(self):
        # Two builds one second apart on the same inputs: `generated` differs, the tag does not, and the 304 says what the clock is.
        self.enterContext(patch.object(server, "build_snapshot", side_effect=[
            sources.build_snapshot(graph_dir=self.graphs, cwd=self.project, root_id="root", db_path=self.db, now=1.0),
            sources.build_snapshot(graph_dir=self.graphs, cwd=self.project, root_id="root", db_path=self.db, now=2.0),
            sources.build_snapshot(graph_dir=self.graphs, cwd=self.project, root_id="root", db_path=self.db, now=2.0)]))
        _, first, first_body = self.get()
        _, second, second_body = self.get()
        self.assertEqual(first["ETag"], second["ETag"])
        self.assertNotEqual(first_body, second_body)
        self.assertEqual(json.loads(first_body)["generated"], 1.0)
        status, answer, _ = self.get(headers={"If-None-Match": first["ETag"]})
        self.assertEqual((status, json.loads(answer["X-Agentgraph-Clock"])["generated"]), (304, 2.0))

    # -- the validator with a clock that moves

    def go_live(self, *, node_session=None):
        """The fixture as a live one: the build reads `time.time()` (held still and moved by `self.advance`), and every time
        in the fixture (the sessions' busy stamps, the graphs, a harvest heartbeat, a message that cost something) is
        relative to it, so that the loop's age, its summary and the harvest's age are real numbers that move."""
        self.t = time.time()
        self.enterContext(patch.object(server, "build_snapshot", new=self.real_build))
        self.enterContext(patch("time.time", side_effect=lambda: self.t))
        self.clock = self.t
        conn = sqlite3.connect(self.db)
        conn.execute("DELETE FROM session_v2")
        conn.commit()
        conn.close()
        self.session("root", None, "orchestrator")
        for number in range(4):
            self.session(f"s{number}", "root", ("impl-openai", "verifier")[number % 2])
        for number in range(2):
            self.graph(f"task{number}", goal="go", session=node_session)
        self.memory = self.config.parent / "ledger" / "memory-p"
        self.heartbeat(30)
        self.message("m1", 0.25, 60)

    def advance(self, seconds):
        self.t += seconds

    def heartbeat(self, ago):
        path = self.memory / "harvest-heartbeat.json"
        path.write_text(json.dumps({"last_harvest": self.t - ago, "db_ok": True, "last_error": None,
                                    "last_plugin_tick": self.t - ago}), encoding="utf-8")
        settle(path, 3000)

    def message(self, ident, cost, ago):
        conn = sqlite3.connect(self.db)
        conn.execute("INSERT OR REPLACE INTO session_message VALUES (?,?,?,?,?,?,?)",
                     (ident, "s0", "assistant", 1, int((self.t - ago) * 1000), int((self.t - ago) * 1000),
                      json.dumps({"cost": cost})))
        conn.commit()
        conn.close()

    def poll(self, **kwargs):
        status, headers, body = self.get(**kwargs)
        self.assertEqual(status, 200, body[:200])
        return headers["ETag"], body

    def applied(self, body, clock_header):
        document = json.loads(body)
        snapshot_json.apply_clock(document, json.loads(clock_header))
        return json.dumps(document, allow_nan=False).encode("utf-8")

    def check_the_clock_property(self, steps):
        """For two polls A then B of the same server: when the tags are equal, A with the clock of B applied is B."""
        equal = 0
        before_tag, before = self.poll()
        for seconds in steps:
            self.advance(seconds)
            status, answer, empty = self.get(headers={"If-None-Match": before_tag})  # B as a 304 would give it
            tag, after = self.poll()  # B as a 200 (the same instant: the clock is held)
            if tag == before_tag:
                equal += 1
                self.assertEqual((status, empty), (304, b""))
                self.assertEqual(self.applied(before, answer["X-Agentgraph-Clock"]), after)
            else:
                self.assertEqual(status, 200)
            before_tag, before = tag, after
        return equal

    def test_the_clock_property_with_the_clock_moving_over_a_stalled_and_a_live_loop(self):
        for name, node_session in (("a node with no session", None), ("a node on a busy session", "s0")):
            with self.subTest(name):
                self.go_live(node_session=node_session)
                first = json.loads(self.body())
                self.assertIsNotNone(first["loop_health"]["age_seconds"])
                self.assertIsNotNone(first["learning"]["harvest"]["age_seconds"])
                self.assertGreater(first["spend"]["rate"], 0)
                self.assertEqual(self.check_the_clock_property((0, 1, 2, 3, 5, 9, 14)), 7)
                self.advance(4)
                later = json.loads(self.body())
                for path in snapshot_json.CLOCK_FIELDS:  # every listed field moved: the property is not trivial
                    old, new = first, later
                    for key in path:
                        old, new = old[key], new[key]
                    self.assertNotEqual(old, new, path)
                self.assertEqual(snapshot_json.without_clock(first), snapshot_json.without_clock(later))

    def test_an_unchanged_fixture_has_one_tag_while_the_clock_moves(self):
        # The guard for the list of clock fields: a field that follows the clock alone and is not listed makes every
        # poll's tag new. Polls seconds apart on an unchanged fixture (a running graph, busy sessions, a harvest
        # heartbeat, a recent message that cost something) must carry one tag.
        self.go_live(node_session="s0")
        tag, first = self.poll()
        for seconds in (1, 2, 4, 7, 11):
            self.advance(seconds)
            again, body = self.poll()
            self.assertEqual(again, tag, f"the tag moved after {seconds}s: " + ", ".join(self.differing(first, body)))
            self.assertNotEqual(body, first)  # the clock fields did move
            first = body

    def differing(self, one, other):
        found = []

        def walk(x, y, path):
            if isinstance(x, dict) and isinstance(y, dict):
                for key in sorted(set(x) | set(y)):
                    walk(x.get(key), y.get(key), path + "/" + key)
            elif isinstance(x, list) and isinstance(y, list) and len(x) == len(y):
                for number, (u, v) in enumerate(zip(x, y)):
                    walk(u, v, f"{path}[{number}]")
            elif x != y:
                found.append(path)

        walk(json.loads(one), json.loads(other), "")
        return found

    def test_the_guard_notices_a_clock_field_that_is_not_in_the_list(self):
        self.go_live(node_session="s0")
        tag, _ = self.poll()
        self.advance(5)
        self.assertEqual(self.poll()[0], tag)
        short = tuple(path for path in snapshot_json.CLOCK_FIELDS if path != ("loop_health", "age_seconds"))
        for dropped in short, tuple(path for path in snapshot_json.CLOCK_FIELDS if path[0] != "learning"):
            with self.subTest(left_out=set(snapshot_json.CLOCK_FIELDS) - set(dropped)):
                with patch.object(snapshot_json, "CLOCK_FIELDS", dropped):
                    self.advance(1)
                    first = self.poll()[0]
                    self.advance(3)
                    self.assertNotEqual(self.poll()[0], first)

    def test_a_change_of_any_input_changes_the_tag_with_the_clock_moving(self):
        self.need_cache()
        self.go_live(node_session="s0")
        tag = self.poll()[0]
        changes = dict(self.mutations())
        changes["heartbeat"] = lambda: self.heartbeat(10)
        changes["spend"] = lambda: self.message("m1", 0.5, 70)
        for name, change in changes.items():
            with self.subTest(change=name):
                change()
                self.advance(2)
                status, headers, _ = self.get(headers={"If-None-Match": tag})
                self.assertEqual(status, 200, "the old tag still matches after the change")
                self.assertNotEqual(headers["ETag"], tag)
                tag = headers["ETag"]
                self.advance(2)
                status, headers, _ = self.get(headers={"If-None-Match": tag})
                self.assertEqual((status, headers["ETag"]), (304, tag))

    def test_a_threshold_that_is_crossed_is_a_change_of_the_document(self):
        # The fields that follow the clock at a threshold stay in the tag: when one moves, the document changed and the
        # client gets a 200 (and the new tag then matches again).
        self.go_live(node_session="s0")
        conn = sqlite3.connect(self.db)  # every session goes idle a moment ago: the loops wait between steps
        conn.execute("UPDATE session_v2 SET time_busy = NULL, time_idle = ?", (int(self.t * 1000),))
        conn.commit()
        conn.close()
        tag = self.poll()[0]
        steps = (("a loop between steps this long is stuck", snapshot_json.implloops.STALL_SECONDS + 30),
                 ("the message left the half hour of the spend rate", 1110),
                 ("the loop is no longer listed", 100),
                 ("the heartbeat is more than a day old", 86400))
        self.advance(5)
        self.assertEqual(self.poll()[0], tag)  # nothing crossed yet
        for why, seconds in steps:
            with self.subTest(why):
                self.advance(seconds)
                again = self.poll()[0]
                self.assertNotEqual(again, tag)
                self.assertEqual(self.get(headers={"If-None-Match": again})[0], 304)
                tag = again

    def test_an_error_has_no_tag(self):
        with patch.object(server, "build_snapshot", side_effect=OSError("boom")):
            status, headers, body = self.get(headers={"If-None-Match": "*"})
        self.assertEqual(status, 500)
        self.assertIsNone(headers["ETag"])
        self.assertIn(b"boom", body)

