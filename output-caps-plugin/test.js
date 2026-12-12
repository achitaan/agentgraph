// No-network test of index.js with a fake OpenCode context and made-up tool results: `node output-caps-plugin/test.js`.
"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "output-caps-test-"));

// Nothing here may read or write the developer's real home: the plugin's default folders land in a scratch one.
{
  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "output-caps-test-home-"));
  process.on("exit", () => fs.rmSync(scratchHome, { recursive: true, force: true }));
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) delete process.env[name];
  Object.assign(process.env, { HOME: scratchHome, USERPROFILE: scratchHome, LOCALAPPDATA: path.join(scratchHome, "AppData", "Local"), APPDATA: path.join(scratchHome, "AppData", "Roaming") });
}
let n = 0;
// the shared settings file lives in OPENCODE_CONFIG_DIR: here a scratch folder with no file, unless a case puts one in its own
const SCRATCH_CONFIG = path.join(root, "no-config");
const SHARED_NAME = "agentgraph-plugins.json";
process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG;

// A plugin copy with its own settings file and log folder, and a fake context that keeps the registered hook.
// `shared`: the text (or object) of the shared settings file for this copy, read at setup (undefined: none); `noHomeEnv`: AGENTGRAPH_OUTPUT_CAPS_HOME is not set.
async function harness(settings = {}, { rawSettings = null, noSettings = false, hookFails = false, shared = undefined, noHomeEnv = false, sessions = undefined, sessionGet = undefined } = {}) {
  const dir = path.join(root, `case${n++}`);
  const home = path.join(dir, "home");
  if (noHomeEnv) delete process.env.AGENTGRAPH_OUTPUT_CAPS_HOME; else process.env.AGENTGRAPH_OUTPUT_CAPS_HOME = home;
  delete process.env.AGENTGRAPH_OUTPUT_CAPS;
  process.env.OPENCODE_CONFIG_DIR = path.join(dir, "config");
  if (shared !== undefined) { fs.mkdirSync(process.env.OPENCODE_CONFIG_DIR, { recursive: true }); fs.writeFileSync(path.join(process.env.OPENCODE_CONFIG_DIR, SHARED_NAME), typeof shared === "string" ? shared : JSON.stringify(shared)); }
  fs.mkdirSync(path.join(dir, "plugin"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "index.js"), path.join(dir, "plugin", "index.js"));
  if (!noSettings) fs.writeFileSync(path.join(dir, "plugin", "output-caps.json"), rawSettings !== null ? rawSettings : JSON.stringify(settings));
  const h = { dir, home, registered: [], disposed: 0 };
  const ctx = { ...(sessionGet ? { session: { get: sessionGet } } : sessions ? { session: { get: async ({ sessionID }) => { if (!(sessionID in sessions)) throw new Error("no session"); return sessions[sessionID]; } } } : {}), tool: { hook: async (name, fn) => {
    if (hookFails) throw new Error("no hook");
    h.registered.push(name); h.fn = fn;
    return { dispose: () => { h.disposed += 1; } };
  } } };
  const plugin = require(path.join(dir, "plugin", "index.js"));
  h.plugin = plugin;
  try { h.dispose = await plugin.setup(ctx); } finally { process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG; }
  // fire the hook with a completed result; returns the event after the hook ran
  h.run = (tool, result, extra = {}) => { const event = { tool, sessionID: "ses_test1", input: {}, status: "completed", result, ...extra }; h.fn(event); return event; };
  // the return rule answers asynchronously: this awaits what the hook gives back
  h.runAsync = async (tool, result, extra = {}) => { const event = { tool, sessionID: "ses_root", input: {}, status: "completed", result, ...extra }; await h.fn(event); return event; };
  h.rows = (where = home) => { try { return fs.readFileSync(path.join(where, "output-caps.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  return h;
}

// POSIX: mode 0600. Native Windows a mode is only the read-only flag, so the ACL is read back (fixed script, path in the environment): the file's DACL must be protected (no inherited
// entry) and hold exactly one Allow entry, for the current user's SID, with full control.
const WIN_ACL_READ = "$a=[IO.File]::GetAccessControl($env:AG_CHECK_FILE);$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;" +
  "$r=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));" +
  "[Console]::Out.Write(($a.AreAccessRulesProtected,$r.Count,$r[0].IsInherited,$r[0].AccessControlType,($r[0].IdentityReference.Value -eq $me),[int]$r[0].FileSystemRights) -join ',')";
function assertOwnerOnly(file) {
  if (process.platform !== "win32") { assert.equal(fs.statSync(file).mode & 0o777, 0o600, "private file"); return; }
  const out = require("node:child_process").execFileSync(path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", WIN_ACL_READ], { encoding: "utf8", env: { ...process.env, AG_CHECK_FILE: file } });
  assert.equal(out.trim(), "True,1,False,Allow,True,2032127", "protected, one entry, not inherited, the current user's, full control");
}

// A hook of `h`'s plugin built on a replaced system (platform, env, execFileSync): the real process is not touched, so each platform's branch can be tested on any host
async function useSystem(h, system, dir) {
  const plugin = h.plugin.withSystem(system);
  await plugin.setup({ session: { get: async () => ({ location: { directory: dir } }) }, tool: { hook: async (n, f) => { h.fn = f; return { dispose() {} }; } } });
}

// made-up numbered lines like a file read: "00001| line text ..." , each of `width` characters including the newline
const lines = (count, width = 50) => Array.from({ length: count }, (_, i) => (String(i + 1).padStart(5, "0") + "| " + "x".repeat(width)).slice(0, width - 1) + "\n").join("");
const chars = (s) => (typeof s === "string" ? s : s.filter((p) => p.type === "text").map((p) => p.text).join("")).length;
const GAP = /\[(\d+) characters \((\d+) lines\) were left out here/;
// the archive rule's gap line: left-out size, lines, and the relative file to read
const ARCHIVED = /\[(\d+) characters \((\d+) lines\) were left out here to keep the chat short\. The whole output \(\d+ characters\) is saved: read (\S+) with offset and limit to get them instead of running the command again\.\]/;
// a made-up build log like a long shell command prints: `count` lines of exactly 50 characters
const buildLog = (count) => Array.from({ length: count }, (_, i) => { const n = String(i + 1).padStart(4, "0"); return `step ${n} cc -O2 -c src/m${n}.c -o out/m${n}.o`.padEnd(49, ".") + "\n"; }).join("");
const countNl = (s) => (s ? (s.match(/\n/g) || []).length + (s.endsWith("\n") ? 0 : 1) : 0);

const cases = {
  async "registers one execute.after hook and returns a dispose"() {
    const h = await harness();
    assert.deepEqual(h.registered, ["execute.after"]); assert.equal(typeof h.dispose, "function"); h.dispose();
  },
  async "string content over the cap is cut: head and tail kept, one gap line"() {
    const h = await harness();
    const text = lines(1000);                                   // 50,000 characters, over the 20,000 of an ordinary tool
    const e = h.run("shell", { content: text });
    assert.equal(typeof e.result.content, "string");
    assert.ok(e.result.content.length < 20500 && e.result.content.length > 19000, String(e.result.content.length));
    assert.ok(e.result.content.startsWith("00001| ")); assert.ok(e.result.content.endsWith("01000| " + "x".repeat(42) + "\n"));
    assert.equal(e.result.content.split("\n").filter((l) => GAP.test(l)).length, 1, "exactly one gap line");
    assert.match(e.result.content, /narrower command or filter the output/); assert.doesNotMatch(e.result.content, /offset and limit/);
  },
  async "list content over the cap is cut; the first text part holds the result"() {
    const h = await harness();
    const e = h.run("grep", { content: [{ type: "text", text: lines(1000) }] });
    assert.ok(Array.isArray(e.result.content) && e.result.content.length === 1 && e.result.content[0].type === "text");
    assert.ok(chars(e.result.content) < 20500); assert.match(e.result.content[0].text, GAP);
  },
  async "under the cap and exactly at the cap: untouched"() {
    const h = await harness();
    for (const size of [0, 100, 19999, 20000]) {
      const result = { content: "a".repeat(size) }; const e = h.run("shell", result);
      assert.strictEqual(e.result, result, "same object for size " + size);
    }
    const result = { content: [{ type: "text", text: "a".repeat(20000) }] }; assert.strictEqual(h.run("shell", result).result, result);
    assert.deepEqual(h.rows(), []);
  },
  async "one character over the cap: cut only when that makes the result shorter"() {
    const h = await harness();
    for (const text of ["a".repeat(20001), lines(401, 50) , "a\n".repeat(10001)]) {      // one long line; just over the cap on whole lines; many short lines
      const e = h.run("shell", { content: text }); assert.ok(chars(e.result.content) <= text.length, "never longer than the original");
    }
    const one = { content: "a".repeat(20001) }; assert.strictEqual(h.run("shell", one).result, one, "one line with no newline: nothing worth cutting is left alone");
  },
  async "read has 40,000 and the others 20,000; the gap line for read names offset and limit"() {
    const h = await harness();
    const text = lines(700);                                            // 35,000 characters
    const r = h.run("read", { content: text }); assert.strictEqual(r.result.content, text, "read at 35,000 is under its cap");
    const o = h.run("shell", { content: text }); assert.notStrictEqual(o.result.content, text); assert.ok(o.result.content.length < 20500);
    const big = h.run("read", { content: lines(1500) });                // 75,000 characters
    assert.ok(big.result.content.length < 40500 && big.result.content.length > 38000, String(big.result.content.length));
    assert.match(big.result.content, /Read the file again with offset and limit/); assert.doesNotMatch(big.result.content, /narrower command/);
    const lower = h.run("READ", { content: lines(1500) }); assert.match(lower.result.content, /offset and limit/, "tool name matched without case");
  },
  async "the cut is on line boundaries: every kept line is a whole numbered line"() {
    const h = await harness();
    const e = h.run("read", { content: lines(2000, 73) });
    const kept = e.result.content.split("\n").filter(Boolean);
    const body = kept.filter((l) => !GAP.test(l));
    assert.ok(body.every((l) => /^\d{5}\| x+$/.test(l) && l.length === 72), "no line cut in the middle");
    assert.equal(kept.length - body.length, 1);
    // the numbers are the first lines and the last lines, and the gap line's counts add up
    const m = e.result.content.match(GAP); const left = Number(m[2]);
    assert.equal(body.length + left, 2000); assert.equal(Number(m[1]), left * 73);
    assert.equal(body[0].slice(0, 5), "00001"); assert.equal(body[body.length - 1].slice(0, 5), "02000");
  },
  async "head is about 70% and tail about 30% (setting head_share)"() {
    const h = await harness();
    const e = h.run("shell", { content: lines(2000) }); const all = e.result.content.split("\n");
    const gap = all.findIndex((l) => GAP.test(l));
    const headChars = all.slice(0, gap).join("\n").length, tailChars = all.slice(gap + 1).join("\n").length;
    assert.ok(Math.abs(headChars / (headChars + tailChars) - 0.7) < 0.03, `${headChars} ${tailChars}`);
    const h2 = await harness({ head_share: 0.5 }); const e2 = h2.run("shell", { content: lines(2000) }); const a2 = e2.result.content.split("\n");
    const g2 = a2.findIndex((l) => GAP.test(l)); const hc = a2.slice(0, g2).join("\n").length, tc = a2.slice(g2 + 1).join("\n").length;
    assert.ok(Math.abs(hc / (hc + tc) - 0.5) < 0.03);
  },
  async "several text parts: every part stays in place and in order; the cap applies to their total, each part cut by its share"() {
    const h = await harness();
    const parts = [{ type: "text", text: lines(200), id: "a" }, { type: "text", text: lines(200), id: "b" }, { type: "text", text: lines(200), id: "c" }];   // three of 10,000
    const e = h.run("shell", { content: parts });
    assert.equal(e.result.content.length, 3); assert.deepEqual(e.result.content.map((p) => p.id), ["a", "b", "c"], "order and other fields kept");
    for (const p of e.result.content) { assert.equal(p.type, "text"); assert.equal(p.text.split("\n").filter((l) => GAP.test(l)).length, 1, "one gap line a cut part"); assert.ok(p.text.startsWith("00001| ")); }
    assert.ok(chars(e.result.content) < 20000 + 3 * 200 && chars(e.result.content) > 18000, String(chars(e.result.content)));
    assert.equal(e.result.metadata.capped.original, 30000); assert.equal(e.result.metadata.capped.kept, chars(e.result.content));
    const under = [{ type: "text", text: lines(100) }, { type: "text", text: lines(100) }];
    const r = { content: under }; assert.strictEqual(h.run("shell", r).result, r, "two parts of 5,000 each are under the cap");
  },
  async "many short text parts cannot evade the aggregate budget"() {
    const h = await harness();
    const parts = Array.from({length: 100}, (_, id) => ({type: "text", id, text: String(id % 10).repeat(400)}));
    const out = h.run("shell", {content: parts}).result;
    assert.ok(chars(out.content) <= 20200);
    assert.equal(out.metadata.capped.original, 40000);
    assert.equal(out.metadata.capped.kept, chars(out.content));
    assert.deepEqual(out.content.map(p => p.id), parts.map(p => p.id));
    assert.ok(out.content[0].text.startsWith("0") && out.content.at(-1).text.endsWith("9"));
    assert.ok(out.content.some(p => p.text.includes("left out")));
  },
  async "parts are cut in proportion to their length, and none is fused with another"() {
    const h = await harness();
    const big = "b".repeat(3000) + "\n" + "c".repeat(60000), small = "no newline at the end of this part " + "d".repeat(1200);   // no part ends with a newline
    const e = h.run("shell", { content: [{ type: "text", text: big }, { type: "text", text: small }] });
    assert.equal(e.result.content.length, 2);
    const [x, y] = e.result.content.map((p) => p.text);
    assert.ok(x.length < big.length / 2 && y.length < small.length, "both over their share are cut");
    assert.ok(x.startsWith("bbb") && !x.includes("no newline at the end"), "the first part holds only its own text");
    assert.ok(y.startsWith("no newline at the end") && y.endsWith("d") && !y.includes("c".repeat(100)), "the second part holds only its own text");
    assert.ok(x.length > y.length * 5, "the longer part keeps more");
  },
  async "a file part beside capped text is left alone, in its place"() {
    const h = await harness();
    const file = { type: "file", uri: "data:image/png;base64,AAAA", mime: "image/png", name: "a.png" };
    const tail = { type: "text", text: "tail text" };
    const e = h.run("shell", { content: [{ type: "text", text: lines(1000) }, file, tail] });
    assert.equal(e.result.content.length, 3); assert.strictEqual(e.result.content[1], file); assert.strictEqual(e.result.content[2], tail, "a small part is not touched");
    assert.equal(e.result.content[0].type, "text"); assert.ok(e.result.content[0].text.length < 20500);
    const two = h.run("shell", { content: [{ type: "text", text: lines(600) }, file, { type: "text", text: lines(600) }] });
    assert.deepEqual(two.result.content.map((p) => p.type), ["text", "file", "text"]); assert.strictEqual(two.result.content[1], file);
    assert.ok(two.result.content[0].text.length < 12000 && two.result.content[2].text.length < 12000);
    const onlyFile = { content: [file] }; assert.strictEqual(h.run("read", onlyFile).result, onlyFile);
    const big = { type: "file", uri: "data:application/pdf;base64," + "A".repeat(200000), mime: "application/pdf" };
    const pdf = { content: [big] }; assert.strictEqual(h.run("read", pdf).result, pdf, "a large file part is never cut");
  },
  async "one long line with no newline: cut by characters, within the cap plus the gap line, head budget used"() {
    const h = await harness();
    const e = h.run("shell", { content: "x".repeat(100000) });
    const c = e.result.content; const gapAt = c.search(/\[\d+ characters/);
    assert.ok(c.length <= 20000 + 200, String(c.length)); assert.equal(c.slice(0, gapAt), "x".repeat(14000) + "\n", "70% of the cap kept at the start");
    assert.equal(c.split("\n").filter((l) => GAP.test(l)).length, 1); assert.equal(c.slice(c.indexOf("\n", gapAt) + 1), "x".repeat(6000), "30% kept at the end");
    const r = h.run("read", { content: "y".repeat(300000) }); assert.ok(r.result.content.length <= 40000 + 200);
  },
  async "a short line then one very long line: the head budget is not wasted"() {
    const h = await harness();
    const e = h.run("shell", { content: "short first line\n" + "y".repeat(100000) });
    const c = e.result.content; const gapAt = c.search(/\[\d+ characters/);
    assert.ok(c.length <= 20000 + 200, String(c.length)); assert.ok(gapAt > 13000, "head holds about 14,000 characters, not just the short line: " + gapAt);
    assert.ok(c.startsWith("short first line\nyyy")); assert.ok(c.endsWith("y".repeat(5000)));
    const tailOnly = h.run("shell", { content: "z".repeat(100000) + "\nlast short line\n" });   // a very long line then a short one
    assert.ok(tailOnly.result.content.length <= 20000 + 200); assert.ok(tailOnly.result.content.endsWith("last short line\n"));
    assert.ok(tailOnly.result.content.endsWith("z".repeat(5000) + "\nlast short line\n") || tailOnly.result.content.length > 19000);
  },
  async "a cut inside a long line never splits a surrogate pair"() {
    const h = await harness({ other_chars: 20001 });
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const E = "\u{1F600}";
    const texts = [E.repeat(200000), "a" + E.repeat(200000), E.repeat(200000) + "a", "ab" + E.repeat(200000) + "c", "x\n" + E.repeat(200000)];
    let cutOnes = 0;
    for (const text of texts) {
      for (const tool of ["shell", "read"]) {
        const e = h.run(tool, { content: text }); assert.notStrictEqual(typeof e.result.content, "undefined");
        assert.ok(e.result.content.length < text.length, "cut"); cutOnes += 1;
        assert.ok(!lone.test(e.result.content), "no lone surrogate in the capped text");
        const asParts = h.run(tool, { content: [{ type: "text", text }] }); assert.ok(!lone.test(asParts.result.content[0].text));
      }
    }
    assert.equal(cutOnes, 10);
    // every cut point of a head budget lands on a pair edge or is stepped off it
    for (let cap = 1000; cap < 1010; cap++) {
      const g = await harness({ other_chars: cap });
      for (const text of [E.repeat(5000), "a" + E.repeat(5000), E.repeat(5000) + "a"]) assert.ok(!lone.test(g.run("shell", { content: text }).result.content), `cap ${cap}`);
    }
  },
  async "an error result is untouched"() {
    const h = await harness();
    const event = { tool: "shell", sessionID: "ses_test1", status: "error", error: { message: "x".repeat(50000) }, result: { content: "y".repeat(50000) } };
    const before = JSON.stringify(event); h.fn(event); assert.equal(JSON.stringify(event), before);
    const e2 = { tool: "shell", status: "pending", result: { content: "y".repeat(50000) } }; h.fn(e2); assert.equal(e2.result.content.length, 50000);
  },
  async "each exempt tool is untouched, however long"() {
    const h = await harness();
    for (const tool of ["edit", "write", "question", "skill", "subagent", "task_status", "task_message", "task_reply", "task_cancel", "interview_submit_state"]) {
      const result = { content: lines(3000) }; assert.strictEqual(h.run(tool, result).result, result, tool);
    }
    const h2 = await harness({ exempt_tools: ["shell"] });
    const r = { content: lines(3000) }; assert.strictEqual(h2.run("shell", r).result, r, "the list is a setting");
    assert.ok(h2.run("edit", { content: lines(3000) }).result.content.length < 20500, "an edit result is no longer exempt when the list drops it");
  },
  async "other result fields are kept; metadata.capped holds the two sizes"() {
    const h = await harness();
    const e = h.run("shell", { output: { a: 1 }, content: lines(1000), metadata: { exit: 0 } });
    assert.deepEqual(e.result.output, { a: 1 }); assert.equal(e.result.metadata.exit, 0);
    assert.deepEqual(e.result.metadata.capped, { original: 50000, kept: e.result.content.length });
    const e2 = h.run("shell", { content: lines(1000) }); assert.equal(e2.result.metadata.capped.original, 50000);
    const e3 = h.run("shell", { content: lines(1000), metadata: "odd" }); assert.equal(e3.result.metadata, "odd", "a metadata that is not an object is left alone");
  },
  async "empty content with a long string output: the output is capped (OpenCode would use it as the text)"() {
    const h = await harness();
    for (const content of [undefined, [], ""]) {
      const e = h.run("shell", { output: lines(1000), content }); assert.ok(e.result.output.length < 20500, String(content)); assert.match(e.result.output, GAP);
      assert.strictEqual(e.result.content, content, "the empty content is left as it was"); assert.equal(e.result.metadata.capped.original, 50000);
    }
    const shortOut = { output: "short", content: "" }; assert.strictEqual(h.run("shell", shortOut).result, shortOut, "a short output is left alone");
    const w = { output: { big: "x".repeat(90000) } }; assert.strictEqual(h.run("shell", w).result, w, "an output that is not a string is left alone");
    const keep = { output: lines(1000), content: "short" }; assert.strictEqual(h.run("shell", keep).result, keep, "output is not the text when content has some");
  },
  async "off switch: the environment variable and enabled:false"() {
    const h = await harness();
    process.env.AGENTGRAPH_OUTPUT_CAPS = "off";
    try { const r = { content: lines(3000) }; assert.strictEqual(h.run("shell", r).result, r); process.env.AGENTGRAPH_OUTPUT_CAPS = "OFF"; assert.strictEqual(h.run("shell", r).result, r); }
    finally { delete process.env.AGENTGRAPH_OUTPUT_CAPS; }
    assert.ok(h.run("shell", { content: lines(3000) }).result.content.length < 20500, "back on without the variable");
    const off = await harness({ enabled: false }); const r = { content: lines(3000) }; assert.strictEqual(off.run("shell", r).result, r);
    assert.deepEqual(off.rows(), []);
  },
  async "missing settings file: the defaults are used"() {
    const h = await harness({}, { noSettings: true });
    assert.ok(h.run("read", { content: lines(1500) }).result.content.length < 40500);
    assert.ok(h.run("shell", { content: lines(500) }).result.content.length < 20500);
  },
  async "invalid settings: bad keys fall back to the defaults, good keys stay, one log line says which"() {
    const h = await harness({ read_chars: "lots", other_chars: 5000, head_share: 7, exempt_tools: "edit", enabled: "yes", log_dir: "relative" });
    const e = h.run("shell", { content: lines(500) }); assert.ok(e.result.content.length < 5500 && e.result.content.length > 4000, "other_chars 5000 is used");
    assert.ok(h.run("read", { content: lines(1500) }).result.content.length < 40500, "read_chars default");
    const bad = h.rows().filter((r) => r.event === "settings_invalid"); assert.equal(bad.length, 1);
    for (const key of ["read_chars", "head_share", "exempt_tools", "enabled", "log_dir"]) assert.ok(bad[0].reason.includes(key), key);
    const garbage = await harness({}, { rawSettings: "{ not json" }); assert.ok(garbage.run("shell", { content: lines(500) }).result.content.length < 20500);
    assert.equal(garbage.rows().filter((r) => r.event === "settings_invalid").length, 1);
    for (const raw of ["[]", "null", "42", '"x"']) { const g = await harness({}, { rawSettings: raw }); assert.ok(g.run("shell", { content: lines(500) }).result.content.length < 20500, raw); }
  },
  async "settings are read again after an edit"() {
    const h = await harness({ other_chars: 30000 });
    const r = { content: lines(500) }; assert.strictEqual(h.run("shell", r).result, r);             // 25,000 is under 30,000
    const file = path.join(h.dir, "plugin", "output-caps.json");
    fs.writeFileSync(file, JSON.stringify({ other_chars: 10000 })); const t = Date.now() / 1000 + 5; fs.utimesSync(file, t, t);
    assert.ok(h.run("shell", { content: lines(500) }).result.content.length < 10500);
  },
  async "the hook never throws on odd input and leaves the result as it was"() {
    const h = await harness();
    const cyc = { content: "z".repeat(50000) }; cyc.self = cyc;
    const odd = [null, undefined, 42, "text", [], {}, { tool: "shell" }, { tool: "shell", status: "completed" }, { tool: "shell", status: "completed", result: null },
      { tool: "shell", status: "completed", result: "text" }, { tool: "shell", status: "completed", result: {} }, { tool: "shell", status: "completed", result: { content: null } },
      { tool: "shell", status: "completed", result: { content: 12 } }, { tool: "shell", status: "completed", result: { content: [null, 1, "s", {}, { type: "text" }, { type: "text", text: 5 }, { type: "text", text: null }] } },
      { tool: 7, status: "completed", result: { content: "a".repeat(50000) } }, { tool: "shell", status: "completed", result: { content: [{ type: "text", text: { a: 1 } }] } },
      { tool: "shell", status: "completed", result: cyc }];
    for (const event of odd) assert.doesNotThrow(() => h.fn(event), JSON.stringify(event && typeof event === "object" ? Object.keys(event) : event));
    const nonString = { type: "text", text: { a: 1 } }; const ev = h.run("shell", { content: [nonString, { type: "text", text: lines(1000) }] });
    assert.strictEqual(ev.result.content[0], nonString, "text that is not a string is kept as it is and not counted");
    assert.ok(chars(ev.result.content) < 20500);
    // a frozen result: the replacement still works because the event is replaced, not the result mutated
    const frozen = Object.freeze({ content: Object.freeze([Object.freeze({ type: "text", text: lines(1000) })]) });
    assert.doesNotThrow(() => h.run("shell", frozen));
    // an event that cannot be written: the hook logs an error line and does not throw
    const locked = Object.freeze({ tool: "shell", sessionID: "ses_test1", status: "completed", result: { content: lines(1000) } });
    assert.doesNotThrow(() => h.fn(locked)); assert.ok(h.rows().some((r) => r.event === "error"));
    assert.ok(h.rows().filter((r) => r.event === "error").every((r) => !("text" in r) && JSON.stringify(r).length < 400));
  },
  async "the error row holds the error's class name or a fixed code, never any part of its message"() {
    const h = await harness();
    const secret = "MADE-UP-MESSAGE-4711";
    class OddFailure extends RangeError {}
    for (const make of [() => new Error(secret), () => new TypeError(secret), () => new OddFailure(secret), () => secret, () => ({ message: secret }), () => null]) {
      const event = { tool: "shell", sessionID: "ses_test1", status: "completed" };
      Object.defineProperty(event, "result", { get() { throw make(); } });
      assert.doesNotThrow(() => h.fn(event));
    }
    const raw = fs.readFileSync(path.join(h.home, "output-caps.log"), "utf8");
    assert.ok(!raw.includes(secret) && !raw.includes("4711"), "no part of the message in the log");
    const reasons = h.rows().filter((r) => r.event === "error").map((r) => r.reason);
    assert.deepEqual(reasons, ["Error", "TypeError", "OddFailure", "String", "Object", "error"]);
    const f = await harness({}, { hookFails: true });
    const rawF = fs.readFileSync(path.join(f.home, "output-caps.log"), "utf8"); assert.ok(!rawF.includes("no hook"), "the registration error's message is not logged");
  },
  async "the log holds sizes only: no output text, no tool input"() {
    const h = await harness();
    const secret = "TOP-SECRET-MADE-UP-VALUE";
    h.run("shell", { content: (secret + " ".repeat(40) + "\n").repeat(1000), metadata: { note: secret } }, { input: { command: secret } });
    h.fn({ tool: "shell", sessionID: "ses_test1", status: "completed", result: { content: [{ type: "text", text: secret }] }, input: secret, get x() { throw new Error(secret); } });
    const raw = fs.readFileSync(path.join(h.home, "output-caps.log"), "utf8");
    assert.ok(!raw.includes(secret) && !raw.includes("left out"), "no output text in the log");
    const rows = h.rows(); assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]).sort(), ["event", "kept", "original", "session", "t", "tool"]);
    assert.equal(rows[0].event, "capped"); assert.equal(rows[0].tool, "shell"); assert.equal(rows[0].session, "ses_test1"); assert.equal(rows[0].original, 1000 * (secret.length + 41));
    assert.ok(rows[0].kept < rows[0].original && typeof rows[0].t === "number");
    h.run("shell", { content: lines(1000) }, { sessionID: "bad id with spaces\n" }); assert.equal(h.rows()[1].session, null, "an odd session id is not logged");
  },
  async "the log folder follows the environment variable, then log_dir; a log over 5 MB is cut at start"() {
    const h = await harness(); h.run("shell", { content: lines(1000) }); assert.ok(fs.existsSync(path.join(h.home, "output-caps.log")));
    const dir = path.join(root, "cfg-log"); const c = await harness({ log_dir: dir }); delete process.env.AGENTGRAPH_OUTPUT_CAPS_HOME;
    c.run("shell", { content: lines(1000) }); assert.ok(fs.existsSync(path.join(dir, "output-caps.log")));
    const big = await harness(); fs.mkdirSync(big.home, { recursive: true });
    const line = JSON.stringify({ t: 1, session: null, tool: "shell", original: 1, kept: 1, event: "capped" }) + "\n";
    fs.writeFileSync(path.join(big.home, "output-caps.log"), line.repeat(Math.ceil(5.5e6 / line.length)));
    await big.plugin.setup({ tool: { hook: async () => ({ dispose() {} }) } });
    const size = fs.statSync(path.join(big.home, "output-caps.log")).size; assert.ok(size <= 1024 * 1024 && size > 900000, String(size));
    assert.ok(big.rows().every((r) => r.event === "capped"), "whole lines only");
  },
  async "dispose removes the hook, can be called twice, and survives a registration without dispose"() {
    const h = await harness(); h.dispose(); h.dispose(); assert.equal(h.disposed, 1);
    const plain = await harness(); const p2 = await plain.plugin.setup({ tool: { hook: async () => ({}) } }); assert.doesNotThrow(() => p2());
    const p3 = await plain.plugin.setup({ tool: { hook: async () => null } }); assert.doesNotThrow(() => p3());
  },
  async "a hook that cannot be registered does not throw out of setup"() {
    const h = await harness({}, { hookFails: true }); assert.equal(typeof h.dispose, "function"); h.dispose();
    assert.ok(h.rows().some((r) => r.event === "error"));
  },
  // ---- the shared settings file (agentgraph-plugins.json, section "output_caps") ----
  async "shared file: the four plugins carry the same shared-settings block"() {
    const blocks = ["harvest", "mode", "output-caps", "rollover"].map((p) => {
      const text = fs.readFileSync(path.join(__dirname, "..", p + "-plugin", "index.js"), "utf8");
      const a = text.indexOf("// ---- shared settings file (this block"), mark = "// ---- end of the shared settings file block ----";
      assert.ok(a >= 0 && text.indexOf(mark) > a, p + ": block markers");
      return text.slice(a, text.indexOf(mark) + mark.length);
    });
    // the extraction must find a real block in each of the four files, so an empty comparison cannot pass
    assert.equal(blocks.length, 4);
    for (const b of blocks) assert.ok(b.length > 1500 && b.includes("function sharedFilePath") && b.includes("function readSharedSettings"), "a block of the real size: " + b.length);
    for (const b of blocks.slice(1)) assert.equal(b, blocks[0]);
  },
  async "shared file: where it is looked for (table)"() {
    const { sharedFilePath } = (await harness()).plugin;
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
    for (const [env, home, win, want] of rows) assert.equal(sharedFilePath(env, home, win), want, JSON.stringify([env, home, win]));
  },
  async "shared file: none means today's behaviour and no warning"() {
    const h = await harness({}, { noSettings: true });
    const e = h.run("shell", { content: lines(1000) });
    assert.ok(e.result.content.length < 20500 && e.result.content.length > 19000);
    assert.deepEqual(h.rows().filter((r) => r.event === "settings_invalid"), []);
  },
  async "shared file: a shared key applies when there is no own file or the own file lacks it"() {
    const sharedFile = { output_caps: { other_chars: 1000, head_share: 0.5 } };
    for (const opts of [{ noSettings: true }, { rawSettings: JSON.stringify({ read_chars: 2000 }) }]) {
      const h = await harness({}, { ...opts, shared: sharedFile });
      const e = h.run("shell", { content: lines(1000) });
      assert.ok(e.result.content.length < 1500, String(e.result.content.length));
      assert.deepEqual(h.rows().filter((r) => r.event === "settings_invalid"), []);
    }
    const h = await harness({}, { noSettings: true, shared: { output_caps: { enabled: false } } });
    assert.equal(h.run("shell", { content: lines(1000) }).result.content.length, lines(1000).length, "enabled: false from the shared file switches it off");
  },
  async "shared file: the own file's key wins over the shared one"() {
    const h = await harness({}, { rawSettings: JSON.stringify({ other_chars: 3000 }), shared: { output_caps: { other_chars: 1000, read_chars: 1500 } } });
    const e = h.run("shell", { content: lines(1000) });
    assert.ok(e.result.content.length > 2500 && e.result.content.length < 3500, String(e.result.content.length));
    const r = h.run("read", { content: lines(1000) });
    assert.ok(r.result.content.length < 2000, "a key the own file lacks still comes from the shared file: " + r.result.content.length);
  },
  async "shared file: a variable wins over both files"() {
    const h = await harness({}, { rawSettings: JSON.stringify({ log_dir: path.join(root, "own-log") }), shared: { output_caps: { log_dir: path.join(root, "shared-log"), other_chars: 1000 } } });
    h.run("shell", { content: lines(1000) });
    assert.equal(h.rows().filter((r) => r.event === "capped").length, 1, "AGENTGRAPH_OUTPUT_CAPS_HOME wins for the log folder");
    assert.deepEqual(h.rows(path.join(root, "own-log")), []); assert.deepEqual(h.rows(path.join(root, "shared-log")), []);
    process.env.AGENTGRAPH_OUTPUT_CAPS = "off";
    try { assert.equal(h.run("shell", { content: lines(1000) }).result.content.length, lines(1000).length, "AGENTGRAPH_OUTPUT_CAPS=off wins over a shared setting"); } finally { delete process.env.AGENTGRAPH_OUTPUT_CAPS; }
    const own = await harness({}, { noHomeEnv: true, noSettings: true, shared: { output_caps: { log_dir: path.join(root, "shared-log2"), other_chars: 1000 } } });
    own.run("shell", { content: lines(1000) });
    assert.equal(own.rows(path.join(root, "shared-log2")).filter((r) => r.event === "capped").length, 1, "without the variable the shared log_dir is used");
  },
  async "shared file: bad JSON, a non-object file, a non-object section, an unknown section and an unknown key each give one warning and change nothing else"() {
    const big = JSON.stringify({ output_caps: { other_chars: 1000 }, pad: "x".repeat(300 * 1024) });
    const table = [["bad JSON", "{ nope", /does not parse/], ["a list", "[1]", /not an object/], ["oversize", big, /larger than 256 KB/],
      ["a section that is not an object", { output_caps: [1] }, /output_caps: not an object/], ["an unknown section", { output_caps: { other_chars: 1000 }, extras: {} }, /unknown section "extras"/],
      ["an unknown key", { output_caps: { other_chars: 1000, nope: 1 } }, /output_caps\.nope: unknown setting/], ["a bad value", { output_caps: { other_chars: 5, head_share: 0.5 } }, /output_caps\.other_chars: must be a number/]];
    for (const [label, shared, re] of table) {
      const h = await harness({}, { noSettings: true, shared });
      const rows = h.rows().filter((r) => r.event === "settings_invalid");
      assert.equal(rows.length, 1, label + ": " + JSON.stringify(rows)); assert.match(rows[0].reason, re, label);
      const len = h.run("shell", { content: lines(1000) }).result.content.length;
      if (label === "an unknown section" || label === "an unknown key") assert.ok(len < 1500, label + ": the good key still applies: " + len);
      else assert.ok(len > 19000 && len < 20500, label + ": defaults: " + len);
    }
  },
  async "shared file and own file: names that every object inherits (constructor, toString, __proto__) are unknown keys, never a throw"() {
    const before = Object.getOwnPropertyNames(Object.prototype).sort().join();
    const raw = '{"toString":1,"constructor":1,"__proto__":{"x":1},"other_chars":1000}';
    // in the shared section: one warning per key, the good key still applies
    const h = await harness({}, { noSettings: true, shared: '{"output_caps":' + raw + "}" });
    const rows = h.rows().filter((r) => r.event === "settings_invalid");
    assert.equal(rows.length, 1, JSON.stringify(rows));
    for (const k of ["toString", "constructor", "__proto__"]) assert.equal(rows[0].reason.split("output_caps." + k + ": unknown setting").length, 2, k + " is named once: " + rows[0].reason);
    assert.ok(h.run("shell", { content: lines(1000) }).result.content.length < 1500, "other_chars from the shared file applies");
    // as sections of the shared file
    const g = await harness({}, { noSettings: true, shared: '{"constructor":{},"toString":1,"__proto__":{},"output_caps":{"other_chars":1000}}' });
    const grows = g.rows().filter((r) => r.event === "settings_invalid");
    assert.equal(grows.length, 1); for (const k of ["constructor", "toString", "__proto__"]) assert.ok(grows[0].reason.includes('unknown section "' + k + '"'), k);
    assert.ok(g.run("shell", { content: lines(1000) }).result.content.length < 1500);
    // in the plugin's own file: the file is not dropped, the other key applies (an unknown key has never been reported there)
    const o = await harness({}, { rawSettings: raw });
    assert.ok(o.run("shell", { content: lines(1000) }).result.content.length < 1500, "other_chars from the own file applies");
    // the own file wins over the shared one, per key, with hostile names in both
    const w = await harness({}, { rawSettings: '{"constructor":1,"other_chars":2000}', shared: '{"output_caps":' + raw + "}" });
    const len = w.run("shell", { content: lines(1000) }).result.content.length; assert.ok(len > 1500 && len < 2600, "the own value wins: " + len);
    assert.equal(Object.getOwnPropertyNames(Object.prototype).sort().join(), before); assert.equal(({}).x, undefined); assert.equal({}.constructor, Object);
  },
  async "shared file: a relative OPENCODE_CONFIG_DIR is ignored, the file under the home folder is used"() {
    const homeCfg = path.join(os.homedir(), ".config", "opencode");
    fs.mkdirSync(homeCfg, { recursive: true });
    const file = path.join(homeCfg, SHARED_NAME);
    fs.writeFileSync(file, JSON.stringify({ output_caps: { other_chars: 1000 } }));
    try {
      const h = await harness({}, { noSettings: true });
      process.env.OPENCODE_CONFIG_DIR = "relative-config-folder";
      const setup = await h.plugin.setup({ tool: { hook: async (name, fn) => { h.fn2 = fn; return { dispose() {} }; } } });
      process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG;
      const event = { tool: "shell", sessionID: "ses_test1", input: {}, status: "completed", result: { content: lines(1000) } };
      h.fn2(event); setup();
      assert.ok(event.result.content.length < 1500, String(event.result.content.length));
    } finally { fs.rmSync(file, { force: true }); }
  },
  // ---- return_chars: a root session's subagent report over the limit goes to disk, the chat keeps its head ----
  async "return_chars: a root session's long report is cut to its head with a pointer, the full text is on disk"() {
    const work = path.join(root, "ret1"); fs.mkdirSync(work, { recursive: true });
    const h = await harness({}, { sessions: { ses_root: { id: "ses_root", location: { directory: work } } } });
    const text = lines(400);   // 20,000 characters
    for (const tool of ["subagent", "task_status", "task_reply", "SUBAGENT"]) {
      const e = await h.runAsync(tool, { content: text });
      assert.ok(e.result.content.length < 6400 && e.result.content.length > 5000, tool + " " + e.result.content.length);
      assert.ok(e.result.content.startsWith("00001| "));
      const m = e.result.content.match(/\n\n\[full report: (\.opencode\/returns\/ses_root-(\d+)\.md) \(20000 chars\); read it only if you need the detail\]$/);
      assert.ok(m, e.result.content.slice(-200));
      assert.equal(fs.readFileSync(path.join(work, m[1]), "utf8"), text);
      assert.equal(e.result.content.split("\n").filter((l) => l.startsWith("[full report")).length, 1);
    }
    assert.equal(fs.readFileSync(path.join(work, ".opencode", "returns", ".gitignore"), "utf8"), "*\n");
    assert.ok(h.rows().some((r) => r.event === "returned" && r.original === 20000));
  },
  async "return_chars: the files are numbered and never overwritten"() {
    const work = path.join(root, "ret2"); fs.mkdirSync(path.join(work, ".opencode", "returns"), { recursive: true });
    fs.writeFileSync(path.join(work, ".opencode", "returns", "ses_root-1.md"), "old");
    const h = await harness({}, { sessions: { ses_root: { location: { directory: work } } } });
    const a = await h.runAsync("subagent", { content: "a".repeat(9000) }); const b = await h.runAsync("subagent", { content: "b".repeat(9000) });
    assert.match(a.result.content, /ses_root-2\.md/); assert.match(b.result.content, /ses_root-3\.md/);
    assert.equal(fs.readFileSync(path.join(work, ".opencode", "returns", "ses_root-1.md"), "utf8"), "old");
    assert.equal(fs.readFileSync(path.join(work, ".opencode", "returns", "ses_root-3.md"), "utf8"), "b".repeat(9000));
  },
  async "return_chars: a child session is never cut; nor is a result at or under the limit, an error, or a file part"() {
    const work = path.join(root, "ret3"); fs.mkdirSync(work, { recursive: true });
    const h = await harness({}, { sessions: { ses_root: { location: { directory: work } }, ses_child: { parentID: "ses_root", location: { directory: work } } } });
    const big = { content: "a".repeat(30000) };
    assert.strictEqual((await h.runAsync("subagent", big, { sessionID: "ses_child" })).result, big);
    const exact = { content: "a".repeat(6000) }; assert.strictEqual((await h.runAsync("subagent", exact)).result, exact);
    const failed = { content: "a".repeat(30000) }; assert.strictEqual((await h.runAsync("subagent", failed, { status: "error" })).result, failed);
    const unknown = { content: "a".repeat(30000) }; assert.strictEqual((await h.runAsync("subagent", unknown, { sessionID: "ses_unknown" })).result, unknown, "a failed lookup leaves the result whole");
    const parts = await h.runAsync("subagent", { content: [{ type: "text", text: "a".repeat(9000) }, { type: "file", url: "x" }, { type: "text", text: "tail text" }] });
    assert.equal(parts.result.content.length, 2); assert.equal(parts.result.content[1].type, "file"); assert.match(parts.result.content[0].text, /full report/);
    const other = { content: "a".repeat(15000) }; assert.strictEqual((await h.runAsync("task_message", other)).result, other, "not a report tool");
    assert.ok(!fs.existsSync(path.join(work, ".opencode", "returns", "ses_child-1.md")));
  },
  async "return_chars: the <summary> and <loop> blocks are kept whole"() {
    const work = path.join(root, "ret4"); fs.mkdirSync(work, { recursive: true });
    const h = await harness({}, { sessions: { ses_root: { location: { directory: work } } } });
    const summary = "<summary>\n" + "s".repeat(7000) + "\n</summary>", loop = "<loop>\n- Status: PASS\n" + "l".repeat(500) + "\n</loop>";
    const text = "preamble ".repeat(500) + "\n" + summary + "\n<changes>\n" + "c".repeat(9000) + "\n</changes>\n" + loop + "\n";
    const e = await h.runAsync("subagent", { content: text });
    assert.ok(e.result.content.includes(summary) && e.result.content.includes(loop)); assert.ok(e.result.content.indexOf(summary) < e.result.content.indexOf(loop));
    assert.ok(!e.result.content.includes("cccc") && !e.result.content.includes("preamble"));
    assert.match(e.result.content, /\[full report: \.opencode\/returns\/ses_root-1\.md \(\d+ chars\); read it only if you need the detail\]$/);
    const file = fs.readFileSync(path.join(work, ".opencode", "returns", "ses_root-1.md"), "utf8"); assert.equal(file, text);
  },
  async "return_chars: a write failure leaves the result whole and throws nothing"() {
    const work = path.join(root, "ret5"); fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, ".opencode"), "a file where the folder should be");
    const h = await harness({}, { sessions: { ses_root: { location: { directory: work } } } });
    const big = { content: "a".repeat(30000) };
    const e = await h.runAsync("subagent", big); assert.strictEqual(e.result, big);
    assert.ok(h.rows().some((r) => r.event === "error"));
    const h2 = await harness({}, { sessions: { ses_root: { location: { directory: "relative/dir" } } } });   // no absolute folder: nothing is written
    const e2 = await h2.runAsync("subagent", big); assert.strictEqual(e2.result, big);
  },
  async "return_chars: 0 is off, the setting sets the limit, a bad value falls back"() {
    const work = path.join(root, "ret6"); fs.mkdirSync(work, { recursive: true });
    const sessions = { ses_root: { location: { directory: work } } };
    const big = () => ({ content: "a\n".repeat(15000) });
    const off = await harness({ return_chars: 0 }, { sessions }); const r = big(); assert.strictEqual((await off.runAsync("subagent", r)).result, r);
    const two = await harness({ return_chars: 2000 }, { sessions }); const t = await two.runAsync("subagent", big()); assert.ok(t.result.content.length > 1800 && t.result.content.length < 2400, String(t.result.content.length));
    const bad = await harness({ return_chars: 500 }, { sessions }); const b = await bad.runAsync("subagent", big()); assert.ok(b.result.content.length > 5800 && b.result.content.length < 6400, "500 is out of range: default 6000");
    assert.ok(bad.rows().some((x) => x.event === "settings_invalid"));
    const nan = await harness({ return_chars: "7000" }, { sessions }); assert.ok((await nan.runAsync("subagent", big())).result.content.length < 6400);
    assert.ok(!fs.existsSync(path.join(root, "never")));
  },
  async "return_chars: the shared settings file's output_caps section sets it; the own file wins"() {
    const work = path.join(root, "ret7"); fs.mkdirSync(work, { recursive: true });
    const sessions = { ses_root: { location: { directory: work } } };
    const big = () => ({ content: "a\n".repeat(15000) });
    const s = await harness({}, { sessions, shared: { output_caps: { return_chars: 3000 } } });
    const e = await s.runAsync("subagent", big()); assert.ok(e.result.content.length > 2800 && e.result.content.length < 3400, String(e.result.content.length));
    assert.ok(!s.rows().some((x) => x.event === "settings_invalid"), "the validator accepts the key");
    const o = await harness({ return_chars: 0 }, { sessions, shared: { output_caps: { return_chars: 3000 } } });
    const r = big(); assert.strictEqual((await o.runAsync("subagent", r)).result, r);
    const bad = await harness({}, { sessions, shared: { output_caps: { return_chars: 10 } } });
    assert.ok(bad.rows().some((x) => x.event === "settings_invalid" && /return_chars/.test(x.reason)));
  },
  async "return_chars: hostile input throws nothing and changes nothing"() {
    const work = path.join(root, "ret8"); fs.mkdirSync(work, { recursive: true });
    const h = await harness({}, { sessions: { ses_root: { location: { directory: work } }, "..": { location: { directory: work } } } });
    const frozen = Object.freeze({ content: "a".repeat(30000), metadata: 5 });
    for (const ev of [null, undefined, 5, "x", {}, { tool: "subagent" }, { tool: 7 }, { tool: "subagent", status: "completed" }, { tool: "subagent", status: "completed", result: null },
      { tool: "subagent", status: "completed", sessionID: "../../etc", result: { content: "a".repeat(30000) } },
      { tool: "subagent", status: "completed", sessionID: "..", result: { content: "a".repeat(30000) } },
      { tool: "subagent", status: "completed", sessionID: 5, result: { content: "a".repeat(30000) } },
      { tool: "subagent", status: "completed", sessionID: "ses_root", result: { content: [null, 5, { type: "text", text: 9 }] } },
      { tool: "subagent", status: "completed", sessionID: "ses_root", result: frozen },
      { tool: "toString", status: "completed", sessionID: "ses_root", result: { content: "a".repeat(30000) } }]) {
      let r; try { r = h.fn(ev); if (r && r.then) await r; } catch (e) { assert.fail("threw: " + e); }
    }
    assert.ok(!fs.existsSync(path.join(root, "etc")) && !fs.existsSync(path.join(work, ".opencode", "returns", "..-1.md")));
    const lookupFails = await harness({}, { sessions: {} }); const big = { content: "a".repeat(30000) };
    assert.strictEqual((await lookupFails.runAsync("subagent", big)).result, big);
    const noSession = await harness(); assert.strictEqual((await noSession.runAsync("subagent", big)).result, big, "no session api: whole");
  },
  async "return_chars: a hung session lookup times out, leaves the result whole, logs it and is not cached"() {
    const work = path.join(root, "ret9"); fs.mkdirSync(work, { recursive: true });
    let calls = 0;
    const h = await harness({}, { sessionGet: ({ sessionID }) => (++calls === 1 ? new Promise(() => {}) : Promise.resolve({ id: sessionID, location: { directory: work } })) });
    const big = { content: "a".repeat(30000) };
    const t0 = Date.now(); const e = await h.runAsync("subagent", big); const took = Date.now() - t0;
    assert.strictEqual(e.result, big); assert.ok(took >= 1500 && took < 4500, "about 2 s: " + took);
    assert.ok(h.rows().some((r) => r.event === "error" && r.reason === "lookup_timeout"));
    const e2 = await h.runAsync("subagent", { content: "a".repeat(30000) });   // the timeout was not cached as root or child
    assert.match(e2.result.content, /full report/);
    assert.equal(calls, 2);
  },
  async "return_chars: a .opencode or returns folder that is a link is refused, nothing lands outside the session folder"() {
    const outside = path.join(root, "ret10-out"); fs.mkdirSync(outside, { recursive: true });
    const sessions = (work) => ({ ses_root: { location: { directory: work } } });
    const big = () => ({ content: "a".repeat(30000) });
    const w1 = path.join(root, "ret10a"); fs.mkdirSync(w1, { recursive: true }); fs.symlinkSync(outside, path.join(w1, ".opencode"));
    const h1 = await harness({}, { sessions: sessions(w1) }); const r1 = big(); assert.strictEqual((await h1.runAsync("subagent", r1)).result, r1);
    const w2 = path.join(root, "ret10b"); fs.mkdirSync(path.join(w2, ".opencode"), { recursive: true }); fs.symlinkSync(outside, path.join(w2, ".opencode", "returns"));
    const h2 = await harness({}, { sessions: sessions(w2) }); const r2 = big(); assert.strictEqual((await h2.runAsync("subagent", r2)).result, r2);
    assert.deepEqual(fs.readdirSync(outside), [], "nothing written through the link");
    assert.ok(h2.rows().some((r) => r.event === "error"));
  },
  async "return_chars: a CRLF report is cut cleanly, with no stray carriage return before the pointer"() {
    const work = path.join(root, "ret11"); fs.mkdirSync(work, { recursive: true });
    const h = await harness({}, { sessions: { ses_root: { location: { directory: work } } } });
    for (const text of ["line of text here\r\n".repeat(1000), "x".repeat(5999) + "\r\n" + "y".repeat(9000)]) {
      const e = await h.runAsync("subagent", { content: text });
      const head = e.result.content.split("\n\n[full report")[0];
      assert.ok(!head.endsWith("\r"), JSON.stringify(head.slice(-10))); assert.match(e.result.content, /\[full report/);
    }
  },
  // ---- archive_chars: a capped root `shell` result is saved whole; the gap line points at the file instead of advising a rerun ----
  async "archive_chars: a 30,000-character build log is capped as usual, saved whole (0600, ignored) and the exact middle is recovered from the pointer"() {
    const work = path.join(root, "arc1"); fs.mkdirSync(work, { recursive: true });
    const text = buildLog(600);   // 30,000 characters
    assert.equal(text.length, 30000);
    const plain = (await harness()).run("shell", { content: text, metadata: { exit: 0, truncated: false } }).result;   // today's capped output (made first: each harness moves the log folder)
    const h = await harness({ archive_chars: 50000 }, { sessions: { ses_root: { id: "ses_root", location: { directory: work } } } });
    const e = await h.runAsync("shell", { content: text, metadata: { exit: 0, truncated: false } }, { input: { command: "make all" } });
    const c = e.result.content, m = c.match(ARCHIVED);
    assert.ok(m, c.slice(c.indexOf("["), c.indexOf("[") + 300));
    const rel = m[3];
    assert.match(rel, /^\.opencode\/returns\/ses_root-shell-[0-9a-z]+-[0-9a-f]{12}\.txt$/);
    assert.doesNotMatch(c, /Run the command again/);
    assert.equal(e.result.metadata.capped.file, rel); assert.equal(e.result.metadata.capped.original, 30000); assert.equal(e.result.metadata.capped.kept, c.length); assert.equal(e.result.metadata.exit, 0);
    const file = path.join(work, rel);
    assert.equal(fs.readFileSync(file, "utf8"), text, "the file holds the whole output");
    assertOwnerOnly(file);
    assert.equal(fs.readFileSync(path.join(work, ".opencode", "returns", ".gitignore"), "utf8"), "*\n");
    // the cut points are today's: head and tail match the ordinary capped output, and the left-out middle is exactly the file's slice
    const head = c.slice(0, m.index), tail = c.slice(c.indexOf("\n", m.index) + 1);
    const ph = plain.content.match(GAP); assert.equal(plain.content.slice(0, ph.index), head); assert.equal(plain.content.slice(plain.content.indexOf("\n", ph.index) + 1), tail);
    const middle = fs.readFileSync(file, "utf8").slice(head.length, head.length + Number(m[1]));
    assert.equal(head + middle + tail, text, "head + recovered middle + tail is the original");
    assert.equal(countNl(middle), Number(m[2]));
    assert.ok(c.length < 20400, String(c.length));
    // the log: one capped row and one archived row, sizes only (no text, no file name)
    const rows = h.rows(); assert.deepEqual(rows.map((r) => r.event), ["capped", "archived"]);
    assert.deepEqual(Object.keys(rows[1]).sort(), ["event", "kept", "original", "session", "t", "tool"]); assert.equal(rows[1].original, 30000); assert.equal(rows[1].kept, c.length);
    const raw = fs.readFileSync(path.join(h.home, "output-caps.log"), "utf8"); assert.ok(!raw.includes("returns") && !raw.includes("step 0") && !raw.includes("make all"));
    // a second archive gets its own file; nothing is overwritten
    const e2 = await h.runAsync("shell", { content: text, metadata: {} });
    assert.notEqual(e2.result.metadata.capped.file, rel); assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal(fs.readdirSync(path.join(work, ".opencode", "returns")).length, 3);
  },
  async "archive_chars: a list with one text part beside a file part, and an output-only result, are archived; the file part stays in place"() {
    const work = path.join(root, "arc2"); fs.mkdirSync(work, { recursive: true });
    const h = await harness({ archive_chars: 200000 }, { sessions: { ses_root: { location: { directory: work } } } });
    const text = buildLog(800), file = { type: "file", uri: "data:image/png;base64,AAAA", mime: "image/png" };
    const e = await h.runAsync("SHELL", { content: [file, { type: "text", text, id: "t" }], metadata: {} });
    assert.strictEqual(e.result.content[0], file); assert.equal(e.result.content[1].id, "t"); assert.match(e.result.content[1].text, ARCHIVED);
    assert.equal(fs.readFileSync(path.join(work, e.result.metadata.capped.file), "utf8"), text);
    const o = await h.runAsync("shell", { output: text, content: "", metadata: {} });
    assert.strictEqual(o.result.content, ""); assert.match(o.result.output, ARCHIVED);
    assert.equal(fs.readFileSync(path.join(work, o.result.metadata.capped.file), "utf8"), text);
  },
  async "archive_chars: off by default, and every case it must skip gives exactly today's capped output and writes no file"() {
    const work = path.join(root, "arc3"); fs.mkdirSync(work, { recursive: true });
    const sessions = { ses_root: { location: { directory: work } }, ses_child: { parentID: "ses_root", location: { directory: work } }, ses_rel: { location: { directory: "relative" } } };
    const plainH = await harness();
    const today = (tool, result) => plainH.run(tool, structuredClone(result)).result;
    const off = await harness({}, { sessions });
    const text = buildLog(600), md = { exit: 0, truncated: false };
    const r0 = { content: text, metadata: md };
    const ev = { tool: "shell", sessionID: "ses_root", status: "completed", result: structuredClone(r0) };
    assert.equal(off.fn(ev), undefined, "default: answers at once, as before"); assert.deepEqual(ev.result, today("shell", r0));
    const h = await harness({ archive_chars: 50000 }, { sessions });
    const skip = [
      ["host truncated", "shell", { content: text, metadata: { truncated: true, outputPath: "/tmp/x" } }],
      ["host saved the output", "shell", { content: text, metadata: { outputPath: "/tmp/x" } }],
      ["truncated is not a boolean", "shell", { content: text, metadata: { truncated: "yes" } }],
      ["no metadata", "shell", { content: text }],
      ["metadata not an object", "shell", { content: text, metadata: "odd" }],
      ["child session", "shell", { content: text, metadata: md }, { sessionID: "ses_child" }],
      ["unknown session", "shell", { content: text, metadata: md }, { sessionID: "ses_unknown" }],
      ["session id not valid", "shell", { content: text, metadata: md }, { sessionID: "../../x" }],
      ["no absolute folder", "shell", { content: text, metadata: md }, { sessionID: "ses_rel" }],
      ["larger than archive_chars", "shell", { content: buildLog(1200), metadata: md }],
      ["under the cap", "shell", { content: buildLog(300), metadata: md }],
      ["another tool", "grep", { content: text, metadata: md }],
      ["read", "read", { content: buildLog(1000), metadata: md }],
      ["two text parts", "shell", { content: [{ type: "text", text: buildLog(250) }, { type: "text", text: buildLog(250) }], metadata: md }],   // 25,000: under archive_chars, over the cap
      ["a lone surrogate", "shell", { content: text + "\uD800", metadata: md }],
    ];
    for (const [label, tool, result, extra] of skip) {
      const e = await h.runAsync(tool, structuredClone(result), extra);
      assert.deepEqual(e.result, today(tool, result), label);
      assert.ok(!(e.result.metadata && e.result.metadata.capped && e.result.metadata.capped.file), label);
    }
    assert.ok(h.rows().some((r) => r.event === "capped") && !h.rows().some((r) => r.event === "archived"), "checked before another harness moves the log folder");
    for (const status of ["error", "running"]) { const r = { content: text, metadata: md }; assert.strictEqual((await h.runAsync("shell", r, { status })).result, r); }
    const ex = await harness({ archive_chars: 50000, exempt_tools: ["shell"] }, { sessions }); const rx = { content: text, metadata: md }; assert.strictEqual((await ex.runAsync("shell", rx)).result, rx, "exempt");
    process.env.AGENTGRAPH_OUTPUT_CAPS = "off";
    try { const r = { content: text, metadata: md }; assert.strictEqual((await h.runAsync("shell", r)).result, r); } finally { delete process.env.AGENTGRAPH_OUTPUT_CAPS; }
    assert.ok(!fs.existsSync(path.join(work, ".opencode")), "no file and no folder written");
  },
  async "archive_chars: links, an ignore file that does not ignore everything, and a write failure keep today's capped output, write nothing outside, and log an error"() {
    const text = buildLog(600), md = { truncated: false };
    const today = (await harness()).run("shell", { content: text, metadata: md }).result;
    const outside = path.join(root, "arc4-out"); fs.mkdirSync(outside, { recursive: true });
    const setups = {
      "a .opencode link": (w) => fs.symlinkSync(outside, path.join(w, ".opencode")),
      "a returns link": (w) => { fs.mkdirSync(path.join(w, ".opencode")); fs.symlinkSync(outside, path.join(w, ".opencode", "returns")); },
      "a .gitignore link": (w) => { fs.mkdirSync(path.join(w, ".opencode", "returns"), { recursive: true }); fs.writeFileSync(path.join(outside, "ig"), "*\n"); fs.symlinkSync(path.join(outside, "ig"), path.join(w, ".opencode", "returns", ".gitignore")); },
      "a .gitignore without *": (w) => { fs.mkdirSync(path.join(w, ".opencode", "returns"), { recursive: true }); fs.writeFileSync(path.join(w, ".opencode", "returns", ".gitignore"), "*.md\n"); },
      "a .gitignore with a ! line": (w) => { fs.mkdirSync(path.join(w, ".opencode", "returns"), { recursive: true }); fs.writeFileSync(path.join(w, ".opencode", "returns", ".gitignore"), "*\n!*.txt\n"); },
      // git keeps leading whitespace as part of the pattern, so these do not ignore the file; trailing space and other lines are refused too (only exact `*` lines count)
      ...Object.fromEntries([" *\n", "\t*\n", "* \n", "*\t\n", "\uFEFF*\n", "*.txt\n", "# all\n*\n", "*\nfoo\n", "", "\n"].map((body) => [`a .gitignore of ${JSON.stringify(body)}`,
        (w) => { fs.mkdirSync(path.join(w, ".opencode", "returns"), { recursive: true }); fs.writeFileSync(path.join(w, ".opencode", "returns", ".gitignore"), body); }])),
      ".opencode is a file": (w) => fs.writeFileSync(path.join(w, ".opencode"), "x"),
    };
    let i = 0;
    for (const [label, setup] of Object.entries(setups)) {
      const w = path.join(root, `arc4-${i++}`); fs.mkdirSync(w, { recursive: true }); setup(w);
      const h = await harness({ archive_chars: 50000 }, { sessions: { ses_root: { location: { directory: w } } } });
      const e = await h.runAsync("shell", { content: text, metadata: md });
      assert.deepEqual(e.result, today, label);
      assert.ok(h.rows().some((r) => r.event === "error") && !h.rows().some((r) => r.event === "archived"), label);
      const ret = path.join(w, ".opencode", "returns");
      if (fs.existsSync(ret) && fs.statSync(ret).isDirectory()) assert.deepEqual(fs.readdirSync(ret).filter((f) => f.endsWith(".txt")), [], label + ": no archive file");
    }
    assert.deepEqual(fs.readdirSync(outside), ["ig"], "nothing written through a link");
  },
  async "archive_chars: a hung lookup keeps today's capped output; a result replaced while the lookup runs is not touched and nothing is written"() {
    const work = path.join(root, "arc5"); fs.mkdirSync(work, { recursive: true });
    const text = buildLog(600), md = { truncated: false };
    const today = (await harness()).run("shell", { content: text, metadata: md }).result;
    const hung = await harness({ archive_chars: 50000 }, { sessionGet: () => new Promise(() => {}) });
    const e = await hung.runAsync("shell", { content: text, metadata: md });
    assert.deepEqual(e.result, today); assert.ok(hung.rows().some((r) => r.event === "error" && r.reason === "lookup_timeout"));
    let release;
    const slow = await harness({ archive_chars: 50000 }, { sessionGet: () => new Promise((res) => { release = () => res({ location: { directory: work } }); }) });
    const event = { tool: "shell", sessionID: "ses_root", status: "completed", result: { content: text, metadata: md } };
    const pending = slow.fn(event); assert.ok(pending && typeof pending.then === "function");
    const replaced = { content: "another hook's result" }; event.result = replaced; release(); await pending;
    assert.strictEqual(event.result, replaced, "no stale write"); assert.ok(!fs.existsSync(path.join(work, ".opencode")));
  },
  async "archive_chars: a text just over the cap, where the longer pointer line would not make it shorter, keeps today's gap line and leaves no file"() {
    const work = path.join(root, "arc7"); fs.mkdirSync(work, { recursive: true });
    const text = buildLog(405);   // 20,250 characters: about 250 left out, more than the ordinary line, less than the pointer line
    const today = (await harness()).run("shell", { content: text, metadata: {} }).result;
    assert.match(today.content, GAP, "the ordinary cap applies");
    const h = await harness({ archive_chars: 50000 }, { sessions: { ses_root: { location: { directory: work } } } });
    const e = await h.runAsync("shell", { content: text, metadata: {} });
    assert.deepEqual(e.result, today);
    assert.deepEqual(fs.readdirSync(path.join(work, ".opencode", "returns")).filter((f) => f.endsWith(".txt")), [], "no orphan file");
    assert.ok(!h.rows().some((r) => r.event === "archived" || r.event === "error"));
  },
  async "archive_chars: a short write (also counted in characters of UTF-8 text, or zero bytes) keeps today's capped output, removes the partial file and logs an error"() {
    const real = fs.writeSync;
    const md = { truncated: false };
    const ascii = buildLog(600), wide = buildLog(600).replace(/cc -O2/g, "é😀 -O2");   // the second has more UTF-8 bytes than characters
    // Node's writeFileSync and appendFileSync (the log, the .gitignore) loop over the exported fs.writeSync, so only the large archive write is stubbed
    const bytes = (data, rest) => (typeof data === "string" ? Buffer.from(data, "utf8") : data.subarray(rest[0] || 0, (rest[0] || 0) + (rest[1] ?? data.length)));
    const only = (short) => (fd, data, ...rest) => { const b = bytes(data, rest); return b.length >= 30000 ? short(fd, b) : real(fd, data, ...rest); };
    const stubs = {
      "1000 bytes": only((fd, b) => real(fd, b, 0, 1000)),
      "characters, not bytes": only((fd, b) => real(fd, b, 0, Math.min(b.length, wide.length))),
      "zero bytes": only(() => 0),
    };
    let i = 0;
    for (const [label, stub] of Object.entries(stubs)) {
      for (const text of label === "characters, not bytes" ? [wide] : [ascii, wide]) {
        const today = (await harness()).run("shell", { content: text, metadata: md }).result;
        const w = path.join(root, `arc8-${i++}`); fs.mkdirSync(w, { recursive: true });
        const h = await harness({ archive_chars: 100000 }, { sessions: { ses_root: { location: { directory: w } } } });
        await useSystem(h, { platform: "linux" }, w);   // the POSIX branch (O_EXCL, mode 0600, fs.writeSync) on every host, native Windows included; the Windows branch has its own short-file case
        fs.writeSync = stub;
        let e; try { e = await h.runAsync("shell", { content: text, metadata: md }); } finally { fs.writeSync = real; }
        assert.deepEqual(e.result, today, label);
        assert.deepEqual(fs.readdirSync(path.join(w, ".opencode", "returns")).filter((f) => f.endsWith(".txt")), [], label + ": partial file removed");
        assert.ok(h.rows().some((r) => r.event === "error") && !h.rows().some((r) => r.event === "archived"), label);
      }
    }
    const w = path.join(root, "arc8-ok"); fs.mkdirSync(w, { recursive: true });   // without a stub the UTF-8 text comes back exactly
    const h = await harness({ archive_chars: 100000 }, { sessions: { ses_root: { location: { directory: w } } } });
    const e = await h.runAsync("shell", { content: wide, metadata: md });
    assert.equal(fs.readFileSync(path.join(w, e.result.metadata.capped.file), "utf8"), wide);
  },
  async "archive_chars: the session id captured before the lookup is used; a changed session id or a tightened limit during the lookup aborts"() {
    const text = buildLog(600), md = { truncated: false };
    const today = (await harness()).run("shell", { content: text, metadata: md }).result;
    const slowHarness = async (work, settings = { archive_chars: 50000 }) => {
      const asked = []; let release;
      const h = await harness(settings, { sessionGet: ({ sessionID }) => { asked.push(sessionID); return new Promise((res) => { release = () => res({ location: { directory: work } }); }); } });
      return { h, asked, release: () => release() };
    };
    const w1 = path.join(root, "arc9a"); fs.mkdirSync(w1, { recursive: true });
    const a = await slowHarness(w1);
    const ev1 = { tool: "shell", sessionID: "ses_root", status: "completed", result: { content: text, metadata: md } };
    const p1 = a.h.fn(ev1); ev1.sessionID = "ses_other"; a.release(); await p1;
    assert.deepEqual(a.asked, ["ses_root"], "the lookup used the captured id");
    assert.deepEqual(ev1.result, today, "a changed session id aborts"); assert.ok(!fs.existsSync(path.join(w1, ".opencode")));
    const w2 = path.join(root, "arc9b"); fs.mkdirSync(w2, { recursive: true });
    for (const tighter of [20000, 0]) {
      const b = await slowHarness(w2);
      const ev2 = { tool: "shell", sessionID: "ses_root", status: "completed", result: { content: text, metadata: md } };
      const p2 = b.h.fn(ev2);
      const file = path.join(b.h.dir, "plugin", "output-caps.json"); fs.writeFileSync(file, JSON.stringify({ archive_chars: tighter })); const t = Date.now() / 1000 + 5; fs.utimesSync(file, t, t);
      b.release(); await p2;
      assert.deepEqual(ev2.result, today, `a limit tightened to ${tighter} aborts`); assert.ok(!fs.existsSync(path.join(w2, ".opencode")));
    }
    const w3 = path.join(root, "arc9c"); fs.mkdirSync(w3, { recursive: true });   // a looser limit during the lookup still archives
    const c = await slowHarness(w3);
    const ev3 = { tool: "shell", sessionID: "ses_root", status: "completed", result: { content: text, metadata: md } };
    const p3 = c.h.fn(ev3);
    const file = path.join(c.h.dir, "plugin", "output-caps.json"); fs.writeFileSync(file, JSON.stringify({ archive_chars: 30000 })); const t = Date.now() / 1000 + 5; fs.utimesSync(file, t, t);
    c.release(); await p3;
    assert.match(ev3.result.content, ARCHIVED, "30000 still covers the 30000-character text");
  },
  async "archive_chars: settings: 0 and whole numbers 1000..200000 are accepted from either file; other values fall back to off with one warning"() {
    const work = path.join(root, "arc6"); fs.mkdirSync(work, { recursive: true });
    const sessions = { ses_root: { location: { directory: work } } };
    const text = buildLog(600);
    for (const v of [500, 200001, 1500.5, "50000", -1, true, null]) {
      const h = await harness({ archive_chars: v }, { sessions });
      const e = await h.runAsync("shell", { content: text, metadata: {} });
      assert.doesNotMatch(e.result.content, ARCHIVED, String(v)); assert.match(e.result.content, GAP, String(v));
      const bad = h.rows().filter((r) => r.event === "settings_invalid"); assert.equal(bad.length, 1, String(v)); assert.match(bad[0].reason, /archive_chars: must be 0 or a whole number/);
    }
    for (const v of [0, 1000, 200000]) { const h = await harness({ archive_chars: v }, { sessions }); assert.ok(!h.rows().some((r) => r.event === "settings_invalid"), String(v)); }
    const s = await harness({}, { sessions, noSettings: true, shared: { output_caps: { archive_chars: 40000 } } });
    assert.match((await s.runAsync("shell", { content: text, metadata: {} })).result.content, ARCHIVED); assert.ok(!s.rows().some((r) => r.event === "settings_invalid"));
    const own = await harness({ archive_chars: 0 }, { sessions, shared: { output_caps: { archive_chars: 40000 } } });
    assert.doesNotMatch((await own.runAsync("shell", { content: text, metadata: {} })).result.content, ARCHIVED, "the own file wins");
    const sb = await harness({}, { sessions, noSettings: true, shared: { output_caps: { archive_chars: 999 } } });
    assert.ok(sb.rows().some((r) => r.event === "settings_invalid" && /output_caps\.archive_chars/.test(r.reason)));
  },
  async "archive_chars: on Windows the file is created owner-only by one fixed script and checked; any failure saves nothing and removes only a file the script made (platform stubbed, no real ACL)"() {
    const text = buildLog(600), md = { truncated: false }, ROOT = "C:\\Windows";
    const today = (await harness()).run("shell", { content: text, metadata: md }).result;
    // `exec` plays the script: it gets the program, the arguments and the options; a good one creates the file exclusively from stdin
    const stubbed = async (label, exec, env = { SystemRoot: ROOT }) => {
      const w = path.join(root, "arc-acl-" + label.replace(/\W+/g, "")); fs.mkdirSync(w, { recursive: true });
      const h = await harness({ archive_chars: 50000 }, { sessions: { ses_root: { location: { directory: w } } } });
      const calls = [];
      await useSystem(h, { platform: "win32", env, execFileSync: (exe, args, o) => { calls.push([exe, args, o]); return exec(exe, args, o, calls.length); } }, w);
      const e = await h.runAsync("shell", { content: text, metadata: md });
      return { e, h, calls, w, txt: () => fs.readdirSync(path.join(w, ".opencode", "returns")).filter((n) => n.endsWith(".txt")) };
    };
    const put = (o, data) => fs.writeFileSync(o.env.AGENTGRAPH_ARCHIVE_FILE, data, { flag: "wx" });
    const good = (exe, args, o) => { put(o, o.input); return "AGENTGRAPH-OK"; };
    const ok = await stubbed("ok", good);
    assert.match(ok.e.result.content, ARCHIVED);
    assert.equal(ok.calls.length, 1, "one program start");
    const [exe, args, o] = ok.calls[0];
    assert.equal(exe, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]); assert.equal(args.length, 4);
    assert.match(args[3], /FileMode\]::CreateNew/); assert.match(args[3], /FileShare\]::None/); assert.match(args[3], /SetAccessRuleProtection\(\$true,\$false\)/); assert.match(args[3], /\$r\.Count -ne 1/); assert.match(args[3], /IsInherited/);
    assert.match(args[3], /if\(\$created -and -not \$ok\)\{Remove-Item/, "the script removes a file only after its own CreateNew succeeded");
    assert.match(args[3], /Test-Path -LiteralPath \$p\)\{exit 3\}/, "an existing name exits with its own status");
    assert.ok(!args.join(" ").includes("step 0") && !args.join(" ").includes(o.env.AGENTGRAPH_ARCHIVE_FILE), "neither the output nor the path is on the command line or in the script");
    assert.equal(o.input.toString("utf8"), text); assert.equal(o.env.AGENTGRAPH_ARCHIVE_BYTES, String(Buffer.byteLength(text))); assert.equal(o.windowsHide, true); assert.ok(o.timeout > 0 && o.timeout <= 5000 && o.maxBuffer <= 4096);
    assert.equal(o.stdio[2], "ignore", "no error text is kept");
    const file = path.join(ok.w, ok.e.result.metadata.capped.file); assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.ok(path.basename(o.env.AGENTGRAPH_ARCHIVE_FILE).startsWith("ses_root-shell-"));
    // failures: today's capped result, an error row, no pointer. What each leaves behind: a file the stub planted at the path (a stand-in for one the plugin does not own) must survive them all,
    // except where the script itself had said OK (then the file is the plugin's and a wrong size removes it)
    const FOREIGN = "FOREIGN\n";
    const survives = {
      "the program did not start": () => { throw Object.assign(new Error("spawn"), { code: "ENOENT" }); },
      "the program timed out": () => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null }); },
      "the program failed with another status": () => { throw Object.assign(new Error("failed"), { status: 1 }); },
      "the program is silent": () => "",
      "the program says something else": () => "Success",
    };
    for (const [label, fail] of Object.entries(survives)) {
      const r = await stubbed(label, (exe, a, op) => { if (!fs.existsSync(op.env.AGENTGRAPH_ARCHIVE_FILE)) put(op, FOREIGN); return fail(); });
      assert.deepEqual(r.e.result, today, label);
      assert.ok(r.h.rows().some((x) => x.event === "error") && !r.h.rows().some((x) => x.event === "archived"), label);
      assert.equal(r.calls.length, 1, label + ": no retry");
      assert.deepEqual(r.txt().map((n) => fs.readFileSync(path.join(r.w, ".opencode", "returns", n), "utf8")), [FOREIGN], label + ": the file that was there survives");
    }
    const nofile = await stubbed("OK but no file", () => "AGENTGRAPH-OK");
    assert.deepEqual(nofile.e.result, today); assert.deepEqual(nofile.txt(), []); assert.ok(nofile.h.rows().some((x) => x.event === "error"));
    const short = await stubbed("the file is shorter than the text after OK", (exe, a, op) => { put(op, op.input.subarray(0, 10)); return "AGENTGRAPH-OK"; });
    assert.deepEqual(short.e.result, today); assert.deepEqual(short.txt(), [], "OK but a wrong size: the plugin's own file is removed");
    assert.ok(short.h.rows().some((x) => x.event === "error") && !short.h.rows().some((x) => x.event === "archived"));
    // a name that exists: the script exits 3 and touches nothing; the next name is tried (at most three in all), and every foreign file survives
    const taken = [];
    const retry = await stubbed("collision retry", (exe, a, op, n) => { if (n < 3) { put(op, FOREIGN); taken.push(path.basename(op.env.AGENTGRAPH_ARCHIVE_FILE)); throw Object.assign(new Error("exists"), { status: 3 }); } return good(exe, a, op); });
    assert.match(retry.e.result.content, ARCHIVED); assert.equal(retry.calls.length, 3); assert.equal(new Set(retry.calls.map((c) => c[2].env.AGENTGRAPH_ARCHIVE_FILE)).size, 3, "a new random name each time");
    assert.equal(retry.txt().length, 3); for (const n of taken) assert.equal(fs.readFileSync(path.join(retry.w, ".opencode", "returns", n), "utf8"), FOREIGN);
    const always = await stubbed("collision always", (exe, a, op) => { put(op, FOREIGN); throw Object.assign(new Error("exists"), { status: 3 }); });
    assert.deepEqual(always.e.result, today); assert.equal(always.calls.length, 3, "bounded"); assert.equal(always.txt().length, 3, "all three foreign files survive");
    assert.ok(always.h.rows().some((x) => x.event === "error") && !always.h.rows().some((x) => x.event === "archived"));
    for (const [label, env] of [["no SystemRoot", {}], ["a relative SystemRoot", { SystemRoot: "Windows" }]]) {
      const r = await stubbed(label, () => { throw new Error("must not start"); }, env);
      assert.deepEqual(r.e.result, today, label); assert.equal(r.calls.length, 0, label); assert.ok(r.h.rows().some((x) => x.event === "error"), label);
    }
    assert.deepEqual(Object.keys(require(path.join(ok.h.dir, "plugin", "index.js"))).sort(), ["id", "readSharedSettings", "setup", "sharedFilePath", "withSystem"], "no mutable state or process environment is exported");
    assert.ok(Object.isFrozen(ok.h.plugin));
  },
  async "the plugin id and the shape of the module"() {
    const h = await harness(); assert.equal(h.plugin.id, "agentgraph-output-caps"); assert.equal(typeof h.plugin.setup, "function");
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
