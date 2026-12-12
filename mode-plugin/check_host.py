"""Exercise real V2 dispatch against a scripted, local provider. No account or model needed."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        tools = {t["function"]["name"] for t in request.get("tools", [])}
        messages = request.get("messages", [])
        child = any("fixture-child" in str(m.get("content")) for m in messages if m["role"] == "user")
        result = any(m["role"] == "tool" for m in messages)
        calls = 0
        with self.server.lock:
            if self.server.read:
                if tools and not self.server.sent:
                    calls = 1
                    self.server.sent = True
                elif tools and result:
                    text = next(m["content"] for m in messages if m["role"] == "tool")
                    if isinstance(text, list):
                        text = "".join(part.get("text", "") for part in text)
                    self.server.measurement = (len(text), "START-FIXTURE" in text and "END-FIXTURE" in text,
                                               "were left out" in text)
            elif tools and not child and not self.server.sent:
                # Deliberately call even when the host did not advertise the tool.
                self.server.sent = True
                self.server.offered = "subagent" in tools
                calls = 4
            elif tools and not child and result and self.server.retry and not self.server.retried:
                self.server.retried = True
                calls = 1
            elif tools and child and not result and self.server.retry and not self.server.nested:
                self.server.nested = True
                calls = 1
        if calls:
            name = "subagent"
            args = json.dumps({"agent": "explore", "description": "Check fixture", "prompt": "fixture-child"})
            if self.server.read:
                name, args = "read", json.dumps({"path": "fixture.txt"})
            delta = {"role": "assistant", "tool_calls": [
                {"index": i, "id": f"call_{child}_{result}_{i}", "type": "function",
                 "function": {"name": name, "arguments": args}} for i in range(calls)]}
        else:
            delta = {"role": "assistant", "content": "OK"}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for body, finish in [(delta, None), ({}, "tool_calls" if calls else "stop")]:
            data = {"id": "fixture", "model": "fixture", "created": 1, "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": body, "finish_reason": finish}]}
            self.wfile.write(b"data: " + json.dumps(data).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


class ReturnProvider(BaseHTTPRequestHandler):
    """Scripted provider for the background-return probe: one background call, then plain answers; records the system prompts."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request.get("messages", [])
        names = {t["function"]["name"] for t in request.get("tools", [])}
        system = "".join(str(m.get("content")) for m in messages if m["role"] == "system")
        users = [m for m in messages if m["role"] == "user"]
        child = any("fixture-child" in str(m.get("content")) for m in users)
        delivered = "<background-result" in str(users[-1].get("content")) if users else False
        calls = False
        with self.server.lock:
            if names and not child:
                self.server.seen.append((delivered, "Execution mode: AUTO" in system, "Background return:" in system))
                if not self.server.sent:
                    self.server.sent = calls = True
            elif names:
                self.server.child.append(("Background return:" in system))
        if calls:
            if self.server.source == "subagent":
                name, args = "subagent", {"agent": "explore", "description": "Check fixture", "prompt": "fixture-child"}
            else:
                name, args = "shell", {"command": "sleep 1; exit 1" if self.server.source == "shell-fail" else "sleep 1; echo fixture-done", "description": "Wait", "background": True}
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_bg", "type": "function",
                                                          "function": {"name": name, "arguments": json.dumps(args)}}]}
        else:
            delta = {"role": "assistant", "content": "OK"}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for body, finish in [(delta, None), ({}, "tool_calls" if calls else "stop")]:
            data = {"id": "fixture", "model": "fixture", "created": 1, "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": body, "finish_reason": finish}]}
            self.wfile.write(b"data: " + json.dumps(data).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def check_return(host, mode, source):
    """A real background delivery in Auto adds the fixed reinforcement to the root's next call only; Ask never does."""
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), ReturnProvider) as server:
        server.lock = threading.Lock()
        server.sent, server.seen, server.child, server.source = False, [], [], source
        root = Path(tmp)
        cfg = root / ".config/opencode"
        plugin = cfg / "plugins/agentgraph-mode"
        plugin.mkdir(parents=True)
        shutil.copy2(Path(__file__).with_name("index.js"), plugin / "index.js")
        (cfg / "agentgraph-mode.json").write_text(json.dumps({"version": 1, "mode": mode}), encoding="utf-8")
        doc = {"providers": {"fixture": {"package": "@opencode/ai/providers/openai-compatible",
               "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1", "apiKey": "local"},
               "models": {"fixture": {"name": "Fixture", "capabilities": {"tools": True}}}}}}
        (cfg / "opencode.json").write_text(json.dumps(doc), encoding="utf-8")
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT") if k in os.environ}
        env.update(HOME=tmp, USERPROFILE=tmp, TMPDIR=tmp, TEMP=tmp, TMP=tmp, XDG_DATA_HOME=tmp + "/data",
                   XDG_CONFIG_HOME=tmp + "/.config", XDG_STATE_HOME=tmp + "/state", XDG_CACHE_HOME=tmp + "/cache",
                   OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_AUTOUPDATE="1")
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            proc = subprocess.run([host, "run", "--standalone", "--agent", "build", "--format", "json",
                                   "--model", "fixture/fixture", "--auto", "go"], cwd=root, env=env, capture_output=True, timeout=60)
        finally:
            server.shutdown()
        auto = mode == "auto"
        after = [row for row in server.seen if row[0]]
        before = [row for row in server.seen if not row[0]]
        if proc.returncode or not server.sent or not after or not before:
            raise RuntimeError(f"{mode}/{source}: host did not deliver a background return (exit {proc.returncode})")
        if any(row[1] != auto for row in server.seen):
            raise RuntimeError(f"{mode}/{source}: Auto entry did not match the mode")
        if any(row[2] for row in before) or any(server.child):
            raise RuntimeError(f"{mode}/{source}: reinforcement leaked into a call without a delivery or into a child")
        if any(row[2] != auto for row in after):
            raise RuntimeError(f"{mode}/{source}: reinforcement did not follow the delivery in {mode}")
        print(f"{mode:9} background {source:8} calls_before={len(before)} calls_after={len(after)} reinforced={int(after[0][2])}", flush=True)


RECOVERY_MARK = "Recovery after a background return"
# Test-only wrapper, appended to the scratch copy: writes the chat's task graph once the host names the root session.
WAKE_GRAPH = """
const wakeFixtureSetup = module.exports.setup;
module.exports.setup = async ctx => {
  fs.appendFileSync(path.join(os.homedir(), "wake-setups.log"), "x");
  let first = true;
  await ctx.session.hook("prompt", e => {
    const kind = process.env.WAKE_FIXTURE_GRAPH;
    if (!first || !kind) return;
    first = false;
    const folder = path.join(ctx.location.directory, ".opencode", "graph");
    fs.mkdirSync(folder, {recursive: true});
    const node = {id: "n1", type: "implement", agent: "impl", status: kind === "blocked" ? "blocked" : "running", attempts: 1};
    fs.writeFileSync(path.join(folder, "wake.json"), JSON.stringify({task: "wake", status: "running", revision: 1, created: 1,
      session: kind === "other" ? "ses_other" : e.sessionID, updated: Math.floor(Date.now() / 1000), nodes: [node]}));
  });
  return wakeFixtureSetup(ctx);
};
"""


class WakeProvider(BaseHTTPRequestHandler):
    """Scripted provider: one background call, then status-only answers (or one foreground tool call after the return)."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request.get("messages", [])
        names = {t["function"]["name"] for t in request.get("tools", [])}
        users = [i for i, m in enumerate(messages) if m["role"] == "user"]
        last = str(messages[users[-1]].get("content")) if users else ""
        child = any("fixture-child" in str(messages[i].get("content")) for i in users)
        tool_after = bool(users) and any(m["role"] == "tool" for m in messages[users[-1] + 1:])
        kind = "recovery" if RECOVERY_MARK in last else "return" if "<background-result" in last else "prompt"
        name = None
        with self.server.lock:
            if names and not child:
                self.server.calls.append(kind)
                self.server.offers.append("subagent" in names)
                # recovery messages the model can see in this call (two copies sending twice would show 2)
                self.server.messages = max(self.server.messages, sum(str(messages[i].get("content")).count(RECOVERY_MARK) for i in users))
                if not self.server.sent:
                    self.server.sent = True
                    if self.server.source == "subagent":
                        name, args = "subagent", {"agent": "explore", "description": "Check fixture", "prompt": "fixture-child"}
                    else:
                        name, args = "shell", {"command": "sleep 1; exit 1", "description": "CI", "background": True}
                elif kind == "return" and self.server.tool_after and not tool_after:
                    name, args = "shell", {"command": "echo fixture", "description": "Look"}
        if name:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{len(self.server.calls)}", "type": "function",
                                                          "function": {"name": name, "arguments": json.dumps(args)}}]}
        else:
            delta = {"role": "assistant", "content": "Waiting for the result."}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for body, finish in [(delta, None), ({}, "tool_calls" if name else "stop")]:
            data = {"id": "fixture", "model": "fixture", "created": 1, "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": body, "finish_reason": finish}]}
            self.wfile.write(b"data: " + json.dumps(data).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def check_wake(host, mode, graph, source="shell", tool_after=False, plugin_file=None, minimal=False, copies=1):
    """The model calls of one real V2 run whose background return is answered with a status only; returns them in order.
    With `minimal`, the Minimal preset profile (one helper per admitted request) is active and the recovery call must not offer one again.
    With `copies=2`, a second copy of the plugin, under another id, sits in another plugin folder: both load, one recovery at most."""
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), WakeProvider) as server:
        server.lock = threading.Lock()
        server.sent, server.calls, server.offers, server.source, server.tool_after = False, [], [], source, tool_after
        server.messages = 0
        root = Path(tmp)
        cfg = root / ".config/opencode"
        plugin = cfg / "plugins/agentgraph-mode"
        plugin.mkdir(parents=True)
        shutil.copy2(plugin_file or Path(__file__).with_name("index.js"), plugin / "index.js")
        with (plugin / "index.js").open("a", encoding="utf-8") as f:
            f.write(WAKE_GRAPH)
        if copies == 2:
            project_copy = cfg / "plugins/agentgraph-mode-copy"
            project_copy.mkdir(parents=True)
            # measured: the host loads one plugin per id, so the copy gets its own id (the same code, a second module instance)
            text = (plugin / "index.js").read_text(encoding="utf-8")
            (project_copy / "index.js").write_text(text.replace('id: "agentgraph-mode",', 'id: "agentgraph-mode-copy",', 1), encoding="utf-8")
        (cfg / "agentgraph-mode.json").write_text(json.dumps({"version": 1, "mode": mode}), encoding="utf-8")
        if minimal:
            (cfg / "oh-my-opencode-slim.json").write_text('{"preset":"test"}', encoding="utf-8")
            (cfg / "agentgraph-orchestration.json").write_text('{"version":1,"presets":{"test":"minimal"}}', encoding="utf-8")
        doc = {"providers": {"fixture": {"package": "@opencode/ai/providers/openai-compatible",
               "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1", "apiKey": "local"},
               "models": {"fixture": {"name": "Fixture", "capabilities": {"tools": True}}}}}}
        (cfg / "opencode.json").write_text(json.dumps(doc), encoding="utf-8")
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT") if k in os.environ}
        env.update(HOME=tmp, USERPROFILE=tmp, TMPDIR=tmp, TEMP=tmp, TMP=tmp, XDG_DATA_HOME=tmp + "/data",
                   XDG_CONFIG_HOME=tmp + "/.config", XDG_STATE_HOME=tmp + "/state", XDG_CACHE_HOME=tmp + "/cache",
                   OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_AUTOUPDATE="1")
        if graph:
            env["WAKE_FIXTURE_GRAPH"] = graph
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            proc = subprocess.run([host, "run", "--standalone", "--agent", "build", "--format", "json",
                                   "--model", "fixture/fixture", "--auto", "go"], cwd=root, env=env, capture_output=True, timeout=90)
        finally:
            server.shutdown()
        calls, offers = list(server.calls), list(server.offers)
        setups = len((root / "wake-setups.log").read_text()) if (root / "wake-setups.log").exists() else 0
        label = f"{mode}/{graph or 'no-graph'}/{source}{'/tool-after' if tool_after else ''}{'/minimal' if minimal else ''}{'/two-copies' if copies == 2 else ''}"
        if proc.returncode or not server.sent or "return" not in calls:
            raise RuntimeError(f"wake {label}: host did not deliver a background return (exit {proc.returncode})")
        if calls.index("return") > (calls.index("recovery") if "recovery" in calls else len(calls)):
            raise RuntimeError(f"wake {label}: a recovery came before the return")
        if server.messages != calls.count("recovery"):
            raise RuntimeError(f"wake {label}: {server.messages} recovery messages reached the model in {calls.count('recovery')} calls")
        if setups < copies:
            raise RuntimeError(f"wake {label}: only {setups} of {copies} plugin copies loaded")
        if minimal and (not offers[0] or any(offers[1:])):
            raise RuntimeError(f"wake {label}: the helper allowance was not spent once or was refilled: {offers}")
        print(f"wake {label:40} calls={'>'.join(calls)} recoveries={calls.count('recovery')} helper_offered={''.join(str(int(o)) for o in offers)}", flush=True)
        return calls


def check_wakes(host, plugin_file=None):
    """Exactly one recovery for a stalled return in Auto with a live graph, and no further call (no spin); none anywhere else.
    Under Minimal the one helper is spent by the background subagent and the recovery does not offer another (no refill).
    Two loaded copies of the plugin still send one recovery message."""
    positive = [(("auto", "running", "shell", False), {}), (("auto", "running", "subagent", False), {}),
                (("auto", "running", "subagent", False), {"minimal": True}), (("auto", "running", "shell", False), {"copies": 2})]
    negative = [("ask", "running", "shell", False), ("auto", None, "shell", False), ("auto", "blocked", "shell", False),
                ("auto", "other", "shell", False), ("auto", "running", "shell", True)]
    if plugin_file:
        # an earlier plugin: the same stalled returns get no recovery
        for args, extra in positive[:3]:
            if "recovery" in check_wake(host, *args, plugin_file=plugin_file, **extra):
                raise RuntimeError("baseline plugin already recovers")
        return
    for args, extra in positive:
        calls = check_wake(host, *args, **extra)
        if calls.count("recovery") != 1 or calls[-1] != "recovery":
            raise RuntimeError(f"wake {args} {extra}: expected exactly one recovery as the last call, got {calls}")
    for case in negative:
        if "recovery" in check_wake(host, *case):
            raise RuntimeError(f"wake {case}: recovery where none is allowed")


def check(host, profile, prompt, expected=None, private=False):
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        server.lock = threading.Lock()
        server.sent = server.offered = server.retried = server.nested = False
        server.read = expected is None
        server.measurement = None
        server.retry = profile not in ("plain", "standard")
        root = Path(tmp)
        cfg = root / ".config/opencode"
        cfg.mkdir(parents=True)
        if server.read:
            fixture = b"START-FIXTURE\n"
            # Stay below the host's own per-read truncation so both arms receive the last line.
            fixture += b"".join(f"{n:04d} {'0123456789abcdef' * 5}\n".encode() for n in range(540)) + b"END-FIXTURE\n"
            (root / "fixture.txt").write_bytes(fixture)
            if profile == "capped":
                plugin = cfg / "plugins/agentgraph-output-caps"
                plugin.mkdir(parents=True)
                shutil.copy2(Path(__file__).resolve().parents[1] / "output-caps-plugin/index.js", plugin / "index.js")
        elif profile != "plain":
            plugin = cfg / "plugins/agentgraph-mode"
            plugin.mkdir(parents=True)
            shutil.copy2(Path(__file__).with_name("index.js"), plugin / "index.js")
            (cfg / "oh-my-opencode-slim.json").write_text('{"preset":"test"}', encoding="utf-8")
            policy = {"version": 1, "presets": {"test": "standard" if private else profile}}
            (cfg / "agentgraph-orchestration.json").write_text(json.dumps(policy), encoding="utf-8")
            if private:
                # The host assigns the root id. Seed only its override; the
                # child must inherit through the real V2 host, not a global rule.
                with (plugin / "index.js").open("a", encoding="utf-8") as f:
                    f.write("""
const originalSetup = module.exports.setup;
module.exports.setup = async ctx => {
  let first = true;
  await ctx.session.hook("prompt", e => {
    if (!first) return;
    first = false;
    const folder = path.join(os.homedir(), ".config", "opencode", "agentgraph-session-policies");
    fs.mkdirSync(folder, {recursive: true});
    const key = crypto.createHash("sha256").update(e.sessionID).digest("hex");
    fs.writeFileSync(path.join(folder, key + ".json"), JSON.stringify({version:1, profile:"minimal"}));
  });
  return originalSetup(ctx);
};
""")
        doc = {"providers": {"fixture": {"package": "@opencode/ai/providers/openai-compatible",
               "settings": {"baseURL": f"http://127.0.0.1:{server.server_port}/v1", "apiKey": "local"},
               "models": {"fixture": {"name": "Fixture", "capabilities": {"tools": True}}}}}}
        (cfg / "opencode.json").write_text(json.dumps(doc), encoding="utf-8")
        env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT") if k in os.environ}
        env.update(HOME=tmp, USERPROFILE=tmp, TMPDIR=tmp, TEMP=tmp, TMP=tmp, XDG_DATA_HOME=tmp + "/data",
                   XDG_CONFIG_HOME=tmp + "/.config", XDG_STATE_HOME=tmp + "/state", XDG_CACHE_HOME=tmp + "/cache",
                   OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_AUTOUPDATE="1")
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            proc = subprocess.run([host, "run", "--standalone", "--agent", "build", "--format", "json",
                                   "--model", "fixture/fixture", "--auto", prompt],
                                  cwd=root, env=env, capture_output=True, timeout=45)
        finally:
            server.shutdown()
        if server.read:
            if proc.returncode or not server.measurement or (root / "fixture.txt").read_bytes() != fixture:
                raise RuntimeError("Local read probe did not complete cleanly")
            size, edges, gap = server.measurement
            print(f"{profile:9} same file: {size} tool characters at provider, head/tail={edges}, gap={gap}", flush=True)
            if not edges or gap != (profile == "capped"):
                raise RuntimeError("Read did not preserve the expected markers")
            return size
        if proc.returncode or not server.sent or server.offered != (expected > 0):
            raise RuntimeError(f"{profile}: host or advertised tools did not match (exit {proc.returncode})")
        rows = []
        for file in root.rglob("*.db"):
            conn = sqlite3.connect(file.as_uri() + "?mode=ro", uri=True)
            try:
                if conn.execute("select 1 from sqlite_master where name='session_v2'").fetchone():
                    rows.extend(conn.execute("select id, parent_id from session_v2"))
            finally:
                conn.close()
        roots = [sid for sid, parent in rows if parent is None]
        if len(roots) != 1 or len(rows) != expected + 1 or any(parent and parent != roots[0] for _, parent in rows):
            raise RuntimeError(f"{profile}: expected {expected} direct helpers, got {len(rows) - len(roots)} descendants")
        if server.retry:
            if not server.retried or (expected and not server.nested):
                raise RuntimeError(f"{profile}: fixture did not exercise the extra dispatch attempts")
            key = hashlib.sha256(roots[0].encode()).hexdigest()
            obs = json.loads((cfg / "agentgraph-routing" / ((key if private else key[:2]) + ".json")).read_bytes())
            if obs != dict(key=key, preset="test", profile=profile, limit=expected, used=expected):
                raise RuntimeError(f"{profile}: diagram observation does not match actual sessions")
        print(f"{profile:9} {prompt:25} helpers={expected} retry={int(server.retried)} nested_attempt={int(server.nested)}", flush=True)


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[2] in ("--wake", "--wake-baseline") and Path(sys.argv[1]).is_absolute():
        # only the recovery cases; --wake-baseline PLUGIN shows an earlier plugin file does not recover
        if sys.argv[2] == "--wake" and len(sys.argv) == 3:
            check_wakes(sys.argv[1])
            sys.exit(0)
        if sys.argv[2] == "--wake-baseline" and len(sys.argv) == 4 and Path(sys.argv[3]).is_file():
            check_wakes(sys.argv[1], sys.argv[3])
            sys.exit(0)
    if len(sys.argv) != 2 or not Path(sys.argv[1]).is_absolute():
        sys.exit("Pass the absolute path of the V2 CLI executable (optionally --wake, or --wake-baseline PLUGIN_FILE).")
    for case in [("plain", "fix a typo", 4), ("plain", "implement in parallel", 4),
                 ("standard", "implement in parallel", 4), ("solo", "implement in parallel", 0),
                 ("minimal", "implement in parallel", 1), ("adaptive", "fix a typo", 0), ("adaptive", "refactor", 1),
                 ("adaptive", "implement in parallel", 3), ("saver", "implement in parallel", 1)]:
        check(sys.argv[1], *case)
    check(sys.argv[1], "minimal", "one chat override", 1, private=True)
    for mode, source in [("auto", "subagent"), ("auto", "shell"), ("auto", "shell-fail"), ("ask", "subagent")]:
        check_return(sys.argv[1], mode, source)
    check_wakes(sys.argv[1])
    plain, capped = (check(sys.argv[1], profile, "read fixture.txt") for profile in ("plain", "capped"))
    if not capped < plain or capped > 40600:
        sys.exit("Output cap did not reduce the long read within its documented allowance.")
