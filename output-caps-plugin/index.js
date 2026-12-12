// Output caps plugin (OpenCode 2.3.x server plugin, V2 API: module.exports = {id, setup(ctx)}).
// A tool result with more text than the cap (read: 40,000 characters, every other tool: 20,000) is cut before it enters the chat: the head
// and the tail are kept (about 70% / 30%), the cut falls on line boundaries (or on characters when a line is longer than the budget), and ONE plain line in the gap says how much was left out and
// how to get it. File parts (images, PDFs), errors, results under the cap and the exempt tools (edit, write, question, ...) are never touched.
// Nothing here throws into OpenCode: on any surprise the result is left as it was and an `error` line (no text) goes to the log.
// The log (JSON lines: time, session, tool, original size, kept size, event) holds no text. Settings: output-caps.json beside this file; a key it does not give comes from the "output_caps" section of agentgraph-plugins.json in OpenCode's config folder.
// A second rule, `return_chars` (default 6000; 0 = off): the result text of the subagent tools (subagent, task_status, task_reply) that a ROOT session (no parent) receives is kept
// to its head when longer: the full text goes to <session folder>/.opencode/returns/<session>-<n>.md (with a .gitignore of `*`) and the result ends with one line naming that file.
// The <summary> and <loop> blocks are kept whole. Child sessions are never cut by it; a failed lookup or write leaves the result as it was.
// Off switch: AGENTGRAPH_OUTPUT_CAPS=off. See README.md.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULTS = {
  enabled: true,
  read_chars: 40000,     // most characters of text one `read` result may keep
  other_chars: 20000,    // the same for every other tool
  head_share: 0.7,       // share of the kept characters taken from the start (the rest from the end)
  exempt_tools: ["edit", "write", "question", "skill", "subagent", "task_status", "task_message", "task_reply", "task_cancel", "interview_submit_state"],
  return_chars: 6000,    // most characters of a subagent report a root session keeps in the chat (0 = off); the rest is on disk
  log_dir: null,         // absolute folder for the log; default <data home>/agentgraph/output-caps (env AGENTGRAPH_OUTPUT_CAPS_HOME wins)
};
const RANGES = { read_chars: [1000, 5e6], other_chars: [1000, 5e6], head_share: [0.1, 0.9] };
const RETURN_RANGE = [1000, 200000];   // return_chars: 0 or a number in this range
const RETURN_TOOLS = ["subagent", "task_status", "task_reply"];   // the tools whose result is a subagent's report
const LOOKUP_TIMEOUT_MS = 2000;   // a session lookup that takes longer leaves the report whole (a hung lookup must not hold the tool result)
class RefusedLink extends Error {}   // the returns folder (or its parent) is a link: nothing is written through it
const LOG_MAX = 5 * 1024 * 1024, LOG_KEEP = 1024 * 1024;   // a log over 5 MB is cut to its last 1 MB at start
const SESSION_ID = /^[A-Za-z0-9_-]{1,100}$/;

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
// what the log may say about a thrown error: the error's class name (a short identifier) or a fixed code, never any part of its message
const errorCode = (e) => { try { const n = e && e.constructor && e.constructor.name; return typeof n === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(n) ? n : "error"; } catch { return "error"; } };
const MIN_SHARE = 500;   // a text part is never given less than this many characters of the budget (a small part beside a big one is not cut to nothing)
const isHigh = (c) => c >= 0xD800 && c <= 0xDBFF, isLow = (c) => c >= 0xDC00 && c <= 0xDFFF;   // the two halves of a UTF-16 surrogate pair

// the valid keys of one settings object are put into `cfg`; every rejected key adds a line to `problems`, each starting with `prefix`;
// with `strict` a key that is not a setting is reported too (only the shared file does: the plugin's own file has never done so)
function applyKeys(cfg, raw, prefix, problems, strict) {
  for (const [k, v] of Object.entries(raw)) {
    if (Object.prototype.hasOwnProperty.call(RANGES, k)) {   // an own name only: `constructor` and `toString` are not settings
      const [lo, hi] = RANGES[k];
      if (isNum(v) && v >= lo && v <= hi) cfg[k] = v; else problems.push(`${prefix}${k}: must be a number from ${lo} to ${hi}`);
    } else if (k === "return_chars") {
      if (isNum(v) && (v === 0 || (v >= RETURN_RANGE[0] && v <= RETURN_RANGE[1]))) cfg[k] = v; else problems.push(`${prefix}return_chars: must be 0 or a number from ${RETURN_RANGE[0]} to ${RETURN_RANGE[1]}`);
    } else if (k === "enabled") {
      if (typeof v === "boolean") cfg[k] = v; else problems.push(`${prefix}enabled: must be true or false`);
    } else if (k === "exempt_tools") {
      if (Array.isArray(v) && v.every((x) => typeof x === "string")) cfg[k] = v; else problems.push(`${prefix}exempt_tools: must be a list of names`);
    } else if (k === "log_dir") {
      if (v === null || (typeof v === "string" && path.isAbsolute(v))) cfg[k] = v; else problems.push(`${prefix}log_dir: must be an absolute path`);
    } else if (strict) problems.push(`${prefix}${sharedKey(k)}: unknown setting; ignored`);
  }
}

// the settings in force: defaults, then the valid keys of the shared settings file's section, then the valid keys of the plugin's own file
// (so the own file wins per key); {cfg, problems}. `shared` is the output_caps section as written, or undefined
function resolveSettings(raw, shared) {
  const problems = [];
  const cfg = { ...DEFAULTS, exempt_tools: [...DEFAULTS.exempt_tools] };
  if (isObj(shared)) applyKeys(cfg, shared, "", [], false);   // its problems are reported once, at setup
  if (!isObj(raw)) { problems.push("output-caps.json: not an object"); return { cfg, problems }; }
  applyKeys(cfg, raw, "", problems, false);
  return { cfg, problems };
}

// the text parts of a result's content: a string is one part; a list holds parts, of which only {type:"text", text:<string>} count
function textOf(content) {
  if (typeof content === "string") return { kind: "string", idx: [0], texts: [content], total: content.length };
  if (!Array.isArray(content)) return null;
  const idx = [], texts = [];
  content.forEach((p, i) => { if (isObj(p) && p.type === "text" && typeof p.text === "string") { idx.push(i); texts.push(p.text); } });
  return idx.length ? { kind: "list", idx, texts, total: texts.reduce((n, t) => n + t.length, 0) } : null;
}

const countLines = (s) => (s ? (s.match(/\n/g) || []).length + (s.endsWith("\n") ? 0 : 1) : 0);

// cut `text` to about `cap` characters: head and tail on line boundaries and one line in the gap; null when the cut would not make it shorter.
// A line boundary is used only when it keeps at least half of that side's budget; otherwise (one long line, or a short line then a very long one)
// the cut is by characters, and never between the two halves of a surrogate pair.
function cut(text, cap, headShare, isRead) {
  const headBudget = Math.floor(cap * headShare), tailBudget = cap - headBudget;
  let head;
  if (text[headBudget] === "\n") head = text.slice(0, headBudget + 1);
  else {
    const nl = headBudget > 0 ? text.lastIndexOf("\n", headBudget - 1) : -1;
    if (nl >= 0 && nl + 1 >= headBudget / 2) head = text.slice(0, nl + 1);
    else { let end = Math.min(headBudget, text.length); if (end > 0 && isHigh(text.charCodeAt(end - 1))) end -= 1; head = text.slice(0, end); }
  }
  let tailStart = Math.max(text.length - tailBudget, head.length);
  if (tailStart > 0 && text[tailStart - 1] !== "\n") {
    const nl = text.indexOf("\n", tailStart);
    if (nl >= 0 && nl + 1 < text.length && text.length - (nl + 1) >= tailBudget / 2) tailStart = nl + 1;
    else if (tailStart < text.length && isLow(text.charCodeAt(tailStart))) tailStart += 1;
  }
  const middle = text.slice(head.length, tailStart);
  if (!middle) return null;
  const how = isRead ? "Read the file again with offset and limit to get them." : "Run the command again with a narrower command or filter the output to get them.";
  const line = `[${middle.length} characters (${countLines(middle)} lines) were left out here to keep the chat short. ${how}]`;
  const out = head + (head.endsWith("\n") || !head ? "" : "\n") + line + "\n" + text.slice(tailStart);
  return out.length < text.length ? out : null;
}

// Hundreds of small parts must not multiply the minimum share (or the gap messages).
// Keep a single middle gap across the sequence without moving text between parts.
function cutSequence(found, cap, share, isRead) {
  const head = Math.floor(cap * share), tail = found.total - (cap - head);
  let offset = 0, marked = false;
  return found.texts.map(text => {
    const start = offset;
    offset += text.length;
    if (offset <= head || start >= tail) return text;
    let left = Math.max(0, head - start), right = Math.min(text.length, tail - start);
    if (left && isHigh(text.charCodeAt(left - 1))) left--;
    if (isLow(text.charCodeAt(right))) right++;
    const gap = marked ? "" : `\n[Middle text left out. ${isRead ? "Read with offset and limit" : "Filter the output"} for details.]\n`;
    marked = true;
    return text.slice(0, left) + gap + text.slice(right);
  });
}

// the head of a subagent report for the chat: the <summary> and <loop> blocks whole when the text has them (in their order), else its first `limit` characters; then the pointer line
function returnHead(text, limit) {
  const blocks = [];
  for (const re of [/<summary>[\s\S]*?<\/summary>/, /<loop>[\s\S]*?<\/loop>/]) { const m = re.exec(text); if (m) blocks.push({ at: m.index, text: m[0] }); }
  if (blocks.length) return blocks.sort((a, b) => a.at - b.at).map((b) => b.text).join("\n\n");
  let end = Math.min(limit, text.length);
  if (end > 0 && isHigh(text.charCodeAt(end - 1))) end -= 1;
  const nl = text.lastIndexOf("\n", end - 1);
  if (nl >= end / 2) end = nl;
  if (end > 0 && text.charCodeAt(end - 1) === 13) end -= 1;   // a CRLF line ends without its carriage return
  return text.slice(0, end);
}

module.exports = {
  id: "agentgraph-output-caps",
  sharedFilePath,
  readSharedSettings,
  async setup(ctx) {
    const settingsFile = path.join(__dirname, "output-caps.json");
    // the shared settings file (agentgraph-plugins.json, section "output_caps"), read once; its problems are logged once below
    const shared = readSharedSettings("output_caps");
    const sharedProblems = shared.warnings.slice();
    // whatever the file holds, checking it never throws into setup: an unexpected error is one warning and the section is ignored
    let sharedValues = shared.values;
    try {
      if (isObj(sharedValues)) applyKeys({ ...DEFAULTS }, sharedValues, `${SHARED_FILE} output_caps.`, sharedProblems, true);
      resolveSettings({}, sharedValues);
    } catch { sharedValues = undefined; sharedProblems.push(`${SHARED_FILE} output_caps: could not be checked; ignored`); }
    let cache = { mtime: -2, cfg: resolveSettings({}, sharedValues).cfg };
    const settings = () => {
      try {
        let m = -1;
        try { m = fs.statSync(settingsFile).mtimeMs; } catch (e) { if (!e || e.code !== "ENOENT") throw e; }
        if (m !== cache.mtime) {
          if (m < 0) cache = { mtime: m, cfg: resolveSettings({}, sharedValues).cfg };
          else {
            let raw, problems = [];
            try { raw = JSON.parse(fs.readFileSync(settingsFile, "utf8")); } catch (e) { raw = {}; problems.push("output-caps.json does not parse"); }
            const r = resolveSettings(raw, sharedValues);
            cache = { mtime: m, cfg: r.cfg };
            problems = problems.concat(r.problems);
            if (problems.length) log(null, null, "settings_invalid", null, null, problems.join("; ").slice(0, 400));
          }
        }
      } catch { /* an unreadable settings file leaves the last settings in force */ }
      return cache.cfg;
    };
    const active = () => settings().enabled !== false && String(process.env.AGENTGRAPH_OUTPUT_CAPS || "").toLowerCase() !== "off";

    const homeDir = () => {
      const own = process.env.AGENTGRAPH_OUTPUT_CAPS_HOME;
      if (own && path.isAbsolute(own)) return own;
      const cfgDir = settings().log_dir;
      if (cfgDir) return cfgDir;
      const xdg = process.env.XDG_DATA_HOME;
      return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".local", "share"), "agentgraph", "output-caps");
    };
    // one JSON line: time, session, tool, original size, kept size, event (and for settings_invalid or error a short reason made of setting names or an error class name, never tool output or an error message)
    function log(session, tool, event, original, kept, reason) {
      try {
        const dir = homeDir();
        fs.mkdirSync(dir, { recursive: true });
        const row = { t: Date.now(), session: typeof session === "string" && SESSION_ID.test(session) ? session : null,
          tool: typeof tool === "string" ? tool.slice(0, 80) : null, original, kept, event };
        if (reason) row.reason = reason;
        fs.appendFileSync(path.join(dir, "output-caps.log"), JSON.stringify(row) + "\n");
      } catch { /* the log is best effort */ }
    }
    if (sharedProblems.length) log(null, null, "settings_invalid", null, null, sharedProblems.join("; ").slice(0, 400));
    try {   // a log over 5 MB is cut to its last 1 MB (from a line start)
      const file = path.join(homeDir(), "output-caps.log");
      if (fs.statSync(file).size > LOG_MAX) {
        const buf = fs.readFileSync(file).subarray(-LOG_KEEP);
        const nl = buf.indexOf(10);
        fs.writeFileSync(file, nl >= 0 ? buf.subarray(nl + 1) : buf);
      }
    } catch { /* no log yet */ }

    // the hook: replaces event.result only when a completed, non-exempt result has more text than its cap
    const capResult = (event) => {
      if (!isObj(event) || event.status !== "completed" || !active()) return;
      const cfg = settings();
      const tool = typeof event.tool === "string" ? event.tool : "";
      if (!tool || cfg.exempt_tools.some((x) => x.toLowerCase() === tool.toLowerCase())) return;
      const result = event.result;
      if (!isObj(result)) return;
      const isRead = tool.toLowerCase() === "read";
      const cap = isRead ? cfg.read_chars : cfg.other_chars;
      // OpenCode turns an empty or missing content into the text of `output` (when that is a string); cap that case the same way
      const noContent = result.content === undefined || result.content === "" || (Array.isArray(result.content) && result.content.length === 0);
      const found = noContent && typeof result.output === "string" ? { kind: "output", idx: [0], texts: [result.output], total: result.output.length } : textOf(result.content);
      if (!found || found.total <= cap) return;
      // each text part gets a share of the budget in proportion to its length and is cut on its own; parts stay where they are, in order
      let texts = found.texts.map(t => cut(t, Math.max(MIN_SHARE, Math.floor(cap * t.length / found.total)), cfg.head_share, isRead) ?? t);
      let kept = texts.reduce((n, t) => n + t.length, 0);
      if (kept > cap + 600) {  // at most three normal gap lines, independent of part count
        texts = cutSequence(found, cap, cfg.head_share, isRead);
        kept = texts.reduce((n, t) => n + t.length, 0);
      }
      if (kept >= found.total) return;
      let next;
      if (found.kind === "string") next = { ...result, content: texts[0] };
      else if (found.kind === "output") next = { ...result, output: texts[0] };
      else {
        const content = result.content.slice();
        found.idx.forEach((i, k) => { if (texts[k] !== found.texts[k]) content[i] = { ...content[i], text: texts[k] }; });
        next = { ...result, content };
      }
      if (result.metadata === undefined || isObj(result.metadata)) next.metadata = { ...(result.metadata || {}), capped: { original: found.total, kept } };
      event.result = next;
      log(event.sessionID, tool, "capped", found.total, kept);
    };
    // ---- the return rule: a root session's subagent report over return_chars goes to disk, the chat keeps its head ----
    const TIMED_OUT = Symbol("timed out");
    const sessionInfo = new Map();   // session id -> {root, dir}; only successful lookups are kept
    const lookup = async (sid) => {
      if (sessionInfo.has(sid)) return sessionInfo.get(sid);
      if (!ctx || !ctx.session || typeof ctx.session.get !== "function") return null;
      let timer, info;
      try {
        info = await Promise.race([Promise.resolve(ctx.session.get({ sessionID: sid })), new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), LOOKUP_TIMEOUT_MS); })]);
      } finally { clearTimeout(timer); }
      if (info === TIMED_OUT) { log(sid, "session.get", "error", null, null, "lookup_timeout"); return null; }   // not cached: the next report asks again
      if (!isObj(info)) return null;
      const d = info.location && info.location.directory;
      const v = { root: !info.parentID, dir: typeof d === "string" && path.isAbsolute(d) ? d : null };
      if (sessionInfo.size > 500) sessionInfo.clear();
      sessionInfo.set(sid, v);
      return v;
    };
    // writes the full text to a new file (never over one) and returns its relative path, or null when it cannot; `build(rel)` gives the replacement for that name, null: not shorter
    const storeReturn = (dir, sid, full, build) => {
      const folder = path.join(dir, ".opencode", "returns");
      const refuseLinks = () => {
        for (const d of [path.join(dir, ".opencode"), folder]) {
          let st = null;
          try { st = fs.lstatSync(d); } catch (e) { if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e; }
          if (st && st.isSymbolicLink()) throw new RefusedLink("link");
        }
      };
      refuseLinks();
      fs.mkdirSync(folder, { recursive: true });
      refuseLinks();
      try { fs.writeFileSync(path.join(folder, ".gitignore"), "*\n", { flag: "wx" }); } catch (e) { if (!e || e.code !== "EEXIST") throw e; }
      for (let n = 1; n < 100000; n++) {
        const rel = path.posix.join(".opencode", "returns", `${sid}-${n}.md`);
        const next = build(rel);
        if (next === null) return null;
        try { fs.writeFileSync(path.join(dir, ".opencode", "returns", `${sid}-${n}.md`), full, { flag: "wx" }); } catch (e) { if (e && e.code === "EEXIST") continue; throw e; }
        return next;
      }
      return null;
    };
    const returnRule = async (event) => {
      if (!isObj(event) || event.status !== "completed" || !active()) return;
      const cfg = settings();
      const limit = cfg.return_chars;
      const tool = typeof event.tool === "string" ? event.tool.toLowerCase() : "";
      if (!(limit > 0) || !RETURN_TOOLS.includes(tool)) return;
      const sid = event.sessionID;
      if (typeof sid !== "string" || !SESSION_ID.test(sid)) return;
      const result = event.result;
      if (!isObj(result)) return;
      const noContent = result.content === undefined || result.content === "" || (Array.isArray(result.content) && result.content.length === 0);
      const found = noContent && typeof result.output === "string" ? { kind: "output", idx: [0], texts: [result.output], total: result.output.length } : textOf(result.content);
      if (!found || found.total <= limit) return;
      const info = await lookup(sid);
      if (!info || !info.root || !info.dir || event.result !== result) return;
      const full = found.texts.join("\n\n");
      const head = returnHead(full, limit);
      const next = storeReturn(info.dir, sid, full, (rel) => {
        const text = `${head}\n\n[full report: ${rel} (${full.length} chars); read it only if you need the detail]`;
        return text.length < full.length ? text : null;
      });
      if (next === null) return;
      let out;
      if (found.kind === "string") out = { ...result, content: next };
      else if (found.kind === "output") out = { ...result, output: next };
      else {   // the first text part holds the report, the other text parts are in the file; other parts stay where they are
        let first = true;
        out = { ...result, content: result.content.flatMap((p) => {
          if (!(isObj(p) && p.type === "text" && typeof p.text === "string")) return [p];
          if (!first) return [];
          first = false; return [{ ...p, text: next }];
        }) };
      }
      if (result.metadata === undefined || isObj(result.metadata)) out.metadata = { ...(result.metadata || {}), returned: { original: full.length, kept: next.length } };
      event.result = out;
      log(sid, tool, "returned", full.length, next.length);
    };
    const handler = (event) => {
      try { capResult(event); } catch (e) {
        try { log(event && event.sessionID, event && event.tool, "error", null, null, errorCode(e)); } catch { /* nothing */ }
      }
      // the return rule needs a session lookup, so it answers asynchronously (the promise never rejects); other results are done at once
      try {
        const tool = event && typeof event.tool === "string" ? event.tool.toLowerCase() : "";
        if (!RETURN_TOOLS.includes(tool)) return undefined;
        return returnRule(event).catch((e) => { try { log(event && event.sessionID, event && event.tool, "error", null, null, errorCode(e)); } catch { /* nothing */ } });
      } catch { return undefined; }
    };

    let registration = null;
    try { registration = await ctx.tool.hook("execute.after", handler); } catch (e) { log(null, null, "error", null, null, "hook_not_registered:" + errorCode(e)); }
    const dispose = () => { try { if (registration && typeof registration.dispose === "function") registration.dispose(); } catch { /* nothing */ } registration = null; };
    dispose.handler = handler;   // so a test can call it directly
    return dispose;
  },
};
