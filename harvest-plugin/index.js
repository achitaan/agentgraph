// Harvest plugin (OpenCode 2.3.x server plugin, V2 API: module.exports = {id, setup(ctx)}).
// Keeps session harvesting running by itself: when a session settles (goes idle), and once shortly after start, it runs
// `agentgraph harvest --quiet --plugin-tick` as a detached-from-the-event-loop child process. The `--plugin-tick` flag lets the
// heartbeat record `source: "plugin"`, which proves the loop is alive. No model is called, no cost is added, and no message text is read:
// the plugin looks only at the TYPE of an event (and its status or finish fields), never at what was said.
// Rapid idle events are coalesced (debounceMs), two runs never overlap, runs are at least minIntervalMs apart, and an event that arrives
// during a run queues at most ONE follow-up. A child that hangs is killed after timeoutMs (45 s); it is given a --time-budget at least 10 s shorter, so a slow harvest ends itself first. Nothing here throws into OpenCode or blocks it.
// It cannot get stuck: a failed or ended event stream is subscribed again after a capped, doubling pause; a keepalive timer asks for a run
// every keepaliveMs even when no event ever comes; every run ends by exit, error or timeout, so the single-flight lock is always released,
// and failures are only counted (state().consecutiveFailures), never a reason to stop.
// On native Windows (or with options.python) it runs `python -P -m agentgraph.cli harvest ...` instead of the sh script bin/agentgraph.
// Off switch: AGENTGRAPH_HARVEST=off (or 0, false), or options.enabled = false, or {"harvest": {"enabled": false}} in agentgraph-plugins.json (the variable wins). See README.md.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

const DEFAULTS = { debounceMs: 30000, minIntervalMs: 60000, startupDelayMs: 5000, timeoutMs: 45000, keepaliveMs: 600000, reconnectBaseMs: 2000, reconnectMaxMs: 60000 };
const SETTLED = new Set(["idle", "settled", "completed", "done", "finished"]);
const EXECUTION_DONE = new Set(["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"]);

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ---- shared settings file (this block is the same in all four plugins; a test compares the copies) ----
// agentgraph-plugins.json in OpenCode's config folder ($OPENCODE_CONFIG_DIR when it is set and absolute, else <home>/.config/opencode) is an optional
// place for the settings of the four behaviour plugins: {"rollover": {...}, "output_caps": {...}, "mode": {...}, "harvest": {...}}. Each plugin reads its own
// section once at setup. Per key the order is: environment variable, the plugin's own file, this file's section, the default. It never throws:
// a file that is missing is no change; one that is too big (over 256 KB), unreadable or not JSON is ignored with one warning, and so is
// an unknown section or a section that is not an object (a plugin only reports on its own section's shape).
const SHARED_FILE = "agentgraph-plugins.json";
const SHARED_LIMIT = 256 * 1024;
const SHARED_SECTIONS = ["rollover", "output_caps", "mode", "harvest"];
// an absolute folder by the rule the agentgraph tools use: on Windows a drive letter with a separator or a UNC prefix, elsewhere a leading /
// a key of the file as it may appear in a warning: short, printable
const sharedKey = (k) => String(k).slice(0, 40).replace(/[^\x20-\x7e]/g, "?");
const sharedAbs = (v, win) => typeof v === "string" && (win ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(v) : v.startsWith("/"));
// where the file is, or null when there is no usable folder (no absolute home)
function sharedFilePath(env = process.env, home = os.homedir(), win = path.sep === "\\") {
  const pm = win ? path.win32 : path.posix;
  const given = env && env.OPENCODE_CONFIG_DIR;
  if (sharedAbs(given, win)) return pm.join(given, SHARED_FILE);
  return sharedAbs(home, win) ? pm.join(home, ".config", "opencode", SHARED_FILE) : null;
}
// {values: the section as written (undefined when there is none), warnings: lines to report}
function readSharedSettings(section, opts = {}) {
  const out = { values: undefined, warnings: [] };
  try {
    const file = sharedFilePath(opts.env, opts.home, opts.win);
    if (!file) return out;
    let st;
    try { st = fs.statSync(file); } catch (e) { if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return out; throw e; }
    if (!st.isFile()) { out.warnings.push(`${SHARED_FILE}: not a file; ignored`); return out; }
    if (st.size > SHARED_LIMIT) { out.warnings.push(`${SHARED_FILE}: larger than 256 KB; ignored`); return out; }
    const buf = fs.readFileSync(file);
    if (buf.length > SHARED_LIMIT) { out.warnings.push(`${SHARED_FILE}: larger than 256 KB; ignored`); return out; }
    let doc;
    try { doc = JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, "")); } catch { out.warnings.push(`${SHARED_FILE}: does not parse as JSON; ignored`); return out; }
    if (!isObj(doc)) { out.warnings.push(`${SHARED_FILE}: not an object; ignored`); return out; }
    for (const key of Object.keys(doc)) {
      if (!SHARED_SECTIONS.includes(key)) out.warnings.push(`${SHARED_FILE}: unknown section "${sharedKey(key)}"; ignored`);
    }
    if (Object.prototype.hasOwnProperty.call(doc, section)) {
      if (isObj(doc[section])) out.values = doc[section]; else out.warnings.push(`${SHARED_FILE} ${section}: not an object; ignored`);
    }
  } catch { out.values = undefined; out.warnings.push(`${SHARED_FILE}: cannot be read; ignored`); }
  return out;
}
// ---- end of the shared settings file block ----
const ms = (v, d) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
const lower = (v) => (typeof v === "string" ? v.toLowerCase() : "");

// the time budget (seconds) handed to the child, always strictly below the kill timeout so the child ends itself, with its writes done,
// before it is killed: 10 s of margin from a 15 s timeout up (the default 45 s gives 35), 60% of a shorter one; options.timeBudgetSec can only lower it
function budgetFor(timeoutMs, wanted) {
  const secs = timeoutMs / 1000;
  const safe = secs >= 15 ? Math.floor(secs) - 10 : Math.max(0.001, Math.floor(secs * 0.6 * 1000) / 1000);
  return typeof wanted === "number" && Number.isFinite(wanted) && wanted > 0 ? Math.min(wanted, safe) : safe;
}

// the payload of an event: V2 puts it in `data`, older shapes in `properties`
const payload = (ev) => (isObj(ev.data) ? ev.data : isObj(ev.properties) ? ev.properties : {});

// true when the event says a session has settled; only types, status and finish fields are looked at, never message text
function isSettled(ev) {
  try {
    if (!isObj(ev) || typeof ev.type !== "string") return false;
    const p = payload(ev), info = isObj(p.info) ? p.info : {};
    if (ev.type === "session.idle" || EXECUTION_DONE.has(ev.type)) return true;
    if (ev.type === "session.status") {
      const s = p.status !== undefined ? p.status : info.status;
      return lower(isObj(s) ? s.type : s) === "idle";
    }
    if (ev.type === "session.updated") {
      const o = p.idle_outcome !== undefined ? p.idle_outcome : info.idle_outcome;
      if (o !== undefined && o !== null && o !== "") return true;
      const s = p.status !== undefined ? p.status : info.status;
      return SETTLED.has(lower(isObj(s) ? s.type : s));
    }
    if (ev.type === "message.updated") return lower(p.finish !== undefined ? p.finish : info.finish) === "stop";
  } catch { /* an odd event is ignored */ }
  return false;
}

const falsy = (v) => ["off", "0", "false"].includes(String(v || "").toLowerCase());

// where the agentgraph command is: an absolute options.bin, else an absolute $AGENTGRAPH_BIN (a relative one is never run), else the orchestration checkout in the config folder
function binPath(options) {
  if (typeof options.bin === "string" && path.isAbsolute(options.bin)) return options.bin;
  if (process.env.AGENTGRAPH_BIN && path.isAbsolute(process.env.AGENTGRAPH_BIN)) return process.env.AGENTGRAPH_BIN;
  return path.join(os.homedir(), ".config", "opencode", "orchestration", "bin", "agentgraph");
}

// is the command explicitly chosen (an absolute options.bin or $AGENTGRAPH_BIN)? Then it is run as it is on POSIX, even when options.python is set
function customBin(options) {
  return (typeof options.bin === "string" && path.isAbsolute(options.bin)) || !!(process.env.AGENTGRAPH_BIN && path.isAbsolute(process.env.AGENTGRAPH_BIN));
}

// Native Windows has no `sh`, so bin/agentgraph (a /bin/sh script) cannot be run there. The same command is `python -P -m agentgraph.cli`
// with the folder above bin/ as PYTHONPATH (what bin\agentgraph.cmd does). Python: options.python, else `py -3`, then `python` (3.11 or newer);
// each prints its real sys.executable (as UTF-8, whatever the console code page, so a non-ASCII user folder is read right), so a kill ends Python itself and the Windows Store stub (which prints nothing) is passed over.
const PYTHON_PROBE = "import sys; sys.exit(1) if sys.version_info < (3, 11) else print(sys.executable)";
function probePython(execFileSync) {
  for (const [file, lead] of [["py", ["-3"]], ["python", []]]) {
    try {
      const out = String(execFileSync(file, [...lead, "-c", PYTHON_PROBE], { encoding: "utf8", timeout: 1500, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } }));
      const line = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).pop();
      if (line) return line;
    } catch { /* try the next one */ }
  }
  return null;
}

// the harvest section of the shared settings file: one key, `enabled`, with the meaning of AGENTGRAPH_HARVEST (true or "on"/"1"/"true", false or "off"/"0"/"false");
// returns {enabled} (undefined when not set) and adds a line to `warnings` for every key that is not understood
function harvestShared(values, warnings) {
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    if (k !== "enabled") { warnings.push(`${SHARED_FILE} harvest.${sharedKey(k)}: unknown setting; ignored`); continue; }
    const w = typeof v === "string" ? v.toLowerCase() : v;
    if (w === true || w === "on" || w === "1" || w === "true") out.enabled = true;
    else if (w === false || w === "off" || w === "0" || w === "false") out.enabled = false;
    else warnings.push(`${SHARED_FILE} harvest.enabled: must be true or false (or on, off); ignored`);
  }
  return out;
}

// a warning goes to options.warn when that is a function (and is in dispose.warnings); it is never printed, so a terminal client stays clean; it never throws
function report(options, warnings) {
  for (const line of warnings) {
    try { if (options && typeof options.warn === "function") options.warn(line); } catch { /* a warning is best effort */ }
  }
}

function noop(reason, warnings = []) {
  const dispose = () => {};
  dispose.warnings = warnings;
  dispose.trigger = () => {};
  dispose.state = () => ({ enabled: false, reason, running: false, pending: false, spawns: 0, consecutiveFailures: 0, reconnects: 0, disposed: true });
  return dispose;
}

module.exports = {
  id: "agentgraph-harvest",
  isSettled,
  sharedFilePath,
  readSharedSettings,
  async setup(ctx) {
    try {
      const options = isObj(ctx) && isObj(ctx.options) ? ctx.options : {};
      if (options.enabled === false) return noop("options");
      // the shared settings file (agentgraph-plugins.json, section "harvest"): AGENTGRAPH_HARVEST, when it is set, wins over it
      const shared = readSharedSettings("harvest");
      const warnings = shared.warnings.slice();
      let fromFile = {};
      try { if (shared.values) fromFile = harvestShared(shared.values, warnings); } catch { fromFile = {}; warnings.push(`${SHARED_FILE} harvest: could not be checked; ignored`); }
      report(options, warnings);
      const envValue = process.env.AGENTGRAPH_HARVEST;
      const envSet = typeof envValue === "string" && envValue !== "";
      if (envSet ? falsy(envValue) : fromFile.enabled === false) return noop(envSet ? "env" : "settings", warnings);

      const debounceMs = ms(options.debounceMs, DEFAULTS.debounceMs);
      const minIntervalMs = ms(options.minIntervalMs, DEFAULTS.minIntervalMs);
      const timeoutMs = ms(options.timeoutMs, DEFAULTS.timeoutMs);
      const startupDelay = options.startupDelayMs === null || options.startupDelayMs === false ? null : ms(options.startupDelayMs, DEFAULTS.startupDelayMs);
      // a keepalive request every keepaliveMs, so harvesting goes on even when the event stream misses events or never works; null/false/0 turns it off
      const keepalive = options.keepaliveMs === null || options.keepaliveMs === false ? null : ms(options.keepaliveMs, DEFAULTS.keepaliveMs);
      const reconnectBase = Math.max(1, ms(options.reconnectBaseMs, DEFAULTS.reconnectBaseMs));
      const reconnectMax = Math.max(reconnectBase, ms(options.reconnectMaxMs, DEFAULTS.reconnectMaxMs));
      const spawn = typeof options.spawn === "function" ? options.spawn : cp.spawn;
      const platform = typeof options.platform === "string" && options.platform ? options.platform : process.platform;
      const explicitPython = typeof options.python === "string" && options.python.trim() ? options.python.trim() : null;
      const execFileSync = typeof options.execFileSync === "function" ? options.execFileSync : cp.execFileSync;
      const resolvePython = typeof options.resolvePython === "function" ? options.resolvePython : () => probePython(execFileSync);
      const args = ["harvest", "--quiet", "--plugin-tick", "--time-budget", String(budgetFor(timeoutMs, options.timeBudgetSec))];
      if (typeof options.home === "string" && options.home) args.push("--home", options.home);
      if (typeof options.db === "string" && options.db) args.push("--db", options.db);

      let disposed = false, running = false, pending = false, spawns = 0, lastFinish = -Infinity, failures = 0, reconnects = 0;
      // the Python found by the probe is remembered, so the (blocking) lookup is not repeated on every run; a failed lookup is retried after 10 minutes
      let foundPython, pythonFailedAt = -Infinity;
      const pythonExe = () => {
        if (explicitPython) return explicitPython;
        if (foundPython) return foundPython;
        if (Date.now() - pythonFailedAt < 600000) return null;
        let got = null;
        try { got = resolvePython(); } catch { /* no Python */ }
        if (typeof got === "string" && got.trim()) return (foundPython = got.trim());
        pythonFailedAt = Date.now();
        return null;
      };
      // what to start: the agentgraph command itself on POSIX, `python -P -m agentgraph.cli` on Windows (or when options.python is set and no command is chosen); null skips the run silently
      function launch() {
        const bin = binPath(options);
        if (platform !== "win32" && !(explicitPython && !customBin(options))) {
          fs.accessSync(bin, fs.constants.X_OK);
          return { cmd: bin, argv: args, env: process.env };
        }
        fs.accessSync(bin, fs.constants.F_OK);   // the checkout is there (the extensionless script is only a marker on Windows: it is never started)
        const py = pythonExe();
        if (!py) return null;
        return { cmd: py, argv: ["-P", "-m", "agentgraph.cli", ...args], env: { ...process.env, PYTHONPATH: path.dirname(path.dirname(bin)), PYTHONIOENCODING: "utf-8" } };
      }

      let child = null, timer = null, startTimer = null, guard = null, keepTimer = null, reconnectTimer = null, wakeReconnect = null;
      const unref = (t) => { try { if (t && t.unref) t.unref(); } catch { /* ignore */ } return t; };
      const killChild = () => { try { if (child && typeof child.kill === "function") child.kill("SIGKILL"); } catch { /* already gone */ } };

      // arm the one debounce timer (never more than one); the delay respects both the debounce and the gap since the last finished run
      function arm() {
        if (disposed || timer) return;
        const delay = Math.max(debounceMs, lastFinish + minIntervalMs - Date.now());
        timer = unref(setTimeout(() => { timer = null; run(); }, delay));
      }
      // an event says a session settled
      function request() {
        if (disposed) return;
        if (running) { pending = true; return; }
        arm();
      }
      function run() {
        try {
          if (disposed || running) return;
          let target = null;
          try { target = launch(); } catch { /* no usable command */ }
          if (!target) return;   // no usable command or Python: skip silently
          running = true;
          spawns++;
          let finished = false;
          const finish = (ok) => {
            if (finished) return;
            finished = true;
            clearTimeout(guard);
            guard = null;
            child = null;
            running = false;
            failures = ok === true ? 0 : failures + 1;   // counted for state() only; it never stops a later run
            lastFinish = Date.now();
            if (pending && !disposed) { pending = false; arm(); }
          };
          let c;
          try {
            c = spawn(target.cmd, target.argv, { stdio: "ignore", env: target.env, detached: false, windowsHide: true });
          } catch { finish(false); return; }
          child = c;
          if (!c || typeof c.on !== "function") { finish(false); return; }
          // a Python that is gone (ENOENT: uninstalled or moved since it was found) is forgotten, so the next run looks again instead of using a dead path forever
          const spawnedCmd = target.cmd;
          const onError = (err) => {
            try { if (err && err.code === "ENOENT" && foundPython === spawnedCmd) { foundPython = undefined; pythonFailedAt = -Infinity; } } catch { /* ignore */ }
            finish(false);
          };
          try { c.on("error", onError); c.on("exit", (code) => finish(code === 0)); c.on("close", (code) => finish(code === 0)); } catch { finish(false); return; }
          try { if (typeof c.unref === "function") c.unref(); } catch { /* ignore */ }
          guard = unref(setTimeout(() => { killChild(); finish(false); }, timeoutMs));
        } catch { running = false; child = null; failures++; }
      }

      if (startupDelay !== null) startTimer = unref(setTimeout(() => { startTimer = null; run(); }, startupDelay));

      // the event stream: when subscribe throws or its stream ends while the plugin lives, subscribe again after a capped, doubling pause
      // (reset by the next event that really arrives); a stream that goes quiet without ending is covered by the keepalive
      const stop = new AbortController();
      const pause = (delay) => new Promise((resolve) => {
        wakeReconnect = resolve;
        reconnectTimer = unref(setTimeout(resolve, delay));
      });
      async function listen() {
        let delay = reconnectBase;
        while (!disposed) {
          try {
            for await (const ev of ctx.event.subscribe({ signal: stop.signal })) {
              if (disposed) return;
              delay = reconnectBase;
              try { if (isSettled(ev)) request(); } catch { /* one bad event never ends the loop */ }
            }
          } catch { /* the subscription failed or ended */ }
          if (disposed) return;
          await pause(delay);
          wakeReconnect = null; reconnectTimer = null;
          delay = Math.min(delay * 2, reconnectMax);
          reconnects++;
        }
      }
      try {
        if (isObj(ctx) && isObj(ctx.event) && typeof ctx.event.subscribe === "function") void listen().catch(() => {});
      } catch { /* no subscription: the startup tick and the keepalive still run */ }

      if (keepalive !== null && keepalive > 0) keepTimer = unref(setInterval(() => { try { request(); } catch { /* ignore */ } }, keepalive));

      const dispose = () => {
        try {
          disposed = true; pending = false;
          try { stop.abort(); } catch { /* ignore */ }
          clearTimeout(timer); clearTimeout(startTimer); clearTimeout(guard); clearTimeout(reconnectTimer); clearInterval(keepTimer);
          timer = startTimer = guard = keepTimer = reconnectTimer = null;
          try { if (wakeReconnect) wakeReconnect(); } catch { /* ignore */ }
          killChild();
        } catch { /* never throws */ }
      };
      dispose.warnings = warnings;
      dispose.trigger = request;   // as if a session had settled, so a test can drive it
      dispose.state = () => ({ enabled: true, running, pending, spawns, consecutiveFailures: failures, reconnects, disposed, waiting: !!timer, args: args.slice() });
      return dispose;
    } catch {
      return noop("error");
    }
  },
};
