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
// the shared settings file lives in OPENCODE_CONFIG_DIR: here a scratch folder with no file, unless a case puts one in its own
const SCRATCH_CONFIG = path.join(root, "no-config");
const SHARED_NAME = "agentgraph-plugins.json";
process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG;
const plugin = require("./index.js");
let n = 0;
const sleep = (t) => new Promise((r) => setTimeout(r, t));
// wait until `cond()` is true, for at most `max` ms (a slow CI machine gets the time; a fast one does not wait): for checks that something DOES happen
const until = async (cond, max = 1500) => { const end = Date.now() + max; while (!cond() && Date.now() < end) await sleep(5); };

// the POSIX tests pin `platform: "linux"` (the plugin takes options.platform), so they mean the same on a real Windows machine;
// the Windows launch has its own tests below, which pin `platform: "win32"` and run on every system
// a stand-in command that exists and is executable (the plugin only checks that, the fake spawn runs nothing)
const BIN = path.join(root, "agentgraph");
fs.writeFileSync(BIN, "#!/bin/sh\nexit 0\n");
fs.chmodSync(BIN, 0o755);

// a fake context with a stream the test pushes events into, and a fake spawn that records calls
function harness(extra = {}, { subscribeThrows = false, streamThrows = false, noEvent = false, failFirst = 0, failKind = "throw" } = {}) {
  const h = { calls: [], children: [], subscribed: 0, aborted: false, queue: [], wake: null };
  h.push = (ev) => { h.queue.push(ev); if (h.wake) { h.wake(); h.wake = null; } };
  const subscribe = ({ signal }) => {
    h.subscribed++;
    const failing = h.subscribed <= failFirst;
    if (subscribeThrows || (failing && failKind === "throw")) throw new Error("no subscribe");
    if (failing && failKind === "end") return (async function* () {})();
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
  h.ctx = { options: { platform: "linux", bin: BIN, startupDelayMs: null, keepaliveMs: null, reconnectBaseMs: 20, reconnectMaxMs: 80, debounceMs: 20, minIntervalMs: 60, timeoutMs: 5000, spawn: h.spawn, ...extra } };
  if (!noEvent) h.ctx.event = { subscribe };
  return h;
}
const idle = (sid = "ses_1") => ({ type: "session.idle", data: { sessionID: sid } });
const ARGS = ["harvest", "--quiet", "--plugin-tick", "--time-budget", "3"];   // the harness uses timeoutMs 5000: 60% = 3 s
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

  // ---- the child's time budget stays below the kill timeout ----
  {
    const budgetOf = async (extra) => {
      const h = harness({ startupDelayMs: 0, ...extra });
      const d = await plugin.setup(h.ctx);
      await sleep(30);
      d();
      const a = h.calls[0].args, i = a.indexOf("--time-budget");
      assert.ok(i > 2, "has --time-budget: " + a);
      return Number(a[i + 1]);
    };
    const def = await budgetOf({ timeoutMs: undefined });
    assert.strictEqual(def, 35);
    assert.ok(def * 1000 + 10000 <= 45000, "default budget leaves 10 s of headroom below the 45 s timeout");
    for (const t of [20000, 90000, 15000, 14000, 5000, 1000]) {
      const b = await budgetOf({ timeoutMs: t });
      assert.ok(b > 0 && b * 1000 < t, `budget ${b} s is below ${t} ms`);
      if (t >= 15000) assert.ok(b * 1000 + 10000 <= t, `${t} ms keeps 10 s of headroom`);
    }
    assert.strictEqual(await budgetOf({ timeoutMs: 90000, timeBudgetSec: 20 }), 20);
    assert.strictEqual(await budgetOf({ timeoutMs: 20000, timeBudgetSec: 500 }), 10, "an explicit budget is clamped below the timeout");
    assert.strictEqual(await budgetOf({ timeoutMs: 20000, timeBudgetSec: -3 }), 10);
    ok("--time-budget is always strictly below timeoutMs (35 s of 45 s by default) and options.timeBudgetSec only lowers it");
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
  // Windows has no execute bit (X_OK is the same as F_OK there), so a non-executable file can only be told apart on POSIX
  for (const bin of process.platform === "win32" ? [path.join(root, "missing")] : [path.join(root, "missing"), path.join(root, "notexec")]) {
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


  // ---- it cannot get stuck ----
  for (const failKind of ["throw", "stream", "end"]) {
    const h = harness({}, { failFirst: 2, failKind: failKind === "stream" ? "end" : failKind });
    if (failKind === "stream") {   // a stream that throws on its first two connections, then works
      const inner = h.ctx.event.subscribe;
      let k = 0;
      h.ctx.event.subscribe = (o) => { const it = inner(o); if (++k <= 2) return (async function* () { throw new Error("stream broke"); })(); return it; };
    }
    const d = await plugin.setup(h.ctx);
    await sleep(15);
    assert.strictEqual(h.calls.length, 0);
    await sleep(200);                                  // 20 ms, then 40 ms, then connected
    assert.ok(d.state().reconnects >= 2, "reconnected: " + d.state().reconnects);
    h.push(idle());
    await sleep(90);
    assert.strictEqual(h.calls.length, 1, "an idle event after the reconnect spawns (" + failKind + ")");
    d();
  }
  ok("a subscribe that throws, a stream that throws, or a stream that ends early is subscribed again, and later idle events work");
  {
    const h = harness({ reconnectBaseMs: 20, reconnectMaxMs: 60 }, { subscribeThrows: true });
    const d = await plugin.setup(h.ctx);
    await sleep(400);
    const got = h.subscribed;
    d();
    assert.ok(got >= 4, "keeps trying: " + got);
    assert.ok(got <= 12, "backs off instead of spinning: " + got);   // 20+40+60+60... in 400 ms is about 7 tries
    await sleep(150);
    assert.strictEqual(h.subscribed, got, "no more tries after dispose");
    ok("reconnect pauses double up to reconnectMaxMs and stop at dispose");
  }
  {
    const h = harness({ keepaliveMs: 50, debounceMs: 5, minIntervalMs: 5 }, { noEvent: true });
    const d = await plugin.setup(h.ctx);
    await sleep(40);
    assert.strictEqual(h.calls.length, 0);
    await until(() => h.calls.length >= 1);
    assert.strictEqual(h.calls.length, 1, "first keepalive run");
    h.children[0].emit("exit", 0);
    await until(() => h.calls.length >= 2);
    assert.strictEqual(h.calls.length, 2, "second keepalive run");
    d();
    const h2 = harness({ keepaliveMs: 40, debounceMs: 5, minIntervalMs: 5 }, { subscribeThrows: true });
    const d2 = await plugin.setup(h2.ctx);
    await until(() => h2.calls.length >= 1);
    assert.ok(h2.calls.length >= 1, "keepalive works with a broken event bus");
    d2();
    ok("the keepalive keeps harvesting when the event bus is missing or broken");
  }
  {
    const h = harness({ keepaliveMs: null }, { noEvent: true });
    const d = await plugin.setup(h.ctx);
    await sleep(100);
    assert.strictEqual(h.calls.length, 0);
    d();
    ok("keepaliveMs null turns the keepalive off");
  }
  {
    // failures are counted, never leave the lock held, and a clean exit resets the count
    const h = harness({ startupDelayMs: 0, debounceMs: 5, minIntervalMs: 5, timeoutMs: 40 });
    const d = await plugin.setup(h.ctx);
    await sleep(20);
    assert.strictEqual(d.state().consecutiveFailures, 0);
    h.children[0].emit("exit", 3);                                 // non-zero exit
    assert.deepStrictEqual([d.state().running, d.state().consecutiveFailures], [false, 1]);
    d.trigger(); await sleep(30);
    assert.strictEqual(h.calls.length, 2);
    h.children[1].emit("error", new Error("boom"));                // child error
    assert.deepStrictEqual([d.state().running, d.state().consecutiveFailures], [false, 2]);
    d.trigger(); await sleep(30);
    assert.strictEqual(h.calls.length, 3);
    await sleep(70);                                               // hangs: killed by the timeout
    assert.strictEqual(h.children[2].killed, true);
    assert.deepStrictEqual([d.state().running, d.state().consecutiveFailures], [false, 3]);
    d.trigger(); await sleep(30);
    assert.strictEqual(h.calls.length, 4);
    h.children[3].emit("exit", 0);                                 // clean exit
    assert.deepStrictEqual([d.state().running, d.state().consecutiveFailures], [false, 0]);
    d.trigger(); await sleep(30);
    assert.strictEqual(h.calls.length, 5, "runs go on after failures");
    d();
    const hs = harness({ startupDelayMs: 0, spawn: () => { throw new Error("no"); } });
    const ds = await plugin.setup(hs.ctx);
    await sleep(30);
    assert.deepStrictEqual([ds.state().running, ds.state().consecutiveFailures], [false, 1]);
    ds();
    ok("failures (exit code, child error, timeout, spawn error) are counted, never hold the lock, and a clean exit resets the count");
  }
  {
    const h = harness({ keepaliveMs: 30, debounceMs: 5, minIntervalMs: 5 }, { subscribeThrows: true });
    const d = await plugin.setup(h.ctx);
    await sleep(10);
    d();
    const subs = h.subscribed;
    await sleep(200);
    assert.strictEqual(h.calls.length, 0, "no spawn after dispose");
    assert.strictEqual(h.subscribed, subs, "no reconnect after dispose");
    ok("dispose stops the reconnect and keepalive timers: zero spawns afterwards");
  }


  // ---- reconnect pauses: capped, and reset by a healthy event ----
  // a context whose subscribe is `make(callIndex, signal)` and that records the time of every subscribe call
  const timedCtx = (opts, make) => {
    const t = { times: [], ctx: null };
    t.ctx = { options: { platform: "linux", bin: BIN, startupDelayMs: null, keepaliveMs: null, spawn: () => new EventEmitter(), ...opts },
      event: { subscribe: ({ signal }) => { t.times.push(Date.now()); return make(t.times.length, signal); } } };
    t.gaps = () => t.times.slice(1).map((x, i) => x - t.times[i]);
    return t;
  };
  {
    const t = timedCtx({ reconnectBaseMs: 25, reconnectMaxMs: 50 }, () => { throw new Error("down"); });
    const d = await plugin.setup(t.ctx);
    while (t.times.length < 6) await sleep(10);
    d();
    const g = t.gaps();                     // capped: 25, 50, 50, 50, 50; uncapped: 25, 50, 100, 200, 400
    assert.ok(g[0] >= 20 && g[0] < 45, "first pause is the base: " + g);
    assert.ok(g[1] >= 40, "the pause doubles: " + g);
    for (const x of g.slice(2)) assert.ok(x >= 40 && x < 90, "the pause stays near reconnectMaxMs: " + g);
    ok("reconnect pauses double and are capped at reconnectMaxMs");
  }
  {
    // two failures grow the pause (base, 2*base, next would be 4*base); the third connection delivers one event and ends: the pause is the base again
    const t = timedCtx({ reconnectBaseMs: 40, reconnectMaxMs: 1000 }, (call, signal) => {
      if (call <= 2) throw new Error("down");
      if (call === 3) return (async function* () { yield { type: "message.part.updated", data: {} }; })();
      return (async function* () { await new Promise((r) => signal.addEventListener("abort", r)); })();
    });
    const d = await plugin.setup(t.ctx);
    while (t.times.length < 4) await sleep(10);
    d();
    const g = t.gaps();                     // 40, 80, then 40 (reset); without the reset it would be 160
    assert.ok(g[1] >= 65, "the pause had grown: " + g);
    assert.ok(g[2] >= 30 && g[2] < 110, "a healthy event resets the pause to the base: " + g);
    ok("a healthy event resets the reconnect pause to reconnectBaseMs");
  }
  {
    const h = harness({ keepaliveMs: 0, debounceMs: 5, minIntervalMs: 5 }, { noEvent: true });
    const d = await plugin.setup(h.ctx);
    await sleep(120);
    assert.strictEqual(h.calls.length, 0);
    d();
    ok("keepaliveMs 0 turns the keepalive off");
  }
  {
    // every timer the plugin starts is unref'd and, at dispose, cleared
    const made = [], cleared = new Set();
    const real = { st: global.setTimeout, si: global.setInterval, ct: global.clearTimeout, ci: global.clearInterval };
    const track = (fn, kind) => (...a) => {
      const handle = fn(...a);
      const rec = { kind, handle, unref: false };
      const orig = handle.unref ? handle.unref.bind(handle) : null;
      handle.unref = () => { rec.unref = true; return orig ? orig() : handle; };
      made.push(rec);
      return handle;
    };
    const untrack = (fn) => (h) => { cleared.add(h); return fn(h); };
    let d;
    try {
      global.setTimeout = track(real.st, "timeout"); global.setInterval = track(real.si, "interval");
      global.clearTimeout = untrack(real.ct); global.clearInterval = untrack(real.ci);
      const h = harness({ startupDelayMs: 5000, keepaliveMs: 5000, reconnectBaseMs: 5000, debounceMs: 5000, timeoutMs: 5000 }, { subscribeThrows: true });
      d = await plugin.setup(h.ctx);
      d.trigger();                                         // the debounce timer
      const kinds = made.map((r) => r.kind);
      assert.ok(kinds.filter((k) => k === "timeout").length >= 3 && kinds.includes("interval"), "startup, reconnect, debounce timers and the keepalive exist: " + kinds);
      d();
      for (const r of made) {
        assert.strictEqual(r.unref, true, r.kind + " timer is unref'd");
        assert.ok(cleared.has(r.handle), r.kind + " timer is cleared at dispose");
      }
    } finally {
      Object.assign(global, { setTimeout: real.st, setInterval: real.si, clearTimeout: real.ct, clearInterval: real.ci });
      if (d) d();
    }
    ok("every timer (startup, debounce, reconnect, keepalive) is unref'd and cleared by dispose");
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

  // ---- native Windows: python -P -m agentgraph.cli, never the sh script ----
  {
    // a checkout laid out as bin/agentgraph under an orchestration folder
    const orch = path.join(root, "orch");
    const winBin = path.join(orch, "bin", "agentgraph");
    fs.mkdirSync(path.dirname(winBin), { recursive: true });
    fs.writeFileSync(winBin, "#!/bin/sh\nexit 0\n");
    const PY = path.join(root, "py", "python.exe");
    const WARGS = ["-P", "-m", "agentgraph.cli", ...ARGS];
    const check = (call, py, dir) => {
      assert.strictEqual(call.bin, py);
      assert.notStrictEqual(call.bin, winBin, "the sh script is never started on Windows");
      assert.deepStrictEqual(call.args, WARGS);
      assert.strictEqual(call.opts.windowsHide, true);
      assert.strictEqual(call.opts.stdio, "ignore");
      assert.strictEqual(call.opts.shell, undefined, "no shell");
      assert.strictEqual(call.opts.env.PYTHONPATH, dir);
      assert.strictEqual(call.opts.env.PYTHONIOENCODING, "utf-8");
    };
    // explicit options.python
    {
      const h = harness({ platform: "win32", bin: winBin, python: "  " + PY + "  ", startupDelayMs: 0, resolvePython: () => { throw new Error("not asked when options.python is set"); } });
      const d = await plugin.setup(h.ctx);
      await sleep(30);
      assert.strictEqual(h.calls.length, 1);
      check(h.calls[0], PY, orch);
      d();
      ok("win32 with options.python: python -P -m agentgraph.cli harvest ..., PYTHONPATH, PYTHONIOENCODING=utf-8, windowsHide, no sh script");
    }
    // default probe: `py -3` first, then `python`; answered once and remembered
    {
      const asked = [];
      const fake = (file, a, o) => {
        asked.push([file, a, o]);
        if (file === "py") throw new Error("no launcher");
        return "\r\n" + PY + "\r\n";
      };
      const h = harness({ platform: "win32", bin: winBin, execFileSync: fake, startupDelayMs: 0, debounceMs: 5, minIntervalMs: 5 });
      const d = await plugin.setup(h.ctx);
      await sleep(30);
      check(h.calls[0], PY, orch);
      assert.deepStrictEqual(asked.map((x) => x[0]), ["py", "python"]);
      assert.deepStrictEqual(asked[0][1].slice(0, 2), ["-3", "-c"]);
      assert.strictEqual(asked[1][1][0], "-c");
      assert.ok(asked[0][1][2].includes("sys.executable") && asked[0][1][2].includes("(3, 11)"));
      assert.strictEqual(asked[0][2].windowsHide, true);
      assert.strictEqual(asked[0][2].timeout, 1500);
      assert.strictEqual(asked[0][2].env.PYTHONIOENCODING, "utf-8");
      assert.strictEqual(asked[0][2].env.PYTHONUTF8, "1");
      h.children[0].emit("exit", 0);
      d.trigger();
      await sleep(40);
      assert.strictEqual(h.calls.length, 2);
      check(h.calls[1], PY, orch);
      assert.strictEqual(asked.length, 2, "the lookup is cached: not repeated on the next run");
      d();
      // `py -3` answers first
      const asked2 = [];
      const h2 = harness({ platform: "win32", bin: winBin, execFileSync: (f, a) => { asked2.push(f); return PY + "\n"; }, startupDelayMs: 0 });
      const d2 = await plugin.setup(h2.ctx);
      await sleep(30);
      check(h2.calls[0], PY, orch);
      assert.deepStrictEqual(asked2, ["py"]);
      d2();
      ok("win32 default: probes `py -3` then `python` once (1.5 s limit, UTF-8 output, hidden window) and reuses the answer");
    }
    // a non-ASCII user folder comes through whole (the probe asks Python for UTF-8), and a Python that has vanished (ENOENT) is looked up again
    {
      const UPY = "C:\\Users\\J\u00fcrgen\\AppData\\Local\\Programs\\Python\\Python312\\python.exe";
      const envs = [];
      let probes = 0;
      const answers = [UPY, PY];
      const h = harness({ platform: "win32", bin: winBin, startupDelayMs: 0, debounceMs: 5, minIntervalMs: 5,
        execFileSync: (f, a, o) => { envs.push(o.env); return answers[probes++] + "\r\n"; } });
      const d = await plugin.setup(h.ctx);
      await until(() => h.calls.length >= 1);
      assert.strictEqual(h.calls[0].bin, UPY);
      assert.strictEqual(envs[0].PYTHONIOENCODING, "utf-8");
      assert.strictEqual(envs[0].PYTHONUTF8, "1");
      h.children[0].emit("exit", 0);
      d.trigger();
      await until(() => h.calls.length >= 2);
      assert.strictEqual(h.calls[1].bin, UPY);
      assert.strictEqual(probes, 1, "cached while it works");
      const err = new Error("spawn ENOENT"); err.code = "ENOENT";
      h.children[1].emit("error", err);                  // the cached Python is gone
      await sleep(20);
      d.trigger();
      await until(() => h.calls.length >= 3);
      assert.strictEqual(probes, 2, "an ENOENT clears the cached Python: the next run looks again");
      assert.strictEqual(h.calls[2].bin, PY);
      // another kind of error keeps the cache
      const other = new Error("boom"); other.code = "EACCES";
      h.children[2].emit("error", other);
      await sleep(20);
      d.trigger();
      await until(() => h.calls.length >= 4);
      assert.strictEqual(probes, 2);
      assert.strictEqual(h.calls[3].bin, PY);
      d();
      ok("win32: the probe asks for UTF-8 (non-ASCII user folder kept whole); a spawn ENOENT forgets the cached Python so it is looked up again");
    }
    // the resolvePython hook, and the default command folder
    {
      const defaultBin = path.join(os.homedir(), ".config", "opencode", "orchestration", "bin", "agentgraph");
      fs.mkdirSync(path.dirname(defaultBin), { recursive: true });
      fs.writeFileSync(defaultBin, "#!/bin/sh\nexit 0\n");
      try {
        const h = harness({ platform: "win32", bin: undefined, resolvePython: () => PY, startupDelayMs: 0 });
        const d = await plugin.setup(h.ctx);
        await sleep(30);
        check(h.calls[0], PY, path.join(os.homedir(), ".config", "opencode", "orchestration"));
        d();
      } finally { fs.rmSync(defaultBin, { force: true }); }
      ok("win32: options.resolvePython is used, and the default PYTHONPATH is the orchestration folder in the config folder");
    }
    // no Python: silent
    {
      for (const resolvePython of [() => null, () => { throw new Error("no python"); }, () => "   "]) {
        let asks = 0;
        const h = harness({ platform: "win32", bin: winBin, resolvePython: () => { asks++; return resolvePython(); }, startupDelayMs: 0, debounceMs: 5, minIntervalMs: 5 });
        const d = await plugin.setup(h.ctx);
        await sleep(30);
        d.trigger();
        await sleep(40);
        assert.strictEqual(h.calls.length, 0);
        assert.strictEqual(d.state().running, false);
        assert.strictEqual(asks, 1, "a failed lookup is not repeated on every run");
        d();
      }
      const h = harness({ platform: "win32", bin: winBin, execFileSync: () => { throw new Error("ENOENT"); }, startupDelayMs: 0 });
      const d = await plugin.setup(h.ctx);
      await sleep(30);
      assert.strictEqual(h.calls.length, 0);
      d();
      ok("win32 without a usable Python: no spawn, nothing thrown, lock free");
    }
    // a missing checkout, or a Python that cannot start
    {
      const h = harness({ platform: "win32", bin: path.join(root, "nowhere", "bin", "agentgraph"), python: PY, startupDelayMs: 0 });
      const d = await plugin.setup(h.ctx);
      await sleep(30);
      assert.strictEqual(h.calls.length, 0);
      d();
      const h2 = harness({ platform: "win32", bin: winBin, python: PY, startupDelayMs: 0, spawn: () => { throw new Error("spawn exploded"); } });
      const d2 = await plugin.setup(h2.ctx);
      await sleep(30);
      assert.strictEqual(d2.state().running, false);
      d2();
      const h3 = harness({ platform: "win32", bin: winBin, python: PY, startupDelayMs: 0 });
      const d3 = await plugin.setup(h3.ctx);
      await sleep(30);
      h3.children[0].emit("error", new Error("ENOENT"));
      assert.strictEqual(d3.state().running, false);
      d3();
      ok("win32: a missing checkout is skipped; a Python that will not start only counts as a failure");
    }
    // options.python on POSIX: python is used unless a command was chosen
    {
      const h = harness({ platform: "linux", bin: undefined, python: PY, startupDelayMs: 0 });
      const defaultBin = path.join(os.homedir(), ".config", "opencode", "orchestration", "bin", "agentgraph");
      fs.mkdirSync(path.dirname(defaultBin), { recursive: true });
      fs.writeFileSync(defaultBin, "#!/bin/sh\nexit 0\n");
      try {
        const d = await plugin.setup(h.ctx);
        await sleep(30);
        check(h.calls[0], PY, path.join(os.homedir(), ".config", "opencode", "orchestration"));
        d();
      } finally { fs.rmSync(defaultBin, { force: true }); }
      const h2 = harness({ platform: "linux", python: PY, startupDelayMs: 0 });   // options.bin = BIN: run as it is
      const d2 = await plugin.setup(h2.ctx);
      await sleep(30);
      assert.strictEqual(h2.calls[0].bin, BIN);
      assert.deepStrictEqual(h2.calls[0].args, ARGS);
      d2();
      ok("POSIX: options.python runs python -P -m agentgraph.cli; an explicit bin still runs as it is");
    }
    // POSIX default is unchanged
    {
      const h = harness({ platform: "darwin", startupDelayMs: 0, resolvePython: () => { throw new Error("no Python lookup on POSIX"); } });
      const d = await plugin.setup(h.ctx);
      await sleep(30);
      assert.strictEqual(h.calls[0].bin, BIN);
      assert.deepStrictEqual(h.calls[0].args, ARGS);
      assert.strictEqual(h.calls[0].opts.env, process.env);
      d();
      ok("POSIX: the bin/agentgraph command is run directly, as before");
    }
  }

  // ---- the shared settings file (agentgraph-plugins.json, section "harvest") ----
  {
    const blocks = ["harvest", "mode", "output-caps", "rollover"].map((q) => {
      const text = fs.readFileSync(path.join(__dirname, "..", q + "-plugin", "index.js"), "utf8");
      const a = text.indexOf("// ---- shared settings file (this block"), mark = "// ---- end of the shared settings file block ----";
      assert.ok(a >= 0 && text.indexOf(mark) > a, q + ": block markers");
      return text.slice(a, text.indexOf(mark) + mark.length);
    });
    // the extraction must find a real block in each of the four files, so an empty comparison cannot pass
    assert.strictEqual(blocks.length, 4);
    for (const b of blocks) assert.ok(b.length > 1500 && b.includes("function sharedFilePath") && b.includes("function readSharedSettings"), "a block of the real size: " + b.length);
    for (const b of blocks.slice(1)) assert.strictEqual(b, blocks[0]);
    ok("shared file: the four plugins carry the same shared-settings block");

    const F = "agentgraph-plugins.json";
    const rows = [   // [env, home, windows, expected]
      [{}, "/home/someone", false, "/home/someone/.config/opencode/" + F],
      [{ OPENCODE_CONFIG_DIR: "/etc/oc" }, "/home/someone", false, "/etc/oc/" + F],
      [{ OPENCODE_CONFIG_DIR: "rel/dir" }, "/home/someone", false, "/home/someone/.config/opencode/" + F],
      [{ OPENCODE_CONFIG_DIR: "" }, "/home/someone", false, "/home/someone/.config/opencode/" + F],
      [{ OPENCODE_CONFIG_DIR: "C:\\cfg" }, "/home/someone", false, "/home/someone/.config/opencode/" + F],
      [{}, "", false, null], [{}, "relative", false, null],
      [{}, "C:\\Users\\someone", true, "C:\\Users\\someone\\.config\\opencode\\" + F],
      [{ OPENCODE_CONFIG_DIR: "D:\\cfg" }, "C:\\Users\\someone", true, "D:\\cfg\\" + F],
      [{ OPENCODE_CONFIG_DIR: "\\\\srv\\share\\cfg" }, "C:\\Users\\someone", true, "\\\\srv\\share\\cfg\\" + F],
      [{ OPENCODE_CONFIG_DIR: "\\cfg" }, "C:\\Users\\someone", true, "C:\\Users\\someone\\.config\\opencode\\" + F],
      [{ OPENCODE_CONFIG_DIR: "cfg" }, "C:\\Users\\someone", true, "C:\\Users\\someone\\.config\\opencode\\" + F],
      [{}, "\\Users\\someone", true, null],
    ];
    for (const [env, home, win, want] of rows) assert.strictEqual(plugin.sharedFilePath(env, home, win), want, JSON.stringify([env, home, win]));
    ok("shared file: where it is looked for (table)");

    // set up the plugin with `shared` (text or object; undefined: no file) in its own config folder; the warnings handed to options.warn are kept
    let cases = 0;
    const withShared = async (shared, extra = {}) => {
      const cfg = path.join(root, "shared-case" + cases++);
      if (shared !== undefined) { fs.mkdirSync(cfg, { recursive: true }); fs.writeFileSync(path.join(cfg, SHARED_NAME), typeof shared === "string" ? shared : JSON.stringify(shared)); }
      const warned = [];
      const h = harness({ warn: (line) => warned.push(line), ...extra });
      process.env.OPENCODE_CONFIG_DIR = cfg;
      let d;
      try { d = await plugin.setup(h.ctx); } finally { process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG; }
      return { h, d, warned };
    };
    const trigger = async (x) => { x.d.trigger(); await sleep(120); return x.h.calls.length; };

    {
      const x = await withShared(undefined);
      assert.strictEqual(x.d.state().enabled, true); assert.deepStrictEqual(x.d.warnings, []); assert.deepStrictEqual(x.warned, []);
      assert.strictEqual(await trigger(x), 1); x.d();
      ok("shared file: none means today's behaviour and no warning");
    }
    for (const [value, on] of [[false, false], ["off", false], ["OFF", false], ["0", false], ["false", false], [true, true], ["on", true], ["1", true], ["true", true]]) {
      const x = await withShared({ harvest: { enabled: value } });
      assert.strictEqual(x.d.state().enabled, on, JSON.stringify(value)); assert.deepStrictEqual(x.warned, [], JSON.stringify(value));
      assert.strictEqual(await trigger(x), on ? 1 : 0, JSON.stringify(value));
      if (!on) assert.strictEqual(x.d.state().reason, "settings");
      x.d();
    }
    ok("shared file: harvest.enabled has the meaning of AGENTGRAPH_HARVEST (on or off words, or a boolean)");

    {
      const off = { harvest: { enabled: false } }, on = { harvest: { enabled: true } };
      process.env.AGENTGRAPH_HARVEST = "on";
      try { const x = await withShared(off); assert.strictEqual(x.d.state().enabled, true, "the variable wins over a shared off"); assert.strictEqual(await trigger(x), 1); x.d(); } finally { delete process.env.AGENTGRAPH_HARVEST; }
      process.env.AGENTGRAPH_HARVEST = "off";
      try { const x = await withShared(on); assert.strictEqual(x.d.state().enabled, false, "the variable wins over a shared on"); assert.strictEqual(x.d.state().reason, "env"); x.d(); } finally { delete process.env.AGENTGRAPH_HARVEST; }
      process.env.AGENTGRAPH_HARVEST = "";
      try { const x = await withShared(off); assert.strictEqual(x.d.state().enabled, false, "an empty variable is not set"); x.d(); } finally { delete process.env.AGENTGRAPH_HARVEST; }
      const x = await withShared(on, { enabled: false }); assert.strictEqual(x.d.state().reason, "options", "options.enabled = false still wins"); x.d();
      ok("shared file: the variable (and options.enabled = false) win over the shared setting");
    }

    const big = JSON.stringify({ harvest: { enabled: false }, pad: "x".repeat(300 * 1024) });
    const table = [["bad JSON", "{ nope", /does not parse/, true], ["a list", "[1]", /not an object/, true], ["oversize", big, /larger than 256 KB/, true],
      ["a section that is not an object", { harvest: "off" }, /harvest: not an object/, true], ["an unknown section", { harvest: { enabled: false }, extras: {} }, /unknown section "extras"/, false],
      ["an unknown key", { harvest: { enabled: false, nope: 1 } }, /harvest\.nope: unknown setting/, false], ["a bad value", { harvest: { enabled: "maybe" } }, /harvest\.enabled: must be/, true]];
    for (const [label, shared, re, stillOn] of table) {
      const x = await withShared(shared);
      assert.strictEqual(x.d.warnings.length, 1, label + ": " + JSON.stringify(x.d.warnings)); assert.match(x.d.warnings[0], re, label);
      assert.deepStrictEqual(x.warned, x.d.warnings, label + ": reported once");
      assert.strictEqual(x.d.state().enabled, stillOn, label); x.d();
    }
    ok("shared file: bad JSON, a non-object file, a non-object section, an unknown section, an unknown key and a bad value each give one warning and change nothing else");
    {
      // no options.warn: the warning is only in dispose.warnings; nothing is printed (a terminal client would show it)
      const calls = [], real = console.warn; console.warn = (...args) => calls.push(args);
      try {
        const x = await withShared("{ nope", { warn: undefined });
        assert.strictEqual(x.d.warnings.length, 1); assert.match(x.d.warnings[0], /does not parse/); x.d();
        const y = await withShared({ harvest: { enabled: false, nope: 1 } }, { warn: "not a function" });
        assert.strictEqual(y.d.warnings.length, 1); y.d();
      } finally { console.warn = real; }
      assert.deepStrictEqual(calls, [], "console.warn is never called");
      ok("shared file: without options.warn the warning stays in dispose.warnings and is not printed");
    }
    {
      const before = Object.getOwnPropertyNames(Object.prototype).sort().join();
      const x = await withShared('{"harvest":{"toString":1,"constructor":1,"__proto__":{"x":1},"enabled":false}}');
      assert.strictEqual(x.d.warnings.length, 3, JSON.stringify(x.d.warnings));
      for (const k of ["toString", "constructor", "__proto__"]) assert.strictEqual(x.d.warnings.filter((w) => w.includes("harvest." + k + ": unknown setting")).length, 1, k);
      assert.strictEqual(x.d.state().enabled, false, "the good key still applies"); x.d();
      const y = await withShared('{"constructor":{},"toString":1,"__proto__":{},"harvest":{"enabled":false}}');
      assert.strictEqual(y.d.warnings.length, 3, JSON.stringify(y.d.warnings)); assert.strictEqual(y.d.state().enabled, false); y.d();
      assert.strictEqual(Object.getOwnPropertyNames(Object.prototype).sort().join(), before); assert.strictEqual(({}).x, undefined);
      ok("shared file: names that every object inherits (constructor, toString, __proto__) are unknown keys and sections, never a throw");
    }

    {
      const homeCfg = path.join(os.homedir(), ".config", "opencode"), file = path.join(homeCfg, SHARED_NAME);
      fs.mkdirSync(homeCfg, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ harvest: { enabled: false } }));
      try {
        const h = harness({});
        process.env.OPENCODE_CONFIG_DIR = "relative-config-folder";
        let d; try { d = await plugin.setup(h.ctx); } finally { process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG; }
        assert.strictEqual(d.state().enabled, false, "the file under the home folder is used"); assert.strictEqual(d.state().reason, "settings");
        d();
      } finally { fs.rmSync(file, { force: true }); }
      ok("shared file: a relative OPENCODE_CONFIG_DIR is ignored, the file under the home folder is used");
    }
  }

  console.log(`all ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
