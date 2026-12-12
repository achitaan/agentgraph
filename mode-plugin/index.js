// Auto / Ask mode plugin (OpenCode 2.3.x server plugin, V2 API: module.exports = {id, setup(ctx)}).
// The web page and the Desktop app keep one small file, agentgraph-mode.json, beside the preset file in OpenCode's config folder:
// {"version": 1, "mode": "ask" | "auto", "updated": "..."}. In "auto" this plugin adds ONE short entry at the END of the system prompt
// of every turn, telling the agents the user opted out of clarifying questions, plan confirmations and permission pauses. In "ask" (the default, and the
// answer to a missing or damaged file) it adds nothing at all. The file is checked by modification time on every turn (one stat), so a
// change made in the page applies on the very next turn, with no restart. The entry goes last so the start of the prompt (the cached
// prefix) is never changed. It is never added twice. When the file gives no usable mode, the "mode" section of agentgraph-plugins.json (one settings file for the four plugins, in the same folder) supplies one, else "ask". Nothing here throws into OpenCode. Off switch: AGENTGRAPH_MODE_PLUGIN=off. See README.md.
// The same hook also tells the `council` agent which seats exist: the seat NAMES (the keys of the active council preset in
// oh-my-opencode-slim.json, beside the mode file) become one line at the end of its system prompt, so seats added, removed or renamed in
// the page need no edit of the council's prompt. Only the key names are kept; prompts, models and every other setting are never exposed.
// And it tells a group's lead that it leads that group: when the agent of the turn is the lead of a group in the active structure
// folder (`<structure>/teams/<id>.md`: `lead:`, `members:`, a blank line, the group's instruction), one block at the end of its system
// prompt names the group and its members, says the lead is the orchestrator of the group's own chat and how to run it, then adds the
// group's instruction (bounded, control characters dropped). Only team files are read (cached by modification time and size).
// And, only when asked for (OFF by default), a read-only meter: ONE compact line at the very end of the system prompt, `Meter: ctx 40k/200k (80% cached) · spent $0.25 · elapsed 5m`,
// built only from telemetry that is really there (the fields the hook's event carries, `options.meter`, or the token and cost figures of this
// session's step events). The system prompt is the start of what a provider's prompt cache matches, so a figure that changed on every call would
// cost the whole context at the cache-write price on every call: that is why it is opt-in (AGENTGRAPH_MODE_METER=on, or a truthy options.meter) and
// why every figure is rounded down to a coarse step (context 10k, cached share 10%, spend $0.25, elapsed 5 minutes), so the line is byte for byte the
// same on every turn until a step is crossed. A figure that is not known, or is under its first step, is left out, never made up as a zero; nothing
// to show means no line. A readout, never advice. Nothing about it can throw into OpenCode. Off: options.meter = false, or AGENTGRAPH_MODE_METER=off.
// And, in Auto only, one bounded recovery: when this location's root chat answers a host-marked background return (subagent or shell, completed),
// traced to its own dispatch with no user message or stopped execution between, with replies only, and still owns one recent, running, actionable
// task graph, the end of that execution (`session.execution.succeeded`) sends ONE fixed synthetic message asking it to continue. Event-driven, no
// timers; once per delivery across copies, only after graph progress, at most 3 in a row without a passed node. Off: AGENTGRAPH_MODE_WAKE=off.
"use strict";
const fs = require("node:fs");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");

const FILE_NAME = "agentgraph-mode.json";
const READ_LIMIT = 4096;
const AUTO_TEXT = "Execution mode: AUTO. No clarifying questions, plan confirmations, permission pauses or question tool. Within your role you have full approval to plan, delegate, implement, verify and fix the task. Edit prompts/config/settings or push only if requested. Watch required CI once per pushed commit in background. Continue to verified completion, never close on pending. Respect scope, user stop, host permissions and cost/usage limits. Pause for destructive/irreversible steps or missing access.";

// One fixed entry for the turn that follows a real background delivery at the root: the host marks a finished background subagent or shell as a
// user message with metadata {source: "subagent" | "shell", state: "completed"} (a failing CI command is delivered as completed too). Fixed text,
// nothing from the message is ever copied into the prompt.
const RETURN_TEXT = "Background return: an action trigger, not a stop. Read it and continue the same in-scope work to verified completion; repair and re-verify failures, re-pushing only if pushing was authorized. Do not start unrelated work. Stops, permissions and limits still apply.";

const CONFIG_NAME = "oh-my-opencode-slim.json";
const CONFIG_LIMIT = 8 * 1024 * 1024;
const SEAT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEATS_PREFIX = "Active council seats:";

// a group's team file, as agentgraph/teams.py reads it (names as agentgraph/names.py checks them)
const TEAMS_FOLDER = "teams";
const TEAM_FILE_LIMIT = 4 * 2000 + 4096;
const TEAM_FILES_LIMIT = 200;
const TEAM_MEMBERS_LIMIT = 12;
const TEAM_TEXT_LIMIT = 2000;
const AGENT_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const TEAM_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const GROUP_PREFIX = "You lead the group ";

// the meter line
const METER_PREFIX = "Meter: ";
const METER_MAX = 100;                 // characters in the whole line
const METER_FILE_LIMIT = 64 * 1024;    // bytes read of a stats file named in options.meter
const METER_RECHECK_MS = 2000;         // a stats file is looked at (one stat) at most this often; a callback's answer is kept this long
const METER_SESSIONS = 200;            // sessions whose step figures are kept in memory (the oldest go first)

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

// where the mode file is: options.file, else $AGENTGRAPH_MODE_FILE, else <home>/.config/opencode/agentgraph-mode.json (as agentgraph/mode.py)
function modeFile(options) {
  if (isObj(options) && typeof options.file === "string" && options.file) return options.file;
  const env = process.env.AGENTGRAPH_MODE_FILE;
  if (env) return env;
  return path.join(os.homedir(), ".config", "opencode", FILE_NAME);
}

// the mode a file's text names: "auto" or "ask" when the file says exactly that, else null (the file says nothing usable, so the shared
// settings file's value, and then "ask", decides)
function parseMode(text) {
  try {
    const doc = JSON.parse(text);
    return isObj(doc) && (doc.mode === "auto" || doc.mode === "ask") ? doc.mode : null;
  } catch { return null; }
}

// the mode section of the shared settings file: the keys the mode file has (mode, and the version and updated stamps the page writes);
// returns {mode} ("auto" or "ask", undefined when not set) and adds a line to `warnings` for every key or value that is not understood
function sharedMode(values, warnings) {
  const out = {};
  for (const [k, v] of Object.entries(values)) {
    if (k === "mode") {
      if (v === "auto" || v === "ask") out.mode = v; else warnings.push(`${SHARED_FILE} mode.mode: must be "ask" or "auto"; ignored`);
    } else if (k !== "version" && k !== "updated") warnings.push(`${SHARED_FILE} mode.${sharedKey(k)}: unknown setting; ignored`);
  }
  return out;
}

// a reader that keeps the last answer until the file's modification time (or size) changes; never throws
function makeReader(file) {
  let cache = { stamp: null, mode: null };
  return () => {
    try {
      let stamp = "missing";
      try { const st = fs.lstatSync(file); stamp = st.isFile() && st.size <= READ_LIMIT ? `${st.ino}:${st.ctimeMs}:${st.mtimeMs}:${st.size}` : "other"; } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e; }
      if (stamp !== cache.stamp) {
        let mode = null;
        if (stamp !== "missing" && stamp !== "other") {
          const buf = readHead(file, READ_LIMIT + 1);
          if (buf.length <= READ_LIMIT) mode = parseMode(buf.toString("utf8"));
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

// the structure folder, as agentgraph/paths.py finds it: options.structure; else the personal folder ($AGENTGRAPH_PERSONAL when it is
// a folder, else agentgraph-personal/ in the config folder) when it has a structure/; else the orchestration checkout's structure/ in
// the config folder (where the README installs it). The config folder is the mode file's.
function structureDir(options, configDir) {
  if (isObj(options) && typeof options.structure === "string" && options.structure) return options.structure;
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  let personal = null;
  const env = process.env.AGENTGRAPH_PERSONAL;
  if (env) { const p = path.resolve(env.replace(/^~(?=$|[\\/])/, os.homedir())); if (isDir(p)) personal = p; }
  if (!personal) { const p = path.join(configDir, "agentgraph-personal"); if (isDir(p)) personal = p; }
  if (personal && fs.existsSync(path.join(personal, "structure"))) return path.join(personal, "structure");
  return path.join(configDir, "orchestration", "structure");
}

// a team file's group {id, lead, members, text}, or null when it is not UTF-8 or has no valid lead and members
function parseTeam(id, buf) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { return null; }
  text = text.replace(/\r\n/g, "\n");
  const cut = text.indexOf("\n\n");
  const head = cut < 0 ? text : text.slice(0, cut);
  let body = cut < 0 ? "" : text.slice(cut + 2);
  let lead = "", members = [];
  for (const line of head.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase(), value = line.slice(colon + 1);
    if (key === "lead") lead = value.trim();
    else if (key === "members") members = value.split(",").map((name) => name.trim());
  }
  if (!AGENT_NAME.test(lead) || !members.length || members.length > TEAM_MEMBERS_LIMIT) return null;
  if (!members.every((name) => AGENT_NAME.test(name)) || new Set(members).size !== members.length || members.includes(lead)) return null;
  if (body.endsWith("\n")) body = body.slice(0, -1);
  return { id, lead, members, text: body };
}

// a group's instruction made safe to put in a prompt: no control or direction characters, at most three line breaks in a row, bounded
function cleanText(text) {
  let out = String(text).replace(/\t/g, " ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "");
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return out.length > TEAM_TEXT_LIMIT ? out.slice(0, TEAM_TEXT_LIMIT).trimEnd() + " [...]" : out;
}

// the bytes at the start of a regular file (never through a symlink), at most `limit`
function readHead(file, limit) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const fd = fs.openSync(file, flags);
  try { const buf = Buffer.alloc(limit); return buf.subarray(0, fs.readSync(fd, buf, 0, limit, 0)); } finally { fs.closeSync(fd); }
}

// a reader of the groups in <structure>/teams: the folder is listed again only when it changes, each file is read again only when its
// modification time or size changes; files in id order, one group per lead (the first), a broken file is skipped; never throws
function makeTeamReader(resolveDir) {
  let cache = { dir: null, dirStamp: null, names: [], files: new Map(), teams: [] };
  return () => {
    try {
      const dir = path.join(resolveDir(), TEAMS_FOLDER);
      let st = null;
      try { st = fs.lstatSync(dir); } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e; }
      if (!st || !st.isDirectory()) { cache = { dir, dirStamp: "missing", names: [], files: new Map(), teams: [] }; return cache.teams; }
      const sameDir = dir === cache.dir;
      const dirStamp = st.mtimeMs + ":" + st.size;
      const names = sameDir && dirStamp === cache.dirStamp ? cache.names : fs.readdirSync(dir)
        .filter((name) => name.endsWith(".md") && TEAM_ID.test(name.slice(0, -3))).map((name) => name.slice(0, -3))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, TEAM_FILES_LIMIT);
      let changed = !sameDir || names !== cache.names;
      const files = new Map();
      for (const id of names) {
        const file = path.join(dir, id + ".md");
        let stamp = "missing";
        try { const s = fs.lstatSync(file); stamp = s.isFile() && s.size <= TEAM_FILE_LIMIT ? s.mtimeMs + ":" + s.size : "other"; } catch { /* gone meanwhile */ }
        const old = sameDir ? cache.files.get(id) : undefined;
        if (old && old.stamp === stamp) { files.set(id, old); continue; }
        changed = true;
        let team = null;
        if (stamp !== "missing" && stamp !== "other") { try { team = parseTeam(id, readHead(file, TEAM_FILE_LIMIT)); } catch { team = null; } }
        files.set(id, { stamp, team });
      }
      let teams = cache.teams;
      if (changed) {
        const leads = new Set();
        teams = [];
        for (const id of names) {
          const team = files.get(id) && files.get(id).team;
          if (!team || leads.has(team.lead)) continue;
          leads.add(team.lead);
          teams.push(team);
        }
      }
      cache = { dir, dirStamp, names, files, teams };
    } catch { /* an unreadable folder leaves the last answer in force */ }
    return cache.teams;
  };
}

// the block for a group's lead: the group, its members, the lead as the orchestrator of the group's own chat, how to run it, and the
// group's own instruction
function groupText(team) {
  const members = team.members.join(", ");
  const text = cleanText(team.text || "");
  return [
    GROUP_PREFIX + team.id + ": members " + members + ". You are the orchestrator of this group's own chat: the caller hands the group's work to you only, and you run it with these members the way the Chief of Staff runs the main chat. This group makes you the VP of a team: you may start and hand work to these members, and to no other agent.",
    "- Plan the split first: parts with one owner each, a goal, a scope, success criteria and a check.",
    "- Fan out: start members in parallel, in one turn, on independent parts. A member is a session, not an agent: when the brief says `Members requested: N`, run N member sessions, reusing " + members + " round-robin, each with a distinct part or angle, in batches of up to 8; never shrink N silently.",
    "- Each member runs as a work/check loop until its check passes. Evaluate every return (read the evidence, rerun the check as needed) and at once, in the same turn, dispatch the next step: the next part, rework with the findings, or follow-up work. Never stall after one return.",
    "- You may keep this group's own task graph in `.opencode/graph/<parent-task>--" + team.lead + ".json`.",
    "- Start only your members (" + members + "); never reach outside them. Never ask the caller to drive your members: decide inside the brief, or return BLOCKED with the question.",
    "- Return one settled, verified result (the answer and the evidence) to the caller, never your members' chatter or a half-finished pass.",
    ...(text ? ["The group's instruction: " + text] : []),
  ].join("\n");
}

// the hook, for a group's lead: one block per group it leads, last in event.system (unless it is already there); other agents get nothing
function applyGroups(event, read) {
  if (!isObj(event) || typeof event.agent !== "string" || !AGENT_NAME.test(event.agent) || !Array.isArray(event.system)) return false;
  const mine = read().filter((team) => team.lead === event.agent);
  let added = false;
  for (const team of mine) {
    const prefix = GROUP_PREFIX + team.id + ":";
    if (event.system.some((part) => isObj(part) && part.type === "text" && typeof part.text === "string" && part.text.startsWith(prefix))) continue;
    event.system.push({ type: "text", text: groupText(team) });
    added = true;
  }
  return added;
}

// Orchestration is a ceiling, separate from permission to work without asking.
// No configuration means no change to the request or to existing teams.
const POLICY_FILE = "agentgraph-orchestration.json";
const PROFILES = ["standard", "solo", "minimal", "adaptive", "saver"];
const SPAWN = ["subagent", "task"];
function laneLimit(profile, request) {
  if (profile === "standard") return Infinity;
  const text = request.slice(0, 16384);
  if (profile === "solo" || /\b(?:no (?:subagents?|delegation)|do (?:it|this) alone|main chat only)\b/i.test(text)) return 0;
  if (profile === "minimal") return 1;
  const files = new Set(text.match(/[\w./-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp|cs|css|html|md|sql|ya?ml|json)\b/gi));
  const big = files.size >= 5 || /\b(?:parallel|cross[- ]module|codebase[- ]wide|multi[- ]service|end[- ]to[- ]end|frontend and backend)\b/i.test(text);
  const medium = files.size >= 3 || /\b(?:refactor|migration|redesign|multi[- ]file|implement|integration|concurrency|security review)\b/i.test(text);
  if (profile === "saver" || /\b(?:save (?:money|costs?)|low budget|keep it cheap)\b/i.test(text)) return big ? 1 : 0;
  return big ? 3 : medium ? 1 : 0;
}

// Read only bounded, regular files. A missing policy is opt-out; a damaged one
// must never silently turn an explicit Solo setting back into unlimited dispatch.
function policyJSON(file, limit, comments = false) {
  const info = fs.lstatSync(file, {throwIfNoEntry: false});
  if (!info) return undefined;
  if (!info.isFile() || info.size > limit) throw new Error("Invalid orchestration file");
  const raw = readHead(file, info.size + 1);
  if (raw.length !== info.size) throw new Error("Orchestration file changed during read");
  let text = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(raw);
  if (comments) {
    const strings = /"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
    text = text.replace(strings, s => s.startsWith('"') ? s : "").replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, s => s === "," ? "" : s);
  }
  return JSON.parse(text);
}

function activePreset(dir, project) {
  const forced = process.env.OH_MY_OPENCODE_SLIM_PRESET?.trim();
  if (forced) return forced;
  if (project && path.isAbsolute(project) && !/^(?:1|true)$/i.test(process.env.OPENCODE_DISABLE_PROJECT_CONFIG || "")) {
    for (let here = project; ; here = path.dirname(here)) {
      const stem = path.join(here, ".opencode", CONFIG_NAME);
      try {
        const doc = policyJSON(stem + "c", CONFIG_LIMIT, true) ?? policyJSON(stem, CONFIG_LIMIT, true);
        if (typeof doc?.preset === "string" && doc.preset.trim()) return doc.preset.trim();
      } catch { /* invalid project overrides are ignored, like setups._project_preset */ }
      if (here === path.dirname(here)) break;
    }
  }
  return policyJSON(path.join(dir, CONFIG_NAME), CONFIG_LIMIT)?.preset;
}

function delegation(dir, project, host) {
  const sessions = new Map();
  const overrides = path.join(dir, "agentgraph-session-policies");
  const owners = new Map();
  // Child sessions inherit the root's restriction, never a sibling's. Resolve
  // before model invocation so parallel dispatch reservations stay synchronous.
  async function resolveOwner(sid) {
    let timer;
    try {
      const lookup = async () => {
        let current = sid;
        for (let depth = 0; depth < 32; depth++) {
          if (owners.has(current)) return owners.get(current);
          const info = await host.get({sessionID: current});
          if (!info || info.id !== current) return null;
          if (!info.parentID) return current;
          current = info.parentID;
        }
        return null;
      };
      const root = await Promise.race([lookup(), new Promise(resolve => { timer = setTimeout(() => resolve(null), 1500); })]);
      if (root) {
        if (owners.size >= 500) owners.delete(owners.keys().next().value);
        owners.set(sid, root);
      }
      return root;
    } catch { return null; } finally { clearTimeout(timer); }
  }
  function prepare(event) {
    const sid = sessionOf(event);
    if (!sid || typeof host?.get !== "function" || owners.has(sid) || !fs.existsSync(overrides)) return;
    return resolveOwner(sid);
  }
  // Prompt admission can precede delivery (queue), and tool results can arrive
  // as synthetic user messages. Only a delivered, admitted ID grants a budget.
  function admit({sessionID, messageID}) {
    if (!sessionID || !messageID) return;
    const state = sessions.get(sessionID) || {pending: new Set(), used: 0, limit: 0};
    if (state.current === messageID) return;
    state.pending.add(messageID);
    if (state.pending.size > 32) state.pending.delete(state.pending.values().next().value);
    sessions.delete(sessionID);
    if (sessions.size >= 500) sessions.delete(sessions.keys().next().value);
    sessions.set(sessionID, state);
  }
  // A small, bounded display cache. The reader verifies the full digest, preset
  // and profile. Never write prompt text, paths, model names or raw session IDs.
  function publish(sid, state) {
    if (!sid || !state.preset) return;
    try {
      const key = crypto.createHash("sha256").update(sid).digest("hex");
      const {preset, profile, limit} = state, used = Math.min(limit, state.used);
      const body = JSON.stringify({key, preset, profile, limit, used});
      if (state.published === body) return;
      const folder = path.join(dir, "agentgraph-routing");
      fs.mkdirSync(folder, {recursive: true, mode: 0o700});
      if (!fs.lstatSync(folder).isDirectory()) return;
      const file = path.join(folder, (state.private ? key : key.slice(0, 2)) + ".json");
      const tmp = file + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
      fs.writeFileSync(tmp, body, {flag: "wx", mode: 0o600});
      try { fs.renameSync(tmp, file); } catch (e) { fs.unlinkSync(tmp); throw e; }
      state.published = body;
    } catch { /* a read-only config must never weaken the gate */ }
  }
  const profileOf = sid => {
    try {
      const doc = policyJSON(path.join(dir, POLICY_FILE), 65536);
      if (doc !== undefined && !(doc?.version === 1 && isObj(doc.presets) && Object.values(doc.presets).every(p => PROFILES.includes(p)))) {
        throw new Error("Invalid preset policy");
      }
      let local;
      const directory = fs.lstatSync(overrides, {throwIfNoEntry: false});
      if (directory) {
        const owner = typeof host?.get === "function" ? owners.get(sid) : sid;
        if (!directory.isDirectory() || !owner) throw new Error("Unknown chat");
        const key = crypto.createHash("sha256").update(owner).digest("hex");
        local = policyJSON(path.join(overrides, key + ".json"), 4096);
        if (local !== undefined && (local?.version !== 1 || !PROFILES.includes(local.profile))) throw new Error("Invalid chat policy");
      }
      if (doc === undefined && local === undefined) return {profile: "standard"};
      const preset = activePreset(dir, project);
      if (typeof preset === "string" && preset) {
        const fallback = doc && Object.hasOwn(doc.presets, preset) ? doc.presets[preset] : "standard";
        return {preset, profile: local?.profile ?? fallback, private: !!local};
      }
    } catch { /* fall through to the restrictive profile */ }
    return {profile: "solo", damaged: true};
  };
  function context(event) {
    const sid = sessionOf(event), {preset, profile, damaged, private: scoped} = profileOf(sid);
    if (profile === "standard") { sessions.delete(sid); return; }
    const root = (!owners.has(sid) || owners.get(sid) === sid) && (event.agent === "orchestrator" || event.agent === "build");
    const state = sessions.get(sid) || {used: 0, limit: 0};
    if (state.private !== scoped) state.published = null;
    state.private = scoped;
    if (root && state.pending?.size && Array.isArray(event.messages)) {
      let delivered;
      for (const msg of event.messages) {
        if (msg?.role === "user" && state.pending.delete(msg.id)) delivered = msg;
      }
      if (delivered) {
        const request = Array.isArray(delivered.content) ? delivered.content.filter(p => p?.type === "text").map(p => p.text).join("\n") : "";
        state.current = delivered.id;
        state.used = 0;
        state.published = null;
        state.limit = laneLimit(profile, request);
        state.preset = preset;
        state.profile = profile;
      }
    }
    // A plugin reload, evicted session or mid-request preset change cannot
    // manufacture another allowance. Wait for the next admitted request.
    if (!root || state.preset !== preset || state.profile !== profile) {
      state.limit = 0;
      state.preset = preset;
      state.profile = profile;
    }
    if (root) publish(sid, state);
    if (state.used >= state.limit && event.tools) for (const name of SPAWN) delete event.tools[name];
    const text = `Orchestration: ${profile}${damaged ? " (unreadable policy)" : ""}. ` + (state.limit > state.used
      ? `At most ${state.limit - state.used} more direct helper call(s) for this request. Parallelize independent work within this cap; no councils or nested teams. Verify directly after the cap.`
      : "Work and check directly. Do not start agents, councils or background workers by any route.");
    if (Array.isArray(event.system) && !event.system.some(part => part?.text === text)) event.system.push({type: "text", text});
  }
  function before(event) {
    if (!SPAWN.includes(event.tool)) return;
    const state = sessions.get(event.sessionID), {preset, profile} = profileOf(event.sessionID);
    if (profile === "standard") return;
    // Reserve synchronously before a parallel batch starts. Redirect a refused
    // call to an unavailable tool (OpenCode V2), never to a different worker.
    if (!state || state.profile !== profile || state.preset !== preset || state.used >= state.limit || !["build", "orchestrator"].includes(event.agent)
        || ["build", "orchestrator", "council"].includes(event.input?.agent)) {
      event.tool = "agentgraph_delegation_disabled";
    } else { state.used++; publish(event.sessionID, state); }
  }
  return {context, before, admit, prepare};
}

// the hook: in auto mode, one entry last in event.system (unless it is already there); otherwise nothing
function applyMode(event, mode) {
  if (mode !== "auto" || !isObj(event) || !Array.isArray(event.system)) return false;
  if (event.system.some((part) => isObj(part) && part.type === "text" && part.text === AUTO_TEXT)) return false;
  event.system.push({ type: "text", text: AUTO_TEXT });
  return true;
}

// A real delivery after the last real prompt: the newest user message carries host-written metadata with source "subagent" or "shell" and
// state "completed" (measured with the V2 host: a nonzero exit is still completed). Any other source (rollover steers, goals, codemode, unknown),
// and any other state (cancelled, interrupted, error, unknown) is not one. Only that metadata counts: message text, tool results and the user's own
// words are never read.
const RETURN_SOURCES = ["subagent", "shell"];
function returnDelivered(event) {
  const messages = isObj(event) ? event.messages : undefined;
  if (!Array.isArray(messages)) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isObj(m) || m.role !== "user") continue;
    return isObj(m.metadata) && RETURN_SOURCES.includes(m.metadata.source) && m.metadata.state === "completed";   // the newest user message decides
  }
  return false;
}

// a chat is a root when the host knows it and it has no parent; an answer is kept (a chat's parent never changes), a failure or a slow host is not
// kept and counts as "not known to be a root", so nothing is added
function makeRootCheck(host) {
  const known = new Map();
  return async (sid) => {
    if (typeof sid !== "string" || !sid || typeof host?.get !== "function") return false;
    if (known.has(sid)) return known.get(sid);
    let timer;
    try {
      const info = await Promise.race([Promise.resolve(host.get({ sessionID: sid })), new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), 1500); })]);
      if (!isObj(info) || info.id !== sid) return false;
      const root = !info.parentID;
      if (known.size >= 500) known.delete(known.keys().next().value);
      known.set(sid, root);
      return root;
    } catch { return false; } finally { clearTimeout(timer); }
  };
}

// the hook: for a root's turn that follows a real delivery in Auto, one fixed entry after the Auto entry (unless it is already there)
function applyReturn(event) {
  if (!isObj(event) || !Array.isArray(event.system)) return false;
  if (event.system.some((part) => isObj(part) && part.type === "text" && part.text === RETURN_TEXT)) return false;
  event.system.push({ type: "text", text: RETURN_TEXT });
  return true;
}

// ---- one bounded recovery after a stalled background return (Auto, root, live task graph) ----
// Measured with the local V2 CLI: when an execution ends, `session.execution.succeeded` arrives on the event stream, and
// `ctx.session.context` lists the chat as typed entries (`user`, `synthetic` with host metadata, `assistant` with `finish` and `content`, `idle`
// with `outcome`). A finished background shell or subagent is a `synthetic` entry with metadata {source: "shell" | "subagent", state: "completed"}
// and the job's id (`shellID`, or `childID`), the same id the dispatching tool part carries (`state.metadata.shellID`, or `.sessionID`).
// When this location's root chat answered such a return, whose dispatch it can trace with no user message or failed/interrupted execution in
// between, with replies only (no tool part, every finish "stop", no BLOCKED), and owns exactly one recent, running, actionable task graph, ONE fixed
// synthetic message asks it to continue. Once per delivery (shared by every copy of this plugin in the process), only after the graph's state moved
// since the last recovery, and at most WAKE_STREAK in a row until a node passes or the user writes. Nothing from the chat or graph is copied.
const RECOVERY_SOURCE = "agentgraph-mode";
const RECOVERY_TEXT = "Recovery after a background return: your reply made no tool call while this chat's task graph is still running. Continue the same task: evaluate that return and start the next in-scope step, or report BLOCKED with the reason. A newer user message, stops, permissions and limits win.";
const WAKE_EVENTS = ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.permissions", "session.agent.selected"];
const WAKE_STREAK = 3;                 // recoveries in a row with no node passed and no user message in between
const WAKE_TAIL = 64;                  // context entries looked at after the delivery
const WAKE_BACK = 400;                 // context entries looked at before it, for the dispatch
const WAKE_LOOKUP_MS = 5000;           // a slower host answer counts as no answer
const WAKE_MEMORY = 1000;              // chats and deliveries remembered (the oldest go first)
const GRAPH_RECENT_S = 6 * 3600;       // a graph not written for longer is stale
const GRAPH_FUTURE_S = 300;
const GRAPH_FILES = 200;               // more graph files than this: the scan is incomplete, so nothing
const GRAPH_FILE_LIMIT = 2 * 1024 * 1024;
const NODE_STATUS = ["pending", "running", "returned", "passed", "failed", "blocked"];
const WAKE_REGISTRY = Symbol.for("agentgraph-mode.wake.v1");

// the id of the host-marked return that the chat's last execution answered with replies only, after a dispatch it can trace, else null
function stalledReturn(entries) {
  if (!Array.isArray(entries) || !entries.length) return null;
  let i = entries.length - 1;
  const end = entries[i];
  if (!isObj(end) || end.type !== "idle" || end.outcome !== "succeeded") return null;
  let replies = 0;
  for (i -= 1; i >= 0 && entries.length - i <= WAKE_TAIL; i--) {
    const e = entries[i];
    if (!isObj(e)) return null;
    if (e.type !== "assistant") break;
    if (e.finish !== "stop" || !Array.isArray(e.content) || e.content.some((p) => !isObj(p) || (p.type !== "text" && p.type !== "reasoning"))) return null;
    // a reply that reports BLOCKED is an answer, not a stall (only looked for, never copied)
    if (e.content.some((p) => p.type === "text" && typeof p.text === "string" && /\bBLOCKED\b/.test(p.text))) return null;
    replies += 1;
  }
  const d = entries[i];
  if (!replies || !isObj(d) || d.type !== "synthetic" || typeof d.id !== "string" || !d.id) return null;
  const m = d.metadata;
  if (!isObj(m) || !RETURN_SOURCES.includes(m.source) || m.state !== "completed") return null;
  const job = m.source === "shell" ? m.shellID : m.childID, key = m.source === "shell" ? "shellID" : "sessionID";
  if (typeof job !== "string" || !job) return null;
  // back to the tool call that started this job: a user message (a stop, a new instruction) or a failed or interrupted execution on the way means no
  for (let k = i - 1; k >= 0 && i - k <= WAKE_BACK; k--) {
    const e = entries[k];
    if (!isObj(e) || e.type === "user") return null;
    if (e.type === "idle" && e.outcome !== "succeeded") return null;
    if (e.type === "assistant" && Array.isArray(e.content) && e.content.some((p) => isObj(p) && p.type === "tool" && p.name === m.source
      && isObj(p.state) && isObj(p.state.metadata) && p.state.metadata[key] === job)) return d.id;
  }
  return null;
}

// the nearest .opencode/graph folder at or above `dir`; a linked or odd .opencode or graph entry on the way is unsafe ("unsafe"), none is null
function graphFolder(dir) {
  for (let here = dir, depth = 0; depth < 32; depth++) {
    let st = null;
    try { st = fs.lstatSync(path.join(here, ".opencode")); } catch { /* not here */ }
    if (st) {
      if (!st.isDirectory()) return "unsafe";
      let g = null;
      try { g = fs.lstatSync(path.join(here, ".opencode", "graph")); } catch { /* no graph folder here */ }
      if (g) return g.isDirectory() ? path.join(here, ".opencode", "graph") : "unsafe";
    }
    if (here === path.dirname(here)) break;
    here = path.dirname(here);
  }
  return null;
}

const wholeNumber = (v) => Number.isInteger(v) && v >= 0;
// why a node that is not passed stops a recovery, or "" when it does not: blocked, a human's turn, a limit, a stall, or a budget that is unknown or used up
function nodeStop(n) {
  if (n.status === "blocked") return "blocked";
  if (n.type === "human" || n.agent === "user") return "human";
  if (n.failure_kind === "limit" || n.stalled === true) return "limit";
  if (n.status !== "pending" && n.status !== "failed") return "";
  if (n.unpriced !== undefined && !wholeNumber(n.unpriced)) return "malformed";
  if (n.unpriced > 0) return "unpriced";
  if (n.budget === undefined) return "";
  const b = n.budget;
  if (!isObj(b) || (b.cost !== undefined && !known(b.cost)) || (b.attempts !== undefined && !wholeNumber(b.attempts))) return "malformed";
  if ((n.spent !== undefined && !known(n.spent)) || (n.attempts !== undefined && !wholeNumber(n.attempts))) return "malformed";
  if (b.cost === undefined && b.attempts === undefined) return "unpriced";
  if (b.cost !== undefined && n.spent === undefined && (n.attempts || 0) > 0) return "unpriced";
  if ((b.cost !== undefined && (n.spent || 0) >= b.cost) || (b.attempts !== undefined && (n.attempts || 0) >= b.attempts)) return "limit";
  return "";
}

// {state, done} for the one recent, running, actionable graph this chat owns (`session` is its id), else {why}; reads status fields only.
// `state` (no timestamps) must move between recoveries; `done` (the passed nodes) moving resets the streak.
function liveGraph(dir, sid, now = Date.now()) {
  try {
    if (typeof dir !== "string" || !path.isAbsolute(dir) || typeof sid !== "string" || !sid) return { why: "no project" };
    const folder = graphFolder(dir);
    if (folder === "unsafe") return { why: "unsafe" };
    if (!folder) return { why: "no graph" };
    const names = fs.readdirSync(folder).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort();
    if (names.length > GRAPH_FILES) return { why: "incomplete" };
    const owned = [];
    for (const name of names) {
      const file = path.join(folder, name);
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.size > GRAPH_FILE_LIMIT) continue;
        const buf = readHead(file, st.size + 1);   // sized to the file, never the limit
        if (buf.length !== st.size || !buf.includes(sid)) continue;
        const doc = JSON.parse(buf.toString("utf8"));
        if (isObj(doc) && doc.session === sid) owned.push(doc);
      } catch { /* unreadable or not JSON: not a graph */ }
    }
    const open = owned.filter((g) => g.status !== "passed");
    if (!open.length) return { why: owned.length ? "finished" : "no graph" };
    if (open.length > 1) return { why: "ambiguous" };
    const g = open[0], nowS = now / 1000;
    if (g.status !== "running") return { why: "not running" };
    if (typeof g.updated !== "number" || !Number.isFinite(g.updated) || g.updated < nowS - GRAPH_RECENT_S || g.updated > nowS + GRAPH_FUTURE_S) return { why: "stale" };
    if (!Array.isArray(g.nodes) || !g.nodes.length || !g.nodes.every((n) => isObj(n) && NODE_STATUS.includes(n.status))) return { why: "malformed" };
    const left = g.nodes.filter((n) => n.status !== "passed");
    if (!left.length) return { why: "finished" };
    for (const n of left) { const why = nodeStop(n); if (why) return { why }; }
    const hash = (v) => crypto.createHash("sha256").update(JSON.stringify(v)).digest("hex");
    return { state: hash([g.task, g.revision, g.nodes.map((n) => [n.id, n.status, n.attempts])]), done: hash([g.task, g.nodes.filter((n) => n.status === "passed").map((n) => String(n.id)).sort()]) };
  } catch { return { why: "unreadable" }; }
}

// process-wide state shared by every copy of this plugin: which instance owns each location, the deliveries already handled, and per chat the
// change counter, stop marks and recovery streak; all bounded
function wakeRegistry() {
  let r = globalThis[WAKE_REGISTRY];
  if (!isObj(r) || !(r.owners instanceof Map) || !(r.handled instanceof Set) || !(r.chats instanceof Map) || !(r.checking instanceof Set)) {
    r = { owners: new Map(), handled: new Set(), chats: new Map(), checking: new Set() };
    try { Object.defineProperty(globalThis, WAKE_REGISTRY, { value: r, configurable: true, writable: true }); } catch { /* frozen global: per copy only */ }
  }
  return r;
}

// the event-driven recovery for one plugin instance at `location`; `host` is ctx.session, `mode()` the current mode, `off()` the switches.
// Only the newest instance of a location acts, and only `session.execution.succeeded` can send.
function makeWake(host, location, mode, off, now = Date.now) {
  const reg = wakeRegistry(), me = {}, turns = new Map();
  const where = JSON.stringify([location.directory, location.workspaceID || null]);
  reg.owners.delete(where);
  if (reg.owners.size >= 64) reg.owners.delete(reg.owners.keys().next().value);
  reg.owners.set(where, me);
  let disposed = false;
  const owner = () => !disposed && reg.owners.get(where) === me;
  const chat = (sid) => {
    let c = reg.chats.get(sid);
    if (!c) { c = { epoch: 0, halted: false, changed: false, streak: 0, state: null, done: null }; if (reg.chats.size >= WAKE_MEMORY) reg.chats.delete(reg.chats.keys().next().value); }
    reg.chats.delete(sid); reg.chats.set(sid, c);
    return c;
  };
  const ask = (p) => { let timer; return Promise.race([Promise.resolve(p), new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), WAKE_LOOKUP_MS); })]).finally(() => clearTimeout(timer)); };
  async function succeeded(sid) {
    const t = turns.get(sid);
    // an ordinary turn (its last model call saw no return as the newest message, or ran outside Auto) costs nothing more
    if (!t || !t.sawReturn || t.mode !== "auto") return "ordinary";
    const c = chat(sid), epoch = c.epoch;
    // still the same quiet chat, in Auto, with this instance owning the location: checked before every step and right before sending
    const live = () => owner() && !off() && mode() === "auto" && c.epoch === epoch && !c.halted && !c.changed && reg.chats.get(sid) === c;
    if (reg.checking.has(sid) || !live()) return "inactive";
    reg.checking.add(sid);
    try {
      const info = await ask(host.get({ sessionID: sid }));
      if (!isObj(info) || info.id !== sid || info.parentID || (info.outcome !== undefined && info.outcome !== "succeeded")) return "not a quiet root";
      if (isObj(info.time) && info.time.archived) return "archived";
      const loc = isObj(info.location) ? info.location : {};
      if (loc.directory !== location.directory || (loc.workspaceID || null) !== (location.workspaceID || null)) return "another location";
      if (!live()) return "inactive";
      const delivery = stalledReturn(await ask(host.context({ sessionID: sid })));
      if (!delivery) return "no stalled return";
      const claim = sid + "\n" + delivery;
      if (reg.handled.has(claim)) return "duplicate";
      if (reg.handled.size >= WAKE_MEMORY) reg.handled.delete(reg.handled.values().next().value);
      reg.handled.add(claim);
      const graph = liveGraph(location.directory, sid, now());
      if (!graph.state) return graph.why;
      if (graph.state === c.state) return "no progress";
      if (graph.done !== c.done) c.streak = 0;   // a node passed since the last recovery
      if (c.streak >= WAKE_STREAK) return "limit";
      if (!live()) return "inactive";
      c.streak += 1; c.state = graph.state; c.done = graph.done;
      await host.synthetic({ sessionID: sid, text: RECOVERY_TEXT, description: "agentgraph-mode: continue after a background return", metadata: { source: RECOVERY_SOURCE }, delivery: "steer" });
      return "sent";
    } catch { return "error"; } finally { reg.checking.delete(sid); }
  }
  return {
    // from the context hook: what this chat's latest model call saw (no host call, no text kept)
    turn(event, currentMode) {
      const sid = sessionOf(event);
      if (typeof sid !== "string" || !sid) return;
      turns.delete(sid);
      if (turns.size >= WAKE_MEMORY) turns.delete(turns.keys().next().value);
      turns.set(sid, { sawReturn: returnDelivered(event), mode: currentMode });
    },
    event(ev) {
      if (!owner() || !isObj(ev) || !isObj(ev.data) || typeof ev.data.sessionID !== "string" || !ev.data.sessionID) return Promise.resolve("ignored");
      const sid = ev.data.sessionID;
      if (ev.type === "session.execution.succeeded") return succeeded(sid);
      if (!WAKE_EVENTS.includes(ev.type)) return Promise.resolve("ignored");
      const c = chat(sid);
      c.epoch += 1;
      if (ev.type === "session.execution.failed" || ev.type === "session.execution.interrupted") c.halted = true;   // until the user writes again
      if (ev.type === "session.permissions" || ev.type === "session.agent.selected") c.changed = true;
      return Promise.resolve("noted");
    },
    // a real user prompt (the host calls this hook for typed prompts only): cancels a check, ends a stop mark, and starts a new streak
    prompt(e) {
      if (!isObj(e) || typeof e.sessionID !== "string" || !e.sessionID) return;
      const c = chat(e.sessionID);
      c.epoch += 1; c.halted = false; c.changed = false; c.streak = 0; c.state = null; c.done = null;
    },
    dispose() { disposed = true; if (reg.owners.get(where) === me) reg.owners.delete(where); },
  };
}

// ---- the meter ----
const known = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const first = (...values) => values.find((v) => v !== undefined && v !== null);

// the context figures a usage/tokens object gives: {ctx, cachePct}; the same sum the rollover plugin uses (plain input + cache read + cache write)
function tokenFigures(t) {
  if (known(t)) return { ctx: t };
  if (!isObj(t)) return {};
  const cache = isObj(t.cache) ? t.cache : {};
  const read = first(cache.read, t.cacheRead, t.cache_read), write = first(cache.write, t.cacheWrite, t.cache_write);
  const parts = [t.input, read, write];
  if (!parts.some(known)) return known(t.context) ? { ctx: t.context } : {};
  const ctx = parts.filter(known).reduce((a, b) => a + b, 0);
  return { ctx, cachePct: known(read) && ctx > 0 ? Math.min(100, Math.round((100 * read) / ctx)) : undefined };
}

// every figure one source (the event, a stats document, the tracked step figures) knows; unknown ones are absent
function meterFigures(src) {
  const out = {};
  if (!isObj(src)) return out;
  const session = isObj(src.session) ? src.session : {};
  const model = isObj(src.model) ? src.model : isObj(session.model) ? session.model : {};
  const ctxField = src.context;
  for (const t of [src.tokens, src.usage, session.tokens, session.usage, ctxField]) {
    const f = tokenFigures(isObj(t) && !("input" in t || "cache" in t || "cacheRead" in t) && "tokens" in t ? t.tokens : t);
    if (f.ctx !== undefined && out.ctx === undefined) { out.ctx = f.ctx; if (f.cachePct !== undefined) out.cachePct = f.cachePct; }
  }
  const win = first(src.window, src.contextWindow, isObj(ctxField) ? first(ctxField.limit, ctxField.window, ctxField.max) : undefined, isObj(model.limit) ? model.limit.context : undefined);
  if (known(win) && win > 0) out.window = win;
  const cost = first(src.cost, src.spent, session.cost);
  const total = known(cost) ? cost : isObj(cost) && known(cost.total) ? cost.total : undefined;
  if (total !== undefined) out.cost = total;
  const elapsed = first(src.elapsedMs, src.elapsed_ms);
  if (known(elapsed)) out.elapsedMs = elapsed;
  else {
    const started = first(src.startedAt, src.started_at, isObj(session.time) ? session.time.created : undefined);
    const at = typeof started === "string" ? Date.parse(started) : started;
    if (known(at) && at <= Date.now()) out.elapsedMs = Date.now() - at;
  }
  return out;
}

const tokensText = (n) => {
  if (n >= 1e6) return (Math.round(n / 1e5) / 10).toString().replace(/\.0$/, "") + "M";
  return n >= 1000 ? Math.round(n / 1000) + "k" : String(Math.round(n));
};
// elapsed time in whole minutes (a multiple of 5 here)
const elapsedText = (min) => (min < 60 ? min + "m" : Math.floor(min / 60) + "h" + String(min % 60).padStart(2, "0") + "m");

// The one line for what is known ("" when nothing is). Every figure is rounded DOWN to its step, and left out when that gives zero, so the text only
// changes when a step is crossed (the line sits in the system prompt, which the provider's prompt cache matches from its start):
// context 10,000 tokens (the window and the cached share belong to it), cached share 10%, spend $0.25, elapsed 5 minutes.
function meterText(f) {
  const bits = [];
  const ctx = known(f.ctx) ? Math.floor(f.ctx / 10000) * 10000 : 0;
  if (ctx > 0) bits.push("ctx " + tokensText(ctx) + (known(f.window) ? "/" + tokensText(f.window) : "") + (known(f.cachePct) ? ` (${Math.floor(f.cachePct / 10) * 10}% cached)` : ""));
  const cost = known(f.cost) ? Math.floor(f.cost * 4) / 4 : 0;
  if (cost > 0) bits.push("spent $" + cost.toFixed(2));
  const minutes = known(f.elapsedMs) ? Math.floor(f.elapsedMs / 300000) * 5 : 0;
  if (minutes > 0) bits.push("elapsed " + elapsedText(minutes));
  return bits.length ? (METER_PREFIX + bits.join(" · ")).slice(0, METER_MAX) : "";
}

// a stats file (JSON, the same field names as the event) read again only when its modification time or size changes, and looked at once per METER_RECHECK_MS; never throws
function makeStatsReader(file) {
  let cache = { stamp: null, checked: 0, doc: null };
  return () => {
    try {
      if (Date.now() - cache.checked < METER_RECHECK_MS) return cache.doc;
      cache.checked = Date.now();
      let stamp = "missing";
      try { const st = fs.statSync(file); stamp = st.isFile() ? st.mtimeMs + ":" + st.size : "other"; } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e; }
      if (stamp !== cache.stamp) {
        let doc = null;
        if (stamp !== "missing" && stamp !== "other") {
          try { doc = JSON.parse(readHead(file, METER_FILE_LIMIT).toString("utf8")); } catch { doc = null; }
        }
        cache = { stamp, checked: cache.checked, doc: isObj(doc) ? doc : null };
      }
    } catch { /* an unreadable file leaves the last answer in force */ }
    return cache.doc;
  };
}

// the step figures of each session the host's event stream reports: last context and cache share, the sum of the costs that were reported, the first time seen
function makeTracker() {
  const sessions = new Map();
  const entry = (sid) => {
    let e = sessions.get(sid);
    if (!e) { e = { startedAt: Date.now() }; if (sessions.size >= METER_SESSIONS) sessions.delete(sessions.keys().next().value); }
    sessions.delete(sid); sessions.set(sid, e);   // most recently used last
    return e;
  };
  return {
    note(ev) {
      if (!isObj(ev) || typeof ev.type !== "string" || !isObj(ev.data) || typeof ev.data.sessionID !== "string") return;
      const sid = ev.data.sessionID, d = ev.data;
      if (ev.type === "session.deleted") { sessions.delete(sid); return; }
      if (ev.type === "session.step.started") {
        const e = entry(sid), win = isObj(d.model) && isObj(d.model.limit) ? d.model.limit.context : undefined;
        if (known(win) && win > 0) e.window = win;
      } else if (ev.type === "session.step.ended") {
        const e = entry(sid), f = tokenFigures(d.tokens);
        if (f.ctx !== undefined) { e.ctx = f.ctx; e.cachePct = f.cachePct; }
        if (known(d.cost)) e.cost = (e.cost || 0) + d.cost;
      }
    },
    figures(sid) { const e = typeof sid === "string" ? sessions.get(sid) : null; return e ? { ctx: e.ctx, cachePct: e.cachePct, window: e.window, cost: e.cost, elapsedMs: Date.now() - e.startedAt } : {}; },
  };
}

// the hook, for every agent: the meter line last in event.system (an earlier one is updated in place, not added again); nothing known adds nothing
const sessionOf = (event) => { try { return isObj(event) ? first(event.sessionID, isObj(event.session) ? event.session.id : undefined) : undefined; } catch { return undefined; } };

function applyMeter(event, line) {
  if (!line || !isObj(event) || !Array.isArray(event.system)) return false;
  const old = event.system.find((part) => isObj(part) && part.type === "text" && typeof part.text === "string" && part.text.startsWith(METER_PREFIX));
  if (old) { if (old.text === line) return false; old.text = line; return true; }
  event.system.push({ type: "text", text: line });
  return true;
}

module.exports = {
  id: "agentgraph-mode",
  AUTO_TEXT,
  RETURN_TEXT,
  RECOVERY_TEXT,
  stalledReturn,
  liveGraph,
  seatsText,
  groupText,
  meterText,
  laneLimit,
  sharedFilePath,
  readSharedSettings,
  async setup(ctx) {
    const options = isObj(ctx) ? ctx.options : undefined;
    const file = modeFile(options);
    const read = makeReader(file);
    // A custom Ask/Auto file must not silently opt out of preset restrictions.
    const routes = delegation(path.dirname(options?.file || path.join(os.homedir(), ".config", "opencode", FILE_NAME)), ctx?.location?.directory, ctx?.session);
    // the shared settings file (agentgraph-plugins.json, section "mode"), read once: used when the mode file has no usable mode of its own
    const sharedRead = readSharedSettings("mode");
    const warnings = sharedRead.warnings.slice();
    let shared = {};
    try { if (sharedRead.values) shared = sharedMode(sharedRead.values, warnings); } catch { shared = {}; warnings.push(`${SHARED_FILE} mode: could not be checked; ignored`); }
    for (const line of warnings) {
      try { if (isObj(options) && typeof options.warn === "function") options.warn(line); } catch { /* a warning is best effort */ }
    }
    const readSeats = makeSeatReader(path.join(path.dirname(file), CONFIG_NAME));
    const readTeams = makeTeamReader(() => structureDir(options, path.dirname(file)));
    const off = () => String(process.env.AGENTGRAPH_MODE_PLUGIN || "").toLowerCase() === "off";
    // the meter: its sources, in the order they win a figure: the event's own fields, options.meter (a callback, a stats file, or {file, window}), the tracked step figures
    const meterOpt = isObj(ctx) && isObj(options) ? options.meter : undefined;
    // opt-in: AGENTGRAPH_MODE_METER=on (or 1, true), or a truthy options.meter (true, a function, an absolute path, an object); "off" and options.meter = false always win
    const meterOn = () => {
      const env = String(process.env.AGENTGRAPH_MODE_METER || "").toLowerCase();
      if (meterOpt === false || env === "off") return false;
      return !!meterOpt || env === "on" || env === "1" || env === "true";
    };
    const statsFile = typeof meterOpt === "string" && path.isAbsolute(meterOpt) ? meterOpt : isObj(meterOpt) && typeof meterOpt.file === "string" && path.isAbsolute(meterOpt.file) ? meterOpt.file : null;
    const readStats = statsFile ? makeStatsReader(statsFile) : () => null;
    const tracker = makeTracker();
    let called = { at: 0, sid: null, value: null };
    const callback = (event) => {
      if (typeof meterOpt !== "function") return null;
      const sid = sessionOf(event);
      if (Date.now() - called.at < METER_RECHECK_MS && called.sid === sid) return called.value;
      let value = null;
      try { const got = meterOpt(event); value = isObj(got) ? got : null; } catch { value = null; }   // an answer that is a promise is not waited for
      called = { at: Date.now(), sid, value };
      return value;
    };
    const meterLine = (event) => {
      if (!meterOn()) return "";
      const sources = [meterFigures(event), meterFigures(callback(event)), meterFigures(readStats()), isObj(meterOpt) && known(meterOpt.window) ? { window: meterOpt.window } : {}, tracker.figures(sessionOf(event))];
      const merged = {};
      for (const src of sources) {
        for (const k of ["window", "cost", "elapsedMs"]) if (merged[k] === undefined && known(src[k])) merged[k] = src[k];
        if (merged.ctx === undefined && known(src.ctx)) { merged.ctx = src.ctx; merged.cachePct = src.cachePct; }   // the cached share belongs to the context figure it came with
      }
      return meterText(merged);
    };
    const isRoot = makeRootCheck(ctx?.session);
    const handler = (event, root = false) => {
      if (off()) return;
      try { routes.context(event); } catch { /* malformed event: leave the rest of the hooks available */ }
      try {
        applySeats(event, readSeats);
        applyGroups(event, readTeams);
        const mode = read() || shared.mode || "ask";
        applyMode(event, mode);
        if (mode === "auto" && root === true) applyReturn(event);
      } catch { /* never into OpenCode */ }
      try { applyMeter(event, meterLine(event)); } catch { /* the meter is optional: a failure leaves the prompt as it was */ }
    };
    const stop = new AbortController();
    try {
      if (meterOn() && isObj(ctx) && isObj(ctx.event) && typeof ctx.event.subscribe === "function") {
        const stream = ctx.event.subscribe({ signal: stop.signal });
        void (async () => { try { for await (const ev of stream) tracker.note(ev); } catch { /* the stream ended */ } })();
      }
    } catch { /* no event stream: the meter uses the event's own fields and options.meter */ }
    // the recovery after a stalled background return: only with the host APIs it needs; AGENTGRAPH_MODE_WAKE=off turns it off on the next event
    let wake = null;
    try {
      const host = isObj(ctx) ? ctx.session : undefined;
      const location = isObj(ctx) && isObj(ctx.location) ? ctx.location : undefined;
      if (isObj(host) && ["get", "context", "synthetic"].every((k) => typeof host[k] === "function") && isObj(ctx.event) && typeof ctx.event.subscribe === "function"
          && location && typeof location.directory === "string" && path.isAbsolute(location.directory)) {
        const wakeOff = () => off() || String(process.env.AGENTGRAPH_MODE_WAKE || "").toLowerCase() === "off";
        wake = makeWake(host, { directory: location.directory, workspaceID: location.workspaceID }, () => read() || shared.mode || "ask", wakeOff);
        const stream = ctx.event.subscribe({ types: WAKE_EVENTS, signal: stop.signal });
        // never awaited per event: a start or prompt that arrives while a check runs must still be seen
        void (async () => { try { for await (const ev of stream) { try { wake.event(ev).catch(() => {}); } catch { /* one bad event */ } } } catch { /* the stream ended */ } })();
      }
    } catch { wake = null; }
    const registrations = [];
    try {
      registrations.push(await ctx.session.hook("context", event => {
        if (off()) return;
        try { if (wake) wake.turn(event, read() || shared.mode || "ask"); } catch { /* malformed event */ }
        const ready = routes.prepare(event);
        // the root lookup happens only on a turn that follows a real delivery, and only in Auto
        const rooted = returnDelivered(event) && (read() || shared.mode || "ask") === "auto" ? isRoot(sessionOf(event)) : null;
        if (!ready && !rooted) return handler(event);
        return Promise.all([ready, rooted]).then(([, root]) => handler(event, root === true));
      }));
      if (typeof ctx.tool?.hook === "function") {
        registrations.push(await ctx.tool.hook("execute.before", e => {
          if (off() || !SPAWN.includes(e.tool)) return;
          const ready = routes.prepare(e);
          return ready ? ready.then(() => routes.before(e)) : routes.before(e);
        }));
      }
      // one prompt hook: a new prompt cancels a pending recovery check; admission keeps the delegation budget (never refilled by a recovery)
      if (typeof ctx.tool?.hook === "function" || wake) {
        const admits = typeof ctx.tool?.hook === "function";
        registrations.push(await ctx.session.hook("prompt", e => {
          try { if (wake) wake.prompt(e); } catch { /* malformed event */ }
          if (admits && !off()) routes.admit(e);
        }));
      }
    } catch { /* optional host APIs */ }
    const dispose = () => {
      if (wake) wake.dispose();
      stop.abort();
      for (const hook of registrations.splice(0)) { try { hook?.dispose?.(); } catch { /* already disposed */ } }
    };
    dispose.handler = handler;   // so a test can call it directly
    dispose.warnings = warnings;
    return dispose;
  },
};
