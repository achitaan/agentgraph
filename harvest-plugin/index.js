// Harvest plugin (OpenCode 2.3.x server plugin, V2 API: module.exports = {id, setup(ctx)}).
// Keeps session harvesting running by itself: when a session settles (goes idle), and once shortly after start, it runs
// `agentgraph harvest --quiet --plugin-tick` as a detached-from-the-event-loop child process. The `--plugin-tick` flag lets the
// heartbeat record `source: "plugin"`, which proves the loop is alive. No model is called, no cost is added, and no message text is read:
// the plugin looks only at the TYPE of an event (and its status or finish fields), never at what was said.
// Rapid idle events are coalesced (debounceMs), two runs never overlap, runs are at least minIntervalMs apart, and an event that arrives
// during a run queues at most ONE follow-up. A child that hangs is killed after timeoutMs. Nothing here throws into OpenCode or blocks it.
// Off switch: AGENTGRAPH_HARVEST=off (or 0, false), or options.enabled = false. See README.md.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");

const DEFAULTS = { debounceMs: 30000, minIntervalMs: 60000, startupDelayMs: 5000, timeoutMs: 30000 };
const SETTLED = new Set(["idle", "settled", "completed", "done", "finished"]);
const EXECUTION_DONE = new Set(["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"]);

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const ms = (v, d) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
const lower = (v) => (typeof v === "string" ? v.toLowerCase() : "");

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

function noop(reason) {
  const dispose = () => {};
  dispose.trigger = () => {};
  dispose.state = () => ({ enabled: false, reason, running: false, pending: false, spawns: 0, disposed: true });
  return dispose;
}

module.exports = {
  id: "agentgraph-harvest",
  isSettled,
  async setup(ctx) {
    try {
      const options = isObj(ctx) && isObj(ctx.options) ? ctx.options : {};
      if (options.enabled === false) return noop("options");
      if (falsy(process.env.AGENTGRAPH_HARVEST)) return noop("env");

      const debounceMs = ms(options.debounceMs, DEFAULTS.debounceMs);
      const minIntervalMs = ms(options.minIntervalMs, DEFAULTS.minIntervalMs);
      const timeoutMs = ms(options.timeoutMs, DEFAULTS.timeoutMs);
      const startupDelay = options.startupDelayMs === null || options.startupDelayMs === false ? null : ms(options.startupDelayMs, DEFAULTS.startupDelayMs);
      const spawn = typeof options.spawn === "function" ? options.spawn : cp.spawn;
      const args = ["harvest", "--quiet", "--plugin-tick"];
      if (typeof options.home === "string" && options.home) args.push("--home", options.home);
      if (typeof options.db === "string" && options.db) args.push("--db", options.db);

      let disposed = false, running = false, pending = false, spawns = 0, lastFinish = -Infinity;
      let child = null, timer = null, startTimer = null, guard = null;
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
          const bin = binPath(options);
          try { fs.accessSync(bin, fs.constants.X_OK); } catch { return; }   // no usable command: skip silently
          running = true;
          spawns++;
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(guard);
            child = null;
            running = false;
            lastFinish = Date.now();
            if (pending && !disposed) { pending = false; arm(); }
          };
          let c;
          try {
            c = spawn(bin, args, { stdio: "ignore", env: process.env, detached: false, windowsHide: true });
          } catch { finish(); return; }
          child = c;
          if (!c || typeof c.on !== "function") { finish(); return; }
          try { c.on("error", finish); c.on("exit", finish); c.on("close", finish); } catch { finish(); return; }
          try { if (typeof c.unref === "function") c.unref(); } catch { /* ignore */ }
          guard = unref(setTimeout(() => { killChild(); finish(); }, timeoutMs));
        } catch { running = false; child = null; }
      }

      if (startupDelay !== null) startTimer = unref(setTimeout(() => { startTimer = null; run(); }, startupDelay));

      const stop = new AbortController();
      try {
        if (isObj(ctx) && isObj(ctx.event) && typeof ctx.event.subscribe === "function") {
          void (async () => {
            try { for await (const ev of ctx.event.subscribe({ signal: stop.signal })) { if (disposed) break; if (isSettled(ev)) request(); } } catch { /* the subscription ended */ }
          })();
        }
      } catch { /* no subscription: the startup tick still runs */ }

      const dispose = () => {
        try {
          disposed = true; pending = false;
          try { stop.abort(); } catch { /* ignore */ }
          clearTimeout(timer); clearTimeout(startTimer); clearTimeout(guard);
          timer = startTimer = guard = null;
          killChild();
        } catch { /* never throws */ }
      };
      dispose.trigger = request;   // as if a session had settled, so a test can drive it
      dispose.state = () => ({ enabled: true, running, pending, spawns, disposed, waiting: !!timer, args: args.slice() });
      return dispose;
    } catch {
      return noop("error");
    }
  },
};
