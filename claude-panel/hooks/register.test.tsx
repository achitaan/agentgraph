import { expect, mock, test } from 'claude-code/testing'
import type { Mounted as Drawing } from 'claude-code/testing'

import * as core from './graph'
import { applyOp, cleanGraph, cycles, discBoxes, emptyGraph, footprint, freeSpot, invertOp, MODELS, PLANET_R, radiusOf, SUN_R } from './graph'
import type { Graph, Op } from './graph'
import * as canvasModule from './canvas'
import { CANVAS } from './canvas-key'

/** The test runner's own, for the sizes the tests measure. */
declare const console: { log: (...parts: unknown[]) => void }

// The acceptance stories of the design, each driven with real pointer
// down/move/up sequences on the canvas at the docked pane's narrow size.
// The world beneath is fake: files live in a Map (never on disk), HOME and the
// config folder are made-up paths, and bin/ccbuild.py is answered in memory.
//
// The test kit says no engine version unless told one, so the canvas draws in
// whole cells here, as it does before 2.1.331: the same hits, its lines in
// glyphs. The tests of the look tell it 2.1.331, where it draws in the desktop
// app's pixels; an engine older than that refuses such a tree, and they stop.

const HOME = '/tmp/agtest-home'
const CONFIG = `${HOME}/.claude`
const PLUGIN = '/tmp/agtest-plugin'
const PROJECT = '/tmp/agtest-proj'
const GRAPHS = `${CONFIG}/agentgraph-panel/graphs`
/** Where the Map keeps the panel's own agents folder, whatever folder the tests run the plugin from. */
const OWN = '/tmp/agtest-own'
const COLS = 44
const ROWS = 16

// agentgraph's dark scheme, as the canvas draws it.
const PICK = '#dfa183'
const HOVER = '#c8b2a3'
const RIM = '#97877e'
const PLANET = '#302927'
const BUSY = '#c47e5b'
const BUSY_RIM = '#e7b293'
const EDGE = '#b49e92bf'
const CELL_W = 7.8
const CELL_H = 16

const PANE = {
  plugin: 'agentgraph-panel',
  component: 'Pane',
  requestId: 'agentgraph',
  props: { title: 'Agent graph', isFocused: true, bodyColumns: COLS, placement: 'dock', scroll: { offset: 0, bodyRows: 26 }, view: {} },
} as const

type On = Parameters<typeof mock.clock>[0]
type Engine = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[0]
type Req = Record<string, unknown>

const agentFile = (name: string, description: string, model = '') =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${model ? `model: ${model}\n` : ''}---\n\nYou are ${name}.\n`

/** The files a fresh machine has: the agentgraph plugin installed (with a preset agent naming Gemini), nothing else. */
function machine(): Map<string, string> {
  return new Map([
    [`${CONFIG}/plugins/installed_plugins.json`, JSON.stringify({ version: 2, plugins: { 'agentgraph@agentgraph': [{ installPath: PLUGIN }] } })],
    [`${PLUGIN}/bin/agentgraph`, '#!/bin/sh\n'],
    [`${PLUGIN}/claude/agents/oracle-lite.md`, agentFile('oracle-lite', 'Oracle 0.5: Gemini 4 Carbon High read-only advisor.')],
    [`${PLUGIN}/claude/agents/verifier.md`, agentFile('verifier', 'Checks one pass.', 'haiku')],
  ])
}

/** A machine with the agentgraph plugin and no agent to seat: a session with no graph starts with the sun alone. */
function bare(): Map<string, string> {
  const files = machine()
  for (const f of [...files.keys()]) if (f.startsWith(`${PLUGIN}/claude/agents/`)) files.delete(f)
  return files
}

/** The team a new graph starts with, as the panel ships it in its own agents folder: the model each agent file names. */
const SEATS: [string, string][] = [
  ['explorer', 'haiku'],
  ['researcher', 'sonnet'],
  ['oracle', 'opus'],
  ['council', 'opus'],
  ['councillor-fable', 'fable'],
  ['councillor-opus', 'opus'],
  ['councillor-sonnet', 'sonnet'],
]
/** The bench: the team's other agents, with files in the same folder but no planet on a new graph. */
const BENCH: [string, string][] = [
  ['oracle-lite', 'sonnet'],
  ['impl-openai', 'sonnet'],
  ['impl-claude', 'opus'],
  ['impl-hard', 'opus'],
  ['designer', 'sonnet'],
  ['verifier', 'haiku'],
  ['reviewer', 'opus'],
]
function teamFiles(files = bare()): Map<string, string> {
  for (const [name, model] of [...SEATS, ...BENCH]) files.set(`${OWN}/agents/${name}.md`, agentFile(name, `Does the ${name} work.`, model))
  return files
}

const node = (id: string, agent: string, x: number, y: number, kind = 'mine') => ({ id, agent, x, y, model: 'sonnet', kind })
const sun = (x: number, y: number) => ({ id: 'hub', agent: 'claude-code', x, y, model: 'inherit', kind: 'hub' })

/**
 * A machine with planner at (6,3), coder at (30,3) and the sun at (38,10), in a graph called Test.
 * In the view: planner's planet on cells 5-7 of rows 3-4, its port cell 8, its name on row 5;
 * coder's planet on cells 29-31, its port cell 32; the sun's planet on cells 37-39 of rows 10-11.
 */
function twoAgents(edges: { id: string; from: string; to: string }[] = []): Map<string, string> {
  const files = machine()
  files.set(`${CONFIG}/agents/planner.md`, agentFile('planner', 'Plans.', 'sonnet'))
  files.set(`${CONFIG}/agents/coder.md`, agentFile('coder', 'Codes.', 'sonnet'))
  const g = { ...emptyGraph('Test'), nodes: [node('n1', 'planner', 6, 3), node('n2', 'coder', 30, 3), sun(38, 10)], edges: edges.map(e => ({ ...e, text: '' })) }
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  return files
}

/** The world beneath the panel: files from a Map, a fake ccbuild, a mocked clock; what it was asked. `fine`: the engine says it is 2.1.331. `variables`: more environment variables (one not listed is unset). */
function world(on: On, files: Map<string, string>, slow = false, fine = false, id = 'test', variables: Record<string, string> = {}) {
  const clock = mock.clock(on)
  mock.env(on, { HOME, CLAUDE_CONFIG_DIR: CONFIG, ...variables })
  mock.store(on, {})
  if (fine) on('session.version', () => ({ value: { version: '2.1.331', base: '2.1.331' } }))
  const asked: Req[] = []
  const blocks = new Map<string, Req>()
  const blockRuns: { run: string; status: string; reason: string }[] = []
  const opened: { id: string; focus?: true }[] = []
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: PROJECT }))
  // The session's graph is the file named by its id.
  on('session.id', () => ({ value: id }))
  // The system prompt as the engine composes it, before any plugin adds to it.
  on('prompt.compose', () => ({ sections: [{ id: 'core', text: 'You are Claude Code.', scope: 'shared' as const }] }))
  // The agent loops of the session: its subagents, and its side chats (forks).
  const loops: Req[] = []
  on('agent.list', () => ({ value: loops }) as never)
  on('command.register', () => ({ value: { command: 'agentgraph' } }))
  const tools: { name: string; isDeferred?: boolean }[] = []
  on('tool.register', (_, e) => {
    tools.push(e)
    return { value: { tool: `mcp__agentgraph-panel__${e.name}` } }
  })
  on('ui.open', (_, e) => {
    opened.push(e)
    return { value: { isPlaced: true } }
  })
  on('ui.focus', () => ({ value: {} }) as never)
  // The plugin's own folder is wherever the tests run it from: its agents folder is OWN in the Map.
  const at = (path: string) => (path.startsWith('/tmp/agtest-') ? path : path.replace(/^.*\/agents(?=\/|$)/, `${OWN}/agents`))
  const kids = (where: string) => {
    const dir = at(where)
    const seen = new Map<string, 'file' | 'dir'>()
    for (const f of files.keys()) {
      if (!f.startsWith(`${dir}/`)) continue
      const [first, ...rest] = f.slice(dir.length + 1).split('/')
      seen.set(first!, rest.length ? 'dir' : 'file')
    }
    return seen
  }
  on('fs.read', (_, e) => (files.has(at(e.path)) ? { value: files.get(at(e.path))! } : { deny: `ENOENT: ${e.path}` }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(at(e.path)) || kids(e.path).size > 0 }))
  on('fs.list', (_, e) => {
    const seen = kids(e.path)
    if (seen.size === 0) return { deny: `ENOENT: ${e.path}` }
    return { value: [...seen].map(([name, kind]) => ({ name, kind, size: kind === 'file' ? files.get(`${at(e.path)}/${name}`)!.length : 0, mtimeMs: 0, isLink: false })) }
  })
  on('fs.stat', (_, e) =>
    files.has(at(e.path)) ? { value: { kind: 'file' as const, size: files.get(at(e.path))!.length, mtimeMs: 0, isLink: false } } : kids(e.path).size ? { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } } : { deny: `ENOENT: ${e.path}` },
  )
  on('process.run', async (_, e) => {
    const isBuilder = e.argv.some(a => a.endsWith('/bin/ccbuild.py'))
    const req = JSON.parse(e.init?.stdin ?? '{}') as Req
    if (isBuilder) asked.push(req)
    if (slow) await clock.sleep(60000)
    const doc = !isBuilder ? { ok: false, error: 'not ccbuild' } : answer(req)
    return { value: { exitCode: 0, stdout: JSON.stringify(doc), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const answer = (req: Req): unknown => {
    switch (req.op) {
      case 'sync':
        return { ok: true, flows: Object.fromEntries(cycles(cleanGraph(req.graph)).map(c => [c.key, `flow-${c.n}`])), skipped: [], notes: [] }
      case 'loop-start':
        return { ok: true, run: { id: 'r1', status: 'queued', text: 'run r1 started: agentgraph loop status r1' } }
      case 'loop-status':
        return { ok: true, run: { id: req.run, status: 'running', attempt: 1, cost: 0.12, reason: '' } }
      case 'agent-remove':
        return { ok: true, record: `1-${String(req.name)}` }
      case 'blocks-read':
        return { ok: true, flow: req.flow, blocks: blocks.get(String(req.flow)) ?? null, problem: '', runs: blockRuns }
      case 'blocks-save': {
        const doc = req.blocks as Req
        const body = doc.body as Req[]
        if (body.some(b => b.kind === 'check' && !b.command)) return { ok: false, error: 'body[0].command must be a command' }
        blocks.set(String(req.flow), { ...doc, version: 1, flow: req.flow })
        return { ok: true, flow: req.flow, blocks: blocks.get(String(req.flow)), problem: '', runs: blockRuns }
      }
      case 'blocks-init':
        blocks.set(String(req.flow), { version: 1, flow: req.flow, repeat: { attempts: 5, until: 'body' }, body: [{ kind: 'agent', id: 'work', agent: 'planner', task: 'Work toward the goal: {goal}', session: 'reuse' }, { kind: 'agent', agent: 'coder', task: 'Judge the work.', verdict: true, session: 'fresh' }] })
        return { ok: true, flow: req.flow, blocks: blocks.get(String(req.flow)), problem: '', runs: blockRuns }
      case 'blocks-remove':
        blocks.delete(String(req.flow))
        return { ok: true, flow: req.flow, blocks: null, problem: '', runs: blockRuns }
      case 'blocks-start':
        blockRuns.unshift({ run: 'b1', status: 'queued', reason: '' })
        return { ok: true, run: 'b1' }
      case 'blocks-status':
        return { ok: true, run: { run: req.run, status: 'running', steps: [{ n: 1, attempt: 1, path: '1', kind: 'agent', agent: 'planner', outcome: 'pass' }] } }
      default:
        return { ok: true }
    }
  }
  const saved = (slug = 'test') => JSON.parse(files.get(`${GRAPHS}/${slug}.json`) ?? 'null') as Graph
  return { clock, asked, opened, files, saved, blocks, tools, loops, syncs: () => asked.filter(r => r.op === 'sync').length }
}

type Mounted = Drawing<'desktop', 'Pane'>
type Surface = 'desktop' | 'terminal'
/** The terminal: where the canvas draws the whole graph in cells, with no SVG under it. */
const CELLS: Surface = 'terminal'

/**
 * The pane, on the desktop by default, where the canvas draws only its overlay over the SVG scene it posts.
 * On the terminal (`CELLS`) it draws all of the graph itself, in cells: the drawing the look tests read.
 */
async function pane($: Engine, w: ReturnType<typeof world>, cols = COLS, rows = ROWS, surface: Surface = 'desktop') {
  await $.session.start({ cwd: PROJECT, surface, isInteractive: true })
  const ui = (await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: cols }, surface })) as unknown as Mounted
  await ui.resize({ columns: cols, rows, in: CANVAS })
  await w.clock.settle()
  return ui
}

/** The pane as an engine that draws in pixels has it, or undefined where the engine is older and refuses such a tree. */
async function finePane($: Engine, w: ReturnType<typeof world>, cols = COLS, rows = ROWS, surface: Surface = 'desktop'): Promise<Mounted | undefined> {
  try {
    return await pane($, w, cols, rows, surface)
  } catch (e) {
    expect(String(e)).toMatch(/Box prop "mono" is not allowed|must be an integer/)
    console.log('(this engine is before 2.1.331 and refuses a tree in pixels: the look is not checked here)')
    return undefined
  }
}

type El = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
const kidsOf = (e: El): unknown[] => (Array.isArray(e.children) ? e.children : Array.isArray(e.props?.children) ? (e.props!.children as unknown[]) : e.props?.children !== undefined ? [e.props.children] : [])
const walkAll = (n: unknown, f: (e: El) => void) => {
  if (n === null || typeof n !== 'object') return
  f(n as El)
  for (const k of kidsOf(n as El)) walkAll(k, f)
}

/** The canvas as cells: what each shows and its Text props (the innermost Text's, where a row is one Text of parts). */
async function picture(ui: Mounted, cols = COLS, rows = ROWS) {
  const cells = new Map<string, { ch: string; props: Record<string, unknown> }>()
  const walk = (n: unknown) => {
    if (n === null || typeof n !== 'object') return
    const e = n as El
    if (e.type === 'Box' && e.props?.position === 'absolute' && typeof e.props.top === 'number' && typeof e.props.left === 'number') {
      const t = kidsOf(e).find(k => (k as El)?.type === 'Text') as El | undefined
      if (t) {
        let x = Math.round(e.props.left as number)
        const y = Math.floor(e.props.top as number)
        const put = (k: unknown, props: Record<string, unknown>) => {
          if (typeof k === 'string') for (const c of k) cells.set(`${x++},${y}`, { ch: c, props })
          else if ((k as El)?.type === 'Text') for (const kk of kidsOf(k as El)) put(kk, { ...props, ...((k as El).props ?? {}) })
        }
        for (const k of kidsOf(t)) put(k, t.props ?? {})
        return
      }
    }
    for (const k of kidsOf(e)) walk(k)
  }
  walk(await ui.drawn({ in: CANVAS }))
  const at = (x: number, y: number) => cells.get(`${x},${y}`)
  const line = (y: number) => Array.from({ length: cols }, (_, x) => at(x, y)?.ch ?? ' ').join('')
  /** The cell of the planet over a name: the name's middle, two rows up. */
  const planet = (name: string): [number, number] => {
    for (let y = 0; y < rows; y++) {
      const i = line(y).indexOf(name)
      if (i >= 0) return [Math.floor(i + name.length / 2 - 0.5), y - 2]
    }
    throw new Error(`no ${name} drawn`)
  }
  return { at, line, planet, ch: (x: number, y: number) => at(x, y)?.ch ?? ' ', status: () => line(rows - 1).slice(0, cols - 7).trim() }
}

type Shape = { left: number; top: number; width: number; height: number; cx: number; cy: number; fill?: string; stroke?: string; blur?: number; round: boolean }
/** Every absolute Box with no text in it: planets, rings, halos, glows and line runs, in cells. */
async function shapes(ui: Mounted): Promise<Shape[]> {
  const out: Shape[] = []
  walkAll(await ui.drawn({ in: CANVAS }), e => {
    const p = e.props ?? {}
    if (e.type !== 'Box' || p.position !== 'absolute' || kidsOf(e).length > 0) return
    if (typeof p.left !== 'number' || typeof p.top !== 'number' || typeof p.width !== 'number' || typeof p.height !== 'number') return
    const [left, top, width, height] = [p.left, p.top, p.width, p.height] as number[]
    out.push({ left: left!, top: top!, width: width!, height: height!, cx: left! + width! / 2, cy: top! + height! / 2, fill: p.backgroundColor as string | undefined, stroke: p.borderColor as string | undefined, blur: p.blur as number | undefined, round: p.borderStyle === 'round' })
  })
  return out
}
/** The planet drawn in whole cells for a node at (x, y): its box over three cells and two rows. */
const cellPlanet = (all: Shape[], x: number, y: number) => all.find(s => s.round && s.left === x - 1 && s.top === y && s.width === 3 && s.height === 2)

/** Every piece of text drawn: strings, labels, values, placeholders and options, in the pane and its canvas. */
async function allText(ui: Mounted): Promise<string> {
  const out: string[] = []
  const walk = (n: unknown) => {
    if (typeof n === 'string') return void out.push(n)
    if (n === null || typeof n !== 'object') return
    const e = n as El
    for (const k of ['label', 'value', 'placeholder', 'title']) if (typeof e.props?.[k] === 'string') out.push(e.props[k] as string)
    if (Array.isArray(e.props?.options)) for (const o of e.props.options as { label?: string }[]) out.push(String(o.label ?? ''))
    for (const k of kidsOf(e)) walk(k)
  }
  walk(await ui.drawn())
  walk(await ui.drawn({ in: CANVAS }))
  return out.join('\n')
}

const click = async (ui: Mounted, x: number, y: number) => {
  await ui.pointer({ type: 'down', x, y, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'up', x, y, button: 'left', in: CANVAS })
}
/** A click at a point in cells with its fractions, as the desktop app reports one. */
const clickAt = async (ui: Mounted, fx: number, fy: number) => {
  const at = { x: Math.floor(fx), y: Math.floor(fy), fine: { x: fx, y: fy }, button: 'left' as const, in: CANVAS }
  await ui.pointer({ type: 'down', ...at })
  await ui.pointer({ type: 'up', ...at })
}
const drag = async (ui: Mounted, from: [number, number], ...to: [number, number][]) => {
  await ui.pointer({ type: 'down', x: from[0], y: from[1], button: 'left', in: CANVAS })
  for (const [x, y] of to) await ui.pointer({ type: 'move', x, y, button: 'left', in: CANVAS })
  const [x, y] = to[to.length - 1] ?? from
  await ui.pointer({ type: 'up', x, y, button: 'left', in: CANVAS })
}
const edgesOf = (g: Graph) => g.edges.map(e => `${e.from}>${e.to}`).sort()
const agentsOf = (g: Graph) => g.nodes.filter(n => n.kind !== 'hub')
const named = async (ui: Mounted) => (await ui.find({ type: 'Input', key: 'name' }))?.props.value
/** The details of what is picked, asked for as the original asks: the i key (a right-click or a press held still does too). */
const askDetails = async (ui: Mounted, w: ReturnType<typeof world>) => {
  await ui.key({ key: 'i', in: CANVAS })
  await w.clock.settle()
}
/** Words the panel never draws: Esc (no key of it does anything), the old chips, and another vendor's models. */
const isBanned = (t: string) => /\bEsc\b/.test(t) || /\bchips?\b|oracle-lite|gemini|\bgpt/i.test(t)

// ---------------------------------------------------------------- the stories

test('1. empty start: with no team to seat, the sun and the hint, and nothing names oracle-lite, Gemini or GPT', async ($, on) => {
  const w = world(on, bare())
  const ui = await pane($, w)
  expect(await ui.find({ type: 'Text', text: 'Double-click to add an agent', in: CANVAS })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Claude Code', in: CANVAS })).toBeDefined()
  // No buttons for an empty graph: the overlay's + is how an agent is asked for.
  expect((await picture(ui)).ch(COLS - 6, ROWS - 1)).toBe('◌')
  const text = await allText(ui)
  expect(/oracle-lite|gemini|gpt/i.test(text)).toBe(false)
  expect(/\$\d|tok\b/.test(text)).toBe(false)
  // Drawing reads only: nothing is saved until the graph changes.
  expect(w.files.has(`${GRAPHS}/test.json`)).toBe(false)
  await ui.unmount()
})

test('2. a double-click adds agent-1 where it was; naming it planner on opus and saving writes planner.md', async ($, on) => {
  const w = world(on, bare())
  const ui = await pane($, w)
  // The sun alone, over the hint: where it is on screen says where the view is.
  const [sx, sy] = (await picture(ui)).planet('Claude Code')
  await click(ui, 10, 5)
  await click(ui, 10, 5)
  const hub = w.saved().nodes.find(n => n.kind === 'hub')!
  const [ox, oy] = [hub.x - sx, hub.y - sy]
  const [n] = agentsOf(w.saved())
  expect(n).toMatchObject({ agent: 'agent-1', kind: 'draft' })
  expect([n!.x - ox, n!.y - oy]).toEqual([10, 5])
  const pic = await picture(ui)
  expect(pic.line(7).slice(7, 14)).toBe('agent-1')

  expect(((await ui.find({ type: 'Select', key: 'model' }))?.props.options as { value: string }[]).map(o => o.value)).toEqual([...MODELS])
  expect([...MODELS]).toEqual(['opus', 'sonnet', 'haiku', 'fable', 'inherit'])
  await ui.input({ key: 'name', text: 'planner' })
  await ui.select({ key: 'model', value: 'opus' })
  await ui.input({ key: 'description', text: 'Plans the work.' })
  await ui.input({ key: 'prompt', text: 'Break the task into steps.' })
  await ui.press({ key: 'save' })
  await w.clock.settle()
  const file = w.files.get(`${CONFIG}/agents/planner.md`) ?? ''
  expect(file).toMatch(/^---\nname: planner\ndescription: "Plans the work."\nmodel: opus\n---\n\nBreak the task into steps.\n$/)
  expect(agentsOf(w.saved())).toMatchObject([{ agent: 'planner', model: 'opus', kind: 'mine', x: n!.x, y: n!.y }])
  const after = await picture(ui)
  expect(after.line(7).slice(7, 14)).toBe('planner')
  expect(after.line(8).slice(9, 13)).toBe('opus')
  await ui.unmount()
})

test('3. drag from a port: the line follows, the target lights up, and release connects', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  let pic = await picture(ui)
  expect(pic.line(5).slice(3, 10)).toBe('planner')
  expect(pic.line(5).slice(28, 33)).toBe('coder')
  expect(pic.line(6).slice(4, 10)).toBe('sonnet')

  await ui.pointer({ type: 'down', x: 8, y: 3, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 4, button: 'left', in: CANVAS })
  pic = await picture(ui)
  expect(pic.line(4).slice(8, 20)).toMatch(/^┄+$/)
  expect(pic.status()).toBe('connect planner → ?')

  await ui.pointer({ type: 'move', x: 30, y: 4, button: 'left', in: CANVAS })
  pic = await picture(ui)
  const all = await shapes(ui)
  expect(cellPlanet(all, 30, 3)?.stroke).toBe(PICK)
  expect(cellPlanet(all, 6, 3)?.stroke).toBe(RIM)
  expect(pic.ch(28, 4)).toBe('→')
  expect(pic.status()).toBe('connect planner → coder')

  await ui.pointer({ type: 'up', x: 30, y: 4, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2'])
  pic = await picture(ui)
  expect(pic.ch(28, 4)).toBe('→')
  expect(pic.line(4).slice(8, 28)).toBe('─'.repeat(20))
  expect(pic.status()).toBe('connected planner → coder')
  await ui.unmount()
})

test('4. a planet dropped on another connects them, and does not move', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.pointer({ type: 'down', x: 6, y: 3, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 5, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('move planner')
  await ui.pointer({ type: 'move', x: 30, y: 4, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('connect planner → coder')
  await ui.pointer({ type: 'up', x: 30, y: 4, button: 'left', in: CANVAS })
  await w.clock.settle()
  const g = w.saved()
  expect(edgesOf(g)).toEqual(['n1>n2'])
  expect(g.nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 3 })
  expect((await picture(ui)).line(5).slice(3, 10)).toBe('planner')
  await ui.unmount()
})

test('5. dragging back from B onto A closes a loop: a line each way, a badge between, and its settings', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }]))
  const ui = await pane($, w)
  await drag(ui, [32, 3], [20, 8], [6, 3])
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2', 'n2>n1'])
  const pic = await picture(ui)
  // planner → coder 3 px below the middle, coder → planner 3 px above it: rows 4 and 3.
  expect(pic.line(4).slice(8, 29)).toMatch(/^─+↻ 1─+→$/)
  expect(pic.ch(8, 3)).toBe('←')
  expect(pic.line(3).slice(9, 29)).toBe('─'.repeat(20))
  const badge = pic.line(4).indexOf('↻ 1')

  await click(ui, badge + 1, 4)
  await w.clock.settle()
  await askDetails(ui, w)
  expect(await ui.find({ type: 'Text', text: /^↻ loop 1 · review loop/ })).toBeDefined()
  expect(await ui.find({ type: 'Input', key: 'check' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'run' })).toBeDefined()
  // The settings are one line until opened.
  expect(await ui.find({ type: 'Input', key: 'attempts' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'loop-more' }))?.props.label).toBe('▸ Settings · 3 attempts · one session')
  await ui.press({ key: 'loop-more' })
  expect(await ui.find({ type: 'Input', key: 'attempts' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'loop-more' }))?.props.label).toMatch(/^▾ Settings/)
  expect((await picture(ui)).at(badge, 4)?.props.backgroundColor).toBe(PICK)
  await ui.unmount()
})

test('6. a port released on its own planet makes a loop on that agent, its badge by it', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.pointer({ type: 'down', x: 8, y: 3, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 6, y: 4, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('release for a loop on planner')
  await ui.pointer({ type: 'up', x: 6, y: 4, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n1'])
  const pic = await picture(ui)
  expect(pic.line(2).slice(8, 11)).toBe('↻ 1')
  expect(pic.status()).toBe('loop on planner: i sets its check')
  await askDetails(ui, w)
  expect(await ui.find({ type: 'Text', text: /^planner ↻ · loop 1$/ })).toBeDefined()
  // The l key makes one too, on the one agent picked.
  await click(ui, 30, 3)
  await ui.key({ key: 'l', in: CANVAS })
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n1', 'n2>n2'])
  await ui.unmount()
})

test('7. a planet dragged over empty space moves by the drag, and its lines stay', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }]))
  const ui = await pane($, w)
  await drag(ui, [6, 3], [9, 3], [12, 3])
  await w.clock.settle()
  const g = w.saved()
  expect(g.nodes.find(n => n.id === 'n1')).toMatchObject({ x: 12, y: 3 })
  expect(g.edges).toEqual([{ id: 'e1', from: 'n1', to: 'n2', text: '' }])
  const pic = await picture(ui)
  expect(pic.line(5).slice(9, 16)).toBe('planner')
  expect(pic.ch(28, 4)).toBe('→')
  expect(pic.status()).toBe('moved planner')
  await ui.unmount()
})

test('8. a click that jitters by under a cell selects and does not move', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.pointer({ type: 'down', x: 6, y: 3, fine: { x: 6.5, y: 3.5 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 6, y: 3, fine: { x: 6.8, y: 3.7 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'up', x: 6, y: 3, fine: { x: 6.8, y: 3.7 }, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 3 })
  await askDetails(ui, w)
  expect(await ui.find({ type: 'Text', text: /^planner$/ })).toBeDefined()
  expect(await named(ui)).toBe('planner')
  expect((await picture(ui)).at(6, 5)?.props.bold).toBe(true)
  expect(cellPlanet(await shapes(ui), 6, 3)?.stroke).toBe(PICK)
  await ui.unmount()
})

test('9. a line clicked is selected; Delete removes it and u brings it back', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }]))
  const ui = await pane($, w)
  await click(ui, 18, 4)
  await w.clock.settle()
  expect((await picture(ui)).at(18, 4)?.props.color).toBe(PICK)
  await askDetails(ui, w)
  expect(await ui.find({ type: 'Text', text: /^planner → coder$/ })).toBeDefined()

  await ui.key({ key: 'delete', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  expect((await picture(ui)).ch(28, 4)).toBe(' ')
  expect((await picture(ui)).status()).toBe('deleted · u brings it back')

  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([{ id: 'e1', from: 'n1', to: 'n2', text: '' }])
  expect((await picture(ui)).ch(28, 4)).toBe('→')
  await ui.unmount()
})

test('10. a port drag released on empty canvas makes no line and says so; a key cancels a drag', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await drag(ui, [8, 3], [18, 8], [20, 9])
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  expect((await picture(ui)).status()).toBe('not connected: release on an agent')

  await ui.pointer({ type: 'down', x: 8, y: 3, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 30, y: 4, button: 'left', in: CANVAS })
  await ui.key({ key: 'x', in: CANVAS })
  expect((await picture(ui)).status()).toBe('cancelled')
  await ui.pointer({ type: 'up', x: 30, y: 4, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  await ui.unmount()
})

test('11. Run: the goal is written, ccbuild is asked to start the loop flow, and the runs sheet opens on it and follows it', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }, { id: 'e2', from: 'n2', to: 'n1' }]))
  const ui = await pane($, w)
  const badge = (await picture(ui)).line(4).indexOf('↻ 1')
  expect(badge).toBeGreaterThan(0)
  await click(ui, badge + 1, 4)
  await w.clock.settle()
  await askDetails(ui, w)
  expect((await ui.find({ type: 'Text', text: /^with Claude Code/ }))?.text).toBe('with Claude Code · at most $2.00')
  await ui.input({ key: 'goal', text: 'Ship the login page.' })
  await ui.press({ key: 'run' })
  await w.clock.settle()
  const start = w.asked.find(r => r.op === 'loop-start')
  expect(start).toMatchObject({ op: 'loop-start', flow: 'flow-1', goal: 'Ship the login page.', structure: `${GRAPHS}/test/structure`, cwd: PROJECT })
  expect(w.asked.findIndex(r => r.op === 'sync')).toBeLessThan(w.asked.indexOf(start!))
  // The runs sheet opens on the run: its state, the loop it is, and a Stop.
  expect(await ui.find({ type: 'Text', text: 'Queued' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '↻ loop 1' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'stop-r1' })).toBeDefined()

  await w.clock.advance(3000)
  expect(w.asked.some(r => r.op === 'loop-status' && r.run === 'r1')).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'Working' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^1 of \d+ attempts · .*\$0\.12$/ })).toBeDefined()
  // The loop's agents are busy: their planets turn the sun's colour.
  const all = await shapes(ui)
  expect(cellPlanet(all, 6, 3)).toMatchObject({ fill: BUSY, stroke: BUSY_RIM })
  expect(cellPlanet(all, 30, 3)?.fill).toBe(BUSY)
  await ui.unmount()
})

test('17. blocks: a loop body built from the palette, its fields edited, saved to its flow, started from the drawing, and run', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }, { id: 'e2', from: 'n2', to: 'n1' }]))
  const ui = await pane($, w)
  const badge = (await picture(ui)).line(4).indexOf('↻ 1')
  await click(ui, badge + 1, 4)
  await w.clock.settle()
  await askDetails(ui, w)
  // Shut, the blocks are one line saying what there is.
  expect(await ui.find({ type: 'Button', key: 'bk-init' })).toBeUndefined()
  await ui.press({ key: 'bk-show' })
  await w.clock.settle()
  if (await ui.find({ type: 'Button', key: 'bk-sync' })) {
    await ui.press({ key: 'bk-sync' })
    await w.clock.settle()
  }
  expect(w.asked.some(r => r.op === 'blocks-read' && r.flow === 'flow-1')).toBe(true)
  expect((await ui.find({ type: 'Button', key: 'bk-init' }))?.props.label).toBe('Start from the drawing')
  // One menu adds a step, each kind with what it does; there is no JSON field until asked for.
  const menu = await ui.find({ type: 'Select', key: 'bk-add' })
  expect((menu?.props.options as { value: string }[]).map(o => o.value)).toEqual(['', 'agent', 'judge', 'check', 'branch', 'parallel', 'for_each', 'escalate', 'call'])
  expect((menu?.props.options as { label: string }[])[3]!.label).toBe('✓ Check · a command that must pass')
  expect(await ui.find({ type: 'Input', key: 'bk-json-flow-1' })).toBeUndefined()

  // The menu adds a check to the body; its row opens with its command field.
  await ui.select({ key: 'bk-add', value: 'check' })
  await w.clock.settle()
  expect((await ui.find({ type: 'Button', key: 'bk-open-body.0' }))?.props.label).toBe('▾ ✓ Check')
  // Saving it with no command is refused with agentgraph's reason, and nothing is saved.
  await ui.press({ key: 'bk-save' })
  await w.clock.settle()
  expect(w.blocks.has('flow-1')).toBe(false)
  expect(await ui.find({ type: 'Text', text: /command must be a command/ })).toBeDefined()
  await ui.input({ key: 'bk-command-body.0', text: 'npm test' })
  // An If / else after it, and an agent into its then: the palette's target is that sequence.
  await ui.select({ key: 'bk-add', value: 'branch' })
  await w.clock.settle()
  await ui.select({ key: 'bk-target', value: '["body",1,"then"]' })
  await ui.select({ key: 'bk-add', value: 'agent' })
  await w.clock.settle()
  await ui.select({ key: 'bk-agent-body.1.then.0', value: 'coder' })
  // Its moves show while a step is open: the first has no Up.
  await ui.press({ key: 'bk-open-body.1' })
  expect(await ui.find({ type: 'Button', key: 'bk-down-body.1' })).toBeUndefined()
  await ui.press({ key: 'bk-up-body.1' })
  await w.clock.settle()
  await ui.press({ key: 'bk-save' })
  await w.clock.settle()
  const saved = w.blocks.get('flow-1')!
  expect(saved.repeat).toEqual({ attempts: 5, until: 'body' })
  expect(saved.body).toEqual([
    { kind: 'branch', if: { last: 'fail' }, then: [{ kind: 'agent', agent: 'coder', task: 'Work toward the goal: {goal}' }], else: [] },
    { kind: 'check', command: 'npm test' },
  ])
  expect(w.asked.find(r => r.op === 'blocks-save')).toMatchObject({ flow: 'flow-1', structure: `${GRAPHS}/test/structure` })

  // Replace with the drawing: the worker, then a judge.
  await ui.press({ key: 'bk-init' })
  await w.clock.settle()
  expect((w.blocks.get('flow-1')!.body as Req[]).map(b => b.agent)).toEqual(['planner', 'coder'])
  expect((await ui.find({ type: 'Button', key: 'bk-open-body.1' }))?.props.label).toBe('▸ ⚖ Judge')
  expect((await ui.find({ type: 'Button', key: 'bk-show' }))?.props.label).toBe('▾ Blocks · 2 steps saved')
  // Edit as JSON shows the whole draft.
  await ui.press({ key: 'bk-raw' })
  expect(String((await ui.find({ type: 'Input', key: 'bk-json-flow-1' }))?.props.value)).toContain('"agent": "coder"')

  // Run blocks with a goal: started on its flow, and its run listed, opened step by step.
  expect(w.asked.some(r => r.op === 'blocks-start')).toBe(false)
  await ui.input({ key: 'bk-goal', text: 'Ship it.', kind: 'change' })
  await ui.press({ key: 'bk-start' })
  await w.clock.settle()
  expect(w.asked.find(r => r.op === 'blocks-start')).toMatchObject({ flow: 'flow-1', goal: 'Ship it.', cwd: PROJECT })
  expect(await ui.find({ type: 'Button', key: 'bk-open-run-b1' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'bk-cancel-b1' })).toBeDefined()
  await ui.press({ key: 'bk-remove' })
  await w.clock.settle()
  expect(w.blocks.has('flow-1')).toBe(false)
  await ui.unmount()
})

test('18. an agent sheet builds loops: a work loop on itself, a review loop with another, a hand-off', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await click(ui, 6, 3)
  await w.clock.settle()
  await askDetails(ui, w)
  await ui.press({ key: 'loop-self' })
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n1'])
  expect(await ui.find({ type: 'Text', text: '↻ loop 1 · work loop on planner' })).toBeDefined()
  // A click on empty canvas lets go of the loop; a click on an agent then opens its sheet.
  await click(ui, 20, 12)
  await click(ui, 6, 3)
  await w.clock.settle()
  await ui.select({ key: 'loop-with', value: 'n2' })
  await w.clock.settle()
  expect(edgesOf(w.saved()).sort()).toEqual(['n1>n1', 'n1>n2', 'n2>n1'])
  expect(await ui.find({ type: 'Text', text: /^↻ loop 2 · review loop/ })).toBeDefined()
  await click(ui, 20, 12)
  await click(ui, 30, 3)
  await w.clock.settle()
  await ui.select({ key: 'hand-to', value: 'hub' })
  await w.clock.settle()
  expect(edgesOf(w.saved()).sort()).toEqual(['n1>n1', 'n1>n2', 'n2>hub', 'n2>n1'])
  await ui.unmount()
})

test('19. Claude builds the graph from the chat: the graph tool adds agents, lines, a loop and a path, and the pane shows them', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  expect(w.tools.map(t => [t.name, t.isDeferred])).toEqual([['graph', false]])
  const graph = async (args: Record<string, unknown>) => {
    const got = await $.tool.call({ tool: 'mcp__agentgraph-panel__graph', ...args } as never)
    await w.clock.settle()
    return got as { result?: unknown; text?: string; isError?: boolean }
  }
  const shown = await graph({ action: 'show' })
  expect(String(shown.result)).toContain('- planner · sonnet · saved in ~/.claude/agents')
  expect(String(shown.result)).toContain('Lines: none.')

  // A new agent, saved: its file is written and it is on the canvas.
  const added = await graph({ action: 'add_agent', name: 'reviewer', model: 'haiku', description: 'Reviews the code.', prompt: 'You review code.', save: true })
  expect(added.isError).toBeUndefined()
  expect(w.files.get(`${CONFIG}/agents/reviewer.md`)).toContain('model: haiku')
  expect(w.saved().nodes.find(n => n.agent === 'reviewer')).toMatchObject({ kind: 'mine', model: 'haiku' })
  expect(await graph({ action: 'add_agent', name: 'Bad Name' })).toMatchObject({ isError: true, text: expect.stringContaining('lowercase') })

  // A hand-off with its text, and the sun may only receive.
  await graph({ action: 'connect', from: 'planner', to: 'coder', text: 'the plan' })
  expect(w.saved().edges.map(e => [e.from, e.to, e.text])).toEqual([['n1', 'n2', 'the plan']])
  expect(await graph({ action: 'connect', from: 'claude-code', to: 'coder' })).toMatchObject({ isError: true, text: expect.stringContaining('never send') })

  // A review loop with its goal and check: the line back is drawn and the loop is set.
  const loop = await graph({ action: 'loop', agent: 'coder', with: 'reviewer', goal: 'Ship the parser.', check: 'npm test', attempts: 4 })
  expect(String(loop.result)).toContain('coder works, reviewer judges')
  const g = w.saved()
  const rid = g.nodes.find(n => n.agent === 'reviewer')!.id
  const key = cycles(g).find(c => c.nodes.includes(rid))!.key
  expect(g.loops[key]).toMatchObject({ goal: 'Ship the parser.', check: 'npm test', attempts: 4, worker: 'n2' })

  // A path that ends at the sun, its missing line drawn, with a /command.
  const path = await graph({ action: 'path', agents: ['planner', 'coder', 'claude-code'], name: 'build', text: 'Plan, then code, then report.', command: 'build-it' })
  expect(path.isError).toBeUndefined()
  const after = w.saved()
  expect(after.paths.map(p => [p.name, p.nodes, p.command])).toEqual([['build', ['n1', 'n2', 'hub'], 'build-it']])
  expect(after.edges.some(e => e.from === 'n2' && e.to === 'hub')).toBe(true)
  expect(String(path.result)).toContain('Paths (1):')
  expect(String(path.result)).toContain('/build-it')

  // Off the canvas: the agent and its lines go, its file stays; the sun stays.
  await graph({ action: 'remove', agent: 'reviewer' })
  expect(w.saved().nodes.some(n => n.agent === 'reviewer')).toBe(false)
  expect(w.files.has(`${CONFIG}/agents/reviewer.md`)).toBe(true)
  expect(await graph({ action: 'remove', agent: 'claude-code' })).toMatchObject({ isError: true, text: expect.stringContaining('stays') })
  await ui.unmount()
})

test('20. one press maps the whole setup: every agent file in rings around the sun, each with a line to it, as one undo step', async ($, on) => {
  const files = twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }])
  files.set(`${CONFIG}/agents/writer.md`, agentFile('writer', 'Writes.', 'haiku'))
  files.set(`${PROJECT}/.claude/agents/tester.md`, agentFile('tester', 'Tests.', 'sonnet'))
  const w = world(on, files)
  const ui = await pane($, w)
  await ui.post({ nonce: 't1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  expect((await ui.find({ type: 'Button', key: 'add-all' }))?.props.label).toBe('◎ Your whole setup')
  await ui.press({ key: 'add-all' })
  await w.clock.settle()
  const g = w.saved()
  const names = g.nodes.filter(n => n.id !== 'hub').map(n => n.agent).sort()
  expect(names).toEqual(['coder', 'oracle-lite', 'planner', 'tester', 'verifier', 'writer'])
  expect(g.nodes.find(n => n.agent === 'tester')).toMatchObject({ kind: 'project' })
  expect(g.nodes.find(n => n.agent === 'oracle-lite')).toMatchObject({ kind: 'preset', warn: true })
  // planner and coder have their line already; each of the others reports back to the sun.
  const toSun = g.edges.filter(e => e.to === 'hub').map(e => g.nodes.find(n => n.id === e.from)!.agent).sort()
  expect(toSun).toEqual(['oracle-lite', 'tester', 'verifier', 'writer'])
  expect(g.edges.filter(e => e.to === 'hub').every(e => e.text === 'reports back')).toBe(true)
  // No two planets on the same place.
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  // The chat tool says the same, and one undo takes the map back.
  const again = (await $.tool.call({ tool: 'mcp__agentgraph-panel__graph', action: 'map' } as never)) as { result?: unknown }
  expect(String(again.result)).toContain('already')
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.map(n => n.agent).sort()).toEqual(['claude-code', 'coder', 'planner'])
  expect(w.saved().edges.map(e => e.id)).toEqual(['e1'])
  await ui.unmount()
})

test('21. chats started from this one, and the chats they start, are planets linked to the sun; they show what they do and cannot be edited', async ($, on) => {
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  on('session.end', () => ({ sessionId: 'parent-1' }) as never)
  on('tool.call', { tool: /^mcp__ccd_session__start_session$/ }, () => ({ result: 'Started session "Fix the login" (session_id: local_abc12345-0000, name: fix-login). It runs on its own.' }) as never)
  on('prompt.submit', (_$, e) => ({ text: String((e as { text?: unknown }).text ?? '') }) as never)
  const ui = await pane($, w)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  // This chat writes its own file when it starts.
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!)).toMatchObject({ v: 1, id: 'parent-1', status: 'idle', spawned: [] })
  // It starts another chat from the chat.
  const started = (await $.tool.call({ tool: 'mcp__ccd_session__start_session', initiation: 'user_asked', title: 'Fix the login', prompt: 'Fix the login page so the form submits again.', context: 'fresh' } as never)) as { isError?: boolean }
  expect(started.isError).toBeUndefined()
  await w.clock.settle()
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!).spawned).toMatchObject([{ title: 'Fix the login', isProposed: false, ref: 'local_abc12345-0000' }])
  // The app hands a chat its first prompt inside its own notes; the file keeps only what was asked.
  const wrapped = (task: string) => `<system-reminder>\nThe user started this session without choosing a project folder.${' More notes.'.repeat(80)}\n</system-reminder>\n\nBackground (from the session that started this one):\nA test.\n\nTask:\n${task}\n\nShared notes folder for this group of sessions (outside the repo): /tmp/notes/local_1`
  await $.prompt.submit({ text: wrapped('Plan the login work.\nThen check it.'), asUser: true } as never)
  await w.clock.settle()
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!)).toMatchObject({ status: 'running', title: 'Plan the login work.', first: 'Plan the login work.\nThen check it.' })
  // The sun is lit for the whole turn, not only while a tool runs.
  const lit = async () => {
    const client = await ui.find({ type: 'Client', key: CANVAS })
    return (client!.props.props as { running: string[] }).running.includes('hub')
  }
  expect(await lit()).toBe(true)
  // The started chat's own panel wrote its file: it began with the brief, it is at work, and it proposed a chat of its own.
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now + 1000, at: now + 2000, status: 'idle', first: '', spawned: [], ...more })
  w.files.set(`${dir}/child-1.json`, rec('child-1', { first: wrapped('Fix the login page so the form submits again.\n\nDone is the test passing.'), title: '<system-reminder>', status: 'running', doing: { zone: 'files', verb: 'editing', target: 'login.tsx' }, spawned: [{ title: 'Write login tests', brief: 'Write tests for the login form.', at: now + 3000, ref: 'task_1', isProposed: true }] }))
  // A chat that nothing here started stays off the canvas.
  w.files.set(`${dir}/other-1.json`, rec('other-1', { first: 'Plan the holiday.', title: 'Plan the holiday' }))
  // A chat whose panel lost its first prompt is still linked: it began seconds after this chat started it, in the same folder.
  await $.tool.call({ tool: 'mcp__ccd_session__start_session', initiation: 'user_asked', title: 'Tidy the styles', prompt: 'Tidy the login styles.', context: 'fresh' } as never)
  await w.clock.settle()
  const tidyAt = (JSON.parse(w.files.get(`${dir}/parent-1.json`)!).spawned as { at: number }[])[1]!.at
  w.files.set(`${dir}/child-2.json`, JSON.stringify({ ...JSON.parse(rec('child-2', { first: '<system-reminder>\nNotes the app adds, cut off', title: '<system-reminder>' })), startedAt: tidyAt + 1200, at: tidyAt + 5000 }))
  await w.clock.advance(6000)
  await w.clock.settle()
  const shown = String(((await $.tool.call({ tool: 'mcp__agentgraph-panel__graph', action: 'show' } as never)) as { result?: unknown }).result)
  expect(shown).toContain('Chats linked to this one (3)')
  expect(shown).toContain('- Tidy the styles · idle · started from this chat')
  expect(shown).not.toContain('system-reminder')
  expect(shown).toContain('- Fix the login · working · started from this chat')
  expect(shown).toContain('- Write login tests · proposed · started from Fix the login')
  expect(shown).not.toContain('holiday')
  // A click on the started chat's planet shows what it is doing.
  const id = 'chat-child1'
  await ui.post({ nonce: 't1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: [id] } }, { in: CANVAS })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'CHAT · FIX THE LOGIN' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working now.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'editing login.tsx' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Started from this chat.' })).toBeDefined()
  // The chats are never saved in the graph, and an op on one from an older canvas changes nothing.
  await ui.post({ nonce: 't1', ops: [{ seq: 2, op: { t: 'del', nodes: [id], edges: [] } }, { seq: 3, op: { t: 'move', to: [{ id, x: 9, y: 9 }] } }] }, { in: CANVAS })
  await w.clock.settle()
  expect(w.saved('parent-1').nodes.some(n => n.id.startsWith('chat-'))).toBe(false)
  expect(w.saved('parent-1').edges.some(e => e.id.startsWith('ce-'))).toBe(false)
  // When this chat ends its file says so.
  await $.session.end({ reason: 'other' } as never)
  await w.clock.settle()
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!)).toMatchObject({ status: 'ended' })
  // And the sun is dark again when it is drawn next.
  await w.clock.advance(4000)
  await w.clock.settle()
  expect(await lit()).toBe(false)
})

test('12. a change is drawn on the next frame, without waiting on ccbuild; five moves make one sync, 1.5 s after the last', async ($, on) => {
  const w = world(on, twoAgents(), true)
  const ui = await pane($, w)
  await drag(ui, [8, 3], [30, 4])
  expect((await picture(ui)).ch(28, 4)).toBe('→')
  for (let i = 0; i < 5; i++) {
    await drag(ui, [6 + i, 3], [7 + i, 3])
    await w.clock.advance(1000)
  }
  expect(w.syncs()).toBe(0)
  await w.clock.advance(499)
  expect(w.syncs()).toBe(0)
  await w.clock.advance(1)
  expect(w.syncs()).toBe(1)
  await w.clock.advance(5000)
  expect(w.syncs()).toBe(1)
  await ui.unmount()
})

test('13. a connect and a move in the same frame are both applied', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.pointer({ type: 'down', x: 6, y: 3, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 6, y: 9, button: 'left', in: CANVAS })
  await Promise.all([
    ui.pointer({ type: 'up', x: 6, y: 9, button: 'left', in: CANVAS }),
    ui.pointer({ type: 'down', x: 32, y: 3, button: 'left', in: CANVAS }),
    ui.pointer({ type: 'move', x: 6, y: 9, button: 'left', in: CANVAS }),
    ui.pointer({ type: 'up', x: 6, y: 9, button: 'left', in: CANVAS }),
  ])
  await w.clock.settle()
  const g = w.saved()
  expect(g.nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 9 })
  expect(edgesOf(g)).toEqual(['n2>n1'])
  await ui.unmount()
})

test('14. the graph stays: after unmount and remount, and after the session starts again', async ($, on) => {
  const w = world(on, twoAgents())
  let ui = await pane($, w)
  await drag(ui, [8, 3], [30, 4])
  await drag(ui, [30, 3], [26, 8])
  await w.clock.settle()
  const before = w.saved()
  expect(before.nodes.find(n => n.id === 'n2')).toMatchObject({ x: 26, y: 8 })
  const line10 = (await picture(ui)).line(10)
  expect(line10).toContain('coder')
  await ui.unmount()

  ui = await pane($, w)
  expect((await picture(ui)).line(10)).toBe(line10)
  await ui.unmount()

  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.resize({ columns: COLS, rows: ROWS, in: CANVAS })
  await w.clock.settle()
  expect((await picture(ui)).line(10)).toBe(line10)
  expect(w.saved()).toEqual(before)
  // One graph for the session: its name heads the pane, and there is no list to pick another from.
  expect(await ui.find({ type: 'Select', key: 'graph' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'graph' }))?.props.label).toBe('Test')
  await ui.unmount()
})

test('15. no drawn text mentions Esc, a chip, oracle-lite, Gemini or GPT, in any state', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }, { id: 'e2', from: 'n2', to: 'n1' }]))
  const ui = await pane($, w)
  const seen: string[] = [await allText(ui)]
  await ui.pointer({ type: 'down', x: 8, y: 3, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 10, button: 'left', in: CANVAS })
  seen.push(await allText(ui))
  await ui.pointer({ type: 'up', x: 20, y: 10, button: 'left', in: CANVAS })
  seen.push(await allText(ui))
  for (const [x, y] of [[6, 3], [14, 3], [18, 4], [38, 10], [20, 13]] as const) {
    await click(ui, x, y)
    await w.clock.settle()
    seen.push(await allText(ui))
  }
  await ui.key({ key: 'delete', in: CANVAS })
  seen.push(await allText(ui))
  expect(seen.filter(isBanned)).toEqual([])
  await ui.unmount()
})

test('16. the "◉ Agent graph" button above the prompt opens the pane with focus; so does /agentgraph', async ($, on) => {
  const w = world(on, machine())
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  expect(w.opened).toEqual([{ id: 'agentgraph', title: 'Agent graph', columns: 120 }])
  const band = await $.ui.mount({
    plugin: 'agentgraph-panel',
    component: 'AbovePrompt',
    surface: 'desktop',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
  })
  expect((await band.find({ type: 'Button', key: 'open-graph' }))?.props.label).toBe('◉ Agent graph')
  await band.press({ key: 'open-graph' })
  expect(w.opened.at(-1)).toEqual({ id: 'agentgraph', title: 'Agent graph', columns: 120, focus: true })
  await band.unmount()
})

// ---------------------------------------------------------------- the sun

test('the sun: a path may end at it, none starts at it, and it stays when picked and deleted', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  // A drag from the sun onto an agent: no line, and the sun stays put.
  await ui.pointer({ type: 'down', x: 38, y: 10, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 6, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 6, y: 3, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('the hub can only end a path')
  await ui.pointer({ type: 'up', x: 6, y: 3, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  expect(w.saved().nodes.find(n => n.id === 'hub')).toMatchObject({ x: 38, y: 10 })
  expect((await picture(ui)).status()).toBe('the hub can only end a path')
  // Nor with Alt, which draws a line from anywhere on a planet.
  await ui.pointer({ type: 'down', x: 38, y: 10, alt: true, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 30, y: 4, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'up', x: 30, y: 4, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  // An agent reports back: a line from planner's port to the sun.
  await drag(ui, [8, 4], [20, 8], [38, 11])
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>hub'])
  expect((await picture(ui)).status()).toBe('connected planner → Claude Code')
  // Picked and deleted, it stays.
  await click(ui, 38, 10)
  await ui.key({ key: 'delete', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.id === 'hub')).toBe(true)
  expect((await picture(ui)).status()).toBe('Claude Code stays: it is this session')
  await ui.unmount()
})

test('hover lights a planet with no button down, and leaving the canvas puts it out', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.pointer({ type: 'move', x: 6, y: 3, in: CANVAS })
  expect(cellPlanet(await shapes(ui), 6, 3)?.stroke).toBe(HOVER)
  await ui.pointer({ type: 'leave', x: 6, y: 3, in: CANVAS })
  expect(cellPlanet(await shapes(ui), 6, 3)?.stroke).toBe(RIM)
  await ui.unmount()
})

// ---------------------------------------------------------------- the narrow pane

test('a planet past the edge of the view is never cut: a marker stands for it and a click on it pans', async ($, on) => {
  const files = twoAgents()
  const g = JSON.parse(files.get(`${GRAPHS}/test.json`)!) as Graph
  g.nodes.push({ id: 'n3', agent: 'general-purpose', x: 60, y: 3, model: 'inherit', kind: 'mine' })
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  const w = world(on, files)
  const ui = await pane($, w)
  let pic = await picture(ui)
  expect(pic.ch(COLS - 1, 3)).toBe('▸')
  expect([...Array(ROWS).keys()].some(y => /general-pur|eneral-purpose/.test(pic.line(y)))).toBe(false)
  await click(ui, COLS - 1, 3)
  pic = await picture(ui)
  const [x, y] = pic.planet('general-purpose')
  expect(pic.line(5)).toContain('general-purpose')
  expect(cellPlanet(await shapes(ui), x, y)).toBeDefined()
  expect(x + 2).toBeLessThanOrEqual(COLS)
  // The status line stays quiet: the marker said it all.
  expect(pic.status()).toBe('')
  expect([...Array(ROWS).keys()].some(r => pic.ch(0, r) === '◂')).toBe(true)
  // With nothing picked, the arrow keys pan back (with an agent picked they nudge it).
  await click(ui, 2, 13)
  for (let i = 0; i < 20; i++) await ui.key({ key: 'left', in: CANVAS })
  expect((await picture(ui)).line(5).slice(3, 10)).toBe('planner')
  await ui.unmount()
})

test('a double-click near the right edge puts the agent where it is seen whole', async ($, on) => {
  const w = world(on, bare())
  const ui = await pane($, w)
  const [sx, sy] = (await picture(ui)).planet('Claude Code')
  await click(ui, 41, 14)
  await click(ui, 41, 14)
  await w.clock.settle()
  const g = w.saved()
  const hub = g.nodes.find(n => n.kind === 'hub')!
  const [ox, oy] = [hub.x - sx, hub.y - sy]
  const n = agentsOf(g)[0]!
  const f = footprint(n)
  expect(f.x0 - ox).toBeGreaterThanOrEqual(0)
  expect(f.x1 - ox).toBeLessThanOrEqual(COLS)
  expect(f.y1 - oy).toBeLessThanOrEqual(ROWS - 1)
  const pic = await picture(ui)
  expect(pic.line(n.y - oy + 2)).toContain('agent-1')
  expect(pic.line(n.y - oy + 3)).toContain('sonnet')
  await ui.unmount()
})

// ---------------------------------------------------------------- what exact cells alone would miss

test('a click on a port without moving picks the agent and makes no loop; a jitter inside the cell is still a click', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await click(ui, 8, 3)
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  await askDetails(ui, w)
  expect(await named(ui)).toBe('planner')
  // The click starts a path from it, and the status line says how it goes on.
  expect((await picture(ui)).status()).toBe('planner → …  c cancels')
  await ui.pointer({ type: 'down', x: 8, y: 3, fine: { x: 8.2, y: 3.4 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 8, y: 3, fine: { x: 8.9, y: 3.8 }, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('connect planner → ?')
  await ui.pointer({ type: 'up', x: 8, y: 3, fine: { x: 8.9, y: 3.8 }, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  await ui.unmount()
})

test("a planet's parts: the cell right of it draws a line, the planet itself moves, the cell left of it is canvas", async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await drag(ui, [8, 4], [20, 4], [30, 4])
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2'])
  await drag(ui, [7, 4], [7, 6], [7, 9])
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 8 })
  expect(edgesOf(w.saved())).toEqual(['n1>n2'])
  await drag(ui, [3, 8], [6, 10], [16, 11])
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 8 })
  await ui.unmount()
})

test('ui-log.txt: downs and ups with cells, the fine position and what was hit, each op applied or refused, never a move, the last 80 lines', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.pointer({ type: 'down', x: 8, y: 3, fine: { x: 8.4, y: 3.6 }, button: 'left', in: CANVAS })
  for (const x of [12, 18, 24, 30]) await ui.pointer({ type: 'move', x, y: 4, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'up', x: 30, y: 4, button: 'left', in: CANVAS })
  await ui.key({ key: 'u', in: CANVAS })
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  const file = `${CONFIG}/agentgraph-panel/ui-log.txt`
  const text = w.files.get(file) ?? ''
  expect(text).toMatch(/canvas \w+ down left cell 8,3 (fine 8\.40,3\.60 )?on port planner/)
  // The fine position, where the engine hands one over (the test kit of 2.1.330 and before does not).
  if (/ fine /.test(text)) expect(text).toMatch(/cell 8,3 fine 8\.40,3\.60 on port planner/)
  expect(text).toMatch(/canvas \w+ up left cell 30,4 wire moved over coder/)
  expect(text).toMatch(/op 1 connect n1→n2 \(e-\w+-1\) applied/)
  expect(text).toMatch(/op 2 undo applied/)
  expect(text).toMatch(/op 3 undo refused: nothing to undo/)
  expect(text).not.toMatch(/ move /)
  for (let i = 0; i < 60; i++) await click(ui, i % 2 ? 20 : 40, 14)
  await w.clock.settle()
  const lines = (w.files.get(file) ?? '').trim().split('\n')
  expect(lines.length).toBe(80)
  expect(lines.at(-1)).toMatch(/^\d\d:\d\d:\d\d\.\d{3} canvas \w+ up left cell 20,14/)
  await ui.unmount()
})

test("the canvas sits in a mono Box, so its cells are the monospaced ones; its props carry a line's text only as far as a label shows", async ($, on) => {
  const files = twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }])
  const g = JSON.parse(files.get(`${GRAPHS}/test.json`)!) as Graph
  g.edges[0]!.text = 'x'.repeat(1800)
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  const w = world(on, files, false, true)
  const ui = await finePane($, w)
  if (!ui) return
  let above: El[] = []
  const walk = (n: unknown, ups: El[] = []) => {
    if (n === null || typeof n !== 'object') return
    const e = n as El
    if (e.type === 'Client') above = ups
    for (const k of kidsOf(e)) walk(k, [...ups, e])
  }
  walk(await ui.drawn())
  // On the desktop it sits in a Box of its own, over the scene's, the two in the mono Box.
  expect(above[above.length - 1]?.type).toBe('Box')
  expect(above.some(a => a.type === 'Box' && a.props?.mono === true)).toBe(true)
  const client = await ui.find({ type: 'Client', key: CANVAS })
  expect((client!.props.props as { graph: Graph }).graph.edges[0]!.text).toBe('x'.repeat(12))
  await click(ui, 18, 4)
  await w.clock.settle()
  await askDetails(ui, w)
  expect((await ui.find({ type: 'Input', key: 'edge-text' }))?.props.value).toBe('x'.repeat(1800))
  await ui.unmount()
})

test('an engine before 2.1.331 gets the canvas in whole cells: a plain Box, no fractions, no blur, a planet a round box of 3 by 2', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }]))
  on('session.version', () => ({ value: { version: '2.1.330', base: '2.1.330' } }))
  const ui = await pane($, w)
  let holder: El | undefined
  const walk = (n: unknown, up?: El) => {
    if (n === null || typeof n !== 'object') return
    const e = n as El
    if (e.type === 'Client') holder = up
    for (const k of kidsOf(e)) walk(k, e)
  }
  walk(await ui.drawn())
  expect(holder?.type).toBe('Box')
  expect(holder?.props?.mono).toBeUndefined()
  const tree = JSON.stringify(await ui.drawn({ in: CANVAS }))
  expect(tree).not.toMatch(/"(left|top|width|height)":-?\d+\.\d/)
  expect(tree).not.toMatch(/"blur"/)
  expect(tree).not.toMatch(/"#[0-9a-f]{8}"/i)
  const pic = await picture(ui)
  expect(pic.line(5).slice(3, 10)).toBe('planner')
  expect(cellPlanet(await shapes(ui), 6, 3)).toMatchObject({ fill: PLANET, stroke: RIM })
  expect(cellPlanet(await shapes(ui), 38, 10)).toMatchObject({ fill: BUSY, stroke: BUSY_RIM })
  await ui.unmount()
})

/** Sixty agents and 150 lines with labels, in a 200 by 58 pane: the tree stays under the bound, and every planet is drawn. */
async function busy($: Engine, on: On, fine: boolean) {
  const files = machine()
  const nodes = []
  const edges = []
  for (let i = 0; i < 60; i++) nodes.push({ id: `n${i}`, agent: `agent-number-${i}`, x: 10 + (i % 10) * 19, y: 2 + Math.floor(i / 10) * 9, model: ['opus', 'sonnet', 'haiku'][i % 3], kind: 'mine' })
  for (let i = 0; i < 150; i++) edges.push({ id: `e${i}`, from: `n${(i * 7) % 60}`, to: `n${(i * 13 + 5) % 60}`, text: `step ${i}` })
  files.set(`${GRAPHS}/test.json`, JSON.stringify({ ...emptyGraph('Test'), nodes: [...nodes, sun(100, 52)], edges }))
  const w = world(on, files, false, fine)
  const ui = fine ? await finePane($, w, 200, 58, CELLS) : await pane($, w, 200, 58, CELLS)
  if (!ui) return
  const size = JSON.stringify(await ui.drawn({ in: CANVAS })).length
  console.log(`60 agents, 150 lines, 200 by 58, ${fine ? 'in pixels' : 'in whole cells'}: ${size} characters`)
  expect(size).toBeLessThan(100000)
  const pic = await picture(ui, 200, 58)
  expect(pic.planet('agent-number-1')).toEqual([29, 2])
  // The overlay's buttons are drawn however busy the graph.
  expect(pic.line(57)).toContain('≡')
  const all = await shapes(ui)
  for (let i = 0; i < 60; i++) {
    const x = 10 + (i % 10) * 19 + 0.5
    const y = 2 + Math.floor(i / 10) * 9 + 1
    expect([i, all.some(s => s.round === !fine && s.fill !== undefined && Math.abs(s.cx - x) < 0.01 && Math.abs(s.cy - y) < 0.01)]).toEqual([i, true])
  }
  await ui.unmount()
}

test('a busy graph in a big pane stays inside the bound a Client is held to, in whole cells', async ($, on) => busy($, on, false))
test('a busy graph in a big pane stays inside the bound a Client is held to, in pixels', async ($, on) => busy($, on, true))

declare const setTimeout: (f: () => void, ms: number) => unknown
test('a busy graph in a big pane stays inside the bound in 3D, on the way there and there', async ($, on) => {
  const files = machine()
  const nodes = []
  const edges = []
  for (let i = 0; i < 60; i++) nodes.push({ id: `n${i}`, agent: `agent-number-${i}`, x: 10 + (i % 10) * 19, y: 2 + Math.floor(i / 10) * 9, model: ['opus', 'sonnet', 'haiku'][i % 3], kind: 'mine' })
  for (let i = 0; i < 150; i++) edges.push({ id: `e${i}`, from: `n${(i * 7) % 60}`, to: `n${(i * 13 + 5) % 60}`, text: `step ${i}` })
  files.set(`${GRAPHS}/test.json`, JSON.stringify({ ...emptyGraph('Test'), nodes: [...nodes, sun(100, 52)], edges }))
  const w = world(on, files, false, true)
  const ui = await finePane($, w, 200, 58)
  if (!ui) return
  const sizes: number[] = []
  await ui.key({ key: 'd', in: CANVAS })
  for (const ms of [350, 500, 300]) {
    await new Promise<void>(r => void setTimeout(r, ms))
    await ui.advance(200)
    sizes.push(JSON.stringify(await ui.drawn({ in: CANVAS })).length)
  }
  console.log(`60 agents, 150 lines, 200 by 58, in 3D: ${sizes.join(', ')} characters (half way, there, turning)`)
  for (const s of sizes) expect(s).toBeLessThan(100000)
  expect((await picture(ui, 200, 58)).line(57)).toContain('≡')
  await ui.unmount()
})

// ---------------------------------------------------------------- the look, in the desktop app's pixels

/** Twelve agents in three rows, the sun under them; twenty lines, among them two loops and a loop on one agent. */
function twelve(): Map<string, string> {
  const files = machine()
  const names = ['planner', 'coder', 'reviewer', 'tester', 'writer', 'designer', 'researcher', 'debugger', 'deployer', 'auditor', 'analyst', 'scout']
  for (const a of names) files.set(`${CONFIG}/agents/${a}.md`, agentFile(a, `The ${a}.`, 'sonnet'))
  const nodes = names.map((a, i) => ({ ...node(`n${i}`, a, 8 + (i % 4) * 28, 3 + Math.floor(i / 4) * 9), model: ['opus', 'sonnet', 'haiku'][i % 3]! }))
  const pairs = [
    // Two loops (planner ⇄ coder; designer → researcher → analyst → designer) and one on scout.
    [0, 1], [1, 0], [5, 6], [6, 10], [10, 5], [11, 11],
    [1, 2], [2, 3], [0, 4], [4, 5], [2, 6], [3, 7], [7, 11], [8, 9], [4, 8], [9, 10], [10, 11], [6, 7],
  ]
  const edges = pairs.map(([a, b], i) => ({ id: `e${i}`, from: `n${a}`, to: `n${b}`, text: `step ${i}` }))
  edges.push({ id: 'e18', from: 'n3', to: 'hub', text: '' }, { id: 'e19', from: 'n11', to: 'hub', text: '' })
  files.set(`${GRAPHS}/test.json`, JSON.stringify({ ...emptyGraph('Test'), nodes: [...nodes, sun(50, 26)], edges }))
  return files
}

test('the look: 12 agents and 20 lines in a 120 by 32 pane fit the tree bound, each agent a round planet where it is hit', async ($, on) => {
  const files = twelve()
  const g = JSON.parse(files.get(`${GRAPHS}/test.json`)!) as Graph
  expect(g.edges).toHaveLength(20)
  expect(cycles(g).map(c => c.nodes.length).sort()).toEqual([1, 2, 3])
  const w = world(on, files, false, true)
  const ui = await finePane($, w, 120, 32, CELLS)
  if (!ui) return
  const tree = await ui.drawn({ in: CANVAS })
  let count = 0
  walkAll(tree, () => void count++)
  const size = JSON.stringify(tree).length
  const all = await shapes(ui)
  const runs = all.filter(s => !s.round && s.fill !== undefined)
  console.log(`12 agents, 20 lines, 120 by 32: ${size} characters, ${count} nodes, ${runs.length} line runs, ${all.filter(s => s.blur).length} glows`)
  expect(size).toBeLessThan(90000)
  expect(count).toBeLessThan(5000)
  expect(all.filter(s => s.blur !== undefined).length).toBeLessThanOrEqual(4)
  expect((await picture(ui, 120, 32)).status()).not.toMatch(/too busy/)
  // The view is not panned: a node's planet is centred on its graph point.
  for (const n of g.nodes) {
    const box = discBoxes(radiusOf(n))[0]!
    const disc = all.find(s => !s.round && Math.abs(s.width - box.w / CELL_W) < 0.01 && Math.abs(s.height - box.h / CELL_H) < 0.01 && Math.abs(s.cx - (n.x + 0.5)) < 0.01 && Math.abs(s.cy - (n.y + 1)) < 0.01)
    expect([n.agent, disc !== undefined]).toEqual([n.agent, true])
  }
  // A click at a planet's centre picks it; one 1.2 rows above its rim does not.
  for (const n of g.nodes.filter(m => m.kind !== 'hub')) {
    await clickAt(ui, n.x + 0.5, n.y + 1)
    await askDetails(ui, w)
    expect([n.agent, await named(ui)]).toEqual([n.agent, n.agent])
    await clickAt(ui, n.x + 0.5, n.y + 1 - PLANET_R / CELL_H - 1.2)
    expect([n.agent, await named(ui)]).not.toEqual([n.agent, n.agent])
  }
  // Nothing drawn names what is not here.
  expect(isBanned(await allText(ui))).toBe(false)
  await ui.unmount()
})

test('the look: in pixels no shape is a bordered box smaller than the padding the desktop app gives a border', async ($, on) => {
  // Off the terminal a border keeps the surface's own measure: a bordered box under about 34 by 25 px grows to that,
  // anchored at its top left, so a dot, a ring or a chip drawn as one is a blob off to one side. Only a glow, far bigger, has one.
  const w = world(on, twelve(), false, true)
  const ui = await finePane($, w, 120, 32, CELLS)
  if (!ui) return
  await clickAt(ui, 6.5, 4)
  await ui.pointer({ type: 'move', x: 30, y: 4, fine: { x: 30.5, y: 4.0 }, in: CANVAS })
  const bordered = (await shapes(ui)).filter(s => s.round || s.stroke !== undefined)
  expect(bordered.length).toBeGreaterThan(0)
  for (const s of bordered) expect([s.width * CELL_W >= 40 && s.height * CELL_H >= 30, s.blur !== undefined]).toEqual([true, true])
  await ui.unmount()
})

test('the look: a new graph is the sun, with its glow, its inner light and its name, over the hint', async ($, on) => {
  const w = world(on, bare(), false, true)
  const ui = await finePane($, w, COLS, ROWS, CELLS)
  if (!ui) return
  const all = await shapes(ui)
  // A disc of 56 px in the busy colour, a lighter one up and to its left, a white dot in the middle.
  const body = all.find(s => !s.round && s.fill === BUSY && Math.abs(s.width - discBoxes(SUN_R)[0]!.w / CELL_W) < 0.01)
  expect(body).toBeDefined()
  expect(all.some(s => s.fill === PICK && s.width < body!.width && s.cx < body!.cx && s.cy < body!.cy)).toBe(true)
  expect(all.some(s => s.fill === '#fff1e5' && Math.abs(s.width - discBoxes(4)[0]!.w / CELL_W) < 0.01 && Math.abs(s.cx - body!.cx) < 0.01)).toBe(true)
  const glow = all.find(s => s.blur !== undefined)
  expect(glow).toMatchObject({ fill: '#dfa18355', blur: 1.2 })
  expect(Math.abs(glow!.cx - body!.cx) < 0.01 && Math.abs(glow!.cy - body!.cy) < 0.01).toBe(true)
  expect((await ui.find({ type: 'Text', text: 'Claude Code', in: CANVAS }))?.props.weight).toBe('semibold')
  expect(await ui.find({ type: 'Text', text: 'Double-click to add an agent', in: CANVAS })).toBeDefined()
  await ui.unmount()
})

test('the look: a line runs from rim to rim in thin runs, with an open V at the target, and lights when picked', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }]), false, true)
  const ui = await finePane($, w, COLS, ROWS, CELLS)
  if (!ui) return
  // planner's centre is (6.5, 4) in cells, coder's (30.5, 4): in pixels, the line is on y = 64, from x = 69.7 to 218.9.
  const [ax, bx, y] = [6.5 * CELL_W + PLANET_R + 1, 30.5 * CELL_W - PLANET_R - 1, 4 * CELL_H]
  const px = (s: Shape) => ({ x: s.cx * CELL_W, y: s.cy * CELL_H, x0: s.left * CELL_W, x1: (s.left + s.width) * CELL_W, t: s.height * CELL_H })
  let runs = (await shapes(ui)).filter(s => !s.round && s.fill === EDGE).map(px)
  // On the line: runs about 1.5 px thick that cover it from rim to rim with no gap, and go no further.
  const on_ = runs.filter(r => Math.abs(r.y - y) < 1).sort((p, q) => p.x0 - q.x0)
  expect(on_.length).toBeGreaterThan(0)
  expect(on_[0]!.x0).toBeLessThan(ax + 1)
  expect(Math.max(...on_.map(r => r.x1))).toBeGreaterThan(bx - 1)
  expect(on_.every(r => r.x0 > ax - 2 && r.x1 < bx + 2 && r.t > 1.2 && r.t < 2)).toBe(true)
  let reach = on_[0]!.x1
  for (const r of on_.slice(1)) {
    expect(r.x0).toBeLessThanOrEqual(reach + 0.5)
    reach = Math.max(reach, r.x1)
  }
  // The V: runs off the line within 7 px of its tip, on both sides.
  const head = runs.filter(r => Math.abs(r.y - y) >= 1 && Math.hypot(r.x - bx, r.y - y) <= 8)
  expect(head.some(r => r.y < y) && head.some(r => r.y > y)).toBe(true)
  expect(head.every(r => r.x < bx)).toBe(true)
  // Picked, it is drawn in the selected colour, thicker.
  await clickAt(ui, 18.5, 4.4)
  runs = (await shapes(ui)).filter(s => !s.round && s.fill === PICK).map(px)
  expect(runs.some(r => Math.abs(r.y - y) < 1 && r.x1 - r.x0 > 100 && r.t > 1.9)).toBe(true)
  await askDetails(ui, w)
  expect(await ui.find({ type: 'Text', text: /^planner → coder$/ })).toBeDefined()
  await ui.unmount()
})

test('the look: a loop on one agent is a ring on its rim, under the planet; a drag draws a dashed wire and lights the target', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n1' }]), false, true)
  const ui = await finePane($, w, COLS, ROWS, CELLS)
  if (!ui) return
  let all = await shapes(ui)
  // Above planner, on its rim: a ring of radius 10 in thin runs, its centre a planet's radius over planner's.
  const o = { x: 6.5 * CELL_W, y: 4 * CELL_H - PLANET_R }
  const ring = all.filter(s => !s.round && s.fill === '#b39bb8').map(s => Math.hypot(s.cx * CELL_W - o.x, s.cy * CELL_H - o.y))
  expect(ring.filter(d => Math.abs(d - 10) < 1.5).length).toBeGreaterThan(10)
  expect(all.some(s => s.fill === '#b39bb8' && Math.abs(s.cx * CELL_W - o.x) < 2 && Math.abs(s.cy * CELL_H - (o.y - 10)) < 1.5)).toBe(true)
  // A press on the port, the ring just outside planner's rim on its right.
  await ui.pointer({ type: 'down', x: 9, y: 3, fine: { x: 9.1, y: 3.9 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 4, fine: { x: 20.5, y: 4.0 }, button: 'left', in: CANVAS })
  all = await shapes(ui)
  const dash = all.filter(s => !s.round && s.fill === PICK).map(s => s.cx * CELL_W).sort((a, b) => a - b)
  // Dashed: gaps of about 4 px between runs along the line.
  expect(dash.some((x, i) => i > 0 && x - dash[i - 1]! > 3)).toBe(true)
  await ui.pointer({ type: 'move', x: 30, y: 4, fine: { x: 30.5, y: 4.0 }, button: 'left', in: CANVAS })
  all = await shapes(ui)
  const halo = all.find(s => !s.round && s.fill === PICK && Math.abs(s.width - discBoxes(PLANET_R + 6)[0]!.w / CELL_W) < 0.01)
  expect(halo && Math.abs(halo.cx - 30.5) < 0.01).toBe(true)
  expect(all.some(s => s.blur !== undefined && Math.abs(s.cx - 30.5) < 0.01)).toBe(true)
  await ui.pointer({ type: 'up', x: 30, y: 4, fine: { x: 30.5, y: 4.0 }, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n1', 'n1>n2'])
  await ui.unmount()
})

// ---------------------------------------------------------------- the session's team

type CanvasProps = { graph: Graph; moons?: { id: string; label: string; busy: boolean }[]; running: string[]; minis?: Record<string, { label: string; busy: boolean }[]> }
/** The canvas's props as the pane hands them over. */
const canvasProps = async (ui: Mounted) => (await ui.find({ type: 'Client', key: CANVAS }))!.props.props as CanvasProps
const GRAPH_TOOL = 'mcp__agentgraph-panel__graph'
const TEAM_SECTION = 'agentgraph-panel:team'

/** Where each seat of the starting team sits, in cells across and rows down from the sun, with its group. */
const PLACES: [string, number, number, string][] = [
  ['explorer', -21, -9, 'understand'],
  ['researcher', 0, -12, 'understand'],
  ['oracle', 21, -9, 'decide'],
  ['council', 0, 11, 'council'],
  ['councillor-fable', 0, 19, 'council'],
  ['councillor-opus', -14, 7, 'council'],
  ['councillor-sonnet', 14, 7, 'council'],
]
/** The Add sheet's Bring in…: opens the sheet (each ask its own nonce) and picks one of the bench. */
let asks = 0
const bringInOf = async (ui: Mounted, w: ReturnType<typeof world>, name: string) => {
  await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  await ui.select({ key: 'bring-in', value: name })
  await w.clock.settle()
}
const seatOf = (graph: Graph, name: string) => graph.nodes.find(n => n.agent === name)!

test("the team: a session with no graph starts as agentgraph's team round the sun, in its groups, on the panel's own files and Claude models", async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const g = (await canvasProps(ui)).graph
  const sunAt = g.nodes.find(n => n.kind === 'hub')!
  expect([sunAt.x, sunAt.y]).toEqual([150, 24])
  // Seven planets, each at its own place from the sun, in its group, with the model its agent file names.
  expect(agentsOf(g).map(n => [n.agent, n.model])).toEqual(SEATS)
  expect(agentsOf(g).map(n => [n.agent, n.x - sunAt.x, n.y - sunAt.y, n.group])).toEqual(PLACES)
  expect(agentsOf(g).map(n => n.id)).toEqual(PLACES.map(([name]) => `t-${name}`))
  expect(agentsOf(g).every(n => n.kind === 'preset' && !n.warn)).toBe(true)
  // Each carries its seat's `when`; the council's three seats share one question.
  expect(seatOf(g, 'explorer').when).toBe('Codebase search, mapping code, and library or API documentation lookups')
  expect(seatOf(g, 'oracle').when).toMatch(/^Hard design, algorithm, mathematics and debugging questions/)
  expect(seatOf(g, 'council').when).toMatch(/^Only for high-stakes decisions/)
  expect(seatOf(g, 'councillor-opus').when).toMatch(/looking for the risk$/)
  // The bench is not on a new graph: it waits to be brought in, or to be started by the main chat.
  for (const [name] of BENCH) expect(g.nodes.some(n => n.agent === name)).toBe(false)
  // No lines, and one team: the council, managed by `council`, whose members answer the same question.
  expect(g.edges).toEqual([])
  expect(g.teams).toEqual([{ id: 'team-council', name: 'council', lead: 't-council', members: ['t-councillor-fable', 't-councillor-opus', 't-councillor-sonnet'], text: '', kind: 'council' }])
  // The main chat is the orchestrator, so the sun is the only hub; no two agents share a place.
  expect(g.nodes.filter(n => n.kind === 'hub')).toHaveLength(1)
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  expect((await ui.find({ type: 'Button', key: 'graph' }))?.props.label).toBe('Team')
  expect(await ui.find({ type: 'Text', text: /^7 agents · this session's team/ })).toBeDefined()
  // Drawing reads only. The first change saves it as this session's graph, and as the one a new session starts from.
  expect(w.files.has(`${GRAPHS}/test.json`)).toBe(false)
  const graph = async (args: Record<string, unknown>) => {
    const got = await $.tool.call({ tool: GRAPH_TOOL, ...args } as never)
    await w.clock.settle()
    return got as { result?: unknown; text?: string; isError?: boolean }
  }
  const set = await graph({ action: 'set', agent: 'oracle', pool: 2, up: 'researcher', when: 'A wrong plan is costly.' })
  expect(String(set.result)).toContain("Set oracle's place in the team")
  expect(seatOf(w.saved(), 'oracle')).toMatchObject({ group: 'decide', pool: 2, up: 'researcher', when: 'A wrong plan is costly.' })
  expect(w.saved('last')).toEqual(w.saved())
  expect(await graph({ action: 'set', agent: 'oracle', pool: 12 })).toMatchObject({ isError: true, text: expect.stringContaining('whole number from 1 to 9') })
  expect(await graph({ action: 'set', agent: 'oracle', up: 'nobody' })).toMatchObject({ isError: true, text: expect.stringContaining('nobody is not one') })
  expect(await graph({ action: 'set', agent: 'oracle' })).toMatchObject({ isError: true, text: expect.stringContaining('at least one of') })
  expect(String((await graph({ action: 'show' })).result)).toContain("- oracle · opus · the team's agent · group decide · up to 2 at once · hands up to researcher")

  // The same in the agent's sheet: its group, how many at once, who it hands up to, and when to use it.
  const id = seatOf(w.saved(), 'councillor-opus').id
  await ui.post({ nonce: 't1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: [id] } }, { in: CANVAS })
  await w.clock.settle()
  expect((await ui.find({ type: 'Select', key: 'group' }))?.props.value).toBe('council')
  expect(((await ui.find({ type: 'Select', key: 'group' }))?.props.options as { value: string }[]).map(o => o.value)).toEqual(['', 'understand', 'decide', 'council', 'build', 'verify'])
  expect((await ui.find({ type: 'Select', key: 'pool' }))?.props.value).toBe('1')
  await ui.select({ key: 'pool', value: '4' })
  await ui.select({ key: 'up', value: 'oracle' })
  await ui.select({ key: 'group', value: 'decide' })
  await ui.input({ key: `when-${id}`, text: 'Looks for the risk.' })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'councillor-opus')).toMatchObject({ group: 'decide', pool: 4, up: 'oracle', when: 'Looks for the risk.' })
  // One at a time and nobody to hand up to take the settings off again.
  await ui.select({ key: 'pool', value: '1' })
  await ui.select({ key: 'up', value: '' })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'councillor-opus').pool).toBeUndefined()
  expect(seatOf(w.saved(), 'councillor-opus').up).toBeUndefined()
  await ui.unmount()
})

test('orchestration: the team and how to run work through it are a section of the system prompt, written again when the graph changes', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const sections = async (args: Record<string, unknown> = {}) => (await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools: ['Read', 'Edit', 'Bash', 'Agent'], outputStyle: null, traits: [], ...args } as never)).sections
  const team = async (args: Record<string, unknown> = {}) => (await sections(args)).find(x => x.id === TEAM_SECTION)
  // The engine's own sections stay as they were; the team's comes last, for this session only.
  expect((await sections()).map(x => [x.id, x.scope])).toEqual([['core', 'shared'], [TEAM_SECTION, 'session']])
  const text = (await team())!.text
  expect(text).toContain('# Agent graph: the team of this session')
  // Each agent by the type the Agent tool starts it with, its model, when to use it.
  expect(text).toContain('- `agentgraph-panel:explorer`, haiku. Use for: Codebase search, mapping code, and library or API documentation lookups.')
  expect(text).toContain('- `agentgraph-panel:oracle`, opus. Use for: Hard design, algorithm, mathematics and debugging questions')
  expect(text).toContain('- `agentgraph-panel:council`, opus. Use for: Only for high-stakes decisions')
  expect(text).toContain('- `agentgraph-panel:councillor-fable`, fable. Use for: A seat on the council')
  // In the order work passes through the groups: the council after decide. No agent is in build or verify yet.
  const heads = ['Understand', 'Decide', 'Council'].map(h => text.indexOf(`\n${h}\n`))
  expect(heads.every(i => i > 0)).toBe(true)
  expect([...heads].sort((a, b) => a - b)).toEqual(heads)
  expect(text).not.toContain('\nBuild\n')
  expect(text).not.toContain('\nVerify\n')
  // The policy: small work directly, the cheapest agent that fits, independent pieces at once, every pass checked, up after two failures.
  expect(text).toContain('## How to run work through the team')
  for (const rule of [/Small work is yours\. Do it directly/, /Choose the cheapest agent whose use fits/, /Run independent pieces at the same time/, /Brief each agent so it can work alone/, /A returned pass is a claim/, /same failure comes back twice/, /Finish with one full check/])
    expect(text).toMatch(rule)
  // With no verifier or reviewer on the canvas, the policy names none to call.
  expect(text).not.toContain('have `verifier` check each pass')
  expect(text).not.toContain('ask `reviewer` once')
  // The council is drawn, so it is in the section; no hand-off or loop is.
  expect(text).toContain('## Drawn between them')
  expect(text).toContain('- Council council: councillor-fable, councillor-opus, councillor-sonnet.')
  expect(text).not.toContain('- Hand-off')
  expect(/gemini|gpt/i.test(text)).toBe(false)
  // An agent with no way to dispatch, a teammate, and a bare prompt are not told of the team.
  expect(await team({ tools: ['Read', 'Bash'] })).toBeUndefined()
  expect(await team({ traits: ['teammate'] })).toBeUndefined()
  expect(await team({ traits: ['bare'] })).toBeUndefined()

  // What is drawn is in the next prompt: a pool changed, a hand-off, a review loop, an agent with no group.
  const graph = async (args: Record<string, unknown>) => {
    const got = (await $.tool.call({ tool: GRAPH_TOOL, ...args } as never)) as { isError?: boolean }
    expect(got.isError).toBeUndefined()
    await w.clock.settle()
  }
  // The verifier and the reviewer come off the bench, each with its seat's group.
  await bringInOf(ui, w, 'verifier')
  await bringInOf(ui, w, 'reviewer')
  await graph({ action: 'set', agent: 'oracle', pool: 3, up: 'researcher' })
  const first = (await team())!.text
  expect(first).toContain('- `agentgraph-panel:oracle`, opus, up to 3 at once. Use for: Hard design')
  expect(first).toMatch(/`agentgraph-panel:oracle`.*Stuck twice: hand up to researcher\./)
  expect(first).toMatch(/\nVerify\n- `agentgraph-panel:verifier`, haiku\. Use for: One implementer pass/)
  expect(first).toContain('have `verifier` check each pass')
  expect(first).toContain('ask `reviewer` once')
  await graph({ action: 'set', agent: 'oracle', pool: 1, up: '' })
  await graph({ action: 'connect', from: 'explorer', to: 'oracle', text: 'the map of the code' })
  await graph({ action: 'loop', agent: 'oracle', with: 'reviewer', goal: 'Ship the parser.', check: 'npm test', attempts: 4 })
  await graph({ action: 'add_agent', name: 'scribe', model: 'haiku', description: 'Writes the changelog.', prompt: 'You write changelogs.', save: true })
  const next = (await team())!.text
  expect(next).toContain('- `agentgraph-panel:oracle`, opus. Use for: Hard design')
  expect(next).not.toMatch(/`agentgraph-panel:oracle`.*Stuck twice/)
  expect(next).toContain('- Hand-off: explorer → oracle (the map of the code). When explorer finishes, its result goes to oracle.')
  expect(next).toContain('- Review loop: oracle works and reviewer judges; the findings go back to oracle until the work passes or 4 attempts are used. Goal: Ship the parser. The check is `npm test`.')
  expect(next).toContain('\nNot in a group\n- `scribe`, haiku. Use for: Writes the changelog.')
  await ui.unmount()
})

/** The graph tool as Claude calls it: what it answered, once the panel has settled. */
const callGraph = async ($: Engine, w: ReturnType<typeof world>, args: Record<string, unknown>) => {
  const got = await $.tool.call({ tool: GRAPH_TOOL, ...args } as never)
  await w.clock.settle()
  return got as { result?: unknown; text?: string; isError?: boolean }
}
/** The team's files, and planner and coder far from the sun at its home (150, 24), so the team seats at its own places. */
function farAgents(): Map<string, string> {
  const files = teamFiles(machine())
  files.set(`${CONFIG}/agents/planner.md`, agentFile('planner', 'Plans.', 'sonnet'))
  files.set(`${CONFIG}/agents/coder.md`, agentFile('coder', 'Codes.', 'sonnet'))
  const g = { ...emptyGraph('Test'), nodes: [sun(150, 24), node('n1', 'planner', 40, 24), node('n2', 'coder', 260, 24)], edges: [] }
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  return files
}
/** The system prompt's section on the team, as the main chat would be given it (undefined when it is given none). */
const teamSection = async ($: Engine, args: Record<string, unknown> = {}) =>
  (await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools: ['Read', 'Edit', 'Bash', 'Agent'], outputStyle: null, traits: [], ...args } as never)).sections.find(x => x.id === TEAM_SECTION)

// ---------------------------------------------------------------- the team: bringing in, joining, chats

test('bring in: one agent of the bench sits beside the sun with its seat settings as one undo step, and the next takes the next free spot', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await ui.post({ nonce: 'ask0', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  // The sheet offers the seven of the bench, each with its group; none of the team on the canvas.
  const offered = ((await ui.find({ type: 'Select', key: 'bring-in' }))?.props.options as { value: string; label: string }[]).map(o => [o.value, o.label])
  expect(offered).toEqual([['', 'Bring in…'], ['oracle-lite', 'oracle-lite · decide'], ['impl-openai', 'impl-openai · build'], ['impl-claude', 'impl-claude · build'], ['impl-hard', 'impl-hard · build'], ['designer', 'designer · build'], ['verifier', 'verifier · verify'], ['reviewer', 'reviewer · verify']])
  await ui.select({ key: 'bring-in', value: 'impl-claude' })
  await w.clock.settle()
  const sunAt = w.saved().nodes.find(n => n.kind === 'hub')!
  expect(seatOf(w.saved(), 'impl-claude')).toMatchObject({ x: sunAt.x + 23, y: sunAt.y - 1, kind: 'preset', model: 'opus', group: 'build', pool: 2, up: 'impl-hard' })
  expect(seatOf(w.saved(), 'impl-claude').when).toMatch(/^Engineer work that is big or cross-module/)
  // The sheet closes, the agent is no longer offered, and the next one goes to the next spot, left of the sun.
  await bringInOf(ui, w, 'impl-hard')
  expect(seatOf(w.saved(), 'impl-hard')).toMatchObject({ x: sunAt.x - 23, y: sunAt.y - 1, group: 'build', up: 'oracle' })
  expect(seatOf(w.saved(), 'impl-hard').pool).toBeUndefined()
  await ui.post({ nonce: 'ask00', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  expect(((await ui.find({ type: 'Select', key: 'bring-in' }))?.props.options as { value: string }[]).map(o => o.value)).toEqual(['', 'oracle-lite', 'impl-openai', 'designer', 'verifier', 'reviewer'])
  // Each was one undo step.
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.agent === 'impl-hard')).toBe(false)
  expect(w.saved().nodes.some(n => n.agent === 'impl-claude')).toBe(true)
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.agent === 'impl-claude')).toBe(false)
  await ui.unmount()
})

test('The team: on a graph with none of it, the button seats the starting team and its council, and leaves the bench off, as one undo step', async ($, on) => {
  const w = world(on, farAgents())
  const ui = await pane($, w)
  await ui.post({ nonce: 'ask1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  expect((await ui.find({ type: 'Button', key: 'import' }))?.props.label).toBe('The team')
  await ui.press({ key: 'import' })
  await w.clock.settle()
  const g = w.saved()
  // planner and coder, and the seven seats; none of the bench, though its files are there.
  expect(agentsOf(g).map(n => n.agent).sort()).toEqual(['coder', 'planner', ...SEATS.map(([name]) => name)].sort())
  const sunAt = g.nodes.find(n => n.kind === 'hub')!
  expect(agentsOf(g).filter(n => n.id.startsWith('t-')).map(n => [n.agent, n.x - sunAt.x, n.y - sunAt.y, n.group])).toEqual(PLACES)
  expect(g.teams).toEqual([{ id: 'team-council', name: 'council', lead: 't-council', members: ['t-councillor-fable', 't-councillor-opus', 't-councillor-sonnet'], text: '', kind: 'council' }])
  // The note counts agents, not the council that went with them.
  expect(await ui.find({ type: 'Text', text: /Added 7 agents\./ })).toBeDefined()
  // Pressed again there is nothing left to seat, and it says so.
  await ui.post({ nonce: 'ask2', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  await ui.press({ key: 'import' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /The starting team is on the canvas already/ })).toBeDefined()
  // One undo takes the seven and the council back.
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(agentsOf(w.saved()).map(n => n.agent).sort()).toEqual(['coder', 'planner'])
  expect(w.saved().teams).toEqual([])
  await ui.unmount()
})

test('your whole setup: the bench agents come with their seat settings, and the starting team with its council', async ($, on) => {
  const w = world(on, farAgents())
  const ui = await pane($, w)
  const got = await callGraph($, w, { action: 'map' })
  expect(got.isError).toBeUndefined()
  const g = w.saved()
  expect(seatOf(g, 'impl-claude')).toMatchObject({ kind: 'preset', model: 'opus', group: 'build', pool: 2, up: 'impl-hard' })
  expect(seatOf(g, 'impl-openai')).toMatchObject({ group: 'build', pool: 3, up: 'impl-claude' })
  expect(seatOf(g, 'impl-hard')).toMatchObject({ group: 'build', up: 'oracle' })
  expect(seatOf(g, 'verifier')).toMatchObject({ group: 'verify' })
  expect(seatOf(g, 'verifier').when).toMatch(/every round/)
  // The team's seats keep their places by the sun; the bench is round them.
  const sunAt = g.nodes.find(n => n.kind === 'hub')!
  expect(agentsOf(g).filter(n => n.id.startsWith('t-')).map(n => [n.agent, n.x - sunAt.x, n.y - sunAt.y, n.group])).toEqual(PLACES)
  expect(g.teams.map(t => [t.id, t.kind])).toEqual([['team-council', 'council']])
  // 7 seats and 7 of the bench, each with a line to the sun; planner and coder too.
  expect(String(got.result)).toContain('Mapped the setup: 14 agents added')
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  await ui.unmount()
})

test('an agent the main chat starts that has a file but is no planet joins beside the sun with its seat settings, and is no undo step', async ($, on) => {
  const files = teamFiles()
  files.set(`${OWN}/agents/orchestrator.md`, agentFile('orchestrator', 'The session itself.'))
  const w = world(on, files)
  on('agent.spawn', (_, e) => ({ model: 'claude-opus-5-5', agentId: `sub-${String(e.subagentType).length}` }) as never)
  const ui = await pane($, w)
  const spawn = async (subagentType: string, more: Record<string, unknown> = {}) => {
    await $.agent.spawn({ tool_use_id: 'toolu_1', prompt: 'Do the part.', description: 'A part', subagentType, provider: 'anthropic', parentModel: 'claude-opus-5-5', background: false, ...more } as never)
    await w.clock.settle()
  }
  // A change of the person's own first, so there is an undo step to tell from the join.
  await callGraph($, w, { action: 'set', agent: 'oracle', pool: 2 })
  const sunAt = (await canvasProps(ui)).graph.nodes.find(n => n.kind === 'hub')!
  await spawn('agentgraph-panel:impl-claude')
  const joined = (await canvasProps(ui)).graph.nodes.find(n => n.id === 's-impl-claude')
  expect(joined).toMatchObject({ agent: 'impl-claude', kind: 'preset', model: 'opus', x: sunAt.x + 23, y: sunAt.y - 1, group: 'build', pool: 2, up: 'impl-hard' })
  expect(w.saved().nodes.some(n => n.id === 's-impl-claude')).toBe(true)
  // The type's last word names it, with or without the plugin's prefix; a second start of it adds nothing; the next one goes to the next spot.
  await spawn('impl-claude')
  expect((await canvasProps(ui)).graph.nodes.filter(n => n.agent === 'impl-claude')).toHaveLength(1)
  await spawn('agentgraph-panel:verifier')
  expect((await canvasProps(ui)).graph.nodes.find(n => n.id === 's-verifier')).toMatchObject({ x: sunAt.x - 23, y: sunAt.y - 1, group: 'verify' })
  // No agent file (a built-in type), the orchestrator (which has one, and is the session itself) and a fork the Agent
  // tool starts never join the graph: each is a helper by the sun for a while, no moon, and never saved.
  const before = (await canvasProps(ui)).graph.nodes.length
  const savedBefore = w.saved().nodes.length
  await spawn('general-purpose')
  await spawn('orchestrator')
  await spawn('agentgraph:orchestrator')
  await spawn('fork', { fork: true })
  await spawn('agentgraph-panel:oracle-lite', { fork: true })
  const props = await canvasProps(ui)
  expect(props.graph.nodes.filter(n => n.id.startsWith('sub-')).map(n => n.model)).toEqual(['general-purpose', 'orchestrator', 'orchestrator', 'helper', 'helper'])
  expect(props.graph.nodes).toHaveLength(before + 5)
  expect(props.moons ?? []).toHaveLength(0)
  expect(w.saved().nodes).toHaveLength(savedBefore)
  expect(w.saved().nodes.some(n => n.id.startsWith('sub-'))).toBe(false)
  // Undo takes back the person's change, not the join.
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'oracle').pool).toBeUndefined()
  expect(w.saved().nodes.some(n => n.id === 's-impl-claude')).toBe(true)
  await ui.unmount()
})

test('a new session starts from the graph changed last without the planets that joined in another session; that session keeps them', async ($, on) => {
  const files = teamFiles()
  const g: Graph = { ...emptyGraph('Earlier'), nodes: [sun(150, 24), node('n1', 'planner', 100, 5), node('s-impl-claude', 'impl-claude', 173, 23, 'preset')] as Graph['nodes'] }
  files.set(`${GRAPHS}/last.json`, JSON.stringify(g))
  files.set(`${GRAPHS}/earlier-chat.json`, JSON.stringify(g))
  const w = world(on, files, false, false, 'fresh-chat')
  const ui = await pane($, w)
  expect(agentsOf((await canvasProps(ui)).graph).map(n => n.agent)).toEqual(['planner'])
  await ui.unmount()
})

test('the session a planet joined in still draws it when it starts again from its own graph file', async ($, on) => {
  const files = teamFiles()
  const g: Graph = { ...emptyGraph('Earlier'), nodes: [sun(150, 24), node('n1', 'planner', 100, 5), node('s-impl-claude', 'impl-claude', 173, 23, 'preset')] as Graph['nodes'] }
  files.set(`${GRAPHS}/last.json`, JSON.stringify(g))
  files.set(`${GRAPHS}/earlier-chat.json`, JSON.stringify(g))
  const w = world(on, files, false, false, 'earlier-chat')
  const ui = await pane($, w)
  expect(agentsOf((await canvasProps(ui)).graph).map(n => n.agent)).toEqual(['planner', 'impl-claude'])
  await ui.unmount()
})

test("the chat's id is the app's own when it gives one, in its record and in its graph's file; else, or when too short, the session's", async ($, on) => {
  const w = world(on, bare(), false, false, 'sess-id-1', { CLAUDE_CODE_HOST_SESSION_ID: 'local_8f3a-bb12' })
  const ui = await pane($, w)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  expect(JSON.parse(w.files.get(`${dir}/local-8f3a-bb12.json`)!)).toMatchObject({ v: 1, id: 'local-8f3a-bb12' })
  expect(w.files.has(`${dir}/sess-id-1.json`)).toBe(false)
  await click(ui, 10, 5)
  await click(ui, 10, 5)
  expect(agentsOf(w.saved('local-8f3a-bb12'))).toHaveLength(1)
  expect(w.files.has(`${GRAPHS}/sess-id-1.json`)).toBe(false)
  await ui.unmount()
})

test("the chat's id is the session's when the app's is shorter than 8 characters", async ($, on) => {
  const w = world(on, bare(), false, false, 'sess-id-2', { CLAUDE_CODE_HOST_SESSION_ID: 'abc_123' })
  const ui = await pane($, w)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  expect(JSON.parse(w.files.get(`${dir}/sess-id-2.json`)!)).toMatchObject({ id: 'sess-id-2' })
  expect([...w.files.keys()].some(f => f.includes('abc'))).toBe(false)
  await ui.unmount()
})

test("the chat's id is the session's when the app's is not set", async ($, on) => {
  const w = world(on, bare(), false, false, 'sess-id-3')
  const ui = await pane($, w)
  expect(JSON.parse(w.files.get(`${CONFIG}/agentgraph-panel/chats/sess-id-3.json`)!)).toMatchObject({ id: 'sess-id-3' })
  await ui.unmount()
})

test("a chat the app carried on into a new session adopts the record of the session before it and the ones just before that, and their chats are one", async ($, on) => {
  const w = world(on, bare(), false, false, 'sess-2222', { CLAUDE_CODE_HOST_SESSION_ID: 'local_host0001' })
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  const spawn = (title: string, brief: string, at: number, ref: string) => ({ title, brief, at, ref, isProposed: false })
  // The session this one carries on (it began 5 s after the one before ended), that one (it began with the brief of a spawn), and two that must stay out:
  // one that ended long before, and one that ended just before in another folder.
  w.files.set(`${dir}/sess-2222.json`, rec('sess-2222', { startedAt: now - 5_000, at: now - 1_000, status: 'running', first: 'Plan the footer work', spawned: [spawn('Fix footer', 'Fix the footer styles please', now - 590_000, 'local_child0001')] }))
  w.files.set(`${dir}/sess-1111.json`, rec('sess-1111', { startedAt: now - 600_000, at: now - 10_000, status: 'ended', first: 'Fix the footer styles please', title: 'The first prompt', spawned: [spawn('Old task', 'Write the old task down', now - 500_000, 'local_child0002')] }))
  w.files.set(`${dir}/sess-0000.json`, rec('sess-0000', { startedAt: now - 3_600_000, at: now - 1_200_000, status: 'ended', spawned: [spawn('Ancient', 'Something from long ago', now - 3_000_000, 'local_child0003')] }))
  w.files.set(`${dir}/sess-9999.json`, rec('sess-9999', { startedAt: now - 900_000, at: now - 9_000, status: 'ended', cwd: '/tmp/some-other-folder', spawned: [spawn('Elsewhere', 'Something in another folder', now - 800_000, 'local_child0004')] }))
  // Their chats' records, written by their own panels.
  for (const n of ['0001', '0002', '0003', '0004']) w.files.set(`${dir}/local-child${n}.json`, rec(`local-child${n}`, { startedAt: now - 2_000, at: now - 500, first: `Task ${n} as asked` }))
  const ui = await pane($, w)
  const mine = JSON.parse(w.files.get(`${dir}/local-host0001.json`)!)
  expect(mine).toMatchObject({ id: 'local-host0001', was: ['sess-2222', 'sess-1111'], startedAt: now - 600_000 })
  // What the earlier sessions started is this chat's, oldest first.
  expect(mine.spawned.map((s: { title: string }) => s.title)).toEqual(['Fix footer', 'Old task'])
  await w.clock.advance(6000)
  await w.clock.settle()
  const shown = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(shown).toContain('Chats linked to this one (2)')
  expect(shown).toContain('- Fix footer · idle · started from this chat')
  expect(shown).toContain('- Old task · idle · started from this chat')
  expect(shown).not.toContain('Ancient')
  expect(shown).not.toContain('Elsewhere')
  // The earlier sessions' own records are no chats of their own, though one began with the brief of a spawn.
  expect(shown).not.toContain('The first prompt')
  expect(shown).not.toContain('Fix the footer styles')
  await ui.unmount()
})

test('a chat carried on before that missed a session before its oldest, the shell then in another folder, takes it now if its transcript is beside this one\'s; one elsewhere stays out', async ($, on) => {
  const w = world(on, bare(), false, false, 'sess-2222', { CLAUDE_CODE_HOST_SESSION_ID: 'local_host0001' })
  const tdir = `${CONFIG}/projects/p`
  on('session.info', () => ({ value: { transcriptPath: `${tdir}/sess-2222.jsonl` } }) as never)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  const spawn = (title: string, brief: string, at: number) => ({ title, brief, at, ref: '', isProposed: false })
  // This chat's record, carried on from sess-2222 by an earlier panel; sess-2222 began 3 s after sess-1111 ended, the
  // shell of sess-1111 in a folder of its own. sess-8888 ended as near, elsewhere, with no transcript here.
  w.files.set(`${dir}/local-host0001.json`, rec('local-host0001', { startedAt: now - 60_000, at: now - 1_000, was: ['sess-2222'], sids: ['sess-2222'] }))
  w.files.set(`${dir}/sess-2222.json`, rec('sess-2222', { startedAt: now - 60_000, at: now - 50_000, status: 'idle', cwd: `${PROJECT}/repo` }))
  w.files.set(`${dir}/sess-1111.json`, rec('sess-1111', { startedAt: now - 900_000, at: now - 63_000, status: 'ended', cwd: '/tmp/build/hooks', spawned: [spawn('Side work', 'Do the side work as asked', now - 800_000)] }))
  w.files.set(`${dir}/sess-8888.json`, rec('sess-8888', { startedAt: now - 900_000, at: now - 62_000, status: 'ended', cwd: '/tmp/another', spawned: [spawn('Not mine', 'Someone else entirely', now - 700_000)] }))
  w.files.set(`${tdir}/sess-1111.jsonl`, '{"sessionId":"sess-1111"}\n')
  w.files.set(`${dir}/local-child0001.json`, rec('local-child0001', { startedAt: now - 799_000, at: now - 500, first: 'Do the side work as asked' }))
  w.files.set(`${dir}/local-child0002.json`, rec('local-child0002', { startedAt: now - 699_000, at: now - 500, first: 'Someone else entirely' }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const mine = JSON.parse(w.files.get(`${dir}/local-host0001.json`)!)
  expect(mine).toMatchObject({ was: ['sess-2222', 'sess-1111'], startedAt: now - 900_000 })
  expect(mine.spawned.map((x: { title: string }) => x.title)).toEqual(['Side work'])
  const shown = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(shown).toContain('- Side work · idle · started from this chat')
  expect(shown).not.toContain('Not mine')
  await ui.unmount()
})

test('a chat that was never carried on takes no session that ended just before it began', async ($, on) => {
  const w = world(on, bare(), false, false, 'sess-2222', { CLAUDE_CODE_HOST_SESSION_ID: 'local_host0001' })
  const tdir = `${CONFIG}/projects/p`
  on('session.info', () => ({ value: { transcriptPath: `${tdir}/sess-2222.jsonl` } }) as never)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  w.files.set(`${dir}/local-host0001.json`, rec('local-host0001', { startedAt: now - 60_000, at: now - 1_000, sids: ['sess-2222'] }))
  w.files.set(`${dir}/sess-1111.json`, rec('sess-1111', { startedAt: now - 900_000, at: now - 62_000, status: 'ended', spawned: [{ title: 'Theirs', brief: 'Their work', at: now - 800_000, ref: '', isProposed: false }] }))
  w.files.set(`${tdir}/sess-1111.jsonl`, '{"sessionId":"sess-1111"}\n')
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const mine = JSON.parse(w.files.get(`${dir}/local-host0001.json`)!)
  expect(mine.was).toBeUndefined()
  expect(mine.spawned).toEqual([])
  await ui.unmount()
})

test('a chat the app has no record for under its own id keeps what it has: nothing is adopted when the record under the app\'s id exists', async ($, on) => {
  const w = world(on, bare(), false, false, 'sess-2222', { CLAUDE_CODE_HOST_SESSION_ID: 'local_host0001' })
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  w.files.set(`${dir}/local-host0001.json`, rec('local-host0001', { title: 'Mine already', startedAt: now - 60_000, at: now - 1_000 }))
  w.files.set(`${dir}/sess-2222.json`, rec('sess-2222', { startedAt: now - 5_000, spawned: [{ title: 'Old', brief: 'An old brief for it', at: now - 4_000, ref: 'local_x', isProposed: false }] }))
  const ui = await pane($, w)
  const mine = JSON.parse(w.files.get(`${dir}/local-host0001.json`)!)
  expect(mine).toMatchObject({ id: 'local-host0001', title: 'Mine already', spawned: [] })
  expect(mine.was).toBeUndefined()
  await ui.unmount()
})

test("a started chat is linked exactly when the answer to its start names its id, even with no first prompt, a later start and another folder", async ($, on) => {
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  on('tool.call', { tool: /^mcp__ccd_session__start_session$/ }, () => ({ result: 'Started session "Fix the login" (session_id: local_abc12345-0000, name: fix-login). It runs on its own.' }) as never)
  const ui = await pane($, w)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  await $.tool.call({ tool: 'mcp__ccd_session__start_session', initiation: 'user_asked', title: 'Fix the login', prompt: 'Fix the login page so the form submits again.', context: 'fresh' } as never)
  await w.clock.settle()
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: '/tmp/elsewhere', startedAt: now + 600_000, at: now + 600_000, status: 'idle', first: '', spawned: [], ...more })
  // Named by the answer: linked. Its sibling, one digit off: not.
  w.files.set(`${dir}/local-abc12345-0000.json`, rec('local-abc12345-0000', { title: 'Whatever it called itself' }))
  w.files.set(`${dir}/local-abc12345-0001.json`, rec('local-abc12345-0001', { title: 'The sibling' }))
  await w.clock.advance(6000)
  await w.clock.settle()
  const shown = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(shown).toContain('Chats linked to this one (1)')
  expect(shown).toContain('- Fix the login · idle · started from this chat')
  expect(shown).not.toContain('The sibling')
  await ui.unmount()
})

test("a started chat whose record an older panel wrote, with only the app's notes as its first prompt, is linked by its start seconds after, its folder holding the starting chat's", async ($, on) => {
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  on('tool.call', { tool: /^mcp__ccd_session__start_session$/ }, () => ({ result: 'Started the session. It runs on its own.' }) as never)
  const ui = await pane($, w)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  await $.tool.call({ tool: 'mcp__ccd_session__start_session', initiation: 'user_asked', title: 'Side work', prompt: 'Do the side work as asked.', context: 'fresh' } as never)
  await w.clock.settle()
  const now = w.clock.now()
  const notes = '<system-reminder>\nThe user started this session without choosing a project folder, so your working'
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '<system-reminder>', cwd: PROJECT.slice(0, PROJECT.lastIndexOf('/')), startedAt: now + 1_000, at: now + 2_000, status: 'idle', first: notes, spawned: [], ...more })
  // Its folder holds the folder the starting chat's shell is in: linked. One begun as soon in another folder: not.
  w.files.set(`${dir}/old-child-0001.json`, rec('old-child-0001', {}))
  w.files.set(`${dir}/old-other-0002.json`, rec('old-other-0002', { cwd: '/tmp/elsewhere', startedAt: now + 900 }))
  await w.clock.advance(6000)
  await w.clock.settle()
  const shown = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(shown).toContain('Chats linked to this one (1)')
  expect(shown).toContain('- Side work · idle · started from this chat')
  await ui.unmount()
})

test("the chat's record carries its agents, at most 12, and which of them work now", async ($, on) => {
  const w = world(on, teamFiles(), false, false, 'parent-1')
  on('prompt.submit', (_$, e) => ({ text: String((e as { text?: unknown }).text ?? '') }) as never)
  const ui = await pane($, w)
  w.loops.push({ id: 'sub-1', type: 'agentgraph-panel:oracle', status: 'running', description: 'Think', label: 'oracle', startTime: w.clock.now() })
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const agentsIn = () => (JSON.parse(w.files.get(`${dir}/parent-1.json`)!) as { agents?: { name: string; busy: boolean }[] }).agents
  // The record written when the chat starts: the seven of the team, none at work (a fork is no agent of the graph).
  expect(agentsIn()).toEqual(SEATS.map(([name]) => ({ name, busy: false })))
  await $.prompt.submit({ text: 'Plan it.', asUser: true } as never)
  await w.clock.settle()
  expect(agentsIn()).toEqual(SEATS.map(([name]) => ({ name, busy: name === 'oracle' })))
  // A fork running makes no agent of the team busy: it is a small planet of its own, a helper.
  w.loops[0] = { ...w.loops[0], type: 'fork' }
  await $.prompt.submit({ text: 'And again.', asUser: true } as never)
  await w.clock.settle()
  expect(agentsIn()).toEqual([...SEATS.map(([name]) => ({ name, busy: false })), { name: 'helper', busy: true }])
  // 14 more on the canvas: the record keeps the first 12.
  await callGraph($, w, { action: 'map' })
  expect(w.saved('parent-1').nodes.filter(n => n.kind !== 'hub').length).toBe(14)
  await $.prompt.submit({ text: 'Once more.', asUser: true } as never)
  await w.clock.settle()
  expect(agentsIn()!.map(a => a.name)).toEqual(w.saved('parent-1').nodes.filter(n => n.kind !== 'hub').slice(0, 12).map(n => n.agent))
  await ui.unmount()
})

test("the chat's record has one entry for each subagent at work: more of an agent at once right after it, then the subagents of no agent of the graph", async ($, on) => {
  const w = world(on, teamFiles(), false, false, 'parent-1')
  on('prompt.submit', (_$, e) => ({ text: String((e as { text?: unknown }).text ?? '') }) as never)
  const ui = await pane($, w)
  const at = w.clock.now()
  const run = (id: string, type: string, status = 'running') => ({ id, type, status, description: id, label: type, startTime: at })
  w.loops.push(run('o-1', 'agentgraph-panel:oracle'), run('o-2', 'agentgraph-panel:oracle'), run('o-3', 'agentgraph-panel:oracle', 'completed'), run('g-1', 'general-purpose'), run('f-1', 'fork'), run('f-2', 'fork'))
  await $.prompt.submit({ text: 'Plan it.', asUser: true } as never)
  await w.clock.settle()
  const rec = JSON.parse(w.files.get(`${CONFIG}/agentgraph-panel/chats/parent-1.json`)!) as { agents?: { name: string; busy: boolean }[] }
  const team = SEATS.map(([name]) => name)
  const oracleAt = team.indexOf('oracle')
  expect(rec.agents).toEqual([
    ...team.slice(0, oracleAt + 1).map(name => ({ name, busy: name === 'oracle' })),
    { name: 'oracle', busy: true },
    ...team.slice(oracleAt + 1).map(name => ({ name, busy: false })),
    { name: 'general-purpose', busy: true },
    { name: 'helper', busy: true },
    { name: 'helper', busy: true },
  ])
  await ui.unmount()
})

test('minis: a linked chat that has agents gets up to 8 of them for the canvas, a label of at most 16 characters, busy only while that chat works', async ($, on) => {
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const spawn = (title: string, ref: string) => ({ title, brief: `${title} as the brief says`, at: now - 1_000, ref, isProposed: false })
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  w.files.set(`${dir}/parent-1.json`, rec('parent-1', { spawned: [spawn('Busy chat', 'local_cc000001'), spawn('Idle chat', 'local_cc000002'), spawn('Bare chat', 'local_cc000003')] }))
  const crew = [...Array.from({ length: 9 }, (_, i) => ({ name: `scout-${i + 1}`, busy: i < 2 })), { name: 'a-very-long-agent-name', busy: true }]
  w.files.set(`${dir}/local-cc000001.json`, rec('local-cc000001', { status: 'running', agents: crew }))
  w.files.set(`${dir}/local-cc000002.json`, rec('local-cc000002', { status: 'idle', agents: [{ name: 'worker', busy: true }] }))
  w.files.set(`${dir}/local-cc000003.json`, rec('local-cc000003', {}))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const props = (await canvasProps(ui)) as CanvasProps & { minis?: Record<string, { label: string; busy: boolean }[]> }
  const idOf = (agent: string) => props.graph.nodes.find(n => n.kind === 'chat' && n.agent === agent)!.id
  // Eight of the ten, in order; those that work are busy, since the chat works.
  expect(props.minis![idOf('busy-chat')]).toEqual([...crew.slice(0, 8)].map(a => ({ label: a.name, busy: a.busy })))
  // The chat is idle, so none of its agents shows as busy; a chat with no agents has none.
  expect(props.minis![idOf('idle-chat')]).toEqual([{ label: 'worker', busy: false }])
  expect(props.minis![idOf('bare-chat')]).toBeUndefined()
  await ui.unmount()
})

test('minis: a label is cut to 16 characters', async ($, on) => {
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'running', first: '', spawned: [], ...more })
  w.files.set(`${dir}/parent-1.json`, rec('parent-1', { status: 'idle', spawned: [{ title: 'Long names', brief: 'Long names as the brief says', at: now - 1_000, ref: 'local_cc000009', isProposed: false }] }))
  w.files.set(`${dir}/local-cc000009.json`, rec('local-cc000009', { agents: [{ name: 'a-very-long-agent-name', busy: true }] }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const props = (await canvasProps(ui)) as CanvasProps & { minis?: Record<string, { label: string; busy: boolean }[]> }
  expect(Object.values(props.minis!)).toEqual([[{ label: 'a-very-long-agen', busy: true }]])
  await ui.unmount()
})

// ---------------------------------------------------------------- teams of agents, and how the main chat is told to run them

test('graph tool team: a council is made, a team of the same name is changed not made twice, and the main chat manages when no manager is named', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  // The starting council, changed: oracle manages two of its members.
  const changed = await callGraph($, w, { action: 'team', name: 'council', kind: 'council', manager: 'oracle', agents: ['councillor-fable', 'councillor-opus'], text: 'Two views.' })
  expect(changed.isError).toBeUndefined()
  expect(String(changed.result)).toContain('Council council: oracle manages councillor-fable, councillor-opus.')
  expect(w.saved().teams).toEqual([{ id: 'team-council', name: 'council', lead: 't-oracle', members: ['t-councillor-fable', 't-councillor-opus'], text: 'Two views.', kind: 'council' }])
  // A workforce with no manager named: the main chat (the sun) manages it.
  const made = await callGraph($, w, { action: 'team', name: 'scouts', agents: ['explorer', 'researcher'], text: 'Look in parallel.' })
  expect(String(made.result)).toContain('Workforce scouts: the main chat manages explorer, researcher.')
  expect(w.saved().teams[1]).toEqual({ id: 't-2', name: 'scouts', lead: core.HUB, members: ['t-explorer', 't-researcher'], text: 'Look in parallel.', kind: 'workforce' })
  // The manager named among the agents is not a member of its own team; the text is kept when none is given.
  await callGraph($, w, { action: 'team', name: 'scouts', agents: ['explorer', 'researcher', 'oracle'], manager: 'oracle' })
  expect(w.saved().teams).toHaveLength(2)
  expect(w.saved().teams[1]).toMatchObject({ id: 't-2', lead: 't-oracle', members: ['t-explorer', 't-researcher'], text: 'Look in parallel.' })
  // The graph's text lists them.
  expect(String(made.result)).toContain('Teams (2):')
  expect(String(made.result)).toContain('- council council: manager oracle · members councillor-fable, councillor-opus: Two views.')
  expect(String(made.result)).toContain('- workforce scouts: managed by the main chat · members explorer, researcher: Look in parallel.')
  await ui.unmount()
})

test('graph tool team: an unknown agent, a bad kind, no member besides the manager, the sun as a member, and no agents are refused', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const refused = async (args: Record<string, unknown>, why: string) => {
    expect(await callGraph($, w, { action: 'team', ...args })).toMatchObject({ isError: true, text: expect.stringContaining(why) })
  }
  await refused({ agents: ['explorer', 'nobody'] }, 'No agent called nobody on the canvas: add it first.')
  await refused({ agents: ['explorer', 'researcher'], manager: 'nobody' }, 'No agent called nobody on the canvas to manage the team.')
  await refused({ agents: ['explorer', 'researcher'], kind: 'club' }, 'kind is council or workforce.')
  await refused({ agents: ['oracle'], manager: 'oracle' }, 'A team needs at least one member besides its manager.')
  await refused({ agents: ['explorer', 'claude-code'] }, 'No agent called claude-code on the canvas')
  await refused({ agents: [] }, 'agents lists the members of the team')
  // Nothing was made: the council the graph started with is all it has.
  expect((await canvasProps(ui)).graph.teams.map(t => t.id)).toEqual(['team-council'])
  await ui.unmount()
})

test('graph tool show: the graph with its teams, then how to run work through the team, called as the tool answers it', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const shown = String((await callGraph($, w, { action: 'show' })).result)
  const at = (t: string) => shown.indexOf(t)
  expect(at('Teams (1):')).toBeGreaterThan(0)
  expect(at('- council council: manager council · members councillor-fable, councillor-opus, councillor-sonnet')).toBeGreaterThan(at('Teams (1):'))
  expect(at('# Agent graph: the team of this session')).toBeGreaterThan(at('- council council: manager council'))
  expect(at('## How to run work through the team')).toBeGreaterThan(at('# Agent graph: the team of this session'))
  // As the tool: ask again before the next piece of work. In the system prompt: the section is written again.
  expect(shown).toContain('call show again before the next piece of work you hand out')
  expect(shown).not.toContain('this section is written again from it')
  const prompt = (await teamSection($))!.text
  expect(prompt).toContain('this section is written again from it, so go by it as it reads now')
  expect(prompt).not.toContain('call show again')
  await ui.unmount()
})

test('routing text: a council asks every member the same question at the same time, each alone, and its manager combines; the main chat combines when it manages', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const ask = 'Put the same question to every member at the same time, each on its own and without the others\' answers, then'
  const prompt = (await teamSection($))!.text
  expect(prompt).toContain(`- Council council: councillor-fable, councillor-opus, councillor-sonnet. ${ask} hand the question and all their answers to council, which combines them into one view.`)
  // The council in the order work passes: after decide, before build.
  await callGraph($, w, { action: 'team', name: 'views', kind: 'council', agents: ['explorer', 'researcher', 'oracle'], text: 'Three views of the plan.' })
  const next = (await teamSection($))!.text
  expect(next).toContain(`- Council views: explorer, researcher, oracle (Three views of the plan.). ${ask} combine the answers yourself: where they agree, where they differ and why, and one recommendation.`)
  await ui.unmount()
})

test('routing text: a workforce has its manager plan the split, its members do the parts at the same time, and the results are checked and combined', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'researcher'] })
  await callGraph($, w, { action: 'team', name: 'solo', kind: 'workforce', agents: ['councillor-sonnet', 'council'], text: 'Draft and polish.' })
  const text = (await teamSection($))!.text
  expect(text).toContain('- Workforce crew: explorer, researcher. Ask oracle to plan the split, start a member on each part at the same time, then give oracle the results to check and combine.')
  expect(text).toContain('- Workforce solo: councillor-sonnet, council (Draft and polish.). Plan the split yourself, start a member on each part at the same time, then check and combine the results.')
  // The same lines when the tool shows it.
  const shown = String((await callGraph($, w, { action: 'show' })).result)
  expect(shown).toContain('- Workforce crew: explorer, researcher. Ask oracle to plan the split')
  await ui.unmount()
})

test('the row above the canvas says the team is read with the graph tool until the system prompt really took the section, then that Claude Code works by it', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const reads = /^7 agents · this session's team: Claude reads it with its graph tool$/
  const works = /^7 agents · this session's team: Claude Code works by it from its next prompt$/
  expect(await ui.find({ type: 'Text', text: reads })).toBeDefined()
  // A prompt that gets no section (an agent that cannot dispatch) does not count.
  expect(await teamSection($, { tools: ['Read', 'Bash'] })).toBeUndefined()
  await callGraph($, w, { action: 'set', agent: 'oracle', pool: 2 })
  expect(await ui.find({ type: 'Text', text: reads })).toBeDefined()
  // One that does, does; the pane says so when it is drawn next.
  expect(await teamSection($)).toBeDefined()
  await callGraph($, w, { action: 'set', agent: 'oracle', pool: 3 })
  expect(await ui.find({ type: 'Text', text: works })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: reads })).toBeUndefined()
  await ui.unmount()
})

test("the graph tool's description does not claim a section of the system prompt, and tells of teams", async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const tool = w.tools.find(t => t.name === 'graph') as { description?: string } | undefined
  expect(tool?.description).toBeDefined()
  expect(tool!.description).not.toMatch(/system prompt/i)
  expect(tool!.description).toContain('- team {agents, kind?, manager?, name?, text?}')
  expect(tool!.description).toContain('council, build, verify')
  await ui.unmount()
})

test('one graph per session: a new session starts from the graph changed last, and what it changes is its own', async ($, on) => {
  const files = twoAgents()
  // An earlier session left its graph, the last one to change.
  const earlier = files.get(`${GRAPHS}/test.json`)!
  files.delete(`${GRAPHS}/test.json`)
  files.set(`${GRAPHS}/earlier.json`, earlier)
  files.set(`${GRAPHS}/last.json`, earlier)
  const w = world(on, files, false, false, 'New Chat/42')
  const ui = await pane($, w)
  expect(agentsOf((await canvasProps(ui)).graph).map(n => n.agent)).toEqual(['planner', 'coder'])
  // No list of graphs to pick from: the graph in the pane is the session's.
  expect(await ui.find({ type: 'Select', key: 'graph' })).toBeUndefined()
  expect(w.files.has(`${GRAPHS}/new-chat-42.json`)).toBe(false)
  await drag(ui, [30, 3], [26, 8])
  await w.clock.settle()
  // Saved under this session's id; the earlier session's graph is as it was.
  expect(w.saved('new-chat-42').nodes.find(n => n.id === 'n2')).toMatchObject({ x: 26, y: 8 })
  expect(w.saved('last')).toEqual(w.saved('new-chat-42'))
  expect(w.files.get(`${GRAPHS}/earlier.json`)).toBe(earlier)
  // The team's structure folder is the session's too.
  await w.clock.advance(1500)
  await w.clock.settle()
  expect(w.asked.find(r => r.op === 'sync')).toMatchObject({ structure: `${GRAPHS}/new-chat-42/structure` })
  await ui.unmount()
})

test('side chats: a fork a command of the person starts circles the sun as a moon, never a planet; a subagent lights the planet of its type', async ($, on) => {
  const w = world(on, twoAgents())
  let nextId = 'fork-1'
  on('agent.spawn', () => ({ model: 'claude-opus-5-5', agentId: nextId }) as never)
  const viewed: unknown[] = []
  on('ui.view', (_, e) => {
    viewed.push(e)
    return { value: {} } as never
  })
  const at = w.clock.now()
  w.loops.push({ id: 'sub-1', type: 'planner', status: 'running', description: 'Plan it', label: 'planner', startTime: at })
  const ui = await pane($, w)
  // /btw, /fork: a fork no tool call starts.
  const fork = async (description: string, prompt: string) => {
    await $.agent.spawn({ tool_use_id: '', prompt, description, subagentType: 'fork', provider: 'anthropic', parentModel: 'claude-opus-5-5', background: true, fork: true } as never)
    await w.clock.settle()
  }
  w.loops.push({ id: 'fork-1', type: 'fork', status: 'running', description: 'Check the docs for the login API', label: 'fork', startTime: at })
  await fork('Check the docs for the login API', 'Check the docs for the login API, please.')
  let props = await canvasProps(ui)
  expect(props.moons).toEqual([{ id: 'side-fork-1', label: 'Check the docs for the login API', busy: true }])
  // The subagent's planet is lit; the fork lights none and is no node of the graph.
  expect(props.running).toContain('n1')
  expect(props.graph.nodes.some(n => n.id.startsWith('side-') || n.id.startsWith('sub-'))).toBe(false)
  const show = async () => String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(await show()).toContain('Side chats, forks of this chat the person made (1), drawn as moons of the sun:\n- Check the docs for the login API · working')
  // A click on the moon says what it is at once, with no Details asked for, and gives the way to it.
  await ui.post({ nonce: 't1', sel: { kind: 'node', ids: ['side-fork-1'] } }, { in: CANVAS })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'SIDE CHAT · CHECK THE DOCS FOR THE LOGIN API' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working now.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '“Check the docs for the login API, please.”' })).toBeDefined()
  await ui.press({ key: 'open-side-fork-1' })
  await w.clock.settle()
  expect(viewed).toEqual([{ agentId: 'fork-1' }])
  await ui.press({ key: 'back-main' })
  await w.clock.settle()
  expect(viewed[1]).toEqual({})
  // An op on a moon from the canvas changes nothing: it is never saved in the graph.
  await ui.post({ nonce: 't1', ops: [{ seq: 2, op: { t: 'del', nodes: ['side-fork-1'], edges: [] } }] }, { in: CANVAS })
  await w.clock.settle()
  expect(w.saved()?.nodes.some(n => n.id.startsWith('side-')) ?? false).toBe(false)
  // A second one is a moon from the moment it starts, before any list names it; the sheet lists it under the first.
  nextId = 'fork-2'
  await fork('What the retry flag does', 'By the way, what does the retry flag do?')
  props = await canvasProps(ui)
  expect(props.moons?.map(q => q.id)).toEqual(['side-fork-1', 'side-fork-2'])
  expect(await ui.find({ type: 'Text', text: 'OTHER SIDE CHATS' })).toBeDefined()
  expect((await ui.find({ key: 'pick-side-fork-2' }))?.props.label).toBe('What the retry flag does · ended')
  // When it ends it stays a while, still; then it leaves the canvas.
  w.loops[1] = { ...w.loops[1], status: 'completed' }
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.moons?.find(q => q.id === 'side-fork-1')).toMatchObject({ busy: false })
  expect(await show()).toContain('- Check the docs for the login API · ended')
  await w.clock.advance(6 * 60_000)
  await w.clock.settle()
  await w.clock.advance(6000)
  await w.clock.settle()
  expect((await canvasProps(ui)).moons?.some(q => q.id === 'side-fork-1')).toBe(false)
  await ui.unmount()
})

test('helpers: what the main chat starts with the Agent tool that is no agent of the graph is a planet by the sun, lit while it works, and never a moon', async ($, on) => {
  const w = world(on, twoAgents())
  on('agent.spawn', () => ({ model: 'claude-opus-5-5', agentId: 'h-1' }) as never)
  const viewed: unknown[] = []
  on('ui.view', (_, e) => {
    viewed.push(e)
    return { value: {} } as never
  })
  const at = w.clock.now()
  const ui = await pane($, w)
  const sunAt = (await canvasProps(ui)).graph.nodes.find(n => n.kind === 'hub')!
  // A copy of the main chat that it starts itself with the Agent tool: a subagent, not a side chat.
  w.loops.push({ id: 'h-1', type: 'fork', status: 'running', description: 'Canvas: mini suns and shrinking', label: 'fork', startTime: at })
  await $.agent.spawn({ tool_use_id: 'toolu_9', prompt: 'Draw the started chats as small suns.', description: 'Canvas: mini suns and shrinking', subagentType: 'fork', provider: 'anthropic', parentModel: 'claude-opus-5-5', background: true, fork: true } as never)
  await w.clock.settle()
  let props = await canvasProps(ui)
  expect(props.moons ?? []).toEqual([])
  expect(props.graph.nodes.find(n => n.id === 'sub-h-1')).toMatchObject({ agent: 'canvas-mini-suns-and-shr', model: 'helper', kind: 'preset', x: sunAt.x + 23, y: sunAt.y - 1 })
  expect(props.running).toContain('sub-h-1')
  // One of Claude Code's own types, which this panel first sees in the list (after a reload, say), is a helper too;
  // an agent of the graph lights its own planet and is none.
  w.loops.push({ id: 'h-2', type: 'general-purpose', status: 'running', description: 'Find the callers', label: 'general-purpose', startTime: at + 1 }, { id: 'h-3', type: 'planner', status: 'running', description: 'Plan it', label: 'planner', startTime: at + 2 })
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.graph.nodes.filter(n => n.id.startsWith('sub-')).map(n => [n.id, n.agent, n.model, n.x, n.y])).toEqual([
    ['sub-h-1', 'canvas-mini-suns-and-shr', 'helper', sunAt.x + 23, sunAt.y - 1],
    ['sub-h-2', 'find-the-callers', 'general-purpose', sunAt.x - 23, sunAt.y - 1],
  ])
  expect(props.running).toEqual(expect.arrayContaining(['sub-h-1', 'sub-h-2', 'n1']))
  // It is a drawing only: never saved, and an op on it from the canvas changes nothing.
  await ui.post({ nonce: 't1', ops: [{ seq: 1, op: { t: 'move', nodes: [{ id: 'sub-h-1', x: 2, y: 2 }] } }, { seq: 2, op: { t: 'del', nodes: ['sub-h-2'], edges: [] } }] }, { in: CANVAS })
  await w.clock.settle()
  expect(w.saved()?.nodes.some(n => n.id.startsWith('sub-')) ?? false).toBe(false)
  expect((await canvasProps(ui)).graph.nodes.find(n => n.id === 'sub-h-1')).toMatchObject({ x: sunAt.x + 23, y: sunAt.y - 1 })
  const show = async () => String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(await show()).toContain(
    'Helpers, subagents you started that are no agents of the graph (2), drawn as planets by the sun while they work:\n- Canvas: mini suns and shrinking · a copy of the main chat · working\n- Find the callers · general-purpose · working',
  )
  // A click on it says what it is at once, and Show its work puts its transcript in the main view.
  await ui.post({ nonce: 't1', sel: { kind: 'node', ids: ['sub-h-1'] } }, { in: CANVAS })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'HELPER · CANVAS: MINI SUNS AND SHRINKING' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working now.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '“Draw the started chats as small suns.”' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^A subagent of this chat, not a side chat/ }))?.text).toContain('a copy of the main chat')
  await ui.press({ key: 'open-sub-h-1' })
  await w.clock.settle()
  expect(viewed).toEqual([{ agentId: 'h-1' }])
  // When it ends its planet goes dark and stays a short while; then it leaves the canvas.
  w.loops[0] = { ...w.loops[0], status: 'completed' }
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.graph.nodes.some(n => n.id === 'sub-h-1')).toBe(true)
  expect(props.running).not.toContain('sub-h-1')
  expect(await ui.find({ type: 'Text', text: 'Finished.' })).toBeDefined()
  await w.clock.advance(3 * 60_000)
  await w.clock.settle()
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.graph.nodes.filter(n => n.id.startsWith('sub-')).map(n => n.id)).toEqual(['sub-h-2'])
  await ui.unmount()
})

test('one planet per subagent: several of one agent at once are a planet each, the first on its own and each one more beside it, lit while it works, then gone', async ($, on) => {
  const w = world(on, twoAgents())
  const at = w.clock.now()
  const ui = await pane($, w)
  const run = (id: string, type: string, n: number, description = '') => ({ id, type, status: 'running', description, label: type, startTime: at + n })
  w.loops.push(run('p-1', 'planner', 0, 'Plan the API'), run('p-2', 'planner', 1, 'Plan the tests'), run('p-3', 'planner', 2, 'Plan the docs'), run('c-1', 'coder', 3, 'Write it'))
  await w.clock.advance(6000)
  await w.clock.settle()
  let props = await canvasProps(ui)
  const twins = () => props.graph.nodes.filter(n => n.id.startsWith('sub-'))
  // The first planner lights the planner planet and the coder its own; the second and third planners are two planets more.
  expect(twins().map(n => [n.id, n.agent, n.model])).toEqual([
    ['sub-p-2', 'planner-2', 'sonnet'],
    ['sub-p-3', 'planner-3', 'sonnet'],
  ])
  expect(props.running).toEqual(expect.arrayContaining(['n1', 'n2', 'sub-p-2', 'sub-p-3']))
  const planner = props.graph.nodes.find(n => n.id === 'n1')!
  const coder = props.graph.nodes.find(n => n.id === 'n2')!
  const spots = new Set(props.graph.nodes.map(n => `${n.x},${n.y}`))
  expect(spots.size).toBe(props.graph.nodes.length)
  for (const n of twins()) expect(Math.hypot(n.x - planner.x, n.y - planner.y)).toBeLessThan(Math.hypot(n.x - coder.x, n.y - coder.y))
  // Never saved, and the graph tool tells them apart from the helpers.
  expect(w.saved()?.nodes.some(n => n.id.startsWith('sub-')) ?? false).toBe(false)
  const show = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(show).toContain('More of an agent at once (2), each subagent a planet of its own beside its agent\'s while it works:\n- planner 2 · working · Plan the tests\n- planner 3 · working · Plan the docs')
  expect(show).not.toContain('Helpers, subagents you started')
  // Its sheet says what it is.
  await ui.post({ nonce: 't1', sel: { kind: 'node', ids: ['sub-p-2'] } }, { in: CANVAS })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'HELPER · PLANNER 2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^One more planner subagent the main chat started while another was at work/ })).toBeDefined()
  // One that ends goes dark and stays a short while; one more started meanwhile takes a name of its own.
  w.loops[1] = { ...w.loops[1], status: 'completed' }
  w.loops.push(run('p-4', 'planner', 4))
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(twins().map(n => n.agent)).toEqual(['planner-2', 'planner-3', 'planner-4'])
  expect(props.running).not.toContain('sub-p-2')
  expect(props.running).toEqual(expect.arrayContaining(['n1', 'sub-p-3', 'sub-p-4']))
  await w.clock.advance(3 * 60_000)
  await w.clock.settle()
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(twins().map(n => n.id)).toEqual(['sub-p-3', 'sub-p-4'])
  // All done: no planet stays lit, and each leaves after its short while.
  w.loops.splice(0, w.loops.length, ...w.loops.map(a => ({ ...a, status: 'completed' })))
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.running.filter(id => id === 'n1' || id.startsWith('sub-'))).toEqual([])
  await w.clock.advance(3 * 60_000)
  await w.clock.settle()
  await w.clock.advance(6000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(twins()).toEqual([])
  await ui.unmount()
})

test('side chats made in the app: a chat forked from this one is a moon of its sun and no planet; its sheet lists the others and asks Claude for the way to one', async ($, on) => {
  const filled: unknown[] = []
  let takes = true
  on('prompt.fill', (_, e) => {
    filled.push({ text: (e as { text: string }).text, mode: (e as { mode?: string }).mode })
    return (takes ? { isFilled: true } : { isFilled: false, refusal: 'no_composer' }) as never
  })
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  // This chat ran as an earlier session too, and started one chat of its own.
  w.files.set(`${dir}/parent-1.json`, rec('parent-1', { sids: ['before-01', 'parent-1'], spawned: [{ title: 'Started chat', brief: 'Started chat as the brief says', at: now - 1_000, ref: 'local_cc000001', isProposed: false }] }))
  w.files.set(`${dir}/local-cc000001.json`, rec('local-cc000001', {}))
  // Side chats of it: one that works, one made of its earlier session, one from a terminal (the app has no id for it).
  w.files.set(`${dir}/local-bb000001.json`, rec('local-bb000001', { forkOf: 'parent-1', title: 'Side question', status: 'running', startedAt: now + 1, first: 'What does the retry flag do?', doing: { zone: 'files', verb: 'Reading', target: 'README.md' } }))
  w.files.set(`${dir}/local-bb000002.json`, rec('local-bb000002', { forkOf: 'before-01', title: 'Older side chat', startedAt: now + 2 }))
  w.files.set(`${dir}/cli-fork-1.json`, rec('cli-fork-1', { forkOf: 'parent-1', title: 'From the terminal', startedAt: now + 3 }))
  // Not its side chats: a fork of another chat, and one that closed a while ago.
  w.files.set(`${dir}/local-bb000003.json`, rec('local-bb000003', { forkOf: 'someone-else', title: 'Not mine' }))
  w.files.set(`${dir}/local-bb000004.json`, rec('local-bb000004', { forkOf: 'parent-1', title: 'Closed long ago', status: 'ended', at: now - 10 * 60_000 }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const props = await canvasProps(ui)
  expect(props.moons).toEqual([
    { id: 'side-cbb000001', label: 'Side question', busy: true },
    { id: 'side-cbb000002', label: 'Older side chat', busy: false },
    { id: 'side-ccli-fork-1', label: 'From the terminal', busy: false },
  ])
  // The chat it started is a planet; no side chat is, and none is linked as a chat it started.
  expect(props.graph.nodes.filter(n => n.kind === 'chat').map(n => n.agent)).toEqual(['started-chat'])
  const show = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(show).toContain(
    'Side chats, forks of this chat the person made (3), drawn as moons of the sun:\n- Side question · working · to open it for the person, answer with the link [Side question](#local_bb000001)\n- Older side chat · idle · to open it for the person, answer with the link [Older side chat](#local_bb000002)\n- From the terminal · idle',
  )
  // A click on the moon opens its sheet: what it does, and the other side chats. A pane can open no other chat, so
  // the button puts the request to Claude in the prompt box; the one from a terminal has no address and no button.
  await ui.post({ nonce: 't1', sel: { kind: 'node', ids: ['side-cbb000001'] } }, { in: CANVAS })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'SIDE CHAT · SIDE QUESTION' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Working now: Reading README.md' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '“What does the retry flag do?”' })).toBeDefined()
  expect(await ui.findAll({ type: 'Link' })).toHaveLength(0)
  expect((await ui.find({ key: 'ask-side-cbb000001' }))?.props.label).toBe('Ask Claude to open it')
  expect((await ui.find({ key: 'ask-side-cbb000002' }))?.props.label).toBe('Ask to open')
  expect(await ui.find({ key: 'ask-side-ccli-fork-1' })).toBeUndefined()
  await ui.press({ key: 'ask-side-cbb000001' })
  await w.clock.settle()
  expect(filled).toEqual([{ text: 'Open the side chat “Side question” (#local_bb000001) beside this chat, or give me its link.', mode: 'append' }])
  expect(await ui.find({ type: 'Text', text: 'In the prompt box: send it and Claude opens that side chat.' })).toBeDefined()
  // Where the app takes no text in its prompt box, the note says where that chat is.
  takes = false
  await ui.press({ key: 'ask-side-cbb000002' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'The prompt box took no text here. That side chat is in the sidebar as “Older side chat”.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'OTHER SIDE CHATS' })).toBeDefined()
  expect((await ui.find({ key: 'pick-side-cbb000002' }))?.props.label).toBe('Older side chat · idle')
  expect((await ui.find({ key: 'pick-side-ccli-fork-1' }))?.props.label).toBe('From the terminal · idle')
  // One in the list, pressed, is the one shown.
  await ui.press({ key: 'pick-side-cbb000002' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'SIDE CHAT · OLDER SIDE CHAT' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Waiting for you.' })).toBeDefined()
  await ui.unmount()
})

test('a side chat made in the app knows the chat it was made of from the start of its transcript, and shows that chat above its sun', async ($, on) => {
  const files = twoAgents()
  files.set(`${GRAPHS}/fork-0001.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'fork-0001')
  const path = `${CONFIG}/projects/p/fork-0001.jsonl`
  on('session.info', () => ({ value: { transcriptPath: path } }) as never)
  // The rows the app copied: from the chat its parent was made of, then its parent's, then its own. A session id
  // quoted inside a message is no row's own.
  const row = (sid: string, text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: `${text} "sessionId":"quoted-0000001"` }, sessionId: sid })
  files.set(path, [row('grand-0001', 'a'), row('parent-0001', 'b'), row('parent-0001', 'c'), row('fork-0001', 'd')].join('\n'))
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  w.files.set(`${dir}/local-aa000001.json`, JSON.stringify({ v: 1, id: 'local-aa000001', title: 'Main work', cwd: PROJECT, startedAt: now - 5_000, at: now, status: 'idle', first: '', spawned: [], sids: ['parent-0001'] }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  expect(JSON.parse(w.files.get(`${dir}/fork-0001.json`)!)).toMatchObject({ id: 'fork-0001', forkOf: 'parent-0001', sids: ['fork-0001'] })
  const props = await canvasProps(ui)
  const above = props.graph.nodes.find(n => n.kind === 'chat')!
  expect(above).toMatchObject({ agent: 'main-work' })
  expect(props.graph.edges.find(e => e.from === above.id)).toMatchObject({ to: 'hub', text: 'side chat' })
  expect(props.moons ?? []).toEqual([])
  await ui.unmount()
})

test('a chat whose transcript begins with its own session, or with an earlier session of its own, is no side chat', async ($, on) => {
  const w = world(on, machine(), false, false, 'sess-0002', { CLAUDE_CODE_HOST_SESSION_ID: 'local_aa000009' })
  const path = `${CONFIG}/projects/p/sess-0002.jsonl`
  on('session.info', () => ({ value: { transcriptPath: path } }) as never)
  const row = (sid: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' }, sessionId: sid })
  w.files.set(path, [row('sess-0001'), row('sess-0001'), row('sess-0002')].join('\n'))
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  // The app carried this chat on from the session before, which is among the record's own.
  w.files.set(`${dir}/local-aa000009.json`, JSON.stringify({ v: 1, id: 'local-aa000009', title: 'Carried on', cwd: PROJECT, startedAt: now - 5_000, at: now, status: 'idle', first: '', spawned: [], sids: ['sess-0001'] }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const rec = JSON.parse(w.files.get(`${dir}/local-aa000009.json`)!) as { sids?: string[]; forkOf?: string }
  expect(rec.sids).toEqual(['sess-0001', 'sess-0002'])
  expect(rec.forkOf).toBeUndefined()
  await ui.unmount()
})

test('a side chat an older panel recorded, with no note of the chat it was made of, is known by the start of its transcript and circles the sun; a chat this one started stays a small sun', async ($, on) => {
  const files = twoAgents()
  files.set(`${GRAPHS}/main-0001.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'main-0001')
  const path = `${CONFIG}/projects/p/main-0001.jsonl`
  on('session.info', () => ({ value: { transcriptPath: path } }) as never)
  const row = (sid: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' }, sessionId: sid })
  w.files.set(path, [row('main-0001'), row('main-0001')].join('\n'))
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  w.files.set(`${dir}/main-0001.json`, rec('main-0001', { sids: ['main-0001'], spawned: [{ title: 'Started chat', brief: 'Started chat as the brief says', at: now - 1_000, ref: 'local_cc000001', isProposed: false }] }))
  // Written under its session id, with no forkOf and no sids; its transcript, beside this one's, begins with this chat's rows.
  w.files.set(`${dir}/old-side-0001.json`, rec('old-side-0001', { title: 'Why does it have a ring', status: 'running', startedAt: now + 1 }))
  w.files.set(`${CONFIG}/projects/p/old-side-0001.jsonl`, [row('main-0001'), row('main-0001'), row('old-side-0001')].join('\n'))
  // Not side chats: one whose transcript is its own from the start, and one with no transcript here.
  w.files.set(`${dir}/own-chat-0001.json`, rec('own-chat-0001', { title: 'Its own chat', startedAt: now + 2 }))
  w.files.set(`${CONFIG}/projects/p/own-chat-0001.jsonl`, row('own-chat-0001'))
  w.files.set(`${dir}/elsewhere-0001.json`, rec('elsewhere-0001', { title: 'Somewhere else', startedAt: now + 3 }))
  // A chat this one started with its own context, so the app noted what it was made of: a small sun, never a moon.
  w.files.set(`${dir}/local-cc000001.json`, rec('local-cc000001', { forkOf: 'main-0001', title: 'Started chat' }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const props = await canvasProps(ui)
  expect(props.moons?.map(m => [m.label, m.busy])).toEqual([['Why does it have a ring', true]])
  expect(props.graph.nodes.some(n => n.kind === 'chat' && n.agent === 'started-chat')).toBe(true)
  const show = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(show).toContain('drawn as moons of the sun:\n- Why does it have a ring · working')
  // The records are only read: none is rewritten.
  expect(JSON.parse(w.files.get(`${dir}/old-side-0001.json`)!).forkOf).toBeUndefined()
  await ui.unmount()
})

test("the person's wheel over the canvas zooms it about the pointer and the pane stays where it is; elsewhere the pane scrolls", async ($, on) => {
  // What scrolls the pane, beneath the plugins.
  let scrolled = 0
  on('ui.scroll', () => (scrolled++, {}) as never)
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  type Zoom = { zoom?: { n: number; by: number; x: number; y: number } }
  const zoom = async () => ((await canvasProps(ui)) as CanvasProps & Zoom).zoom
  const wheel = async (by: number, row: number, kind = 'person') => {
    const got = await $.ui.scroll({ component: 'Pane', requestId: 'agentgraph', offset: 0, by, bodyRows: 26, contentRows: 40, origin: { kind }, pointer: { column: 30, row } } as never)
    await w.clock.settle()
    return got
  }
  expect(await zoom()).toBeUndefined()
  // The graph's row is the body's first; the canvas is the rows under it. Up (a negative step) zooms in.
  expect(await wheel(-1, 6)).toEqual({})
  expect(await zoom()).toEqual({ n: 1, by: -1, x: 30.5, y: 5.5 })
  expect(scrolled).toBe(0)
  // A big step is held to three.
  expect(await wheel(9, 1)).toEqual({})
  expect(await zoom()).toEqual({ n: 2, by: 3, x: 30.5, y: 0.5 })
  // Over the graph's row, under the canvas, or from a plugin: the pane scrolls, and the canvas keeps its zoom.
  for (const [row, kind] of [[0, 'person'], [25, 'person'], [6, 'plugin']] as const) {
    await wheel(-1, row, kind)
    expect((await zoom())?.n).toBe(2)
  }
  expect(scrolled).toBe(3)
  await ui.unmount()
})

// ---------------------------------------------------------------- a manager's agents circle it and follow it

test("orbits: a planet that manages a team has its members round it, put there as one undo step with the team; the main chat's team moves no one", async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const start = (await canvasProps(ui)).graph
  // The starting council circles its manager.
  expect(core.isInOrbit(start, start.teams[0]!)).toBe(true)
  const at = (g: Graph, name: string) => [seatOf(g, name).x, seatOf(g, name).y]
  // Oracle made the manager of two: they go round it, it stays where it is.
  const made = await callGraph($, w, { action: 'team', name: 'scouts', manager: 'oracle', agents: ['explorer', 'researcher'] })
  expect(made.isError).toBeUndefined()
  let g = w.saved()
  const scouts = g.teams.find(t => t.name === 'scouts')!
  expect(at(g, 'oracle')).toEqual(at(start, 'oracle'))
  expect(core.isInOrbit(g, scouts)).toBe(true)
  const far = core.orbitOf(g, scouts)!
  expect(far.min).toBeGreaterThan(core.orbitR(2) * 0.8)
  expect(far.max).toBeLessThan(core.orbitR(2) * 1.3)
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  // One undo takes the team and the move back.
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  g = w.saved()
  expect(g.teams.some(t => t.name === 'scouts')).toBe(false)
  expect(at(g, 'explorer')).toEqual(at(start, 'explorer'))
  expect(at(g, 'researcher')).toEqual(at(start, 'researcher'))
  // A team the main chat manages: the sun stays the centre of everything, and no one moves.
  await callGraph($, w, { action: 'team', name: 'pair', agents: ['explorer', 'researcher'] })
  g = w.saved()
  expect(g.teams.find(t => t.name === 'pair')?.lead).toBe(core.HUB)
  expect(at(g, 'explorer')).toEqual(at(start, 'explorer'))
  // A change to the council's text alone moves no one.
  const before = g.nodes.map(n => [n.id, n.x, n.y])
  await callGraph($, w, { action: 'team', name: 'council', kind: 'council', manager: 'council', agents: ['councillor-fable', 'councillor-opus', 'councillor-sonnet'], text: 'Three views.' })
  expect(w.saved().teams[0]?.text).toBe('Three views.')
  expect(w.saved().nodes.map(n => [n.id, n.x, n.y])).toEqual(before)
  await ui.unmount()
})

test('orbits: a new manager picked on the team sheet takes the others round itself, and the old manager joins them', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const start = (await canvasProps(ui)).graph
  await ui.post({ nonce: 'o1', sel: { kind: 'team', ids: ['team-council'] }, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }] }, { in: CANVAS })
  await w.clock.settle()
  await ui.select({ key: 'lead', value: 't-councillor-opus' })
  await w.clock.settle()
  const g = w.saved()
  const team = g.teams.find(t => t.id === 'team-council')!
  expect(team).toMatchObject({ lead: 't-councillor-opus', members: ['t-council', 't-councillor-fable', 't-councillor-sonnet'] })
  expect([seatOf(g, 'councillor-opus').x, seatOf(g, 'councillor-opus').y]).toEqual([seatOf(start, 'councillor-opus').x, seatOf(start, 'councillor-opus').y])
  expect(core.isInOrbit(g, team)).toBe(true)
  await ui.unmount()
})

test('orbits: a graph saved before members circled their manager is drawn with them round it, and saved so only at the next change', async ($, on) => {
  const files = teamFiles()
  // The old arc under the council: one member close above it, two far out to the sides.
  const old = {
    ...emptyGraph('Team'),
    nodes: [sun(150, 24), node('c', 'council', 150, 33), node('f', 'councillor-fable', 129, 40), node('o', 'councillor-opus', 150, 36), node('s', 'councillor-sonnet', 171, 40)],
    edges: [],
    teams: [{ id: 'team-council', name: 'council', lead: 'c', members: ['f', 'o', 's'], text: '', kind: 'council' as const }],
  }
  const saved = JSON.stringify(old)
  files.set(`${GRAPHS}/test.json`, saved)
  const w = world(on, files)
  expect(core.isInOrbit(old as unknown as Graph, old.teams[0]!)).toBe(false)
  const ui = await pane($, w)
  const drawn = (await canvasProps(ui)).graph
  expect(core.isInOrbit(drawn, drawn.teams[0]!)).toBe(true)
  expect(drawn.nodes.find(n => n.id === 'c')).toMatchObject({ x: 150, y: 33 })
  expect(w.files.get(`${GRAPHS}/test.json`)).toBe(saved)
  // The next change saves the graph as it is drawn.
  await callGraph($, w, { action: 'team', name: 'council', kind: 'council', manager: 'council', agents: ['councillor-fable', 'councillor-opus', 'councillor-sonnet'], text: 'Three views.' })
  const next = w.saved()
  expect(next.teams[0]?.text).toBe('Three views.')
  expect(core.isInOrbit(next, next.teams[0]!)).toBe(true)
  await ui.unmount()
})

test('the canvas holds the same core as graph.ts, copied in, since a Client module may import only types', () => {
  const a = core as unknown as Record<string, unknown>
  const b = canvasModule as unknown as Record<string, unknown>
  expect(Object.keys(a).length).toBeGreaterThan(20)
  for (const [k, v] of Object.entries(a)) expect([k, typeof v === 'function' || v instanceof RegExp ? String(b[k]) : JSON.stringify(b[k])]).toEqual([k, typeof v === 'function' || v instanceof RegExp ? String(v) : JSON.stringify(v)])
})

// ---------------------------------------------------------------- the model, without a drawing

test('graph ops: each undoes exactly, a loop config goes with its line, and freeSpot keeps inside the view', () => {
  let g: Graph = { ...emptyGraph('G'), nodes: [node('a', 'alpha', 3, 1), node('b', 'beta', 20, 1)] as Graph['nodes'] }
  const ops: Op[] = [
    { t: 'connect', edge: { id: 'e1', from: 'a', to: 'b', text: '' } },
    { t: 'connect', edge: { id: 'e2', from: 'b', to: 'a', text: '' } },
    { t: 'loop', key: 'e1+e2', cfg: { check: 'true', attempts: 4, maxCost: 1, session: 'fresh', goal: '', worker: '', attemptSeconds: 0, seconds: 0, files: [], approval: false, allowAsks: false } },
    { t: 'move', to: [{ id: 'a', x: 5, y: 7 }] },
    { t: 'edge', id: 'e1', text: 'plan' },
    { t: 'del', nodes: ['b'], edges: [] },
  ]
  for (const op of ops) {
    const inv = invertOp(g, op)
    const next = applyOp(g, op)
    expect(inv).toBeDefined()
    expect(applyOp(next, inv!)).toEqual(g)
    g = next
  }
  expect(g.edges).toEqual([])
  expect(g.loops).toEqual({})
  expect(cycles({ ...g, edges: [{ id: 'z', from: 'a', to: 'a', text: '' }] })).toMatchObject([{ key: 'z', nodes: ['a'], n: 1 }])
  const spot = freeSpot(g, 100, 100, 'researcher', { x0: 0, y0: 0, x1: 44, y1: 15 })
  const f = footprint({ id: 'z', agent: 'researcher', ...spot })
  expect(f.x0).toBeGreaterThanOrEqual(0)
  expect(f.x1).toBeLessThanOrEqual(44)
  expect(f.y1).toBeLessThanOrEqual(15)
  // The sun is not removed, and no line starts at it.
  const withSun: Graph = { ...emptyGraph('S'), nodes: [...emptyGraph('S').nodes, node('a', 'alpha', 3, 1) as Graph['nodes'][number]] }
  expect(applyOp(withSun, { t: 'del', nodes: ['hub'], edges: [] }).nodes.some(n => n.id === 'hub')).toBe(true)
  expect(applyOp(withSun, { t: 'connect', edge: { id: 'x', from: 'hub', to: 'a', text: '' } }).edges).toEqual([])
  expect(applyOp(withSun, { t: 'connect', edge: { id: 'y', from: 'a', to: 'hub', text: '' } }).edges).toHaveLength(1)
})
