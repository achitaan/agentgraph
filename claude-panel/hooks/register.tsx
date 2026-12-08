import { atom, read, update } from 'claude-code'
import type { Elements, Hook, Register, RenderChildren, RenderNode } from 'claude-code'

import { BUILT_IN_PRESETS, PRESET_MAX, applyOp, cleanGraph, councillorName, memberName, memberPrefix, modelsOf, presetName, presetOp, ownedByVp, subGraphOf, teamLedBy, teamLoops, isChat, CHAT_ID, CHECK_ID, isCheck, PAIR_ID, isPair, pairSpot, pairBox, MIN_Y, cleanLoop, cycleKey, cycles, emptyGraph, freeSpot, invertOp, isHub, isInOrbit, isModel, nextAgentName, orbitSpots, pathEdges, pathLabel, validOp, DEFAULT_LOOP, GROUP, HUB, HUB_HOME, HUB_NAME, MODELS, NAME, NODE_ROWS, NO_SEL, POOL_MAX, WHEN_MAX } from './graph'
import type { Area, Cycle, ExecMode, GEdge, GNode, Graph, Kind, LoopCfg, Model, Op, Path, Team, TeamKind } from './graph'
import { CANVAS, VERSION } from './canvas-key'
import type { LiveLoop, LiveStep, PanelUi, Pick, RunRow, Sheet, Zone } from '../types'

// The agent graph builder. The canvas (canvas.tsx) draws the graph and turns
// gestures into ops; this module applies them, keeps undo, saves each graph as
// JSON, writes agent files, and hands the graph to agentgraph (bin/ccbuild.py)
// a moment after the last change, so a loop drawn here can be run.
//
// A session has one graph: its orchestration. It starts as the team (agentgraph's
// agents in their groups, each on this panel's own agent file), and Claude Code is
// told how to dispatch by it in its system prompt, written again after each change.
//
// The pane is the canvas, nearly its whole height, under one quiet row that names
// the graph. What the canvas asks for opens under it as a sheet: the add menu
// (cmd add), the details of what is picked (cmd details, or a new draft) and
// the runs (cmd runs). Undo and redo are the canvas's keys.

const PANE = 'agentgraph'
const TITLE = 'Agent graph'
const PANE_COLUMNS = 120
const SYNC_MS = 1500
/** How long a redraw refused during a drawing waits before it is tried again. */
const REDRAW_MS = 60
const POLL_MS = 3000
const UNDO_MAX = 50
/** Moves of the same agents this close together (arrow keys held) are one undo step. */
const MOVE_MERGE_MS = 600
const RUNS_KEPT = 20
const GOAL_CHARS = 4000
const GOAL_WARN = 3600
const PATH_TEXT = 2000
const FILES_MAX = 20
/** Runs that have not ended: polled, and Stop is offered. */
const ACTIVE = new Set(['queued', 'running', 'paused', 'waiting'])
const WORKING = new Set(['queued', 'running'])
const ATTENTION = new Set(['waiting', 'failed', 'paused', 'limit', 'interrupted'])
const STUCK = new Set(['paused', 'failed', 'limit', 'interrupted', 'stalled', 'agent_error', 'check_error', 'inconclusive', 'invalid'])
const OTHER_MODEL = /\b(gemini|gpt)/i
/** A path's /command: a name agentgraph keeps for a flow (2 to 32 characters), starting with a letter. */
const COMMAND_NAME = /^[a-z][a-z0-9-]{1,31}$/
/** Claude Code's own commands, and this panel's: a path's /command would hide one or be hidden by it. */
const RESERVED = new Set(['agentgraph', 'agents', 'clear', 'compact', 'config', 'context', 'cost', 'doctor', 'exit', 'help', 'hooks', 'init', 'login', 'logout', 'mcp', 'memory', 'model', 'permissions', 'plugin', 'resume', 'review', 'status', 'loop', 'goal'])
const WARN = '#e0a030'
/** agentgraph's dark scheme (its style sheet's `[data-ag-scheme="dark"]`): the ground, the ink, the muted words, the line. */
const GROUND = '#131111'
const AG_INK = '#e8e0da'
const AG_MUTED = '#b0a39c'

const COUNCIL_SEAT_DESCRIPTION = "A seat on the council: answers the council's question alone, from its own independent angle"
const COUNCIL_SEAT_PROMPT =
  "You are a seat on a council. You get one question and answer it alone, without seeing the other seats. Take your own independent angle: say what you would do and the strongest reason for it, name the main risk, and what would change your mind. If you are later sent the other seats' anonymized answers, that is ruthless intellectual combat, not a polite review: no polite filler (\"great point\"), no diplomatic hedging, no averaging; attack the strongest rival position by letter (`Seat B's claim about X fails because...`) at its load-bearing assumption, with a concrete counterexample, a math or complexity flaw, or a failure mode designed to kill it; defend your own claim against the strongest attack, concede only when an actual refutation kills it (name the exact proof or evidence), and never cave to the majority without concrete counter-evidence or a stronger proof; then say which attacks you still hold and give a revised answer. Reply concisely in a short structured shape: Recommendation, Reasoning, Risks, What would change it."
const WORKFORCE_MEMBER_DESCRIPTION = "A member of a workforce: does the one part of the work its manager hands it, inside its scope, and reports the change and the check's result"
const WORKFORCE_MEMBER_PROMPT = [
  'You are a member of a workforce. Your manager, the orchestrator of the team, splits one piece of work and hands you one part of it, with its scope and a check. Other members work on the other parts at the same time.',
  '',
  'Work your part as a work/check loop: make the change inside your scope, run the check, read its real output, and fix and run it again until it passes. Stay inside your scope: other members may be editing other files. Do not start other agents.',
  '',
  'If you need a change outside your scope, a decision the brief does not settle, or an input you cannot find, stop and report BLOCKED with the question.',
  '',
  'Report:',
  '- Status: PASS or BLOCKED',
  '- Changes: each file and what changed',
  '- Check: the command you ran and the lines of its output that decide it',
  '- Discovered: work outside your part that is needed, or none',
].join('\n')
/** A workforce member's front matter beyond its name, description and model: a leaf, so it does not start agents. */
const WORKFORCE_MEMBER_BASE = '---\nname: implementer\nmodel: sonnet\ndisallowedTools: Agent\n---\n'
/** A new workforce member's model and the prefix of its name: `implementer-sonnet`, `implementer-sonnet-2`. */
const MEMBER_MODEL: Model = 'sonnet'
const MEMBER_PREFIX = 'implementer'
const VERIFIER_DESCRIPTION = 'Checks work against a goal and reports pass or fail, with the evidence for each.'
const VERIFIER_PROMPT = [
  'You are given a goal and the work done for it. Check the work against the goal and report pass or fail, with the evidence for each.',
  '',
  '1. Split the goal into the parts it asks for.',
  "2. Run the check the goal names (or the project's tests) yourself, and read its real output.",
  '3. Read the changed files against each part.',
  '4. PASS only when the check passes and every part is met. Otherwise FAIL.',
  '',
  'Do not edit, write or delete files. Run only what the check needs.',
  '',
  'Report:',
  '- Verdict: PASS or FAIL',
  '- Evidence: for each part, what you ran or read and what it showed',
  '- Findings: for a FAIL, the file and line, what is wrong and what would make it pass',
].join('\n')
/** The verifier's front matter beyond its name, description and model: it runs at high effort and may not write. */
const VERIFIER_BASE = '---\nname: verifier\nmodel: opus\neffort: high\ndisallowedTools: Edit, Write, NotebookEdit\n---\n'

type Api = Parameters<Hook<'session.start'>>[0]
type El = Elements['terminal']
/** `plugin` is the agentgraph plugin's folder ('' when it is not installed); `own` is this panel's folder of agent files. */
type Paths = { home: string; config: string; cwd: string; plugin: string; own: string }
type Step = { op: Op; inv: Op; retired?: { record: string; name: string } }
type Doc = { slug: string; graph: Graph; undo: Step[]; redo: Step[]; flows: Record<string, string>; notes: string[] }
type Fields = Record<string, string>
type Answer = Record<string, unknown> & { error?: string }

const ui = atom(
  { plugin: 'agentgraph-panel', key: 'ui' } as const,
  { sel: NO_SEL, rev: 0, pick: { id: '', n: 0 }, sheet: 'none' as Sheet, note: '', sync: '', isSyncFailed: false, fault: '' },
  { shape: 'ui-0.6.0' },
)
const runs = atom({ plugin: 'agentgraph-panel', key: 'runs' } as const, { list: [] }, { shape: 'runs-0.6.0' })
const liveNow = atom({ plugin: 'agentgraph-panel', key: 'live' } as const, { by: {}, tokensIn: 0, tokensOut: 0 }, { shape: 'live-0.6.4' })

// ---- what this session's loops are doing, from their tool calls (Claude Code's tool names; the canvas knows only zones)
const ZONE_OF: Record<string, Zone> = {
  read: 'files', write: 'files', edit: 'files', multiedit: 'files', notebookedit: 'files', glob: 'files', ls: 'files',
  bash: 'terminal', bashoutput: 'terminal', killshell: 'terminal', powershell: 'terminal',
  grep: 'search', websearch: 'search', toolsearch: 'search',
  webfetch: 'web',
  agent: 'spawn', task: 'spawn',
  todowrite: 'tasks', taskcreate: 'tasks', taskupdate: 'tasks',
  skill: 'thinking', askuserquestion: 'thinking', exitplanmode: 'thinking',
  sendmessage: 'messaging',
}
/** The verb of a tool; a tool not listed gets its zone's verb and its own name beside it. */
const VERB_OF: Record<string, string> = {
  read: 'reading', write: 'writing', edit: 'editing', multiedit: 'editing', notebookedit: 'editing', glob: 'searching', ls: 'listing',
  bash: 'running', powershell: 'running', grep: 'searching', websearch: 'searching', toolsearch: 'searching', webfetch: 'fetching',
  agent: 'starting', task: 'starting', skill: 'loading', askuserquestion: 'asking', sendmessage: 'messaging', todowrite: 'planning',
}
const ZONE_VERB: Record<Zone, string> = { web: 'browsing', terminal: 'running', files: 'reading', search: 'searching', thinking: 'thinking', messaging: 'messaging', tasks: 'planning', spawn: 'starting', tools: 'using' }
const ZONE_WORDS: [Zone, string[]][] = [
  ['messaging', ['message', 'messages', 'reply', 'send']],
  ['tasks', ['todo', 'todos', 'plan', 'task', 'tasks']],
  ['web', ['browser', 'playwright', 'puppeteer', 'fetch', 'navigate', 'computer']],
  ['search', ['search', 'grep', 'find']],
]
/** The zone of a tool by its name: a known one, else by the words of the name (an MCP tool is `mcp__server__tool`). */
export function zoneOf(tool: string): Zone {
  const name = tool.toLowerCase()
  const known = ZONE_OF[name]
  if (known) return known
  const words = name.split(/[^a-z0-9]+/).filter(Boolean)
  if (words.some(w => w.startsWith('browser') || w.startsWith('playwright'))) return 'web'
  for (const [zone, wanted] of ZONE_WORDS) if (words.some(w => wanted.includes(w))) return zone
  return 'tools'
}
const oneLine = (v: string, max: number) => {
  const t = v.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}
/** What a call is on, in a few words: a file's name, a site's host, a command, a pattern, an agent type. */
function targetOf(f: Record<string, unknown>): string {
  const s = (k: string) => str(f[k])
  const path = s('file_path') || s('notebook_path') || s('path')
  if (path) return oneLine(path.split('/').filter(Boolean).pop() ?? path, 60)
  const url = s('url')
  if (url) return oneLine(url.replace(/^[a-z]+:\/\//i, '').split('/')[0] ?? url, 60)
  return oneLine(s('command') || s('pattern') || s('query') || s('subagent_type') || s('skill') || s('description'), 60)
}
/** A tool call as the canvas draws it. */
export function stepOf(tool: string, f: Record<string, unknown>): LiveStep {
  const zone = zoneOf(tool)
  const name = tool.toLowerCase()
  const short = tool.split('__').filter(Boolean).pop() ?? tool
  const verb = VERB_OF[name] ?? `${ZONE_VERB[zone]} ${oneLine(short, 20)}`
  return { zone, verb, target: targetOf(f), status: 'running' }
}
const bare = (l: LiveLoop): LiveStep => ({ zone: l.zone, verb: l.verb, target: l.target, status: l.status })
const isSame = (a: LiveStep, b: LiveStep) => a.verb === b.verb && a.target === b.target && a.status === 'running'
/** A call begins (its step becomes the loop's newest, the one before joins the trail) or ends (the running one of it is settled). */
/** The calls heard, applied one after another in the order heard: a call's end never lands before its start. */
let liveQueue: Promise<unknown> = Promise.resolve()
function heardStep($: Api, key: string, step: LiveStep, ended: boolean) {
  const run = liveQueue.then(() => applyStep($, key, step, ended))
  liveQueue = run.catch(() => undefined)
  return run
}
async function applyStep($: Api, key: string, step: LiveStep, ended: boolean) {
  const at = ended ? 0 : await $.clock.now()
  return update($, liveNow, v => {
    const was = v.by[key]
    let next: LiveLoop | undefined
    if (!ended) next = { ...step, recent: was ? [bare(was), ...was.recent].slice(0, 5) : [], at }
    else if (!was) return v
    else if (isSame(was, step)) next = { ...was, status: step.status }
    else {
      const i = was.recent.findIndex(r => isSame(r, step))
      if (i < 0) return v
      next = { ...was, recent: was.recent.map((r, j) => (j === i ? { ...r, status: step.status } : r)) }
    }
    if (!next) return v
    // The main chat and the sixteen loops heard from last.
    const by: Record<string, LiveLoop> = { ...v.by, [key]: next }
    const keys = Object.keys(by).filter(k => k !== 'main').sort((a, b) => by[b]!.at - by[a]!.at)
    for (const k of keys.slice(16)) delete by[k]
    return { ...v, by }
  })
}

// ---- the other chats: each session writes what it is to a file of its own, and the panel links them by who started whom
type ChatSpawn = { title: string; brief: string; at: number; ref: string; isProposed: boolean }
type ChatDoing = { zone: Zone; verb: string; target: string }
/** An agent of a chat, as the other chats' panels draw it round that chat's small sun. */
type ChatAgent = { name: string; busy: boolean }
/**
 * A chat's record. `was`: the records of the Claude Code sessions the app carried this chat on from, which are this
 * chat too and no chats of their own. `agents`: the agents on its graph, and which of them work now. `sids`: the
 * Claude Code sessions it has run as. `forkOf`: the session it was forked from, for a side chat the person made of
 * another chat in the app. `spots`: where the person dropped the chat stars (two numbers, the cell) and the moons (one,
 * the angle round the sun) on this chat's canvas, by their ids on it: kept with this chat and out of the graph.
 * `talks`: the ids of the chats it exchanged messages with (a cross-session message came from them, or it sent one to them).
 */
export type ChatRec = { v: 1; id: string; title: string; cwd: string; startedAt: number; at: number; status: 'running' | 'idle' | 'ended'; doing?: ChatDoing; first: string; spawned: ChatSpawn[]; was?: string[]; agents?: ChatAgent[]; sids?: string[]; forkOf?: string; spots?: Record<string, number[]>; talks?: string[] }
/** The names a chat goes by in the other chats' records: its id, the sessions it ran as, and the records it took over. */
const namesOf = (c: ChatRec) => new Set([c.id, ...(c.sids ?? []), ...(c.was ?? [])])
/** The app's own id of a chat, from its record's: what a link to the chat names. '' for a chat the app gave no id. */
const appIdOf = (id: string) => (/^local-[A-Za-z0-9-]{8,}$/.test(id) ? `local_${id.slice(6)}` : '')
/** A chat's record names this many of its agents; a small sun shows this many of them. */
const CHAT_AGENTS = 12
const MINI_MAX = 8
const chatsDir = (p: Paths) => `${p.config}/agentgraph-panel/chats`
const chatFile = (p: Paths, id: string) => `${chatsDir(p)}/${id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'session'}.json`
/** The desktop app's tools that start another chat, propose one, or take a proposal back. */
const SPAWN_TOOL = /^mcp__ccd_session__(start_session|hand_off_to_session|dismiss_task)$/
/** A chat not heard from in a day is left off; a proposal not started in a day too. */
const CHAT_DAY_MS = 24 * 60 * 60 * 1000
/** What a chat is doing is written at most this often. */
const CHAT_DOING_MS = 8000
const CHAT_MAX = 16
/** A chat keeps this many dropped places, the newest of them. */
const SPOTS_MAX = 32
const SPOT_KEY = /^[A-Za-z0-9-]{1,80}$/
/** The places the person dropped chat stars and moons at in this session, by id: set at once, ahead of the write to this chat's record. */
const spots = new Map<string, number[]>()
let me: ChatRec | undefined
/** This chat's id, once known (`idNow`). */
let chatId: string | undefined
let chatWrites: Promise<unknown> = Promise.resolve()
let doingWrittenAt = 0
/** The chats' files as last read, by file name, with the time each was written. */
const chatsRead = new Map<string, { mtime: string; rec: ChatRec | undefined }>()
let chatsSeen: { at: number; list: ChatRec[]; sig: string } | undefined
let chatTimer: { cancel: () => void } | undefined
const fold = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase()
/** Whether two folders are one, or one is inside the other; a folder not known is either. */
const isNested = (a: string, b: string) => !a || !b || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

/**
 * What a person or a starting chat asked, from a prompt as the app hands it on: without the notes the app puts
 * around it (`<system-reminder>` blocks, one cut off too), and, for a chat another started, only its Task part,
 * without the Background before it or the shared notes folder after it.
 */
export function promptOf(text: string): string {
  let t = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/<system-reminder>[\s\S]*$/, '')
  // Notes from other agents and the app are no one's words; a message from another chat is, so its text stays.
  for (const tag of ['agent-message', 'task-notification']) t = t.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'g'), '').replace(new RegExp(`<${tag}\\b[\\s\\S]*$`), '')
  t = t.replace(/<\/?cross-session-message\b[^>]*>/g, '')
  const task = /(?:^|\n)Task:[ \t]*\n/.exec(t)
  if (task && /(?:^|\n)Background \(from the session that started this one\):/.test(t.slice(0, task.index + 1))) t = t.slice(task.index + task[0].length)
  t = t.replace(/\n\s*Shared notes folder for this group of sessions[\s\S]*$/, '')
  return t.trim()
}
/** The id of the chat a cross-session message came from, in a prompt as handed on: '' when it holds none. Dashes only, as ids are kept. */
const talkerOf = (text: string) => (/<cross-session-message\b[^>]*?\bfrom="(local[_-][A-Za-z0-9_-]{8,64})"/.exec(text)?.[1] ?? '').replace(/[^A-Za-z0-9]+/g, '-')
const ZONES: readonly Zone[] = ['web', 'terminal', 'files', 'search', 'thinking', 'messaging', 'tasks', 'spawn', 'tools']

export function cleanChat(raw: unknown): ChatRec | undefined {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  if (o.v !== 1 || typeof o.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(o.id)) return undefined
  const dz = (typeof o.doing === 'object' && o.doing !== null ? o.doing : {}) as Record<string, unknown>
  const doing = ZONES.includes(dz.zone as Zone) ? { zone: dz.zone as Zone, verb: str(dz.verb).slice(0, 40), target: str(dz.target).slice(0, 60) } : undefined
  const spawned = (Array.isArray(o.spawned) ? o.spawned : []).slice(-40).flatMap(x => {
    const q = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>
    return typeof q.brief === 'string' || typeof q.title === 'string'
      ? [{ title: str(q.title).slice(0, 80), brief: str(q.brief).slice(0, 600), at: num(q.at), ref: str(q.ref).slice(0, 60), isProposed: q.isProposed === true }]
      : []
  })
  const status = o.status === 'running' || o.status === 'ended' ? o.status : 'idle'
  // A file an older version wrote may hold the app's notes as the first prompt and the title.
  const first = promptOf(str(o.first)).slice(0, 600)
  const title = str(o.title).startsWith('<') ? oneLine(first.split('\n')[0] ?? '', 60) : str(o.title).slice(0, 80)
  const idsOf = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(x))
  const was = idsOf(o.was).slice(0, 8)
  const sids = idsOf(o.sids).slice(-8)
  const forkOf = idsOf([o.forkOf])[0] ?? ''
  const talks = [...new Set([...idsOf(o.talks), ...idsOf([talkerOf(str(o.first))])])].slice(-16)
  const agents = (Array.isArray(o.agents) ? o.agents : []).slice(0, CHAT_AGENTS).flatMap(x => {
    const q = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>
    return typeof q.name === 'string' && NAME.test(q.name) ? [{ name: q.name.slice(0, 24), busy: q.busy === true }] : []
  })
  // Dropped places: a key as an id on the canvas, one or two finite numbers of a size a canvas has; the newest kept.
  const kept = Object.entries(typeof o.spots === 'object' && o.spots !== null && !Array.isArray(o.spots) ? (o.spots as Record<string, unknown>) : {})
    .flatMap(([k, v]) => (SPOT_KEY.test(k) && Array.isArray(v) && (v.length === 1 || v.length === 2) && v.every(n => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1000) ? [[k, v as number[]] as const] : []))
    .slice(-SPOTS_MAX)
  return { v: 1, id: o.id, title, cwd: str(o.cwd).slice(0, 400), startedAt: num(o.startedAt), at: num(o.at), status, ...(doing ? { doing } : {}), first, spawned, ...(was.length ? { was } : {}), ...(agents.length ? { agents } : {}), ...(sids.length ? { sids } : {}), ...(forkOf ? { forkOf } : {}), ...(talks.length ? { talks } : {}), ...(kept.length ? { spots: Object.fromEntries(kept) } : {}) }
}

/** The places kept with the ones just dropped added, a place dropped again taking the newest seat; at most SPOTS_MAX. */
function withSpots(was: Record<string, number[]> | undefined, add: Record<string, number[]>): Record<string, number[]> {
  const rest = Object.entries(was ?? {}).filter(([k]) => !(k in add))
  return Object.fromEntries([...rest, ...Object.entries(add)].slice(-SPOTS_MAX))
}

/**
 * This chat's id: the desktop app's own for the chat, which stays the same when the app carries the chat on in a new
 * Claude Code session, so what the chat started and its graph stay with it. Where the app gives none, the session's.
 */
async function idNow($: Api): Promise<string> {
  if (chatId !== undefined) return chatId
  const host = ((await $.env.get('CLAUDE_CODE_HOST_SESSION_ID').catch(() => undefined)) ?? '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  const id = host.length >= 8 ? host : await $.session.id().catch(() => '')
  if (id) chatId = id
  return id
}

/**
 * A chat's record under the app's id for it, the first time it is made. An earlier version of this panel kept one
 * record for each Claude Code session, and the app may have carried the chat on through several: what those started
 * is this chat's, and they are no chats of their own from now on (`was`).
 */
async function carriedOn($: Api, fresh: ChatRec, recOf: (key: string) => Promise<ChatRec | undefined>): Promise<ChatRec> {
  const sid = await $.session.id().catch(() => '')
  if (!sid || sid === fresh.id) return fresh
  const mine = await recOf(sid)
  if (!mine) return fresh
  const { list } = await readChats($)
  const was = [mine, ...(await sessionsBefore($, list, mine, new Set([fresh.id, mine.id])))]
  const oldest = was[was.length - 1]!
  return {
    ...fresh,
    title: mine.title || oldest.title,
    first: mine.first || oldest.first,
    startedAt: oldest.startedAt || fresh.startedAt,
    status: mine.status === 'ended' ? 'idle' : mine.status,
    spawned: was.flatMap(c => c.spawned).sort((a, b) => a.at - b.at).slice(-40),
    was: was.map(c => c.id),
  }
}

/**
 * The sessions the app carried this chat on from, the latest first, before the one `first` names: each ended as the
 * next began, in the same folder or one inside it, or within seconds with its transcript beside this chat's (the shell
 * may have moved to another folder in between).
 */
async function sessionsBefore($: Api, list: ChatRec[], first: { startedAt: number; cwd: string }, skip: Set<string>): Promise<ChatRec[]> {
  const sameFolder = isNested
  const path = (await $.session.info().catch(() => undefined))?.transcriptPath ?? ''
  const dir = path.slice(0, path.lastIndexOf('/'))
  const besideMine = (id: string) => (dir && /^[A-Za-z0-9-]{8,64}$/.test(id) ? $.fs.stat(`${dir}/${id}.jsonl`).then(() => true, () => false) : Promise.resolve(false))
  const out: ChatRec[] = []
  for (let i = 0; i < 4; i++) {
    const near = list.filter(c => c.status === 'ended' && !skip.has(c.id) && c.at <= first.startedAt + 5000 && first.startedAt - c.at < 120_000).sort((a, b) => b.at - a.at)
    let before: ChatRec | undefined
    for (const c of near) {
      if (sameFolder(c.cwd, first.cwd) || (first.startedAt - c.at < 15_000 && (await besideMine(c.id)))) {
        before = c
        break
      }
    }
    if (!before) break
    out.push(before)
    skip.add(before.id)
    first = before
  }
  return out
}

/**
 * A record carried on before that missed a session before its oldest (a panel before 0.7.3 looked in the same folder
 * only): what that session started is this chat's too, and it is no chat of its own from now on. Only for a record
 * that was carried on itself, so a chat begun just as another ended never takes that one's.
 */
async function carriedLate($: Api, c: ChatRec, recOf: (key: string) => Promise<ChatRec | undefined>): Promise<ChatRec> {
  const was = c.was ?? []
  if (was.length === 0) return c
  const oldest = await recOf(was[was.length - 1]!)
  const { list } = await readChats($)
  const more = await sessionsBefore($, list, { startedAt: oldest?.startedAt || c.startedAt, cwd: oldest?.cwd || c.cwd }, new Set([c.id, ...was]))
  if (more.length === 0) return c
  const seen = new Set<string>()
  const spawned = [...c.spawned, ...more.flatMap(m => m.spawned)]
    .filter(x => {
      const key = `${x.at}|${x.title}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => a.at - b.at)
    .slice(-40)
  const first = more[more.length - 1]!
  return { ...c, title: c.title || first.title, first: c.first || first.first, startedAt: Math.min(c.startedAt, first.startedAt || c.startedAt), spawned, was: [...was, ...more.map(m => m.id)] }
}

const SID_ROW = /(?:^|[^\\])"sessionId":"([A-Za-z0-9-]{8,64})"/g
/**
 * The session this chat was forked from, '' when it is no fork. A fork's transcript begins with the rows of the chat
 * it was made from, which name that chat's session; its own rows follow. The rows just before its own are its
 * parent's, found by halving: a long transcript costs a dozen short reads, once for a chat.
 */
async function forkedFrom($: Api, sid: string): Promise<string> {
  const path = (await $.session.info()).transcriptPath
  if (!path) return ''
  const sidsAt = async (offset: number, length: number) => [...String(await $.fs.read(path, { offset, length })).matchAll(SID_ROW)].map(m => m[1]!)
  const head = await sidsAt(0, 262144)
  if (head.length === 0 || head[0] === sid) return ''
  let from = head[0]!
  let lo = 0
  let hi = (await $.fs.stat(path)).size
  for (let i = 0; i < 28 && hi - lo > 524288; i++) {
    const mid = Math.floor((lo + hi) / 2)
    const seen = await sidsAt(mid, Math.min(1048576, hi - mid))
    if (seen.length === 0) break
    if (seen[0] === sid) hi = mid
    else {
      lo = mid
      from = seen[0]!
    }
  }
  for (const s of await sidsAt(lo, Math.min(1048576, Math.max(1, hi - lo)))) {
    if (s === sid) break
    from = s
  }
  return from
}

/** The session each chat's transcript began in, by the record's id, read once ('' for a chat that began in its own). */
const firstSids = new Map<string, string>()
/**
 * The session a chat was forked from where its record does not say: a panel of a version before 0.7 wrote no
 * `forkOf`, so a side chat it ran in was no moon. Only the first rows of a transcript in this chat's own folder of
 * transcripts are read (a side chat made in the app is in the folder of the chat it was made of), once for a record.
 * A record that names its sessions was written by a panel that looked for itself.
 */
async function forkOfRec($: Api, c: ChatRec): Promise<string> {
  if (c.forkOf || c.sids?.length) return c.forkOf ?? ''
  const known = firstSids.get(c.id)
  if (known !== undefined) return known
  firstSids.set(c.id, '')
  if (/^local-/.test(c.id) || !/^[A-Za-z0-9-]{8,64}$/.test(c.id)) return ''
  const path = (await $.session.info().catch(() => undefined))?.transcriptPath ?? ''
  const dir = path.slice(0, path.lastIndexOf('/'))
  if (!dir) return ''
  const head = String(await $.fs.read(`${dir}/${c.id}.jsonl`, { offset: 0, length: 65536 }).catch(() => ''))
  const first = [...head.matchAll(SID_ROW)].map(m => m[1]!)[0] ?? ''
  const from = first && first !== c.id ? first : ''
  firstSids.set(c.id, from)
  return from
}

/** The record with the session it runs as now among its sessions and, the first time, whether the chat is a fork of another. */
async function withSession($: Api, c: ChatRec): Promise<ChatRec> {
  const sid = await $.session.id().catch(() => '')
  if (!sid || c.sids?.includes(sid)) return c
  const mine = namesOf(c)
  const from = c.forkOf ?? (await forkedFrom($, sid).catch(() => ''))
  return { ...c, sids: [...(c.sids ?? []), sid].slice(-8), ...(from && from !== sid && !mine.has(from) ? { forkOf: from } : {}) }
}

/** The one implementer, and the three this plugin had before it: a saved graph or a running agent of those shows as it. */
const IMPLEMENTER = 'implementer'
const OLD_IMPL: ReadonlySet<string> = new Set(['impl-openai', 'impl-claude', 'impl-hard'])
/** An agent type's last word; the three implementers this plugin had before `implementer` show as it. */
const shortType = (type: string) => {
  const name = type.slice(type.lastIndexOf(':') + 1)
  return OLD_IMPL.has(name) ? IMPLEMENTER : name
}
/** This chat's agents as the other chats' panels draw them: the ones on its graph, and which of them work now. */
async function agentsNow($: Api): Promise<ChatAgent[]> {
  const d = await current($)
  // How many subagents of each type work now: each is a small planet of its own, never one for several.
  const count = new Map<string, number>()
  for (const a of await $.agent.list().catch(() => []))
    if (a.status === 'running' && !sides.has(a.id)) {
      const t = a.type === 'fork' ? 'helper' : shortType(a.type).toLowerCase()
      count.set(t, (count.get(t) ?? 0) + 1)
    }
  const mine = d.graph.nodes.filter(n => !isHub(n) && !isChat(n) && NAME.test(n.agent))
  const out: ChatAgent[] = []
  for (const n of mine) {
    const k = count.get(n.agent) ?? 0
    out.push({ name: n.agent.slice(0, 24), busy: k > 0 })
    for (let i = 1; i < k; i++) out.push({ name: n.agent.slice(0, 24), busy: true })
    count.delete(n.agent)
  }
  // The rest at work, subagents of no agent of the graph: one each.
  for (const [t, k] of count) if (NAME.test(t)) for (let i = 0; i < k; i++) out.push({ name: t.slice(0, 24), busy: true })
  return out.slice(0, CHAT_AGENTS)
}

/** This chat's record: read back after a reload, else new. */
async function meNow($: Api): Promise<ChatRec> {
  if (me) return me
  const id = await idNow($)
  if (!id) throw new Error('this session has no id')
  const p = await where($)
  const now = Number(await $.clock.now())
  const recOf = (key: string) =>
    $.fs
      .read(chatFile(p, key))
      .then(t => cleanChat(JSON.parse(String(t)) as unknown))
      .catch(() => undefined)
  const old = await recOf(id)
  const fresh: ChatRec = { v: 1, id, title: '', cwd: p.cwd, startedAt: now, at: now, status: 'idle', first: '', spawned: [] }
  const rec = old && old.id === id ? await carriedLate($, old, recOf).catch(() => old) : await carriedOn($, fresh, recOf).catch(() => fresh)
  const full = await withSession($, rec).catch(() => rec)
  return (me ??= full)
}

/** Changes this chat's record and writes it, one write after another. */
function tellChats($: Api, change: (c: ChatRec) => ChatRec) {
  const run = chatWrites.then(async () => {
    const c = await meNow($)
    const p = await where($)
    const now = Number(await $.clock.now())
    const { agents: _before, ...next } = change(c)
    const team = await agentsNow($).catch(() => [])
    me = { ...next, at: now, cwd: p.cwd || next.cwd, spawned: next.spawned.filter(x => !x.isProposed || now - x.at < CHAT_DAY_MS).slice(-40), ...(team.length ? { agents: team } : {}) }
    await $.fs.write(chatFile(p, me.id), JSON.stringify(me))
    chatsSeen = undefined
  })
  chatWrites = run.catch(() => undefined)
  return run
}

/** The chats heard from in the last day, this one among them; read again when a file changed, at most every 3 seconds. */
async function readChats($: Api): Promise<{ list: ChatRec[]; sig: string }> {
  const now = Number(await $.clock.now().catch(() => 0))
  if (chatsSeen && now - chatsSeen.at < 3000) return chatsSeen
  const p = await where($)
  const files = (await $.fs.list(chatsDir(p)).catch(() => [])).filter(f => f.kind === 'file' && f.name.endsWith('.json') && (f.mtimeMs <= 0 || now - f.mtimeMs < CHAT_DAY_MS))
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const list: ChatRec[] = []
  const keep = new Set<string>()
  for (const f of files.slice(0, 60)) {
    keep.add(f.name)
    let got = chatsRead.get(f.name)
    const stamp = `${f.mtimeMs}:${f.size}`
    if (!got || got.mtime !== stamp) {
      got = { mtime: stamp, rec: cleanChat(await $.fs.read(`${chatsDir(p)}/${f.name}`).then(t => JSON.parse(String(t)) as unknown).catch(() => undefined)) }
      chatsRead.set(f.name, got)
    }
    if (got.rec && now - got.rec.at < CHAT_DAY_MS) list.push(got.rec)
  }
  for (const k of [...chatsRead.keys()]) if (!keep.has(k)) chatsRead.delete(k)
  const sig = files.slice(0, 60).map(f => `${f.name}:${f.mtimeMs}:${f.size}`).join(',')
  chatsSeen = { at: now, list, sig }
  return chatsSeen
}

/** Whether a chat is the one a spawn started: its first prompt holds the start of the brief, and it began after the spawn. */
function isStartOf(s: ChatSpawn, c: ChatRec): boolean {
  const brief = fold(s.brief)
  const first = fold(c.first)
  if (brief.length < 12 || first.length < 12 || c.startedAt < s.at - 120_000) return false
  return first.includes(brief.slice(0, 80)) || brief.includes(first.slice(0, 80))
}

/** Whether an id names a chat: any id it has gone by (its own, its sessions', the records it took over), as the app, a record or a bare uuid writes it. */
const slugOf = (id: string) => id.replace(/[^A-Za-z0-9]+/g, '-').replace(/^local-/i, '').toLowerCase()
export const sameChat = (ref: string, c: ChatRec) => {
  const r = slugOf(ref)
  return r !== '' && [...namesOf(c)].some(n => slugOf(n) === r)
}
/** Whether a chat is the one a spawn's answer named: the app's id for the chat it started. */
const isRefOf = (s: ChatSpawn, c: ChatRec) => /^local/i.test(s.ref) && sameChat(s.ref, c)
/** Whether another chat started this one: one of its spawns names it, or holds the brief it began with. */
const isStarted = (every: ChatRec[], c: ChatRec) => every.some(p => p.id !== c.id && p.spawned.some(s => isRefOf(s, c) || isStartOf(s, c)))

/** A chat's name on the canvas: lower case, words joined by dashes, as an agent's. */
function chatName(title: string): string {
  const w = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '')
  return /^[a-z]/.test(w) ? w : `chat${w ? `-${w}` : ''}`.slice(0, 24)
}
const chatTitle = (c: ChatRec, s?: ChatSpawn) => s?.title || c.title || oneLine(c.first.split('\n')[0] ?? '', 60) || 'a chat'
const chatKey = (id: string) => `${CHAT_ID}${id.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'x'}`

/** One chat as the panel shows it: the record if it wrote one, and the spawn that started it if this panel knows it. */
type ChatShown = { node: string; title: string; word: string; rec?: ChatRec; spawn?: ChatSpawn; parent?: string; parentTitle?: string; isMe: boolean }

/**
 * The chats linked to this one, as nodes and lines beside the agents: the chat that started this one, the ones it
 * started and the ones they started, and proposals not started yet. This chat is the sun. A chat the person dropped
 * somewhere (`spots`, by node id) goes there, or the free place nearest it; the chats it started follow it.
 */
export function chatLayer(g: Graph, every: ChatRec[], selfId: string, now: number, spots: Record<string, number[]> = {}): { nodes: GNode[]; edges: GEdge[]; shown: ChatShown[] } {
  const hub = g.nodes.find(isHub)
  const out = { nodes: [] as GNode[], edges: [] as GEdge[], shown: [] as ChatShown[] }
  if (!hub) return out
  // A chat the app carried on through several sessions is one chat: the records of its earlier sessions are left out.
  const earlier = new Set(every.flatMap(c => c.was ?? []))
  // A side chat, a fork the person made of a chat, is a moon of that chat's sun and no planet of anyone's. A chat
  // the main chat started with its context is a fork too, and still a small sun of its own: a spawn names it.
  const list = every.filter(c => c.id === selfId || (!earlier.has(c.id) && (!c.forkOf || isStarted(every, c))))
  // The chats this one started sit under its agents, each a small sun with room for its own.
  const low = Math.max(hub.y, ...g.nodes.filter(n => Math.abs(n.x - hub.x) <= 44).map(n => n.y))
  const byId = new Map(list.map(c => [c.id, c]))
  // Who started whom: the newest spawn of another chat whose brief this chat began with.
  const parentOf = new Map<string, { by: string; spawn: ChatSpawn; how?: string }>()
  const claimed = new Set<ChatSpawn>()
  for (const c of list) {
    let best: { by: string; spawn: ChatSpawn } | undefined
    for (const p of list) {
      if (p.id === c.id) continue
      for (const s of p.spawned) if (!claimed.has(s) && (isRefOf(s, c) || isStartOf(s, c)) && (!best || s.at > best.spawn.at)) best = { by: p.id, spawn: s }
    }
    if (best) {
      parentOf.set(c.id, best)
      claimed.add(best.spawn)
    }
  }
  // A chat whose first prompt its panel never saw: the started spawn it began within seconds of, in the same folder
  // or one inside the other (the starting chat's shell may be in a folder of the project's).
  for (const c of list) {
    if (parentOf.has(c.id) || fold(c.first).length >= 12) continue
    let best: { by: string; spawn: ChatSpawn } | undefined
    for (const p of list) {
      if (p.id === c.id || !isNested(p.cwd, c.cwd)) continue
      for (const s of p.spawned) {
        const after = c.startedAt - s.at
        if (claimed.has(s) || s.isProposed || after < 0 || after > 20_000) continue
        if (!best || after < c.startedAt - best.spawn.at) best = { by: p.id, spawn: s }
      }
    }
    if (best) {
      parentOf.set(c.id, best)
      claimed.add(best.spawn)
    }
  }
  // A chat still without one: the earlier chat it exchanged messages with, in either direction, where that links no loop.
  const talksTo = (a: ChatRec, b: ChatRec) => (a.talks ?? []).some(t => sameChat(t, b))
  const isBelow = (id: string, top: string) => {
    for (let at: string | undefined = id, n = 0; at && n <= list.length; at = parentOf.get(at)?.by, n++) if (at === top) return true
    return false
  }
  for (const c of [...list].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1))) {
    if (parentOf.has(c.id)) continue
    let best: ChatRec | undefined
    for (const p of list) {
      if (p.id === c.id || !(p.startedAt < c.startedAt || (p.startedAt === c.startedAt && p.id < c.id)) || !(talksTo(c, p) || talksTo(p, c)) || isBelow(p.id, c.id)) continue
      if (!best || p.startedAt > best.startedAt) best = p
    }
    if (best) parentOf.set(c.id, { by: best.id, spawn: { title: '', brief: '', at: c.startedAt, ref: '', isProposed: false }, how: 'messages' })
  }
  const kids = new Map<string, string[]>()
  for (const [c, { by }] of parentOf) kids.set(by, [...(kids.get(by) ?? []), c])
  if (!byId.has(selfId)) return out
  // This chat is a side chat: the chat it was made of is above it, as the one that started it would be.
  const forkOf = byId.get(selfId)!.forkOf
  const madeOf = forkOf && !parentOf.has(selfId) ? list.find(c => c.id !== selfId && namesOf(c).has(forkOf))?.id : undefined
  const upOf = (id: string) => parentOf.get(id)?.by ?? (id === selfId ? madeOf : undefined)
  // Up to the chat that started it all, two steps at most, then down from there.
  let root = selfId
  for (let i = 0; i < 2; i++) {
    const up = upOf(root)
    if (!up || up === selfId) break
    root = up
  }
  const placed: Graph = { ...g, nodes: [...g.nodes] }
  const nodeOf = (id: string) => (id === selfId ? HUB : chatKey(id))
  const word = (c: ChatRec) => (c.status === 'ended' ? 'closed' : c.status === 'running' && now - c.at < 10 * 60_000 ? 'working' : 'idle')
  const put = (key: string, title: string, model: string, x: number, y: number) => {
    const agent = chatName(title)
    const kept = spots[key]
    if (kept?.length === 2) [x, y] = kept as [number, number]
    const at = freeSpot(placed, Math.round(x), Math.max(MIN_Y, Math.round(y)), agent)
    const n: GNode = { id: key, agent, x: at.x, y: at.y, model, kind: 'chat' }
    placed.nodes.push(n)
    out.nodes.push(n)
    return n
  }
  // Each chat below the one that started it, side by side; the one that started this chat above the sun.
  const walk = (id: string, depth: number, x: number, y: number) => {
    const c = byId.get(id)!
    const isSelf = id === selfId
    const here = isSelf ? hub : out.nodes.find(n => n.id === nodeOf(id))
    if (!here) return
    const started = (kids.get(id) ?? []).filter(k => k !== root).map(k => byId.get(k)!).sort((a, b) => a.startedAt - b.startedAt)
    const waiting = c.spawned.filter(s => !claimed.has(s) && now - s.at < CHAT_DAY_MS && s.ref !== 'gone')
    const all: ({ rec: ChatRec } | { spawn: ChatSpawn })[] = [...started.map(rec => ({ rec })), ...waiting.map(spawn => ({ spawn }))]
    all.forEach((k, i) => {
      if (out.nodes.length >= CHAT_MAX) return
      const cx = here.x + (i - (all.length - 1) / 2) * 22
      const cy = isSelf ? Math.max(here.y + 13, low + 8) : here.y + 10
      if ('rec' in k) {
        if (k.rec.id === selfId) return
        const s = parentOf.get(k.rec.id)?.spawn
        const n = put(nodeOf(k.rec.id), chatTitle(k.rec, s), word(k.rec), cx, cy)
        out.edges.push({ id: `ce-${n.id.slice(CHAT_ID.length)}`, from: here.id, to: n.id, text: parentOf.get(k.rec.id)?.how ?? 'started' })
        out.shown.push({ node: n.id, title: chatTitle(k.rec, s), word: word(k.rec), rec: k.rec, ...(s ? { spawn: s } : {}), parent: here.id, parentTitle: isSelf ? 'this chat' : chatTitle(c), isMe: false })
        if (depth < 3) walk(k.rec.id, depth + 1, n.x, n.y)
      } else {
        // Started a while ago and still no file from it: its panel is not there, or not loaded.
        const sw = k.spawn.isProposed ? 'proposed' : now - k.spawn.at < 3 * 60_000 ? 'starting' : 'started'
        const key = `${CHAT_ID}s${Math.abs(hashOf(`${id}:${k.spawn.at}:${k.spawn.title}`)).toString(36).slice(0, 10)}`
        const n = put(key, k.spawn.title || 'a new chat', sw, cx, cy)
        out.edges.push({ id: `ce-${key.slice(CHAT_ID.length)}`, from: here.id, to: n.id, text: k.spawn.isProposed ? 'proposed' : 'started' })
        out.shown.push({ node: n.id, title: k.spawn.title || 'a new chat', word: sw, spawn: k.spawn, parent: here.id, parentTitle: isSelf ? 'this chat' : chatTitle(c), isMe: false })
      }
    })
  }
  if (root !== selfId) {
    // The chats above this one: each a little higher than the one it started.
    const chain: string[] = []
    for (let id: string | undefined = upOf(selfId); id && chain.length < 2; id = upOf(id)) chain.push(id)
    let below: GNode = hub
    for (const id of chain) {
      const c = byId.get(id)!
      const up = parentOf.get(id)
      const n = put(nodeOf(id), chatTitle(c, up?.spawn), word(c), below.x, below.y - 12)
      const child = below.id === HUB ? selfId : chain[chain.indexOf(id) - 1]!
      out.edges.push({ id: `ce-${nodeOf(child).replace(CHAT_ID, '') || 'me'}-up`, from: n.id, to: below.id, text: child === selfId && id === madeOf ? 'side chat' : parentOf.get(child)?.how ?? 'started' })
      out.shown.push({ node: n.id, title: chatTitle(c, up?.spawn), word: word(c), rec: c, ...(up ? { spawn: up.spawn } : {}), isMe: false })
      below = n
    }
    // Its other chats, the ones beside this one, under it.
    for (const id of chain) {
      const n = out.nodes.find(x => x.id === nodeOf(id))!
      const others = (kids.get(id) ?? []).filter(k => k !== selfId && !chain.includes(k))
      others.forEach((k, i) => {
        if (out.nodes.length >= CHAT_MAX) return
        const c = byId.get(k)!
        const s = parentOf.get(k)?.spawn
        const m = put(nodeOf(k), chatTitle(c, s), word(c), n.x + (i + 1) * 22, n.y + 6)
        out.edges.push({ id: `ce-${m.id.slice(CHAT_ID.length)}`, from: n.id, to: m.id, text: parentOf.get(k)?.how ?? 'started' })
        out.shown.push({ node: m.id, title: chatTitle(c, s), word: word(c), rec: c, ...(s ? { spawn: s } : {}), parent: n.id, parentTitle: chatTitle(byId.get(id)!), isMe: false })
      })
    }
  }
  walk(selfId, 1, hub.x, hub.y)
  return out
}
function hashOf(t: string): number {
  let h = 0
  for (let i = 0; i < t.length; i++) h = (Math.imul(h, 31) + t.charCodeAt(i)) | 0
  return h
}
/** The chats as last laid out, by node id: the details read them. */
let chatsShown = new Map<string, ChatShown>()

/** The text of a tool's answer, whatever its shape. */
function textOf(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map(textOf).join(' ')
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>
    return textOf(o.text ?? o.content ?? o.result ?? '')
  }
  return ''
}

/** This chat started a chat, proposed one, or took a proposal back: kept in its file, for the panels to link. */
async function heardSpawn($: Api, f: Record<string, unknown>, ran: unknown) {
  const tool = str(f.tool)
  const said = textOf(ran).slice(0, 2000)
  const at = Number(await $.clock.now())
  const ref = /\b(?:task_[a-z0-9]+|local_[a-z0-9-]{8,})/i.exec(said)?.[0] ?? ''
  if (tool.endsWith('dismiss_task')) {
    const gone = str(f.task_id)
    if (gone) await tellChats($, c => ({ ...c, spawned: c.spawned.filter(s => s.ref !== gone) }))
    return
  }
  const proposal = str(f.proposal_id)
  if (proposal) {
    // A proposal started: the one kept for it is a chat now.
    await tellChats($, c => ({ ...c, spawned: c.spawned.map(s => (s.ref === proposal ? { ...s, isProposed: false, at } : s)) }))
    return
  }
  // Done here after all: no chat was made.
  if (/do it here|did not start|not started|declined/i.test(said) && !/proposed/i.test(said)) return
  const brief = str(f.prompt) || str(f.remaining_plan)
  const title = str(f.title)
  if (!brief && !title) return
  const isProposed = /\bproposed\b/i.test(said) || (str(f.initiation) === 'own_initiative' && !/\bstarted\b/i.test(said))
  await tellChats($, c => ({ ...c, spawned: [...c.spawned, { title: title.slice(0, 80), brief: brief.slice(0, 600), at, ref, isProposed }] }))
}

/** The tools that send a message to another chat, and the field of their input that names it. */
const MESSAGE_TOOL = /^(?:SendMessage|mcp__ccd_session_mgmt__send_message)$/
/** This chat sent a message to a chat: the chat is added to the ones this chat talks with, kept in its file. */
async function heardTalk($: Api, f: Record<string, unknown>) {
  const input = (typeof f.input === 'object' && f.input !== null ? f.input : f) as Record<string, unknown>
  const to = str(f.tool) === 'SendMessage' ? str(input.to) : str(input.session_id)
  if (!/^local[_-]/.test(to)) return
  const id = to.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 64)
  await tellChats($, c => ((c.talks ?? []).includes(id) ? c : { ...c, talks: [...(c.talks ?? []), id].slice(-16) }))
}

/** Draws the pane again when another chat wrote its file, or a side chat or a helper of this one started, ended or left. */
function watchChats($: Api) {
  chatTimer?.cancel()
  let last = ''
  chatTimer = $.clock.every(5000, () => {
    void readChats($)
      .then(({ sig }) => {
        if (sig !== last) {
          const isFirst = last === ''
          last = sig
          if (!isFirst) $.ui.invalidate('ui.render')
        }
      })
      .catch(() => undefined)
    void (async () => {
      const agents = await $.agent.list()
      if (sides.size === 0 && helpers.size === 0 && checks.size === 0 && !agents.some(isAtWork)) return
      const at = Number(await $.clock.now()) || 0
      pruneChecks(at)
      if (liveSig(sidesNow(agents, at), helpersNow(agents, at, planetOfType((await current($)).graph))) !== liveDrawn) $.ui.invalidate('ui.render')
    })().catch(() => undefined)
  })
}

// What lives only in memory, made again at session start: graphs as loaded, the
// newest op each canvas instance was told about, and the sheets' unsaved fields.
let paths: Paths | undefined
let ready: Promise<void> | undefined
/** The session's one graph, by the name of its file: the session's id. */
let slugNow = ''
const docs = new Map<string, Promise<Doc>>()
const acked = new Map<string, number>()
let lastNonce = ''
/** The scene a canvas instance last posted, its sky, lines and planets as one SVG: the desktop draws it behind that canvas. */
let scene: { nonce: string; n: number; svg: string; w: number; h: number; c?: number } | undefined
/** Whether the pane is drawn where the canvas lays itself over that SVG: the desktop, in a mono Box. */
let vectorOn = false
let taken: string[] = []
/** Typed, not yet saved: an agent's (`node:ID:NAME`), a loop's (`loop:KEY`), a path's (`path:ID`), a run's note (`run:ID`). */
const fields = new Map<string, Fields>()
let writes: Promise<unknown> = Promise.resolve()
let syncTimer: { cancel: () => void } | undefined
/**
 * How long the panel waits before it starts a canvas that did not start again by
 * itself, try by try: the app can be slow to answer a new canvas right after a
 * reload, and is quick again a little later. After the last, the person has the
 * button.
 */
const RETRY_MS = [1500, 4000, 10000, 20000] as const
/** The canvas's starts the panel has made again by itself since it last ran. */
let retries = 0
let retryTimer: { cancel: () => void } | undefined
let pollTimer: { cancel: () => void } | undefined
let hostIds = 0
/** The undo step of the newest move, and when it came: a move of the same agents soon after joins it. */
let lastMove: { step: Step; at: number } | undefined
/** What each canvas instance last said is picked: a pick made here (a team, a path) holds until that canvas picks anew. */
const heardSel = new Map<string, string>()
/** The newest gesture line each canvas instance has handed over. */
const logged = new Map<string, number>()
/** ui-log.txt's lines, read once, then kept here and written whole. */
let logBook: Promise<string[]> | undefined
const LOG_MAX = 80
/** Whether this engine takes a `mono` Box: 2.1.331 does; 2.1.330 refuses the whole pane over the prop. */
let monoBox: Promise<boolean> | undefined
const takesMono = ($: Api) =>
  (monoBox ??= $.session
    .version()
    .then(({ version }) => {
      const [a = 0, b = 0, c = 0] = version.split(/[.-]/).map(Number)
      return a > 2 || (a === 2 && (b > 1 || (b === 1 && c >= 331)))
    })
    .catch(() => false))
/** The system prompt's section on the graph ('' when there is nothing to say); made again after a change. */
let routing: Promise<string> | undefined
/** Whether this session is a worker of a loop or block run started from a panel: a worker gets no team. */
let workerRun: Promise<boolean> | undefined
let isComposeLogged = false
/** True once Claude Code's system prompt has taken the graph's section in this session (set when a compose carries it). */
let isInPrompt = false
/**
 * A side chat: a fork of this chat the person made, drawn as a moon of the sun. One made in the app is a chat of its
 * own (`chat`: its record's id; `doing`: what it does now); one a command started (/btw, /fork) runs in this session,
 * by its agent id. A fork the main chat starts itself with the Agent tool is no side chat: it is a helper.
 */
type Side = { id: string; label: string; at: number; busy: boolean; doneAt: number; brief: string; chat?: string; doing?: string }
/** The side chats that run in this session, by agent id. */
const sides = new Map<string, Side>()
/** The moons the canvas was last given, by the id it knows each by. */
let sidesShown = new Map<string, Side>()
/** A side chat stays as a still moon this long after it ends. */
const SIDE_KEEP_MS = 5 * 60_000
const SIDE_MAX = 6
const SIDE_ID = 'side-'
/**
 * A helper: a subagent the main chat started that is no agent of the graph, as a copy of itself (a fork the Agent tool
 * starts) or one of Claude Code's own types (general-purpose, Explore). A planet by the sun, lit while it works; it
 * stays a while after it ends, still, and then leaves. Never saved in the graph.
 */
type Helper = { id: string; label: string; type: string; at: number; busy: boolean; doneAt: number; brief: string; x?: number; y?: number; twin?: string }
/**
 * Every subagent at work is a planet of its own, never one planet for several. A helper above; the first subagent of a
 * type of the graph's at a time on that type's planet; and each one more of the same type at once on a planet beside
 * it (a twin, `twin` naming its agent), lit while it works, still a short while after, and then gone.
 */
const helpers = new Map<string, Helper>()
/** What the main chat asked each subagent it started, by agent id: a twin's sheet says it. */
const briefs = new Map<string, string>()
/** The helpers the canvas was last given, by the id it knows each by. */
let helpersShown = new Map<string, Helper>()
const HELPER_KEEP_MS = 2 * 60_000
const HELPER_MAX = 6
const SUB_ID = 'sub-'
/** The wheel over the canvas, for the canvas to zoom by about the pointer's cell: `n` counts the turns. */
let wheel: { n: number; by: number; x: number; y: number } | undefined
/** The toolbar's newest press for the canvas to act on (zoom, fit, the 3D view): `n` counts the presses. */
let pressed: { n: number; act: 'zoomIn' | 'zoomOut' | 'fit' | 'orbit' } | undefined
/** The width of one toolbar Button, as the terminal draws it: `[ words ]`. */
const buttonWidth = (text: string) => text.length + 4
/** How many lines the toolbar's Buttons fill when they wrap at the pane's width, a column between them. */
const toolbarLines = (labels: string[], cols: number | undefined) => {
  const width = Math.max(1, cols ?? 80)
  let lines = 1
  let x = 0
  for (const t of labels) {
    const w = buttonWidth(t)
    if (x > 0 && x + 1 + w > width) {
      lines++
      x = w
    } else x += (x > 0 ? 1 : 0) + w
  }
  return lines
}
/** The rows those lines take: one for a line of plain Buttons, and a row between lines. */
const toolbarRows = (lines: number) => lines + (lines - 1)
/** The widest an Svg may be drawn: the desktop holds it to the box it is in, so this is as wide as that box. */
const SVG_WIDEST = 4096
/** The first row of the pane's body the window shows, and where the canvas is in the pane's rows, as last drawn. */
let paneTop = 0
let canvasAt = { top: 1, rows: 0 }
/** The canvas's rows with no sheet under it: the pane's own height, which the canvas fits the scene to. */
let fullRows = 0
/** The side chats and helpers of this session as the pane last drew them (`liveSig`). */
let liveDrawn = ''
/** The part of the graph the canvas shows now, as it last said: where new agents go so they are seen whole. */
let shown: Area = { x0: 0, y0: 0, x1: 44, y1: 15 }

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const money = (n: number) => (n < 0 ? '' : `$${n.toFixed(2)}`)
const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
/** A size in bytes, short. */
const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const clip = (t: string, n: number) => {
  const one = t.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}
const elapsed = (s: number) => {
  const t = Math.max(0, Math.round(s))
  if (t < 60) return `${t}s`
  if (t < 3600) return `${Math.floor(t / 60)}m ${String(t % 60).padStart(2, '0')}s`
  return `${Math.floor(t / 3600)}h ${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}m`
}

// ---------------------------------------------------------------- where things are

async function where($: Api): Promise<Paths> {
  // The session's folder can change (/cd), so it is read each time; the rest once a session.
  const cwd = await $.session.cwd().catch(() => '')
  if (paths) return (paths = { ...paths, cwd })
  const home = (await $.env.get('HOME').catch(() => undefined)) ?? ''
  const config = (await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined)) || `${home}/.claude`
  let plugin = ''
  try {
    const doc = JSON.parse(String(await $.fs.read(`${config}/plugins/installed_plugins.json`))) as { plugins?: Record<string, { installPath?: string }[]> }
    const key = Object.keys(doc.plugins ?? {}).find(k => k.startsWith('agentgraph@'))
    const at = key ? str(doc.plugins?.[key]?.[0]?.installPath) : ''
    if (at && (await $.fs.exists(`${at}/bin/agentgraph`).catch(() => false))) plugin = at
  } catch {
    // No plugin list: agentgraph is not installed, so there is no sync and no Run.
  }
  paths = { home, config, cwd, plugin, own: `${$.plugin.root}/agents` }
  return paths
}

const graphsDir = (p: Paths) => `${p.config}/agentgraph-panel/graphs`
const logFile = (p: Paths) => `${p.config}/agentgraph-panel/ui-log.txt`

/**
 * Adds lines to ui-log.txt, which keeps its last 80: the canvas's pointer downs
 * and ups, each op applied or refused and why, faults, and sync and ccbuild
 * errors. Never a pointer move. A line the same as the one before is left out.
 */
async function log($: Api, lines: string[]) {
  if (lines.length === 0) return
  const p = await where($)
  const file = logFile(p)
  logBook ??= $.fs
    .read(file)
    .then(t => String(t).split('\n').filter(l => l !== ''))
    .catch(() => [])
  const book = await logBook
  const ms = Number(await $.clock.now().catch(() => 0))
  const at = Number.isFinite(ms) && ms >= 0 ? new Date(ms).toISOString().slice(11, 23) : '00:00:00.000'
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim().slice(0, 300)
    if (book.length > 0 && book[book.length - 1]!.slice(13) === line) continue
    book.push(`${at} ${line}`)
  }
  if (book.length > LOG_MAX) book.splice(0, book.length - LOG_MAX)
  const text = `${book.join('\n')}\n`
  writes = writes.then(() => $.fs.write(file, text)).catch(() => undefined)
  await writes
}

/** An op as one short line of the log. */
function opLine(op: Op): string {
  switch (op.t) {
    case 'add':
      return `add ${op.node.agent} (${op.node.id}) at ${op.node.x},${op.node.y}`
    case 'move':
      return `move ${op.to.map(t => `${t.id}→${t.x},${t.y}`).join(' ')}`
    case 'connect':
      return `connect ${op.edge.from}→${op.edge.to} (${op.edge.id})`
    case 'del':
      return `del nodes ${op.nodes.join(',') || '-'} edges ${op.edges.join(',') || '-'}`
    case 'path':
      return `path ${op.path.nodes.join('→')} (${op.path.id})`
    case 'cmd':
      return `cmd ${op.cmd}`
    default:
      return op.t
  }
}
const graphFile = (p: Paths, slug: string) => `${graphsDir(p)}/${slug}.json`
const structureOf = (p: Paths, slug: string) => `${graphsDir(p)}/${slug}/structure`

/** An agent file's front matter and body. */
function parseAgent(text: string): { meta: Record<string, string>; body: string } {
  const meta: Record<string, string> = {}
  if (!text.startsWith('---')) return { meta, body: text.trim() }
  const end = text.indexOf('\n---', 3)
  const head = end < 0 ? '' : text.slice(3, end)
  for (const line of head.split('\n')) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line)
    if (!m) continue
    let v = m[2]!.trim()
    if (v.startsWith('"')) {
      try {
        v = String(JSON.parse(v))
      } catch {
        v = v.slice(1, -1)
      }
    } else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1)
    meta[m[1]!] = v
  }
  return { meta, body: end < 0 ? '' : text.slice(text.indexOf('\n', end + 1) + 1).trim() }
}

/**
 * A front-matter line of an agent that manages a team, as it must read to start the team's members: `Agent` is taken out of
 * a `disallowedTools` list, and put in a `tools` list that lacks it. Other lines are as they were.
 */
function allowAgent(line: string): string {
  const m = /^(disallowedTools|tools):\s*(.*)$/.exec(line)
  if (!m) return line
  const items = m[2]!.replace(/^\[|\]$/g, '').split(',').map(x => x.trim()).filter(Boolean)
  if (m[1] === 'disallowedTools') {
    const rest = items.filter(x => x !== 'Agent' && !x.startsWith('Agent(') && x !== 'Task')
    return rest.length === items.length ? line : rest.length ? `disallowedTools: ${rest.join(', ')}` : ''
  }
  return items.some(x => x === 'Agent' || x.startsWith('Agent(') || x === 'Task') ? line : `tools: ${[...items, 'Agent'].join(', ')}`
}

/** An agent file with this name, description, model and prompt; the other settings of `old` kept as they were. */
function agentText(old: string | undefined, name: string, description: string, model: string, prompt: string, dispatches = false): string {
  const kept: string[] = []
  if (old?.startsWith('---')) {
    const end = old.indexOf('\n---', 3)
    let skipping = false
    for (const line of (end < 0 ? '' : old.slice(4, end)).split('\n')) {
      if (/^(name|description|model):/.test(line)) skipping = true
      else if (!/^\s/.test(line)) skipping = false
      const l = dispatches ? allowAgent(line) : line
      if (!skipping && l.trim() !== '') kept.push(l)
    }
  }
  const head = ['---', `name: ${name}`, `description: ${JSON.stringify(description)}`, ...(model !== 'inherit' ? [`model: ${model}`] : []), ...kept, '---']
  return `${head.join('\n')}\n\n${prompt.trim()}\n`
}

/** The agent files in a folder, by name. */
async function agentsIn($: Api, dir: string): Promise<{ name: string; file: string; model: string; description: string }[]> {
  const list = await $.fs.list(dir).catch(() => [])
  const out = []
  for (const f of list) {
    const name = f.name.replace(/\.md$/, '')
    if (f.kind !== 'file' || !f.name.endsWith('.md') || !NAME.test(name)) continue
    const text = String(await $.fs.read(`${dir}/${f.name}`).catch(() => ''))
    const { meta } = parseAgent(text)
    out.push({ name, file: `${dir}/${f.name}`, model: meta.model || 'inherit', description: meta.description ?? '' })
  }
  return out
}

/** Where agent files are: yours, the project's, this panel's own team, then the agentgraph plugin's (a name the panel has too is the panel's). */
const sources = (p: Paths) => [
  { kind: 'mine' as Kind, dir: `${p.config}/agents` },
  ...(p.cwd && p.cwd !== '/' ? [{ kind: 'project' as Kind, dir: `${p.cwd}/.claude/agents` }] : []),
  { kind: 'preset' as Kind, dir: p.own },
  ...(p.plugin ? [{ kind: 'preset' as Kind, dir: `${p.plugin}/claude/agents` }] : []),
]

async function refreshTaken($: Api) {
  const p = await where($)
  const names = await Promise.all(sources(p).map(s => agentsIn($, s.dir)))
  taken = [...new Set(names.flat().map(a => a.name))]
}

/** The file an agent on the canvas comes from. */
async function fileOf($: Api, n: GNode): Promise<string | undefined> {
  const p = await where($)
  const from = sources(p).filter(x => x.kind === n.kind)
  for (const s of from) if (await $.fs.exists(`${s.dir}/${n.agent}.md`).catch(() => false)) return `${s.dir}/${n.agent}.md`
  return from[0] ? `${from[0].dir}/${n.agent}.md` : undefined
}

// ---------------------------------------------------------------- graphs on disk

/** A seat of the team: an agent with its place in agentgraph's structure (group, pool, who a stuck one hands up to, when to use it). */
type Seat = { name: string; group: string; pool?: number; up?: string; when: string }
/**
 * The team a graph starts with: the advisers above the sun and a council under
 * it, each `at` its cells across and rows down from the sun; the councillors'
 * are their places in the senate round the council, where `orbitSpots` puts them. The agents that do
 * the work are not here: they join when the main chat starts one, or the person
 * brings one in.
 */
const TEAM: readonly (Seat & { at: readonly [number, number] })[] = [
  { name: 'explorer', group: 'understand', at: [-21, -9], when: 'Codebase search, mapping code, and library or API documentation lookups' },
  { name: 'researcher', group: 'understand', at: [0, -12], when: 'Judgment about papers, published techniques or public writeups; a bounded research question with sources' },
  { name: 'oracle', group: 'decide', at: [21, -9], when: 'Hard design, algorithm, mathematics and debugging questions when a wrong plan is costly; a cause two attempts could not find' },
  { name: 'council', group: 'council', at: [0, 11], when: "Only for high-stakes decisions, or when the person wants ideas from several angles: combines the councillors' answers into one view" },
  { name: 'councillor-haiku', group: 'council', at: [-6, 17], when: "A seat on the council: answers the council's question alone, arguing the strongest version of the idea" },
  { name: 'councillor-haiku-2', group: 'council', at: [0, 17], when: "A seat on the council: answers the council's question alone, looking for the risk" },
  { name: 'councillor-haiku-3', group: 'council', at: [6, 17], when: "A seat on the council: answers the council's question alone, looking for the practical route" },
]
/** The council the team starts with: its manager and the seats whose answers it combines. */
const COUNCIL = { id: 'team-council', name: 'council', lead: 'council', members: ['councillor-haiku', 'councillor-haiku-2', 'councillor-haiku-3'] } as const
/** The team's other agents, with their seats: none is on a new graph. One joins when the main chat starts it, or the person brings it in. */
const BENCH: readonly Seat[] = [
  { name: 'oracle-lite', group: 'decide', when: 'Moderately hard design, algorithm or performance questions, asked first; alongside oracle when two angles are worth having' },
  { name: 'implementer', group: 'build', pool: 3, up: 'oracle', when: 'Coding work: any change to code or files with a scope and a check to run; for big, cross-module or subtle work the main chat starts it with model opus' },
  { name: 'designer', group: 'build', when: 'Interface work: app UI, a new landing page, an audit of an existing interface' },
  { name: 'verifier', group: 'verify', when: 'One implementer pass inside a work/check loop, every round: reruns its evaluation and audits the change' },
  { name: 'reviewer', group: 'verify', when: 'The final gate, once after substantial or risky work: multi-file changes, core logic, security, data migrations' },
]
const SEATS = new Map<string, Seat>([...TEAM, ...BENCH].map(seat => [seat.name, seat]))
/** A planet that joined because the main chat started its agent: its id starts so, and a new session starts without it. */
const JOIN_ID = 's-'
/** Where a joining agent goes, in cells across and rows down from the sun: the first place that is free. */
const JOIN_SPOTS: readonly (readonly [number, number])[] = [[23, -1], [-23, -1], [23, 4], [-23, 4], [34, -5], [-34, -5], [34, 9], [-34, 9]]
/** Agents that are the session itself, so never planets: the main chat is the orchestrator. */
const NOT_PLANETS = new Set(['orchestrator'])

/** The groups of a team, in the order work passes through them; a graph's own come after. */
const GROUPS = ['understand', 'decide', 'council', 'build', 'verify'] as const
const groupsOf = (g: Graph, also?: string): string[] => {
  const used = [...new Set([...g.nodes.map(n => n.group), also].filter((v): v is string => !!v && GROUP.test(v)))]
  return [...GROUPS, ...used.filter(v => !(GROUPS as readonly string[]).includes(v)).sort()]
}

/**
 * An agent as a planet, without its id and place: the first file of that name
 * (yours, the project's, then the team's; or only the `kinds` given), with its
 * seat's settings when the team has a seat for it. None when no file has the name.
 */
async function planetOf($: Api, name: string, kinds?: readonly Kind[]): Promise<Omit<GNode, 'id' | 'x' | 'y'> | undefined> {
  if (!NAME.test(name)) return undefined
  const p = await where($)
  for (const src of sources(p)) {
    if (kinds && !kinds.includes(src.kind)) continue
    const text = await $.fs.read(`${src.dir}/${name}.md`).then(String).catch(() => '')
    if (text === '') continue
    const { meta } = parseAgent(text)
    const seat = src.kind === 'preset' ? SEATS.get(name) : undefined
    return {
      agent: name,
      model: isModel(meta.model) ? meta.model : 'inherit',
      kind: src.kind,
      ...(seat ? { group: seat.group, when: seat.when, ...(seat.pool ? { pool: seat.pool } : {}), ...(seat.up ? { up: seat.up } : {}) } : {}),
      ...(src.kind === 'preset' && OTHER_MODEL.test(meta.description ?? '') ? { warn: true } : {}),
    }
  }
  return undefined
}

/** A free place beside the sun for an agent that joins the graph. */
function joinSpot(g: Graph, name: string): { x: number; y: number } {
  const sun = g.nodes.find(isHub)
  const cx = sun?.x ?? HUB_HOME.x
  const cy = sun?.y ?? HUB_HOME.y
  const isTaken = (x: number, y: number) => g.nodes.some(n => Math.abs(n.x - x) < 14 && Math.abs(n.y - y) < NODE_ROWS)
  const [dx, dy] = JOIN_SPOTS.find(([x, y]) => !isTaken(cx + x, Math.max(MIN_Y, cy + y))) ?? JOIN_SPOTS[0]!
  return freeSpot(g, cx + dx, Math.max(MIN_Y, cy + dy), name)
}

/** The ops that put each seat of the starting team not yet on the canvas at its place by the sun, with its settings, then make the council of its seats. */
async function teamOps($: Api, g: Graph): Promise<Op[]> {
  const sun = g.nodes.find(isHub)
  const cx = sun?.x ?? HUB_HOME.x
  const cy = sun?.y ?? HUB_HOME.y
  const ops: Op[] = []
  let at = g
  for (const seat of TEAM) {
    if (at.nodes.some(n => n.agent === seat.name)) continue
    const planet = await planetOf($, seat.name, ['preset'])
    if (!planet) continue
    const spot = freeSpot(at, cx + seat.at[0], Math.max(MIN_Y, cy + seat.at[1]), seat.name)
    let id = `t-${seat.name}`
    while (at.nodes.some(n => n.id === id)) id = newId(at)
    const op: Op = { t: 'add', node: { id, x: spot.x, y: spot.y, ...planet } }
    ops.push(op)
    at = applyOp(at, op)
  }
  const idOf = (name: string) => at.nodes.find(n => n.agent === name)?.id
  const lead = idOf(COUNCIL.lead)
  const members = COUNCIL.members.map(idOf).filter((id): id is string => id !== undefined)
  const seated = new Set(at.teams.flatMap(t => [t.lead, ...t.members]))
  if (lead && members.length > 0 && !at.teams.some(t => t.id === COUNCIL.id) && ![lead, ...members].some(id => seated.has(id))) {
    const op = teamOp(at, { id: COUNCIL.id, name: COUNCIL.name, lead, members, text: '', kind: 'council' })
    ops.push(op)
    at = applyOp(at, op)
  }
  return ops
}

/**
 * The op that makes or changes a team. When a planet manages it and the change is
 * to who is in it or who manages it, its members go to their orbit round the
 * manager in the same step: one undo takes both back.
 */
function teamOp(g: Graph, team: Team): Op {
  const op: Op = { t: 'team', team }
  const old = g.teams.find(t => t.id === team.id)
  if (old && old.lead === team.lead && old.members.length === team.members.length && old.members.every(m => team.members.includes(m))) return op
  let at = applyOp(g, op)
  const ops: Op[] = [op]
  // A member that manages a team of its own (a sub-VP) takes that team round it again where it now sits, and so on down.
  const todo = [team]
  const seen = new Set<string>()
  while (todo.length) {
    const t = todo.shift()!
    if (seen.has(t.id)) continue
    seen.add(t.id)
    const cur = at.teams.find(u => u.id === t.id) ?? t
    const to = orbitSpots(at, cur).filter(spot => at.nodes.some(n => n.id === spot.id && (n.x !== spot.x || n.y !== spot.y)))
    if (to.length > 0) {
      const move: Op = { t: 'move', to }
      ops.push(move)
      at = applyOp(at, move)
    }
    for (const m of cur.members) for (const u of at.teams) if (u.lead === m && !seen.has(u.id)) todo.push(u)
  }
  return ops.length > 1 ? { t: 'batch', ops } : op
}

/** A graph with every team's members round their manager: one drawn before they circled it, or left with a member far off, is put right as it is read. */
function inOrbits(g: Graph): Graph {
  let at = g
  for (const team of g.teams) {
    if (isInOrbit(at, team)) continue
    const to = orbitSpots(at, team)
    if (to.length > 0) at = applyOp(at, { t: 'move', to })
  }
  return at
}

/** The graph a session with none starts with: the team round the sun, no lines. */
async function teamGraph($: Api): Promise<Graph> {
  let g = emptyGraph('Team')
  for (const op of await teamOps($, g)) g = applyOp(g, op)
  return g
}

/** What the three old implementers' seats said when a graph was saved, so the merged one can take the new seat's line. */
const OLD_WHEN: ReadonlySet<string> = new Set([
  'Engineer work by default: bounded, well-specified tasks with a clear scope and a check to run; a mechanical optimization',
  'Engineer work that is big or cross-module: changes across several files or modules, a lot of code reading, or design choices left open',
  'Subtle correctness, numerics or performance; large refactors; bugs that survived two attempts',
])

/**
 * A saved graph as it was read, with impl-openai, impl-claude and impl-hard made the one `implementer`: the first of them
 * (or an `implementer` already there) keeps its planet, the others go, and their lines, loops, paths and team seats move
 * to it. A line the merge turns into a loop on itself, or a second line between the same two planets, is dropped. In a path,
 * consecutive steps that land on one planet after the merge collapse into one step (a planet repeated in a row included),
 * a planet that comes back later in the path is kept, and a path left with fewer than two planets is dropped. Applied
 * before the graph is cleaned, so no line or team seat is lost to the clean-up; a graph with none of them is returned as it is.
 */
export function migrateImplementers(raw: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!isObj(raw) || !Array.isArray(raw.nodes)) return raw
  const isOld = (n: unknown): n is Record<string, unknown> => isObj(n) && typeof n.agent === 'string' && OLD_IMPL.has(n.agent)
  if (!raw.nodes.some(isOld)) return raw
  const seat = BENCH.find(b => b.name === IMPLEMENTER)
  const keeper = raw.nodes.find(n => isObj(n) && (n.agent === IMPLEMENTER || isOld(n))) as Record<string, unknown>
  const keeperId = keeper.id
  // Every old node's id, and the keeper's, becomes the keeper's.
  const to = new Map<unknown, unknown>()
  for (const n of raw.nodes) if (isObj(n) && (n.agent === IMPLEMENTER || isOld(n))) to.set(n.id, keeperId)
  const at = (id: unknown) => (to.has(id) ? to.get(id) : id)
  const nodes: unknown[] = []
  for (const n of raw.nodes) {
    if (!isObj(n)) nodes.push(n)
    else if (n === keeper) {
      const k: Record<string, unknown> = { ...n, agent: IMPLEMENTER }
      if (typeof k.up === 'string' && (OLD_IMPL.has(k.up) || k.up === IMPLEMENTER)) k.up = seat?.up
      if (typeof k.when === 'string' && OLD_WHEN.has(k.when)) k.when = seat?.when
      nodes.push(k)
    } else if (!to.has(n.id)) nodes.push(typeof n.up === 'string' && OLD_IMPL.has(n.up) ? { ...n, up: IMPLEMENTER } : n)
  }
  // Lines: each end moved, none from a planet to itself (unless it was one already), one for each pair of planets.
  const edgeAt = new Map<unknown, unknown>()
  const edges: unknown[] = []
  for (const e of Array.isArray(raw.edges) ? raw.edges : []) {
    if (!isObj(e)) {
      edges.push(e)
      continue
    }
    const moved = { ...e, from: at(e.from), to: at(e.to) }
    if (moved.from === moved.to && e.from !== e.to) continue
    const same = edges.find(d => isObj(d) && d.from === moved.from && d.to === moved.to)
    if (same && isObj(same)) edgeAt.set(e.id, same.id)
    else {
      edges.push(moved)
      edgeAt.set(e.id, e.id)
    }
  }
  // A loop is kept by the lines of its cycle: those lines moved with it, and it goes when one of them did.
  const loops: Record<string, unknown> = {}
  if (isObj(raw.loops))
    for (const [k, v] of Object.entries(raw.loops)) {
      const ids = k.split('+').map(id => (edgeAt.has(id) ? edgeAt.get(id) : undefined))
      if (ids.some(id => typeof id !== 'string')) continue
      const key = cycleKey([...new Set(ids as string[])])
      if (!(key in loops)) loops[key] = isObj(v) && typeof v.worker === 'string' ? { ...v, worker: at(v.worker) } : v
    }
  const teams = (Array.isArray(raw.teams) ? raw.teams : []).map(t => {
    if (!isObj(t)) return t
    const lead = at(t.lead)
    const members = (Array.isArray(t.members) ? t.members : []).map(at).filter((m, i, all) => m !== lead && all.indexOf(m) === i)
    return { ...t, lead, members }
  })
  // A path moves with its planets: consecutive steps that land on one planet after the merge collapse into one step (a planet
  // repeated in a row included, which cleanGraph would drop the path for); a planet that comes back later is kept; the path
  // stays only while two or more planets are left.
  const paths = (Array.isArray(raw.paths) ? raw.paths : []).flatMap(p => {
    if (!isObj(p) || !Array.isArray(p.nodes)) return [p]
    const steps = (p.nodes as unknown[]).filter((id, i, all) => i === 0 || at(id) !== at(all[i - 1])).map(at)
    return steps.length >= 2 ? [{ ...p, nodes: steps }] : []
  })
  return { ...raw, nodes, edges, loops, teams, paths }
}

function docOf($: Api, slug: string): Promise<Doc> {
  const p = paths!
  const file = graphFile(p, slug)
  let d = docs.get(file)
  if (!d) {
    const from = (path: string) => $.fs.read(path).then(t => cleanGraph(migrateImplementers(JSON.parse(String(t)) as unknown), slug))
    d = from(file)
      // A session with no graph of its own starts from the team.
      .catch(() => teamGraph($))
      .catch(() => emptyGraph('Team'))
      .then(graph => ({ slug, graph: inOrbits(graph), undo: [], redo: [], flows: {}, notes: [] }))
    docs.set(file, d)
  }
  return d
}

function save($: Api, d: Doc) {
  const file = graphFile(paths!, d.slug)
  const text = JSON.stringify(d.graph, null, 1)
  writes = writes
    .then(() => $.fs.write(file, text))
    .catch(() => undefined)
  return writes
}

/** A session's id as the name of its graph's file. */
const slugOfSession = (id: string) =>
  id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'session'

/**
 * The session's graph: one for each session, so a change in one chat never
 * redraws another's. Reads only (it is saved at its first change), so the pane
 * may call it while it draws.
 */
async function current($: Api): Promise<Doc> {
  await where($)
  ready ??= (async () => {
    await refreshTaken($)
    slugNow = slugOfSession(await idNow($))
  })()
  await ready
  return docOf($, slugNow)
}

// ---------------------------------------------------------------- changes, undo and sync

function commit(d: Doc, op: Op, retired?: Step['retired']): boolean {
  const inv = invertOp(d.graph, op)
  if (!inv) return false
  d.graph = applyOp(d.graph, op)
  d.undo.push({ op, inv, ...(retired ? { retired } : {}) })
  if (d.undo.length > UNDO_MAX) d.undo.shift()
  d.redo = []
  return true
}

const movedIds = (op: Op) => (op.t === 'move' ? op.to.map(t => t.id).sort().join(',') : '')

/**
 * A move of the same agents as the newest undo step, within MOVE_MERGE_MS of it
 * (arrow keys held down), joins that step: one undo takes the whole run back.
 * False when it is a step of its own.
 */
function mergeMove(d: Doc, op: Op, at: number): boolean {
  const last = d.undo[d.undo.length - 1]
  if (!lastMove || !last || last !== lastMove.step || d.redo.length > 0 || !Number.isFinite(at)) return false
  if (at - lastMove.at < 0 || at - lastMove.at > MOVE_MERGE_MS || movedIds(last.op) !== movedIds(op)) return false
  const after = applyOp(d.graph, op)
  if (after === d.graph) return false
  d.graph = after
  last.op = op
  lastMove.at = at
  return true
}

async function undo($: Api, d: Doc, back: boolean): Promise<boolean> {
  const step = (back ? d.undo : d.redo).pop()
  if (!step) return false
  lastMove = undefined
  d.graph = applyOp(d.graph, back ? step.inv : step.op)
  ;(back ? d.redo : d.undo).push(step)
  if (step.retired && back) await builder($, { op: 'agent-restore', record: step.retired.record })
  if (step.retired && !back) {
    const again = await retire($, step.retired.name)
    if (again) step.retired = again
  }
  if (step.retired) await refreshTaken($)
  return true
}

/** After any change: save now, sync in a moment. */
function changed($: Api, d: Doc) {
  void save($, d)
  // What Claude Code is told of the graph is made again at its next prompt.
  routing = undefined
  syncTimer?.cancel()
  const slug = d.slug
  syncTimer = $.clock.after(SYNC_MS, () => {
    syncTimer = undefined
    // A sync that outlives its session (a reload, a test's end) has nobody to tell.
    void sync($, slug).catch(() => undefined)
  })
}

/** Something outside the canvas changed the graph or the panel: draw the pane again. */
const bump = ($: Api, more: Partial<PanelUi> = {}) => update($, ui, u => ({ ...u, ...more, rev: u.rev + 1 }))
const say = ($: Api, note: string) => update($, ui, u => (u.note === note ? u : { ...u, note }))
/**
 * Draws the pane again after work a drawing started itself (a sheet reading its
 * data). A write made while a drawing is still out is refused, so it is tried
 * again a moment later, a few times.
 */
async function redraw($: Api, tries = 4): Promise<void> {
  try {
    await bump($)
  } catch {
    if (tries > 0) $.clock.after(REDRAW_MS, () => void redraw($, tries - 1))
  }
}

/**
 * The Python 3 commands to try for bin/ccbuild.py, each as the start of an argv, in order.
 * `AGENTGRAPH_PYTHON` wins when set, and is the only one tried: a path someone chose must not be quietly replaced.
 * Windows has `py -3` as its standard launcher (`python3` there is often the Store stub); on macOS and Linux the PATH
 * a desktop app starts with can lack Homebrew's folder, so its usual places are tried after `python3`.
 */
export function pythonCandidates(platform: string, env: { AGENTGRAPH_PYTHON?: string } = {}): string[][] {
  const chosen = (env.AGENTGRAPH_PYTHON ?? '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (chosen) return [[chosen]]
  if (platform === 'win32') return [['py', '-3'], ['python'], ['python3']]
  return [['python3'], ['/opt/homebrew/bin/python3'], ['/usr/local/bin/python3'], ['python']]
}

/** Windows when the environment says so (`OS=Windows_NT`) or the plugin sits at a drive letter; anything else is POSIX. */
export const platformOf = (os: string | undefined, root: string): string => (os === 'Windows_NT' || /^[A-Za-z]:[\\/]/.test(root) ? 'win32' : 'posix')

/** Whether a failed run is the engine stopping it at its time limit: that process may still be going, so no other Python is started on the same request. */
const timedOut = (e: unknown) => /time(?:d)?[ -]?out|ETIMEDOUT/i.test(e instanceof Error ? e.message : String(e))

/** Runs bin/ccbuild.py with one request; its answer, or `{ error }`. */
export async function builder($: Api, request: Record<string, unknown>, timeoutMs = 60000): Promise<Answer> {
  const p = await where($)
  const stdin = JSON.stringify({ ...request, cwd: p.cwd, config: p.config, ...(p.plugin ? { plugin: p.plugin } : {}) })
  const given = (await $.env.get('AGENTGRAPH_PYTHON').catch(() => undefined)) ?? ''
  const os = await $.env.get('OS').catch(() => undefined)
  const reasons: string[] = []
  for (const python of pythonCandidates(platformOf(os, $.plugin.root), { AGENTGRAPH_PYTHON: given })) {
    try {
      const ran = await $.process.run([...python, `${$.plugin.root}/bin/ccbuild.py`], { stdin, timeoutMs })
      if ((ran as { isTimedOut?: boolean; timedOut?: boolean }).isTimedOut === true || (ran as { timedOut?: boolean }).timedOut === true) throw new Error(`timed out after ${timeoutMs} ms`)
      let doc: Answer | undefined
      try {
        doc = JSON.parse(ran.stdout || '{}') as Answer
      } catch {
        doc = undefined
      }
      // Only an answer of ccbuild's own, with `ok` true or false, is final; anything else is a launcher that did not run it.
      if (doc !== undefined && typeof doc === 'object' && doc !== null && typeof doc.ok === 'boolean') {
        if (doc.ok === true) return doc
        const error = str(doc.error) || `ccbuild exited ${ran.exitCode}`
        await log($, [`ccbuild ${str(request.op)} failed: ${error}`])
        return { error }
      }
      reasons.push(`${python.join(' ')}: ${ran.stderr.trim().split('\n').pop() || `exited ${ran.exitCode} with no answer`}`)
    } catch (e) {
      const said = e instanceof Error ? e.message : String(e)
      if (timedOut(e)) {
        // It may still be running (a loop start, a sync): asking another Python would do the work twice.
        const error = `ccbuild ${str(request.op)} took longer than the time allowed (${said})`
        await log($, [error])
        return { error }
      }
      reasons.push(`${python.join(' ')}: ${said}`)
    }
  }
  const why = given.trim() ? `AGENTGRAPH_PYTHON did not run ccbuild (${reasons.join('; ')})` : `Python 3 was not found (${reasons.join('; ')})`
  await log($, [`ccbuild ${str(request.op)} failed: ${why}`])
  return { error: why }
}

async function sync($: Api, slug: string): Promise<Record<string, string> | undefined> {
  const p = await where($)
  const d = await docOf($, slug)
  // The team's structure folder is written either way; flows and loops only where the agentgraph plugin runs them.
  const got = await builder($, { op: 'sync', structure: structureOf(p, slug), graph: d.graph })
  if (got.error !== undefined) {
    await update($, ui, u => ({ ...u, sync: `Sync failed: ${got.error!.slice(0, 160)}`, isSyncFailed: true }))
    return undefined
  }
  if (got.plugin === false) {
    d.flows = {}
    await update($, ui, u => (u.sync === 'Saved' && !u.isSyncFailed ? u : { ...u, sync: 'Saved', isSyncFailed: false }))
    return undefined
  }
  d.flows = (got.flows as Record<string, string>) ?? {}
  d.notes = Array.isArray(got.notes) ? got.notes.filter((n): n is string => typeof n === 'string').slice(0, 20) : []
  const drafts = Array.isArray(got.skipped) ? got.skipped.length : 0
  const text = drafts ? `Synced · ${drafts} unsaved agent${drafts > 1 ? 's' : ''} left out` : 'Synced'
  await update($, ui, u => (u.sync === text && !u.isSyncFailed ? u : { ...u, sync: text, isSyncFailed: false }))
  return d.flows
}

async function retire($: Api, name: string): Promise<Step['retired']> {
  const got = await builder($, { op: 'agent-remove', name })
  return got.error === undefined && typeof got.record === 'string' ? { record: got.record, name } : undefined
}

// ---------------------------------------------------------------- what the sheets do

const nodeOf = (d: Doc, id: string) => d.graph.nodes.find(n => n.id === id)
/** A node's name as people read it: the agent's, or Claude Code for the sun. */
const who = (d: Doc, id: string) => {
  const n = nodeOf(d, id)
  return !n ? '?' : isHub(n) ? HUB_NAME : n.agent
}
const newId = (g: Graph) => {
  let id = ''
  do id = `n-h-${++hostIds}`
  while (g.nodes.some(n => n.id === id))
  return id
}
const newEdgeId = (g: Graph) => {
  let id = ''
  do id = `e-h-${++hostIds}`
  while (g.edges.some(e => e.id === id))
  return id
}

/** Draws the lines that make a loop through `n` (on itself, or with `peer` and back), then opens that loop's sheet. */
async function makeLoop($: Api, n: string, peer?: string) {
  const d = await current($)
  const g = d.graph
  const want: [string, string][] = peer ? [[n, peer], [peer, n]] : [[n, n]]
  const ops: Op[] = []
  let at = g
  for (const [from, to] of want) {
    if (at.edges.some(e => e.from === from && e.to === to)) continue
    const edge = { id: newEdgeId(at), from, to, text: '' }
    ops.push({ t: 'connect', edge })
    at = { ...at, edges: [...at.edges, edge] }
  }
  const ids = new Set(peer ? [n, peer] : [n])
  const c = cycles(at).find(x => x.nodes.length === ids.size && x.nodes.every(id => ids.has(id)))
  if (ops.length) await edit($, ops.length === 1 ? ops[0]! : { t: 'batch', ops }, c ? { sel: { kind: 'loop', ids: [c.key] }, sheet: 'details' } : {})
  else if (c) await bump($, { sel: { kind: 'loop', ids: [c.key] }, sheet: 'details' })
  if (c) await say($, peer ? `Review loop: ${who(d, n)} works, ${who(d, peer)} judges. Set a goal and a check, or build it from blocks.` : `Work loop on ${who(d, n)}: it works, then the check runs, until the check passes.`)
}

/** `base-N`, from N = `from`, that no agent on the canvas and no agent file has; as agentgraph's own view names one. */
function freeName(d: Doc, base: string, from: number): string {
  const used = new Set([...d.graph.nodes.map(n => n.agent), ...taken])
  const stem = base.slice(0, 58)
  for (let i = from; ; i++) if (!used.has(`${stem}-${i}`)) return `${stem}-${i}`
}

/** Puts a draft on the canvas with its fields filled in, picks it and opens its details. */
async function addDraft($: Api, f: Fields, note: string) {
  const d = await current($)
  const name = f.name!
  const spot = freeSpot(d.graph, shown.x0 + 6, shown.y0 + 1, name, shown)
  const id = newId(d.graph)
  fields.set(`node:${id}:${name}`, { ...f })
  commit(d, { t: 'add', node: { id, agent: name, x: spot.x, y: spot.y, model: isModel(f.model) ? f.model : 'sonnet', kind: 'draft' } })
  changed($, d)
  const u = await read($, ui)
  await bump($, { sel: { kind: 'node', ids: [id] }, pick: { id, n: u.pick.n + 1 }, sheet: 'details', note })
}

const addBlank = async ($: Api) => {
  const d = await current($)
  const name = nextAgentName(d.graph, taken)
  await addDraft($, { name, model: 'sonnet', description: '', prompt: '' }, `Added ${name}: name it, pick its model, and Save.`)
}

const addVerifier = async ($: Api) => {
  const d = await current($)
  const name = freeName(d, 'verifier', 2)
  await addDraft($, { name, model: 'opus', description: VERIFIER_DESCRIPTION, prompt: VERIFIER_PROMPT, base: VERIFIER_BASE }, `Added ${name}, a verifier that may not write: Save writes its file.`)
}

/** Models a new council seat tries first, in this order: the first one no seat of the council is on yet. */
const SEAT_MODELS = ['opus', 'sonnet', 'haiku', 'fable'] as const
/** What a member's name should be when its model is `model`: its own when the person named it, else the one `memberName` makes (`councillor-MODEL`, `implementer-MODEL`). */
function seatNameFor(d: Doc, id: string, name: string, model: Model): string {
  const prefix = memberPrefix(name)
  if (!prefix) return name
  const used = [...d.graph.nodes.filter(o => !isHub(o) && o.id !== id).map(o => o.agent), ...taken]
  return memberName(prefix, model, used, name)
}

/** A new draft `node` that joins the team `t`, with its fields filled in, picked and open on its card; one undo step. */
async function addToTeam($: Api, d: Doc, t: Team, node: GNode, f: Fields, note: string) {
  fields.set(`node:${node.id}:${node.agent}`, f)
  const add: Op = { t: 'add', node }
  const next = teamOp(applyOp(d.graph, add), { ...t, members: [...t.members, node.id] })
  const u = await read($, ui)
  await edit($, { t: 'batch', ops: [add, ...(next.t === 'batch' ? next.ops : [next])] }, { sel: { kind: 'node', ids: [node.id] }, pick: { id: node.id, n: u.pick.n + 1 }, sheet: 'details', note })
}

/** Where a new member of `t` goes: beside its manager, or in the view when the main chat manages it. */
function memberSpot(d: Doc, t: Team, name: string) {
  const lead = t.lead !== HUB ? nodeOf(d, t.lead) : undefined
  return lead ? freeSpot(d.graph, lead.x + 14, lead.y + NODE_ROWS + 2, name) : freeSpot(d.graph, shown.x0 + 6, shown.y0 + 1, name, shown)
}

/** One click: a new draft seat on the council `teamId`, on the first model the council lacks, named for it, in the team and open on its card. */
async function addSeat($: Api, teamId: string) {
  const d = await current($)
  const t = d.graph.teams.find(x => x.id === teamId)
  if (!t || t.kind !== 'council') return say($, 'That council is gone.')
  const seated = new Set(t.members.map(m => nodeOf(d, m)?.model))
  const model: Model = SEAT_MODELS.find(m => !seated.has(m)) ?? 'sonnet'
  const name = councillorName(model, [...d.graph.nodes.filter(n => !isHub(n)).map(n => n.agent), ...taken])
  const spot = memberSpot(d, t, name)
  const node: GNode = { id: newId(d.graph), agent: name, x: spot.x, y: spot.y, model, kind: 'draft', group: 'council' }
  await addToTeam($, d, t, node, { name, model, description: COUNCIL_SEAT_DESCRIPTION, prompt: COUNCIL_SEAT_PROMPT }, `Added ${name} to the council: pick its model (its name follows) and Save.`)
}

/**
 * One click: a new draft member of the workforce `teamId`, implementer-style, on sonnet and named for its model
 * (`implementer-sonnet`, then `-2`, `-3`), in the team and open on its card. Its manager starts it, as a session per part.
 */
async function addMember($: Api, teamId: string) {
  const d = await current($)
  const t = d.graph.teams.find(x => x.id === teamId)
  if (!t || (t.kind ?? 'workforce') !== 'workforce') return say($, 'That workforce is gone.')
  const { node, f } = memberDraft(d, t)
  await addToTeam($, d, t, node, f, `Added ${node.agent} to ${t.name}: pick its model (its name follows) and Save.`)
}

/** A new draft member for the workforce `t` (implementer-style, on sonnet, named for its model), and the fields its card starts with. */
function memberDraft(d: Doc, t: Team): { node: GNode; f: Fields } {
  const model: Model = MEMBER_MODEL
  const name = memberName(MEMBER_PREFIX, model, [...d.graph.nodes.filter(n => !isHub(n)).map(n => n.agent), ...taken])
  const spot = memberSpot(d, t, name)
  const group = t.lead !== HUB ? nodeOf(d, t.lead)?.group : undefined
  const node: GNode = { id: newId(d.graph), agent: name, x: spot.x, y: spot.y, model, kind: 'draft', ...(group ? { group } : {}) }
  return { node, f: { name, model, description: WORKFORCE_MEMBER_DESCRIPTION, prompt: WORKFORCE_MEMBER_PROMPT, base: WORKFORCE_MEMBER_BASE } }
}

/**
 * One click: the agent `id` leads a new workforce. A team here is a manager and at least one member (as Claude's own
 * team call asks), so it starts with one draft member, implementer-style; both are made in one undo step and the team's
 * sheet opens, its + Add member one press away.
 */
async function makeGroupLead($: Api, id: string) {
  const d = await current($)
  const n = nodeOf(d, id)
  if (!n || isHub(n)) return say($, 'That agent is gone.')
  if (d.graph.teams.some(t => t.lead === id)) return say($, `${n.agent} already leads a team.`)
  let i = d.graph.teams.length + 1
  while (d.graph.teams.some(t => t.id === `t-${i}`)) i++
  let j = i
  while (d.graph.teams.some(t => t.name === `team-${j}`)) j++
  const t: Team = { id: `t-${i}`, name: `team-${j}`, lead: id, members: [], text: '', kind: 'workforce' }
  if (teamLoops(d.graph.teams, t)) return say($, `${n.agent} cannot lead a team here.`)
  const { node, f } = memberDraft(d, t)
  fields.set(`node:${node.id}:${node.agent}`, f)
  const add: Op = { t: 'add', node }
  const next = teamOp(applyOp(d.graph, add), { ...t, members: [node.id] })
  await edit($, { t: 'batch', ops: [add, ...(next.t === 'batch' ? next.ops : [next])] }, { sel: { kind: 'team', ids: [t.id] }, sheet: 'details', note: `${n.agent} now leads ${t.name}, with ${node.agent}: add more members, or pick its model and Save.` })
}

/** A draft that starts as a copy of an agent on the canvas (`node:ID`) or of one of your agent files (`file:NAME`). */
async function addCopy($: Api, source: string) {
  const d = await current($)
  const p = await where($)
  let from: { agent: string; model: string; description: string; prompt: string; base?: string } | undefined
  if (source.startsWith('node:')) {
    const n = nodeOf(d, source.slice(5))
    if (n && !isHub(n)) {
      const f = await fieldsOf($, d, n)
      const file = n.kind === 'draft' ? undefined : await fileOf($, n)
      const text = file ? String(await $.fs.read(file).catch(() => '')) : (f.base ?? '')
      from = { agent: n.agent, model: f.model ?? n.model, description: f.description ?? '', prompt: f.prompt ?? '', ...(text ? { base: text } : {}) }
    }
  } else if (source.startsWith('file:') && NAME.test(source.slice(5))) {
    const text = await $.fs.read(`${p.config}/agents/${source.slice(5)}.md`).then(String).catch(() => '')
    if (text) {
      const { meta, body } = parseAgent(text)
      from = { agent: source.slice(5), model: isModel(meta.model) ? meta.model : 'inherit', description: meta.description ?? '', prompt: body, base: text }
    }
  }
  if (!from) return say($, 'That agent is gone, so there is nothing to copy.')
  const name = freeName(d, from.agent, 2)
  await addDraft(
    $,
    { name, model: isModel(from.model) ? from.model : 'inherit', description: from.description, prompt: from.prompt || `You are ${name}, a copy of ${from.agent}.`, ...(from.base ? { base: from.base } : {}) },
    `Added ${name}, a copy of ${from.agent}: Save writes its file.`,
  )
}

/** Puts agents from files on the canvas, at free places: yours and the project's, or the agentgraph plugin's. */
async function addAgents($: Api, which: 'add-mine' | 'import') {
  const d = await current($)
  const p = await where($)
  const from = sources(p).filter(s => (which === 'import' ? s.kind === 'preset' : s.kind !== 'preset'))
  // The starting team goes to its own places by the sun, with its groups; any other preset agent in rows. The bench stays off: Bring in adds one.
  const ops: Op[] = which === 'import' ? await teamOps($, d.graph) : []
  let g = d.graph
  for (const op of ops) g = applyOp(g, op)
  let i = g.nodes.filter(n => !isHub(n)).length
  // In rows across the view, under the sun when it is in view, as in agentgraph's own layout.
  const sun = g.nodes.find(isHub)
  const top = sun && sun.y >= shown.y0 && sun.y < shown.y1 ? sun.y + NODE_ROWS : shown.y0 + 1
  const across = Math.max(1, Math.floor((shown.x1 - shown.x0 - 4) / 14))
  for (const s of from) {
    for (const a of await agentsIn($, s.dir)) {
      if (g.nodes.some(n => n.agent === a.name) || NOT_PLANETS.has(a.name) || (which === 'import' && SEATS.has(a.name))) continue
      const spot = freeSpot(g, shown.x0 + 8 + (i % across) * 14, top + Math.floor(i / across) * 5, a.name)
      i++
      const id = newId(g)
      const op: Op = { t: 'add', node: { id, agent: a.name, x: spot.x, y: spot.y, model: a.model, kind: s.kind, ...(s.kind === 'preset' && OTHER_MODEL.test(a.description) ? { warn: true } : {}) } }
      ops.push(op)
      g = applyOp(g, op)
    }
  }
  await refreshTaken($)
  if (ops.length === 0) return bump($, { sheet: 'none', note: which === 'import' ? 'The starting team is on the canvas already. Bring in adds one of the others.' : `No agent files to add: none in ${p.config}/agents${p.cwd ? ' or this project' : ''}.` })
  commit(d, { t: 'batch', ops })
  changed($, d)
  await bump($, { sheet: 'none', note: `Added ${plural(ops.filter(op => op.t === 'add').length, 'agent')}. Drag from the right of one planet to another to connect them.` })
}

/** Puts one agent of the team's bench on the canvas beside the sun, with its seat's settings. */
async function bringIn($: Api, name: string) {
  const d = await current($)
  if (d.graph.nodes.some(n => n.agent === name)) return say($, `${name} is on the canvas already.`)
  const planet = await planetOf($, name)
  if (!planet) return say($, `There is no agent file called ${name}.`)
  const spot = joinSpot(d.graph, name)
  const id = newId(d.graph)
  const u = await read($, ui)
  await edit($, { t: 'add', node: { id, x: spot.x, y: spot.y, ...planet } }, { sel: { kind: 'node', ids: [id] }, pick: { id, n: u.pick.n + 1 }, sheet: 'none', note: `Brought in ${name}.` })
}

/**
 * An agent the main chat started that is not on the canvas joins it beside the
 * sun, for this session: no undo step, as nobody drew it. Only an agent with a
 * file joins; Claude Code's built-in types have no role in the team.
 */
async function join($: Api, type: string): Promise<boolean> {
  const name = shortType(type)
  if (!NAME.test(name) || NOT_PLANETS.has(name)) return false
  const d = await current($)
  if (d.graph.nodes.some(n => n.agent === name)) return false
  const planet = await planetOf($, name)
  if (!planet) return false
  const spot = joinSpot(d.graph, name)
  let id = `${JOIN_ID}${name}`.slice(0, 48)
  while (d.graph.nodes.some(n => n.id === id)) id = newId(d.graph)
  const after = applyOp(d.graph, { t: 'add', node: { id, x: spot.x, y: spot.y, ...planet } })
  if (after === d.graph) return false
  d.graph = after
  lastMove = undefined
  changed($, d)
  await say($, `${name} joined the graph: the main chat started it.`)
  return true
}

/** Rings around the sun, in cells across and rows down: how many planets each holds. */
const MAP_RINGS = [
  { rx: 22, ry: 9, holds: 6 },
  { rx: 36, ry: 15, holds: 10 },
  { rx: 50, ry: 21, holds: 14 },
  { rx: 64, ry: 27, holds: 18 },
  { rx: 78, ry: 33, holds: 24 },
] as const
const REPORTS = 'reports back'

/**
 * The whole setup on the canvas, as one undo step: every agent file there is
 * (yours, the project's and agentgraph's preset) in rings around the sun, and
 * a line to the sun from each agent with no line of its own, as each reports
 * back to Claude Code. Says what it did, and answers how many of each.
 */
async function mapSystem($: Api): Promise<{ added: number; linked: number }> {
  const d = await current($)
  const p = await where($)
  await refreshTaken($)
  const sun = d.graph.nodes.find(isHub)
  const ops: Op[] = await teamOps($, d.graph)
  let g = d.graph
  for (const op of ops) g = applyOp(g, op)
  const seated = ops.filter(op => op.t === 'add').length
  const fresh: { name: string; model: string; kind: Kind; warn: boolean; seat?: Seat }[] = []
  for (const s of sources(p)) for (const a of await agentsIn($, s.dir)) {
    if (g.nodes.some(n => n.agent === a.name) || fresh.some(f => f.name === a.name) || NOT_PLANETS.has(a.name)) continue
    const seat = s.kind === 'preset' ? SEATS.get(a.name) : undefined
    fresh.push({ name: a.name, model: isModel(a.model) ? a.model : 'inherit', kind: s.kind, warn: s.kind === 'preset' && OTHER_MODEL.test(a.description), ...(seat ? { seat } : {}) })
  }
  const cx = sun?.x ?? shown.x0 + Math.round((shown.x1 - shown.x0) / 2)
  const cy = sun?.y ?? shown.y0 + 6
  let i = 0
  for (const [k, ring] of MAP_RINGS.entries()) {
    const here = fresh.slice(i, i + (k === MAP_RINGS.length - 1 ? fresh.length : ring.holds))
    here.forEach((a, j) => {
      const t = -Math.PI / 2 + (2 * Math.PI * j) / here.length + k * 0.4
      const spot = freeSpot(g, cx + ring.rx * Math.cos(t), cy + ring.ry * Math.sin(t), a.name)
      const st = a.seat
      const op: Op = { t: 'add', node: { id: newId(g), agent: a.name, x: spot.x, y: spot.y, model: a.model, kind: a.kind, ...(a.warn ? { warn: true } : {}), ...(st ? { group: st.group, when: st.when, ...(st.pool ? { pool: st.pool } : {}), ...(st.up ? { up: st.up } : {}) } : {}) } }
      ops.push(op)
      g = applyOp(g, op)
    })
    i += here.length
    if (i >= fresh.length) break
  }
  let linked = 0
  if (sun) {
    for (const n of g.nodes) {
      if (isHub(n) || g.edges.some(e => e.from === n.id || e.to === n.id)) continue
      const op: Op = { t: 'connect', edge: { id: newEdgeId(g), from: n.id, to: sun.id, text: REPORTS } }
      ops.push(op)
      g = applyOp(g, op)
      linked++
    }
  }
  const added = fresh.length + seated
  if (ops.length === 0) {
    await bump($, { sheet: 'none', note: 'Your whole setup is on the canvas already: every agent file, each with a line.' })
    return { added, linked }
  }
  commit(d, { t: 'batch', ops })
  changed($, d)
  const said = [added && `${plural(added, 'agent')} from your files`, linked && `${plural(linked, 'line')} to ${HUB_NAME}`].filter(Boolean).join(' and ')
  await bump($, { sel: NO_SEL, sheet: 'none', note: `Mapped your setup: ${said}. Drag from the right of a planet to another to connect them, or back for a loop; undo takes it all back.` })
  return { added, linked }
}

async function fieldsOf($: Api, d: Doc, n: GNode): Promise<Fields> {
  const key = `node:${n.id}:${n.agent}`
  // A team or project agent cannot be edited here, so it is read from its file each time: the card says what the file says now.
  const isReadOnly = n.kind === 'preset' || n.kind === 'project'
  let f = fields.get(key)
  if (f && !isReadOnly) return f
  f = { name: n.agent, model: isModel(n.model) ? n.model : 'inherit', description: '', prompt: '' }
  const file = n.kind === 'draft' ? undefined : await fileOf($, n)
  if (file) {
    const { meta, body } = parseAgent(String(await $.fs.read(file).catch(() => '')))
    f = { ...f, description: meta.description ?? '', prompt: body }
    // Its model is the file's, not the one the graph noted when it joined.
    if (isReadOnly) f.model = isModel(meta.model) ? meta.model : 'inherit'
  }
  fields.set(key, f)
  return f
}

/**
 * A team or project agent's stored model, brought to what its file says now (`model`): the graph noted the model when the
 * agent joined, and the file may have changed since. Not an undo step: nothing the person did is taken back by undo.
 */
function followFile($: Api, d: Doc, n: GNode, model: string) {
  if (n.model === model || !isModel(model)) return
  d.graph = applyOp(d.graph, { t: 'node', id: n.id, model })
  changed($, d)
  void redraw($)
}

async function saveAgent($: Api, id: string) {
  const d = await current($)
  const p = await where($)
  const n = nodeOf(d, id)
  if (!n || isHub(n) || n.kind === 'preset' || n.kind === 'project') return
  const f = await fieldsOf($, d, n)
  const name = f.name!.trim()
  if (!NAME.test(name)) return say($, 'A name is lowercase letters, digits and -, starting with a letter (planner, code-review).')
  if (!isModel(f.model)) return say($, `Pick a model: ${MODELS.join(', ')}.`)
  if (name !== n.agent && (taken.includes(name) || d.graph.nodes.some(m => m.agent === name))) return say($, `There is an agent called ${name} already.`)
  const file = `${p.config}/agents/${name}.md`
  const oldFile = n.kind === 'mine' ? `${p.config}/agents/${n.agent}.md` : undefined
  // A draft keeps the settings of what it was made from: the verifier's, or the copied agent's.
  const old = oldFile ? String(await $.fs.read(oldFile).catch(() => '')) : f.base
  const description = f.description!.trim().replace(/\s+/g, ' ') || `${name}: an agent drawn in the agent graph.`
  try {
    // An agent that manages a team starts its members, so its file never denies it the Agent tool.
    const manages = d.graph.teams.some(t => t.lead === id)
    await $.fs.write(file, agentText(old || undefined, name, description, f.model, f.prompt || `You are ${name}.`, manages))
  } catch (e) {
    return say($, `Could not write ${file}: ${e instanceof Error ? e.message : String(e)}`)
  }
  const retired = oldFile && name !== n.agent ? await retire($, n.agent) : undefined
  commit(d, { t: 'node', id, agent: name, model: f.model, kind: 'mine' }, retired)
  fields.delete(`node:${n.id}:${n.agent}`)
  taken = [...new Set([...taken, name])]
  changed($, d)
  await bump($, { note: `Saved ${tilde(p, file)}.` })
}

async function removeFile($: Api, id: string) {
  const d = await current($)
  const n = nodeOf(d, id)
  if (!n || n.kind !== 'mine') return
  const retired = await retire($, n.agent)
  if (!retired) return say($, `Could not move ${n.agent}.md aside, so it is still there.`)
  commit(d, { t: 'del', nodes: [id], edges: [] }, retired)
  await refreshTaken($)
  changed($, d)
  await bump($, { sel: NO_SEL, sheet: 'none', note: `Moved ${n.agent}.md to agentgraph-panel/removed. Undo brings it back.` })
}

/** Applies an op made by a sheet, as one undo step. */
async function edit($: Api, op: Op, more: Partial<PanelUi> = {}) {
  const d = await current($)
  if (commit(d, op)) changed($, d)
  await bump($, more)
}

/** Draws the canvas again after it stopped. */
async function restart($: Api) {
  retryTimer?.cancel()
  retryTimer = undefined
  await update($, ui, u => (u.fault === '' ? u : { ...u, fault: '' }))
  $.ui.invalidate('ui.render')
}

/** Picks an agent on the canvas too, as a click on it would. */
async function pickNode($: Api, id: string) {
  const u = await read($, ui)
  await bump($, { sel: { kind: 'node', ids: [id] }, pick: { id, n: u.pick.n + 1 } })
}

// ---------------------------------------------------------------- loops

const loopOf = (d: Doc, key: string) => ({ ...DEFAULT_LOOP, ...d.graph.loops[key] })

/** A file the worker must write, as agentgraph takes one: a relative path in the project, on one line. */
const isFile = (f: string) =>
  f.length <= 200 && !/[\0-\x1f\\]/.test(f) && !/^[/~]/.test(f) && !/^[A-Za-z]:/.test(f) && f.split('/').every(part => part !== '' && part !== '.' && part !== '..')

/** The loop's settings as the sheet shows them now (saved, then typed over), and what is wrong with them. */
function loopDraft(d: Doc, c: Cycle): { cfg: LoopCfg; why: string } {
  const f = fields.get(`loop:${c.key}`) ?? {}
  const cfg: LoopCfg = { ...loopOf(d, c.key) }
  let why = ''
  const bad = (w: string) => void (why ||= w)
  const num = (k: string, lo: number, hi: number, whole: boolean, rule: string): number | undefined => {
    const raw = f[k]
    if (raw === undefined) return undefined
    const t = raw.trim()
    if (t === '' && lo === 0) return 0
    const v = Number(t)
    if (t === '' || !Number.isFinite(v) || v < lo || v > hi || (whole && !Number.isInteger(v))) return void bad(rule)
    return v
  }
  if (f.goal !== undefined) cfg.goal = f.goal
  if (cfg.goal.length > GOAL_CHARS) bad(`Too long: the goal is ${thousands(cfg.goal.length)} of ${thousands(GOAL_CHARS)} characters.`)
  if (f.check !== undefined) cfg.check = f.check.trim()
  if (cfg.check.length > 500) bad('The check is a command of at most 500 characters.')
  cfg.attempts = num('attempts', 1, 50, true, 'Attempts: a whole number from 1 to 50.') ?? cfg.attempts
  cfg.maxCost = num('cost', 0.01, 10000, false, 'Most $: an amount from 0.01 to 10,000.') ?? cfg.maxCost
  cfg.attemptSeconds = num('attemptSeconds', 0, 86400, true, 'Seconds per attempt: a whole number up to 86,400; 0 or empty for no limit.') ?? cfg.attemptSeconds
  cfg.seconds = num('seconds', 0, 604800, true, 'Seconds in total: a whole number up to 604,800; 0 or empty for no limit.') ?? cfg.seconds
  if (f.session !== undefined) cfg.session = f.session === 'fresh' ? 'fresh' : 'same'
  if (f.worker !== undefined && c.nodes.includes(f.worker)) cfg.worker = f.worker
  if (f.files !== undefined) {
    const list = [...new Set(f.files.split('\n').map(x => x.trim()).filter(Boolean))]
    const wrong = list.find(x => !isFile(x))
    if (wrong !== undefined) bad(`${clip(wrong, 60)} is not a file in the project: write a relative path, without .. or ~.`)
    if (list.length > FILES_MAX) bad(`At most ${FILES_MAX} files.`)
    cfg.files = list
  }
  if (f.approval !== undefined) cfg.approval = f.approval === '1'
  if (f.allowAsks !== undefined) cfg.allowAsks = f.allowAsks === '1'
  return { cfg, why }
}

/** Saves what the loop's sheet holds; false (with the reason said) when a field is not right. */
async function saveLoop($: Api, key: string, quiet = false): Promise<boolean> {
  const d = await current($)
  const c = cycles(d.graph).find(x => x.key === key)
  if (!c) {
    await say($, 'That loop is gone.')
    return false
  }
  const { cfg, why } = loopDraft(d, c)
  if (why) {
    await say($, why)
    return false
  }
  fields.delete(`loop:${key}`)
  await edit($, { t: 'loop', key, cfg: cleanLoop(cfg) }, quiet ? {} : { note: `Saved the settings of loop ${c.n}.` })
  return true
}

/** Why a loop cannot run now, or '' when it can. */
function cannotRun(p: Paths, d: Doc, c: Cycle, cfg: LoopCfg): string {
  if (!p.plugin) return 'Run is off: it needs the agentgraph plugin, which is not installed.'
  if (!p.cwd || p.cwd === '/') return 'Run is off: this session has no project folder to run in.'
  if (c.nodes.some(id => nodeOf(d, id)?.kind === 'draft')) return 'Save every agent in the loop first: a draft has no file to run.'
  if (c.nodes.length === 1 && !cfg.check.trim()) return 'A loop on one agent needs a check command: it decides when the work is done.'
  if (!cfg.goal.trim()) return 'Write the goal: what this run is for.'
  return ''
}

/** Starts a run of a loop: with its saved settings (what the sheet holds is saved first), or, as a trial, with what the sheet holds, once. */
async function runLoop($: Api, key: string, trial = false) {
  const d = await current($)
  const p = await where($)
  const found = cycles(d.graph).find(x => x.key === key)
  if (!found) return say($, 'That loop is gone.')
  let cfg: LoopCfg
  if (trial) {
    const got = loopDraft(d, found)
    if (got.why) return say($, got.why)
    cfg = cleanLoop(got.cfg)
  } else {
    if (!(await saveLoop($, key, true))) return
    cfg = loopOf(d, key)
  }
  const c = cycles(d.graph).find(x => x.key === key) ?? found
  const why = cannotRun(p, d, c, cfg)
  if (why) return say($, why)
  syncTimer?.cancel()
  await say($, 'Syncing, then starting the run…')
  const flows = await sync($, d.slug)
  const flow = flows?.[key]
  if (!flow) return say($, 'The loop could not be synced to agentgraph, so it was not started.')
  const got = await builder($, { op: 'loop-start', structure: structureOf(p, d.slug), flow, goal: cfg.goal, ...(trial ? { trial: cfg } : {}) })
  if (got.error !== undefined) return say($, `Not started: ${got.error}`)
  const run = (got.run ?? {}) as Record<string, unknown>
  const row: RunRow = {
    id: str(run.id),
    key,
    slug: d.slug,
    flow,
    status: str(run.status) || 'queued',
    attempt: 0,
    limit: cfg.attempts,
    cost: -1,
    seconds: 0,
    costs: {},
    phase: '',
    asking: '',
    question: '',
    isSentBack: false,
    isTrial: trial,
    needsChoice: false,
    reason: '',
  }
  await update($, runs, r => ({ list: [row, ...r.list.filter(x => x.id !== row.id)].slice(0, RUNS_KEPT) }))
  await bump($, { sheet: 'runs', note: trial ? `Started a trial run ${row.id}: the saved loop is not changed.` : `Started run ${row.id} through Claude Code.` })
  pollTimer ??= $.clock.every(POLL_MS, () => void poll($).catch(() => undefined))
}

const num0 = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
const STATUSES = new Set(['running', 'completed', 'error'])
/** What the builder says a run's turn is doing, as steps the canvas draws: newest first. Anything else is nothing. */
function doingOf(v: unknown): RunRow['doing'] {
  if (typeof v !== 'object' || v === null) return undefined
  const { agent, calls } = v as { agent?: unknown; calls?: unknown }
  if (typeof agent !== 'string' || !NAME.test(agent) || !Array.isArray(calls)) return undefined
  const steps: LiveStep[] = []
  for (const c of calls.slice(-6).reverse()) {
    if (typeof c !== 'object' || c === null) continue
    const { tool, input, status } = c as { tool?: unknown; input?: unknown; status?: unknown }
    if (typeof tool !== 'string' || !tool) continue
    const fields = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
    steps.push({ ...stepOf(tool, fields), status: typeof status === 'string' && STATUSES.has(status) ? (status as LiveStep['status']) : 'running' })
  }
  return { agent, steps }
}

async function poll($: Api) {
  const p = await where($)
  const list = (await read($, runs)).list
  const live = list.filter(r => ACTIVE.has(r.status))
  if (live.length === 0) {
    pollTimer?.cancel()
    pollTimer = undefined
    return
  }
  for (const r of live) {
    const got = await builder($, { op: 'loop-status', structure: structureOf(p, r.slug), run: r.id }, 20000)
    if (got.error !== undefined) continue
    const s = (got.run ?? {}) as Record<string, unknown>
    const costs: Record<string, number> = {}
    if (typeof s.costs === 'object' && s.costs !== null) for (const [k, v] of Object.entries(s.costs as Record<string, unknown>)) if (typeof v === 'number' && Number.isFinite(v) && NAME.test(k)) costs[k] = v
    const { doing: _was, ...was } = r
    const now = doingOf(s.doing)
    const next: RunRow = {
      ...was,
      ...(now ? { doing: now } : {}),
      status: str(s.status) || r.status,
      attempt: num0(s.attempt, r.attempt),
      limit: num0(s.limit, 0) || r.limit,
      cost: typeof s.cost === 'number' ? s.cost : r.cost,
      seconds: num0(s.seconds, r.seconds),
      costs: Object.keys(costs).length ? costs : r.costs,
      phase: str(s.phase),
      asking: str(s.asking),
      question: str(s.question),
      isSentBack: s.sentBack === true,
      isTrial: r.isTrial || s.trial === true,
      needsChoice: s.needsChoice === true,
      reason: str(s.reason),
    }
    await update($, runs, v => ({ list: v.list.map(x => (x.id === r.id ? next : x)) }))
  }
}

type RunAct = 'approve' | 'send-back' | 'stop' | 'pause' | 'resume' | 'redo' | 'accept'

/** What a run's button does: answer it, pause it, go on with it, or stop it. */
async function actOnRun($: Api, r: RunRow, act: RunAct) {
  const p = await where($)
  const base = { structure: structureOf(p, r.slug), run: r.id }
  const note = (fields.get(`run:${r.id}`)?.note ?? '').trim()
  const request =
    act === 'approve'
      ? { op: 'loop-answer', ...base, answer: 'approve' }
      : act === 'send-back'
        ? { op: 'loop-answer', ...base, answer: 'reject', ...(note ? { note } : {}) }
        : act === 'stop'
          ? r.status === 'waiting'
            ? { op: 'loop-answer', ...base, answer: 'stop' }
            : { op: 'loop-cancel', ...base }
          : act === 'pause'
            ? { op: 'loop-pause', ...base }
            : { op: 'loop-resume', ...base, ...(act === 'redo' || act === 'accept' ? { choice: act } : {}) }
  const got = await builder($, request)
  if (got.error === undefined && act === 'send-back') fields.delete(`run:${r.id}`)
  const done = { approve: 'Approved', 'send-back': 'Sent back', stop: 'Stopping', pause: 'Pausing', resume: 'Resumed', redo: 'Resumed, doing the step again,', accept: 'Resumed, keeping the step,' }[act]
  await say($, got.error !== undefined ? `Not done: ${got.error}` : `${done} run ${r.id}.`)
  if (got.error === undefined && (act === 'resume' || act === 'redo' || act === 'accept')) pollTimer ??= $.clock.every(POLL_MS, () => void poll($).catch(() => undefined))
  await poll($)
}

// ---------------------------------------------------------------- paths

/** A path's free-text name as a /command: lowercase words joined by -. */
const commandOf = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^[^a-z]+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '')

/** Why `name` cannot be this path's /command, or ''. */
function commandProblem(d: Doc, p: Path, name: string): string {
  if (!COMMAND_NAME.test(name)) return 'A /command is lowercase letters, digits and -, 2 to 32 of them, starting with a letter (ship-it).'
  if (RESERVED.has(name)) return `/${name} is a Claude Code command already: pick another name.`
  if (d.graph.paths.some(q => q.id !== p.id && q.command === name)) return `Another path is /${name} already.`
  return ''
}

async function setPath($: Api, id: string, patch: Partial<Path>, note = '') {
  const d = await current($)
  const p = d.graph.paths.find(x => x.id === id)
  if (!p) return say($, 'That path is gone.')
  await edit($, { t: 'path', path: { ...p, ...patch } }, note ? { note } : {})
}

/** The toggle "Use as /command": on with the name typed (or one made from the path's name), off at once. */
async function toggleCommand($: Api, id: string) {
  const d = await current($)
  const p = d.graph.paths.find(x => x.id === id)
  if (!p) return say($, 'That path is gone.')
  const f = fields.get(`path:${id}`) ?? {}
  fields.set(`path:${id}`, f)
  if (p.command || f.commandOn === '1') {
    delete f.commandOn
    delete f.command
    if (!p.command) return bump($)
    return setPath($, id, { command: '' }, `/${p.command} is off: its file is removed at the next sync.`)
  }
  const name = (f.command ?? '').trim() || commandOf(f.name ?? p.name)
  if (name === '' || commandProblem(d, p, name)) {
    f.commandOn = '1'
    if (name) f.command = name
    return bump($, { note: name ? commandProblem(d, p, name) : 'Name the /command, then press Enter.' })
  }
  delete f.commandOn
  delete f.command
  await setPath($, id, { command: name }, `The path runs as /${name} in Claude Code, from the next sync.`)
}

async function nameCommand($: Api, id: string, raw: string) {
  const d = await current($)
  const p = d.graph.paths.find(x => x.id === id)
  if (!p) return say($, 'That path is gone.')
  const name = raw.trim().replace(/^\//, '')
  const why = commandProblem(d, p, name)
  const f = fields.get(`path:${id}`) ?? {}
  fields.set(`path:${id}`, f)
  if (why) {
    f.command = name
    f.commandOn = '1'
    return bump($, { note: why })
  }
  delete f.command
  delete f.commandOn
  await setPath($, id, { command: name }, `The path runs as /${name} in Claude Code, from the next sync.`)
}

/** The loop a path goes round, when it ends where it starts. */
function loopOfPath(d: Doc, p: Path): Cycle | undefined {
  if (p.nodes.length < 2 || p.nodes[0] !== p.nodes[p.nodes.length - 1]) return undefined
  const key = cycleKey(pathEdges(d.graph, p))
  return cycles(d.graph).find(c => c.key === key)
}

// ---------------------------------------------------------------- what the canvas says

function cleanSel(d: Doc, raw: unknown): Pick {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as { kind?: unknown; ids?: unknown }
  const ids = Array.isArray(o.ids) ? o.ids.filter((x): x is string => typeof x === 'string').slice(0, 200) : []
  switch (o.kind) {
    case 'node':
    case 'nodes': {
      const live = ids.filter(id => d.graph.nodes.some(n => n.id === id))
      // Another chat, picked alone: its details show what it is doing.
      if (live.length === 0 && ids.length === 1 && (chatsShown.has(ids[0]!) || sidesShown.has(ids[0]!) || helpersShown.has(ids[0]!) || isRingOfCheck(ids[0]!))) return { kind: 'node', ids: [ids[0]!] }
      return live.length === 0 ? NO_SEL : { kind: live.length === 1 ? 'node' : 'nodes', ids: live }
    }
    case 'edge':
      return d.graph.edges.some(e => e.id === ids[0]) ? { kind: 'edge', ids: [ids[0]!] } : NO_SEL
    case 'loop':
      return cycles(d.graph).some(c => c.key === ids[0]) ? { kind: 'loop', ids: [ids[0]!] } : NO_SEL
    case 'team':
      return d.graph.teams.some(t => t.id === ids[0]) ? { kind: 'team', ids: [ids[0]!] } : NO_SEL
    case 'path':
      return d.graph.paths.some(p => p.id === ids[0]) ? { kind: 'path', ids: [ids[0]!] } : NO_SEL
    default:
      return NO_SEL
  }
}

/**
 * The graph as the canvas needs it: a line's text only as far as its label
 * shows, and no loop, team or path settings beyond who works and what is drawn.
 * A Client's props count toward the pane's 100,000 characters, and past them it unmounts.
 */
const forCanvas = (g: Graph): Graph => ({
  ...g,
  edges: g.edges.map(e => (e.text.length > 12 ? { ...e, text: e.text.slice(0, 12) } : e)),
  loops: Object.fromEntries(Object.entries(g.loops).map(([k, c]) => [k, { ...c, check: '', goal: '', files: [] }])),
  teams: g.teams.map(t => (t.text ? { ...t, text: '' } : t)),
  paths: g.paths.map(p => (p.text ? { ...p, text: '' } : p)),
})

/** A loop's state as a word the canvas draws by its badge, from the newest run of it. */
function stateOf(r: RunRow): string {
  if (WORKING.has(r.status)) return r.phase === 'review' || r.phase === 'check' ? 'In review' : r.isSentBack ? 'Sent back' : r.attempt > 1 ? 'Revising' : 'Working'
  if (r.status === 'waiting') return 'Waiting'
  if (r.status === 'passed') return 'Done'
  return STUCK.has(r.status) ? 'Stuck' : ''
}

type Loops = Awaited<ReturnType<Api['agent']['list']>>
const moonId = (side: Side) => `${SIDE_ID}${side.id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 40)}`
const subId = (h: Helper) => `${SUB_ID}${h.id.replace(/[^A-Za-z0-9-]/g, '').slice(0, 40)}`
const isAtWork = (a: Loops[number] | undefined) => a?.status === 'running' || a?.status === 'pending'
/** Whether an agent type is a planet of the graph, by its whole name or its last word. */
const planetOfType = (g: Graph) => {
  const names = new Set(g.nodes.filter(n => !isHub(n)).map(n => n.agent))
  return (type: string) => names.has(type) || names.has(shortType(type))
}
/** The side chats that run in this session as they stand now, oldest first: an ended one stays a while, still, and then leaves. */
function sidesNow(agents: Loops, nowMs: number): Side[] {
  const byId = new Map(agents.map(a => [a.id, a]))
  for (const side of [...sides.values()]) {
    side.busy = isAtWork(byId.get(side.id))
    if (side.busy) side.doneAt = 0
    else if (side.doneAt === 0) side.doneAt = nowMs
    else if (nowMs - side.doneAt > SIDE_KEEP_MS) sides.delete(side.id)
  }
  return [...sides.values()].sort((a, b) => a.at - b.at)
}
/**
 * The helpers as they stand now, oldest first. An agent at work that is no side chat and no planet of the graph joins
 * (a fork nobody told this panel of is taken for the main chat's own, as the Agent tool's are); one whose type became
 * a planet leaves; an ended one stays a while, still, and then leaves.
 */
function helpersNow(agents: Loops, nowMs: number, isPlanet: (type: string) => boolean): Helper[] {
  const byId = new Map(agents.map(a => [a.id, a]))
  // Oldest first: the first of a type of the graph's at work has its planet; each one more at once is a twin beside it.
  const onPlanet = new Set<string>()
  const atWork = agents.filter(a => isAtWork(a) && !sides.has(a.id)).sort((x, y) => (x.startTime || 0) - (y.startTime || 0))
  for (const a of atWork) {
    if (a.type === 'fork' || !isPlanet(a.type)) {
      if (!helpers.has(a.id)) helpers.set(a.id, { id: a.id, label: oneLine(a.description || a.label || 'helper', 40), type: a.type, at: a.startTime || nowMs, busy: true, doneAt: 0, brief: '' })
      continue
    }
    if (helpers.get(a.id)?.twin) continue
    const t = shortType(a.type)
    if (!onPlanet.has(t)) {
      onPlanet.add(t)
      continue
    }
    const taken = new Set([...helpers.values()].filter(h => h.twin === t).map(h => h.label))
    let n = 2
    while (taken.has(`${t} ${n}`)) n++
    helpers.set(a.id, { id: a.id, label: `${t} ${n}`, type: a.type, twin: t, at: a.startTime || nowMs, busy: true, doneAt: 0, brief: briefs.get(a.id) || oneLine(a.description || '', 600) })
  }
  for (const h of [...helpers.values()]) {
    h.busy = isAtWork(byId.get(h.id))
    if (h.type !== 'fork' && !h.twin && isPlanet(h.type)) helpers.delete(h.id)
    else if (h.busy) h.doneAt = 0
    else if (h.doneAt === 0) h.doneAt = nowMs
    else if (nowMs - h.doneAt > HELPER_KEEP_MS) helpers.delete(h.id)
  }
  return [...helpers.values()].sort((a, b) => a.at - b.at).slice(-HELPER_MAX)
}
/** Which side chats and helpers this session has and which of them work, as one string: the pane is drawn again when it changes. */
const liveSig = (list: Side[], hs: Helper[]) =>
  [...list.map(side => `${side.id}:${side.busy ? 1 : 0}`), '|', ...hs.map(h => `${h.id}:${h.busy ? 1 : 0}`), '|', ...[...checks.values()].map(c => `${c.n}:${c.phase}:${c.round}:${c.implId}:${c.verifierId ?? ''}`)].join(',')

async function canvasProps($: Api, d: Doc) {
  const u = await read($, ui)
  const all = (await read($, runs)).list
  const mine = all.filter(r => r.slug === d.slug)
  const loops = cycles(d.graph)
  const live = mine.filter(r => ACTIVE.has(r.status))
  const running = [...new Set(live.flatMap(r => loops.find(c => c.key === r.key)?.nodes ?? []))]
  const active = [...new Set(mine.filter(r => WORKING.has(r.status)).flatMap(r => loops.find(c => c.key === r.key)?.edges ?? []))]
  const byName = new Map(d.graph.nodes.map(n => [n.agent, n.id]))
  const cost: Record<string, number> = {}
  for (const r of mine)
    for (const [agent, c] of Object.entries(r.costs)) {
      const id = byName.get(agent)
      if (id && c > 0) cost[id] = Math.round(((cost[id] ?? 0) + c) * 100) / 100
    }
  const states: Record<string, string> = {}
  for (const r of mine) if (!(r.key in states) && loops.some(c => c.key === r.key)) states[r.key] = stateOf(r)
  for (const k of Object.keys(states)) if (states[k] === '') delete states[k]
  // Who a run waits on you for: the agent asking, else every agent of its loop.
  const waiting = [
    ...new Set(
      mine
        .filter(r => ATTENTION.has(r.status))
        .flatMap(r => {
          const id = r.asking ? byName.get(r.asking) : undefined
          return id ? [id] : (loops.find(c => c.key === r.key)?.nodes ?? [])
        }),
    ),
  ]
  const spent = all.reduce((a, r) => a + (r.cost > 0 ? r.cost : 0), 0)
  // What this session's loops are doing: the main chat on the sun, each running subagent on the planet of its type.
  const lv = await read($, liveNow)
  const hubId = d.graph.nodes.find(isHub)?.id
  const doing: Record<string, LiveLoop> = {}
  const main = lv.by.main
  if (hubId && main) doing[hubId] = main
  const agents = await $.agent.list().catch(() => [])
  const idOfType = (type: string) => byName.get(type) ?? byName.get(shortType(type))
  // Side chats, forks of this chat the person made, circle the sun as moons: moving while they work, still for a while after.
  const nowAt = Number(await $.clock.now().catch(() => 0)) || 0
  pruneChecks(nowAt)
  let circling = sidesNow(agents, nowAt)
  // Helpers, the subagents the main chat started that are no agents of the graph, are planets by the sun for as long.
  const around = helpersNow(agents, nowAt, planetOfType(d.graph))
  liveDrawn = liveSig(circling, around)
  for (const a of agents) {
    if (a.status !== 'running' || a.type === 'fork' || helpers.get(a.id)?.twin) continue
    const id = idOfType(a.type)
    if (!id || id === hubId) continue
    if (!running.includes(id)) running.push(id)
    const l = lv.by[a.id]
    if (l && (!doing[id] || doing[id]!.at < l.at)) doing[id] = l
  }
  // A run started here: the agent whose turn it is, with that turn's newest call and the ones before.
  for (const r of live) {
    const id = r.doing ? byName.get(r.doing.agent) : undefined
    const [newest, ...before] = r.doing?.steps ?? []
    if (!id || id === hubId || !newest || doing[id]) continue
    doing[id] = { ...newest, recent: before.slice(0, 5), at: 0 }
    if (!running.includes(id)) running.push(id)
  }
  // The other chats linked to this one, beside the agents: their planets, who started whom, and what each is doing.
  let graph = forCanvas(d.graph)
  const minis: Record<string, { label: string; busy: boolean }[]> = {}
  // Where the person dropped chat stars and moons: this chat's record, and what was dropped since it was last written.
  let kept: Record<string, number[]> = Object.fromEntries(spots)
  try {
    const self = await meNow($)
    kept = { ...self.spots, ...kept }
    const { list } = await readChats($)
    const now = Number(await $.clock.now())
    // The sun is lit for the whole of this chat's turn, from the prompt to the reply, not only while a tool runs.
    if (hubId && self.status === 'running' && now - self.at < 10 * 60_000 && !running.includes(hubId)) running.push(hubId)
    const read = list.some(c => c.id === self.id) ? list.map(c => (c.id === self.id ? self : c)) : [self, ...list]
    // A record an older panel wrote says nothing of a fork: its transcript's first rows do.
    const all: ChatRec[] = []
    for (const c of read) {
      const forkOf = c.id === self.id ? '' : await forkOfRec($, c).catch(() => '')
      all.push(forkOf && !c.forkOf ? { ...c, forkOf } : c)
    }
    // The side chats the person made of this chat in the app: chats of their own, moons here.
    const mine = namesOf(self)
    const earlier = new Set(all.flatMap(c => c.was ?? []))
    for (const c of all) {
      if (c.id === self.id || !c.forkOf || !mine.has(c.forkOf) || earlier.has(c.id) || isStarted(all, c) || (c.status === 'ended' && now - c.at > SIDE_KEEP_MS)) continue
      const busy = c.status === 'running' && now - c.at < 10 * 60_000
      const does = busy && c.doing ? `${c.doing.verb}${c.doing.target ? ` ${c.doing.target}` : ''}` : ''
      circling.push({ id: `c${c.id.replace(/^local-/, '')}`, label: oneLine(chatTitle(c), 40), at: c.startedAt, busy, doneAt: 0, brief: c.first, chat: c.id, ...(does ? { doing: does } : {}) })
    }
    const layer = chatLayer(d.graph, all, self.id, now, kept)
    chatsShown = new Map(layer.shown.map(c => [c.node, c]))
    if (layer.nodes.length) {
      graph = { ...graph, nodes: [...graph.nodes, ...layer.nodes], edges: [...graph.edges, ...layer.edges] }
      for (const c of layer.shown) {
        const r = c.rec
        // A chat is a small sun with its own agents round it: the working ones move.
        if (r?.agents?.length) minis[c.node] = r.agents.slice(0, MINI_MAX).map(a => ({ label: a.name.slice(0, 16), busy: a.busy && c.word === 'working' }))
        if (!r || c.word !== 'working') continue
        if (!running.includes(c.node)) running.push(c.node)
        if (r.doing) doing[c.node] = { ...r.doing, status: 'running', recent: [], at: r.at }
      }
    }
  } catch {
    chatsShown = new Map()
  }
  circling = circling.sort((a, b) => a.at - b.at).slice(-SIDE_MAX)
  sidesShown = new Map(circling.map(side => [moonId(side), side]))
  helpersShown = new Map()
  if (around.length) {
    const placed: Graph = { ...graph, nodes: [...graph.nodes], teams: [...graph.teams] }
    const crowd = new Set<string>()
    const seatTwins = new Set<string>()
    for (const h of around) {
      const key = subId(h)
      const agent = chatName(h.label)
      const home = h.twin ? placed.nodes.find(n => n.agent === h.twin && !n.id.startsWith(SUB_ID)) : undefined
      const want = h.x !== undefined && h.y !== undefined ? { x: h.x, y: h.y } : home ? { x: home.x, y: home.y + NODE_ROWS } : joinSpot(placed, agent)
      const at = freeSpot(placed, want.x, want.y, agent)
      h.x = at.x
      h.y = at.y
      const model = home ? home.model : h.type === 'fork' ? 'helper' : shortType(h.type).toLowerCase().slice(0, 24)
      placed.nodes.push({ id: key, agent, x: at.x, y: at.y, model, kind: 'preset' })
      helpersShown.set(key, h)
      // A twin of a council's seat sits in the council's senate with the seats, not beside its planet: one small seat of its own.
      const bench = home ? placed.teams.find(t => t.kind === 'council' && t.lead !== HUB && t.members.includes(home.id)) : undefined
      if (bench) {
        placed.teams = placed.teams.map(t => (t.id === bench.id ? { ...t, members: [...t.members, key] } : t))
        crowd.add(bench.id)
        seatTwins.add(key)
      }
      if (!h.busy) continue
      running.push(key)
      const l = lv.by[h.id]
      if (l) doing[key] = l
    }
    // The councils that have twins: every seat, twins too, takes its place in the senate of the whole (a drawing only; the saved seats stay where they are).
    let drawn: Graph = placed
    for (const id of crowd) {
      const team = drawn.teams.find(t => t.id === id)
      const to = team ? orbitSpots(drawn, team) : []
      if (to.length > 0) drawn = applyOp(drawn, { t: 'move', to })
    }
    for (const h of around) {
      const spot = seatTwins.has(subId(h)) ? drawn.nodes.find(n => n.id === subId(h)) : undefined
      if (spot) [h.x, h.y] = [spot.x, spot.y]
    }
    graph = drawn
  }
  // The verifier loop at work, a loop between the implementer's planet and its verifier's, drawn only: a finished check
  // stays a short while, lit as it ended, then drops. The lines of an existing pair are the ones lit; where one is
  // missing a line of its own is added to this drawing (never saved, no undo step) that nobody can edit.
  if (checks.size > 0) {
    const planet = planetOfType(d.graph)
    const nodeOf = (id: string | undefined, type: string) => {
      const h = id ? helpers.get(id) : undefined
      return h && (h.twin || !planet(type)) ? subId(h) : idOfType(type)
    }
    const planetId = idOfType(VERIFIER_TYPE)
    const got = checkLines([...checks.values()], graph, nodeOf, { model: (planetId ? graph.nodes.find(n => n.id === planetId)?.model : undefined) || 'opus' })
    Object.assign(states, got.states)
    active.push(...got.active)
    // The verifier of a check goes round with its implementer: a planet of its own on their ring (never saved), lit while
    // its subagent works, and picked like a subagent (a helper's planet it takes the place of). A team's own verifier planet
    // stays where it is, lit only when it has a subagent of its own at work.
    if (got.nodes && got.pairs && got.nodes.length > 0) {
      let nodes = [...graph.nodes]
      for (const p of got.pairs) {
        const a = p.verifierId ? agents.find(x => x.id === p.verifierId) : undefined
        const h = p.verifierId ? (helpers.get(p.verifierId) ?? (a ? { id: a.id, label: 'verifier', type: VERIFIER_TYPE, twin: 'verifier', at: a.startTime || nowAt, busy: isAtWork(a), doneAt: 0, brief: briefs.get(a.id) || '' } : undefined)) : undefined
        if (h) helpersShown.set(p.node, h)
        const light = (from: string) => {
          if (running.includes(from)) running.splice(running.indexOf(from), 1)
          if (!running.includes(p.node)) running.push(p.node)
          if (doing[from]) doing[p.node] = doing[from]!
          delete doing[from]
        }
        if (p.was?.startsWith(SUB_ID)) {
          nodes = nodes.filter(n => n.id !== p.was)
          helpersShown.delete(p.was)
          if (running.includes(p.was)) light(p.was)
        } else if (p.was && h?.busy) {
          // The team's own planet is lit by this verifier only when it is the one subagent of its type at work.
          const atWork = agents.filter(x => x.status === 'running' && x.type !== 'fork' && !helpers.get(x.id)?.twin && idOfType(x.type) === p.was)
          if (atWork.length === 1 && atWork[0]!.id === p.verifierId) light(p.was)
          else {
            running.push(p.node)
            const l = lv.by[h.id]
            if (l) doing[p.node] = l
          }
        }
      }
      graph = { ...graph, nodes: [...nodes, ...got.nodes] }
    }
    if (got.edges.length > 0) graph = { ...graph, edges: [...graph.edges, ...got.edges] }
  }
  return {
    graph,
    ack: { nonce: lastNonce, seq: acked.get(lastNonce) ?? 0, log: logged.get(lastNonce) ?? 0 },
    taken,
    pick: u.pick,
    running,
    slug: d.slug,
    // A blurred Box is refused by an engine that does not know the prop, as a mono Box is.
    fine: await takesMono($),
    vector: vectorOn,
    sceneAck: { nonce: scene?.nonce ?? '', n: scene?.n ?? 0 },
    activity: { working: all.filter(r => WORKING.has(r.status)).length, attention: all.filter(r => ATTENTION.has(r.status)).length, spent: Math.round(spent * 100) / 100, limit: 0, tokensIn: lv.tokensIn, tokensOut: lv.tokensOut },
    cost,
    active,
    states,
    waiting,
    live: doing,
    moons: circling.map(side => {
      const rest = kept[moonId(side)]
      return { id: moonId(side), label: side.label, busy: side.busy, ...(rest?.length === 1 ? { a: rest[0] } : {}) }
    }),
    minis,
    ...(wheel ? { zoom: wheel } : {}), ...(fullRows > 0 ? { full: fullRows } : {}),
    ...(pressed ? { act: pressed } : {}),
  }
}

/**
 * A move of chat stars and helpers: drawings that are no part of the graph, so no undo step. A helper rests where it
 * is let go, and a chat star is kept at once for the next drawing and added to `dropped`, for this chat's record.
 * Returns what was placed, and the ids that name nothing here.
 */
function placeDrawn(to: { id: string; x: number; y: number }[], dropped: Record<string, number[]>): { placed: typeof to; gone: string[] } {
  const placed: typeof to = []
  const gone: string[] = []
  for (const m of to) {
    if (m.id.startsWith(SUB_ID)) {
      const h = [...helpers.values()].find(x => subId(x) === m.id)
      if (!h) gone.push(m.id)
      else {
        h.x = m.x
        h.y = m.y
        placed.push(m)
      }
    } else if (SPOT_KEY.test(m.id)) {
      spots.delete(m.id)
      spots.set(m.id, [m.x, m.y])
      dropped[m.id] = [m.x, m.y]
      placed.push(m)
    } else gone.push(m.id)
  }
  return { placed, gone }
}

/** The angles the canvas says the person dragged moons to, those that changed: kept as a moon's place, one number. */
function placeMoons(raw: unknown, dropped: Record<string, number[]>) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
  for (const [id, a] of Object.entries(raw as Record<string, unknown>).slice(0, 64)) {
    if (!id.startsWith(SIDE_ID) || !SPOT_KEY.test(id) || typeof a !== 'number' || !Number.isFinite(a) || Math.abs(a) > 7) continue
    const was = spots.get(id) ?? me?.spots?.[id]
    if (was?.length === 1 && Math.abs(was[0]! - a) < 1e-9) continue
    spots.delete(id)
    spots.set(id, [a])
    dropped[id] = [a]
  }
  // The session's own map holds no more than the record does.
  while (spots.size > SPOTS_MAX) spots.delete(spots.keys().next().value!)
}

/**
 * An op without the check loop's lines: they are drawn from the verifier loop, never deleted, wired, reversed, relabelled or
 * given loop settings. An op that is only about them is refused.
 */
function withoutCheck(op: Op): Op | undefined {
  switch (op.t) {
    case 'connect':
      return isCheck(op.edge) ? undefined : op
    case 'edge':
      return isCheck(op) ? undefined : op
    case 'loop':
      return op.key.split('+').some(k => isCheck({ id: k })) ? undefined : op
    case 'del': {
      const edges = op.edges.filter(id => !isCheck({ id }))
      if (edges.length === op.edges.length) return op
      return op.nodes.length || edges.length || op.teams?.length || op.paths?.length ? { ...op, edges } : undefined
    }
    case 'put':
      return op.edges.some(isCheck) ? { ...op, edges: op.edges.filter(e => !isCheck(e)), loops: Object.fromEntries(Object.entries(op.loops).filter(([k]) => !k.split('+').some(i => isCheck({ id: i })))) } : op
    case 'batch': {
      const ops = op.ops.map(withoutCheck)
      return ops.every(o => o !== undefined) ? op : undefined
    }
    default:
      return op
  }
}

async function heard($: Api, data: unknown) {
  const msg = (typeof data === 'object' && data !== null ? data : {}) as { nonce?: unknown; ops?: unknown; sel?: unknown; view?: unknown; log?: unknown; scene?: unknown; moonAt?: unknown }
  const nonce = str(msg.nonce)
  const v = (msg.view ?? {}) as Record<string, unknown>
  const at = [v.x0, v.y0, v.x1, v.y1].map(Number)
  if (at.every(n => Number.isInteger(n) && n >= 0 && n <= 10000) && at[2]! > at[0]! + 10 && at[3]! > at[1]! + 2) shown = { x0: at[0]!, y0: at[1]!, x1: at[2]!, y1: at[3]! }
  const d = await current($)
  if (!/^[a-z0-9]{1,12}$/.test(nonce)) return canvasProps($, d)
  // A newer scene from this canvas: kept, and the pane drawn again to show it; an empty one, the graph too big for it, shows none.
  const sc = (typeof msg.scene === 'object' && msg.scene !== null ? msg.scene : {}) as { n?: unknown; svg?: unknown; w?: unknown; h?: unknown; c?: unknown }
  const [sw, sh] = [Number(sc.w), Number(sc.h)]
  // The canvas's columns: the scene is drawn that many of the desktop's cells wide, whatever their width in pixels.
  const sCols = typeof sc.c === 'number' && Number.isInteger(sc.c) && sc.c > 0 && sc.c <= 2000 ? sc.c : undefined
  if (
    typeof sc.n === 'number' && Number.isInteger(sc.n) && sc.n > 0 &&
    typeof sc.svg === 'string' && (sc.svg === '' || sc.svg.startsWith('<svg')) && sc.svg.length <= 131072 &&
    sw > 0 && sw <= 20000 && sh > 0 && sh <= 20000 &&
    (scene?.nonce !== nonce || sc.n > scene.n)
  ) {
    scene = { nonce, n: sc.n, svg: sc.svg, w: sw, h: sh, ...(sCols ? { c: sCols } : {}) }
    $.ui.invalidate('ui.render')
  }
  let seen = acked.get(nonce) ?? 0
  let isChanged = false
  let isRedrawn = false
  let draft = ''
  const cmds: string[] = []
  const lines: string[] = []
  let heardLog = logged.get(nonce) ?? 0
  for (const item of Array.isArray(msg.log) ? msg.log.slice(-40) : []) {
    const { n, line } = (item ?? {}) as { n?: unknown; line?: unknown }
    if (typeof n !== 'number' || !Number.isInteger(n) || n <= heardLog || typeof line !== 'string') continue
    heardLog = n
    lines.push(`canvas ${nonce} ${line.slice(0, 200)}`)
  }
  logged.set(nonce, heardLog)
  const now = Number(await $.clock.now().catch(() => NaN))
  // Places dropped in this message, written to this chat's record once.
  const dropped: Record<string, number[]> = {}
  for (const item of Array.isArray(msg.ops) ? msg.ops.slice(0, 500) : []) {
    const seq = (item as { seq?: unknown }).seq
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= seen) continue
    seen = seq
    const raw = (item as { op?: unknown }).op
    let op = validOp(raw)
    if (op) {
      const kept = withoutCheck(op)
      if (!kept) {
        lines.push(`op ${seq} ${opLine(op)} refused: the check loop is drawn while a verifier checks, and cannot be edited`)
        continue
      }
      op = kept
    }
    if (op?.t === 'move') {
      // Chat stars and helpers are placed apart from the graph, with a line of their own; the rest moves as ever.
      const drawn = op.to.filter(m => m.id.startsWith(CHAT_ID) || m.id.startsWith(SUB_ID))
      if (drawn.length > 0) {
        const { placed, gone } = placeDrawn(drawn, dropped)
        if (placed.length) lines.push(`op ${seq} ${opLine({ t: 'move', to: placed })} placed, kept with this chat and not in the graph, no undo step`)
        if (gone.length) lines.push(`op ${seq} move ${gone.join(',')} refused: it names what is gone`)
        const rest = op.to.filter(m => !drawn.includes(m))
        if (rest.length === 0) continue
        op = { t: 'move', to: rest }
      }
    }
    if (!op) {
      const t = str((raw as { t?: unknown } | null)?.t).slice(0, 20) || '?'
      lines.push(`op ${seq} ${t} refused: not an op the canvas may send, or malformed`)
      continue
    }
    if (op.t === 'undo' || op.t === 'redo') {
      const ok = await undo($, d, op.t === 'undo')
      if (ok) isChanged = isRedrawn = true
      lines.push(`op ${seq} ${op.t} ${ok ? 'applied' : `refused: nothing to ${op.t}`}`)
    } else if (op.t === 'cmd') {
      cmds.push(op.cmd)
      lines.push(`op ${seq} ${opLine(op)} taken`)
    } else if (op.t === 'move' && mergeMove(d, op, now)) {
      isChanged = true
      lines.push(`op ${seq} ${opLine(op)} applied, one undo step with the move before`)
    } else if (commit(d, op)) {
      isChanged = true
      if (op.t === 'move') lastMove = { step: d.undo[d.undo.length - 1]!, at: now }
      if (op.t === 'add' && op.node.kind === 'draft') draft = op.node.id
      lines.push(`op ${seq} ${opLine(op)} applied`)
    } else lines.push(`op ${seq} ${opLine(op)} refused: it changes nothing here (already so, or it names what is gone)`)
  }
  placeMoons(msg.moonAt, dropped)
  if (Object.keys(dropped).length > 0) await tellChats($, c => ({ ...c, spots: withSpots(c.spots, dropped) })).catch(() => undefined)
  await log($, lines)
  acked.set(nonce, seen)
  lastNonce = nonce
  if (isChanged) changed($, d)
  // A message without a pick in it (only ops) leaves the pick as it is.
  const sel = msg.sel === undefined ? undefined : cleanSel(d, msg.sel)
  const said = JSON.stringify(sel)
  const isNewSel = sel !== undefined && said !== heardSel.get(nonce)
  if (sel !== undefined) heardSel.set(nonce, said)
  const u = await read($, ui)
  const next: Partial<PanelUi> = {}
  if (sel && isNewSel && said !== JSON.stringify(u.sel)) {
    next.sel = sel
    next.note = ''
    // Nothing picked any more: the details of what was picked go.
    if (sel.kind === 'none' && u.sheet === 'details') next.sheet = 'none'
    // A side chat or a helper, picked: what it is and the way to open it show at once.
    if (sel.kind === 'node' && (sidesShown.has(sel.ids[0]!) || helpersShown.has(sel.ids[0]!) || isRingOfCheck(sel.ids[0]!))) next.sheet = 'details'
  }
  if (draft) {
    next.sel = { kind: 'node', ids: [draft] }
    next.sheet = 'details'
    next.note = 'Name it, pick its model, and Save.'
  }
  if (isRedrawn || Object.keys(next).length > 0) await update($, ui, w => ({ ...w, ...next, rev: w.rev + (isRedrawn ? 1 : 0) }))
  for (const cmd of cmds) {
    if (cmd === 'add-mine' || cmd === 'import') await addAgents($, cmd)
    else if (cmd === 'add' || cmd === 'runs') await toSheet($, cmd, true)
    else if (cmd === 'details') await toSheet($, 'details')
    else if (cmd === 'close') await toSheet($, 'none')
    else if (cmd === 'focus') {
      const w = await toSheet($, 'details')
      void $.ui.focus({ requestId: PANE, key: firstField(w.sel) }).catch(() => undefined)
    }
  }
  return canvasProps($, d)
}

/** Opens a sheet under the canvas; `toggle` closes it when it is the one open. */
const toSheet = ($: Api, sheet: Sheet, toggle = false) =>
  update($, ui, w => {
    const want: Sheet = toggle && w.sheet === sheet ? 'none' : sheet
    return w.sheet === want ? w : { ...w, sheet: want }
  })

const firstField = (sel: Pick) =>
  sel.kind === 'node' ? 'name' : sel.kind === 'edge' ? 'edge-text' : sel.kind === 'loop' ? 'goal' : sel.kind === 'team' ? 'team-name' : sel.kind === 'path' ? 'path-name' : 'graph-name'

// ---------------------------------------------------------------- drawing the sheets

const tilde = (p: Paths, file: string) => (p.home && file.startsWith(`${p.home}/`) ? `~${file.slice(p.home.length)}` : file)

// ---------------------------------------------------------------- the sheets' pieces

/** A sentence starts with a capital; the words after the first stay as they are. */
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1)

/**
 * The element table with each labelled Input and Select given its label above it, small and muted, as the app's own
 * settings forms have it: a label drawn beside a field squeezes the field and pushes a narrow card sideways. The field
 * itself is the app's own, as it is. `dark` sets the label in agentgraph's muted colour, for the pane's dark ground.
 */
export function withFields(el: El, dark = false): El {
  const { Box, Text, Input, Select } = el
  const above = (key: string, label: string, field: RenderNode) => (
    <Box key={`${key}-field`} flexDirection="column">
      <Text key={`${key}-label`} size="caption" {...(dark ? { color: AG_MUTED } : { dimColor: true as const })}>
        {label}
      </Text>
      {field}
    </Box>
  )
  const input = (props: Parameters<El['Input']>[0]) => {
    const { label, ...rest } = props
    return label ? above(props.key, label, <Input {...rest} />) : <Input {...props} />
  }
  const select = (props: Parameters<El['Select']>[0]) => {
    const { label, ...rest } = props
    return label ? above(props.key, label, <Select {...rest} />) : <Select {...props} />
  }
  return { ...el, Input: input as unknown as El['Input'], Select: select as unknown as El['Select'] }
}

/**
 * The element table for the sheets on the desktop, where the pane is agentgraph's dark ground: a Text with no colour of
 * its own is set in agentgraph's ink, a dim one in its muted colour, so the words read on that ground. Buttons, fields and
 * everything else stay the app's own.
 */
function inkLook(el: El): El {
  const { Text } = el
  const text = ((p: Parameters<El['Text']>[0]) => {
    if (p.color !== undefined) return Text(p)
    const { dimColor, ...rest } = p
    return Text({ ...rest, color: dimColor ? AG_MUTED : AG_INK })
  }) as unknown as El['Text']
  return { ...el, Text: text }
}

/**
 * The pieces every sheet is made of, as the app's own settings forms are: a short header (the name, a muted line saying
 * what it is and where it is from, and Close), a setting with its label above it, a muted section label, a row of
 * buttons, a toggle, a hint. Every button is the app's own Button, with its own key and its normal look.
 */
function kit($: Api, el: El) {
  const { Box, Text, Button } = el
  /** A small muted label: a setting's, above it, or a section's, in sentence case as the app labels its own. */
  const label = (t: string, key?: string, strong = false) => (
    <Text {...(key ? { key } : {})} size="caption" dimColor {...(strong ? { weight: 'semibold' as const } : {})}>
      {t}
    </Text>
  )
  return {
    /** A setting that cannot be changed here, shown as its value; `mono` for a model id, a number, a path. */
    value: (t: string, key: string, mono = false) => (
      <Text key={key} wrap="truncate-end" {...(mono ? { mono: true } : {})}>
        {t}
      </Text>
    ),
    /** A setting: its label above, then what sets it (a field, a value, buttons), stacked. */
    field: (key: string, t: string, ...kids: RenderChildren[]) => (
      <Box key={`${key}-field`} flexDirection="column">
        {label(t, `${key}-label`)}
        {kids}
      </Box>
    ),
    /** One of the app's own Buttons. `said` names it where it shows more than its label. */
    button: (text: string, onPress: () => unknown, key: string, said = text) =>
      said === text ? (
        <Button key={key} label={text} onPress={onPress} />
      ) : (
        <Button key={key} label={said} onPress={onPress}>
          {text}
        </Button>
      ),
    /** The card's top: its name, bold, a muted line saying what it is (and its model, where it is from), and Close. */
    head: (kind: string, title?: string, o: { sub?: string } = {}) => {
      const hasTitle = title !== undefined && title !== ''
      const sub = [hasTitle ? kind : '', o.sub ?? ''].filter(Boolean).join(' · ')
      return (
        <Box key="head" justifyContent="space-between" alignItems="flex-start" gap={1}>
          <Box key="head-text" flexDirection="column" flexShrink={1}>
            <Text key="head-title" bold wrap="wrap">
              {hasTitle ? title : kind}
            </Text>
            {sub !== '' && (
              <Text key="head-sub" dimColor wrap="truncate-middle">
                {sub}
              </Text>
            )}
          </Box>
          <Button key="close" label="Close" role="dismiss" onPress={() => bump($, { sheet: 'none' })} />
        </Box>
      )
    },
    section: (t: string, ...kids: RenderChildren[]) => (
      <Box flexDirection="column">
        {label(t, undefined, true)}
        {kids}
      </Box>
    ),
    row: (...kids: RenderChildren[]) => (
      <Box gap={1} flexWrap="wrap" alignItems="center">
        {kids}
      </Box>
    ),
    /** A checkbox: the app's own Button, its label ticked when on. */
    toggle: (key: string, on: boolean, text: string, flip: () => unknown) => <Button key={key} label={`${on ? '☑' : '☐'} ${text}`} onPress={flip} />,
    hint: (t: string) => (
      <Text dimColor wrap="wrap">
        {t}
      </Text>
    ),
  }
}

function addSheet($: Api, el: El, d: Doc, p: Paths, mine: string[]): RenderNode {
  const { Box, Select } = el
  const k = kit($, el)
  const onCanvas = d.graph.nodes.filter(n => !isHub(n))
  const copies = [
    ...onCanvas.map(n => ({ value: `node:${n.id}`, label: `Copy of ${n.agent}` })),
    ...mine.filter(name => !onCanvas.some(n => n.agent === name)).map(name => ({ value: `file:${name}`, label: `Copy of ${name}` })),
  ].sort((a, b) => a.label.localeCompare(b.label))
  // The team's agents that are not on the canvas: the main chat brings one in when it starts it, or you do here.
  const bench = BENCH.filter(seat => !onCanvas.some(n => n.agent === seat.name))
  // A short form: a new agent to start from, a copy, a team agent, then a whole set at once.
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Add agents')}
      {k.field(
        'new',
        'New agent',
        k.row(k.button('Blank agent', () => addBlank($), 'add-blank'), k.button('Verifier', () => addVerifier($), 'add-verifier')),
      )}
      {copies.length > 0 && <Select key="add-copy" label="Copy an agent" value="" options={[{ value: '', label: 'Copy of…' }, ...copies]} onSelect={v => (v ? addCopy($, v) : undefined)} />}
      {bench.length > 0 && (
        <Select key="bring-in" label="Bring in a team agent" value="" options={[{ value: '', label: 'Bring in…' }, ...bench.map(seat => ({ value: seat.name, label: `${seat.name} · ${seat.group}` }))]} onSelect={v => (v ? bringIn($, v) : undefined)} />
      )}
      {k.field(
        'setups',
        'Add several',
        k.row(
          k.button('Your whole setup', () => void mapSystem($), 'add-all'),
          k.button('Your agents', () => addAgents($, 'add-mine'), 'add-mine'),
          k.button('The default team', () => addAgents($, 'import'), 'import'),
        ),
      )}
    </Box>
  )
}

/** The runs of a graph that touched these agents (or this loop), newest first, one line each. */
function history(el: El, d: Doc, list: RunRow[], keep: (r: RunRow) => boolean): RenderNode {
  const { Box, Text } = el
  const rows = list.filter(r => r.slug === d.slug && keep(r)).slice(0, 5)
  if (rows.length === 0) return <Text dimColor>No runs yet</Text>
  return (
    <Box flexDirection="column">
      {rows.map(r => (
        <Text wrap="truncate-end">
          {[r.id, statusWord(r), attempts(r), elapsed(r.seconds), money(r.cost)].filter(Boolean).join(' · ')}
        </Text>
      ))}
    </Box>
  )
}

const attempts = (r: RunRow) => `${r.attempt} of ${r.limit > 0 ? r.limit : '?'} attempts`

function statusWord(r: RunRow): string {
  switch (r.status) {
    case 'queued':
      return 'Queued'
    case 'running':
      return r.phase === 'review' ? 'In review' : r.phase === 'check' ? 'Checking' : r.isSentBack ? 'Sent back' : 'Working'
    case 'waiting':
      return 'Waiting for you'
    case 'paused':
      return 'Paused'
    case 'passed':
      return 'Passed'
    case 'failed':
      return 'Failed'
    case 'limit':
      return 'Out of attempts'
    case 'cancelled':
      return 'Stopped'
    case 'interrupted':
      return 'Interrupted'
    default:
      return r.status ? `${r.status[0]!.toUpperCase()}${r.status.slice(1).replace(/_/g, ' ')}` : 'Unknown'
  }
}

async function agentDetails($: Api, el: El, d: Doc, n: GNode, list: RunRow[]): Promise<RenderNode> {
  const { Box, Text, Input, Select } = el
  const k = kit($, el)
  const p = await where($)
  const g = d.graph
  /** The agents on the other end of this one's lines in, each a button: pressing it picks that agent. */
  const receivers = () =>
    g.edges
      .filter(e => e.to === n.id)
      .map(e => {
        const text = `${e.from === n.id ? 'itself' : who(d, e.from)}${e.text ? ` · ${clip(e.text, 48)}` : ''}`
        return k.button(text, () => pickNode($, e.from), `in-${e.id}`)
      })
  const teamWord = (t: Team) => (t.kind === 'council' ? 'Council' : 'Workforce')
  const teamLabel = (t: Team) => (t.name.toLowerCase() === teamWord(t).toLowerCase() ? teamWord(t) : `${teamWord(t)} ${t.name}`)
  const openTeam = (t: Team) => k.button(teamLabel(t), () => bump($, { sel: { kind: 'team', ids: [t.id] } }), `open-team-${t.id}`)
  /** "Receives from", then a button for each line in. */
  const receives = () => k.field('receives', 'Receives from', k.row(...receivers()))
  if (isHub(n)) {
    const managed = g.teams.filter(t => t.lead === HUB)
    return (
      <Box flexDirection="column" gap={1}>
        {k.head('Agent', HUB_NAME)}
        {k.hint('This session. A path can end here, when an agent reports back; none starts here.')}
        {managed.length > 0 && k.field('manages', 'Manages', k.row(...managed.map(openTeam)))}
        {g.edges.some(e => e.to === n.id) && receives()}
      </Box>
    )
  }
  const f = await fieldsOf($, d, n)
  const isReadOnly = n.kind === 'preset' || n.kind === 'project'
  // A team or project agent follows its file as it is now: a model changed there since the agent joined is the one kept.
  if (isReadOnly) followFile($, d, n, f.model!)
  const team = g.teams.find(t => t.lead === n.id || t.members.includes(n.id))
  const councils = g.teams.filter(t => t.lead === n.id && t.kind === 'council')
  const workforces = g.teams.filter(t => t.lead === n.id && (t.kind ?? 'workforce') === 'workforce')
  const set = (key: string) => (v: string) => void (f[key] = v)
  const from = n.kind === 'draft' ? 'draft, not saved yet' : n.kind === 'mine' ? tilde(p, `${p.config}/agents/${n.agent}.md`) : n.kind === 'project' ? `.claude/agents/${n.agent}.md, read-only` : "the team's agent, read-only"
  const kindWord = n.kind === 'draft' ? 'Draft' : n.kind === 'mine' ? 'Your agent' : n.kind === 'project' ? 'Project agent' : 'Team agent'
  const runsOf = list.filter(r => r.slug === d.slug && r.costs[n.agent] !== undefined)
  const spent = runsOf.reduce((a, r) => a + (r.costs[n.agent] ?? 0), 0)
  const mine = cycles(g).filter(c => c.nodes.includes(n.id))
  const inLoop = new Set(mine.map(c => c.key))
  const hasSelfLoop = g.edges.some(e => e.from === n.id && e.to === n.id)
  const others = g.nodes.filter(o => !isHub(o) && o.id !== n.id)
  const outs = g.edges.filter(e => e.from === n.id)
  const handTo = g.nodes.filter(o => o.id !== n.id && !g.edges.some(e => e.from === n.id && e.to === o.id))
  // What the file says beyond the line on when to use it, cut short: the sheet is for the agent's place, not its whole text.
  const said = (n.when && f.description!.startsWith(n.when) ? f.description!.slice(n.when.length).replace(/^[.\s]+/, '') : f.description!).trim()
  // Who takes over: an agent on the canvas, or the one its seat names though it has not joined yet.
  const ups = [...new Set([...others.map(o => o.agent), ...(n.up ? [n.up] : [])])]
  const past = history(el, d, list, r => r.costs[n.agent] !== undefined || inLoop.has(r.key))
  const hasPast = list.some(r => r.slug === d.slug && (r.costs[n.agent] !== undefined || inLoop.has(r.key)))
  // A loop this agent is in: what it repeats until, who works and who checks, and a button that opens it.
  const loopEntry = (c: Cycle) => {
    const cfg = loopOf(d, c.key)
    const worker = who(d, c.worker)
    const judges = c.nodes.filter(id => id !== c.worker).map(id => who(d, id))
    const isWork = c.nodes.length === 1
    const hasCheck = cfg.check.trim() !== ''
    const checker = isWork ? (hasCheck ? clip(cfg.check, 28) : 'its check') : judges.join(' and ')
    const own = isWork && c.nodes[0] === n.id
    // The agent's own loop opens through makeLoop, which opens the sheet and says what the loop does.
    const open = () => (own ? makeLoop($, n.id) : bump($, { sel: { kind: 'loop', ids: [c.key] }, sheet: 'details' }))
    return (
      <Box key={`loop-${c.key}`} flexDirection="column">
        <Text key={`loop-says-${c.key}`} wrap="wrap">{`Repeat until ${checker} ${judges.length > 1 ? 'pass' : 'passes'}, up to ${plural(cfg.attempts, 'round')}`}</Text>
        <Text key={`loop-work-${c.key}`} dimColor wrap="wrap">
          {cap(`${worker} does the work`)}
        </Text>
        <Text key={`loop-check-${c.key}`} dimColor wrap="wrap">
          {isWork ? (hasCheck ? `Checked by ${checker}` : 'A check still to set') : cap(`${checker} ${judges.length > 1 ? 'check' : 'checks'} it`)}
        </Text>
        <Box key={`loop-open-row-${c.key}`}>{k.button(own ? 'Open its work loop' : `Open the loop with ${judges.join(' and ')}`, open, own ? 'loop-self' : `loop-open-${c.key}`)}</Box>
      </Box>
    )
  }
  // The group this agent leads or sits in, first on its card: the team's button, the one-press add, or one press to lead a group.
  const led = g.teams.filter(t => t.lead === n.id)
  const groupBits = [
    ...led.map(openTeam),
    ...(team && !led.includes(team) ? [openTeam(team)] : []),
    councils.length > 0 && k.button('+ Add seat', () => addSeat($, councils[0]!.id), 'council-add-seat'),
    workforces.length > 0 && k.button('+ Add member', () => addMember($, workforces[0]!.id), 'team-add-member'),
    led.length === 0 && k.button('Make group lead', () => makeGroupLead($, n.id), 'make-group-lead'),
  ].filter(Boolean)
  return (
    <Box flexDirection="column" gap={0}>
      {k.head(kindWord, n.agent, { sub: [f.model, from].filter(Boolean).join(' · ') })}
      <Box key="group-lead" gap={1} flexWrap="wrap" alignItems="center">
        <Text key="group-lead-label" dimColor>
          Group
        </Text>
        {groupBits}
      </Box>
      {n.warn === true && <Text color={WARN}>⚠ its description names another vendor's model; here it runs on Claude</Text>}
      {n.id.startsWith(JOIN_ID) && <Text dimColor>Joined when the main chat started it. New chats start without it.</Text>}
      {isReadOnly ? k.field('name', 'Name', k.value(n.agent, 'name-value')) : <Input key="name" label="Name" value={f.name} placeholder="planner" onInput={set('name')} onSubmit={set('name')} />}
      {isReadOnly ? (
        k.field('model', 'Model', k.value(f.model!, 'model-value', true))
      ) : (
        <Select key="model" label="Model" value={f.model} options={MODELS.map(m => ({ value: m, label: m }))} onSelect={v => void ((f.model = v), isModel(v) && (f.name = seatNameFor(d, n.id, f.name ?? n.agent, v)), bump($))} />
      )}
      <Input key={`when-${n.id}`} label="Pick it when" rows={2} value={n.when ?? ''} placeholder="The work Claude Code sends this agent" onSubmit={v => edit($, { t: 'node', id: n.id, when: v.trim().slice(0, WHEN_MAX) })} />
      {!isReadOnly && <Input key="description" label="Description" rows={2} value={f.description} placeholder="What it does, when to use it" onInput={set('description')} onSubmit={set('description')} />}
      {isReadOnly &&
        said !== '' &&
        k.field(
          'description',
          'Description',
          <Text key="description-value" wrap="wrap">
            {clip(said, 140)}
          </Text>,
        )}
      {!isReadOnly && <Input key="prompt" label="Instructions" rows={3} value={f.prompt} placeholder="How it works" onInput={set('prompt')} onSubmit={set('prompt')} />}
      <Box key="agent-selects" gap={1} flexWrap="wrap" alignItems="flex-end">
        <Select key="group" label="Team" value={n.group ?? ''} options={[{ value: '', label: 'None' }, ...groupsOf(g, n.group).map(v => ({ value: v, label: v }))]} onSelect={v => edit($, { t: 'node', id: n.id, group: v })} />
        <Select key="pool" label="Run at once" value={String(n.pool ?? 1)} options={Array.from({ length: POOL_MAX }, (_, i) => ({ value: String(i + 1), label: i === 0 ? 'One' : `Up to ${i + 1}` }))} onSelect={v => edit($, { t: 'node', id: n.id, pool: Number(v) > 1 ? Number(v) : 0 })} />
        <Select key="up" label="If stuck, hand to" value={n.up ?? ''} options={[{ value: '', label: 'Nobody' }, ...ups.map(o => ({ value: o, label: o }))]} onSelect={v => edit($, { t: 'node', id: n.id, up: v })} />
      </Box>
      {k.field('loops', 'Loops', ...mine.map(loopEntry), !hasSelfLoop && <Box key="loop-self-row">{k.button('Repeat until checked', () => makeLoop($, n.id), 'loop-self')}</Box>)}
      {others.length > 0 && <Select key="loop-with" label="Review loop with" value="" options={[{ value: '', label: 'Pick an agent…' }, ...others.map(o => ({ value: o.id, label: o.agent }))]} onSelect={v => (v ? makeLoop($, n.id, v) : undefined)} />}
      {(outs.length > 0 || handTo.length > 0) &&
        k.field(
          'hand-offs',
          'Hands result to',
          ...outs.map(e => {
            const text = `${e.to === n.id ? 'itself' : who(d, e.to)}${e.text ? ` · ${clip(e.text, 48)}` : ''}`
            const go = () => pickNode($, e.to)
            return (
              <Box key={`hand-${e.id}`} gap={1} alignItems="center" flexWrap="wrap">
                {k.button('Hand result to', go, `hand-words-${e.id}`)}
                {k.button(text, go, `out-${e.id}`)}
              </Box>
            )
          }),
          handTo.length > 0 && (
            <Select key="hand-to" value="" options={[{ value: '', label: 'Pick an agent…' }, ...handTo.map(o => ({ value: o.id, label: isHub(o) ? HUB_NAME : o.agent }))]} onSelect={v => (v ? edit($, { t: 'connect', edge: { id: newEdgeId(g), from: n.id, to: v, text: '' } }) : undefined)} />
          ),
        )}
      {g.edges.some(e => e.to === n.id) && receives()}
      {k.row(
        !isReadOnly && k.button('Save', () => saveAgent($, n.id), 'save'),
        isReadOnly && k.button('Make my own copy', () => addCopy($, `node:${n.id}`), 'own-copy'),
        k.button('Remove', () => edit($, { t: 'del', nodes: [n.id], edges: [] }, { sel: NO_SEL, sheet: 'none' }), 'remove'),
        n.kind === 'mine' && k.button('Delete file', () => removeFile($, n.id), 'retire'),
      )}
      {runsOf.length > 0 && k.section('Spent', <Text>{`${money(spent)} in ${plural(runsOf.length, 'run')}`}</Text>)}
      {hasPast && k.section('History', past)}
    </Box>
  )
}

function edgeDetails($: Api, el: El, d: Doc, id: string): RenderNode {
  const { Box, Text, Input } = el
  const k = kit($, el)
  const e = d.graph.edges.find(x => x.id === id)
  if (!e) return <Box flexDirection="column">{k.head('Hand-off')}<Text dimColor>That line is gone.</Text></Box>
  const a = who(d, e.from)
  const b = who(d, e.to)
  const c = cycles(d.graph).find(l => l.edges.includes(e.id))
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Hand-off')}
      <Text bold>{`${e.from === e.to ? `${a} ↻` : `${a} → ${b}`}${c ? ` · loop ${c.n}` : ''}`}</Text>
      <Input key="edge-text" label="Hand-off" rows={2} value={e.text} placeholder={`What ${a} tells ${b}`} onSubmit={v => edit($, { t: 'edge', id: e.id, text: v.slice(0, 2000) })} />
      {k.row(
        e.from !== e.to && e.to !== HUB && k.button('Reverse', () => edit($, { t: 'edge', id: e.id, reverse: true }), 'reverse'),
        k.button('Delete', () => edit($, { t: 'del', nodes: [], edges: [e.id] }, { sel: NO_SEL, sheet: 'none' }), 'delete-edge'),
      )}
    </Box>
  )
}

function pathDetails($: Api, el: El, d: Doc, id: string): RenderNode {
  const { Box, Text, Input } = el
  const k = kit($, el)
  const p = d.graph.paths.find(x => x.id === id)
  if (!p) return <Box flexDirection="column">{k.head('Path')}<Text dimColor>That path is gone.</Text></Box>
  const f = fields.get(`path:${id}`) ?? {}
  fields.set(`path:${id}`, f)
  const keep = (key: string) => (v: string) => void (f[key] = v)
  const isOn = p.command !== '' || f.commandOn === '1'
  const loop = loopOfPath(d, p)
  const text = f.text ?? p.text
  const label = pathLabel(d.graph, { ...p, name: '' })
  const said = d.notes.filter(n => n.includes(pathLabel(d.graph, p)) || (p.command !== '' && n.includes(`/${p.command}`)))
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Path')}
      <Text bold wrap="wrap">
        {label}
      </Text>
      <Input key="path-name" label="Name" value={f.name ?? p.name} placeholder="ship-it" onInput={keep('name')} onSubmit={v => (delete f.name, setPath($, id, { name: v.trim().slice(0, 60) }))} />
      <Input
        key="path-text"
        label="Instruction"
        rows={3}
        value={text}
        placeholder="What the agents on this path do, in order"
        onInput={keep('text')}
        onSubmit={v => {
          if (v.length > PATH_TEXT) return say($, `Too long: ${thousands(v.length)} of ${thousands(PATH_TEXT)} characters.`)
          delete f.text
          return setPath($, id, { text: v })
        }}
      />
      {text.length > PATH_TEXT * 0.9 && <Text color={text.length > PATH_TEXT ? WARN : undefined} dimColor={text.length <= PATH_TEXT}>{`${thousands(text.length)} of ${thousands(PATH_TEXT)}`}</Text>}
      {k.toggle('path-command', isOn, 'Use as /command', () => toggleCommand($, id))}
      {isOn && (
        <Input key="command-name" label="Slash command" value={f.command ?? p.command} placeholder={commandOf(p.name) || 'ship-it'} onInput={keep('command')} onSubmit={v => nameCommand($, id, v)} />
      )}
      {p.command !== '' && k.hint(`/${p.command} <goal> runs this path from the prompt. Its file is in Claude Code's commands folder.`)}
      {said.map(n => (
        <Text color={WARN} wrap="wrap">
          {n}
        </Text>
      ))}
      {k.row(
        loop && k.button('Run', () => runPath($, p.id), 'run-path'),
        k.button('Delete', () => edit($, { t: 'unpath', id: p.id }, { sel: NO_SEL, sheet: 'none' }), 'delete-path'),
      )}
      {blocksSection($, el, d, d.flows[`path:${p.id}`], p.nodes.filter(n => n !== HUB).map(n => nodeOf(d, n)?.agent ?? n), 'path', p.id)}
    </Box>
  )
}

// ---------------------------------------------------------------- blocks: a loop body built from control blocks (agentgraph blocks)

type Bk = Record<string, unknown>
type BlockRun = { run: string; status: string; reason: string }
type BlocksEntry = { blocks: Bk | null; problem: string; runs: BlockRun[]; at: number; error: string }
type BkAt = (string | number)[]

const BK_FRESH_MS = 15000
const BK_KINDS = ['agent', 'judge', 'check', 'branch', 'parallel', 'for_each', 'escalate', 'call'] as const
type BkKind = (typeof BK_KINDS)[number]
const BK_WORDS: Record<BkKind, string> = { agent: 'Agent', judge: 'Judge', check: 'Check', branch: 'If / else', parallel: 'At once', for_each: 'For each', escalate: 'Escalate', call: 'Call a flow' }
const BK_MARK: Record<BkKind, string> = { agent: '◆', judge: '⚖', check: '✓', branch: '⑂', parallel: '⇉', for_each: '∀', escalate: '⇡', call: '↪' }
/** What each block in the palette starts as; an agent or judge starts on the flow's first agent. */
function bkTemplate(kind: BkKind, agent: string): Bk {
  switch (kind) {
    case 'agent':
      return { kind: 'agent', agent, task: 'Work toward the goal: {goal}' }
    case 'judge':
      return { kind: 'agent', agent, task: 'Judge the work against the goal from the files themselves.', verdict: true, session: 'fresh' }
    case 'check':
      return { kind: 'check', command: '' }
    case 'branch':
      return { kind: 'branch', if: { last: 'fail' }, then: [], else: [] }
    case 'parallel':
      return { kind: 'parallel', join: 'all', lanes: [[], []] }
    case 'for_each':
      return { kind: 'for_each', items: ['first'], as: 'item', body: [] }
    case 'escalate':
      return { kind: 'escalate', ladder: [{ after: 0, body: [] }, { after: 2, body: [] }] }
    case 'call':
      return { kind: 'call', flow: '' }
  }
}

const bkData = new Map<string, BlocksEntry>()
const bkLoading = new Set<string>()
const bkRuns = new Map<string, Bk>()
let bkOpen = ''

const isBk = (v: unknown): v is Bk => typeof v === 'object' && v !== null && !Array.isArray(v)
const bkKind = (b: Bk): BkKind => (b.kind === 'agent' && b.verdict === true ? 'judge' : (BK_KINDS as readonly string[]).includes(String(b.kind)) ? (b.kind as BkKind) : 'agent')
const bkText = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))

/** Reads a flow's blocks and block runs into the cache, then draws again. */
async function bkLoad($: Api, slug: string, fid: string, force = false) {
  const had = bkData.get(fid)
  if (bkLoading.has(fid) || (!force && had && Date.now() - had.at < BK_FRESH_MS)) return
  bkLoading.add(fid)
  try {
    const p = await where($)
    const got = await builder($, { op: 'blocks-read', structure: structureOf(p, slug), flow: fid }, 30000)
    bkData.set(fid, {
      blocks: isBk(got.blocks) ? got.blocks : null,
      problem: str(got.problem),
      runs: Array.isArray(got.runs) ? (got.runs as BlockRun[]) : [],
      at: Date.now(),
      error: got.error ?? '',
    })
    if (bkOpen && (bkData.get(fid)?.runs ?? []).some(r => r.run === bkOpen)) await bkReadRun($, slug, bkOpen, false)
  } finally {
    bkLoading.delete(fid)
  }
  await redraw($)
}

async function bkReadRun($: Api, slug: string, run: string, draw = true) {
  const p = await where($)
  const got = await builder($, { op: 'blocks-status', structure: structureOf(p, slug), run }, 20000)
  bkRuns.set(run, got.error !== undefined ? { error: got.error } : isBk(got.run) ? got.run : {})
  if (draw) await bump($)
}

/** The draft of a flow's blocks: what the sheet holds, else what is saved, as JSON text. */
function bkDraftText(fid: string): string {
  const f = fields.get(`blocks:${fid}`)
  if (f?.json !== undefined) return f.json
  const saved = bkData.get(fid)?.blocks
  if (!saved) return ''
  const { version: _v, flow: _f, ...rest } = saved
  return JSON.stringify(rest, null, 2)
}

function bkParse(text: string): { doc: Bk | null; why: string } {
  if (!text.trim()) return { doc: null, why: '' }
  try {
    const doc: unknown = JSON.parse(text)
    return isBk(doc) ? { doc, why: '' } : { doc: null, why: 'The blocks must be one JSON object.' }
  } catch (e) {
    return { doc: null, why: `Not valid JSON yet: ${e instanceof Error ? e.message : String(e)}` }
  }
}

const bkNew = (): Bk => ({ repeat: { attempts: 5, until: 'body' }, body: [] })

/** The value at `at` inside `doc` (a sequence, a block or a field). */
function bkGet(doc: Bk, at: BkAt): unknown {
  let v: unknown = doc
  for (const step of at) v = Array.isArray(v) ? v[step as number] : isBk(v) ? v[step as string] : undefined
  return v
}

/** Changes the draft of a flow's blocks: parses it (an empty draft starts a new one), runs `fn` on it, and keeps the result. */
function bkChange($: Api, fid: string, fn: (doc: Bk) => void, draw = true): unknown {
  const f = fields.get(`blocks:${fid}`) ?? {}
  fields.set(`blocks:${fid}`, f)
  const text = bkDraftText(fid)
  const { doc, why } = bkParse(text)
  if (why) return say($, 'Fix the JSON before changing the blocks.')
  const next = doc ?? bkNew()
  if (!Array.isArray(next.body)) next.body = []
  fn(next)
  f.json = JSON.stringify(next, null, 2)
  return draw ? bump($) : undefined
}

async function bkWrite($: Api, slug: string, fid: string, request: Record<string, unknown>, said: string) {
  await say($, 'Working…')
  const p = await where($)
  const got = await builder($, { ...request, structure: structureOf(p, slug), flow: fid }, 60000)
  if (got.error !== undefined) return say($, `Not done: ${got.error}`)
  const f = fields.get(`blocks:${fid}`)
  if (f) delete f.json
  bkData.set(fid, { blocks: isBk(got.blocks) ? got.blocks : null, problem: str(got.problem), runs: Array.isArray(got.runs) ? (got.runs as BlockRun[]) : [], at: Date.now(), error: '' })
  return say($, said)
}

async function bkStart($: Api, slug: string, fid: string) {
  const f = fields.get(`blocks:${fid}`) ?? {}
  const draft = bkDraftText(fid)
  const saved = bkData.get(fid)?.blocks
  if (!saved) return say($, 'Save the blocks first.')
  if (f.json !== undefined && bkParse(draft).doc && JSON.stringify(bkParse(draft).doc) !== bkDraftOfSaved(saved)) return say($, 'Save your edits first: a run uses the saved blocks.')
  const p = await where($)
  if (!p.cwd) return say($, 'This session has no folder for the run to work in.')
  await say($, 'Starting the blocks…')
  const got = await builder($, { op: 'blocks-start', structure: structureOf(p, slug), flow: fid, goal: (f.goal ?? '').trim() }, 90000)
  if (got.error !== undefined) return say($, `Not started: ${got.error}`)
  bkOpen = str(got.run)
  await bkLoad($, slug, fid, true)
  return say($, `Started block run ${bkOpen}.`)
}

function bkDraftOfSaved(saved: Bk): string {
  const { version: _v, flow: _f, ...rest } = saved
  return JSON.stringify(rest)
}

/** What a block does, in a line. */
function bkWhat(b: Bk): string {
  const kind = bkKind(b)
  const cond = isBk(b.if) ? b.if : {}
  const what =
    kind === 'agent' || kind === 'judge'
      ? `${bkText(b.agent) || '?'}: ${bkText(b.task).split('\n')[0]}`
      : kind === 'check'
        ? bkText(b.command) || 'no command yet'
        : kind === 'call'
          ? `${bkText(b.flow) || 'no flow yet'}${b.goal ? ` · ${bkText(b.goal)}` : ''}`
          : kind === 'branch'
            ? `if ${cond.last ? `the last block ${cond.last === 'pass' ? 'passed' : 'failed'}` : `${bkText(cond.block)} ${cond.is === 'pass' ? 'passed' : 'failed'}`}`
            : kind === 'parallel'
              ? `${Array.isArray(b.lanes) ? b.lanes.length : 0} lanes · join ${bkText(b.join) || 'all'}`
              : kind === 'for_each'
                ? `${bkText(b.as) || 'item'} in ${Array.isArray(b.items) ? b.items.map(bkText).join(', ') : ''}`
                : `${Array.isArray(b.ladder) ? b.ladder.length : 0} rungs`
  return clip(`${what}${b.id ? ` #${bkText(b.id)}` : ''}${b.keep_going ? ' · keeps going' : ''}`, 140)
}

/** The sequences a block holds: [label, where it is]. */
function bkMouths(b: Bk, at: BkAt): [string, BkAt][] {
  const kind = bkKind(b)
  if (kind === 'branch') return [['then', [...at, 'then']], ['else', [...at, 'else']]]
  if (kind === 'parallel') return (Array.isArray(b.lanes) ? b.lanes : []).map((_, i) => [`lane ${i + 1}`, [...at, 'lanes', i]] as [string, BkAt])
  if (kind === 'for_each') return [['each', [...at, 'body']]]
  if (kind === 'escalate')
    return (Array.isArray(b.ladder) ? b.ladder : []).map((r, i) => [`from attempt ${(Number(isBk(r) ? r.after : 0) || 0) + 1}`, [...at, 'ladder', i, 'body']] as [string, BkAt])
  return []
}

/** Every sequence in the draft a palette block can go into, outermost first. */
function bkTargets(doc: Bk | null): { value: string; label: string }[] {
  const out = [{ value: '["body"]', label: 'the main steps' }]
  const walk = (seq: unknown, at: BkAt, name: string, depth: number) => {
    if (!Array.isArray(seq) || depth > 3) return
    seq.forEach((b, i) => {
      if (!isBk(b)) return
      for (const [label, inner] of bkMouths(b, [...at, i])) {
        const here = `${name}${name ? ' › ' : ''}${BK_WORDS[bkKind(b)]} ${i + 1} · ${label}`
        out.push({ value: JSON.stringify(inner), label: here })
        walk(bkGet(doc!, inner), inner, here, depth + 1)
      }
    })
  }
  if (doc) walk(doc.body, ['body'], '', 0)
  return out
}

/** What each kind of block does, as the add menu says it. */
const BK_SAYS: Record<BkKind, string> = {
  agent: 'one agent takes a turn',
  judge: 'an agent whose verdict passes or fails',
  check: 'a command that must pass',
  branch: 'one way if the step before passed, another if it failed',
  parallel: 'lanes that run at the same time',
  for_each: 'the same steps for each item',
  escalate: 'stronger steps on later attempts',
  call: 'another flow, run as one step',
}

/** The blocks sections opened, by graph and the loop or path they are on: shut, each is one line saying what it holds. */
const bkShown = new Set<string>()

function blocksSection($: Api, el: El, d: Doc, fid: string | undefined, agents: string[], who: 'loop' | 'path', of: string): RenderNode {
  const { Box, Text, Button, Input, Select } = el
  const k = kit($, el)
  const place = `${d.slug}|${who}|${of}`
  const isShown = bkShown.has(place)
  const what = who === 'loop' ? 'each attempt' : 'this path'
  const opener = (summary: string) => (
    <Button key="bk-show" label={`${isShown ? '▾' : '▸'} Blocks · ${summary}`} plain onPress={() => (isShown ? bkShown.delete(place) : bkShown.add(place), bump($))} />
  )
  if (!fid)
    return (
      <Box key="bk" flexDirection="column" gap={1}>
        {opener('not in agentgraph yet')}
        {isShown && (
          <Box flexDirection="column" gap={1} paddingLeft={2}>
            {k.hint(`Blocks build ${what} from steps. This ${who} is not in agentgraph yet: save its agents, then it syncs.`)}
            <Box>{k.button('Sync now', async () => (await sync($, d.slug), bump($)), 'bk-sync')}</Box>
          </Box>
        )}
      </Box>
    )
  const entry = bkData.get(fid)
  void bkLoad($, d.slug, fid)
  const f = fields.get(`blocks:${fid}`) ?? {}
  fields.set(`blocks:${fid}`, f)
  const draft = bkDraftText(fid)
  const { doc, why } = bkParse(draft)
  const isEdited = f.json !== undefined && (!entry?.blocks || !doc || JSON.stringify(doc) !== bkDraftOfSaved(entry.blocks))
  const runs = entry?.runs ?? []
  const isLive = runs.some(r => r.status === 'queued' || r.status === 'running')
  const savedSteps = entry?.blocks && Array.isArray(entry.blocks.body) ? entry.blocks.body.length : 0
  const summary = !entry
    ? 'reading…'
    : entry.error
      ? 'could not be read'
      : `${entry.blocks ? `${plural(savedSteps, 'step')} saved` : `none: build ${what} from steps`}${isEdited ? ' · edits not saved' : ''}${isLive ? ' · running' : ''}`
  if (!isShown)
    return (
      <Box key="bk" flexDirection="column">
        {opener(summary)}
      </Box>
    )
  const targets = bkTargets(doc)
  const target = f.target && targets.some(t => t.value === f.target) ? f.target : '["body"]'
  const allAgents = [...new Set([...agents, ...d.graph.nodes.filter(n => !isHub(n) && n.kind !== 'draft').map(n => n.agent)])]
  const flowIds = [...new Set(Object.values(d.flows))].filter(x => x !== fid)
  const flowLabel = (id: string) => {
    const pid = Object.entries(d.flows).find(([key, v]) => v === id && key.startsWith('path:'))?.[0]?.slice(5)
    const path = pid ? d.graph.paths.find(x => x.id === pid) : undefined
    return path ? `${pathLabel(d.graph, path)} (${id})` : id
  }
  const set = (at: BkAt, field: string, value: unknown, draw = true) =>
    bkChange(
      $,
      fid,
      doc => {
        const b = bkGet(doc, at)
        if (!isBk(b)) return
        if (value === undefined || value === '') delete b[field]
        else b[field] = value
      },
      draw,
    )
  const move = (at: BkAt, by: number) =>
    bkChange($, fid, doc => {
      const seq = bkGet(doc, at.slice(0, -1))
      const i = at[at.length - 1] as number
      if (!Array.isArray(seq) || i + by < 0 || i + by >= seq.length) return
      ;[seq[i], seq[i + by]] = [seq[i + by], seq[i]]
      f.open = [...at.slice(0, -1), i + by].join('.')
    })
  const drop = (at: BkAt) =>
    bkChange($, fid, doc => {
      const seq = bkGet(doc, at.slice(0, -1))
      if (Array.isArray(seq)) seq.splice(at[at.length - 1] as number, 1)
      f.open = ''
    })
  const add = (kind: BkKind) =>
    bkChange($, fid, x => {
      const into = JSON.parse(target) as BkAt
      const seq = bkGet(x, into)
      const block = bkTemplate(kind, agents[0] ?? allAgents[0] ?? '')
      if (Array.isArray(seq)) seq.push(block)
      else if (Array.isArray(x.body)) x.body.push(block)
      f.open = Array.isArray(seq) ? `${into.join('.')}.${seq.length - 1}` : `body.${Array.isArray(x.body) ? x.body.length - 1 : 0}`
    })
  // One step: a line that opens it (its kind, then what it does, muted); open, its settings under it, each with its label
  // above, and its moves. The steps a branch, lanes at once, a for-each or an escalate holds are listed under it, indented,
  // each list under a muted label saying when it runs.
  const row = (b: Bk, at: BkAt, depth: number): RenderChildren => {
    const kind = bkKind(b)
    const addr = at.join('.')
    const settings: RenderChildren[] = []
    if (kind === 'agent' || kind === 'judge') {
      settings.push(
        <Select key={`bk-agent-${addr}`} label="Agent" value={bkText(b.agent)} options={[...(allAgents.includes(bkText(b.agent)) ? [] : [{ value: bkText(b.agent), label: bkText(b.agent) || 'Pick an agent…' }]), ...allAgents.map(a => ({ value: a, label: a }))]} onSelect={v => set(at, 'agent', v)} />,
        <Input key={`bk-task-${addr}`} label="Task" rows={2} value={bkText(b.task)} placeholder="What this turn does; {goal} is the run's goal" onInput={v => void set(at, 'task', v, false)} onSubmit={v => set(at, 'task', v)} />,
        k.toggle(`bk-fresh-${addr}`, b.session === 'fresh', 'In a fresh session', () => set(at, 'session', b.session === 'fresh' ? undefined : 'fresh')),
        k.toggle(`bk-verdict-${addr}`, b.verdict === true, 'Judges: its verdict passes or fails the step', () => set(at, 'verdict', b.verdict === true ? undefined : true)),
      )
    } else if (kind === 'check') {
      settings.push(<Input key={`bk-command-${addr}`} label="Command" value={bkText(b.command)} placeholder="npm test" onInput={v => void set(at, 'command', v, false)} onSubmit={v => set(at, 'command', v)} />)
    } else if (kind === 'call') {
      settings.push(
        <Select key={`bk-flow-${addr}`} label="Flow" value={bkText(b.flow)} options={[{ value: '', label: 'Pick a flow…' }, ...flowIds.map(id => ({ value: id, label: flowLabel(id) }))]} onSelect={v => set(at, 'flow', v)} />,
        <Input key={`bk-goal-${addr}`} label="Goal" value={bkText(b.goal)} placeholder="Its goal (default: this run's)" onInput={v => void set(at, 'goal', v, false)} onSubmit={v => set(at, 'goal', v)} />,
      )
    } else if (kind === 'branch') {
      const cond = isBk(b.if) ? b.if : {}
      settings.push(
        <Select key={`bk-if-${addr}`} label="When" value={cond.last === 'pass' ? 'pass' : 'fail'} options={[{ value: 'fail', label: 'the step before failed' }, { value: 'pass', label: 'the step before passed' }]} onSelect={v => set(at, 'if', { last: v })} />,
      )
    } else if (kind === 'parallel') {
      const lanes = Array.isArray(b.lanes) ? b.lanes : []
      settings.push(
        <Select key={`bk-join-${addr}`} label="Passes when" value={b.join === 'any' ? 'any' : 'all'} options={[{ value: 'all', label: 'every lane passes' }, { value: 'any', label: 'any lane passes' }]} onSelect={v => set(at, 'join', v)} />,
        k.field(
          `bk-par-${addr}`,
          'Lanes',
          <Box key={`bk-par-${addr}`} gap={1} alignItems="center" flexWrap="wrap">
            <Text key={`bk-par-${addr}-n`}>{plural(lanes.length, 'lane')}</Text>
            {lanes.length < 8 && k.button('+ Lane', () => set(at, 'lanes', [...lanes, []]), `bk-lane-${addr}`)}
            {lanes.length > 2 && k.button('− Lane', () => set(at, 'lanes', lanes.slice(0, -1)), `bk-unlane-${addr}`)}
          </Box>,
        ),
      )
    } else if (kind === 'for_each') {
      const items = Array.isArray(b.items) ? b.items.map(bkText) : []
      settings.push(
        <Input key={`bk-items-${addr}`} label="Items" value={items.join(', ')} placeholder="api, web, docs" onInput={v => void set(at, 'items', v.split(',').map(x => x.trim()).filter(Boolean), false)} onSubmit={v => set(at, 'items', v.split(',').map(x => x.trim()).filter(Boolean))} />,
        <Input key={`bk-as-${addr}`} label="Each is called" value={bkText(b.as) || 'item'} placeholder="item" onInput={v => void set(at, 'as', v.trim(), false)} onSubmit={v => set(at, 'as', v.trim())} />,
        k.toggle(`bk-each-par-${addr}`, b.parallel === true, 'Run the items at the same time', () => set(at, 'parallel', b.parallel === true ? undefined : true)),
      )
    } else if (kind === 'escalate') {
      const ladder = Array.isArray(b.ladder) ? b.ladder.filter(isBk) : []
      const last = Number(ladder[ladder.length - 1]?.after ?? 0) || 0
      settings.push(<Box key={`bk-rungs-${addr}`}>{k.button('+ Rung', () => set(at, 'ladder', [...ladder, { after: last + 2, body: [] }]), `bk-rung-${addr}`)}</Box>)
    }
    settings.push(k.toggle(`bk-keep-${addr}`, b.keep_going === true, 'Keep going when it fails', () => set(at, 'keep_going', b.keep_going === true ? undefined : true)))
    const isOpen = f.open === addr
    const seq = doc ? bkGet(doc, at.slice(0, -1)) : undefined
    const i = at[at.length - 1] as number
    const count = Array.isArray(seq) ? seq.length : 0
    const mouths = depth < 4 ? bkMouths(b, at) : []
    return (
      <Box key={`bk-row-${addr}`} flexDirection="column">
        <Box key={`bk-head-${addr}`} gap={1} alignItems="center">
          <Button key={`bk-open-${addr}`} label={`${isOpen ? '▾' : '▸'} ${BK_MARK[kind]} ${BK_WORDS[kind]}`} plain onPress={() => ((f.open = isOpen ? '' : addr), bump($))} />
          <Text key={`bk-what-${addr}`} dimColor wrap="truncate-end">
            {bkWhat(b)}
          </Text>
        </Box>
        {isOpen && (
          <Box key={`bk-fields-${addr}`} flexDirection="column" gap={1} paddingLeft={2} marginBottom={1}>
            {settings}
            <Box key={`bk-moves-${addr}`} gap={1} flexWrap="wrap">
              {i > 0 && k.button('↑ Up', () => move(at, -1), `bk-up-${addr}`)}
              {i < count - 1 && k.button('↓ Down', () => move(at, 1), `bk-down-${addr}`)}
              {k.button('Remove', () => drop(at), `bk-del-${addr}`)}
            </Box>
          </Box>
        )}
        {mouths.map(([label, inner]) => {
          const held = doc ? bkGet(doc, inner) : undefined
          const kids = Array.isArray(held) ? held.filter(isBk) : []
          const at2 = inner.join('.')
          return (
            <Box key={`bk-in-${at2}`} flexDirection="column" paddingLeft={2}>
              {kind !== 'for_each' && (
                <Text key={`bk-in-label-${at2}`} size="caption" dimColor>
                  {cap(label)}
                </Text>
              )}
              {kids.length ? (
                kids.slice(0, 40).map((kb, j) => row(kb, [...inner, j], depth + 1))
              ) : (
                <Text key={`bk-empty-${at2}`} dimColor>
                  Nothing here yet
                </Text>
              )}
            </Box>
          )
        })}
      </Box>
    )
  }
  const repeat = doc && isBk(doc.repeat) ? doc.repeat : {}
  const check = doc && isBk(doc.check) ? bkText(doc.check.command) : ''
  const until = repeat.until === 'check' ? 'check' : 'body'
  const body = doc && Array.isArray(doc.body) ? doc.body.filter(isBk) : []
  const steps = (
    <Box key="bk-tree" flexDirection="column">
      {body.length === 0 && <Text dimColor wrap="wrap">None yet: add one below, or start from the drawing.</Text>}
      {body.slice(0, 60).map((b, i) => row(b, ['body', i], 1))}
    </Box>
  )
  const isRaw = f.raw === '1'
  const setCheck = (v: string, draw = true) => bkChange($, fid, x => void (v.trim() ? (x.check = { ...(isBk(x.check) ? x.check : {}), command: v }) : delete x.check), draw)
  return (
    <Box key="bk" flexDirection="column" gap={1}>
      {opener(summary)}
      <Box flexDirection="column" gap={1} paddingLeft={2}>
        {k.hint(`Build ${what} from steps instead of one prompt: agent turns, judges, checks, if / else, lanes at once, and more.`)}
        {entry?.error && <Text color={WARN} wrap="wrap">{entry.error}</Text>}
        {entry?.problem && <Text color={WARN} wrap="wrap">{`The saved blocks cannot be used: ${entry.problem}`}</Text>}
        {!entry && <Text dimColor>Reading the blocks…</Text>}
        {doc &&
          who === 'loop' &&
          k.section(
            'Repeat',
            <Box key="bk-repeat" flexDirection="column" gap={1}>
              <Input key="bk-attempts" label="Times, at most" value={bkText(repeat.attempts) || '5'} placeholder="5" onSubmit={v => bkChange($, fid, x => void (x.repeat = { ...(isBk(x.repeat) ? x.repeat : {}), attempts: Math.max(1, Math.min(50, Math.round(Number(v)) || 5)) }))} />
              <Select key="bk-until" label="Until" value={until} options={[{ value: 'body', label: 'the steps pass' }, { value: 'check', label: 'a check passes' }]} onSelect={v => bkChange($, fid, x => void (x.repeat = { ...(isBk(x.repeat) ? x.repeat : {}), until: v }))} />
              {until === 'check' && <Input key="bk-check" label="Check" value={check} placeholder="npm test" onInput={v => void setCheck(v, false)} onSubmit={v => setCheck(v)} />}
            </Box>,
          )}
        {doc && k.section('Steps', steps)}
        {!doc && entry && !why && k.hint('No steps yet: add one below, or start from the drawing.')}
        {!why &&
          k.section(
            'Add a step',
            <Box key="bk-palette" flexDirection="column" gap={1}>
              {targets.length > 1 && <Select key="bk-target" label="Into" value={target} options={targets} onSelect={v => ((f.target = v), bump($))} />}
              <Box key="bk-blocks" flexDirection="row" flexWrap="wrap" gap={1}>
                {BK_KINDS.map(kind => k.button(`${BK_MARK[kind]} ${BK_WORDS[kind]}`, () => add(kind), `bk-add-${kind}`, `${BK_WORDS[kind]} · ${BK_SAYS[kind]}`))}
              </Box>
            </Box>,
          )}
        <Box key="bk-actions" flexDirection="column">
          {k.row(
            k.button(
              'Save blocks',
              () => {
                const got = bkParse(bkDraftText(fid))
                if (!got.doc) return say($, got.why || 'There are no blocks to save.')
                return bkWrite($, d.slug, fid, { op: 'blocks-save', blocks: got.doc }, 'Blocks saved.')
              },
              'bk-save',
            ),
            k.button(entry?.blocks ? 'Replace with the drawing' : 'Start from the drawing', () => bkWrite($, d.slug, fid, { op: 'blocks-init', ...(check ? { check } : {}) }, `Blocks drawn from ${agents.join(' → ')}. Add a check to repeat until it passes.`), 'bk-init'),
          )}
          {k.row(
            isEdited && k.button('Discard edits', () => (delete f.json, bump($)), 'bk-discard'),
            entry?.blocks && k.button('Remove blocks', () => bkWrite($, d.slug, fid, { op: 'blocks-remove' }, 'Blocks removed.'), 'bk-remove'),
            k.toggle('bk-raw', isRaw || why !== '', 'Edit as JSON', () => ((f.raw = isRaw ? '' : '1'), bump($))),
          )}
          {isEdited && k.hint('Not saved yet: a run uses the saved blocks.')}
        </Box>
        {(isRaw || why !== '') && <Input key={`bk-json-${fid}`} label="JSON" rows={8} value={draft} placeholder='{"repeat": {"attempts": 5, "until": "body"}, "body": []}' onInput={v => void (f.json = v)} onSubmit={v => ((f.json = v), bump($))} />}
        {why && <Text color={WARN} wrap="wrap">{why}</Text>}
        {entry?.blocks &&
          k.section(
            'Run the blocks',
            <Box key="bk-run" flexDirection="column" gap={1}>
              <Input key="bk-goal" label="Goal" value={f.goal ?? ''} placeholder={entry.blocks.goal ? `saved: ${clip(bkText(entry.blocks.goal), 40)}` : 'What this run is for'} onInput={v => void (f.goal = v)} onSubmit={v => ((f.goal = v), bkStart($, d.slug, fid))} />
              <Box>{k.button('Run blocks', () => bkStart($, d.slug, fid), 'bk-start')}</Box>
            </Box>,
          )}
        {runs.length > 0 &&
          k.section(
            'Block runs',
            <Box key="bk-runs" flexDirection="column">
              {runs.map(r => {
                const isOpen = bkOpen === r.run
                const detail = bkRuns.get(r.run)
                const steps = detail && Array.isArray(detail.steps) ? detail.steps.filter(isBk) : []
                const live = r.status === 'queued' || r.status === 'running'
                return (
                  <Box key={`bk-run-${r.run}`} flexDirection="column">
                    <Box gap={1} alignItems="center">
                      <Button
                        key={`bk-open-run-${r.run}`}
                        label={`${isOpen ? '▾' : '▸'} ${r.run} · ${r.status}${r.reason && !/^(the check exited 0|the body passed)$/.test(r.reason) ? ` · ${clip(r.reason, 60)}` : ''}`}
                        plain
                        onPress={async () => {
                          bkOpen = isOpen ? '' : r.run
                          if (bkOpen) await bkReadRun($, d.slug, r.run)
                          else await bump($)
                        }}
                      />
                      {live && k.button('Cancel', async () => { const p = await where($); const got = await builder($, { op: 'blocks-cancel', structure: structureOf(p, d.slug), run: r.run }); await say($, got.error !== undefined ? `Not cancelled: ${got.error}` : 'Cancel requested.'); await bkLoad($, d.slug, fid, true) }, `bk-cancel-${r.run}`)}
                      {live && k.button('Refresh', () => bkLoad($, d.slug, fid, true), `bk-refresh-${r.run}`)}
                    </Box>
                    {isOpen && detail?.error !== undefined && <Text color={WARN}>{bkText(detail.error)}</Text>}
                    {isOpen &&
                      steps.slice(-40).map(s => (
                        <Text dimColor wrap="truncate-end">
                          {`  attempt ${bkText(s.attempt)} · ${bkText(s.path)} · ${s.kind === 'agent' ? `${s.verdict ? 'judge' : 'agent'} ${bkText(s.agent)}` : s.kind === 'check' ? 'check' : `call ${bkText(s.flow)}`} · ${bkText(s.outcome) || 'running'}`}
                        </Text>
                      ))}
                  </Box>
                )
              })}
            </Box>,
          )}
      </Box>
    </Box>
  )
}

/** Run on a path that is a loop: the loop's run; with no goal yet, its settings open on the goal. */
async function runPath($: Api, id: string) {
  const d = await current($)
  const p = d.graph.paths.find(x => x.id === id)
  const c = p && loopOfPath(d, p)
  if (!c) return say($, 'That path is not a loop, so it has no run.')
  const { cfg } = loopDraft(d, c)
  if (!cfg.goal.trim()) {
    await bump($, { sel: { kind: 'loop', ids: [c.key] }, sheet: 'details', note: 'Write the goal: what this run is for. Then Run.' })
    void $.ui.focus({ requestId: PANE, key: 'goal' }).catch(() => undefined)
    return
  }
  await runLoop($, c.key)
}

/** The loops whose settings are open, by graph and loop: shut, they are one line saying what they are. */
const loopOpen = new Set<string>()

async function loopDetails($: Api, el: El, d: Doc, key: string, list: RunRow[]): Promise<RenderNode> {
  const { Box, Text, Button, Input, Select } = el
  const k = kit($, el)
  const p = await where($)
  const c = cycles(d.graph).find(l => l.key === key)
  if (!c) return <Box flexDirection="column">{k.head('Loop')}<Text dimColor>That loop is gone.</Text></Box>
  const names = c.nodes.map(id => nodeOf(d, id)?.agent ?? '?')
  const isWork = c.nodes.length === 1
  const f = fields.get(`loop:${key}`) ?? {}
  fields.set(`loop:${key}`, f)
  const { cfg, why: wrong } = loopDraft(d, c)
  const saved = loopOf(d, key)
  const keep = (name: string) => (v: string) => void (f[name] = v)
  const goalLen = (f.goal ?? saved.goal).length
  const onGoal = (v: string) => {
    const was = (f.goal ?? saved.goal).length
    f.goal = v
    // The count shows from 3,600 characters: draw again only when what it says changes.
    if (was >= GOAL_WARN || v.length >= GOAL_WARN) void bump($)
  }
  const flip = (name: 'approval' | 'allowAsks', now: boolean) => () => {
    f[name] = now ? '' : '1'
    return bump($)
  }
  const why = cannotRun(p, d, c, cfg)
  const isBlocked = why !== '' && !why.startsWith('Write the goal') && !why.startsWith('A loop on one')
  // The settings stay shut, one line saying what they are, unless opened or one of them cannot be used.
  const isSettingWrong = wrong !== '' && !/^Too long: the goal|^The check/.test(wrong)
  const more = loopOpen.has(`${d.slug}|${key}`) || isSettingWrong
  const summary = [
    plural(cfg.attempts, 'attempt'),
    cfg.session === 'fresh' ? 'a fresh session each' : 'one session',
    ...(cfg.attemptSeconds || cfg.seconds ? ['time limits'] : []),
    ...(cfg.allowAsks ? ['asks allowed'] : []),
  ].join(' · ')
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Loop')}
      <Box flexDirection="column">
        <Text bold>{`↻ loop ${c.n} · ${isWork ? `work loop on ${names[0]}` : 'review loop'}`}</Text>
        {k.hint(isWork ? `${names[0]} works, then the check runs, again until it passes.` : `${[...names, names[0]].join(' → ')}: the others judge ${names[0]}'s work.`)}
      </Box>
      <Box key="goal-box" flexDirection="column">
        <Input key="goal" label="Goal" rows={3} value={f.goal ?? saved.goal} placeholder="What this run is for" onInput={onGoal} onSubmit={onGoal} />
        {goalLen > GOAL_CHARS ? (
          <Text color={WARN}>{`Too long: ${thousands(goalLen)} of ${thousands(GOAL_CHARS)} characters`}</Text>
        ) : (
          goalLen >= GOAL_WARN && <Text dimColor>{`${thousands(goalLen)} of ${thousands(GOAL_CHARS)}`}</Text>
        )}
      </Box>
      <Input key="check" label={isWork ? 'Check' : 'Check · optional'} value={f.check ?? saved.check} placeholder={isWork ? 'npm test: passes when the work is done' : 'a command that must pass too'} onInput={keep('check')} onSubmit={keep('check')} />
      <Box key="loop-go" flexDirection="column">
        {isBlocked && (
          <Text color={WARN} wrap="wrap">
            {why}
          </Text>
        )}
        {k.row(
          !isBlocked && k.button('Run', () => runLoop($, key), 'run'),
          k.button('Save', () => saveLoop($, key), 'save-loop'),
          !isBlocked && k.button('Try without saving', () => runLoop($, key, true), 'try'),
        )}
        {!isBlocked && <Text dimColor>with Claude Code · at most {money(cfg.maxCost)}</Text>}
      </Box>
      <Box key="loop-settings" flexDirection="column" gap={1}>
        <Button key="loop-more" label={`${more ? '▾' : '▸'} Settings · ${summary}`} plain onPress={() => (more ? loopOpen.delete(`${d.slug}|${key}`) : loopOpen.add(`${d.slug}|${key}`), bump($))} />
        {more && (
          <Box flexDirection="column" gap={1} paddingLeft={2}>
            {isSettingWrong && (
              <Text color={WARN} wrap="wrap">
                {wrong}
              </Text>
            )}
            <Input key="attempts" label="Attempts" value={f.attempts ?? String(saved.attempts)} placeholder="1 to 50" onInput={keep('attempts')} onSubmit={keep('attempts')} />
            <Input key="cost" label="Most $" value={f.cost ?? String(saved.maxCost)} placeholder="2" onInput={keep('cost')} onSubmit={keep('cost')} />
            <Input key="attempt-seconds" label="Seconds per attempt" value={f.attemptSeconds ?? (saved.attemptSeconds ? String(saved.attemptSeconds) : '')} placeholder="no limit" onInput={keep('attemptSeconds')} onSubmit={keep('attemptSeconds')} />
            <Input key="seconds" label="Seconds in total" value={f.seconds ?? (saved.seconds ? String(saved.seconds) : '')} placeholder="no limit" onInput={keep('seconds')} onSubmit={keep('seconds')} />
            <Select
              key="session"
              label="Each attempt"
              value={cfg.session}
              options={[
                { value: 'same', label: 'goes on in the same session' },
                { value: 'fresh', label: 'starts a fresh session' },
              ]}
              onSelect={v => void ((f.session = v), bump($))}
            />
            {!isWork && <Select key="worker" label="Worker" value={cfg.worker || c.worker} options={c.nodes.map(id => ({ value: id, label: nodeOf(d, id)?.agent ?? id }))} onSelect={v => void ((f.worker = v), bump($))} />}
            {!isWork && <Input key="files" label="Files the worker must write" rows={3} value={f.files ?? saved.files.join('\n')} placeholder="one per line: src/login.ts" onInput={keep('files')} onSubmit={keep('files')} />}
            {!isWork && k.hint('A turn that leaves one of them out goes back to the worker.')}
            <Box flexDirection="column">
              {!isWork && k.toggle('approval', cfg.approval, 'Ask me before it passes', flip('approval', cfg.approval))}
              {k.toggle('allow-asks', cfg.allowAsks, 'Allow actions that would ask', flip('allowAsks', cfg.allowAsks))}
              {cfg.allowAsks ? (
                <Text color={WARN} wrap="wrap">
                  On: the agent can do anything its agent file does not deny; use a folder you can afford to lose.
                </Text>
              ) : (
                k.hint('Off: an action that would ask for permission is refused.')
              )}
            </Box>
            {key in d.graph.loops && (
              <Box>
                {k.button(
                  'Reset to defaults',
                  () => {
                    fields.delete(`loop:${key}`)
                    return edit($, { t: 'loop', key, cfg: null }, { note: `Loop ${c.n} is back to the defaults.` })
                  },
                  'remove-loop',
                )}
              </Box>
            )}
          </Box>
        )}
      </Box>
      {blocksSection($, el, d, d.flows[key], names, 'loop', key)}
      {k.section('History', history(el, d, list, r => r.key === key))}
    </Box>
  )
}

/** What each kind of team does, as its sheet says it. */
const TEAM_SAYS: Record<TeamKind, string> = {
  council: 'The manager is a VP that owns this team: every member gets the same question at the same time, each alone, they criticize each other\'s answers, and the manager settles on one view.',
  workforce: 'The manager is a VP that owns this team: it splits the work, the members do the parts at the same time, and it checks and combines them.',
}

/** How any team is run, as its sheet says it under its kind. */
const TEAM_RUNS =
  "The manager is the orchestrator of its own chat: all of the team's work goes to it, and it runs the members as the main chat runs the graph. A member is a session: asked for more than are drawn, it starts its members again in turn."

/**
 * The manager of a team whose agent file keeps it from starting agents (`Agent` denied, or a `tools` list without it), so it
 * could not run its team: the manager's name and whose file it is; undefined when it can, or the sun manages.
 */
async function blockedLead($: Api, d: Doc, teamId: string): Promise<{ name: string; kind: Kind } | undefined> {
  const t = d.graph.teams.find(x => x.id === teamId)
  const n = t && t.lead !== HUB ? nodeOf(d, t.lead) : undefined
  if (!n || n.kind === 'draft') return undefined
  try {
    const file = await fileOf($, n)
    if (!file) return undefined
    const { meta } = parseAgent(String(await $.fs.read(file).catch(() => '')))
    const list = (v: string | undefined) => (v ?? '').replace(/^\[|\]$/g, '').split(',').map(x => x.trim()).filter(Boolean)
    const isAgent = (x: string) => x === 'Agent' || x.startsWith('Agent(') || x === 'Task'
    const blocked = list(meta.disallowedTools).some(isAgent) || (meta.tools !== undefined && !list(meta.tools).some(isAgent))
    return blocked ? { name: n.agent, kind: n.kind } : undefined
  } catch {
    return undefined
  }
}

function teamDetails($: Api, el: El, d: Doc, id: string, blocked?: { name: string; kind: Kind }): RenderNode {
  const { Box, Text, Input, Select } = el
  const k = kit($, el)
  const t = d.graph.teams.find(x => x.id === id)
  if (!t) return <Box flexDirection="column">{k.head('Team')}<Text dimColor>That team is gone.</Text></Box>
  const kind: TeamKind = t.kind ?? 'workforce'
  // Everyone in it but the sun, which may manage it and is never a member.
  const all = [t.lead, ...t.members].filter(m => m !== HUB)
  const put = (team: Team) => edit($, teamOp(d.graph, team))
  const others = d.graph.nodes.filter(n => !isHub(n) && !all.includes(n.id))
  return (
    <Box flexDirection="column" gap={0}>
      {k.head(kind === 'council' ? 'Council' : 'Workforce')}
      <Input key="team-name" label="Name" value={t.name} onSubmit={v => put({ ...t, name: v.trim().slice(0, 60) || t.name })} />
      <Box flexDirection="column">
        <Box key="team-kind-row" gap={1} flexWrap="wrap" alignItems="center">
          <Select key="team-kind" label="Kind" value={kind} options={[{ value: 'council', label: 'Council' }, { value: 'workforce', label: 'Workforce' }]} onSelect={v => put({ ...t, kind: v === 'council' ? 'council' : 'workforce' })} />
          <Select key="lead" label="Manager" value={t.lead} options={[{ value: HUB, label: 'Managed by the main chat' }, ...all.map(m => ({ value: m, label: `Manager: ${who(d, m)}` }))]} onSelect={v => put({ ...t, lead: v, members: all.filter(m => m !== v) })} />
        </Box>
        {k.hint(TEAM_SAYS[kind])}
        {k.hint(TEAM_RUNS)}
        {blocked && k.hint(`${blocked.name}'s file keeps it from starting agents (the Agent tool is denied), so it cannot run this team. ${blocked.kind === 'mine' ? 'Save it again from its card and the panel lifts the denial.' : "Its file is not edited here: take Agent out of its disallowedTools, or pick another manager."}`)}
      </Box>
      <Input key="team-text" label="For" rows={2} value={t.text} placeholder="What the team is for" onSubmit={v => put({ ...t, text: v.slice(0, 4000) })} />
      {k.section(
        'Members',
        t.members.length === 0 ? (
          <Text dimColor>None</Text>
        ) : (
          <Box gap={1} flexWrap="wrap" alignItems="center">
            {t.members.map(m => (
              <Box key={`member-${m}`} alignItems="center" gap={1}>
                <Text>{who(d, m)}</Text>
                {k.button('Remove', () => put({ ...t, members: t.members.filter(x => x !== m) }), `unmember-${m}`)}
              </Box>
            ))}
          </Box>
        ),
        kind === 'council' && k.button('+ Add seat', () => addSeat($, t.id), 'council-add-seat'),
        kind === 'workforce' && k.button('+ Add member', () => addMember($, t.id), 'team-add-member'),
        others.length > 0 && (
          <Select key="add-member" value="" options={[{ value: '', label: 'Add member…' }, ...others.map(n => ({ value: n.id, label: n.agent }))]} onSelect={v => (v ? put({ ...t, members: [...t.members, v] }) : undefined)} />
        ),
      )}
      <Box key="team-actions">{k.button('Delete', () => edit($, { t: 'unteam', id: t.id }, { sel: NO_SEL, sheet: 'none' }), 'delete-team')}</Box>
    </Box>
  )
}

function nodesDetails($: Api, el: El, d: Doc, sel: Pick): RenderNode {
  const { Box, Text } = el
  const k = kit($, el)
  const g = d.graph
  // The sun is never a member of a team and never removed.
  const ids = sel.ids.filter(id => id !== HUB)
  // A workforce is managed by the first agent picked; a council by the main chat, until its sheet names a manager.
  const makeTeam = (kind: TeamKind) => {
    let i = g.teams.length + 1
    while (g.teams.some(t => t.id === `t-${i}`)) i++
    const [first, ...rest] = ids
    const team: Team = kind === 'council' ? { id: `t-${i}`, name: `council-${i}`, lead: HUB, members: ids, text: '', kind } : { id: `t-${i}`, name: `team-${i}`, lead: first!, members: rest, text: '', kind }
    return edit($, teamOp(g, team), { sel: { kind: 'team', ids: [`t-${i}`] } })
  }
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Agents')}
      <Text bold>{`${plural(ids.length, 'agent')}${ids.length < sel.ids.length ? ` and ${HUB_NAME}` : ''}`}</Text>
      <Text dimColor wrap="wrap">
        {ids.map(id => who(d, id)).join(', ')}
      </Text>
      {k.row(
        ids.length > 1 && k.button('Make council', () => makeTeam('council'), 'make-council'),
        ids.length > 1 && k.button('Make workforce', () => makeTeam('workforce'), 'make-team'),
        ids.length > 0 && k.button('Remove', () => edit($, { t: 'del', nodes: ids, edges: [] }, { sel: NO_SEL, sheet: 'none' }), 'remove-many'),
      )}
      {ids.length > 1 && k.hint('A council asks them all the same question, has them criticize each other\'s answers and settles on one view. A workforce splits one piece of work between them. A manager, one of them, is a VP that runs the team as its own graph.')}
    </Box>
  )
}

function graphDetails($: Api, el: El, d: Doc): RenderNode {
  const { Box, Text, Button, Input } = el
  const k = kit($, el)
  const g = d.graph
  const agents = g.nodes.filter(n => !isHub(n)).length
  const rename = async (v: string) => {
    const name = v.trim().slice(0, 60)
    if (!name) return
    await edit($, { t: 'name', name })
  }
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Graph')}
      <Input key="graph-name" label="Name" value={g.name} onSubmit={rename} />
      <Text dimColor>{[plural(agents, 'agent'), plural(g.edges.length, 'line'), plural(cycles(g).length, 'loop'), plural(g.paths.length, 'path')].join(' · ')}</Text>
      {g.paths.length > 0 &&
        k.section(
          'Paths',
          g.paths.map(p => <Button key={`open-path-${p.id}`} label={`${pathLabel(g, p)}${p.command ? ` · /${p.command}` : ''}`} plain onPress={() => bump($, { sel: { kind: 'path', ids: [p.id] } })} />),
        )}
    </Box>
  )
}

async function detailsSheet($: Api, el: El, d: Doc, u: PanelUi, list: RunRow[]): Promise<RenderNode> {
  const { Box, Text } = el
  const sel = u.sel
  if (sel.kind === 'node' && isChat({ id: sel.ids[0]! })) return chatDetails($, el, sel.ids[0]!)
  if (sel.kind === 'node' && sel.ids[0]!.startsWith(SIDE_ID)) return sideDetails($, el, sel.ids[0]!)
  if (sel.kind === 'node' && (sel.ids[0]!.startsWith(SUB_ID) || isPair({ id: sel.ids[0]! })) && !nodeOf(d, sel.ids[0]!)) return helperDetails($, el, sel.ids[0]!)
  if (sel.kind === 'node') {
    const n = nodeOf(d, sel.ids[0]!)
    if (!n)
      return (
        <Box flexDirection="column">
          {kit($, el).head('Agent')}
          <Text dimColor>That agent is gone.</Text>
        </Box>
      )
    return agentDetails($, el, d, n, list)
  }
  if (sel.kind === 'nodes') return nodesDetails($, el, d, sel)
  if (sel.kind === 'edge') return edgeDetails($, el, d, sel.ids[0]!)
  if (sel.kind === 'path') return pathDetails($, el, d, sel.ids[0]!)
  if (sel.kind === 'loop') return loopDetails($, el, d, sel.ids[0]!, list)
  if (sel.kind === 'team') return teamDetails($, el, d, sel.ids[0]!, await blockedLead($, d, sel.ids[0]!))
  return graphDetails($, el, d)
}

/** Puts an agent's own transcript in the main view, as a switch from the tasks list does; no agent: back to the main chat. */
async function viewAgent($: Api, agentId?: string) {
  const got = await $.ui.view(agentId ? { agentId } : {}).catch(err => ({ deny: err instanceof Error ? err.message : String(err) }))
  if ('deny' in got && got.deny) await say($, `Could not show it here: ${oneLine(String(got.deny), 80)}`)
}

/** A chat of the app as its id is written, `local_` and a uuid: only such an id goes into a link or a call. */
const APP_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type AnyToolCall = Parameters<Api['tool']['call']>[0]

/** The app's id of a chat shown on the canvas: from its record's ids, or from the answer of the call that started it. */
function appOf(c: { rec?: ChatRec; spawn?: ChatSpawn }): string {
  for (const id of [c.rec?.id ?? '', ...(c.rec?.sids ?? [])]) {
    const app = appIdOf(id)
    if (APP_ID.test(app)) return app
  }
  const ref = c.spawn?.ref ?? ''
  return APP_ID.test(ref) ? ref : ''
}

/** One of the desktop app's own tools, called on the person's press: whether it did it, and its answer or refusal as text. */
async function appTool($: Api, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  try {
    const got = await $.tool.call({ tool, ...args } as unknown as AnyToolCall)
    if (got.deny !== undefined) return { ok: false, text: String(got.deny) }
    const text = typeof got.text === 'string' ? got.text : JSON.stringify(got.result ?? '')
    return { ok: got.isError !== true, text }
  } catch (err) {
    return { ok: false, text: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Opens another chat of the app, on the person's press. Beside this one: the app's window tool, which takes only a chat
 * this one started. Otherwise, or when that is refused: the chat's own app link (from the app's session tool), handed
 * to the system, which hands it to the app as a click on the chat's row in the sidebar does.
 */
export async function openChat($: Api, app: string, title: string, beside: boolean): Promise<void> {
  const name = `“${oneLine(title, 40)}”`
  if (!APP_ID.test(app)) return void (await say($, `${name} has no id in the app yet, so open it from the sidebar.`))
  let note = ''
  if (beside) {
    const got = await appTool($, 'mcp__ccd_window__open_session_in', { session_id: app, target: 'split' })
    if (got.ok && !/refus|cannot|can't|not on screen|no-op|nothing|only/i.test(got.text)) return void (await say($, `${name} is open beside this chat.`))
    note = ' The app puts only the chats this one started beside it.'
  }
  const asked = await appTool($, 'mcp__ccd_session_mgmt__get_session', { session_id: app })
  const link = /"link"\s*:\s*"(claude:\/\/[^"\s]{1,300})"/.exec(asked.text)?.[1] ?? `claude://claude.ai/epitaxy/${app}`
  for (const argv of [['open', link], ['xdg-open', link]]) {
    const ran = await $.process.run(argv, { timeoutMs: 8000 }).catch(() => undefined)
    if (ran && ran.exitCode === 0) return void (await say($, `Opened ${name}.${note}`))
  }
  await say($, `Could not open ${name} from here. It is in the app's sidebar under that name.`)
}

/** How long ago, in a few words. */
const ago = (ms: number) => {
  const m = Math.round(Math.max(0, ms) / 60000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`
}

/** A chat's state in plain words, its dot's colour, and what to know about it. */
function chatState(word: string, doing: string): { text: string; color: string; more: string } {
  switch (word) {
    case 'working':
      return { text: 'Working', color: '#e7a08a', more: doing }
    case 'proposed':
      return { text: 'Suggested, not started', color: '#8a7f78', more: 'Start it from its card in the chat that suggested it.' }
    case 'starting':
      return { text: 'Starting', color: '#c9a35a', more: '' }
    case 'started':
      return { text: 'Started', color: '#c9a35a', more: 'Its status shows here once the Agent graph panel runs in it.' }
    case 'closed':
    case 'ended':
      return { text: 'Closed', color: '#8a7f78', more: '' }
    default:
      return { text: 'Idle, waiting for a reply', color: '#7fb07f', more: '' }
  }
}

/** The top of a chat's or helper's card: its state with a dot, what it does now, and how it is tied to this chat. */
function stateLines(el: El, state: { text: string; color: string; more: string }, tie: string): RenderNode {
  const { Box, Text } = el
  return (
    <Box key="state" flexDirection="column">
      <Text>
        <Text color={state.color}>● </Text>
        {state.text}
      </Text>
      {state.more !== '' && (
        <Text dimColor wrap="wrap">
          {oneLine(state.more, 160)}
        </Text>
      )}
      {tie !== '' && (
        <Text dimColor wrap="wrap">
          {tie}
        </Text>
      )}
    </Box>
  )
}

/** A side chat, picked on the canvas: its state, a button that opens it, what it was asked, and the other side chats. */
function sideDetails($: Api, el: El, id: string): RenderNode {
  const { Box, Text, Button } = el
  const k = kit($, el)
  const side = sidesShown.get(id)
  const word = (s: Side) => (s.busy ? 'Working' : s.chat ? 'Idle' : 'Finished')
  const others = [...sidesShown].filter(([key]) => key !== id)
  const list =
    others.length > 0 &&
    k.section(
      side ? 'Other side chats' : 'Side chats',
      ...others.map(([key, s]) => (
        <Button key={`pick-${key}`} plain onPress={() => bump($, { sel: { kind: 'node', ids: [key] } })}>
          {oneLine(s.label, 40)} <Text dimColor>{word(s)}</Text>
        </Button>
      )),
    )
  if (!side)
    return (
      <Box flexDirection="column" gap={1}>
        {k.head('Side chat')}
        <Text dimColor>That side chat has ended.</Text>
        {list}
      </Box>
    )
  const app = side.chat ? appIdOf(side.chat) : ''
  const state = side.busy ? chatState('working', side.doing ? `Now: ${side.doing}` : '') : chatState(side.chat ? 'idle' : 'closed', '')
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Side chat', oneLine(side.label, 80))}
      {stateLines(el, side.chat || side.busy ? state : { ...state, text: 'Finished' }, side.chat ? 'A side chat you made from this chat.' : 'A copy of this chat, working in the background.')}
      {k.row(
        side.chat ? k.button('Open chat', () => openChat($, app, side.label, false), 'open-chat') : k.button('Show its work', () => viewAgent($, side.id), 'show-work'),
        !side.chat && k.button('Back to this chat', () => viewAgent($), 'back-main'),
      )}
      {side.brief !== '' &&
        k.section(
          'First message',
          <Text key="brief" dimColor wrap="wrap">
            {clip(side.brief, 280)}
          </Text>,
        )}
      {list}
    </Box>
  )
}

/** Tools that change files: an agent denied them, or not given them, is read-only. */
const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
/** Words of an agent that checks work, in its name or description. */
const CHECK_WORDS = /\b(?:check|verif|review|audit|judg|grad|evaluat|test|qa\b)/i

/** Whether an agent file's front matter is a checker: read-only, able to run a check (Bash), saying it checks, and a Claude agent. */
function isChecker(meta: Record<string, string>): boolean {
  const list = (v: string | undefined) => (v ?? '').split(/[\s,[\]'"]+/).filter(Boolean)
  const denied = list(meta.disallowedTools)
  const allowed = meta.tools !== undefined ? list(meta.tools) : undefined
  const isReadOnly = allowed ? !WRITE_TOOLS.some(t => allowed.includes(t)) : denied.includes('Edit') && denied.includes('Write')
  const canRun = allowed ? allowed.some(t => t === 'Bash' || t.startsWith('Bash(')) : !denied.includes('Bash')
  const model = meta.model ?? ''
  const isClaude = (model === '' || isModel(model) || /^(?:claude-|opus|sonnet|haiku|fable)/i.test(model)) && !OTHER_MODEL.test(`${meta.description ?? ''} ${model}`)
  return isReadOnly && canRun && isClaude && CHECK_WORDS.test(`${meta.name ?? ''} ${meta.description ?? ''}`)
}

/**
 * The agents that can check a subagent's work, as its loop's checker select offers them: the panel's verifier (the
 * default) and reviewer, then each checker agent of yours or the project's (`isChecker`). `also`, the checker set now,
 * stays in the list.
 */
async function checkersOf($: Api, also: string): Promise<{ value: string; label: string }[]> {
  const out = [
    { value: VERIFIER_TYPE, label: 'verifier' },
    { value: `${PLUGIN_NAME}:reviewer`, label: 'reviewer' },
  ]
  try {
    const p = await where($)
    for (const src of sources(p)) {
      if (src.kind !== 'mine' && src.kind !== 'project') continue
      for (const f of await $.fs.list(src.dir).catch(() => [])) {
        const name = f.name.replace(/\.md$/, '')
        if (f.kind !== 'file' || !f.name.endsWith('.md') || !NAME.test(name) || out.some(o => o.value === name)) continue
        const { meta } = parseAgent(String(await $.fs.read(`${src.dir}/${f.name}`).catch(() => '')))
        if (isChecker(meta)) out.push({ value: name, label: `${name} (${src.kind === 'mine' ? 'yours' : 'project'})` })
      }
    }
  } catch {
    // The panel's own two are offered whatever else can be read.
  }
  if (also !== '' && !out.some(o => o.value === also)) out.push({ value: also, label: shortType(also) })
  return out
}

/**
 * The check loop a subagent runs in, on its card, as the agent card shows a loop: "Repeat until <checker> passes, up to
 * <n> rounds" and who works, then the checker and the round limit as settings with their labels above; a toggle that
 * checks its work or not; and a button that makes these settings this session's default for new coding subagents. `key`
 * is the agent id of the subagent's first pass, `type` its type; `ofImpl` says the card is its checker's, which edits its loop.
 */
async function loopCard($: Api, el: El, key: string, type: string, o: { worker: string; ofImpl: boolean }): Promise<RenderNode> {
  const { Box, Text, Select } = el
  const k = kit($, el)
  const s = loopFor(key, type)
  const checkers = await checkersOf($, s.checker)
  const name = (checkers.find(c => c.value === s.checker)?.label ?? shortType(s.checker)).replace(/ \((?:yours|project)\)$/, '')
  const isDefault = loopDefault !== undefined && loopDefault.on === s.on && loopDefault.rounds === s.rounds && loopDefault.checker === s.checker
  return (
    <Box key="subloop-card" flexDirection="column" gap={1}>
      {k.row(
        k.toggle('loop-on', s.on, 'Check its work', () => setLoop($, key, type, { on: !s.on })),
        k.button(
          'Use for new subagents',
          () => {
            loopDefault = { ...s }
            void bump($)
          },
          'loop-default',
        ),
      )}
      {s.on ? (
        <Box key="subloop" flexDirection="column" gap={1}>
          <Box key="subloop-says" flexDirection="column">
            <Text key="subloop-head" wrap="wrap">{`Repeat until ${name} passes, up to ${plural(s.rounds, 'round')}`}</Text>
            <Text key="subloop-work" dimColor wrap="wrap">
              {cap(`${o.worker} does the work`)}
            </Text>
          </Box>
          {k.field('subloop-check', 'Checked by', <Select key="loop-checker" value={s.checker} options={checkers} onSelect={v => setLoop($, key, type, { checker: v })} />)}
          {k.field(
            'subloop-rounds',
            'Up to',
            <Box key="subloop-rounds-row" gap={1} alignItems="center" flexWrap="wrap">
              <Select key="loop-rounds" value={String(s.rounds)} options={Array.from({ length: ROUNDS_MAX }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} onSelect={v => setLoop($, key, type, { rounds: Number(v) })} />
              <Text key="subloop-rounds-after" dimColor>
                {s.rounds === 1 ? 'round; a FAIL goes back to a new pass' : 'rounds; a FAIL goes back to a new pass'}
              </Text>
            </Box>,
          )}
        </Box>
      ) : (
        k.hint('Not checked: its report goes to Claude as it is.')
      )}
      {k.hint(
        `${o.ofImpl ? `This edits the loop of the ${o.worker} it checks, for that subagent alone.` : 'For this subagent alone.'} While a check runs, a new limit or checker applies from the next round, and turning it off stops the check after the current round.${isDefault ? ' New coding subagents of this session start with this loop.' : ''}`,
      )}
    </Box>
  )
}

/**
 * A helper, picked on the canvas: what it is, its state, what it was asked, a button to its work, and the check loop it
 * runs in while that can still change. A check's verifier on its ring (`pair-…`) shows and edits the loop of the subagent it checks.
 */
async function helperDetails($: Api, el: El, id: string): Promise<RenderNode> {
  const { Box, Text } = el
  const k = kit($, el)
  const hp = helpersShown.get(id)
  // The check this card belongs to: the ring's own, or the one this subagent is a pass or the checker of.
  const tied = [...checks.entries()].find(([, c]) => (isPair({ id }) ? `${PAIR_ID}${c.n}` === id : hp !== undefined && (c.implId === hp.id || c.verifierId === hp.id)))
  if (!hp && !tied)
    return (
      <Box flexDirection="column" gap={1}>
        {k.head('Subagent')}
        <Text dimColor>That subagent has finished and left the graph.</Text>
      </Box>
    )
  const isChecking = tied !== undefined && (tied[1].phase === 'verify' || tied[1].phase === 'fix')
  const ofImpl = tied !== undefined && (isPair({ id }) || tied[1].verifierId === hp?.id)
  // A loop at work is changed through its first pass's id; a subagent the loop started has none of its own.
  const loop = tied
    ? isChecking
      ? await loopCard($, el, tied[0], tied[1].implType, { worker: shortType(tied[1].implType), ofImpl })
      : undefined
    : hp && hp.busy && !mine.has(hp.id)
      ? await loopCard($, el, hp.id, hp.type, { worker: hp.type === 'fork' ? 'the copy of this chat' : shortType(hp.type), ofImpl: false })
      : undefined
  const tie = isPair({ id })
    ? 'The verifier of a check, drawn going round with the subagent it checks.'
    : hp?.twin
      ? `Another ${hp.twin} subagent of this chat, working beside the first one.`
      : hp?.type === 'fork'
        ? 'A copy of this chat, doing one part in the background.'
        : `A ${shortType(hp?.type ?? '')} subagent this chat started.`
  // A ring's verifier whose subagent this panel has not seen (no agent id yet): the check itself.
  if (!hp)
    return (
      <Box flexDirection="column" gap={1}>
        {k.head('Subagent', tied ? shortType(loopFor(tied[0], tied[1].implType).checker) : undefined)}
        {stateLines(el, isChecking ? chatState('working', '') : { text: 'Finished', color: '#8a7f78', more: '' }, tie)}
        {loop}
        {k.hint('On the graph while it works and a short while after. It is not saved in the graph.')}
      </Box>
    )
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Subagent', oneLine(hp.label, 80))}
      {stateLines(el, hp.busy ? chatState('working', '') : { text: 'Finished', color: '#8a7f78', more: '' }, tie)}
      {k.row(
        k.button('Show its work', () => viewAgent($, hp.id), `open-${id}`),
        k.button('Back to this chat', () => viewAgent($), 'back-main'),
      )}
      {hp.brief !== '' &&
        k.section(
          'Its task',
          <Text key="brief" dimColor wrap="wrap">
            {clip(hp.brief, 280)}
          </Text>,
        )}
      {loop}
      {k.hint('On the graph while it works and a short while after. It is not saved in the graph.')}
    </Box>
  )
}

/** Another chat, picked on the canvas: its state, how it is tied to this chat, a button that opens it, and what it is about. */
function chatDetails($: Api, el: El, id: string): RenderNode {
  const { Box, Text } = el
  const k = kit($, el)
  const c = chatsShown.get(id)
  if (!c)
    return (
      <Box flexDirection="column" gap={1}>
        {k.head('Chat')}
        <Text dimColor>That chat is no longer on the graph.</Text>
      </Box>
    )
  const r = c.rec
  const doing = r?.doing && c.word === 'working' ? `Now: ${r.doing.verb}${r.doing.target ? ` ${r.doing.target}` : ''}` : ''
  const isTalk = !!c.spawn && c.spawn.ref === '' && c.spawn.brief === '' && c.spawn.title === ''
  const by = c.parentTitle === 'this chat' ? 'this chat' : c.parentTitle ? `“${oneLine(c.parentTitle, 40)}”` : ''
  const tie = [by ? (isTalk ? `Exchanged messages with ${by}` : `Started by ${by}`) : 'This chat came from it', r ? `started ${ago(Date.now() - r.startedAt)}` : ''].filter(Boolean).join(' · ')
  const app = appOf(c)
  // Beside this chat: only one this chat started, as the app allows.
  const isMine = c.parentTitle === 'this chat' && !isTalk
  const first = clip(oneLine(c.spawn?.brief || r?.first || '', 600), 280)
  const here = paths?.cwd ?? ''
  const where = r?.cwd && r.cwd !== here ? tilde(paths ?? { home: '', config: '', cwd: '', plugin: '', own: '' }, r.cwd) : ''
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Chat', oneLine(c.title, 80))}
      {stateLines(el, chatState(c.word, doing), `${tie}.`)}
      {app !== '' &&
        k.row(
          k.button('Open chat', () => openChat($, app, c.title, false), 'open-chat'),
          isMine && k.button('Open beside this one', () => openChat($, app, c.title, true), 'open-beside'),
        )}
      {first !== '' &&
        k.section(
          'First message',
          <Text key="first" dimColor wrap="wrap">
            {first}
          </Text>,
        )}
      {r?.agents?.length
        ? k.section(
            `Agents (${r.agents.length})`,
            <Text key="agents" dimColor wrap="wrap">
              {r.agents.map(a => (a.busy && c.word === 'working' ? `${a.name} (working)` : a.name)).join(', ')}
            </Text>,
          )
        : null}
      {where !== '' &&
        k.section(
          'Folder',
          <Text key="folder" dimColor wrap="truncate-middle">
            {where}
          </Text>,
        )}
    </Box>
  )
}

/** The instruction Claude Code reads, first, while the graph is in Auto. */
const AUTO_RULE =
  'Mode: AUTO. The user explicitly turned on Auto mode: do not pause to ask clarifying questions or wait for plan approval. Make sensible judgment calls, delegate and verify end-to-end, and stop only for truly destructive/irreversible actions or hard blockers.'

// ---- the ≡ sheet's own state: which parts are open, the preset being named, and the file browser (reset with the session)
type FileRoot = 'project' | 'graph' | 'plugin'
type FileRow = { name: string; path: string; kind: 'dir' | 'file'; size: number }
type FileDir = { rows: FileRow[]; error: string }
type FileView = { root: FileRoot; path: string; size: number; truncated: boolean; text: string; error: string }
const FILE_ROOTS: readonly { id: FileRoot; label: string }[] = [
  { id: 'project', label: 'Project' },
  { id: 'graph', label: 'Graph' },
  { id: 'plugin', label: 'Plugin' },
]
const FILE_LINES = 300
const sheetUi = {
  isPresetsOpen: false,
  isNaming: false,
  isFilesOpen: false,
  root: 'project' as FileRoot,
  dirs: new Map<string, FileDir | 'loading'>(),
  open: new Set<string>(),
  file: undefined as FileView | undefined,
  filter: '',
}
const resetSheetUi = () => {
  sheetUi.isPresetsOpen = sheetUi.isNaming = sheetUi.isFilesOpen = false
  sheetUi.root = 'project'
  sheetUi.dirs.clear()
  sheetUi.open.clear()
  sheetUi.file = undefined
  sheetUi.filter = ''
}

/** Asks the builder for one folder of the file browser (read only), then draws again. */
async function filesLoad($: Api, root: FileRoot, path: string, force = false) {
  const key = `${root}:${path}`
  if (!force && sheetUi.dirs.has(key)) return
  sheetUi.dirs.set(key, 'loading')
  try {
    const p = await where($)
    const d = await current($)
    const got = await builder($, { op: 'files-list', root, path, structure: structureOf(p, d.slug) }, 20000)
    const rows = Array.isArray(got.entries) ? (got.entries as unknown[]).flatMap((e): FileRow[] => (isRec(e) && typeof e.name === 'string' && typeof e.path === 'string' && (e.kind === 'dir' || e.kind === 'file') ? [{ name: e.name, path: e.path, kind: e.kind, size: Number(e.size) || 0 }] : [])) : []
    sheetUi.dirs.set(key, { rows, error: got.error ?? '' })
  } catch (e) {
    sheetUi.dirs.set(key, { rows: [], error: e instanceof Error ? e.message : String(e) })
  }
  await redraw($)
}

async function filesOpen($: Api, root: FileRoot, path: string) {
  const p = await where($)
  const d = await current($)
  const got = await builder($, { op: 'files-read', root, path, structure: structureOf(p, d.slug) }, 20000)
  sheetUi.file = { root, path, size: Number(got.size) || 0, truncated: got.truncated === true, text: typeof got.text === 'string' ? got.text : '', error: got.error ?? '' }
  await redraw($)
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Puts the models of a preset on the graph's agents as one undo step. An editable agent's open card follows. */
async function applyPreset($: Api, label: string, models: Record<string, Model>, fallback?: Model) {
  const d = await current($)
  const op = presetOp(d.graph, models, fallback)
  if (!op || op.t !== 'batch') return say($, `${label}: every agent is on those models already.`)
  for (const o of op.ops) {
    const n = o.t === 'node' ? nodeOf(d, o.id) : undefined
    const f = n && o.t === 'node' ? fields.get(`node:${n.id}:${n.agent}`) : undefined
    if (f && n && n.kind !== 'preset' && n.kind !== 'project' && o.t === 'node' && o.model) f.model = o.model
    // A draft seat renamed for its new model keeps what was typed, under its new name.
    if (f && n && o.t === 'node' && o.agent && o.agent !== n.agent) {
      f.name = o.agent
      fields.delete(`node:${n.id}:${n.agent}`)
      fields.set(`node:${n.id}:${o.agent}`, f)
    }
  }
  await edit($, op, { note: `${label} set the model of ${plural(op.ops.length, 'agent')}. Undo takes it back.` })
}

/** The draft preset's models: each agent on the graph, on what the draft picked for it, else the model it has now. */
function draftModels(d: Doc): Record<string, Model> {
  const f = fields.get('preset') ?? {}
  const out: Record<string, Model> = {}
  for (const [agent, now] of Object.entries(modelsOf(d.graph))) {
    const picked = f[`m:${agent}`]
    out[agent] = isModel(picked) ? picked : now
  }
  return out
}

async function savePreset($: Api) {
  const d = await current($)
  const name = presetName((fields.get('preset') ?? {}).name ?? '')
  if (!name) return say($, 'A preset name is letters, digits, spaces and . _ + - (up to 24 characters).')
  if (BUILT_IN_PRESETS.some(b => b.label.toLowerCase() === name.toLowerCase())) return say($, `${name} is a built-in preset: pick another name.`)
  if (Object.keys(modelsOf(d.graph)).length === 0) return say($, 'Add agents first: a preset keeps the model of each.')
  if (!d.graph.presets?.[name] && Object.keys(d.graph.presets ?? {}).length >= PRESET_MAX) return say($, `At most ${PRESET_MAX} presets: remove one first.`)
  const models = draftModels(d)
  sheetUi.isNaming = false
  fields.delete('preset')
  await edit($, { t: 'preset', name, models }, { note: `Saved the preset ${name}.` })
}

function runsSheet($: Api, el: El, d: Doc, list: RunRow[]): RenderNode {
  const { Box, Text, Input, Button, Select } = el
  const k = kit($, el)
  const way: ExecMode = d.graph.mode ?? 'ask'
  const presetsRow = () => {
    const custom = Object.keys(d.graph.presets ?? {})
    const naming = fields.get('preset') ?? {}
    fields.set('preset', naming)
    const draftNow = sheetUi.isNaming ? draftModels(d) : {}
    return (
      <Box key="presets-body" flexDirection="column" gap={1} paddingLeft={2}>
        {k.hint('One press sets the model of each agent; Undo takes it back.')}
        {k.row(...BUILT_IN_PRESETS.map(b => k.button(b.label, () => applyPreset($, b.label, b.models, b.fallback), `preset-${b.id}`)))}
        {custom.map(name => (
          <Box key={`preset-line-${name}`} gap={1} alignItems="center" flexWrap="wrap">
            {k.button(name, () => applyPreset($, name, d.graph.presets![name]!), `preset-use-${name}`)}
            {k.button('Remove', () => edit($, { t: 'preset', name, models: null }, { note: `Removed the preset ${name}.` }), `preset-del-${name}`)}
          </Box>
        ))}
        {sheetUi.isNaming ? (
          <Box key="preset-new" flexDirection="column" gap={1}>
            <Input key="preset-name" label="Name" value={naming.name ?? ''} placeholder="My team" onInput={v => void (naming.name = v)} onSubmit={v => void ((naming.name = v), savePreset($))} />
            <Select
              key="preset-default-model"
              label="Every agent on"
              value=""
              options={[{ value: '', label: 'Pick a model…' }, ...MODELS.map(m => ({ value: m, label: m }))]}
              onSelect={v => {
                if (!isModel(v)) return
                for (const a of Object.keys(draftNow)) naming[`m:${a}`] = v
                return bump($)
              }}
            />
            {Object.entries(draftNow).map(([agent, model]) => (
              <Box key={`preset-agent-line-${agent}`} gap={1} alignItems="center" flexWrap="wrap">
                <Text key={`preset-agent-name-${agent}`} dimColor>{agent}</Text>
                <Select key={`preset-agent-${agent}`} value={model} options={MODELS.map(m => ({ value: m, label: m }))} onSelect={v => void (isModel(v) && ((naming[`m:${agent}`] = v), bump($)))} />
              </Box>
            ))}
            {k.row(k.button('Save', () => savePreset($), 'preset-save'), k.button('Cancel', () => ((sheetUi.isNaming = false), fields.delete('preset'), bump($)), 'preset-cancel'))}
          </Box>
        ) : (
          k.button('+ New preset', () => ((sheetUi.isNaming = true), bump($)), 'preset-add')
        )}
      </Box>
    )
  }
  /** The rows of one folder, each folder a button that opens it in place. A filter keeps what is loaded and matches by name or path. */
  const needle = sheetUi.filter.trim().toLowerCase()
  const matches = (row: FileRow) => row.name.toLowerCase().includes(needle) || row.path.toLowerCase().includes(needle)
  /** A folder stays while the filter is on when it, or a loaded entry below it, matches. */
  const keeps = (root: FileRoot, row: FileRow, seen = new Set<string>()): boolean => {
    if (needle === '' || matches(row)) return true
    const key = `${root}:${row.path}`
    const got = sheetUi.dirs.get(key)
    if (row.kind !== 'dir' || got === undefined || got === 'loading' || seen.has(key)) return false
    seen.add(key)
    return got.rows.some(r => keeps(root, r, seen))
  }
  /** Each row is a branch of the tree: the guide lines of the levels above (`│  `), then `├─ ` (or `└─ ` for the last), then the name. */
  const tree = (root: FileRoot, path: string, depth: number, trail = ''): RenderNode[] => {
    const got = sheetUi.dirs.get(`${root}:${path}`)
    if (got === undefined || got === 'loading') return [<Text key={`files-wait-${root}:${path}`} dimColor>{`${trail}└─ Reading…`}</Text>]
    const out: RenderNode[] = []
    if (got.error !== '') out.push(<Text key={`files-error-${root}:${path}`} color={WARN} wrap="wrap">{got.error}</Text>)
    else if (got.rows.length === 0) out.push(<Text key={`files-empty-${root}:${path}`} dimColor>{depth === 0 ? 'Nothing here.' : `${trail}└─ Nothing here.`}</Text>)
    else if (needle !== '' && depth === 0 && !got.rows.some(r => keeps(root, r))) out.push(<Text key="files-nomatch" dimColor>{'No matching files.'}</Text>)
    const shown = got.rows.filter(r => keeps(root, r))
    shown.forEach((row, i) => {
      const key = `${root}:${row.path}`
      const isLast = i === shown.length - 1
      const guide = <Text key={`guide-${key}`} mono dimColor>{`${trail}${isLast ? '└─' : '├─'}`}</Text>
      if (row.kind === 'file') {
        out.push(
          <Box key={`file-${key}`} gap={1}>
            {guide}
            <Button key={`file-open-${key}`} label={row.name} plain onPress={() => filesOpen($, root, row.path)} />
            <Text dimColor>{bytes(row.size)}</Text>
          </Box>,
        )
        return
      }
      const isOpen = sheetUi.open.has(key) || (needle !== '' && !matches(row))
      out.push(
        <Box key={`dir-${key}`} gap={1}>
          {guide}
          <Button key={`dir-toggle-${key}`} label={`${isOpen ? '▾' : '▸'} ${row.name}/`} plain onPress={() => (sheetUi.open.has(key) ? sheetUi.open.delete(key) : (sheetUi.open.add(key), void filesLoad($, root, row.path)), bump($))} />
        </Box>,
      )
      if (isOpen) out.push(...tree(root, row.path, depth + 1, `${trail}${isLast ? '   ' : '│  '}`))
    })
    return out
  }
  const filesBody = () => {
    const f = sheetUi.file
    if (f) {
      const lines = f.text.split('\n')
      return (
        <Box key="files-view" flexDirection="column" paddingLeft={2}>
          <Box gap={1} alignItems="center" flexWrap="wrap">
            {k.button('Back', () => ((sheetUi.file = undefined), bump($)), 'file-back')}
            <Text key="file-path" bold wrap="truncate-start">{f.path}</Text>
            <Text key="file-size" dimColor>{bytes(f.size)}{f.truncated ? ' · first 64 KiB' : ''}</Text>
          </Box>
          {f.error !== '' && <Text color={WARN} wrap="wrap">{f.error}</Text>}
          {lines.slice(0, FILE_LINES).map((line, i) => (
            <Text key={`file-line-${i}`} mono wrap="wrap">{line === '' ? ' ' : line}</Text>
          ))}
          {lines.length > FILE_LINES && <Text dimColor>{`… ${lines.length - FILE_LINES} more lines`}</Text>}
        </Box>
      )
    }
    return (
      <Box key="files-body" flexDirection="column" paddingLeft={2}>
        {k.row(
          ...FILE_ROOTS.map(r =>
            k.button(
              sheetUi.root === r.id ? `● ${r.label}` : r.label,
              () => {
                sheetUi.root = r.id
                void filesLoad($, r.id, '')
                return bump($)
              },
              `files-root-${r.id}`,
            ),
          ),
        )}
        <Box key="files-filter-row" gap={1} alignItems="center" flexWrap="wrap">
          <Input key="files-filter" label="Filter" value={sheetUi.filter} placeholder="Filter files…" onInput={v => ((sheetUi.filter = v), bump($))} onSubmit={v => ((sheetUi.filter = v), bump($))} />
          {sheetUi.filter !== '' && k.button('Clear', () => ((sheetUi.filter = ''), bump($)), 'files-filter-clear')}
        </Box>
        {tree(sheetUi.root, '', 0)}
      </Box>
    )
  }
  const nameOf = (r: RunRow) => {
    const loop = r.slug === d.slug ? cycles(d.graph).find(c => c.key === r.key) : undefined
    return loop ? `↻ loop ${loop.n}` : `${r.flow}${r.slug !== d.slug ? ' · another chat' : ''}`
  }
  return (
    <Box flexDirection="column" gap={1}>
      {k.head('Runs')}
      <Box key="mode-box" flexDirection="column">
        {k.field('mode', 'Mode', k.row(...(['ask', 'auto'] as const).map(m => k.button(way === m ? `● ${cap(m)}` : cap(m), () => edit($, { t: 'mode', mode: m }), `mode-${m}`))))}
      </Box>
      <Box key="presets-box" flexDirection="column">
        <Button key="presets-toggle" label={`${sheetUi.isPresetsOpen ? '▾' : '▸'} Presets`} plain onPress={() => ((sheetUi.isPresetsOpen = !sheetUi.isPresetsOpen), bump($))} />
        {sheetUi.isPresetsOpen && presetsRow()}
      </Box>
      <Box key="files-box" flexDirection="column">
        <Button
          key="files-toggle"
          label={`${sheetUi.isFilesOpen ? '▾' : '▸'} Files`}
          plain
          onPress={() => {
            sheetUi.isFilesOpen = !sheetUi.isFilesOpen
            if (sheetUi.isFilesOpen) void filesLoad($, sheetUi.root, '')
            return bump($)
          }}
        />
        {sheetUi.isFilesOpen && filesBody()}
      </Box>
      {list.length === 0 && k.hint('No runs yet. Pick a loop, open its details and press Run.')}
      {list.map(r => {
        const isWaiting = r.status === 'waiting'
        const canPause = WORKING.has(r.status)
        const canResume = r.status === 'paused' || r.status === 'interrupted'
        const f = fields.get(`run:${r.id}`) ?? {}
        fields.set(`run:${r.id}`, f)
        const asker = r.asking ? `${r.asking[0]!.toUpperCase()}${r.asking.slice(1)}` : 'The loop'
        return (
          <Box key={`run-${r.id}`} flexDirection="column">
            <Box gap={1} flexWrap="wrap">
              <Text weight="semibold" color={ACTIVE.has(r.status) ? '#ff8c42' : r.status === 'passed' ? '#7bd389' : undefined}>
                {statusWord(r)}
              </Text>
              <Text>{nameOf(r)}</Text>
              <Text dimColor>{[attempts(r), elapsed(r.seconds), money(r.cost), r.isTrial ? 'trial' : ''].filter(Boolean).join(' · ')}</Text>
            </Box>
            {isWaiting && (
              <Text wrap="wrap">
                {`${asker} asks: ${r.question || 'pass it, or send it back with a note?'}`}
              </Text>
            )}
            {r.reason !== '' && !isWaiting && (
              <Text dimColor wrap="truncate-end">
                {r.reason}
              </Text>
            )}
            {isWaiting && <Input key={`note-${r.id}`} label="Note" value={f.note ?? ''} placeholder="A note for the worker, sent back with the work" onInput={v => void (f.note = v)} onSubmit={v => void (f.note = v)} />}
            {k.row(
              isWaiting && k.button('Approve', () => actOnRun($, r, 'approve'), `approve-${r.id}`),
              isWaiting && k.button('Send back', () => actOnRun($, r, 'send-back'), `send-back-${r.id}`),
              canPause && k.button('Pause', () => actOnRun($, r, 'pause'), `pause-${r.id}`),
              canResume && !r.needsChoice && k.button('Resume', () => actOnRun($, r, 'resume'), `resume-${r.id}`),
              canResume && r.needsChoice && k.button('Resume: do the step again', () => actOnRun($, r, 'redo'), `redo-${r.id}`),
              canResume && r.needsChoice && k.button('Resume: keep the step', () => actOnRun($, r, 'accept'), `accept-${r.id}`),
              (ACTIVE.has(r.status) || r.status === 'interrupted') && k.button('Stop', () => actOnRun($, r, 'stop'), `stop-${r.id}`),
            )}
          </Box>
        )
      })}
    </Box>
  )
}

// ---------------------------------------------------------------- hooks

// ---------------------------------------------------------------- the graph as a tool Claude calls

const GRAPH_TOOL = 'graph'
const GRAPH_TOOL_FULL = 'mcp__agentgraph-panel__graph'
// A pattern, as the engine's list of tool names is the one it knew at the last reload.
const GRAPH_TOOL_MATCH = /^mcp__agentgraph-panel__graph$/
const GRAPH_ACTIONS = ['show', 'map', 'add_agent', 'set', 'connect', 'loop', 'path', 'team', 'remove', 'open'] as const
type GraphAction = (typeof GRAPH_ACTIONS)[number]

const GRAPH_TOOL_DESCRIPTION = [
  "Read and build this session's agent graph, drawn live in the Agent graph side panel: agents (subagents) as planets around Claude Code (the sun), in groups, with lines for hand-offs, loops and paths (flows).",
  "The graph is the person's plan for how work in this session is split between subagents. Call show when you are about to hand work to subagents, or when the person asks you to use their team: it answers with the agents, what each is for, what is drawn between them and how to run work through them.",
  'Use it also when the person wants to see, sketch or change how their agents work together: who is on the team, what each is for, a council, a review loop, a pipeline.',
  'Every call answers with the whole graph as it is after the change, and the panel redraws at once.',
  'Actions:',
  '- show {agent?}: the graph as it is, and how to run work through it as the Chief of Staff. With agent set to a VP (the manager of a team), only that VP\'s team and how it runs it, as the VP reads it; a VP that asks for show with no agent gets its own team.',
  "- map: puts the person's whole setup on the canvas: the starting team at its places, then every other agent file (theirs, the project's, the team's) in rings around Claude Code, and a line to Claude Code from each agent with none.",
  '- add_agent {name, model?, description?, prompt?, save?}: an agent on the canvas. name is lowercase letters, digits and -. An agent file of that name already on disk is put on the canvas as it is. Otherwise it is a draft; save: true also writes ~/.claude/agents/NAME.md, which a loop or path needs before it can run.',
  '- set {agent, group?, pool?, up?, when?}: the agent\'s place in the team. group is a lowercase word (understand, decide, council, build, verify, or a new one); pool is how many copies may run at once (1 to 9); up is the agent that takes over when this one is stuck twice; when is one line on the work to send it. An empty string takes a setting away.',
  '- connect {from, to, text?}: a line from one agent to another (a hand-off), with what is handed over. "claude-code" is the sun, which may receive and never send.',
  '- loop {agent, with?, goal?, check?, attempts?}: a work loop on one agent, or a review loop where agent works and `with` judges. check is a shell command that passes when the work is done; attempts 1 to 50.',
  '- path {agents, name?, text?, command?}: a path through agents in order (missing lines are drawn), with an instruction for the whole path and an optional /command that runs it. It may end at claude-code.',
  '- team {agents, kind?, manager?, name?, text?}: groups agents on the canvas under a manager. kind is council (the manager asks every member the same question alone, has them criticize each other\'s answers over up to three rounds and settles on one view) or workforce (the manager splits one piece of work, the members do the parts, the manager checks and combines; the default). manager is one agent, a VP that owns the team and runs it as its own graph, the orchestrator of its own chat (the main chat, the Chief of Staff, then hands the VP the whole job and not its members; a member may itself manage a team, but a circle of managers is refused), or left out when the main chat manages the team itself. A team of that name is changed, not made twice.',
  '- remove {agent}: takes the agent and its lines off the canvas (its file stays; the person can undo).',
  '- open: opens the panel.',
  'It only draws: nothing runs and nothing costs money until the person starts a loop or path from the panel.',
].join('\n')

const GRAPH_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: [...GRAPH_ACTIONS] },
    name: { type: 'string', description: 'add_agent: the agent name; path: the path name; team: the team name' },
    model: { type: 'string', enum: [...MODELS] },
    description: { type: 'string', description: 'add_agent: when to use the agent, one line' },
    prompt: { type: 'string', description: "add_agent: the agent's instructions" },
    save: { type: 'boolean', description: 'add_agent: also write the agent file' },
    from: { type: 'string' },
    to: { type: 'string' },
    text: { type: 'string', description: 'connect: what is handed over; path: the instruction for the whole path; team: what the team is for' },
    agent: { type: 'string', description: 'loop, remove, set: the agent; show: a VP (the manager of a team) to see only its own team, as it runs it' },
    group: { type: 'string', description: 'set: the group, a lowercase word; empty for none' },
    pool: { type: 'integer', minimum: 1, maximum: 9, description: 'set: how many copies may run at once' },
    up: { type: 'string', description: 'set: the agent to hand up to when stuck; empty for none' },
    when: { type: 'string', description: 'set: the work to send this agent, one line' },
    with: { type: 'string', description: 'loop: the agent that judges the work, for a review loop' },
    goal: { type: 'string' },
    check: { type: 'string' },
    attempts: { type: 'integer', minimum: 1, maximum: 50 },
    agents: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50, description: 'path: the agents in order, at least two; team: its members' },
    kind: { type: 'string', enum: ['council', 'workforce'], description: 'team: what kind it is' },
    manager: { type: 'string', description: 'team: the agent that manages it; leave out when the main chat manages it' },
    command: { type: 'string', description: 'path: the /command name, lowercase, without the /' },
  },
  required: ['action'],
  additionalProperties: false,
} as const

const newPathId = (g: Graph) => {
  let id = ''
  do id = `p-h-${++hostIds}`
  while (g.paths.some(p => p.id === id))
  return id
}

/** The node a name in a tool call means: an agent's name or id, or the sun. */
function nodeNamed(d: Doc, raw: unknown): GNode | undefined {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s) return undefined
  const low = s.toLowerCase()
  if (low === 'claude-code' || low === 'claude code' || low === HUB) return d.graph.nodes.find(isHub)
  return d.graph.nodes.find(n => n.agent === s) ?? d.graph.nodes.find(n => n.id === s) ?? d.graph.nodes.find(n => n.agent === low)
}

const KIND_WORD: Record<Kind, string> = { draft: 'draft, not saved', mine: 'saved in ~/.claude/agents', project: "the project's", preset: "the team's agent", hub: 'the session', chat: 'another chat' }

/** The graph in words, as the tool answers it. */
function graphText(d: Doc): string {
  const g = d.graph
  const name = (id: string) => who(d, id)
  const agents = g.nodes.filter(n => !isHub(n))
  const lines: string[] = [`Graph "${g.name}" in the Agent graph panel.`]
  lines.push(agents.length ? `Agents (${agents.length}):` : 'Agents: none yet.')
  for (const n of agents) lines.push(`- ${n.agent} · ${n.model} · ${KIND_WORD[n.kind]}${n.group ? ` · group ${n.group}` : ''}${n.pool ? ` · up to ${n.pool} at once` : ''}${n.up ? ` · hands up to ${n.up}` : ''}`)
  lines.push(g.edges.length ? `Lines (${g.edges.length}):` : 'Lines: none.')
  for (const e of g.edges) lines.push(`- ${name(e.from)} → ${name(e.to)}${e.text ? `: ${e.text.slice(0, 120)}` : ''}`)
  const cs = cycles(g)
  if (cs.length) lines.push(`Loops (${cs.length}):`)
  for (const c of cs) {
    const cfg = loopOf(d, c.key)
    const bits = [cfg.goal && `goal: ${cfg.goal.slice(0, 120)}`, cfg.check && `check: ${cfg.check}`, `${cfg.attempts} attempts`].filter(Boolean)
    lines.push(`- loop ${c.n}: ${c.nodes.map(name).join(' ↔ ')} · worker ${name(cfg.worker && c.nodes.includes(cfg.worker) ? cfg.worker : c.worker)} · ${bits.join(' · ')}`)
  }
  if (g.paths.length) lines.push(`Paths (${g.paths.length}):`)
  for (const p of g.paths) lines.push(`- ${pathLabel(g, p)}${p.name ? ` (${p.nodes.map(name).join(' → ')})` : ''}${p.command ? ` · /${p.command}` : ''}${p.text ? `: ${p.text.slice(0, 120)}` : ''}`)
  if (g.teams.length) lines.push(`Teams (${g.teams.length}):`)
  for (const t of g.teams)
    lines.push(`- ${t.kind === 'council' ? 'council' : 'workforce'} ${t.name}: ${t.lead === HUB ? 'managed by the main chat' : `manager ${name(t.lead)}`} · members ${t.members.map(name).join(', ') || 'none'}${t.text ? `: ${t.text.slice(0, 120)}` : ''}`)
  const chats = [...chatsShown.values()]
  if (chats.length) lines.push(`Chats linked to this one (${chats.length}), drawn beside the agents:`)
  for (const c of chats) lines.push(`- ${oneLine(c.title, 60)} · ${c.word}${c.parentTitle ? ` · started from ${oneLine(c.parentTitle, 40)}` : ''}`)
  const moons = [...sidesShown.values()]
  if (moons.length) lines.push(`Side chats, forks of this chat the person made (${moons.length}), drawn as moons of the sun:`)
  // A pane can open no other chat; a link in Claude's own answer can, so each one's address is here.
  for (const side of moons) {
    const app = side.chat ? appIdOf(side.chat) : ''
    lines.push(`- ${oneLine(side.label, 60)} · ${side.busy ? 'working' : side.chat ? 'idle' : 'ended'}${app ? ` · to open it for the person, answer with the link [${oneLine(side.label, 40)}](#${app})` : ''}`)
  }
  const hs = [...helpersShown.values()].filter(h => !h.twin)
  if (hs.length) lines.push(`Helpers, subagents you started that are no agents of the graph (${hs.length}), drawn as planets by the sun while they work:`)
  for (const h of hs) lines.push(`- ${oneLine(h.label, 60)} · ${h.type === 'fork' ? 'a copy of the main chat' : shortType(h.type)} · ${h.busy ? 'working' : 'finished'}`)
  const twins = [...helpersShown.values()].filter(h => h.twin)
  if (twins.length) lines.push(`More of an agent at once (${twins.length}), each subagent a planet of its own beside its agent's while it works:`)
  for (const h of twins) lines.push(`- ${h.label} · ${h.busy ? 'working' : 'finished'}${h.brief ? ` · ${oneLine(h.brief, 80)}` : ''}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------- the graph as Claude Code's orchestration

const ROUTING_ID = 'agentgraph-panel:team'

/** A council's seats are sessions: what its manager does with `Seats requested: N`. */
const SEATS_ARE_SESSIONS =
  'A seat is a session, not an agent: when the brief says `Seats requested: N`, run N seat sessions, starting the members in turn (round-robin), each with its own distinct angle, in parallel batches of up to 8 Agent calls per message; the council always runs an equal number of seat sessions from each distinct model among its members: when N is not a multiple of the number of distinct models M (23 seats on 3 models), round N up to the next multiple of M (24: 8 per model) and say the adjusted count, and when the members are uneven per model (two haiku, one opus) balance the sessions per model rather than cycling names; never refuse or quietly shrink N.'
/** A workforce's members are sessions: what its manager does with `Members requested: N`. */
const MEMBERS_ARE_SESSIONS =
  'A member is a session, not an agent: when the brief says `Members requested: N`, run N member sessions, starting the members in turn (round-robin), each on its own distinct part, in parallel batches of up to 8 Agent calls per message; never refuse or quietly shrink N.'

/**
 * The graph as the main chat reads it, in its system prompt or as the graph
 * tool's `show` answers it: who is on the team and what each is for, what is
 * drawn between them, and how to run work through them at the least cost.
 * The main chat is the Chief of Staff and the agents it starts are its VPs: a VP
 * is one agent that does bounded work, or one that manages a team and runs it
 * as its own graph, with the same rules, one level down. With `forLeadId`, the
 * text is that VP's: only its team, the sub-graph it owns. '' for a graph with
 * no agents, or a VP with no team.
 */
async function routingText($: Api, d: Doc, as: 'prompt' | 'tool' = 'prompt', forLeadId?: string): Promise<string> {
  const p = await where($)
  const g = d.graph
  const agents = g.nodes.filter(n => !isHub(n) && !isChat(n))
  const auto = g.mode === 'auto' ? [AUTO_RULE, ''] : []
  if (agents.length === 0) return forLeadId ? '' : auto.join('\n').trim()
  const vp = forLeadId && forLeadId !== HUB ? nodeOf(d, forLeadId) : undefined
  if (forLeadId && forLeadId !== HUB && (!vp || isHub(vp) || !teamLedBy(g, vp.id))) return ''
  const own = new Set((await agentsIn($, p.own)).map(a => a.name))
  const said = new Map<string, string>()
  for (const src of [...sources(p)].reverse()) for (const a of await agentsIn($, src.dir)) said.set(`${src.kind}:${a.name}`, a.description)
  const has = (name: string) => agents.some(n => n.agent === name && n.kind !== 'draft')
  const name = (id: string) => {
    const n = nodeOf(d, id)
    return !n ? '?' : isHub(n) || n.id === vp?.id ? 'you' : n.agent
  }
  const names = (ids: string[]) => ids.filter(id => nodeOf(d, id)).map(name)
  /** The teams a manager runs. */
  const runs = (id: string) => g.teams.filter(t => t.lead === id && t.members.some(m => nodeOf(d, m)))
  /** Who manages the agent, among the agents (never the sun): the VP the Chief of Staff goes through. */
  const vpOf = new Map<string, string>()
  for (const t of g.teams) if (t.lead !== HUB && nodeOf(d, t.lead)) for (const m of t.members) if (nodeOf(d, m) && !vpOf.has(m)) vpOf.set(m, t.lead)
  const entry = (n: GNode, inside = false) => {
    const use = (n.when || clip(said.get(`${n.kind}:${n.agent}`) ?? fields.get(`node:${n.id}:${n.agent}`)?.description ?? '', 200)).replace(/[.\s]+$/, '')
    if (n.kind === 'draft') return `- ${n.agent}: a draft with no file yet, so it cannot be dispatched until the person saves it in the panel${use ? `. Meant for: ${use}` : ''}.`
    const type = n.kind === 'preset' ? `${own.has(n.agent) ? 'agentgraph-panel' : 'agentgraph'}:${n.agent}` : n.agent
    const bits = [`\`${type}\``, n.model !== 'inherit' ? n.model : '', n.pool ? `up to ${n.pool} at once` : ''].filter(Boolean)
    const team = runs(n.id)
    const owns = team.length ? ` ${inside ? 'Sub-VP' : 'VP'}: it manages ${team.map(t => `${t.name} (${names(t.members).join(', ')})`).join(' and ')}. Give it the whole question or piece of work, never the pieces for its members; it runs its own team, as the orchestrator of its own chat, and returns one settled result.` : ''
    const boss = vpOf.get(n.id)
    const under = !inside && boss ? ` A member of ${name(boss)}'s team: ${name(boss)} starts it, not you.` : ''
    return `- ${bits.join(', ')}${use ? `. Use for: ${use}.` : '.'}${!inside && n.up && has(n.up) ? ` Stuck twice: hand up to ${n.up}.` : ''}${owns}${under}`
  }
  /** What is drawn between agents, among `ids` (all of them when not given). */
  const drawnAmong = (ids?: Set<string>) => {
    const keep = (id: string) => !ids || ids.has(id)
    const cs = cycles(g).filter(c => c.edges.every(id => g.edges.some(e => e.id === id && keep(e.from) && keep(e.to))))
    const inLoop = new Set(cycles(g).flatMap(c => c.edges))
    const lines: string[] = []
    for (const e of g.edges) {
      const to = nodeOf(d, e.to)
      if (inLoop.has(e.id) || !to || !keep(e.from) || !keep(e.to) || (isHub(to) && (e.text === '' || e.text === REPORTS))) continue
      lines.push(`- Hand-off: ${name(e.from)} → ${name(e.to)}${e.text ? ` (${clip(e.text, 160)})` : ''}. When ${name(e.from)} finishes, its result goes to ${name(e.to)}.`)
    }
    for (const c of cs) {
      const cfg = loopOf(d, c.key)
      const worker = cfg.worker && c.nodes.includes(cfg.worker) ? cfg.worker : c.worker
      const judges = c.nodes.filter(id => id !== worker).map(name)
      const goal = cfg.goal ? ` Goal: ${clip(cfg.goal, 240).replace(/[.\s]+$/, '')}.` : ''
      const check = cfg.check ? ` The check is \`${clip(cfg.check, 160)}\`.` : ''
      lines.push(
        judges.length === 0
          ? `- Work loop on ${name(worker)}: it works, the check runs, and the failure goes back to it, until the check passes or ${cfg.attempts} attempts are used.${goal}${check}`
          : `- Review loop: ${name(worker)} works and ${judges.join(' and ')} judge${judges.length === 1 ? 's' : ''}; the findings go back to ${name(worker)} until the work passes or ${cfg.attempts} attempts are used.${goal}${check}`,
      )
    }
    return lines
  }
  const pathLines = (ids?: Set<string>) =>
    g.paths
      .filter(path => !ids || path.nodes.every(id => ids.has(id)))
      .map(path => `- Path ${pathLabel(g, path)}: ${path.nodes.map(name).join(' → ')}${path.command ? `, also run by /${path.command}` : ''}${path.text ? ` (${clip(path.text, 200)})` : ''}. Each agent gets the result of the one before.`)
  const autoCheck = mode.verifierRounds > 0

  // ---- a VP's own view: its team is its graph, and it runs it by the rules the Chief of Staff runs the whole graph by
  if (vp) {
    const sub = subGraphOf(g, vp.id)
    const direct = [...new Set(sub.teams.filter(t => t.lead === vp.id).flatMap(t => t.members))].filter(id => nodeOf(d, id))
    const inside = new Set([vp.id, ...sub.members])
    const mates = agents.filter(n => direct.includes(n.id))
    const local = (nm: string) => mates.some(n => n.agent === nm && n.kind !== 'draft')
    const mineTeams = sub.teams.filter(t => t.lead === vp.id && t.members.some(m => nodeOf(d, m)))
    const label = mineTeams.map(t => t.name).join(', ')
    const out: string[] = [
      ...auto,
      `# Agent graph: your team (${label})`,
      '',
      `You are \`${vp.agent}\`, a VP in the agent graph the person keeps in the Agent graph side panel ("${g.name}"). The main chat is the Chief of Staff, and whoever started you (it, or the VP above you) gave you a brief. You own the team below, and its graph is yours the way the whole graph is the Chief of Staff's: you plan, dispatch, check and answer for it. You are the orchestrator of your own chat: whoever started you hands you the goal, you drive your team to it, and you never hand the driving back. The members are subagents you start with the Agent tool, with \`subagent_type\` as written. ${as === 'prompt' ? 'The person can redraw the graph at any time and this section is written again from it, so go by it as it reads now.' : 'The person can redraw the graph at any time, so call show again before the next piece of work you hand out.'}`,
      '',
      '## Your team',
      '',
      ...mates.map(n => entry(n, true)),
    ]
    const drawn: string[] = []
    for (const t of mineTeams) {
      const ms = names(t.members)
      const what = t.text ? ` (${clip(t.text, 160)})` : ''
      drawn.push(
        t.kind === 'council'
          ? `- Council ${t.name}: ${ms.join(', ')}${what}. Put the same question to every member at the same time, each on its own (round 1). When the answers are back, read them at once: if they agree, stop. If not, send each member the others' answers without their names (Seat A, Seat B…) to fight in an adversarial critique, not to review politely: no polite filler ("great point"), no hedging, no averaging; each must attack the strongest rival position by seat letter at its load-bearing assumption with a concrete counterexample, a math or complexity flaw or a failure mode designed to kill it, defend its own claim, concede only when an actual refutation kills it (naming the exact proof or evidence), never cave to a majority without concrete counter-evidence, and revise (round 2, then a third at most); stop at agreement, at a stalemate or after the third round. Never skip round 2 on a non-trivial question because the first answers only look compatible, and when asked to debate or find new designs always run at least one critique round that attacks every candidate until each survivor has survived direct attempts to kill it. Settle on one view: where they agree, where they differ and why, and one recommendation. ${SEATS_ARE_SESSIONS}`
          : `- Workforce ${t.name}: ${ms.join(', ')}${what}. Plan the split, start a member on each part at the same time, then check and combine the results. ${MEMBERS_ARE_SESSIONS}`,
      )
    }
    for (const t of sub.teams.filter(u => u.lead !== vp.id)) {
      if (!t.members.some(m => nodeOf(d, m))) continue
      drawn.push(`- Sub-team ${t.name}, run by ${name(t.lead)} (a sub-VP of yours): ${names(t.members).join(', ')}. Call ${name(t.lead)} with the whole piece of work; it runs that team the same way and returns one settled result. Never start those members yourself.`)
    }
    drawn.push(...drawnAmong(inside), ...pathLines(inside))
    out.push('', '## Drawn inside your team', '', ...drawn)
    const checker = local('verifier') ? 'verifier' : ''
    const gate = local('reviewer') ? 'reviewer' : ''
    out.push(
      '',
      '## How to run your team',
      '',
      `Run it by the same rules the Chief of Staff runs the whole graph by, scoped to ${label}.`,
      '- Plan first: split your brief into parts, and decide which member takes each part and how you will check it, before you start anyone.',
      '- Do bounded work yourself when you can check it yourself, unless you only coordinate. Delegating is essential for larger work: never take a large, multi-file or test-and-fix piece on alone, hand it and anything a member is better at to the cheapest member whose use fits, and run independent lanes in parallel.',
      '- Fan out: run independent pieces at the same time, several Agent calls in one message, each with its own write scope, no two writing the same files. A member marked "up to N at once" can run as that many copies.',
      '- Brief each member so it can work alone, as it has none of your conversation: the goal, the scope and what is out of scope, the paths and facts it needs, what done looks like and a check it can run itself.',
      '- Treat each member you start as a work/check loop: it works its part, you check what it returns against its goal, and a failure goes back to the same member (SendMessage) until it passes or reports BLOCKED.',
      '- Keep your own graph of the sub-work, as the Chief of Staff keeps the whole graph: which member has which part, which loops are open, what each return unblocked and what is still to do.',
      '- Dispatch on return, always: when a member returns, evaluate the result at once and give out the next tasks in the same turn. While a loop (an implement, verify and debug loop, a drawn review or work loop, or a path) or any part of your brief is still open, you MUST dispatch the next step of the loop or the next unlocked task right then: start every step it unblocks, send failed work back for rework (SendMessage to the same member), and dispatch new tasks for gaps or follow-up work the result uncovered. Never stop or only report after one return while anything is open; keep driving the team until your brief is met and its final check has passed.',
      `- A returned pass is a claim. Read the evidence or rerun the check before you accept it.${checker ? ` When a change spans several files or takes more than one quick command to check, have \`${checker}\` check each pass.` : ''}${gate ? ` After substantial or risky work, ask \`${gate}\` once.` : ''}${autoCheck ? " Coding work sent to implementer is checked by the panel's verifier on its own, and its report comes back with the verdict under it." : ''}`,
      '- When the same failure comes back twice, first ask whether the piece is too big or the brief is wrong, then change the approach or the member.',
      `- Stay inside your team: never start an agent that is not listed above, never a member of a sub-VP's team (call the sub-VP), and never the VP above you. Keep the chain short: Claude Code allows three layers of subagents.`,
      '- Never hand the driving back: do not ask whoever started you to start your members, pick the next step or run a loop for you. Decide inside your brief, or report BLOCKED with the one question you cannot settle.',
      '- Return one settled, verified result to whoever started you: the answer, why, and the evidence, and what was verified and what was not. Do not hand back the members\' transcripts.',
      ...(as === 'tool' && modeSentence(mode) ? [`- ${modeSentence(mode)}`] : []),
    )
    return out.join('\n')
  }

  const out: string[] = [
    ...auto,
    '# Agent graph: the team of this session',
    '',
    `The person keeps an agent graph for this session in the Agent graph side panel ("${g.name}"), and it is the plan for how work here is orchestrated. You are its Chief of Staff, the hub: you plan, dispatch, check and answer. The agents below report to you and are your VPs: a VP does bounded work itself, or manages a team of its own and runs it as its own graph, by the same rules you run this one by. They are subagents you start with the Agent tool, with \`subagent_type\` as written. ${as === 'prompt' ? 'The person can redraw the graph at any time and this section is written again from it, so go by it as it reads now.' : 'The person can redraw the graph at any time, so call show again before the next piece of work you hand out.'} An agent of the team that is not listed joins the graph when you start it. When the person asks you to change the team, use the \`graph\` tool. If you are a VP, a subagent that manages a team, and not the main chat, this is not your graph: call \`graph\` with action show and agent set to your own name to read your team, and run only that.`,
    '',
    '## Agents',
  ]
  for (const group of [...groupsOf(g), '']) {
    const here = agents.filter(n => (n.group ?? '') === group)
    if (here.length === 0) continue
    out.push('', group ? `${group[0]!.toUpperCase()}${group.slice(1)}` : agents.some(n => n.group) ? 'Not in a group' : 'On the canvas')
    for (const n of here) out.push(entry(n))
  }
  const drawn: string[] = drawnAmong()
  for (const t of g.teams) {
    const members = names(t.members)
    if (members.length === 0) continue
    const what = t.text ? ` (${clip(t.text, 160)})` : ''
    const lead = t.lead !== HUB && nodeOf(d, t.lead) ? name(t.lead) : ''
    drawn.push(
      t.kind === 'council'
        ? `- Council ${t.name}: ${members.join(', ')}${what}. ${lead ? `Call ${lead}, the VP that owns it, with the question: it asks every member alone, has them fight each other's answers to the death (an adversarial critique, never polite agreement) for up to three rounds, and returns one settled view. Do not start the members yourself. Every question for this council goes to ${lead} only, with \`Seats requested: N\` when a number of seats is asked for; never stand in for it with other agents or by yourself` : `Put the same question to every member at the same time, each on its own and without the others' answers, then combine the answers yourself: where they agree, where they differ and why, and one recommendation. ${SEATS_ARE_SESSIONS.replace(/[.\s]+$/, '')}`}.`
        : `- Workforce ${t.name}: ${members.join(', ')}${what}. ${lead ? `Give the whole piece of work to ${lead}, the VP that owns it: it plans the split, starts a member on each part at the same time, checks and combines the results, and returns one verified result. Do not start the members yourself. All of this workforce\'s work goes to ${lead} only, with \`Members requested: N\` when a number of members is asked for; never stand in for it with other agents or by yourself` : `Plan the split yourself, start a member on each part at the same time, then check and combine the results. ${MEMBERS_ARE_SESSIONS.replace(/[.\s]+$/, '')}`}.`,
    )
  }
  drawn.push(...pathLines())
  if (drawn.length) out.push('', '## Drawn between them', '', 'Run these as drawn when the work fits or the person asks for one. You, the Chief of Staff, drive the hand-offs, loops and paths between VPs; a VP drives its own team, and its members never go through you.', ...drawn)
  const checker = has('verifier') ? 'verifier' : ''
  const gate = has('reviewer') ? 'reviewer' : ''
  const owned = ownedByVp(g)
  out.push(
    '',
    '## How to run work through the team',
    '',
    "Aim for the best result at the least cost and wait. The person's own instructions come first.",
    "- Pre-task interview: before starting any new project or non-trivial task, run the `agentgraph-panel:project-interview` skill with the Skill tool. It gauges how much of the idea is still on a whim and interviews the person thoroughly across the design tree (intent, v1 cut line, UX, data, constraints, verification), asking more than you normally would, then freezes a Project Breakdown that you plan and brief from. Skip it for tiny mechanical edits, when Auto mode is on, or when the person says not to ask.",
    '- Small work is yours. Do it directly when the whole change fits in context you already hold and you can check it yourself: a quick fix, a question, up to about 150 changed lines in a few files. Sending work that small to an agent costs about twice as much and takes longer for the same result.',
    '- Delegating is essential for larger work. Never take a large, multi-file or test-and-fix task on in this chat yourself: delegate it, and run its independent lanes in parallel at once.',
    '- Dispatch what is larger than that, what an agent here is better at, and searches or research that would fill your context. Choose the cheapest agent whose use fits. When unsure how big a piece is, start with the agent for bounded work and move up only when it fails its check.',
    ...(owned.size > 0 ? ['- A VP that manages a team owns it: hand the VP the whole question or goal, never the pieces for its members, and do not start its members yourself. It splits, fans out, checks and settles inside its own team, and returns one verified result. Every request for a group goes to its manager only, with `Members requested: N` for a workforce or `Seats requested: N` for a council when a number is asked for: never call its members directly, and never stand in for a group with other agents or by yourself.'] : []),
    '- Run independent pieces at the same time: several Agent calls in one message, each with its own write scope, no two writing the same files. An agent marked "up to N at once" can run as that many copies. Do not split one piece of work to use more agents.',
    '- Brief each agent so it can work alone, as it has none of this conversation: the goal, the scope and what is out of scope, the paths and facts it needs, what done looks like, and a check it can run itself.',
    '- Dispatch on return, always: every time a VP or subagent returns, evaluate its result at once and give out the next tasks in the same turn. While a loop (an implement, verify and debug loop, a drawn review or work loop, or a path) or any objective is still open, you MUST dispatch the next step of the loop or the next unlocked task right then: start every step the result unblocks, send failed work back for rework, and dispatch new tasks for gaps or follow-up work it uncovered. Never stop or only report after one return while a loop or objective is open; keep driving the graph until every objective has passed its final check.',
    `- A returned pass is a claim. Read the evidence or rerun the check before you accept it.${autoCheck ? ` Coding work sent to ${mode.defaultImplementer ? 'implementer, or as a plain Agent call that asks for a change to code or files (which runs as implementer),' : 'implementer'} is checked by the panel's verifier on its own (it starts the verifier after each report, up to ${mode.verifierRounds} round${mode.verifierRounds === 1 ? '' : 's'}, a FAIL going back to the implementer), and its report comes back with the verdict under it: do not start \`verifier\` for that work yourself, and read the verdict before you accept the report. A plain Agent call for research or a question is no coding work: it is not checked.` : ''}${checker ? ` ${autoCheck ? 'For any other worker, when' : 'When'} a change spans several files or takes more than one quick command to check, have \`${checker}\` check each pass, and send its findings back to the same worker (SendMessage) until it passes.` : ''}${gate ? ` After substantial or risky work, ask \`${gate}\` once: give it the goal and the changed files, not your conclusions.` : ''}`,
    ...(has('implementer') || mode.defaultImplementer ? ['- Coding work goes to `implementer`. For big, cross-module or subtle work (a hard bug, numerics, performance, a large refactor) pass model "opus" on the Agent call; for the rest leave the model unset.'] : []),
    '- When the same failure comes back twice, first ask whether the piece is too big or the brief is wrong. Otherwise hand the work up to the agent named for it above, with the failure evidence.',
    '- Finish with one full check that you run yourself, and tell the person what was verified and what was not.',
    ...(as === 'tool' && modeSentence(mode) ? [`- ${modeSentence(mode)}`] : []),
  )
  return out.join('\n')
}

/** The section for one render of the system prompt: none for a model that cannot dispatch, a teammate, or a worker of a run. */
async function routingFor($: Api, e: { traits: readonly string[]; tools: readonly string[] }): Promise<string> {
  const canDispatch = e.tools.length === 0 || e.tools.some(t => t === 'Agent' || t === 'Task')
  if (!isComposeLogged) {
    isComposeLogged = true
    void log($, [`prompt.compose traits [${e.traits.join(',')}] · ${e.tools.length} tools${canDispatch ? '' : ', none dispatches agents'}`]).catch(() => undefined)
  }
  if (!canDispatch || e.traits.includes('teammate') || e.traits.includes('bare')) return ''
  workerRun ??= $.env
    .get('AGENTGRAPH_PANEL_RUN')
    .then(v => !!v)
    .catch(() => false)
  if (await workerRun) return ''
  const d = await current($)
  routing ??= routingText($, d).catch(() => '')
  return routing
}

/** The meter's section in the system prompt. */
const METER_ID = 'agentgraph-panel:meter'
/** When this session first composed its prompt, in ms: the meter's elapsed time counts from it. */
let sessionAt: number | undefined
/**
 * A one-line, read-only meter of this session: what the loops cost so far, the time since the session began and how many
 * subagents are at work. A bare readout with no advice; '' when there is nothing to read (no spend, no time, no subagent).
 */
export function meterLine(m: { spent?: number; elapsedMs?: number; active?: number }): string {
  const spent = m.spent !== undefined && Number.isFinite(m.spent) && m.spent > 0 ? m.spent : 0
  const secs = m.elapsedMs !== undefined && Number.isFinite(m.elapsedMs) ? Math.floor(m.elapsedMs / 1000) : 0
  const active = m.active !== undefined && Number.isFinite(m.active) ? Math.floor(m.active) : 0
  const bits = [spent > 0 ? `spent ${money(spent)}` : '', secs > 0 ? `elapsed ${elapsed(secs)}` : '', active > 0 ? `${plural(active, 'subagent')} active` : ''].filter(Boolean)
  return bits.length ? `Meter: ${bits.join(' · ')}` : ''
}
/** The meter as it reads now. Time goes by whole minutes, so the prompt changes at most once a minute. */
async function meterNow($: Api): Promise<string> {
  const now = Number(await $.clock.now().catch(() => 0)) || 0
  // No clock (now is 0) pins nothing: the count starts at the first prompt that has one.
  if (now > 0) sessionAt ??= now
  const spent = (await read($, runs)).list.reduce((a, r) => a + (r.cost > 0 ? r.cost : 0), 0)
  const active = (await $.agent.list().catch(() => [])).filter(a => isAtWork(a) && !sides.has(a.id)).length
  return meterLine({ spent, elapsedMs: Math.floor(Math.max(0, sessionAt === undefined ? 0 : now - sessionAt) / 60_000) * 60_000, active })
}

type ToolArgs = Record<string, unknown>
const argStr = (a: ToolArgs, k: string, max = 4000) => (typeof a[k] === 'string' ? (a[k] as string).trim().slice(0, max) : '')

/** One call of the graph tool: what it did, then the graph; or why it did nothing. */
async function graphTool($: Api, a: ToolArgs, caller?: string): Promise<{ ok: boolean; text: string }> {
  const action = a.action as GraphAction
  if (!GRAPH_ACTIONS.includes(action)) return { ok: false, text: `action is one of ${GRAPH_ACTIONS.join(', ')}.` }
  const d = await current($)
  const fail = (text: string) => ({ ok: false, text })
  const done = async (said: string) => {
    void open($, false).catch(() => undefined)
    const now = await current($)
    return { ok: true, text: `${said}\n\n${graphText(now)}` }
  }
  switch (action) {
    case 'show': {
      await canvasProps($, d).catch(() => undefined)
      // A VP (a manager of a team) sees its own team: the agent named, else the subagent that asks when it is one.
      const asked = a.agent ?? a.lead
      const vp = asked !== undefined && asked !== '' ? nodeNamed(d, asked) : caller ? d.graph.nodes.find(n => !isHub(n) && n.agent === shortType(caller) && teamLedBy(d.graph, n.id)) : undefined
      if (asked !== undefined && asked !== '' && (!vp || isHub(vp))) return fail(`No agent called ${String(asked)} on the canvas.`)
      if (vp && !isHub(vp)) {
        const mine = await routingText($, d, 'tool', vp.id).catch(() => '')
        if (!mine) return fail(`${vp.agent} manages no team, so it has no team of its own to show: ask it to work from its brief.`)
        return { ok: true, text: mine }
      }
      const how = await routingText($, d, 'tool').catch(() => '')
      return { ok: true, text: how ? `${graphText(d)}\n\n${how}` : graphText(d) }
    }
    case 'map': {
      const got = await mapSystem($)
      return done(got.added || got.linked ? `Mapped the setup: ${plural(got.added, 'agent')} added, ${plural(got.linked, 'line')} to ${HUB_NAME}.` : 'The whole setup is on the canvas already.')
    }
    case 'open':
      await open($, true)
      return { ok: true, text: `Opened the Agent graph panel.\n\n${graphText(d)}` }
    case 'add_agent': {
      const name = argStr(a, 'name', 64)
      if (!NAME.test(name)) return fail('name is lowercase letters, digits and -, starting with a letter (planner, code-review).')
      if (d.graph.nodes.some(n => n.agent === name)) return fail(`${name} is on the canvas already.`)
      const model = argStr(a, 'model')
      if (model && !isModel(model)) return fail(`model is one of ${MODELS.join(', ')}.`)
      const p = await where($)
      await refreshTaken($)
      for (const s of sources(p)) {
        const file = (await agentsIn($, s.dir)).find(x => x.name === name)
        if (!file) continue
        const spot = freeSpot(d.graph, shown.x0 + 6, shown.y0 + 1, name, shown)
        const id = newId(d.graph)
        await edit($, { t: 'add', node: { id, agent: name, x: spot.x, y: spot.y, model: isModel(file.model) ? file.model : 'inherit', kind: s.kind } }, { sel: { kind: 'node', ids: [id] } })
        return done(`Put ${name} on the canvas from ${tilde(p, file.file)}.`)
      }
      const description = argStr(a, 'description', 1000)
      const prompt = argStr(a, 'prompt', 20000)
      await addDraft($, { name, model: model || 'sonnet', description, prompt }, `Claude added ${name}.`)
      const node = (await current($)).graph.nodes.find(n => n.agent === name)
      if (a.save === true && node) {
        await saveAgent($, node.id)
        const after = (await current($)).graph.nodes.find(n => n.id === node.id)
        if (after?.kind !== 'mine') return fail(`Added ${name} as a draft but could not save it: ${(await read($, ui)).note}`)
        return done(`Added ${name} and wrote ${tilde(p, `${p.config}/agents/${name}.md`)}.`)
      }
      return done(`Added ${name} as a draft${a.save === true ? '' : ' (not saved: add it again with save: true, or Save it in the panel, before a loop or path can run it)'}.`)
    }
    case 'connect': {
      const from = nodeNamed(d, a.from)
      const to = nodeNamed(d, a.to)
      if (!from) return fail(`No agent called ${String(a.from ?? '')} on the canvas.`)
      if (!to) return fail(`No agent called ${String(a.to ?? '')} on the canvas.`)
      if (isHub(from)) return fail(`${HUB_NAME} may receive and never send: connect an agent to it instead.`)
      const text = argStr(a, 'text', 2000)
      const old = d.graph.edges.find(e => e.from === from.id && e.to === to.id)
      if (old) {
        if (text && text !== old.text) await edit($, { t: 'edge', id: old.id, text }, { sel: { kind: 'edge', ids: [old.id] } })
        return done(`${who(d, from.id)} → ${who(d, to.id)} is there already${text ? '; its text is set' : ''}.`)
      }
      const edge = { id: newEdgeId(d.graph), from: from.id, to: to.id, text }
      await edit($, { t: 'connect', edge }, { sel: { kind: 'edge', ids: [edge.id] } })
      return done(`Connected ${who(d, from.id)} → ${who(d, to.id)}.`)
    }
    case 'loop': {
      const n = nodeNamed(d, a.agent)
      if (!n || isHub(n)) return fail(`No agent called ${String(a.agent ?? '')} on the canvas.`)
      const peer = a.with === undefined || a.with === '' ? undefined : nodeNamed(d, a.with)
      if (a.with !== undefined && a.with !== '' && (!peer || isHub(peer))) return fail(`No agent called ${String(a.with)} on the canvas to judge the work.`)
      if (peer?.id === n.id) return fail('with is another agent; leave it out for a work loop on one agent.')
      const goal = argStr(a, 'goal', GOAL_CHARS + 1)
      if (goal.length > GOAL_CHARS) return fail(`The goal is at most ${thousands(GOAL_CHARS)} characters.`)
      const check = argStr(a, 'check', 501)
      if (check.length > 500) return fail('The check is a command of at most 500 characters.')
      const attempts = a.attempts
      if (attempts !== undefined && (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 1 || attempts > 50)) return fail('attempts is a whole number from 1 to 50.')
      await makeLoop($, n.id, peer?.id)
      const now = await current($)
      const ids = new Set(peer ? [n.id, peer.id] : [n.id])
      const c = cycles(now.graph).find(x => x.nodes.length === ids.size && x.nodes.every(id => ids.has(id)))
      if (!c) return fail('Could not draw that loop.')
      if (goal || check || attempts !== undefined || !now.graph.loops[c.key]) {
        const cfg: LoopCfg = { ...loopOf(now, c.key), worker: n.id, ...(goal ? { goal } : {}), ...(check ? { check } : {}), ...(typeof attempts === 'number' ? { attempts } : {}) }
        fields.delete(`loop:${c.key}`)
        await edit($, { t: 'loop', key: c.key, cfg }, { sel: { kind: 'loop', ids: [c.key] }, sheet: 'details' })
      }
      return done(peer ? `Review loop ${c.n}: ${n.agent} works, ${peer.agent} judges.` : `Work loop ${c.n} on ${n.agent}.`)
    }
    case 'path': {
      const raw = Array.isArray(a.agents) ? a.agents : []
      if (raw.length < 2 || raw.length > 50) return fail('agents lists 2 to 50 agents in order.')
      const nodes: GNode[] = []
      for (const x of raw) {
        const n = nodeNamed(d, x)
        if (!n) return fail(`No agent called ${String(x)} on the canvas: add it first.`)
        nodes.push(n)
      }
      if (nodes.slice(0, -1).some(isHub)) return fail(`${HUB_NAME} may only end a path.`)
      const command = argStr(a, 'command', 41).replace(/^\//, '')
      if (command && !/^[a-z][a-z0-9-]{0,39}$/.test(command)) return fail('command is lowercase letters, digits and -, starting with a letter, up to 40.')
      const ops: Op[] = []
      let g = d.graph
      for (let i = 0; i + 1 < nodes.length; i++) {
        const [from, to] = [nodes[i]!.id, nodes[i + 1]!.id]
        if (g.edges.some(e => e.from === from && e.to === to)) continue
        const op: Op = { t: 'connect', edge: { id: newEdgeId(g), from, to, text: '' } }
        ops.push(op)
        g = applyOp(g, op)
      }
      const path: Path = { id: newPathId(g), name: argStr(a, 'name', 60), text: argStr(a, 'text', 2000), nodes: nodes.map(n => n.id), command }
      await edit($, { t: 'batch', ops: [...ops, { t: 'path', path }] }, { sel: { kind: 'path', ids: [path.id] }, sheet: 'details' })
      if (!(await current($)).graph.paths.some(p => p.id === path.id)) return fail('Could not draw that path.')
      return done(`Drew the path ${pathLabel((await current($)).graph, path)}${ops.length ? `, with ${plural(ops.length, 'new line')}` : ''}.`)
    }
    case 'team': {
      const raw = Array.isArray(a.agents) ? a.agents : []
      if (raw.length < 1 || raw.length > 50) return fail('agents lists the members of the team: 1 to 50 agents on the canvas.')
      const picked: string[] = []
      for (const x of raw) {
        const n = nodeNamed(d, x)
        if (!n || isHub(n)) return fail(`No agent called ${String(x)} on the canvas: add it first.`)
        if (!picked.includes(n.id)) picked.push(n.id)
      }
      if (a.kind !== undefined && a.kind !== 'council' && a.kind !== 'workforce') return fail('kind is council or workforce.')
      const kind: TeamKind = a.kind === 'council' ? 'council' : 'workforce'
      const boss = typeof a.manager === 'string' && a.manager.trim() !== '' ? nodeNamed(d, a.manager) : d.graph.nodes.find(isHub)
      if (!boss) return fail(`No agent called ${String(a.manager)} on the canvas to manage the team.`)
      const lead = isHub(boss) ? HUB : boss.id
      const members = picked.filter(id => id !== lead)
      if (members.length === 0) return fail('A team needs at least one member besides its manager.')
      const named = argStr(a, 'name', 60)
      const old = named ? d.graph.teams.find(t => t.name === named) : undefined
      let i = d.graph.teams.length + 1
      while (d.graph.teams.some(t => t.id === `t-${i}`)) i++
      const team: Team = { id: old?.id ?? `t-${i}`, name: named || `${kind === 'council' ? 'council' : 'team'}-${i}`, lead, members, text: argStr(a, 'text', 4000) || old?.text || '', kind }
      if (teamLoops(d.graph.teams, team)) return fail(`${who(d, lead)} already reports, directly or through other teams, to a member of this team: a circle of managers is not allowed.`)
      await edit($, teamOp(d.graph, team), { sel: { kind: 'team', ids: [team.id] }, note: `Claude ${old ? 'changed' : 'made'} the ${kind} ${team.name}.` })
      const now = await current($)
      if (!now.graph.teams.some(t => t.id === team.id)) return fail('Could not make that team.')
      // A manager starts its members with the Agent tool: say so when its file denies it, as the team's sheet does.
      const blocked = await blockedLead($, now, team.id).catch(() => undefined)
      const warn = blocked ? ` ${blocked.name}'s file denies the Agent tool, so it cannot start its members yet: ${blocked.kind === 'mine' ? 'the person saves it again from its card in the panel, which lifts the denial' : 'take Agent out of its disallowedTools, or pick another manager'}.` : ''
      return done(`${kind === 'council' ? 'Council' : 'Workforce'} ${team.name}: ${lead === HUB ? 'the main chat manages' : `${who(d, lead)} manages`} ${members.map(id => who(d, id)).join(', ')}.${warn}`)
    }
    case 'set': {
      const n = nodeNamed(d, a.agent ?? a.name)
      if (!n || isHub(n)) return fail(`No agent called ${String(a.agent ?? a.name ?? '')} on the canvas.`)
      const op: Op = { t: 'node', id: n.id }
      if (typeof a.group === 'string') {
        const group = a.group.trim().toLowerCase()
        if (group !== '' && !GROUP.test(group)) return fail('group is one lowercase word (letters, digits and -), or empty for none.')
        op.group = group
      }
      if (typeof a.pool === 'number') {
        if (!Number.isInteger(a.pool) || a.pool < 1 || a.pool > POOL_MAX) return fail(`pool is a whole number from 1 to ${POOL_MAX}.`)
        op.pool = a.pool > 1 ? a.pool : 0
      }
      if (typeof a.up === 'string') {
        const up = a.up.trim()
        const to = up === '' ? undefined : nodeNamed(d, up)
        if (up !== '' && (!to || isHub(to) || to.id === n.id)) return fail(`up names another agent on the canvas; ${up} is not one.`)
        op.up = to?.agent ?? ''
      }
      if (typeof a.when === 'string') op.when = a.when.trim().slice(0, WHEN_MAX)
      if (op.group === undefined && op.pool === undefined && op.up === undefined && op.when === undefined) return fail('set needs at least one of group, pool, up, when.')
      await edit($, op, { note: `Claude changed ${n.agent}'s place in the team.` })
      return done(`Set ${n.agent}'s place in the team.`)
    }
    case 'remove': {
      const n = nodeNamed(d, a.agent ?? a.name)
      if (!n) return fail(`No agent called ${String(a.agent ?? a.name ?? '')} on the canvas.`)
      if (isHub(n)) return fail(`${HUB_NAME} stays: it is the session itself.`)
      await edit($, { t: 'del', nodes: [n.id], edges: [] }, { sel: NO_SEL, sheet: 'none', note: `Claude took ${n.agent} off the canvas. Undo brings it back.` })
      return done(`Took ${n.agent} and its lines off the canvas${n.kind === 'mine' ? '; its file stays' : ''}.`)
    }
  }
}

/**
 * Opens the pane. In the desktop app its body is painted the canvas's ground, so the pane is one colour edge to edge and
 * none of the app's own grey shows round the canvas or under the cards; the terminal keeps its own look.
 */
const open = async ($: Api, focus: boolean) => {
  const surfaces: readonly string[] = await $.session.surfaces().catch(() => [])
  const inApp = surfaces.includes('desktop')
  return $.ui.open({ id: PANE, title: TITLE, columns: PANE_COLUMNS, ...(inApp ? { backgroundColor: GROUND } : {}), ...(focus ? { focus: true as const } : {}) })
}

// ---------------------------------------------------------------- the default implementer and its verifier loop

const PLUGIN_NAME = 'agentgraph-panel'
/** What a plain Agent call (general-purpose) is started as. */
const IMPL_DEFAULT = `${PLUGIN_NAME}:${IMPLEMENTER}`
const IMPL_TYPES = new Set([IMPL_DEFAULT])
const VERIFIER_TYPE = `${PLUGIN_NAME}:verifier`
const ROUNDS_DEFAULT = 3
const ROUNDS_MAX = 10
/** How long the loop waits for one agent's answer before it gives up on it. */
const WAIT_MS = 30 * 60_000
/**
 * How long one call of the wait tool holds. A hook's own time is bounded to 10 s, and awaiting a promise or a timer counts as
 * its own time, so the tool holds well under that and the loop calls it again, slice after slice, until the agent answers.
 */
const WAIT_SLICE_MS = 7000
const TASK_CHARS = 8000
const REPORT_CHARS = 6000
const FINDINGS_CHARS = 4000
const FOOTER_CHARS = 1500
const LOOP_KEPT = 100

type Mode = { defaultImplementer: boolean; verifierRounds: number }
type Opts = Readonly<Record<string, unknown>> | undefined
type SpawnIn = Parameters<Hook<'agent.spawn'>>[1]
type ReportIn = Parameters<Hook<'agent.report'>>[1]
type Answered = { ok: true; answer: string } | { ok: false; why: string }

/** The plugin's `userConfig` as `register(on, options)` read it: a missing or odd value is its default. */
function modeOf(options: Opts): Mode {
  const on = options?.defaultImplementer
  const n = Number(options?.verifierRounds)
  return {
    defaultImplementer: on !== false && on !== 'false',
    verifierRounds: options?.verifierRounds === undefined || !Number.isFinite(n) || n < 0 ? ROUNDS_DEFAULT : Math.min(ROUNDS_MAX, Math.floor(n)),
  }
}

let mode: Mode = modeOf(undefined)

/** A subagent's check loop as the person sets it on its card: whether its work is checked, up to how many rounds, and which agent checks it. */
type LoopSet = { on: boolean; rounds: number; checker: string }
/** The loops the person changed, each for one subagent alone, by the agent id of its first pass. In memory only, for this session. */
const loopSets = new Map<string, LoopSet>()
/** The loop this session's new coding subagents start with, set from a card ("Use for new subagents"): it overrides userConfig's verifierRounds. In memory only. */
let loopDefault: LoopSet | undefined

/** What a checker is called in a line: the panel's verifier is "a verifier", any other agent its own name. */
const checkerWord = (type: string) => (type === VERIFIER_TYPE ? 'a verifier' : shortType(type))

/** The line under the toolbar while nothing else is said: how this panel changes the subagents Claude starts, in plain words. */
const modeLine = (m: Mode, s: LoopSet | undefined = loopDefault) =>
  [
    m.defaultImplementer ? 'Coding subagents work as the implementer' : 'New subagents run as Claude starts them',
    s
      ? s.on
        ? `${checkerWord(s.checker)} checks their work, up to ${plural(s.rounds, 'time')}, for this session`
        : 'no verifier check, for this session'
      : m.verifierRounds > 0
        ? `a verifier checks their work, up to ${plural(m.verifierRounds, 'time')}`
        : 'no verifier check',
  ].join(' · ')

/** A count of tokens, short: 950, 12.4k, 1.2M. */
const tokens = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1000 ? `${(v / 1000).toFixed(v >= 1e5 ? 0 : 1)}k` : String(Math.round(v)))

/** The sentence Claude is told, in the graph tool's description and its show text; '' with both off. */
function modeSentence(m: Mode): string {
  const parts = [
    ...(m.defaultImplementer ? ['a plain Agent call (general-purpose) that asks for a change to code or files runs as agentgraph-panel:implementer, which has no web tools; one for research or a question stays as it is'] : []),
    ...(m.verifierRounds > 0 ? [`the report of implementer is held while the panel's verifier loop checks it on its own, up to ${m.verifierRounds} round${m.verifierRounds === 1 ? '' : 's'}, a FAIL going back to a new pass of the same implementer, and it reaches you with the verdict under it`] : []),
  ]
  if (parts.length === 0) return ''
  const send = `send coding work ${m.defaultImplementer ? 'as a plain Agent call or ' : ''}to implementer (pass model "opus" for big, cross-module or subtle work) and brief it with the check it must run${m.verifierRounds > 0 ? ', do not start a verifier for it yourself, and read the verdict under its report before you accept it' : ''}`
  return `In this panel ${parts.join('; ')}; ${send}.`
}

/** A brief that says the whole task changes nothing: read-only, no code, no edits. A denial of one verb (`do not edit the tests`, `fix nothing`) is read in its own clause instead. */
const READ_ONLY =
  /\b(?:read[- ]only|research only|investigate only|(?:plan|draft|doc|docs|design|analysis|options|summary|report|list) only|no code\b|no (?:code )?(?:changes|edits)|(?:just|only) (?:find|search|look|read|explain|report|answer|summari[sz]e|review|list|tell))\b/
/** Verbs that ask for a change on their own; ANY ask for one with any object after them in the clause; the rest only with a file or a part of a program. */
const ALWAYS = /^(?:implement|refactor|migrate|rewrite|fix|patch|optimi[sz]e|speed up|tune|bump|wire up|hook up|turn (?:on|off)|enable|disable)$/
const ANY = /^(?:add|rename|update|edit|change|modify|remove|delete|improve)$/
const VERBS = new RegExp(
  `\\b(${ALWAYS.source.slice(4, -2)}|${ANY.source.slice(4, -2)}|insert|append|write|create|build|generate|drop|move|replace|adjust|tweak|set|configure|convert|extract|port|upgrade|downgrade|comment out|clean up|simplify|reformat|document|stop|hook|make)\\b`,
  'g',
)
/** Something that is code or a file: a file name or path, or a word for a part of a program. */
const THING =
  /(?:^|[\s`'"(])[\w@./-]*\.(?:py|tsx?|jsx?|mjs|cjs|json|ya?ml|toml|md|rs|go|java|kt|swift|cc?|cpp|hpp?|rb|php|sh|css|scss|html|sql|txt|cfg|ini|lock|xml)\b|[\w.-]+\/[\w./-]*|\b(?:code|tests?|functions?|class(?:es)?|modules?|scripts?|components?|endpoints?|handlers?|methods?|features?|migrations?|configs?|hooks?|commands?|flags?|options?|fields?|columns?|tables?|apis?|comments?|docstrings?|imports?|dependenc(?:y|ies)|versions?|timeouts?|caches?|loggers?|quer(?:y|ies)|loops?|parsers?|routers?|variables?|constants?|settings?|defaults?|schemas?|routes?|readme|files?|folders?|director(?:y|ies)|packages?|lint|types?|interfaces?|dockerfile|makefile|pipeline|workflow|spec|snapshots?|call sites?)\b/
/** What `make` asks for: a result in the code (`make the tests pass`, `make it faster`). */
const MAKE_RESULT = /\b(?:pass(?:es)?|green|compil(?:e|es)|faster|quicker|slower|smaller|bigger|cleaner|shorter|simpler|safer|stricter|readable|robust|idempotent|async|deterministic|blue|red|green|black|white|gr[ae]y|yellow|orange|purple|pink|bold|larger|wider|taller|visible|hidden|disabled|optional|required|configurable)\b/
/** Before a verb: it is a noun, a participle or a question about it (`the fix`, `is set`, `how to fix`), not an ask. */
const NOT_AN_ASK = /(?:\b(?:is|are|was|were|be|been|being|has|have|had|the|a|an|this|that|these|those|my|your|our|its|their|any|one|quick|small|minimal|simple|proposed|possible|bug|hot|same|if|did|does|which|who)|\b(?:how|what|where|when|why|whether)(?:\s+to)?)\s+$/
/** Before a verb, within a few words: the verb is denied (`do not fix`, `without touching`, `you may not write`). */
const DENIED_BEFORE = /\b(?:do not|don'?t|dont|never|no|not|without|nothing|may not|must not|cannot|can'?t|won'?t|shouldn'?t|should not)\b(?:\s+[\w'-]+){0,3}\s*$/
/** After a verb: it has nothing to act on (`fix nothing`, `implement none`). */
const NOTHING_AFTER = /^\s*(?:nothing|none|no\b)/

/** A sentence that is only a denial over all files or code (`do not change any files.`): the whole task is read-only, like READ_ONLY. One that names a part (`edit nothing in src`) is not. */
const WHOLE_DENIAL = /^\s*(?:you\s+)?(?:do not|don'?t|dont|never|may not|must not|cannot|can'?t|should not|shouldn'?t|will not|won'?t) (?:change|edit|modify|touch|write|alter|create|update) any (?:files?|code)\s*[.!]?\s*$/
/** After a verb: a person is the whole object (`update me`, `update the team on it`), so nothing is changed; `update the user's avatar` is not. */
const PERSON = /^\s*(?:me|us|you|them|him|her|everyone|the (?:user|team))(?=\s*(?:$|[.,;:!)]|(?:and|to|on|about|if|when|so|that|with|for|in)\b))/

/** The start of a question that is a polite ask (`can you fix it?`), not a question about the code. */
const POLITE = /^\s*(?:please\b|(?:can|could|would|will) you\b)/

/**
 * Whether a plain Agent call's brief is coding work: it asks for a change to code or files. When unclear it is not: a
 * wrongly plain call only loses a verifier run, a wrongly coded one starts a verifier on research.
 * 1. A brief that says the whole task is read-only (`read-only`, `no code`, `no edits`, or a sentence that only says `do not
 *    change any files`) is not coding, whatever else it says.
 * 2. Otherwise the brief is cut into sentences (at `.`, `!`, `?`, `;` and new lines) and clauses (at `,`). A sentence that
 *    ends in `?` is a question and asks for nothing (unless it opens with `can you`, `please`...). A brief is coding when
 *    one clause has a change-asking verb that is no noun or participle (`the fix`, `is set`, `how to fix`), is not denied (`do not fix`,
 *    `fix nothing`) and asks for something: a verb like fix, implement, refactor, optimize or bump needs no more; add,
 *    rename, update, edit, change, remove, delete and improve need an object after them in the clause (a person, `update me`, is none); stop needs
 *    `from <verb>ing`; one like set, convert, write, document or make needs a file or a part of a program in its clause
 *    (or a result for make). A denial (`do not edit the tests`, `edit nothing in src`) only cancels its own verb, so
 *    another clause (`but add a test file`) still makes the brief coding. `don't hesitate to` is no denial.
 * Research, a question or a search has no such clause, so it stays a plain helper with no verifier.
 */
export function isCodingBrief(description: string | undefined, prompt: string | undefined): boolean {
  const text = `${description ?? ''}\n${prompt ?? ''}`.toLowerCase().replace(/\b(?:do not|don'?t|dont) (?:hesitate|forget) to\b/g, 'please')
  if (READ_ONLY.test(text)) return false
  const sentences = text.split(/[;\n]+|(?<=[.!?])\s+/)
  if (sentences.some(x => WHOLE_DENIAL.test(x))) return false
  for (const sentence of sentences) {
    if (/\?\s*$/.test(sentence) && !POLITE.test(sentence)) continue
    for (const clause of sentence.split(/,\s+/)) for (const m of clause.matchAll(VERBS)) {
      const before = clause.slice(0, m.index)
      const after = clause.slice(m.index + m[0].length)
      if (NOT_AN_ASK.test(before) || DENIED_BEFORE.test(before) || NOTHING_AFTER.test(after)) continue
      const verb = m[1]!
      if (ALWAYS.test(verb) || (ANY.test(verb) && /\w/.test(after) && !PERSON.test(after)) || (verb === 'stop' ? /\bfrom \w+ing\b/.test(after) : verb === 'make' ? MAKE_RESULT.test(after) || (/\bwork(?:s)?\b/.test(after) && THING.test(after)) : verb === 'hook' ? /\b(?:into|onto)\b/.test(after) : THING.test(after))) return true
    }
  }
  return false
}

/** Whether the model's own Agent tool started a plain general-purpose agent: not a fork, a workflow's, a resume, a teammate, or another plugin's spawn. */
const isPlainAgentCall = (e: SpawnIn, origin: string | undefined) =>
  e.subagentType === 'general-purpose' && !e.fork && !e.workflow && !e.resume && !e.isTeammate && typeof e.tool_use_id === 'string' && e.tool_use_id !== '' && origin === 'engine'

/** The heading a team manager's own view starts with: a brief that has it carries the team already. */
const LEAD_HEAD = '# Agent graph: your team'

/**
 * What the manager of a team is told when it starts: its own team as `graph show` answers it, so whatever agent leads a
 * team (council or any other) knows from its first turn that it is the orchestrator of its own chat and runs that team.
 * '' for a spawn of any other agent, a fork, a resume, a teammate or a workflow's agent.
 */
async function leadBrief($: Api, e: SpawnIn): Promise<string> {
  if (e.fork || e.resume || e.isTeammate || e.workflow || typeof e.subagentType !== 'string' || e.subagentType === '' || typeof e.prompt !== 'string' || e.prompt.includes(LEAD_HEAD)) return ''
  const d = await current($)
  const name = shortType(e.subagentType)
  const n = d.graph.nodes.find(x => !isHub(x) && x.kind !== 'draft' && x.agent === name && teamLedBy(d.graph, x.id))
  return n ? routingText($, d, 'tool', n.id) : ''
}

/** A map that holds at most `max` entries: the oldest go first. */
function keep<K, V>(m: Map<K, V>, k: K, v: V, max: number) {
  m.delete(k)
  m.set(k, v)
  while (m.size > max) m.delete(m.keys().next().value as K)
}

/** What each subagent was asked, by agent id: the verifier of a check is shown it. */
const tasks = new Map<string, { prompt: string; call: string; model?: string }>()
/** The type each subagent started as, by agent id: a VP that asks the graph tool for show is given its own team. */
const types = new Map<string, string>()

/**
 * The loop a subagent runs in: the one the person set for it; else, for an implementer, the one userConfig sets (on with
 * verifierRounds, off at 0); else none, with the rounds and checker turning it on would give (this session's default, or
 * userConfig's). An implementer started after "Use for new subagents" has that default as its own.
 */
function loopFor(id: string, type: string): LoopSet {
  const own = loopSets.get(id)
  if (own) return own
  if (IMPL_TYPES.has(type)) return { on: mode.verifierRounds > 0, rounds: mode.verifierRounds > 0 ? mode.verifierRounds : ROUNDS_DEFAULT, checker: VERIFIER_TYPE }
  return { on: false, rounds: loopDefault?.rounds ?? (mode.verifierRounds > 0 ? mode.verifierRounds : ROUNDS_DEFAULT), checker: loopDefault?.checker ?? VERIFIER_TYPE }
}

/**
 * Changes one subagent's loop, from its card, for it alone. A loop at work reads it each round, so a new limit and checker
 * apply from its next round and "off" stops it after the current one; the ring shows a new limit on its next draw.
 */
function setLoop($: Api, key: string, type: string, change: Partial<LoopSet>) {
  const next: LoopSet = { ...loopFor(key, type), ...change }
  next.rounds = Math.max(1, Math.min(ROUNDS_MAX, Math.floor(Number(next.rounds)) || ROUNDS_DEFAULT))
  keep(loopSets, key, next, LOOP_KEPT)
  const c = checks.get(key)
  if (c && (c.phase === 'verify' || c.phase === 'fix') && c.max !== next.rounds) void markCheck($, key, { max: next.rounds })
  void bump($)
}
/** Agents this plugin started for a loop (a verifier, a new pass): their reports are not looped on again. */
const mine = new Set<string>()
/** What a loop waits on, by agent id: the `turn.complete` hook resolves it. */
const waiters = new Map<string, (r: Answered) => void>()
/** An answer that came before anything waited for it. */
const answers = new Map<string, Answered>()

/** What a check is at, as the canvas draws it: the loop between an implementer and its verifier. */
export type CheckPhase = 'verify' | 'fix' | 'pass' | 'fail'
/**
 * A live record per running check, by the first implementer's agent id: who is the implementer now (a new pass is a new
 * agent) and who is the verifier, which round of how many, what it is at, and when that last changed.
 */
export type Check = { n: number; implId: string; implType: string; verifierId?: string; round: number; max: number; phase: CheckPhase; at: number }
/** A finished check stays drawn this long, then drops. */
const CHECK_KEEP_MS = 20_000
const CHECK_MAX = 12
const checks = new Map<string, Check>()
let checkSeq = 0
/** A check's ring planet (`pair-…`) while the check is drawn: picked like a subagent, before its verifier has an agent id too, its card shows and edits the loop. */
function isRingOfCheck(id: string): boolean {
  return isPair({ id }) && [...checks.values()].some(c => `${PAIR_ID}${c.n}` === id)
}
/**
 * A running check as drawn: its verifier's own planet (`node`) on a ring with the implementer's (`impl`), the two opposite
 * each other, the check going one way round it and the fix the other. `was` is the node the verifier would have been drawn
 * as without the ring (a helper's planet, or the team's own), which the ring takes the place of when it is a helper's.
 */
export type CheckPair = { n: number; node: string; impl: string; verifierId?: string; was?: string }
/**
 * The lines of each check on the graph the canvas is handed: the pair between the implementer's planet and its verifier's,
 * the existing lines where the graph has them and a line of its own (`chk-…`) where it does not, with each loop's word and
 * the line lit. `nodeOf` says which node an agent is drawn as; a check with a node missing is not drawn, nor a second one
 * between the same two planets.
 *
 * With `rings`, the verifier of a check is drawn on a ring with its implementer instead (a planet `pair-…` of its own, in
 * the model `rings.model`), set down where the ring has room by `pairSpot`: the check and the fix are then the ring's two
 * halves. Where there is no room the two are joined by straight lines as before. Each check has its own ring and planet.
 */
export function checkLines(
  list: Check[],
  graph: Graph,
  nodeOf: (id: string | undefined, type: string) => string | undefined,
  rings?: { model: string },
): { edges: GEdge[]; states: Record<string, string>; active: string[]; nodes?: GNode[]; pairs?: CheckPair[] } {
  const out = { edges: [] as GEdge[], states: {} as Record<string, string>, active: [] as string[] }
  const drew = { nodes: [] as GNode[], pairs: [] as CheckPair[] }
  const drawn = new Set<string>()
  const boxes: Area[] = []
  for (const c of [...list].reverse()) {
    const a = nodeOf(c.implId, c.implType)
    const was = nodeOf(c.verifierId, VERIFIER_TYPE)
    const now: Graph = { ...graph, nodes: [...graph.nodes, ...drew.nodes] }
    const impl = a ? graph.nodes.find(n => n.id === a) : undefined
    if (!impl || drawn.has(`${a}>${was ?? VERIFIER_TYPE}`)) continue
    let b = was
    if (rings) {
      let k = 1
      while (now.nodes.some(n => n.agent === (k === 1 ? 'verifier' : `verifier-${k}`))) k++
      const agent = k === 1 ? 'verifier' : `verifier-${k}`
      const at = pairSpot(now, impl, agent, boxes)
      if (at) {
        const node: GNode = { id: `${PAIR_ID}${c.n}`, agent, x: at.x, y: at.y, model: rings.model, kind: 'preset' }
        drew.nodes.push(node)
        boxes.push(pairBox(impl, node))
        drew.pairs.push({ n: c.n, node: node.id, impl: impl.id, ...(c.verifierId ? { verifierId: c.verifierId } : {}), ...(was ? { was } : {}) })
        b = node.id
      }
    }
    if (!b || impl.id === b || (b === was && !graph.nodes.some(n => n.id === b))) continue
    drawn.add(`${a}>${was ?? VERIFIER_TYPE}`)
    const lines = [...graph.edges, ...out.edges]
    const go = lines.find(e => e.from === impl.id && e.to === b) ?? { id: `${CHECK_ID}${c.n}-c`, from: impl.id, to: b, text: 'check' }
    const back = lines.find(e => e.from === b && e.to === impl.id) ?? { id: `${CHECK_ID}${c.n}-f`, from: b, to: impl.id, text: 'fix' }
    for (const e of [go, back]) if (!lines.includes(e)) out.edges.push(e)
    out.states[cycleKey([go.id, back.id])] = c.phase === 'pass' ? 'passed' : c.phase === 'fail' ? 'failed' : `${c.phase} ${c.round}/${c.max}`
    if (c.phase === 'verify') out.active.push(go.id)
    if (c.phase === 'fix') out.active.push(back.id)
  }
  // Only a drawing with rings has planets of its own to add.
  return rings ? { ...out, ...drew } : out
}

/** A finished check that has been drawn for its time goes. */
function pruneChecks(nowMs: number) {
  for (const [k, c] of [...checks]) if ((c.phase === 'pass' || c.phase === 'fail') && nowMs - c.at > CHECK_KEEP_MS) checks.delete(k)
}
/** The records are written one after the other, in the order they were asked for. */
let checkQueue: Promise<void> = Promise.resolve()

/** Writes (or makes) the record of a check, and has the pane drawn again; a finished one is drawn again once it has to go. */
function markCheck($: Api, key: string, p: Partial<Omit<Check, 'n' | 'at'>>): Promise<void> {
  checkQueue = checkQueue
    .then(async () => {
      const at = Number(await $.clock.now().catch(() => 0)) || 0
      const was = checks.get(key)
      const next: Check = { implId: '', implType: '', round: 1, max: 1, phase: 'verify', ...was, ...p, n: was?.n ?? ++checkSeq, at }
      // A new round has a new verifier, not yet started.
      if (p.phase === 'verify' && p.verifierId === undefined) delete next.verifierId
      keep(checks, key, next, CHECK_MAX)
      $.ui.invalidate('ui.render')
      if (next.phase === 'pass' || next.phase === 'fail') $.clock.after(CHECK_KEEP_MS + 500, () => $.ui.invalidate('ui.render'))
    })
    .catch(() => undefined)
  return checkQueue
}

function dropLoops(why: string) {
  for (const w of [...waiters.values()]) w({ ok: false, why })
  waiters.clear()
  answers.clear()
  tasks.clear()
  mine.clear()
  checks.clear()
  // The loops set on cards, and this session's default, are the session's alone.
  loopSets.clear()
  loopDefault = undefined
}

/** An agent's turn ended: whoever waits for it hears it, or it is kept a short while for one that asks late. */
export function heardTurn(id: string, e: { answer: string; reason: string; isAborted: boolean }) {
  const r: Answered = e.reason === 'answer' && !e.isAborted ? { ok: true, answer: e.answer } : { ok: false, why: `its turn ended with ${e.reason}` }
  const w = waiters.get(id)
  if (w) w(r)
  else keep(answers, id, r, LOOP_KEPT)
}

/** What a slice of the wait answers when the agent has not: the loop calls the tool again. */
type Pending = { ok: false; pending: true }
const PENDING: Pending = { ok: false, pending: true }

/** The answer of the agent `id`, or `onTimeout()` at `ms`: it waits no longer than `ms` (a hook's own time is bounded, so `ms` is a slice). */
function hear<T>($: Api, id: string, ms: number, onTimeout: () => T): Promise<Answered | T> {
  const early = answers.get(id)
  if (early) {
    answers.delete(id)
    return Promise.resolve(early)
  }
  return new Promise<Answered | T>(resolve => {
    let timer: { cancel: () => void } | undefined
    // A waiter that ends with no answer leaves no entry: a later answer is kept in `answers` for the next slice.
    const done = (r: Answered | T) => {
      if (waiters.get(id) === done) waiters.delete(id)
      resolve(r)
      try {
        timer?.cancel()
      } catch {
        // The wait is answered already; a timer that will not cancel changes nothing.
      }
    }
    waiters.set(id, done as (r: Answered) => void)
    try {
      timer = $.clock.after(ms, () => done(onTimeout()))
    } catch (err) {
      done({ ok: false, why: `no timer to wait with: ${err instanceof Error ? err.message : String(err)}` })
    }
  })
}

/** One slice of a wait: the answer, or `PENDING` after `ms` (a slice, well under a hook's own 10 s) with no waiter left behind. */
export function waitSlice($: Api, id: string, ms: number = WAIT_SLICE_MS): Promise<Answered | Pending> {
  return hear($, id, Math.min(ms, WAIT_SLICE_MS), () => PENDING)
}

const WAIT_TOOL = 'verifier_wait'
const WAIT_TOOL_FULL = 'mcp__agentgraph-panel__verifier_wait'
const WAIT_TOOL_MATCH = /^mcp__agentgraph-panel__verifier_wait$/
const WAIT_TOOL_DESCRIPTION = 'Internal to the agentgraph-panel verifier loop: holds a few seconds for a subagent that loop started to answer, and says if it has not yet. It takes no part in your work; do not call it.'
const WAIT_TOOL_SCHEMA = { type: 'object', properties: { agent_id: { type: 'string' }, timeout_ms: { type: 'integer' } }, required: ['agent_id'] }

/**
 * The answer of an agent the loop started, in slices. A hook's own time is bounded (10 s) and awaiting a promise or a timer
 * in it counts, so the wait is the body of this plugin's own tool, which holds one slice (`WAIT_SLICE_MS`) and answers
 * `pending` if the agent has not; this calls it again and again with `$.tool.call`, a `$` call in flight costing the calling
 * hook nothing, until the agent answers, the tool fails or is refused, or `ms` have passed. There is no fallback wait in the
 * hook: it is bound by the same 10 s, so a refused tool is a failure with its reason.
 */
export async function waitHeld($: Api, id: string, ms: number, slice: number = WAIT_SLICE_MS): Promise<Answered> {
  const clock = async () => {
    try {
      const n = Number(await $.clock.now())
      return Number.isFinite(n) ? n : undefined
    } catch {
      return undefined
    }
  }
  const start = await clock()
  for (let n = 1; ; n++) {
    let got: { deny?: string; result?: unknown }
    try {
      got = (await $.tool.call({ tool: WAIT_TOOL_FULL, agent_id: id, timeout_ms: slice } as never)) as { deny?: string; result?: unknown }
    } catch (err) {
      return { ok: false, why: `the wait tool failed: ${err instanceof Error ? err.message : String(err)}` }
    }
    if (got.deny !== undefined) return { ok: false, why: `the wait tool was refused: ${got.deny}` }
    let r: (Partial<Answered> & { pending?: boolean }) | undefined
    try {
      r = typeof got.result === 'string' ? (JSON.parse(got.result) as typeof r) : undefined
    } catch {
      r = undefined
    }
    if (r?.ok === true && typeof r.answer === 'string') return { ok: true, answer: r.answer }
    if (r?.ok === false && typeof r.why === 'string') return { ok: false, why: r.why }
    if (!(r?.ok === false && r.pending === true)) return { ok: false, why: 'the wait tool gave no usable answer' }
    // A slice that ended with no answer: the clock, or at least the slices waited so far, says whether the time is up.
    const now = await clock()
    const waited = Math.max(start !== undefined && now !== undefined ? now - start : 0, n * slice)
    if (waited >= ms) return { ok: false, why: `no answer within ${Math.max(1, Math.round(ms / 60_000))} minutes` }
  }
}

/**
 * An agent started by the main chat or by this plugin's loop that is not on the canvas joins it; one that has no planet is
 * a helper by the sun while it works. The other chats' panels hear who is working.
 */
function drawAgent($: Api, type: string, id: string | undefined, label: string, brief: string, at: number): Promise<void> {
  if (id && brief) {
    briefs.set(id, brief)
    if (briefs.size > 40) briefs.delete(briefs.keys().next().value!)
  }
  return join($, type)
    .then(async () => {
      if (id && !planetOfType((await current($)).graph)(type)) helpers.set(id, { id, label: label || shortType(type), type, at, busy: true, doneAt: 0, brief })
    })
    .then(() => tellChats($, c => c))
    .then(() => $.ui.invalidate('ui.render'))
    .catch(() => undefined)
}

/** Starts an agent for the loop and waits for its answer. */
async function spawnAndWait($: Api, input: { subagentType: string; description: string; prompt: string; model?: string }, onId?: (id: string) => void): Promise<Answered> {
  try {
    const got = await $.agent.spawn(input)
    if (got.deny !== undefined) return { ok: false, why: `${shortType(input.subagentType)} was refused: ${got.deny}` }
    if (!got.agentId) return { ok: false, why: `${shortType(input.subagentType)} started with no agent id to wait on` }
    mine.add(got.agentId)
    if (mine.size > LOOP_KEPT) mine.delete(mine.values().next().value as string)
    // The agent is a planet (or a twin, or a helper) of its own, whether or not the spawn hook heard this start.
    const at = Number(await $.clock.now().catch(() => 0)) || 0
    void drawAgent($, input.subagentType, got.agentId, oneLine(input.description, 40), oneLine(input.prompt, 600), at)
    try {
      onId?.(got.agentId)
    } catch {
      // A drawing only.
    }
    const r = await waitHeld($, got.agentId, WAIT_MS)
    return r.ok && r.answer.trim() === '' ? { ok: false, why: `${shortType(input.subagentType)} gave no answer` } : r
  } catch (err) {
    return { ok: false, why: `${shortType(input.subagentType)} failed to start: ${err instanceof Error ? err.message : String(err)}` }
  }
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)} [cut]` : text)

/** A verdict word joined straight to another by `|`, `/`, a comma or `or`: a list of choices, as in a copied template. */
const CHOICES = /\b(?:PASS|FAIL|UNVERIFIABLE)\b[\s`*_\])]*(?:\|+|\/|,|\bor\b|\(\s*or\b)[\s`*_[(]*(?:or\s+)?\b(?:PASS|FAIL|UNVERIFIABLE)\b/i
/** A verdict word that ends its line on such a separator: a template that goes on in the next line. */
const CHOICES_TRAIL = /\b(?:PASS|FAIL|UNVERIFIABLE)\b[\s`*_\])]*(?:\|+|\/|,|\bor\b)\s*$/i
const isTemplate = (l: string) => CHOICES.test(l) || CHOICES_TRAIL.test(l)

/** A bare verdict word that spoils a PASS: uppercase only, so prose like "the tests fail now and pass later" is no such word. */
const BAD = /\b(?:FAIL|UNVERIFIABLE)\b/
/** An inflected failure word in any case ("3 failed", "fails", "2 failures", "1 failing"). */
const BAD_INFLECTED = /\b(?:failed|fails|failures?|failing)\b/gi
/** What directly before a failure word says there was none: "0 failed", "no tests failed", "zero failures", "nothing failed", "without failing", "never fails". */
const NEGATED = /\b(?:(?:0|no|zero|none|nothing)(?:\s+(?:tests?|checks?|cases?))?|not|never|without)\s+$/i
/** Whether a line has a failure word that is not negated; each word is judged on its own, so "nothing failed but 2 tests failing" is bad. */
const hasBadInflected = (l: string) => [...l.matchAll(BAD_INFLECTED)].some(m => !NEGATED.test(l.slice(0, m.index ?? 0)))
/** FAILED, FAILS, FAILING, FAILURE or FAILURES in capitals, not as a count of none ("0 FAILED", "no FAILURES"): it spoils a PASS even when two verdicts agree. */
const hasCapFailed = (l: string) => [...l.matchAll(/\b(?:FAILED|FAILS|FAILING|FAILURES?)\b/g)].some(m => !NEGATED.test(l.slice(0, m.index ?? 0)))
const VERDICT_LINE = /^[\s>*_`#\-[(]*verdict\b[\s:=*_`-]*(PASS|FAIL|UNVERIFIABLE)(?![\w-])/i

/**
 * The verdict: `PASS`, `FAIL` or `UNVERIFIABLE`.
 * 1. The first non-empty line decides when it starts with one (in bold, after a `Verdict:`-style label or not) and does
 *    not list the verdict words as choices (a copied template). A template first line that starts with FAIL or
 *    UNVERIFIABLE is unclear; one that starts with PASS goes on to 2.
 * 2. Otherwise the first `Verdict:` line that is no template decides, so a `<verdict>` block on its own is read.
 * A FAIL or UNVERIFIABLE stands. A PASS has two ways to stand:
 * - Two verdicts agree: the first non-empty line is PASS (no template) and another line is a `Verdict:` line, no template,
 *   that says PASS. Then lowercase or inflected failure words in prose do not spoil it ("the tests cover failure cases").
 *   A capital FAIL, UNVERIFIABLE, FAILED, FAILS, FAILING, FAILURE or FAILURES anywhere in a line (not "0 FAILED" or "no
 *   FAILURES") still spoils it, as does a line that starts with Fail or Failed, a `Verdict:` line
 *   saying FAIL or UNVERIFIABLE in any case, a line that starts with either word (after the same prefix stripping as the
 *   first line), or a template line that names fail or unverifiable in any case.
 * - One verdict only (the first line alone, or a `Verdict:` line alone): it counts only when no line of the answer says FAIL
 *   or UNVERIFIABLE in uppercase, or failed, fails, failure, failures or failing in any case (but not directly after a
 *   negation or a count of none, as in "0 failed", "no tests failed", "zero failures", "nothing failed", "without failing"
 *   or "never fails"), and no template line names fail or unverifiable in any case.
 * A PASS with a spoiling line is unclear, so the loop stops and the answer is never a PASS. A lowercase bare "fail" is no
 * such word. Anything else is unclear.
 */
export function verdictOf(answer: string): 'PASS' | 'FAIL' | 'UNVERIFIABLE' | undefined {
  return judge(answer).verdict
}

/** The first line of an answer that spoils a PASS, if the answer says PASS but such a line is in it; otherwise undefined (no PASS, or a clean one). */
export function spoiledPass(answer: string): string | undefined {
  return judge(answer).spoiled
}

function judge(answer: string): { verdict: 'PASS' | 'FAIL' | 'UNVERIFIABLE' | undefined; spoiled?: string } {
  const lines = answer.split('\n')
  const first = lines.find(l => l.trim() !== '') ?? ''
  const lead = (l: string) =>
    l
      .replace(/^[\s>*_`#\-[(]+/, '')
      .replace(/^(?:final\s+)?(?:verdict|result|status|outcome)\b[\s:=*_`-]*/i, '')
  const spoiling = () => lines.find(l => (isTemplate(l) ? /fail|unverifiable/i.test(l) : BAD.test(l) || hasBadInflected(l)))
  /**
   * What spoils two agreeing PASS verdicts: a template that names fail or unverifiable, a FAIL or UNVERIFIABLE verdict line, a
   * line that starts with either word, or a capital FAIL, UNVERIFIABLE or FAILED anywhere in a line. Lowercase or inflected
   * failure words in prose do not.
   */
  const spoilingVerdict = () =>
    lines.find(l => {
      if (isTemplate(l)) return /fail|unverifiable/i.test(l)
      const f = VERDICT_LINE.exec(l)
      if (f && f[1]!.toUpperCase() !== 'PASS') return true
      return BAD.test(l) || hasCapFailed(l) || /^(?:FAIL|UNVERIFIABLE|Fail|Failed)(?![\w-])/.test(lead(l))
    })
  /** The first non-empty line is a PASS and another non-template `Verdict:` line says PASS too. */
  const agreed = () => {
    const at = lines.findIndex(l => l.trim() !== '')
    return lines.some((l, i) => i !== at && !isTemplate(l) && VERDICT_LINE.exec(l)?.[1]?.toUpperCase() === 'PASS')
  }
  /** A PASS word was read: it stands when no line spoils it. */
  const passed = (both = false) => {
    const spoiled = both ? spoilingVerdict() : spoiling()
    return spoiled === undefined ? { verdict: 'PASS' as const } : { verdict: undefined, spoiled }
  }
  const line = lead(first)
  const m = /^(PASS|FAIL|UNVERIFIABLE)(?![\w-])/.exec(line)
  if (m) {
    if (!isTemplate(first)) return m[1] === 'PASS' ? passed(agreed()) : { verdict: m[1] as 'FAIL' | 'UNVERIFIABLE' }
    if (m[1] !== 'PASS') return { verdict: undefined }
  }
  for (const l of lines) {
    if (isTemplate(l)) continue
    const f = VERDICT_LINE.exec(l)
    if (!f) continue
    const v = f[1]!.toUpperCase() as 'PASS' | 'FAIL' | 'UNVERIFIABLE'
    return v === 'PASS' ? passed() : { verdict: v }
  }
  return { verdict: undefined }
}

/** A line trimmed to about 120 characters, for a message. */
const brief = (l: string) => {
  const t = l.trim().replace(/\s+/g, ' ')
  return t.length > 120 ? `${t.slice(0, 117)}...` : t
}

/** The implementer's report with why the verifier loop threw: a failed loop is never silent. */
export const loopFailed = (report: string, why: string) => `${report}\n\n---\nagentgraph-panel verifier loop could not run: ${why}.\n`

/** A report whose `Status:` line says BLOCKED, in a bullet or in bold (`- **Status:** BLOCKED`); `Status: PASS | BLOCKED` is no such line. */
const BLOCKED_REPORT = /^[\s>*_-]*status\b[\s:*_]*BLOCKED\b/im

const verifierPrompt = (type: string, task: string, report: string, k: number, rounds: number) =>
  [
    `You check pass ${k} of ${shortType(type)} in a work/check loop (round ${k} of ${rounds}). You did not write the work and you do not fix it.`,
    '',
    "## The implementer's task",
    task === '' ? "(not recorded: rerun the checks the implementer's report names; if none can be run, answer UNVERIFIABLE)" : cut(task, TASK_CHARS),
    '',
    '## What the implementer reported',
    cut(report, REPORT_CHARS),
    '',
    '## What to do',
    'Rerun the checks the task names, audit the changed files against the task\'s scope, and read the change against its criteria. Edit nothing.',
    'The first line of your answer is exactly PASS, FAIL or UNVERIFIABLE (UNVERIFIABLE only when you cannot run the check, with the reason). Then the `<verdict>` block your agent file describes: the evidence, what you ran and what it printed, and for a FAIL each thing that is missing or out of scope, each one something the implementer can act on without asking. A PASS answer must not use the words FAIL, FAILED or UNVERIFIABLE on any line, because the panel reads such a line as an unclear verdict and stops.',
    'Put the verdict word alone on the first line, and in a PASS answer avoid failure words (failed, fails, failing, failure) unless something actually failed.',
  ].join('\n')

const retryPrompt = (task: string, k: number, findings: string, report: string) =>
  [
    task === '' ? "(the task was not recorded: the findings and the last report below say what it was)" : cut(task, TASK_CHARS),
    '',
    '---',
    `The verifier failed the last pass (round ${k}). Its findings:`,
    cut(findings, FINDINGS_CHARS),
    '',
    'The last pass reported:',
    cut(report, REPORT_CHARS),
    '',
    "The files already hold that pass's changes; fix what failed, stay in scope, rerun the checks.",
  ].join('\n')

/** A progress line: the panel log, and under the Agent call it belongs to while its dialog is open. */
function said($: Api, call: string | undefined, text: string) {
  void log($, [text]).catch(() => undefined)
  if (!call) return
  try {
    const r = $.ui.notice(call, text) as unknown
    if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(() => undefined)
  } catch {
    // A line under a call that is not open is refused: the log has it.
  }
}

/** What the loop needs of its world: start an agent and have its answer, and say how far it is. */
export type LoopDeps = {
  run: (input: { subagentType: string; description: string; prompt: string; model?: string }) => Promise<Answered>
  say: (text: string) => void
  /** What the check is at, for the canvas: each round's verifier, a pass sent back, the end. */
  mark?: (m: { phase: CheckPhase; round: number; max: number }) => void
  /**
   * The loop's settings as the panel has them now, read before each round and before a FAIL goes back: a new round limit
   * or checker applies from the next round, and `off` stops the loop after the current one. With none, the loop runs on
   * the rounds it was given with the panel's verifier.
   */
  live?: () => { rounds?: number; checker?: string; off?: boolean }
}

/** Why a loop stopped when the person turned its check off. */
const OFF_WHY = 'the person turned the check off in the panel'

/**
 * The work/check loop on one subagent's report: a checker (the panel's verifier unless the person picked another) checks
 * it each round, a FAIL goes back to a new pass of the same subagent type, until PASS, the rounds are used, the person
 * turns the check off, or something cannot run. The text it answers always holds the subagent's latest report.
 */
export async function runVerifierLoop(deps: LoopDeps, type: string, task: string, first: string, rounds: number, model?: string): Promise<string> {
  const who = shortType(type)
  let report = first
  let findings = ''
  let round = 1
  let max = rounds
  let checker = VERIFIER_TYPE
  /** Reads the settings as they are now into `max` and `checker`; true when the person turned the check off. */
  const read = (): boolean => {
    let now: ReturnType<NonNullable<LoopDeps['live']>> | undefined
    try {
      now = deps.live?.()
    } catch {
      now = undefined
    }
    if (!now) return false
    if (typeof now.rounds === 'number' && Number.isFinite(now.rounds)) max = Math.max(1, Math.min(ROUNDS_MAX, Math.floor(now.rounds)))
    if (typeof now.checker === 'string' && now.checker !== '') checker = now.checker
    return now.off === true
  }
  const mark = (phase: CheckPhase) => {
    try {
      deps.mark?.({ phase, round, max })
    } catch {
      // A drawing only.
    }
  }
  const stop = (why: string) => {
    mark('fail')
    deps.say(`verifier loop could not run: ${why}`)
    return `${report}\n\n---\nagentgraph-panel verifier loop could not run: ${why}.${findings ? `\nThe last findings:\n${cut(findings.trim(), FOOTER_CHARS)}` : ''}\n`
  }
  /** The person changed the loop so it ends here: after round `k`, with the report as it is (`unchecked`: a new pass no round checked). */
  const halt = (k: number, why: string, unchecked: boolean) => {
    mark('fail')
    deps.say(`verifier loop stopped after round ${k}: ${why}`)
    return `${report}\n\n---\nagentgraph-panel verifier loop: stopped after ${k} round(s), ${why}.${unchecked ? ' The pass above was not checked.' : ''}${findings ? `\nThe last findings:\n${cut(findings.trim(), FOOTER_CHARS)}` : ''}\n`
  }
  read()
  for (let k = 1; k <= max; k++) {
    round = k
    mark('verify')
    deps.say(`verifier round ${k}: checking ${who}`)
    const v = await deps.run({ subagentType: checker, description: `verify ${who} pass ${k}`, prompt: verifierPrompt(type, task, report, k, max) })
    if (!v.ok) return stop(`round ${k}: ${v.why}`)
    const verdict = verdictOf(v.answer)
    if (verdict === 'PASS') {
      mark('pass')
      deps.say(`verifier round ${k}: PASS`)
      return `${report}\n\n---\nagentgraph-panel verifier loop: PASS after ${k} round(s).\n${cut(v.answer.trim(), FOOTER_CHARS)}\n`
    }
    findings = v.answer
    if (verdict === 'UNVERIFIABLE') return stop(`round ${k}: the verifier could not run the check (UNVERIFIABLE)`)
    if (verdict !== 'FAIL') {
      const spoiled = spoiledPass(v.answer)
      if (spoiled !== undefined) return stop(`round ${k}: the verifier said PASS, but its answer also says "${brief(spoiled)}", so the loop stopped instead of taking the PASS`)
      return stop(`round ${k}: no PASS, FAIL or UNVERIFIABLE verdict was found in the verifier's answer`)
    }
    const isOff = read()
    if (k >= max) {
      mark('fail')
      deps.say(`verifier round ${k}: FAIL, no rounds left`)
      return `${report}\n\n---\nagentgraph-panel verifier loop: FAIL after ${k} round(s).\nThe last findings:\n${cut(findings.trim(), FOOTER_CHARS)}\n`
    }
    if (isOff) return halt(k, OFF_WHY, false)
    mark('fix')
    deps.say(`verifier round ${k}: FAIL, sending back to ${who}`)
    const r = await deps.run({ subagentType: type, description: `${who} pass ${k + 1}`, prompt: retryPrompt(task, k, findings, report), ...(model ? { model } : {}) })
    if (!r.ok) return stop(`${who} pass ${k + 1}: ${r.why}`)
    report = r.answer
    // The next round as the panel has it now: off, or a limit set below it while this pass worked, ends the loop here.
    if (read()) return halt(k, OFF_WHY, true)
    if (k + 1 > max) return halt(k, `the person set the round limit to ${max} in the panel`, true)
  }
  return report
}

export const register: Register = (on, options) => {
  mode = modeOf(options as Opts)
  on('session.start', async ($, e, next) => {
    paths = undefined
    ready = undefined
    docs.clear()
    acked.clear()
    fields.clear()
    resetSheetUi()
    lastNonce = ''
    scene = undefined
    lastMove = undefined
    heardSel.clear()
    logged.clear()
    logBook = undefined
    liveQueue = Promise.resolve()
    monoBox = undefined
    slugNow = ''
    routing = undefined
    workerRun = undefined
    isComposeLogged = false
    isInPrompt = false
    sessionAt = undefined
    sides.clear()
    sidesShown = new Map()
    helpers.clear()
    helpersShown = new Map()
    dropLoops('the session started again')
    liveDrawn = ''
    shown = { x0: 0, y0: 0, x1: 44, y1: 15 }
    syncTimer?.cancel()
    pollTimer?.cancel()
    syncTimer = pollTimer = undefined
    retryTimer?.cancel()
    retryTimer = undefined
    retries = 0
    // A canvas that stopped under the code before a reload gets another go under this one.
    await update($, ui, u => (u.fault === '' ? u : { ...u, fault: '' }))
    await $.command.register({ name: 'agentgraph', description: 'Open the agent graph side panel' })
    // Claude in the chat reads and builds the same graph the panel draws.
    await $.tool.register({ name: GRAPH_TOOL, description: [GRAPH_TOOL_DESCRIPTION, modeSentence(mode)].filter(Boolean).join('\n'), inputSchema: GRAPH_TOOL_SCHEMA, isDeferred: false }).catch(async err => {
      await log($, [`tool register failed: ${err instanceof Error ? err.message : String(err)}`])
    })
    await $.tool.register({ name: WAIT_TOOL, description: WAIT_TOOL_DESCRIPTION, inputSchema: WAIT_TOOL_SCHEMA, isDeferred: true }).catch(async err => {
      await log($, [`wait tool register failed: ${err instanceof Error ? err.message : String(err)}`])
    })
    // This chat's file, for the panels of the other chats; and theirs read again when one changes.
    me = undefined
    chatId = undefined
    spots.clear()
    chatsSeen = undefined
    chatsRead.clear()
    chatsShown = new Map()
    doingWrittenAt = 0
    chatWrites = Promise.resolve()
    void tellChats($, c => (c.status === 'ended' ? { ...c, status: 'idle' } : c)).catch(() => undefined)
    watchChats($)
    void open($, false).catch(() => undefined)
    return next(e)
  })

  // What this chat is about: its first prompt names it for the other chats' panels.
  on('prompt.submit', async ($, e, next) => {
    const text = promptOf(typeof e.text === 'string' ? e.text : '')
    // Any prompt starts a turn, a note from the app too: the sun lights; only words someone wrote name the chat.
    const talker = talkerOf(typeof e.text === 'string' ? e.text : '')
    const talked = (c: ChatRec): ChatRec => (talker && !(c.talks ?? []).includes(talker) ? { ...c, talks: [...(c.talks ?? []), talker].slice(-16) } : c)
    if (!e.command && (text !== '' || String(e.text ?? '').trim() !== ''))
      void tellChats($, c => talked(c.first || text === '' ? { ...c, status: 'running' } : { ...c, status: 'running', first: text.slice(0, 600), title: oneLine(text.split('\n')[0] ?? '', 60) }))
        .then(() => $.ui.invalidate('ui.render'))
        .catch(() => undefined)
    return next(e)
  })

  // Each tool call of the main chat or a subagent: its sign on the sun or the agent's planet while it runs, then in the trail.
  on('tool.call', async ($, e, next) => {
    let step: LiveStep | undefined
    const key = e.agentId ?? 'main'
    try {
      step = stepOf(e.tool, e as unknown as Record<string, unknown>)
      void heardStep($, key, step, false).catch(() => undefined)
    } catch {
      step = undefined
    }
    if (step && key === 'main') {
      const at = Number(await $.clock.now().catch(() => 0))
      if (at - doingWrittenAt >= CHAT_DOING_MS) {
        doingWrittenAt = at
        const now = { zone: step.zone, verb: step.verb, target: step.target }
        void tellChats($, c => ({ ...c, status: 'running', doing: now })).catch(() => undefined)
      }
    }
    const ran = await next(e)
    if (step) {
      const status = ran.deny !== undefined || ran.isError === true ? 'error' : 'completed'
      void heardStep($, key, { ...step, status }, true).catch(() => undefined)
    }
    if (SPAWN_TOOL.test(e.tool) && ran.deny === undefined && ran.isError !== true) void heardSpawn($, e as unknown as Record<string, unknown>, ran).catch(() => undefined)
    if (MESSAGE_TOOL.test(e.tool) && ran.deny === undefined && ran.isError !== true) void heardTalk($, e as unknown as Record<string, unknown>).catch(() => undefined)
    return ran
  })

  // The graph in the system prompt: the main chat dispatches by it, as it reads at each prompt.
  on('prompt.compose', async ($, e, next) => {
    const got = await next(e)
    try {
      const text = await routingFor($, e)
      if (text === '') return got
      const meter = await meterNow($).catch(() => '')
      // The row above the canvas says so from now on.
      if (!isInPrompt) $.ui.invalidate('ui.render')
      isInPrompt = true
      return { ...got, sections: [...got.sections.filter(x => x.id !== ROUTING_ID && x.id !== METER_ID), { id: ROUTING_ID, text, scope: 'session' as const }, ...(meter ? [{ id: METER_ID, text: meter, scope: 'session' as const }] : [])] }
    } catch (err) {
      void log($, [`prompt.compose failed: ${err instanceof Error ? err.message : String(err)}`]).catch(() => undefined)
      return got
    }
  })

  // A fork a command of the person's starts is a side chat, a moon of the sun from now on. What the main chat starts
  // itself is a subagent: an agent of the team joins the planets, and anything else (a copy of itself, a built-in
  // type) is a helper by the sun while it works.
  on('agent.spawn', async ($, e, next) => {
    // A plain Agent call (general-purpose) from the model that asks for a change to code or files starts as the implementer, a verifier checking its work;
    // if the engine refuses that or it throws, the spawn goes ahead as it was asked.
    let a: SpawnIn = e
    let got: Awaited<ReturnType<typeof next>> | undefined
    if (mode.defaultImplementer && isPlainAgentCall(e, next.origin?.plugin) && isCodingBrief(e.description, e.prompt)) {
      const swapped = { ...e, subagentType: IMPL_DEFAULT }
      const checked = loopDefault
        ? loopDefault.on
          ? ` ${checkerWord(loopDefault.checker)} checks its work, as set in the panel for this session.`
          : ' no verifier, as set in the panel for this session.'
        : mode.verifierRounds > 0
          ? ' a verifier checks its work.'
          : ' no verifier (verifierRounds is 0).'
      said($, e.tool_use_id, `agentgraph-panel: started as implementer, the default for coding work;${checked} Off: set defaultImplementer to false in this plugin's options (/config).`)
      try {
        const r = await next(swapped)
        if (r.deny === undefined) {
          got = r
          a = swapped
        } else said($, e.tool_use_id, `agentgraph-panel: implementer was refused (${r.deny}); started as general-purpose, as asked.`)
      } catch (err) {
        said($, e.tool_use_id, `agentgraph-panel: implementer failed (${err instanceof Error ? err.message : String(err)}); started as general-purpose, as asked.`)
      }
    }
    // A manager of a team starts with its team in its brief: it is the orchestrator of its own chat.
    const origPrompt = a.prompt
    if (got === undefined) {
      const lead = await leadBrief($, a).catch(() => '')
      if (lead) a = { ...a, prompt: `${a.prompt}\n\n---\n${lead}` }
    }
    got ??= await next(a)
    // What it was asked, for a check: an implementer's always runs, any other subagent's when the person turns it on on its card.
    if (got.agentId && typeof a.subagentType === 'string' && a.subagentType !== '') keep(types, got.agentId, a.subagentType, LOOP_KEPT)
    if (got.agentId) keep(tasks, got.agentId, { prompt: origPrompt, call: a.tool_use_id, ...(typeof a.model === 'string' && a.model !== '' ? { model: a.model } : {}) }, LOOP_KEPT)
    // A coding subagent started after "Use for new subagents" has this session's default as its own loop.
    if (got.agentId && loopDefault && IMPL_TYPES.has(a.subagentType)) keep(loopSets, got.agentId, { ...loopDefault }, LOOP_KEPT)
    try {
      const isFork = a.fork === true || a.subagentType === 'fork'
      const at = Number(await $.clock.now().catch(() => 0)) || 0
      const label = oneLine(a.description || origPrompt || '', 40)
      const brief = oneLine(origPrompt || '', 600)
      const id = got.agentId
      if (isFork && !a.tool_use_id) {
        if (id) sides.set(id, { id, label: label || 'side chat', at, busy: true, doneAt: 0, brief })
        $.ui.invalidate('ui.render')
      } else if (isFork) {
        if (id) helpers.set(id, { id, label: label || 'helper', type: 'fork', at, busy: true, doneAt: 0, brief })
        $.ui.invalidate('ui.render')
      } else if (typeof a.subagentType === 'string' && a.subagentType !== '') {
        // An agent the main chat starts that is not on the canvas joins it; the other chats' panels hear who is working.
        void drawAgent($, a.subagentType, id, label, brief, at)
      }
    } catch {
      // The moon or the planet is only a drawing: the agent starts either way.
    }
    return got
  })

  // A subagent's report is held while a checker checks it, and a FAIL goes back to a new pass of the same type (verifier
  // loop): an implementer's by default, any other's when the person turns its check on, as its card sets the loop. The
  // report is always delivered: with the verdict under it, or with why the loop could not run or stopped.
  on('agent.report', async ($, e, next) => {
    if (e.status !== 'completed' || mine.has(e.agentId)) return next(e)
    const plan = loopFor(e.agentId, e.subagentType)
    if (!plan.on) return next(e)
    const base = await next(e)
    if (base.consumed !== undefined) return base
    // A subagent that stopped on purpose is not sent a verifier: BLOCKED has nothing to check yet.
    if (typeof e.text === 'string' && BLOCKED_REPORT.test(e.text)) {
      tasks.delete(e.agentId)
      return { ...base, text: `${e.text}\n\n---\nagentgraph-panel verifier loop: not run, the ${shortType(e.subagentType)} reported BLOCKED.\n` }
    }
    try {
      const task = tasks.get(e.agentId)
      const key = e.agentId
      void markCheck($, key, { implId: key, implType: e.subagentType, round: 1, max: plan.rounds, phase: 'verify' })
      // Which start is the checker: the loop marks 'verify' before the checker's and 'fix' before a new pass's.
      let phase: CheckPhase = 'verify'
      const deps: LoopDeps = {
        run: input => {
          const isCheck = phase === 'verify'
          return spawnAndWait($, input, id => void markCheck($, key, isCheck ? { verifierId: id } : { implId: id }))
        },
        say: text => said($, task?.call, text),
        mark: m => {
          phase = m.phase
          void markCheck($, key, m)
        },
        // The card's settings for this subagent, read by the loop each round.
        live: () => {
          const now = loopFor(key, e.subagentType)
          return { rounds: now.rounds, checker: now.checker, off: !now.on }
        },
      }
      return { text: await runVerifierLoop(deps, e.subagentType, task?.prompt ?? '', e.text, plan.rounds, task?.model) }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      void log($, [`verifier loop failed: ${why}`]).catch(() => undefined)
      return { ...base, text: loopFailed(typeof e.text === 'string' ? e.text : '', why) }
    } finally {
      tasks.delete(e.agentId)
    }
  }).catch(($, e, next) => next(e)) // a loop that throws or runs out of time: the report goes on as it was

  // What each turn used, summed: the tokens beside the cost, top right.
  on('turn.complete', async ($, e, next) => {
    // An agent the verifier loop waits on is answered here.
    if (e.agentId) heardTurn(e.agentId, e)
    if (!(e as { agentId?: string }).agentId)
      void tellChats($, c => ({ ...c, status: 'idle', doing: undefined }))
        .then(() => $.ui.invalidate('ui.render'))
        .catch(() => undefined)
    const u = e.usage
    if (u) {
      const tin = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0)
      const tout = u.output_tokens || 0
      if (tin > 0 || tout > 0) void update($, liveNow, v => ({ ...v, tokensIn: v.tokensIn + tin, tokensOut: v.tokensOut + tout })).catch(() => undefined)
    }
    return next(e)
  })

  on('tool.run', { tool: GRAPH_TOOL_MATCH }, async ($, e) => {
    const { tool: _tool, tool_use_id: _id, agentId: _agent, requestMeta: _meta, ...args } = e as unknown as Record<string, unknown>
    try {
      const got = await graphTool($, args, typeof _agent === 'string' ? types.get(_agent) : undefined)
      return got.ok ? { result: got.text } : { deny: got.text }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      await log($, [`graph tool failed: ${why}`])
      return { deny: `The graph tool failed: ${why}` }
    }
  }).catch(() => ({ deny: 'The graph tool failed; the panel log has why.' }))

  // One slice of the verifier loop's wait: it answers once the agent the loop started has, or `pending` after a slice at most
  // (this hook's own time is bounded to 10 s), and the loop calls it again.
  on('tool.run', { tool: WAIT_TOOL_MATCH }, async ($, e) => {
    const { agent_id: id, timeout_ms: ms } = e as unknown as { agent_id?: unknown; timeout_ms?: unknown }
    if (typeof id !== 'string' || !mine.has(id) || waiters.has(id)) return { result: JSON.stringify({ ok: false, why: 'nothing of the verifier loop waits on that agent' }) }
    const slice = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.min(ms, WAIT_SLICE_MS) : WAIT_SLICE_MS
    return { result: JSON.stringify(await waitSlice($, id, slice)) }
  }).catch(() => ({ result: JSON.stringify({ ok: false, why: 'the wait failed' }) }))

  on('command.run', { command: 'agentgraph' }, async $ => {
    await open($, true)
    return { text: 'Agent graph panel opened.' }
  })

  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Button } = $.ui.resolve(e) as unknown as El
    return (
      <Box gap={1} alignItems="center">
        <Button key="open-graph" label="Agent graph" onPress={async () => void (await open($, true))} />
      </Box>
    )
  })

  on('ui.message', async ($, e, next) => {
    if (e.requestId !== PANE || e.element !== CANVAS) return next(e)
    // A canvas that posts is running.
    retries = 0
    return { props: await heard($, e.data) }
  })

  on('ui.fault', async ($, e, next) => {
    if (e.element === CANVAS) {
      await log($, [`fault canvas ${e.phase}: ${e.reason}`])
      // One that did not start is started again by itself, a little later each time; one that failed while it ran,
      // and one out of tries, waits for the person.
      const wait = e.phase === 'run' ? undefined : RETRY_MS[retries]
      retryTimer?.cancel()
      retryTimer = undefined
      if (wait !== undefined) {
        retries += 1
        retryTimer = $.clock.after(wait, () => {
          retryTimer = undefined
          void restart($).catch(() => undefined)
        })
      }
      await update($, ui, u => ({ ...u, fault: `${e.phase}: ${e.reason}`.slice(0, 200) }))
    }
    return next(e)
  })

  // The person's wheel over the canvas zooms it about the pointer, and the pane stays where it is; elsewhere in the
  // pane it scrolls the pane.
  on('ui.scroll', { requestId: PANE }, ($, e, next) => {
    const p = e.pointer
    const row = p ? paneTop + p.row - canvasAt.top : -1
    if (!p || e.origin.kind !== 'person' || e.by === 0 || row < 0 || row >= canvasAt.rows || p.column < 0) return next(e)
    wheel = { n: (wheel?.n ?? 0) + 1, by: Math.max(-3, Math.min(3, e.by)), x: p.column + 0.5, y: row + 0.5 }
    $.ui.invalidate('ui.render')
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const d = await current($)
    const u = await read($, ui)
    const list = (await read($, runs)).list
    const g = d.graph
    if ((e.surface !== 'desktop' && e.surface !== 'terminal') || e.props.placement === 'widget') {
      const { Text } = $.ui.resolve(e)
      return <Text>{`${g.name} · ${g.nodes.filter(n => !isHub(n)).length} agents · ${g.edges.length} lines · ${cycles(g).length} loops`}</Text>
    }
    const isMono = await takesMono($)
    // On the desktop the canvas draws its scene as one SVG, shown under it here; the terminal draws it in cells.
    vectorOn = e.surface === 'desktop' && isMono
    const Svg = vectorOn ? ($.ui.resolve(e) as unknown as Elements['desktop']).Svg : undefined
    // Every labelled field of the sheets gets its label above it. On the desktop, where the pane is agentgraph's dark
    // ground, the words are in agentgraph's ink so they read on it; every button and field is the app's own.
    const own = $.ui.resolve(e) as unknown as El
    const el = Svg ? inkLook(withFields(own, true)) : withFields(own)
    const { Box, Text, Client, Button } = el
    const sc = vectorOn && scene && scene.nonce === lastNonce && scene.svg !== '' ? scene : undefined
    const p = await where($)
    const body = e.props.scroll?.bodyRows ?? 30
    const isDesktop = e.surface === 'desktop'
    // The canvas first: all but the graph row and the line under it; half, with a sheet open under it. The desktop has the
    // canvas's own buttons in its corner, as the original has them; the terminal keeps a row of plain Buttons under its
    // canvas as well, one row a line, which takes more where the pane is too narrow for one line.
    const toolbar = isDesktop ? [] : ['Fit', ...(isMono ? ['3D view'] : []), 'Add agent', 'Runs']
    const toolLines = toolbar.length > 0 ? toolbarLines(toolbar, e.props.bodyColumns) : 0
    fullRows = Math.max(12, body - 2 - (toolLines > 0 ? toolbarRows(toolLines) : 0))
    const rows = u.sheet === 'none' ? fullRows : Math.max(10, Math.round(body * 0.5))
    paneTop = e.props.scroll?.offset ?? 0
    canvasAt = { top: 1, rows: u.fault === '' ? rows : 0 }
    // The canvas's props before the sheet: they settle which side chats, helpers and chats there are, which a sheet lists.
    const drawn = u.fault === '' ? await canvasProps($, d) : undefined
    const lv = await read($, liveNow)
    const used = lv.tokensIn > 0 || lv.tokensOut > 0 ? `Tokens: ${tokens(lv.tokensIn)} in, ${tokens(lv.tokensOut)} out` : ''
    /** A toolbar button the canvas answers: zoom, fit, the 3D view. */
    const press = (act: 'zoomIn' | 'zoomOut' | 'fit' | 'orbit') => {
      pressed = { n: (pressed?.n ?? 0) + 1, act }
      $.ui.invalidate('ui.render')
    }
    const sheet =
      u.sheet === 'add'
        ? addSheet($, el, d, p, (await agentsIn($, `${p.config}/agents`)).map(a => a.name))
        : u.sheet === 'details'
          ? await detailsSheet($, el, d, u, list)
          : u.sheet === 'runs'
            ? runsSheet($, el, d, list)
            : null
    const restartButton = u.fault !== '' && <Button key="restart" label={retryTimer ? 'Start it now' : 'Start it again'} onPress={() => restart($)} />
    return (
      <Box flexDirection="column" {...(isDesktop ? { backgroundColor: GROUND } : {})}>
        <Box key="graph-row" gap={1} alignItems="center" justifyContent="space-between">
          <Box key="graph-name-row" gap={1} alignItems="center" flexShrink={1}>
            <Button key="graph" label={g.name} plain onPress={() => bump($, { sel: NO_SEL, sheet: 'details' })} />
            <Text key="graph-count" dimColor wrap="truncate-end">
              {plural(g.nodes.filter(n => !isHub(n)).length, 'agent')}
            </Text>
            {g.mode === 'auto' && (
              <Text key="graph-auto" dimColor wrap="truncate-end">
                Auto
              </Text>
            )}
          </Box>
          <Text key="graph-used" dimColor wrap="truncate-start">
            {[used, `v${VERSION}`].filter(Boolean).join(' · ')}
          </Text>
        </Box>
        {u.fault === '' ? (
          // A mono Box, so the Client's cells are the monospaced ones its text is drawn in, and pointer cells match.
          <Box {...(isMono ? { mono: true } : {})} width="100%" height={rows} overflow="hidden" {...(isDesktop ? { backgroundColor: GROUND } : {})}>
            {Svg ? (
              [
                // The scene is exactly as many cells wide as the canvas, as the desktop's cells are: the picture is drawn
                // as wide as it may be and held to that box, so it fills the canvas edge to edge and every hit lands on
                // what is drawn under it.
                <Box key="scene" position="absolute" top={0} left={0} {...(sc?.c ? { mono: true, width: sc.c } : {})}>
                  {sc ? <Svg key="scene-svg" source={sc.svg} alt="The agent graph" width={sc.c ? SVG_WIDEST : sc.w} height={sc.h} /> : null}
                </Box>,
                <Box key="canvas" position="relative" width="100%" height={rows}>
                  <Client key={CANVAS} module="./canvas.tsx" width="100%" height={rows} props={drawn!} />
                </Box>,
              ]
            ) : (
              <Client key={CANVAS} module="./canvas.tsx" width="100%" height={rows} props={drawn!} />
            )}
          </Box>
        ) : (
          <Box gap={1} alignItems="center" height={rows}>
            {retryTimer ? <Text dimColor>The canvas was slow to start. Starting it again…</Text> : <Text color={WARN}>The canvas stopped ({u.fault}).</Text>}
            {restartButton}
          </Box>
        )}
        {u.fault === '' && !isDesktop && (
          <Box key="tools" gap={1} alignItems="center" flexWrap="wrap">
            <Button key="fit" label="Fit" onPress={() => press('fit')} />
            {drawn?.fine !== false && <Button key="view-3d" label="3D view" onPress={() => press('orbit')} />}
            <Button key="add-agent" label="Add agent" onPress={() => toSheet($, 'add', true)} />
            <Button key="show-runs" label="Runs" onPress={() => toSheet($, 'runs', true)} />
          </Box>
        )}
        {u.isSyncFailed && (
          <Text key="sync" dimColor wrap="truncate-end">
            {u.sync}
          </Text>
        )}
        {u.note !== '' ? (
          <Text dimColor wrap="wrap">
            {u.note}
          </Text>
        ) : (
          <Text key="mode" dimColor wrap="truncate-end">
            {modeLine(mode)}
          </Text>
        )}
        {sheet && (
          <Box flexDirection="column" marginTop={1}>
            {sheet}
          </Box>
        )}
      </Box>
    )
  })

  on('session.end', async ($, e, next) => {
    syncTimer?.cancel()
    pollTimer?.cancel()
    chatTimer?.cancel()
    syncTimer = pollTimer = chatTimer = undefined
    dropLoops('the session ended')
    await tellChats($, c => ({ ...c, status: 'ended', doing: undefined }))
      .then(() => $.ui.invalidate('ui.render'))
      .catch(() => undefined)
    await writes
    return next(e)
  })
}
