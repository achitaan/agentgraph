// No-network test of index.js with a fake OpenCode context and fake events: `node rollover-plugin/test.js`.
"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rollover-test-"));

// Nothing here may read or write the developer's real home: the plugin's default folders land in a scratch one.
{
  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "rollover-test-home-"));
  process.on("exit", () => fs.rmSync(scratchHome, { recursive: true, force: true }));
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) delete process.env[name];
  delete process.env.OPENCODE_SESSION_ID;     // a run from a chat's shell: a real `agentgraph record` below must not mark that chat
  Object.assign(process.env, { HOME: scratchHome, USERPROFILE: scratchHome, LOCALAPPDATA: path.join(scratchHome, "AppData", "Local"), APPDATA: path.join(scratchHome, "AppData", "Roaming") });
}
let n = 0;
// the shared settings file lives in OPENCODE_CONFIG_DIR: here a scratch folder with no file, unless a case puts one in its own
const SCRATCH_CONFIG = path.join(root, "no-config");
const SHARED_NAME = "agentgraph-plugins.json";
process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stepData = (context, finish = "tool-calls") => ({ finish, tokens: { input: 5, output: 10, cache: { read: context - 15, write: 10 } } });
// one global event delivered to several plugin instances at once (OpenCode gives every loaded instance every session's events), then all are waited for
const broadcast = async (hs, type, data, sid = hs[0].sid) => {
  for (const h of hs) h.emit(type, data, { sid, wait: 0 });
  for (let i = 0; i < 2; i += 1) { await new Promise((r) => setImmediate(r)); await Promise.all(hs.map((h) => h.dispose.idle())); }
};
const isObject = (v) => v !== null && typeof v === "object";
// collects the unhandled promise rejections of the test process while `run` and the turns after it go on, so a test can assert there were none
async function unhandledDuring(run) {
  const seen = []; const onRej = (reason) => seen.push(reason);
  process.on("unhandledRejection", onRej);
  try { await run(); for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); await sleep(20); } finally { process.off("unhandledRejection", onRej); }
  return seen;
}
const TC = { chat_agents: ["orchestrator"], ask_at: 300000, hard_at: 600000 };   // a listed chat with ask_at far above chat_task_min (default 100,000)
const TC150 = { chat_agents: ["orchestrator"], ask_at: 150000, hard_at: 600000 };   // the shipped ask_at: chat_task_min (100,000) to 150,000 is the task-close range
const registryOf = () => globalThis[Symbol.for("agentgraph.rollover.active")];

// The plugin runs the `agentgraph` command two ways. On Unix it runs bin/agentgraph itself (a /bin/sh script), and the
// fake here is a small sh script. On native Windows there is no such script: it runs `python -P -m agentgraph.cli ...`
// with PYTHONPATH = the folder above bin/, so there the fake is a Python module, agentgraph/cli.py, under a fake
// folder tree, started by a real Python (that is the code path a Windows user has). ROLLOVER_TEST_PYTHON_FAKES=1 does
// the same on a Unix machine (it makes the plugin believe it runs on Windows), to try that path without Windows.
const IS_WIN = process.platform === "win32";
const PY_FAKES = IS_WIN || process.env.ROLLOVER_TEST_PYTHON_FAKES === "1";
if (PY_FAKES && !IS_WIN) Object.defineProperty(process, "platform", { value: "win32", configurable: true });
const PY_PROBE = "import sys; sys.exit(1) if sys.version_info < (3, 11) else print(sys.executable)";
let realPython = null;
const findPython = () => {
  if (realPython) return realPython;
  for (const [file, lead] of [["py", ["-3"]], ["python3", []], ["python", []]]) {
    try {
      const out = String(cp.execFileSync(file, [...lead, "-c", PY_PROBE], { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }));
      const line = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).pop();
      if (line) return (realPython = line);
    } catch { /* try the next one */ }
  }
  throw new Error("no Python 3.11 or newer found (py -3, python3, python) for the Windows-style fake command");
};
// The fake command's behaviour is written as the sh snippets of the cases (`exit 3`, `sleep 1; echo SUMMARY`,
// `exec sleep 5`, `echo x >> file`); this module runs the few statements those use, so one description serves both.
const FAKE_CLI = (leads, build, argsFile) => `import shlex, sys, time

LEADS = ${JSON.stringify(leads)}
BUILD = ${JSON.stringify(build)}
ARGS_FILE = ${JSON.stringify(argsFile)}


def run(script):
    for statement in script.replace("\\n", ";").split(";"):
        words = shlex.split(statement)
        target = None
        if ">>" in words:
            at = words.index(">>")
            target = words[at + 1]
            words = words[:at]
        if words and words[0] == "exec":
            words = words[1:]
        if not words or words[0] == "true":
            continue
        if words[0] == "echo":
            text = " ".join(words[1:]) + "\\n"
            if target:
                with open(target, "a") as handle:
                    handle.write(text)
            else:
                sys.stdout.write(text)
                sys.stdout.flush()
        elif words[0] == "exit":
            sys.exit(int(words[1]))
        elif words[0] == "sleep":
            time.sleep(float(words[1]))
        else:
            raise SystemExit("fake command: unsupported statement: " + statement)


if sys.argv[1:3] == ["handoff", "leads"]:
    run(LEADS)
    sys.exit(0)
with open(ARGS_FILE, "a") as handle:
    handle.write(" ".join(sys.argv[1:]) + "\\n")
run(BUILD or "echo SUMMARY")
`;

// The thresholds most cases were written against (the code's defaults before the shipped rollover.json was made empty): a case's own file starts from them,
// so a case that moves one number says so; `plainOwn: true` leaves them out and the code's real defaults (150,000, 600,000, the longer skip_agents) apply.
const TEST_BASE = { ask_at: 115000, hard_at: 160000, skip_agents: ["orchestrator", "build", "plan", "side-chat", "council"] };
// the DEFAULTS object of index.js as data (the shipped rollover.json is empty on purpose: the defaults live in the code)
const codeDefaults = () => {
  const src = fs.readFileSync(path.join(__dirname, "index.js"), "utf8"), a = src.indexOf("const DEFAULTS = {") + "const DEFAULTS = ".length;
  return new Function("return (" + src.slice(a, src.indexOf("\n};", a) + 2) + ")")();
};
// A plugin copy with its own settings file, a fake `agentgraph` command and a fake OpenCode context.
// `from` reuses the folders of an earlier harness (a restart of OpenCode).
// `location`: ctx.location of this instance (null: none, as before OpenCode gave one; "main": the main session's folder; a path; or {directory, workspaceID}).
// `delays`: ms the fake synthetic / compact calls take before they return.
// `compactReject`: [v] makes the fake compact call reject with v (any value, also undefined).
// `shared`: the text (or object) of the shared settings file (agentgraph-plugins.json) for this copy, read at setup (undefined: none);
// `configEnv`: the value of OPENCODE_CONFIG_DIR during setup instead of the case's own empty folder;
// `plainOwn`: the own file holds only what `settings` says (and the fake command), not TEST_BASE: the code's own defaults are in force.
async function harness(settings, { build, leads = "true", from = null, rawSettings = null, getDelay = {}, getFail = false, pythonCli = null, location = null, delays = {}, compactReject = null, shared = undefined, configEnv = undefined, plainOwn = false } = {}) {
  const dir = from ? from.dir : path.join(root, `case${n++}`);
  const home = path.join(dir, "home");
  process.env.AGENTGRAPH_ROLLOVER_HOME = home;
  process.env.OPENCODE_CONFIG_DIR = configEnv !== undefined ? configEnv : path.join(dir, "config");
  if (shared !== undefined) { fs.mkdirSync(process.env.OPENCODE_CONFIG_DIR, { recursive: true }); fs.writeFileSync(path.join(process.env.OPENCODE_CONFIG_DIR, SHARED_NAME), typeof shared === "string" ? shared : JSON.stringify(shared)); }
  fs.mkdirSync(path.join(dir, "plugin"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "index.js"), path.join(dir, "plugin", "index.js"));
  const argsFile = path.join(dir, "build-args.txt");
  let fake = path.join(dir, "fake-agentgraph");
  if (PY_FAKES || pythonCli) {
    // bin/agentgraph only has to exist (the plugin takes the folder above bin/ as PYTHONPATH); the command is cli.py
    fake = path.join(dir, "bin", "agentgraph");
    fs.mkdirSync(path.dirname(fake), { recursive: true }); fs.mkdirSync(path.join(dir, "agentgraph"), { recursive: true });
    fs.writeFileSync(fake, "#!/bin/sh\n");
    fs.writeFileSync(path.join(dir, "agentgraph", "__init__.py"), "");
    fs.writeFileSync(path.join(dir, "agentgraph", "cli.py"), pythonCli || FAKE_CLI(leads, build || "", argsFile));
    if (!process.env.AGENTGRAPH_PYTHON) process.env.AGENTGRAPH_PYTHON = findPython();
  } else {
    fs.writeFileSync(fake, `#!/bin/sh\nif [ "$1 $2" = "handoff leads" ]; then\n${leads}\nexit 0\nfi\necho "$@" >> "${argsFile}"\n${build || "echo SUMMARY"}\n`, { mode: 0o755 });
  }
  const settingsFile = path.join(dir, "plugin", "rollover.json");
  fs.writeFileSync(settingsFile, rawSettings !== null ? rawSettings : JSON.stringify({ agentgraph_bin: fake, ...(plainOwn ? {} : TEST_BASE), ...settings }));
  const queue = []; let wake = null;
  const calls = { synthetic: [], compact: [], get: [] }; const hooks = {};
  const infos = new Map(); const failures = new Set();
  const sessions = [];
  const add = (sid, { parent = "ses_parent", agent = "impl-openai", folder = null, workspace = null } = {}) => {
    const work = folder || path.join(dir, "work-" + sid);
    infos.set(sid, { id: sid, agent, parentID: parent || undefined, location: { directory: work, ...(workspace ? { workspaceID: workspace } : {}) } });
    sessions.push(sid);
    return { sid, work };
  };
  const main = from ? add(from.main.sid, { folder: from.main.work }) : add("ses_test" + n);
  const loc = location === null ? null : location === "main" ? { directory: main.work } : typeof location === "string" ? { directory: location } : location;
  if (loc) fs.mkdirSync(loc.directory, { recursive: true });   // OpenCode's location is a folder that exists
  const fakeCtx = {
    ...(loc ? { location: loc } : {}),
    event: { subscribe: ({ signal }) => ({ [Symbol.asyncIterator]() { return { next: () => new Promise((resolve) => {
      const step = () => { if (queue.length) return resolve({ value: queue.shift(), done: false }); if (signal.aborted) return resolve({ done: true }); wake = step; };
      step(); }) }; } }) },
    session: {
      get: async ({ sessionID }) => { calls.get.push(sessionID); if (getDelay[sessionID]) await sleep(getDelay[sessionID]); if (getFail) throw new Error("lookup failed"); return infos.get(sessionID) || null; },
      synthetic: async (a) => { calls.synthetic.push(a); if (delays.synthetic) await sleep(delays.synthetic); if (failures.has("synthetic")) throw new Error("boom"); },
      compact: async (a) => {
        calls.compact.push(a); if (delays.compact) await sleep(delays.compact); if (failures.has("compact")) throw new Error("boom");
        if (compactReject) throw compactReject[0];
      },
      hook: async (name, fn) => { hooks[name] = fn; },
    },
  };
  const fresh = require(path.join(dir, "plugin", "index.js"));
  let dispose;
  try { dispose = await fresh.setup(fakeCtx); } finally { process.env.OPENCODE_CONFIG_DIR = SCRATCH_CONFIG; }
  await dispose.idle();   // `agentgraph handoff leads` is read once at start; events wait for it
  const h = { dir, home, main, sid: main.sid, work: main.work, calls, hooks, dispose, fail: (k) => failures.add(k), add, argsFile, settingsFile };
  // `wait` is a fixed time in ms (only where a test needs one session to be still busy); by default the plugin is waited for until it is idle
  h.emit = async (type, data, { sid = main.sid, wait = null } = {}) => {
    queue.push({ type, data: { sessionID: sid, ...data } }); if (wake) { const w = wake; wake = null; w(); }
    if (wait === null) { await new Promise((r) => setImmediate(r)); await dispose.idle(); } else if (wait) await sleep(wait);
  };
  h.step = (context, finish = "tool-calls", sid = main.sid) => h.emit("session.step.ended", stepData(context, finish), { sid });
  h.notesPath = (sid = main.sid) => path.join(infos.get(sid).location.directory, ".opencode", "handoff", `${sid}.md`);
  // size 5: "notes" (a lane's); bigger: text of that many characters that names the topics of the chat floor; `body` overrides the text
  const topical = (size) => "Objective: x. Requirements and limits: y. Decisions: z. Work state: done. Next steps: a. Files: b. ".repeat(Math.ceil(size / 100)).slice(0, size);
  h.notes = (sid = main.sid, ageSeconds = 0, size = 5, body = null, file = null) => {
    const t0 = Date.now(); while (Date.now() < t0 + 25) { /* the notes get a later millisecond than every event before them (the plugin compares whole milliseconds); a file's time trails the clock by a few milliseconds on Windows and on Linux too (a coarse kernel clock: 4 ms per tick), so a little more on every system */ }
    const f = file || h.notesPath(sid); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body !== null ? body : size <= 5 ? "notes".padEnd(size, " ") : topical(size));
    if (ageSeconds) { const t = (Date.now() - ageSeconds * 1000) / 1000; fs.utimesSync(f, t, t); }
    const t1 = Date.now(); while (Date.now() < t1 + 25) { /* and the next event gets a later millisecond than the notes */ }
  };
  h.logRows = () => { try { return fs.readFileSync(path.join(home, "rollover.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  h.state = (sid = main.sid) => { try { return JSON.parse(fs.readFileSync(path.join(home, "state", `${sid}.json`), "utf8")); } catch { return null; } };
  h.buildArgs = () => { try { return fs.readFileSync(argsFile, "utf8").trim().split("\n"); } catch { return []; } };
  h.hook = async (sid = main.sid) => { const event = { sessionID: sid, agent: "impl-openai" }; await hooks.compaction(event); return event; };
  // the task-close marker `agentgraph record` leaves when it stores a passed run in a chat's shell: <home>/closed/<session>.json = {"t": ms};
  // `body` replaces the file's text as it is
  h.markerPath = (sid = main.sid) => path.join(home, "closed", `${sid}.json`);
  h.close = (sid = main.sid, t = Date.now(), body = null) => {
    fs.mkdirSync(path.join(home, "closed"), { recursive: true }); fs.writeFileSync(h.markerPath(sid), body !== null ? body : JSON.stringify({ t }));
  };
  h.has = (event, re) => h.logRows().some((r) => r.event === event && (!re || re.test(r.reason || "")));
  h.stop = () => dispose && dispose();
  // a normal rollover: ask, notes, roll, hook, ended
  h.roll = async (start = 116000) => {
    await h.step(start); h.notes(); await h.step(start + 1000);
    const event = await h.hook(); await h.emit("session.compaction.ended", { reason: "manual", text: "x" });
    return event;
  };
  return h;
}

// AGENTGRAPH_ROLLOVER_HOME / XDG_DATA_HOME values: [value, absolute on Windows, absolute elsewhere]; tests/test_ledger.py holds the same table
const ABS_HOME_TABLE = [["C:\\x", true, false], ["C:/x", true, false], ["c:\\", true, false], ["C:x", false, false], ["C:", false, false], ["\\x", false, false],
  ["/x", false, true], ["\\\\srv\\s", true, false], ["//srv/s", true, true], ["\\\\\\x", false, false], ["///x", false, true], ["x/y", false, false],
  ["~/x", false, false], ["", false, false], [null, false, false]];

// a real `agentgraph record` of one passed graph, in a graph folder and a ledger of their own under `dir`, run with `env` (a chat's shell); its output
let realRecords = 0;
function realRecord(dir, env) {
  realRecords += 1;
  const graphs = path.join(dir, "graph-" + realRecords); fs.mkdirSync(graphs, { recursive: true });
  fs.writeFileSync(path.join(graphs, "demo.json"), JSON.stringify({ task: "demo", goal: "Deliver the change", status: "passed", created: 1, updated: 2,
    objectives: [{ id: "o1", text: "One objective", nodes: ["n1"] }],
    nodes: [{ id: "n1", type: "implement", agent: "fixer", goal: "Make a change", status: "passed", attempts: 1, done_when: "Tests pass", evidence: "Tests passed" }] }));
  const args = ["-m", "agentgraph.ledger", "record", "--home", path.join(dir, "ledger-" + realRecords), "--dir", graphs, "--db", path.join(dir, "missing.sqlite")];
  const r = cp.spawnSync(findPython(), args, { cwd: path.join(__dirname, ".."), env, encoding: "utf8", timeout: 60000, windowsHide: true });
  assert.equal(r.status, 0, r.stderr); return r.stdout;
}

const cases = {

  "native Windows: the command runs as python -P -m agentgraph.cli with PYTHONPATH above bin/, as the .cmd launcher does": async () => {
    // a real Python runs agentgraph/cli.py (a fake) and logs how it was started: -P (safe path), -m agentgraph.cli, the
    // arguments, and PYTHONPATH
    const cli = `import os, sys\nwith open(${JSON.stringify(path.join(root, "python-calls.txt"))}, "a") as log:\n    log.write(" ".join(["-P" if sys.flags.safe_path else "no-P", "-m", __spec__.name] + sys.argv[1:]) + " | " + os.environ.get("PYTHONPATH", "") + "\\n")\nif sys.argv[1:3] != ["handoff", "leads"]:\n    print("WINSUMMARY")\n`;
    const log = path.join(root, "python-calls.txt");
    const had = process.env.AGENTGRAPH_PYTHON; const platform = Object.getOwnPropertyDescriptor(process, "platform");
    process.env.AGENTGRAPH_PYTHON = findPython();
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const h = await harness({}, { pythonCli: cli }); await h.step(116000); h.notes(); await h.step(117000);
      const event = await h.hook();
      assert.equal(event.result && event.result.summary.trim(), "WINSUMMARY");
      const rows = fs.readFileSync(log, "utf8").trim().split(/\r?\n/);
      const upAbove = path.dirname(path.dirname(JSON.parse(fs.readFileSync(h.settingsFile, "utf8")).agentgraph_bin));
      assert.ok(rows[0].startsWith("-P -m agentgraph.cli handoff leads"), rows[0]);
      assert.ok(rows.some((r) => r.startsWith("-P -m agentgraph.cli handoff build --session ")), rows.join(" / "));
      assert.ok(rows.every((r) => r.endsWith("| " + upAbove)), "PYTHONPATH is the folder above bin/");
      assert.equal(h.buildArgs().length, 0, "the sh script itself was not run");
      h.stop();
    } finally {
      Object.defineProperty(process, "platform", platform);
      if (had === undefined) delete process.env.AGENTGRAPH_PYTHON; else process.env.AGENTGRAPH_PYTHON = had;
    }
  },
  async "below ask_at nothing"() {
    const h = await harness({}); await h.step(50000); await h.step(114000);
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0); h.stop();
  },
  async "at ask_at one request, a .gitignore in the notes folder, said in the request"() {
    const h = await harness({}); await h.step(115000); await h.step(116000);
    assert.equal(h.calls.synthetic.length, 1); assert.equal(h.calls.synthetic[0].delivery, "steer");
    assert.ok(h.calls.synthetic[0].text.includes(`${h.sid}.md`)); assert.ok(h.calls.synthetic[0].text.includes(".gitignore"));
    assert.equal(fs.readFileSync(path.join(h.work, ".opencode", "handoff", ".gitignore"), "utf8"), "*\n");
    assert.equal(h.calls.compact.length, 0);
    assert.equal(h.logRows().filter((r) => r.event === "asked").length, 1); h.stop();
  },
  async "at ask_at with notes one compact, the hook supplies the summary, --newer-than is passed"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000); await h.step(122000);
    assert.equal(h.calls.compact.length, 1);
    const event = await h.hook(); assert.equal(event.result && event.result.summary.trim(), "SUMMARY");
    const args = h.buildArgs()[0]; assert.match(args, /--newer-than \d{13}\b/);
    assert.ok(h.has("summary_supplied")); h.stop();
  },
  async "the hook leaves a compaction the plugin did not request to OpenCode, even past ask_at"() {
    const h = await harness({}); await h.step(130000);       // past ask_at, no notes, no request from the plugin
    assert.equal(h.calls.compact.length, 0);
    const event = await h.hook(); assert.equal(event.result, undefined);
    assert.deepEqual(h.buildArgs(), []);                     // the build command was not even run
    assert.ok(h.has("own_compaction", /own-compaction: left, no notes file/)); h.stop();
  },
  async "round 7: a compaction right after a rollover, before any step has ended, gets the last summary again with no build; bounded"() {
    const h = await harness({}); await h.roll();            // a full cycle ends: nothing is pending any more
    const event = await h.hook(); assert.equal(event.result && event.result.summary.trim(), "SUMMARY");
    assert.equal(h.buildArgs().length, 1, "no second build"); assert.ok(h.has("own_compaction", /^own-compaction: supplied, the last summary again/)); h.stop();
    // a step has ended since: the context is no longer the one the summary made, so the normal rules apply (no fresh notes: left)
    const a = await harness({}); await a.roll(); await a.step(9000);
    const later = await a.hook(); assert.equal(later.result, undefined); assert.equal(a.buildArgs().length, 1); a.stop();
    // the notes were rewritten since the summary was built: the old summary would be stale (the normal rules then judge the new notes)
    const b = await harness({}); await b.roll(); await sleep(15); b.notes();
    const edited = await b.hook(); assert.equal(b.buildArgs().length, 2, "the old summary is not given again: the newer notes are built into a new one"); assert.ok(!b.has("own_compaction", /again/)); b.stop();
    // too long after the rollover (it is meant for the queued second request, seconds later)
    const c = await harness({ compaction_patience_ms: 200 }); await c.roll(); await sleep(300);
    const old = await c.hook(); assert.equal(old.result, undefined); c.stop();
    // a model-summary compaction in between ends the reuse
    const d = await harness({}); await d.roll(); await d.emit("session.compaction.failed", { error: { type: "X" } });
    const failed = await d.hook(); assert.equal(failed.result, undefined); d.stop();
  },
  async "notes older than the last rollover do not count"() {
    const h = await harness({}); await h.roll();
    assert.equal(h.calls.compact.length, 1);
    await h.step(116000); await h.step(117000); await h.step(125000);   // the old notes file is still there
    assert.equal(h.calls.compact.length, 1);
    assert.ok(h.calls.synthetic.length >= 2, "asked again after the rollover");
    h.notes(); await h.step(126000); assert.equal(h.calls.compact.length, 2); h.stop();
  },
  async "notes are not counted as covering unless written after the previous step ended"() {
    const h = await harness({}); h.notes(); await h.step(116000); await h.step(117000);   // notes exist from before: they cover nothing
    assert.equal(h.calls.compact.length, 0); h.stop();
  },
  async "a restart loses nothing: notes, last rollover and coverage are reloaded"() {
    const h = await harness({}); await h.step(100000); h.notes(); await h.step(106000);   // notes without an ask
    const saved = h.state(); assert.ok(saved.notesMtime > 0); assert.equal(saved.notesCtx, 106000); h.stop();
    const again = await harness({}, { from: h });
    await again.step(116000);                                 // 10,000 past the notes: covered without new notes
    assert.equal(again.calls.compact.length, 1);
    await again.hook(); await again.emit("session.compaction.ended", { reason: "manual" });
    const rolled = again.state(); assert.ok(rolled.lastRollover > 0); again.stop();
    const third = await harness({}, { from: h });
    await third.step(116000); await third.step(117000);       // the notes file is older than the saved rollover
    assert.equal(third.calls.compact.length, 0); third.stop();
  },
  async "notes that cover only part of the context: ask again, roll only when covered"() {
    const h = await harness({}); await h.step(100000); h.notes(); await h.step(106000);   // notes without an ask: covered up to 106,000
    await h.step(116000);                                      // 10,000 behind, inside notes_gap: covered, rolls
    assert.equal(h.calls.compact.length, 1); h.stop();
    const g = await harness({}); await g.step(100000); g.notes(); await g.step(106000);
    await g.step(117000);                                      // 11,000 behind: not covered, asked
    assert.equal(g.calls.compact.length, 0); assert.equal(g.calls.synthetic.length, 1);
    assert.ok(g.logRows().some((r) => r.event === "asked" && /tokens behind/.test(r.reason)));
    g.notes(); await g.step(118000); assert.equal(g.calls.compact.length, 1); g.stop();
  },
  async "asks at most max_asks times"() {
    const h = await harness({ max_asks: 2, reask_steps: 1, reask_growth: 1000 });
    for (let c = 116000; c < 122000; c += 2000) await h.step(c);
    assert.equal(h.calls.synthetic.length, 2); h.stop();
  },
  async "several sessions in different folders keep separate files, and a slow one does not block another"() {
    const h = await harness({}, { getDelay: { ses_slowA: 600 } });
    const a = h.add("ses_slowA"), b = h.add("ses_quickB");
    await h.emit("session.step.ended", { finish: "tool-calls", tokens: { input: 5, output: 1, cache: { read: 120000, write: 0 } } }, { sid: a.sid, wait: 0 });
    await h.emit("session.step.ended", { finish: "tool-calls", tokens: { input: 5, output: 1, cache: { read: 120000, write: 0 } } }, { sid: b.sid, wait: 150 });
    assert.equal(h.calls.synthetic.filter((c) => c.sessionID === b.sid).length, 1, "B was asked while A's lookup was still running");
    assert.equal(h.calls.synthetic.filter((c) => c.sessionID === a.sid).length, 0);
    await sleep(700);
    assert.equal(h.calls.synthetic.filter((c) => c.sessionID === a.sid).length, 1);
    assert.ok(fs.existsSync(path.join(a.work, ".opencode", "handoff", ".gitignore"))); assert.ok(fs.existsSync(path.join(b.work, ".opencode", "handoff", ".gitignore")));
    assert.ok(h.calls.synthetic.find((c) => c.sessionID === a.sid).text.includes(a.work));
    assert.ok(h.calls.synthetic.find((c) => c.sessionID === b.sid).text.includes(b.work));
    assert.ok(h.state(a.sid) && h.state(b.sid)); assert.ok(!fs.existsSync(path.join(a.work, ".opencode", "handoff", "rollover.log")));
    assert.deepEqual(fs.readdirSync(path.join(a.work, ".opencode", "handoff")).sort(), [".gitignore"]);   // only the lane's notes will live here
    h.stop();
  },
  async "an out-of-scope session writes no file anywhere, including on compaction.ended"() {
    const h = await harness({}); const root1 = h.add("ses_root", { parent: null });
    await h.emit("session.step.ended", { finish: "tool-calls", tokens: { input: 5, cache: { read: 130000, write: 0 } } }, { sid: root1.sid });
    await h.emit("session.execution.started", {}, { sid: root1.sid });
    await h.emit("session.compaction.started", { reason: "auto" }, { sid: root1.sid });
    await h.emit("session.compaction.ended", { reason: "auto" }, { sid: root1.sid });
    await h.emit("session.compaction.failed", { error: { type: "x" } }, { sid: root1.sid });
    await h.emit("session.deleted", {}, { sid: root1.sid });
    assert.ok(!fs.existsSync(h.home), "no plugin folder, so no state or log");
    assert.ok(!fs.existsSync(root1.work), "no project folder");
    assert.equal(h.calls.synthetic.length + h.calls.compact.length, 0); h.stop();
  },
  async "a session id that is not valid is ignored before any path is built"() {
    const h = await harness({}); h.add("../evil");
    await h.step(130000, "tool-calls", "../evil"); await h.step(130000, "tool-calls", "a/b");
    assert.equal(h.calls.get.length, 0); assert.ok(!fs.existsSync(h.home)); h.stop();
  },
  async "a failed session lookup is cached for a minute and leaves the session alone"() {
    const h = await harness({}, { getFail: true });
    await h.step(130000); await h.step(131000); await h.step(132000);
    assert.equal(h.calls.get.length, 1); assert.equal(h.calls.synthetic.length, 0); h.stop();
  },
  async "an unknown session is out of scope"() {
    const h = await harness({}); await h.step(130000, "tool-calls", "ses_nobody");
    assert.equal(h.calls.synthetic.length, 0); assert.ok(!fs.existsSync(h.home)); h.stop();
  },
  async "a session without a parent is skipped"() {
    const h = await harness({}); const r = h.add("ses_r2", { parent: null }); await h.step(106000, "tool-calls", r.sid); h.notes(r.sid); await h.step(130000, "tool-calls", r.sid);
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0); h.stop();
  },
  async "skip_agents, only_agents and an unknown agent"() {
    const h = await harness({ skip_agents: ["impl-openai"] }); await h.step(116000); await h.step(130000);
    assert.equal(h.calls.synthetic.length, 0); h.stop();
    const d = await harness({}); const orch = d.add("ses_orch", { agent: "orchestrator" }); await d.step(130000, "tool-calls", orch.sid);
    assert.equal(d.calls.synthetic.length, 0, "default skip_agents keeps the orchestrating agents alone"); d.stop();
    const o = await harness({ only_agents: ["impl-hard"] }); await o.step(130000);
    assert.equal(o.calls.synthetic.length, 0); const hard = o.add("ses_hard", { agent: "impl-hard" }); await o.step(130000, "tool-calls", hard.sid);
    assert.equal(o.calls.synthetic.length, 1); o.stop();
    const u = await harness({}); const unk = u.add("ses_unk", { agent: null }); await u.step(130000, "tool-calls", unk.sid);
    assert.equal(u.calls.synthetic.length, 0, "an unknown agent is left alone when agents are named"); u.stop();
  },
  async "enabled false does nothing"() {
    const h = await harness({ enabled: false }); await h.step(116000); h.notes(); await h.step(130000);
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0);
    const event = await h.hook(); assert.equal(event.result, undefined); assert.equal(h.logRows().length, 0); h.stop();
  },
  async "thresholds that are strings, null, too small or missing fall back to the defaults, with one log line"() {
    const h = await harness({ ask_at: "5000", roll_at: null, hard_at: 10 }, { plainOwn: true }); await h.step(149000);
    assert.equal(h.calls.synthetic.length, 0, "ask_at is the default 150,000, not the string");
    await h.step(151000); assert.equal(h.calls.synthetic.length, 1);
    await h.step(107000); await h.step(108000);
    const rows = h.logRows().filter((r) => r.event === "settings_invalid"); assert.equal(rows.length, 1);
    assert.match(rows[0].reason, /ask_at/); assert.match(rows[0].reason, /roll_at/); assert.match(rows[0].reason, /hard_at/); h.stop();
  },
  async "thresholds out of order all go back to the defaults"() {
    const h = await harness({ ask_at: 700000, hard_at: 140000 }, { plainOwn: true }); await h.step(120000);
    assert.equal(h.calls.synthetic.length, 0, "ask_at is 150,000 again"); await h.step(151000); assert.equal(h.calls.synthetic.length, 1);
    assert.ok(h.has("settings_invalid", /ask_at < hard_at/)); h.stop();
  },
  async "a malformed rollover.json gives the defaults and one log line"() {
    const h = await harness({}, { rawSettings: "{ not json" }); await h.step(151000); await h.step(107000);
    assert.equal(h.calls.synthetic.length, 1); assert.equal(h.logRows().filter((r) => r.event === "settings_invalid").length, 1); h.stop();
  },
  async "a malformed family override is ignored, a good one applies"() {
    const bad = await harness({ families: { opus: { roll_at: "soon" }, sonnet: 5 } });
    await bad.emit("session.step.started", { agent: "impl-openai", model: { id: "claude-opus-5" } });
    await bad.step(120000); assert.equal(bad.calls.synthetic.length, 1);
    assert.ok(bad.has("settings_invalid", /families/)); bad.stop();
    const good = await harness({ families: { opus: { ask_at: 50000, hard_at: 70000 } } });
    await good.emit("session.step.started", { agent: "impl-openai", model: { id: "claude-opus-5" } });
    await good.step(55000); assert.equal(good.calls.synthetic.length, 1); good.stop();
  },
  async "a failing build leaves event.result unset"() {
    const h = await harness({}, { build: "exit 3" }); await h.step(116000); h.notes(); await h.step(117000);
    const event = await h.hook(); assert.equal(event.result, undefined); assert.ok(h.has("fell_back")); h.stop();
  },
  async "the task could not be read (exit 4): no summary, said in the log"() {
    const h = await harness({}, { build: "exit 4" }); await h.step(116000); h.notes(); await h.step(117000);
    const event = await h.hook(); assert.equal(event.result, undefined); assert.ok(h.has("fell_back", /task/)); h.stop();
  },
  async "a hanging build times out and leaves event.result unset"() {
    const h = await harness({ build_timeout_ms: 1000 }, { build: "exec sleep 5" }); await h.step(116000); h.notes(); await h.step(117000);
    const event = await h.hook(); assert.equal(event.result, undefined); assert.ok(h.has("fell_back", /timed out/)); h.stop();
  },
  async "a build that cannot start is logged once and stops further asks in this process"() {
    const h = await harness({}, { build: "exit 2" }); await h.step(116000); h.notes(); await h.step(117000);
    await h.hook(); await h.hook();
    assert.equal(h.logRows().filter((r) => r.event === "build_unavailable").length, 1);
    const b = h.add("ses_other"); await h.step(120000, "tool-calls", b.sid);
    assert.equal(h.calls.synthetic.filter((c) => c.sessionID === b.sid).length, 0); h.stop();
  },
  async "a failing ask is caught and logged, and the next events still work"() {
    const h = await harness({}); h.fail("synthetic"); await h.step(116000);
    assert.ok(h.has("error", /ask: boom/));
    h.notes(); await h.step(117000); assert.equal(h.calls.compact.length, 1); h.stop();
  },
  async "a failed compact call is logged and not retried on every step"() {
    const h = await harness({}); h.fail("compact"); await h.step(116000); h.notes(); await h.step(117000);
    assert.ok(h.has("compaction_failed", /compact: boom/));
    for (let i = 0; i < 5; i++) await h.step(118000 + i * 100);
    assert.equal(h.calls.compact.length, 1, "waits 5 steps");
    await h.step(118600); assert.equal(h.calls.compact.length, 2); h.stop();
  },
  async "failed compactions back off 5, 10 steps, and after 3 in a row the session is left alone until one ends well"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000);
    assert.equal(h.calls.compact.length, 1);
    await h.emit("session.compaction.failed", { reason: "manual", error: { type: "UnknownError", message: "SECRET prompt text" } });
    assert.ok(h.has("compaction_failed", /UnknownError/)); assert.ok(!JSON.stringify(h.logRows()).includes("SECRET"), "never the error message");
    for (let i = 0; i < 5; i++) await h.step(117500);
    assert.equal(h.calls.compact.length, 1, "no re-ask storm: 5 steps of waiting");
    await h.step(117500); assert.equal(h.calls.compact.length, 2);
    await h.emit("session.compaction.failed", { error: { type: "UnknownError" } });
    for (let i = 0; i < 10; i++) await h.step(117500);
    assert.equal(h.calls.compact.length, 2, "10 steps of waiting");
    await h.step(117500); assert.equal(h.calls.compact.length, 3);
    await h.emit("session.compaction.failed", { error: { type: "UnknownError" } });
    for (let i = 0; i < 30; i++) await h.step(121500, "tool-calls", h.sid);
    assert.equal(h.calls.compact.length, 3, "given up");
    assert.equal(h.logRows().filter((r) => r.event === "gave_up").length, 1);
    assert.equal(h.calls.synthetic.length, 1, "no new asks either");
    await h.emit("session.compaction.ended", { reason: "auto" });                    // one ends well: back to normal
    await h.step(116000); assert.equal(h.calls.synthetic.length, 2); h.stop();
  },
  async "only a compaction that ended is a rollover; a failed one is not"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000); await h.hook();
    await h.emit("session.compaction.failed", { error: { type: "X" } });
    assert.ok(!h.logRows().some((r) => r.event === "rolled")); assert.equal(h.state().lastRollover, 0);
    await h.emit("session.compaction.ended", { reason: "manual" }); assert.ok(h.state().lastRollover > 0); h.stop();
  },
  async "pause: cold cache and notes that cover the context roll over at the next turn"() {
    const h = await harness({ cache_seconds: 1, pause_min: 60000 }); await h.step(100000); h.notes(); await h.step(108000, "stop");
    await h.emit("session.execution.succeeded", {}); await sleep(1200); await h.emit("session.execution.started", {});
    assert.equal(h.calls.compact.length, 1); assert.ok(h.has("roll_requested", /pause/)); h.stop();
  },
  async "pause: warm cache, or notes that do not cover the context, do nothing"() {
    const h = await harness({ cache_seconds: 100, pause_min: 60000 }); await h.step(100000); h.notes(); await h.step(108000, "stop");
    await h.emit("session.execution.started", {}); assert.equal(h.calls.compact.length, 0); h.stop();
    const g = await harness({ cache_seconds: 1, pause_min: 60000 }); await g.step(108000, "stop"); await sleep(1200); await g.emit("session.execution.started", {});
    assert.equal(g.calls.compact.length, 0); g.stop();
  },
  async "the pause trigger uses the same coverage rule as the roll trigger"() {
    const h = await harness({ cache_seconds: 1, pause_min: 60000 }); await h.step(100000); h.notes(); await h.step(101000, "stop");
    await h.step(112000, "stop");                                // 11,000 past the notes: over notes_gap (10,000)
    await sleep(1200); await h.emit("session.execution.started", {});
    assert.equal(h.calls.compact.length, 0); h.stop();
  },
  async "state files older than 30 days are deleted at start, a deleted session loses its file"() {
    const home = path.join(root, "oldstate", "home"); fs.mkdirSync(path.join(home, "state"), { recursive: true });
    const old = path.join(home, "state", "ses_old.json"), young = path.join(home, "state", "ses_young.json");
    fs.writeFileSync(old, "{}"); fs.writeFileSync(young, "{}"); const t = (Date.now() - 31 * 86400000) / 1000; fs.utimesSync(old, t, t);
    const h = await harness({}, { from: { dir: path.join(root, "oldstate"), main: { sid: "ses_young", work: path.join(root, "oldstate", "w") } } });
    assert.ok(!fs.existsSync(old)); assert.ok(fs.existsSync(young)); h.stop();
    const d = await harness({}); await d.step(120000); assert.ok(d.state()); await d.emit("session.deleted", {}); assert.equal(d.state(), null); d.stop();
  },
  async "a malformed event is ignored and a throwing hook is caught"() {
    const h = await harness({}); await h.emit("session.step.ended", { finish: "tool-calls", tokens: null });
    await h.emit("session.step.ended", { tokens: { input: "x", cache: 5 } });
    await h.hooks.compaction(null); await h.hooks.compaction({}); await h.hooks.compaction({ sessionID: "../x" }); await h.step(50000); h.stop();
  },
  async "harness: a slow `handoff leads` read (0.4 s) and a slow session lookup do not change a decision (the test waits for the plugin, not for a fixed time)"() {
    const h = await harness({}, { leads: "sleep 0.4", getDelay: { ses_slowC: 300 } });
    await h.step(130000); assert.equal(h.calls.synthetic.length, 1, "asked before the next line runs");
    const c = h.add("ses_slowC"); await h.step(130000, "tool-calls", c.sid); assert.equal(h.calls.synthetic.filter((x) => x.sessionID === c.sid).length, 1); h.stop();
  },
  // ---- round 3 ----
  async "N1: another process rolled the session over; this one reloads before it decides and does not overwrite that state"() {
    const d = await harness({}); await d.step(100000); d.notes(); await d.step(101000);   // D: notes without an ask, covering 101,000
    await sleep(20); d.notes();                                                            // rewritten just before the other process rolls
    const c = await harness({}, { from: d }); await c.step(117000);                        // C continues the session: loads D's state, rolls over
    assert.equal(c.calls.compact.length, 1); await c.hook(); await c.emit("session.compaction.ended", { reason: "manual" });
    const rolledAt = c.state().lastRollover; assert.ok(rolledAt > 0); await c.step(120000);
    await d.step(117000);                                                                   // the session comes back to D, which still holds lastRollover 0
    assert.equal(d.calls.compact.length, 0, "D must not roll over on notes that C's rollover already used");
    assert.ok(d.has("state_reloaded"));
    assert.equal(d.state().lastRollover, rolledAt, "D did not write its old state over C's");
    assert.deepEqual(fs.readdirSync(path.join(d.home, "state")), [`${d.sid}.json`], "state is written through a temp file that is renamed: none is left");
    d.stop(); c.stop();
  },
  async "N1: a state file that another process changed is read again at every event, one that this process wrote is not"() {
    const d = await harness({}); await d.step(100000); await d.step(101000); await d.step(102000);
    assert.ok(!d.has("state_reloaded"), "its own writes are not mistaken for another process's");
    const f = path.join(d.home, "state", `${d.sid}.json`); const v = JSON.parse(fs.readFileSync(f, "utf8"));
    fs.writeFileSync(f, JSON.stringify({ ...v, steps: 40, askCount: 3 })); await d.step(103000);
    assert.equal(d.state().steps, 41); assert.equal(d.logRows().filter((r) => r.event === "state_reloaded").length, 1); d.stop();
  },
  async "N2: answered notes roll at the same step boundary, with no waiting for a higher threshold"() {
    const h = await harness({}); await h.step(120000); assert.equal(h.calls.synthetic.length, 1);
    h.notes(); await h.step(121000);                            // the lane writes them in its next step
    assert.equal(h.calls.compact.length, 1); assert.ok(h.has("roll_requested", /context 121000/)); assert.equal(h.calls.synthetic.length, 1); h.stop();
  },
  async "N2: the first plugin's trace: a reading step lands over ask_at, the ask is answered, the roll comes at once with no module in between"() {
    const h = await harness({});
    for (const c of [7, 31, 32, 56, 56, 81, 81, 105, 106]) await h.step(c * 1000);
    assert.equal(h.calls.synthetic.length, 0, "ask_at is 115k: no ask yet"); assert.equal(h.calls.compact.length, 0);
    await h.step(130000); assert.equal(h.calls.synthetic.length, 1, "the ask lands at the step that crosses ask_at");
    h.notes(); await h.step(132000);
    assert.equal(h.calls.compact.length, 1, "rolled at the step that holds the notes"); assert.ok(h.has("roll_requested", /context 132000/));
    assert.equal(h.calls.synthetic.length, 1); h.stop();
  },
  async "N2: the round 4 trace: notes at 108k, then a module read to 131k: those notes are not coverage, the lane is asked again, the roll follows the new notes"() {
    const h = await harness({});
    for (const c of [7, 31, 31, 56, 56, 57, 81, 81, 81, 105, 106]) await h.step(c * 1000);
    h.notes(); await h.step(108000);                            // the lane wrote its notes early (no ask: below ask_at)
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0);
    await h.step(131000);                                       // then it read the next module: 23k past the notes
    assert.equal(h.calls.compact.length, 0, "no roll on notes that miss a module"); assert.equal(h.calls.synthetic.length, 1, "asked again");
    assert.ok(h.has("asked", /tokens behind/));
    h.notes(); await h.step(132000);
    assert.equal(h.calls.compact.length, 1, "rolled on the new notes"); h.stop();
  },
  async "N2: notes followed by growth over notes_gap are not an answer; growth inside it is"() {
    const g = await harness({}); await g.step(120000); g.notes(); await g.step(121000);   // answer: rolled
    assert.equal(g.calls.compact.length, 1); g.stop();
    const h = await harness({}); await h.step(100000); h.notes(); await h.step(106000);
    await h.step(116000); assert.equal(h.calls.compact.length, 1, "10,000 past the notes is inside the gap"); h.stop();
    const f = await harness({}); await f.step(100000); f.notes(); await f.step(106000);
    await f.step(116001); assert.equal(f.calls.compact.length, 0, "10,001 is over it"); assert.equal(f.calls.synthetic.length, 1); f.stop();
  },
  async "N2: notes written without an ask roll at the first step end at or above ask_at, with no ask"() {
    const h = await harness({}); await h.step(100000); h.notes(); await h.step(110000);
    assert.equal(h.calls.compact.length, 0); assert.equal(h.calls.synthetic.length, 0);
    await h.step(116000); assert.equal(h.calls.compact.length, 1); assert.equal(h.calls.synthetic.length, 0); h.stop();
  },
  async "an old rollover.json with roll_at still loads: roll_at is ignored with one log line, the rest applies"() {
    const h = await harness({ ask_at: 110000, roll_at: 120000, hard_at: 150000 });
    await h.step(112000); assert.equal(h.calls.synthetic.length, 1, "ask_at 110,000 applies");
    h.notes(); await h.step(113000); assert.equal(h.calls.compact.length, 1, "rolled before the old roll_at");
    const rows = h.logRows().filter((r) => r.event === "settings_invalid"); assert.equal(rows.length, 1); assert.match(rows[0].reason, /roll_at: no longer used/); h.stop();
    const f = await harness({ families: { opus: { ask_at: 50000, roll_at: 60000, hard_at: 70000 } } });
    await f.emit("session.step.started", { agent: "impl-openai", model: { id: "claude-opus-5" } });
    await f.step(55000); assert.equal(f.calls.synthetic.length, 1); assert.ok(f.has("settings_invalid", /families\.opus\.roll_at: no longer used/)); f.stop();
  },
  async "the ask says: finish the tool call, write the notes now, nothing is kept after them, nothing needs reading again"() {
    const h = await harness({}); await h.step(120000); const text = h.calls.synthetic[0].text;
    assert.match(text, /Finish the tool call you are in, then write your handoff notes NOW/); assert.match(text, /anything you do after writing them is lost/);
    assert.match(text, /nothing has to be read again/); assert.ok(text.length < 2400, String(text.length)); h.stop();
  },
  async "the defaults, by behaviour: ask_at 150,000, notes_gap 10,000, hard_at 600,000, hook_growth 15,000; there is no roll_at"() {
    const h = await harness({}, { plainOwn: true }); await h.step(149999); assert.equal(h.calls.synthetic.length, 0); await h.step(150000); assert.equal(h.calls.synthetic.length, 1); h.stop();
    const f = await harness({}, { plainOwn: true }); await f.step(151000); await f.step(599999); assert.ok(!f.has("fell_back")); await f.step(600000); assert.ok(f.has("fell_back", /hard_at/)); f.stop();
    const s = codeDefaults();
    assert.ok(!("roll_at" in s)); assert.equal(s.ask_at, 150000); assert.equal(s.hard_at, 600000); assert.equal(s.notes_gap, 10000); assert.equal(s.hook_growth, 15000);
  },
  async "N2: crossing hard_at without coverage and then catching up"() {
    const h = await harness({}); await h.step(116000);
    await h.step(135000); await h.step(165000);
    assert.equal(h.calls.compact.length, 0); assert.equal(h.logRows().filter((r) => r.event === "fell_back").length, 1); assert.ok(h.has("fell_back", /hard_at/));
    h.notes(); await h.step(166000);
    assert.equal(h.calls.compact.length, 1, "the notes arrive late and the rollover still happens");
    const event = await h.hook(); assert.equal(event.result.summary.trim(), "SUMMARY"); assert.equal(h.logRows().filter((r) => r.event === "fell_back").length, 1); h.stop();
  },
  async "N3: the hook checks coverage again: a context that grew too far since the request gets no code summary"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000); assert.equal(h.calls.compact.length, 1);
    await h.step(132000);                                       // 15,000 of growth: still fine
    const ok = await h.hook(); assert.equal(ok.result && ok.result.summary.trim(), "SUMMARY"); h.stop();
    const g = await harness({}); await g.step(116000); g.notes(); await g.step(117000); assert.equal(g.calls.compact.length, 1);
    await g.step(133000);                                       // 16,000 past the request
    const late = await g.hook(); assert.equal(late.result, undefined); assert.deepEqual(g.buildArgs(), [], "no build was even run");
    assert.ok(g.has("fell_back", /grew 16000/)); g.stop();
  },
  async "N3: OpenCode's own compaction runs before the plugin's queued request: the second gets the same code summary again"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000); assert.equal(h.calls.compact.length, 1);
    const first = await h.hook(); assert.equal(first.result && first.result.summary.trim(), "SUMMARY");   // OpenCode's own, answered while a request is pending
    await h.emit("session.compaction.ended", { reason: "auto" });
    const second = await h.hook();                                                                          // the queued request now runs on a small context
    assert.equal(second.result && second.result.summary.trim(), "SUMMARY", "the same summary again, not a model paraphrase of it"); assert.equal(h.buildArgs().length, 1, "with no build");
    assert.ok(h.has("own_compaction", /supplied, the last summary again/)); h.stop();
  },
  // ---- round 6: the hook answers OpenCode's own compaction when the notes are fresh ----
  async "round 6: the child trace: ask at 129k, the lane writes its notes in the 154k step, OpenCode's own compaction fires first: one code summary, no model summary, no second request"() {
    const h = await harness({});
    for (const c of [19, 20, 20, 8, 31, 32, 56, 56, 81, 81, 105, 105]) await h.step(c * 1000);
    assert.equal(h.calls.synthetic.length, 0);
    await h.step(129000); assert.equal(h.calls.synthetic.length, 1, "ask at 129k");
    h.notes();                                                        // written inside the next step (the 154k one)
    const own = await h.hook();                                       // OpenCode's own compaction fires before the plugin sees that step end
    assert.equal(own.result && own.result.summary.trim(), "SUMMARY", "one code summary"); assert.equal(h.buildArgs().length, 1);
    assert.ok(h.has("own_compaction", /^own-compaction: supplied$/));
    await h.step(154000);                                             // the step end arrives after the hook
    assert.equal(h.calls.compact.length, 0, "the plugin requests no compaction of its own for that step");
    assert.equal(h.calls.synthetic.length, 1, "and asks for nothing");
    assert.ok(h.has("step_ignored")); assert.equal(h.state().steps, 13, "the late step end was not counted");
    await h.emit("session.compaction.ended", { reason: "auto" });
    assert.ok(h.has("rolled", /opencode compaction/)); assert.ok(h.state().lastRollover > 0);
    for (const c of [9, 33, 33, 58]) await h.step(c * 1000);
    assert.equal(h.calls.compact.length, 0); assert.equal(h.calls.synthetic.length, 1); h.stop();
  },
  async "round 6: the step end that arrives after the compaction ended is ignored: no ask on the replaced context"() {
    const h = await harness({}); await h.step(129000); h.notes();
    const own = await h.hook(); assert.equal(own.result && own.result.summary.trim(), "SUMMARY");
    await h.emit("session.compaction.ended", { reason: "auto" });     // a quick code summary: the end comes first
    await h.step(154000);
    assert.equal(h.calls.synthetic.length, 1, "no new ask"); assert.equal(h.calls.compact.length, 0); assert.ok(h.has("step_ignored"));
    await h.step(9000); assert.equal(h.state().steps, 2, "the next step counts");
    h.stop();
  },
  async "round 6: own compaction with stale, older or missing notes leaves event.result unset"() {
    const a = await harness({}); await a.step(129000);                  // asked, notes never written
    const none = await a.hook(); assert.equal(none.result, undefined); assert.deepEqual(a.buildArgs(), []);
    assert.ok(a.has("own_compaction", /own-compaction: left, no notes file/)); a.stop();
    const b = await harness({}); b.notes(); await sleep(30); await b.step(129000);   // notes from before the ask
    const old = await b.hook(); assert.equal(old.result, undefined); assert.ok(b.has("own_compaction", /left, notes older than the last ask/)); assert.deepEqual(b.buildArgs(), []); b.stop();
    const c = await harness({}); c.notes(); await c.step(100000);       // notes written before the first step end: they cover nothing
    const early = await c.hook(); assert.equal(early.result, undefined); assert.ok(c.has("own_compaction", /notes written before the last step ended and not counted as covering it/)); assert.deepEqual(c.buildArgs(), []); c.stop();
    const behind = await harness({}); await behind.step(100000); behind.notes(); await behind.step(101000);
    await behind.step(108000, "stop"); await behind.step(111500, "stop");   // 10,500 past the notes, under ask_at
    const lateEv = await behind.hook(); assert.equal(lateEv.result, undefined); assert.ok(behind.has("own_compaction", /tokens behind the context \(limit 10000\)/)); behind.stop();
    const d = await harness({}); await d.roll(); await d.step(9000);     // a whole rollover, a step, then OpenCode compacts again: the old notes are not fresh
    const again = await d.hook(); assert.equal(again.result, undefined); assert.ok(d.has("own_compaction", /notes older than the last rollover/)); d.stop();
  },
  async "round 6: own compaction with notes that fail the build gets no summary, and no second compaction follows"() {
    const h = await harness({}, { build: "exit 3" }); await h.step(129000); h.notes();
    const ev = await h.hook(); assert.equal(ev.result, undefined); assert.ok(h.has("own_compaction", /left, notes missing or older/));
    await h.step(154000); assert.equal(h.calls.compact.length, 0, "OpenCode made its model summary for that step: the plugin does not queue a second compaction"); h.stop();
  },
  async "round 6: a step end that arrives while the hook is still building the own-compaction summary does not request a second compaction"() {
    const h = await harness({}, { build: "sleep 1; echo SUMMARY" }); await h.step(129000); h.notes();
    const pending = h.hook(); await sleep(300); await h.step(154000);
    assert.equal(h.calls.compact.length, 0, "held as the pending request"); assert.equal(h.calls.synthetic.length, 1);
    const ev = await pending; assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY"); h.stop();
  },
  async "round 6: a root chat and an agent in skip_agents are left alone by the hook even with fresh notes"() {
    const h = await harness({}); const root1 = h.add("ses_rootchat", { parent: null }), orch = h.add("ses_orch2", { agent: "orchestrator" });
    for (const s of [root1, orch]) { await h.step(129000, "tool-calls", s.sid); h.notes(s.sid); const ev = await h.hook(s.sid); assert.equal(ev.result, undefined); }
    assert.deepEqual(h.buildArgs(), []); assert.ok(!h.has("own_compaction")); h.stop();
  },
  async "round 6: own compaction answered while the plugin's own request is queued: the first gets the summary, the queued second the same summary again (it cannot be withdrawn)"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000); assert.equal(h.calls.compact.length, 1);
    const first = await h.hook(); assert.equal(first.result && first.result.summary.trim(), "SUMMARY");
    await h.emit("session.compaction.ended", { reason: "auto" });
    const second = await h.hook(); assert.equal(second.result && second.result.summary.trim(), "SUMMARY"); assert.equal(h.buildArgs().length, 1); assert.equal(h.calls.compact.length, 1); h.stop();
  },
  // ---- the first live rollover (11-22): OpenCode applied a summary it had prepared earlier, the hook was never called for it ----
  async "live: a compaction the hook never saw ends while the plugin's request is queued: the queued one gets the code summary, built against the old cycle's time"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000); assert.equal(h.calls.compact.length, 1);
    const written = Math.floor(fs.statSync(h.notesPath()).mtimeMs);
    await h.emit("session.compaction.ended", { reason: "auto", cost: 1.18 });   // no hook call came before it
    assert.ok(h.has("compacted"));
    await h.step(59000);                                                          // the one step that ran before the queued request
    assert.equal(h.calls.compact.length, 1, "no new request"); assert.equal(h.calls.synthetic.length, 1, "no new ask");
    const ev = await h.hook(); assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY", "not a second model summary");
    const newer = Number(/--newer-than (\d{13})\b/.exec(h.buildArgs()[0])[1]); assert.ok(newer <= written, "the notes are not stale for the build");
    assert.ok(h.has("own_compaction", /supplied, the request queued behind/));
    await h.emit("session.compaction.ended", { reason: "manual" }); assert.ok(h.has("rolled"));
    await h.step(9000); const later = await h.hook(); assert.equal(later.result, undefined, "used once"); assert.equal(h.buildArgs().length, 1); h.stop();
  },
  async "live: the queued request is left to OpenCode after two steps, after a failed compaction, and when the hook had already been asked"() {
    const a = await harness({}); await a.step(116000); a.notes(); await a.step(117000);
    await a.emit("session.compaction.ended", { reason: "auto" }); await a.step(59000); await a.step(70000);
    const two = await a.hook(); assert.equal(two.result, undefined); assert.deepEqual(a.buildArgs(), []); assert.ok(a.has("own_compaction", /notes older than the last rollover/)); a.stop();
    const b = await harness({}); await b.step(116000); b.notes(); await b.step(117000);
    await b.emit("session.compaction.ended", { reason: "auto" }); await b.emit("session.compaction.failed", { error: { type: "x" } });
    const failed = await b.hook(); assert.equal(failed.result, undefined); assert.deepEqual(b.buildArgs(), []); b.stop();
    const c = await harness({}); await c.step(116000); c.notes(); await c.step(117000); await c.step(133000);   // 16,000 past the request
    const fell = await c.hook(); assert.equal(fell.result, undefined); assert.ok(c.has("fell_back", /grew 16000/));
    await c.emit("session.compaction.ended", { reason: "manual" });               // that was the plugin's own request: nothing is queued
    const next = await c.hook(); assert.equal(next.result, undefined); assert.deepEqual(c.buildArgs(), []); c.stop();
  },
  async "live: the queued request is refused when the step in between wrote a lot, when a second step is running, and when the ended compaction was a manual one"() {
    const big = await harness({}); await big.step(116000); big.notes(); await big.step(117000);
    await big.emit("session.compaction.ended", { reason: "auto" });
    await big.emit("session.step.ended", { finish: "tool-calls", tokens: { input: 5, output: 16000, cache: { read: 43000, write: 10 } } });   // 16,000 written, none of it in the notes
    const a = await big.hook(); assert.equal(a.result, undefined); assert.deepEqual(big.buildArgs(), []); big.stop();
    const run = await harness({}); await run.step(116000); run.notes(); await run.step(117000);
    await run.emit("session.compaction.ended", { reason: "auto" }); await run.step(59000); await sleep(8);
    await run.emit("session.step.started", { agent: "impl-openai" });           // a second step began; its end has not been seen
    const b = await run.hook(); assert.equal(b.result, undefined); assert.deepEqual(run.buildArgs(), []); run.stop();
    const man = await harness({}); await man.step(116000); man.notes(); await man.step(117000);
    await man.emit("session.compaction.ended", { reason: "manual" });           // the plugin's own request, served without a hook call: nothing is queued
    await man.step(59000);
    const c = await man.hook(); assert.equal(c.result, undefined); assert.deepEqual(man.buildArgs(), []); man.stop();
  },
  async "live: the hook is called before the plugin has seen the end of the step in between: still the code summary, that late step end is ignored and the next one counts"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000);
    await h.emit("session.compaction.ended", { reason: "auto" }); await sleep(8);
    await h.emit("session.step.started", { agent: "impl-openai" });
    const ev = await h.hook(); assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY");
    await h.step(59000); assert.ok(h.has("step_ignored"));
    await h.emit("session.compaction.ended", { reason: "manual" }); assert.ok(h.has("rolled"));
    const before = h.state().steps; await h.step(9000); assert.equal(h.state().steps, before + 1, "the first step after the rollover counts"); h.stop();
  },
  async "live: with the step in between already seen, the first step after the rollover is counted (not ignored)"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000);
    await h.emit("session.compaction.ended", { reason: "auto" }); await h.step(59000);
    const ev = await h.hook(); assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY");
    await h.emit("session.compaction.ended", { reason: "manual" });
    const before = h.state().steps; await h.step(60000); assert.equal(h.state().steps, before + 1); assert.ok(!h.has("step_ignored")); h.stop();
  },
  // ---- round 7 ----
  async "round 7 item 1: notes written before a step that started and has not ended: the big read is not covered (own compaction; a requested one is not refused for it)"() {
    const h = await harness({}); await h.step(100000); h.notes(); await h.step(101000); await sleep(8);   // notes cover 101k; below ask_at
    await h.emit("session.step.started", { agent: "impl-openai" }); await sleep(8);                       // the next step began (a big read); its end has not been seen
    const ev = await h.hook(); assert.equal(ev.result, undefined); assert.deepEqual(h.buildArgs(), []);
    assert.ok(h.has("own_compaction", /written before the step that is running began/)); h.stop();
    // a requested compaction is different: the next step normally starts before the hook runs (measured in round 7), its tool results are not in the context yet
    // and growth already seen is limited by hook_growth, so a started step does not refuse a requested summary
    const r = await harness({}); await r.step(116000); r.notes(); await r.step(117000); assert.equal(r.calls.compact.length, 1); await sleep(8);
    await r.emit("session.step.started", { agent: "impl-openai" }); await sleep(8);
    const ev2 = await r.hook(); assert.equal(ev2.result && ev2.result.summary.trim(), "SUMMARY"); assert.ok(r.has("summary_supplied")); r.stop();
    const ok = await harness({}); await ok.step(100000); await ok.emit("session.step.started", { agent: "impl-openai" }); await sleep(8); ok.notes();   // written inside the running step: fine
    const inside = await ok.hook(); assert.equal(inside.result && inside.result.summary.trim(), "SUMMARY"); ok.stop();
  },
  async "round 7 item 2: no saved state (a first event that is not a step end): any notes file is not fresh"() {
    const h = await harness({}); h.notes(); await h.emit("session.execution.started", {});
    const ev = await h.hook(); assert.equal(ev.result, undefined); assert.deepEqual(h.buildArgs(), []); assert.ok(h.has("own_compaction", /no step seen/)); h.stop();
  },
  async "round 7 item 3: a compaction that failed after the hook answered: the next end is not a rollover and the next step is counted"() {
    const h = await harness({}); await h.step(129000); h.notes();
    const ev = await h.hook(); assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY");
    await h.emit("session.compaction.failed", { error: { type: "X" } });
    await h.step(154000); assert.equal(h.state().steps, 2, "the step after the failure is a real step");
    assert.ok(!h.has("step_ignored")); await h.emit("session.compaction.ended", { reason: "auto" });
    assert.ok(h.has("compacted")); assert.ok(!h.has("rolled"), "a compaction that got a model summary is not logged as ours"); h.stop();
  },
  async "round 7 item 4: a plugin-requested compaction that ends before its late step end: that step end is ignored, no ask on the reset context"() {
    const h = await harness({}); await h.step(116000); h.notes(); await h.step(117000); assert.equal(h.calls.compact.length, 1);
    const ev = await h.hook(); assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY"); assert.ok(h.has("summary_supplied"));
    await h.emit("session.compaction.ended", { reason: "manual" });
    await h.step(118000);                                           // the step that was in flight when the compaction was requested ends now
    assert.equal(h.calls.synthetic.length, 1, "no new ask"); assert.equal(h.calls.compact.length, 1); assert.ok(h.has("step_ignored"));
    await h.step(9000); await h.step(33000); assert.equal(h.state().steps, 4); assert.equal(h.calls.synthetic.length, 1); h.stop();
  },
  async "round 7 item 5: a settings edit that moves a session out of scope stops the summary, own and requested path"() {
    const out = (h) => { fs.writeFileSync(h.settingsFile, JSON.stringify({ agentgraph_bin: JSON.parse(fs.readFileSync(h.settingsFile, "utf8")).agentgraph_bin, skip_agents: ["impl-openai"] }));
      const f = Date.now() / 1000 + 5; fs.utimesSync(h.settingsFile, f, f); };
    const h = await harness({}); await h.step(129000); h.notes(); out(h);
    const ev = await h.hook(); assert.equal(ev.result, undefined); assert.deepEqual(h.buildArgs(), []); assert.ok(!h.has("own_compaction")); h.stop();
    const r = await harness({}); await r.step(116000); r.notes(); await r.step(117000); assert.equal(r.calls.compact.length, 1); out(r);
    const ev2 = await r.hook(); assert.equal(ev2.result, undefined); assert.deepEqual(r.buildArgs(), []); r.stop();
  },
  async "round 7 item 6: the task cannot be read (exit 4): the session is left alone in this process, own and requested path"() {
    const h = await harness({}, { build: "exit 4" }); await h.step(129000); assert.equal(h.calls.synthetic.length, 1); h.notes();
    const ev = await h.hook(); assert.equal(ev.result, undefined); assert.ok(h.has("task_unreadable")); assert.ok(h.has("own_compaction", /left, the task could not be read/));
    await h.emit("session.compaction.ended", { reason: "auto" });
    await h.step(120000); await h.step(125000); await h.step(130000);
    assert.equal(h.calls.synthetic.length, 1, "no new ask"); assert.equal(h.calls.compact.length, 0, "no request"); h.stop();
    const r = await harness({}, { build: "exit 4" }); await r.step(116000); r.notes(); await r.step(117000); assert.equal(r.calls.compact.length, 1);
    await r.hook(); assert.ok(r.has("task_unreadable")); await r.emit("session.compaction.ended", { reason: "manual" });
    for (const c of [116000, 120000, 125000]) await r.step(c);
    assert.equal(r.calls.synthetic.length, 1, "no second cycle of asking"); assert.equal(r.calls.compact.length, 1, "and no second request that would end in a model summary");
    const own = await r.hook(); assert.equal(own.result, undefined); r.stop();
  },
  async "the shipped rollover.json is empty on purpose ({}): every default lives in the code, and the file loads with no settings_invalid line"() {
    const file = fs.readFileSync(path.join(__dirname, "rollover.json"), "utf8");
    assert.deepEqual(JSON.parse(file), {}, "no key: a key the user sets, or the shared file's, is the only way a value differs from the code's default");
    const declared = Object.keys(codeDefaults()); assert.ok(declared.length > 20 && declared.includes("ask_at") && declared.includes("families"));
    const h = await harness({}, { rawSettings: file }); await h.step(551000); assert.ok(!h.has("settings_invalid"), JSON.stringify(h.logRows())); assert.equal(h.calls.synthetic.length, 1); h.stop();
  },
  // ---- chat rollover (x1): a root chat of an agent in chat_agents ----
  async "chat: by default a root chat of the orchestrator is left alone: no ask, no compaction, no summary, no file"() {
    const h = await harness({}); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(130000, "tool-calls", c.sid); await h.step(150000, "stop", c.sid); h.notes(c.sid, 0, 400); await h.step(152000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0);
    const ev = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(ev); assert.equal(ev.result, undefined);
    assert.deepEqual(h.buildArgs(), []); assert.equal(h.state(c.sid), null, "no state file"); assert.ok(!fs.existsSync(path.join(c.work, ".opencode", "handoff", ".gitignore")));
    h.stop();
  },
  async "chat: a listed agent's root chat is asked with the chat ask; lanes, other root agents and a listed agent's child sessions keep the old rules"() {
    const h = await harness({ chat_agents: ["Orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(116000, "tool-calls", c.sid);
    assert.equal(h.calls.synthetic.length, 1); const text = h.calls.synthetic[0].text;
    assert.ok(text.includes("ses_chat.md")); assert.ok(/user's own messages/.test(text) && /session id of each running subagent/.test(text) && /one short line/.test(text) && /quoted/.test(text) && /replaced/.test(text) && /lost/.test(text), "the chat ask carries what the notes must hold");
    assert.ok(!/task as you were given it/.test(text), "not the lane's ask");
    assert.ok(h.has("asked")); assert.equal(h.logRows().find((r) => r.event === "asked").agent, "orchestrator");
    const lane = h.add("ses_lane", { agent: "impl-openai" }); await h.step(116000, "tool-calls", lane.sid);
    assert.equal(h.calls.synthetic.length, 2); assert.ok(/task as you were given it/.test(h.calls.synthetic[1].text), "a lane still gets the lane's ask");
    const other = h.add("ses_build", { parent: null, agent: "build" }); await h.step(130000, "tool-calls", other.sid);
    const child = h.add("ses_orchchild", { parent: "ses_chat", agent: "orchestrator" }); await h.step(130000, "tool-calls", child.sid);
    const council = h.add("ses_council", { agent: "council" }); await h.step(130000, "tool-calls", council.sid);
    assert.equal(h.calls.synthetic.length, 2, "root build chat, orchestrator child session and council stay out"); h.stop();
  },
  async "chat: the build is told to make the chat summary (with the caps), a lane's build is told --lane"() {
    const h = await harness({ chat_agents: ["orchestrator"], chat_message_chars: 3000, chat_user_chars: 9000 }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(116000, "tool-calls", c.sid); h.notes(c.sid, 0, 400); await h.step(117000, "tool-calls", c.sid);
    assert.equal(h.calls.compact.length, 1); const ev = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(ev);
    assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY");
    const line = h.buildArgs()[0]; assert.ok(/--chat /.test(line + " ") && /--user-message-chars 3000/.test(line) && /--user-chars 9000/.test(line) && !/--lane/.test(line), line);
    await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid }); assert.ok(h.has("rolled"));
    const lane = h.add("ses_lane", { agent: "impl-openai" }); await h.step(116000, "tool-calls", lane.sid); h.notes(lane.sid, 0, 400); await h.step(117000, "tool-calls", lane.sid);
    await h.hooks.compaction({ sessionID: lane.sid, agent: "impl-openai" });
    const laneLine = h.buildArgs()[1]; assert.ok(/--lane/.test(laneLine) && !/--chat/.test(laneLine), laneLine); h.stop();
  },
  async "chat: chat_ask_at moves the ask for a chat only; a value at or over hard_at, or not a number, is ignored with one log line"() {
    const h = await harness({ chat_agents: ["orchestrator"], chat_ask_at: 90000 }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(89000, "tool-calls", c.sid); assert.equal(h.calls.synthetic.length, 0); await h.step(91000, "tool-calls", c.sid); assert.equal(h.calls.synthetic.length, 1);
    const lane = h.add("ses_lane", { agent: "impl-openai" }); await h.step(100000, "tool-calls", lane.sid); assert.equal(h.calls.synthetic.length, 1, "a lane still asks at 115,000"); h.stop();
    const over = await harness({ chat_agents: ["orchestrator"], chat_ask_at: 170000 }); const o = over.add("ses_chat", { parent: null, agent: "orchestrator" });
    await over.step(116000, "tool-calls", o.sid); assert.equal(over.calls.synthetic.length, 1, "ask_at is used"); over.stop();
    const bad = await harness({ chat_agents: ["orchestrator"], chat_ask_at: "90000" }); const b = bad.add("ses_chat", { parent: null, agent: "orchestrator" });
    await bad.step(100000, "tool-calls", b.sid); assert.equal(bad.calls.synthetic.length, 0); assert.ok(bad.has("settings_invalid", /chat_ask_at/)); bad.stop();
    const list = await harness({ chat_agents: "orchestrator" }); await list.step(116000); assert.ok(list.has("settings_invalid", /chat_agents/)); list.stop();
  },
  async "chat: the ask goes out at the end of the answer too (finish stop), a lane's does not; the chat then rolls over like a lane"() {
    const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(120000, "stop", c.sid); assert.equal(h.calls.synthetic.length, 1, "asked at the end of the answer");
    const lane = h.add("ses_lane", { agent: "impl-openai" }); await h.step(120000, "stop", lane.sid); assert.equal(h.calls.synthetic.length, 1, "a lane's turn end asks nothing");
    h.notes(c.sid, 0, 400); await h.step(121000, "stop", c.sid);          // the answer to the ask: notes written, one short line
    assert.equal(h.calls.compact.length, 1, "the notes cover the context: the compaction is requested at once");
    const ev = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(ev); assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY");
    await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid }); assert.ok(h.has("rolled")); h.stop();
  },
  async "chat: OpenCode's own compaction of a chat gets the code summary when the notes are fresh, and a model summary when they are not"() {
    const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(129000, "tool-calls", c.sid);
    const stale = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(stale); assert.equal(stale.result, undefined); assert.ok(h.has("own_compaction", /left, no notes file/));
    h.notes(c.sid, 0, 400);
    const own = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(own); assert.equal(own.result && own.result.summary.trim(), "SUMMARY"); assert.ok(h.has("own_compaction", /supplied/)); h.stop();
  },
  async "chat: a subagent's report between the ask and the roll: before the notes it changes nothing, after the request a small one is covered, a big one falls back to a model summary (never a stale code summary)"() {
    const mk = async () => { const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" }); return { h, c, ev: () => ({ sessionID: c.sid, agent: "orchestrator" }) }; };
    const a = await mk();                                                        // the report arrives before the notes are written
    await a.h.step(116000, "tool-calls", a.c.sid); await a.h.step(140000, "stop", a.c.sid);
    assert.equal(a.h.calls.compact.length, 0); assert.equal(a.h.calls.synthetic.length, 1, "no second ask yet");
    a.h.notes(a.c.sid, 0, 400); await a.h.step(141000, "stop", a.c.sid); assert.equal(a.h.calls.compact.length, 1, "the notes step covers it"); a.h.stop();
    const b = await mk();                                                        // a small report between the request and the hook
    await b.h.step(116000, "tool-calls", b.c.sid); b.h.notes(b.c.sid, 0, 400); await b.h.step(117000, "tool-calls", b.c.sid); await b.h.step(120000, "stop", b.c.sid);
    const e1 = b.ev(); await b.h.hooks.compaction(e1); assert.equal(e1.result && e1.result.summary.trim(), "SUMMARY"); b.h.stop();
    const c = await mk();                                                        // a big one: the notes do not cover it, so no code summary
    await c.h.step(116000, "tool-calls", c.c.sid); c.h.notes(c.c.sid, 0, 400); await c.h.step(117000, "tool-calls", c.c.sid); await c.h.step(142000, "stop", c.c.sid);
    const e2 = c.ev(); await c.h.hooks.compaction(e2); assert.equal(e2.result, undefined); assert.ok(c.h.has("fell_back", /grew/));
    await c.h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.c.sid }); assert.ok(c.h.has("compacted")); assert.equal(c.h.calls.compact.length, 1, "no second request"); c.h.stop();
  },
  async "chat: a settings edit that takes the agent out of chat_agents stops the summary at once, and the chat is out of scope again"() {
    const k = await harness({ chat_agents: ["orchestrator"] }); const kc = k.add("ses_chat", { parent: null, agent: "orchestrator" });
    await k.step(129000, "tool-calls", kc.sid); k.notes(kc.sid, 0, 400);
    const control = { sessionID: kc.sid, agent: "orchestrator" }; await k.hooks.compaction(control); assert.equal(control.result && control.result.summary.trim(), "SUMMARY", "in scope before the edit"); k.stop();
    const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(129000, "tool-calls", c.sid); h.notes(c.sid, 0, 400);
    fs.writeFileSync(h.settingsFile, JSON.stringify({ agentgraph_bin: JSON.parse(fs.readFileSync(h.settingsFile, "utf8")).agentgraph_bin })); const f = Date.now() / 1000 + 5; fs.utimesSync(h.settingsFile, f, f);
    const ev = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(ev); assert.equal(ev.result, undefined); assert.deepEqual(h.buildArgs(), []); h.stop();
  },
  async "chat: the defaults in the code hold the chat settings (workers_only true, orchestrator in skip_agents, no chat listed)"() {
    const s = codeDefaults();
    assert.deepEqual(s.chat_agents, []); assert.equal(s.chat_ask_at, null); assert.ok(s.skip_agents.includes("orchestrator")); assert.equal(s.workers_only, true);
    assert.ok(s.chat_message_chars > 0 && s.chat_user_chars > s.chat_message_chars);
  },
  // ---- fix round (x1 review): floor for chat notes, one-off database failure, unseen_step ----
  async "chat: notes under the floor do not cover the context; the chat is asked again at the next step end with a line that says so, then rolls; a lane's short notes still roll"() {
    const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(116000, "tool-calls", c.sid); assert.equal(h.calls.synthetic.length, 1);
    assert.ok(!/too short/.test(h.calls.synthetic[0].text));
    h.notes(c.sid, 0, 40); await h.step(117000, "stop", c.sid);                       // "Notes saved." and little else
    assert.equal(h.calls.compact.length, 0, "no roll on thin notes"); assert.equal(h.calls.synthetic.length, 2, "asked again at once, not after reask_steps");
    assert.ok(/too short/.test(h.calls.synthetic[1].text) && /Write them again in full/.test(h.calls.synthetic[1].text));
    h.notes(c.sid, 0, 400); await h.step(118000, "stop", c.sid); assert.equal(h.calls.compact.length, 1, "full notes roll");
    const own = await harness({ chat_agents: ["orchestrator"] }); const o = own.add("ses_chat", { parent: null, agent: "orchestrator" });
    await own.step(129000, "tool-calls", o.sid); own.notes(o.sid, 0, 40); const ev = { sessionID: o.sid, agent: "orchestrator" }; await own.hooks.compaction(ev);
    assert.equal(ev.result, undefined, "thin notes: OpenCode's own compaction gets no code summary"); assert.ok(own.has("own_compaction", /left, no notes file/));
    const l = await harness({}); await l.step(116000); l.notes(); await l.step(117000); assert.equal(l.calls.compact.length, 1, "a lane's 5-byte notes still roll");
    l.stop(); own.stop(); h.stop();
  },
  async "chat: a build that cannot read the database (exit 5) is a one-off: that compaction gets a model summary and the chat is asked and rolled again later; exit 4 still leaves a session alone"() {
    const h = await harness({ chat_agents: ["orchestrator"] }, { build: "exit 5" }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(116000, "tool-calls", c.sid); h.notes(c.sid, 0, 400); await h.step(117000, "tool-calls", c.sid);
    const ev = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(ev);
    assert.equal(ev.result, undefined); assert.ok(h.has("fell_back", /one-off/)); assert.ok(!h.has("task_unreadable"));
    await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid });
    await h.step(30000, "stop", c.sid); await h.step(120000, "tool-calls", c.sid);
    assert.equal(h.calls.synthetic.length, 2, "asked again in the next cycle: not switched off for the life of the process"); h.stop();
    const g = await harness({ chat_agents: ["orchestrator"] }, { build: "exit 4" }); const d = g.add("ses_chat", { parent: null, agent: "orchestrator" });
    await g.step(116000, "tool-calls", d.sid); g.notes(d.sid, 0, 400); await g.step(117000, "tool-calls", d.sid); await g.hooks.compaction({ sessionID: d.sid, agent: "orchestrator" });
    assert.ok(g.has("task_unreadable")); g.stop();
  },
  async "chat: unseen_step is logged when a step that began after the request has not ended (its growth is not checked), and not otherwise; the same for OpenCode's own compaction"() {
    const mk = async () => { const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" }); return { h, c, ev: () => ({ sessionID: c.sid, agent: "orchestrator" }) }; };
    const row = (h, event) => h.logRows().find((r) => r.event === event);
    const a = await mk();                                             // requested, a step is running when the hook is called
    await a.h.step(116000, "tool-calls", a.c.sid); a.h.notes(a.c.sid, 0, 400); await a.h.step(117000, "tool-calls", a.c.sid);
    await sleep(5); await a.h.emit("session.step.started", { agent: "orchestrator", model: { id: "claude-sonnet-5-5" } }, { sid: a.c.sid });
    await a.h.hooks.compaction(a.ev()); assert.equal(row(a.h, "summary_supplied").unseen_step, true); a.h.stop();
    const b = await mk();                                             // requested, every step end seen
    await b.h.step(116000, "tool-calls", b.c.sid); b.h.notes(b.c.sid, 0, 400); await b.h.step(117000, "tool-calls", b.c.sid);
    await b.h.hooks.compaction(b.ev()); assert.equal(row(b.h, "summary_supplied").unseen_step, false); b.h.stop();
    const c = await mk();                                             // OpenCode's own compaction while a step runs, notes written inside it
    await c.h.step(129000, "tool-calls", c.c.sid); await sleep(5); await c.h.emit("session.step.started", { agent: "orchestrator", model: { id: "claude-sonnet-5-5" } }, { sid: c.c.sid });
    c.h.notes(c.c.sid, 0, 400); await c.h.hooks.compaction(c.ev()); assert.equal(row(c.h, "own_compaction").unseen_step, true); c.h.stop();
  },
  async "chat: one floor in the plugin and the build: notes over the length but naming fewer than 3 topics bring a re-ask, not a roll and not a model summary; the numbers and topic words equal the build's"() {
    const src = fs.readFileSync(path.join(__dirname, "..", "agentgraph", "handoff.py"), "utf8");
    const pyMin = Number(/CHAT_NOTES_MIN, REPORT_CHARS = (\d+)/.exec(src)[1]);
    const pyTopics = [...(/NOTE_TOPICS = \(([^\n]+)\)\n/.exec(src)[1]).matchAll(/\(([^()]*)\)/g)].map((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
    const js = fs.readFileSync(path.join(__dirname, "index.js"), "utf8");
    const jsMin = Number(/const CHAT_NOTES_FLOOR = (\d+);/.exec(js)[1]);
    const jsTopics = JSON.parse(/const NOTE_TOPICS = (\[\[.*\]\]);/.exec(js)[1]);
    assert.equal(pyMin, 300); assert.equal(jsMin, pyMin); assert.deepEqual(jsTopics, pyTopics);
    const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(116000, "tool-calls", c.sid); assert.equal(h.calls.synthetic.length, 1);
    h.notes(c.sid, 0, 400, "Notes saved. ".repeat(40) + " Objective: finish. Next steps: go."); await h.step(117000, "stop", c.sid);   // 400+ characters, only 2 topics
    assert.equal(h.calls.compact.length, 0); assert.equal(h.calls.synthetic.length, 2, "asked again at once"); assert.ok(/too short/.test(h.calls.synthetic[1].text));
    const ev = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(ev); assert.equal(ev.result, undefined);
    h.notes(c.sid, 0, 400); await h.step(118000, "stop", c.sid); assert.equal(h.calls.compact.length, 1, "notes with the topics roll");
    h.stop();
  },
  async "N3: a request is dropped by a reload and then gets no summary either"() {
    const d = await harness({}); await d.step(116000); d.notes(); await d.step(117000); assert.equal(d.calls.compact.length, 1);
    await sleep(10);
    const f = path.join(d.home, "state", `${d.sid}.json`); fs.writeFileSync(f, JSON.stringify({ lastRollover: Date.now(), steps: 9 }));   // another process rolled it over
    const event = await d.hook(); assert.equal(event.result, undefined); d.stop();
  },
  async "N4: council is skipped by default; the lead names that `handoff leads` prints are skipped too"() {
    const h = await harness({}, { leads: "echo Reviewer; echo team-lead; echo 'bad name!'" });
    const council = h.add("ses_c", { agent: "council" }), rev = h.add("ses_r", { agent: "reviewer" }), lead = h.add("ses_l", { agent: "team-lead" });
    for (const s of [council, rev, lead]) await h.step(120000, "tool-calls", s.sid);
    assert.equal(h.calls.synthetic.length, 0); await h.step(120000); assert.equal(h.calls.synthetic.length, 1, "an ordinary worker is still asked"); h.stop();
    const off = await harness({ skip_leads: false }, { leads: "echo reviewer" }); const r2 = off.add("ses_r", { agent: "reviewer" });
    await off.step(120000, "tool-calls", r2.sid); assert.equal(off.calls.synthetic.length, 1, "skip_leads false"); off.stop();
  },
  async "N4: when the leads cannot be read one line says so and the plugin still works"() {
    const h = await harness({}, { leads: "exit 1" }); await h.step(120000); await h.step(111000);
    assert.equal(h.logRows().filter((r) => r.event === "leads_unreadable").length, 1); assert.equal(h.calls.synthetic.length, 1);
    const o = h.add("ses_o", { agent: "orchestrator" }); await h.step(120000, "tool-calls", o.sid); assert.equal(h.calls.synthetic.length, 1, "skip_agents still applies"); h.stop();
  },
  async "N4: the leads are read once per process, not at events"() {
    const h = await harness({}, { leads: `echo x >> "${path.join(root, "leads-count")}"` });
    for (let i = 0; i < 4; i++) await h.step(110000 + i);
    assert.equal(fs.readFileSync(path.join(root, "leads-count"), "utf8").trim().split("\n").length, 1); h.stop();
  },
  async "N5: notes_dir outside .opencode/ falls back to the default with one log line, and no .gitignore lands elsewhere"() {
    for (const bad of [".", "src", "notes", ".opencode", "./", "../x", ".opencode/../src", "/tmp/.opencode/x", 5, null]) {
      const h = await harness({ notes_dir: bad }); await h.step(120000);
      assert.equal(h.logRows().filter((r) => r.event === "settings_invalid" && /notes_dir/.test(r.reason)).length, 1, String(bad));
      assert.ok(!fs.existsSync(path.join(h.work, ".gitignore")), "no .gitignore at the work folder: " + bad);
      assert.ok(!fs.existsSync(path.join(h.work, "src")));
      assert.equal(fs.readFileSync(path.join(h.work, ".opencode", "handoff", ".gitignore"), "utf8"), "*\n");
      assert.ok(h.calls.synthetic[0].text.includes(path.join(h.work, ".opencode", "handoff", `${h.sid}.md`))); h.stop();
    }
  },
  async "N5: a folder under .opencode/ works, and the build is given the same relative folder"() {
    const h = await harness({ notes_dir: ".opencode\\mine/deep" }); await h.step(120000);
    const folder = path.join(h.work, ".opencode", "mine", "deep");
    assert.ok(h.calls.synthetic[0].text.includes(path.join(folder, `${h.sid}.md`)));
    assert.equal(fs.readFileSync(path.join(folder, ".gitignore"), "utf8"), "*\n"); assert.ok(!fs.existsSync(path.join(h.work, ".opencode", "handoff")));
    h.notes(h.sid, 0, 5, null, path.join(folder, `${h.sid}.md`)); await h.step(117000);   // the helper gives the notes a later millisecond than the events around them
    assert.equal(h.calls.compact.length, 1); await h.hook(); assert.match(h.buildArgs()[0], /--notes-dir \.opencode\/mine\/deep /); assert.ok(!h.has("settings_invalid")); h.stop();
  },
  async "N6a: the patience limit clears the request while the hook builds: the rollover is still logged truthfully"() {
    const h = await harness({ compaction_patience_ms: 200, build_timeout_ms: 5000 }, { build: "sleep 1; echo SUMMARY" });
    await h.step(116000); h.notes(); await h.step(117000); assert.equal(h.calls.compact.length, 1);
    const pending = h.hook(); await sleep(400); await h.step(117000);         // patience (200 ms) is over: s.rolling is cleared mid-build
    assert.ok(h.has("compaction_failed", /did not end in time/));
    const event = await pending;
    assert.equal(event.result && event.result.summary.trim(), "SUMMARY"); assert.ok(h.has("summary_supplied"));
    assert.ok(!h.logRows().some((r) => r.event === "error"), JSON.stringify(h.logRows().filter((r) => r.event === "error")));
    await h.emit("session.compaction.ended", { reason: "manual" }); assert.ok(h.has("rolled"), "a rollover that happened is logged as one"); h.stop();
  },
  async "N6b: a decision log over 5 MB is cut to its last 1 MB at start, on a whole line"() {
    const dir = path.join(root, "bigLog"), home = path.join(dir, "home"); fs.mkdirSync(home, { recursive: true });
    const line = JSON.stringify({ t: 1, session: "ses_x", event: "asked", reason: "x".repeat(80) }) + "\n";
    fs.writeFileSync(path.join(home, "rollover.log"), line.repeat(Math.ceil(5.5 * 1024 * 1024 / line.length)) + JSON.stringify({ t: 2, event: "last" }) + "\n");
    const h = await harness({}, { from: { dir, main: { sid: "ses_big", work: path.join(dir, "w") } } });
    const size = fs.statSync(path.join(home, "rollover.log")).size; assert.ok(size < 1100000 && size > 900000, String(size));
    const rows = h.logRows(); assert.equal(rows[0].event, "asked"); assert.ok(rows.some((r) => r.event === "last")); assert.equal(rows[rows.length - 1].event, "log_cut");
    h.stop();
    const small = await harness({}); await small.step(120000); const before = fs.statSync(path.join(small.home, "rollover.log")).size;
    small.stop(); assert.ok(before < 5000, "a small log is left alone"); assert.ok(!small.has("log_cut"));
  },
  async "the 24 hour memory sweep drops an idle session, keeps a busy one, and the state comes back from its file"() {
    const h = await harness({}); const b = h.add("ses_busy");
    await h.step(100000); await h.step(101000);
    const real = Date.now; Date.now = () => real() + 25 * 3600 * 1000;       // the clock, a day on
    try { await h.step(100000, "tool-calls", b.sid); h.dispose.sweep(); } finally { Date.now = real; }
    const gets = (sid) => h.calls.get.filter((x) => x === sid).length;
    assert.equal(gets(h.sid), 1); assert.equal(gets(b.sid), 1);
    await h.step(102000); await h.step(100500, "tool-calls", b.sid);
    assert.equal(gets(h.sid), 2, "the idle session was dropped from memory and looked up again"); assert.equal(gets(b.sid), 1, "the busy one was kept");
    assert.equal(h.state().steps, 3, "its saved state was read back, not lost"); h.stop();
  },
  // ---- subtask boundary: notes with a marker roll the lane over below ask_at, from boundary_min ----
  async "boundary: fresh covering notes with the marker roll at or above boundary_min, with no ask"() {
    const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete\nNext: docs\n"); await h.step(36000);
    assert.equal(h.calls.compact.length, 1); assert.equal(h.calls.synthetic.length, 0, "no ask: the notes were already there");
    assert.ok(h.has("roll_requested", /^boundary 36000$/));
    const event = await h.hook(); assert.equal(event.result && event.result.summary.trim(), "SUMMARY"); assert.ok(h.has("summary_supplied"));
    await h.emit("session.compaction.ended", { reason: "manual", text: "x" }); assert.ok(h.has("rolled")); h.stop();
  },
  async "boundary: the other marker form, any case, and the line must stand alone"() {
    const a = await harness({}); await a.step(30000); a.notes(a.sid, 0, 5, "x\n  <!-- rollover:boundary -->  \ny"); await a.step(40000); assert.equal(a.calls.compact.length, 1); a.stop();
    const b = await harness({}); await b.step(30000); b.notes(b.sid, 0, 5, "Done: the limiter.\nBOUNDARY: Subtask Complete."); await b.step(40000); assert.equal(b.calls.compact.length, 1); b.stop();
    const c = await harness({}); await c.step(30000); c.notes(c.sid, 0, 5, "I think the boundary: subtask complete line is next, not yet"); await c.step(40000);
    assert.equal(c.calls.compact.length, 0, "a sentence that merely contains the words is not a marker"); c.stop();
  },
  async "boundary: below boundary_min the marker rolls nothing"() {
    const h = await harness({}); await h.step(25000); h.notes(h.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await h.step(30000); await h.step(34999);
    assert.equal(h.calls.compact.length, 0, "the notes cover the context but it is under boundary_min"); assert.equal(h.calls.synthetic.length, 0);
    await h.step(35000); assert.equal(h.calls.compact.length, 1, "the same notes roll at the first step end at boundary_min while they still cover the context"); h.stop();
  },
  async "boundary: notes without the marker follow ask_at unchanged"() {
    const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, "Done: the limiter.\nNext: docs"); await h.step(36000); await h.step(40000); await h.step(100000);
    assert.equal(h.calls.compact.length, 0); assert.equal(h.calls.synthetic.length, 0);
    await h.step(115000); assert.equal(h.calls.synthetic.length, 1, "asked at ask_at as before"); h.stop();
    const f = await harness({}); await f.step(100000); f.notes(f.sid, 0, 5, "Done"); await f.step(110000); assert.equal(f.calls.compact.length, 0);
    await f.step(116000); assert.equal(f.calls.compact.length, 1, "covering notes roll at ask_at as before"); f.stop();
  },
  async "boundary: a marker in notes that do not cover the context, or that are older than the last rollover, rolls nothing"() {
    const g = await harness({}); await g.step(30000); g.notes(g.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await g.step(33000); await g.step(50000);
    assert.equal(g.calls.compact.length, 0, "the notes were 17,000 tokens behind the step that crossed boundary_min"); g.stop();
    const r = await harness({}); await r.step(30000); r.notes(r.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await r.step(36000); await r.hook(); await r.emit("session.compaction.ended", { reason: "manual", text: "x" });
    await r.step(37000); await r.step(45000); assert.equal(r.calls.compact.length, 1, "the old marker does not roll the lane a second time"); r.stop();
  },
  async "boundary: a marker is read once per version of the notes and rewriting the notes without it stops it"() {
    const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); h.notes(h.sid, 0, 5, "Done: more, no marker now"); await h.step(36000);
    assert.equal(h.calls.compact.length, 0); h.stop();
  },
  async "boundary: boundary_min 0 turns it off; a bad value is the default with one log line; ask_at still decides"() {
    const off = await harness({ boundary_min: 0 }); await off.step(30000); off.notes(off.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await off.step(40000); assert.equal(off.calls.compact.length, 0); off.stop();
    const bad = await harness({ boundary_min: "5000" }); await bad.step(30000); bad.notes(bad.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await bad.step(36000);
    assert.equal(bad.calls.compact.length, 1, "35,000 is the default"); assert.ok(bad.has("settings_invalid", /boundary_min/)); bad.stop();
    const own = await harness({ boundary_min: 50000 }); await own.step(40000); own.notes(own.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await own.step(45000); assert.equal(own.calls.compact.length, 0);
    await own.step(50000); assert.equal(own.calls.compact.length, 1); own.stop();
  },
  async "boundary: the family override moves it; a boundary_min at or over ask_at changes nothing"() {
    const f = await harness({ families: { opus: { boundary_min: 25000 } } }); await f.emit("session.step.started", { agent: "impl-openai", model: { id: "claude-opus-5" } });
    await f.step(20000); f.notes(f.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await f.step(26000); assert.equal(f.calls.compact.length, 1); f.stop();
    const o = await harness({ boundary_min: 200000 }); await o.step(30000); o.notes(o.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await o.step(110000); await o.step(116000);
    assert.equal(o.calls.compact.length, 1, "the ordinary roll at ask_at"); assert.ok(o.has("roll_requested", /^context 116000$/)); o.stop();
  },
  async "boundary: a root chat of chat_agents is not rolled by the marker"() {
    const h = await harness({ chat_agents: ["orchestrator"] }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(30000, "stop", c.sid); h.notes(c.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await h.step(40000, "stop", c.sid); assert.equal(h.calls.compact.length, 0); h.stop();
  },
  async "boundary: while a compaction is pending, or after failures wait, the marker adds no second request"() {
    const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, "Done: the limiter.\nBoundary: subtask complete"); await h.step(36000); await h.step(37000); await h.step(38000);
    assert.equal(h.calls.compact.length, 1); h.stop();
  },
  async "boundary: notes that hold only the marker roll nothing (build would exit 3); once something is written beside it, they do"() {
    for (const body of ["Boundary: subtask complete", "<!-- rollover:boundary -->\n\n  \n", "Boundary: subtask complete\n<!-- rollover:boundary -->\n"]) {
      const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, body); await h.step(36000); await h.step(40000);
      assert.equal(h.calls.compact.length, 0, JSON.stringify(body)); assert.equal(h.calls.synthetic.length, 0); h.stop();
    }
    const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, "Boundary: subtask complete"); await h.step(36000); assert.equal(h.calls.compact.length, 0);
    h.notes(h.sid, 0, 5, "Boundary: subtask complete\nNext: the docs subtask."); await h.step(37000); assert.equal(h.calls.compact.length, 1); h.stop();
  },
  async "boundary: a marker that has rolled the lane never rolls it again when notes are only added to; a new marker does; nothing in the notes file is changed"() {
    const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, "Done: part 1.\nBoundary: subtask complete\n");
    await h.step(36000); assert.equal(h.calls.compact.length, 1); await h.hook(); await h.emit("session.compaction.ended", { reason: "manual", text: "x" });
    assert.equal(fs.readFileSync(h.notesPath(), "utf8"), "Done: part 1.\nBoundary: subtask complete\n", "the file is left alone (no write that could race the lane)");
    assert.equal(h.state().rolledMark.length, 40, "the rolled marker is saved");
    // the lane adds to its notes below the old marker (and the context is again in the window): the old marker is not armed again
    await h.step(5000); h.notes(h.sid, 0, 5, "Done: part 1.\nBoundary: subtask complete\n\nNext: part 2 is half done.\n"); await h.step(40000); await h.step(41000);
    assert.equal(h.calls.compact.length, 1, "no second roll on the same marker");
    // ... but a marker for a new subtask, appended below, is a new mark
    h.notes(h.sid, 0, 5, "Done: part 1.\nBoundary: subtask complete\n\nNext: part 2.\nDone: part 2.\nBoundary: subtask complete\n"); await h.step(42000);
    assert.equal(h.calls.compact.length, 2, "the new marker rolls"); h.stop();
    // the notes rewritten from scratch with a fresh marker are a new mark too
    const r = await harness({}); await r.step(30000); r.notes(r.sid, 0, 5, "Done: a.\nBoundary: subtask complete"); await r.step(36000); await r.hook(); await r.emit("session.compaction.ended", { reason: "manual", text: "x" });
    await r.step(5000); r.notes(r.sid, 0, 5, "Done: b, something else.\nBoundary: subtask complete"); await r.step(40000); assert.equal(r.calls.compact.length, 2); r.stop();
  },
  async "boundary: the rolled marker survives a restart of OpenCode; a compaction that failed leaves the marker armed"() {
    const h = await harness({}); await h.step(30000); h.notes(h.sid, 0, 5, "Done: a.\nBoundary: subtask complete"); await h.step(36000); await h.hook(); await h.emit("session.compaction.ended", { reason: "manual", text: "x" }); h.stop();
    const again = await harness({}, { from: h }); await again.step(5000); again.notes(again.sid, 0, 5, "Done: a.\nBoundary: subtask complete\nMore."); await again.step(40000); await again.step(41000);
    assert.equal(again.calls.compact.length, 0, "a restart does not re-arm it"); again.stop();
    const f = await harness({}); await f.step(30000); f.notes(f.sid, 0, 5, "Done: a.\nBoundary: subtask complete"); await f.step(36000); assert.equal(f.calls.compact.length, 1);
    await f.emit("session.compaction.failed", { error: { type: "X" } }); assert.equal(f.state().rolledMark, null, "nothing was rolled, nothing is remembered"); f.stop();
  },
  async "boundary: boundary_min must be 0 or at least 20,000: 1 to 19,999, negative, a string and a fraction give the default and one log line"() {
    for (const bad of [1, 5000, 19999, -1, "35000", 19999.5, null, true]) {
      const h = await harness({ boundary_min: bad }); await h.step(30000); h.notes(h.sid, 0, 5, "Done: a.\nBoundary: subtask complete"); await h.step(36000);
      assert.equal(h.calls.compact.length, 1, "the default 35,000 applies for " + JSON.stringify(bad)); assert.ok(h.has("settings_invalid", /boundary_min: must be 0 \(off\) or a number from 20000/), JSON.stringify(bad)); h.stop();
    }
    for (const good of [20000, 35000, 5e6]) { const h = await harness({ boundary_min: good }); await h.step(10); assert.ok(!h.has("settings_invalid"), String(good)); h.stop(); }
    const f = await harness({ families: { opus: { boundary_min: 100 } } }); await f.emit("session.step.started", { agent: "impl-openai", model: { id: "claude-opus-5" } }); await f.step(30000);
    assert.ok(f.has("settings_invalid", /families\.opus\.boundary_min/)); f.stop();
  },
  async "boundary: the default boundary_min is 35,000"() {
    const s = codeDefaults(); assert.equal(s.boundary_min, 35000); assert.ok(s.boundary_min < s.ask_at);
  },
  async "a torn or empty state file is ignored and replaced by a whole one"() {
    for (const torn of ['{"lastEnd": 12, "notesC', "", "[1,2", "null"]) {
      const dir = path.join(root, "torn" + n++), home = path.join(dir, "home"); fs.mkdirSync(path.join(home, "state"), { recursive: true });
      fs.writeFileSync(path.join(home, "state", "ses_torn.json"), torn);
      const h = await harness({}, { from: { dir, main: { sid: "ses_torn", work: path.join(dir, "w") } } });
      await h.step(120000); await h.step(111000);
      assert.equal(h.calls.synthetic.length, 1, JSON.stringify(torn)); assert.ok(!h.logRows().some((r) => r.event === "error"));
      assert.equal(h.state().steps, 2); assert.deepEqual(fs.readdirSync(path.join(home, "state")), ["ses_torn.json"]); h.stop();
    }
  },
  async "a notes file older than the last rollover is not coverage, even when the saved state says it covers"() {
    const h = await harness({}); await h.roll(); h.stop();                           // a rollover: lastRollover is now
    const f = path.join(h.home, "state", `${h.sid}.json`); const v = JSON.parse(fs.readFileSync(f, "utf8"));
    fs.writeFileSync(f, JSON.stringify({ ...v, notesCtx: 100000, notesMtime: v.lastRollover - 5000, steps: 3 }));   // as if reset forgot the notes
    const again = await harness({}, { from: h }); await again.step(125000);
    assert.equal(again.calls.compact.length, 0); assert.ok(again.calls.synthetic.length >= 1, "asked for new notes instead"); again.stop();
  },

  // ---- one OpenCode process, several open locations: every instance gets every session's events (the double ask and double compaction seen live) ----
  async "locations: of the instances that all get a session's events, only the session's own location asks, compacts, answers the hook and writes state"() {
    const own = await harness({}, { location: "main" });
    const other1 = await harness({}, { from: own, location: path.join(own.dir, "elsewhere-1") });
    const other2 = await harness({}, { from: own, location: path.join(own.dir, "elsewhere-2") });
    const otherWs = await harness({}, { from: own, location: { directory: own.work, workspaceID: "wrk_other" } });   // the same folder, another workspace
    const all = [own, other1, other2, otherWs];
    for (const h of all) h.add(own.sid, { folder: own.work, workspace: "wrk_main" });
    await broadcast(all, "session.step.ended", stepData(116000));
    assert.deepEqual(all.map((h) => h.calls.synthetic.length), [1, 0, 0, 0], "one ask, from the session's own location");
    own.notes();
    await broadcast(all, "session.step.ended", stepData(117000));
    assert.deepEqual(all.map((h) => h.calls.compact.length), [1, 0, 0, 0], "one compaction request");
    const answers = [];
    for (const h of all) answers.push((await h.hook()).result);
    assert.deepEqual(answers.map((r) => r && r.summary.trim()), ["SUMMARY", undefined, undefined, undefined], "only the own instance answers the hook");
    await broadcast(all, "session.compaction.ended", { reason: "manual" });
    const rows = own.logRows();
    assert.equal(rows.filter((r) => r.event === "state_reloaded").length, 0, "no other instance wrote the session's state");
    assert.equal(rows.filter((r) => r.event === "asked").length, 1); assert.equal(rows.filter((r) => r.event === "rolled").length, 1);
    assert.ok(!rows.some((r) => r.event === "own_compaction" || r.event === "compaction_failed"), JSON.stringify(rows.map((r) => r.event)));
    assert.deepEqual(fs.readdirSync(path.join(own.home, "state")), [`${own.sid}.json`]);
    assert.equal(own.state().rollingAt, 0); assert.ok(own.state().lastRollover > 0);
    for (const h of all) h.stop();
  },
  async "locations: the location folder is compared in one form (trailing separator; on Windows any case)"() {
    const dir = path.join(root, "loc" + n++), work = path.join(dir, "w");
    const h = await harness({}, { from: { dir, main: { sid: "ses_loc", work } }, location: work + path.sep });
    await h.step(116000); assert.equal(h.calls.synthetic.length, 1, "a trailing separator is the same folder"); h.stop();
    if (process.platform === "win32") {       // native Windows, or ROLLOVER_TEST_PYTHON_FAKES=1
      const d2 = path.join(root, "loc" + n++), w2 = path.join(d2, "w");
      const g = await harness({}, { from: { dir: d2, main: { sid: "ses_loc2", work: w2 } }, location: path.join(d2, "W") });
      await g.step(116000); assert.equal(g.calls.synthetic.length, 1, "another case is the same folder on Windows"); g.stop();
    }
  },
  async "locations: a second setup for the same location without dispose replaces the first: one ask, one compaction, one hook answer"() {
    const first = await harness({}, { location: "main" });
    const second = await harness({}, { from: first, location: "main" });   // a plugin reload: the first instance was never disposed
    const both = [first, second];
    await broadcast(both, "session.step.ended", stepData(116000));
    assert.deepEqual(both.map((h) => h.calls.synthetic.length), [0, 1], "one ask, from the new instance");
    second.notes();
    await broadcast(both, "session.step.ended", stepData(117000));
    assert.deepEqual(both.map((h) => h.calls.compact.length), [0, 1], "one compaction request");
    assert.equal((await first.hook()).result, undefined, "the replaced instance's hook answers nothing");
    assert.equal((await second.hook()).result.summary.trim(), "SUMMARY");
    assert.ok(second.has("instance_replaced")); assert.ok(!second.has("state_reloaded"));
    first.stop(); assert.ok([...registryOf().values()].includes(second.dispose), "the replaced instance's dispose leaves the new one registered");
    second.stop(); assert.ok(![...registryOf().values()].includes(second.dispose), "dispose removes it");
  },
  async "dispose: an event already queued when the instance stops asks nothing and requests nothing (a slow session lookup in flight)"() {
    const h = await harness({}, { getDelay: { ses_slowD: 300 } }); const d = h.add("ses_slowD");
    h.emit("session.step.ended", stepData(130000), { sid: d.sid, wait: 0 });   // over ask_at: would ask
    await sleep(30); h.stop(); await sleep(400); await h.dispose.idle();
    assert.equal(h.calls.get.filter((x) => x === d.sid).length, 1, "the lookup was in flight");
    assert.equal(h.calls.synthetic.length, 0); assert.ok(!h.has("asked")); assert.equal(h.state(d.sid), null, "no state written either");
    // the same for a compaction: saved notes that cover the context, then a stopped instance with the lookup in flight
    const a = await harness({}); await a.step(100000); a.notes(); await a.step(106000); a.stop();
    const b = await harness({}, { from: a, getDelay: { [a.sid]: 300 } });
    b.emit("session.step.ended", stepData(116000), { wait: 0 });                // covered at ask_at: would compact
    await sleep(30); b.stop(); await sleep(400); await b.dispose.idle();
    assert.equal(b.calls.compact.length, 0); assert.ok(!b.has("roll_requested")); assert.equal(b.state().rollingAt || 0, 0);
  },
  async "dispose: a hook call in flight when the instance stops (or is replaced) supplies no summary"() {
    const h = await harness({}, { build: "sleep 0.5; echo SUMMARY" }); await h.step(116000); h.notes(); await h.step(117000);
    assert.equal(h.calls.compact.length, 1);
    const event = { sessionID: h.sid, agent: "impl-openai" }; const p = h.hooks.compaction(event);
    await sleep(100); h.stop(); await p;
    assert.equal(event.result, undefined); assert.ok(!h.has("summary_supplied"));
    const first = await harness({}, { build: "sleep 0.5; echo SUMMARY", location: "main" });
    await first.step(116000); first.notes(); await first.step(117000); assert.equal(first.calls.compact.length, 1);
    const ev2 = { sessionID: first.sid, agent: "impl-openai" }; const p2 = first.hooks.compaction(ev2);
    await sleep(100); const second = await harness({}, { from: first, build: "sleep 0.5; echo SUMMARY", location: "main" }); await p2;   // a reload replaces the first meanwhile
    assert.equal(ev2.result, undefined, "the replaced instance does not answer"); assert.ok(second.has("instance_replaced")); second.stop();
  },
  async "locations: session.deleted removes the state file only in the session's own location"() {
    const own = await harness({}, { location: "main" });
    const other = await harness({}, { from: own, location: path.join(own.dir, "elsewhere") });
    await broadcast([own, other], "session.step.ended", stepData(120000));     // both have looked the session up; only one owns it
    const file = path.join(own.home, "state", `${own.sid}.json`); assert.ok(fs.existsSync(file));
    await other.emit("session.deleted", {}, { sid: own.sid });
    assert.ok(fs.existsSync(file), "another location's instance leaves the state file alone");
    await own.emit("session.deleted", {}, { sid: own.sid });
    assert.ok(!fs.existsSync(file), "the own location removes it"); own.stop(); other.stop();
  },
  async "processes: a pending ask and a pending compaction request are written before they are sent; the other process neither asks nor compacts again"() {
    const a = await harness({}, { delays: { synthetic: 300 } });
    const b = await harness({}, { from: a });            // another process on the same state folder (no location: no instance is replaced)
    a.emit("session.step.ended", stepData(116000), { wait: 0 });
    for (let i = 0; i < 400 && !a.calls.synthetic.length; i += 1) await sleep(5);
    assert.equal(a.calls.synthetic.length, 1); assert.ok(a.state() && a.state().asked, "the ask is saved while it is still being sent");
    await b.step(116000);
    assert.equal(b.calls.synthetic.length, 0, "B sees A's ask and does not ask again");
    await a.dispose.idle();
    a.notes(); await a.step(117000); assert.equal(a.calls.compact.length, 1); assert.ok(a.state().rollingAt > 0, "the request is saved");
    await b.step(117000);
    assert.equal(b.calls.compact.length, 0, "B sees A's pending request and does not compact again"); assert.equal(b.calls.synthetic.length, 0);
    assert.equal((await a.hook()).result.summary.trim(), "SUMMARY", "A's own request survives the reload of B's write");
    await a.emit("session.compaction.ended", { reason: "manual" }); assert.equal(a.state().rollingAt, 0, "cleared when the compaction ends");
    a.stop(); b.stop();
    // another process's request blocks only for compaction_patience_ms
    const p = await harness({ compaction_patience_ms: 200 }); const q = await harness({ compaction_patience_ms: 200 }, { from: p });
    await p.step(100000); p.notes(); await p.step(116000); assert.equal(p.calls.compact.length, 1);
    await q.step(116500); assert.equal(q.calls.compact.length, 0, "pending in the other process");
    await sleep(300); await q.step(117000); assert.equal(q.calls.compact.length, 1, "past compaction_patience_ms it no longer blocks");
    p.stop(); q.stop();
  },
  async "compaction.unavailable right after a rollover is skipped (no failure, no waiting); anywhere else it still backs off"() {
    const h = await harness({}); await h.roll();
    await h.emit("session.compaction.failed", { error: { type: "compaction.unavailable" } });
    assert.ok(h.has("compaction_skipped", /right after rollover \(nothing to compact yet\)/)); assert.ok(!h.has("compaction_failed"));
    const st = h.state(); assert.equal(st.failures, 0); assert.equal(st.waitSteps, 0); assert.equal(st.givenUp, false); assert.equal(st.rollingAt, 0);
    await h.step(116000); assert.equal(h.calls.synthetic.length, 2, "the next cycle is not held back"); h.stop();
    const g = await harness({}); await g.step(50000);                        // no rollover yet
    await g.emit("session.compaction.failed", { error: { type: "compaction.unavailable" } });
    assert.equal(g.state().failures, 1); assert.equal(g.state().waitSteps, 5); assert.ok(!g.has("compaction_skipped")); g.stop();
    const a = await harness({}); await a.roll(); await a.step(20000);         // a step has ended since the rollover
    await a.emit("session.compaction.failed", { error: { type: "compaction.unavailable" } });
    assert.equal(a.state().failures, 1); assert.ok(!a.has("compaction_skipped")); a.stop();
    const c = await harness({ compaction_patience_ms: 200 }); await c.roll(); await sleep(300);   // too long after the rollover
    await c.emit("session.compaction.failed", { error: { type: "compaction.unavailable" } });
    assert.equal(c.state().failures, 1); assert.ok(!c.has("compaction_skipped")); c.stop();
  },
  async "ask_at 150,000 with hard_at 600,000 and chat_ask_at 550,000: lanes roll at 150k, a listed root chat at 550k, an unlisted one never; the code's defaults are 150,000 and 600,000"() {
    const s = codeDefaults();
    assert.equal(s.ask_at, 150000); assert.equal(s.hard_at, 600000); assert.ok(s.boundary_min < s.ask_at);
    const h = await harness({ ask_at: 150000, hard_at: 600000, chat_agents: ["orchestrator"], chat_ask_at: 550000 });
    const c = h.add("ses_chat", { parent: null, agent: "orchestrator" }), chat = (x) => x.sessionID === c.sid;
    await h.step(149999); assert.equal(h.calls.synthetic.length, 0);
    await h.step(150000); assert.equal(h.calls.synthetic.length, 1, "the lane is asked at 150k");
    h.notes(); await h.step(151000); assert.equal(h.calls.compact.length, 1, "and rolled at 150k");
    await h.step(150000, "tool-calls", c.sid); await h.step(549999, "tool-calls", c.sid);
    assert.equal(h.calls.synthetic.filter(chat).length, 0, "the chat is not asked below 550k");
    await h.step(550000, "tool-calls", c.sid); assert.equal(h.calls.synthetic.filter(chat).length, 1, "the chat is asked at 550k");
    h.notes(c.sid, 0, 400); await h.step(551000, "tool-calls", c.sid);
    assert.equal(h.calls.compact.filter(chat).length, 1, "and rolled at 550k"); h.stop();
    const r = await harness({ ask_at: 150000, hard_at: 600000, chat_ask_at: 550000 }); const o = r.add("ses_root", { parent: null, agent: "orchestrator" });
    await r.step(560000, "tool-calls", o.sid); await r.step(610000, "tool-calls", o.sid);
    assert.equal(r.calls.synthetic.length, 0); assert.equal(r.calls.compact.length, 0); assert.equal(r.state(o.sid), null, "chat_agents empty: a root chat is never touched"); r.stop();
  },  // ---- task-close rollover: a listed chat whose `agentgraph record` stored a passed run (it leaves a marker file) rolls over below ask_at ----
  async "task close: a listed chat that records a task is asked below ask_at and rolls over once its notes cover the context (one ask, one compaction, the chat summary)"() {
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" }), chat = (x) => x.sessionID === c.sid;
    await h.step(140000, "tool-calls", c.sid); assert.equal(h.calls.synthetic.length, 0, "below ask_at: no ask");
    h.close(c.sid); assert.ok(!h.has("task_closed"), "the marker is read at the next step end, not before");
    await h.step(150000, "stop", c.sid);
    assert.ok(h.has("task_closed")); assert.ok(h.state(c.sid).taskClosedAt > 0, "the pending close is saved as a time");
    assert.ok(!fs.existsSync(h.markerPath(c.sid)), "the marker is removed once read");
    assert.equal(h.calls.synthetic.filter(chat).length, 1, "the chat ask goes out at that step end");
    const text = h.calls.synthetic[0].text;
    assert.ok(/task was just recorded as closed/.test(text) && /user's own messages/.test(text) && text.includes("ses_chat.md"), "the chat ask, with the task-close lead");
    await h.step(152000, "stop", c.sid); assert.equal(h.calls.synthetic.length, 1, "not asked again at once (the task-close budget holds)");
    h.notes(c.sid, 0, 400); await h.step(153000, "stop", c.sid);
    assert.equal(h.calls.compact.filter(chat).length, 1, "the notes cover the context: one compaction"); assert.ok(h.has("roll_requested", /task closed/));
    const ev = { sessionID: c.sid, agent: "orchestrator" }; await h.hooks.compaction(ev);
    assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY"); assert.ok(/--chat /.test(h.buildArgs()[0] + " "), h.buildArgs()[0]);
    await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid }); assert.ok(h.has("rolled"));
    assert.equal(h.state(c.sid).taskClosedAt, 0, "cleared by the rollover");
    for (const ctx of [120000, 160000, 200000]) await h.step(ctx, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 1); assert.equal(h.calls.compact.length, 1, "nothing more until the next close (or ask_at)"); h.stop();
  },
  async "task close: a real `agentgraph record` in the chat's shell (OPENCODE_SESSION_ID set) leaves the marker the plugin reads; a skipped or abandoned task, or no session id, leaves none"() {
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(140000, "tool-calls", c.sid);
    const closed = path.join(h.home, "closed");
    if (PY_FAKES) h.close(c.sid);      // the Windows-style run has no real ledger to call: the marker as the ledger writes it
    else {
      const graphs = path.join(h.dir, "graph"); fs.mkdirSync(graphs, { recursive: true });
      const graph = (status) => fs.writeFileSync(path.join(graphs, "demo.json"), JSON.stringify({ task: "demo", goal: "Deliver the change", status, created: 1, updated: 2,
        objectives: [{ id: "o1", text: "One objective", nodes: ["n1"] }],
        nodes: [{ id: "n1", type: "implement", agent: "fixer", goal: "Make a change", status: "passed", attempts: 1, done_when: "Tests pass", evidence: "Tests passed" }] }));
      let k = 0;     // a ledger of its own for every run, so each one stores its run
      const record = (extra, env) => {
        k += 1;
        const args = ["-m", "agentgraph.ledger", "record", "--home", path.join(h.dir, "ledger" + k), "--dir", graphs, "--db", path.join(h.dir, "missing.sqlite"), ...extra];
        const r = cp.spawnSync(findPython(), args, { cwd: path.join(__dirname, ".."), env, encoding: "utf8", timeout: 60000, windowsHide: true });
        assert.equal(r.status, 0, r.stderr); return r.stdout;
      };
      const chatEnv = { ...process.env, OPENCODE_SESSION_ID: c.sid, AGENTGRAPH_ROLLOVER_HOME: h.home };
      const noSession = { ...chatEnv }; delete noSession.OPENCODE_SESSION_ID;
      const none = () => !fs.existsSync(closed) || fs.readdirSync(closed).length === 0;
      graph("running");
      assert.match(record([], chatEnv), /skipped demo/); assert.ok(none(), "a skipped task: no marker");
      record(["--abandoned", "--task", "demo"], chatEnv); assert.ok(none(), "an abandoned task: no marker");
      graph("passed");
      assert.match(record([], noSession), /^recorded demo:/m); assert.ok(none(), "no session id: no marker");
      assert.match(record([], chatEnv), /^recorded demo:/m);
      assert.deepEqual(fs.readdirSync(closed), ["ses_chat.json"]);
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(h.markerPath(c.sid), "utf8"))), ["t"], "a time and nothing else");
    }
    await h.step(141000, "stop", c.sid);
    assert.ok(h.has("task_closed")); assert.equal(h.calls.synthetic.length, 1); assert.match(h.calls.synthetic[0].text, /task was just recorded as closed/);
    assert.ok(!fs.existsSync(h.markerPath(c.sid))); h.stop();
  },
  async "task close: the marker folder ignores state_dir: with state_dir set the marker is read from <data home>/agentgraph/rollover/closed, where a real `agentgraph record` writes it, and a marker under state_dir is never read"() {
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    const xdg = path.join(h.dir, "xdg"), ruleHome = path.join(xdg, "agentgraph", "rollover"), marker = path.join(ruleHome, "closed", `${c.sid}.json`);
    fs.writeFileSync(h.settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(h.settingsFile, "utf8")), state_dir: h.home }));
    const later = Date.now() / 1000 + 5; fs.utimesSync(h.settingsFile, later, later);
    const had = process.env.AGENTGRAPH_ROLLOVER_HOME;
    process.env.XDG_DATA_HOME = xdg; delete process.env.AGENTGRAPH_ROLLOVER_HOME;    // a data home of this test's own: the real one is never touched
    try {
      await h.step(140000, "tool-calls", c.sid); assert.ok(h.state(c.sid), "the state goes to state_dir");
      h.close(c.sid); await h.step(141000, "stop", c.sid);
      assert.ok(fs.existsSync(h.markerPath(c.sid)), "a marker under state_dir/closed is not read");
      assert.ok(!h.has("task_closed") && !h.has("task_close_dropped")); assert.equal(h.calls.synthetic.length, 0);
      if (PY_FAKES) { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, JSON.stringify({ t: Date.now() })); }
      else {
        const env = { ...process.env, OPENCODE_SESSION_ID: c.sid, XDG_DATA_HOME: xdg }; delete env.AGENTGRAPH_ROLLOVER_HOME;
        assert.match(realRecord(h.dir, env), /^recorded demo:/m); assert.ok(fs.existsSync(marker), "the real record writes it by the rule");
      }
      await h.step(142000, "stop", c.sid);
      assert.ok(h.has("task_closed")); assert.equal(h.calls.synthetic.length, 1); assert.match(h.calls.synthetic[0].text, /task was just recorded as closed/);
      assert.ok(!fs.existsSync(marker), "read and removed");
      assert.ok(!fs.existsSync(path.join(ruleHome, "state")) && !fs.existsSync(path.join(ruleHome, "rollover.log")), "state and log stay under state_dir");
    } finally { delete process.env.XDG_DATA_HOME; if (had !== undefined) process.env.AGENTGRAPH_ROLLOVER_HOME = had; h.stop(); }
  },
  async "task close: the armed close is already in the saved state when the marker is removed"() {
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    const real = { rm: fs.rmSync, unlink: fs.unlinkSync }, seen = [];
    const spy = (fn) => function (p, ...rest) { if (path.resolve(String(p)) === path.resolve(h.markerPath(c.sid))) { const st = h.state(c.sid); seen.push(st ? st.taskClosedAt : null); } return fn.call(this, p, ...rest); };
    Object.assign(fs, { rmSync: spy(real.rm), unlinkSync: spy(real.unlink) });
    try {
      await h.step(140000, "tool-calls", c.sid); h.close(c.sid); await h.step(141000, "stop", c.sid);
      assert.ok(h.has("task_closed")); assert.equal(seen.length, 1, "removed once");
      assert.ok(seen[0] > 0, "the state file holds the close at the moment the marker goes: " + seen[0]);
    } finally { Object.assign(fs, { rmSync: real.rm, unlinkSync: real.unlink }); h.stop(); }
  },
  async "task close: below chat_task_min nothing happens and the pending close is dropped, so a small chat is never asked for it"() {
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(50000, "tool-calls", c.sid); h.close(c.sid); await h.step(60000, "stop", c.sid);
    assert.ok(h.has("task_closed"));
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0);
    assert.equal(h.state(c.sid).taskClosedAt, 0, "dropped"); assert.ok(h.has("task_close_dropped"));
    h.notes(c.sid, 0, 400); await h.step(150000, "stop", c.sid); await h.step(151000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0, "a dropped close does not come back when the chat grows"); h.stop();
    const m = await harness({ ...TC, chat_task_min: 200000 }); const d = m.add("ses_chat", { parent: null, agent: "orchestrator" });
    await m.step(140000, "tool-calls", d.sid); m.close(d.sid); await m.step(150000, "stop", d.sid);
    assert.equal(m.calls.synthetic.length, 0, "150k is under a chat_task_min of 200k"); assert.equal(m.state(d.sid).taskClosedAt, 0); m.stop();
  },
  async "task close: a lane, an unlisted root chat or a chat with chat_task_min 0 never looks at its marker (no stat, the file stays, no row, no ask); a listed chat looks once per step end"() {
    const real = { lstat: fs.lstatSync, stat: fs.statSync, read: fs.readFileSync, open: fs.openSync }; let looks = 0;
    const inClosed = (p) => String(p).includes(path.sep + "closed" + path.sep);
    fs.lstatSync = function (p, ...rest) { if (inClosed(p)) looks += 1; return real.lstat.call(this, p, ...rest); };
    fs.openSync = function (p, ...rest) { if (inClosed(p)) looks += 1; return real.open.call(this, p, ...rest); };
    fs.statSync = function (p, ...rest) { if (inClosed(p)) looks += 1; return real.stat.call(this, p, ...rest); };
    fs.readFileSync = function (p, ...rest) { if (inClosed(p)) looks += 1; return real.read.call(this, p, ...rest); };
    try {
      const h = await harness(TC);     // the main session is a lane
      await h.step(140000); h.close(); await h.step(150000); h.notes(); await h.step(151000);
      assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0); assert.ok(!h.has("task_closed") && !h.has("task_close_dropped"));
      assert.ok(!h.state().taskClosedAt); assert.ok(fs.existsSync(h.markerPath()), "a lane's marker is left alone"); h.stop();
      const r = await harness({ ask_at: 300000, hard_at: 600000 }); const o = r.add("ses_root", { parent: null, agent: "orchestrator" });
      await r.step(140000, "tool-calls", o.sid); r.close(o.sid); await r.step(150000, "stop", o.sid);
      assert.equal(r.calls.synthetic.length, 0); assert.equal(r.state(o.sid), null, "chat_agents empty: nothing written for a root chat");
      assert.ok(fs.existsSync(r.markerPath(o.sid))); r.stop();
      const z = await harness({ ...TC, chat_task_min: 0 }); const d = z.add("ses_chat", { parent: null, agent: "orchestrator" });
      await z.step(140000, "tool-calls", d.sid); z.close(d.sid); await z.step(150000, "stop", d.sid);
      assert.equal(z.calls.synthetic.length, 0); assert.ok(!z.has("task_closed") && !z.has("task_close_dropped")); assert.ok(fs.existsSync(z.markerPath(d.sid)), "the feature off: left alone"); z.stop();
      assert.equal(looks, 0, "no marker was looked at");
      const on = await harness(TC); const e = on.add("ses_chat", { parent: null, agent: "orchestrator" });
      await on.step(140000, "tool-calls", e.sid); await on.step(141000, "tool-calls", e.sid);
      assert.equal(looks, 2, "a listed chat with the feature on: one open per step end (no marker: nothing more)");
      assert.ok(!on.has("error"), "and no error row"); on.stop();
    } finally { Object.assign(fs, { lstatSync: real.lstat, statSync: real.stat, readFileSync: real.read, openSync: real.open }); }
  },
  async "task close: a stale marker (older than 10 minutes, or as far in the future) is removed with one task_close_dropped row (marker_stale) and arms nothing"() {
    for (const offset of [-11 * 60000, 11 * 60000]) {
      const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      await h.step(140000, "tool-calls", c.sid); h.close(c.sid, Date.now() + offset); await h.step(150000, "stop", c.sid);
      assert.ok(!fs.existsSync(h.markerPath(c.sid)), "removed");
      assert.deepEqual(h.logRows().filter((r) => r.event.startsWith("task_")).map((r) => [r.event, r.reason]), [["task_close_dropped", "marker_stale"]]);
      assert.equal(h.calls.synthetic.length, 0); assert.ok(!h.state(c.sid).taskClosedAt);
      await h.step(151000, "stop", c.sid); assert.equal(h.logRows().filter((r) => r.event === "task_close_dropped").length, 1, "one row"); h.stop();
    }
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(140000, "tool-calls", c.sid); h.close(c.sid, Date.now() - 9 * 60000); await h.step(150000, "stop", c.sid);
    assert.ok(h.has("task_closed"), "9 minutes old is still fresh"); h.stop();
    // the bound to the millisecond, with the clock held still for the step end: exactly 10 minutes either way is fresh, one ms more is stale
    for (const [offset, fresh] of [[-600000, true], [-600001, false], [600000, true], [600001, false]]) {
      const b = await harness(TC); const d = b.add("ses_chat", { parent: null, agent: "orchestrator" });
      await b.step(140000, "tool-calls", d.sid);
      const realNow = Date.now, T = realNow(); b.close(d.sid, T + offset);
      Date.now = () => T; try { await b.step(150000, "stop", d.sid); } finally { Date.now = realNow; }
      assert.equal(b.has("task_closed"), fresh, `${offset} ms: ${fresh ? "fresh" : "stale"}`); assert.equal(b.has("task_close_dropped", /^marker_stale$/), !fresh); b.stop();
    }
  },
  async "task close: an unreadable marker (bad JSON, no positive time, over 4 KB, a folder, a pipe with data waiting, a pipe whose writer left a valid marker, a link) is removed with one task_close_dropped row (marker_unreadable) and arms nothing; every form is tried"() {
    const bodies = { "not json": "{t: 1", "a list": "[1]", "no time": "{}", "a text time": '{"t": "1"}', "zero": '{"t": 0}', "negative": '{"t": -5}',
      "empty": "", "over 4 KB": JSON.stringify({ t: Date.now(), pad: "x".repeat(5000) }) };
    const forms = Object.entries(bodies).map(([label, body]) => [label, (h, sid) => h.close(sid, 0, body)]);
    forms.push(["a folder", (h, sid) => fs.mkdirSync(h.markerPath(sid), { recursive: true })]);
    let pipe = null;     // POSIX: a pipe that holds a valid marker's bytes, kept open by the test so they stay waiting
    if (!IS_WIN) forms.push(["a pipe with data waiting", (h, sid) => {
      fs.mkdirSync(path.dirname(h.markerPath(sid)), { recursive: true }); assert.equal(cp.spawnSync("mkfifo", [h.markerPath(sid)]).status, 0, "mkfifo");
      pipe = fs.openSync(h.markerPath(sid), fs.constants.O_RDWR | fs.constants.O_NONBLOCK); fs.writeSync(pipe, JSON.stringify({ t: Date.now() }));
    }]);
    let writer = null;   // POSIX: a pipe with no writer yet; one opens it after 1.5 s, so an open that waits for a writer returns only then
    if (!IS_WIN) forms.push(["a pipe with no writer yet", (h, sid) => {
      fs.mkdirSync(path.dirname(h.markerPath(sid)), { recursive: true }); assert.equal(cp.spawnSync("mkfifo", [h.markerPath(sid)]).status, 0, "mkfifo");
      writer = cp.spawn("sh", ["-c", 'sleep 1.5; [ -p "$0" ] && exec 3>"$0"', h.markerPath(sid)], { stdio: "ignore" });
    }]);
    let held = null;     // POSIX: the test's own reader, so the bytes a writer that has gone leaves in the pipe stay there for the plugin
    if (!IS_WIN) forms.push(["a pipe whose writer left a valid marker", (h, sid) => {
      const fifo = h.markerPath(sid);
      fs.mkdirSync(path.dirname(fifo), { recursive: true }); assert.equal(cp.spawnSync("mkfifo", [fifo]).status, 0, "mkfifo");
      held = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const w = cp.spawnSync("sh", ["-c", 'printf %s "$1" > "$0"', fifo, JSON.stringify({ t: Date.now() })], { timeout: 5000 });
      assert.equal(w.status, 0, "the writer wrote its bytes and exited before the step end");
    }]);
    if (!IS_WIN) forms.push(["a link to a good marker", (h, sid) => {
      const target = path.join(h.dir, "elsewhere.json"); fs.writeFileSync(target, JSON.stringify({ t: Date.now() }));
      fs.mkdirSync(path.dirname(h.markerPath(sid)), { recursive: true }); fs.symlinkSync(target, h.markerPath(sid));
    }]);
    const real = { open: fs.openSync, close: fs.closeSync, read: fs.readSync }; let opens = 0, closes = 0, reads = 0, refused = []; const fds = new Set();
    const inClosed = (p) => String(p).includes(path.sep + "closed" + path.sep);
    fs.openSync = function (p, ...rest) {
      let fd; try { fd = real.open.call(this, p, ...rest); } catch (e) { if (inClosed(p)) refused.push(e.code); throw e; }
      if (inClosed(p) && fd !== pipe) { opens += 1; fds.add(fd); } return fd;
    };
    fs.closeSync = function (fd, ...rest) { if (fds.delete(fd)) closes += 1; return real.close.call(this, fd, ...rest); };
    fs.readSync = function (fd, ...rest) { if (fds.has(fd)) reads += 1; return real.read.call(this, fd, ...rest); };
    const problems = [];     // every form runs, and all failures are reported together: one form cannot hide another
    try { for (const [label, make] of forms) {
      let h = null;
      try {
      h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      await h.step(140000, "tool-calls", c.sid); make(h, c.sid); opens = 0; closes = 0; reads = 0; refused = [];
      const t0 = Date.now(); await h.step(150000, "stop", c.sid); const took = Date.now() - t0;
      // the outcome first, so a form that arms a close says so before any count
      let gone = true; try { fs.lstatSync(h.markerPath(c.sid)); gone = false; } catch { /* removed */ }
      assert.ok(gone, label + ": removed");
      const rows = h.logRows().filter((r) => r.event.startsWith("task_")).map((r) => [r.event, r.reason]);
      assert.deepEqual(rows, [["task_close_dropped", "marker_unreadable"]], `${label}: one marker_unreadable row, saw ${JSON.stringify(rows)}`);
      assert.equal(h.calls.synthetic.length, 0, label + ": no ask"); assert.ok(!h.state(c.sid).taskClosedAt, label + ": nothing armed");
      assert.equal(closes, opens, label + ": every handle is closed"); assert.ok(took < 1000, `${label}: the step end took ${took} ms`);
      if (["over 4 KB", "a folder", "a pipe with data waiting", "a pipe with no writer yet", "a pipe whose writer left a valid marker"].includes(label)) assert.deepEqual([opens, reads], [1, 0], label + ": known from the handle, never read");
      if (label === "a link to a good marker") assert.deepEqual([opens, refused], [0, ["ELOOP"]], label + ": refused by the open");
      if (label === "a link to a good marker") assert.ok(fs.existsSync(path.join(h.dir, "elsewhere.json")), "the link is removed, not what it points to");
      } catch (e) {
        const why = e instanceof Error ? e.message.split("\n")[0] : String(e);
        problems.push(why.startsWith(label) ? why : label + ": " + why);
      } finally {
        for (const fd of [pipe, held]) if (fd !== null) { fds.delete(fd); real.close(fd); }
        pipe = null; held = null;
        if (writer !== null) { writer.kill("SIGKILL"); writer = null; }
        if (h) h.stop();
      }
    } } finally { Object.assign(fs, { openSync: real.open, closeSync: real.close, readSync: real.read }); }
    assert.deepEqual(problems, [], problems.join(" / "));
  },
  async "task close: a marker from before the last rollover is removed with one task_close_dropped row (marker_before_rollover); a later one arms"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(150000, "tool-calls", c.sid); h.notes(c.sid, 0, 400); await h.step(151000, "stop", c.sid); assert.equal(h.calls.compact.length, 1);
    await h.hooks.compaction({ sessionID: c.sid, agent: "orchestrator" }); await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid });
    const rolledAt = h.state(c.sid).lastRollover; assert.ok(rolledAt > 0);
    const asks = h.calls.synthetic.length;
    h.close(c.sid, rolledAt); await h.step(110000, "stop", c.sid);
    assert.ok(h.has("task_close_dropped", /^marker_before_rollover$/)); assert.ok(!h.has("task_closed")); assert.ok(!fs.existsSync(h.markerPath(c.sid)));
    assert.equal(h.calls.synthetic.length, asks, "the rollover already covered that task");
    await sleep(3); h.close(c.sid); await h.step(111000, "stop", c.sid);
    assert.ok(h.has("task_closed")); assert.equal(h.calls.synthetic.length, asks + 1, "a close after the rollover asks"); h.stop();
  },
  async "task close: a marker that cannot be removed is acted on once: one removal attempt, a good one is not renewed, a bad one writes no row"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    const real = { rm: fs.rmSync, unlink: fs.unlinkSync, rmdir: fs.rmdirSync }; let removals = 0;
    const keep = (fn) => function (p, ...rest) {
      if (String(p).includes(path.sep + "closed" + path.sep)) { removals += 1; throw Object.assign(new Error("busy"), { code: "EBUSY" }); }
      return fn.call(this, p, ...rest);
    };
    Object.assign(fs, { rmSync: keep(real.rm), unlinkSync: keep(real.unlink), rmdirSync: keep(real.rmdir) });
    try {
      await h.step(100000, "tool-calls", c.sid); h.close(c.sid); await h.step(101000, "stop", c.sid);
      assert.ok(fs.existsSync(h.markerPath(c.sid)), "it stays"); assert.equal(h.calls.synthetic.length, 1);
      for (const ctx of [102000, 103000]) await h.step(ctx, "stop", c.sid);
      assert.equal(h.logRows().filter((r) => r.event === "task_closed" || r.event === "task_close_renewed").length, 1, "read once, not renewed at every step end");
      assert.equal(removals, 1, "a good marker that stays: one removal attempt over three step ends");
      removals = 0; h.close(c.sid, 0, "not json"); await h.step(104000, "stop", c.sid); await h.step(105000, "stop", c.sid);
      assert.equal(removals, 1, "a bad marker that stays: one removal attempt over two step ends");
      assert.deepEqual(h.logRows().filter((r) => r.event === "task_close_dropped" && /^marker_/.test(r.reason)).map((r) => r.reason), [], "a bad one that stays is not removed: no marker drop row");
    } finally { Object.assign(fs, { rmSync: real.rm, unlinkSync: real.unlink, rmdirSync: real.rmdir }); h.stop(); }
  },
  async "task close: the size bound: a valid marker of exactly 4096 bytes arms; one of 4097 bytes, valid JSON, is unreadable and never read"() {
    const real = { open: fs.openSync, read: fs.readSync }; let fds = new Set(), reads = 0;
    fs.openSync = function (p, ...rest) { const fd = real.open.call(this, p, ...rest); if (String(p).includes(path.sep + "closed" + path.sep)) fds.add(fd); return fd; };
    fs.readSync = function (fd, ...rest) { if (fds.has(fd)) reads += 1; return real.read.call(this, fd, ...rest); };
    try {
      for (const [size, arms] of [[4096, true], [4097, false]]) {
        const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
        await h.step(140000, "tool-calls", c.sid); fds = new Set(); reads = 0;
        const body = JSON.stringify({ t: Date.now() }); h.close(c.sid, 0, body + " ".repeat(size - body.length));
        assert.equal(fs.statSync(h.markerPath(c.sid)).size, size);
        await h.step(150000, "stop", c.sid);
        assert.equal(h.has("task_closed"), arms, `${size} bytes`); assert.equal(h.has("task_close_dropped", /^marker_unreadable$/), !arms, `${size} bytes`);
        assert.equal(reads > 0, arms, `${size} bytes: read ${reads} times`); h.stop();
      }
    } finally { Object.assign(fs, { openSync: real.open, readSync: real.read }); }
  },
  async "task close: a read that returns short (as on a network file system) is read on to the end: a valid 3000-byte marker arms"() {
    const real = { open: fs.openSync, read: fs.readSync }; const fds = new Set(); let reads = 0;
    fs.openSync = function (p, ...rest) { const fd = real.open.call(this, p, ...rest); if (String(p).includes(path.sep + "closed" + path.sep)) fds.add(fd); return fd; };
    fs.readSync = function (fd, buf, off, len, pos) {
      if (!fds.has(fd)) return real.read.call(this, fd, buf, off, len, pos);
      reads += 1; return real.read.call(this, fd, buf, off, Math.min(len, 1000), pos);
    };
    const h = await harness(TC);
    try {
      const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      await h.step(140000, "tool-calls", c.sid);
      const body = JSON.stringify({ t: Date.now() }); h.close(c.sid, 0, body + " ".repeat(3000 - body.length));
      await h.step(150000, "stop", c.sid);
      assert.ok(h.has("task_closed"), "armed"); assert.equal(h.has("task_close_dropped"), false, "not dropped");
      assert.equal(reads, 4, "three short reads and one that finds the end");
    } finally { Object.assign(fs, { openSync: real.open, readSync: real.read }); h.stop(); }
  },
  async "task close: a valid marker that grows past 4 KB after it was checked (between the handle check and the read) is unreadable: no close armed"() {
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    const file = path.resolve(h.markerPath(c.sid)), real = { open: fs.openSync, fstat: fs.fstatSync }; let markerFd = null, grown = false;
    fs.openSync = function (p, ...rest) { const fd = real.open.call(this, p, ...rest); if (typeof p === "string" && path.resolve(p) === file) markerFd = fd; return fd; };
    fs.fstatSync = function (fd, ...rest) { const st = real.fstat.call(this, fd, ...rest); if (fd === markerFd && !grown) { grown = true; fs.appendFileSync(file, " ".repeat(5000)); } return st; };
    try {
      await h.step(140000, "tool-calls", c.sid); h.close(c.sid); await h.step(150000, "stop", c.sid);
      assert.ok(grown, "the file grew after its handle was checked");
      assert.ok(!h.has("task_closed"), "nothing armed from the grown file"); assert.ok(h.has("task_close_dropped", /^marker_unreadable$/));
      assert.equal(h.calls.synthetic.length, 0); assert.ok(!fs.existsSync(file));
    } finally { Object.assign(fs, { openSync: real.open, fstatSync: real.fstat }); h.stop(); }
  },
  async "task close: a marker seen while one that cannot be removed is still there counts when it differs in its file id, its size or its modification time only"() {
    const T = Math.floor(Date.now() / 1000) - 60;
    const forms = {
      "file id": (file) => { const tmp = file + ".new"; fs.writeFileSync(tmp, JSON.stringify({ t: Date.now() + 1 })); fs.utimesSync(tmp, T, T); fs.renameSync(tmp, file); },
      "size": (file) => { fs.writeFileSync(file, JSON.stringify({ t: Date.now() + 1 }) + " ");  // (+ 1: a time not later than the first marker's is dropped as marker_not_later, and on a fast machine both are made in the same millisecond
       fs.utimesSync(file, T, T); },
      "modification time": (file) => { fs.writeFileSync(file, JSON.stringify({ t: Date.now() + 1 })); fs.utimesSync(file, T + 5, T + 5); },
    };
    const real = { rm: fs.rmSync, unlink: fs.unlinkSync, rmdir: fs.rmdirSync };
    const keep = (fn) => function (p, ...rest) { if (String(p).includes(path.sep + "closed" + path.sep) && !String(p).endsWith(".new")) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return fn.call(this, p, ...rest); };
    Object.assign(fs, { rmSync: keep(real.rm), unlinkSync: keep(real.unlink), rmdirSync: keep(real.rmdir) });
    try {
      for (const [label, change] of Object.entries(forms)) {
        const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" }); const file = h.markerPath(c.sid);
        try {
          await h.step(100000, "tool-calls", c.sid); h.close(c.sid); fs.utimesSync(file, T, T); await h.step(101000, "stop", c.sid);
          assert.ok(h.has("task_closed") && fs.existsSync(file), label + ": armed, and it stays");
          change(file); await h.step(102000, "stop", c.sid);
          assert.ok(h.has("task_close_renewed"), label + ": a new marker");
        } finally { h.stop(); }
      }
    } finally { Object.assign(fs, { rmSync: real.rm, unlinkSync: real.unlink, rmdirSync: real.rmdir }); }
  },
  async "task close: a folder that cannot be searched is an I/O error: the marker is kept, nothing armed, one error row, and the next step end after it is fixed arms"() {
    if (IS_WIN || (process.getuid && process.getuid() === 0)) return;
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" }); const closed = path.dirname(h.markerPath(c.sid));
    await h.step(100000, "tool-calls", c.sid); h.close(c.sid); fs.chmodSync(closed, 0o000);
    try {
      await h.step(101000, "stop", c.sid); await h.step(102000, "stop", c.sid);
      assert.ok(!h.has("task_closed") && !h.has("task_close_dropped"), "nothing armed, no marker row");
      assert.deepEqual(h.logRows().filter((r) => r.event === "error").map((r) => r.reason), ["task close: marker not read (EACCES), kept for the next step end"], "one error row for two step ends");
    } finally { fs.chmodSync(closed, 0o755); }
    assert.ok(fs.existsSync(h.markerPath(c.sid)), "kept");
    await h.step(103000, "stop", c.sid); assert.ok(h.has("task_closed"), "tried again: armed"); h.stop();
  },
  async "task close: an I/O error on the open, the handle check or the read (EMFILE, EIO) keeps a fresh marker without a marker row, and the next step end arms the close from it"() {
    for (const [label, call, code] of [["open", "openSync", "EMFILE"], ["handle check", "fstatSync", "EIO"], ["read", "readSync", "EIO"]]) {
      const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      const file = path.resolve(h.markerPath(c.sid)), real = { openSync: fs.openSync, [call]: fs[call] }; let fd = null, failed = 0;
      const ours = (a) => (call === "openSync" ? typeof a === "string" && path.resolve(a) === file : a === fd);
      fs.openSync = function (p, ...rest) { const r = real.openSync.call(this, p, ...rest); if (typeof p === "string" && path.resolve(p) === file) fd = r; return r; };
      const open = fs.openSync;
      const fail = (fn) => function (a, ...rest) { if (ours(a) && fs.existsSync(file) && failed < 2) { failed += 1; throw Object.assign(new Error(code + ": test"), { code }); } return fn.call(this, a, ...rest); };
      if (call === "openSync") fs.openSync = fail(open); else fs[call] = fail(real[call]);
      try {
        await h.step(100000, "tool-calls", c.sid); h.close(c.sid);
        await h.step(101000, "stop", c.sid); await h.step(102000, "stop", c.sid);
        assert.equal(failed, 2, label);
        assert.ok(fs.existsSync(file), label + ": kept"); assert.ok(!h.has("task_closed") && !h.has("task_close_dropped"), label + ": nothing armed, no marker row");
        assert.deepEqual(h.logRows().filter((r) => r.event === "error").map((r) => r.reason), [`task close: marker not read (${code}), kept for the next step end`], label + ": one error row for two step ends");
        await h.step(103000, "stop", c.sid);
        assert.ok(h.has("task_closed"), label + ": the next step end arms it"); assert.equal(h.calls.synthetic.length, 1, label); assert.ok(!fs.existsSync(file), label);
      } finally { Object.assign(fs, real); h.stop(); }
    }
  },
  async "task close: a marker that cannot be read and whose modification time is past the freshness bound is removed as stale (one marker_stale row), a folder too; one inside the bound is kept"() {
    for (const [age, removed, folder] of [[11 * 60000, true, false], [9 * 60000, false, false], [-11 * 60000, true, false], [11 * 60000, true, true]]) {
      const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      const file = path.resolve(h.markerPath(c.sid)), real = fs.openSync;
      fs.openSync = function (p, ...rest) { if (typeof p === "string" && path.resolve(p) === file) throw Object.assign(new Error("EIO: test"), { code: "EIO" }); return real.call(this, p, ...rest); };
      try {
        await h.step(100000, "tool-calls", c.sid); if (folder) fs.mkdirSync(file, { recursive: true }); else h.close(c.sid);
        const when = (Date.now() - age) / 1000; fs.utimesSync(file, when, when);
        await h.step(101000, "stop", c.sid);
        assert.equal(!fs.existsSync(file), removed, `${age} ms old${folder ? ", a folder" : ""}`);
        assert.deepEqual(h.logRows().filter((r) => r.event.startsWith("task_")).map((r) => r.reason), removed ? ["marker_stale"] : [], `${age} ms old`);
        assert.ok(!h.has("task_closed"));
      } finally { fs.openSync = real; h.stop(); }
    }
  },
  async "task close: a marker already gone when the plugin removes it counts as removed (one drop row); any other failure to remove writes none"() {
    const real = { rm: fs.rmSync, unlink: fs.unlinkSync, rmdir: fs.rmdirSync };
    const inClosed = (p) => String(p).includes(path.sep + "closed" + path.sep);
    const problems = [];
    for (const [how, rows] of [["gone already (ENOENT)", ["marker_unreadable"]], ["refused (EACCES)", []]]) {
      const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" }); let removals = 0;
      // the first removes the file itself just before the plugin's own call, so that call really fails with ENOENT
      const stub = (fn) => function (p, ...rest) {
        if (!inClosed(p)) return fn.call(this, p, ...rest);
        removals += 1;
        if (how.startsWith("gone")) { real.rm(p, { recursive: true }); return fn.call(this, p, ...rest); }
        throw Object.assign(new Error("EACCES: test"), { code: "EACCES" });
      };
      try {
        await h.step(100000, "tool-calls", c.sid); h.close(c.sid, 0, "not json");
        Object.assign(fs, { rmSync: stub(real.rm), unlinkSync: stub(real.unlink), rmdirSync: stub(real.rmdir) });
        await h.step(101000, "stop", c.sid); await h.step(102000, "stop", c.sid);
        const got = h.logRows().filter((r) => r.event.startsWith("task_")).map((r) => r.reason);
        if (JSON.stringify(got) !== JSON.stringify(rows)) problems.push(`${how}: rows ${JSON.stringify(got)}, wanted ${JSON.stringify(rows)}`);
        if (removals !== 1) problems.push(`${how}: ${removals} removal attempts, wanted 1`);
      } finally { Object.assign(fs, { rmSync: real.rm, unlinkSync: real.unlink, rmdirSync: real.rmdir }); h.stop(); }
    }
    assert.deepEqual(problems, [], problems.join(" / "));
  },
  async "task close: a marker that cannot be removed writes no drop row, at any of several step ends (unreadable, stale time, stale after an I/O error, before the last rollover)"() {
    const real = { rm: fs.rmSync, unlink: fs.unlinkSync, rmdir: fs.rmdirSync, open: fs.openSync };
    const inClosed = (p) => String(p).includes(path.sep + "closed" + path.sep);
    const keep = (fn) => function (p, ...rest) { if (inClosed(p)) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return fn.call(this, p, ...rest); };
    const problems = [];
    for (const kind of ["unreadable", "stale time", "stale after an I/O error", "before the last rollover"]) {
      const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      try {
        if (kind === "before the last rollover") {
          await h.step(150000, "tool-calls", c.sid); h.notes(c.sid, 0, 400); await h.step(151000, "stop", c.sid);
          await h.hooks.compaction({ sessionID: c.sid, agent: "orchestrator" }); await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid });
          h.close(c.sid, h.state(c.sid).lastRollover);
        } else {
          await h.step(100000, "tool-calls", c.sid);
          if (kind === "unreadable") h.close(c.sid, 0, "not json");
          else if (kind === "stale time") h.close(c.sid, Date.now() - 11 * 60000);
          else { h.close(c.sid); const when = (Date.now() - 11 * 60000) / 1000; fs.utimesSync(h.markerPath(c.sid), when, when); }
        }
        Object.assign(fs, { rmSync: keep(real.rm), unlinkSync: keep(real.unlink), rmdirSync: keep(real.rmdir) });
        if (kind === "stale after an I/O error") fs.openSync = function (p, ...rest) { if (inClosed(p)) throw Object.assign(new Error("EIO: test"), { code: "EIO" }); return real.open.call(this, p, ...rest); };
        for (const ctx of [110000, 111000, 112000]) await h.step(ctx, "stop", c.sid);
        if (!fs.existsSync(h.markerPath(c.sid))) problems.push(kind + ": the marker was removed after all");
        const rows = h.logRows().filter((r) => r.event.startsWith("task_")).map((r) => r.event + " " + (r.reason || ""));
        if (rows.length) problems.push(kind + ": " + rows.join(", "));
      } finally { Object.assign(fs, { rmSync: real.rm, unlinkSync: real.unlink, rmdirSync: real.rmdir, openSync: real.open }); h.stop(); }
    }
    assert.deepEqual(problems, [], problems.join(" / "));
  },
  async "task close: a marker check that throws (the home lookup fails) writes one error row and the step end goes on as if there were no marker"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    fs.writeFileSync(h.settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(h.settingsFile, "utf8")), state_dir: h.home }));
    const later = Date.now() / 1000 + 5; fs.utimesSync(h.settingsFile, later, later);
    const had = process.env.AGENTGRAPH_ROLLOVER_HOME, realHome = os.homedir;
    delete process.env.AGENTGRAPH_ROLLOVER_HOME; os.homedir = () => { throw new Error("no home"); };   // the marker folder needs the home; state_dir keeps the rest off it
    try {
      await h.step(100000, "tool-calls", c.sid);
      assert.deepEqual(h.logRows().filter((r) => r.event === "error").map((r) => r.reason), ["task close: no home"], "one error row");
      await h.step(150000, "stop", c.sid);
      assert.equal(h.calls.synthetic.length, 1, "the step end went on: the normal ask at ask_at");
      assert.equal(h.logRows().filter((r) => r.event === "error").length, 2, "one row per step end");
    } finally { os.homedir = realHome; if (had !== undefined) process.env.AGENTGRAPH_ROLLOVER_HOME = had; h.stop(); }
  },
  async "task close: only a session id of ses_ and at least one more character is looked at (chat1 and ses_ are not, ses_a is)"() {
    const real = fs.openSync; let looks = [];
    fs.openSync = function (p, ...rest) { if (String(p).includes(path.sep + "closed" + path.sep)) looks.push(path.basename(String(p))); return real.call(this, p, ...rest); };
    try {
      for (const [sid, looked] of [["chat1", false], ["ses_", false], ["ses_a", true]]) {
        const h = await harness(TC); const c = h.add(sid, { parent: null, agent: "orchestrator" }); looks = [];
        await h.step(140000, "tool-calls", c.sid); h.close(c.sid); await h.step(150000, "stop", c.sid);
        assert.deepEqual(looks.length > 0, looked, sid + ": " + looks.join(","));
        assert.equal(h.has("task_closed"), looked, sid); assert.equal(fs.existsSync(h.markerPath(c.sid)), !looked, sid); h.stop();
      }
    } finally { fs.openSync = real; }
  },
  async "task close: the marker folder: a relative AGENTGRAPH_ROLLOVER_HOME is passed over for XDG_DATA_HOME, a relative XDG_DATA_HOME for <home>/.local/share"() {
    for (const xdgAbsolute of [true, false]) {
      const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      fs.writeFileSync(h.settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(h.settingsFile, "utf8")), state_dir: h.home }));
      const later = Date.now() / 1000 + 5; fs.utimesSync(h.settingsFile, later, later);
      const fakeHome = path.join(h.dir, "user"), xdg = path.join(h.dir, "xdg");
      const data = xdgAbsolute ? xdg : path.join(fakeHome, ".local", "share"), marker = path.join(data, "agentgraph", "rollover", "closed", `${c.sid}.json`);
      const had = process.env.AGENTGRAPH_ROLLOVER_HOME, realHome = os.homedir;
      process.env.AGENTGRAPH_ROLLOVER_HOME = "relative-rollover"; process.env.XDG_DATA_HOME = xdgAbsolute ? xdg : "relative-data"; os.homedir = () => fakeHome;
      try {
        await h.step(140000, "tool-calls", c.sid);
        fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, JSON.stringify({ t: Date.now() }));
        await h.step(141000, "stop", c.sid);
        assert.ok(h.has("task_closed"), `xdg ${xdgAbsolute ? "absolute" : "relative"}: read from ${path.relative(h.dir, marker)}`); assert.ok(!fs.existsSync(marker));
        assert.ok(!fs.existsSync(path.resolve("relative-rollover")) && !fs.existsSync(path.resolve("relative-data")), "nothing under the relative names");
      } finally { os.homedir = realHome; delete process.env.XDG_DATA_HOME; if (had !== undefined) process.env.AGENTGRAPH_ROLLOVER_HOME = had; h.stop(); }
    }
  },
  async "task close: AGENTGRAPH_ROLLOVER_HOME and XDG_DATA_HOME count as absolute by one rule, the same in agentgraph (handoff.absolute_home) on both platforms' forms"() {
    const line = fs.readFileSync(path.join(__dirname, "index.js"), "utf8").match(/^const absHome = .*;$/m)[0];    // the rule as written, not exported
    const absHome = new Function("path", line + "\nreturn absHome;")(path);
    assert.equal(absHome(root), true, "this platform's temp folder, by the default rule");
    const table = ABS_HOME_TABLE.map(([v, win, posix]) => [v, win, posix, absHome(v, true), absHome(v, false)]);
    assert.deepEqual(table.filter(([, w, p, gw, gp]) => w !== gw || p !== gp), [], "the plugin");
    const code = "import json, sys\nfrom agentgraph.handoff import absolute_home\nrows = json.load(sys.stdin)\nprint(json.dumps([[absolute_home(v, True), absolute_home(v, False)] for v, _, _ in rows]))";
    const r = cp.spawnSync(findPython(), ["-c", code], { cwd: path.join(__dirname, ".."), input: JSON.stringify(ABS_HOME_TABLE), encoding: "utf8", timeout: 60000, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), ABS_HOME_TABLE.map(([, w, p]) => [w, p]), "agentgraph gives the same answers");
  },
  async "task close: the rows are fixed words: task_closed and task_close_renewed carry the usual fields only, and nothing but the time is read from the marker"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(100000, "tool-calls", c.sid);
    h.close(c.sid, 0, JSON.stringify({ t: Date.now(), task: "TaskNameSecret42" })); await h.step(101000, "stop", c.sid);
    await sleep(3); h.close(c.sid); await h.step(102000, "stop", c.sid);
    const rows = h.logRows().filter((r) => r.event === "task_closed" || r.event === "task_close_renewed");
    assert.deepEqual(rows.map((r) => r.event), ["task_closed", "task_close_renewed"]);
    for (const r of rows) { assert.equal(r.session, c.sid); assert.deepEqual(Object.keys(r).sort(), ["agent", "context", "event", "session", "t"], "an event name and the session (with the usual context and agent)"); }
    const stateDir = path.join(h.home, "state");
    const all = [fs.readFileSync(path.join(h.home, "rollover.log"), "utf8"), ...fs.readdirSync(stateDir).map((f) => fs.readFileSync(path.join(stateDir, f), "utf8")), JSON.stringify(h.calls)].join("\n");
    assert.ok(!all.includes("TaskNameSecret42"), "nothing else of the marker is kept"); h.stop();
  },
  async "task close: chat_task_min 0 turns it off; under 20,000 it is refused with one log line; the default is 100,000 in the code"() {
    const h = await harness({ ...TC, chat_task_min: 0 }); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(140000, "tool-calls", c.sid); h.close(c.sid); await h.step(150000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 0); assert.ok(!h.has("task_closed")); h.stop();
    const bad = await harness({ ...TC, chat_task_min: 5000 }); const b = bad.add("ses_chat", { parent: null, agent: "orchestrator" });
    await bad.step(140000, "tool-calls", b.sid); assert.ok(bad.has("settings_invalid", /chat_task_min/));
    bad.close(b.sid); await bad.step(150000, "stop", b.sid);
    assert.equal(bad.calls.synthetic.length, 1, "the default (100,000) is used instead"); bad.stop();
    assert.equal(codeDefaults().chat_task_min, 100000);
    assert.ok(/\n  chat_task_min: 100000,/.test(fs.readFileSync(path.join(__dirname, "index.js"), "utf8")));
  },
  async "task close: a chat at or above ask_at is asked and rolled as today"() {
    const h = await harness(TC); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(290000, "tool-calls", c.sid); h.close(c.sid); await h.step(310000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 1); assert.ok(!/task was just recorded/.test(h.calls.synthetic[0].text), "the ask of today");
    h.notes(c.sid, 0, 400); await h.step(311000, "stop", c.sid); assert.equal(h.calls.compact.length, 1); assert.ok(h.has("roll_requested", /^context 311000$/)); h.stop();
  },
  async "task close: the plugin registers no tool hook"() {
    const src = fs.readFileSync(path.join(__dirname, "index.js"), "utf8");
    assert.ok(!/ctx\.tool\b|tool\.hook|execute\.after/.test(src), "the close is read from the marker only");
  },
  async "task close: the pending close survives a reload by a second process and is not acted on twice"() {
    const a = await harness(TC); const c = a.add("ses_chat", { parent: null, agent: "orchestrator" });
    const b = await harness(TC, { from: a }); b.add("ses_chat", { parent: null, agent: "orchestrator", folder: c.work });
    await a.step(140000, "tool-calls", c.sid); await b.step(140000, "tool-calls", c.sid);
    a.close(c.sid);
    await b.step(150000, "stop", c.sid); assert.equal(b.calls.synthetic.length, 1, "B reads the marker at its step end and asks");
    assert.ok(b.state(c.sid).taskClosedAt > 0); assert.ok(!fs.existsSync(a.markerPath(c.sid)));
    await a.step(150000, "stop", c.sid); assert.equal(a.calls.synthetic.length, 0, "A sees B's state and does not ask again");
    a.notes(c.sid, 0, 400); await a.step(151000, "stop", c.sid); assert.equal(a.calls.compact.length, 1);
    await b.step(151000, "stop", c.sid); assert.equal(b.calls.compact.length, 0, "B sees A's request and does not compact again");
    const ev = { sessionID: c.sid, agent: "orchestrator" }; await a.hooks.compaction(ev); assert.equal(ev.result && ev.result.summary.trim(), "SUMMARY");
    await a.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid }); assert.equal(a.state(c.sid).taskClosedAt, 0);
    for (const ctx of [150000, 160000]) { await b.step(ctx, "stop", c.sid); await a.step(ctx + 500, "stop", c.sid); }
    assert.equal(a.calls.synthetic.length + b.calls.synthetic.length, 1); assert.equal(a.calls.compact.length + b.calls.compact.length, 1, "the close was acted on once"); a.stop(); b.stop();
  },
  async "task close: a marker that cannot be removed arms its close once, also for a new plugin instance on the same state after the close was dropped or rolled over; a later marker arms"() {
    const real = { rm: fs.rmSync, unlink: fs.unlinkSync, rmdir: fs.rmdirSync };
    let atRemoval = [];   // markerTaken in the saved state at each removal attempt: saved before the marker goes
    const keep = (fn) => function (p, ...rest) {
      if (!String(p).includes(path.sep + "closed" + path.sep)) return fn.call(this, p, ...rest);
      const sf = path.join(path.dirname(path.dirname(String(p))), "state", path.basename(String(p)));
      try { atRemoval.push(JSON.parse(fs.readFileSync(sf, "utf8")).markerTaken); } catch { atRemoval.push(undefined); }
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    for (const via of ["dropped after its window", "rolled over"]) {
      const a = await harness(TC150); const c = a.add("ses_chat", { parent: null, agent: "orchestrator" }); let b = null; atRemoval = [];
      Object.assign(fs, { rmSync: keep(real.rm), unlinkSync: keep(real.unlink), rmdirSync: keep(real.rmdir) });
      const closes = () => a.logRows().filter((r) => r.event === "task_closed" || r.event === "task_close_renewed").length;
      try {
        const t1 = Date.now();
        await a.step(100000, "tool-calls", c.sid); a.close(c.sid, t1); await a.step(101000, "stop", c.sid);
        assert.equal(a.calls.synthetic.length, 1, via + ": the close asks"); assert.ok(fs.existsSync(a.markerPath(c.sid)), via + ": the marker stays");
        assert.equal(atRemoval[0], t1, via + ": markerTaken (the marker's time) is in the saved state before the marker is removed");
        assert.equal(a.state(c.sid).markerTaken, t1, via + ": and stays saved");
        if (via === "rolled over") {
          a.notes(c.sid, 0, 400); await a.step(102000, "stop", c.sid); assert.equal(a.calls.compact.length, 1, via + ": the notes cover it: one compaction");
          await a.hooks.compaction({ sessionID: c.sid, agent: "orchestrator" }); await a.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid });
        } else {
          for (let ctx = 102000; ctx < 110000 && !a.has("task_close_dropped", /^window_passed$/); ctx += 1000) await a.step(ctx, "stop", c.sid);
          assert.ok(a.has("task_close_dropped", /^window_passed$/), via);
        }
        assert.equal(a.state(c.sid).taskClosedAt, 0, via + ": no close pending"); a.stop();
        b = await harness(TC150, { from: a }); b.add("ses_chat", { parent: null, agent: "orchestrator", folder: c.work });
        for (const ctx of [111000, 112000, 113000]) await b.step(ctx, "stop", c.sid);
        assert.equal(b.calls.synthetic.length, 0, via + ": a new instance does not ask again for the same marker");
        assert.equal(closes(), 1, via + ": no second task_closed row"); assert.ok(!b.state(c.sid).taskClosedAt, via + ": nothing armed");
        assert.ok(!a.has("task_close_dropped", /^marker_not_later$/), via + ": a marker that cannot be removed writes no marker_not_later row");
        assert.equal(b.state(c.sid).markerTaken, t1, via + ": markerTaken survived the " + (via === "rolled over" ? "rollover" : "drop"));
        await sleep(3); b.close(c.sid); await b.step(114000, "stop", c.sid);   // a later `record`: a later time in the same file
        assert.equal(closes(), 2, via + ": a later marker arms"); assert.equal(b.calls.synthetic.length, 1, via + ": and asks");
      } finally { Object.assign(fs, { rmSync: real.rm, unlinkSync: real.unlink, rmdirSync: real.rmdir }); a.stop(); if (b) b.stop(); }
    }
  },
  async "task close: markerTaken survives a rollover (resetCycle): a marker dated ahead arms, the chat rolls over, a new instance drops a marker later than the rollover but not later than the armed one with one marker_not_later row"() {
    const a = await harness(TC150); const c = a.add("ses_chat", { parent: null, agent: "orchestrator" }); let b = null;
    try {
      const t1 = Date.now() + 5 * 60000;     // a clock ahead of this one, inside the freshness bound
      await a.step(100000, "tool-calls", c.sid); a.close(c.sid, t1); await a.step(101000, "stop", c.sid);
      assert.equal(a.calls.synthetic.length, 1, "the close asks"); assert.equal(a.state(c.sid).markerTaken, t1);
      a.notes(c.sid, 0, 400); await a.step(102000, "stop", c.sid); assert.equal(a.calls.compact.length, 1, "the notes cover it: one compaction");
      await a.hooks.compaction({ sessionID: c.sid, agent: "orchestrator" }); await a.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid });
      const st = a.state(c.sid); assert.ok(st.lastRollover > 0 && !st.taskClosedAt, "rolled over"); a.stop();
      b = await harness(TC150, { from: a }); b.add("ses_chat", { parent: null, agent: "orchestrator", folder: c.work });
      const t2 = Date.now() + 2 * 60000;     // later than the rollover, earlier than the armed marker
      assert.ok(t2 > st.lastRollover && t2 < t1);
      b.close(c.sid, t2); await b.step(103000, "stop", c.sid); await b.step(104000, "stop", c.sid);
      assert.equal(b.calls.synthetic.length, 0, "no ask"); assert.ok(!b.state(c.sid).taskClosedAt, "nothing armed");
      assert.equal(b.logRows().filter((r) => r.event === "task_closed" || r.event === "task_close_renewed").length, 1, "no second task_closed row");
      assert.ok(!fs.existsSync(b.markerPath(c.sid)), "the marker is removed");
      const rows = b.logRows().filter((r) => r.event === "task_close_dropped" && r.reason === "marker_not_later");
      assert.equal(rows.length, 1, "one marker_not_later row");
      assert.deepEqual([rows[0].session, rows[0].marker, rows[0].armed], [c.sid, t2, t1], "the session and the two times");
      assert.deepEqual(Object.keys(rows[0]).sort(), ["agent", "armed", "context", "event", "marker", "reason", "session", "t"], "nothing else");
    } finally { a.stop(); if (b) b.stop(); }
  },
  // ---- the task-close asks have their own budget, and a pending close expires (TASK_CLOSE_WINDOW step ends after the last task-close ask) ----
  async "task close: its asks have their own budget: one ask with the lead, one more only when the notes come back thin, and askCount, asked and firstAskAt stay untouched"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(100000, "tool-calls", c.sid); h.close(c.sid);
    await h.step(102000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 1, "the task-close ask"); assert.match(h.calls.synthetic[0].text, /task was just recorded as closed/);
    let st = h.state(c.sid); assert.equal(st.askCount, 0, "not counted toward max_asks"); assert.equal(st.asked, null); assert.equal(st.firstAskAt, 0);
    await h.step(113000, "stop", c.sid); await h.step(124000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 1, "no re-ask for steps or growth (reask_steps, reask_growth): the budget is one ask");
    h.notes(c.sid); await h.step(125000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 2, "the notes came back thin: one more ask");
    const thin = h.calls.synthetic[1].text;
    assert.ok(/too short to carry on from/.test(thin) && !/task was just recorded/.test(thin), "the thin-notes text, without the lead");
    h.notes(c.sid); await h.step(126000, "stop", c.sid); h.notes(c.sid); await h.step(127000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 2, "thin again: no third ask");
    st = h.state(c.sid); assert.equal(st.askCount, 0); assert.equal(st.asked, null); assert.equal(st.firstAskAt, 0);
    assert.equal(st.taskAsk && st.taskAsk.n, 2, "the task-close asks are counted on their own, in the state file");
    assert.deepEqual(h.logRows().filter((r) => r.event === "asked").map((r) => r.task_asks), [1, 2]);
    h.stop();
  },
  async "task close: a close whose notes never cover the context is dropped 4 step ends after the last task-close ask (one task_close_dropped row, window_passed), and notes written later roll nothing below ask_at"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(100000, "tool-calls", c.sid); h.close(c.sid);
    await h.step(101000, "stop", c.sid); assert.equal(h.calls.synthetic.length, 1);
    for (const ctx of [102000, 103000, 104000]) await h.step(ctx, "stop", c.sid);
    assert.ok(h.state(c.sid).taskClosedAt > 0, "still pending 3 step ends after the ask"); assert.ok(!h.has("task_close_dropped"));
    await h.step(105000, "stop", c.sid);
    const dropped = h.logRows().filter((r) => r.event === "task_close_dropped");
    assert.equal(dropped.length, 1); assert.equal(dropped[0].reason, "window_passed", "one fixed code word");
    const st = h.state(c.sid); assert.equal(st.taskClosedAt, 0); assert.equal(st.taskAsk, null, "all task-close state is cleared");
    h.notes(c.sid, 0, 400); await h.step(106000, "stop", c.sid); await h.step(107000, "stop", c.sid);
    assert.equal(h.calls.compact.length, 0, "late notes: no compaction once the close is dropped"); assert.ok(!h.has("roll_requested"));
    assert.equal(h.calls.synthetic.length, 1, "and no further ask");
    assert.equal(h.logRows().filter((r) => r.event === "task_close_dropped").length, 1, "dropped once"); h.stop();
  },
  async "task close: after a dropped close the chat is as if it had never been asked: at ask_at it gets the same asks (count, spacing, text) and log rows as a chat that closed nothing"() {
    const ctxs = [90000, 100000, 102000, 104000, 106000, 108000, 110000, 112000, 120000, 130000, 140000, 150000, 152000, 160000, 162000, 170000, 172000, 180000, 182000, 190000, 200000, 210000];
    const run = async (close) => {
      const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
      const askedAt = [];
      for (const ctx of ctxs) {
        const before = h.calls.synthetic.length;
        await h.step(ctx, "stop", c.sid);
        if (h.calls.synthetic.length > before) askedAt.push(ctx);
        if (close && ctx === 100000) h.close(c.sid);
      }
      const texts = h.calls.synthetic.map((a) => a.text.split(h.dir).join("<dir>"));
      const rows = h.logRows().map(({ t, ...r }) => r);
      h.stop();
      return { askedAt, texts, rows };
    };
    const a = await run(true), b = await run(false);
    assert.deepEqual(b.askedAt, [150000, 160000, 170000, 180000], "the chat that closed nothing: max_asks (4) asks from ask_at on");
    assert.equal(a.askedAt[0], 102000, "the task-close ask"); assert.match(a.texts[0], /task was just recorded as closed/);
    assert.deepEqual(a.askedAt.slice(1), b.askedAt, "the same asks at the same steps");
    assert.deepEqual(a.texts.slice(1), b.texts, "the same texts (no lead sentence)");
    assert.ok(b.texts.every((t) => !/task was just recorded/.test(t)));
    const own = (r) => r.event.startsWith("task_") || (r.event === "asked" && /^task closed/.test(r.reason || ""));
    assert.deepEqual(a.rows.filter((r) => !own(r)), b.rows, "the same log rows, apart from the task-close ones");
    assert.ok(a.rows.some((r) => r.event === "task_close_dropped" && r.reason === "window_passed"), "the close was dropped");
  },
  async "task close: a second close while one is pending only renews its time (task_close_renewed): no extra ask, the window stays; a close after a drop is a new one with a fresh budget"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(100000, "tool-calls", c.sid); h.close(c.sid);
    await h.step(101000, "stop", c.sid); assert.equal(h.calls.synthetic.length, 1);
    const first = h.state(c.sid).taskClosedAt;
    await sleep(5); h.close(c.sid); await h.step(112000, "stop", c.sid);
    assert.ok(h.state(c.sid).taskClosedAt > first, "the second close renews the time"); assert.ok(h.has("task_close_renewed"));
    for (const ctx of [123000, 124000]) await h.step(ctx, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 1, "no extra ask inside the same window");
    await h.step(125000, "stop", c.sid);
    assert.ok(h.has("task_close_dropped", /^window_passed$/), "the window is counted from the last ask, not from the second close");
    h.close(c.sid); await h.step(126000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 2, "a close after the drop: a fresh ask"); assert.match(h.calls.synthetic[1].text, /task was just recorded as closed/);
    assert.equal(h.state(c.sid).taskAsk.n, 1, "a fresh budget"); assert.equal(h.state(c.sid).askCount, 0);
    assert.equal(h.logRows().filter((r) => r.event === "task_closed").length, 2); h.stop();
  },
  async "task close: a new close starts a fresh ask budget even when the saved state still holds task-close asks without a pending close"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(100000, "tool-calls", c.sid);
    const f = path.join(h.home, "state", `${c.sid}.json`); const v = JSON.parse(fs.readFileSync(f, "utf8"));
    await sleep(10); fs.writeFileSync(f, JSON.stringify({ ...v, taskClosedAt: 0, taskAsk: { at: Date.now(), step: v.steps, n: 2 } }));   // a used budget left without a close
    h.close(c.sid); await h.step(101000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 1, "the new close is asked for"); assert.match(h.calls.synthetic[0].text, /task was just recorded as closed/);
    assert.equal(h.state(c.sid).taskAsk.n, 1, "a fresh budget"); h.stop();
  },
  async "task close: at or above ask_at a pending close is ignored and the normal cycle runs as for a chat never asked; the rollover clears the task-close state"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(140000, "tool-calls", c.sid); h.close(c.sid);
    await h.step(141000, "stop", c.sid); assert.equal(h.calls.synthetic.length, 1, "the task-close ask");
    await h.step(150000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 2, "ask_at: the normal first ask, as for a chat never asked"); assert.ok(!/task was just recorded/.test(h.calls.synthetic[1].text));
    assert.equal(h.state(c.sid).askCount, 1); assert.ok(h.state(c.sid).taskClosedAt > 0, "the close is ignored here, not dropped");
    for (const ctx of [151000, 152000, 153000, 154000, 155000]) await h.step(ctx, "stop", c.sid);
    assert.ok(!h.has("task_close_dropped"), "no window counted at or above ask_at");
    h.notes(c.sid, 0, 400); await h.step(156000, "stop", c.sid);
    assert.equal(h.calls.compact.length, 1); assert.ok(h.has("roll_requested", /^context 156000$/), "the normal roll");
    await h.hooks.compaction({ sessionID: c.sid, agent: "orchestrator" }); await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid });
    const st = h.state(c.sid); assert.equal(st.taskClosedAt, 0); assert.equal(st.taskAsk, null, "the rollover clears all task-close state"); h.stop();
  },
  async "task close: chat_task_min at or above the chat's ask threshold logs a settings_invalid warning and is kept as written"() {
    const warn = /chat_task_min \(100000\) is at or above .*every task close is dropped.*kept as written/;
    const h = await harness({ chat_agents: ["orchestrator"], ask_at: 90000, hard_at: 600000 });
    assert.ok(h.has("settings_invalid", warn), JSON.stringify(h.logRows()));
    assert.ok(!h.has("settings_invalid", /defaults are used/), "a warning, not a correction");
    const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(85000, "tool-calls", c.sid); h.close(c.sid); await h.step(86000, "stop", c.sid);
    assert.ok(h.has("task_close_dropped", /chat_task_min \(100000\)/), "the setting is kept as written"); h.stop();
    const k = await harness({ chat_agents: ["orchestrator"], ask_at: 300000, hard_at: 600000, chat_ask_at: 100000 });
    assert.ok(k.has("settings_invalid", /chat_task_min \(100000\) is at or above the chat's ask threshold \(100000\)/), "chat_ask_at is the chat's threshold"); k.stop();
    const f = await harness({ chat_agents: ["orchestrator"], ask_at: 300000, hard_at: 600000, families: { opus: { chat_ask_at: 90000 } } });
    assert.ok(f.has("settings_invalid", /families\.opus: chat_task_min/), "a family's threshold too"); f.stop();
    const bad = await harness({ chat_agents: ["orchestrator"], ask_at: 90000, hard_at: 600000, max_asks: 0 });
    assert.ok(bad.has("settings_invalid", /max_asks.*defaults are used for these; .*kept as written/), "problems first, then the warning"); bad.stop();
    for (const s of [TC, { ask_at: 90000, hard_at: 600000 }, { chat_agents: ["orchestrator"], ask_at: 90000, hard_at: 600000, chat_task_min: 0 },
      { chat_agents: ["orchestrator"], ask_at: 300000, hard_at: 600000, chat_ask_at: 700000 }]) {
      const ok = await harness(s); assert.ok(!ok.has("settings_invalid"), "no warning for " + JSON.stringify(s)); ok.stop();
    }
  },
  // ---- gaps: another location, a compaction in flight, a session given up on ----
  async "task close: an instance of another location leaves the marker alone (no row, no ask); the chat's own location reads it"() {
    const own = await harness(TC150, { location: "main" }); const c = own.add("ses_chat", { parent: null, agent: "orchestrator", folder: own.work });
    const other = await harness(TC150, { from: own, location: path.join(own.dir, "elsewhere-1") });
    other.add("ses_chat", { parent: null, agent: "orchestrator", folder: c.work });
    for (const h of [own, other]) await h.step(100000, "tool-calls", c.sid);
    own.close(c.sid); await other.step(102000, "stop", c.sid);
    assert.ok(fs.existsSync(own.markerPath(c.sid)), "another location's instance leaves the marker alone");
    assert.ok(!own.has("task_closed") && !own.has("task_close_dropped"), "and writes no row"); assert.ok(!own.state(c.sid).taskClosedAt);
    assert.equal(other.calls.synthetic.length, 0, "no ask");
    for (const h of [other, own]) await h.step(103000, "stop", c.sid);
    assert.equal(own.logRows().filter((r) => r.event === "task_closed").length, 1, "its own location arms it");
    assert.equal(own.calls.synthetic.length, 1); assert.equal(other.calls.synthetic.length, 0); own.stop(); other.stop();
  },
  async "task close: a close that arrives while a compaction is in flight is cleared by that rollover and asks nothing"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(150000, "tool-calls", c.sid); h.notes(c.sid, 0, 400); await h.step(151000, "stop", c.sid);
    assert.equal(h.calls.compact.length, 1, "a compaction is in flight");
    const asks = h.calls.synthetic.length;
    h.close(c.sid); await h.step(152000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, asks, "no ask while the compaction runs");
    await h.hooks.compaction({ sessionID: c.sid, agent: "orchestrator" }); await h.emit("session.compaction.ended", { reason: "manual" }, { sid: c.sid });
    assert.equal(h.state(c.sid).taskClosedAt, 0, "cleared by the rollover");
    for (const ctx of [110000, 120000, 130000]) await h.step(ctx, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, asks, "no task-close ask after it"); assert.equal(h.calls.compact.length, 1); h.stop();
  },
  async "task close: a close in a session given up on (3 failed compactions) asks and compacts nothing"() {
    const h = await harness(TC150); const c = h.add("ses_chat", { parent: null, agent: "orchestrator" });
    await h.step(90000, "tool-calls", c.sid);
    for (let i = 0; i < 3; i += 1) await h.emit("session.compaction.failed", { error: { type: "x" } }, { sid: c.sid });
    assert.ok(h.has("gave_up")); assert.equal(h.state(c.sid).givenUp, true);
    h.close(c.sid);
    for (const ctx of [100000, 110000, 120000, 130000, 140000]) await h.step(ctx, "stop", c.sid);
    h.notes(c.sid, 0, 400); await h.step(141000, "stop", c.sid);
    assert.equal(h.calls.synthetic.length, 0); assert.equal(h.calls.compact.length, 0); assert.ok(!h.has("task_close_dropped")); h.stop();
  },
  // ---- an error text never throws ----
  async "a compaction request that rejects with any value (an Error, no prototype, a throwing toString or message, a Symbol, a revoked Proxy, a string, undefined) counts one failure with one compaction_failed row; nothing is unhandled"() {
    const revoked = Proxy.revocable({}, {}); revoked.revoke();
    const values = {
      error: new Error("refused"), bare: Object.create(null), string: "refused",
      toString: { toString() { throw new Error("x"); } }, message: Object.defineProperty({}, "message", { get() { throw new Error("x"); } }),
      symbol: Symbol("nope"), proxy: revoked.proxy, nothing: undefined,
    };
    const problems = [];      // every value is tried, so one failing value does not hide another
    for (const [label, v] of Object.entries(values)) {
      let h = null;
      try {
        const unhandled = await unhandledDuring(async () => {
          h = await harness({}, { compactReject: [v] });
          await h.step(116000); h.notes(); await h.step(117000);
          assert.equal(h.calls.compact.length, 1, label + ": one request");
        });
        assert.equal(unhandled.length, 0, label + ": no unhandled rejection");
        const rows = h.logRows().filter((r) => r.event === "compaction_failed");
        assert.equal(rows.length, 1, label + ": one compaction_failed row"); assert.match(rows[0].reason, /^compact: \S/, label);
        const st = h.state(); assert.equal(st.failures, 1, label + ": one failure"); assert.equal(st.rollingAt, 0, label + ": nothing pending");
      } catch (e) {     // the thrown value may be one of the odd ones above: its text is read safely
        let why = "a check threw"; try { if (e instanceof Error) why = e.message.split("\n")[0]; } catch { /* keep the fixed text */ }
        problems.push(why.startsWith(label + ":") ? why : label + ": " + why);
      } finally { if (h) h.stop(); }
    }
    assert.deepEqual(problems, [], problems.join(" / "));
  },
  // ---- the shared settings file (agentgraph-plugins.json, section "rollover") ----
  async "shared file: the four plugins carry the same shared-settings block"() {
    const blocks = ["harvest", "mode", "output-caps", "rollover"].map((q) => {
      const text = fs.readFileSync(path.join(__dirname, "..", q + "-plugin", "index.js"), "utf8");
      const a = text.indexOf("// ---- shared settings file (this block"), mark = "// ---- end of the shared settings file block ----";
      assert.ok(a >= 0 && text.indexOf(mark) > a, q + ": block markers");
      return text.slice(a, text.indexOf(mark) + mark.length);
    });
    // the extraction must find a real block in each of the four files, so an empty comparison cannot pass
    assert.equal(blocks.length, 4);
    for (const b of blocks) assert.ok(b.length > 1500 && b.includes("function sharedFilePath") && b.includes("function readSharedSettings"), "a block of the real size: " + b.length);
    for (const b of blocks.slice(1)) assert.equal(b, blocks[0]);
  },
  async "shared file: where it is looked for (table)"() {
    const { sharedFilePath } = require("./index.js");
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
  async "shared file: none means today's behaviour and no log line"() {
    const h = await harness({}, { plainOwn: true }); await h.step(31000); assert.equal(h.calls.synthetic.length, 0, "ask_at is the default 150,000");
    await h.step(151000); assert.equal(h.calls.synthetic.length, 1); assert.equal(h.logRows().filter((r) => r.event === "settings_invalid").length, 0); h.stop();
  },
  async "shared file: a shared key applies when the own file lacks it (or has no file at all)"() {
    const h = await harness({}, { plainOwn: true, shared: { rollover: { ask_at: 30000, hard_at: 600000 } } });
    await h.step(31000); assert.equal(h.calls.synthetic.length, 1, "ask_at 30,000 from the shared file"); assert.equal(h.logRows().filter((r) => r.event === "settings_invalid").length, 0); h.stop();
    const own = await harness({ hard_at: 500000 }, { plainOwn: true, shared: { rollover: { ask_at: 30000 } } });
    await own.step(31000); assert.equal(own.calls.synthetic.length, 1, "the own file gives hard_at, the shared file ask_at"); own.stop();
    const off = await harness({}, { plainOwn: true, shared: { rollover: { enabled: false } } });
    await off.step(151000); assert.equal(off.calls.synthetic.length, 0, "enabled: false from the shared file"); off.stop();
    const fam = await harness({}, { plainOwn: true, shared: { rollover: { families: { opus: { ask_at: 50000, hard_at: 70000 } } } } });
    await fam.emit("session.step.started", { agent: "impl-openai", model: { id: "claude-opus-5" } });
    await fam.step(55000); assert.equal(fam.calls.synthetic.length, 1, "a family override from the shared file"); fam.stop();
    const famOwn = await harness({ families: { opus: { ask_at: 60000, hard_at: 70000 } } }, { plainOwn: true, shared: { rollover: { families: { opus: { ask_at: 50000, hard_at: 65000 } } } } });
    await famOwn.emit("session.step.started", { agent: "impl-openai", model: { id: "claude-opus-5" } });
    await famOwn.step(55000); assert.equal(famOwn.calls.synthetic.length, 0, "the own family override wins"); await famOwn.step(61000); assert.equal(famOwn.calls.synthetic.length, 1); famOwn.stop();
    // a lane file is read again when it changes, and the shared values stay under it
    const live = await harness({}, { plainOwn: true, shared: { rollover: { ask_at: 30000 } } });
    fs.writeFileSync(live.settingsFile, JSON.stringify({ agentgraph_bin: JSON.parse(fs.readFileSync(live.settingsFile, "utf8")).agentgraph_bin, ask_at: 90000 }));
    const t = new Date(Date.now() + 5000); fs.utimesSync(live.settingsFile, t, t);
    await live.step(31000); assert.equal(live.calls.synthetic.length, 0, "the own file's ask_at 90,000 wins once it is there");
    fs.writeFileSync(live.settingsFile, JSON.stringify({ agentgraph_bin: "/nowhere" })); const t2 = new Date(Date.now() + 10000); fs.utimesSync(live.settingsFile, t2, t2);
    await live.step(32000); assert.equal(live.calls.synthetic.length, 1, "and the shared ask_at shows again when it is gone"); live.stop();
  },
  async "shared file: the own file's key wins over the shared one"() {
    const h = await harness({ ask_at: 50000, hard_at: 600000 }, { plainOwn: true, shared: { rollover: { ask_at: 30000, hard_at: 400000 } } });
    await h.step(31000); assert.equal(h.calls.synthetic.length, 0, "not at the shared 30,000");
    await h.step(51000); assert.equal(h.calls.synthetic.length, 1, "at the own 50,000"); h.stop();
    const bad = await harness({ ask_at: "soon" }, { plainOwn: true, shared: { rollover: { ask_at: 30000 } } });
    await bad.step(31000); assert.equal(bad.calls.synthetic.length, 1, "an own value that is not valid does not hide the shared one"); assert.ok(bad.has("settings_invalid", /ask_at/)); bad.stop();
  },
  async "shared file: a variable wins over both files"() {
    const h = await harness({ state_dir: path.join(root, "own-state") }, { plainOwn: true, shared: { rollover: { ask_at: 30000, state_dir: path.join(root, "shared-state") } } });
    await h.step(31000); assert.equal(h.calls.synthetic.length, 1);
    assert.ok(h.state(), "AGENTGRAPH_ROLLOVER_HOME holds the state"); assert.ok(!fs.existsSync(path.join(root, "own-state")) && !fs.existsSync(path.join(root, "shared-state")));
    process.env.AGENTGRAPH_ROLLOVER = "off";
    try { await h.step(32000); await h.step(60000); assert.equal(h.calls.synthetic.length, 1, "AGENTGRAPH_ROLLOVER=off wins over the shared settings"); } finally { delete process.env.AGENTGRAPH_ROLLOVER; }
    h.stop();
  },
  async "shared file: bad JSON, a non-object file, a non-object section, an unknown section and an unknown key each give one warning and change nothing else"() {
    const big = JSON.stringify({ rollover: { ask_at: 30000 }, pad: "x".repeat(300 * 1024) });
    const table = [["bad JSON", "{ nope", /does not parse/, 0], ["a list", "[1]", /not an object/, 0], ["oversize", big, /larger than 256 KB/, 0],
      ["a section that is not an object", { rollover: [1] }, /rollover: not an object/, 0], ["an unknown section", { rollover: { ask_at: 30000 }, extras: {} }, /unknown section "extras"/, 1],
      ["an unknown key", { rollover: { ask_at: 30000, nope: 1 } }, /rollover\.nope: unknown setting/, 1], ["a bad value", { rollover: { ask_at: "soon", max_asks: 2 } }, /rollover\.ask_at: must be a number/, 0],
      ["an unknown family", { rollover: { ask_at: 30000, families: { gpt: {} } } }, /rollover\.families\.gpt: unknown family/, 1]];
    for (const [label, shared, re, asks] of table) {
      const h = await harness({}, { plainOwn: true, shared });
      await h.step(31000);
      const rows = h.logRows().filter((r) => r.event === "settings_invalid");
      assert.equal(rows.length, 1, label + ": " + JSON.stringify(rows)); assert.match(rows[0].reason, re, label);
      assert.equal(h.calls.synthetic.length, asks, label); h.stop();
    }
  },
  async "shared file and own file: names that every object inherits (constructor, toString, __proto__) are unknown keys and families, never a throw"() {
    const before = Object.getOwnPropertyNames(Object.prototype).sort().join();
    const count = (reason, needle) => reason.split(needle).length - 1;
    // in the shared section: one warning per key, the good key still applies
    const top = '{"rollover":{"toString":1,"constructor":1,"__proto__":{"x":1},"ask_at":30000}}';
    const h = await harness({}, { plainOwn: true, shared: top }); await h.step(31000);
    let rows = h.logRows().filter((r) => r.event === "settings_invalid"); assert.equal(rows.length, 1, JSON.stringify(rows));
    for (const k of ["toString", "constructor", "__proto__"]) assert.equal(count(rows[0].reason, "rollover." + k + ": unknown setting"), 1, k);
    assert.equal(h.calls.synthetic.length, 1, "ask_at from the shared file applies"); h.stop();
    // as family names and as keys inside a family, and as section names
    const fam = '{"constructor":{},"toString":1,"__proto__":{},"rollover":{"ask_at":30000,"families":{"toString":{},"constructor":{},"__proto__":{"ask_at":1},"opus":{"constructor":1,"ask_at":25000,"hard_at":40000}}}}';
    const g = await harness({}, { plainOwn: true, shared: fam }); await g.step(31000);
    rows = g.logRows().filter((r) => r.event === "settings_invalid"); assert.equal(rows.length, 1, JSON.stringify(rows));
    for (const k of ["constructor", "toString", "__proto__"]) assert.equal(count(rows[0].reason, 'unknown section "' + k + '"'), 1, "section " + k);
    for (const k of ["toString", "constructor", "__proto__"]) assert.equal(count(rows[0].reason, "rollover.families." + k + ": unknown family"), 1, "family " + k);
    assert.equal(count(rows[0].reason, "rollover.families.opus.constructor: unknown setting"), 1);
    assert.equal(g.calls.synthetic.length, 1); g.stop();
    // in the plugin's own file (no unknown-key warning there, as before): the file is not dropped, the other key applies, a bad family name is one warning
    const own = '{"toString":1,"constructor":1,"__proto__":{"x":1},"ask_at":30000,"families":{"constructor":{"ask_at":1},"__proto__":{}}}';
    const o = await harness({}, { rawSettings: own }); await o.step(31000);
    rows = o.logRows().filter((r) => r.event === "settings_invalid"); assert.equal(rows.length, 1, JSON.stringify(rows));
    assert.equal(count(rows[0].reason, "families.constructor: unknown family"), 1); assert.equal(count(rows[0].reason, "families.__proto__: unknown family"), 1);
    assert.ok(!/unknown setting/.test(rows[0].reason)); assert.equal(o.calls.synthetic.length, 1, "ask_at from the own file applies"); o.stop();
    // the own file's key wins over the shared one with hostile names in both
    const w = await harness({}, { rawSettings: '{"constructor":1,"ask_at":50000}', shared: top }); await w.step(31000);
    assert.equal(w.calls.synthetic.length, 0, "the own ask_at wins"); await w.step(51000); assert.equal(w.calls.synthetic.length, 1); w.stop();
    assert.equal(Object.getOwnPropertyNames(Object.prototype).sort().join(), before); assert.equal(({}).x, undefined); assert.equal({}.constructor, Object);
  },
  async "shared file: a relative OPENCODE_CONFIG_DIR is ignored, the file under the home folder is used"() {
    const homeCfg = path.join(os.homedir(), ".config", "opencode");
    fs.mkdirSync(homeCfg, { recursive: true });
    const file = path.join(homeCfg, SHARED_NAME);
    fs.writeFileSync(file, JSON.stringify({ rollover: { ask_at: 30000 } }));
    try {
      const h = await harness({}, { plainOwn: true }); await h.step(31000); assert.equal(h.calls.synthetic.length, 0, "an absolute folder with no file: nothing"); h.stop();
      const g = await harness({}, { plainOwn: true, configEnv: "relative-config-folder" }); await g.step(31000); assert.equal(g.calls.synthetic.length, 1, "a relative folder is not used: the home folder's file is"); g.stop();
    } finally { fs.rmSync(file, { force: true }); }
  },
};

(async () => {
  let failed = 0, skipped = 0;
  for (const [name, fn] of Object.entries(cases)) {
    try { await fn(); console.log("ok   " + name); } catch (e) { failed += 1; console.log("FAIL " + name + ": " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e)); }
  }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a fake command may still hold a folder on Windows; the system cleans the temp folder */ }
  console.log(failed ? `${failed} failed` : skipped ? `${Object.keys(cases).length - skipped} passed, ${skipped} skipped` : `all ${Object.keys(cases).length} passed`);
  process.exit(failed ? 1 : 0);
})();
