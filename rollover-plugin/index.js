// Rollover plugin (OpenCode 2.3.x server plugin, V2 API: module.exports = {id, setup(ctx)}).
// A worker lane that has grown to ask_at (115k tokens of context) is asked to write handoff notes; at the first step end at or above
// that where the notes cover the context, the plugin starts a compaction and answers OpenCode's `compaction` hook with a summary
// built by `agentgraph handoff build` (the lane's notes plus what code knows), so no model call is made. The hook also answers a
// compaction OpenCode starts itself (automatic, at about 150k) when the same freshness rule holds (notes written after the last ask
// and covering the context), and a second compaction that arrives before any step has ended since the last rollover gets the same
// summary again. A lane that marks a finished subtask in fresh notes (a line `Boundary: subtask complete` or `<!-- rollover:boundary -->`) is
// rolled over at that step end as soon as the context is at or above boundary_min (default 35k), instead of waiting for ask_at; no marker, no change. In every other case the plugin sets nothing and OpenCode's normal model summary is made. Root chats and the
// orchestrating agents are never touched, unless an agent is named in chat_agents (default none): its ROOT chat then gets a chat-shaped ask
// and the summary of `handoff build --chat` (the user's messages word for word, late subagent reports, the notes). Such a chat that closes a task (its
// `agentgraph record` stores a passed run and leaves a marker file, read at the next step end) is asked and rolled over below ask_at too, from chat_task_min (default 100k) on. See docs/ROLLOVER.md.
// Files: the lane's notes in <session folder>/.opencode/handoff/<session>.md (with a .gitignore of `*`); everything else (state,
// decision log) in one folder outside any project: <data home>/agentgraph/rollover/. Nothing is written for a session this plugin
// does not act on. Several OpenCode processes (desktop server, CLI runs) can work on one session: before every decision the
// state file is compared with what this process last wrote or read, and reloaded when another process changed it; a pending ask and a pending
// compaction request are written before they are sent. One OpenCode process loads the plugin once per open location (ctx.location) and gives every
// instance the events of all sessions: an instance acts only on its own location's sessions, and a second setup for the same location replaces the first. No message text is ever logged. Nothing here throws into OpenCode. Settings: rollover.json beside this file; a key it does not give comes from the "rollover" section of agentgraph-plugins.json in OpenCode's config folder.
// See docs/ROLLOVER.md.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const crypto = require("node:crypto");

const DEFAULTS = {
  enabled: true,
  boundary_min: 35000,   // tokens of context: a lane whose fresh notes carry the subtask-boundary marker rolls over at the step end where they cover the context, from this much on (0 = off; below ask_at, so a tiny chat is never compacted for it)
  ask_at: 150000,        // tokens of context: ask the lane to write its notes; the rollover starts at the first step end at or above this where the notes cover the context
  hard_at: 600000,       // tokens of context: notes still do not cover it, so give up and log why (OpenCode's own compaction is the backstop)
  workers_only: true,    // act only on sessions that have a parent session
  skip_agents: ["orchestrator", "build", "plan", "side-chat", "council", "reviewer", "verifier", "researcher", "oracle", "oracle-lite"], // orchestrating agents: never touched (the team leads, hubs and council leads of the structure folder too)
  skip_leads: true,      // also leave alone the agents `agentgraph handoff leads` names (hubs, council leads, team leads of the structure folder; read once at start)
  only_agents: [],       // when not empty, act only on these agents (an unknown agent is then left alone)
  chat_agents: [],       // agents whose ROOT chat is covered too, with a chat-shaped ask and summary (default none: root chats stay untouched); e.g. ["orchestrator"]. Their child sessions follow the rules above
  chat_ask_at: null,     // ask_at for those chats (null = ask_at); ignored when it is not below hard_at
  chat_task_min: 100000, // tokens of context: such a chat that has just recorded a task as closed (its `agentgraph record` stored a passed run) is asked and rolled over below ask_at from this much on (0 = off)
  chat_message_chars: 4000, // the chat summary carries the user's own messages word for word: at most this many characters of one message (the middle is cut) ...
  chat_user_chars: 12000,   // ... and this many in all (the first message and the newest ones are kept; one line says how many were left out)
  cache_seconds: 300,    // a session idle for longer than this has lost its prompt cache
  pause_min: 60000,      // after such a pause, roll over if the context is over this
  notes_gap: 10000,      // the notes cover the context when it grew at most this many tokens since they were written (well under one reading step; the roll and the pause trigger)
  hook_growth: 15000,    // when OpenCode asks for the summary, the context may have grown this much since the plugin requested the compaction
  reask_steps: 2,        // ask again at most once per this many steps ...
  reask_growth: 10000,   // ... and per this many tokens of growth
  max_asks: 4,           // most requests for notes between two rollovers
  notes_dir: ".opencode/handoff", // under the session's folder; a relative folder under .opencode/, no ".."
  compaction_patience_ms: 180000, // a requested compaction that has not ended after this long is counted as failed
  structure_dir: null,   // absolute path of the structure folder (team leads are read from it); found beside bin/agentgraph or in the personal folder when not set
  build_timeout_ms: 15000,
  agentgraph_bin: null,  // path of bin/agentgraph; found beside the plugin or in the config folder when not set
  state_dir: null,       // absolute folder for state and log; default <data home>/agentgraph/rollover (env AGENTGRAPH_ROLLOVER_HOME wins); never the task-close markers
  families: {},          // per model family (opus, sonnet, other) overrides of the numbers above
};
// keys that are numbers, with their allowed range; thresholds must be at least 20,000
const RANGES = {
  ask_at: [20000, 5e6], hard_at: [20000, 5e6], cache_seconds: [0, 86400], pause_min: [0, 5e6], notes_gap: [1000, 1e6],
  reask_steps: [1, 50], reask_growth: [1000, 1e6], max_asks: [1, 20], chat_message_chars: [200, 100000], chat_user_chars: [1000, 500000], build_timeout_ms: [1000, 120000], hook_growth: [1000, 1e6], compaction_patience_ms: [100, 3600000],
};
const BOOLS = new Set(["enabled", "workers_only", "skip_leads"]);
const LISTS = new Set(["skip_agents", "only_agents", "chat_agents"]);
const FAMILIES = ["opus", "sonnet", "other"];
const SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/;   // the same pattern agentgraph/handoff.py uses
const SOURCE = "agentgraph-rollover";
const WATCHED = new Set(["session.step.started", "session.step.ended", "session.execution.started", "session.execution.succeeded",
  "session.execution.interrupted", "session.execution.failed", "session.compaction.started", "session.compaction.ended", "session.compaction.failed",
  "session.deleted"]);
const DAY = 86400000;
const LOG_MAX = 5 * 1024 * 1024, LOG_KEEP = 1024 * 1024;   // a decision log over 5 MB is cut to its last 1 MB at start
const LOOKUP_RETRY = 60000;           // a failed session lookup is not repeated sooner than this
const WAIT_STEPS = 5;                 // steps to wait after the first failed compaction; doubled after each one
const GIVE_UP_AFTER = 3;              // failures in a row after which the session is left alone until a compaction ends well
// step ends after the last task-close ask within which the notes must cover the context, else the pending close is dropped: one for an answer
// already in flight, one or two to write the notes, one spare
const TASK_CLOSE_WINDOW = 4;
const TASK_CLOSE_FRESH_MS = 10 * 60000;   // a task-close marker whose time is further than this from now (either way) is stale
const MARKER_MAX = 4096;                  // a task-close marker is {"t": <ms>}: a bigger file is not one

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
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
const num = (v) => (isNum(v) ? v : 0);
// whether AGENTGRAPH_ROLLOVER_HOME or XDG_DATA_HOME names an absolute folder, by the rule agentgraph uses too (handoff.absolute_home): on Windows
// a drive letter with a separator or a UNC prefix (a path rooted without a drive is not; Node and Python 3.13 differ on it), elsewhere a leading /
const absHome = (v, win = path.sep === "\\") => typeof v === "string" && (win ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(v) : v.startsWith("/"));
const family = (modelID) => { const m = String(modelID || "").toLowerCase(); return m.includes("opus") ? "opus" : m.includes("sonnet") ? "sonnet" : "other"; };
const contextOf = (t) => (isObj(t) ? num(t.input) + (isObj(t.cache) ? num(t.cache.read) + num(t.cache.write) : 0) : 0);
// the text of a thrown value for a log line; it never throws (a value with no prototype, a throwing toString or message getter, a revoked Proxy: a fixed word)
const shortError = (e) => { try { return String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 200); } catch { return "unprintable error"; } };
const validId = (v) => typeof v === "string" && SESSION_ID.test(v);
// a line of the notes that says the lane has just finished a subtask (the same two forms agentgraph/handoff.py strips from the summary; a test compares them)
const BOUNDARY_LINE = /^[ \t]*(?:<!--\s*rollover:boundary\s*-->|boundary:[ \t]*subtask complete\.?)[ \t]*\r?$/im;
const orderOk = (c) => c.ask_at < c.hard_at;
// a folder in one form for comparing: real path when it exists (else resolved), no trailing separator (except a root), lower case on Windows
function normDir(d) {
  let p;
  try { p = (fs.realpathSync.native || fs.realpathSync)(d); } catch { p = path.resolve(d); }
  if (p.length > path.parse(p).root.length) p = p.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? p.toLowerCase() : p;
}
// the live instance of each (state folder, location) in this process: a second setup for the same one (a plugin reload that did not
// dispose the first) replaces it, so one session's events are never handled twice by one process
const ACTIVE = Symbol.for("agentgraph.rollover.active");

// a notes folder must be a folder UNDER .opencode/ of the session's folder (it gets a .gitignore of `*`, so ".", "src" or ".opencode" itself would hide real work from git);
// returns it normalized, or null
function notesDirOk(v) {
  if (typeof v !== "string" || !v || path.isAbsolute(v) || path.win32.isAbsolute(v)) return null;
  const parts = v.split(/[\\/]+/).filter((x) => x && x !== ".");
  if (parts.length < 2 || parts[0] !== ".opencode" || parts.includes("..")) return null;
  return parts.join("/");
}

// the valid keys of a settings object; every rejected key adds a line to `problems`; with `strict` a key that is not a setting is reported too
// (only the shared settings file's section is checked so: rollover.json has never reported one)
function validated(raw, label, problems, strict = false) {
  const out = {};
  if (!isObj(raw)) { problems.push(`${label}: not an object`); return out; }
  for (const [k, v] of Object.entries(raw)) {
    if (k === "boundary_min" || k === "chat_task_min") {
      if (isNum(v) && (v === 0 || (v >= 20000 && v <= 5e6))) out[k] = v; else problems.push(`${label}.${k}: must be 0 (off) or a number from 20000 to 5000000`);
    } else if (Object.prototype.hasOwnProperty.call(RANGES, k)) {   // an own name only: `constructor` and `toString` are not settings
      const [lo, hi] = RANGES[k];
      if (isNum(v) && v >= lo && v <= hi) out[k] = v; else problems.push(`${label}.${k}: must be a number from ${lo} to ${hi}`);
    } else if (BOOLS.has(k)) {
      if (typeof v === "boolean") out[k] = v; else problems.push(`${label}.${k}: must be true or false`);
    } else if (LISTS.has(k)) {
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) out[k] = v; else problems.push(`${label}.${k}: must be a list of names`);
    } else if (k === "chat_ask_at") {
      if (v === null || (isNum(v) && v >= 20000 && v <= 5e6)) out[k] = v; else problems.push(`${label}.${k}: must be null or a number from 20000 to 5000000`);
    } else if (k === "roll_at") {      // the key of earlier versions: the rollover no longer has a threshold of its own
      problems.push(`${label}.roll_at: no longer used (the rollover starts where the notes cover the context at or above ask_at); ignored`);
    } else if (k === "notes_dir") {
      const dir = notesDirOk(v);
      if (dir) out[k] = dir; else problems.push(`${label}.${k}: must be a relative folder under .opencode/ without ..`);
    } else if (k === "agentgraph_bin" || k === "state_dir" || k === "structure_dir") {
      if (v === null || (typeof v === "string" && path.isAbsolute(v))) out[k] = v; else problems.push(`${label}.${k}: must be an absolute path`);
    } else if (strict && k !== "families") problems.push(`${label}.${sharedKey(k)}: unknown setting; ignored`);
  }
  return out;
}

// the rollover section of the shared settings file, checked once: {top: valid keys, families: {name: valid keys}, problems}
function sharedSettings(values) {
  const out = { top: {}, families: {}, problems: [] };
  if (!isObj(values)) return out;
  const label = `${SHARED_FILE} rollover`;
  out.top = validated(values, label, out.problems, true);
  if (Object.prototype.hasOwnProperty.call(values, "families") && values.families !== undefined) {
    if (!isObj(values.families)) out.problems.push(`${label}.families: not an object`);
    else {
      for (const [name, ov] of Object.entries(values.families)) {
        if (!FAMILIES.includes(name)) { out.problems.push(`${label}.families.${sharedKey(name)}: unknown family`); continue; }
        out.families[name] = validated(ov, `${label}.families.${name}`, out.problems, true);
      }
    }
  }
  return out;
}

// the settings in force: defaults, then the shared settings file's valid keys (`shared`, from sharedSettings), then the valid keys of rollover.json
// (so the own file wins per key); {cfg, problems, warnings}. A warning is a setting kept as written that cannot work as meant
function resolveSettings(raw, shared = { top: {}, families: {} }) {
  const problems = [];
  const top = validated(raw, "rollover.json", problems);
  const cfg = { ...DEFAULTS, ...shared.top, ...top, families: {} };
  if (!orderOk(cfg)) {
    problems.push("ask_at < hard_at does not hold: the two defaults are used");
    cfg.ask_at = DEFAULTS.ask_at; cfg.hard_at = DEFAULTS.hard_at;
  }
  const fam = isObj(raw) && Object.prototype.hasOwnProperty.call(raw, "families") && raw.families !== undefined ? raw.families : {};
  if (!isObj(fam)) problems.push("families: not an object");
  const ownFam = isObj(fam) ? fam : {};
  {
    const names = new Set([...Object.keys(shared.families), ...Object.keys(ownFam)]);
    for (const name of names) {
      if (!FAMILIES.includes(name)) { problems.push(`families.${name}: unknown family`); continue; }
      const own = Object.prototype.hasOwnProperty.call(ownFam, name) ? validated(ownFam[name], `families.${name}`, problems) : {};
      const eff = { ...cfg, ...(shared.families[name] || {}), ...own };
      if (!orderOk(eff)) { problems.push(`families.${name}: ask_at < hard_at does not hold; override ignored`); continue; }
      cfg.families[name] = eff;
    }
  }
  // a listed chat is asked anyway at its ask threshold (chat_ask_at when it is below hard_at, else ask_at): a chat_task_min at or above it drops every close
  const warnings = [];
  const taskMinTooHigh = (c, label) => {
    const at = isNum(c.chat_ask_at) && c.chat_ask_at < c.hard_at ? c.chat_ask_at : c.ask_at;
    if (!cfg.chat_agents.length || !(num(c.chat_task_min) > 0) || c.chat_task_min < at) return false;
    warnings.push(`${label}: chat_task_min (${c.chat_task_min}) is at or above the chat's ask threshold (${at}), so every task close is dropped`);
    return true;
  };
  if (!taskMinTooHigh(cfg, "rollover.json")) for (const [name, eff] of Object.entries(cfg.families)) taskMinTooHigh(eff, `families.${name}`);
  return { cfg, problems, warnings };
}

function askText(notesFile) {
  return [
    "Checkpoint from the rollover plugin (automatic, not from the user). Your context is large and will be replaced by a short summary right after your notes are saved: anything you do after writing them is lost.",
    `Finish the tool call you are in, then write your handoff notes NOW to ${notesFile} with the write tool (create the folder if it is missing, overwrite the file). Read nothing and start nothing else first. This file is allowed even if your brief limits where you may write. The folder holds a .gitignore of \`*\` so the notes are never committed; leave it alone.`,
    "Put in it: (1) the task as you were given it, with every requirement, number and name that matters; (2) the decisions you made and why, including any name, code or choice that exists only in this conversation; (3) what you tried that failed or must not be repeated; (4) what is done, including what you have already read and what you learned from it, so that nothing has to be read again; (5) the exact next step, in the last lines of the file; (6) the files that matter and what each holds.",
    "Be concrete and short: after the reset these notes, the task text and the last few messages are all you will have. Do not reply with a summary or wait for an answer; once the notes are saved, carry on with the task from your next step.",
  ].join("\n\n");
}

// the ask for a main chat (a root session of a chat_agents agent): its notes must hold what a lane's do not, because the summary that replaces
// the conversation is the notes plus the user's own messages (word for word), the chat's subagent sessions and the task graphs, and nothing else
// ONE floor for chat notes, the same as `_thin` in agentgraph/handoff.py (a test compares the numbers and the topic words): under CHAT_NOTES_FLOOR characters,
// or naming fewer than 3 of the topics the ask lists, the notes are not a handoff: the chat is asked again, never given a paid model summary for want of the check.
const CHAT_NOTES_FLOOR = 300;
const NOTE_TOPICS = [["objective", "goal"], ["requirement", "limit", "rule"], ["decision", "approv"], ["done", "running", "blocked", "state"], ["next"], ["file"]];
const notesThin = (text) => { const low = text.trim().toLowerCase(); return low.length < CHAT_NOTES_FLOOR || NOTE_TOPICS.filter((topic) => topic.some((w) => low.includes(w))).length < 3; };
function chatAskText(notesFile, thin, taskClosed = false) {
  return [
    ...(taskClosed ? ["A task was just recorded as closed in this chat, so this is a good point to start fresh: the finished task's details no longer need to stay in the context."] : []),
    ...(thin ? [`The notes you wrote are too short to carry on from (at least ${CHAT_NOTES_FLOOR} characters are needed, and they must name at least 3 of: the objective, requirements and limits, decisions, work state (done, running, blocked), next steps, files; cover all the points below). Write them again in full.`] : []),
    "Checkpoint from the rollover plugin (automatic, not from the user). This chat's context is large and will be replaced by a short summary right after your notes are saved. That summary is made by code from exactly three things: your notes, the user's own messages (word for word, up to a size limit; old ones may be left out), and a list of the subagent sessions this chat started and the task graphs of the project. Anything that is in none of them is lost: tool results, files you read, what a subagent reported, your own earlier reasoning.",
    `Write your handoff notes NOW to ${notesFile} with the write tool (create the folder if it is missing, overwrite the file). Finish the tool call you are in first; start nothing else and read nothing first. This file is allowed even if your rules limit where you may write. The folder holds a .gitignore of \`*\` so the notes are never committed; leave it alone.`,
    "Put in it, in this order: (1) the objective of this chat; (2) the user's requirements and limits, with the user's own words quoted wherever they set a rule, a name or a number; (3) the decisions and approvals given so far, each with the earlier decision it replaced, so that the latest one is clear; (4) the work state: what is done, what is running (the session id of each running subagent and what it was asked), what is blocked and on what; (5) the next steps, in order; (6) the files that matter and what each holds; (7) facts that were expensive to find (numbers, commands, ids, paths, findings of subagents) that you would otherwise have to look up again. Write it so that you could carry on from it alone.",
    "If you had already finished your answer to the user when this arrived: write the notes, then end with one short line (for example `Notes saved.`). Do not start new work and do not repeat your answer. If you were in the middle of work: write the notes, then carry on from your next step.",
  ].join("\n\n");
}

module.exports = {
  id: "agentgraph-rollover",
  sharedFilePath,
  readSharedSettings,
  async setup(ctx) {
    const here = __dirname;
    // OpenCode loads the plugin once per open location (folder, workspace) in one server process, and each instance gets the events of
    // every session: an instance acts only on the sessions of its own location (none given, e.g. an older OpenCode: every session)
    const loc = isObj(ctx && ctx.location) ? ctx.location : {};
    const ctxDir = typeof loc.directory === "string" && loc.directory ? normDir(loc.directory) : "";
    const ctxWorkspace = typeof loc.workspaceID === "string" ? loc.workspaceID : "";
    const settingsFile = path.join(here, "rollover.json");
    // the shared settings file (agentgraph-plugins.json, section "rollover"), read once; its problems are logged once, below
    const sharedRead = readSharedSettings("rollover");
    // whatever the file holds, checking it never throws into setup: an unexpected error is one warning and the section is ignored
    let shared;
    try { shared = sharedSettings(sharedRead.values); resolveSettings({}, shared); } catch { shared = { top: {}, families: {}, problems: [`${SHARED_FILE} rollover: could not be checked; ignored`] }; }
    const sharedProblems = sharedRead.warnings.concat(shared.problems);
    let cache = { mtime: -2, cfg: resolveSettings({}, shared).cfg };
    const settings = () => {
      try {
        let m = -1;
        try { m = fs.statSync(settingsFile).mtimeMs; } catch (e) { if (!e || e.code !== "ENOENT") throw e; }
        if (m !== cache.mtime) {
          if (m < 0) cache = { mtime: m, cfg: resolveSettings({}, shared).cfg };
          else {
            let raw, problems = [];
            try { raw = JSON.parse(fs.readFileSync(settingsFile, "utf8")); } catch (e) { raw = {}; problems.push("rollover.json does not parse: " + shortError(e)); }
            const r = resolveSettings(raw, shared);
            cache = { mtime: m, cfg: r.cfg };
            problems = problems.concat(r.problems);
            const parts = [];
            if (problems.length) parts.push(problems.join("; ").slice(0, 600) + "; defaults are used for these");
            if (r.warnings.length) parts.push(r.warnings.join("; ").slice(0, 400) + "; kept as written");
            if (parts.length) log(null, "settings_invalid", { reason: parts.join("; ") });
          }
        }
      } catch { /* an unreadable settings file leaves the last settings in force */ }
      return cache.cfg;
    };
    let disposed = false;   // set by dispose (or when a newer instance for the same location replaces this one): no more events, no hook answers
    const active = () => !disposed && settings().enabled !== false && String(process.env.AGENTGRAPH_ROLLOVER || "").toLowerCase() !== "off";
    // a root chat of an agent in chat_agents (the agent is matched by name, case-insensitively)
    const isChat = (s) => !!s.info && !s.info.parentID && typeof s.agent === "string" && settings().chat_agents.some((a) => a.toLowerCase() === s.agent.toLowerCase());
    const limits = (s) => {
      const base = settings().families[s.family] || settings();
      return isChat(s) && isNum(base.chat_ask_at) && base.chat_ask_at < base.hard_at ? { ...base, ask_at: base.chat_ask_at } : base;
    };

    // ---- the plugin's own folder: state/<session>.json and rollover.log, outside every project ----
    // ruleHome is the rollover home as `agentgraph record` finds it (handoff.rollover_home): the task-close markers live under it whatever state_dir says
    const ruleHome = () => {
      const own = process.env.AGENTGRAPH_ROLLOVER_HOME;
      if (absHome(own)) return own;
      const xdg = process.env.XDG_DATA_HOME;
      return path.join(absHome(xdg) ? xdg : path.join(os.homedir(), ".local", "share"), "agentgraph", "rollover");
    };
    const homeDir = () => {
      const own = process.env.AGENTGRAPH_ROLLOVER_HOME;
      return (absHome(own) ? own : settings().state_dir) || ruleHome();
    };
    const stateFile = (sid) => path.join(homeDir(), "state", `${sid}.json`);
    const log = (s, event, extra) => {
      try {
        const dir = homeDir();
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, "rollover.log"),
          JSON.stringify({ t: Date.now(), session: s ? s.sid : null, event, context: s && s.lastCtx ? s.lastCtx : null, agent: s ? s.agent : null, ...extra }) + "\n");
      } catch { /* the log is best effort */ }
    };
    if (sharedProblems.length) log(null, "settings_invalid", { reason: sharedProblems.join("; ").slice(0, 600) + "; ignored" });
    // what the state file looked like when this process last wrote or read it; another process that changes it changes this
    const stamp = (sid) => { try { const st = fs.statSync(stateFile(sid)); return `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { return ""; } };
    const loadSaved = (s) => {
      s.stamp = stamp(s.sid);     // taken before the read: a write that lands in between is seen at the next event
      try {
        const v = JSON.parse(fs.readFileSync(stateFile(s.sid), "utf8"));
        s.lastEnd = num(v.lastEnd); s.lastCtx = num(v.lastCtx); s.lastRollover = num(v.lastRollover); s.steps = num(v.steps);
        s.notesMtime = num(v.notesMtime); s.notesCtx = v.notesCtx == null ? null : num(v.notesCtx);
        s.asked = isObj(v.asked) ? { at: num(v.asked.at), ctx: num(v.asked.ctx), step: num(v.asked.step) } : null;
        s.firstAskAt = num(v.firstAskAt); s.askCount = num(v.askCount);
        s.rolledMark = typeof v.rolledMark === "string" ? v.rolledMark.slice(0, 64) : null;
        s.failures = num(v.failures); s.waitSteps = num(v.waitSteps); s.givenUp = v.givenUp === true;
        s.rollingAt = num(v.rollingAt); s.taskClosedAt = num(v.taskClosedAt); s.markerTaken = num(v.markerTaken);
        s.taskAsk = isObj(v.taskAsk) ? { at: num(v.taskAsk.at), step: num(v.taskAsk.step), n: num(v.taskAsk.n) } : null;
      } catch { /* none yet */ }
    };
    const saveState = (s) => {
      if (!s.scoped) return;
      const file = stateFile(s.sid), tmp = `${file}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify({ lastEnd: s.lastEnd, lastCtx: s.lastCtx, lastRollover: s.lastRollover, steps: s.steps, notesMtime: s.notesMtime,
          notesCtx: s.notesCtx, asked: s.asked, firstAskAt: s.firstAskAt, askCount: s.askCount, failures: s.failures, waitSteps: s.waitSteps, givenUp: s.givenUp, rolledMark: s.rolledMark,
          rollingAt: s.rollingAt, taskClosedAt: s.taskClosedAt, taskAsk: s.taskAsk, markerTaken: s.markerTaken }));
        fs.renameSync(tmp, file);     // a reader never sees half a file
        s.stamp = stamp(s.sid);
      } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ } }
    };
    // before every decision: the first time a session is in scope load its state; later, reload it (and drop what only this process
    // remembered) when another process has written it since, e.g. a CLI run that rolled the session over
    const syncState = (s) => {
      if (!s.scoped) { s.scoped = true; loadSaved(s); return; }
      const now = stamp(s.sid);
      if (!now || now === s.stamp) return;
      loadSaved(s);
      // a request of this process stays pending unless the other process has rolled the session over since, or has no request pending
      if (s.rolling && (s.lastRollover > s.rolling.at || !s.rollingAt)) s.rolling = null;
      s.supplied = null; s.ownRoll = null; s.lastSummary = null; s.queued = null; s.fellBack = false; s.skipped.clear();
      log(s, "state_reloaded", { reason: "another process changed this session's state" });
    };

    const sessions = new Map();
    const state = (sid) => {
      let s = sessions.get(sid);
      if (!s) {
        s = { sid, info: null, infoFailAt: 0, scoped: false, agent: null, model: null, family: "other", lastCtx: 0, lastEnd: 0, touched: Date.now(), steps: 0,
          asked: null, firstAskAt: 0, askCount: 0, rolling: null, rollingAt: 0, supplied: null, ownRoll: null, lastStart: 0, lastSummary: null, noTask: false, stamp: "", fellBack: false, lastRollover: 0, notesMtime: 0, notesCtx: null,
          failures: 0, waitSteps: 0, givenUp: false, skipped: new Set(), boundary: { m: 0, mark: null, substantive: false }, rolledMark: null, taskClosedAt: 0, taskAsk: null, markerSeen: "", markerTaken: 0 };
        sessions.set(sid, s);
      }
      s.touched = Date.now();
      return s;
    };
    const skipOnce = (s, reason) => { if (!s.skipped.has(reason)) { s.skipped.add(reason); log(s, "skipped", { reason }); } };

    // ---- scope: a session this plugin acts on. Nothing is written about any other. ----
    const dirOf = (s) => { const d = s.info && s.info.location && s.info.location.directory; return typeof d === "string" && path.isAbsolute(d) ? d : null; };
    const notesFolder = (s) => path.join(dirOf(s), settings().notes_dir);
    const notesFile = (s) => path.join(notesFolder(s), `${s.sid}.md`);
    // the agents that run child sessions of their own, read once per process by `agentgraph handoff leads` (never at an event)
    let leadNames = new Set(), leadsRead = Promise.resolve();   // filled in below, once the command can be found
    // the session belongs to this instance's location (always, when OpenCode gave none)
    const locationOk = (s) => {
      if (!ctxDir) return true;
      const d = dirOf(s);
      if (!d || normDir(d) !== ctxDir) return false;
      const ws = typeof s.info.location.workspaceID === "string" ? s.info.location.workspaceID : "";
      return !ctxWorkspace || ws === ctxWorkspace;
    };
    // the scope rules on what is known now (no lookup): also called by the hook, so a settings edit that moves a session out of scope stops the summary too
    const scopeOk = (s) => {
      if (!s.info) return false;
      if (!locationOk(s)) return false;     // another location's instance acts on it; this one writes and asks nothing
      const cfg = settings();
      if (isChat(s)) return !!dirOf(s);      // a listed agent's root chat is in scope whatever workers_only, skip_agents, only_agents and the leads say
      if (cfg.workers_only !== false && !s.info.parentID) return false;
      const skip = cfg.skip_agents.map((a) => a.toLowerCase()), only = cfg.only_agents.map((a) => a.toLowerCase());
      if (skip.length || only.length || leadNames.size) {
        if (!s.agent) return false;     // an unknown agent is left alone when agents are named; looked at again at the next event
        const a = s.agent.toLowerCase();
        if (skip.includes(a) || leadNames.has(a) || (only.length && !only.includes(a))) return false;
      }
      return !!dirOf(s);
    };
    const inScope = async (s) => {
      await leadsRead;
      if (disposed) return false;     // stopped while this event waited: an event queued before dispose acts on nothing
      if (!s.info) {
        if (s.infoFailAt && Date.now() - s.infoFailAt < LOOKUP_RETRY) return false;
        let info = null;
        try { info = await ctx.session.get({ sessionID: s.sid }); } catch (e) { s.infoFailAt = Date.now(); log(s, "error", { reason: "session lookup: " + shortError(e) }); return false; }
        if (disposed) return false;
        if (!isObj(info)) { s.infoFailAt = Date.now(); return false; }
        s.info = info;
        if (!s.agent && typeof info.agent === "string") s.agent = info.agent;
      }
      if (!scopeOk(s)) return false;
      syncState(s);
      return true;
    };

    // ---- notes: where they are, whether they cover the context ----
    // the file's mtime in whole milliseconds, like Date.now(): its fraction would make notes written in the same millisecond as an event look newer than it
    // a chat's notes that fail the floor (notesThin: the build's own check) count as no notes, and the chat is asked again (thinNotes)
    const readNotes = (s) => {
      try {
        const st = fs.statSync(notesFile(s));
        if (!(st.size > 0)) return 0;
        if (isChat(s) && notesThin(fs.readFileSync(notesFile(s), "utf8"))) return 0;
        return Math.floor(st.mtimeMs);
      } catch { return 0; }
    };
    // What the notes file (as of its modification time `m`) says about a subtask boundary, read once per version of the file, never throws:
    // {mark, substantive}. `mark` identifies the LAST marker line by a hash of everything up to and including it (null: no marker), so notes that only get more text appended
    // after a marker that has already rolled the lane keep the same mark and never roll it again, while a new marker (or rewritten notes before it) is a different one.
    // `substantive`: something besides marker lines is left (a note that is only the marker would make `handoff build` exit 3).
    const boundaryOf = (s, m) => {
      if (s.boundary.m === m) return s.boundary;
      let mark = null, substantive = false;
      try {
        const text = fs.readFileSync(notesFile(s), "utf8").slice(0, 262144);
        const lines = text.split("\n");
        let last = -1;
        lines.forEach((line, i) => { if (BOUNDARY_LINE.test(line)) last = i; });
        if (last >= 0) mark = crypto.createHash("sha1").update(lines.slice(0, last + 1).join("\n")).digest("hex");
        substantive = lines.some((line) => line.trim() && !BOUNDARY_LINE.test(line));
      } catch { /* unreadable: no marker */ }
      s.boundary = { m, mark, substantive };
      return s.boundary;
    };
    // a marker that has not rolled the lane yet, in notes that hold more than the marker
    const boundaryReady = (s) => { const b = boundaryOf(s, s.notesMtime); return !!b.mark && b.substantive && b.mark !== s.rolledMark; };
    // a chat's notes written after `since` (an ask) are there but under the floor
    const thinSince = (s, since) => {
      if (!isChat(s)) return false;
      try { const st = fs.statSync(notesFile(s)); return st.size > 0 && Math.floor(st.mtimeMs) > since && notesThin(fs.readFileSync(notesFile(s), "utf8")); } catch { return false; }
    };
    const thinNotes = (s) => !!s.asked && thinSince(s, s.asked.at);
    // a step that began after the request (or, with no request, is running now) and whose end the plugin has not seen: what it added is not in the growth the hook checks
    const unseenStep = (s, since) => s.lastStart > s.lastEnd && s.lastStart > since;
    // one rule for the roll and the pause: the notes were written after the previous step ended and the context has grown past them by at most `notes_gap`
    const covered = (s, lim) => s.notesCtx != null && s.notesMtime > s.lastRollover && s.lastCtx - s.notesCtx <= num(lim.notes_gap);
    const notWhy = (s, lim) => (s.notesCtx == null || s.notesMtime <= s.lastRollover ? "no notes written since the last rollover"
      : `notes are ${s.lastCtx - s.notesCtx} tokens behind the context (limit ${lim.notes_gap})`);
    const ensureFolder = (s) => {
      const folder = notesFolder(s);
      fs.mkdirSync(folder, { recursive: true });
      try { fs.writeFileSync(path.join(folder, ".gitignore"), "*\n", { flag: "wx" }); } catch (e) { if (!e || e.code !== "EEXIST") throw e; }
    };

    // ---- the summary: `agentgraph handoff build` as a child process ----
    let buildBroken = null;   // set when the command cannot start at all (e.g. python3 older than 3.11): no more asks or rolls in this process
    const agentgraphBin = () => {
      const cfg = settings();
      const found = [cfg.agentgraph_bin, process.env.AGENTGRAPH_BIN, path.resolve(here, "..", "bin", "agentgraph"),
        path.resolve(here, "..", "..", "orchestration", "bin", "agentgraph")].filter(Boolean).find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
      return found || null;
    };
    // bin/agentgraph is a /bin/sh script; native Windows has no sh, so there the same command runs through
    // `python -P -m agentgraph.cli` (the table bin/agentgraph.cmd uses), with the folder above bin/ as PYTHONPATH.
    // Python: env AGENTGRAPH_PYTHON, else `py -3`, then `python` (3.11 or newer), found once.
    let winPython = null;
    const windowsPython = () => {
      if (winPython) return winPython;
      const probe = "import sys; sys.exit(1) if sys.version_info < (3, 11) else print(sys.executable)";
      for (const [file, lead] of [["py", ["-3"]], ["python", []]]) {
        try {
          const out = String(cp.execFileSync(file, [...lead, "-c", probe], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }));
          const line = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).pop();
          if (line) return (winPython = line);
        } catch { /* try the next one */ }
      }
      return (winPython = "python");
    };
    const runAgentgraph = (bin, args, options, done) => {
      if (process.platform !== "win32") return cp.execFile(bin, args, options, done);
      const python = process.env.AGENTGRAPH_PYTHON || windowsPython();
      return cp.execFile(python, ["-P", "-m", "agentgraph.cli", ...args],
        { ...options, env: { ...process.env, PYTHONPATH: path.dirname(path.dirname(bin)) } }, done);
    };
    const readLeads = () => new Promise((resolve) => {
      if (settings().skip_leads === false) return resolve();
      const fail = (why) => { log(null, "leads_unreadable", { reason: why + "; only skip_agents is used to leave orchestrating agents alone" }); resolve(); };
      const bin = agentgraphBin();
      if (!bin) return fail("agentgraph command not found");
      const args = ["handoff", "leads"];
      if (settings().structure_dir) args.push("--structure-dir", settings().structure_dir);
      try {
        runAgentgraph(bin, args, { timeout: 15000, maxBuffer: 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout) => {
          if (err) return fail(err.killed ? "handoff leads timed out" : "handoff leads failed (exit " + err.code + ")");
          leadNames = new Set(String(stdout).split("\n").map((x) => x.trim().toLowerCase()).filter((x) => /^[a-z0-9_.-]{1,100}$/.test(x)));
          resolve();
        });
      } catch (e) { fail("handoff leads did not start: " + shortError(e)); }
    });
    leadsRead = readLeads();
    const newerThan = (s) => Math.max(s.lastRollover || 0, s.firstAskAt || 0);   // notes older than this are the last cycle's, or older than the ask
    // the summary text, or {fail: reason}; never rejects
    const build = (s, newer = newerThan(s)) => new Promise((resolve) => {
      const bin = agentgraphBin();
      if (!bin) return resolve({ fail: "agentgraph command not found", broken: true });
      const args = ["handoff", "build", "--session", s.sid, "--dir", dirOf(s), "--notes-dir", settings().notes_dir, "--newer-than", String(newer)];
      if (isChat(s)) args.push("--chat", "--user-message-chars", String(settings().chat_message_chars), "--user-chars", String(settings().chat_user_chars));
      else args.push("--lane");
      try {
        runAgentgraph(bin, args, { timeout: num(settings().build_timeout_ms) || 15000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout) => {
          if (!err) return stdout && stdout.trim() ? resolve({ text: stdout }) : resolve({ fail: "empty summary" });
          if (err.killed) return resolve({ fail: "build timed out" });
          if (err.code === 3) return resolve({ fail: "notes missing or older than the last rollover or request (a chat: or too thin, or subagent reports that arrived after them do not fit)" });
          if (err.code === 4) return resolve({ fail: "the task could not be read from the database", noTask: true });
          if (err.code === 5) return resolve({ fail: "the database or the user's messages could not be read (a one-off: the session is tried again at its next compaction)" });
          if (err.code === 2 || typeof err.code === "string") return resolve({ fail: "build could not start (exit " + err.code + ")", broken: true });
          resolve({ fail: "build failed, exit " + err.code });
        });
      } catch (e) { resolve({ fail: "build did not start: " + shortError(e), broken: true }); }
    });

    // ---- failures of a compaction: wait (5, 10, 20 ... steps), and after 3 in a row stop until one ends well ----
    const noteFailure = (s, why) => {
      s.failures += 1;
      s.waitSteps = WAIT_STEPS * 2 ** (s.failures - 1);
      log(s, "compaction_failed", { reason: why, failures: s.failures, wait_steps: s.waitSteps });
      if (s.failures >= GIVE_UP_AFTER && !s.givenUp) { s.givenUp = true; log(s, "gave_up", { reason: `${s.failures} failed compactions in a row; left alone until a compaction ends well` }); }
      saveState(s);
    };

    // a compaction requested (by this or another process sharing the state folder) that has not ended and is within its patience: no second request
    const rollingFresh = (s) => s.rollingAt > 0 && Date.now() - s.rollingAt <= num(settings().compaction_patience_ms);
    const requestCompaction = (s, reason, marker = null) => {
      if (disposed) return;
      const now = Date.now();
      s.rolling = { at: now, reason, ctx: s.lastCtx, hookUsed: false, marker };
      s.rollingAt = now; saveState(s);     // written before the request, so another process sees it is pending
      let p;
      try { p = ctx.session.compact({ sessionID: s.sid }); } catch (e) { p = Promise.reject(e); }
      // `compact` returns when the compaction is queued, not when it ends (a probe measured 2 ms); never hold the session's queue on it
      Promise.resolve(p).then(() => log(s, "roll_requested", { reason }), (e) => { s.rolling = null; s.rollingAt = 0; noteFailure(s, "compact: " + shortError(e)); });
    };

    // Whether the notes are fresh enough for a compaction the plugin did not request (OpenCode's own automatic one): null when they are,
    // else the reason they are not. OpenCode's compaction can fire before the plugin has seen the end of the step that wrote the notes
    // (a measured race), so the file is read here, not taken from the state of the last step end.
    const ownStale = (s, lim) => {
      if (buildBroken) return "the summary builder is unavailable in this process";
      if (s.noTask) return "the task could not be read from the database (this session is left alone in this process)";
      if (!s.lastEnd || !s.steps) return "no step seen by the plugin yet";
      const m = readNotes(s);
      if (!m) return "no notes file";
      if (m <= s.lastRollover) return "notes older than the last rollover";
      if (s.asked && m <= s.asked.at) return "notes older than the last ask";
      if (s.lastStart > s.lastEnd && m < s.lastStart) return "notes written before the step that is running began (its growth is not covered)";
      if (m > s.lastEnd) return null;                  // written after the last step end the plugin saw: in the step that is ending now
      if (s.notesMtime === m && s.notesCtx != null) {
        const behind = s.lastCtx - s.notesCtx;
        return behind <= num(lim.notes_gap) ? null : `notes are ${behind} tokens behind the context (limit ${lim.notes_gap})`;
      }
      return "notes written before the last step ended and not counted as covering it";
    };

    // the last supplied summary can be given again to a compaction that arrives before any step has ended since the rollover, shortly after
    // it (the queued second request) and only while the notes file is the one it was built from
    const reusable = (s) => !!s.lastSummary && s.steps > 0 && s.lastCtx === 0 && Date.now() - s.lastRollover <= num(settings().compaction_patience_ms) && readNotes(s) === s.notesMtime;

    // ---- the compaction hook: our summary for a compaction we requested, and for one OpenCode starts when the same freshness rule holds ----
    await ctx.session.hook("compaction", async (event) => {
      let s;
      try {
        if (!active() || !isObj(event) || !validId(event.sessionID)) return;
        s = sessions.get(event.sessionID);
        if (!s || !s.scoped || !scopeOk(s)) return;   // scope is checked again: a settings edit may have moved the session out of it
        if (process.env.AGENTGRAPH_ROLLOVER_DEBUG) log(s, "hook_seen", { keys: Object.keys(event).join(","), rolling: !!s.rolling });
        syncState(s);                                     // another process may have rolled this session over since
        let roll = s.rolling;                           // held here: the 180 s limit or an event can clear s.rolling while the build runs
        if (roll) roll.seen = true;                     // this compaction is the one the request was made for (see `queued` in onCompactionEnded)
        const queued = s.queued; s.queued = null;       // good for the first compaction after the one it was queued behind, and no other
        const lim = limits(s);
        let own = false;
        const unseen = unseenStep(s, roll ? roll.at : 0);   // before the roll record of an own compaction is made
        if (!roll && reusable(s)) {
          // a second compaction before any step has ended since the last rollover (e.g. the plugin's request queued behind OpenCode's own): the
          // same summary again, with no build. The model summary of [summary + a few messages] would only paraphrase it.
          roll = s.rolling = { at: Date.now(), reason: "opencode compaction, summary again", ctx: 0, hookUsed: true, own: true };
          event.result = { summary: s.lastSummary.text }; s.supplied = roll;
          log(s, "own_compaction", { reason: "own-compaction: supplied, the last summary again (no step has ended since the last rollover)", chars: s.lastSummary.text.length });
          return;
        }
        if (!roll && queued && queued.notes && readNotes(s) === queued.notes && s.steps - queued.step + (unseen ? 1 : 0) <= 1 && queued.out <= num(lim.hook_growth)
            && Date.now() - queued.at <= num(settings().compaction_patience_ms) && !buildBroken && !s.noTask) {
          // the plugin's request, which was queued behind a compaction the hook was never asked about (seen live: OpenCode applied a summary
          // it had prepared earlier). The notes the request was made for cover what is being replaced now: that summary, the tail they were
          // written in and at most one step (ended or still running, and when ended one that wrote no more than `hook_growth` tokens).
          // They are older than the rollover just recorded, so the build is given the old cycle's time.
          own = true;
          roll = s.rolling = { at: Date.now(), reason: "the request queued behind opencode's compaction", ctx: s.lastCtx, hookUsed: false, own: true, newer: queued.newer };
        } else if (!roll) {
          // not ours: OpenCode's own automatic compaction (or a manual one). Supplied only when the notes are fresh; else its normal model summary
          const why = ownStale(s, lim);
          if (why) { log(s, "own_compaction", { reason: "own-compaction: left, " + why + "; a normal model summary is made" }); return; }
          own = true;
          // held as the pending request, so that the step end that follows does not request a second compaction (a second, small model summary)
          roll = s.rolling = { at: Date.now(), reason: "opencode compaction", ctx: s.lastCtx, hookUsed: false, own: true };
        } else {
          // the request was covered; check again, allowing the context one step of growth since (the compaction runs at a step boundary)
          const grew = s.lastCtx - roll.ctx;
          if (s.notesCtx == null || s.notesMtime <= s.lastRollover) { log(s, "fell_back", { reason: "no notes written since the last rollover; a normal model summary is made" }); return; }
          if (grew > num(lim.hook_growth)) { log(s, "fell_back", { reason: `the context grew ${grew} tokens since the request (limit ${lim.hook_growth}); a normal model summary is made` }); return; }
        }
        const got = await build(s, roll.newer);
        if (disposed) return;     // stopped (or replaced by a newer instance) while the build ran: this instance answers nothing
        if (got.text) {
          event.result = { summary: got.text }; roll.hookUsed = true; s.supplied = roll;
          s.lastSummary = { text: got.text, at: Date.now() };
          // the step end that arrives late (after this compaction) belongs to the replaced context, whoever asked for the compaction; the queued
          // request with its one step already seen has no late step end to wait for
          s.ownRoll = roll.newer != null && !unseen ? null : { ctx: s.lastCtx };
          if (own) { log(s, "own_compaction", { reason: "own-compaction: supplied" + (roll.newer != null ? ", the request queued behind a compaction the hook was not asked about" : ""), chars: got.text.length, unseen_step: unseen }); }
          else log(s, "summary_supplied", { chars: got.text.length, reason: roll.reason, unseen_step: unseen });
        } else {
          if (own) { if (s.rolling === roll) s.rolling = null; s.ownRoll = { ctx: s.lastCtx }; log(s, "own_compaction", { reason: "own-compaction: left, " + got.fail + "; a normal model summary is made" }); }
          else log(s, "fell_back", { reason: got.fail });
          if (got.noTask && !s.noTask) { s.noTask = true; log(s, "task_unreadable", { reason: "the task could not be read from the database; the plugin asks for no more notes and requests no more compactions for this session in this process" }); }
          if (got.broken && !buildBroken) { buildBroken = got.fail; log(s, "build_unavailable", { reason: got.fail + "; the plugin asks for no more notes in this process (is python3 older than 3.11, or the path wrong?)" }); }
        }
      } catch (e) { try { if (s && s.scoped) log(s, "error", { reason: "hook: " + shortError(e) }); } catch { /* nothing more to do */ } }
    });

    // ---- events, one session at a time ----
    const onStepStarted = (s, d) => {
      s.lastStart = Date.now();
      if (typeof d.agent === "string" && d.agent) s.agent = d.agent;
      if (isObj(d.model) && d.model.id) { s.model = d.model.id; s.family = family(d.model.id); }
    };

    const maybeAsk = async (s, lim, turnContinues) => {
      if (disposed) return;
      const ctxNow = s.lastCtx;
      const thin = thinNotes(s);          // a chat whose notes are under the floor is asked again at once (the ask limits below still hold)
      const due = !s.asked || thin || (s.steps - s.asked.step >= num(lim.reask_steps) && ctxNow - s.asked.ctx >= num(lim.reask_growth));
      if (!due) return;
      if (s.askCount >= num(lim.max_asks)) { skipOnce(s, `asked ${s.askCount} times since the last rollover; not asking again`); return; }
      if (!turnContinues) { skipOnce(s, "turn ended; will ask on a later step"); return; }
      s.askCount += 1;
      s.asked = { at: Date.now(), ctx: ctxNow, step: s.steps };
      if (!s.firstAskAt) s.firstAskAt = s.asked.at;
      saveState(s);     // written before the ask is sent, so another process that handles this step meanwhile does not ask again
      try {
        ensureFolder(s);
        await ctx.session.synthetic({ sessionID: s.sid, text: isChat(s) ? chatAskText(notesFile(s), thin) : askText(notesFile(s)), description: "rollover: write handoff notes", metadata: { source: SOURCE }, delivery: "steer" });
        log(s, "asked", { notes: path.basename(notesFile(s)), reason: notWhy(s, lim), count: s.askCount });
      } catch (e) { log(s, "error", { reason: "ask: " + shortError(e) }); }
    };
    // the task-close asks have a budget of their own (never askCount, asked or firstAskAt, so the cycle at ask_at runs as for a chat never asked):
    // one ask with the task-close lead, then one more only when the notes written since come back thin. The last one starts the window.
    const taskCloseAsk = async (s, lim) => {
      if (disposed) return;
      const n = s.taskAsk ? s.taskAsk.n : 0;
      const thin = n === 1 && thinSince(s, s.taskAsk.at);
      if (n !== 0 && !thin) return;
      s.taskAsk = { at: Date.now(), step: s.steps, n: n + 1 };
      saveState(s);     // written before the ask is sent, so another process that handles this step meanwhile does not ask again
      try {
        ensureFolder(s);
        await ctx.session.synthetic({ sessionID: s.sid, text: chatAskText(notesFile(s), thin, !thin), description: "rollover: write handoff notes", metadata: { source: SOURCE }, delivery: "steer" });
        log(s, "asked", { notes: path.basename(notesFile(s)), reason: (thin ? "task closed, notes too thin; " : "task closed; ") + notWhy(s, lim), task_asks: n + 1 });
      } catch (e) { log(s, "error", { reason: "ask: " + shortError(e) }); }
    };

    // ---- a task closed: in a listed chat's shell `agentgraph record` stored a passed run and wrote <rule home>/closed/<session>.json = {"t": ms} ----
    // Read at the chat's step ends only (one open, nothing more when there is no file), and only by the instance that owns the session; a lane, an
    // unlisted chat or chat_task_min 0 never looks. Everything is decided on the one handle (no path is checked first) and only the time is used.
    // A fresh marker arms the close (saved before the file is removed). Content that is not a marker (not a plain file, over 4 KB, no usable time;
    // on POSIX a link, which the open refuses), a stale time or one from before the last rollover: removed, and one task_close_dropped row once it is
    // gone. An I/O error leaves the file for the next step end (markerIoError). A marker that cannot be removed writes no row and is not acted on
    // twice: markerSeen in this instance, and markerTaken (saved; no drop, rollover or resetCycle clears it) everywhere: only a marker time later
    // than the last one that armed a close arms one (any other: marker_not_later).
    const markerFile = (sid) => path.join(ruleHome(), "closed", `${sid}.json`);
    // a pipe does not block the open, a link is refused (ELOOP); Windows has neither flag, and a link is followed there: only a time is taken from it
    const MARKER_OPEN = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
    const staleTime = (t) => Math.abs(Date.now() - t) > TASK_CLOSE_FRESH_MS;
    const markerTime = (text) => { try { const t = JSON.parse(text).t; return isNum(t) && t > 0 ? t : 0; } catch { return 0; } };   // null: a throw, 0
    const removeMarker = (file, dir) => { try { if (dir) fs.rmdirSync(file); else fs.rmSync(file); return true; } catch (e) { return e.code === "ENOENT"; } };   // gone already counts as removed; false: left
    // an I/O error (EMFILE, EIO, EACCES, ...: not about the content; every throw that reaches here is from fs and has a code) arms nothing, writes no marker row and leaves the file to be tried again at the
    // next step end; one error row per plugin instance. A marker whose modification time is past the freshness bound is removed as stale then, so
    // one that can never be read does not stay.
    let markerIoLogged = false;
    const markerIoError = (s, file, e) => {
      if (!markerIoLogged) { markerIoLogged = true; log(s, "error", { reason: `task close: marker not read (${e.code}), kept for the next step end` }); }
      let st;
      try { st = fs.lstatSync(file); } catch { return; }
      if (staleTime(st.mtimeMs) && removeMarker(file, st.isDirectory())) log(s, "task_close_dropped", { reason: "marker_stale" });   // no stamp here: a row only once it is gone
    };
    const takeMarker = (s) => {
      if (!isChat(s) || !(num(limits(s).chat_task_min) > 0) || !s.sid.startsWith("ses_") || s.sid.length <= 4) return;
      const file = markerFile(s.sid);
      let fd = null, seen = "link", dir = false, t = 0;       // seen stays "link" only when the open refuses a link (ELOOP)
      try {
        fd = fs.openSync(file, MARKER_OPEN);
        const ft = fs.fstatSync(fd);
        seen = `${ft.ino}:${ft.size}:${ft.mtimeMs}`; dir = ft.isDirectory();
        if (ft.isFile() && ft.size <= MARKER_MAX) {
          const buf = Buffer.alloc(MARKER_MAX + 1); let n = 0, r;
          while ((r = fs.readSync(fd, buf, n, buf.length - n, null)) > 0) n += r;   // a full buffer asks for 0 bytes and gets 0
          if (n <= MARKER_MAX) t = markerTime(buf.toString("utf8", 0, n));
        }
      } catch (e) {
        if (e.code === "ENOENT") return;                       // no marker: the common case
        if (e.code !== "ELOOP") { markerIoError(s, file, e); return; }
      } finally { try { fs.closeSync(fd); } catch { /* no handle, or closed */ } }
      if (seen === s.markerSeen) return;
      s.markerSeen = seen;
      const why = !t ? "marker_unreadable" : staleTime(t) ? "marker_stale" : t <= s.lastRollover ? "marker_before_rollover" : null;
      if (why) { if (removeMarker(file, dir)) log(s, "task_close_dropped", { reason: why }); return; }
      // not later than the last marker that armed a close: the same marker (here or in another instance), or a clock stepped back. One row once it is gone
      if (t <= s.markerTaken) { if (removeMarker(file, dir)) log(s, "task_close_dropped", { reason: "marker_not_later", marker: t, armed: s.markerTaken }); return; }
      const pending = s.taskClosedAt > 0;     // a second close while one is pending only moves its time: no new ask budget, the window stays
      s.taskClosedAt = Date.now(); s.markerTaken = t; if (!pending) s.taskAsk = null;
      saveState(s);                           // before the marker goes, so a crash in between loses nothing
      removeMarker(file, false);
      log(s, pending ? "task_close_renewed" : "task_closed");
    };

    const onStepEnded = async (s, d) => {
      if (!(await inScope(s))) return;                       // loads the saved state the first time
      try { takeMarker(s); }                                 // before every early return: a close during a compaction is cleared by its rollover
      catch (e) { log(s, "error", { reason: "task close: " + shortError(e) }); }   // an unexpected throw: one error row, and the step end goes on as if there were no marker
      if (s.ownRoll) {
        // OpenCode's compaction was answered by the hook before this step's end reached the plugin: that step belongs to the context that was
        // replaced (its size is at least the last one seen). Counting it would ask for notes on a context that is already small.
        const r = s.ownRoll; s.ownRoll = null;
        if (contextOf(d.tokens) >= r.ctx) { log(s, "step_ignored", { reason: "the step ended after OpenCode's compaction was answered with the notes" }); return; }
      }
      const prevEnd = s.lastEnd;
      if (s.queued) s.queued.out += isObj(d.tokens) ? num(d.tokens.output) : 0;
      s.lastCtx = contextOf(d.tokens);
      s.lastEnd = Date.now();
      s.steps += 1;
      const lim = limits(s);
      // the notes cover everything up to this step only if they were written after the previous step ended (never merely because they exist)
      const m = readNotes(s);
      if (m && m !== s.notesMtime) { s.notesMtime = m; if (prevEnd > 0 && m > prevEnd) s.notesCtx = s.lastCtx; }
      if (s.rolling && Date.now() - s.rolling.at > num(settings().compaction_patience_ms)) { s.rolling = null; s.rollingAt = 0; noteFailure(s, "the requested compaction did not end in time"); }
      else if (!s.rolling && s.rollingAt && !rollingFresh(s)) s.rollingAt = 0;   // another process's request that has run out of patience
      saveState(s);
      if (s.rolling || rollingFresh(s) || s.givenUp || buildBroken || s.noTask) return;
      if (s.waitSteps > 0) { s.waitSteps -= 1; return; }
      const ctxNow = s.lastCtx, isCovered = covered(s, lim);
      if (isCovered && ctxNow >= num(lim.ask_at)) { requestCompaction(s, "context " + ctxNow); return; }
      // a subtask boundary: fresh notes that cover the context and say the lane has just finished a subtask roll it over now, below ask_at, once the context is
      // worth replacing (boundary_min); the lane's own notes are the summary, built by `handoff build` as for any other roll. Lanes only: a chat's notes are not marked this way.
      if (isCovered && !isChat(s) && num(lim.boundary_min) > 0 && ctxNow >= num(lim.boundary_min) && ctxNow < num(lim.ask_at) && boundaryReady(s)) { requestCompaction(s, "boundary " + ctxNow, s.boundary.mark); return; }
      // a task closed in a listed chat (its `agentgraph record` stored a passed run, see takeMarker): below ask_at, from chat_task_min on, the chat gets the task-close
      // asks (taskCloseAsk, a budget of their own) and is rolled over once its notes cover the context. The close is dropped under chat_task_min (or when
      // the feature is off for this session), so a small chat is never asked for it, and when TASK_CLOSE_WINDOW step ends pass after the last task-close
      // ask with no notes that cover the context. A dropped close leaves no trace in the normal cycle. At or above ask_at: as before (the close is ignored).
      if (s.taskClosedAt && ctxNow < num(lim.ask_at)) {
        const min = isChat(s) ? num(lim.chat_task_min) : 0;
        const drop = (reason) => { s.taskClosedAt = 0; s.taskAsk = null; saveState(s); log(s, "task_close_dropped", { reason }); };
        if (!min || ctxNow < min) { drop(min ? `the context is under chat_task_min (${min})` : "the task-close rollover is off for this session"); return; }
        if (isCovered) { requestCompaction(s, "task closed " + ctxNow); return; }
        if (s.taskAsk && s.steps - s.taskAsk.step >= TASK_CLOSE_WINDOW) { drop("window_passed"); return; }
        await taskCloseAsk(s, lim);
        return;
      }
      if (ctxNow >= num(lim.hard_at) && !isCovered && !s.fellBack) { s.fellBack = true; log(s, "fell_back", { reason: notWhy(s, lim) + " at hard_at; OpenCode's own compaction will run, with a model summary" }); }
      // a chat is asked at the end of its answer too: the ask is delivered to the running turn or waits for the next one, and says what to do in both cases
      if (ctxNow >= num(lim.ask_at) && !isCovered) await maybeAsk(s, lim, d.finish === "tool-calls" || isChat(s));
    };

    // The pause trigger: a new turn that starts after the prompt cache has gone cold (`cache_seconds` since the last step) on a big
    // context whose notes cover it is rolled over before its first model step. `session.execution.started` fires before the step.
    const onTurnStarted = async (s) => {
      if (!(await inScope(s))) return;
      if (!s.lastEnd || s.rolling || rollingFresh(s) || s.givenUp || buildBroken || s.noTask || s.waitSteps > 0) return;
      const lim = limits(s);
      if (!num(lim.cache_seconds) || Date.now() - s.lastEnd <= num(lim.cache_seconds) * 1000 || s.lastCtx < num(lim.pause_min)) return;
      if (!covered(s, lim)) { skipOnce(s, "pause: " + notWhy(s, lim)); return; }
      requestCompaction(s, "pause");
    };

    const resetCycle = (s) => {
      s.rolling = null; s.rollingAt = 0; s.supplied = null; s.asked = null; s.firstAskAt = 0; s.askCount = 0; s.fellBack = false; s.skipped.clear(); s.taskClosedAt = 0; s.taskAsk = null;
      s.failures = 0; s.waitSteps = 0; s.givenUp = false;
      s.lastRollover = Date.now(); s.lastEnd = s.lastRollover; s.lastCtx = 0; s.notesCtx = null; s.notesMtime = readNotes(s);
    };
    const onCompactionEnded = async (s, d) => {
      if (!(await inScope(s))) return;
      const roll = s.rolling || s.supplied, ours = !!(roll && roll.hookUsed);
      if (!ours) s.lastSummary = null;
      // a request of the plugin's that the hook has not been asked about is still queued behind the compaction that ended: the next hook call is its
      // (only behind an automatic one: a manual compaction that ends with no hook call may be that request itself)
      const queued = roll && roll === s.rolling && !roll.own && !roll.seen && s.notesMtime && d.reason === "auto" ? { at: Date.now(), newer: newerThan(s), notes: s.notesMtime, step: s.steps, out: 0 } : null;
      log(s, ours ? "rolled" : "compacted", { cost: num(d.cost), tokens: isObj(d.tokens) ? contextOf(d.tokens) : 0, reason: roll ? roll.reason : (d.reason || "opencode") });
      resetCycle(s);
      if (roll && roll.marker) s.rolledMark = roll.marker;   // this marker has done its job: appended notes below it never roll the lane again
      s.queued = queued;
      saveState(s);
    };
    const onCompactionFailed = async (s, d) => {
      if (!(await inScope(s))) return;
      const kind = isObj(d.error) && typeof d.error.type === "string" ? d.error.type.slice(0, 60) : "unknown";   // never the message: it can carry prompt text
      if (kind === "compaction.unavailable" && s.lastCtx === 0 && s.lastRollover > 0 && Date.now() - s.lastRollover <= num(settings().compaction_patience_ms)) {
        // a second compaction (e.g. one queued behind the rollover) found nothing to compact yet: not a failure, so no waiting and no giving up
        s.rolling = null; s.rollingAt = 0; s.queued = null; saveState(s);
        log(s, "compaction_skipped", { reason: "compaction.unavailable right after rollover (nothing to compact yet)" });
        return;
      }
      s.rolling = null; s.rollingAt = 0; s.supplied = null; s.ownRoll = null; s.lastSummary = null; s.queued = null;   // nothing was replaced: the next compaction is a new one
      noteFailure(s, "compaction ended in failure (" + kind + ")");
    };

    const handle = async (ev) => {
      if (disposed) return;     // queued before dispose, reached after it
      const s = state(ev.data.sessionID);
      switch (ev.type) {
        case "session.step.started": return onStepStarted(s, ev.data);
        case "session.step.ended": return onStepEnded(s, ev.data);
        case "session.execution.started": return onTurnStarted(s);
        case "session.compaction.ended": return onCompactionEnded(s, ev.data);
        case "session.compaction.failed": return onCompactionFailed(s, ev.data);
        case "session.compaction.started": if (s.scoped && !s.rolling) log(s, "compaction_started", { reason: ev.data.reason || "opencode" }); return;
        case "session.deleted":
          // only the session's own location removes its state file (with no location given: every instance, as before)
          if (!ctxDir || (s.scoped && locationOk(s))) { try { fs.rmSync(stateFile(s.sid), { force: true }); } catch { /* best effort */ } }
          sessions.delete(s.sid); return;
        default:
      }
    };
    const chains = new Map();   // one queue per session: a slow lookup, ask or build of one session never holds up another
    const enqueue = (sid, what, run) => {
      const next = (chains.get(sid) || Promise.resolve()).then(run).catch((e) => {
        try { const s = sessions.get(sid); if (s && s.scoped) log(s, "error", { reason: what + ": " + shortError(e) }); } catch { /* ignore */ }
      });
      chains.set(sid, next);
      next.then(() => { if (chains.get(sid) === next) chains.delete(sid); });
    };
    const dispatch = (ev) => {
      if (!isObj(ev) || !WATCHED.has(ev.type) || !isObj(ev.data) || !validId(ev.data.sessionID) || !active()) return;
      enqueue(ev.data.sessionID, "event " + ev.type, () => handle(ev));
    };

    // ---- housekeeping: sessions idle for a day leave memory; state files older than 30 days are deleted at start ----
    const sweep = () => { const cutoff = Date.now() - DAY; for (const [sid, s] of sessions) if (s.touched < cutoff && !chains.has(sid)) sessions.delete(sid); };
    try {
      const folder = path.join(homeDir(), "state");
      for (const name of fs.readdirSync(folder)) {
        if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
        try { const f = path.join(folder, name); if (Date.now() - fs.statSync(f).mtimeMs > 30 * DAY) fs.rmSync(f, { force: true }); } catch { /* skip it */ }
      }
    } catch { /* no state folder yet */ }
    try {      // a decision log over 5 MB is cut to its last 1 MB (from a whole line) at start
      const file = path.join(homeDir(), "rollover.log");
      const size = fs.statSync(file).size;
      if (size > LOG_MAX) {
        const fd = fs.openSync(file, "r"), buf = Buffer.alloc(LOG_KEEP);
        try { fs.readSync(fd, buf, 0, LOG_KEEP, size - LOG_KEEP); } finally { fs.closeSync(fd); }
        const nl = buf.indexOf(10), kept = nl < 0 ? Buffer.alloc(0) : buf.subarray(nl + 1);
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, kept); fs.renameSync(tmp, file);
        log(null, "log_cut", { reason: `rollover.log was ${size} bytes; the last ${kept.length} bytes were kept` });
      }
    } catch { /* no log yet, or it cannot be cut */ }
    const timer = setInterval(sweep, 3600000);
    if (timer.unref) timer.unref();

    const stop = new AbortController();
    const registry = globalThis[ACTIVE] instanceof Map ? globalThis[ACTIVE] : (globalThis[ACTIVE] = new Map());
    const key = ctxDir ? `${homeDir()}\0${ctxDir}\0${ctxWorkspace}` : null;   // no location given: no instance is replaced (e.g. two processes in one test)
    const dispose = () => {
      disposed = true; stop.abort(); clearInterval(timer);
      if (key && registry.get(key) === dispose) registry.delete(key);
    };
    if (key) {
      const prior = registry.get(key);
      if (typeof prior === "function" && prior !== dispose) { prior(); log(null, "instance_replaced", { reason: "the plugin was set up again for the same location in this process; the earlier instance stops" }); }
      registry.set(key, dispose);
    }
    void (async () => {
      try { for await (const ev of ctx.event.subscribe({ signal: stop.signal })) { if (disposed) break; dispatch(ev); } } catch { /* the subscription ended */ }
    })();
    dispose.sweep = sweep;     // the hourly memory sweep, so a test can run it
    // resolves when the leads are read and every queued event has been handled (a test waits for this instead of a fixed time)
    dispose.idle = async () => { await leadsRead; while (chains.size) await Promise.all([...chains.values()]); await new Promise((r) => setImmediate(r)); };
    return dispose;
  },
};
