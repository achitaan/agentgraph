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
// And it tells a group's lead that it leads that group: when the agent of the turn is the lead of a group in the active structure
// folder (`<structure>/teams/<id>.md`: `lead:`, `members:`, a blank line, the group's instruction), one block at the end of its system
// prompt names the group and its members, says the lead is the orchestrator of the group's own chat and how to run it, then adds the
// group's instruction (bounded, control characters dropped). Only team files are read (cached by modification time and size).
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

// a group's team file, as agentgraph/teams.py reads it (names as agentgraph/names.py checks them)
const TEAMS_FOLDER = "teams";
const TEAM_FILE_LIMIT = 4 * 2000 + 4096;
const TEAM_FILES_LIMIT = 200;
const TEAM_MEMBERS_LIMIT = 12;
const TEAM_TEXT_LIMIT = 2000;
const AGENT_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const TEAM_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const GROUP_PREFIX = "You lead the group ";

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
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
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
  groupText,
  async setup(ctx) {
    const options = isObj(ctx) ? ctx.options : undefined;
    const file = modeFile(options);
    const read = makeReader(file);
    const readSeats = makeSeatReader(path.join(path.dirname(file), CONFIG_NAME));
    const readTeams = makeTeamReader(() => structureDir(options, path.dirname(file)));
    const off = () => String(process.env.AGENTGRAPH_MODE_PLUGIN || "").toLowerCase() === "off";
    const handler = (event) => {
      try {
        if (off()) return;
        applySeats(event, readSeats);
        applyGroups(event, readTeams);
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
