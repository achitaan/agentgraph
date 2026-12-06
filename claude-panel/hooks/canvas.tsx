import type { ClientModule, ClientPointerEvent, JsonValue, RenderNode } from 'claude-code'

// A Client module is loaded on its own, so this file imports nothing but types:
// the graph core is copied in below from graph.ts, and a test fails if the copy drifts.

// ---- core: a copy of graph.ts made by bin/inline-core.py; edit graph.ts, then run it ----
// The graph you draw, as plain data, and every change to it as an op.
// Pure: no `$`, no surface, no import, so it moves to another harness as it is.
// The canvas (canvas.tsx) applies ops at once so a drag shows on the next frame;
// the hooks module (register.tsx) applies the same ops, keeps undo, and saves.
// register.tsx imports this file. canvas.tsx holds a copy of it instead, put
// there by bin/inline-core.py, since the desktop app loads a Client module on
// its own and it may import only types.

export const MODELS = ['opus', 'sonnet', 'haiku', 'fable', 'inherit'] as const
export type Model = (typeof MODELS)[number]

/**
 * Where an agent's file is: drafted here and not saved, yours, the project's, or
 * the agentgraph plugin's. `hub` is the sun, Claude Code itself: no file, id `hub`.
 */
export type Kind = 'draft' | 'mine' | 'project' | 'preset' | 'hub' | 'chat'

/**
 * An agent on the canvas. The last four are its place in the team, as the lines at the top of an agentgraph structure
 * file: the `group` it sits in (understand, decide, build, verify, or one of yours), how many stand ready (`pool`),
 * the agent its work goes `up` to when it fails the same way twice, and `when` Claude Code picks it, in one line.
 */
export type GNode = { id: string; agent: string; x: number; y: number; model: string; kind: Kind; warn?: boolean; group?: string; pool?: number; up?: string; when?: string }
/** A group's name: lowercase words joined by -, as a structure folder's. */
export const GROUP = /^[a-z][a-z0-9-]{0,23}$/
export const POOL_MAX = 9
export const WHEN_MAX = 240
export type GEdge = { id: string; from: string; to: string; text: string }
/**
 * A loop's settings, as agentgraph's `loop set` takes them. `attemptSeconds` and
 * `seconds` are 0 for no limit; `files` are the files the worker must write;
 * `approval` asks you before it passes; `allowAsks` lets the loop take actions
 * that would otherwise stop and ask.
 */
export type LoopCfg = {
  check: string
  attempts: number
  maxCost: number
  session: 'same' | 'fresh'
  goal: string
  worker: string
  attemptSeconds: number
  seconds: number
  files: string[]
  approval: boolean
  allowAsks: boolean
}
/**
 * How a team works. A `council` gets one question: every member answers it alone and the manager combines the
 * answers. A `workforce` gets one piece of work: the manager splits it and each member takes a part. Either way the
 * manager (`lead`) is the orchestrator of its own chat: it runs its members as the main chat runs the whole graph, and
 * all of the team's work goes through it. A member is a session, not an agent: asked for more seats or members than
 * are drawn, the manager reuses its members in turn.
 */
export type TeamKind = 'council' | 'workforce'
/** Agents grouped under a manager (`lead`): one of them, or the sun (`HUB`) when the main chat manages the team itself. */
export type Team = { id: string; name: string; lead: string; members: string[]; text: string; kind?: TeamKind }
/**
 * A path you drew: agents in order, each step along an edge of the graph, as
 * agentgraph's flows are. It has a name, an instruction for the whole path and,
 * when `command` is set, a /command that runs it. The sun may only end a path.
 * A path of one agent twice (`[a, a]`) is a loop on that agent.
 */
export type Path = { id: string; name: string; text: string; nodes: string[]; command: string }
export type Graph = {
  version: 1
  name: string
  nodes: GNode[]
  edges: GEdge[]
  /** Settings of each loop, by its cycle key (the sorted ids of its edges). */
  loops: Record<string, LoopCfg>
  teams: Team[]
  paths: Path[]
  /** How Claude Code runs the graph's work: `ask` (the default, not stored) pauses to ask; `auto` runs end to end. */
  mode?: ExecMode
  /** The person's own model presets: a name, and the model of each agent by its name. */
  presets?: Record<string, Record<string, Model>>
}

export const EXEC_MODES = ['ask', 'auto'] as const
export type ExecMode = (typeof EXEC_MODES)[number]
export const PRESET_MAX = 12
const PRESET_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,23}$/
/** A preset name as it is kept: spaces squeezed, at most 24 characters; '' when it cannot be one. */
export const presetName = (raw: string) => {
  const s = raw.replace(/\s+/g, ' ').trim().slice(0, 24).trim()
  return PRESET_NAME.test(s) ? s : ''
}

export type Op =
  | { t: 'add'; node: GNode }
  | { t: 'move'; to: { id: string; x: number; y: number }[] }
  | { t: 'connect'; edge: GEdge }
  | { t: 'del'; nodes: string[]; edges: string[]; teams?: string[]; paths?: string[] }
  | { t: 'put'; nodes: GNode[]; edges: GEdge[]; teams: Team[]; loops: Record<string, LoopCfg>; paths?: Path[] }
  | { t: 'path'; path: Path }
  | { t: 'unpath'; id: string }
  | { t: 'edge'; id: string; text?: string; reverse?: boolean }
  | { t: 'node'; id: string; agent?: string; model?: string; kind?: Kind; warn?: boolean; group?: string; pool?: number; up?: string; when?: string }
  | { t: 'loop'; key: string; cfg: LoopCfg | null }
  | { t: 'team'; team: Team }
  | { t: 'unteam'; id: string }
  | { t: 'name'; name: string }
  | { t: 'mode'; mode: ExecMode }
  | { t: 'preset'; name: string; models: Record<string, Model> | null }
  | { t: 'batch'; ops: Op[] }
  | { t: 'undo' }
  | { t: 'redo' }
  | { t: 'cmd'; cmd: Cmd }

/**
 * What the canvas asks the pane for: add your agents, import the preset, put
 * the keys in the details, open the runs overview, open the details of the
 * selection, close them, or open the add menu.
 */
export const CMDS = ['add-mine', 'import', 'focus', 'runs', 'details', 'close', 'add'] as const
export type Cmd = (typeof CMDS)[number]

export type Sel = { kind: 'none' | 'node' | 'nodes' | 'edge' | 'loop' | 'team' | 'path'; ids: string[] }
export const NO_SEL: Sel = { kind: 'none', ids: [] }

export type Cycle = { key: string; nodes: string[]; edges: string[]; worker: string; n: number }

export const NAME = /^[a-z][a-z0-9-]{0,63}$/
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/
const KINDS: readonly Kind[] = ['draft', 'mine', 'project', 'preset']
export const MAX_XY = 999
/** The canvas keeps a node off its first columns and row, so its name fits and a loop ring has room above. */
export const MIN_X = 3
export const MIN_Y = 1

/**
 * The sun: Claude Code, the session itself, as in agentgraph's own view. Its id
 * is reserved. A path may end at it (an agent reports back) and never start
 * there; it cannot be deleted, renamed or made a member of a team (it may manage one).
 */
export const HUB = 'hub'
export const HUB_NAME = 'Claude Code'
const HUB_AGENT = 'claude-code'
/** Where a new graph's sun sits: far enough in that the canvas can centre it in any pane up to 300 by 50 cells. */
export const HUB_HOME = { x: 150, y: 24 } as const
export const isHub = (n: { id: string }) => n.id === HUB
/**
 * Another chat of this person's, drawn beside the agents: the hooks module adds them to the graph the canvas is
 * handed, never to a saved one. They are drawn from what each chat is doing, so they are not moved, wired or deleted.
 */
export const CHAT_ID = 'chat-'
export const isChat = (n: { id: string }) => n.id.startsWith(CHAT_ID)
/**
 * A line of the verifier loop's check, drawn while a verifier checks an implementer's report: the hooks module adds it to
 * the graph the canvas is handed, never to a saved one or an undo step. It is only looked at: not deleted, wired,
 * reversed, relabelled, and no loop of the settings sheet or a Run.
 */
export const CHECK_ID = 'chk-'
export const isCheck = (e: { id: string }) => e.id.startsWith(CHECK_ID)
/**
 * A running check's verifier, drawn beside its implementer on a ring through both planets (`pair-1`, `pair-2`, ...): a
 * node of the drawing the canvas is handed, never of a saved graph, an undo step or an agent file. It is only looked at,
 * as a side chat's moon is: not moved, wired or deleted. Its two lines are `chk-<n>-c` (the check) and `chk-<n>-f` (the fix).
 */
export const PAIR_ID = 'pair-'
export const isPair = (n: { id: string }) => /^pair-\d+$/.test(n.id)
export const hubNode = (x: number, y: number): GNode => ({ id: HUB, agent: HUB_AGENT, x, y, model: 'inherit', kind: 'hub' })

// A node is drawn as a planet with its name under it. Shapes are worked out in
// the desktop app's pixels, where a cell of the code font is about 7.8 wide and
// 16 tall, so that a planet comes out round; hits use the same numbers.
export const CELL_W = 7.8
export const CELL_H = 16
/** A planet's radius in pixels: a 36 px disc, as agentgraph's planets are. */
export const PLANET_R = 18
/** The sun's radius in pixels: bigger than a planet, as in agentgraph's view. */
export const SUN_R = 28
/** The rows a node takes from its `y`: its planet, its name and its model. */
export const NODE_ROWS = 5
/** A node's radius in pixels. Its centre is `centreOf(n)` either way. */
export const radiusOf = (n: { id: string }) => (n.id === HUB ? SUN_R : PLANET_R)

/**
 * A council seat's radius in pixels, by how many seats the council has: small, and smaller as more take their places,
 * so a council of 24 is a tight crowd round its manager, not a ring of full planets.
 */
export const seatRadius = (count: number) => (count <= 4 ? 11 : count <= 9 ? 9 : count <= 18 ? 7 : 6)
/** From this many seats on, a council's seats are drawn without their names (a pick, a hover or the card still names one). */
export const SEAT_NAMES_MAX = 5

const seatCache = new WeakMap<Graph, ReadonlyMap<string, number>>()
/**
 * The council seats of a graph, by node id, each with how many seats its council has: the members of a council other than
 * its manager that are on the canvas, the sun excluded. A node that sits in two councils belongs to the first.
 */
export function seatsOf(g: Graph): ReadonlyMap<string, number> {
  const hit = seatCache.get(g)
  if (hit) return hit
  const have = new Set(g.nodes.filter(n => n.id !== HUB).map(n => n.id))
  const out = new Map<string, number>()
  for (const t of g.teams) {
    if (t.kind !== 'council') continue
    const ids = [...new Set(t.members)].filter(id => id !== t.lead && have.has(id))
    for (const id of ids) if (!out.has(id)) out.set(id, ids.length)
  }
  seatCache.set(g, out)
  return out
}
/** A node's radius in pixels in the graph `g`: a council seat's by the size of its council, else `radiusOf`. */
export const nodeRadius = (g: Graph, n: { id: string }) => {
  const seats = seatsOf(g).get(n.id)
  return seats === undefined ? radiusOf(n) : seatRadius(seats)
}
/** The row a node's name starts on: under its planet; the sun's is half a row lower, under its bigger disc. */
export const labelTop = (n: { id: string; y: number }) => n.y + (n.id === HUB ? 3.25 : 2.5)

export const DEFAULT_LOOP: LoopCfg = { check: '', attempts: 3, maxCost: 2, session: 'same', goal: '', worker: '', attemptSeconds: 0, seconds: 0, files: [], approval: false, allowAsks: false }

/** A new graph: only the sun, in its middle. */
export const emptyGraph = (name: string): Graph => ({ version: 1, name, nodes: [hubNode(HUB_HOME.x, HUB_HOME.y)], edges: [], loops: {}, teams: [], paths: [] })

/** The name drawn under a node: the agent's, cut to 16 characters; the sun's is Claude Code. */
export const labelOf = (n: { id: string; agent: string }) => (n.id === HUB ? HUB_NAME : n.agent.length > 16 ? `${n.agent.slice(0, 15)}…` : n.agent)

/** The centre of a node's planet, in cells: the middle of column `x`, on the line between rows `y` and `y + 1`. */
export const centreOf = (n: { x: number; y: number }) => ({ x: n.x + 0.5, y: n.y + 1 })

/** How far a node reaches left and right of its `x`, in whole cells: its planet, port and name. */
const reach = (label: string) => {
  const w = Math.max(label === HUB_NAME ? 9 : 7, label.length)
  return { l: Math.floor(0.5 - w / 2), r: Math.ceil(0.5 + w / 2) }
}

/** The cells a node takes, its port and labels included: columns `x0` to `x1` and rows `y0` to `y1`, the ends not in it. */
export function footprint(n: { id: string; agent: string; x: number; y: number }): Area {
  const { l, r } = reach(labelOf(n))
  return n.id === HUB ? { x0: n.x + l, x1: n.x + r, y0: n.y - 1, y1: n.y + NODE_ROWS + 1 } : { x0: n.x + l, x1: n.x + r, y0: n.y, y1: n.y + NODE_ROWS }
}

export const isModel = (m: unknown): m is Model => typeof m === 'string' && (MODELS as readonly string[]).includes(m)

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')
const int = (v: unknown, lo: number, hi: number, d: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)

// ---------------------------------------------------------------- reading what was stored or posted

export function cleanNode(raw: unknown): GNode | undefined {
  if (isObj(raw) && raw.id === HUB) return hubNode(int(raw.x, 0, MAX_XY, HUB_HOME.x), int(raw.y, 0, MAX_XY, HUB_HOME.y))
  if (!isObj(raw) || !isId(raw.id) || typeof raw.agent !== 'string' || !NAME.test(raw.agent)) return undefined
  const kind = KINDS.includes(raw.kind as Kind) ? (raw.kind as Kind) : 'mine'
  const model = typeof raw.model === 'string' && /^[a-z0-9.[\]-]{1,60}$/.test(raw.model) ? raw.model : 'inherit'
  const node: GNode = { id: raw.id, agent: raw.agent, x: int(raw.x, 0, MAX_XY, 0), y: int(raw.y, 0, MAX_XY, 0), model, kind }
  if (raw.warn === true) node.warn = true
  if (typeof raw.group === 'string' && GROUP.test(raw.group)) node.group = raw.group
  if (typeof raw.pool === 'number' && Number.isInteger(raw.pool) && raw.pool >= 2 && raw.pool <= POOL_MAX) node.pool = raw.pool
  if (typeof raw.up === 'string' && NAME.test(raw.up) && raw.up !== raw.agent) node.up = raw.up
  const when = str(raw.when, WHEN_MAX).replace(/\s+/g, ' ').trim()
  if (when) node.when = when
  return node
}

export function cleanEdge(raw: unknown): GEdge | undefined {
  if (!isObj(raw) || !isId(raw.id) || !isId(raw.from) || !isId(raw.to)) return undefined
  return { id: raw.id, from: raw.from, to: raw.to, text: str(raw.text, 2000) }
}

export function cleanLoop(raw: unknown): LoopCfg {
  const o = isObj(raw) ? raw : {}
  return {
    check: str(o.check, 500),
    attempts: int(o.attempts, 1, 50, DEFAULT_LOOP.attempts),
    maxCost: typeof o.maxCost === 'number' && Number.isFinite(o.maxCost) ? Math.max(0.01, Math.min(10000, o.maxCost)) : DEFAULT_LOOP.maxCost,
    session: o.session === 'fresh' ? 'fresh' : 'same',
    goal: str(o.goal, 4000),
    worker: isId(o.worker) ? o.worker : '',
    attemptSeconds: int(o.attemptSeconds, 0, 86400, 0),
    seconds: int(o.seconds, 0, 7 * 86400, 0),
    files: Array.isArray(o.files) ? [...new Set(o.files.filter((f): f is string => typeof f === 'string' && FILE.test(f)))].slice(0, 20) : [],
    approval: o.approval === true,
    allowAsks: o.allowAsks === true,
  }
}

/** A file a loop's worker must write: a relative path, no `..`, on one line. */
const FILE = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\0\n\r]{1,200}$/
/** A /command name for a path. */
export const COMMAND = /^[a-z][a-z0-9-]{0,39}$/

/** A stored or posted path, read; undefined when it is no path at all. Whether it fits a graph is `pathFits`. */
export function cleanPath(raw: unknown): Path | undefined {
  if (!isObj(raw) || !isId(raw.id) || !Array.isArray(raw.nodes) || raw.nodes.length < 2 || raw.nodes.length > 50 || !raw.nodes.every(isId)) return undefined
  const command = typeof raw.command === 'string' && COMMAND.test(raw.command) ? raw.command : ''
  return { id: raw.id, name: str(raw.name, 60), text: str(raw.text, 2000), nodes: [...(raw.nodes as string[])], command }
}

/** Whether `p` is a path of `g`: its agents are there, each step is an edge, and the sun is at most its last step. */
export function pathFits(g: Graph, p: Path): boolean {
  const ids = new Set(g.nodes.map(n => n.id))
  if (!p.nodes.every(id => ids.has(id)) || p.nodes.slice(0, -1).includes(HUB)) return false
  for (let i = 0; i + 1 < p.nodes.length; i++) if (!g.edges.some(e => e.from === p.nodes[i] && e.to === p.nodes[i + 1])) return false
  return true
}

/** The ids of the edges a path goes along, in order. */
export const pathEdges = (g: Graph, p: Path) =>
  p.nodes.slice(0, -1).flatMap((a, i) => g.edges.filter(e => e.from === a && e.to === p.nodes[i + 1]).map(e => e.id))

/** The name shown for a path: its own, else its agents joined by arrows. */
export const pathLabel = (g: Graph, p: Path) =>
  p.name || p.nodes.map(id => (id === HUB ? HUB_NAME : g.nodes.find(n => n.id === id)?.agent ?? id)).join(' → ')

export function cleanTeam(raw: unknown): Team | undefined {
  if (!isObj(raw) || !isId(raw.id) || !isId(raw.lead) || !Array.isArray(raw.members)) return undefined
  const members = [...new Set(raw.members.filter(isId))].filter(m => m !== raw.lead)
  return { id: raw.id, name: str(raw.name, 60) || raw.id, lead: raw.lead, members, text: str(raw.text, 4000), ...(raw.kind === 'council' || raw.kind === 'workforce' ? { kind: raw.kind } : {}) }
}

/**
 * Everyone above `id` in the chain of command: the manager of each team it is a member of, and theirs in turn.
 * The sun (`HUB`) is the top and is not listed. Read from `teams`, so a team being replaced can be left out.
 */
export function leadsAbove(teams: readonly Team[], id: string): Set<string> {
  const out = new Set<string>()
  const todo = [id]
  while (todo.length) {
    const at = todo.pop()!
    for (const t of teams) if (t.lead !== HUB && t.members.includes(at) && !out.has(t.lead)) (out.add(t.lead), todo.push(t.lead))
  }
  return out
}

/**
 * Whether `team` would close a circle of managers: its manager already reports, directly or through other teams,
 * to one of its own members (or is one). `teams` are the other teams, the one with the same id left out.
 */
export function teamLoops(teams: readonly Team[], team: Team): boolean {
  if (team.lead === HUB) return false
  const rest = teams.filter(t => t.id !== team.id)
  const above = leadsAbove(rest, team.lead)
  return team.members.some(m => m === team.lead || above.has(m))
}

/** Two nodes that would be the same agent: the sun is no agent, so it never clashes. */
const sameAgent = (a: GNode, b: GNode) => a.id !== HUB && b.id !== HUB && a.agent === b.agent

/**
 * A stored graph, made whole: what cannot be read is left out, never thrown. It
 * always has its sun; a graph saved before there was one gets it under its agents.
 */
export function cleanGraph(raw: unknown, name = 'My graph'): Graph {
  const o = isObj(raw) ? raw : {}
  const nodes: GNode[] = []
  for (const n of Array.isArray(o.nodes) ? o.nodes : []) {
    const c = cleanNode(n)
    if (c && !nodes.some(m => m.id === c.id || sameAgent(m, c))) nodes.push(c)
  }
  if (!nodes.some(isHub)) {
    if (nodes.length === 0) nodes.push(hubNode(HUB_HOME.x, HUB_HOME.y))
    else {
      const boxes = nodes.map(footprint)
      const mid = (Math.min(...boxes.map(b => b.x0)) + Math.max(...boxes.map(b => b.x1))) / 2
      const at = freeSpot({ version: 1, name: '', nodes, edges: [], loops: {}, teams: [], paths: [] }, mid, Math.max(...boxes.map(b => b.y1)) + 2, HUB_AGENT)
      nodes.push(hubNode(at.x, at.y))
    }
  }
  const ids = new Set(nodes.map(n => n.id))
  const edges: GEdge[] = []
  for (const e of Array.isArray(o.edges) ? o.edges : []) {
    const c = cleanEdge(e)
    if (c && ids.has(c.from) && ids.has(c.to) && c.from !== HUB && !edges.some(d => d.id === c.id || (d.from === c.from && d.to === c.to))) edges.push(c)
  }
  const loops: Record<string, LoopCfg> = {}
  if (isObj(o.loops)) for (const [k, v] of Object.entries(o.loops)) if (/^[a-z0-9+-]{1,2000}$/.test(k)) loops[k] = cleanLoop(v)
  const teams: Team[] = []
  for (const t of Array.isArray(o.teams) ? o.teams : []) {
    const c = cleanTeam(t)
    if (!c || !ids.has(c.lead) || teams.some(u => u.id === c.id)) continue
    const whole = { ...c, members: c.members.filter(m => ids.has(m) && m !== HUB) }
    if (!teamLoops(teams, whole)) teams.push(whole)
  }
  const g: Graph = { version: 1, name: str(o.name, 60) || name, nodes, edges, loops, teams, paths: [] }
  for (const p of Array.isArray(o.paths) ? o.paths : []) {
    const c = cleanPath(p)
    if (c && pathFits(g, c) && !g.paths.some(q => q.id === c.id)) g.paths.push(c)
  }
  if (o.mode === 'auto') g.mode = 'auto'
  const presets = cleanPresets(o.presets)
  if (presets) g.presets = presets
  return g
}

/** Stored presets, made whole: a valid name, agents by name, each on a known model; undefined when none is left. */
function cleanPresets(raw: unknown): Record<string, Record<string, Model>> | undefined {
  if (!isObj(raw)) return undefined
  const out: Record<string, Record<string, Model>> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (Object.keys(out).length >= PRESET_MAX) break
    if (!PRESET_NAME.test(k) || !isObj(v)) continue
    const models: Record<string, Model> = {}
    for (const [agent, m] of Object.entries(v)) if (NAME.test(agent) && isModel(m) && Object.keys(models).length < 60) models[agent] = m
    if (Object.keys(models).length) out[k] = models
  }
  return Object.keys(out).length ? out : undefined
}

/** The quick presets: the model of an agent by its name, and the one for any other agent. */
export const BUILT_IN_PRESETS: readonly { id: string; label: string; models: Record<string, Model>; fallback: Model }[] = [
  { id: 'balanced', label: 'Balanced', fallback: 'sonnet', models: { explorer: 'haiku', verifier: 'haiku', oracle: 'opus', reviewer: 'opus', council: 'opus', 'councillor-haiku': 'haiku', 'councillor-haiku-2': 'haiku', 'councillor-haiku-3': 'haiku' } },
  { id: 'fast', label: 'Fast', fallback: 'haiku', models: { implementer: 'sonnet', oracle: 'sonnet', 'oracle-lite': 'haiku', designer: 'sonnet' } },
  { id: 'max-opus', label: 'Max Opus', fallback: 'opus', models: { explorer: 'sonnet', verifier: 'sonnet' } },
]

/**
 * The name of a team member made for its model: `PREFIX-MODEL`, or `PREFIX-MODEL-N` from 2 when that is taken.
 * `current` is kept when it is already such a name and no one else holds it, so a member is not renamed for nothing.
 */
export function memberName(prefix: string, model: Model, taken: Iterable<string>, current?: string): string {
  const base = `${prefix}-${model}`
  const used = new Set(taken)
  if (current !== undefined) {
    used.delete(current)
    if ((current === base || (current.startsWith(`${base}-`) && /^[2-9]$|^[1-9][0-9]+$/.test(current.slice(base.length + 1)))) && !used.has(current)) return current
  }
  if (!used.has(base)) return base
  let i = 2
  while (used.has(`${base}-${i}`)) i++
  return `${base}-${i}`
}

/** The name of a council seat on `model`: `councillor-MODEL`, or `councillor-MODEL-N` from 2 when that is taken (see `memberName`). */
export const councillorName = (model: Model, taken: Iterable<string>, current?: string): string => memberName('councillor', model, taken, current)

/** The prefixes of names made for a model: a council seat's (`councillor-opus`) and a workforce member's (`implementer-sonnet-2`). */
export const MEMBER_PREFIXES = ['councillor', 'implementer'] as const

/** The prefix of a name `memberName` made (`councillor-opus-2` → `councillor`); undefined for a name someone chose. */
export function memberPrefix(name: string): string | undefined {
  const m = /^([a-z]+)-([a-z]+)(?:-([2-9]|[1-9][0-9]+))?$/.exec(name)
  return m && (MEMBER_PREFIXES as readonly string[]).includes(m[1]!) && isModel(m[2]) ? m[1] : undefined
}

/** The op that puts `models` on the agents of the graph by name (and `fallback` on the rest, when given); one undo step. Unsaved members named for their model (council seats, workforce members) are named for their new model. Undefined when nothing changes. */
export function presetOp(g: Graph, models: Record<string, Model>, fallback?: Model): Op | undefined {
  const ops: Op[] = []
  const names = new Set(g.nodes.filter(n => !isHub(n)).map(n => n.agent))
  for (const n of g.nodes) {
    if (isHub(n) || n.id.startsWith(CHAT_ID)) continue
    const m = models[n.agent] ?? fallback
    if (!m || m === n.model) continue
    const op: Op = { t: 'node', id: n.id, model: m }
    // A draft member named for its model has no file yet, so its name is free to follow its model.
    const prefix = n.kind === 'draft' ? memberPrefix(n.agent) : undefined
    if (prefix && isModel(m)) {
      const name = memberName(prefix, m, names, n.agent)
      if (name !== n.agent) {
        names.delete(n.agent)
        names.add(name)
        op.agent = name
      }
    }
    ops.push(op)
  }
  return ops.length ? { t: 'batch', ops } : undefined
}

/** The models of the graph's agents by name, as a preset keeps them. */
export function modelsOf(g: Graph): Record<string, Model> {
  const out: Record<string, Model> = {}
  for (const n of g.nodes) if (!isHub(n) && !n.id.startsWith(CHAT_ID) && isModel(n.model)) out[n.agent] = n.model
  return out
}

/** An op the canvas posted, checked: only the kinds the canvas makes, with sound fields; else undefined. */
export function validOp(raw: unknown): Op | undefined {
  if (!isObj(raw)) return undefined
  switch (raw.t) {
    case 'add': {
      const node = cleanNode(raw.node)
      return node && { t: 'add', node }
    }
    case 'move': {
      if (!Array.isArray(raw.to) || raw.to.length > 200) return undefined
      const to = raw.to.filter(isObj).filter(m => isId(m.id)).map(m => ({ id: m.id as string, x: int(m.x, 0, MAX_XY, 0), y: int(m.y, 0, MAX_XY, 0) }))
      return to.length ? { t: 'move', to } : undefined
    }
    case 'connect': {
      const edge = cleanEdge(raw.edge)
      return edge && { t: 'connect', edge }
    }
    case 'del': {
      const nodes = Array.isArray(raw.nodes) ? raw.nodes.filter(isId) : []
      const edges = Array.isArray(raw.edges) ? raw.edges.filter(isId) : []
      const paths = Array.isArray(raw.paths) ? raw.paths.filter(isId) : []
      return nodes.length || edges.length || paths.length ? { t: 'del', nodes, edges, ...(paths.length ? { paths } : {}) } : undefined
    }
    case 'path': {
      const path = cleanPath(raw.path)
      return path && { t: 'path', path }
    }
    case 'unpath':
      return isId(raw.id) ? { t: 'unpath', id: raw.id } : undefined
    case 'batch': {
      if (!Array.isArray(raw.ops) || raw.ops.length === 0 || raw.ops.length > 60) return undefined
      const ops: Op[] = []
      for (const o of raw.ops) {
        if (isObj(o) && (o.t === 'batch' || o.t === 'undo' || o.t === 'redo' || o.t === 'cmd')) return undefined
        const v = validOp(o)
        if (!v) return undefined
        ops.push(v)
      }
      return { t: 'batch', ops }
    }
    case 'edge':
      return isId(raw.id) ? { t: 'edge', id: raw.id, ...(typeof raw.text === 'string' ? { text: raw.text.slice(0, 2000) } : {}), ...(raw.reverse === true ? { reverse: true } : {}) } : undefined
    case 'undo':
    case 'redo':
      return { t: raw.t }
    case 'cmd':
      return typeof raw.cmd === 'string' && (CMDS as readonly string[]).includes(raw.cmd) ? { t: 'cmd', cmd: raw.cmd as Cmd } : undefined
    default:
      return undefined
  }
}

// ---------------------------------------------------------------- applying ops

const without = <T extends { id: string }>(list: T[], ids: Set<string>) => list.filter(x => !ids.has(x.id))

/** The graph after `op`. Never changes `g`; an op that does not fit leaves the graph as it was (the same object). */
export function applyOp(g: Graph, op: Op): Graph {
  switch (op.t) {
    case 'add': {
      if (g.nodes.some(n => n.id === op.node.id || sameAgent(n, op.node))) return g
      return { ...g, nodes: [...g.nodes, op.node] }
    }
    case 'move': {
      let changed = false
      const nodes = g.nodes.map(n => {
        const m = op.to.find(t => t.id === n.id)
        if (!m || (m.x === n.x && m.y === n.y)) return n
        changed = true
        return { ...n, x: m.x, y: m.y }
      })
      return changed ? { ...g, nodes } : g
    }
    case 'connect': {
      const { edge } = op
      const has = (id: string) => g.nodes.some(n => n.id === id)
      if (edge.from === HUB || !has(edge.from) || !has(edge.to) || g.edges.some(e => e.id === edge.id || (e.from === edge.from && e.to === edge.to))) return g
      return { ...g, edges: [...g.edges, edge] }
    }
    case 'del': {
      const gone = new Set(op.nodes.filter(id => id !== HUB && g.nodes.some(n => n.id === id)))
      const edgesGone = new Set(g.edges.filter(e => op.edges.includes(e.id) || gone.has(e.from) || gone.has(e.to)).map(e => e.id))
      const teamsGone = new Set(op.teams ?? [])
      const pathsGone = new Set(op.paths ?? [])
      if (!gone.size && !edgesGone.size && !g.teams.some(t => teamsGone.has(t.id)) && !g.paths.some(p => pathsGone.has(p.id))) return g
      const loops: Record<string, LoopCfg> = {}
      for (const [k, v] of Object.entries(g.loops)) if (!k.split('+').some(id => edgesGone.has(id))) loops[k] = v
      const teams = g.teams
        .filter(t => !teamsGone.has(t.id) && !gone.has(t.lead))
        .map(t => (t.members.some(m => gone.has(m)) ? { ...t, members: t.members.filter(m => !gone.has(m)) } : t))
        .filter(t => t.members.length > 0)
      const left = { ...g, nodes: without(g.nodes, gone), edges: without(g.edges, edgesGone), loops, teams }
      return { ...left, paths: g.paths.filter(p => !pathsGone.has(p.id) && pathFits(left, p)) }
    }
    case 'put': {
      const nodes = [...g.nodes, ...op.nodes.filter(n => !g.nodes.some(m => m.id === n.id || sameAgent(m, n)))]
      const ids = new Set(nodes.map(n => n.id))
      const edges = [...g.edges, ...op.edges.filter(e => e.from !== HUB && ids.has(e.from) && ids.has(e.to) && !g.edges.some(d => d.id === e.id || (d.from === e.from && d.to === e.to)))]
      const teams = g.teams.filter(t => !op.teams.some(u => u.id === t.id))
      for (const t of op.teams) if (!teamLoops(teams, t)) teams.push(t)
      const next = { ...g, nodes, edges, teams, loops: { ...g.loops, ...op.loops } }
      const more = (op.paths ?? []).filter(p => pathFits(next, p))
      return { ...next, paths: [...g.paths.filter(p => !more.some(q => q.id === p.id)), ...more] }
    }
    case 'edge': {
      const e = g.edges.find(d => d.id === op.id)
      if (!e) return g
      const next = { ...e }
      if (op.text !== undefined) next.text = op.text
      if (op.reverse) {
        if (e.to === HUB || (e.from !== e.to && g.edges.some(d => d.from === e.to && d.to === e.from))) return g
        // A path goes along its edges in order, so an edge on a path keeps its way.
        if (e.from !== e.to && g.paths.some(p => pathEdges(g, p).includes(e.id))) return g
        next.from = e.to
        next.to = e.from
      }
      if (next.text === e.text && next.from === e.from) return g
      return { ...g, edges: g.edges.map(d => (d.id === op.id ? next : d)) }
    }
    case 'node': {
      const n = g.nodes.find(m => m.id === op.id)
      if (!n || n.id === HUB) return g
      if (op.agent !== undefined && op.agent !== n.agent && g.nodes.some(m => m.id !== HUB && m.agent === op.agent)) return g
      const next: GNode = { ...n }
      if (op.agent !== undefined) next.agent = op.agent
      if (op.model !== undefined) next.model = op.model
      if (op.kind !== undefined) next.kind = op.kind
      if (op.warn !== undefined) {
        if (op.warn) next.warn = true
        else delete next.warn
      }
      // Its place in the team: an empty value takes the setting away.
      if (op.group !== undefined) {
        if (GROUP.test(op.group)) next.group = op.group
        else delete next.group
      }
      if (op.pool !== undefined) {
        if (Number.isInteger(op.pool) && op.pool >= 2 && op.pool <= POOL_MAX) next.pool = op.pool
        else delete next.pool
      }
      if (op.up !== undefined) {
        if (NAME.test(op.up) && op.up !== next.agent) next.up = op.up
        else delete next.up
      }
      if (op.when !== undefined) {
        const when = op.when.replace(/\s+/g, ' ').trim().slice(0, WHEN_MAX)
        if (when) next.when = when
        else delete next.when
      }
      if (JSON.stringify(next) === JSON.stringify(n)) return g
      // A renamed agent keeps the agents that send their work up to it.
      const renamed = next.agent !== n.agent
      return { ...g, nodes: g.nodes.map(m => (m.id === op.id ? next : renamed && m.up === n.agent ? { ...m, up: next.agent } : m)) }
    }
    case 'loop': {
      const old = g.loops[op.key]
      if (op.cfg === null) {
        if (!old) return g
        const { [op.key]: _, ...rest } = g.loops
        return { ...g, loops: rest }
      }
      if (old && JSON.stringify(old) === JSON.stringify(op.cfg)) return g
      return { ...g, loops: { ...g.loops, [op.key]: op.cfg } }
    }
    case 'team': {
      if (op.team.members.includes(HUB) || teamLoops(g.teams, op.team)) return g
      const old = g.teams.find(t => t.id === op.team.id)
      if (old && JSON.stringify(old) === JSON.stringify(op.team)) return g
      return { ...g, teams: old ? g.teams.map(t => (t.id === op.team.id ? op.team : t)) : [...g.teams, op.team] }
    }
    case 'unteam':
      return g.teams.some(t => t.id === op.id) ? { ...g, teams: g.teams.filter(t => t.id !== op.id) } : g
    case 'path': {
      if (!pathFits(g, op.path)) return g
      const old = g.paths.find(p => p.id === op.path.id)
      if (old && JSON.stringify(old) === JSON.stringify(op.path)) return g
      return { ...g, paths: old ? g.paths.map(p => (p.id === op.path.id ? op.path : p)) : [...g.paths, op.path] }
    }
    case 'unpath':
      return g.paths.some(p => p.id === op.id) ? { ...g, paths: g.paths.filter(p => p.id !== op.id) } : g
    case 'name':
      return op.name === g.name ? g : { ...g, name: op.name }
    case 'mode': {
      if (!(EXEC_MODES as readonly string[]).includes(op.mode) || op.mode === (g.mode ?? 'ask')) return g
      const { mode: _, ...rest } = g
      return op.mode === 'auto' ? { ...rest, mode: 'auto' } : rest
    }
    case 'preset': {
      const name = presetName(op.name)
      const old = g.presets?.[name]
      if (!name) return g
      if (op.models === null) {
        if (!old) return g
        const { [name]: _, ...rest } = g.presets!
        const { presets: __, ...bare } = g
        return Object.keys(rest).length ? { ...bare, presets: rest } : bare
      }
      const models = cleanPresets({ [name]: op.models })?.[name]
      if (!models || (old && JSON.stringify(old) === JSON.stringify(models))) return g
      if (!old && Object.keys(g.presets ?? {}).length >= PRESET_MAX) return g
      return { ...g, presets: { ...g.presets, [name]: models } }
    }
    case 'batch':
      return op.ops.reduce(applyOp, g)
    default:
      return g
  }
}

/** The op that takes `op` back, from the graph it was applied to; undefined when `op` changes nothing. */
export function invertOp(g: Graph, op: Op): Op | undefined {
  const after = applyOp(g, op)
  if (after === g) return undefined
  switch (op.t) {
    case 'add':
      return { t: 'del', nodes: [op.node.id], edges: [] }
    case 'move':
      return { t: 'move', to: op.to.flatMap(m => g.nodes.filter(n => n.id === m.id).map(n => ({ id: n.id, x: n.x, y: n.y }))) }
    case 'connect':
      return { t: 'del', nodes: [], edges: [op.edge.id] }
    case 'del': {
      const keptNodes = new Set(after.nodes.map(n => n.id))
      const keptEdges = new Set(after.edges.map(e => e.id))
      const loops: Record<string, LoopCfg> = {}
      for (const [k, v] of Object.entries(g.loops)) if (!(k in after.loops)) loops[k] = v
      const teams = g.teams.filter(t => JSON.stringify(t) !== JSON.stringify(after.teams.find(u => u.id === t.id)))
      const paths = g.paths.filter(p => !after.paths.some(q => q.id === p.id))
      return { t: 'put', nodes: g.nodes.filter(n => !keptNodes.has(n.id)), edges: g.edges.filter(e => !keptEdges.has(e.id)), teams, loops, paths }
    }
    case 'edge': {
      const e = g.edges.find(d => d.id === op.id)!
      return { t: 'edge', id: op.id, ...(op.text !== undefined ? { text: e.text } : {}), ...(op.reverse ? { reverse: true } : {}) }
    }
    case 'node': {
      const n = g.nodes.find(m => m.id === op.id)!
      return { t: 'node', id: op.id, agent: n.agent, model: n.model, kind: n.kind, warn: n.warn === true, group: n.group ?? '', pool: n.pool ?? 0, up: n.up ?? '', when: n.when ?? '' }
    }
    case 'loop':
      return { t: 'loop', key: op.key, cfg: g.loops[op.key] ?? null }
    case 'team': {
      const old = g.teams.find(t => t.id === op.team.id)
      return old ? { t: 'team', team: old } : { t: 'unteam', id: op.team.id }
    }
    case 'unteam':
      return { t: 'team', team: g.teams.find(t => t.id === op.id)! }
    case 'path': {
      const old = g.paths.find(p => p.id === op.path.id)
      return old ? { t: 'path', path: old } : { t: 'unpath', id: op.path.id }
    }
    case 'unpath':
      return { t: 'path', path: g.paths.find(p => p.id === op.id)! }
    case 'name':
      return { t: 'name', name: g.name }
    case 'mode':
      return { t: 'mode', mode: g.mode ?? 'ask' }
    case 'preset':
      return { t: 'preset', name: op.name, models: g.presets?.[presetName(op.name)] ?? null }
    case 'put':
      return { t: 'del', nodes: op.nodes.map(n => n.id), edges: op.edges.map(e => e.id), paths: (op.paths ?? []).filter(p => !g.paths.some(q => q.id === p.id)).map(p => p.id) }
    case 'batch': {
      const back: Op[] = []
      let cur = g
      for (const o of op.ops) {
        const inv = invertOp(cur, o)
        if (inv) back.unshift(inv)
        cur = applyOp(cur, o)
      }
      return { t: 'batch', ops: back }
    }
    default:
      return undefined
  }
}

// ---------------------------------------------------------------- loops

/** The key a loop's settings are kept under: the sorted ids of its edges. */
export const cycleKey = (edgeIds: string[]) => [...edgeIds].sort().join('+')

/**
 * Every simple cycle of the graph (at most 64), numbered by their earliest edge.
 * A cycle of one agent is a work loop; a longer one is a review loop. Its
 * worker is the one its settings name, else the source of its earliest edge;
 * `nodes` starts at the worker and follows the edges around.
 */
export function cycles(g: Graph): Cycle[] {
  const index = new Map(g.nodes.map((n, i) => [n.id, i]))
  const order = new Map(g.edges.map((e, i) => [e.id, i]))
  const out = new Map<string, GEdge[]>()
  for (const e of g.edges) out.set(e.from, [...(out.get(e.from) ?? []), e])
  const found: GEdge[][] = []
  let steps = 0
  for (const s of g.nodes) {
    const si = index.get(s.id)!
    const path: GEdge[] = []
    const on = new Set<string>([s.id])
    const walk = (at: string) => {
      for (const e of out.get(at) ?? []) {
        if (found.length >= 64 || ++steps > 20000) return
        const ti = index.get(e.to)
        if (ti === undefined || ti < si) continue
        if (e.to === s.id) found.push([...path, e])
        else if (!on.has(e.to)) {
          on.add(e.to)
          path.push(e)
          walk(e.to)
          path.pop()
          on.delete(e.to)
        }
      }
    }
    walk(s.id)
  }
  const first = (c: GEdge[]) => Math.min(...c.map(e => order.get(e.id)!))
  found.sort((a, b) => first(a) - first(b))
  return found.map((c, i) => {
    const key = cycleKey(c.map(e => e.id))
    const named = g.loops[key]?.worker
    const earliest = c.reduce((a, b) => (order.get(a.id)! <= order.get(b.id)! ? a : b))
    const worker = named && c.some(e => e.from === named) ? named : earliest.from
    const start = c.findIndex(e => e.from === worker)
    const turned = [...c.slice(start), ...c.slice(0, start)]
    return { key, nodes: turned.map(e => e.from), edges: turned.map(e => e.id), worker, n: i + 1 }
  })
}

// ---------------------------------------------------------------- placing and hitting

/** A rectangle of graph cells, `x1` and `y1` not in it: where a node has to fit whole. */
export type Area = { x0: number; y0: number; x1: number; y1: number }

/** Whether two footprints are too close: they touch, or they are less than the gap apart (2 columns, 1 row). */
export const clash = (a: Area, b: Area) => b.x0 < a.x1 + 2 && a.x0 < b.x1 + 2 && b.y0 < a.y1 + 1 && a.y0 < b.y1 + 1

const overlaps = (g: Graph, b: Area, skip?: string) => g.nodes.some(n => n.id !== skip && clash(footprint(n), b))

/**
 * The nearest shift (dx, dy) to (dx0, dy0), rings outward a cell at a time, that sets all of `moving` down whole: every
 * member's footprint clear of every other node of `g` by the gap and inside `area` when one is given, and the members
 * still the same distances from each other. It looks `near` rings out (a ring is a cell down and two across): beside
 * the place, not anywhere in the area. null when there is no such place: nothing is moved then.
 */
export function freeShift(g: Graph, moving: GNode[], dx0: number, dy0: number, area?: Area, near = 12): { dx: number; dy: number } | null {
  const ids = new Set(moving.map(n => n.id))
  const others = g.nodes.filter(n => !ids.has(n.id)).map(footprint)
  const fits = (dx: number, dy: number) =>
    moving.every(n => {
      const x = n.x + dx
      const y = n.y + dy
      if (x < MIN_X || y < MIN_Y || x > MAX_XY || y > MAX_XY) return false
      const f = footprint({ ...n, x, y })
      if (f.x0 < 0 || f.x1 > MAX_XY + 1 || f.y1 > MAX_XY + 1) return false
      if (area && (f.x0 < area.x0 || f.y0 < area.y0 || f.x1 > area.x1 || f.y1 > area.y1)) return false
      return !others.some(o => clash(o, f))
    })
  const x0 = Math.round(dx0)
  const y0 = Math.round(dy0)
  for (let ring = 0; ring <= near; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring * 2; dx <= ring * 2; dx++) {
        if (Math.max(Math.abs(dy), Math.ceil(Math.abs(dx) / 2)) !== ring) continue
        if (fits(x0 + dx, y0 + dy)) return { dx: x0 + dx, dy: y0 + dy }
      }
    }
  }
  return null
}

/**
 * The free place nearest (x, y) for a node of `agent`, rings outward a cell at a
 * time; inside `area` when one is given, so a node lands where it is seen whole.
 * Where there is none it is (x, y) kept inside, even if that is on another node.
 */
export function freeSpot(g: Graph, x: number, y: number, agent: string, area?: Area, skip?: string): { x: number; y: number } {
  const { l, r } = reach(labelOf({ id: '', agent }))
  // The sun takes a row more above and below than a planet does (see `footprint`).
  const up = labelOf({ id: '', agent }) === HUB_NAME ? 1 : 0
  const lx = Math.max(MIN_X, -l, (area?.x0 ?? 0) - l)
  const ly = Math.max(MIN_Y, (area?.y0 ?? MIN_Y) + up)
  const hx = Math.max(lx, Math.min(MAX_XY, area ? area.x1 - r : MAX_XY))
  const hy = Math.max(ly, Math.min(MAX_XY, area ? area.y1 - NODE_ROWS - up : MAX_XY))
  const cx = Math.max(lx, Math.min(hx, Math.round(x)))
  const cy = Math.max(ly, Math.min(hy, Math.round(y)))
  for (let ring = 0; ring < 60; ring++) {
    for (let dy = -ring; dy <= ring; dy++) {
      for (let dx = -ring * 2; dx <= ring * 2; dx++) {
        if (Math.max(Math.abs(dy), Math.ceil(Math.abs(dx) / 2)) !== ring) continue
        const px = cx + dx
        const py = cy + dy
        if (px < lx || py < ly || px > hx || py > hy) continue
        if (!overlaps(g, { x0: px + l, x1: px + r, y0: py - up, y1: py + NODE_ROWS + up }, skip)) return { x: px, y: py }
      }
    }
  }
  return { x: cx, y: cy }
}

/** How far apart the two planets of a pair are drawn, in pixels, centre to centre: the ring's width. */
export const PAIR_SPAN = 128

/** The cells a pair's ring takes: the circle through both planets' centres, centred between them, as a box. */
export function pairBox(a: { x: number; y: number }, b: { x: number; y: number }): Area {
  const A = centreOf(a)
  const B = centreOf(b)
  const mx = ((A.x + B.x) / 2) * CELL_W
  const my = ((A.y + B.y) / 2) * CELL_H
  const r = Math.hypot((B.x - A.x) * CELL_W, (B.y - A.y) * CELL_H) / 2
  return { x0: Math.floor((mx - r) / CELL_W), x1: Math.ceil((mx + r) / CELL_W), y0: Math.floor((my - r) / CELL_H), y1: Math.ceil((my + r) / CELL_H) }
}

/**
 * Where a verifier's planet goes to be a pair with `impl`: opposite it on one ring, `PAIR_SPAN` away, so the two read as
 * going round together. It tries the sides first, then below and above, then the corners, then a wider ring; a place
 * counts when the planet's footprint is clear of the implementer and every other node of `g` by the gap, the whole ring
 * is clear of them too (and of `avoid`, the rings drawn already), and all of it is on the canvas. null when there is none:
 * the lines are then drawn straight.
 */
export function pairSpot(g: Graph, impl: GNode, agent: string, avoid: Area[] = []): { x: number; y: number } | null {
  const others = g.nodes.filter(n => n.id !== impl.id).map(footprint)
  const own = footprint(impl)
  const meets = (p: Area, q: Area) => p.x0 < q.x1 && q.x0 < p.x1 && p.y0 < q.y1 && q.y0 < p.y1
  for (const span of [PAIR_SPAN, PAIR_SPAN * 1.3]) {
    for (const turn of [0, 4, 2, 6, 1, 3, 5, 7]) {
      const a = (turn * Math.PI) / 4
      const x = impl.x + Math.round((span * Math.cos(a)) / CELL_W)
      const y = impl.y + Math.round((span * Math.sin(a)) / CELL_H)
      if (x < MIN_X || y < MIN_Y || x > MAX_XY || y > MAX_XY) continue
      const there = { id: '', agent, x, y }
      const f = footprint(there)
      const ring = pairBox(impl, there)
      if (f.x0 < 0 || f.x1 > MAX_XY + 1 || f.y1 > MAX_XY + 1 || ring.x0 < 0 || ring.y0 < 0 || ring.x1 > MAX_XY + 1 || ring.y1 > MAX_XY + 1) continue
      if (clash(own, f) || others.some(o => clash(o, f) || meets(o, ring)) || avoid.some(o => meets(o, ring) || meets(o, f))) continue
      return { x, y }
    }
  }
  return null
}

/** What of a node is at a point: its out-port (the right of its rim), its planet, or its name and model. */
export type Part = 'port' | 'planet' | 'label'

/**
 * The node at the graph point (fx, fy), in cells with their fractions, and the
 * part of it there; the one drawn last first. The planet answers a little past
 * its rim, the port is the right of its rim (the sun has none), and the labels
 * answer across their text.
 */
export function nodeAt(g: Graph, fx: number, fy: number): { node: GNode; part: Part } | undefined {
  for (let i = g.nodes.length - 1; i >= 0; i--) {
    const n = g.nodes[i]!
    const c = centreOf(n)
    const dx = (fx - c.x) * CELL_W
    const dy = (fy - c.y) * CELL_H
    const r = nodeRadius(g, n)
    const d = Math.hypot(dx, dy)
    if (n.id !== HUB && dx > 0 && Math.abs(dy) <= dx && d > r - 3 && d <= r + 7) return { node: n, part: 'port' }
    if (d <= r + 2) return { node: n, part: 'planet' }
    // A crowded council's seats are drawn without names, so there is no name to hit.
    if ((seatsOf(g).get(n.id) ?? 0) > SEAT_NAMES_MAX) continue
    const rows = n.id === HUB ? 1 : 2
    const half = Math.max(labelOf(n).length, n.id === HUB ? 0 : n.model.length) / 2
    const top = labelTop(n)
    if (fy >= top && fy < top + rows && Math.abs(fx - c.x) <= half) return { node: n, part: 'label' }
  }
  return undefined
}

/** `agent-N` with the smallest N no node and no agent file has. */
export function nextAgentName(g: Graph, taken: readonly string[]): string {
  const used = new Set([...g.nodes.map(n => n.agent), ...taken])
  let i = 1
  while (used.has(`agent-${i}`)) i++
  return `agent-${i}`
}

/** A file name for a graph called `name`, not one of `taken`. */
export function slugOf(name: string, taken: readonly string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'graph'
  let slug = base
  for (let i = 2; taken.includes(slug); i++) slug = `${base}-${i}`
  return slug
}

/** The nodes whose planets meet the rectangle of cells from (x0, y0) to (x1, y1), those cells included. */
export function inRect(g: Graph, x0: number, y0: number, x1: number, y1: number): string[] {
  const [l, r] = x0 <= x1 ? [x0, x1 + 1] : [x1, x0 + 1]
  const [t, b] = y0 <= y1 ? [y0, y1 + 1] : [y1, y0 + 1]
  return g.nodes
    .filter(n => {
      const c = centreOf(n)
      const rx = nodeRadius(g, n) / CELL_W
      const ry = nodeRadius(g, n) / CELL_H
      return c.x - rx < r && c.x + rx > l && c.y - ry < b && c.y + ry > t
    })
    .map(n => n.id)
}

// ---------------------------------------------------------------- a manager and its team

/**
 * The planets that move when `ids` do: each of them and, with one that manages a
 * team, the team's members, and theirs in turn. The sun brings no one: what it
 * manages stays where it is.
 */
export function withTeams(g: Graph, ids: readonly string[]): string[] {
  const out = [...new Set(ids)]
  for (let i = 0; i < out.length; i++) {
    const id = out[i]!
    if (id === HUB) continue
    for (const t of g.teams) if (t.lead === id) for (const m of t.members) if (!out.includes(m)) out.push(m)
  }
  return out
}

/** The team `id` manages, if any: its manager is that agent. The sun manages the teams the main chat runs itself, which are not any agent's. */
export function teamLedBy(g: Graph, id: string): Team | undefined {
  return id === HUB ? undefined : g.teams.find(t => t.lead === id)
}

/**
 * The agents that belong to a team of a manager that is an agent (a VP), the sun's own teams left out: whoever the
 * main chat, the Chief of Staff, hands work to is the VP, never one of these. A member of a team the sun manages is not in it.
 */
export function ownedByVp(g: Graph): Set<string> {
  const out = new Set<string>()
  for (const t of g.teams) if (t.lead !== HUB) for (const m of t.members) out.add(m)
  return out
}

/** What one manager (a VP) runs: its own view of the graph, down to the last nested team. */
export type SubGraph = {
  lead: string
  /** The teams it manages and, below them, the teams its members manage in turn; the manager's own first. */
  teams: Team[]
  /** Everyone under it, nested teams included, the manager not in it. */
  members: string[]
  /** The members that manage a team of their own (sub-VPs). */
  subLeads: string[]
  /** The lines that run between the manager and everyone under it, or inside the team. */
  edges: GEdge[]
  /** The loops (cycle keys) whose agents are all in the team, the manager counted. */
  loops: string[]
  /** The paths whose agents are all in the team, the manager counted. */
  paths: Path[]
}

/** The graph as the VP `leadId` runs it: only its own team, its nested teams and what is drawn inside them. */
export function subGraphOf(g: Graph, leadId: string): SubGraph {
  const teams: Team[] = []
  const members: string[] = []
  const todo = [leadId]
  const seen = new Set<string>()
  while (todo.length) {
    const at = todo.shift()!
    if (at === HUB || seen.has(at)) continue
    seen.add(at)
    for (const t of g.teams) {
      if (t.lead !== at || teams.some(u => u.id === t.id)) continue
      teams.push(t)
      for (const m of t.members) if (m !== leadId && !members.includes(m)) (members.push(m), todo.push(m))
    }
  }
  const inside = new Set([leadId, ...members])
  const edges = g.edges.filter(e => inside.has(e.from) && inside.has(e.to))
  const edgeIds = new Set(edges.map(e => e.id))
  const loops = cycles(g)
    .filter(c => c.edges.every(id => edgeIds.has(id)))
    .map(c => c.key)
  return {
    lead: leadId,
    teams,
    members,
    subLeads: members.filter(m => teams.some(t => t.lead === m)),
    edges,
    loops,
    paths: g.paths.filter(p => p.nodes.every(id => inside.has(id))),
  }
}

/** How far from its manager a team's members circle it, in pixels: 128 at least, wider for a large team so their names stay apart. */
export const orbitR = (members: number) => Math.max(128, 24 * members)

/** A team's members that are on the canvas, when a planet of the canvas manages it; none for a team the sun manages. */
const orbiting = (g: Graph, team: Team): { lead: GNode; members: GNode[] } | undefined => {
  const lead = g.nodes.find(n => n.id === team.lead)
  if (!lead || isHub(lead)) return undefined
  const members = team.members.flatMap(id => g.nodes.filter(n => n.id === id && !isHub(n)))
  return members.length > 0 ? { lead, members } : undefined
}

/**
 * Where a team's members go to circle their manager: evenly round it, `orbitR`
 * from it, the first on the side away from the sun; an even number is turned
 * half a step, so none sits between the manager and the sun. Each lands on the
 * free place nearest its own. Empty for a team the sun manages. A council's seats do not circle: they sit in
 * the tiers of a Roman senate round the manager (`senateOffsets`), on the side away from the sun.
 */
export function orbitSpots(g: Graph, team: Team): { id: string; x: number; y: number }[] {
  const o = orbiting(g, team)
  if (!o) return []
  const { lead, members } = o
  const sun = g.nodes.find(isHub)
  const away = sun && (sun.x !== lead.x || sun.y !== lead.y) ? Math.atan2((lead.y - sun.y) * CELL_H, (lead.x - sun.x) * CELL_W) : Math.PI / 2
  if (team.kind === 'council') return senateSpots(g, lead, members.filter(n => n.id !== lead.id), away)
  const r = orbitR(members.length)
  const turn = members.length % 2 === 0 ? Math.PI / members.length : 0
  let placed: Graph = { ...g, nodes: g.nodes.filter(n => !members.includes(n)) }
  return members.map((n, i) => {
    const a = away + turn + (2 * Math.PI * i) / members.length
    const at = freeSpot(placed, lead.x + (r * Math.cos(a)) / CELL_W, lead.y + (r * Math.sin(a)) / CELL_H, n.agent)
    placed = { ...placed, nodes: [...placed.nodes, { ...n, ...at }] }
    return { id: n.id, ...at }
  })
}

/** How many tiers a council of `count` seats sits in: one for up to 6, two for up to 15, three beyond. */
export const senateTiers = (count: number) => (count <= 6 ? 1 : count <= 15 ? 2 : 3)
/** The arc a senate's tiers span, in radians: a horseshoe, 200 degrees, open on the side towards the sun. */
const SENATE_SPAN = (Math.PI * 10) / 9
/** How far the first tier is from the manager, in pixels: clear of the manager's name under it. */
const SENATE_R0 = 100
/** Half of the manager's name box under it, and the rows it takes, in pixels from the manager's centre. */
const SENATE_NAME = { half: 8 * CELL_W, top: CELL_H * 1.5, bottom: CELL_H * 3.5 }
/** A whole number of cells for `v` pixels that is the same size for `-v`, so a senate mirrors itself. */
const cellsOf = (v: number, cell: number) => Math.sign(v) * Math.round(Math.abs(v) / cell)

/**
 * Where `count` seats sit round a manager, as whole cells across and down from it, in the tiers of a Roman senate:
 * curved rows round the manager, spread over a horseshoe centred on the direction `facing` (radians, 0 to the right,
 * a quarter turn down), the first tier close in and the next ones behind it, a seat's size from the row before. The
 * rows are mirrored about the line `facing` points along, seats of a row evenly apart, the first on the left of that
 * line, each a seat's width and a little more from the next in the pixels the cells make, and none on the manager's name.
 */
export function senateOffsets(count: number, facing: number): { dx: number; dy: number }[] {
  if (count < 1) return []
  const r = seatRadius(count)
  const tiers = senateTiers(count)
  let out: { dx: number; dy: number }[] = []
  for (let extra = 0; extra < 60; extra++) {
    const gap = 2 * r + 8 + 2 * extra
    const radii = Array.from({ length: tiers }, (_, t) => SENATE_R0 + 3 * extra + t * (2 * r + 12 + extra))
    const weight = radii.reduce((a, b) => a + b, 0)
    // Each tier takes seats as its length does; what the rounding leaves goes to the outer tiers first.
    const per = radii.map(v => Math.floor((count * v) / weight))
    for (let left = count - per.reduce((a, b) => a + b, 0), t = tiers - 1; left > 0; left--, t = (t + tiers - 1) % tiers) per[t]!++
    out = radii.flatMap((R, t) => {
      const m = per[t]!
      const step = m > 1 ? Math.min(SENATE_SPAN / (m - 1), (1.5 * gap) / R) : 0
      return Array.from({ length: m }, (_, i) => {
        const a = facing - (i - (m - 1) / 2) * step
        return { dx: cellsOf(R * Math.cos(a), CELL_W), dy: cellsOf(R * Math.sin(a), CELL_H) }
      })
    })
    const px = out.map(o => ({ x: o.dx * CELL_W, y: o.dy * CELL_H }))
    const apart = px.every((a, i) => px.every((b, j) => j <= i || Math.hypot(a.x - b.x, a.y - b.y) >= 2 * r + 3))
    // Clear of the manager's name: the box under its planet, a seat's width out on every side.
    const name = px.every(a => !(Math.abs(a.x) < SENATE_NAME.half + r + 2 && a.y > SENATE_NAME.top - r - 2 && a.y < SENATE_NAME.bottom + r + 2))
    if (apart && name) break
  }
  return out
}

/**
 * The places of a council's seats round `lead`: the tiers of a Roman senate on the side `away` (radians) points to, taken
 * to the nearest side of the four, so the rows are the same on both hands. Where that side has no room (the edge of the
 * view, another planet) the next of the four is tried. The seats are given their places in order, the first at the left.
 */
function senateSpots(g: Graph, lead: GNode, seats: GNode[], away: number): { id: string; x: number; y: number }[] {
  if (seats.length === 0) return []
  const ids = new Set(seats.map(n => n.id))
  const others = g.nodes.filter(n => n.id !== lead.id && !ids.has(n.id)).map(footprint)
  const quarter = Math.PI / 2
  const first = Math.round(away / quarter)
  const tries = [0, 1, -1, 2].map(k => (first + k) * quarter)
  const place = (facing: number) => senateOffsets(seats.length, facing).map(o => ({ x: lead.x + o.dx, y: lead.y + o.dy }))
  const fits = (spots: { x: number; y: number }[]) =>
    spots.every(p => p.x >= MIN_X && p.y >= MIN_Y && p.x <= MAX_XY && p.y <= MAX_XY && !others.some(f => clash(f, { x0: p.x, x1: p.x + 1, y0: p.y, y1: p.y + 2 })))
  const spots = tries.map(place).find(fits) ?? place(tries[0]!).map(p => ({ x: Math.min(MAX_XY, Math.max(MIN_X, p.x)), y: Math.min(MAX_XY, Math.max(MIN_Y, p.y)) }))
  return seats.map((n, i) => ({ id: n.id, ...spots[i]! }))
}

/**
 * How far a team's members are from their manager, in pixels: the least, the
 * most and the mean of them. Undefined for a team the sun manages.
 */
export function orbitOf(g: Graph, team: Team): { lead: GNode; min: number; max: number; mean: number } | undefined {
  const o = orbiting(g, team)
  if (!o) return undefined
  const far = o.members.map(n => Math.hypot((n.x - o.lead.x) * CELL_W, (n.y - o.lead.y) * CELL_H))
  return { lead: o.lead, min: Math.min(...far), max: Math.max(...far), mean: far.reduce((a, b) => a + b, 0) / far.length }
}

/**
 * True when a team's members circle their manager: each about as far from it as the others, and none far off or on top of
 * it. A council's seats are in its senate when none is nearer than the first tier allows or far past its last.
 */
export function isInOrbit(g: Graph, team: Team): boolean {
  const o = orbitOf(g, team)
  if (!o) return true
  if (team.kind === 'council') {
    const seats = team.members.filter(id => id !== team.lead && g.nodes.some(n => n.id === id)).length
    const tiers = senateTiers(seats)
    const last = SENATE_R0 + (tiers - 1) * (2 * seatRadius(seats) + 12)
    return o.min >= SENATE_R0 * 0.6 && o.max <= last * 1.8 + 60
  }
  const r = orbitR(team.members.length)
  return o.max <= o.min * 1.35 && o.min >= r * 0.6 && o.max <= r * 1.8
}

// ---------------------------------------------------------------- drawing a disc

/**
 * A disc of radius `r` pixels as plain boxes, each centred on the disc. Off the
 * terminal a bordered box keeps the surface's own padding, so a small round one
 * grows past its size, and a disc is drawn without borders. Box `i` of `k`
 * reaches across the disc as far as the circle does at `i` steps of a quarter
 * turn, and up and down as far as it does at `i + 1`: their union is a
 * staircase about the circle. The circle is drawn in a little, so its corners
 * stand out of it as far as its inner corners fall in. `w` and `h` are each
 * box's full width and height in pixels, the widest first.
 */
export function discBoxes(r: number, k = r < 2 ? 1 : Math.max(2, Math.min(12, Math.round(r / 2.2)))): { w: number; h: number }[] {
  if (!(r > 0)) return []
  const step = Math.PI / 2 / k
  const out = Math.hypot(Math.cos(Math.PI / 4 - step / 2), Math.sin(Math.PI / 4 + step / 2)) - 1
  const R = r * (1 - out / 2)
  return Array.from({ length: k }, (_, i) => ({ w: 2 * R * Math.cos(i * step), h: 2 * R * Math.sin((i + 1) * step) }))
}
// ---- end of core ----

// The canvas: round planets with their names under them, the sun, thin straight
// lines with open arrowheads, and loops, drawn by this Client in the desktop
// app's pixels (a cell of its code font is about 7.8 by 16), and the gestures
// that change them. What is drawn is what is hit: the same numbers answer the
// pointer. Every change is an op, applied here at once and kept in an outbox
// until the hooks module says it has it (`ack`); the whole outbox goes with
// every post, so a post that is replaced or lost costs nothing. Nothing here
// waits on the hooks module.
//
// A click on a planet picks it and starts a path from it: each agent clicked
// next is a step, and Enter (or a click on the newest step) saves the path as
// one batch, with the lines it needs. A right-click, the i key or a press held
// still opens the details of what is under it.

/** What the hooks module hands the canvas. */
export type CanvasProps = {
  graph: Graph
  /** The newest op, and the newest gesture line, the hooks module has from this instance. */
  ack: { nonce: string; seq: number; log?: number }
  /** Agent names that have a file already, so a new agent's name is free. */
  taken: string[]
  /** A node the hooks module wants selected (a new one from "+ Agent"), with a counter. */
  pick: { id: string; n: number }
  /** Nodes in a run that has not ended. */
  running: string[]
  /** The open graph: another one is fitted to the view afresh. */
  slug?: string
  /**
   * False where the engine takes only whole cells (before 2.1.331): the canvas
   * then draws its planets, lines and glows in whole cells, without fractions,
   * blur or translucent colours. The hit-testing is the same either way.
   */
  fine?: boolean
  /** Runs across the session: agents at work, runs that wait on you, and dollars spent of the limit (0: none). */
  activity?: { working: number; attention: number; spent: number; limit: number; tokensIn?: number; tokensOut?: number }
  /** What each agent has spent, in dollars, by node id. */
  cost?: Record<string, number>
  /** Lines a run is on now, by edge id. */
  active?: string[]
  /** A word for each loop's state (`running`, `passed`), by its cycle key. */
  states?: Record<string, string>
  /** Agents a run waits on you for, by node id: a small dot on their rim. */
  waiting?: string[]
  /**
   * What an agent is doing, by node id: the zone of its newest tool call, drawn as a sign in its planet while it is busy;
   * on the sun a chip of the verb and what it is on, over a trail of the calls before it, newest first.
   */
  live?: Record<string, { zone: string; verb?: string; target?: string; status?: string; recent?: { zone: string; status?: string }[] }>
  /**
   * The desktop draws the scene: the canvas then posts it as one SVG (planets, lines, names, the sky) that the hooks
   * module draws behind this instance, and draws only its overlay itself, on a clear ground.
   */
  vector?: boolean
  /** The newest scene the hooks module draws from this instance. */
  sceneAck?: { nonce: string; n: number }
  /**
   * The side chats, SIDE_MAX at most: each a small moon of the sun, still while it waits and going round the sun while
   * it is busy. Its id begins `side-`; a click picks it as a planet is picked (`sel` is `{ kind: 'node', ids: [id] }`),
   * and it is not moved, wired, put in a team or deleted.
   */
  moons?: { id: string; label: string; busy: boolean }[]
  /**
   * The agents of each chat the main chat started, by the chat's node id (`chat-…`), MINI_MAX at most each: the small
   * planets of that chat's small sun, a busy one coral and going round it. They have no ids and are not picked: a
   * click on one picks its chat.
   */
  minis?: Record<string, { label: string; busy: boolean }[]>
  /**
   * The mouse wheel over the canvas, from the panel: `n` counts the events (an instance zooms once for each `n` it has
   * not seen, and not on its first draw, so a remount does not zoom); `by` is the wheel's rows, signed (negative, up,
   * zooms in; positive zooms out; ×1.1 a row, at most 3 rows an event); `x`, `y` the pointer's cell inside the canvas,
   * with fractions: the graph point under it stays under it. Anything malformed is ignored.
   */
  zoom?: { n: number; by: number; x: number; y: number }
  /**
   * The canvas's rows with no sheet under it, from the panel: the pane's own height. The squeeze is worked out again
   * when it changes, so a pane made shorter pulls the scene in (and goes to the planets view when too short), and a
   * sheet opening, which shrinks only the canvas, does not. Without it, only a taller pane is worked out again.
   */
  full?: number
  /**
   * A button of the panel's toolbar under the canvas, pressed: `n` counts the presses (an instance acts once for each
   * `n` it has not seen, and not on its first draw, so a remount does not act again); `act` is what the button does.
   * Anything malformed is ignored.
   */
  act?: { n: number; act: Act }
}

/** The overlay's buttons: the 3D view, add an agent, fit the graph in the view, the runs; zoom out and zoom in, which the canvas answers itself. */
type Act = 'orbit' | 'add' | 'fit' | 'runs' | 'zoomOut' | 'zoomIn'
type Hit =
  | { k: 'port'; id: string }
  | { k: 'node'; id: string }
  | { k: 'edge'; id: string }
  | { k: 'loop'; key: string }
  /** The marker at the edge for a node that is out of view. */
  | { k: 'off'; id: string }
  /** A button of the overlay, or the attention count. */
  | { k: 'ui'; act: Act }

type Press = { sx: number; sy: number; fx: number; fy: number; moved: boolean; shift: boolean; alt: boolean }
type Drag =
  | { k: 'none' }
  /** `x`, `y`: the pointer, a graph point with its fractions. */
  | ({ k: 'wire'; from: string; x: number; y: number } & Press)
  | ({ k: 'node'; id: string; x: number; y: number; dx: number; dy: number } & Press)
  | ({ k: 'item'; hit: Hit } & Press)
  /** A side chat's moon, taken round the sun to where the pointer is. */
  | ({ k: 'moon'; id: string } & Press)
  /** `x0`, `y0`: the graph cell the lasso began on; `x`, `y`: the one it is at. */
  | ({ k: 'empty'; x0: number; y0: number; x: number; y: number } & Press)
  | { k: 'pan'; sx: number; sy: number; ox: number; oy: number }
  /** In 3D: a press that turns the view as it moves (from the camera it began with), and picks what it began on if it does not. */
  | { k: 'turn'; sx: number; sy: number; fx: number; fy: number; turn: number; elev: number; hit: Hit | undefined; moved: boolean; alt: boolean }

/** A line as drawn, in screen pixels, for the pointer. */
type Seg = { ax: number; ay: number; bx: number; by: number; id: string }
/** A box of text (a badge, a label, a marker, a button), in screen cells, for the pointer. */
type Spot = { x0: number; y0: number; x1: number; y1: number; hit: Hit }

type Machine = {
  nonce: string
  seq: number
  outbox: { seq: number; op: Op }[]
  sel: Sel
  drag: Drag
  ox: number
  oy: number
  /** The newest thing said, and when: it shows while a gesture lasts, or for a few seconds. */
  status: string
  statusAt: number
  isFocused: boolean
  /** The last click on empty canvas, and on a planet, for a double-click. */
  lastClick: { x: number; y: number; t: number } | undefined
  lastNode: { id: string; t: number } | undefined
  /** The path being drawn: the agents clicked, in order. */
  trail: string[]
  /** Where the pointer is with no button down, a graph point, while a path is drawn; and its cell. */
  tip: Pt | undefined
  tipCell: string
  /** Ticks a press has been held still. */
  held: number
  pick: number
  lastPost: number
  view: Graph
  loops: Cycle[]
  /** What the last frame drew that the pointer can hit, besides the nodes. */
  segs: Seg[]
  spots: Spot[]
  rings: { x: number; y: number; id: string }[]
  /** What the pointer is over with no button down, as `kind:id`. */
  hover: string
  cols: number
  /** Rows of the picture, the status line not counted. */
  rows: number
  /** The size and graph the view was last fitted at. */
  fitted: string
  taken: string[]
  /** Pointer downs and ups not yet acknowledged, each a line of the hooks module's ui-log.txt. */
  log: { n: number; line: string }[]
  logN: number
  /** Whether the engine takes pixels: the 3D view needs them. */
  fine: boolean
  orbit: Orbit
  /** The planets the last 3D frame drew, far to near, in screen pixels, with their names' boxes in cells, and the manager of a team's member: for the pointer. */
  proj: { id: string; x: number; y: number; r: number; box: [number, number, number, number]; of?: string }[]
  /** The 3D figure for a graph and a canvas size. */
  fig: Fig | undefined
  /** The newest scene drawn, as SVG with its animations' phases left as tokens, and its size in pixels; the one the hooks module draws. */
  scene: { n: number; base: string; w: number; h: number; c: number } | undefined
  sceneAck: number
  /** Whether the hooks module says which scene it drew: then one scene is on its way at a time, so none queue behind the pointer. */
  acks: boolean
  /** The newest scene posted, and when. */
  scenePosted: number
  scenePostAt: number
  /** The sun's middle in screen pixels, as the flat view draws it: a dragged moon's angle is taken from there. */
  sunAt: () => { x: number; y: number } | undefined
  /** The angles round the sun the person took side chats' moons to, by moon id: the hooks module keeps them. */
  moonSet: Record<string, number>
  /** Posts now: for a drawing that made a new scene. */
  postNow: () => void
  /** While the 3D view turns on its own on the desktop: the turn the scene is drawn at and when, the SVG turning it from there. */
  spin: { turn: number; at: number } | undefined
  /** The graph and size whose turning scene was too big for a post: it is drawn frame by frame. */
  spinOff: string
  /** A finished check's pair in the planets view: the turn it stopped going round at, by the verifier's node. */
  pairStop: Map<string, number>
  /** Puts what the pointer finds where the turning scene has the planets now. */
  follow: ((turn: number) => void) | undefined
  /** The side chats' moons: each one's name, the angle it rests at round the sun, and when the lap it is on began (0: it is still). */
  moons: Map<string, { label: string; a: number; since: number }>
  /** The moon under a screen point (in pixels), where it is drawn now. */
  moonAt: (x: number, y: number) => string | undefined
  /** The chat whose small sun, or one of its small planets, is under a screen point (in pixels). */
  miniAt: (x: number, y: number) => string | undefined
  /** The squeeze: a graph cell is `z` of a screen cell in the flat view (1: full size). */
  z: number
  /** The width and graph the squeeze was worked out at, the tallest the pane has been at them, and the graph's bounds then. */
  zKey: string
  tall: number
  bKey: string
  /** Whether the flat graph did not fit the pane even pulled in, when last looked: the planets view is set as it changes. */
  small: boolean | undefined
  /**
   * The person's zoom: set, `z` is theirs and the squeeze leaves it be (no refit, no flip to the planets view) until they
   * fit again or another graph is shown. `pz` is theirs in the planets view: the factor on the scale the view chose.
   * `zoomOn` is the graph (`drawn`) they zoomed at; `drawn` the one drawn now.
   */
  zoomed: boolean
  pz: number
  zoomOn: string
  drawn: string
  /** The newest `zoom` prop's `n` this instance has seen. */
  zoomN: number
  /** Whether the scene is drawn as SVG (the desktop): where zoom works. */
  vector: boolean
  /** One zoom step, a factor on the zoom (>1 in), about the screen point (ax, ay) in cells; the planets view's about its middle. */
  zoomBy: (by: number, ax: number, ay: number) => void
  /** The newest `act` prop's `n` this instance has seen. */
  actN: number
  /** What a toolbar button does, as the panel's toolbar presses it. */
  press: (act: Act) => void
}
/**
 * The 3D view: wanted or not; the morph between the views, from `from` (0 flat, 1 3D) at `at`; the camera's turn and
 * elevation; when its turning may go on after a drag; the clock's last tick, its ticks, and the k last drawn.
 */
type Orbit = { on: boolean; from: number; at: number; turn: number; elev: number; rest: number; last: number; ticks: number; drawn: number }
/** A planet's reach round its centre, in pixels: left and top negative. */
type Reach = { l: number; r: number; t: number; b: number }
/** The 3D figure: the rings' radius in pixels, and each ring's tilt, its node line and its agents' azimuths. */
type Fig = {
  key: string
  R: number
  groups: { node: number; tilt: number; members: { id: string; az: number }[] }[]
  /** The scale its planets are drawn at, and whether its rings are too narrow for their names. */
  ps?: number
  bare?: boolean
}
type State = { m: Machine; v: number }

/** The plugin's version, written by bin/inline-core.py from plugin.json; shown top right, so a picture of the pane says which canvas drew it. */
const VERSION = '0.7.10'

// agentgraph's own dark scheme.
const GROUND = '#131111'
const INK = '#e8e0da'
const MUTED = '#b0a39c'
const PLANET = '#302927'
const RIM = '#97877e'
const HOVER = '#c8b2a3'
const PICK = '#dfa183'
const BUSY = '#c47e5b'
const BUSY_RIM = '#e7b293'
/** A small star at rest, a chat the main chat started: warm where a planet is grey, dimmer than one at work. */
const STAR = '#6b4433'
const STAR_RIM = '#c9946f'
const GLOW = '#dfa18340'
const SUN_GLOW = '#dfa18355'
const SUN_LIGHT = '#f2c4a6'
const SUN_CORE = '#fff1e5'
const EDGE = '#b49e92bf'
const LOOP = '#b39bb8'
const LOOP_LINE = '#b39bb899'
const CLEAR = '#00000000'
const TRACK = '#403530'
const CHIP = '#c4593d33'
const CHIP_CELL = '#4a2a22'
const CHIP_INK = '#e7a08a'
/** The dot on an agent that waits on you. */
const ASKS = '#e8957f'

// ---- the signs of the zones of tool calls, on a 14 by 14 grid (agentgraph's), drawn as runs of pixels
type Sign = { lines: number[][]; rings: number[][]; dots: number[][] }
/** A closed oval as a polyline. */
const oval = (cx: number, cy: number, rx: number, ry: number, k = 18) => {
  const out: number[] = []
  for (let i = 0; i <= k; i++) out.push(cx + rx * Math.cos((i / k) * 2 * Math.PI), cy + ry * Math.sin((i / k) * 2 * Math.PI))
  return out
}
/** A box with round corners as a closed polyline. */
const pill = (x: number, y: number, w: number, tall: number, r: number) => {
  const out: number[] = []
  const corner = (cx: number, cy: number, a0: number) => {
    for (let i = 0; i <= 4; i++) out.push(cx + r * Math.cos(a0 + (i / 4) * (Math.PI / 2)), cy + r * Math.sin(a0 + (i / 4) * (Math.PI / 2)))
  }
  corner(x + w - r, y + r, -Math.PI / 2)
  corner(x + w - r, y + tall - r, 0)
  corner(x + r, y + tall - r, Math.PI / 2)
  corner(x + r, y + r, Math.PI)
  out.push(out[0]!, out[1]!)
  return out
}
const BUBBLE = [2, 3, 12, 3, 12, 10, 6.6, 10, 4, 12.5, 4, 10, 2, 10, 2, 3]
const SIGNS: Record<string, Sign> = {
  web: { lines: [oval(7, 7, 2.4, 5.5), [1.5, 7, 12.5, 7]], rings: [[7, 7, 5.5]], dots: [] },
  terminal: { lines: [[2, 3.5, 6, 7, 2, 10.5], [7.5, 11, 12, 11]], rings: [], dots: [] },
  files: { lines: [[3.5, 1.5, 8.5, 1.5, 11.5, 4.5, 11.5, 12.5, 3.5, 12.5, 3.5, 1.5], [8.5, 1.5, 8.5, 4.5, 11.5, 4.5], [5.5, 8, 9.5, 8], [5.5, 10.5, 9.5, 10.5]], rings: [], dots: [] },
  search: { lines: [[9, 9, 12.6, 12.6]], rings: [[6, 6, 3.9]], dots: [] },
  spawn: { lines: [[3.5, 4.5, 3.5, 9.5], [10.5, 6.5, 10.2, 8.4, 8.2, 9.4, 3.5, 9.9]], rings: [[3.5, 3, 1.5], [3.5, 11, 1.5], [10.5, 5, 1.5]], dots: [] },
  thinking: { lines: [pill(1.5, 3, 11, 6.5, 3.2), [4, 9.5, 2.8, 12]], rings: [], dots: [[4.6, 6.25, 0.9], [7, 6.25, 0.9], [9.4, 6.25, 0.9]] },
  messaging: { lines: [BUBBLE], rings: [], dots: [] },
  tasks: { lines: [[2.5, 3.8, 3.7, 5, 5.8, 2.7], [2.5, 9.3, 3.7, 10.5, 5.8, 8.2], [8, 4.2, 12, 4.2], [8, 9.7, 12, 9.7]], rings: [], dots: [] },
  tools: { lines: [[7, 1.5, 12, 4.3, 12, 9.7, 7, 12.5, 2, 9.7, 2, 4.3, 7, 1.5], [2, 4.3, 7, 7.1, 12, 4.3], [7, 7.1, 7, 12.5]], rings: [], dots: [] },
}
/** Each zone's colour (agentgraph's dark scheme). */
const ZONE_INK: Record<string, string> = { files: '#cdb27c', terminal: '#a2abd6', search: '#9bbdd3', web: '#8cc3c9', thinking: '#b39bb8', messaging: '#dca0b7', tasks: '#b9c186', spawn: '#dfa183', tools: '#b0a39c' }
/** Each zone's sign in whole cells, where no pixels are drawn. */
const ZONE_CHAR: Record<string, string> = { files: '≡', terminal: '›', search: '⌕', web: '◍', thinking: '…', messaging: '✉', tasks: '✓', spawn: '⑂', tools: '⬡' }
/** A sign's ink on a busy planet, the chip's paper and a failed call's colour. */
const BUSY_INK = '#fff1e5'
const PAPER = '#1d1918'
const FAILED = '#ed9583'
/** A run of a sign's pixels, from its top left. */
type SignRun = { x: number; y: number; w: number; tall: number }
const signMemo = new Map<string, SignRun[]>()
/**
 * A zone's sign `size` pixels across with strokes `t` wide, as the runs of a grid
 * of half pixels it covers, a run alike on the rows under it merged into one.
 */
export function signRuns(zone: string, size: number, t: number): SignRun[] {
  const key = `${zone}:${size}:${t}`
  const got = signMemo.get(key)
  if (got) return got
  const q = 0.5
  const sign = SIGNS[zone] ?? SIGNS.tools!
  const k = size / 14
  const segs: number[][] = []
  for (const l of sign.lines) for (let i = 0; i + 3 < l.length; i += 2) segs.push([l[i]! * k, l[i + 1]! * k, l[i + 2]! * k, l[i + 3]! * k])
  const half = t / 2
  const n = Math.ceil(size / q)
  const isOn = (x: number, y: number) => {
    for (const [ax, ay, bx, by] of segs as [number, number, number, number][]) {
      const dx = bx - ax
      const dy = by - ay
      const l2 = dx * dx + dy * dy
      const u = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2))
      if (Math.hypot(x - ax - u * dx, y - ay - u * dy) <= half) return true
    }
    for (const [cx, cy, r] of sign.rings as [number, number, number][]) if (Math.abs(Math.hypot(x - cx * k, y - cy * k) - r * k) <= half) return true
    for (const [cx, cy, r] of sign.dots as [number, number, number][]) if (Math.hypot(x - cx * k, y - cy * k) <= Math.max(r * k, q * 0.6)) return true
    return false
  }
  const out: SignRun[] = []
  const open = new Map<string, SignRun>()
  for (let j = 0; j < n; j++) {
    const seen = new Set<string>()
    let start = -1
    for (let i = 0; i <= n; i++) {
      const on = i < n && isOn((i + 0.5) * q, (j + 0.5) * q)
      if (on && start < 0) start = i
      if (on || start < 0) continue
      const id = `${start}:${i}`
      seen.add(id)
      const was = open.get(id)
      if (was) was.tall += q
      else {
        const r = { x: start * q, y: j * q, w: (i - start) * q, tall: q }
        open.set(id, r)
        out.push(r)
      }
      start = -1
    }
    for (const id of [...open.keys()]) if (!seen.has(id)) open.delete(id)
  }
  signMemo.set(key, out)
  return out
}
/** What a node does now, as the props say it (only zones with a sign). */
type Doing = { zone: string; verb: string; target: string; status: string; recent: { zone: string; status: string }[] }
/** Tokens in a few figures: 950, 12.5k, 120k, 1.2M. */
const PILL = '#ead9cd1f'
const PILL_CELL = '#2a2422'
const TEAM_COLORS = ['#e58fb0', '#8fcf9a', '#7fc3d9', '#e8b07a', '#c4a3e3']
/** A draft, not saved yet, is drawn at about 55%. */
const faded = (c: string) => (c.length === 7 ? `${c}8c` : c)
const same = (c: string) => c
/** A colour with alpha as the opaque one it shows over the ground. */
function solid(c: string) {
  if (!/^#[0-9a-f]{8}$/i.test(c)) return c
  const a = parseInt(c.slice(7), 16) / 255
  const ch = (i: number) => Math.round(parseInt(c.slice(i, i + 2), 16) * a + parseInt(GROUND.slice(i, i + 2), 16) * (1 - a)).toString(16).padStart(2, '0')
  return `#${ch(1)}${ch(3)}${ch(5)}`
}

const HUB_ONLY = 'the hub can only end a path'
const CHAT_ONLY = 'a chat is drawn from what it does: click it to see it'
const CHECK_ONLY = 'check lines are drawn, not edited'
/** Whether an op names a line of the check loop: those are drawn, never changed. */
const touchesCheck = (op: Op): boolean => {
  switch (op.t) {
    case 'del':
      return op.edges.some(id => isCheck({ id }))
    case 'connect':
      return isCheck(op.edge)
    case 'edge':
      return isCheck(op)
    case 'loop':
      return op.key.split('+').some(k => isCheck({ id: k }))
    case 'batch':
      return op.ops.some(touchesCheck)
    default:
      return false
  }
}
/** The colours of another chat's planet: a cooler stone than an agent's. */
// ---- the side chats: each a moon of the sun, as the original's side chat is (its SIDE_R, SIDE_GAP, SIDE_TILT,
// SIDE_START and MOON_LAP_MS): a small ball SIDE_GAP out from the sun's rim, the first at SIDE_START and the next
// SIDE_STEP on round it; still while it waits, once round the sun in MOON_LAP_MS while it is busy. In 3D it is on a
// plane of its own, tilted SIDE_TILT, over the sun where it is nearer and under it where it is farther. It is no node
// of the graph: a click picks it as a planet is picked, and it is not moved, wired, put in a team or deleted.
/** What a side chat's id begins with. */
const SIDE_ID = 'side-'
const isSide = (id: string) => id.startsWith(SIDE_ID)
const SIDE_MAX = 6
const SIDE_R = 11
const SIDE_GAP = 44
const SIDE_TILT = 0.6
const SIDE_START = -2.2
const SIDE_STEP = (2 * Math.PI) / SIDE_MAX
/** Where a moon rests: six places round the sun, the first at SIDE_START, taken in this order, so the two under
 *  the sun, where its name is, are the last. */
const SIDE_PLACES = [0, 1, 2, 5, 3, 4].map(k => SIDE_START + k * SIDE_STEP)
const MOON_LAP_MS = 24000
/** A moon's name is cut to this many characters. */
const SIDE_NAME = 12
/** A busy moon's lap is drawn in this many steps. In a scene that turns itself the lap and the turn go on together:
 *  after MOON_BOTH_MS (five laps, three turns) both are where they began, and that is drawn in MOON_BOTH_STEPS. */
const MOON_STEPS = 36
const MOON_BOTH_MS = 120000
const MOON_BOTH_STEPS = 60
/** A group's name, in its small capitals: about this wide a letter, in pixels. */
const GROUP_CH = 8
// ---- a chat the main chat started: a small sun of its own, the sun's looks at MINI_K of its size, its line back to
// the sun. Its agents (the `minis` prop) are small planets on one faint orbit round it: a still one in a planet's
// colours, a busy one in the coral of one at work, once round in MINI_LAP_MS in the desktop's scene. They are no
// nodes and have no ids: a click on one picks its chat, and no op is ever about one.
const MINI_K = 0.57
/** A small sun's radius, in pixels. */
const MINI_R = Math.round(SUN_R * MINI_K)
const MINI_MAX = 8
const MINI_NAME = 16
/** A small planet's radius; its orbit's, from the small sun's middle; the small sun's own dashed ring's. */
const MINI_BALL = 3.4
const MINI_ORBIT = MINI_R + 12.5
const MINI_RING = MINI_R + 5.5
const MINI_LAP_MS = 12000
/** A small star's crown: this many flames, each this much longer for its size than the sun's, so the fire reads at a small size. */
const MINI_FLAMES = 9
const MINI_FLAME_K = 1.45
/** The line from the sun to a chat it started: the suns' own warm ink. */
const CHAT_LINE = '#d9a98c'
/** A node's radius as drawn at full size, in pixels: a chat's is a small sun's. */
const ballOf = (g: Graph, n: GNode) => (isChat(n) ? MINI_R : nodeRadius(g, n))
// ---- the squeeze: where the pane is smaller than the graph the flat view pulls everything in toward the middle,
// one scale for the distances, the balls and the names, down to Z_MIN; a name's type goes no smaller than NAME_MIN
// of its size, and is cut shorter below that. A graph that does not fit even so is shown in the planets view, which
// scales itself to the pane: full size where its rings are RING_FULL wide, smaller as they narrow, down to P_MIN.
const Z_MIN = 0.5
// The person's zoom: from ZOOM_MIN to ZOOM_MAX in the flat view, from PZ_MIN to ZOOM_MAX as a factor on the planets
// view's own scale; a key or button steps ZOOM_STEP, a wheel row WHEEL_STEP, a wheel event WHEEL_ROWS rows at most.
const ZOOM_MIN = 0.35
const ZOOM_MAX = 2.5
const PZ_MIN = 0.5
const ZOOM_STEP = 1.2
const WHEEL_STEP = 1.1
const WHEEL_ROWS = 3
const NAME_MIN = 0.75
const RING_FULL = 200
const P_MIN = 0.5
/** The scales the planets view tries, the largest first. */
const P_STEPS = [0.86, 0.74, 0.62, P_MIN]
/** Below this scale the small names (the moons', the groups') are left out. */
const SMALL_NAMES = 0.7
/** A ring this narrow, in pixels, has no room for its planets' names: only the sun's and the picked ones' are drawn. */
const RING_NAMES = 64
/** One this narrow has room for the names of the planets on its near half only: a name goes as its planet goes behind. */
const RING_TIGHT = 135
const NEAR_NAMES = -0.15
const AUTO_3D = 'planets view · D for flat'
const AUTO_3D_SHORT = 'planets · D: flat'
/** How near two angles are, in radians. */
const apartBy = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))
/** `×3` after the name of an agent that stands ready three times over. */
const poolOf = (n: GNode) => (typeof n.pool === 'number' && Number.isInteger(n.pool) && n.pool >= 2 && n.pool <= POOL_MAX ? ` ×${n.pool}` : '')
const TOO_BUSY = 'too busy to draw it all here'
const THRESHOLD = 1
const DOUBLE_MS = 500
/** How long a status shows after it is said, with no gesture, in milliseconds. */
const STATUS_MS = 4000
/** The overlay's clock, and the ticks a press is held still for its details. */
const TICK_MS = 100
/** A scene not said to be drawn this long after it went is taken as lost: the newest goes anyway. */
const SCENE_WAIT_MS = 250
const HOLD_TICKS = 6
/** A halo's radius past its planet's, in pixels. */
const HALO_GAP = 6
/** A self-loop's ring, across, in pixels. */
const RING = 20
/** How near a line the pointer has to be to hit it, in pixels: a cell's middle hits a line on the row's edge. */
const LINE_HIT = 8.5
/**
 * The most a frame's tree may come to, in characters: the engine unmounts a
 * Client whose tree passes 100,000.
 */
const LIMIT = 86000
/** What the nodes may take of it before they lose their dots and model rows, and then their rims. */
const NODE_LIMIT = 56000
/** The most line runs a frame draws, and the most and least a run's step is, in pixels. */
const MAX_RUNS = 450
const MIN_STEP = 1
const MAX_STEP = 16
/** What one run costs in the tree, about. */
const RUN_CHARS = 130
/** How far each run reaches past its ends, in pixels, so a line has no gaps. */
const OVERLAP = 0.4
/** The overlay's buttons, left to right to the corner; the 3D view's is drawn in pixels, and only where there are pixels. */
const GLYPHS: { ch: string; act: Act }[] = [
  { ch: '−', act: 'zoomOut' },
  { ch: '+', act: 'zoomIn' },
  { ch: '', act: 'orbit' },
  // Not a plus, which is zoom in: an empty planet's place, the agent to be.
  { ch: '◌', act: 'add' },
  { ch: '⌖', act: 'fit' },
  { ch: '≡', act: 'runs' },
]
/** What each button does, in the status line while the pointer is on it: in 2D, and in 3D. */
const HINTS: Record<Act, [string, string]> = {
  orbit: ['3D view · D', '2D view · D'],
  add: ['add an agent · N', 'add an agent (in 2D) · N'],
  fit: ['fit the graph · F', 'face the front · F'],
  runs: ['runs', 'runs'],
  zoomOut: ['zoom out · -', 'zoom out · -'],
  zoomIn: ['zoom in · +', 'zoom in · +'],
}
/** What a zoom says when it cannot go on, and where it does not work. */
const ZOOM_DESKTOP = 'zoom works on the desktop'
const ZOOM_NONE = 'nothing to zoom yet: add an agent'
/** A hub spoke: the original's faint line from the orchestrator to each agent it hands work to. */
const SPOKE = '#65564e99'

// ---- the 3D view (the original's orbit lane, one model with its terminal's scene.js): the sun in the middle, each
// group of agents on a ring of its own round it, each ring tilted its own way, near where the flat view has them;
// the whole turns once in TURN_MS, seen from ELEVATION above its plane, and the views morph into each other in
// CHANGE_MS. Depth is size and a mix toward the muted colour. It is for looking: a click picks, details open, undo
// works, and anything that would change the graph says LOOK.
const TURN_MS = 40000
const CHANGE_MS = 700
const ELEVATION = 0.5
const PERSPECTIVE = 4
const RESUME_MS = 3000
const INCLINATIONS = [0.9, -1.05, 0.7, -0.8, 1.15, -0.6, 1, -0.9]
// A team's members in 3D have no lane round the sun: each is a moon of its manager, on a small circle round it
// (TEAM_ORBIT out at full size) on a plane tilted TEAM_TILT, nearer is larger, going round the manager TEAM_LAPS times
// in each turn of the scene besides the turn it shares with it. A member that manages a team has its own members on
// a circle TEAM_SHRINK as wide, and they are drawn TEAM_SIZE as large as a planet.
const TEAM_ORBIT = 70
const TEAM_TILT = 0.25
const TEAM_LAPS = 1
const TEAM_SHRINK = 0.7
const TEAM_SIZE = 0.8
// A running check's two planets, the implementer's and its verifier's, in 3D: opposite each other on a small tilted
// circle (PAIR_ORBIT out at full size) round their common centre, going round it PAIR_LAPS times in each turn of the
// scene while the check runs and standing where they are when it ends.
const PAIR_ORBIT = 44
const PAIR_LAPS = 1
const PAIR_SIZE = 0.9
/** How far toward the muted colour a planet is, in six steps from the farthest to the nearest. */
const DEPTH_MIX = [0.72, 0.6, 0.45, 0.3, 0.15, 0]
/** A drag's turn and tilt, in radians a pixel; an arrow key's. */
const TURN_PX = 0.008
const TILT_PX = 0.006
const KEY_TURN = Math.PI / 12
const KEY_TILT = Math.PI / 24
const LOOK = '3D is for looking: press D to change things in 2D.'
const NEEDS_PIXELS = '3D needs Claude Code 2.1.331 or later'
const SKY_SEED = 0x5ca1ab1e
/** The rings' ink (the original's edge colour): its near half at 42%, its far half at 17%. */
const ORBIT_INK = '#98847a'
/** The most dots all the rings take, and the most stars. */
/** Each 3D ring's points round it, and so the most pieces its line is drawn in. */
const RING_POINTS = 96
/** What a box of the tree costs, near enough, in characters. */
const BOX_CHARS = 120
const STARS = 60
/** The desktop's most stars: drawn once, or twice while the scene turns. */
const SVG_STARS = 150
/** A quarter circle's cubic: its handles this far along the ring, in the ring's radius. */
const ARC_HANDLE = (4 / 3) * Math.tan(Math.PI / 8)
/** A whole turn of the turning scene in this many steps: the SVG goes from one to the next in a straight line. */
const SPIN_STEPS = 24
/** The 3D view's sky's room, in characters of the tree: a share the lines give up, and a little past LIMIT, still well under the Client's bound. */
const SKY_SHARE = 6000
const SKY_PAST = 3000

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
/** An alpha as the two hex digits of a colour. */
const hex2 = (a: number) => Math.round(clamp(a, 0, 1) * 255).toString(16).padStart(2, '0')
/** A colour `f` of the way to another (both #rrggbb; an alpha on the first is kept). */
function mixTo(c: string, to: string, f: number) {
  if (f <= 0) return c
  const ch = (i: number) => Math.round(parseInt(c.slice(i, i + 2), 16) * (1 - f) + parseInt(to.slice(i, i + 2), 16) * f).toString(16).padStart(2, '0')
  return `#${ch(1)}${ch(3)}${ch(5)}${c.slice(7)}`
}
/** DEPTH_MIX, continuous in depth (-1 farthest, 1 nearest), as the original's web view has it. */
function depthMix(depth: number) {
  const x = clamp(((depth + 1) / 2) * 6 - 0.5, 0, 5)
  const i = Math.min(4, Math.floor(x))
  return DEPTH_MIX[i]! + (DEPTH_MIX[i + 1]! - DEPTH_MIX[i]!) * (x - i)
}
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2)
/** How far into 3D the view is now: 0 flat, 1 3D, between them during the morph. */
function morphK(o: Orbit, now: number) {
  const to = o.on ? 1 : 0
  const t = (now - o.at) / CHANGE_MS
  return t >= 1 ? to : o.from + (to - o.from) * ease(clamp(t, 0, 1))
}
/** A point of the figure turned by `turn` round its upright axis, seen from `elev` above its plane: across, up, and depth (+1 nearest). */
function aim(p: number[], turn: number, elev: number) {
  const ct = Math.cos(turn)
  const st = Math.sin(turn)
  const ce = Math.cos(elev)
  const se = Math.sin(elev)
  const x = p[0]! * ct + p[1]! * st
  const y = -p[0]! * st + p[1]! * ct
  return { x, up: y * se + p[2]! * ce, depth: -y * ce + p[2]! * se }
}
/** A unit ring round the sun whose node line is at `node`, tilted `tilt` times k: its points, and where an agent at azimuth `az` is on it. */
function ringOf(node: number, tilt: number, k: number) {
  const inc = tilt * k
  const n = [Math.sin(node), Math.cos(node), 0]
  const w = [Math.cos(node) * Math.cos(inc), -Math.sin(node) * Math.cos(inc), Math.sin(inc)]
  const on = (u: number) => [Math.cos(u) * n[0]! + Math.sin(u) * w[0]!, Math.cos(u) * n[1]! + Math.sin(u) * w[1]!, Math.sin(u) * w[2]!]
  const place = (az: number) => {
    const b = az - node
    return on(Math.atan2(Math.sin(b), Math.cos(b) * Math.cos(inc)))
  }
  return { on, place }
}
/** The original's sky hash: the same stars every time. */
function skyHash(a: number, b: number) {
  let x = Math.imul((a | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b | 0) + 0x632be5ab, 0xc2b2ae35)
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d)
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b)
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296
}
// ---- the scene as SVG, for the desktop: the original's own shapes, colours and type (its style sheet's dark scheme).
/** The scene's SVG may be this long: with the rest of a post, well under the 100,000 characters a post may be. */
const SVG_LIMIT = 88000
const f1 = (n: number) => String(Math.round(n * 10) / 10)
const f2 = (n: number) => String(Math.round(n * 100) / 100)
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** An animation's delay, as a token the post turns into the delay that has it at the phase it is at now: a new picture goes on where the last one was. */
const ph = (period: number, offset = 0) => `§${Math.round(period)},${Math.round(offset)}§`
export function phased(svg: string, now: number) {
  return svg.replace(/§(\d+),(\d+)§/g, (_, p: string, o: string) => `${-((now + Number(o)) % Math.max(1, Number(p)))}ms`)
}
const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"
const SERIF = "Georgia,'Times New Roman',serif"
const MONO_FONT = "ui-monospace,'SF Mono',Menlo,Consolas,monospace"
/** 10px of the monospaced face: one character's width. */
const MONO_10 = 6.02
const FLARE_SEED = 0x51a2e
/** A star's flames at rest: the flame's orange, burnt down. */
const EMBER = '#b8703f'
const ballStops = (light: string) =>
  ([[0, light, 0.9], [0.3, light, 0.3], [0.62, light, 0], [0.78, '#000', 0.12], [1, '#000', 0.42]] as const).map(([o, c, a]) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${a}"/>`).join('')
const SCENE_HEAD =
  '<defs>' +
  `<radialGradient id="br" cx=".4" cy=".36" fx=".3" fy=".26" r=".72">${ballStops('#fff1dc')}</radialGradient>` +
  `<radialGradient id="bf" cx=".4" cy=".36" fx=".3" fy=".26" r=".72">${ballStops('#ffe7a6')}</radialGradient>` +
  '<radialGradient id="sg"><stop offset="0" stop-color="#e9a27c" stop-opacity=".34"/><stop offset=".45" stop-color="#e9a27c" stop-opacity=".14"/><stop offset="1" stop-color="#e9a27c" stop-opacity="0"/></radialGradient>' +
  '<radialGradient id="sp" fx=".3" fy=".3"><stop offset="0" stop-color="#fff4ea" stop-opacity=".5"/><stop offset=".45" stop-color="#fff4ea" stop-opacity="0"/><stop offset=".78" stop-color="#000" stop-opacity=".06"/><stop offset="1" stop-color="#000" stop-opacity=".26"/></radialGradient>' +
  '</defs><style>' +
  `.nm{fill:#e8e0da;font:500 12px ${SANS};paint-order:stroke;stroke:#131111;stroke-width:7px;stroke-linejoin:round}` +
  '.co{fill:#b0a39c;font-size:10px;font-weight:400}' +
  `.hn{font:400 18px ${SERIF}}.ld{font:400 15px ${SERIF}}` +
  `.lb{fill:#b39bb8;font:600 10px ${MONO_FONT};paint-order:stroke;stroke:#131111;stroke-width:6px;stroke-linejoin:round}` +
  `.el{fill:#b0a39c;font:400 11px ${SANS};paint-order:stroke;stroke:#131111;stroke-width:6px;stroke-linejoin:round}` +
  `.ch{font:10px ${MONO_FONT};dominant-baseline:central}` +
  `.gp{fill:#8f8178;font:600 9.5px ${SANS};letter-spacing:1.5px;paint-order:stroke;stroke:#131111;stroke-width:5px;stroke-linejoin:round}` +
  // The status line and the empty graph's hint, in the original's small type: its status line's 11px mono, its hint's 11px sans.
  `.st{fill:#b0a39c;font:400 11px ${MONO_FONT}}.eh{fill:#b0a39c;font:400 11px ${SANS};text-anchor:middle}` +
  `.fl{fill:none;stroke:#d28a6b;stroke-width:3;stroke-dasharray:2 30;stroke-linecap:round;animation:fl 2.4s linear infinite;animation-delay:${ph(2400)}}` +
  `.sp{animation:sp 2.6s linear infinite;animation-delay:${ph(2600)}}` +
  `.wk{animation:wk 6s linear infinite;animation-delay:${ph(6000)}}` +
  `.br{animation:br 2.8s ease-in-out infinite;animation-delay:${ph(2800)}}` +
  `.pg{transform-box:fill-box;transform-origin:center;animation:pg 2.6s ease-out infinite;animation-delay:${ph(2600)}}` +
  `.sk{transform-box:fill-box;transform-origin:center;animation:sk 1.6s ease-in-out infinite;animation-delay:${ph(1600)}}` +
  `.sw{transform-box:fill-box;transform-origin:center;animation:sw 2.4s ease-in-out infinite alternate;animation-delay:${ph(4800)}}` +
  `.fg{transform-box:fill-box;transform-origin:center;animation:fg 2.2s ease-in-out infinite alternate;animation-delay:${ph(4400)}}` +
  '.fs{transform:scale(.9,.55);animation:fs 1s ease-in-out infinite}' +
  `.mo{animation:mo ${MINI_LAP_MS}ms linear infinite;animation-delay:${ph(MINI_LAP_MS)}}@keyframes mo{to{transform:rotate(360deg)}}` +
  '.tw{animation:tw 3.4s ease-in-out infinite alternate}@keyframes tw{from{opacity:.25}to{opacity:.95}}' +
  '@keyframes fl{to{stroke-dashoffset:-64}}@keyframes sp{to{stroke-dashoffset:-80}}@keyframes wk{to{stroke-dashoffset:88}}' +
  '@keyframes br{50%{fill:#dfa18308;stroke:#dfa18330}}@keyframes pg{from{transform:scale(1);opacity:.5}to{transform:scale(1.8);opacity:0}}' +
  '@keyframes sk{50%{transform:scale(1.3)}}@keyframes sw{from{transform:scale(1)}to{transform:scale(1.22)}}@keyframes fg{from{transform:scale(.9)}to{transform:scale(1.03)}}' +
  '@keyframes fs{0%,100%{transform:scale(.8,.35)}40%{transform:scale(1,1)}65%{transform:scale(.92,.7)}}' +
  '</style>'
/** An open V `len` long and `half` to each side, its tip at `T`, pointing along `u`: the original's marker. */
const vHead = (T: Pt, u: Pt, len = 6, half = 3) =>
  `${f1(T.x - u.x * len - u.y * half)},${f1(T.y - u.y * len + u.x * half)} ${f1(T.x)},${f1(T.y)} ${f1(T.x - u.x * len + u.y * half)},${f1(T.y - u.y * len - u.x * half)}`
/** A zone's sign `size` across, centred on the origin, as one path of its runs. */
const vSign = (zone: string, size: number, fill: string, x = 0, y = 0) =>
  `<path fill="${fill}" d="${signRuns(zone, size, size >= 10 ? 1.2 : 1)
    .map(r => `M${f1(x - size / 2 + r.x)} ${f1(y - size / 2 + r.y)}h${f1(r.w)}v${f1(r.tall)}h${f1(-r.w)}z`)
    .join('')}"/>`
/** A flame `w` to each side and `L` long, up from the origin: the original's spike. */
const flame = (w: number, L: number) =>
  ([[-w, 0], [-w * 0.55, -L * 0.35], [-w * 0.22, -L * 0.72], [0, -L], [w * 0.22, -L * 0.72], [w * 0.55, -L * 0.35], [w, 0]] as const).map(([x, y]) => `${f1(x)},${f1(y)}`).join(' ')
/**
 * A star's crown of flames round a ball `r` across its half, about the origin: burning, each spike at its own seeded
 * pace; at rest (`burns` false) the same spikes low, still and dimmer, as embers.
 */
function crownSvg(r: number, seed: number, burns: boolean, count = clamp(Math.round(r / 4), 7, 12), long = 1) {
  let spikes = ''
  for (let i = 0; i < count; i++) {
    const u = (k: number) => skyHash(seed + i, k)
    const angle = ((i + (u(1) - 0.5) * 0.7) * 360) / count
    const ms = 600 + u(2) * 1000
    const length = r * (0.44 + 0.16 * u(4)) * long
    const width = r * (0.2 + 0.1 * u(5)) * Math.sqrt(long)
    const at =`<g transform="rotate(${f1(angle)}) translate(0 ${f1(-(r - 3))})">`
    spikes += burns
      ? `${at}<g class="fs" style="animation-duration:${Math.round(ms)}ms;animation-delay:${ph(ms, u(3) * ms)}"><polygon fill="#ee9d5a" points="${flame(width / 2, length)}"/><polygon fill="#ffe7a6" points="${flame(width / 4, length * 0.55)}"/></g></g>`
      : `${at}<polygon points="${flame(width / 2, length * (0.62 + 0.2 * u(6)))}"/></g>`
  }
  return burns ? spikes : `<g fill="${EMBER}" opacity=".8">${spikes}</g>`
}
/** A seed of a node's own from its id: each small star's crown is its own, the same at every draw. */
const seedOf = (id: string) => [...id].reduce((t, c) => (t * 31 + c.charCodeAt(0)) % 99991, 7)
/** The sun at work: its spikes, each at its own seeded pace, and three rings of warm light; `glow` how much of the light shows. */
function flareSvg(C: Pt, r: number, glow: number) {
  const rings = glow > 0.01 ? `<g class="fg" fill="#e0874a" opacity="${f2(glow)}">${[1, 0.88, 0.76].map(k => `<circle r="${f1(r * (1 + 0.5 * k))}" opacity=".13"/>`).join('')}</g>` : ''
  return `<g transform="translate(${f1(C.x)} ${f1(C.y)})">${rings}${crownSvg(r, FLARE_SEED, true)}</g>`
}

/** Azimuths pulled apart to at least a gap (at most an even share of the turn), in their order, about the same middle. */
function spread(az: number[]): number[] {
  const n = az.length
  if (n < 2) return az
  const tau = 2 * Math.PI
  const gap = Math.min(0.55, tau / n)
  const order = az.map((a, i) => ({ a: ((a % tau) + tau) % tau, i })).sort((p, q) => p.a - q.a)
  // From the end of the widest empty arc, so the walk does not run round through the others.
  let start = 0
  let widest = -1
  for (let j = 0; j < n; j++) {
    const next = j + 1 < n ? order[j + 1]!.a : order[0]!.a + tau
    if (next - order[j]!.a > widest) {
      widest = next - order[j]!.a
      start = (j + 1) % n
    }
  }
  const seq = [...order.slice(start), ...order.slice(0, start)]
  const was = seq.map((o, j) => o.a + (j > 0 && o.a < seq[0]!.a ? tau : 0))
  const now = [...was]
  for (let j = 1; j < n; j++) now[j] = Math.max(now[j]!, now[j - 1]! + gap)
  const shift = was.reduce((s, a, j) => s + a - now[j]!, 0) / n
  const out = [...az]
  seq.forEach((o, j) => (out[o.i] = now[j]! + shift))
  return out
}
/**
 * The 3D figure: the agents in groups, each group on a ring, its node line the mean of its agents' azimuths round the
 * sun (as the flat view has them, pulled apart a little), the rings in order round the sun, each tilted the next of
 * INCLINATIONS. The radius is as wide as the agents are from the sun in the flat view, narrower where anything drawn
 * round an agent would leave the room at some turn or elevation (each sampled every 15 degrees).
 */
function figureOf(key: string, items: { id: string; dx: number; dy: number; group: string; reach: Reach }[], room: Reach): Fig {
  const byGroup = new Map<string, { id: string; az: number; reach: Reach }[]>()
  let total = 0
  for (const it of items) {
    const list = byGroup.get(it.group) ?? []
    list.push({ id: it.id, az: Math.atan2(it.dx, -it.dy), reach: it.reach })
    byGroup.set(it.group, list)
    total += Math.hypot(it.dx, it.dy)
  }
  const wide = items.length > 0 ? (total / items.length) * 1.08 : 180
  const tau = 2 * Math.PI
  const groups = [...byGroup.values()]
    .map(list => {
      const az = spread(list.map(x => x.az))
      const members = list.map((x, i) => ({ ...x, az: az[i]! }))
      const node = Math.atan2(members.reduce((s, x) => s + Math.sin(x.az), 0), members.reduce((s, x) => s + Math.cos(x.az), 0))
      const along = (node + tau) % tau
      return { node, along: along > tau - 0.6 ? along - tau : along, members }
    })
    .sort((a, b) => a.along - b.along)
    .map((g, gi) => ({ node: g.node, tilt: INCLINATIONS[gi % INCLINATIONS.length]!, members: g.members }))
  const views: [number, number][] = []
  for (let t = 0; t < 24; t++) for (let e = 0; e <= 6; e++) views.push([(t * Math.PI) / 12, (e * Math.PI) / 12])
  const seen = groups.flatMap(g => {
    const ring = ringOf(g.node, g.tilt, 1)
    return g.members.map(x => ({
      reach: x.reach,
      views: views.map(([t, e]) => {
        const a = aim(ring.place(x.az), t, e)
        const s = PERSPECTIVE / (PERSPECTIVE - a.depth)
        return { x: a.x * s, up: a.up * s, size: 1 + (0.3 * (a.depth + 1)) / 2 }
      }),
    }))
  })
  const fits = (R: number) =>
    seen.every(q => q.views.every(v => R * v.x + v.size * q.reach.r <= room.r && R * v.x + v.size * q.reach.l >= -room.l && -R * v.up + v.size * q.reach.t >= -room.t && -R * v.up + v.size * q.reach.b <= room.b))
  let R = wide
  if (!fits(wide)) {
    let lo = 0
    let hi = wide
    for (let i = 0; i < 20; i++) {
      const mid = (lo + hi) / 2
      if (fits(mid)) lo = mid
      else hi = mid
    }
    R = lo
  }
  return { key, R: Math.max(R, wide * 0.1), groups: groups.map(g => ({ node: g.node, tilt: g.tilt, members: g.members.map(x => ({ id: x.id, az: x.az })) })) }
}

const r2 = (n: number) => Math.round(n * 100) / 100
const r3 = (n: number) => Math.round(n * 1000) / 1000
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)
const money = (v: number, whole = false) => (whole && Number.isInteger(v) ? `$${v}` : `$${v.toFixed(2)}`)
const clampXY = (n: number) => Math.max(0, Math.min(MAX_XY, n))
const isRight = (b: unknown) => b === 'right' || b === 2

type Pt = { x: number; y: number }
/** A straight stroke in screen pixels: its ends, its thickness and its colour. */
type Stroke = { ax: number; ay: number; bx: number; by: number; t: number; c: string }
/** A line to draw: its strokes, its arrowhead's, and where its target's planet is, for an arrow drawn in whole cells. */
type Line = { hot: boolean; strokes: Stroke[]; head: Stroke[]; tip?: { b: Pt; u: Pt; c: string }; dash?: boolean }
/** An arrow in a cell, by the way it points: east, then clockwise. */
const ARROWS = ['→', '↘', '↓', '↙', '←', '↖', '↑', '↗']

/** The part of a line inside the box from (0, 0) to (w, h). */
function clip(s: Stroke, w: number, h: number): Stroke | undefined {
  let t0 = 0
  let t1 = 1
  const dx = s.bx - s.ax
  const dy = s.by - s.ay
  const p = [-dx, dx, -dy, dy]
  const q = [s.ax, w - s.ax, s.ay, h - s.ay]
  for (let i = 0; i < 4; i++) {
    const pi = p[i]!
    const qi = q[i]!
    if (pi === 0) {
      if (qi < 0) return undefined
      continue
    }
    const r = qi / pi
    if (pi < 0) {
      if (r > t1) return undefined
      if (r > t0) t0 = r
    } else {
      if (r < t0) return undefined
      if (r < t1) t1 = r
    }
  }
  return { ...s, ax: s.ax + t0 * dx, ay: s.ay + t0 * dy, bx: s.ax + t1 * dx, by: s.ay + t1 * dy }
}

/** How many runs a stroke takes at a step. */
const runsFor = (s: Stroke, step: number) => Math.max(1, Math.ceil(Math.min(Math.abs(s.bx - s.ax), Math.abs(s.by - s.ay)) / step))

/** The distance from a point to a line, in pixels. */
function distTo(x: number, y: number, s: Seg) {
  const dx = s.bx - s.ax
  const dy = s.by - s.ay
  const l2 = dx * dx + dy * dy
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - s.ax) * dx + (y - s.ay) * dy) / l2))
  return Math.hypot(x - s.ax - t * dx, y - s.ay - t * dy)
}

/** The two strokes of an open V arrowhead with its tip at `p`, pointing along `u`. */
function arrowhead(p: Pt, u: Pt, len: number, t: number, c: string): Stroke[] {
  const cos = Math.cos(Math.PI / 6)
  return [1, -1].map(s => {
    const sin = Math.sin(Math.PI / 6) * s
    const bx = -(u.x * cos - u.y * sin)
    const by = -(u.x * sin + u.y * cos)
    return { ax: p.x, ay: p.y, bx: p.x + bx * len, by: p.y + by * len, t, c }
  })
}

/** A dashed line, about 5 px on and 4 off. */
function dashes(a: Pt, b: Pt, t: number, c: string): Stroke[] {
  const len = Math.hypot(b.x - a.x, b.y - a.y)
  if (len < 1) return []
  const ux = (b.x - a.x) / len
  const uy = (b.y - a.y) / len
  const out: Stroke[] = []
  for (let s = 0; s < len; s += 9) {
    const e = Math.min(len, s + 5)
    out.push({ ax: a.x + ux * s, ay: a.y + uy * s, bx: a.x + ux * e, by: a.y + uy * e, t, c })
  }
  return out
}

/** A dashed circle of radius `r` around `p`: short chords, about 5 px on and 4 off. */
function dashedRing(p: Pt, r: number, t: number, c: string): Stroke[] {
  const n = Math.max(6, Math.round((2 * Math.PI * r) / 9))
  const on = (5 / 9) * ((2 * Math.PI) / n)
  const out: Stroke[] = []
  for (let i = 0; i < n; i++) {
    const a = (i * 2 * Math.PI) / n
    out.push({ ax: p.x + r * Math.cos(a), ay: p.y + r * Math.sin(a), bx: p.x + r * Math.cos(a + on), by: p.y + r * Math.sin(a + on), t, c })
  }
  return out
}

/** A whole circle of radius `r` around `p`, in short chords. */
function ringStrokes(p: Pt, r: number, t: number, c: string): Stroke[] {
  const n = Math.max(12, Math.round((2 * Math.PI * r) / 4))
  const out: Stroke[] = []
  for (let i = 0; i < n; i++) {
    const a = (i * 2 * Math.PI) / n
    const b = ((i + 1) * 2 * Math.PI) / n
    out.push({ ax: p.x + r * Math.cos(a), ay: p.y + r * Math.sin(a), bx: p.x + r * Math.cos(b), by: p.y + r * Math.sin(b), t, c })
  }
  return out
}

/**
 * The cells a node is drawn over, with its fractions: its planet (and the sun's
 * ring) and its name and model rows. What the view is fitted to.
 */
function drawnArea(g: Graph, n: GNode): Area {
  const c = centreOf(n)
  const r = nodeRadius(g, n) + (isHub(n) ? HALO_GAP : 0)
  const half = Math.max(r / CELL_W, labelOf(n).length / 2, isHub(n) ? 0 : n.model.length / 2)
  return { x0: c.x - half, x1: c.x + half, y0: c.y - r / CELL_H, y1: labelTop(n) + (isHub(n) ? 1 : 2) }
}

/** The whole cells all the nodes are drawn over. */
function drawnBounds(g: Graph): Area | undefined {
  if (g.nodes.length === 0) return undefined
  const a = g.nodes.map(n => drawnArea(g, n))
  return { x0: Math.floor(Math.min(...a.map(b => b.x0))), x1: Math.ceil(Math.max(...a.map(b => b.x1))), y0: Math.floor(Math.min(...a.map(b => b.y0))), y1: Math.ceil(Math.max(...a.map(b => b.y1))) }
}

/**
 * The cells the whole flat scene is drawn over, with their fractions: the nodes, each small sun's orbit and the two
 * rows of words under it, and the moons' circle round the sun with their names, and each manager's orbit ring (from
 * the top and left edge of the graph at most, which is where the pane starts). What the squeeze fits to the pane.
 */
function sceneBounds(g: Graph, hasMinis: (id: string) => boolean, hasMoons: boolean, rings: { lead: GNode; mean: number }[] = []): Area | undefined {
  if (g.nodes.length === 0) return undefined
  const a = g.nodes.map(n => {
    const b = drawnArea(g, n)
    const c = centreOf(n)
    if (isChat(n) && hasMinis(n.id)) {
      const r = MINI_ORBIT + MINI_BALL + 2
      return { x0: Math.min(b.x0, c.x - r / CELL_W), x1: Math.max(b.x1, c.x + r / CELL_W), y0: c.y - r / CELL_H, y1: Math.max(b.y1, c.y + (r + 32) / CELL_H) }
    }
    if (isHub(n) && hasMoons) {
      const r = SUN_R + SIDE_GAP + SIDE_R + 2
      return { x0: Math.min(b.x0, c.x - r / CELL_W - 2), x1: Math.max(b.x1, c.x + r / CELL_W + 2), y0: c.y - r / CELL_H, y1: Math.max(b.y1, c.y + (r + 22) / CELL_H) }
    }
    return b
  })
  for (const { lead, mean } of rings) {
    const c = centreOf(lead)
    a.push({ x0: Math.max(0, c.x - mean / CELL_W), x1: c.x + mean / CELL_W, y0: Math.max(0, c.y - mean / CELL_H), y1: c.y + mean / CELL_H })
  }
  return { x0: Math.min(...a.map(b => b.x0)), x1: Math.max(...a.map(b => b.x1)), y0: Math.min(...a.map(b => b.y0)), y1: Math.max(...a.map(b => b.y1)) }
}

/**
 * The benches of a council's senate, as arcs in pixels: seats about as far from the manager `c` as one another are a tier,
 * and each tier of two or more seats is an arc through them, a seat's size past the first and last, with the width of
 * a seat. A tier's seats are told from the next tier's by a gap in their distances wider than a seat.
 */
function benchArcs(c: Pt, seats: { x: number; y: number; r: number }[]): { d: string; w: number }[] {
  const far = seats.map(q => ({ ...q, d: Math.hypot(q.x - c.x, q.y - c.y), a: Math.atan2(q.y - c.y, q.x - c.x) })).sort((p, q) => p.d - q.d)
  const tiers: (typeof far)[] = []
  for (const q of far) {
    const row = tiers.at(-1)
    if (row && q.d - row[row.length - 1]!.d < q.r * 1.2) row.push(q)
    else tiers.push([q])
  }
  const out: { d: string; w: number }[] = []
  for (const row of tiers) {
    if (row.length < 2) continue
    const R = row.reduce((t, q) => t + q.d, 0) / row.length
    const r = Math.max(...row.map(q => q.r))
    // Angles measured from the row's own middle, so a row across the half turn of the circle is not split.
    const mid = Math.atan2(row.reduce((t, q) => t + Math.sin(q.a), 0), row.reduce((t, q) => t + Math.cos(q.a), 0))
    const rel = row.map(q => Math.atan2(Math.sin(q.a - mid), Math.cos(q.a - mid)))
    const a0 = Math.min(...rel) - r / R
    const a1 = Math.max(...rel) + r / R
    const at = (a: number) => `${f1(c.x + R * Math.cos(mid + a))} ${f1(c.y + R * Math.sin(mid + a))}`
    out.push({ d: `M${at(a0)}A${f1(R)} ${f1(R)} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${at(a1)}`, w: 2 * r })
  }
  return out
}

const Canvas: ClientModule<JsonValue, State> = (rawProps, surface) => {
  const { Box, Text } = surface.elements
  const props = (isRec(rawProps) ? rawProps : {}) as unknown as CanvasProps
  const given: Graph = isRec(props.graph) && Array.isArray(props.graph.nodes) ? props.graph : emptyGraph('')
  const graph: Graph = Array.isArray(given.paths) ? given : { ...given, paths: [] }

  if (surface.state === undefined) {
    const m: Machine = {
      nonce: Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, 'x') || 'c0',
      seq: 0,
      outbox: [],
      sel: NO_SEL,
      drag: { k: 'none' },
      ox: 0,
      oy: 0,
      status: '',
      statusAt: 0,
      isFocused: false,
      lastClick: undefined,
      lastNode: undefined,
      trail: [],
      tip: undefined,
      tipCell: '',
      held: 0,
      pick: props.pick?.n ?? 0,
      lastPost: 0,
      view: graph,
      loops: [],
      segs: [],
      spots: [],
      rings: [],
      hover: '',
      cols: 0,
      rows: 0,
      fitted: '',
      taken: Array.isArray(props.taken) ? props.taken : [],
      log: [],
      logN: 0,
      fine: props.fine !== false,
      orbit: { on: false, from: 0, at: 0, turn: 0, elev: ELEVATION, rest: 0, last: 0, ticks: 0, drawn: 0 },
      proj: [],
      fig: undefined,
      scene: undefined,
      sceneAck: 0,
      acks: false,
      scenePosted: 0,
      scenePostAt: 0,
      sunAt: () => undefined,
      moonSet: {},
      postNow: () => undefined,
      spin: undefined,
      spinOff: '',
      pairStop: new Map(),
      follow: undefined,
      moons: new Map(),
      moonAt: () => undefined,
      miniAt: () => undefined,
      z: 1,
      zKey: '',
      tall: 0,
      bKey: '',
      small: undefined,
      zoomed: false,
      pz: 1,
      zoomOn: '',
      drawn: '',
      // The first draw only remembers the wheel's count: a remount must not zoom again.
      zoomN: isRec(props.zoom) && typeof props.zoom.n === 'number' && Number.isFinite(props.zoom.n) ? props.zoom.n : 0,
      vector: false,
      zoomBy: () => undefined,
      // As with the wheel: the first draw only remembers the count.
      actN: isRec(props.act) && typeof props.act.n === 'number' && Number.isFinite(props.act.n) ? props.act.n : 0,
      press: () => undefined,
    }
    let v = 0
    const redraw = () => surface.setState({ m, v: ++v })
    /** The graph cells in view: whole ones, as the squeeze has them. */
    const area = (): Area => (m.z === 1 ? { x0: m.ox, y0: m.oy, x1: m.ox + m.cols, y1: m.oy + m.rows } : { x0: Math.ceil(m.ox), y0: Math.ceil(m.oy), x1: Math.floor(m.ox + m.cols / m.z), y1: Math.floor(m.oy + m.rows / m.z) })
    const post = () => {
      m.lastPost = Math.max(1, Date.now())
      // The scene goes with every post until the hooks module draws it, its animations at the phase they are at now.
      const sc = m.scene && m.sceneAck !== m.scene.n ? { n: m.scene.n, svg: phased(m.scene.base, Date.now()), w: m.scene.w, h: m.scene.h, c: m.scene.c } : undefined
      if (sc) {
        m.scenePosted = sc.n
        m.scenePostAt = Date.now()
      }
      const moonAt = Object.keys(m.moonSet).length > 0 ? { moonAt: m.moonSet } : {}
      surface.post({ nonce: m.nonce, ops: m.outbox, sel: m.sel, view: area(), log: m.log, ...moonAt, ...(sc ? { scene: sc } : {}) } as unknown as JsonValue)
    }
    m.postNow = () => post()
    /** A chat's planet, or a side chat's moon: drawn from what it does, and only looked at. */
    const apart = (id: string) => isChat({ id }) || isSide(id) || id.startsWith('sub-') || isPair({ id })
    /** Another chat's small star, or a helper's planet: the person may put it where they like, and it stays there. */
    const movable = (id: string) => isChat({ id }) || id.startsWith('sub-')
    /** An op without the chats in it: they are drawn from what they do, not wired or deleted, and only chats' stars and helpers are moved. */
    const offChats = (op: Op): Op | undefined => {
      const isChatEdge = (id: string) => m.view.edges.some(e => e.id === id && (apart(e.from) || apart(e.to))) || isCheck({ id })
      if (op.t === 'move') {
        const to = op.to.filter(x => !apart(x.id) || movable(x.id))
        return to.length ? { ...op, to } : undefined
      }
      if (op.t === 'del') {
        const nodes = op.nodes.filter(id => !apart(id))
        const edges = op.edges.filter(id => !isChatEdge(id))
        return nodes.length || edges.length || op.teams?.length || op.paths?.length ? { ...op, nodes, edges } : undefined
      }
      if (op.t === 'connect') return apart(op.edge.from) || apart(op.edge.to) || isCheck(op.edge) ? undefined : op
      if (op.t === 'path') return op.path.nodes.some(apart) ? undefined : op
      if (op.t === 'team') return op.team.members.some(apart) ? undefined : op
      if (op.t === 'edge' || op.t === 'node') return apart(op.id) || isChatEdge(op.id) ? undefined : op
      if (op.t === 'loop') return op.key.split('+').some(k => isCheck({ id: k })) ? undefined : op
      if (op.t === 'batch') {
        const ops = op.ops.map(offChats)
        return ops.every(o => o !== undefined) ? op : undefined
      }
      return op
    }
    const send = (op: Op) => {
      const kept = offChats(op)
      if (!kept) return say(touchesCheck(op) ? CHECK_ONLY : CHAT_ONLY)
      op = kept
      m.seq += 1
      m.outbox.push({ seq: m.seq, op })
      m.view = applyOp(m.view, op)
    }
    const say = (text: string) => {
      m.status = text
      m.statusAt = Date.now()
    }
    const select = (sel: Sel) => {
      m.sel = sel
    }
    const name = (id: string) => {
      const n = m.view.nodes.find(x => x.id === id)
      return !n ? (m.moons.get(id)?.label ?? '?') : isHub(n) ? HUB_NAME : n.agent
    }
    const picked = () => (m.sel.kind === 'node' || m.sel.kind === 'nodes' ? m.sel.ids : [])
    /** The planets that move with a dragged one: the picked ones when it is among them, else it alone, and each one's team, so a manager brings its members. */
    const groupOf = (id: string) => withTeams(m.view, m.sel.kind === 'nodes' && m.sel.ids.includes(id) ? m.sel.ids : [id])
    /** The first drawn path that goes along an edge. */
    const pathOf = (edgeId: string) => m.view.paths.find(p => pathEdges(m.view, p).includes(edgeId))
    const samePath = (nodes: string[]) => m.view.paths.find(p => p.nodes.length === nodes.length && p.nodes.every((id, i) => id === nodes[i]))

    /** What the pointer is on at the screen point (x, y), in cells with their fractions. */
    const hitAt = (x: number, y: number): Hit | undefined => {
      for (let i = m.spots.length - 1; i >= 0; i--) {
        const s = m.spots[i]!
        if (x >= s.x0 && x < s.x1 && y >= s.y0 && y < s.y1) return s.hit
      }
      if (y >= m.rows) return undefined
      const px = x * CELL_W
      const py = y * CELL_H
      // A side chat's moon, where it is now: it is drawn over what it passes.
      const moon = m.moonAt(px, py)
      if (moon) return { k: 'node', id: moon }
      if (m.spin && m.follow) m.follow(m.orbit.turn)
      if (m.orbit.drawn > 0) {
        // In 3D: the names, drawn over every planet, then the planets as the last frame drew them, the nearest first.
        // A manager's moon whose ball is over its name is found there, not the manager.
        for (let i = m.proj.length - 1; i >= 0; i--) {
          const p = m.proj[i]!
          if (x >= p.box[0] && x < p.box[2] && y >= p.box[1] && y < p.box[3]) {
            const moon = m.proj.findLast(q => q.of === p.id && Math.hypot(px - q.x, py - q.y) <= q.r + 2)
            return { k: 'node', id: moon?.id ?? p.id }
          }
        }
        for (let i = m.proj.length - 1; i >= 0; i--) {
          const p = m.proj[i]!
          if (Math.hypot(px - p.x, py - p.y) <= p.r + 2) return { k: 'node', id: p.id }
        }
      } else {
        // A small sun with its planets is bigger than a planet: all of it is its chat's.
        const mini = m.miniAt(px, py)
        if (mini) return { k: 'node', id: mini }
        const on = nodeAt(m.view, x / m.z + m.ox, y / m.z + m.oy)
        if (on) return { k: on.part === 'port' ? 'port' : 'node', id: on.node.id }
      }
      for (const r of m.rings) if (Math.abs(Math.hypot(px - r.x, py - r.y) - RING / 2) <= 4) return { k: 'edge', id: r.id }
      let best: Hit | undefined
      let near = LINE_HIT
      for (const s of m.segs) {
        const d = distTo(px, py, s)
        if (d <= near) {
          near = d
          best = { k: 'edge', id: s.id }
        }
      }
      return best
    }
    const keyOf = (h: Hit | undefined) => (!h ? '' : h.k === 'loop' ? `loop:${h.key}` : h.k === 'ui' ? `ui:${h.act}` : `${h.k}:${h.id}`)

    /** Pans the least that shows these nodes whole. */
    const reveal = (ids: string[]) => {
      for (const n of m.view.nodes.filter(x => ids.includes(x.id))) {
        const f = footprint(n)
        if (f.x1 > m.ox + m.cols / m.z) m.ox = f.x1 - m.cols / m.z
        if (f.x0 < m.ox) m.ox = Math.max(0, f.x0 - 1)
        if (f.y1 > m.oy + m.rows / m.z) m.oy = f.y1 - m.rows / m.z
        if (n.y - 1 < m.oy) m.oy = Math.max(0, n.y - 1)
      }
    }

    /** Pans so the whole graph is in the middle of the view; from its top left when it is bigger. */
    const fitView = () => {
      const b = drawnBounds(m.view)
      if (!b || m.cols <= 0) return
      // The squeeze is worked out afresh, for the pane as it is now, at the next draw; the person's zoom is given up.
      m.zKey = ''
      m.zoomed = false
      m.z = 1
      m.ox = clampXY(b.x1 - b.x0 <= m.cols ? Math.round((b.x0 + b.x1 - m.cols) / 2) : b.x0 - 1)
      m.oy = clampXY(b.y1 - b.y0 <= m.rows ? Math.round((b.y0 + b.y1 - m.rows) / 2) : b.y0)
    }

    /** How far a group can move by (dx, dy) and stay in view whole. */
    const inView = (ids: string[], dx: number, dy: number): [number, number] => {
      const ns = m.view.nodes.filter(n => ids.includes(n.id))
      if (ns.length === 0 || m.cols <= 0) return [dx, dy]
      const a = area()
      const fs = ns.map(footprint)
      const lo = Math.min(...fs.map(f => f.x0))
      const hi = Math.max(...fs.map(f => f.x1))
      const top = Math.min(...ns.map(n => n.y))
      const bot = Math.max(...fs.map(f => f.y1))
      const cx = Math.max(Math.max(MIN_X - Math.min(...ns.map(n => n.x)), a.x0 - lo), Math.min(a.x1 - hi, dx))
      const cy = Math.max(Math.max(MIN_Y, a.y0) - top, Math.min(a.y1 - bot, dy))
      return [hi - lo > a.x1 - a.x0 ? dx : cx, bot - top > a.y1 - a.y0 ? dy : cy]
    }

    /** Adds an agent with its planet at the graph point (x, y), or the free place nearest it. */
    const addAgent = (x: number, y: number) => {
      const agent = nextAgentName(m.view, m.taken)
      const spot = freeSpot(m.view, Math.round(x - 0.5), Math.round(y - 1), agent, area())
      const id = `n-${m.nonce}-${m.seq + 1}`
      send({ t: 'add', node: { id, agent, x: spot.x, y: spot.y, model: 'sonnet', kind: 'draft' } })
      select({ kind: 'node', ids: [id] })
      m.trail = []
      say(`added ${agent}: name it below`)
    }

    const connect = (from: string, to: string) => {
      if (from === HUB) return say(HUB_ONLY)
      if (apart(from) || apart(to)) return say(CHAT_ONLY)
      if (m.view.edges.some(e => e.from === from && e.to === to)) {
        return say(from === to ? `${name(from)} has a loop already` : `${name(from)} → ${name(to)} is there already`)
      }
      const id = `e-${m.nonce}-${m.seq + 1}`
      send({ t: 'connect', edge: { id, from, to, text: '' } })
      select({ kind: 'edge', ids: [id] })
      say(from === to ? `loop on ${name(from)}: i sets its check` : `connected ${name(from)} → ${name(to)}`)
    }

    /** Saves the path drawn: in one batch, a line for each step that has none yet, then the path. */
    const savePath = () => {
      const steps = m.trail
      m.trail = []
      if (steps.length < 2) return
      if (steps.slice(0, -1).includes(HUB)) return say(HUB_ONLY)
      const base = m.seq + 1
      const ops: Op[] = []
      let g = m.view
      for (let i = 0; i + 1 < steps.length; i++) {
        const [from, to] = [steps[i]!, steps[i + 1]!]
        if (g.edges.some(e => e.from === from && e.to === to)) continue
        const op: Op = { t: 'connect', edge: { id: `e-${m.nonce}-${base}-${i}`, from, to, text: '' } }
        ops.push(op)
        g = applyOp(g, op)
      }
      const old = samePath(steps)
      if (old && ops.length === 0) {
        select({ kind: 'path', ids: [old.id] })
        return say('that path is there already')
      }
      const path: Path = { id: `p-${m.nonce}-${base}`, name: '', text: '', nodes: steps, command: '' }
      send({ t: 'batch', ops: [...ops, { t: 'path', path }] })
      select({ kind: 'path', ids: [path.id] })
      say(`saved ${steps.map(name).join(' → ')}`)
    }

    /** A loop on one agent: its line back to itself, if it has none, and the path of it twice. */
    const loopOn = (id: string) => {
      m.trail = []
      if (id === HUB) return say(HUB_ONLY)
      if (apart(id)) return say(CHAT_ONLY)
      const old = samePath([id, id])
      if (old) {
        select({ kind: 'path', ids: [old.id] })
        return say(`${name(id)} has a loop already`)
      }
      const base = m.seq + 1
      const ops: Op[] = []
      if (!m.view.edges.some(e => e.from === id && e.to === id)) ops.push({ t: 'connect', edge: { id: `e-${m.nonce}-${base}`, from: id, to: id, text: '' } })
      const path: Path = { id: `p-${m.nonce}-${base}`, name: '', text: '', nodes: [id, id], command: '' }
      send({ t: 'batch', ops: [...ops, { t: 'path', path }] })
      select({ kind: 'path', ids: [path.id] })
      say(`loop on ${name(id)}: i sets its check`)
    }

    /** A click on a planet: it starts a path, or is the path's next step, or saves it. */
    const clickNode = (id: string, canLoop: boolean) => {
      const now = Date.now()
      const prev = m.lastNode
      m.lastNode = { id, t: now }
      const isDouble = canLoop && prev?.id === id && now - prev.t < DOUBLE_MS
      const t = m.trail
      m.status = ''
      if (apart(id)) {
        // Another chat, or a side chat: a click shows what it is and what it is doing; it is no step of a path.
        if (t.length > 0) return say(CHAT_ONLY)
        select({ kind: 'node', ids: [id] })
        return inspect()
      }
      if (t.length === 0) {
        select({ kind: 'node', ids: [id] })
        if (id === HUB) return say(HUB_ONLY)
        m.trail = [id]
        // As the original's inspector: a click on an agent opens what it is, to change.
        return inspect()
      }
      const last = t[t.length - 1]!
      if (id === last) {
        if (t.length >= 2) return savePath()
        if (isDouble) return loopOn(id)
        // A second click on a lone first step puts the path away; the agent stays picked.
        m.trail = []
        return
      }
      if (id === HUB) {
        m.trail = [...t, HUB]
        return savePath()
      }
      if (t.length >= 50) return say('a path takes 50 steps at most')
      m.trail = [...t, id]
      select({ kind: 'node', ids: [id] })
      inspect()
    }

    /** Picks what was hit, as a click on it does, without the path. */
    const pickHit = (hit: Hit, alt: boolean) => {
      if (hit.k === 'node' || hit.k === 'port') select({ kind: 'node', ids: [hit.id] })
      else if (hit.k === 'off') {
        reveal([hit.id])
        select({ kind: 'node', ids: [hit.id] })
      } else if (hit.k === 'loop') select({ kind: 'loop', ids: [hit.key] })
      else if (hit.k === 'edge') {
        const p = alt ? undefined : pathOf(hit.id)
        select(p ? { kind: 'path', ids: [p.id] } : { kind: 'edge', ids: [hit.id] })
      }
    }
    const details = () => {
      if (m.sel.kind === 'none') return say('pick an agent or a line first')
      send({ t: 'cmd', cmd: 'details' })
    }
    /** What a click picked, open in the details under the canvas: an agent but the sun, a line, a path or a loop. */
    const inspect = () => {
      const s = m.sel
      if (s.kind === 'none' || s.kind === 'nodes' || (s.kind === 'node' && s.ids[0] === HUB)) return
      send({ t: 'cmd', cmd: 'details' })
    }

    const removeSelection = () => {
      const s = m.sel
      if (s.kind === 'node' || s.kind === 'nodes') {
        const ids = s.ids.filter(i => i !== HUB && !apart(i))
        if (ids.length === 0) return say(s.ids.includes(HUB) ? `${HUB_NAME} stays: it is this session` : CHAT_ONLY)
        send({ t: 'del', nodes: ids, edges: [] })
      } else if (s.kind === 'edge') {
        if (s.ids.some(i => isCheck({ id: i }))) return say(CHECK_ONLY)
        send({ t: 'del', nodes: [], edges: s.ids })
      } else if (s.kind === 'path') send({ t: 'unpath', id: s.ids[0]! })
      else if (s.kind === 'loop') {
        const c = m.loops.find(l => l.key === s.ids[0])
        if (c?.edges.some(i => isCheck({ id: i }))) return say(CHECK_ONLY)
        if (c) send({ t: 'del', nodes: [], edges: [c.edges[c.edges.length - 1]!] })
      } else return
      m.trail = []
      say('deleted · u brings it back')
      select(NO_SEL)
    }

    const nudge = (dx: number, dy: number) => {
      const ids = withTeams(m.view, picked())
      if (ids.length === 0) {
        m.ox = clampXY(m.ox + dx * 2)
        m.oy = clampXY(m.oy + dy)
        return false
      }
      const to = m.view.nodes.filter(n => ids.includes(n.id)).map(n => ({ id: n.id, x: Math.max(MIN_X, n.x + dx), y: Math.max(MIN_Y, n.y + dy) }))
      send({ t: 'move', to })
      reveal(ids)
      return true
    }

    /**
     * Lays the graph out in columns by how many lines it is from its first
     * agents, the sun in the last; each node the free place nearest its own.
     */
    const tidy = () => {
      const g = m.view
      const agents = g.nodes.filter(n => !isHub(n) && !apart(n.id))
      if (agents.length === 0) return say('nothing to tidy')
      const ids = new Set(agents.map(n => n.id))
      const next = new Map<string, string[]>()
      const fed = new Set<string>()
      for (const e of g.edges) {
        if (e.from === e.to || !ids.has(e.from) || !ids.has(e.to)) continue
        next.set(e.from, [...(next.get(e.from) ?? []), e.to])
        fed.add(e.to)
      }
      const depth = new Map<string, number>()
      const walk = (seeds: string[]) => {
        const queue = seeds.filter(id => !depth.has(id))
        for (const id of queue) depth.set(id, 0)
        for (let i = 0; i < queue.length; i++) {
          const at = queue[i]!
          for (const to of next.get(at) ?? []) {
            if (depth.has(to)) continue
            depth.set(to, depth.get(at)! + 1)
            queue.push(to)
          }
        }
      }
      walk(agents.filter(n => !fed.has(n.id)).map(n => n.id))
      for (const n of agents) if (!depth.has(n.id)) walk([n.id])
      const layers: GNode[][] = []
      for (const n of agents) (layers[depth.get(n.id)!] ??= []).push(n)
      const cols = layers.filter(l => l !== undefined)
      const wide = Math.max(...agents.map(n => Math.max(labelOf(n).length, n.model.length)))
      const step = Math.max(16, wide + 6)
      const rowH = NODE_ROWS + 2
      const tall = Math.max(...cols.map(l => l.length))
      const x0 = Math.max(MIN_X, Math.min(...agents.map(n => n.x)))
      const y0 = Math.max(MIN_Y + 1, Math.min(...agents.map(n => n.y)))
      let placed: Graph = { ...g, nodes: [] }
      const to: { id: string; x: number; y: number }[] = []
      const put = (n: GNode, x: number, y: number) => {
        const at = freeSpot(placed, x, y, n.agent)
        placed = { ...placed, nodes: [...placed.nodes, { ...n, ...at }] }
        to.push({ id: n.id, ...at })
      }
      cols.forEach((layer, i) => {
        const top = y0 + Math.round(((tall - layer.length) * rowH) / 2)
        layer.forEach((n, j) => put(n, x0 + i * step, top + j * rowH))
      })
      const hub = g.nodes.find(isHub)
      if (hub) put(hub, x0 + cols.length * step, y0 + Math.round(((tall - 1) * rowH) / 2))
      send({ t: 'move', to: to.slice(0, 200) })
      fitView()
      say('tidied')
    }

    const hover = (d: Extract<Drag, { k: 'wire' | 'node' }>) => {
      const over = nodeAt(m.view, d.x, d.y)?.node
      if (d.k === 'wire') {
        say(d.from === HUB ? HUB_ONLY : !over ? `connect ${name(d.from)} → ?` : over.id === d.from ? `release for a loop on ${name(d.from)}` : `connect ${name(d.from)} → ${name(over.id)}`)
      } else if (over && over.id !== d.id && !apart(d.id) && !groupOf(d.id).includes(over.id)) say(`place ${name(d.id)} beside ${name(over.id)}`)
      else {
        const many = groupOf(d.id).length
        say(many > 1 ? `move ${many} agents` : `move ${name(d.id)}`)
      }
    }

    /** Notes a down or an up for the log: cells, the fine position, what is under it. Never a move. */
    const note = (e: ClientPointerEvent, what: string) => {
      const f = e.fine ? ` fine ${e.fine.x.toFixed(2)},${e.fine.y.toFixed(2)}` : ''
      const mods = `${e.shift ? ' shift' : ''}${e.alt ? ' alt' : ''}${e.ctrl ? ' ctrl' : ''}`
      m.logN += 1
      m.log.push({ n: m.logN, line: `${e.type} ${e.button ?? '-'} cell ${e.x},${e.y}${f}${mods} ${what}`.slice(0, 200) })
      if (m.log.length > 40) m.log.splice(0, m.log.length - 40)
    }
    const hitName = (h: Hit | undefined) => (!h ? 'empty' : h.k === 'loop' ? `loop ${h.key}` : h.k === 'ui' ? `button ${h.act}` : `${h.k} ${h.k === 'edge' ? h.id : name(h.id)}`)

    /** Whether the view is 3D or on its way there or back: for looking, not for changing things. */
    const isLook = () => m.orbit.on || morphK(m.orbit, Date.now()) > 0
    /** Into 3D, or back to 2D, from wherever the morph is. */
    const toggle3d = () => {
      const o = m.orbit
      if (!m.fine) return say(NEEDS_PIXELS)
      const now = Date.now()
      const k = morphK(o, now)
      if (!o.on && k === 0) {
        o.turn = 0
        o.elev = ELEVATION
      }
      o.from = k
      o.at = now
      o.on = !o.on
      o.rest = 0
      m.trail = []
      m.tip = undefined
      m.drag = { k: 'none' }
      m.hover = ''
      if (o.on) say('3D: drag to turn it · D for 2D')
      else m.status = ''
    }
    /** The 3D camera back where it begins: the front, from ELEVATION above. */
    const faceFront = () => {
      m.orbit.turn = 0
      m.orbit.elev = ELEVATION
      m.orbit.rest = Date.now() + RESUME_MS
      m.pz = 1
      m.status = ''
    }

    /**
     * The person's zoom, a step of the factor `by` (>1 in): in the flat view it sets `z` (ZOOM_MIN to ZOOM_MAX) and the
     * graph point under the screen point (ax, ay), in cells, stays under it; in the planets view it sets `pz`, the factor
     * on the scale that view chose, about the pane's middle. The zoom then holds: the squeeze leaves it be until the
     * person fits again (`fitView`, `faceFront`) or another graph is shown.
     */
    const zoomBy = (by: number, ax: number, ay: number) => {
      if (!m.vector) return say(ZOOM_DESKTOP)
      if (m.cols <= 0 || m.view.nodes.every(isHub)) return say(ZOOM_NONE)
      const look = isLook()
      const z0 = look ? m.pz : m.z
      const lo = look ? PZ_MIN : ZOOM_MIN
      let z1 = clamp(r2(z0 * by), lo, ZOOM_MAX)
      // A step too small for two places still goes one; one that crosses full size stops there.
      if (z1 === z0 && z0 > lo && z0 < ZOOM_MAX) z1 = clamp(r2(z0 + (by > 1 ? 0.01 : -0.01)), lo, ZOOM_MAX)
      if ((z0 - 1) * (z1 - 1) < 0) z1 = 1
      const pct = (z: number) => `${Math.round(z * 100)}%`
      if (z1 === z0) return say(`zoom ${pct(z0)} is the ${by > 1 ? 'most' : 'least'} · F to fit`)
      m.zoomOn = m.drawn
      if (look) m.pz = z1
      else {
        const gx = ax / m.z + m.ox
        const gy = ay / m.z + m.oy
        m.z = z1
        m.zoomed = true
        // The graph point stays under the anchor; at full size the origin is whole cells, as the flat view has it.
        m.ox = z1 === 1 ? Math.round(clampXY(gx - ax)) : r2(clampXY(gx - ax / z1))
        m.oy = z1 === 1 ? Math.round(clampXY(gy - ay)) : r2(clampXY(gy - ay / z1))
      }
      say(`zoom ${pct(z1)} · F to fit`)
    }
    m.zoomBy = zoomBy

    /** The overlay's buttons. */
    const press = (act: Act) => {
      if (act === 'orbit') toggle3d()
      else if (act === 'zoomIn' || act === 'zoomOut') zoomBy(act === 'zoomIn' ? ZOOM_STEP : 1 / ZOOM_STEP, m.cols / 2, m.rows / 2)
      else if (act === 'fit') {
        if (isLook()) faceFront()
        else fitView()
        m.status = ''
      } else if (act === 'add' && isLook()) say(LOOK)
      else send({ t: 'cmd', cmd: act })
    }
    // The panel's toolbar: as a click on a button here, then the view is posted and drawn again.
    m.press = act => {
      press(act)
      post()
      redraw()
    }

    surface.onPointer((e: ClientPointerEvent) => {
      // The pointer on screen, in cells with their fractions; the graph cell and point under it.
      const fx = e.fine?.x ?? e.x + 0.5
      const fy = e.fine?.y ?? e.y + 0.5
      const gx = m.z === 1 ? e.x + m.ox : Math.floor(fx / m.z + m.ox)
      const gy = m.z === 1 ? e.y + m.oy : Math.floor(fy / m.z + m.oy)
      const px = fx / m.z + m.ox
      const py = fy / m.z + m.oy
      /** How far the pointer has gone since the press, in whole graph cells. */
      const went = (sx: number, sy: number): [number, number] => (m.z === 1 ? [e.x - sx, e.y - sy] : [Math.round((e.x - sx) / m.z), Math.round((e.y - sy) / m.z)])
      const d = m.drag
      if (e.type === 'enter') return
      if (e.type === 'leave') {
        if (d.k !== 'none' || (m.hover === '' && m.tip === undefined)) return
        m.hover = ''
        m.tip = undefined
        m.tipCell = ''
        return redraw()
      }
      if (e.type === 'down') {
        m.isFocused = true
        m.hover = ''
        m.held = 0
        const hit = hitAt(fx, fy)
        note(e, `on ${hitName(hit)}`)
        if (isRight(e.button) && hit && hit.k !== 'ui') {
          // A right-click: what is under it, picked, and its details.
          m.drag = { k: 'none' }
          pickHit(hit, e.alt === true)
          details()
          post()
          return redraw()
        }
        if (!isLook() && (e.button === 'middle' || isRight(e.button) || (!hit && e.shift))) {
          m.drag = { k: 'pan', sx: e.x, sy: e.y, ox: m.ox, oy: m.oy }
          return redraw()
        }
        const press = { sx: e.x, sy: e.y, fx, fy, moved: false, shift: e.shift === true, alt: e.alt === true }
        if (isLook()) {
          // In 3D a press turns the view, or picks what it is on; the buttons work as ever.
          if (hit?.k === 'ui') m.drag = { k: 'item', hit, ...press }
          else m.drag = { k: 'turn', sx: e.x, sy: e.y, fx, fy, turn: m.orbit.turn, elev: m.orbit.elev, hit, moved: false, alt: e.alt === true }
          return redraw()
        }
        // A side chat's moon goes round the sun; another chat's star and a helper's planet go anywhere; neither is wired.
        if ((hit?.k === 'port' || hit?.k === 'node') && isSide(hit.id)) m.drag = { k: 'moon', id: hit.id, ...press }
        else if ((hit?.k === 'port' || hit?.k === 'node') && movable(hit.id)) m.drag = { k: 'node', id: hit.id, x: px, y: py, dx: 0, dy: 0, ...press }
        else if ((hit?.k === 'port' || hit?.k === 'node') && apart(hit.id)) m.drag = { k: 'item', hit: { k: 'node', id: hit.id }, ...press }
        else if (hit?.k === 'port' || (hit?.k === 'node' && e.alt)) {
          m.drag = { k: 'wire', from: hit.id, x: px, y: py, ...press }
          say(hit.id === HUB ? HUB_ONLY : `connect ${name(hit.id)} → ?`)
        } else if (hit?.k === 'node') m.drag = { k: 'node', id: hit.id, x: px, y: py, dx: 0, dy: 0, ...press }
        else if (hit) m.drag = { k: 'item', hit, ...press }
        else m.drag = { k: 'empty', x0: gx, y0: gy, x: gx, y: gy, ...press }
        return redraw()
      }
      if (e.type === 'move') {
        if (d.k === 'none') {
          // No button down: what the pointer is over lights up, and a path being drawn follows it.
          if (e.button) return
          const lit = keyOf(hitAt(fx, fy))
          const cell = `${e.x},${e.y}`
          const follows = m.trail.length > 0 && cell !== m.tipCell
          if (lit === m.hover && !follows) return
          // A button newly under the pointer says what it does, over what was said before.
          if (lit !== m.hover && lit.startsWith('ui:')) m.statusAt = 0
          m.hover = lit
          if (m.trail.length > 0) {
            m.tip = { x: px, y: py }
            m.tipCell = cell
          }
          return redraw()
        }
        if (d.k === 'pan') {
          m.ox = clampXY(d.ox - (e.x - d.sx) / m.z)
          m.oy = clampXY(d.oy - (e.y - d.sy) / m.z)
          return redraw()
        }
        if (d.k === 'turn') {
          if (!d.moved && Math.max(Math.abs(fx - d.fx), Math.abs(fy - d.fy)) < THRESHOLD) return
          d.moved = true
          m.orbit.turn = d.turn - (fx - d.fx) * CELL_W * TURN_PX
          m.orbit.elev = clamp(d.elev + (fy - d.fy) * CELL_H * TILT_PX, 0, Math.PI / 2)
          return redraw()
        }
        if (!d.moved && Math.max(Math.abs(fx - d.fx), Math.abs(fy - d.fy)) < THRESHOLD) return
        d.moved = true
        if (d.k === 'wire') {
          d.x = px
          d.y = py
          hover(d)
        } else if (d.k === 'node') {
          d.x = px
          d.y = py
          ;[d.dx, d.dy] = inView(groupOf(d.id), ...went(d.sx, d.sy))
          hover(d)
        } else if (d.k === 'moon') {
          const c = m.sunAt()
          const st = m.moons.get(d.id)
          if (c && st) {
            st.a = Math.atan2(fy * CELL_H - c.y, fx * CELL_W - c.x)
            st.since = 0
          }
          say(`move ${name(d.id)}`)
        } else if (d.k === 'empty') {
          d.x = gx
          d.y = gy
          say('select')
        }
        return redraw()
      }
      if (e.type !== 'up') return
      m.drag = { k: 'none' }
      const upOn = nodeAt(m.view, px, py)?.node
      const over = d.k === 'turn' ? hitName(hitAt(fx, fy)) : upOn ? name(upOn.id) : 'empty'
      note(e, `${d.k === 'none' ? 'no drag' : `${d.k}${'moved' in d && d.moved ? ' moved' : ''}`} over ${over}`)
      if (d.k === 'none' || d.k === 'pan') return redraw()
      if (d.k === 'turn') {
        const now = Date.now()
        if (d.moved) m.orbit.rest = now + RESUME_MS
        else if (d.hit) {
          // A click picks; a second on the same agent, which in 2D makes a loop, is refused.
          const prev = m.lastNode
          const isDouble = d.hit.k === 'node' && prev?.id === d.hit.id && now - prev.t < DOUBLE_MS
          m.lastNode = d.hit.k === 'node' ? { id: d.hit.id, t: now } : undefined
          pickHit(d.hit, d.alt)
          if (isDouble) say(LOOK)
          else m.status = ''
          if (d.hit.k !== 'ui') inspect()
        } else {
          const c = m.lastClick
          if (c && now - c.t < DOUBLE_MS && Math.abs(c.x - gx) <= 1 && Math.abs(c.y - gy) <= 1) {
            m.lastClick = undefined
            say(LOOK)
          } else {
            m.lastClick = { x: gx, y: gy, t: now }
            select(NO_SEL)
            m.status = ''
          }
        }
        post()
        return redraw()
      }
      if (d.k === 'wire') {
        if (!d.moved) clickNode(d.from, false)
        else {
          m.trail = []
          if (upOn) connect(d.from, upOn.id)
          else say(d.from === HUB ? HUB_ONLY : 'not connected: release on an agent')
        }
      } else if (d.k === 'node') {
        const over = d.moved ? upOn : undefined
        if (!d.moved && apart(d.id)) {
          // A click on a chat's star or a helper picks it, as it did before they could be moved: no step of a path.
          m.trail = []
          pickHit({ k: 'node', id: d.id }, d.alt)
          m.status = ''
          inspect()
        } else if (!d.moved) {
          if (d.shift) {
            const ids = picked()
            const next = ids.includes(d.id) ? ids.filter(i => i !== d.id) : [...ids, d.id]
            select(next.length === 0 ? NO_SEL : { kind: next.length === 1 ? 'node' : 'nodes', ids: next })
            m.trail = []
            m.status = ''
          } else clickNode(d.id, true)
        } else {
          // A body drag is always a move. Let go over another planet, it is set down beside it, never on it and never wired:
          // a line is drawn from the port, with Alt, with L, or on the card.
          const ids = groupOf(d.id)
          let [dx, dy] = inView(ids, ...went(d.sx, d.sy))
          const self = m.view.nodes.find(n => n.id === d.id)
          // Beside a planet the whole team is placed: every member clear of every other planet, and all in view.
          const beside = self && over && over.id !== d.id && !apart(d.id) && !ids.includes(over.id) ? over : undefined
          const spot = beside ? freeShift(m.view, m.view.nodes.filter(n => ids.includes(n.id)), dx, dy, area()) : undefined
          if (beside && !spot) {
            say(`no room beside ${name(beside.id)}`)
          } else {
            if (spot) {
              dx = spot.dx
              dy = spot.dy
            }
            const to = m.view.nodes.filter(n => ids.includes(n.id)).map(n => ({ id: n.id, x: Math.max(MIN_X, Math.min(MAX_XY, n.x + dx)), y: Math.max(MIN_Y, Math.min(MAX_XY, n.y + dy)) }))
            if (dx !== 0 || dy !== 0) send({ t: 'move', to })
            if (ids.length === 1 && m.trail.length === 0) select({ kind: 'node', ids })
            say(ids.length > 1 ? `moved ${ids.length} agents` : `moved ${name(d.id)}`)
          }
        }
      } else if (d.k === 'moon') {
        if (!d.moved) {
          m.trail = []
          pickHit({ k: 'node', id: d.id }, d.alt)
          m.status = ''
          inspect()
        } else {
          // It rests where it was let go, and a busy one goes on round from there; the hooks module keeps the angle.
          const st = m.moons.get(d.id)
          if (st) m.moonSet = { ...m.moonSet, [d.id]: r3(Math.atan2(Math.sin(st.a), Math.cos(st.a))) }
          say(`moved ${name(d.id)}`)
        }
      } else if (d.k === 'item') {
        if (!d.moved && d.hit.k === 'ui') press(d.hit.act)
        else if (!d.moved) {
          m.trail = []
          pickHit(d.hit, d.alt)
          m.status = ''
          inspect()
        }
      } else if (d.k === 'empty') {
        m.trail = []
        if (d.moved) {
          const got = inRect(m.view, d.x0, d.y0, gx, gy)
          const old = d.shift ? picked() : []
          const ids = [...new Set([...old, ...got])]
          select(ids.length === 0 ? NO_SEL : { kind: ids.length === 1 ? 'node' : 'nodes', ids })
          if (ids.filter(i => i !== HUB).length > 1) say(`${ids.length} picked: press I for Make council or Make workforce`)
          else m.status = ''
        } else {
          const now = Date.now()
          const c = m.lastClick
          if (c && e.y < m.rows && now - c.t < DOUBLE_MS && Math.abs(c.x - gx) <= 1 && Math.abs(c.y - gy) <= 1) {
            m.lastClick = undefined
            addAgent(px, py)
          } else {
            m.lastClick = { x: gx, y: gy, t: now }
            if (!d.shift) select(NO_SEL)
            m.status = ''
          }
        }
      }
      post()
      redraw()
    })

    surface.onKey(k => {
      m.isFocused = true
      if (m.drag.k !== 'none') {
        m.drag = { k: 'none' }
        say('cancelled')
        return redraw()
      }
      const key = k.key
      const lower = key.toLowerCase()
      const plain = !k.ctrl && !k.meta
      const one = picked().length === 1 ? picked()[0] : undefined
      const isUndo = lower === 'u' || lower === 'z' || (lower === 'y' && k.ctrl)
      if (plain && lower === 'd') toggle3d()
      else if (plain && (key === '+' || key === '=' || key === '-' || key === '_')) zoomBy(key === '+' || key === '=' ? ZOOM_STEP : 1 / ZOOM_STEP, m.cols / 2, m.rows / 2)
      else if (plain && key === '0') {
        // Back to the automatic fit: F's, in either view.
        if (isLook()) faceFront()
        else fitView()
        m.status = ''
      } else if (isLook() && !isUndo && key !== 'return' && !(plain && lower === 'i')) {
        // In 3D: the arrows turn and tilt the view, F faces the front; whatever would change the graph is refused, except undo and redo, which are let through.
        const o = m.orbit
        if (key === 'left' || key === 'right') o.turn += (key === 'left' ? -1 : 1) * KEY_TURN
        else if (key === 'up' || key === 'down') o.elev = clamp(o.elev + (key === 'up' ? 1 : -1) * KEY_TILT, 0, Math.PI / 2)
        else if (plain && lower === 'f') faceFront()
        else if (key === 'delete' || key === 'backspace' || (plain && 'cnlr'.includes(lower) && lower.length === 1)) say(LOOK)
        else return
        if (key === 'left' || key === 'right' || key === 'up' || key === 'down') {
          o.rest = Date.now() + RESUME_MS
          return redraw()
        }
      } else if (key === 'return') {
        if (m.trail.length >= 2) savePath()
        else send({ t: 'cmd', cmd: 'focus' })
      } else if (key === 'backspace' && m.trail.length > 0) {
        m.trail = m.trail.slice(0, -1)
        if (m.trail.length > 0) select({ kind: 'node', ids: [m.trail[m.trail.length - 1]!] })
        m.status = ''
      } else if (key === 'delete' || key === 'backspace') removeSelection()
      else if (plain && lower === 'c' && one && isSide(one) && m.trail.length === 0) say(CHAT_ONLY)
      else if (plain && lower === 'c') {
        if (m.trail.length > 0 || one) {
          m.trail = m.trail.length > 0 || !one ? [] : [one]
          m.status = ''
        } else say('pick an agent to start a path')
        if (one === HUB && m.trail.length > 0) {
          m.trail = []
          say(HUB_ONLY)
        }
      } else if (plain && lower === 'i') details()
      else if (plain && lower === 'f') {
        fitView()
        m.status = ''
      } else if (plain && lower === 'r') tidy()
      else if (plain && lower === 'n') addAgent(m.ox + m.cols / m.z / 3, m.oy + 3 / m.z)
      else if (plain && lower === 'l') {
        if (one) loopOn(one)
        else say('pick one agent for a loop on it')
      } else if ((lower === 'z' && (k.shift || key === 'Z')) || (lower === 'y' && k.ctrl)) {
        send({ t: 'redo' })
        say('redo')
      } else if (lower === 'u' || lower === 'z') {
        send({ t: 'undo' })
        say('undo')
      } else if (key === 'up' || key === 'down' || key === 'left' || key === 'right') {
        const [dx, dy] = key === 'up' ? [0, -1] : key === 'down' ? [0, 1] : key === 'left' ? [-1, 0] : [1, 0]
        if (!nudge(dx!, dy!)) return redraw()
      } else return
      post()
      redraw()
    })

    // One clock: a press held still opens its details, and an outbox not yet acknowledged goes again.
    // It draws only when a held press comes due, once for it.
    surface.every(TICK_MS, () => {
      const d = m.drag
      if ((d.k === 'node' || d.k === 'wire' || d.k === 'item' || d.k === 'moon') && !d.moved && !(d.k === 'item' && d.hit.k === 'ui')) {
        m.held += 1
        if (m.held === HOLD_TICKS) {
          m.drag = { k: 'none' }
          pickHit(d.k === 'node' || d.k === 'moon' ? { k: 'node', id: d.id } : d.k === 'wire' ? { k: 'node', id: d.from } : d.hit, d.alt)
          details()
          post()
          return redraw()
        }
      }
      if (d.k === 'turn' && !d.moved && d.hit && d.hit.k !== 'ui') {
        m.held += 1
        if (m.held === HOLD_TICKS) {
          m.drag = { k: 'none' }
          pickHit(d.hit, d.alt)
          details()
          post()
          return redraw()
        }
      }
      // The first tick tells the hooks module what is in view, so agents it adds land there.
      if (m.lastPost === 0 && m.cols > 0) post()
      else if (m.outbox.length > 0 && Date.now() - m.lastPost > 800) post()
      else if (m.scene && m.sceneAck !== m.scene.n && Date.now() - m.lastPost > 400) post()
      // In 3D the view turns (but while it is dragged, and for a while after) and is drawn every other tick; the morph every tick.
      const o = m.orbit
      if (!o.on && o.drawn === 0) {
        o.last = 0
        return
      }
      const now = Date.now()
      const dt = o.last ? clamp(now - o.last, 0, 250) : TICK_MS
      o.last = now
      const turning = o.on && m.drag.k !== 'turn' && now >= o.rest
      // While the desktop's SVG turns the scene, the turn follows its clock and nothing is drawn again for it.
      if (turning) o.turn = m.spin ? m.spin.turn + ((now - m.spin.at) * 2 * Math.PI) / TURN_MS : o.turn + (dt * 2 * Math.PI) / TURN_MS
      o.ticks += 1
      if (morphK(o, now) !== o.drawn || (turning && !m.spin && o.ticks % 2 === 0)) redraw()
    })
    surface.setState({ m, v })
  }

  const st = surface.state
  if (st === undefined) return <Box />
  const m = st.m

  // The graph as drawn: the hooks module's, with what it has not acknowledged yet on top.
  if (isRec(props.ack) && props.ack.nonce === m.nonce) {
    m.outbox = m.outbox.filter(o => o.seq > props.ack.seq)
    m.log = m.log.filter(l => l.n > (props.ack.log ?? 0))
  }
  if (isRec(props.sceneAck) && props.sceneAck.nonce === m.nonce && typeof props.sceneAck.n === 'number') {
    m.sceneAck = props.sceneAck.n
    m.acks = true
  }
  m.taken = Array.isArray(props.taken) ? props.taken : []
  let view: Graph = graph
  for (const o of m.outbox) view = applyOp(view, o.op)
  m.view = view
  if (isRec(props.pick) && props.pick.n !== m.pick) {
    m.pick = props.pick.n
    if (view.nodes.some(n => n.id === props.pick.id)) {
      m.sel = { kind: 'node', ids: [props.pick.id] }
      m.trail = []
    }
  }
  const loops = cycles(view)
  m.loops = loops
  // The side chats, as the props have them: SIDE_MAX at most, each with an id of its own that begins `side-`, its name cut short.
  const moons: { id: string; label: string; busy: boolean; a?: number }[] = []
  for (const v of Array.isArray(props.moons) ? (props.moons as unknown[]) : []) {
    if (moons.length >= SIDE_MAX) break
    if (!isRec(v) || typeof v.id !== 'string' || !isSide(v.id) || v.id.length > 80 || moons.some(q => q.id === v.id)) continue
    const label = typeof v.label === 'string' ? v.label.replace(/[⟦⟧⟪⟫§]/g, '').replace(/\s+/g, ' ').trim() : ''
    const a = typeof v.a === 'number' && Number.isFinite(v.a) && Math.abs(v.a) <= 7 ? v.a : undefined
    moons.push({ id: v.id, label: label.length > SIDE_NAME ? `${label.slice(0, SIDE_NAME - 1).trimEnd()}…` : label || 'side chat', busy: v.busy === true, ...(a !== undefined ? { a } : {}) })
  }
  // The agents of each chat the main chat started, as the props have them: by the chat's node id, MINI_MAX at most
  // each, a name cut short; a list for no chat that is drawn, or one that is no list, is left out.
  const minis = new Map<string, { label: string; busy: boolean }[]>()
  for (const [id, list] of isRec(props.minis) ? Object.entries(props.minis as Record<string, unknown>) : []) {
    if (!isChat({ id }) || !Array.isArray(list) || !view.nodes.some(n => n.id === id)) continue
    const kept: { label: string; busy: boolean }[] = []
    for (const v of list as unknown[]) {
      if (kept.length >= MINI_MAX) break
      if (!isRec(v)) continue
      const label = typeof v.label === 'string' ? v.label.replace(/[⟦⟧⟪⟫§]/g, '').replace(/\s+/g, ' ').trim() : ''
      kept.push({ label: label.length > MINI_NAME ? `${label.slice(0, MINI_NAME - 1).trimEnd()}…` : label, busy: v.busy === true })
    }
    if (kept.length > 0) minis.set(id, kept)
  }
  // Each moon rests where it stopped: a new one at the first of the six places round the sun no other moon rests at
  // or set out from; one that stops beside a still one goes on to the nearest free place. Only the desktop's scene
  // moves them.
  const frameNow = Date.now()
  const moonsMove = props.fine !== false && props.vector === true
  for (const id of [...m.moons.keys()]) if (!moons.some(q => q.id === id)) m.moons.delete(id)
  for (const id of Object.keys(m.moonSet)) if (!moons.some(q => q.id === id)) delete m.moonSet[id]
  const freePlace = (near: number, but: string) => {
    const taken = [...m.moons].filter(([id, st]) => id !== but && (Number.isNaN(near) || st.since === 0)).map(([, st]) => st.a)
    const places = SIDE_PLACES.filter(a => !taken.some(t => apartBy(t, a) < SIDE_STEP / 2))
    if (Number.isNaN(near)) return places[0] ?? SIDE_START
    return places.sort((a, b) => apartBy(a, near) - apartBy(b, near))[0] ?? near
  }
  for (const q of moons) {
    const st = m.moons.get(q.id) ?? { label: q.label, a: q.a ?? freePlace(Number.NaN, q.id), since: 0 }
    st.label = q.label
    m.moons.set(q.id, st)
    // The one the person is taking round stays where the pointer has it.
    if (m.drag.k === 'moon' && m.drag.moved && m.drag.id === q.id) continue
    if (q.busy && moonsMove && st.since === 0) st.since = Math.max(1, frameNow)
    else if (!(q.busy && moonsMove) && st.since !== 0) {
      const a = st.a + (2 * Math.PI * ((frameNow - st.since) % MOON_LAP_MS)) / MOON_LAP_MS
      st.since = 0
      const others = [...m.moons].filter(([id, x]) => id !== q.id && x.since === 0).map(([, x]) => x.a)
      st.a = others.some(t => apartBy(t, a) < SIDE_STEP / 2) ? freePlace(a, q.id) : Math.atan2(Math.sin(a), Math.cos(a))
    }
  }
  const live = (id: string) => view.nodes.some(n => n.id === id)
  if (m.sel.kind === 'node' || m.sel.kind === 'nodes') {
    // A side chat's moon stays picked while it is there.
    const ids = m.sel.ids.filter(id => live(id) || m.moons.has(id))
    m.sel = ids.length === 0 ? NO_SEL : { kind: ids.length === 1 ? 'node' : 'nodes', ids }
  } else if (m.sel.kind === 'edge' && !view.edges.some(e => e.id === m.sel.ids[0])) m.sel = NO_SEL
  else if (m.sel.kind === 'loop' && !loops.some(l => l.key === m.sel.ids[0])) m.sel = NO_SEL
  else if (m.sel.kind === 'path' && !view.paths.some(p => p.id === m.sel.ids[0])) m.sel = NO_SEL
  m.trail = m.trail.filter(live)

  const cols = surface.columns
  const rows = surface.rows
  m.cols = cols
  if (cols <= 0 || rows <= 1) return <Box />
  const H = rows - 1
  m.rows = H
  const W = cols * CELL_W
  const HP = H * CELL_H
  const fine = props.fine !== false
  m.fine = fine
  /** The scene as SVG, layer by layer as the original's stage: where the desktop draws it. */
  const vector = fine && props.vector === true
  const hub = view.nodes.find(isHub)
  const isEmpty = !view.nodes.some(n => !isHub(n))
  const drawn = `${props.slug ?? ''}:${isEmpty ? 'empty' : 'drawn'}`
  m.vector = vector
  m.drawn = drawn
  // Another graph shown: the person's zoom is given up, and the squeeze (worked out below for the new graph) is the view's.
  if (m.zoomOn !== drawn && (m.zoomed || m.pz !== 1)) {
    if (m.zoomed) {
      m.z = 1
      m.ox = Math.round(m.ox)
      m.oy = Math.round(m.oy)
    }
    m.zoomed = false
    m.pz = 1
  }
  // The 3D view needs pixels.
  const o = m.orbit
  if (!fine && (o.on || o.drawn > 0)) Object.assign(o, { on: false, from: 0, at: 0, drawn: 0 })
  // ---- the squeeze, where the desktop draws the scene: worked out afresh for a new width or graph, for a pane taller
  // than it has been at them, and when planets have come to be out of view; not when only its height shrinks, as when
  // a sheet opens under the canvas (the view stays where it was then), and not while the person pans or drags.
  const bounds = vector && !isEmpty ? sceneBounds(view, id => minis.has(id), moons.length > 0, view.teams.flatMap(t => orbitOf(view, t) ?? [])) : undefined
  const zKey = `${cols}:${drawn}`
  const bKey = bounds ? [bounds.x0, bounds.y0, bounds.x1, bounds.y1].map(r2).join(',') : ''
  // The pane's own height, when the panel says it: the canvas's rows with no sheet under it, less the status row. The
  // squeeze fits the scene to that, so a pane made shorter pulls it in (and to the planets view, when too short) while a
  // sheet opening under the canvas changes nothing; a canvas given more rows than that is fitted to the rows it has.
  const full = typeof props.full === 'number' && Number.isFinite(props.full) && props.full >= 4 ? Math.min(400, Math.round(props.full)) - 1 : undefined
  const tallNow = () => (full !== undefined ? Math.max(H, full) : m.zKey === zKey ? Math.max(m.tall, H) : H)
  let refit = m.zKey !== zKey || (full !== undefined ? Math.max(H, full) !== m.tall : H > m.tall)
  if (!refit && bKey !== m.bKey && bounds) refit = bounds.x0 < m.ox || bounds.y0 < m.oy || bounds.x1 > m.ox + cols / m.z || bounds.y1 > m.oy + m.tall / m.z
  m.bKey = bKey
  if (m.zoomed) {
    // The person's zoom holds, through redraws, resizes and edits: the squeeze is not worked out again, so it neither
    // replaces the zoom nor sends the view to the planets view. The keys are kept up, for when they fit again.
    if (refit) {
      m.tall = tallNow()
      m.zKey = zKey
    }
    refit = false
  }
  if (refit) {
    m.tall = tallNow()
    m.zKey = zKey
    const fits = bounds ? Math.min(1, cols / (bounds.x1 - bounds.x0 + 1), m.tall / (bounds.y1 - bounds.y0 + 0.5)) : 1
    const z = Math.max(Z_MIN, r3(fits))
    const small = fits < Z_MIN
    if (bounds && (z < 1 || m.z < 1)) {
      // Pulled in, the whole graph is in the middle of the pane; one that does not fit even so, from its top.
      const ox = Math.max(0, (bounds.x0 + bounds.x1 - cols / z) / 2)
      const oy = Math.max(0, small ? bounds.y0 - 0.5 / z : (bounds.y0 + bounds.y1 - m.tall / z) / 2)
      m.ox = z === 1 ? Math.round(ox) : r2(ox)
      m.oy = z === 1 ? Math.round(oy) : r2(oy)
    }
    m.z = z
    // A graph that has come not to fit goes to the planets view, and back to the flat one when it fits again; between
    // those, the view is the one the person set with the toggle.
    if (m.small !== small) {
      m.small = small
      if (o.on !== small) {
        const now = Date.now()
        const k = morphK(o, now)
        if (!o.on && k === 0) Object.assign(o, { turn: 0, elev: ELEVATION })
        Object.assign(o, { from: k, at: now, on: small, rest: 0 })
        m.trail = []
        m.tip = undefined
        m.drag = { k: 'none' }
        m.hover = ''
        m.status = !small ? '' : cols >= 38 ? AUTO_3D : AUTO_3D_SHORT
        m.statusAt = now
      }
    }
  }
  // The wheel, from the panel: once for each count not seen, about the pointer's cell. A malformed one is ignored.
  const wheel = props.zoom
  if (isRec(wheel) && typeof wheel.n === 'number' && Number.isFinite(wheel.n) && wheel.n !== m.zoomN) {
    m.zoomN = wheel.n
    const { by, x, y } = wheel
    if (typeof by === 'number' && typeof x === 'number' && typeof y === 'number' && Number.isFinite(by) && Number.isFinite(x) && Number.isFinite(y) && by !== 0) {
      m.zoomBy(WHEEL_STEP ** -clamp(by, -WHEEL_ROWS, WHEEL_ROWS), clamp(x, 0, cols), clamp(y, 0, H))
      // What is in view changed: the hooks module is told, with the scene or without it.
      void Promise.resolve().then(() => m.postNow())
    }
  }
  // A toolbar button, from the panel: once for each count not seen. A malformed one is ignored.
  const pressed = props.act
  if (isRec(pressed) && typeof pressed.n === 'number' && Number.isFinite(pressed.n) && pressed.n !== m.actN) {
    m.actN = pressed.n
    const act = pressed.act
    if (act === 'orbit' || act === 'fit' || act === 'zoomIn' || act === 'zoomOut') {
      const doIt = m.press
      void Promise.resolve().then(() => doIt(act))
    }
  }
  /** The pane in graph cells, as the flat view shows it. */
  const vw = cols / m.z
  const vh = H / m.z
  // How far into the 3D view the view is now.
  const k3 = fine ? morphK(o, Date.now()) : 0
  o.drawn = k3
  const in3d = k3 > 0
  /** A colour as the engine takes it: in whole cells, without its alpha. */
  const col = (c: string) => (fine ? c : c.slice(0, 7))
  const strong: { weight?: 'semibold'; bold?: boolean } = fine ? { weight: 'semibold' } : { bold: true }
  /** An offset in cells as the engine takes it: to 2 places, or whole. */
  const place = (n: number) => (fine ? r2(n) : Math.round(n))
  // An empty graph: the sun, its name and the hint under it, in the middle.
  const sunRow = Math.max(1, Math.floor((H - 7) / 2))

  // A new size or graph: the sun over the hint when it is alone; else pan so the whole graph shows if it fits, else from its top left.
  const fit = `${cols}x${H}:${drawn}`
  if (m.fitted !== fit && view.nodes.length > 0) {
    // Only the size changed, as when a sheet opens under the canvas or closes: the view stays where it was, as the
    // original's side sheet leaves it, and pans the least that keeps the picked agents whole.
    const isResize = !isEmpty && m.fitted.slice(m.fitted.indexOf(':') + 1) === drawn
    m.fitted = fit
    if (isResize) {
      const ids = m.sel.kind === 'node' || m.sel.kind === 'nodes' ? m.sel.ids : []
      for (const n of view.nodes.filter(x => ids.includes(x.id))) {
        const f = footprint(n)
        if (f.x1 > m.ox + vw) m.ox = clampXY(f.x1 - vw)
        if (f.x0 < m.ox) m.ox = clampXY(f.x0 - 1)
        if (f.y1 > m.oy + vh) m.oy = clampXY(f.y1 - vh)
        if (n.y - 1 < m.oy) m.oy = clampXY(n.y - 1)
      }
    } else if (isEmpty && hub) {
      m.ox = clampXY(Math.round(hub.x + 0.5 - cols / 2))
      m.oy = clampXY(hub.y - sunRow)
    } else {
      const b = drawnBounds(view)!
      if (m.z < 1) {
        // Pulled in, the view is the squeeze's: the whole graph in the middle.
      } else {
        if (b.x0 < m.ox || b.x1 > m.ox + cols) m.ox = clampXY(b.x1 - b.x0 <= cols ? Math.round((b.x0 + b.x1 - cols) / 2) : b.x0 - 1)
        if (b.y0 < m.oy || b.y1 > m.oy + H) m.oy = clampXY(b.y1 - b.y0 <= H ? Math.round((b.y0 + b.y1 - H) / 2) : b.y0)
      }
    }
  }
  const d = m.drag

  // A node dragged over empty space is drawn where it would land.
  let shown = view
  if (d.k === 'node' && d.moved) {
    const over = nodeAt(view, d.x, d.y)?.node
    if (!over || over.id === d.id || isChat({ id: d.id }) || d.id.startsWith('sub-')) {
      const ids = withTeams(view, m.sel.kind === 'nodes' && m.sel.ids.includes(d.id) ? m.sel.ids : [d.id])
      shown = applyOp(view, { t: 'move', to: view.nodes.filter(n => ids.includes(n.id)).map(n => ({ id: n.id, x: Math.max(MIN_X, n.x + d.dx), y: Math.max(MIN_Y, n.y + d.dy) })) })
    }
  }
  const byId = new Map(shown.nodes.map(n => [n.id, n]))
  /** The council seats, each with the size of its council: small, with no `×N`, and in a crowded council no name drawn. */
  const seatN = seatsOf(shown)
  const poolIn = (n: GNode) => (seatN.has(n.id) ? '' : poolOf(n))
  const crowded = (n: GNode) => (seatN.get(n.id) ?? 0) > SEAT_NAMES_MAX
  const inLoop = new Map<string, Cycle>()
  for (const c of loops) for (const id of c.edges) if (!inLoop.has(id)) inLoop.set(id, c)
  const selLoop = m.sel.kind === 'loop' ? loops.find(l => l.key === m.sel.ids[0]) : undefined
  const selPath = m.sel.kind === 'path' ? view.paths.find(p => p.id === m.sel.ids[0]) : undefined
  const selNodes = m.sel.kind === 'node' || m.sel.kind === 'nodes' ? m.sel.ids : []
  const trail = m.trail
  const onTrail = new Set(trail)
  const isDrawing = trail.length > 0 && d.k === 'none'
  const active = new Set(Array.isArray(props.active) ? props.active.filter(x => typeof x === 'string') : [])
  const running = new Set(Array.isArray(props.running) ? props.running : [])
  const asks = new Set(Array.isArray(props.waiting) ? props.waiting.filter(x => typeof x === 'string') : [])
  const doingOf = (id: string): Doing | undefined => {
    const v = isRec(props.live) ? props.live[id] : undefined
    if (!isRec(v) || typeof v.zone !== 'string' || !(v.zone in SIGNS)) return undefined
    const recent = (Array.isArray(v.recent) ? v.recent : [])
      .filter(isRec)
      .filter(r => typeof r.zone === 'string' && r.zone in SIGNS)
      .slice(0, 5)
      .map(r => ({ zone: r.zone as string, status: typeof r.status === 'string' ? r.status : '' }))
    const verb = typeof v.verb === 'string' ? v.verb.replace(/\s+/g, ' ').trim().slice(0, 30) : ''
    const target = typeof v.target === 'string' ? v.target.replace(/\s+/g, ' ').trim() : ''
    return { zone: v.zone, verb: verb || 'using', target, status: typeof v.status === 'string' ? v.status : '', recent }
  }
  const costOf = (id: string) => {
    const c = isRec(props.cost) ? props.cost[id] : undefined
    return typeof c === 'number' && Number.isFinite(c) && c > 0 ? c : undefined
  }
  const stateOf = (key: string) => {
    const s = isRec(props.states) ? props.states[key] : undefined
    return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, 14) : ''
  }

  // The lines lit: the one picked or under the pointer, and the whole path it is on; a path or loop picked; the path being drawn.
  const hot = new Set<string>()
  const lightPathOf = (id: string) => {
    const p = view.paths.find(q => pathEdges(view, q).includes(id))
    for (const e of p ? pathEdges(view, p) : [id]) hot.add(e)
  }
  if (m.sel.kind === 'edge' && m.sel.ids[0]) hot.add(m.sel.ids[0])
  if (selPath) for (const id of pathEdges(view, selPath)) hot.add(id)
  if (selLoop) for (const id of selLoop.edges) hot.add(id)
  if (m.hover.startsWith('edge:')) lightPathOf(m.hover.slice(5))
  const pending: [string, string][] = []
  for (let i = 0; i + 1 < trail.length; i++) {
    const e = view.edges.find(x => x.from === trail[i] && x.to === trail[i + 1])
    if (e) hot.add(e.id)
    else pending.push([trail[i]!, trail[i + 1]!])
  }

  // ---- shapes, in pixels; each a plain Box of its own, never a bordered one: off the terminal a border brings the
  // surface's own padding, so a small bordered box grows past the size it is given.
  // (Never a variable called h here: JSX is compiled to calls of it.)
  /** A box `w` by `tall` pixels from the screen point (x, y), filled. */
  const rectAt = (x: number, y: number, w: number, tall: number, color: string) => (
    <Box position="absolute" left={r3(x / CELL_W)} top={r3(y / CELL_H)} width={r3(w / CELL_W)} height={r3(tall / CELL_H)} backgroundColor={color} />
  )
  /** A filled disc of radius `r` pixels centred on `p`: boxes laid over each other, so in the colour it shows over the ground. */
  const discAt = (out: RenderNode[], p: Pt, r: number, color: string, k?: number) => {
    const c = solid(color)
    for (const b of discBoxes(r, k)) out.push(rectAt(p.x - b.w / 2, p.y - b.h / 2, b.w, b.h, c))
  }
  /** A pill `w` by `tall` pixels from the screen point (x, y): a box with a disc at each end. */
  const pillAt = (out: RenderNode[], x: number, y: number, w: number, tall: number, color: string) => {
    const r = tall / 2
    const c = solid(color)
    if (w > tall) out.push(rectAt(x + r, y, w - tall, tall, c))
    discAt(out, { x: x + r, y: y + r }, r, c)
    discAt(out, { x: x + Math.max(r, w - r), y: y + r }, r, c)
  }
  /** A ring `width` pixels wide whose outside has radius `r`: a disc, the ground over its middle. */
  const ringAt = (out: RenderNode[], p: Pt, r: number, width: number, color: string) => {
    discAt(out, p, r, color)
    discAt(out, p, r - width, GROUND)
  }
  /** A zone's sign `size` pixels across, centred on `p`. */
  const signAt = (out: RenderNode[], zone: string, p: Pt, size: number, color: string, t = 1.2) => {
    const x0 = p.x - size / 2
    const y0 = p.y - size / 2
    for (const r of signRuns(zone, size, t))
      out.push(<Box position="absolute" left={r3((x0 + r.x) / CELL_W)} top={r3((y0 + r.y) / CELL_H)} width={r3(r.w / CELL_W)} height={r3(r.tall / CELL_H)} backgroundColor={color} />)
  }
  const glowAt = (p: Pt, across: number, tall: number, color: string, blur: number) => (
    <Box position="absolute" left={r2(p.x / CELL_W - across / 2)} top={r2(p.y / CELL_H - tall / 2)} width={across} height={tall} borderStyle="round" borderColor={CLEAR} backgroundColor={color} blur={blur} />
  )
  /** A line of text centred on the screen x `x` (pixels), on screen row `row`; `more` after it in muted. */
  const textAt = (x: number, row: number, text: string, style: Record<string, unknown>, more = '') => (
    <Box position="absolute" left={place(Math.max(0, Math.min(cols - text.length - more.length, x / CELL_W - (text.length + more.length) / 2)))} top={row} width={text.length + more.length}>
      <Text mono wrap="clip" {...style}>
        {more ? [text, <Text color={MUTED}>{more}</Text>] : text}
      </Text>
    </Box>
  )
  /** A line of text from screen cell (x, row). */
  const textFrom = (x: number, row: number, text: string, style: Record<string, unknown>) => (
    <Box position="absolute" left={x} top={row} width={text.length}>
      <Text mono wrap="clip" {...style}>
        {text}
      </Text>
    </Box>
  )

  /** A planet's centre on screen in the flat view, in pixels. */
  const flat = (n: GNode): Pt => ({ x: (n.x + 0.5 - m.ox) * CELL_W * m.z, y: (n.y + 1 - m.oy) * CELL_H * m.z })
  const teamOf = new Map<string, number>()
  // The sun leads a team the main chat manages itself: it is in no team, so it keeps its own look and place.
  shown.teams.forEach((t, i) => [t.lead, ...t.members].forEach(id => id === HUB || teamOf.has(id) || teamOf.set(id, i)))

  /** The most letters of a name at the scale `k`: all of it down to NAME_MIN, fewer below. */
  const nameMax = (k: number) => (k >= NAME_MIN ? 99 : Math.max(6, Math.floor((16 * k) / NAME_MIN)))
  // ---- the 3D view: where each planet is on screen, its size and its depth; the sky and the rings behind it all.
  const P3 = new Map<string, { x: number; y: number; s: number; depth: number }>()
  /** The 3D view's rings, as points round each, and its stars: drawn behind all, in what room the lines leave. */
  const ringPts: { x: number; y: number; depth: number }[][] = []
  const starDots: RenderNode[] = []
  const starSvg: string[] = []
  // On the desktop, once the morph is done and nothing holds the turn, the SVG turns the scene itself, smoothly: it is
  // drawn at the turn it had when the turning began, and posted again only when something else changes.
  const miniAll = [...minis.values()].flat()
  const spinKey = `${W}x${HP}:${shown.nodes.length}:${shown.edges.length}:${shown.teams.length}:${moons.length}:${moons.filter(q => q.busy).length}:${miniAll.length}:${miniAll.filter(q => q.busy).length}`
  const spinning = vector && k3 === 1 && o.on && d.k !== 'turn' && Date.now() >= o.rest && m.spinOff !== spinKey
  if (!spinning) m.spin = undefined
  else if (!m.spin) m.spin = { turn: o.turn, at: Date.now() }
  const turn0 = m.spin?.turn ?? o.turn
  // The pairs of a running check: an implementer and its verifier on one ring, the check one half and the fix the other.
  // They are found by the names the drawing gives them (`pair-3` with `chk-3-c` to it and `chk-3-f` back); the pair is
  // live while either half is lit, and a finished one stops going round where it was.
  const ringPairs = shown.nodes.filter(isPair).flatMap(b => {
    const n = b.id.slice(PAIR_ID.length)
    const go = shown.edges.find(e => e.id === `${CHECK_ID}${n}-c`)
    const back = shown.edges.find(e => e.id === `${CHECK_ID}${n}-f`)
    const a = go ? byId.get(go.from) : undefined
    return a && go && back && go.to === b.id && back.from === b.id && back.to === a.id && !isPair(a) ? [{ a, b, go, back, live: active.has(go.id) || active.has(back.id) }] : []
  })
  /** The two planets of a ring, either way round: a line between them is an arc of the ring. */
  const onRing = new Set(ringPairs.flatMap(p => [`${p.a.id}>${p.b.id}`, `${p.b.id}>${p.a.id}`]))
  const pairOf3 = new Map(ringPairs.map(p => [p.b.id, p]))
  const nowTurn = m.spin ? m.spin.turn + ((Date.now() - m.spin.at) * 2 * Math.PI) / TURN_MS : turn0
  for (const p of ringPairs) {
    if (p.live) m.pairStop.delete(p.b.id)
    else if (!m.pairStop.has(p.b.id)) m.pairStop.set(p.b.id, nowTurn)
  }
  for (const id of [...m.pairStop.keys()]) if (!pairOf3.has(id)) m.pairStop.delete(id)
  // In the planets view a team's members are moons of their manager, a planet of the canvas: each has one manager (the
  // first team that has it, and never one that is under it) and no lane round the sun. The sun's team is not one.
  const managerOf = new Map<string, string>()
  const moonsOf = new Map<string, GNode[]>()
  for (const t of shown.teams) {
    const crew = orbiting(shown, t)
    if (!crew || isChat(crew.lead)) continue
    for (const n of crew.members) {
      if (n.id === crew.lead.id || isChat(n) || managerOf.has(n.id)) continue
      let up: string | undefined = crew.lead.id
      while (up !== undefined && up !== n.id) up = managerOf.get(up)
      if (up === n.id) continue
      managerOf.set(n.id, crew.lead.id)
      moonsOf.set(crew.lead.id, [...(moonsOf.get(crew.lead.id) ?? []), n])
    }
  }
  /** How many managers are over a planet: none for one on a lane round the sun. */
  const levelOf = (id: string) => {
    let k = 0
    for (let up = managerOf.get(id); up !== undefined; up = managerOf.get(up)) k++
    return k
  }
  /** How far a manager's moons, and theirs, reach from it at full size, in pixels, ball and all. */
  const systemR = (id: string): number => {
    const kids = moonsOf.get(id)
    const own = kids ? TEAM_ORBIT * TEAM_SHRINK ** levelOf(id) + Math.max(PLANET_R * TEAM_SIZE * 1.3, ...kids.map(q => systemR(q.id))) : 0
    return ringPairs.some(p => p.a.id === id) ? Math.max(own, PAIR_ORBIT + PLANET_R * PAIR_SIZE * 1.3) : own
  }
  /** The moons, those of a lane's planets first, so a manager is placed before its members. */
  const moonOrder = [...managerOf.keys()].flatMap(id => byId.get(id) ?? []).sort((a, b) => levelOf(a.id) - levelOf(b.id))
  /** Puts each planet where the turn `turn` has it. */
  let place3 = (_turn: number) => {}
  /** Each ring's near and far halves at the turn `turn`, as arcs: what the turning scene's rings are drawn with. */
  let halvesAt = (_turn: number): { near: string; far: string }[] => []
  if (in3d) {
    const agents = shown.nodes.filter(n => !isHub(n))
    /** The agents with a lane round the sun: all but a team's members, which go round their manager. */
    const lanes = agents.filter(n => !managerOf.has(n.id) && !pairOf3.has(n.id))
    // A group: a team, else the group the agent is set in, else the first drawn path it is on, else the rest.
    const groupOf3 = (n: GNode) => {
      const t = teamOf.get(n.id)
      if (t !== undefined && !managerOf.has(n.id) && !moonsOf.has(n.id)) return `t${t}`
      if (n.group !== undefined && GROUP.test(n.group)) return `g${n.group}`
      const p = shown.paths.findIndex(q => q.nodes.includes(n.id))
      return p >= 0 ? `p${p}` : 'rest'
    }
    // The sun in the middle of the canvas under the top line, and the room from there to each side.
    const top = CELL_H * 1.2
    const pad = 4
    const cx = W / 2
    const cy = (top + HP - pad) / 2
    const room = { l: cx - pad, r: W - pad - cx, t: cy - top, b: HP - pad - cy }
    const centre = hub ?? (agents[0] as GNode | undefined)
    /** What is drawn round an agent's middle at the scale `k`: its ball (a small sun's planets with it), and its name unless the figure is `bare`. */
    const reachOf = (n: GNode, k: number, bare: boolean): Reach => {
      const R = (isChat(n) ? (minis.has(n.id) ? MINI_ORBIT + MINI_BALL : MINI_RING) : nodeRadius(shown, n)) * k
      const ts = k < 1 ? Math.max(k, NAME_MIN) : 1
      // A manager's moons go round it: they are room it needs, too.
      const moons = systemR(n.id) * k
      const edge = Math.max(R, moons) + (HALO_GAP + 2) * k
      if (bare) return { l: -edge, r: edge, t: -edge, b: edge }
      const half = Math.max(edge, ((Math.min(nameMax(k), labelOf(n).length) + poolIn(n).length + (costOf(n.id) !== undefined ? 8 : 0)) * CELL_W * ts) / 2)
      return { l: -half, r: half, t: -edge, b: Math.max(R, moons) + (6 + CELL_H + (isChat(n) ? 13 : 0)) * ts }
    }
    const key = `${vector ? 'v' : 'p'}${W}x${HP}:${centre ? `${centre.x},${centre.y}` : ''}:${lanes.map(n => `${n.id}@${n.x},${n.y}:${groupOf3(n)}:${labelOf(n).length + poolIn(n).length}:${costOf(n.id) !== undefined}:${minis.has(n.id) ? 1 : 0}:${systemR(n.id)}:${nodeRadius(shown, n)}`).join(';')}`
    if (m.fig?.key !== key) {
      const figAt = (k: number, bare: boolean) =>
        figureOf(
          key,
          lanes.map(n => ({ id: n.id, dx: centre ? (n.x - centre.x) * CELL_W : 0, dy: centre ? (n.y - centre.y) * CELL_H : 0, group: groupOf3(n), reach: reachOf(n, k, bare) })),
          room,
        )
      // Full size where the rings are as wide as the flat view has the agents from the sun, or RING_FULL; where the
      // pane makes them narrower, the next scale down whose rings are wide for it, to P_MIN; and at that, rings too
      // narrow for names are fitted for the balls alone.
      const wide = centre && lanes.length > 0 ? (lanes.reduce((t, n) => t + Math.hypot((n.x - centre.x) * CELL_W, (n.y - centre.y) * CELL_H), 0) / lanes.length) * 1.08 : RING_FULL
      const full = Math.min(wide, RING_FULL)
      let ps = 1
      let fig = figAt(1, false)
      let bare = false
      if (vector) {
        for (const k of P_STEPS) {
          if (fig.R >= full * ps) break
          ps = k
          fig = figAt(k, false)
        }
        if (ps === P_MIN && fig.R < Math.min(wide, RING_NAMES)) {
          bare = true
          fig = figAt(ps, true)
        }
      }
      m.fig = { ...fig, ps, bare }
    }
    const fig = m.fig!
    /** The rings' radius as drawn: the figure's, times the person's zoom (which the planets' scale has a share of too). */
    const R3 = fig.R * m.pz
    const cam = (p: number[], turn = turn0) => {
      const a = aim(p, turn, o.elev)
      const s = PERSPECTIVE / (PERSPECTIVE - a.depth)
      return { x: cx + a.x * s * R3, y: cy - a.up * s * R3, depth: a.depth }
    }
    // The stars: a field from a fixed seed, a quarter taller than the view above and below, shifting the view's width
    // in a whole turn (so a turning scene's sky goes round with no seam) and a third of the agents' pace as it tilts;
    // fading in and out with the morph. The desktop's are more, larger and brighter, a few of them twinkling.
    const dots = Math.min(STARS, Math.round((W * HP * 1.5) / 9000))
    const stars = Math.max(dots, vector ? Math.min(SVG_STARS, Math.round((W * HP * 1.5) / 4200)) : 0)
    const lift = ((o.elev - ELEVATION) * R3) / 3
    for (let i = 0; i < stars; i++) {
      const kind = Math.floor(skyHash(SKY_SEED + i, 3) * 10)
      const x = (((skyHash(SKY_SEED + i, 1) * W - (turn0 * W) / (2 * Math.PI)) % W) + W) % W
      const y = (-0.25 + skyHash(SKY_SEED + i, 2) * 1.5) * HP + lift
      if (y < CELL_H || y > HP - 2) continue
      if (i < dots) {
        const size = kind < 9 ? 1.2 : 1.8
        starDots.push(rectAt(x, y, size, size, `${INK}${hex2((kind < 6 ? 0.16 : kind < 9 ? 0.22 : 0.3) * k3)}`))
      }
      if (!vector) continue
      const r = kind < 6 ? 0.8 : kind < 9 ? 1.05 : 1.45
      const op = f2((kind < 6 ? 0.34 : kind < 9 ? 0.5 : 0.78) * k3)
      const tw = kind >= 8 ? ` class="tw" style="animation-delay:-${Math.round(skyHash(SKY_SEED + i, 4) * 4000)}ms"` : ''
      const one = (sx: number) => `<circle cx="${f1(sx)}" cy="${f1(y)}" r="${r}" opacity="${op}"${tw}/>`
      // A turning sky is drawn twice, a view's width apart, and slides one width in a turn.
      starSvg.push(one(x) + (spinning ? one(x + W) : ''))
    }
    // The rings, rising with the morph from their circles seen from straight above: a thin line, the far half fainter.
    const placed = fig.groups.map(g => ({ g, ring: ringOf(g.node, g.tilt, k3) }))
    for (const { ring } of placed)
      ringPts.push(
        Array.from({ length: RING_POINTS + 1 }, (_, i) => {
          const p = ring.on((i / RING_POINTS) * 2 * Math.PI)
          const q = cam(p)
          const fx = cx + p[0]! * R3
          const fy = cy - p[1]! * R3
          return { x: fx + (q.x - fx) * k3, y: fy + (q.y - fy) * k3, depth: q.depth }
        }),
      )
    place3 = (turn: number) => {
      /** Where each planet goes in the end, a manager's before its moons': on screen, and how near and large. */
      const end = new Map<string, { x: number; y: number; depth: number; s: number }>()
      for (const { g, ring } of placed)
        for (const x of g.members) {
          const n = byId.get(x.id)
          if (!n) continue
          const q = cam(ring.place(x.az), turn)
          const b = flat(n)
          end.set(n.id, { x: q.x, y: q.y, depth: q.depth, s: 1 + (0.3 * (q.depth + 1)) / 2 })
          P3.set(n.id, { x: b.x + (q.x - b.x) * k3, y: b.y + (q.y - b.y) * k3, s: 1 + (k3 * 0.3 * (q.depth + 1)) / 2, depth: q.depth })
        }
      /** A check's two planets: opposite on a small tilted circle round the implementer's place, going round while it runs. */
      const placePair = (p: (typeof ringPairs)[number]) => {
        const from = end.get(p.a.id)
        if (!from) return
        const t = p.live ? turn : (m.pairStop.get(p.b.id) ?? turn)
        const base = ((seedOf(p.a.id) % 360) * Math.PI) / 180 + PAIR_LAPS * t
        const reach = PAIR_ORBIT * (fig.ps ?? 1) * m.pz * from.s
        const spots = [p.a, p.b].map((n, i) => {
          const a = base + i * Math.PI
          const e = aim([Math.cos(a), -Math.sin(a) * Math.cos(TEAM_TILT), -Math.sin(a) * Math.sin(TEAM_TILT)], turn, o.elev)
          const depth = from.depth + (e.depth * reach) / R3
          const s = (1 + (0.3 * (clamp(depth, -1, 1) + 1)) / 2) * (1 + 0.15 * e.depth) * PAIR_SIZE
          return { n, q: { x: from.x + e.x * reach, y: from.y - e.up * reach, depth, s } }
        })
        for (const { n, q } of spots) {
          end.set(n.id, q)
          const b = flat(n)
          P3.set(n.id, { x: b.x + (q.x - b.x) * k3, y: b.y + (q.y - b.y) * k3, s: 1 + (q.s - 1) * k3, depth: q.depth })
        }
      }
      // The pairs of the planets on a lane go first, so a manager's moons go round where its planet is now.
      for (const p of ringPairs) if (!managerOf.has(p.a.id)) placePair(p)
      // A team's members: each on a small tilted circle round its manager, evenly apart, going round as the scene turns.
      for (const n of moonOrder) {
        const up = managerOf.get(n.id)!
        const from = end.get(up)
        const mates = moonsOf.get(up)!
        if (!from) continue
        const level = levelOf(up)
        const a = ((seedOf(up) % 360) * Math.PI) / 180 + (2 * Math.PI * mates.findIndex(q => q.id === n.id)) / mates.length + TEAM_LAPS * turn
        const e = aim([Math.cos(a), -Math.sin(a) * Math.cos(TEAM_TILT), -Math.sin(a) * Math.sin(TEAM_TILT)], turn, o.elev)
        const reach = TEAM_ORBIT * TEAM_SHRINK ** level * (fig.ps ?? 1) * m.pz * from.s
        const depth = from.depth + (e.depth * reach) / R3
        const s = (1 + (0.3 * (clamp(depth, -1, 1) + 1)) / 2) * (1 + 0.15 * e.depth) * (seatN.has(n.id) ? 1 : TEAM_SIZE)
        const q = { x: from.x + e.x * reach, y: from.y - e.up * reach, depth, s }
        end.set(n.id, q)
        const b = flat(n)
        P3.set(n.id, { x: b.x + (q.x - b.x) * k3, y: b.y + (q.y - b.y) * k3, s: 1 + (s - 1) * k3, depth })
      }
      for (const p of ringPairs) if (managerOf.has(p.a.id)) placePair(p)
      if (hub) {
        const b = flat(hub)
        P3.set(hub.id, { x: b.x + (cx - b.x) * k3, y: b.y + (cy - b.y) * k3, s: 1 + 0.15 * k3, depth: 0 })
      }
    }
    place3(turn0)
    // A ring's near half is the half of it nearer than the sun, between where its depth is nought: each half two
    // quarter arcs, each a cubic through the arc's ends with its handles along the ring, seen as the camera sees them.
    halvesAt = (turn: number) =>
      placed.map(({ ring }) => {
        const nearest = Math.atan2(aim(ring.on(Math.PI / 2), turn, o.elev).depth, aim(ring.on(0), turn, o.elev).depth)
        const along = (u: number) => {
          const a = ring.on(u + 1e-4)
          const b = ring.on(u - 1e-4)
          return a.map((v, i) => (v - b[i]!) / 2e-4)
        }
        const half = (u0: number) => {
          let path = ''
          for (let q = 0; q < 2; q++) {
            const u1 = u0 + (q * Math.PI) / 2
            const u2 = u1 + Math.PI / 2
            const p1 = ring.on(u1)
            const p2 = ring.on(u2)
            const t1 = along(u1)
            const t2 = along(u2)
            const c1 = cam(p1.map((v, i) => v + ARC_HANDLE * t1[i]!), turn)
            const c2 = cam(p2.map((v, i) => v - ARC_HANDLE * t2[i]!), turn)
            const e = cam(p2, turn)
            if (q === 0) {
              const s0 = cam(p1, turn)
              path += `M${f1(s0.x)} ${f1(s0.y)}`
            }
            path += `C${f1(c1.x)} ${f1(c1.y)} ${f1(c2.x)} ${f1(c2.y)} ${f1(e.x)} ${f1(e.y)}`
          }
          return path
        }
        return { near: half(nearest - Math.PI / 2), far: half(nearest + Math.PI / 2) }
      })
  } else m.fig = undefined
  /**
   * The scene's scale: the squeeze's (or the person's zoom) in the flat view, the figure's own times the person's zoom
   * in the planets view, the morph between them. It can pass 1 when zoomed in; the names' type then stays at full size.
   */
  const S = in3d ? r3(m.z + ((m.fig?.ps ?? 1) * m.pz - m.z) * k3) : m.z
  /** The names' type at that scale: no smaller than NAME_MIN of its size, and no larger than full size. */
  const TS = S < 1 ? Math.max(S, NAME_MIN) : 1
  /** The planets view's rings as drawn, in pixels: the figure's, times the person's zoom. */
  const figR = (m.fig?.R ?? RING_TIGHT) * m.pz
  /** Whether the planets view's rings are too narrow for names: the figure's own, or the person's zoom brought them there (or back from it). */
  const ringsBare = m.pz === 1 ? m.fig?.bare === true : (m.fig?.bare === true || m.pz < 1) && figR < RING_NAMES
  /**
   * Only the sun's name and those of what is picked or pointed at: in the planets view with rings too narrow for names;
   * in the flat view zoomed out past the squeeze's own limit, where the names would pile up.
   */
  const bare = k3 > 0.5 ? in3d && ringsBare : S < Z_MIN
  /** With rings narrow, but not that narrow: the names of the planets on the near half of their rings. */
  const tight = in3d && k3 > 0.5 && vector && !bare && figR < RING_TIGHT
  const isNear = (n: GNode) => (P3.get(n.id)?.depth ?? 0) >= NEAR_NAMES
  /** A planet's centre on screen, in pixels. */
  const at = (n: GNode): Pt => P3.get(n.id) ?? flat(n)
  /** A planet's radius on screen, in pixels: larger the nearer it is in 3D, smaller as the scene is pulled in. */
  const rad = (n: GNode) => ballOf(shown, n) * (P3.get(n.id)?.s ?? 1) * S
  /** The agents of a chat's small sun, and how far its system reaches from its middle on screen. */
  const minisOf = (n: GNode) => (isChat(n) ? (minis.get(n.id) ?? []) : [])
  const systemOf = (n: GNode) => (minisOf(n).length > 0 ? ((MINI_ORBIT + MINI_BALL) * rad(n)) / MINI_R : (MINI_RING * rad(n)) / MINI_R)
  // ---- names, where the scene is pulled in past NAME_MIN and their type no longer shrinks with the distances. In the
  // flat view a name keeps all the letters that stay off its neighbours' names and balls; in the planets view, where
  // the planets go round, as many as the scale leaves. One cut keeps both its ends, so councillor-opus and
  // councillor-sonnet still read apart.
  /** A letter of the names' type, about, in pixels. */
  const LETTER = 6.2 * TS
  const wordsOf = (n: GNode) => (isHub(n) ? HUB_NAME.length * 9 * TS : crowded(n) ? 0 : (labelOf(n).length + poolIn(n).length) * LETTER)
  /** The rows of pixels a node's name is drawn over. */
  const nameBand = (n: GNode): [number, number] => {
    const from = at(n).y + (isChat(n) ? systemOf(n) : rad(n))
    return [from + 3 * TS, from + (isHub(n) ? 30 : isChat(n) ? 32 : 22) * TS]
  }
  const lettersOf = (n: GNode) => {
    if (S >= NAME_MIN) return 99
    if (in3d) return nameMax(S)
    const C = at(n)
    const [t0, t1] = nameBand(n)
    let half = 999
    for (const q of shown.nodes) {
      if (q.id === n.id) continue
      const Q = at(q)
      const dx = Math.abs(Q.x - C.x)
      const [u0, u1] = nameBand(q)
      // Beside another name: half the way to it, or all that its own letters leave.
      if (u0 < t1 && u1 > t0) half = Math.min(half, Math.max(dx / 2 - 2, dx - wordsOf(q) / 2 - 4))
      // Beside a ball: up to its rim.
      const R = isChat(q) ? systemOf(q) : rad(q)
      if (Q.y - R < t1 && Q.y + R > t0) half = Math.min(half, dx - R - 3)
    }
    return Math.max(5, Math.floor((2 * half) / LETTER))
  }
  const cut = (text: string, n: GNode) => {
    const max = lettersOf(n)
    if (text.length <= max) return text
    const head = Math.ceil((max - 1) / 2)
    return `${text.slice(0, head)}…${text.slice(text.length - (max - 1 - head))}`
  }
  /** The point a line from `a` towards `b` leaves `a`'s planet, the point it meets `b`'s, and the way it goes. */
  const rims = (a: Pt, b: Pt, ra: number, rb: number) => {
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1
    const u = { x: (b.x - a.x) / len, y: (b.y - a.y) / len }
    return { u, len, s: { x: a.x + u.x * (ra + 1), y: a.y + u.y * (ra + 1) }, t: { x: b.x - u.x * (rb + 1), y: b.y - u.y * (rb + 1) } }
  }
  // ---- the side chats' moons: where each is. Flat, on a circle SIDE_GAP out from the sun's rim; in 3D on their own
  // plane through the sun, tilted SIDE_TILT from the planets', which turns with the view: nearer is larger.
  const moonReach = hub ? rad(hub) + SIDE_GAP * S : 0
  const moonPose = (a: number, turn: number) => {
    const C = hub ? at(hub) : { x: 0, y: 0 }
    const x = C.x + moonReach * Math.cos(a)
    const y = C.y + moonReach * Math.sin(a)
    if (!in3d) return { x, y, s: S, depth: 1 }
    const q = aim([Math.cos(a), -Math.sin(a) * Math.cos(SIDE_TILT), -Math.sin(a) * Math.sin(SIDE_TILT)], turn, o.elev)
    return { x: x + (C.x + q.x * moonReach - x) * k3, y: y + (C.y - q.up * moonReach - y) * k3, s: (1 + 0.25 * q.depth * k3) * S, depth: q.depth }
  }
  /** The angle a moon is at round the sun at a time: where it rests, and on from there while it is busy. */
  const angleAt = (st: { a: number; since: number }, t: number) => st.a + (st.since ? (2 * Math.PI * (t - st.since)) / MOON_LAP_MS : 0)
  /** The view's turn at a time: the turning scene's own, else the one drawn. */
  const turnAt = (t: number) => (m.spin ? m.spin.turn + ((t - m.spin.at) * 2 * Math.PI) / TURN_MS : turn0)

  const spots: Spot[] = []
  const segs: Seg[] = []
  const rings: Machine['rings'] = []
  const glows: { p: Pt; across: number; tall: number; c: string; b: number }[] = []
  const labels: RenderNode[] = []
  /** Each line with its arrowhead, the ones lit last: cut whole, if any are cut. */
  const lines: Line[] = []
  const sv = { sky: [] as string[], flare: [] as string[], under: [] as string[], edges: [] as string[], hot: [] as string[], loops: [] as string[], wire: [] as string[], nodes: [] as string[], top: [] as string[] }
  const isPicking = m.sel.kind !== 'none'
  /**
   * The turning scene's motion: each value that moves with the turn, as a token in the SVG and the way to work it out;
   * worked out at each step of a whole turn, and the token made the animation through them.
   */
  const tracks: { type: 'd' | 'points' | 'translate' | 'rotate' | 'scale' | 'fill' | 'stroke' | 'opacity' | 'flip'; fn: () => string | undefined; vals: string[] }[] = []
  const track = (type: (typeof tracks)[number]['type'], fn: () => string | undefined) => {
    if (!spinning) return ''
    tracks.push({ type, fn, vals: [] })
    return `⟦${tracks.length - 1}⟧`
  }
  /** The turn the tracks are worked out at. */
  let currentTurn = turn0
  /** How far a planet is from where the turning scene drew it: what its marks go with. */
  const drawnAt = new Map([...P3].map(([id, p]) => [id, { x: p.x, y: p.y }]))
  const movedBy = (ns: GNode[]) => {
    if (ns.length === 0) return '0 0'
    let dx = 0
    let dy = 0
    for (const n of ns) {
      const p = at(n)
      const q = drawnAt.get(n.id) ?? p
      dx += p.x - q.x
      dy += p.y - q.y
    }
    return `${f1(dx / ns.length)} ${f1(dy / ns.length)}`
  }

  // The lines: rim to rim, an open V at the target. A pair both ways bows apart, each an arc to the left of
  // the way it goes, as the original's; a line on its own is straight.
  const pairs = new Set(shown.edges.map(e => `${e.from}>${e.to}`))
  /** The points a line is drawn through: two for a straight one, a few along the arc for a bowed one. */
  /** A line's points, the way it goes at its end and its SVG path: where the planets are now. */
  const shape = (a: GNode, b: GNode, isBowed: boolean) => {
    const A = at(a)
    const B = at(b)
    const ra = rad(a)
    const rb = rad(b)
    const chord = Math.hypot(B.x - A.x, B.y - A.y)
    if (chord < ra + rb + 4) return undefined
    let pts: Pt[]
    let u: Pt
    let dPath: string
    // A check's pair: the two lines are the two halves of the ring through both planets, centred between them, the
    // check going clockwise from the implementer to the verifier and the fix on round to the implementer again.
    const R = chord / 2
    const way = Math.atan2(A.y - (A.y + B.y) / 2, A.x - (A.x + B.x) / 2)
    const from = way + 2 * Math.asin(Math.min(1, (ra + 1) / (2 * R)))
    const to = way + Math.PI - 2 * Math.asin(Math.min(1, (rb + 1) / (2 * R)))
    if (fine && onRing.has(`${a.id}>${b.id}`) && to - from > 0.3) {
      const M = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 }
      const steps = Math.max(8, Math.min(28, Math.ceil((R * (to - from)) / 14)))
      pts = Array.from({ length: steps + 1 }, (_, i) => {
        const g = from + ((to - from) * i) / steps
        return { x: M.x + R * Math.cos(g), y: M.y + R * Math.sin(g) }
      })
      u = { x: -Math.sin(to), y: Math.cos(to) }
      dPath = `M${f1(pts[0]!.x)} ${f1(pts[0]!.y)}A${f1(R)} ${f1(R)} 0 0 1 ${f1(pts[steps]!.x)} ${f1(pts[steps]!.y)}`
      return { pts, u, d: dPath, rb }
    }
    // In whole cells (an older engine) the arc's runs of characters would break up: there a pair is two straight
    // lines, each 3 px to its own side.
    if (!isBowed || !fine) {
      const r = rims(A, B, ra, rb)
      const off = isBowed ? 3 : 0
      const n = { x: -r.u.y * off, y: r.u.x * off }
      pts = [
        { x: r.s.x + n.x, y: r.s.y + n.y },
        { x: r.t.x + n.x, y: r.t.y + n.y },
      ]
      u = r.u
      dPath = `M${f1(pts[0]!.x)} ${f1(pts[0]!.y)}L${f1(pts[1]!.x)} ${f1(pts[1]!.y)}`
    } else {
      // A quadratic arc whose control point is off the middle, to the left: it bows out half as far.
      const n = { x: (B.y - A.y) / chord, y: -(B.x - A.x) / chord }
      const k = Math.max(16, Math.min(64, chord * 0.22))
      const Q = { x: (A.x + B.x) / 2 + n.x * k, y: (A.y + B.y) / 2 + n.y * k }
      const S = rims(A, Q, ra, 0).s
      const T = rims(Q, B, 0, rb).t
      u = rims(Q, T, 0, 0).u
      const steps = Math.max(4, Math.min(10, Math.ceil(chord / 28)))
      pts = Array.from({ length: steps + 1 }, (_, i) => {
        const f = i / steps
        const g = 1 - f
        return { x: g * g * S.x + 2 * g * f * Q.x + f * f * T.x, y: g * g * S.y + 2 * g * f * Q.y + f * f * T.y }
      })
      dPath = `M${f1(S.x)} ${f1(S.y)}Q${f1(Q.x)} ${f1(Q.y)} ${f1(T.x)} ${f1(T.y)}`
    }
    return { pts, u, d: dPath, rb }
  }
  const straight = (a: GNode, b: GNode, c: string, t: number, dash: boolean, isHot: boolean, isBowed: boolean) => {
    const got = shape(a, b, isBowed)
    if (!got) return undefined
    const { pts, u, rb } = got
    const strokes: Stroke[] = []
    for (let i = 0; i + 1 < pts.length; i++) {
      const p = pts[i]!
      const q = pts[i + 1]!
      if (dash) strokes.push(...dashes(p, q, t, c))
      else strokes.push({ ax: p.x, ay: p.y, bx: q.x, by: q.y, t, c })
    }
    const T = pts[pts.length - 1]!
    lines.push({ hot: isHot, strokes, head: arrowhead(T, u, 7, t, c), tip: { b: { x: T.x + u.x * (rb + 1), y: T.y + u.y * (rb + 1) }, u, c }, dash })
    return { S: pts[0]!, T, pts, d: got.d, u }
  }
  /** A line's path and its arrowhead's points, where the planets are now. */
  const dOf = (a: GNode, b: GNode, isBowed: boolean) => () => shape(a, b, isBowed)?.d
  const headOf = (a: GNode, b: GNode, isBowed: boolean) => () => {
    const got = shape(a, b, isBowed)
    return got && vHead(got.pts[got.pts.length - 1]!, got.u)
  }
  /** A plain line rim to rim, with no arrowhead, that the pointer does not hit. */
  const plain = (a: GNode, b: GNode, c: string, t: number, v: string) => {
    const r = rims(at(a), at(b), rad(a), rad(b))
    if (r.len < rad(a) + rad(b) + 4) return
    lines.push({ hot: false, strokes: [{ ax: r.s.x, ay: r.s.y, bx: r.t.x, by: r.t.y, t, c }], head: [] })
    const dNow = () => {
      const q = rims(at(a), at(b), rad(a), rad(b))
      return q.len < rad(a) + rad(b) + 4 ? undefined : `M${f1(q.s.x)} ${f1(q.s.y)}L${f1(q.t.x)} ${f1(q.t.y)}`
    }
    sv.under.push(`<path d="M${f1(r.s.x)} ${f1(r.s.y)}L${f1(r.t.x)} ${f1(r.t.y)}" ${v}>${track('d', dNow)}</path>`)
  }
  if (fine) {
    // The sun's spokes, as the original's: a faint line to each agent it hands work to, all but a team's members
    // (their line is from their lead) and those with a line of their own to or from it.
    const member = new Set(shown.teams.flatMap(t => t.members.filter(id => id !== t.lead)))
    const linked = new Set(shown.edges.flatMap(e => (e.from === HUB ? [e.to] : e.to === HUB ? [e.from] : [])))
    if (hub) for (const n of shown.nodes) if (!isHub(n) && !isChat(n) && !member.has(n.id) && !linked.has(n.id)) plain(hub, n, n.kind === 'draft' ? '#65564e55' : SPOKE, 1, `stroke="#65564e" stroke-width=".8" opacity="${n.kind === 'draft' ? 0.25 : isPicking ? 0.2 : 0.5}"`)
    // A team: a ring round its manager at the members' mean distance, then a line from its lead to each member, in its
    // colour. The ring follows the manager and the squeeze; the planets view leaves it out, where the scene is projected.
    shown.teams.forEach((t, i) => {
      const lead = byId.get(t.lead)
      if (!lead) return
      const orbit = vector && !in3d ? orbitOf(shown, t) : undefined
      const color = TEAM_COLORS[i % TEAM_COLORS.length]!
      const seated = t.kind === 'council' ? t.members.flatMap(id => (id !== lead.id ? (byId.get(id) ?? []) : [])) : []
      if (orbit && t.kind !== 'council') {
        const c = at(lead)
        sv.under.push(`<circle cx="${f1(c.x)}" cy="${f1(c.y)}" r="${f1(orbit.mean * S)}" fill="none" stroke="${color}" stroke-width="1" stroke-dasharray="3 5" opacity=".3"/>`)
      }
      // A council of four or more: its seats sit on curved benches, a faint band under each tier's row, as in a Roman senate.
      if (orbit && seated.length >= 4) for (const bench of benchArcs(at(lead), seated.map(n => ({ ...at(n), r: rad(n) })))) sv.under.push(`<path d="${bench.d}" fill="none" stroke="${color}" stroke-width="${f1(bench.w)}" stroke-linecap="round" opacity=".13"/>`)
      // A crowded council's seats are not each wired to the manager: the benches say whose they are.
      for (const id of seated.length > SEAT_NAMES_MAX ? [] : t.members) {
        const n = byId.get(id)
        if (n && n.id !== lead.id) plain(lead, n, `${color}73`, 2, `stroke="${color}" stroke-width="1.2" opacity=".5"`)
      }
    })
  }
  for (const e of shown.edges) {
    const a = byId.get(e.from)
    const b = byId.get(e.to)
    if (!a || !b) continue
    const isHot = hot.has(e.id)
    const isActive = active.has(e.id)
    const loop = inLoop.has(e.id)
    // A line to a chat: who started whom, dashed in the suns' warm ink, and plain to see.
    const chatLine = isChat(a) || isChat(b)
    const c = isHot || isActive ? PICK : loop ? LOOP_LINE : chatLine ? `${CHAT_LINE}d9` : EDGE
    const t = isHot ? 2.2 : isActive ? 1.8 : loop ? 1.6 : 1.5
    const A = at(a)
    if (a.id === b.id) {
      // A loop on one agent: a ring on its rim, away from the sun, drawn under the planet so an arc shows.
      const R = rad(a)
      const side = hub && !isHub(a) && a.y > hub.y + 1 ? { x: a.x >= hub.x ? 1 : -1, y: 0 } : { x: 0, y: -1 }
      const o = { x: A.x + side.x * R, y: A.y + side.y * R }
      if (fine) lines.push({ hot: isHot, strokes: ringStrokes(o, RING / 2, isHot ? 1.8 : 1.3, isHot || isActive ? PICK : LOOP), head: [] })
      rings.push({ x: o.x, y: o.y, id: e.id })
      // Its arrowhead where the ring comes back into the planet.
      const turn = Math.acos((R ** 2 * 2 - (RING / 2) ** 2) / (2 * R ** 2))
      const q = { x: A.x + R * (side.x * Math.cos(turn) - side.y * Math.sin(turn)), y: A.y + R * (side.x * Math.sin(turn) + side.y * Math.cos(turn)) }
      const r = { x: (q.x - o.x) / (RING / 2), y: (q.y - o.y) / (RING / 2) }
      let tan = { x: -r.y, y: r.x }
      if (tan.x * (A.x - q.x) + tan.y * (A.y - q.y) < 0) tan = { x: r.y, y: -r.x }
      lines.push({ hot: isHot, strokes: [], head: arrowhead(q, tan, 5, t, isHot || isActive ? PICK : LOOP) })
      const lc = isHot || isActive ? PICK : LOOP
      sv.loops.push(
        `<g fill="none" stroke="${lc}" stroke-linecap="round" stroke-linejoin="round" opacity="${isHot || isActive ? 1 : isPicking ? 0.35 : 0.8}">${track('translate', () => movedBy([a]))}<circle cx="${f1(o.x)}" cy="${f1(o.y)}" r="${RING / 2}" stroke-width="${isHot ? 1.8 : 1.3}"${isActive && !isHot ? ' stroke-dasharray="4 4"' : ''}/><polyline points="${vHead(q, tan, 5, 2.5)}" stroke-width="1.6"/></g>`,
      )
      continue
    }
    const got = straight(a, b, c, t, isActive && !isHot, isHot || isActive, pairs.has(`${b.id}>${a.id}`))
    if (!got) continue
    const { pts } = got
    for (let i = 0; i + 1 < pts.length; i++) segs.push({ ax: pts[i]!.x, ay: pts[i]!.y, bx: pts[i + 1]!.x, by: pts[i + 1]!.y, id: e.id })
    if (vector) {
      // The original's: a faint line and its open V; lit full when picked, on what is picked or a run is on it (dashed, with the flow along it).
      const related = !isHot && (selNodes.includes(e.from) || selNodes.includes(e.to))
      const op = isHot || isActive || related ? 1 : chatLine ? (isPicking ? 0.45 : 0.9) : isPicking ? 0.2 : loop ? 0.55 : 0.32
      const stroke = isHot || isActive ? PICK : loop ? LOOP : chatLine ? CHAT_LINE : ORBIT_INK
      const width = isHot ? 2 : isActive ? 1.8 : related ? 2 : chatLine ? 1.6 : loop ? 1.2 : 1
      const arrow = isHot || isActive ? PICK : loop ? LOOP : chatLine ? CHAT_LINE : '#b49e92'
      const bowed = pairs.has(`${b.id}>${a.id}`)
      const g = `<g fill="none" stroke-linecap="round" opacity="${op}"><path d="${got.d}" stroke="${stroke}" stroke-width="${width}"${isActive && !isHot ? ' stroke-dasharray="5 5"' : chatLine ? ' stroke-dasharray="5 4"' : ''}>${track('d', dOf(a, b, bowed))}</path><polyline points="${vHead(got.T, got.u)}" stroke="${arrow}" stroke-width="${loop ? 2 : 1.5}" stroke-linejoin="round">${track('points', headOf(a, b, bowed))}</polyline></g>`
      ;(isHot || isActive || related ? sv.hot : sv.edges).push(g)
      if (isActive) sv.hot.push(`<path class="fl" d="${got.d}">${track('d', dOf(a, b, bowed))}</path>`)
    }
    if (e.text && (e.id === m.sel.ids[0] || m.hover === `edge:${e.id}`)) {
      const text = e.text.length > 16 ? `${e.text.slice(0, 15)}…` : e.text
      // At the middle of the line: of its arc, for a bowed one.
      const mid = pts.length === 2 ? { x: (pts[0]!.x + pts[1]!.x) / 2, y: (pts[0]!.y + pts[1]!.y) / 2 } : pts[Math.floor(pts.length / 2)]!
      const x = place(mid.x / CELL_W - text.length / 2)
      const y = place(mid.y / CELL_H - 0.5)
      labels.push(
        <Box position="absolute" left={x} top={y} width={text.length}>
          <Text mono wrap="clip" color={MUTED} backgroundColor={GROUND}>
            {text}
          </Text>
        </Box>,
      )
      spots.push({ x0: x, y0: y, x1: x + text.length, y1: y + 1, hit: { k: 'edge', id: e.id } })
      if (vector) sv.top.push(`<g>${track('translate', () => movedBy([a, b]))}<text class="el" x="${f1(mid.x)}" y="${f1(mid.y + 4)}" text-anchor="middle">${esc(text)}</text></g>`)
    }
  }
  // The steps of the path being drawn that have no line yet: dashed, as they will be.
  for (const [from, to] of pending) {
    const a = byId.get(from)
    const b = byId.get(to)
    const got = a && b && a.id !== b.id ? straight(a, b, PICK, 1.8, true, true, pending.some(([f, t]) => f === to && t === from) || pairs.has(`${to}>${from}`)) : undefined
    if (got && vector)
      sv.wire.push(`<g fill="none" stroke="${PICK}" stroke-linecap="round"><path d="${got.d}" stroke-width="1.8" stroke-dasharray="5 5"/><polyline points="${vHead(got.T, got.u)}" stroke-width="1.5" stroke-linejoin="round"/></g>`)
  }

  // Each loop's badge, and its state's word: at the middle of its planets; by the ring for a loop on one agent.
  for (const c of loops) {
    const ns = c.nodes.map(id => byId.get(id)).filter((n): n is GNode => n !== undefined)
    if (ns.length === 0) continue
    // The loop of a check's ring: its word alone, inside the ring between the two planets.
    const inRing = fine && c.nodes.length === 2 && onRing.has(`${c.nodes[0]}>${c.nodes[1]}`) && c.edges.every(id => isCheck({ id }))
    const word = stateOf(c.key)
    const badge = inRing && word ? word : `↻ ${c.n}`
    const more = word && !(inRing && word) ? ` ${word}` : ''
    const wide = badge.length + more.length
    let x: number
    let y: number
    if (ns.length === 1) {
      const A = at(ns[0]!)
      const R = rad(ns[0]!)
      const left = hub && !isHub(ns[0]!) && ns[0]!.y > hub.y + 1 && ns[0]!.x < hub.x
      x = left ? (A.x - R - RING / 2 - 4) / CELL_W - wide : (A.x + R / 2 + 6) / CELL_W
      y = Math.round(A.y / CELL_H) - 2
    } else {
      x = ns.reduce((s, n) => s + at(n).x, 0) / ns.length / CELL_W - wide / 2
      y = ns.reduce((s, n) => s + at(n).y, 0) / ns.length / CELL_H - 0.5
    }
    const isSel = selLoop?.key === c.key
    x = place(x)
    y = place(y)
    labels.push(
      <Box position="absolute" left={x} top={y} width={wide}>
        <Text mono wrap="clip" color={isSel ? GROUND : LOOP} backgroundColor={isSel ? PICK : GROUND} {...(isSel ? { bold: true } : {})}>
          {more ? [badge, <Text color={MUTED}>{more}</Text>] : badge}
        </Text>
      </Box>,
    )
    spots.push({ x0: x, y0: y, x1: x + wide, y1: y + 1, hit: { k: 'loop', key: c.key } })
    if (vector)
      sv.loops.push(
        `<g>${track('translate', () => movedBy(ns))}<text class="lb" x="${f1((x + wide / 2) * CELL_W)}" y="${f1((y + 0.72) * CELL_H)}" text-anchor="middle"${isSel ? ` fill="${PICK}" text-decoration="underline"` : ''}>${esc(badge)}${more ? `<tspan class="co">${esc(more)}</tspan>` : ''}</text></g>`,
      )
  }

  // The line being drawn: dashed from a port to the pointer;
  // while a path is drawn, dashed from its newest step to the pointer. A planet dragged by its body draws none.
  let target: string | undefined
  const wire: Line = { hot: true, strokes: [], head: [] }
  const wireTo = (a: GNode, over: GNode | undefined, p: Pt, dash: boolean) => {
    const A = at(a)
    if (over && over.id !== a.id) {
      target = over.id
      const r = rims(A, at(over), rad(a), rad(over))
      wire.strokes = dash ? dashes(r.s, r.t, 2, PICK) : [{ ax: r.s.x, ay: r.s.y, bx: r.t.x, by: r.t.y, t: 2, c: PICK }]
      wire.dash = dash
      wire.head = arrowhead(r.t, r.u, 7, 2, PICK)
      wire.tip = { b: at(over), u: r.u, c: PICK }
      if (vector)
        sv.wire.push(`<g fill="none" stroke="${PICK}" stroke-width="2" stroke-linecap="round"><path d="M${f1(r.s.x)} ${f1(r.s.y)}L${f1(r.t.x)} ${f1(r.t.y)}"${dash ? ' stroke-dasharray="5 5"' : ''}/><polyline points="${vHead(r.t, r.u)}" stroke-linejoin="round"/></g>`)
    } else if (over && dash) target = a.id
    else if (dash) {
      const r = rims(A, p, rad(a), 0)
      if (r.len > rad(a) + 3) wire.strokes = dashes(r.s, p, 2, PICK)
      wire.dash = true
      if (vector && r.len > rad(a) + 3) sv.wire.push(`<path d="M${f1(r.s.x)} ${f1(r.s.y)}L${f1(p.x)} ${f1(p.y)}" fill="none" stroke="${PICK}" stroke-width="2" stroke-dasharray="5 5" stroke-linecap="round"/>`)
    }
  }
  if (d.k === 'wire' && d.moved) {
    const a = byId.get(d.from)
    const over = nodeAt(view, d.x, d.y)?.node
    if (a && d.from !== HUB) wireTo(a, over, { x: (d.x - m.ox) * CELL_W * m.z, y: (d.y - m.oy) * CELL_H * m.z }, true)
  } else if (isDrawing && m.tip) {
    const a = byId.get(trail[trail.length - 1]!)
    const over = nodeAt(view, m.tip.x, m.tip.y)?.node
    if (a && !isHub(a) && !(over && over.id === a.id)) wireTo(a, over, { x: (m.tip.x - m.ox) * CELL_W * m.z, y: (m.tip.y - m.oy) * CELL_H * m.z }, true)
  }

  // The nodes: planets, and the sun; out of view, a marker at the edge instead.
  const markers: { x: number; y: number; mark: string; id: string }[] = []
  /** The sun's chip under its name: the newest call's sign, verb and what it is on; under it the calls before, as small fading signs. */
  const chipAt = (out: RenderNode[], now: Doing, x: number, row: number) => {
    const ink = now.status === 'error' ? FAILED : (ZONE_INK[now.zone] ?? MUTED)
    const pad = fine ? 4 : 2
    const room = Math.max(4, Math.min(cols - pad, 40))
    let target = now.target.length > 26 ? `${now.target.slice(0, 25).trimEnd()}…` : now.target
    if (now.verb.length + 1 + target.length > room) target = target.slice(0, Math.max(0, room - now.verb.length - 2)) + (target ? '…' : '')
    const words = (now.verb + (target ? ` ${target}` : '')).slice(0, room)
    const w = words.length + pad
    const lx = Math.max(0, Math.min(cols - w, Math.round(x / CELL_W - w / 2)))
    if (fine) {
      pillAt(out, lx * CELL_W, (row + 0.06) * CELL_H, w * CELL_W, 0.88 * CELL_H, ink)
      pillAt(out, lx * CELL_W + 1, (row + 0.06) * CELL_H + 1, w * CELL_W - 2, 0.88 * CELL_H - 2, PAPER)
      signAt(out, now.zone, { x: (lx + 1.6) * CELL_W, y: (row + 0.5) * CELL_H }, 10, ink, 1.1)
    }
    const verb = words.slice(0, now.verb.length)
    const rest = words.slice(now.verb.length)
    out.push(
      <Box position="absolute" left={lx + (fine ? 3 : 0)} top={row} width={w - (fine ? 3 : 0)}>
        <Text mono wrap="clip">
          {fine ? '' : <Text color={ink}>{`${ZONE_CHAR[now.zone] ?? '·'} `}</Text>}
          <Text color={ink}>{verb}</Text>
          {rest ? <Text color={INK}>{rest}</Text> : ''}
        </Text>
      </Box>,
    )
    if (!fine || now.recent.length === 0 || row + 1 >= H) return
    // The trail: a small ring for each call before, its sign in it, smaller and fainter as they go back.
    const sizes = now.recent.map((_, i) => 6.6 - i * 0.85)
    const gap = 4
    let px = x - (sizes.reduce((a, r) => a + 2 * r, 0) + gap * (sizes.length - 1)) / 2
    const py = (row + 1) * CELL_H + 8
    now.recent.forEach((r, i) => {
      const size = sizes[i]!
      const alpha = Math.round((0.95 - i * 0.17) * 255).toString(16).padStart(2, '0')
      const c = `${r.status === 'error' ? FAILED : (ZONE_INK[r.zone] ?? MUTED)}${alpha}`
      const p = { x: px + size, y: py }
      discAt(out, p, size, c)
      discAt(out, p, size - 1, PAPER)
      if (size >= 4.5) signAt(out, r.zone, p, Math.round(size * 1.3 * 2) / 2, c, 1)
      px += 2 * size + gap
    })
  }
  /** A node's parts: its halo behind, its planet and labels. `tier` 0 is everything; 1 drops the dot, the model and the sun's ring; 2 draws a small one-box planet. */
  const drawNode = (n: GNode, tier: number) => {
    const back: RenderNode[] = []
    const body: RenderNode[] = []
    const C = at(n)
    const R = rad(n)
    const sun = isHub(n)
    const isSel = selNodes.includes(n.id)
    const isLit = m.hover === `node:${n.id}` || m.hover === `port:${n.id}`
    const isTarget = n.id === target
    const isStep = onTrail.has(n.id)
    const isFrom = (d.k === 'wire' && d.moved && d.from === n.id) || isSel
    const draft = n.kind === 'draft'
    const busy = running.has(n.id)
    const cost = costOf(n.id)
    // After its name: how many of it stand ready, and what it has cost.
    const more = poolIn(n) + (cost !== undefined && tier === 0 ? ` · ${money(cost)}` : '')
    const label = labelOf(n)
    if (!fine) {
      // Whole cells: the planet a round box over its three cells and two rows; lit by its border.
      // A chat the main chat started is a small sun: its box in the sun's colours.
      const warm = sun || busy || isChat(n)
      const edge = isSel || isTarget || isStep ? PICK : isLit ? HOVER : warm ? BUSY_RIM : RIM
      const row = n.y + 2 - m.oy
      body.push(<Box position="absolute" left={n.x - 1 - m.ox} top={n.y - m.oy} width={3} height={2} borderStyle="round" borderColor={edge} backgroundColor={warm ? BUSY : PLANET} />)
      body.push(textAt(C.x, row, label, { color: INK, ...(sun || isSel ? { bold: true } : {}), ...(draft ? { dimColor: true } : {}) }, more))
      // What it is doing, where there are no pixels for a sign: the sun's chip as a line, a busy planet's sign and verb for its model.
      const now = tier < 1 && (sun || busy) ? doingOf(n.id) : undefined
      if (now && sun) chipAt(body, now, C.x, row + 1)
      else if (now) body.push(textAt(C.x, row + 1, `${ZONE_CHAR[now.zone] ?? '·'} ${now.verb}`, { color: now.status === 'error' ? FAILED : (ZONE_INK[now.zone] ?? MUTED) }))
      else if (tier < 1 && !sun) body.push(textAt(C.x, row + 1, n.model, { color: MUTED, ...(draft ? { dimColor: true } : {}) }))
      return { back, body }
    }
    // A halo a few pixels out from the rim: the accent when picked or the target, fainter on a path's earlier step, light under the pointer.
    if (tier < 2) {
      if (isSel || isTarget) ringAt(back, C, R + HALO_GAP, 2, PICK)
      else if (isStep) ringAt(back, C, R + HALO_GAP, 2, faded(PICK))
      else if (isLit) ringAt(back, C, R + HALO_GAP, 1.2, HOVER)
    }
    // Its name under it: on its rows in the flat view; in 3D, and pulled in, under its rim as drawn; under all of a
    // small sun's planets.
    const list = minisOf(n)
    const top = list.length > 0 ? r2((C.y + systemOf(n) + 3) / CELL_H) : in3d || m.z !== 1 ? r2((C.y + R + (sun ? 8 : 6)) / CELL_H) : labelTop(n) - m.oy
    if (sun) {
      const sc = R / radiusOf(n)
      // Eight spikes off its rim, each three dots that taper outwards, under the body so only their tips show.
      if (tier === 0)
        for (let i = 0; i < 8; i++) {
          const a = (i * Math.PI) / 4 - Math.PI / 2 + Math.PI / 8
          for (const [d, r] of [[1, 2.6], [3.6, 1.9], [6, 1.2]] as const) discAt(back, { x: C.x + Math.cos(a) * (R + d * sc), y: C.y + Math.sin(a) * (R + d * sc) }, r * sc, PICK)
        }
      discAt(body, C, tier < 2 ? R : 12, BUSY)
      if (tier < 2) discAt(body, { x: C.x - 3 * sc, y: C.y - 3 * sc }, 19 * sc, PICK)
      if (tier === 0) discAt(body, { x: C.x - 5 * sc, y: C.y - 5 * sc }, 10 * sc, SUN_LIGHT)
      discAt(body, C, 4 * sc, SUN_CORE)
      body.push(textAt(C.x, top, HUB_NAME, { color: INK, ...strong }, more))
      const now = tier === 0 ? doingOf(n.id) : undefined
      if (now) chipAt(body, now, C.x, top + 1)
      return { back, body }
    }
    if (isChat(n)) {
      // A small sun: the sun's discs at its size; its agents small discs round it, a busy one bright.
      const sc = R / SUN_R
      discAt(body, C, tier < 2 ? R : 10, BUSY)
      if (tier < 2) discAt(body, { x: C.x - 3 * sc, y: C.y - 3 * sc }, 19 * sc, PICK)
      discAt(body, C, Math.max(2, 4 * sc), SUN_CORE)
      if (tier < 2) {
        const reach = (MINI_ORBIT * R) / MINI_R
        if (tier === 0 && list.length > 0) ringAt(back, C, reach + 0.5, 1, '#98847a66')
        list.forEach((q, i) => {
          const a = (i / list.length) * 2 * Math.PI - Math.PI / 2
          discAt(body, { x: C.x + reach * Math.cos(a), y: C.y + reach * Math.sin(a) }, Math.max(2, (MINI_BALL * R) / MINI_R), q.busy ? BUSY_RIM : RIM, 2)
        })
        if (asks.has(n.id)) discAt(body, { x: C.x - R * 0.71, y: C.y - R * 0.71 }, 3.5, ASKS)
      }
      body.push(textAt(C.x, top, label, { color: INK, ...(isSel ? { bold: true } : {}) }))
      if (tier === 0 && n.model) body.push(textAt(C.x, top + 1, n.model, { color: busy ? PICK : MUTED }))
      return { back, body }
    }
    // In 3D the farther a planet, the more its colours go toward the muted one (not while it works).
    const mix = in3d && !busy ? k3 * depthMix(P3.get(n.id)?.depth ?? 0) : 0
    const f = (c: string) => (c === RIM ? mixTo((draft ? faded : same)(c), MUTED, mix * 0.5) : mixTo((draft ? faded : same)(c), MUTED, mix))
    if (tier < 2) {
      discAt(body, C, R, busy ? BUSY_RIM : f(RIM))
      discAt(body, C, R - 1, busy ? BUSY : f(PLANET))
    } else {
      // Small and cheap: two boxes a disc.
      discAt(body, C, 12, busy ? BUSY_RIM : f(RIM), 2)
      discAt(body, C, 11, busy ? BUSY : f(PLANET), 2)
    }
    // A busy agent's newest tool call: its zone's sign in the middle, where the dot is otherwise.
    const now = busy && fine && tier < 2 ? doingOf(n.id) : undefined
    if (now) signAt(body, now.zone, C, Math.max(10, Math.min(14, Math.round(R * 0.6))), BUSY_INK)
    else if (tier === 0) discAt(body, C, 3, busy ? SUN_CORE : f(HOVER))
    // Waits on you: a small dot on its rim, up and to the left, ringed in the ground so it stands off the planet.
    if (asks.has(n.id) && tier < 2) {
      discAt(body, { x: C.x - R * 0.71, y: C.y - R * 0.71 }, 4.5, GROUND)
      discAt(body, { x: C.x - R * 0.71, y: C.y - R * 0.71 }, 3.5, ASKS)
    }
    const team = teamOf.get(n.id)
    if (team !== undefined && tier < 2) {
      const tc = TEAM_COLORS[team % TEAM_COLORS.length]!
      discAt(body, { x: C.x - R * 0.71, y: C.y + R * 0.71 }, 3.5, tc)
    }
    if ((isSel || isLit || isFrom) && tier < 2) {
      discAt(body, { x: C.x + R, y: C.y }, 4.5, isSel || isFrom ? PICK : HOVER)
      discAt(body, { x: C.x + R, y: C.y }, 3.2, GROUND)
    }
    // Its name and what it has cost, as the original's; its team is its dot and the lines from its lead.
    body.push(textAt(C.x, top, label, { color: (draft ? faded : same)(INK), ...(isSel ? { bold: true } : {}) }, more))
    return { back, body }
  }
  const inSight: GNode[] = []
  for (const n of shown.nodes) {
    const C = at(n)
    const R = rad(n)
    if (!in3d && (C.x - R < 0 || C.y - R < 0 || C.x + R > W || C.y + R > HP)) {
      // Never a planet cut at the edge: a marker there instead, which pans to it.
      const x = Math.round((n.x - m.ox) * m.z)
      const y = Math.round((n.y - m.oy) * m.z)
      const mark = C.x + R > W ? '▸' : C.x - R < 0 ? '◂' : C.y + R > HP ? '▾' : '▴'
      const mx = mark === '▸' ? cols - 1 : mark === '◂' ? 0 : Math.max(0, Math.min(cols - 1, x))
      const my = mark === '▾' ? H - 1 : mark === '▴' ? 0 : Math.max(0, Math.min(H - 1, y))
      markers.push({ x: mx, y: my, mark, id: n.id })
      continue
    }
    inSight.push(n)
    const big = (2 * R + 16) / CELL_W
    if (isHub(n)) {
      glows.unshift({ p: C, across: 9, tall: 4.4, c: SUN_GLOW, b: 1.2 })
      // The sun's ring: dashed, outside its spikes.
      if (fine) lines.push({ hot: false, strokes: dashedRing(C, R + 13, 1.3, '#dfa18388'), head: [] })
    }
    else if (n.id === target) glows.splice(hub ? 1 : 0, 0, { p: C, across: r2(big), tall: r2((2 * R + 16) / CELL_H), c: GLOW, b: 0.8 })
    else if (running.has(n.id)) {
      glows.push({ p: C, across: r2(big), tall: r2((2 * R + 16) / CELL_H), c: GLOW, b: 0.8 })
      // A busy planet's ring: dashed, a few pixels out.
      if (fine) lines.push({ hot: false, strokes: dashedRing(C, R + 5, 1.4, '#e7b29399'), head: [] })
    }
  }
  // In 3D the nearer planets are drawn over the farther, and the pointer finds them so.
  if (in3d) inSight.sort((a, b) => (P3.get(a.id)?.depth ?? 0) - (P3.get(b.id)?.depth ?? 0))
  // ---- names in the planets view: where two would lie over each other, the nearer planet's is the one shown (the
  // sun's and those of what is picked or pointed at always are). Worked out again at each step of the turn, so a name
  // fades out as another comes round in front of it.
  const sorts = in3d && k3 > 0.5 && vector && !bare
  const freeAt = new Map<number, Set<string>>()
  const nameFree = (n: GNode) => {
    let free = freeAt.get(currentTurn)
    if (!free) {
      free = new Set<string>()
      const taken: [number, number, number, number][] = []
      const first = (q: GNode) => isHub(q) || q.id === target || selNodes.includes(q.id) || m.hover === `node:${q.id}` || m.hover === `port:${q.id}`
      const depth = (q: GNode) => P3.get(q.id)?.depth ?? 0
      const order = shown.nodes.filter(q => first(q) || !tight || isNear(q)).sort((a, b) => Number(first(b)) - Number(first(a)) || depth(b) - depth(a))
      for (const q of order) {
        const Q = at(q)
        const [y0, y1] = nameBand(q)
        const half = Math.min(wordsOf(q), isHub(q) ? 999 : lettersOf(q) * LETTER) / 2 + 3
        if (!first(q) && taken.some(t => t[0] < Q.x + half && t[2] > Q.x - half && t[1] < y1 && t[3] > y0)) continue
        taken.push([Q.x - half, y0, Q.x + half, y1])
        free.add(q.id)
      }
      freeAt.set(currentTurn, free)
    }
    return free.has(n.id)
  }
  const projOf = () =>
    [...inSight]
      .sort((a, b) => (P3.get(a.id)?.depth ?? 0) - (P3.get(b.id)?.depth ?? 0))
      .map(n => {
        const C = at(n)
        const R = isChat(n) ? systemOf(n) : rad(n)
        const top = (C.y + R + (isHub(n) ? 8 : isChat(n) ? 3 : 6)) / CELL_H
        const w = ((isHub(n) ? HUB_NAME : labelOf(n)).length + poolIn(n).length) * (vector ? TS : 1)
        // A name that is not drawn is not found either.
        const isShown = isHub(n) || selNodes.includes(n.id) || m.hover === `node:${n.id}` || (!bare && !crowded(n) && (sorts ? nameFree(n) : !tight || isNear(n)))
        const tall = !isShown ? 0 : isChat(n) ? 1.8 * TS : 1
        return { id: n.id, x: C.x, y: C.y, r: R, box: [C.x / CELL_W - w / 2, top, C.x / CELL_W + w / 2, top + tall] as [number, number, number, number], of: managerOf.get(n.id) }
      })
  m.proj = in3d ? projOf() : []
  // The pointer finds a small sun by all of it, in the flat view: its ball, its ring, its planets where they go
  // round, and its name and word under them.
  m.miniAt = (x, y) => {
    if (!fine || in3d) return undefined
    for (let i = inSight.length - 1; i >= 0; i--) {
      const n = inSight[i]!
      if (!isChat(n)) continue
      const C = at(n)
      const reach = systemOf(n)
      const half = Math.max(reach, (labelOf(n).length * 6.2 * TS) / 2 + 3)
      if (Math.hypot(x - C.x, y - C.y) <= reach + 2 || (Math.abs(x - C.x) <= half && y >= C.y + reach && y <= C.y + reach + 32 * TS)) return n.id
    }
    return undefined
  }
  // While the SVG turns the scene, the pointer finds the planets, their lines and their loops where they are now.
  m.follow = spinning
    ? (turn: number) => {
        place3(turn)
        m.proj = projOf()
        const moved = new Map([...P3].map(([id, p]) => [id, { x: p.x - (drawnAt.get(id)?.x ?? p.x), y: p.y - (drawnAt.get(id)?.y ?? p.y) }]))
        const segsNow: Seg[] = []
        for (const e of shown.edges) {
          const a = byId.get(e.from)
          const b = byId.get(e.to)
          if (!a || !b || a.id === b.id) continue
          const got = shape(a, b, pairs.has(`${b.id}>${a.id}`))
          if (got) for (let i = 0; i + 1 < got.pts.length; i++) segsNow.push({ ax: got.pts[i]!.x, ay: got.pts[i]!.y, bx: got.pts[i + 1]!.x, by: got.pts[i + 1]!.y, id: e.id })
        }
        m.segs = segsNow
        m.rings = rings.map(r => {
          const from = shown.edges.find(e => e.id === r.id)?.from
          const by = (from && moved.get(from)) || { x: 0, y: 0 }
          return { ...r, x: r.x + by.x, y: r.y + by.y }
        })
      }
    : undefined
  // ---- the groups (understand, decide, build, verify, or one of the user's): each one's name once, small and dim, just
  // outside its planets on the side away from the sun, and past a planet's name where that is the way down.
  const groups: { name: string; ns: GNode[] }[] = []
  for (const n of inSight) {
    if (isHub(n) || isChat(n) || typeof n.group !== 'string' || !GROUP.test(n.group) || S < SMALL_NAMES) continue
    const g = groups.find(x => x.name === n.group)
    if (g) g.ns.push(n)
    else groups.push({ name: n.group, ns: [n] })
  }
  type Rect = [number, number, number, number]
  /** What a planet takes of the screen, in pixels: its ball, and its name under it (with its model, in whole cells). */
  const takenBy = (n: GNode): Rect[] => {
    const C = at(n)
    const R = isChat(n) ? systemOf(n) : rad(n)
    const half = (((isHub(n) ? HUB_NAME : labelOf(n)).length + poolIn(n).length) * CELL_W) / 2
    if (!fine) return [[C.x - 1.5 * CELL_W, C.y - CELL_H, C.x + 1.5 * CELL_W, C.y + CELL_H], [C.x - half - CELL_W, C.y + CELL_H, C.x + half + CELL_W, C.y + 3 * CELL_H]]
    return [[C.x - R - 2, C.y - R - 2, C.x + R + 2, C.y + R + 2], [C.x - half, C.y + R + 3, C.x + half, C.y + R + (isHub(n) ? 34 : 24)]]
  }
  /** Where a group's name is, its middle: out from the middle of its planets where they are now, away from the sun,
   *  as far as the first place past them where it is on no planet and no planet's name. */
  const groupAt = (ns: GNode[], wide: number): Pt => {
    const ps = ns.map(at)
    const C = { x: ps.reduce((t, q) => t + q.x, 0) / ps.length, y: ps.reduce((t, q) => t + q.y, 0) / ps.length }
    const S = hub ? at(hub) : C
    const len = Math.hypot(C.x - S.x, C.y - S.y)
    const u = len > 1 ? { x: (C.x - S.x) / len, y: (C.y - S.y) / len } : { x: 0, y: -1 }
    const far = Math.max(...ns.map((n, i) => (ps[i]!.x - C.x) * u.x + (ps[i]!.y - C.y) * u.y + rad(n)))
    const tall = fine ? 6 : CELL_H / 2
    const taken = inSight.flatMap(takenBy)
    let first: Pt | undefined
    for (let k = 0; k < 40; k++) {
      const d = far + 8 + (Math.abs(u.x) * wide) / 2 + Math.abs(u.y) * tall + k * 6
      const x = clamp(C.x + u.x * d, wide / 2 + 4, Math.max(wide / 2 + 4, W - wide / 2 - 4))
      const y = clamp(C.y + u.y * d, 12, Math.max(12, HP - 8))
      // In whole cells it is drawn in the cells nearest.
      const L = fine ? { x, y } : { x: Math.round((x - wide / 2) / CELL_W) * CELL_W + wide / 2, y: (Math.round(y / CELL_H - 0.5) + 0.5) * CELL_H }
      first ??= L
      const box: Rect = [L.x - wide / 2 - 3, L.y - tall, L.x + wide / 2 + 3, L.y + tall]
      if (!taken.some(b => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) return L
    }
    return first!
  }
  for (const g of groups) {
    const text = g.name.toUpperCase()
    const wide = text.length * (vector ? GROUP_CH : CELL_W)
    const L = groupAt(g.ns, wide)
    const goes = track('translate', () => {
      const q = groupAt(g.ns, wide)
      return `${f1(q.x - L.x)} ${f1(q.y - L.y)}`
    })
    if (vector) sv.under.push(`<g>${goes}<text class="gp" x="${f1(L.x)}" y="${f1(L.y + 3.5)}" text-anchor="middle">${esc(text)}</text></g>`)
    labels.push(textAt(L.x, place(L.y / CELL_H - 0.5), text, { color: MUTED, dimColor: true }))
  }

  // ---- the side chats' moons, of a sun that is in view: the still ones first, so a busy one passes over them.
  const moonList = hub && inSight.includes(hub) ? moons.map(q => ({ q, st: m.moons.get(q.id)! })).sort((a, b) => Number(a.st.since !== 0) - Number(b.st.since !== 0)) : []
  /** The moons as SVG, those under the sun and those over it; `spin`: for a scene that turns itself, in one step of
   *  every `every` there. */
  const moonSvg = (spin: boolean, every: number) => {
    const under: string[] = []
    const over: string[] = []
    for (const { q, st } of moonList) {
      const busy = st.since !== 0
      const isSel = selNodes.includes(q.id)
      const isLit = m.hover === `node:${q.id}`
      // A planet's looks, smaller: the accent's ring when picked, the coral of one at work, a light ring under the pointer.
      const halo = isSel
        ? `fill="${busy ? '#dfa18318' : 'none'}" stroke="${PICK}" stroke-width="${busy ? 2.4 : 2}"`
        : busy
          ? `class="br" fill="#dfa18318" stroke="#dfa18360"`
          : isLit
            ? `fill="#ead9cd08" stroke="${HOVER}"`
            : ''
      const ball =
        (halo ? `<circle r="${SIDE_R + 8}" ${halo}/>` : '') +
        (busy ? `<circle class="pg" r="${SIDE_R}" fill="none" stroke="${PICK}" stroke-width="1.4"/>` : '') +
        `<circle r="${SIDE_R}" fill="${busy ? BUSY : PLANET}" stroke="${busy ? BUSY_RIM : RIM}" stroke-width="${busy ? 1.8 : 1.4}"/><circle r="${SIDE_R}" fill="url(#${busy ? 'bf' : 'br'})"/>`
      // Its name under it, and over it at every other place round the sun, so two neighbours' names never share a line.
      const isOver = Math.abs(Math.round((st.a - SIDE_START) / SIDE_STEP)) % 2 === 1
      const name =
        S < SMALL_NAMES && !isSel && !isLit
          ? ''
          : `<text class="el" ${TS === 1 ? `y="${isOver ? -(SIDE_R + 7) : SIDE_R + 17}"` : `transform="translate(0 ${f1(isOver ? -(SIDE_R * S + 3 + 4 * TS) : SIDE_R * S + 5 + 12 * TS)}) scale(${f2(TS)})"`} text-anchor="middle"${isSel ? ` style="fill:${INK}"` : ''}>${esc(q.label)}</text>`
      // Still, in a still scene, it is drawn where it is. Else it goes through where it is at each step of its lap
      // (busy), of the view's turn (a turning scene), or of the time the two take to come round together (both).
      const turns = spin && m.spin !== undefined
      const period = busy && turns ? MOON_BOTH_MS : busy ? MOON_LAP_MS : TURN_MS
      const steps = busy && turns ? MOON_BOTH_STEPS / every : busy ? MOON_STEPS : turns ? SPIN_STEPS / every : 1
      const t0 = turns ? m.spin!.at : busy ? st.since : frameNow
      const poseAt = (j: number) => {
        const t = t0 + (j * period) / steps
        return moonPose(angleAt(st, t), turns ? turnAt(t) : turn0)
      }
      const poses = Array.from({ length: steps }, (_, j) => poseAt(j))
      const timing = `dur="${period}ms" begin="${ph(period, (period - (t0 % period)) % period)}" repeatCount="indefinite"`
      const anim = (type: string, vals: string[]) =>
        vals.length < 2 || vals.every(v => v === vals[0]) ? '' : `<animateTransform attributeName="transform" type="${type}" values="${[...vals, vals[0]!].join(';')}" ${timing}/>`
      const p0 = poses[0]!
      const body = `${anim('translate', poses.map(p => `${f1(p.x)} ${f1(p.y)}`))}<g${p0.s !== 1 ? ` transform="scale(${f2(p0.s)})"` : ''}>${anim('scale', poses.map(p => f2(p.s)))}${ball}</g>${name}`
      // In 3D it is under the sun through the far half of its way and over it through the near half: it is drawn in
      // both places, and shows in the one it is in.
      const isUnder = poses.map((p, j) => in3d && (steps === 1 ? p : poseAt(j + 0.5)).depth < 0)
      const one = (side: boolean) => {
        const shows = isUnder.map(u => u === side)
        if (!shows.some(Boolean)) return ''
        const flips = shows.every(Boolean) ? '' : `<animate attributeName="opacity" values="${shows.map(Number).join(';')}" calcMode="discrete" ${timing}/>`
        return `<g transform="translate(${f1(p0.x)} ${f1(p0.y)})"${shows[0] ? '' : ' opacity="0"'}>${flips}${body}</g>`
      }
      under.push(one(true))
      over.push(one(false))
    }
    return { under: under.join(''), over: over.join('') }
  }

  // ---- the scene as SVG: the sky, the sun's flare, the lines, the planets with their names, the sun's chip on top.
  /** The sun works while the main chat runs a tool, or an agent or a run of the graph does. */
  const sunBusy = doingOf(HUB)?.status === 'running' || running.size > 0 || (isRec(props.activity) && count(props.activity.working) > 0)
  const leads = new Set(shown.teams.map(t => t.lead))
  /** The sun's chip: the newest call's sign, its verb and what it is on, in a box of the zone's colour; the calls before as small rings under it. */
  const chipSvg = (now: Doing, x: number, y: number) => {
    const ink = now.status === 'error' ? FAILED : (ZONE_INK[now.zone] ?? MUTED)
    const room = Math.max(8, Math.min(48, Math.floor((W - 40) / MONO_10)))
    let what = now.target.length > 30 ? `${now.target.slice(0, 29).trimEnd()}…` : now.target
    if (now.verb.length + 1 + what.length > room) what = what.slice(0, Math.max(0, room - now.verb.length - 2)) + (what ? '…' : '')
    const verb = now.verb.slice(0, room)
    const w = 26 + (verb.length + (what ? 1 + what.length : 0)) * MONO_10
    const x0 = clamp(x - w / 2, 2, Math.max(2, W - w - 2))
    let out = `<g transform="translate(${f1(x0)} ${f1(y)})"><rect width="${f1(w)}" height="18" rx="9" fill="${PAPER}" stroke="${ink}" stroke-width="1.2"/>${vSign(now.zone, 10, ink, 12, 9)}<text class="ch" x="21" y="9.5"><tspan fill="${ink}">${esc(verb)}</tspan>${what ? `<tspan fill="${INK}"> ${esc(what)}</tspan>` : ''}</text></g>`
    const sizes = now.recent.map((_, i) => 6.6 - i * 0.85)
    let px = x - (sizes.reduce((a, r) => a + 2 * r, 0) + 4 * (sizes.length - 1)) / 2
    now.recent.forEach((r, i) => {
      const size = sizes[i]!
      const c = r.status === 'error' ? FAILED : (ZONE_INK[r.zone] ?? MUTED)
      const cx = px + size
      out += `<g opacity="${f2(0.95 - i * 0.17)}"><circle cx="${f1(cx)}" cy="${f1(y + 30)}" r="${f1(size - 0.5)}" fill="${PAPER}" stroke="${c}"/>${size >= 4.5 ? vSign(r.zone, Math.round(size * 1.3 * 2) / 2, c, cx, y + 30) : ''}</g>`
      px += 2 * size + 4
    })
    return out
  }
  /** A planet, or the sun, as the original draws it: halo, rings, core, light, spark or sign, marks, name. */
  const svgNode = (n: GNode): string => {
    const C = at(n)
    /** Its radius on screen, and as it is drawn inside the scene's scale. */
    const RS = rad(n)
    const R = S === 1 ? RS : RS / S
    /** What is drawn at the scene's scale, and a name under it: `gap` under the rim at full size, its type scaled. */
    const scaled = (inner: string) => (S === 1 ? inner : `<g transform="scale(${S})">${inner}</g>`)
    const under = (from: number, gap: number) => (TS === 1 ? `y="${f1(from + gap)}"` : `transform="translate(0 ${f1(from + gap * TS)}) scale(${f2(TS)})"`)
    const sun = isHub(n)
    const isSel = selNodes.includes(n.id)
    const isLit = m.hover === `node:${n.id}` || m.hover === `port:${n.id}`
    const isTarget = n.id === target
    const isStep = onTrail.has(n.id)
    const isFrom = (d.k === 'wire' && d.moved && d.from === n.id) || isSel
    const busy = sun ? sunBusy : running.has(n.id)
    const o: string[] = []
    const halo =
      isSel || isTarget
        ? `fill="${busy ? '#dfa18318' : 'none'}" stroke="${PICK}" stroke-width="${busy ? 2.4 : 2}"`
        : isStep
          ? `fill="none" stroke="${PICK}" stroke-opacity=".55" stroke-width="2"`
          : busy
            ? `class="br" fill="#dfa18318" stroke="#dfa18360"`
            : isLit
              ? `fill="#ead9cd08" stroke="${HOVER}"`
              : ''
    if (sun) {
      if (in3d) o.push(`<circle${busy ? ' class="sw"' : ''} r="${f1(R * 2.4)}" fill="url(#sg)" opacity="${f2(k3)}"/>`)
      if (halo) o.push(`<circle r="${f1(R + 8)}" ${halo}/>`)
      if (busy) o.push(`<circle class="wk" r="${f1(R + 17)}" fill="none" stroke="${PICK}" stroke-width="1.3" stroke-dasharray="1 10" stroke-linecap="round" opacity=".55"/>`)
      o.push(
        busy
          ? `<circle class="sp" r="${f1(R + 11)}" fill="none" stroke="${PICK}" stroke-width="2.2" stroke-dasharray="3 8" stroke-linecap="round" opacity=".95"/>`
          : `<circle r="${f1(R + 11)}" fill="none" stroke="#8f8178" stroke-width="1.6" stroke-dasharray="2 7" stroke-linecap="round" opacity=".45"/>`,
      )
      o.push(`<circle r="${f1(R)}" fill="${busy ? BUSY : PLANET}" stroke="${busy ? BUSY_RIM : RIM}" stroke-width="${busy ? 1.8 : 1.4}"/><circle r="${f1(R)}" fill="url(#${busy ? 'bf' : 'br'})"/>`)
      o.push(`<circle${busy ? ' class="sk"' : ''} r="6" fill="${busy ? BUSY_INK : RIM}"/>`)
      return `<g transform="translate(${f1(C.x)} ${f1(C.y)})">${scaled(o.join(''))}<text class="nm hn" ${under(RS, 26)} text-anchor="middle">${esc(HUB_NAME)}</text></g>`
    }
    // Turning, it goes round its ring, nearer is larger, and its name goes with it.
    const s0 = P3.get(n.id)?.s ?? 1
    const grows = track('scale', () => f2((P3.get(n.id)?.s ?? 1) / s0))
    const goes = track('translate', () => {
      const c = at(n)
      return `${f1(c.x)} ${f1(c.y)}`
    })
    /** Its name is drawn: always, but in a figure too small for names, where only what is picked or pointed at has one.
     *  In the planets view it shows while no nearer planet's name lies over it, and in a tight figure only while the
     *  planet is on the near half of its ring. */
    const named = (!bare && !crowded(n)) || isSel || isLit || isTarget
    const fades = sorts && !(isSel || isLit || isTarget)
    const shows = fades && !nameFree(n) ? ' opacity="0"' : ''
    const showsAt = fades ? track('opacity', () => (nameFree(n) ? '1' : '0')) : ''
    if (isChat(n)) {
      // A chat the main chat started: a small sun, its agents small planets on one faint orbit round it. All of it is
      // drawn at a small sun's own size, inside one scale: the scene's, and in 3D how near it is.
      const list = minisOf(n)
      const reach = list.length > 0 ? MINI_ORBIT + MINI_BALL : MINI_RING
      const k = r3(S * s0)
      const lit = isSel || isTarget || isStep || isLit ? halo : ''
      o.push(`<circle${busy ? ' class="sw"' : ''} r="${f1(MINI_R * 2.3)}" fill="url(#sg)"${busy ? '' : ' opacity=".6"'}/>`)
      if (lit) o.push(`<circle r="${f1(reach + 5)}" ${lit}/>`)
      if (list.length > 0) o.push(`<circle r="${MINI_ORBIT}" fill="none" stroke="${ORBIT_INK}" stroke-width=".9" opacity=".55"/>`)
      o.push(
        busy
          ? `<circle class="sp" r="${MINI_RING}" fill="none" stroke="${PICK}" stroke-width="1.6" stroke-dasharray="3 7" stroke-linecap="round" opacity=".95"/>`
          : `<circle r="${MINI_RING}" fill="none" stroke="#8f8178" stroke-width="1.2" stroke-dasharray="2 6" stroke-linecap="round" opacity=".5"/>`,
      )
      // A star, not a planet: its crown of flames under the ball, burning while the chat works, embers while it rests.
      if (busy) o.push(`<g class="fg" fill="#e0874a">${[1, 0.82].map(q => `<circle r="${f1(MINI_R * (1 + 0.5 * q))}" opacity=".12"/>`).join('')}</g>`)
      o.push(crownSvg(MINI_R, seedOf(n.id), busy, MINI_FLAMES, MINI_FLAME_K))
      o.push(`<circle r="${MINI_R}" fill="${busy ? BUSY : STAR}" stroke="${busy ? BUSY_RIM : STAR_RIM}" stroke-width="${busy ? 1.6 : 1.3}"/><circle r="${MINI_R}" fill="url(#${busy ? 'bf' : 'br'})"/>`)
      o.push(`<circle${busy ? ' class="sk"' : ''} r="3.5" fill="${busy ? BUSY_INK : STAR_RIM}"/>`)
      if (asks.has(n.id)) o.push(`<circle cx="${f1(-MINI_R * 0.72)}" cy="${f1(-MINI_R * 0.72)}" r="3.5" fill="${ASKS}" stroke="${GROUND}" stroke-width="1.5"/>`)
      // The small planets, evenly round the orbit from its top: the still ones, then the busy ones, which go round.
      const ball = (i: number) => {
        const a = (i / list.length) * 2 * Math.PI - Math.PI / 2
        return `<circle cx="${f1(MINI_ORBIT * Math.cos(a))}" cy="${f1(MINI_ORBIT * Math.sin(a))}" r="${MINI_BALL}"/>`
      }
      const still = list.map((q, i) => (q.busy ? '' : ball(i))).join('')
      const going = list.map((q, i) => (q.busy ? ball(i) : '')).join('')
      if (still) o.push(`<g fill="${PLANET}" stroke="${RIM}" stroke-width=".9">${still}</g>`)
      if (going) o.push(`<g class="mo" fill="${BUSY}" stroke="${BUSY_RIM}" stroke-width=".9">${going}</g>`)
      const inner = grows ? `<g>${grows}${o.join('')}</g>` : o.join('')
      // Its name under all of it, and under that the word for what it is doing.
      const word = typeof n.model === 'string' ? n.model.replace(/[⟦⟧⟪⟫§]/g, '').slice(0, 12) : ''
      const name = named
        ? `<text class="nm" ${under(reach * k, 15)} text-anchor="middle"${shows}>${showsAt}${esc(cut(labelOf(n), n))}${word ? `<tspan class="co" x="0" dy="12"${busy ? ` style="fill:${PICK}"` : ''}>${esc(word)}</tspan>` : ''}</text>`
        : ''
      return `<g transform="translate(${f1(C.x)} ${f1(C.y)})">${goes}${k === 1 ? inner : `<g transform="scale(${k})">${inner}</g>`}${name}</g>`
    }
    // In 3D the farther a planet, the more its colours go toward the muted one (not while it works).
    const mixAt = () => (in3d && !busy ? k3 * depthMix(P3.get(n.id)?.depth ?? 0) : 0)
    const mix = mixAt()
    const f = (c: string) => mixTo(c, MUTED, c === RIM ? mix * 0.5 : mix)
    if (halo) o.push(`<circle r="${f1(R + 8)}" ${halo}/>`)
    if (busy) o.push(`<circle class="pg" r="${f1(R)}" fill="none" stroke="${PICK}" stroke-width="1.4"/>`)
    const [fill, rim] = [PLANET, RIM]
    const core = busy ? '' : track('fill', () => mixTo(fill, MUTED, mixAt())) + track('stroke', () => mixTo(rim, MUTED, mixAt() * 0.5))
    o.push(`<circle r="${f1(R)}" fill="${busy ? BUSY : f(fill)}" stroke="${busy ? BUSY_RIM : f(rim)}" stroke-width="${busy ? 1.8 : 1.4}">${core}</circle>`)
    // In 3D each planet is a ball lit from the sun.
    if (in3d && hub) {
      const towardAt = () => {
        const S = at(hub)
        const c = at(n)
        return Math.abs(S.x - c.x) > 0.01 || Math.abs(S.y - c.y) > 0.01 ? (Math.atan2(S.y - c.y, S.x - c.x) * 180) / Math.PI + 135 : 0
      }
      o.push(`<circle r="${f1(R)}" fill="url(#sp)" transform="rotate(${f1(towardAt())})" opacity="${f2(k3)}">${track('rotate', () => f1(towardAt()))}</circle>`)
    }
    const now = busy ? doingOf(n.id) : undefined
    if (now) o.push(vSign(now.zone, Math.max(10, Math.min(14, Math.round(R * 0.6))), BUSY_INK))
    else o.push(`<circle${busy ? ' class="sk"' : ''} r="4" fill="${busy ? BUSY_INK : f(RIM)}"/>`)
    const team = teamOf.get(n.id)
    if (team !== undefined) o.push(`<circle cx="${f1(-R * 0.71)}" cy="${f1(R * 0.71)}" r="3.5" fill="${TEAM_COLORS[team % TEAM_COLORS.length]}" stroke="${GROUND}" stroke-width="1.5"/>`)
    if (asks.has(n.id)) o.push(`<circle cx="${f1(-R * 0.72)}" cy="${f1(-R * 0.72)}" r="4" fill="${ASKS}" stroke="${GROUND}" stroke-width="2"/>`)
    // Its port, where a line is dragged out from: on its rim, to the right.
    if (isSel || isLit || isFrom) o.push(`<circle cx="${f1(R)}" r="4" fill="${GROUND}" stroke="${isSel || isFrom ? PICK : HOVER}" stroke-width="1.5"/>`)
    const cost = costOf(n.id)
    const name = named
      ? `<text class="nm${leads.has(n.id) ? ' ld' : ''}" ${under(RS, 18)} text-anchor="middle"${shows}>${showsAt}${esc(cut(labelOf(n), n))}${poolIn(n) ? `<tspan class="co">${poolIn(n)}</tspan>` : ''}${cost !== undefined && S >= NAME_MIN ? `<tspan class="co"> · ${money(cost)}</tspan>` : ''}</text>`
      : ''
    return `<g transform="translate(${f1(C.x)} ${f1(C.y)})"${n.kind === 'draft' ? ' opacity=".55"' : ''}>${goes}${scaled(grows ? `<g>${grows}${o.join('')}</g>` : o.join(''))}${name}</g>`
  }
  /**
   * A planet with the moons of its team, in the turning scene: each moon is drawn twice, behind it and in front of it,
   * and the one that is where the moon is shows; it switches as the moon goes round. Its own moons go with it.
   */
  const slotOf = (n: GNode): string => {
    const kids = moonsOf.get(n.id)?.filter(q => inSight.includes(q)) ?? []
    if (kids.length === 0) return svgNode(n)
    const near = (q: GNode) => (P3.get(q.id)?.depth ?? 0) >= (P3.get(n.id)?.depth ?? 0)
    const part = (q: GNode, front: boolean) => {
      const flips = track('flip', () => (near(q) === front ? '1' : '0'))
      return `<g${near(q) === front ? '' : ' opacity="0"'}>${flips}${slotOf(q)}</g>`
    }
    return kids.map(q => part(q, false)).join('') + svgNode(n) + kids.map(q => part(q, true)).join('')
  }

  // ---- the overlay's buttons, bottom right, and the status line beside them; the empty graph's hint. Worked out before
  // the scene: where the desktop draws it, the status line and the hint are in the scene's own small type, as the
  // original's are, and the buttons stay this instance's, over it.
  const glyphs = GLYPHS.filter(g => (g.act !== 'orbit' || fine) && ((g.act !== 'zoomOut' && g.act !== 'zoomIn') || vector))
  const statusW = Math.max(1, cols - glyphs.length * 2 - 1)
  // The status line: quiet, but for a gesture, a path being drawn, a button under the pointer, or a few seconds after something is said.
  const room = Math.max(0, statusW - 1)
  const trailLine = () => {
    const names = trail.map(id => (id === HUB ? HUB_NAME : (byId.get(id)?.agent ?? '?')))
    const tails = trail.length >= 2 ? ['Enter saves · c cancels', 'Enter saves', ''] : ['click the next agent · c cancels', 'c cancels', '']
    for (const tail of tails)
      for (let k = 0; k < Math.max(1, names.length - 1); k++) {
        const chain = `${k > 0 ? '… → ' : ''}${names.slice(k).join(' → ')} → …`
        const line = tail ? `${chain}  ${tail}` : chain
        if (line.length <= room) return line
      }
    return `${names[names.length - 1]} → …`
  }
  const isRecent = m.status !== '' && Date.now() - m.statusAt < STATUS_MS
  const hint = m.hover.startsWith('ui:') ? HINTS[m.hover.slice(3) as Act]?.[in3d ? 1 : 0] : undefined
  const said = (d.k !== 'none' || isRecent) && m.status ? m.status : trail.length > 0 ? trailLine() : hint ? hint : ''
  // The empty graph's hint goes under the sun's chip and the trail of calls under it, so neither covers the other.
  let hintTop = sunRow + (fine ? 5 : 4)
  const sunNow = isEmpty && hub && fine ? doingOf(hub.id) : undefined
  if (sunNow && hub) {
    const C = at(hub)
    const below = vector ? C.y + rad(hub) + 34 + (sunNow.recent.length ? 37 : 18) : (labelTop(hub) - m.oy + (sunNow.recent.length ? 3 : 2)) * CELL_H
    hintTop = Math.max(hintTop, Math.ceil(below / CELL_H + 0.25))
  }
  const hintLines = isEmpty && !in3d && hintTop < H ? ['Double-click to add an agent', ...(hintTop + 1 < H ? ['or ◌ then Your whole setup maps all your agents'] : [])] : []

  let svgBase = ''
  if (vector) {
    // The moons under the sun, the sun, the moons over it: flat, over every planet. A team's members, in a scene that
    // turns itself, are drawn with their manager.
    for (const n of inSight) {
      if (spinning && managerOf.has(n.id)) continue
      if (n === hub && moonList.length > 0) sv.nodes.push('⟪u⟫')
      sv.nodes.push(spinning ? slotOf(n) : svgNode(n))
      if (n === hub && moonList.length > 0 && in3d) sv.nodes.push('⟪o⟫')
    }
    if (moonList.length > 0 && !in3d) sv.nodes.push('⟪o⟫')
    if (hub && inSight.includes(hub)) {
      const C = at(hub)
      const R = rad(hub)
      if (sunBusy) sv.flare.push(flareSvg(C, R, 1 - k3))
      const now = doingOf(hub.id)
      if (now) {
        const y = C.y + R + 34 * TS
        const chip = chipSvg(now, C.x, y)
        sv.top.push(TS === 1 ? chip : `<g transform="translate(${f1(C.x)} ${f1(y)}) scale(${f2(TS)}) translate(${f1(-C.x)} ${f1(-y)})">${chip}</g>`)
      }
    }
    // The 3D rings: a thin line, the far half fainter. Turning, each half is two arcs that go round with the turn.
    const ringSvg: string[] = []
    if (spinning)
      halvesAt(turn0).forEach((h, i) => {
        const near = track('d', () => halvesAt(currentTurn)[i]?.near)
        const far = track('d', () => halvesAt(currentTurn)[i]?.far)
        ringSvg.push(`<path d="${h.far}" opacity=".17">${far}</path><path d="${h.near}" opacity=".42">${near}</path>`)
      })
    else for (const pts of ringPts) {
      let near = ''
      let far = ''
      let side = 0
      for (let i = 0; i < RING_POINTS; i++) {
        const a = pts[i]!
        const b = pts[i + 1]!
        const now = (a.depth + b.depth) / 2 >= 0 ? 1 : -1
        const piece = `${now === side ? '' : `M${f1(a.x)} ${f1(a.y)}`}L${f1(b.x)} ${f1(b.y)}`
        if (now > 0) near += piece
        else far += piece
        side = now
      }
      ringSvg.push(`<path d="${far}" opacity="${f2(0.17 * k3)}"/><path d="${near}" opacity="${f2(0.42 * k3)}"/>`)
    }
    if (ringSvg.length > 0) sv.sky.push(`<g fill="none" stroke="${ORBIT_INK}" stroke-width="1">${ringSvg.join('')}</g>`)
    // Each moving value at each step of a whole turn: the planets put there, worked out, and put back.
    if (tracks.length > 0) {
      for (const t of tracks) t.vals.push(t.fn() ?? '')
      for (let i = 1; i < SPIN_STEPS; i++) {
        currentTurn = turn0 + (i * 2 * Math.PI) / SPIN_STEPS
        place3(currentTurn)
        for (const t of tracks) t.vals.push(t.fn() ?? t.vals[i - 1]!)
      }
      currentTurn = turn0
      place3(turn0)
    }
    // The turn began at m.spin.at: each animation's start, as a token the post makes the phase it is at now.
    const begin = m.spin ? ph(TURN_MS, (TURN_MS - (m.spin.at % TURN_MS)) % TURN_MS) : ''
    const animOf = (t: (typeof tracks)[number], every: number) => {
      const vs = t.vals.filter((_, i) => i % every === 0)
      if (vs.length < 2 || vs.some(v => v === '') || vs.every(v => v === vs[0])) return ''
      let all = [...vs, vs[0]!]
      if (t.type === 'rotate') {
        // An angle goes the short way to the next, and the last back round to the first plus whole turns.
        const out = [Number(vs[0])]
        for (const v of [...vs.slice(1), vs[0]!]) {
          const prev = out[out.length - 1]!
          out.push(prev + ((((Number(v) - prev) % 360) + 540) % 360) - 180)
        }
        all = out.map(f1)
      }
      const timing = `dur="${TURN_MS}ms" begin="${begin}" repeatCount="indefinite"`
      // A flip is a switch between two values, each held until the next step.
      if (t.type === 'flip') return `<animate attributeName="opacity" values="${vs.join(';')}" calcMode="discrete" ${timing}/>`
      return t.type === 'translate' || t.type === 'rotate' || t.type === 'scale'
        ? `<animateTransform attributeName="transform" type="${t.type}" values="${all.join(';')}" ${timing}/>`
        : `<animate attributeName="${t.type}" values="${all.join(';')}" ${timing}/>`
    }
    const HS = rows * CELL_H
    /** The scene with its motion in `steps` steps a turn (none: still), and its stars or not. */
    const make = (steps: number, withStars: boolean) => {
      const every = steps > 0 ? SPIN_STEPS / steps : 0
      const sky = withStars && starSvg.length > 0
        ? `<g fill="${INK}">${steps > 0 ? `<animateTransform attributeName="transform" type="translate" from="0 0" to="${f1(-W)} 0" dur="${TURN_MS}ms" begin="${begin}" repeatCount="indefinite"/>` : ''}${starSvg.join('')}</g>`
        : ''
      const body = [...sv.sky, ...sv.flare, ...sv.under, ...sv.edges, ...sv.hot, ...sv.loops, ...sv.wire, ...sv.nodes, ...sv.top].join('')
      const moonsNow = moonList.length > 0 ? moonSvg(steps > 0, Math.max(1, every)) : { under: '', over: '' }
      // The status line, cut to the room left of the buttons (11px mono: 6.62px a character), and the hint under the sun.
      const most = Math.max(0, Math.floor((statusW * CELL_W - 8) / 6.62))
      const line = said.length > most ? `${said.slice(0, Math.max(0, most - 1))}…` : said
      const words =
        (line ? `<text class="st" x="8" y="${f1(H * CELL_H + 11.5)}">${esc(line)}</text>` : '') +
        hintLines.map((t, i) => `<text class="eh" x="${f1(W / 2)}" y="${f1((hintTop + i) * CELL_H + 11.5)}">${esc(t)}</text>`).join('')
      // The picture fills the canvas's region, whatever the width of the desktop's cells: drawn to its cells (CELL_W
      // pixels each), it is stretched to the cells the region really has, so what is drawn is where the pointer hits.
      return (
        `<svg xmlns="http://www.w3.org/2000/svg" width="${f1(W)}" height="${HS}" viewBox="0 0 ${f1(W)} ${HS}" preserveAspectRatio="none">${SCENE_HEAD}<rect width="100%" height="100%" fill="${GROUND}"/>` +
        sky +
        body
          .replace(/⟦(\d+)⟧/g, (_, i: string) => (every > 0 ? animOf(tracks[Number(i)]!, every) : ''))
          .replace('⟪u⟫', () => moonsNow.under)
          .replace('⟪o⟫', () => moonsNow.over) +
        words +
        '</svg>'
      )
    }
    const tries: [number, boolean][] = spinning ? [[SPIN_STEPS, true], [SPIN_STEPS / 2, true], [SPIN_STEPS / 2, false]] : [[0, true], [0, false]]
    for (const [steps, withStars] of tries) {
      svgBase = make(steps, withStars)
      if (svgBase.length <= SVG_LIMIT) break
    }
    // Too big to turn in the SVG: it is drawn still, and turned frame by frame again.
    if (spinning && svgBase.length > SVG_LIMIT) {
      m.spinOff = spinKey
      m.spin = undefined
      m.follow = undefined
      svgBase = make(0, true)
      if (svgBase.length > SVG_LIMIT) svgBase = make(0, false)
    }
    if (svgBase.length > SVG_LIMIT) svgBase = ''
  }
  // A new scene goes to the hooks module; an empty one, when the graph is too big for it, takes the old one away. Where
  // the hooks module says which scene it drew, one is on its way at a time: the newest goes once the last is drawn (or a
  // while after), so a drag's scenes never queue up behind the pointer and the pane is drawn as often as it can be.
  if (vector && svgBase !== (m.scene?.base ?? '')) m.scene = { n: (m.scene?.n ?? 0) + 1, base: svgBase, w: Math.round(W * 10) / 10, h: rows * CELL_H, c: cols }
  if (vector && m.scene && m.scene.n > m.scenePosted && (!m.acks || m.sceneAck >= m.scenePosted || Date.now() - m.scenePostAt > SCENE_WAIT_MS)) {
    m.scenePosted = m.scene.n
    m.scenePostAt = Date.now()
    void Promise.resolve().then(() => m.postNow())
  }
  /** The desktop draws the scene from the SVG: this instance draws only its overlay, on a clear ground. */
  const isVector = svgBase !== ''

  let isCut = false
  const nodeParts = (tier: number) => {
    const back: RenderNode[] = []
    const body: RenderNode[] = []
    let size = 0
    let isOver = false
    for (const n of inSight) {
      const p = drawNode(n, tier)
      const cost = JSON.stringify([...p.back, ...p.body]).length
      if (size + cost > NODE_LIMIT) {
        isOver = true
        break
      }
      size += cost
      back.push(...p.back)
      body.push(...p.body)
    }
    return { back, body, size, isOver }
  }
  let nodes = isVector ? { back: [] as RenderNode[], body: [] as RenderNode[], size: 0, isOver: false } : nodeParts(0)
  for (let tier = 1; nodes.isOver && tier <= 2; tier++) nodes = nodeParts(tier)
  if (nodes.isOver) isCut = true

  /** A moon's name where this instance draws it, in pixels: beside its ball, on the side away from the sun, since
   *  the cells' type is too wide to go under it. */
  const moonName = (label: string, p: { x: number; y: number; s: number }): [number, number, number, number] => {
    const wide = label.length * CELL_W
    const x0 = hub !== undefined && p.x < at(hub).x ? p.x - SIDE_R * p.s - 5 - wide : p.x + SIDE_R * p.s + 5
    return [x0, p.y - CELL_H / 2, x0 + wide, p.y + CELL_H / 2]
  }
  // The moons where this instance draws the scene itself, each where it rests: in pixels a small ball with its name
  // beside it, under the planets where it is farther than the sun; in whole cells a mark with its name beside it.
  if (!isVector)
    for (const { q, st } of moonList) {
      const p = moonPose(angleAt(st, frameNow), turn0)
      const isSel = selNodes.includes(q.id)
      const isLit = m.hover === `node:${q.id}`
      if (!fine) {
        const col = Math.round(p.x / CELL_W - 0.5)
        const row = Math.round(p.y / CELL_H - 0.5)
        if (row < 0 || row >= H || col < 0 || col >= cols) continue
        const c = isSel ? PICK : q.busy ? BUSY : isLit ? HOVER : RIM
        const mark = (
          <Text color={c} bold>
            ●
          </Text>
        )
        const isLeft = hub !== undefined && p.x < at(hub).x
        const wide = q.label.length + 2
        const x0 = clamp(isLeft ? col - wide + 1 : col, 0, Math.max(0, cols - wide))
        labels.push(
          <Box position="absolute" left={x0} top={row} width={wide}>
            <Text mono wrap="clip" color={MUTED}>
              {isLeft ? [`${q.label} `, mark] : [mark, ` ${q.label}`]}
            </Text>
          </Box>,
        )
        spots.push({ x0, y0: row, x1: x0 + wide, y1: row + 1, hit: { k: 'node', id: q.id } })
        continue
      }
      const out = in3d && p.depth < 0 ? nodes.back : labels
      const R = SIDE_R * p.s
      if (isSel) ringAt(out, p, R + HALO_GAP, 2, PICK)
      else if (isLit) ringAt(out, p, R + HALO_GAP, 1.2, HOVER)
      discAt(out, p, R, q.busy ? BUSY_RIM : RIM, 3)
      discAt(out, p, R - 1, q.busy ? BUSY : PLANET, 3)
      const box = moonName(q.label, p)
      out.push(textAt((box[0] + box[2]) / 2, r2(box[1] / CELL_H), q.label, { color: isSel ? INK : MUTED }))
    }
  m.sunAt = () => (fine && hub ? at(hub) : undefined)
  // The pointer finds a moon where it is drawn now: the desktop's scene moves it on its own.
  m.moonAt = (x, y) => {
    if (!fine || !hub || moonList.length === 0) return undefined
    const t = isVector ? Date.now() : frameNow
    const turn = isVector ? turnAt(t) : turn0
    const mid = at(hub)
    const isOnSun = Math.hypot(x - mid.x, y - mid.y) <= rad(hub)
    for (let i = moonList.length - 1; i >= 0; i--) {
      const { q, st } = moonList[i]!
      const p = moonPose(angleAt(st, t), turn)
      // Under the sun, the sun is what is clicked.
      if (isOnSun && in3d && p.depth < 0) continue
      // Its ball, or its name: under it in the scene's type, beside it in the cells'.
      const half = (q.label.length * 5.8) / 2 + 3
      const named = !isVector || S >= SMALL_NAMES || selNodes.includes(q.id) || m.hover === `node:${q.id}`
      const name = !isVector ? moonName(q.label, p) : S === 1 ? [p.x - half, p.y + SIDE_R + 5, p.x + half, p.y + SIDE_R + 21] : [p.x - half * TS, p.y + SIDE_R * S + 3, p.x + half * TS, p.y + SIDE_R * S + 5 + 16 * TS]
      if (Math.hypot(x - p.x, y - p.y) <= SIDE_R * p.s + 3 || (named && x >= name[0]! && x <= name[2]! && y >= name[1]! && y <= name[3]!)) return q.id
    }
    return undefined
  }

  // The markers, each on the nearest cell along the edge no other marker has.
  const taken = new Set<string>()
  const marks: RenderNode[] = []
  for (const k of markers) {
    const y = [0, 1, -1, 2, -2, 3, -3].map(dy => k.y + dy).find(y => y >= 1 && y < H && !taken.has(`${k.x},${y}`))
    if (y === undefined) continue
    taken.add(`${k.x},${y}`)
    marks.push(
      <Box position="absolute" left={k.x} top={y}>
        <Text mono color={PICK} bold>
          {k.mark}
        </Text>
      </Box>,
    )
    spots.push({ x0: k.x, y0: y, x1: k.x + 1, y1: y + 1, hit: { k: 'off', id: k.id } })
  }

  // The lasso.
  const lasso: RenderNode[] = []
  if (d.k === 'empty' && d.moved) {
    // From the graph cell it began in to the one the pointer is in, as the squeeze shows them.
    const [lx, ly] = m.z === 1 ? [d.sx, d.sy] : [(d.x0 - m.ox) * m.z, (d.y0 - m.oy) * m.z]
    const [l, r] = [Math.min(lx, (d.x - m.ox) * m.z), Math.max(lx, (d.x - m.ox) * m.z) + m.z]
    const [t, b] = [Math.min(ly, (d.y - m.oy) * m.z), Math.max(ly, (d.y - m.oy) * m.z) + m.z]
    if (fine) {
      // A tint and four thin edges, as plain boxes.
      const [x0, y0, x1, y1] = [l * CELL_W, t * CELL_H, r * CELL_W, b * CELL_H]
      lasso.push(rectAt(x0, y0, x1 - x0, y1 - y0, '#dfa18310'))
      for (const [x, y, w, tall] of [[x0, y0, x1 - x0, 1], [x0, y1 - 1, x1 - x0, 1], [x0, y0, 1, y1 - y0], [x1 - 1, y0, 1, y1 - y0]] as const) lasso.push(rectAt(x, y, w, tall, '#dfa18399'))
    } else lasso.push(<Box position="absolute" left={l} top={t} width={r - l} height={b - t} borderStyle="single" borderColor={col('#dfa18399')} />)
  }

  // ---- the overlay: what is at work and what waits on you, top left; what it has cost, top right; the buttons, bottom right
  const chrome: RenderNode[] = []
  const work: Record<string, unknown> = isRec(props.activity) ? props.activity : {}
  const working = Math.floor(count(work.working))
  const attention = Math.floor(count(work.attention))
  const spent = count(work.spent)
  const limit = count(work.limit)
  let lx = 1
  if (working > 0) {
    const text = `● ${working} working`
    chrome.push(textFrom(lx, 0, text, { color: MUTED }))
    lx += text.length + 1
  }
  if (attention > 0) {
    const text = ` ! ${attention} `
    if (fine) pillAt(chrome, lx * CELL_W, 0.06 * CELL_H, text.length * CELL_W, 0.88 * CELL_H, CHIP)
    chrome.push(textFrom(lx, 0, text, { color: CHIP_INK, ...strong, ...(fine ? {} : { backgroundColor: CHIP_CELL }) }))
    spots.push({ x0: lx, y0: 0, x1: lx + text.length, y1: 1, hit: { k: 'ui', act: 'runs' } })
  }
  // The tokens and the version are in the panel's header, as text, so nothing here overlaps the markers.
  {
    const a = spent > 0 ? money(spent) : ''
    const b = spent > 0 && limit > 0 ? ` / ${money(limit, true)}` : ''
    const t = ''
    const x = Math.max(lx, cols - 1 - a.length - b.length - t.length)
    chrome.push(
      <Box position="absolute" left={x} top={0} width={a.length + b.length + t.length}>
        <Text mono wrap="clip">
          {a ? (
            <Text color={INK} {...strong}>
              {a}
            </Text>
          ) : (
            ''
          )}
          {b ? <Text color={MUTED}>{b}</Text> : ''}
          {t ? <Text color={MUTED}>{t}</Text> : ''}
        </Text>
      </Box>,
    )
    if (limit > 0 && a) {
      const w = a.length + b.length
      const full = Math.min(1, spent / limit)
      if (fine) {
        chrome.push(<Box position="absolute" left={x} top={1.06} width={w} height={0.125} backgroundColor={TRACK} />)
        if (full > 0) chrome.push(<Box position="absolute" left={x} top={1.06} width={r2(w * full)} height={0.125} backgroundColor={MUTED} />)
      } else {
        const k = Math.round(w * full)
        chrome.push(
          <Box position="absolute" left={x} top={1} width={w}>
            <Text mono wrap="clip">
              <Text color={MUTED}>{'▔'.repeat(k)}</Text>
              <Text color={TRACK}>{'▔'.repeat(w - k)}</Text>
            </Text>
          </Box>,
        )
      }
    }
  }
  // The buttons, bottom right, as the original has them: small muted glyphs that light up under the pointer.
  glyphs.forEach((g, i) => {
    const x = cols - glyphs.length * 2 + i * 2
    if (x < 1) return
    const lit = m.hover === `ui:${g.act}`
    const on = lit || (g.act === 'orbit' && o.on)
    if (on && fine) pillAt(chrome, (x - 0.4) * CELL_W, (H + 0.06) * CELL_H, 1.8 * CELL_W, 0.88 * CELL_H, PILL)
    if (g.act === 'orbit') {
      const p = { x: (x + 0.5) * CELL_W, y: (H + 0.5) * CELL_H }
      const ink = on ? INK : MUTED
      const tilt = (-20 * Math.PI) / 180
      for (let j = 0; j < 14; j++) {
        const a = (j / 14) * 2 * Math.PI
        const ex = 6.2 * Math.cos(a)
        const ey = 2.6 * Math.sin(a)
        chrome.push(rectAt(p.x + ex * Math.cos(tilt) - ey * Math.sin(tilt) - 0.6, p.y + ex * Math.sin(tilt) + ey * Math.cos(tilt) - 0.6, 1.2, 1.2, ink))
      }
      discAt(chrome, p, 2.4, ink)
    } else chrome.push(textFrom(x, H, g.ch, { color: lit ? INK : MUTED, ...(lit && !fine ? { backgroundColor: PILL_CELL } : {}) }))
    spots.push({ x0: x - 0.5, y0: H, x1: i === glyphs.length - 1 ? cols : x + 1.5, y1: H + 1, hit: { k: 'ui', act: g.act } })
  })

  /**
   * Lines in whole cells: a glyph for each cell a stroke crosses, by its slope,
   * and an arrow by its target. Packed, each row is one Text of coloured parts
   * (its blanks drawn too, so only under the planets); else each run of glyphs
   * is a box of its own, which covers nothing between them.
   */
  const cellLines = (ls: Line[], packed: boolean): RenderNode[] => {
    const grid = new Map<number, Map<number, { ch: string; c: string }>>()
    const put = (x: number, y: number, ch: string, c: string) => {
      if (x < 0 || y < 0 || x >= cols || y >= H) return
      let row = grid.get(y)
      if (!row) grid.set(y, (row = new Map()))
      row.set(x, { ch, c: col(c) })
    }
    for (const l of ls) {
      // The arrow sits just outside the target's round box (its three cells and two rows).
      const end =
        l.tip &&
        (() => {
          const { b, u } = l.tip
          const out = Math.min(u.x === 0 ? Infinity : (1.5 * CELL_W) / Math.abs(u.x), u.y === 0 ? Infinity : CELL_H / Math.abs(u.y)) + 3
          return { x: b.x - u.x * out, y: b.y - u.y * out }
        })()
      for (const s of l.strokes) {
        const dx = s.bx - s.ax
        const dy = s.by - s.ay
        const a = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI
        const ch = a < 25 || a > 155 ? (l.dash ? '┄' : '─') : a > 65 && a < 115 ? (l.dash ? '┆' : '│') : dx * dy > 0 ? '╲' : '╱'
        const k = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 2.5))
        for (let i = 0; i <= k; i++) put(Math.floor((s.ax + (dx * i) / k) / CELL_W), Math.floor((s.ay + (dy * i) / k) / CELL_H), ch, s.c)
      }
      if (l.tip && end) {
        const turn = Math.round(Math.atan2(l.tip.u.y, l.tip.u.x) / (Math.PI / 4))
        put(Math.floor(end.x / CELL_W), Math.floor(end.y / CELL_H), ARROWS[((turn % 8) + 8) % 8]!, l.tip.c)
      }
    }
    const out: RenderNode[] = []
    for (const [y, row] of [...grid].sort((p, q) => p[0] - q[0])) {
      const xs = [...row.keys()].sort((p, q) => p - q)
      const parts: { x: number; text: string; c: string }[] = []
      for (let i = 0; i < xs.length; ) {
        const from = xs[i]!
        const c = row.get(from)!.c
        let text = ''
        let j = i
        while (j < xs.length && xs[j] === from + (j - i) && row.get(xs[j]!)!.c === c) text += row.get(xs[j++]!)!.ch
        parts.push({ x: from, text, c })
        i = j
      }
      if (!packed) {
        for (const q of parts)
          out.push(
            <Box position="absolute" top={y} left={q.x} width={q.text.length}>
              <Text mono wrap="clip" color={q.c}>
                {q.text}
              </Text>
            </Box>,
          )
        continue
      }
      const x0 = parts[0]!.x
      const kids: RenderNode[] = []
      let x = x0
      for (const q of parts) {
        if (q.x > x) kids.push(' '.repeat(q.x - x))
        kids.push(<Text color={q.c}>{q.text}</Text>)
        x = q.x + q.text.length
      }
      out.push(
        <Box position="absolute" top={y} left={x0} width={x - x0}>
          <Text mono wrap="clip">
            {kids}
          </Text>
        </Box>,
      )
    }
    return out
  }

  // ---- the line runs: each stroke as short boxes stepped along it, as many as the tree has room for
  const glowBoxes = fine && !isVector ? glows.slice(0, 4).map(g => glowAt(g.p, g.across, g.tall, g.c, g.b)) : []
  const fixed = [...nodes.back, ...glowBoxes, ...nodes.body, ...(isVector ? [] : labels), ...marks, ...lasso, ...chrome]
  const skyCost = ringPts.length * RING_POINTS * BOX_CHARS + JSON.stringify(starDots).length
  const skyShare = Math.min(SKY_SHARE, skyCost)
  const left = LIMIT - JSON.stringify(fixed).length - 2500 - skyShare
  const ordered = [...lines.filter(l => !l.hot), ...lines.filter(l => l.hot), wire].map(l => ({
    ...l,
    strokes: [...l.strokes, ...(fine ? l.head : [])].map(s => clip(s, W, HP)).filter((s): s is Stroke => s !== undefined),
  }))
  const cost = (step: number, ls: typeof ordered) => ls.reduce((a, l) => a + l.strokes.reduce((b, s) => b + runsFor(s, step), 0), 0)
  let budget = Math.max(0, Math.min(MAX_RUNS, Math.floor(left / RUN_CHARS)))
  const wireGroup = ordered[ordered.length - 1]!
  let runs: RenderNode[] = []
  let wireRuns: RenderNode[] = []
  for (let tries = 0; tries < 4 && fine && !isVector; tries++) {
    let step = MIN_STEP
    while (step < MAX_STEP && cost(step, ordered) > budget) step = Math.min(MAX_STEP, step * 1.25)
    // Too many even at the coarsest step: the shortest lines first, the lit ones always.
    let kept = ordered
    if (cost(step, ordered) > budget) {
      isCut = true
      let used = 0
      const ranked = ordered.map((l, i) => ({ l, i, c: cost(step, [l]) })).sort((a, b) => Number(b.l.hot) - Number(a.l.hot) || a.c - b.c)
      const keep = new Set<number>()
      for (const r of ranked) {
        if (used + r.c > budget) continue
        used += r.c
        keep.add(r.i)
      }
      kept = ordered.filter((_, i) => keep.has(i))
    }
    runs = []
    wireRuns = []
    for (const l of kept)
      for (const s of l.strokes) {
        const into = l === wireGroup ? wireRuns : runs
        const dx = s.bx - s.ax
        const dy = s.by - s.ay
        const len = Math.hypot(dx, dy)
        if (len < 0.3) continue
        const steep = Math.abs(dy) > Math.abs(dx)
        const major = Math.max(Math.abs(dx), Math.abs(dy))
        const th = Math.min((s.t * len) / major, 1.5 * s.t)
        const k = runsFor(s, step)
        for (let i = 0; i < k; i++) {
          const a = i / k
          const b = (i + 1) / k
          const mid = (i + 0.5) / k
          if (!steep) {
            const x0 = s.ax + dx * a
            const x1 = s.ax + dx * b
            const y = s.ay + dy * mid
            into.push(<Box position="absolute" left={r2((Math.min(x0, x1) - OVERLAP) / CELL_W)} top={r2((y - th / 2) / CELL_H)} width={r2((Math.abs(x1 - x0) + 2 * OVERLAP) / CELL_W)} height={r2(th / CELL_H)} backgroundColor={s.c} />)
          } else {
            const y0 = s.ay + dy * a
            const y1 = s.ay + dy * b
            const x = s.ax + dx * mid
            into.push(<Box position="absolute" left={r2((x - th / 2) / CELL_W)} top={r2((Math.min(y0, y1) - OVERLAP) / CELL_H)} width={r2(th / CELL_W)} height={r2((Math.abs(y1 - y0) + 2 * OVERLAP) / CELL_H)} backgroundColor={s.c} />)
          }
        }
      }
    const over = JSON.stringify(runs).length + JSON.stringify(wireRuns).length - left
    if (over <= 0) break
    budget = Math.max(0, Math.floor(budget - (over / RUN_CHARS) * 1.2) - 10)
  }
  if (!fine) [runs, wireRuns] = [cellLines(ordered.slice(0, -1), true), cellLines([wireGroup], false)]
  // The sky in the room the lines left: the rings first, each a line in as many pieces as there is room for, then stars.
  const sky: RenderNode[] = []
  if (skyCost > 0 && !isVector) {
    let room = skyShare + SKY_PAST + Math.max(0, left - JSON.stringify(runs).length - JSON.stringify(wireRuns).length)
    const every = clamp(Math.ceil((ringPts.length * RING_POINTS * BOX_CHARS) / Math.max(1, room)), 1, RING_POINTS / 12)
    for (const pts of ringPts)
      for (let i = 0; i < RING_POINTS; i += every) {
        const a = pts[i]!
        const b = pts[Math.min(RING_POINTS, i + every)]!
        const c = `${ORBIT_INK}${hex2(((a.depth + b.depth) / 2 >= 0 ? 0.42 : 0.17) * k3)}`
        const flatter = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)
        const box = flatter
          ? rectAt(Math.min(a.x, b.x) - 0.3, (a.y + b.y) / 2 - 0.5, Math.abs(b.x - a.x) + 0.6, 1, c)
          : rectAt((a.x + b.x) / 2 - 0.5, Math.min(a.y, b.y) - 0.3, 1, Math.abs(b.y - a.y) + 0.6, c)
        sky.push(box)
      }
    room -= JSON.stringify(sky).length
    for (const st of starDots) {
      const c = JSON.stringify(st).length + 1
      if (c > room) break
      room -= c
      sky.push(st)
    }
  }
  m.segs = segs
  m.spots = spots
  m.rings = rings

  const status = said || (isCut ? TOO_BUSY : '')
  return (
    <Box width="100%" height="100%" {...(isVector ? {} : { backgroundColor: GROUND })} overflow="hidden">
      {sky}
      {nodes.back}
      {glowBoxes}
      {runs}
      {nodes.body}
      {isVector ? [] : labels}
      {wireRuns}
      {marks}
      {lasso}
      {chrome}
      {/* Where the scene is the desktop's SVG, the status line and the hint are in it, in its small type. */}
      {!isVector && (
        <Box position="absolute" top={H} left={0} width={statusW}>
          <Text mono wrap="clip" color={MUTED}>
            {(status.length < statusW ? ` ${status}` : status).slice(0, statusW)}
          </Text>
        </Box>
      )}
      {!isVector && hintLines.length > 0 && (
        <Box position="absolute" top={hintTop} left={0} right={0} flexDirection="column" alignItems="center">
          {hintLines.map(t => (
            <Text mono color={MUTED}>
              {t}
            </Text>
          ))}
        </Box>
      )}
    </Box>
  )
}

export default Canvas
