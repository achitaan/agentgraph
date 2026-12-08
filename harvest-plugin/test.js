// No-network, no-Python test of index.js with a fake OpenCode context and a fake spawn: `node harvest-plugin/test.js`.
"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "harvest-test-"));
{
  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "harvest-test-home-"));
  process.on("exit", () => { fs.rmSync(scratchHome, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
  Object.assign(process.env, { HOME: scratchHome, USERPROFILE: scratchHome });
  delete process.env.AGENTGRAPH_HARVEST;
  delete process.env.AGENTGRAPH_BIN;
}
const plugin = require("./index.js");
let n = 0;
const sleep = (t) => new Promise((r) => setTimeout(r, t));

// a stand-in command that exists and is executable (the plugin only checks that, the fake spawn runs nothing)
const BIN = path.join(root, "agentgraph");
fs.writeFileSync(BIN, "#!/bin/sh\nexit 0\n");
fs.chmodSync(BIN, 0o755);

// a fake context with a stream the test pushes events into, and a fake spawn that records calls
function harness(extra = {}, { subscribeThrows = false, streamThrows = false, noEvent = false } = {}) {
  const h = { calls: [], children: [], subscribed: 0, aborted: false, queue: [], wake: null };
  h.push = (ev) => { h.queue.push(ev); if (h.wake) { h.wake(); h.wake = null; } };
  const subscribe = ({ signal }) => {
    h.subscribed++;
    if (subscribeThrows) throw new Error("no subscribe");
    signal.addEventListener("abort", () => { h.aborted = true; if (h.wake) { h.wake(); h.wake = null; } });
    return (async function* () {
      if (streamThrows) throw new Error("stream broke");
      while (!signal.aborted) {
        if (h.queue.length) { yield h.queue.shift(); continue; }
        await new Promise((r) => { h.wake = r; });
      }
    })();
  };
  h.spawn = (bin, args, opts) => {
    const c = new EventEmitter();
    c.killed = false; c.kill = () => { c.killed = true; };
    c.unref = () => {};
    h.calls.push({ bin, args, opts });
    h.children.push(c);
    return c;
  };
  h.ctx = { options: { bin: BIN, startupDelayMs: null, debounceMs: 20, minIntervalMs: 60, timeoutMs: 5000, spawn: h.spawn, ...extra } };
  if (!noEvent) h.ctx.event = { subscribe };
  return h;
}
const idle = (sid = "ses_1") => ({ type: "session.idle", data: { sessionID: sid } });
const ARGS = ["harvest", "--quiet", "--plugin-tick"];
function ok(name) { n++; console.log("ok " + name); }

(async () => {
  assert.strictEqual(typeof plugin.setup, "function");
  assert.strictEqual(plugin.id, "agentgraph-harvest");
  ok("plugin has an id and setup");

  // ---- what counts as settled ----
  for (const ev of [
    { type: "session.idle", data: {} },
    { type: "session.status", data: { status: { type: "idle" } } },
    { type: "session.status", properties: { status: "idle" } },
    { type: "session.updated", data: { idle_outcome: "completed" } },
    { type: "session.updated", data: { info: { status: "settled" } } },
    { type: "message.updated", data: { info: { finish: "stop" } } },
    { type: "session.execution.succeeded", data: {} },
  ]) assert.strictEqual(plugin.isSettled(ev), true, JSON.stringify(ev));
  for (const ev of [
    null, 42, "x", {}, { type: 5 },
    { type: "session.status", data: { status: { type: "busy" } } },
    { type: "session.updated", data: { status: "running" } },
    { type: "session.updated", data: {} },
    { type: "message.updated", data: { info: { finish: "tool-calls" } } },
    { type: "message.part.updated", data: { text: "hello" } },
    { type: "session.step.ended", data: {} },
  ]) assert.strictEqual(plugin.isSettled(ev), false, JSON.stringify(ev));
  ok("settle classification: idle/status/updated/finish-stop yes; busy, parts, junk no");

  // ---- disable switches ----
  {
    const h = harness({ enabled: false, startupDelayMs: 0 });
    const d = await plugin.setup(h.ctx);
    await sleep(60);
    assert.strictEqual(h.subscribed, 0); assert.strictEqual(h.calls.length, 0);
    d.trigger(); d(); d();
    await sleep(60);
    assert.strictEqual(h.calls.length, 0);
    ok("options.enabled=false: no subscription, no spawn, clean dispose");
  }
  for (const v of ["off", "0", "false", "OFF"]) {
    process.env.AGENTGRAPH_HARVEST = v;
    const h = harness({ startupDelayMs: 0 });
    const d = await plugin.setup(h.ctx);
    h.push(idle()); d.trigger();
    await sleep(80);
    delete process.env.AGENTGRAPH_HARVEST;
    assert.strictEqual(h.subscribed, 0); assert.strictEqual(h.calls.length, 0);
    d();
  }
  ok("AGENTGRAPH_HARVEST=off|0|false: no subscription, no spawn");
  {
    process.env.AGENTGRAPH_HARVEST = "on";
    const h = harness({ startupDelayMs: 0 });
    const d = await plugin.setup(h.ctx);
    await sleep(40);
    delete process.env.AGENTGRAPH_HARVEST;
    assert.strictEqual(h.calls.length, 1); d();
    ok("AGENTGRAPH_HARVEST=on does not disable");
  }

  // ---- startup tick ----
  {
    const h = harness({ startupDelayMs: 0 });
    const d = await plugin.setup(h.ctx);
    await sleep(40);
    assert.strictEqual(h.calls.length, 1);
    assert.deepStrictEqual(h.calls[0].args, ARGS);
    assert.strictEqual(h.calls[0].bin, BIN);
    assert.strictEqual(h.calls[0].opts.stdio, "ignore");
    assert.strictEqual(h.calls[0].opts.detached, false);
    h.children[0].emit("exit", 0);
    await sleep(40);
    assert.strictEqual(h.calls.length, 1);
    d();
    ok("startup tick spawns `harvest --quiet --plugin-tick` once, stdio ignored");
  }
  {
    const h = harness({ startupDelayMs: 30 });
    const d = await plugin.setup(h.ctx);
    assert.strictEqual(h.calls.length, 0);
    await sleep(70);
    assert.strictEqual(h.calls.length, 1);
    d();
    ok("startup tick waits for startupDelayMs");
  }
  {
    const h = harness({ startupDelayMs: null });
    const d = await plugin.setup(h.ctx);
    await sleep(60);
    assert.strictEqual(h.calls.length, 0);
    d();
    const h2 = harness({ startupDelayMs: false });
    const d2 = await plugin.setup(h2.ctx);
    await sleep(60);
    assert.strictEqual(h2.calls.length, 0);
    d2();
    ok("startupDelayMs null/false skips the startup tick");
  }

  // ---- args: --home and --db ----
  {
    const h = harness({ startupDelayMs: 0, home: "/scratch/h", db: "/scratch/x.db" });
    const d = await plugin.setup(h.ctx);
    await sleep(30);
    assert.deepStrictEqual(h.calls[0].args, [...ARGS, "--home", "/scratch/h", "--db", "/scratch/x.db"]);
    d();
    ok("options.home and options.db are passed as --home / --db");
  }

  // ---- debounce ----
  {
    const h = harness();
    const d = await plugin.setup(h.ctx);
    for (let i = 0; i < 5; i++) h.push(idle("ses_" + i));
    await sleep(10);
    assert.strictEqual(h.calls.length, 0);
    await sleep(60);
    assert.strictEqual(h.calls.length, 1);
    assert.deepStrictEqual(h.calls[0].args, ARGS);
    h.children[0].emit("exit", 0);
    await sleep(120);
    assert.strictEqual(h.calls.length, 1);
    d();
    ok("a burst of 5 idle events spawns once, after the debounce");
  }
  {
    const h = harness();
    const d = await plugin.setup(h.ctx);
    h.push({ type: "message.part.updated", data: { text: "idle" } });
    h.push({ type: "session.status", data: { status: { type: "busy" } } });
    h.push({ type: "message.updated", data: { info: { finish: "tool-calls" } } });
    h.push(null); h.push("junk"); h.push({});
    await sleep(100);
    assert.strictEqual(h.calls.length, 0);
    h.push({ type: "session.status", data: { status: { type: "idle" } } });
    await sleep(80);
    assert.strictEqual(h.calls.length, 1);
    d();
    ok("unrelated and malformed events are ignored; a status idle event triggers");
  }

  // ---- single flight, follow-up, min interval ----
  {
    const h = harness();
    const d = await plugin.setup(h.ctx);
    h.push(idle());
    await sleep(50);
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(d.state().running, true);
    for (let i = 0; i < 6; i++) h.push(idle());     // during the run
    await sleep(120);
    assert.strictEqual(h.calls.length, 1, "no overlapping spawn");
    assert.strictEqual(d.state().pending, true);
    h.children[0].emit("exit", 0);                   // run ends
    await sleep(20);
    assert.strictEqual(h.calls.length, 1, "follow-up waits for the interval");
    await sleep(150);
    assert.strictEqual(h.calls.length, 2, "exactly one follow-up");
    h.children[1].emit("exit", 0);
    await sleep(200);
    assert.strictEqual(h.calls.length, 2, "no second follow-up");
    d();
    ok("single flight: events during a run queue exactly one follow-up after the interval");
  }
  {
    const h = harness({ debounceMs: 5, minIntervalMs: 150 });
    const d = await plugin.setup(h.ctx);
    h.push(idle());
    await sleep(40);
    assert.strictEqual(h.calls.length, 1);
    h.children[0].emit("exit", 0);
    const t0 = Date.now();
    h.push(idle());
    await sleep(60);
    assert.strictEqual(h.calls.length, 1, "throttled by minIntervalMs");
    await sleep(200);
    assert.strictEqual(h.calls.length, 2);
    assert.ok(Date.now() - t0 >= 100);
    d();
    ok("minIntervalMs throttles back-to-back idle events");
  }
  {
    const h = harness();
    const d = await plugin.setup(h.ctx);
    d.trigger();
    await sleep(50);
    assert.strictEqual(h.calls.length, 1);
    d();
    ok("dispose.trigger() acts like an idle event");
  }

  // ---- failures never throw ----
  {
    const h = harness({ startupDelayMs: 0, spawn: () => { throw new Error("spawn exploded"); } });
    const d = await plugin.setup(h.ctx);
    await sleep(40);
    assert.strictEqual(d.state().running, false);
    d.trigger();
    await sleep(100);
    d();
    ok("a throwing spawn is swallowed and does not wedge the single-flight lock");
  }
  {
    const h = harness({ startupDelayMs: 0 });
    const d = await plugin.setup(h.ctx);
    await sleep(30);
    h.children[0].emit("error", new Error("ENOENT"));
    await sleep(10);
    assert.strictEqual(d.state().running, false);
    d();
    ok("a child 'error' ends the run");
  }
  {
    const h = harness({ startupDelayMs: 0, spawn: () => null });
    const d = await plugin.setup(h.ctx);
    await sleep(30);
    assert.strictEqual(d.state().running, false);
    d();
    ok("a spawn that returns nothing does not wedge the lock");
  }
  for (const bin of [path.join(root, "missing"), path.join(root, "notexec")]) {
    fs.writeFileSync(path.join(root, "notexec"), "x");
    fs.chmodSync(path.join(root, "notexec"), 0o644);
    const h = harness({ startupDelayMs: 0, bin });
    const d = await plugin.setup(h.ctx);
    d.trigger();
    await sleep(80);
    assert.strictEqual(h.calls.length, 0);
    d();
  }
  ok("a missing or non-executable command is skipped silently");
  {
    process.env.AGENTGRAPH_BIN = BIN;
    const h = harness({ startupDelayMs: 0, bin: undefined });
    const d = await plugin.setup(h.ctx);
    await sleep(30);
    delete process.env.AGENTGRAPH_BIN;
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(h.calls[0].bin, BIN);
    d();
    // relative values are never run, even when an executable of that name sits in the working folder
    const cwdDir = path.join(root, "cwd");
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.writeFileSync(path.join(cwdDir, "agentgraph"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(cwdDir, "agentgraph"), 0o755);
    const oldCwd = process.cwd();
    const defaultBin = path.join(os.homedir(), ".config", "opencode", "orchestration", "bin", "agentgraph");
    try {
      process.chdir(cwdDir);
      for (const [bin, env] of [["agentgraph", null], ["./agentgraph", null], [undefined, "agentgraph"], [undefined, "./agentgraph"]]) {
        if (env) process.env.AGENTGRAPH_BIN = env;
        const h2 = harness({ startupDelayMs: 0, bin });
        const d2 = await plugin.setup(h2.ctx);
        await sleep(30);
        delete process.env.AGENTGRAPH_BIN;
        assert.strictEqual(h2.calls.length, 0, "a relative command is not run (" + (bin || env) + ")");
        d2();
      }
      // with the default command present, a relative value falls through to it, not to the working folder
      fs.mkdirSync(path.dirname(defaultBin), { recursive: true });
      fs.writeFileSync(defaultBin, "#!/bin/sh\nexit 0\n");
      fs.chmodSync(defaultBin, 0o755);
      process.env.AGENTGRAPH_BIN = "./agentgraph";
      const h3 = harness({ startupDelayMs: 0, bin: "agentgraph" });
      const d3 = await plugin.setup(h3.ctx);
      await sleep(30);
      delete process.env.AGENTGRAPH_BIN;
      assert.strictEqual(h3.calls.length, 1);
      assert.strictEqual(h3.calls[0].bin, defaultBin);
      d3();
    } finally {
      process.chdir(oldCwd);
      delete process.env.AGENTGRAPH_BIN;
      fs.rmSync(defaultBin, { force: true });
    }
    ok("command lookup: absolute options.bin, then $AGENTGRAPH_BIN, then the default folder");
  }
  {
    const h = harness({}, { subscribeThrows: true });
    const d = await plugin.setup(h.ctx);
    d.trigger();
    await sleep(60);
    assert.strictEqual(h.calls.length, 1);
    d();
    const h2 = harness({}, { streamThrows: true });
    const d2 = await plugin.setup(h2.ctx);
    await sleep(30);
    d2();
    const h3 = harness({}, { noEvent: true });
    const d3 = await plugin.setup(h3.ctx);
    d3(); d3();
    for (const bad of [undefined, null, 5, {}, { options: null }, { options: 5, event: 5 }, { event: { subscribe: 5 } }]) {
      const dd = await plugin.setup(bad);
      assert.strictEqual(typeof dd, "function");
      dd();
    }
    ok("a throwing subscribe/stream, a missing event bus, or a bad context never throws");
  }
  {
    const h = harness({ startupDelayMs: 0, timeoutMs: 40 });
    const d = await plugin.setup(h.ctx);
    await sleep(20);
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(h.children[0].killed, false);
    await sleep(80);
    assert.strictEqual(h.children[0].killed, true);
    assert.strictEqual(d.state().running, false);
    d();
    ok("a child that hangs is killed after timeoutMs and the lock is released");
  }

  // ---- dispose ----
  {
    const h = harness({ startupDelayMs: 40 });
    const d = await plugin.setup(h.ctx);
    h.push(idle());
    await sleep(5);
    d();
    assert.strictEqual(h.aborted, true);
    await sleep(120);
    assert.strictEqual(h.calls.length, 0);
    h.push(idle()); d.trigger();
    await sleep(80);
    assert.strictEqual(h.calls.length, 0);
    d();
    ok("dispose aborts the subscription, cancels the startup and debounce timers, and blocks any later spawn");
  }
  {
    const h = harness({ startupDelayMs: 0 });
    const d = await plugin.setup(h.ctx);
    await sleep(30);
    assert.strictEqual(h.calls.length, 1);
    d.trigger();
    d();
    assert.strictEqual(h.children[0].killed, true);
    h.children[0].emit("exit", 0);
    await sleep(150);
    assert.strictEqual(h.calls.length, 1);
    ok("dispose kills an in-flight child and drops the queued follow-up");
  }
  {
    const h = harness({ startupDelayMs: 0, timeoutMs: 60 });
    const d = await plugin.setup(h.ctx);
    await sleep(30);
    d();
    assert.strictEqual(h.children[0].killed, true);
    h.children[0].killed = false;
    await sleep(100);
    assert.strictEqual(h.children[0].killed, false, "the timeout guard was cleared by dispose");
    ok("dispose clears the child's timeout guard");
  }
  {
    const h = harness({ startupDelayMs: 0 });
    const d = await plugin.setup(h.ctx);
    await sleep(30);
    h.children[0].kill = () => { throw new Error("already dead"); };
    assert.doesNotThrow(() => { d(); d(); });
    ok("dispose never throws, even when the child cannot be killed");
  }

  console.log(`all ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
