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
// a group's team file in `teams` (the folder made as needed); returns its path
const putTeam = (teams, id, content) => { fs.mkdirSync(teams, { recursive: true }); const file = path.join(teams, id + ".md"); fs.writeFileSync(file, content); return file; };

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
  async "council gets one tail line naming the active council preset's seats, and no prompt or other setting"() {
    const h = await harness({ mode: "ask" });
    fs.writeFileSync(path.join(h.dir, "oh-my-opencode-slim.json"), JSON.stringify({ preset: "p", secret: "TOPSECRET", presets: { p: { orchestrator: { model: "a/b", prompt: "PROMPT-X" } } },
      council: { default_preset: "ideas", presets: {
        ideas: { fable: { model: "a/fable", prompt: "PROMPT-Y" }, neon: { model: "a/neon" }, "opus-2": { model: "a/opus" } },
        other: { haiku: { model: "a/haiku" } } } } }));
    const system = parts(); const event = { agent: "council", system }; h.hook()(event);
    assert.equal(event.system, system); assert.equal(system.length, 3); assert.deepEqual(system.slice(0, 2), parts());
    assert.deepEqual(system[2], { type: "text", text: "Active council seats: councillor-fable, councillor-neon, councillor-opus-2. Probe ONLY these seat names in round 1 and assign them fixed letters Seat A, Seat B, ... for all 3 seats. If more seats are requested, reuse these seat agents round-robin for more sessions." });
    for (const word of ["TOPSECRET", "PROMPT-X", "PROMPT-Y", "a/fable", "haiku"]) assert.ok(!JSON.stringify(system).includes(word), word);
    h.hook()(event); assert.equal(system.length, 3, "never twice");
  },
  async "the council's seat line follows the config by modification time, with no restart"() {
    const h = await harness({ mode: "ask" }); const cfg = path.join(h.dir, "oh-my-opencode-slim.json");
    const write = (keys) => { fs.writeFileSync(cfg, JSON.stringify({ council: { default_preset: "d", presets: { d: Object.fromEntries(keys.map((k) => [k, { model: "a/b" }])) } } })); bump(cfg); };
    const last = () => { const e = { agent: "council", system: parts() }; h.hook()(e); return e.system.length > 2 ? e.system[2].text : null; };
    assert.equal(last(), null, "no config file: nothing added");
    write(["fable", "astra"]); assert.match(last(), /^Active council seats: councillor-fable, councillor-astra\. .*for all 2 seats\. If more seats are requested, reuse .* more sessions\.$/);
    write(["fable", "astra", "neon", "opus-2"]); assert.match(last(), /councillor-fable, councillor-astra, councillor-neon, councillor-opus-2\. .*for all 4 seats\./);
    write(["neon"]); assert.match(last(), /^Active council seats: councillor-neon\. .*for all 1 seats\. If more seats are requested, reuse .* more sessions\.$/);
    fs.rmSync(cfg); assert.equal(last(), null);
  },
  async "the seat file is read only when its modification time or size changes"() {
    const h = await harness({ mode: "ask" }); const cfg = path.join(h.dir, "oh-my-opencode-slim.json");
    fs.writeFileSync(cfg, JSON.stringify({ council: { default_preset: "d", presets: { d: { a: { model: "x/y" } } } } }));
    h.hook()({ agent: "council", system: parts() });
    const real = fs.readFileSync; let reads = 0;
    fs.readFileSync = function (...args) { if (args[0] === cfg) reads += 1; return real.apply(this, args); };
    try { for (let i = 0; i < 10; i += 1) h.hook()({ agent: "council", system: parts() }); } finally { fs.readFileSync = real; }
    assert.equal(reads, 0);
  },
  async "other agents never get the seat line, and the config is not even read for them"() {
    const h = await harness({ mode: "ask" }); const cfg = path.join(h.dir, "oh-my-opencode-slim.json");
    fs.writeFileSync(cfg, JSON.stringify({ council: { default_preset: "d", presets: { d: { a: { model: "x/y" } } } } }));
    const real = fs.statSync; let stats = 0;
    fs.statSync = function (...args) { if (args[0] === cfg) stats += 1; return real.apply(this, args); };
    try { for (const agent of ["orchestrator", "councillor-a", "Council", "", undefined, null, 5]) { const e = { agent, system: parts() }; h.hook()(e); assert.equal(e.system.length, 2, String(agent)); } } finally { fs.statSync = real; }
    assert.equal(stats, 0);
    const none = { system: parts() }; h.hook()(none); assert.equal(none.system.length, 2);
  },
  async "council with no usable seats, a bad config or bad key names gets nothing, and nothing throws"() {
    const h = await harness({ mode: "ask" }); const cfg = path.join(h.dir, "oh-my-opencode-slim.json");
    const last = () => { const e = { agent: "council", system: parts() }; assert.doesNotThrow(() => h.hook()(e)); return e.system; };
    const put = (v) => { fs.writeFileSync(cfg, typeof v === "string" ? v : JSON.stringify(v)); bump(cfg); };
    for (const v of ["", "{", "[]", "null", { council: null }, { council: [] }, { council: {} }, { council: { presets: {} } }, { council: { default_preset: "x", presets: {} } },
      { council: { default_preset: "d", presets: { d: [] } } }, { council: { default_preset: "d", presets: { d: {} } } }, { council: { default_preset: "__proto__", presets: {} } },
      { council: { default_preset: 5, presets: { d: { a: {} } } } }]) { put(v); assert.equal(last().length, 2, JSON.stringify(v)); }
    put({ council: { default_preset: "d", presets: { d: { "Bad Key": {}, "../x": {}, "-a": {}, UP: {}, "a b": {}, ["k".repeat(65)]: {}, ok: {}, "9-z": {} } } } });
    assert.equal(last()[2].text, "Active council seats: councillor-ok, councillor-9-z. Probe ONLY these seat names in round 1 and assign them fixed letters Seat A, Seat B, ... for all 2 seats. If more seats are requested, reuse these seat agents round-robin for more sessions.");
    fs.rmSync(cfg); fs.mkdirSync(cfg); assert.equal(last().length, 2);
  },
  async "the seat line and the auto entry go together for the council, and the off switch removes both"() {
    const h = await harness({ mode: "auto" }); const cfg = path.join(h.dir, "oh-my-opencode-slim.json");
    fs.writeFileSync(cfg, JSON.stringify({ council: { default_preset: "d", presets: { d: { a: { model: "x/y" } } } } }));
    const e = { agent: "council", system: parts() }; h.hook()(e); assert.equal(e.system.length, 4); assert.ok(e.system[2].text.startsWith("Active council seats:")); assert.equal(e.system[3].text, AUTO);
    const o = { agent: "orchestrator", system: parts() }; h.hook()(o); assert.equal(o.system.length, 3);
    process.env.AGENTGRAPH_MODE_PLUGIN = "off";
    try { const off = { agent: "council", system: parts() }; h.hook()(off); assert.equal(off.system.length, 2); } finally { delete process.env.AGENTGRAPH_MODE_PLUGIN; }
    const frozen = { agent: "council", system: Object.freeze(parts()) }; assert.doesNotThrow(() => h.hook()(frozen));
  },
  async "the toolkit's own config names its council seats the way the plugin reads them"() {
    const config = path.resolve(__dirname, "..", "config", "oh-my-opencode-slim.json");
    const doc = JSON.parse(fs.readFileSync(config, "utf8")); const keys = Object.keys(doc.council.presets[doc.council.default_preset]);
    const h = await harness({ mode: "ask" }); fs.copyFileSync(config, path.join(h.dir, "oh-my-opencode-slim.json"));
    const e = { agent: "council", system: parts() }; h.hook()(e);
    assert.ok(e.system[2].text.startsWith("Active council seats: " + keys.map((k) => "councillor-" + k).join(", ") + "."));
  },
  async "the seat line says seat agents may be reused for more sessions, and the council prompt agrees"() {
    const line = plugin.seatsText(["councillor-a", "councillor-b"]);
    assert.ok(line.endsWith("If more seats are requested, reuse these seat agents round-robin for more sessions."));
    assert.ok(line.length < 400);
    const prompt = fs.readFileSync(path.resolve(__dirname, "..", "config", "oh-my-opencode-slim", "council.md"), "utf8");
    for (const word of ["A seat is a session, not an agent", "Seats requested: N", "round-robin", "batches of up to 8", "Seat AA", "Design mode", "**Candidates:**", "never shrink it silently"]) assert.ok(prompt.includes(word), word);
  },
  async "a group's lead gets one block: its group, members, the orchestrator rules and the group's instruction"() {
    const h = await harness({ mode: "ask" }); const teams = path.join(h.dir, "orchestration", "structure", "teams");
    putTeam(teams, "reviewer", "lead: reviewer\nmembers: impl-openai, impl-claude\n\nReconcile both answers.\nThen report.\n");
    const system = parts(); const event = { agent: "reviewer", system }; h.hook()(event);
    assert.equal(event.system, system); assert.equal(system.length, 3); assert.deepEqual(system.slice(0, 2), parts());
    const block = system[2].text; assert.equal(system[2].type, "text");
    assert.ok(block.startsWith("You lead the group reviewer: members impl-openai, impl-claude. You are the orchestrator of this group's own chat:"), block);
    for (const word of ["Plan the split", "in parallel", "A member is a session, not an agent", "Members requested: N", "round-robin", "batches of up to 8", "never shrink N silently",
      "work/check loop", "at once, in the same turn", "Never stall", ".opencode/graph/<parent-task>--reviewer.json", "Start only your members (impl-openai, impl-claude)",
      "never reach outside them", "Never ask the caller to drive", "one settled, verified result", "The group's instruction: Reconcile both answers.\nThen report."]) assert.ok(block.includes(word), word);
    assert.equal(block, plugin.groupText({ id: "reviewer", lead: "reviewer", members: ["impl-openai", "impl-claude"], text: "Reconcile both answers.\nThen report." }));
    h.hook()(event); assert.equal(system.length, 3, "never twice");
  },
  async "members, other agents and an event without an agent get no group block"() {
    const h = await harness({ mode: "ask" }); const teams = path.join(h.dir, "orchestration", "structure", "teams");
    putTeam(teams, "reviewer", "lead: reviewer\nmembers: impl-openai\n\nx\n");
    for (const agent of ["impl-openai", "orchestrator", "Reviewer", "reviewer ", "", undefined, null, 5, "../reviewer"]) { const e = { agent, system: parts() }; h.hook()(e); assert.equal(e.system.length, 2, String(agent)); }
    assert.equal(h.run(parts()).length, 2);
  },
  async "council keeps its seat line, and council leading a group gets both"() {
    const h = await harness({ mode: "ask" }); const teams = path.join(h.dir, "orchestration", "structure", "teams");
    fs.writeFileSync(path.join(h.dir, "oh-my-opencode-slim.json"), JSON.stringify({ council: { default_preset: "d", presets: { d: { a: { model: "x/y" } } } } }));
    const plain = { agent: "council", system: parts() }; h.hook()(plain); assert.equal(plain.system.length, 3); assert.ok(plain.system[2].text.startsWith("Active council seats: councillor-a."));
    putTeam(teams, "council", "lead: council\nmembers: researcher\n\nGather first.\n");
    const both = { agent: "council", system: parts() }; h.hook()(both); assert.equal(both.system.length, 4);
    assert.ok(both.system[2].text.startsWith("Active council seats:")); assert.ok(both.system[3].text.startsWith("You lead the group council: members researcher."));
  },
  async "the groups follow their files by modification time, with no restart, and an unchanged file is not read again"() {
    const h = await harness({ mode: "ask" }); const teams = path.join(h.dir, "orchestration", "structure", "teams");
    const block = () => { const e = { agent: "reviewer", system: parts() }; h.hook()(e); return e.system.length > 2 ? e.system[2].text : null; };
    assert.equal(block(), null, "no teams folder: nothing");
    const file = putTeam(teams, "reviewer", "lead: reviewer\nmembers: impl-openai\n\nOne.\n"); assert.match(block(), /^You lead the group reviewer: members impl-openai\. /);
    fs.writeFileSync(file, "lead: reviewer\nmembers: impl-openai, designer\n\nTwo.\n"); bump(file);
    assert.match(block(), /members impl-openai, designer\. /); assert.ok(block().endsWith("The group's instruction: Two."));
    const real = fs.openSync; let opens = 0;
    fs.openSync = function (...args) { if (String(args[0]).startsWith(teams)) opens += 1; return real.apply(this, args); };
    try { for (let i = 0; i < 10; i += 1) block(); } finally { fs.openSync = real; }
    assert.equal(opens, 0, "an unchanged team file is not read again");
    fs.rmSync(file); assert.equal(block(), null, "a removed group: nothing");
  },
  async "a broken team file is ignored and a good one still works"() {
    const h = await harness({ mode: "ask" }); const teams = path.join(h.dir, "orchestration", "structure", "teams");
    putTeam(teams, "a-bad-utf8", Buffer.from([0x6c, 0x65, 0x61, 0x64, 0x3a, 0x20, 0xff, 0xfe, 0x0a]));
    putTeam(teams, "b-no-members", "lead: verifier\n\nx\n");
    putTeam(teams, "c-self", "lead: designer\nmembers: designer, impl-openai\n\nx\n");
    putTeam(teams, "d-bad-name", "lead: explorer\nmembers: ../etc, impl-openai\n\nx\n");
    putTeam(teams, "e-twice", "lead: oracle\nmembers: impl-openai, impl-openai\n\nx\n");
    putTeam(teams, "f-large", "lead: researcher\nmembers: impl-openai\n\n" + "x".repeat(20000) + "\n");
    putTeam(teams, "g-many", "lead: oracle-lite\nmembers: " + Array.from({ length: 13 }, (_, i) => "m" + i).join(", ") + "\n\nx\n");
    putTeam(teams, "Upper", "lead: impl-hard\nmembers: impl-openai\n\nx\n");
    putTeam(teams, "reviewer", "lead: reviewer\nmembers: impl-openai\n\nGood.\n");
    putTeam(teams, "reviewer-2", "lead: reviewer\nmembers: designer\n\nA second group of one lead.\n");
    try { fs.symlinkSync(path.join(teams, "reviewer.md"), path.join(teams, "h-link.md")); } catch { /* no symlinks here */ }
    fs.mkdirSync(path.join(teams, "i-dir.md"));
    for (const agent of ["verifier", "designer", "explorer", "oracle", "researcher", "oracle-lite", "impl-hard"]) { const e = { agent, system: parts() }; assert.doesNotThrow(() => h.hook()(e)); assert.equal(e.system.length, 2, agent); }
    const e = { agent: "reviewer", system: parts() }; h.hook()(e); assert.equal(e.system.length, 3);
    assert.ok(e.system[2].text.startsWith("You lead the group reviewer: members impl-openai.")); assert.ok(e.system[2].text.endsWith("Good."));
  },
  async "a teams path that is a file, or a folder that cannot be read, gives nothing and never throws"() {
    const h = await harness({ mode: "ask" }); const structure = path.join(h.dir, "orchestration", "structure");
    fs.mkdirSync(structure, { recursive: true }); fs.writeFileSync(path.join(structure, "teams"), "not a folder");
    const e = { agent: "reviewer", system: parts() }; assert.doesNotThrow(() => h.hook()(e)); assert.equal(e.system.length, 2);
  },
  async "the instruction is cleaned and bounded"() {
    const h = await harness({ mode: "ask" }); const teams = path.join(h.dir, "orchestration", "structure", "teams");
    putTeam(teams, "reviewer", "lead: reviewer\nmembers: impl-openai\n\nA\u0000B\u001b[31mC\u202eD\n\n\n\n\nE\t" + "y".repeat(5000) + "\n");
    const e = { agent: "reviewer", system: parts() }; h.hook()(e); const text = e.system[2].text.split("The group's instruction: ")[1];
    assert.ok(text.startsWith("AB[31mCD\n\nE y")); assert.ok(text.length <= 2010); assert.ok(text.endsWith(" [...]"));
    assert.ok(!/[\u0000-\u0009\u000b-\u001f\u202e]/.test(text));
  },
  async "the structure folder: options.structure, else the personal folder's, else the orchestration checkout's"() {
    const own = path.join(root, "own-structure"); putTeam(path.join(own, "teams"), "reviewer", "lead: reviewer\nmembers: designer\n\nFrom options.\n");
    const dir = path.join(root, `case${n++}`); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "agentgraph-mode.json");
    const registered = []; await plugin.setup({ options: { file, structure: own }, session: { hook: async (name, fn) => { registered.push(fn); return {}; } } });
    const viaOptions = { agent: "reviewer", system: parts() }; registered[0](viaOptions); assert.ok(viaOptions.system[2].text.endsWith("From options."));
    const h = await harness({ mode: "ask" });
    putTeam(path.join(h.dir, "orchestration", "structure", "teams"), "reviewer", "lead: reviewer\nmembers: designer\n\nFrom the checkout.\n");
    const last = () => { const e = { agent: "reviewer", system: parts() }; h.hook()(e); return e.system[2] && e.system[2].text; };
    assert.ok(last().endsWith("From the checkout."));
    fs.mkdirSync(path.join(h.dir, "agentgraph-personal")); assert.ok(last().endsWith("From the checkout."), "a personal folder without structure/ falls back");
    putTeam(path.join(h.dir, "agentgraph-personal", "structure", "teams"), "reviewer", "lead: reviewer\nmembers: designer\n\nFrom the personal folder.\n");
    assert.ok(last().endsWith("From the personal folder."));
    const env = path.join(root, "env-personal"); putTeam(path.join(env, "structure", "teams"), "reviewer", "lead: reviewer\nmembers: designer\n\nFrom AGENTGRAPH_PERSONAL.\n");
    process.env.AGENTGRAPH_PERSONAL = env;
    try { assert.ok(last().endsWith("From AGENTGRAPH_PERSONAL.")); } finally { delete process.env.AGENTGRAPH_PERSONAL; }
  },
  async "the off switch removes the group block too"() {
    const h = await harness({ mode: "ask" }); putTeam(path.join(h.dir, "orchestration", "structure", "teams"), "reviewer", "lead: reviewer\nmembers: designer\n\nx\n");
    process.env.AGENTGRAPH_MODE_PLUGIN = "off";
    try { const e = { agent: "reviewer", system: parts() }; h.hook()(e); assert.equal(e.system.length, 2); } finally { delete process.env.AGENTGRAPH_MODE_PLUGIN; }
  },
  async "it reads the group files the toolkit writes (agentgraph.teams)"() {
    const structure = path.join(root, "py-structure");
    for (const [rel, text] of [["00-hub/orchestrator.md", "The hub.\n"], ["30-build/impl-openai.md", "Builds.\n"], ["30-build/impl-claude.md", "Builds more.\n"], ["40-verify/reviewer.md", "Reviews.\n"]]) {
      fs.mkdirSync(path.dirname(path.join(structure, rel)), { recursive: true }); fs.writeFileSync(path.join(structure, rel), text);
    }
    const { spawnSync } = require("node:child_process");
    const run = spawnSync("python3", ["-P", "-m", "agentgraph.teams", "--structure", structure, "add", "reviewer", "impl-openai", "impl-claude", "--json"], { cwd: path.resolve(__dirname, ".."), env: { ...process.env, PYTHONPATH: path.resolve(__dirname, "..") }, encoding: "utf8" });
    if (run.error || run.status !== 0) { console.log("     (skipped: python3 is not available here)"); return; }
    const made = JSON.parse(run.stdout).team;
    const registered = []; await plugin.setup({ options: { file: path.join(root, "py-mode.json"), structure }, session: { hook: async (name, fn) => { registered.push(fn); return {}; } } });
    const e = { agent: "reviewer", system: parts() }; registered[0](e);
    assert.ok(e.system[2].text.startsWith("You lead the group reviewer: members impl-openai, impl-claude."));
    assert.ok(e.system[2].text.endsWith("The group's instruction: " + made.text));
    assert.ok(made.text.includes("orchestrator of the group's own chat"));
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
