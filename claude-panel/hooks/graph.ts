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
