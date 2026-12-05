// Auto / Ask mode plugin (OpenCode 2.3.x server plugin, V2 API: module.exports = {id, setup(ctx)}).
// The web page and the Desktop app keep one small file, agentgraph-mode.json, beside the preset file in OpenCode's config folder:
// {"version": 1, "mode": "ask" | "auto", "updated": "..."}. In "auto" this plugin adds ONE short entry at the END of the system prompt
// of every turn, telling the agents the user opted out of clarifying questions and plan confirmations. In "ask" (the default, and the
// answer to a missing or damaged file) it adds nothing at all. The file is checked by modification time on every turn (one stat), so a
// change made in the page applies on the very next turn, with no restart. The entry goes last so the start of the prompt (the cached
// prefix) is never changed. It is never added twice. Nothing here throws into OpenCode. Off switch: AGENTGRAPH_MODE_PLUGIN=off. See README.md.
// The same hook also tells the `council` agent which seats exist: the seat NAMES (the keys of the active council preset in
// oh-my-opencode-slim.json, beside the mode file) become one line at the end of its system prompt, so seats added, removed or renamed in
// the page need no edit of the council's prompt. Only the key names are kept; prompts, models and every other setting are never exposed.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FILE_NAME = "agentgraph-mode.json";
const READ_LIMIT = 4096;
const AUTO_TEXT = "Execution mode: AUTO. The user explicitly opted out of clarifying questions and plan confirmations. Make sensible judgment calls and finish end-to-end (implement, verify, fix) without calling the question tool or pausing for confirmation unless an action is destructive/irreversible or genuinely blocked by missing credentials/access.";

const CONFIG_NAME = "oh-my-opencode-slim.json";
const CONFIG_LIMIT = 8 * 1024 * 1024;
const SEAT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEATS_PREFIX = "Active council seats:";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// where the mode file is: options.file, else $AGENTGRAPH_MODE_FILE, else <home>/.config/opencode/agentgraph-mode.json (as agentgraph/mode.py)
function modeFile(options) {
  if (isObj(options) && typeof options.file === "string" && options.file) return options.file;
  const env = process.env.AGENTGRAPH_MODE_FILE;
  if (env) return env;
  return path.join(os.homedir(), ".config", "opencode", FILE_NAME);
}

// the mode a file's text names: "auto" only for exactly that value, anything else is "ask"
function parseMode(text) {
  try {
    const doc = JSON.parse(text);
    return isObj(doc) && doc.mode === "auto" ? "auto" : "ask";
  } catch { return "ask"; }
}

// a reader that keeps the last answer until the file's modification time (or size) changes; never throws
function makeReader(file) {
  let cache = { stamp: null, mode: "ask" };
  return () => {
    try {
      let stamp = "missing";
      try { const st = fs.statSync(file); stamp = st.isFile() ? st.mtimeMs + ":" + st.size : "other"; } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e; }
      if (stamp !== cache.stamp) {
        let mode = "ask";
        if (stamp !== "missing" && stamp !== "other") {
          const fd = fs.openSync(file, "r");
          try {
            const buf = Buffer.alloc(READ_LIMIT);
            const n = fs.readSync(fd, buf, 0, READ_LIMIT, 0);
            mode = parseMode(buf.subarray(0, n).toString("utf8"));
          } finally { fs.closeSync(fd); }
        }
        cache = { stamp, mode };
      }
    } catch { /* an unreadable file leaves the last answer in force */ }
    return cache.mode;
  };
}

// the seat names (`councillor-<key>`) of the council preset the config names as its default; only keys that are plain ids, nothing else is kept
function parseSeats(text) {
  try {
    const doc = JSON.parse(text);
    const council = isObj(doc) ? doc.council : null;
    const group = isObj(council) && isObj(council.presets) && typeof council.default_preset === "string" && Object.prototype.hasOwnProperty.call(council.presets, council.default_preset) ? council.presets[council.default_preset] : null;
    return isObj(group) ? Object.keys(group).filter((key) => SEAT_KEY.test(key)).map((key) => "councillor-" + key) : [];
  } catch { return []; }
}

// a reader of the config's seat names that keeps the last answer until the file's modification time (or size) changes; never throws
function makeSeatReader(file) {
  let cache = { stamp: null, seats: [] };
  return () => {
    try {
      let stamp = "missing";
      try { const st = fs.statSync(file); stamp = st.isFile() && st.size <= CONFIG_LIMIT ? st.mtimeMs + ":" + st.size : "other"; } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e; }
      if (stamp !== cache.stamp) cache = { stamp, seats: stamp === "missing" || stamp === "other" ? [] : parseSeats(fs.readFileSync(file, "utf8")) };
    } catch { /* an unreadable file leaves the last answer in force */ }
    return cache.seats;
  };
}

// the one line for the council: its seats' names, then how to use them
function seatsText(seats) {
  return SEATS_PREFIX + " " + seats.join(", ") + ". Probe ONLY these seat names in round 1 and assign them fixed letters Seat A, Seat B, ... for all " + seats.length + " seats. If more seats are requested, reuse these seat agents round-robin for more sessions.";
}

// the hook, for the council: one line last in event.system (unless an entry like it is already there); other agents get nothing
function applySeats(event, read) {
  if (!isObj(event) || event.agent !== "council" || !Array.isArray(event.system)) return false;
  if (event.system.some((part) => isObj(part) && part.type === "text" && typeof part.text === "string" && part.text.startsWith(SEATS_PREFIX))) return false;
  const seats = read();
  if (!seats.length) return false;
  event.system.push({ type: "text", text: seatsText(seats) });
  return true;
}

// the hook: in auto mode, one entry last in event.system (unless it is already there); otherwise nothing
function applyMode(event, mode) {
  if (mode !== "auto" || !isObj(event) || !Array.isArray(event.system)) return false;
  if (event.system.some((part) => isObj(part) && part.type === "text" && part.text === AUTO_TEXT)) return false;
  event.system.push({ type: "text", text: AUTO_TEXT });
  return true;
}

module.exports = {
  id: "agentgraph-mode",
  AUTO_TEXT,
  seatsText,
  async setup(ctx) {
    const options = isObj(ctx) ? ctx.options : undefined;
    const file = modeFile(options);
    const read = makeReader(file);
    const readSeats = makeSeatReader(path.join(path.dirname(file), CONFIG_NAME));
    const off = () => String(process.env.AGENTGRAPH_MODE_PLUGIN || "").toLowerCase() === "off";
    const handler = (event) => {
      try {
        if (off()) return;
        applySeats(event, readSeats);
        applyMode(event, read());
      } catch { /* never into OpenCode */ }
    };
    let registration = null;
    try { registration = await ctx.session.hook("context", handler); } catch { /* no hook: the agents run as they always did */ }
    const dispose = () => { try { if (registration && typeof registration.dispose === "function") registration.dispose(); } catch { /* nothing */ } registration = null; };
    dispose.handler = handler;   // so a test can call it directly
    return dispose;
  },
};
