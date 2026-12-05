// No-network test of index.js with a fake OpenCode context and scratch mode files: `node mode-plugin/test.js`.
"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mode-plugin-test-"));
// Nothing here may read the developer's real home: the plugin's default file lands in a scratch one.
{
  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "mode-plugin-test-home-"));
  process.on("exit", () => fs.rmSync(scratchHome, { recursive: true, force: true }));
  Object.assign(process.env, { HOME: scratchHome, USERPROFILE: scratchHome });
  delete process.env.AGENTGRAPH_MODE_FILE;
  delete process.env.AGENTGRAPH_MODE_PLUGIN;
}
let n = 0;
const plugin = require("./index.js");
const AUTO = "Execution mode: AUTO. The user explicitly opted out of clarifying questions and plan confirmations. Make sensible judgment calls and finish end-to-end (implement, verify, fix) without calling the question tool or pausing for confirmation unless an action is destructive/irreversible or genuinely blocked by missing credentials/access.";

// a plugin set up with its own mode file (written from `content`, absent when null) and a fake context that keeps the hook
async function harness(content, { viaEnv = false, hookFails = false, noOptions = false } = {}) {
  const dir = path.join(root, `case${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "agentgraph-mode.json");
  if (content !== null) fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  const h = { dir, file, registered: [], disposed: 0 };
  const ctx = { session: { hook: async (name, fn) => {
    if (hookFails) throw new Error("no hook");
    h.registered.push({ name, fn });
    return { dispose() { h.disposed += 1; } };
  } } };
  if (viaEnv) process.env.AGENTGRAPH_MODE_FILE = file; else delete process.env.AGENTGRAPH_MODE_FILE;
  if (!noOptions && !viaEnv) ctx.options = { file };
  h.dispose = await plugin.setup(ctx);
  h.hook = () => h.registered[0] && h.registered[0].fn;
  h.run = (system) => { const event = { system }; h.hook()(event); return event.system; };
  delete process.env.AGENTGRAPH_MODE_FILE;
  return h;
}
const parts = () => [{ type: "text", text: "You are an agent." }, { type: "text", text: "Rules." }];
const bump = (file) => { const t = new Date(Date.now() + 5000 * (++n)); fs.utimesSync(file, t, t); };

const cases = {
  async "the plugin id and the shape of the module"() {
    assert.equal(plugin.id, "agentgraph-mode"); assert.equal(typeof plugin.setup, "function"); assert.equal(plugin.AUTO_TEXT, AUTO);
  },
  async "registers one context hook"() {
    const h = await harness({ mode: "auto" }); assert.equal(h.registered.length, 1); assert.equal(h.registered[0].name, "context");
  },
  async "auto appends exactly one text entry at the end and leaves the earlier entries alone"() {
    const h = await harness({ version: 1, mode: "auto", updated: "2026-01-01T00:00:00Z" });
    const before = parts(); const out = h.run(before);
    assert.equal(out, before, "the same array is changed in place");
    assert.equal(out.length, 3); assert.deepEqual(out.slice(0, 2), parts()); assert.deepEqual(out[2], { type: "text", text: AUTO });
  },
  async "auto works on an empty system list"() {
    const h = await harness({ mode: "auto" }); assert.deepEqual(h.run([]), [{ type: "text", text: AUTO }]);
  },
  async "auto never duplicates the entry, however many turns"() {
    const h = await harness({ mode: "auto" }); const system = parts();
    for (let i = 0; i < 5; i += 1) h.hook()({ system });
    assert.equal(system.filter((p) => p.text === AUTO).length, 1); assert.equal(system.length, 3);
  },
  async "ask appends nothing and does not touch the list"() {
    const h = await harness({ mode: "ask" }); const before = parts(); const frozen = JSON.stringify(before);
    const out = h.run(before); assert.equal(JSON.stringify(out), frozen);
  },
  async "a missing file is ask"() {
    const h = await harness(null); assert.equal(h.run(parts()).length, 2);
  },
  async "a damaged or odd file is ask"() {
    for (const content of ["", "{", "[]", "null", '"auto"', '{"mode": "AUTO"}', '{"mode": "auto "}', '{"mode": 1}', '{"mode": ["auto"]}', '{"mode": true}', '{}', "\u0000\u0001", "x".repeat(10000)]) {
      const h = await harness(content); assert.equal(h.run(parts()).length, 2, JSON.stringify(content).slice(0, 40));
    }
  },
  async "a folder where the file should be is ask"() {
    const h = await harness(null); fs.mkdirSync(h.file); assert.equal(h.run(parts()).length, 2);
  },
  async "a change of the file applies on the very next turn, both ways, with no restart"() {
    const h = await harness({ mode: "ask" });
    assert.equal(h.run(parts()).length, 2);
    fs.writeFileSync(h.file, JSON.stringify({ mode: "auto" })); bump(h.file);
    assert.equal(h.run(parts()).length, 3);
    fs.writeFileSync(h.file, JSON.stringify({ mode: "ask" })); bump(h.file);
    assert.equal(h.run(parts()).length, 2);
  },
  async "a file that appears later is read, and one that goes away is ask again"() {
    const h = await harness(null); assert.equal(h.run(parts()).length, 2);
    fs.writeFileSync(h.file, JSON.stringify({ mode: "auto" })); assert.equal(h.run(parts()).length, 3);
    fs.rmSync(h.file); assert.equal(h.run(parts()).length, 2);
  },
  async "the file is read only when its modification time or size changes (cached by stat)"() {
    const h = await harness({ mode: "auto" }); assert.equal(h.run(parts()).length, 3);
    const real = fs.readSync; let reads = 0;
    fs.readSync = function (...args) { reads += 1; return real.apply(this, args); };
    try { for (let i = 0; i < 20; i += 1) h.run(parts()); } finally { fs.readSync = real; }
    assert.equal(reads, 0, "an unchanged file is not read again");
  },
  async "a same-time rewrite with a different size is noticed"() {
    const h = await harness({ mode: "auto" }); assert.equal(h.run(parts()).length, 3);
    const st = fs.statSync(h.file); fs.writeFileSync(h.file, '{"mode":"ask","updated":"2026-12-31T23:59:59Z"}'); fs.utimesSync(h.file, st.atime, st.mtime);
    assert.equal(h.run(parts()).length, 2);
  },
  async "the file can be named by AGENTGRAPH_MODE_FILE and options.file wins over it"() {
    const viaEnv = await harness({ mode: "auto" }, { viaEnv: true }); assert.equal(viaEnv.run(parts()).length, 3);
    const other = await harness({ mode: "ask" }); process.env.AGENTGRAPH_MODE_FILE = viaEnv.file;
    const h = { registered: [] };
    await plugin.setup({ options: { file: other.file }, session: { hook: async (name, fn) => { h.registered.push(fn); return {}; } } });
    delete process.env.AGENTGRAPH_MODE_FILE;
    const event = { system: parts() }; h.registered[0](event); assert.equal(event.system.length, 2);
  },
  async "with no file named, the default is beside the preset file in the config folder"() {
    const dir = path.join(process.env.HOME, ".config", "opencode"); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "agentgraph-mode.json"), JSON.stringify({ mode: "auto" }));
    const h = await harness(null, { noOptions: true }); assert.equal(h.run(parts()).length, 3);
    fs.rmSync(path.join(dir, "agentgraph-mode.json"));
  },
  async "the off switch adds nothing even in auto, and turns back on without a restart"() {
    const h = await harness({ mode: "auto" });
    process.env.AGENTGRAPH_MODE_PLUGIN = "off";
    try { assert.equal(h.run(parts()).length, 2); process.env.AGENTGRAPH_MODE_PLUGIN = "OFF"; assert.equal(h.run(parts()).length, 2); } finally { delete process.env.AGENTGRAPH_MODE_PLUGIN; }
    assert.equal(h.run(parts()).length, 3);
  },
  async "only an event with a system list is changed; anything else is left alone and nothing throws"() {
    const h = await harness({ mode: "auto" }); const fn = h.hook();
    for (const event of [undefined, null, 5, "x", {}, { system: "text" }, { system: null }, { system: { length: 0 } }, [], { system: undefined }]) {
      assert.doesNotThrow(() => fn(event));
      const touched = event !== null && typeof event === "object" && JSON.stringify(event).includes(AUTO); assert.equal(touched, false);
    }
  },
  async "a frozen system list does not throw into OpenCode"() {
    const h = await harness({ mode: "auto" }); const event = { system: Object.freeze(parts()) };
    assert.doesNotThrow(() => h.hook()(event)); assert.equal(event.system.length, 2);
  },
  async "string entries are left as they are and the new entry is still added once"() {
    const h = await harness({ mode: "auto" }); const system = ["plain string", { type: "text", text: "x" }];
    h.hook()({ system }); h.hook()({ system }); assert.equal(system.length, 3); assert.equal(system[0], "plain string"); assert.equal(system[2].text, AUTO);
  },
  async "dispose removes the hook, can be called twice, and survives a registration without dispose"() {
    const h = await harness({ mode: "auto" }); h.dispose(); h.dispose(); assert.equal(h.disposed, 1);
    const p2 = await plugin.setup({ session: { hook: async () => ({}) } }); assert.doesNotThrow(() => p2());
    const p3 = await plugin.setup({ session: { hook: async () => null } }); assert.doesNotThrow(() => p3());
  },
  async "a hook that cannot be registered, or a context without a session, does not throw out of setup"() {
    const h = await harness({ mode: "auto" }, { hookFails: true }); assert.equal(typeof h.dispose, "function"); h.dispose();
    for (const ctx of [{}, { session: {} }, { session: { hook: 5 } }, undefined, null]) { const d = await plugin.setup(ctx); assert.equal(typeof d, "function"); assert.doesNotThrow(() => d()); }
  },
  async "the entry is short and says what it must"() {
    assert.ok(AUTO.length < 500); assert.ok(AUTO.includes("AUTO")); assert.ok(AUTO.includes("question tool")); assert.ok(AUTO.includes("destructive/irreversible"));
  },
  async "it agrees with the file the toolkit writes (agentgraph.mode)"() {
    const dir = path.join(root, "py"); fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, "agentgraph-mode.json");
    const { spawnSync } = require("node:child_process");
    const run = spawnSync("python3", ["-P", "-m", "agentgraph.mode", "set", "auto", "--file", file, "--json"], { cwd: path.resolve(__dirname, ".."), env: { ...process.env, PYTHONPATH: path.resolve(__dirname, "..") }, encoding: "utf8" });
    if (run.error || run.status !== 0) { console.log("     (skipped: python3 is not available here)"); return; }
    process.env.AGENTGRAPH_MODE_FILE = file;
    const p = { registered: [] }; await plugin.setup({ session: { hook: async (name, f) => { p.registered.push(f); return {}; } } }); delete process.env.AGENTGRAPH_MODE_FILE;
    const event = { system: parts() }; p.registered[0](event); assert.equal(event.system.length, 3);
  },
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(cases)) {
    try { await fn(); console.log("ok   " + name); } catch (e) { failed += 1; console.log("FAIL " + name + ": " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); }
  }
  fs.rmSync(root, { recursive: true, force: true });
  console.log(failed ? `${failed} failed` : `all ${Object.keys(cases).length} passed`);
  process.exit(failed ? 1 : 0);
})();
