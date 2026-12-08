import { expect, mock, test } from 'claude-code/testing'
import type { Mounted as Drawing } from 'claude-code/testing'

import * as core from './graph'
import { applyOp, centreOf, clash, cleanGraph, cycleKey, cycles, DEFAULT_LOOP, discBoxes, emptyGraph, footprint, freeShift, freeSpot, invertOp, isPair, MODELS, PAIR_SPAN, pairBox, PLANET_R, radiusOf, SUN_R } from './graph'
import type { Graph, Kind, Op } from './graph'
import * as canvasModule from './canvas'
import { builder, chatLayer, checkLines, cleanChat, heardTurn, isCodingBrief, loopFailed, meterLine, migrateImplementers, platformOf, promptOf, pythonCandidates, runVerifierLoop, sameChat, spoiledPass, verdictOf, waitHeld, waitSlice } from './register'
import type { Check } from './register'
import type { ChatRec } from './register'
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
  ['councillor-haiku', 'haiku'],
  ['councillor-haiku-2', 'haiku'],
  ['councillor-haiku-3', 'haiku'],
]
/** The bench: the team's other agents, with files in the same folder but no planet on a new graph. */
const BENCH: [string, string][] = [
  ['oracle-lite', 'sonnet'],
  ['implementer', 'sonnet'],
  ['designer', 'sonnet'],
  ['verifier', 'opus'],
  ['reviewer', 'opus'],
]
function teamFiles(files = bare()): Map<string, string> {
  for (const [name, model] of [...SEATS, ...BENCH]) files.set(`${OWN}/agents/${name}.md`, agentFile(name, `Does the ${name} work.`, model))
  return files
}

const node = (id: string, agent: string, x: number, y: number, kind: Kind = 'mine') => ({ id, agent, x, y, model: 'sonnet', kind })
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
/** A test that opens a chat sets this: it answers `open` and `xdg-open` (the exit code), which world's one process.run handler passes to it. */
let openHook: ((argv: string[]) => number) | undefined

function world(on: On, files: Map<string, string>, slow = false, fine = false, id = 'test', variables: Record<string, string> = {}) {
  openHook = undefined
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
    if (!isBuilder && openHook && (e.argv[0] === 'open' || e.argv[0] === 'xdg-open')) return { value: { exitCode: openHook([...e.argv]), stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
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

/** The scene the desktop draws under the canvas, where there is one: it carries the status line in the canvas's small type. */
const sceneOf = async (ui: Mounted) => {
  let svg = ''
  // The scene's Svg: the only picture in the pane; a sheet's buttons are the app's own.
  walkAll(await ui.drawn(), e => {
    if (e.type === 'Svg' && e.props?.alt === 'The agent graph') svg = String(e.props.source ?? '')
  })
  return svg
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
  // No buttons for an empty graph: the overlay's ◌ is how an agent is asked for, and the hint says so. The desktop has no toolbar of words.
  expect((await picture(ui)).ch(COLS - 6, ROWS - 1)).toBe('◌')
  expect(await ui.find({ type: 'Text', text: 'or ◌ then Your whole setup maps all your agents', in: CANVAS })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'add-agent' })).toBeUndefined()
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

test('4. a planet dragged by its body and let go over another is set down beside it: a move, never a line', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.pointer({ type: 'down', x: 6, y: 3, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 5, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('move planner')
  await ui.pointer({ type: 'move', x: 30, y: 4, button: 'left', in: CANVAS })
  // Over coder it says where it will go, and draws no line to it.
  expect((await picture(ui)).status()).toBe('place planner beside coder')
  expect((await picture(ui)).ch(28, 4)).not.toBe('→')
  await ui.pointer({ type: 'up', x: 30, y: 4, button: 'left', in: CANVAS })
  await w.clock.settle()
  const g = w.saved()
  expect(edgesOf(g)).toEqual([])
  // It moved, near where it was let go, and not onto the planet under it.
  const planner = g.nodes.find(n => n.id === 'n1')!
  const coder = g.nodes.find(n => n.id === 'n2')!
  expect([planner.x, planner.y]).not.toEqual([6, 3])
  // Clear of it by the gap (2 columns, 1 row), not only not touching it.
  expect(clash(footprint(planner), footprint(coder))).toBe(false)
  expect(Math.abs(planner.x - 30)).toBeLessThan(25)
  expect((await picture(ui)).status()).toBe('moved planner')
  await ui.unmount()
})

test('4b. a line is still drawn from the port, with Alt, and by dropping a line on a planet; never by a body drag, from either planet', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  // From the port: the line follows, and release connects.
  await drag(ui, [8, 4], [20, 4], [30, 4])
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2'])
  // Alt on the body draws a line as the port does.
  await ui.pointer({ type: 'down', x: 30, y: 3, alt: true, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 4, alt: true, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('connect coder → ?')
  await ui.pointer({ type: 'move', x: 6, y: 3, alt: true, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('connect coder → planner')
  await ui.pointer({ type: 'up', x: 6, y: 3, alt: true, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2', 'n2>n1'])
  // A body drag of coder over planner, back and forth, adds no line and no loop.
  await drag(ui, [31, 3], [20, 8], [6, 3])
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2', 'n2>n1'])
  expect(w.saved().nodes.find(n => n.id === 'n2')!.x).not.toBe(30)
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
  await stockIs(ui, 'bk-sync', 'Sync now')
  await ui.press({ key: 'bk-sync' })
  await w.clock.settle()
  expect(w.asked.some(r => r.op === 'blocks-read' && r.flow === 'flow-1')).toBe(true)
  expect((await ui.find({ type: 'Button', key: 'bk-init' }))?.props.label).toBe('Start from the drawing')
  await stockIs(ui, 'bk-init', 'Start from the drawing')
  await stockIs(ui, 'bk-save', 'Save blocks')
  // A palette row of buttons adds a step, each kind named with what it does; there is no JSON field until asked for.
  expect(await ui.find({ type: 'Select', key: 'bk-add' })).toBeUndefined()
  const kinds = ['agent', 'judge', 'check', 'branch', 'parallel', 'for_each', 'escalate', 'call']
  for (const kind of kinds) expect(await ui.find({ type: 'Button', key: `bk-add-${kind}` }), kind).toBeDefined()
  // The palette's order is the kinds' order, each an app Button under its own key.
  expect(keysUnder(await boxOf(ui, 'bk-blocks')).filter(key => /^bk-add-[a-z_]+$/.test(key))).toEqual(kinds.map(kind => `bk-add-${kind}`))
  expect((await ui.find({ type: 'Button', key: 'bk-add-check' }))?.props.label).toBe('Check · a command that must pass')
  expect(await ui.find({ type: 'Input', key: 'bk-json-flow-1' })).toBeUndefined()

  // The palette adds a check to the body; its row opens with its command field.
  await ui.press({ key: 'bk-add-check' })
  await w.clock.settle()
  expect((await ui.find({ type: 'Button', key: 'bk-open-body.0' }))?.props.label).toBe('▾ ✓ Check')
  // Saving it with no command is refused with agentgraph's reason, and nothing is saved.
  await ui.press({ key: 'bk-save' })
  await w.clock.settle()
  expect(w.blocks.has('flow-1')).toBe(false)
  expect(await ui.find({ type: 'Text', text: /command must be a command/ })).toBeDefined()
  await ui.input({ key: 'bk-command-body.0', text: 'npm test' })
  // An If / else after it, and an agent into its then: the palette's target is that sequence.
  await ui.press({ key: 'bk-add-branch' })
  await w.clock.settle()
  await ui.select({ key: 'bk-target', value: '["body",1,"then"]' })
  await ui.press({ key: 'bk-add-agent' })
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
  // An edit that is not saved offers Discard edits, and pressing it drops the edit.
  expect(await ui.find({ type: 'Button', key: 'bk-discard' })).toBeUndefined()
  await ui.input({ key: 'bk-json-flow-1', text: '{', kind: 'submit' })
  await stockIs(ui, 'bk-discard', 'Discard edits')
  await ui.press({ key: 'bk-discard' })
  expect(await ui.find({ type: 'Button', key: 'bk-discard' })).toBeUndefined()

  // Run blocks with a goal: started on its flow, and its run listed, opened step by step.
  expect(w.asked.some(r => r.op === 'blocks-start')).toBe(false)
  await ui.input({ key: 'bk-goal', text: 'Ship it.', kind: 'change' })
  await stockIs(ui, 'bk-start', 'Run blocks')
  await ui.press({ key: 'bk-start' })
  await w.clock.settle()
  expect(w.asked.find(r => r.op === 'blocks-start')).toMatchObject({ flow: 'flow-1', goal: 'Ship it.', cwd: PROJECT })
  expect(await ui.find({ type: 'Button', key: 'bk-open-run-b1' })).toBeDefined()
  await stockIs(ui, 'bk-cancel-b1', 'Cancel')
  await stockIs(ui, 'bk-refresh-b1', 'Refresh')
  await stockIs(ui, 'bk-remove', 'Remove blocks')
  await ui.press({ key: 'bk-remove' })
  await w.clock.settle()
  expect(w.blocks.has('flow-1')).toBe(false)
  await ui.unmount()
})

/** The Box or Button with this key in the pane, and the text under an element. */
const boxOf = async (ui: Awaited<ReturnType<typeof pane>>, key: string) => ui.find({ type: 'Box', key })
/** Asserts one of the app's own Buttons as it is: these words, no colour or look of its own, nothing drawn round it. */
const stockIs = async (ui: Awaited<ReturnType<typeof pane>>, key: string, label: string) => {
  const button = await ui.find({ type: 'Button', key })
  expect(button, `no button ${key}`).toBeDefined()
  expect(button!.props.label).toBe(label)
  for (const look of ['plain', 'color', 'backgroundColor', 'borderColor', 'borderStyle', 'variant']) expect(button!.props[look], `${key} has ${look}`).toBeUndefined()
  expect(await boxOf(ui, `${key}-block`), `${key} is drawn in a block`).toBeUndefined()
}
const kidsIn = (n: object): unknown[] => {
  const o = n as { props?: { children?: unknown }; children?: unknown }
  const kids = Array.isArray(o.children) ? o.children : Array.isArray(o.props?.children) ? o.props!.children : o.props?.children !== undefined ? [o.props.children] : []
  return (kids as unknown[]).flat(9)
}
const keysUnder = (n: unknown, out: string[] = []): string[] => {
  if (n === null || typeof n !== 'object') return out
  const key = (n as { props?: { key?: unknown } }).props?.key
  if (key !== undefined) out.push(String(key))
  for (const c of kidsIn(n)) keysUnder(c, out)
  return out
}
const textOf = (n: unknown): string => (typeof n === 'string' ? n : typeof n === 'number' ? String(n) : n !== null && typeof n === 'object' ? kidsIn(n).map(textOf).join('') : '')

/** Every fill or border set on an element under this one, as `key look`: a plain form has none. */
const looksUnder = (n: unknown, out: string[] = []): string[] => {
  if (n === null || typeof n !== 'object') return out
  const o = n as { type?: string; props?: Record<string, unknown> }
  for (const look of ['backgroundColor', 'borderColor', 'borderStyle']) if (o.props?.[look] !== undefined) out.push(`${String(o.props.key ?? o.type)} ${look}`)
  for (const c of kidsIn(n)) looksUnder(c, out)
  return out
}
/** The kids of an element that are elements, in order. */
const elsIn = (n: unknown) => kidsIn(n as object).filter((x): x is { type?: string; props: Record<string, unknown> } => x !== null && typeof x === 'object')

test('17b. blocks are plain rows: each step a line that opens it, the steps an if / else, for each or escalate holds listed under it by a muted label, nothing coloured, and the palette adds the same JSON as before', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }, { id: 'e2', from: 'n2', to: 'n1' }]))
  const ui = await pane($, w)
  const badge = (await picture(ui)).line(4).indexOf('↻ 1')
  await click(ui, badge + 1, 4)
  await w.clock.settle()
  await askDetails(ui, w)
  await ui.press({ key: 'bk-show' })
  await w.clock.settle()
  if (await ui.find({ type: 'Button', key: 'bk-sync' })) {
    await ui.press({ key: 'bk-sync' })
    await w.clock.settle()
  }
  // The palette: one of the app's own Buttons per kind, showing its mark and name, named with what it adds.
  const marks: Record<string, string> = { agent: '◆ Agent', judge: '⚖ Judge', check: '✓ Check', branch: '⑂ If / else', parallel: '⇉ At once', for_each: '∀ For each', escalate: '⇡ Escalate', call: '↪ Call a flow' }
  for (const [kind, shown] of Object.entries(marks)) {
    const button = await ui.find({ type: 'Button', key: `bk-add-${kind}` })
    expect(textOf(button), kind).toBe(shown)
    expect(String(button?.props.label).startsWith(`${shown.slice(2)} · `), kind).toBe(true)
  }
  await stockIs(ui, 'bk-add-agent', 'Agent · one agent takes a turn')
  await stockIs(ui, 'bk-add-escalate', 'Escalate · stronger steps on later attempts')
  // Started from the drawing, the repeat is a section of two settings, each with its label above it.
  await ui.press({ key: 'bk-init' })
  await w.clock.settle()
  expect(keysUnder(await boxOf(ui, 'bk-repeat'))).toEqual(['bk-repeat', 'bk-attempts-field', 'bk-attempts', 'bk-until-field', 'bk-until'])
  for (const [key, label] of [['bk-attempts', 'Times, at most'], ['bk-until', 'Until']]) {
    const [above, field] = elsIn(await boxOf(ui, `${key}-field`))
    expect(above?.type, key).toBe('Text')
    expect(above?.props).toMatchObject({ size: 'caption', dimColor: true })
    expect(textOf(above)).toBe(label)
    expect(field?.props.key).toBe(key)
    expect(field?.props.label).toBeUndefined()
  }
  // Its steps are rows: the drawing's worker (an agent) and judge, each a line that opens it, then what it does, muted.
  expect(keysUnder(await boxOf(ui, 'bk-tree')).filter(k => k.startsWith('bk-row-'))).toEqual(['bk-row-body.0', 'bk-row-body.1'])
  const [opens, what] = elsIn(await boxOf(ui, 'bk-head-body.0'))
  expect(opens?.props).toMatchObject({ key: 'bk-open-body.0', label: '▸ ◆ Agent' })
  expect(what?.props.dimColor).toBe(true)
  expect(textOf(what)).toMatch(/^planner: /)
  expect((await ui.find({ type: 'Button', key: 'bk-open-body.1' }))?.props.label).toBe('▸ ⚖ Judge')
  // A for each, then an agent into it: the agent is listed under it, indented.
  await ui.press({ key: 'bk-add-for_each' })
  await w.clock.settle()
  await ui.select({ key: 'bk-target', value: '["body",2,"body"]' })
  await ui.press({ key: 'bk-add-agent' })
  await w.clock.settle()
  expect((await boxOf(ui, 'bk-in-body.2.body'))?.props.paddingLeft).toBe(2)
  expect(keysUnder(await boxOf(ui, 'bk-row-body.2'))).toEqual(expect.arrayContaining(['bk-open-body.2', 'bk-in-body.2.body', 'bk-row-body.2.body.0', 'bk-open-body.2.body.0']))
  // An if / else on the main steps: its then and its else, each under a muted label; an empty one says so.
  await ui.select({ key: 'bk-target', value: '["body"]' })
  await ui.press({ key: 'bk-add-branch' })
  await w.clock.settle()
  for (const [mouth, label] of [['then', 'Then'], ['else', 'Else']]) {
    const [above, empty] = elsIn(await boxOf(ui, `bk-in-body.3.${mouth}`))
    expect(above?.props).toMatchObject({ size: 'caption', dimColor: true })
    expect(textOf(above)).toBe(label)
    expect(textOf(empty)).toBe('Nothing here yet')
  }
  // Its then holds an escalate, whose rungs are listed under it the same way.
  await ui.select({ key: 'bk-target', value: '["body",3,"then"]' })
  await ui.press({ key: 'bk-add-escalate' })
  await w.clock.settle()
  expect(keysUnder(await boxOf(ui, 'bk-in-body.3.then'))).toContain('bk-row-body.3.then.0')
  expect(textOf(elsIn(await boxOf(ui, 'bk-in-body.3.then.0.ladder.0.body'))[0])).toBe('From attempt 1')
  expect(textOf(elsIn(await boxOf(ui, 'bk-in-body.3.then.0.ladder.1.body'))[0])).toBe('From attempt 3')
  // Nothing in the blocks is filled, bordered or drawn as a block, a slot or a C.
  const bk = await boxOf(ui, 'bk')
  expect(looksUnder(bk)).toEqual([])
  expect(keysUnder(bk).filter(k => /^bk-(c|block)-|-(block|slot|top|arm|foot|inner|bar|cap|hat)$|-(arm|inner|bar)-/.test(k))).toEqual([])
  // The same JSON as the menu used to add.
  await ui.press({ key: 'bk-save' })
  await w.clock.settle()
  const saved = w.blocks.get('flow-1')!.body as Req[]
  expect(saved.slice(2)).toEqual([
    { kind: 'for_each', items: ['first'], as: 'item', body: [{ kind: 'agent', agent: 'planner', task: 'Work toward the goal: {goal}' }] },
    { kind: 'branch', if: { last: 'fail' }, then: [{ kind: 'escalate', ladder: [{ after: 0, body: [] }, { after: 2, body: [] }] }], else: [] },
  ])
  await ui.unmount()
})

test('17c. blocks, differential: the same edits made by pressing the editor and by a plain model of them on a JSON document save the same blocks', async ($, on) => {
  const w = world(on, twoAgents([{ id: 'e1', from: 'n1', to: 'n2' }, { id: 'e2', from: 'n2', to: 'n1' }]))
  const ui = await pane($, w)
  const badge = (await picture(ui)).line(4).indexOf('↻ 1')
  await click(ui, badge + 1, 4)
  await w.clock.settle()
  await askDetails(ui, w)
  await ui.press({ key: 'bk-show' })
  await w.clock.settle()
  if (await ui.find({ type: 'Button', key: 'bk-sync' })) {
    await ui.press({ key: 'bk-sync' })
    await w.clock.settle()
  }
  // The model: a document and the edits, written out plainly, with no editor in them.
  type Doc = { repeat: { attempts: number; until: string }; body: Record<string, unknown>[] }
  const doc: Doc = { repeat: { attempts: 5, until: 'body' }, body: [] }
  const seqAt = (path: (string | number)[]) => path.reduce<unknown>((v, k) => (v as Record<string | number, unknown>)[k], doc) as Record<string, unknown>[]
  const templates: Record<string, () => Record<string, unknown>> = {
    agent: () => ({ kind: 'agent', agent: 'planner', task: 'Work toward the goal: {goal}' }),
    judge: () => ({ kind: 'agent', agent: 'planner', task: 'Judge the work against the goal from the files themselves.', verdict: true, session: 'fresh' }),
    check: () => ({ kind: 'check', command: '' }),
    branch: () => ({ kind: 'branch', if: { last: 'fail' }, then: [], else: [] }),
    parallel: () => ({ kind: 'parallel', join: 'all', lanes: [[], []] }),
    for_each: () => ({ kind: 'for_each', items: ['first'], as: 'item', body: [] }),
  }
  const addTo = async (kind: string, into: (string | number)[]) => {
    // The choice of where it goes is drawn once a step has a mouth to hold steps.
    if (await ui.find({ type: 'Select', key: 'bk-target' })) await ui.select({ key: 'bk-target', value: JSON.stringify(into) })
    await ui.press({ key: `bk-add-${kind}` })
    await w.clock.settle()
    seqAt(into).push(templates[kind]!())
  }
  const saved = async () => {
    await ui.press({ key: 'bk-save' })
    await w.clock.settle()
    const sent = [...w.asked].reverse().find(r => r.op === 'blocks-save')!.blocks as Doc
    return { repeat: sent.repeat, body: sent.body }
  }
  // First stretch: a check with its command, a judge, lanes at once, an if / else with an agent in its then; a step up, a step down.
  await addTo('check', ['body'])
  await ui.input({ key: 'bk-command-body.0', text: 'npm test' })
  seqAt(['body'])[0]!.command = 'npm test'
  await addTo('judge', ['body'])
  await addTo('parallel', ['body'])
  await addTo('branch', ['body'])
  await addTo('agent', ['body', 3, 'then'])
  await ui.press({ key: 'bk-open-body.1' })
  await ui.press({ key: 'bk-up-body.1' })
  await w.clock.settle()
  doc.body.splice(0, 2, doc.body[1]!, doc.body[0]!)
  await ui.press({ key: 'bk-down-body.0' })
  await w.clock.settle()
  doc.body.splice(0, 2, doc.body[1]!, doc.body[0]!)
  expect(await saved()).toEqual(doc)
  // Second stretch: the lanes step is removed, a for each is added with an agent in it, and that agent is another one.
  await ui.press({ key: 'bk-open-body.2' })
  await ui.press({ key: 'bk-del-body.2' })
  await w.clock.settle()
  doc.body.splice(2, 1)
  await addTo('for_each', ['body'])
  await addTo('agent', ['body', 3, 'body'])
  await ui.select({ key: 'bk-agent-body.3.body.0', value: 'coder' })
  await w.clock.settle()
  seqAt(['body', 3, 'body'])[0]!.agent = 'coder'
  expect(await saved()).toEqual(doc)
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
  // the graph tool, and the verifier loop's own wait tool (deferred, tested with the loop)
  expect(w.tools.map(t => [t.name, t.isDeferred])).toEqual([['graph', false], ['verifier_wait', true]])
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
  expect((await ui.find({ type: 'Button', key: 'add-all' }))?.props.label).toBe('Your whole setup')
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
  expect(await ui.find({ type: 'Text', text: 'Chat' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Fix the login' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● Working' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Now: editing login.tsx' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Started by this chat · started / })).toBeDefined()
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

test('16a. on the desktop the pane is opened on agentgraph\'s ground, so no other colour shows round it; elsewhere on the app\'s own', async ($, on) => {
  on('session.surfaces', () => ({ value: ['desktop'] }) as never)
  const w = world(on, machine())
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  expect(w.opened).toEqual([{ id: 'agentgraph', title: 'Agent graph', columns: 120, backgroundColor: '#131111' }])
})

test('16. the "Agent graph" button above the prompt opens the pane with focus; so does /agentgraph', async ($, on) => {
  const w = world(on, machine())
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  expect(w.opened).toEqual([{ id: 'agentgraph', title: 'Agent graph', columns: 120 }])
  const band = await $.ui.mount({
    plugin: 'agentgraph-panel',
    component: 'AbovePrompt',
    surface: 'desktop',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
  })
  expect((await band.find({ type: 'Button', key: 'open-graph' }))?.props.label).toBe('Agent graph')
  await stockIs(band as unknown as Mounted, 'open-graph', 'Agent graph')
  await band.press({ key: 'open-graph' })
  expect(w.opened.at(-1)).toEqual({ id: 'agentgraph', title: 'Agent graph', columns: 120, focus: true })
  await band.unmount()
})

test('16b. the band above the prompt is one of the app\'s own Buttons, as it is, on an engine that draws pictures too; pressing it opens the pane with focus', async ($, on) => {
  on('session.surfaces', () => ({ value: ['desktop'] }) as never)
  const w = world(on, machine(), false, true)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  const band = await $.ui.mount({
    plugin: 'agentgraph-panel',
    component: 'AbovePrompt',
    surface: 'desktop',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 3, bodyColumns: 80, scroll: { offset: 0, bodyRows: 3 }, view: {} },
  })
  // The band holds that Button and nothing else: no picture, no client, no block or colour round it.
  const tree = (await band.drawn()) as unknown
  const all: { type?: string; props?: Record<string, unknown> }[] = []
  const walk = (n: unknown) => {
    if (n === null || typeof n !== 'object') return
    all.push(n as { type?: string; props?: Record<string, unknown> })
    for (const c of kidsIn(n)) walk(c)
  }
  walk(tree)
  expect(all.filter(n => n.type === 'Button').map(n => n.props?.key)).toEqual(['open-graph'])
  expect(all.filter(n => n.type === 'Svg' || n.type === 'Client')).toEqual([])
  expect(looksUnder(tree)).toEqual([])
  await stockIs(band as unknown as Mounted, 'open-graph', 'Agent graph')
  // Pressing it opens the pane with focus, on agentgraph's ground.
  const before = w.opened.length
  await band.press({ key: 'open-graph' })
  await w.clock.settle()
  expect(w.opened.length).toBe(before + 1)
  expect(w.opened.at(-1)).toEqual({ id: 'agentgraph', title: 'Agent graph', columns: 120, backgroundColor: '#131111', focus: true })
  await band.unmount()
})

// ---------------------------------------------------------------- the sun

test('the sun: a path may end at it, none starts at it, and it stays when picked and deleted', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  // A drag from the sun onto an agent: no line, and the sun is set down beside it.
  await ui.pointer({ type: 'down', x: 38, y: 10, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 20, y: 6, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 6, y: 3, button: 'left', in: CANVAS })
  expect((await picture(ui)).status()).toBe('place Claude Code beside planner')
  await ui.pointer({ type: 'up', x: 6, y: 3, button: 'left', in: CANVAS })
  await w.clock.settle()
  // A body drag is only ever a move: the sun is set down beside planner, with no line, and undo puts it back.
  expect(w.saved().edges).toEqual([])
  expect(w.saved().nodes.find(n => n.id === 'hub')).not.toMatchObject({ x: 38, y: 10 })
  // The sun's own footprint (a row more above and below) is clear of planner's by the gap.
  const [hub, planner] = [w.saved().nodes.find(n => n.id === 'hub')!, w.saved().nodes.find(n => n.id === 'n1')!]
  expect(clash(footprint(hub), footprint(planner))).toBe(false)
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'hub')).toMatchObject({ x: 38, y: 10 })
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
  // The overlay's buttons stay at the bottom right, and the status line says so when the graph is too busy to draw whole.
  expect(pic.line(57)).toContain('≡')
  if (fine) expect(pic.line(57)).toContain('too busy to draw it all here')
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
  // The status line is in the scene where the desktop draws one, in the canvas's small type; else in the bottom row.
  expect((await picture(ui, 200, 58)).line(57) + (await sceneOf(ui))).toContain('3D: drag to turn it · D for 2D')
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

type CanvasProps = { graph: Graph; states?: Record<string, string>; active?: string[]; moons?: { id: string; label: string; busy: boolean; a?: number }[]; running: string[]; minis?: Record<string, { label: string; busy: boolean }[]> }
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
  ['councillor-haiku', -6, 17, 'council'],
  ['councillor-haiku-2', 0, 17, 'council'],
  ['councillor-haiku-3', 6, 17, 'council'],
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
  expect(seatOf(g, 'councillor-haiku-2').when).toMatch(/looking for the risk$/)
  // The bench is not on a new graph: it waits to be brought in, or to be started by the main chat.
  for (const [name] of BENCH) expect(g.nodes.some(n => n.agent === name)).toBe(false)
  // No lines, and one team: the council, managed by `council`, whose members answer the same question.
  expect(g.edges).toEqual([])
  expect(g.teams).toEqual([{ id: 'team-council', name: 'council', lead: 't-council', members: ['t-councillor-haiku', 't-councillor-haiku-2', 't-councillor-haiku-3'], text: '', kind: 'council' }])
  // The main chat is the orchestrator, so the sun is the only hub; no two agents share a place.
  expect(g.nodes.filter(n => n.kind === 'hub')).toHaveLength(1)
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  expect((await ui.find({ type: 'Button', key: 'graph' }))?.props.label).toBe('Team')
  expect(await ui.find({ type: 'Text', text: '7 agents' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /this session's team|graph tool|works by it/ })).toBeUndefined()
  // Drawing reads only. The first change saves it as this session's graph, and nowhere else.
  expect(w.files.has(`${GRAPHS}/test.json`)).toBe(false)
  const graph = async (args: Record<string, unknown>) => {
    const got = await $.tool.call({ tool: GRAPH_TOOL, ...args } as never)
    await w.clock.settle()
    return got as { result?: unknown; text?: string; isError?: boolean }
  }
  const set = await graph({ action: 'set', agent: 'oracle', pool: 2, up: 'researcher', when: 'A wrong plan is costly.' })
  expect(String(set.result)).toContain("Set oracle's place in the team")
  expect(seatOf(w.saved(), 'oracle')).toMatchObject({ group: 'decide', pool: 2, up: 'researcher', when: 'A wrong plan is costly.' })
  expect(w.files.has(`${GRAPHS}/last.json`)).toBe(false)
  expect(await graph({ action: 'set', agent: 'oracle', pool: 12 })).toMatchObject({ isError: true, text: expect.stringContaining('whole number from 1 to 9') })
  expect(await graph({ action: 'set', agent: 'oracle', up: 'nobody' })).toMatchObject({ isError: true, text: expect.stringContaining('nobody is not one') })
  expect(await graph({ action: 'set', agent: 'oracle' })).toMatchObject({ isError: true, text: expect.stringContaining('at least one of') })
  expect(String((await graph({ action: 'show' })).result)).toContain("- oracle · opus · the team's agent · group decide · up to 2 at once · hands up to researcher")

  // The same in the agent's sheet: its group, how many at once, who it hands up to, and when to use it.
  const id = seatOf(w.saved(), 'councillor-haiku-2').id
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
  expect(seatOf(w.saved(), 'councillor-haiku-2')).toMatchObject({ group: 'decide', pool: 4, up: 'oracle', when: 'Looks for the risk.' })
  // One at a time and nobody to hand up to take the settings off again.
  await ui.select({ key: 'pool', value: '1' })
  await ui.select({ key: 'up', value: '' })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'councillor-haiku-2').pool).toBeUndefined()
  expect(seatOf(w.saved(), 'councillor-haiku-2').up).toBeUndefined()
  await ui.unmount()
})

test('orchestration: with verifierRounds 0 the policy tells Claude to have the verifier check each pass, and not of an automatic check', { options: { verifierRounds: 0 } }, async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await bringInOf(ui, w, 'verifier')
  const got = await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools: ['Read', 'Edit', 'Bash', 'Agent'], outputStyle: null, traits: [], } as never)
  const text = got.sections.find(x => x.id === TEAM_SECTION)!.text
  expect(text).toContain('- A returned pass is a claim. Read the evidence or rerun the check before you accept it. When a change spans several files or takes more than one quick command to check, have `verifier` check each pass, and send its findings back to the same worker (SendMessage) until it passes.')
  expect(text).not.toContain('is checked by the panel')
  expect(text).not.toContain('do not start `verifier`')
  await ui.unmount()
})

test('orchestration: the graph tool says the panel checks implementer work on its own, and what to do about it', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await bringInOf(ui, w, 'verifier')
  const shown = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  // The policy bullet and the mode sentence agree: the loop checks, Claude starts no verifier for that work and reads the verdict.
  expect(shown).toContain("is checked by the panel's verifier on its own")
  expect(shown).toContain('In this panel a plain Agent call (general-purpose) that asks for a change to code or files runs as agentgraph-panel:implementer, which has no web tools; one for research or a question stays as it is; the report of implementer is held while the panel\'s verifier loop checks it on its own, up to 3 rounds, a FAIL going back to a new pass of the same implementer, and it reaches you with the verdict under it; send coding work as a plain Agent call or to implementer (pass model "opus" for big, cross-module or subtle work) and brief it with the check it must run, do not start a verifier for it yourself, and read the verdict under its report before you accept it.')
  expect(shown).toContain('For any other worker, when a change spans several files')
  expect(shown).not.toContain('so you need not start a verifier')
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
  expect(text).toContain('- `agentgraph-panel:councillor-haiku`, haiku. Use for: A seat on the council')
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
  // Coding work sent to an implementer, or as a plain Agent call, is checked by the panel's loop on its own: Claude starts no verifier for it.
  expect(text).toContain("Coding work sent to implementer, or as a plain Agent call that asks for a change to code or files (which runs as implementer), is checked by the panel's verifier on its own (it starts the verifier after each report, up to 3 rounds, a FAIL going back to the implementer), and its report comes back with the verdict under it: do not start `verifier` for that work yourself, and read the verdict before you accept the report. A plain Agent call for research or a question is no coding work: it is not checked.")
  // One implementer, and what to do for hard work.
  expect(text).toContain('Coding work goes to `implementer`. For big, cross-module or subtle work (a hard bug, numerics, performance, a large refactor) pass model "opus" on the Agent call; for the rest leave the model unset.')
  expect(text).not.toContain('ask `reviewer` once')
  // The council is drawn, so it is in the section; no hand-off or loop is.
  expect(text).toContain('## Drawn between them')
  expect(text).toContain('- Council council: councillor-haiku, councillor-haiku-2, councillor-haiku-3.')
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
  expect(first).toMatch(/\nVerify\n- `agentgraph-panel:verifier`, opus\. Use for: One implementer pass/)
  expect(first).toContain('have `verifier` check each pass')
  // The verifier is on the canvas, yet the check by Claude is for the other workers only: the loop checks the implementers.
  expect(first).toContain("is checked by the panel's verifier on its own")
  expect(first).toContain('For any other worker, when a change spans several files or takes more than one quick command to check, have `verifier` check each pass')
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
  // The sheet offers the five of the bench, each with its group; none of the team on the canvas.
  const offered = ((await ui.find({ type: 'Select', key: 'bring-in' }))?.props.options as { value: string; label: string }[]).map(o => [o.value, o.label])
  expect(offered).toEqual([['', 'Bring in…'], ['oracle-lite', 'oracle-lite · decide'], ['implementer', 'implementer · build'], ['designer', 'designer · build'], ['verifier', 'verifier · verify'], ['reviewer', 'reviewer · verify']])
  await ui.select({ key: 'bring-in', value: 'implementer' })
  await w.clock.settle()
  const sunAt = w.saved().nodes.find(n => n.kind === 'hub')!
  expect(seatOf(w.saved(), 'implementer')).toMatchObject({ x: sunAt.x + 23, y: sunAt.y - 1, kind: 'preset', model: 'sonnet', group: 'build', pool: 3, up: 'oracle' })
  expect(seatOf(w.saved(), 'implementer').when).toMatch(/^Coding work: any change to code or files/)
  // The sheet closes, the agent is no longer offered, and the next one goes to the next spot, left of the sun.
  await bringInOf(ui, w, 'designer')
  expect(seatOf(w.saved(), 'designer')).toMatchObject({ x: sunAt.x - 23, y: sunAt.y - 1, group: 'build' })
  expect(seatOf(w.saved(), 'designer').pool).toBeUndefined()
  await ui.post({ nonce: 'ask00', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  expect(((await ui.find({ type: 'Select', key: 'bring-in' }))?.props.options as { value: string }[]).map(o => o.value)).toEqual(['', 'oracle-lite', 'verifier', 'reviewer'])
  // Each was one undo step.
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.agent === 'designer')).toBe(false)
  expect(w.saved().nodes.some(n => n.agent === 'implementer')).toBe(true)
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.agent === 'implementer')).toBe(false)
  await ui.unmount()
})

test('The team: on a graph with none of it, the button seats the starting team and its council, and leaves the bench off, as one undo step', async ($, on) => {
  const w = world(on, farAgents())
  const ui = await pane($, w)
  await ui.post({ nonce: 'ask1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'add' } }] }, { in: CANVAS })
  await w.clock.settle()
  expect((await ui.find({ type: 'Button', key: 'import' }))?.props.label).toBe('The default team')
  await ui.press({ key: 'import' })
  await w.clock.settle()
  const g = w.saved()
  // planner and coder, and the seven seats; none of the bench, though its files are there.
  expect(agentsOf(g).map(n => n.agent).sort()).toEqual(['coder', 'planner', ...SEATS.map(([name]) => name)].sort())
  const sunAt = g.nodes.find(n => n.kind === 'hub')!
  expect(agentsOf(g).filter(n => n.id.startsWith('t-')).map(n => [n.agent, n.x - sunAt.x, n.y - sunAt.y, n.group])).toEqual(PLACES)
  expect(g.teams).toEqual([{ id: 'team-council', name: 'council', lead: 't-council', members: ['t-councillor-haiku', 't-councillor-haiku-2', 't-councillor-haiku-3'], text: '', kind: 'council' }])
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
  expect(seatOf(g, 'implementer')).toMatchObject({ kind: 'preset', model: 'sonnet', group: 'build', pool: 3, up: 'oracle' })
  expect(seatOf(g, 'verifier')).toMatchObject({ group: 'verify' })
  expect(seatOf(g, 'verifier').when).toMatch(/every round/)
  // The team's seats keep their places by the sun; the bench is round them.
  const sunAt = g.nodes.find(n => n.kind === 'hub')!
  expect(agentsOf(g).filter(n => n.id.startsWith('t-')).map(n => [n.agent, n.x - sunAt.x, n.y - sunAt.y, n.group])).toEqual(PLACES)
  expect(g.teams.map(t => [t.id, t.kind])).toEqual([['team-council', 'council']])
  // 7 seats and 5 of the bench, each with a line to the sun; planner and coder too.
  expect(String(got.result)).toContain('Mapped the setup: 12 agents added')
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  await ui.unmount()
})

// The default implementer is off here: this one is about the helper a plain general-purpose start is.
test('an agent the main chat starts that has a file but is no planet joins beside the sun with its seat settings, and is no undo step', { options: { defaultImplementer: false } }, async ($, on) => {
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
  await spawn('agentgraph-panel:implementer')
  const joined = (await canvasProps(ui)).graph.nodes.find(n => n.id === 's-implementer')
  expect(joined).toMatchObject({ agent: 'implementer', kind: 'preset', model: 'sonnet', x: sunAt.x + 23, y: sunAt.y - 1, group: 'build', pool: 3, up: 'oracle' })
  expect(w.saved().nodes.some(n => n.id === 's-implementer')).toBe(true)
  // The type's last word names it, with or without the plugin's prefix; a second start of it adds nothing; the next one goes to the next spot.
  await spawn('implementer')
  expect((await canvasProps(ui)).graph.nodes.filter(n => n.agent === 'implementer')).toHaveLength(1)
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
  expect(w.saved().nodes.some(n => n.id === 's-implementer')).toBe(true)
  await ui.unmount()
})

test('a new session starts from the team, never from another session\'s graph or a last.json an older version left; that session keeps its planets', async ($, on) => {
  const files = teamFiles()
  const g: Graph = { ...emptyGraph('Earlier'), nodes: [sun(150, 24), node('n1', 'planner', 100, 5), node('s-implementer', 'implementer', 173, 23, 'preset')] as Graph['nodes'] }
  files.set(`${GRAPHS}/last.json`, JSON.stringify(g))
  files.set(`${GRAPHS}/earlier-chat.json`, JSON.stringify(g))
  const w = world(on, files, false, false, 'fresh-chat')
  const ui = await pane($, w)
  expect(agentsOf((await canvasProps(ui)).graph).map(n => n.agent).sort()).toEqual(SEATS.map(([name]) => name).sort())
  // Nothing of it is written until this session changes its graph, and then only to its own file.
  expect(w.files.has(`${GRAPHS}/fresh-chat.json`)).toBe(false)
  await callGraph($, w, { action: 'set', agent: 'oracle', pool: 2 })
  expect(seatOf(w.saved('fresh-chat'), 'oracle')).toMatchObject({ pool: 2 })
  expect(w.files.get(`${GRAPHS}/last.json`)).toBe(JSON.stringify(g))
  expect(w.files.get(`${GRAPHS}/earlier-chat.json`)).toBe(JSON.stringify(g))
  await ui.unmount()
})

/** A saved graph from before there was one implementer: three of them, with lines, a team, a path and a loop between them. */
const oldGraph = () => ({
  ...emptyGraph('Old'),
  nodes: [
    sun(150, 24),
    node('n1', 'planner', 40, 5),
    node('n2', 'coder', 90, 5),
    { ...node('n3', 'impl-openai', 40, 20, 'preset'), group: 'build', pool: 3, up: 'impl-claude', when: 'Engineer work by default: bounded, well-specified tasks with a clear scope and a check to run; a mechanical optimization' },
    { ...node('n4', 'impl-claude', 90, 20, 'preset'), group: 'build', pool: 2, up: 'impl-hard' },
    { ...node('n5', 'impl-hard', 140, 20, 'preset'), group: 'build', up: 'oracle' },
  ],
  edges: [
    { id: 'e1', from: 'n1', to: 'n3', text: 'work' },
    { id: 'e2', from: 'n1', to: 'n4', text: 'bigger work' },
    { id: 'e3', from: 'n3', to: 'n4', text: 'goes up' },
    { id: 'e4', from: 'n5', to: 'n2', text: 'done' },
    { id: 'e5', from: 'n2', to: 'n1', text: '' },
    { id: 'e6', from: 'n3', to: 'n1', text: 'report' },
    { id: 'e7', from: 'n4', to: 'n1', text: 'report too' },
  ],
  loops: { 'e1+e6': { ...DEFAULT_LOOP, check: 'npm test', worker: 'n3' }, 'e2+e7': { ...DEFAULT_LOOP, check: 'duplicate' }, 'e1+e3': { ...DEFAULT_LOOP, check: 'gone' } },
  teams: [{ id: 'tm1', name: 'build', lead: 'n1', members: ['n3', 'n4', 'n5', 'n2'], text: '' }],
  paths: [{ id: 'p1', name: 'work', text: '', nodes: ['n1', 'n4'], command: '' }, { id: 'p2', name: 'back', text: '', nodes: ['n5', 'n2', 'n1'], command: '' }],
})

test('migration: a saved graph with impl-openai, impl-claude and impl-hard loads with one implementer: the first keeps its planet, the others\' lines, loops, paths and team seats move to it', async ($, on) => {
  const files = teamFiles(twoAgents())
  files.set(`${GRAPHS}/test.json`, JSON.stringify(oldGraph()))
  const w = world(on, files)
  const ui = await pane($, w)
  const g = (await canvasProps(ui)).graph
  expect(agentsOf(g).map(n => [n.id, n.agent])).toEqual([['n1', 'planner'], ['n2', 'coder'], ['n3', 'implementer']])
  // The seat is the new one: the old escalation to impl-claude is gone, and an old seat line is replaced.
  expect(g.nodes.find(n => n.id === 'n3')).toMatchObject({ kind: 'preset', group: 'build', pool: 3, up: 'oracle' })
  expect(g.nodes.find(n => n.id === 'n3')!.when).toMatch(/^Coding work: any change/)
  // Lines: a second line between the same two planets and a line from the planet to itself are dropped; the others moved.
  expect(g.edges.map(e => [e.id, e.from, e.to])).toEqual([['e1', 'n1', 'n3'], ['e4', 'n3', 'n2'], ['e5', 'n2', 'n1'], ['e6', 'n3', 'n1']])
  // A loop stays by the lines it holds (one on the same two planets is the same loop; one that lost a line is gone).
  expect(Object.keys(g.loops)).toEqual(['e1+e6'])
  expect(g.loops['e1+e6']).toMatchObject({ worker: 'n3' })
  expect(g.teams.map(t => [t.lead, t.members])).toEqual([['n1', ['n3', 'n2']]])
  expect(g.paths.map(p => [p.id, p.nodes])).toEqual([['p1', ['n1', 'n3']], ['p2', ['n3', 'n2', 'n1']]])
  await ui.unmount()
})

test('migration: a graph with none of the old implementers is returned as it is; a lone old one is renamed with its lines; an implementer already there keeps its planet', () => {
  const plain = { ...emptyGraph('Plain'), nodes: [sun(150, 24), node('n1', 'planner', 40, 5)] }
  expect(migrateImplementers(plain)).toBe(plain)
  expect(migrateImplementers(undefined)).toBeUndefined()
  expect(migrateImplementers({ nodes: 'x' })).toEqual({ nodes: 'x' })
  // A loop's own settings go with it (the canvas is never handed its check, so this is read on the migrated data).
  expect(((migrateImplementers(oldGraph()) as Graph).loops['e1+e6'] as { check: string }).check).toBe('npm test')
  const lone = migrateImplementers({ ...emptyGraph('Lone'), nodes: [sun(150, 24), node('n1', 'impl-hard', 40, 5), node('n2', 'planner', 90, 5)], edges: [{ id: 'e1', from: 'n2', to: 'n1', text: '' }] }) as Graph
  expect(lone.nodes.map(n => [n.id, n.agent])).toEqual([['hub', 'claude-code'], ['n1', 'implementer'], ['n2', 'planner']])
  expect(lone.edges).toHaveLength(1)
  const both = migrateImplementers({ ...emptyGraph('Both'), nodes: [sun(150, 24), node('n1', 'implementer', 40, 5), node('n2', 'impl-openai', 90, 5)], edges: [{ id: 'e1', from: 'n2', to: 'n1', text: '' }, { id: 'e2', from: 'n1', to: 'hub', text: '' }] }) as Graph
  expect(both.nodes.map(n => [n.id, n.agent])).toEqual([['hub', 'claude-code'], ['n1', 'implementer']])
  expect(both.edges.map(e => e.id)).toEqual(['e2'])
  // The one the others' `up` named is the implementer now.
  const up = migrateImplementers({ ...emptyGraph('Up'), nodes: [sun(150, 24), { ...node('n1', 'helper', 40, 5), up: 'impl-claude' }, node('n2', 'impl-claude', 90, 5)] }) as Graph
  expect((up.nodes[1] as { up?: string }).up).toBe('implementer')
})

test('migration: a path through two old implementers collapses to one step on the implementer and survives', () => {
  const g = cleanGraph(migrateImplementers({
    ...emptyGraph('Path'),
    nodes: [sun(150, 24), node('n1', 'impl-openai', 40, 5), node('n2', 'impl-claude', 90, 5), node('v', 'verifier', 140, 5)],
    edges: [{ id: 'e1', from: 'n1', to: 'n2', text: '' }, { id: 'e2', from: 'n2', to: 'v', text: '' }],
    paths: [{ id: 'p1', name: 'Build', text: '', nodes: ['n1', 'n2', 'v'], command: '' }],
  }))
  expect(g.paths.map(p => [p.id, p.nodes])).toEqual([['p1', ['n1', 'v']]])
})

test('migration: a path that repeats one old implementer collapses the repeat too', () => {
  const g = cleanGraph(migrateImplementers({
    ...emptyGraph('Repeat'),
    nodes: [sun(150, 24), node('n1', 'impl-openai', 40, 5), node('n2', 'impl-claude', 90, 5), node('v', 'verifier', 140, 5)],
    edges: [{ id: 'e1', from: 'n1', to: 'n2', text: '' }, { id: 'e2', from: 'n2', to: 'v', text: '' }],
    paths: [{ id: 'p1', name: 'Build', text: '', nodes: ['n2', 'n1', 'n1', 'v'], command: '' }],
  }))
  expect(g.paths.map(p => [p.id, p.nodes])).toEqual([['p1', ['n1', 'v']]])
})

test('migration: a planet that comes back later in a path is kept, only consecutive steps collapse', () => {
  const g = cleanGraph(migrateImplementers({
    ...emptyGraph('Return'),
    nodes: [sun(150, 24), node('n1', 'impl-openai', 40, 5), node('n2', 'impl-claude', 90, 5), node('v', 'verifier', 140, 5)],
    edges: [{ id: 'e1', from: 'n1', to: 'v', text: '' }, { id: 'e2', from: 'v', to: 'n2', text: '' }],
    paths: [{ id: 'p1', name: 'Build', text: '', nodes: ['n1', 'v', 'n2'], command: '' }],
  }))
  expect(g.paths.map(p => [p.id, p.nodes])).toEqual([['p1', ['n1', 'v', 'n1']]])
})

test('migration: a subagent of an old implementer type lights the implementer planet, and is no helper of its own', async ($, on) => {
  const files = teamFiles(twoAgents())
  files.set(`${GRAPHS}/test.json`, JSON.stringify({ ...oldGraph(), loops: {}, teams: [], paths: [] }))
  const w = world(on, files)
  w.loops.push({ id: 'sub-1', type: 'agentgraph-panel:impl-claude', status: 'running', description: 'Work', label: 'impl-claude', startTime: w.clock.now() })
  const ui = await pane($, w)
  const props = await canvasProps(ui)
  expect(props.running).toContain('n3')
  expect(props.graph.nodes.some(n => n.id.startsWith('sub-'))).toBe(false)
  await ui.unmount()
})

test('the session a planet joined in still draws it when it starts again from its own graph file', async ($, on) => {
  const files = teamFiles()
  const g: Graph = { ...emptyGraph('Earlier'), nodes: [sun(150, 24), node('n1', 'planner', 100, 5), node('s-implementer', 'implementer', 173, 23, 'preset')] as Graph['nodes'] }
  files.set(`${GRAPHS}/last.json`, JSON.stringify(g))
  files.set(`${GRAPHS}/earlier-chat.json`, JSON.stringify(g))
  const w = world(on, files, false, false, 'earlier-chat')
  const ui = await pane($, w)
  expect(agentsOf((await canvasProps(ui)).graph).map(n => n.agent)).toEqual(['planner', 'implementer'])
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
  const files = teamFiles()
  files.set(`${CONFIG}/agents/extra-a.md`, agentFile('extra-a', 'Extra.', 'sonnet'))
  files.set(`${CONFIG}/agents/extra-b.md`, agentFile('extra-b', 'Extra.', 'sonnet'))
  const w = world(on, files, false, false, 'parent-1')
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
  // The whole setup on the canvas, 12 of the team and 2 of the person's own: the record keeps the first 12.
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
  const changed = await callGraph($, w, { action: 'team', name: 'council', kind: 'council', manager: 'oracle', agents: ['councillor-haiku', 'councillor-haiku-2'], text: 'Two views.' })
  expect(changed.isError).toBeUndefined()
  expect(String(changed.result)).toContain('Council council: oracle manages councillor-haiku, councillor-haiku-2.')
  expect(w.saved().teams).toEqual([{ id: 'team-council', name: 'council', lead: 't-oracle', members: ['t-councillor-haiku', 't-councillor-haiku-2'], text: 'Two views.', kind: 'council' }])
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
  expect(String(made.result)).toContain('- council council: manager oracle · members councillor-haiku, councillor-haiku-2: Two views.')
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
  expect(at('- council council: manager council · members councillor-haiku, councillor-haiku-2, councillor-haiku-3')).toBeGreaterThan(at('Teams (1):'))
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

test('routing text: a council owned by a VP is given to the VP whole; the main chat combines the answers itself only when it manages the council', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const prompt = (await teamSection($))!.text
  // The Chief of Staff and its VPs.
  expect(prompt).toContain('You are its Chief of Staff, the hub')
  expect(prompt).toContain('The agents below report to you and are your VPs')
  expect(prompt).toContain("- Council council: councillor-haiku, councillor-haiku-2, councillor-haiku-3. Call council, the VP that owns it, with the question: it asks every member alone, has them fight each other's answers to the death (an adversarial critique, never polite agreement) for up to three rounds, and returns one settled view. Do not start the members yourself.")
  // The VP is marked, and so is each seat: who starts it.
  expect(prompt).toMatch(/`agentgraph-panel:council`, opus\. Use for: .*VP: it manages council \(councillor-haiku, councillor-haiku-2, councillor-haiku-3\)\. Give it the whole question or piece of work, never the pieces for its members/)
  expect(prompt).toMatch(/`agentgraph-panel:councillor-haiku`, haiku\. Use for: .* A member of council's team: council starts it, not you\./)
  expect(prompt).not.toMatch(/`agentgraph-panel:oracle`, opus\..*A member of/)
  // The VP's own graph is read with the graph tool, by a VP that is handed this section.
  expect(prompt).toContain('call `graph` with action show and agent set to your own name')
  // The hand-offs are no longer "the agents do not call each other".
  expect(prompt).not.toContain('the agents do not call each other')
  expect(prompt).toContain('a VP drives its own team, and its members never go through you')
  // A council the main chat manages: it asks every member alone and combines the answers itself.
  await callGraph($, w, { action: 'team', name: 'views', kind: 'council', agents: ['explorer', 'researcher', 'oracle'], text: 'Three views of the plan.' })
  const next = (await teamSection($))!.text
  expect(next).toContain("- Council views: explorer, researcher, oracle (Three views of the plan.). Put the same question to every member at the same time, each on its own and without the others' answers, then combine the answers yourself: where they agree, where they differ and why, and one recommendation.")
  await ui.unmount()
})

test('routing text: a workforce owned by a VP is given to the VP whole, and its members split the parts; the main chat splits only when it manages the workforce', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'researcher'] })
  await callGraph($, w, { action: 'team', name: 'solo', kind: 'workforce', agents: ['councillor-haiku-3', 'council'], text: 'Draft and polish.' })
  const text = (await teamSection($))!.text
  expect(text).toContain('- Workforce crew: explorer, researcher. Give the whole piece of work to oracle, the VP that owns it: it plans the split, starts a member on each part at the same time, checks and combines the results, and returns one verified result. Do not start the members yourself.')
  expect(text).toContain('- Workforce solo: councillor-haiku-3, council (Draft and polish.). Plan the split yourself, start a member on each part at the same time, then check and combine the results.')
  // The same lines when the tool shows it.
  const shown = String((await callGraph($, w, { action: 'show' })).result)
  expect(shown).toContain('- Workforce crew: explorer, researcher. Give the whole piece of work to oracle, the VP that owns it')
  await ui.unmount()
})

test('routing text: the Chief of Staff dispatches on return, hands a VP the whole job, and never goes round a VP to its members', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const prompt = (await teamSection($))!.text
  expect(prompt).toContain('- A VP that manages a team owns it: hand the VP the whole question or goal, never the pieces for its members, and do not start its members yourself.')
  expect(prompt).toContain('- Dispatch on return, always: every time a VP or subagent returns, evaluate its result at once and give out the next tasks in the same turn. While a loop (an implement, verify and debug loop, a drawn review or work loop, or a path) or any objective is still open, you MUST dispatch the next step of the loop or the next unlocked task right then: start every step the result unblocks, send failed work back for rework, and dispatch new tasks for gaps or follow-up work it uncovered. Never stop or only report after one return while a loop or objective is open; keep driving the graph until every objective has passed its final check.')
  expect(prompt).toContain('- Delegating is essential for larger work. Never take a large, multi-file or test-and-fix task on in this chat yourself: delegate it, and run its independent lanes in parallel at once.')
  // The rule is a part of how to run work, after the briefing and before the check on a returned pass.
  expect(prompt.indexOf('Dispatch on return, always')).toBeGreaterThan(prompt.indexOf('Brief each agent so it can work alone'))
  expect(prompt.indexOf('Dispatch on return, always')).toBeLessThan(prompt.indexOf('A returned pass is a claim'))
  // With no VP that manages a team, there is no VP rule to follow.
  await callGraph($, w, { action: 'remove', agent: 'council' })
  const none = (await teamSection($))!.text
  expect(none).not.toContain('A VP that manages a team owns it')
  expect(none).toContain('Dispatch on return')
  await ui.unmount()
})

/** The graph tool's answer for show, as the VP `agent` reads it. */
const vpView = async ($: Engine, w: ReturnType<typeof world>, agent: string) => callGraph($, w, { action: 'show', agent })

test('routing text for a VP: only its own team, the rules the Chief of Staff runs by one level down, and nothing outside it', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'researcher'], text: 'Look and read in parallel.' })
  const got = await vpView($, w, 'oracle')
  expect(got.isError).toBeUndefined()
  const text = String(got.result)
  expect(text).toContain('# Agent graph: your team (crew)')
  expect(text).toContain('You are `oracle`, a VP in the agent graph')
  expect(text).toContain('The main chat is the Chief of Staff')
  expect(text).toContain('## Your team')
  expect(text).toContain('- `agentgraph-panel:explorer`, haiku. Use for:')
  expect(text).toContain('- `agentgraph-panel:researcher`, sonnet. Use for:')
  expect(text).toContain('- Workforce crew: explorer, researcher (Look and read in parallel.). Plan the split, start a member on each part at the same time, then check and combine the results.')
  // The same rules, scoped to the team: fan out, dispatch on return, a pass is a claim, one settled result up.
  expect(text).toContain('- Fan out: run independent pieces at the same time')
  expect(text).toContain('- Dispatch on return, always: when a member returns, evaluate the result at once and give out the next tasks in the same turn. While a loop (an implement, verify and debug loop, a drawn review or work loop, or a path) or any part of your brief is still open, you MUST dispatch the next step of the loop or the next unlocked task right then')
  expect(text).toContain('Never stop or only report after one return while anything is open; keep driving the team until your brief is met and its final check has passed.')
  expect(text).toContain('Delegating is essential for larger work: never take a large, multi-file or test-and-fix piece on alone')
  expect(text).toContain('A returned pass is a claim.')
  expect(text).toContain('- Return one settled, verified result to whoever started you')
  expect(text).toContain('never start an agent that is not listed above')
  // Nothing of the rest of the graph: not the other agents, not the council, not the Chief of Staff's own rules.
  for (const outside of ['councillor-haiku', 'councillor-haiku-2', '`agentgraph-panel:council`', 'agentgraph-panel:oracle`', 'Council council']) expect(text).not.toContain(outside)
  expect(text).not.toContain('# Agent graph: the team of this session')
  expect(text).not.toContain('Small work is yours')
  expect(text).not.toContain('Chief of Staff, the hub')
  // The council's VP reads its own: the council loop, its seats, and none of the workforce.
  const council = String((await vpView($, w, 'council')).result)
  expect(council).toContain('# Agent graph: your team (council)')
  expect(council).toContain('- `agentgraph-panel:councillor-haiku`, haiku. Use for:')
  expect(council).toContain('- Council council: councillor-haiku, councillor-haiku-2, councillor-haiku-3. Put the same question to every member at the same time, each on its own (round 1). When the answers are back, read them at once: if they agree, stop. If not, send each member the others\' answers without their names (Seat A, Seat B…) to fight in an adversarial critique, not to review politely')
  for (const outside of ['explorer', 'researcher', 'oracle', 'Workforce crew']) expect(council).not.toContain(outside)
  await ui.unmount()
})

test('routing text for a VP: a sub-VP in its team is given the whole piece, and the members of the sub-VP are never started by the VP above', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  // oracle manages explorer and the council, which manages its three seats: the Chief of Staff, oracle, council, the seats.
  await callGraph($, w, { action: 'team', name: 'board', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'council'] })
  const text = String((await vpView($, w, 'oracle')).result)
  expect(text).toContain('# Agent graph: your team (board)')
  expect(text).toMatch(/- `agentgraph-panel:council`, opus\. Use for: .* Sub-VP: it manages council \(councillor-haiku, councillor-haiku-2, councillor-haiku-3\)\. Give it the whole question or piece of work/)
  expect(text).toContain('- Sub-team council, run by council (a sub-VP of yours): councillor-haiku, councillor-haiku-2, councillor-haiku-3. Call council with the whole piece of work; it runs that team the same way and returns one settled result. Never start those members yourself.')
  expect(text).not.toContain('- `agentgraph-panel:councillor-haiku`')
  expect(text).toContain("never a member of a sub-VP's team (call the sub-VP)")
  // The Chief of Staff sees oracle as the VP of council too: it goes to oracle, which goes to council.
  const top = (await teamSection($))!.text
  expect(top).toMatch(/`agentgraph-panel:council`, opus\. Use for: .*A member of oracle's team: oracle starts it, not you\./)
  // The seats are in the team of the council, and in the sub-graph of oracle, which owns them down the line.
  const g = (await canvasProps(ui)).graph
  const sub = core.subGraphOf(g, 't-oracle')
  expect(sub.members.sort()).toEqual(['t-councillor-haiku', 't-councillor-haiku-2', 't-councillor-haiku-3', 't-council', 't-explorer'].sort())
  expect(sub.subLeads).toEqual(['t-council'])
  await ui.unmount()
})

test('graph tool show for a VP: an agent that manages no team, and one that is not there, are refused', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  expect(await vpView($, w, 'explorer')).toMatchObject({ isError: true, text: expect.stringContaining('explorer manages no team') })
  expect(await vpView($, w, 'nobody')).toMatchObject({ isError: true, text: expect.stringContaining('No agent called nobody on the canvas') })
  await ui.unmount()
})

test('graph tool team: a circle of managers is refused, whether the manager is a member of its own team or reports to one through other teams', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  // council manages the three seats: a seat cannot manage the council, which would make a circle of two.
  const back = await callGraph($, w, { action: 'team', name: 'upside-down', kind: 'workforce', manager: 'councillor-haiku', agents: ['council', 'explorer'] })
  expect(back).toMatchObject({ isError: true, text: expect.stringContaining('a circle of managers is not allowed') })
  expect((await canvasProps(ui)).graph.teams.map(t => t.id)).toEqual(['team-council'])
  // A chain of three: oracle manages council, which manages the seats; a seat managing oracle closes it.
  await callGraph($, w, { action: 'team', name: 'board', kind: 'workforce', manager: 'oracle', agents: ['council'] })
  const loop = await callGraph($, w, { action: 'team', name: 'loop', kind: 'workforce', manager: 'councillor-haiku-2', agents: ['oracle', 'explorer'] })
  expect(loop).toMatchObject({ isError: true, text: expect.stringContaining('a circle of managers is not allowed') })
  expect((await canvasProps(ui)).graph.teams.map(t => t.name)).toEqual(['council', 'board'])
  await ui.unmount()
})

test('team cycles in the graph core: direct, three hops, a change of the same team, and the main chat as manager', () => {
  const base = { ...emptyGraph('T'), nodes: ['a', 'b', 'c', 'd'].map((id, i) => node(id, id, 10 + 10 * i, 5)) }
  const team = (id: string, lead: string, members: string[]) => ({ id, name: id, lead, members, text: '' })
  // a manages b; b managing a is a circle.
  const ab = applyOp(base, { t: 'team', team: team('t1', 'a', ['b']) })
  expect(ab.teams).toHaveLength(1)
  expect(applyOp(ab, { t: 'team', team: team('t2', 'b', ['a']) })).toBe(ab)
  // a manages b, b manages c: c managing a is a circle of three.
  const abc = applyOp(ab, { t: 'team', team: team('t2', 'b', ['c']) })
  expect(abc.teams).toHaveLength(2)
  expect(applyOp(abc, { t: 'team', team: team('t3', 'c', ['a']) })).toBe(abc)
  expect(applyOp(abc, { t: 'team', team: team('t3', 'c', ['d', 'a']) })).toBe(abc)
  // A fourth hop: c manages d, d managing a is a circle of four.
  const abcd = applyOp(abc, { t: 'team', team: team('t3', 'c', ['d']) })
  expect(abcd.teams).toHaveLength(3)
  expect(applyOp(abcd, { t: 'team', team: team('t4', 'd', ['a']) })).toBe(abcd)
  // A manager of a team that is its own member is no team; no circle through the main chat, and a chain with no circle is fine.
  expect(core.teamLoops(abcd.teams, team('x', 'a', ['a']))).toBe(true)
  expect(core.teamLoops(abcd.teams, team('x', core.HUB, ['a', 'b']))).toBe(false)
  expect(core.teamLoops(abcd.teams, team('x', 'a', ['d']))).toBe(false)
  // Changing a team does not make it conflict with its own old self: b manages c, and may manage a if a no longer manages b.
  const swapped = applyOp(abc, { t: 'batch', ops: [{ t: 'unteam', id: 't1' }, { t: 'team', team: team('t2', 'b', ['c', 'a']) }] })
  expect(swapped.teams.map(t => [t.lead, t.members])).toEqual([['b', ['c', 'a']]])
  // A stored graph with a circle loses the team that closes it, and a put does too.
  const stored = cleanGraph({ ...abcd, teams: [...abcd.teams, team('t4', 'd', ['a'])] })
  expect(stored.teams.map(t => t.id)).toEqual(['t1', 't2', 't3'])
  const put = applyOp(abc, { t: 'put', nodes: [], edges: [], loops: {}, teams: [team('t3', 'c', ['a'])] })
  expect(put.teams.map(t => t.id)).toEqual(['t1', 't2'])
})

test('hierarchy helpers: teamLedBy, ownedByVp and subGraphOf over a VP, a sub-VP and a leaf, with what is drawn inside', () => {
  const nodes = ['vp', 'sub', 'leaf1', 'leaf2', 'solo', 'staff'].map((id, i) => node(id, id, 10 + 10 * i, 5))
  const edge = (id: string, from: string, to: string) => ({ id, from, to, text: '' })
  const g: Graph = {
    ...emptyGraph('H'),
    nodes: [core.hubNode(150, 24), ...nodes],
    // vp ↔ sub is a loop inside vp's team; solo → vp crosses its edge; sub → leaf1 is inside; staff → solo is outside.
    edges: [edge('e1', 'vp', 'sub'), edge('e2', 'sub', 'vp'), edge('e3', 'solo', 'vp'), edge('e4', 'sub', 'leaf1'), edge('e5', 'staff', 'solo')],
    teams: [
      { id: 'top', name: 'top', lead: 'vp', members: ['sub', 'leaf1'], text: '', kind: 'workforce' },
      { id: 'low', name: 'low', lead: 'sub', members: ['leaf2'], text: '', kind: 'council' },
      { id: 'mine', name: 'mine', lead: core.HUB, members: ['staff', 'solo'], text: '', kind: 'workforce' },
    ],
    paths: [{ id: 'p1', name: 'in', text: '', nodes: ['vp', 'sub', 'leaf1'], command: '' }, { id: 'p2', name: 'out', text: '', nodes: ['solo', 'vp'], command: '' }],
  }
  expect(core.teamLedBy(g, 'vp')?.id).toBe('top')
  expect(core.teamLedBy(g, 'sub')?.id).toBe('low')
  expect(core.teamLedBy(g, 'leaf1')).toBeUndefined()
  expect(core.teamLedBy(g, core.HUB)).toBeUndefined()
  // Those a VP manages, down the line; the main chat's own team is not a VP's.
  expect([...core.ownedByVp(g)].sort()).toEqual(['leaf1', 'leaf2', 'sub'])
  const top = core.subGraphOf(g, 'vp')
  expect(top.teams.map(t => t.id)).toEqual(['top', 'low'])
  expect(top.members.sort()).toEqual(['leaf1', 'leaf2', 'sub'])
  expect(top.subLeads).toEqual(['sub'])
  expect(top.edges.map(e => e.id).sort()).toEqual(['e1', 'e2', 'e4'])
  expect(top.loops).toHaveLength(1)
  expect(top.paths.map(p => p.id)).toEqual(['p1'])
  // The sub-VP's own view is its team alone.
  const low = core.subGraphOf(g, 'sub')
  expect(low.teams.map(t => t.id)).toEqual(['low'])
  expect(low.members).toEqual(['leaf2'])
  expect(low.subLeads).toEqual([])
  expect(low.edges).toEqual([])
  expect(low.paths).toEqual([])
  // A leaf and the main chat have no team to run.
  expect(core.subGraphOf(g, 'leaf1')).toMatchObject({ teams: [], members: [], edges: [] })
  expect(core.subGraphOf(g, core.HUB).members).toEqual([])
})

test('the pane never says how Claude reads the team, before or after the system prompt took the section; only an agent that can dispatch gets the section', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const sentence = /this session's team|graph tool|works by it|reads it/
  const quiet = async () => {
    expect(await ui.find({ type: 'Text', text: '7 agents' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: sentence })).toBeUndefined()
  }
  await quiet()
  // A prompt that gets no section (an agent that cannot dispatch) does not count.
  expect(await teamSection($, { tools: ['Read', 'Bash'] })).toBeUndefined()
  await callGraph($, w, { action: 'set', agent: 'oracle', pool: 2 })
  await quiet()
  // One that does, does; the pane has nothing to add when it is drawn next.
  expect(await teamSection($)).toBeDefined()
  await callGraph($, w, { action: 'set', agent: 'oracle', pool: 3 })
  await quiet()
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

test('one graph per session: a new session starts from the team, and what it changes is its own', async ($, on) => {
  const files = teamFiles(twoAgents())
  // An earlier session left its graph, and an older version a last.json: neither is read.
  const earlier = files.get(`${GRAPHS}/test.json`)!
  files.delete(`${GRAPHS}/test.json`)
  files.set(`${GRAPHS}/earlier.json`, earlier)
  files.set(`${GRAPHS}/last.json`, earlier)
  const w = world(on, files, false, false, 'New Chat/42')
  const ui = await pane($, w)
  expect(agentsOf((await canvasProps(ui)).graph).map(n => n.agent).sort()).toEqual(SEATS.map(([name]) => name).sort())
  // No list of graphs to pick from: the graph in the pane is the session's.
  expect(await ui.find({ type: 'Select', key: 'graph' })).toBeUndefined()
  expect(w.files.has(`${GRAPHS}/new-chat-42.json`)).toBe(false)
  await callGraph($, w, { action: 'set', agent: 'oracle', pool: 2 })
  // Saved under this session's id; the earlier session's graph and the old last.json are as they were.
  expect(seatOf(w.saved('new-chat-42'), 'oracle')).toMatchObject({ pool: 2 })
  expect(w.files.get(`${GRAPHS}/last.json`)).toBe(earlier)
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
  expect(await ui.find({ type: 'Text', text: 'Side chat' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Check the docs for the login API' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● Working' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'A copy of this chat, working in the background.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'First message' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Check the docs for the login API, please.' })).toBeDefined()
  // A fork a command started has no chat of its own to open: its card shows its work, and goes back to this chat.
  expect(await ui.find({ key: 'open-chat' })).toBeUndefined()
  expect((await ui.find({ key: 'show-work' }))?.props.label).toBe('Show its work')
  await stockIs(ui, 'show-work', 'Show its work')
  await stockIs(ui, 'back-main', 'Back to this chat')
  await ui.press({ key: 'show-work' })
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
  expect(await ui.find({ type: 'Text', text: 'Other side chats' })).toBeDefined()
  expect((await ui.find({ key: 'pick-side-fork-2' }))?.text).toBe('What the retry flag does Finished')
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
  expect(await ui.find({ type: 'Text', text: 'Subagent' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Canvas: mini suns and shrinking' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● Working' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Its task' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Draw the started chats as small suns.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'A copy of this chat, doing one part in the background.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^On the graph while it works and a short while after/ })).toBeDefined()
  await stockIs(ui, 'open-sub-h-1', 'Show its work')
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
  expect(await ui.find({ type: 'Text', text: '● Finished' })).toBeDefined()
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
  expect(await ui.find({ type: 'Text', text: 'Subagent' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'planner 2' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Another planner subagent of this chat, working beside the first one.' })).toBeDefined()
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

test('council seats at work twice over: each extra session of a seat is a small seat of its own in the council\'s senate, busy, with no pool badge; the saved seats stay put', async ($, on) => {
  const w = world(on, teamFiles())
  const at = w.clock.now()
  const ui = await pane($, w)
  const before = (await canvasProps(ui)).graph
  const run = (id: string, type: string, n: number) => ({ id, type, status: 'running', description: '', label: type, startTime: at + n })
  w.loops.push(run('a-1', 'councillor-haiku', 0), run('a-2', 'councillor-haiku', 1), run('a-3', 'councillor-haiku', 2), run('a-4', 'councillor-haiku-2', 3))
  await w.clock.advance(6000)
  await w.clock.settle()
  const props = await canvasProps(ui)
  const g = props.graph
  const twins = g.nodes.filter(n => n.id.startsWith('sub-'))
  expect(twins.map(n => n.id)).toEqual(['sub-a-2', 'sub-a-3'])
  const council = g.teams.find(t => t.id === 'team-council')!
  // Both twins are seats of the council in the drawing, so five seats in all, drawn small and busy, in one senate.
  expect(council.members.length).toBe(5)
  expect(twins.every(n => council.members.includes(n.id) && props.running.includes(n.id))).toBe(true)
  const seats = council.members.map(id => g.nodes.find(n => n.id === id)!)
  const lead = g.nodes.find(n => n.id === council.lead)!
  const off = seats.map(n => ({ x: (n.x - lead.x) * core.CELL_W, y: (n.y - lead.y) * core.CELL_H }))
  off.forEach((a, i) => off.slice(i + 1).forEach(b => expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(2 * core.seatRadius(5) + 2)))
  for (const n of seats) expect(core.nodeRadius(g, n)).toBe(core.seatRadius(5))
  expect(core.isInOrbit(g, council)).toBe(true)
  // Drawing only: the seats the graph saved are where they were when nothing worked.
  expect(w.saved()?.nodes.some(n => n.id.startsWith('sub-')) ?? false).toBe(false)
  expect(before.teams.find(t => t.id === 'team-council')!.members.length).toBe(3)
  await ui.unmount()
})

test('side chats made in the app: a chat forked from this one is a moon of its sun and no planet; its card says what it does, lists the others, and has one button that opens it', async ($, on) => {
  // Pressing Open chat never writes into the prompt box: the panel opens the chat itself.
  const filled: unknown[] = []
  on('prompt.fill', (_, e) => {
    filled.push({ text: (e as { text: string }).text, mode: (e as { mode?: string }).mode })
    return { isFilled: true } as never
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
  // A click on the moon opens its card: what it does, the other side chats, and Open chat.
  await ui.post({ nonce: 't1', sel: { kind: 'node', ids: ['side-cbb000001'] } }, { in: CANVAS })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Side chat' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Side question' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● Working' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Now: Reading README.md' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'A side chat you made from this chat.' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'What does the retry flag do?' })).toBeDefined()
  expect(await ui.findAll({ type: 'Link' })).toHaveLength(0)
  expect((await ui.find({ key: 'open-chat' }))?.props).toMatchObject({ label: 'Open chat' })
  await stockIs(ui, 'open-chat', 'Open chat')
  // The old asks to Claude are gone.
  expect(await ui.find({ key: 'ask-side-cbb000001' })).toBeUndefined()
  expect(await ui.find({ key: 'ask-side-cbb000002' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Other side chats' })).toBeDefined()
  expect((await ui.find({ key: 'pick-side-cbb000002' }))?.text).toBe('Older side chat Idle')
  expect((await ui.find({ key: 'pick-side-ccli-fork-1' }))?.text).toBe('From the terminal Idle')
  // These ids are not an app chat's (local_ and a uuid), so no link is made from them: the note says where the chat is.
  await ui.press({ key: 'open-chat' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: '“Side question” has no id in the app yet, so open it from the sidebar.' })).toBeDefined()
  // One in the list, pressed, is the one shown.
  await ui.press({ key: 'pick-side-cbb000002' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Older side chat' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● Idle, waiting for a reply' })).toBeDefined()
  // The one from a terminal has no id either.
  await ui.press({ key: 'pick-side-ccli-fork-1' })
  await w.clock.settle()
  await ui.press({ key: 'open-chat' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: '“From the terminal” has no id in the app yet, so open it from the sidebar.' })).toBeDefined()
  expect(filled).toEqual([])
  await ui.unmount()
})

// An app chat's id, as the app writes it, so a link and a window call may be made from it.
const UUID_SIDE = '11111111-2222-4333-8444-555555555555'
const UUID_KID = '66666666-7777-4888-8999-aaaaaaaaaaaa'

/** A chat of this session with a side chat of it and a chat it started, both with ids of the app; the app's tools and `open` are stubbed. */
function openRig(on: On, answers: { link?: string | null; beside?: string } = {}) {
  const calls: { tool: string; [k: string]: unknown }[] = []
  const opened: string[][] = []
  const filled: unknown[] = []
  let openExit = 0
  on('prompt.fill', (_, e) => {
    filled.push(e)
    return { isFilled: true } as never
  })
  on('tool.call', { tool: /^mcp__ccd_window__open_session_in$/ }, (_, e) => {
    calls.push(e as never)
    return { result: answers.beside ?? 'Opened it in a split.' } as never
  })
  on('tool.call', { tool: /^mcp__ccd_session_mgmt__get_session$/ }, (_, e) => {
    calls.push(e as never)
    return (answers.link === null ? { isError: true, result: 'not found' } : { result: { id: `local_${UUID_SIDE}`, link: answers.link ?? `claude://claude.ai/epitaxy/local_${UUID_SIDE}?from=get_session` } }) as never
  })
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  openHook = argv => {
    opened.push(argv)
    return argv[0] === 'open' ? openExit : 0
  }
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  const rec = (id: string, more: Record<string, unknown>) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
  w.files.set(`${dir}/parent-1.json`, rec('parent-1', { spawned: [{ title: 'Started chat', brief: 'Started chat as the brief says', at: now - 1_000, ref: `local_${UUID_KID}`, isProposed: false }] }))
  w.files.set(`${dir}/local-${UUID_KID}.json`, rec(`local-${UUID_KID}`, { title: 'Started chat', first: 'Started chat as the brief says', startedAt: now + 1 }))
  w.files.set(`${dir}/local-${UUID_SIDE}.json`, rec(`local-${UUID_SIDE}`, { forkOf: 'parent-1', title: 'Side question', startedAt: now + 2, first: 'What does the retry flag do?' }))
  return { w, calls, opened, filled, failOpen: () => void (openExit = 1) }
}

test('Open chat on a side chat of the app: `open` is given the chat\'s own claude:// link, the card says "Opened", and nothing is written in the prompt box', async ($, on) => {
  const r = openRig(on)
  const ui = await pane($, r.w)
  await r.w.clock.advance(6000)
  await r.w.clock.settle()
  const moon = (await canvasProps(ui)).moons![0]!
  expect(moon.label).toBe('Side question')
  await ui.post({ nonce: 't1', sel: { kind: 'node', ids: [moon.id] } }, { in: CANVAS })
  await r.w.clock.settle()
  await ui.press({ key: 'open-chat' })
  await r.w.clock.settle()
  // The app's session tool was asked for the chat's link, and `open` got it (not a link the panel made up).
  expect(r.calls.map(c => c.tool)).toEqual(['mcp__ccd_session_mgmt__get_session'])
  expect(r.calls[0]).toMatchObject({ session_id: `local_${UUID_SIDE}` })
  expect(r.opened).toEqual([['open', `claude://claude.ai/epitaxy/local_${UUID_SIDE}?from=get_session`]])
  expect(await ui.find({ type: 'Text', text: 'Opened “Side question”.' })).toBeDefined()
  expect(r.filled).toEqual([])
  await ui.unmount()
})

test('Open chat: with no link from the app the chat\'s own address is used; when `open` fails xdg-open is tried', async ($, on) => {
  const r = openRig(on, { link: null })
  const ui = await pane($, r.w)
  await r.w.clock.advance(6000)
  await r.w.clock.settle()
  const moon = (await canvasProps(ui)).moons![0]!
  await ui.post({ nonce: 't1', sel: { kind: 'node', ids: [moon.id] } }, { in: CANVAS })
  await r.w.clock.settle()
  await ui.press({ key: 'open-chat' })
  await r.w.clock.settle()
  expect(r.opened).toEqual([['open', `claude://claude.ai/epitaxy/local_${UUID_SIDE}`]])
  expect(await ui.find({ type: 'Text', text: 'Opened “Side question”.' })).toBeDefined()
  r.opened.length = 0
  r.failOpen()
  await ui.press({ key: 'open-chat' })
  await r.w.clock.settle()
  expect(r.opened.map(a => a[0])).toEqual(['open', 'xdg-open'])
  expect(await ui.find({ type: 'Text', text: 'Opened “Side question”.' })).toBeDefined()
  await ui.unmount()
})

test('the card of a chat this one started: Open chat opens it, and Open beside this one asks the app\'s window tool for it, with no `open` and no prompt text', async ($, on) => {
  const r = openRig(on)
  const ui = await pane($, r.w)
  await r.w.clock.advance(6000)
  await r.w.clock.settle()
  const props = await canvasProps(ui)
  const kid = props.graph.nodes.find(n => n.kind === 'chat')!
  expect(kid.agent).toBe('started-chat')
  await ui.post({ nonce: 't1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: [kid.id] } }, { in: CANVAS })
  await r.w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Chat' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Started chat' })).toBeDefined()
  await stockIs(ui, 'open-chat', 'Open chat')
  await stockIs(ui, 'open-beside', 'Open beside this one')
  expect((await ui.find({ key: 'open-beside' }))?.props).toMatchObject({ label: 'Open beside this one' })
  await ui.press({ key: 'open-beside' })
  await r.w.clock.settle()
  expect(r.calls).toHaveLength(1)
  expect(r.calls[0]).toMatchObject({ tool: 'mcp__ccd_window__open_session_in', session_id: `local_${UUID_KID}` })
  expect(r.opened).toEqual([])
  expect(await ui.find({ type: 'Text', text: '“Started chat” is open beside this chat.' })).toBeDefined()
  expect(r.filled).toEqual([])
  await ui.unmount()
})

test('Open beside this one, where the app refuses to put the chat beside this one: the chat is opened as a chat of its own, and the note says why', async ($, on) => {
  const r2 = openRig(on, { beside: 'Refused: only chats this one started can be opened beside it.' })
  const ui2 = await pane($, r2.w)
  await r2.w.clock.advance(6000)
  await r2.w.clock.settle()
  const kid2 = (await canvasProps(ui2)).graph.nodes.find(n => n.kind === 'chat')!
  await ui2.post({ nonce: 't1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: [kid2.id] } }, { in: CANVAS })
  await r2.w.clock.settle()
  await ui2.press({ key: 'open-beside' })
  await r2.w.clock.settle()
  expect(r2.calls.map(c => c.tool)).toEqual(['mcp__ccd_window__open_session_in', 'mcp__ccd_session_mgmt__get_session'])
  expect(r2.opened).toHaveLength(1)
  expect(r2.filled).toEqual([])
  expect(await ui2.find({ type: 'Text', text: 'Opened “Started chat”. The app puts only the chats this one started beside it.' })).toBeDefined()
  await ui2.unmount()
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

test('nested VPs: a sub-VP circles its VP and its own members circle it, and the pane draws and moves the whole chain as one', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  // oracle manages explorer and the council, which manages its three seats.
  const made = await callGraph($, w, { action: 'team', name: 'board', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'council'] })
  expect(made.isError).toBeUndefined()
  const g = w.saved()
  const board = g.teams.find(t => t.name === 'board')!
  const council = g.teams.find(t => t.id === 'team-council')!
  // Both rings hold: the sub-VP on the ring of the VP, and the seats round the sub-VP where it now sits (a ring squeezed by the
  // edge of the view may be uneven, but its seats stay within reach of their manager).
  expect(core.isInOrbit(g, board)).toBe(true)
  const seats = core.orbitOf(g, council)!
  expect(seats.min).toBeGreaterThan(core.orbitR(3) * 0.6)
  expect(seats.max).toBeLessThan(core.orbitR(3) * 1.8)
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  // The canvas is given the same graph, and the VP moves with everyone under it, down the line.
  const drawn = (await canvasProps(ui)).graph
  expect(core.isInOrbit(drawn, drawn.teams.find(t => t.id === board.id)!)).toBe(true)
  expect(core.orbitOf(drawn, drawn.teams.find(t => t.id === council.id)!)!.max).toBeLessThan(core.orbitR(3) * 1.8)
  expect(core.withTeams(drawn, ['t-oracle']).sort()).toEqual(['t-council', 't-councillor-haiku', 't-councillor-haiku-2', 't-councillor-haiku-3', 't-explorer', 't-oracle'])
  // The sun's moves bring no one; the sub-VP brings its seats and not the VP above.
  expect(core.withTeams(drawn, ['hub'])).toEqual(['hub'])
  expect(core.withTeams(drawn, ['t-council']).sort()).toEqual(['t-council', 't-councillor-haiku', 't-councillor-haiku-2', 't-councillor-haiku-3'])
  // One undo takes the team back, and the council is still whole.
  await ui.post({ nonce: 'u1', ops: [{ seq: 1, op: { t: 'undo' } }] }, { in: CANVAS })
  await w.clock.settle()
  expect(w.saved().teams.map(t => t.id)).toEqual(['team-council'])
  await ui.unmount()
})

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
  await callGraph($, w, { action: 'team', name: 'council', kind: 'council', manager: 'council', agents: ['councillor-haiku', 'councillor-haiku-2', 'councillor-haiku-3'], text: 'Three views.' })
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
  await ui.select({ key: 'lead', value: 't-councillor-haiku-2' })
  await w.clock.settle()
  const g = w.saved()
  const team = g.teams.find(t => t.id === 'team-council')!
  expect(team).toMatchObject({ lead: 't-councillor-haiku-2', members: ['t-council', 't-councillor-haiku', 't-councillor-haiku-3'] })
  expect([seatOf(g, 'councillor-haiku-2').x, seatOf(g, 'councillor-haiku-2').y]).toEqual([seatOf(start, 'councillor-haiku-2').x, seatOf(start, 'councillor-haiku-2').y])
  expect(core.isInOrbit(g, team)).toBe(true)
  await ui.unmount()
})

test('orbits: a graph saved before members circled their manager is drawn with them round it, and saved so only at the next change', async ($, on) => {
  const files = teamFiles()
  // The old arc under the council: one member close above it, two far out to the sides.
  const old = {
    ...emptyGraph('Team'),
    nodes: [sun(150, 24), node('c', 'council', 150, 33), node('f', 'councillor-haiku', 129, 40), node('o', 'councillor-haiku-2', 150, 36), node('s', 'councillor-haiku-3', 171, 40)],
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
  await callGraph($, w, { action: 'team', name: 'council', kind: 'council', manager: 'council', agents: ['councillor-haiku', 'councillor-haiku-2', 'councillor-haiku-3'], text: 'Three views.' })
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

test('freeShift: a team is set down whole, every member clear of every other node by the gap and inside the area; with no such place it is null, and the sun has its real footprint', () => {
  const at = (id: string, agent: string, x: number, y: number) => node(id, agent, x, y) as Graph['nodes'][number]
  const lead = at('l', 'planner', 30, 10)
  const mine = [lead, at('a', 'coder', 14, 10), at('b', 'reviewer', 14, 17)]
  const other = at('o', 'builder', 40, 18)
  const g: Graph = { ...emptyGraph('G'), nodes: [...mine, other] }
  const area = { x0: 0, y0: 0, x1: 80, y1: 30 }
  const shift = freeShift(g, mine, 12, 8, area)
  expect(shift).not.toBeNull()
  for (const n of mine) {
    const moved = { ...n, x: n.x + shift!.dx, y: n.y + shift!.dy }
    const f = footprint(moved)
    expect(clash(f, footprint(other))).toBe(false)
    expect(f.x0 >= area.x0 && f.y0 >= area.y0 && f.x1 <= area.x1 && f.y1 <= area.y1).toBe(true)
  }
  // The members went by one step, so the team's shape is the same.
  // A start already free is the shift that is asked for.
  expect(freeShift({ ...g, nodes: mine }, mine, 5, 2, area)).toEqual({ dx: 5, dy: 2 })
  // An area that is exactly the team's own, with a planet in the way of any other place: null.
  const tight = { x0: 7, y0: 10, x1: 38, y1: 22 }
  expect(freeShift({ ...g, nodes: [...mine, at('p', 'blocker', 20, 10)] }, mine, 0, 0, tight)).toBeNull()
  // A team wider than the area never fits.
  expect(freeShift({ ...g, nodes: mine }, mine, 0, 0, { x0: 0, y0: 0, x1: 20, y1: 30 })).toBeNull()
  // The sun's footprint reaches a row further above and below than a planet's: one dropped near the top keeps its gap and stays inside.
  const sun1: Graph['nodes'][number] = { id: 'hub', agent: 'claude-code', x: 30, y: 12, model: 'inherit', kind: 'hub' } as never
  const top = at('t', 'builder', 28, 1)
  const gs: Graph = { ...emptyGraph('S'), nodes: [top, sun1] }
  const up = freeShift(gs, [sun1], 0, -11, area)!
  const landed = { ...sun1, x: sun1.x + up.dx, y: sun1.y + up.dy }
  expect(footprint(landed).y1 - footprint(landed).y0).toBe(7)
  expect(footprint(landed).y0).toBeGreaterThanOrEqual(0)
  expect(clash(footprint(landed), footprint(top))).toBe(false)
  // freeSpot puts the sun's name at the same distance: a spot for it is clear of the planet by the sun's real footprint.
  const spot = freeSpot(gs, 30, 3, 'Claude Code', area, 'hub')
  expect(clash(footprint({ ...sun1, ...spot }), footprint(top))).toBe(false)
  expect(footprint({ ...sun1, ...spot }).y0).toBeGreaterThanOrEqual(area.y0)
})

// ---------------------------------------------------------------- dropped places

/** A chat's record as its file holds it. */
const chatRecord = (now: number, id: string, more: Record<string, unknown> = {}) => JSON.stringify({ v: 1, id, title: '', cwd: PROJECT, startedAt: now, at: now, status: 'idle', first: '', spawned: [], ...more })
const STAR = 'chat-localcc000001'
/**
 * Posts what the canvas would, with a pick changing at each post: the pane is drawn again, as it is when the person
 * picks something, and what is read next is what that drawing holds.
 */
let drops = 0
const drop = async (ui: Mounted, w: ReturnType<typeof world>, data: Record<string, unknown>) => {
  await ui.post({ ...data, sel: { kind: 'node', ids: [drops++ % 2 ? 'n2' : 'n1'] } } as never, { in: CANVAS })
  await w.clock.settle()
}

/** This chat (parent-1) with the one chat it started, a small star; the graph is the two agents'. */
function withStar(on: On, more: Record<string, unknown> = {}) {
  const files = twoAgents()
  files.set(`${GRAPHS}/parent-1.json`, files.get(`${GRAPHS}/test.json`)!)
  const w = world(on, files, false, false, 'parent-1')
  const dir = `${CONFIG}/agentgraph-panel/chats`
  const now = w.clock.now()
  w.files.set(`${dir}/parent-1.json`, chatRecord(now, 'parent-1', { spawned: [{ title: 'Started chat', brief: 'Started chat as the brief says', at: now - 1_000, ref: 'local_cc000001', isProposed: false }], ...more }))
  w.files.set(`${dir}/local-cc000001.json`, chatRecord(now, 'local-cc000001'))
  return { w, dir, now }
}
const starOf = (props: CanvasProps) => props.graph.nodes.find(n => n.id === STAR)!

test('a chat star the person drops stays where it is let go: kept in this chat\'s record, not in the graph, and no undo step', async ($, on) => {
  const { w, dir } = withStar(on)
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  expect(starOf(await canvasProps(ui))).toBeDefined()
  const graphFile = w.files.get(`${GRAPHS}/parent-1.json`)
  await drop(ui, w, { nonce: 't1', ops: [{ seq: 1, op: { t: 'move', to: [{ id: STAR, x: 14, y: 12 }] } }] })
  const props = await canvasProps(ui)
  expect(starOf(props)).toMatchObject({ x: 14, y: 12, kind: 'chat' })
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!).spots).toEqual({ [STAR]: [14, 12] })
  // The graph file is as it was, and an undo takes back nothing and leaves the star where it is.
  expect(w.files.get(`${GRAPHS}/parent-1.json`)).toBe(graphFile)
  await drop(ui, w, { nonce: 't1', ops: [{ seq: 2, op: { t: 'undo' } }] })
  expect(starOf(await canvasProps(ui))).toMatchObject({ x: 14, y: 12 })
  expect(w.files.get(`${GRAPHS}/parent-1.json`)).toBe(graphFile)
  // Drawn again later, as another chat's file changes, it is still there.
  w.files.set(`${dir}/other-9.json`, chatRecord(w.clock.now(), 'other-9', { first: 'Plan the holiday.' }))
  await w.clock.advance(6000)
  await w.clock.settle()
  expect(starOf(await canvasProps(ui))).toMatchObject({ x: 14, y: 12 })
  await ui.unmount()
})

test('a move of a planet and a chat star together: the planet moves as one undo step, the star without one', async ($, on) => {
  const { w, dir } = withStar(on)
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  await drop(ui, w, { nonce: 't2', ops: [{ seq: 1, op: { t: 'move', to: [{ id: 'n1', x: 10, y: 7 }, { id: STAR, x: 20, y: 13 }] } }] })
  let props = await canvasProps(ui)
  expect(props.graph.nodes.find(n => n.id === 'n1')).toMatchObject({ x: 10, y: 7 })
  expect(starOf(props)).toMatchObject({ x: 20, y: 13 })
  expect(w.saved('parent-1').nodes.find(n => n.id === 'n1')).toMatchObject({ x: 10, y: 7 })
  expect(w.saved('parent-1').nodes.some(n => n.id.startsWith('chat-'))).toBe(false)
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!).spots).toEqual({ [STAR]: [20, 13] })
  // One undo takes the planet back; the star stays.
  await drop(ui, w, { nonce: 't2', ops: [{ seq: 2, op: { t: 'undo' } }] })
  props = await canvasProps(ui)
  expect(props.graph.nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 3 })
  expect(starOf(props)).toMatchObject({ x: 20, y: 13 })
  await ui.unmount()
})

test('a helper the person drops stays where it is let go, and is never saved', async ($, on) => {
  const w = world(on, twoAgents())
  const at = w.clock.now()
  const ui = await pane($, w)
  w.loops.push({ id: 'h-1', type: 'general-purpose', status: 'running', description: 'Find the callers', label: 'general-purpose', startTime: at })
  await w.clock.advance(6000)
  await w.clock.settle()
  expect((await canvasProps(ui)).graph.nodes.find(n => n.id === 'sub-h-1')).toBeDefined()
  await drop(ui, w, { nonce: 't3', ops: [{ seq: 1, op: { t: 'move', to: [{ id: 'sub-h-1', x: 12, y: 12 }] } }] })
  expect((await canvasProps(ui)).graph.nodes.find(n => n.id === 'sub-h-1')).toMatchObject({ x: 12, y: 12 })
  // Drawn again by a later message, it has not gone back.
  await drop(ui, w, { nonce: 't3' })
  expect((await canvasProps(ui)).graph.nodes.find(n => n.id === 'sub-h-1')).toMatchObject({ x: 12, y: 12 })
  expect(w.saved()?.nodes.some(n => n.id.startsWith('sub-')) ?? false).toBe(false)
  await ui.unmount()
})

test('the angles the canvas drags moons to come back as their place in the props, and are kept in this chat\'s record', async ($, on) => {
  const { w, dir, now } = withStar(on)
  w.files.set(`${dir}/local-bb000001.json`, chatRecord(now, 'local-bb000001', { forkOf: 'parent-1', title: 'Side question', status: 'running', startedAt: now + 1 }))
  w.files.set(`${dir}/local-bb000002.json`, chatRecord(now, 'local-bb000002', { forkOf: 'parent-1', title: 'Older side chat', startedAt: now + 2 }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  expect((await canvasProps(ui)).moons).toEqual([
    { id: 'side-cbb000001', label: 'Side question', busy: true },
    { id: 'side-cbb000002', label: 'Older side chat', busy: false },
  ])
  // A moon dragged to 1.25 radians; angles that are no angle, ids that are no moon's, and a long id are left out.
  await drop(ui, w, { nonce: 't4', moonAt: { 'side-cbb000001': 1.25, 'side-cbb000002': 99, 'chat-localcc000001': 1, [`side-${'x'.repeat(80)}`]: 1, 'side-cnone': Infinity } })
  expect((await canvasProps(ui)).moons).toEqual([
    { id: 'side-cbb000001', label: 'Side question', busy: true, a: 1.25 },
    { id: 'side-cbb000002', label: 'Older side chat', busy: false },
  ])
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!).spots).toEqual({ 'side-cbb000001': [1.25] })
  // A negative angle is one too, and the same angle again writes nothing more.
  await drop(ui, w, { nonce: 't4', moonAt: { 'side-cbb000002': -3 } })
  expect((await canvasProps(ui)).moons?.find(m => m.id === 'side-cbb000002')).toMatchObject({ a: -3 })
  expect(JSON.parse(w.files.get(`${dir}/parent-1.json`)!).spots).toEqual({ 'side-cbb000001': [1.25], 'side-cbb000002': [-3] })
  const wrote = w.files.get(`${dir}/parent-1.json`)
  await drop(ui, w, { nonce: 't4', moonAt: { 'side-cbb000002': -3 } })
  expect(w.files.get(`${dir}/parent-1.json`)).toBe(wrote)
  expect(w.saved('parent-1').nodes.some(n => n.id.startsWith('side-'))).toBe(false)
  await ui.unmount()
})

test('a chat started by a chat star the person moved is placed from the star\'s new spot', async ($, on) => {
  const { w, dir, now } = withStar(on)
  w.files.set(`${dir}/local-cc000001.json`, chatRecord(now, 'local-cc000001', { spawned: [{ title: 'Grandchild chat', brief: 'Write the grandchild brief for the test.', at: now - 500, ref: '', isProposed: false }] }))
  w.files.set(`${dir}/local-dd000001.json`, chatRecord(now, 'local-dd000001', { first: 'Write the grandchild brief for the test.', startedAt: now + 100 }))
  const ui = await pane($, w)
  await w.clock.advance(6000)
  await w.clock.settle()
  const kid = (props: CanvasProps) => props.graph.nodes.find(n => n.kind === 'chat' && n.agent === 'grandchild-chat')!
  const before = await canvasProps(ui)
  expect(kid(before)).toBeDefined()
  expect(kid(before).y - starOf(before).y).toBeGreaterThan(0)
  await drop(ui, w, { nonce: 't5', ops: [{ seq: 1, op: { t: 'move', to: [{ id: STAR, x: 90, y: 30 }] } }] })
  const after = await canvasProps(ui)
  expect(starOf(after)).toMatchObject({ x: 90, y: 30 })
  expect(Math.abs(kid(after).x - 90)).toBeLessThanOrEqual(12)
  expect(kid(after).y - 30).toBeGreaterThanOrEqual(5)
  expect(kid(after).y - 30).toBeLessThanOrEqual(15)
  expect(after.graph.edges.some(e => e.from === STAR && e.to === kid(after).id)).toBe(true)
  await ui.unmount()
})

test('chatLayer puts a chat at the spot it is given, by free space, and only for a spot of two numbers', () => {
  const g: Graph = { ...emptyGraph('G'), nodes: [sun(150, 24), node('n1', 'planner', 60, 40)] as Graph['nodes'] }
  const rec = (id: string, more: Partial<ChatRec> = {}): ChatRec => ({ v: 1, id, title: '', cwd: PROJECT, startedAt: 1000, at: 1000, status: 'idle', first: '', spawned: [], ...more })
  const every = [rec('me-1', { spawned: [{ title: 'Started chat', brief: 'Started chat as the brief says', at: 900, ref: 'local_cc000001', isProposed: false }] }), rec('local-cc000001')]
  const starAt = (spots?: Record<string, number[]>) => chatLayer(g, every, 'me-1', 2000, spots).nodes.find(n => n.id === STAR)!
  const home = starAt()
  expect(home).toMatchObject({ kind: 'chat', agent: 'started-chat' })
  expect(starAt({})).toEqual(home)
  expect(starAt({ [STAR]: [100, 50] })).toMatchObject({ x: 100, y: 50 })
  // A spot of one number is a moon's, and one for another chat is nothing to it.
  expect(starAt({ [STAR]: [1.5] })).toEqual(home)
  expect(starAt({ 'chat-else': [100, 50] })).toEqual(home)
  // On another planet's place it takes the free place nearest, as any chat does.
  const near = starAt({ [STAR]: [60, 40] })
  expect(near.x !== 60 || near.y !== 40).toBe(true)
  expect(Math.abs(near.x - 60)).toBeLessThanOrEqual(24)
  expect(Math.abs(near.y - 40)).toBeLessThanOrEqual(12)
})

test('cleanChat keeps the places a chat holds that are sound, and drops the rest', () => {
  const base = { v: 1, id: 'me-1', title: '', cwd: PROJECT, startedAt: 1, at: 1, status: 'idle', first: '', spawned: [] }
  const kept = cleanChat({ ...base, spots: { 'chat-a1': [3, 4], 'side-x': [1.5], 'chat-neg': [-7, 0] } })
  expect(kept?.spots).toEqual({ 'chat-a1': [3, 4], 'side-x': [1.5], 'chat-neg': [-7, 0] })
  const bad = cleanChat({
    ...base,
    spots: {
      'chat-ok': [1, 2],
      'bad key!': [1, 2],
      [`chat-${'k'.repeat(80)}`]: [1, 2],
      'chat-three': [1, 2, 3],
      'chat-none': [],
      'chat-big': [1001, 2],
      'chat-inf': [Infinity, 2],
      'chat-nan': [Number.NaN],
      'chat-text': ['1', 2],
      'chat-str': 'x',
      'chat-null': null,
    },
  })
  expect(bad?.spots).toEqual({ 'chat-ok': [1, 2] })
  // Not a record of places: no field. Past 32, the newest are kept.
  expect(cleanChat({ ...base, spots: [[1, 2]] })).not.toHaveProperty('spots')
  expect(cleanChat({ ...base, spots: 'x' })).not.toHaveProperty('spots')
  expect(cleanChat({ ...base, spots: { 'chat-only': ['a'] } })).not.toHaveProperty('spots')
  expect(cleanChat(base)).not.toHaveProperty('spots')
  const many = cleanChat({ ...base, spots: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`chat-n${i}`, [i, i]])) })
  expect(Object.keys(many!.spots!)).toEqual(Array.from({ length: 32 }, (_, i) => `chat-n${i + 8}`))
  // What it writes it reads back whole.
  expect(cleanChat(JSON.parse(JSON.stringify(kept)))).toEqual(kept)
})

test('promptOf unwraps a message from another chat and drops the notes of agents and tasks', () => {
  expect(promptOf('<cross-session-message from="local_06b09b42-aaaa-bbbb-cccc-000000000001">Please review the plan.</cross-session-message>')).toBe('Please review the plan.')
  expect(promptOf('<agent-message from="x">hidden</agent-message>Do the work.')).toBe('Do the work.')
  expect(promptOf('<task-notification>\n<task-id>1</task-id>\n</task-notification>\nThen this.')).toBe('Then this.')
  // A block cut off without its closing tag goes with all that follows it.
  expect(promptOf('Real words. <agent-message from="x">cut off here')).toBe('Real words.')
  expect(promptOf('<task-notification>\n<task-id>1</task-id>')).toBe('')
  expect(promptOf('<agent-message fr')).toBe('')
})

test('cleanChat derives the chats a chat talks with from its first message, and reads them back whole', () => {
  const base = { v: 1, id: 'me-1', title: '', cwd: PROJECT, startedAt: 1, at: 1, status: 'idle', first: '', spawned: [] }
  const from = cleanChat({ ...base, first: '<cross-session-message from="local_06b09b42-aaaa-bbbb-cccc-000000000001">Hello there, chat.</cross-session-message>' })
  expect(from?.talks).toEqual(['local-06b09b42-aaaa-bbbb-cccc-000000000001'])
  expect(from?.first).toBe('Hello there, chat.')
  // Merged with the ones kept, each once, bad ids dropped, the last 16 kept.
  const merged = cleanChat({ ...base, talks: ['local-x1', 'bad id!', 7, 'local-06b09b42-aaaa-bbbb-cccc-000000000001'], first: '<cross-session-message from="local_06b09b42-aaaa-bbbb-cccc-000000000001">Hi</cross-session-message>' })
  expect(merged?.talks).toEqual(['local-x1', 'local-06b09b42-aaaa-bbbb-cccc-000000000001'])
  const many = cleanChat({ ...base, talks: Array.from({ length: 20 }, (_, i) => `local-t${i}`) })
  expect(many?.talks).toEqual(Array.from({ length: 16 }, (_, i) => `local-t${i + 4}`))
  expect(cleanChat(base)).not.toHaveProperty('talks')
  expect(cleanChat({ ...base, talks: [] })).not.toHaveProperty('talks')
  expect(cleanChat(JSON.parse(JSON.stringify(from)))).toEqual(from)
  expect(cleanChat(JSON.parse(JSON.stringify(merged)))).toEqual(merged)
})

test('sameChat matches an id however it is written, against every name a chat has used', () => {
  const rec = (more: Partial<ChatRec>): ChatRec => ({ v: 1, id: 'local-aaaa1111-0000-4000-8000-000000000001', title: '', cwd: PROJECT, startedAt: 1, at: 1, status: 'idle', first: '', spawned: [], ...more })
  const c = rec({ sids: ['bbbb2222-0000-4000-8000-000000000002'], was: ['local-cccc3333-0000-4000-8000-000000000003'] })
  expect(sameChat('local_aaaa1111-0000-4000-8000-000000000001', c)).toBe(true)
  expect(sameChat('local-aaaa1111-0000-4000-8000-000000000001', c)).toBe(true)
  expect(sameChat('LOCAL_AAAA1111-0000-4000-8000-000000000001', c)).toBe(true)
  expect(sameChat('local_bbbb2222-0000-4000-8000-000000000002', c)).toBe(true)
  expect(sameChat('bbbb2222-0000-4000-8000-000000000002', c)).toBe(true)
  expect(sameChat('local_cccc3333-0000-4000-8000-000000000003', c)).toBe(true)
  expect(sameChat('local_dddd4444-0000-4000-8000-000000000004', c)).toBe(false)
  expect(sameChat('', c)).toBe(false)
  expect(sameChat('local_', c)).toBe(false)
})

test('chatLayer links chats that exchanged messages, the earlier one above, and never in a loop or over a start', () => {
  const g: Graph = { ...emptyGraph('G'), nodes: [sun(150, 24)] as Graph['nodes'] }
  const rec = (id: string, more: Partial<ChatRec> = {}): ChatRec => ({ v: 1, id, title: id, cwd: PROJECT, startedAt: 1000, at: 1000, status: 'idle', first: '', spawned: [], ...more })
  const A = 'local-aaaa1111-0000-4000-8000-000000000001'
  const B = 'local-bbbb2222-0000-4000-8000-000000000002'
  const C = 'local-cccc3333-0000-4000-8000-000000000003'
  const edge = (l: ReturnType<typeof chatLayer>, text: string) => l.edges.filter(e => e.text === text)
  // The later chat names the earlier one: this chat (later) hangs under it; the line says so.
  const up = chatLayer(g, [rec(A, { startedAt: 500 }), rec(B, { talks: ['local_aaaa1111-0000-4000-8000-000000000001'] })], B, 2000)
  expect(up.shown.map(x => x.title)).toEqual([A])
  expect(edge(up, 'messages')).toHaveLength(1)
  expect(edge(up, 'started')).toHaveLength(0)
  // The earlier chat names the later one: the earlier is still the parent, seen from either side.
  const rec2 = [rec(A, { startedAt: 500, talks: [B] }), rec(B)]
  const down = chatLayer(g, rec2, A, 2000)
  expect(down.shown.map(x => ({ t: x.title, p: x.parentTitle }))).toEqual([{ t: B, p: 'this chat' }])
  expect(edge(down, 'messages')).toHaveLength(1)
  expect(chatLayer(g, rec2, B, 2000).shown.map(x => x.title)).toEqual([A])
  // Each names the other: one link only, the earlier above, no loop.
  const both = [rec(A, { startedAt: 500, talks: [B] }), rec(B, { talks: [A] })]
  const fromA = chatLayer(g, both, A, 2000)
  expect(fromA.shown.map(x => x.title)).toEqual([B])
  expect(fromA.edges).toHaveLength(1)
  expect(fromA.edges[0]).toMatchObject({ from: 'hub', text: 'messages' })
  const fromB = chatLayer(g, both, B, 2000)
  expect(fromB.shown.map(x => x.title)).toEqual([A])
  expect(fromB.edges.filter(e => e.text === 'messages')).toHaveLength(1)
  // A chat only named in talks, with no record of its own, is not drawn.
  expect(chatLayer(g, [rec(A, { talks: ['local-dddd4444-0000-4000-8000-000000000004'] })], A, 2000).nodes).toEqual([])
  // A chat that a spawn started keeps its parent: the talk with the earlier chat does not take it over.
  const started = [
    rec(A, { startedAt: 400 }),
    rec(B, { startedAt: 500, spawned: [{ title: 'Started by B', brief: 'Brief for the chat that B started.', at: 600, ref: C, isProposed: false }] }),
    rec(C, { startedAt: 700, talks: [A] }),
  ]
  const keep = chatLayer(g, started, C, 2000)
  expect(keep.shown.map(x => x.title)).toEqual([B])
  expect(edge(keep, 'messages')).toHaveLength(0)
  expect(edge(keep, 'started').length).toBeGreaterThan(0)
})

// ---------------------------------------------------------------- the default implementer and the verifier loop

const IMPL = 'agentgraph-panel:implementer'
const VERIFIER = 'agentgraph-panel:verifier'

/**
 * The world for the default implementer: the engine beneath starts each agent with the next id. What a plugin's own
 * `$.agent.spawn` reaches the kit's bottom as is the Agent tool's input (`subagent_type`), and the kit answers it with no
 * agent id: so the loop's rounds are driven by `runVerifierLoop` below, and the hooks here by what the kit does answer.
 */
function spawnRig(on: On, refuse: (type: string) => string | undefined = () => undefined) {
  const w = world(on, teamFiles())
  const started: { id: string; type: string; input: Req }[] = []
  const notices: { tool_use_id: string; text: string | undefined }[] = []
  on('agent.spawn', (_, e) => {
    const input = e as unknown as Req
    const type = String(input.subagentType ?? input.subagent_type)
    const deny = refuse(type)
    if (deny !== undefined) return { deny } as never
    const id = `ag-${started.length + 1}`
    started.push({ id, type, input })
    return { model: 'claude-sonnet-5-5', agentId: id } as never
  })
  on('agent.report', (_, e) => ({ text: e.text }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  on('ui.notice', (_, e) => {
    notices.push(e)
    return { value: undefined } as never
  })
  /** What the model's Agent tool does: a spawn from the engine. */
  const spawn = async ($: Engine, subagentType: string, more: Record<string, unknown> = {}) => {
    const got = await $.agent.spawn({ tool_use_id: 'toolu_1', prompt: 'Add the flag.\nScope: src/a.ts', description: 'Add the flag', subagentType, provider: 'anthropic', parentModel: 'claude-opus-5-5', background: false, ...more } as never)
    await w.clock.settle()
    return got as { agentId?: string; deny?: string }
  }
  const report = async ($: Engine, e: Record<string, unknown>) => {
    const got = await $.agent.report({ parentAgentId: undefined, provider: 'anthropic', status: 'completed', text: 'I added the flag.', ...e } as never)
    await w.clock.settle()
    return got as { text?: string; consumed?: string }
  }
  return { w, started, notices, spawn, report }
}

test('default implementer: a plain Agent call that asks for a change is started as implementer, with a notice under the call; no other kind of spawn is', async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  await r.spawn($, 'general-purpose')
  expect(r.started[0]!.input).toMatchObject({ subagentType: IMPL, prompt: 'Add the flag.\nScope: src/a.ts', description: 'Add the flag', tool_use_id: 'toolu_1' })
  expect(r.notices).toHaveLength(1)
  expect(r.notices[0]).toMatchObject({ tool_use_id: 'toolu_1' })
  expect(r.notices[0]!.text).toMatch(/started as implementer, the default for coding work; a verifier checks its work\. Off: /)
  // A built-in type, a fork, a workflow's agent, a resume, a teammate and an agent no tool call started stay as asked.
  await r.spawn($, 'Explore')
  await r.spawn($, 'general-purpose', { fork: true })
  await r.spawn($, 'general-purpose', { workflow: { runId: 'wf_1', agentIndex: 1 } })
  await r.spawn($, 'general-purpose', { resume: { agentId: 'ag-0' } })
  await r.spawn($, 'general-purpose', { isTeammate: true })
  await r.spawn($, 'general-purpose', { tool_use_id: '' })
  expect(r.started.slice(1).map(s => s.type)).toEqual(['Explore', 'general-purpose', 'general-purpose', 'general-purpose', 'general-purpose', 'general-purpose'])
  expect(r.notices).toHaveLength(1)
})

test('default implementer: only coding spawns are swapped; research, a question and a read-only brief stay plain general-purpose with no notice and no loop', async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  await r.spawn($, 'general-purpose', { description: 'Research caching', prompt: 'Find out how other teams cache API responses and summarize what you find.' })
  await r.spawn($, 'general-purpose', { description: 'Where is X', prompt: 'Read-only: find where parseConfig is defined and report the file and line.' })
  await r.spawn($, 'general-purpose', { description: 'Fix the bug', prompt: 'Fix the off-by-one in src/page.ts; do not edit the tests.' })
  expect(r.started.map(s => s.type)).toEqual(['general-purpose', 'general-purpose', IMPL])
  expect(r.notices).toHaveLength(1)
  // Only the coding one is looped on: a report of the plain helpers is untouched.
  expect((await r.report($, { agentId: 'ag-1', subagentType: 'general-purpose', text: 'Found it.' })).text).toBe('Found it.')
  expect(r.started).toHaveLength(3)
})

test('meterLine: a bare one-line readout of spend, time and active subagents, and nothing when there is nothing to read', () => {
  expect(meterLine({ spent: 1.5, elapsedMs: 185_000 })).toBe('Meter: spent $1.50 · elapsed 3m 05s')
  expect(meterLine({ spent: 0.2, elapsedMs: 42_000, active: 1 })).toBe('Meter: spent $0.20 · elapsed 42s · 1 subagent active')
  expect(meterLine({ elapsedMs: 600_000, active: 3 })).toBe('Meter: elapsed 10m 00s · 3 subagents active')
  expect(meterLine({ spent: 2 })).toBe('Meter: spent $2.00')
  // No telemetry, or telemetry that is not a number: no line at all.
  for (const none of [{}, { spent: 0, elapsedMs: 0, active: 0 }, { spent: -1, elapsedMs: -5, active: -2 }, { spent: NaN, elapsedMs: Infinity, active: NaN }]) expect(meterLine(none)).toBe('')
  // A pure readout: one line, no advice or imperative.
  const line = meterLine({ spent: 3, elapsedMs: 90_000, active: 2 })
  expect(line.includes('\n')).toBe(false)
  expect(line).not.toMatch(/\b(?:must|should|never|always|stop|avoid|limit|budget)\b/i)
})

test('orchestration: the meter is a last section of the system prompt only while something is spent, running or has gone by', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const sections = async () => (await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools: ['Read', 'Edit', 'Bash', 'Agent'], outputStyle: null, traits: [] } as never)).sections
  // At the start there is nothing to read, so the prompt carries the team and no meter.
  expect((await sections()).map(x => x.id)).toEqual(['core', TEAM_SECTION])
  // The mock clock reads 0 here, as when the clock is unavailable: nothing is pinned to it, so the count starts at the first prompt with a time.
  await w.clock.advance(30_000)
  expect((await sections()).map(x => x.id)).toEqual(['core', TEAM_SECTION])
  // A minute and a half after that, the meter reads the whole minute (not the time since 1970 or since the first, clockless prompt), after the team's section.
  await w.clock.advance(90_000)
  const later = await sections()
  expect(later.map(x => x.id)).toEqual(['core', TEAM_SECTION, 'agentgraph-panel:meter'])
  expect(later.at(-1)!.text).toBe('Meter: elapsed 1m 00s')
  await ui.unmount()
})

test('isCodingBrief: briefs that ask for a change are coding, research and read-only ones are not', () => {
  const coding: [string, string][] = [
    ['Fix the login bug', 'Users cannot log in when the email has a plus sign. Fix it in src/auth.ts.'],
    ['Add a flag', 'Add a --dry-run flag to the CLI and cover it with a test.'],
    ['Refactor parser', 'Refactor the parser module so each rule is its own function.'],
    ['Rename helper', 'Rename getUser to loadUser across src/ and update the call sites.'],
    ['Implement retry', 'Implement retry with backoff in the http client.'],
    ['Write tests', 'Write tests for the date helpers in utils/date.ts.'],
    ['Remove dead code', 'Delete the unused exports in lib/index.ts.'],
    ['Make CI green', 'Make the failing tests in tests/api pass.'],
    ['Migrate config', 'Migrate the settings loader from JSON to TOML.'],
    ['Update readme', 'Update the README.md install section for the new flag.'],
    ['Edit the handler', 'Change the handler in server.ts to return 404 for unknown ids.'],
    ['Create a script', 'Create a script that seeds the dev database.'],
    ['Fix and keep tests', 'Fix the bug; do not edit the tests.'],
    ['Investigate then fix', 'Find where the crash comes from, then fix it and rerun the suite.'],
    ['Add retry', 'Add retry to the http client.'],
    ['Rename', 'Rename foo to bar across src.'],
    ['Clean the cache', 'Delete old logs from the cache.'],
    ['', 'Optimize the loop in parser.py so it runs faster'],
    ['', 'Make the parser faster'],
    ['', 'Set the timeout to 30 in config.yaml'],
    ['', 'Turn off the cache by default'],
    ['', 'Bump the version in package.json'],
    ['', 'Convert the tests to pytest'],
    ['', 'Wire up the new endpoint to the router'],
    ['', 'Hook the logger into the request path'],
    ['', 'Add a comment in the header of foo.py'],
    ['', 'Rename variable x to count in utils.py'],
    ['', 'Tune the database query for speed'],
    ['', 'Improve the error messages in cli.py'],
    ['', 'Make the button blue'],
    ['', 'Document the public API in docs/api.md'],
    ['', 'Stop the parser from failing on empty input.'],
    ['', 'Please don\'t hesitate to fix X'],
    ['', 'Edit nothing in src, but add a test file.'],
    ['', 'Update the changelog and let me know.'],
    ['', "Update the user's avatar logic."],
    ['', "Update the team's onboarding doc to add the new step."],
  ]
  const plain: [string, string][] = [
    ['Where is X defined', 'Read-only: find where parseConfig is defined and report the file and line.'],
    ['Research caching', 'Find out how other teams cache API responses and summarize what you find.'],
    ['Explain the flow', 'Explain how a request moves through the router. Do not change any files.'],
    ['Question', 'What does the retry option in the client config default to?'],
    ['Compare libraries', 'Compare zod and valibot for our use and list the tradeoffs.'],
    ['Review the diff', 'Review the changes on this branch and tell me what looks risky. No edits.'],
    ['Search', 'Search the repo for every call to fetchUser and list them with file and line.'],
    ['Look up docs', 'Look up what the docs say about rate limits for the search endpoint.'],
    ['Summarize', 'Summarize the open issues in the tracker. Only report, nothing else.'],
    ['Read logs', 'Read the build log and say which step failed first.'],
    ['Find and edit nothing', 'Find where X is defined. Edit nothing.'],
    ['Find, no edits', 'Find where X is defined; do not edit files.'],
    ['Debug', 'Debug why the server crashes on start.'],
    ['', 'Implement nothing yet; draft the design doc only'],
    ['', 'Do not implement; list the options'],
    ['', 'Fix nothing, explain the crash'],
    ['', 'The fix from yesterday was merged; summarize its effect'],
    ['', 'Review the PR for a bug; do not fix it'],
    ['', 'Give me a fix for this bug, do not apply it'],
    ['', 'Write a design doc for the cache, no code'],
    ['', 'Check whether the config is valid, don\'t fix anything'],
    ['', 'Make a plan for migrating to Postgres; do not implement yet'],
    ['', 'Run the tests and tell me the result, you may not write any files'],
    ['', 'Should we fix the flaky test? Give me your opinion.'],
    ['', 'What is the timeout set to in config.yaml?'],
    ['', 'Do not change any files. Look into why tests fail and update me.'],
    ['', "Don't edit any code. Find out why the build is slow and update us."],
    ['', 'Update me on the progress.'],
    ['', 'Look into why the build is slow and update the team.'],
    ['', ''],
  ]
  for (const [d, p] of coding) expect([d, p, isCodingBrief(d, p)]).toEqual([d, p, true])
  for (const [d, p] of plain) expect([d, p, isCodingBrief(d, p)]).toEqual([d, p, false])
  expect(isCodingBrief(undefined, undefined)).toBe(false)
})

test('default implementer: a spawn another plugin makes is left as asked', { plugins: [{ name: 'lab', register: on => { on('tool.call', { tool: /^mcp__lab__spawn$/ }, async $ => { await $.agent.spawn({ prompt: 'Lab work.', description: 'lab', subagentType: 'general-purpose' }); return { result: 'ok' } }) } }] }, async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'mcp__lab__spawn' } as never)
  await r.w.clock.settle()
  expect(r.started).toHaveLength(1)
  expect(r.started[0]!.input.subagent_type).toBe('general-purpose')
  expect(r.notices).toEqual([])
})

test('default implementer: switched off, a plain Agent call stays general-purpose, and the pane says so', { options: { defaultImplementer: false, verifierRounds: 0 } }, async ($, on) => {
  const r = spawnRig(on)
  const ui = await pane($, r.w)
  await r.spawn($, 'general-purpose')
  expect(r.started[0]!.type).toBe('general-purpose')
  expect(r.notices).toEqual([])
  expect(await ui.find({ type: 'Text', text: 'New subagents run as Claude starts them · no verifier check' })).toBeDefined()
  const tool = r.w.tools.find(t => t.name === 'graph') as { description?: string }
  expect(tool.description).not.toContain('the default implementer')
  await ui.unmount()
})

test('default implementer: on, the pane has one plain line, and the graph tool says so in its description and in show, never in the system prompt', async ($, on) => {
  const r = spawnRig(on)
  const ui = await pane($, r.w)
  expect(await ui.find({ type: 'Text', text: 'Coding subagents work as the implementer · a verifier checks their work, up to 3 times' })).toBeDefined()
  const tool = r.w.tools.find(t => t.name === 'graph') as { description?: string }
  expect(tool.description).toContain('a plain Agent call (general-purpose) that asks for a change to code or files runs as agentgraph-panel:implementer')
  expect(tool.description).toContain("held while the panel's verifier loop checks it on its own, up to 3 rounds")
  const shown = String(((await $.tool.call({ tool: GRAPH_TOOL, action: 'show' } as never)) as { result?: unknown }).result)
  expect(shown).toContain('a plain Agent call (general-purpose) that asks for a change to code or files runs as agentgraph-panel:implementer')
  const prompt = (await teamSection($))?.text ?? ''
  expect(prompt).not.toContain('general-purpose')
  expect(prompt).not.toContain('verifier loop')
  await ui.unmount()
})

test('default implementer: refused by the engine, the spawn goes ahead as it was asked', async ($, on) => {
  const r = spawnRig(on, type => (type === IMPL ? 'no such agent' : undefined))
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const got = await r.spawn($, 'general-purpose')
  expect(got.agentId).toBeDefined()
  expect(r.started.map(s => s.type)).toEqual(['general-purpose'])
  expect(r.notices.at(-1)!.text).toMatch(/implementer was refused \(no such agent\); started as general-purpose, as asked/)
})

test('default implementer: thrown by what is beneath, the spawn is asked again as it was', async ($, on) => {
  const w = world(on, teamFiles())
  const seen: string[] = []
  on('agent.spawn', (_, e) => {
    seen.push(e.subagentType)
    if (e.subagentType === IMPL) throw new Error('boom')
    return { model: 'claude-sonnet-5-5', agentId: 'ag-1' } as never
  })
  on('ui.notice', () => ({ value: undefined }) as never)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const got = await $.agent.spawn({ tool_use_id: 'toolu_1', prompt: 'Fix the bug in src/a.ts.', description: 'go', subagentType: 'general-purpose', provider: 'anthropic', parentModel: 'claude-opus-5-5', background: false } as never)
  await w.clock.settle()
  expect((got as { agentId?: string }).agentId).toBe('ag-1')
  expect(seen).toEqual([IMPL, 'general-purpose'])
})

// The loop's rounds, with the world beneath it scripted: each agent it starts is answered from the list, in order.
function scripted(answers: (string | { ok: false; why: string })[]) {
  const asked: { subagentType: string; description: string; prompt: string }[] = []
  const said: string[] = []
  const deps = {
    run: async (input: { subagentType: string; description: string; prompt: string }) => {
      asked.push(input)
      const a = answers[asked.length - 1]
      return a === undefined ? { ok: false as const, why: 'nothing scripted' } : typeof a === 'string' ? { ok: true as const, answer: a } : a
    },
    say: (text: string) => void said.push(text),
  }
  return { asked, said, deps }
}
const TASK = 'Add the flag.\nScope: src/a.ts'

test('verifier loop: an implementer report that passes: one verifier, the report and a PASS footer', async () => {
  const s = scripted(['PASS\nI reran npm test: 12 passed.'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'I added the flag. Tests: 12 passed.', 3)
  expect(s.asked).toHaveLength(1)
  expect(s.asked[0]!.subagentType).toBe(VERIFIER)
  expect(s.asked[0]!.description).toBe('verify implementer pass 1')
  // The verifier is given the task as the implementer was, its report and the round, and the instruction.
  const prompt = s.asked[0]!.prompt
  expect(prompt).toContain('Add the flag.\nScope: src/a.ts')
  expect(prompt).toContain('I added the flag. Tests: 12 passed.')
  expect(prompt).toContain('round 1')
  expect(prompt).toMatch(/Rerun the checks the task names, audit the changed files against the task's scope/)
  expect(prompt).toContain('first line of your answer is exactly PASS, FAIL or UNVERIFIABLE')
  expect(prompt).toContain('`<verdict>` block')
  expect(out).toBe('I added the flag. Tests: 12 passed.\n\n---\nagentgraph-panel verifier loop: PASS after 1 round(s).\nPASS\nI reran npm test: 12 passed.\n')
  expect(s.said).toEqual(['verifier round 1: checking implementer', 'verifier round 1: PASS'])
})

test('verifier loop: the footer holds about 1500 characters of the verifier\'s answer', async () => {
  const s = scripted([`PASS\n${'x'.repeat(5000)}`])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'R.', 3)
  expect(out.length).toBeLessThan(1800)
  expect(out).toContain('[cut]')
})

test('verifier loop: FAIL then PASS: the second pass of the implementer is given the findings, and the second round checks its report', async () => {
  const s = scripted(['FAIL\nsrc/b.ts changed, out of scope.', 'Pass two: reverted src/b.ts.', 'PASS\nScope kept.'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'Pass one report.', 3)
  expect(s.asked.map(a => a.subagentType)).toEqual([VERIFIER, IMPL, VERIFIER])
  const second = s.asked[1]!
  expect(second.description).toBe('implementer pass 2')
  expect(second.prompt).toContain('Add the flag.\nScope: src/a.ts')
  expect(second.prompt).toContain('The verifier failed the last pass (round 1). Its findings:\nFAIL\nsrc/b.ts changed, out of scope.')
  expect(second.prompt).toContain('The last pass reported:\nPass one report.')
  expect(second.prompt).toContain("The files already hold that pass's changes; fix what failed, stay in scope, rerun the checks.")
  // A new agent of the same type: no fork, no parent to copy.
  expect(second).not.toHaveProperty('parentAgentId')
  expect(second.subagentType).not.toBe('fork')
  expect(s.asked[2]!.prompt).toContain('Pass two: reverted src/b.ts.')
  expect(s.asked[2]!.prompt).toContain('round 2')
  expect(out).toBe('Pass two: reverted src/b.ts.\n\n---\nagentgraph-panel verifier loop: PASS after 2 round(s).\nPASS\nScope kept.\n')
  expect(s.said).toContain('verifier round 1: FAIL, sending back to implementer')
})

test('verifier loop: FAIL every round stops at 3 rounds with a FAIL footer, and the latest pass report', async () => {
  const s = scripted(['FAIL\nround 1 finding.', 'Report of pass 2.', 'FAIL\nround 2 finding.', 'Report of pass 3.', 'FAIL\nround 3 finding: still failing.', 'never asked'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'Report of pass 1.', 3)
  expect(s.asked.map(a => a.subagentType)).toEqual([VERIFIER, IMPL, VERIFIER, IMPL, VERIFIER])
  expect(out).toBe('Report of pass 3.\n\n---\nagentgraph-panel verifier loop: FAIL after 3 round(s).\nThe last findings:\nFAIL\nround 3 finding: still failing.\n')
})

test('verifier loop: an unclear verdict stops the loop at once, with no other round', async () => {
  const s = scripted(['I looked at it and it seems fine, mostly.', 'never asked'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'My report.', 3)
  expect(s.asked).toHaveLength(1)
  expect(out).toMatch(/^My report\.\n\n---\nagentgraph-panel verifier loop could not run: round 1: no PASS, FAIL or UNVERIFIABLE verdict was found in the verifier's answer\.\nThe last findings:\nI looked at it/)
})

test('verifier loop: spoiledPass names the line that spoils a PASS, and only then', async () => {
  expect(spoiledPass('PASS\nok\n  Evaluation: 3 failed  ')).toBe('  Evaluation: 3 failed  ')
  expect(spoiledPass('Notes first.\nFAIL: x\nVerdict: PASS')).toBe('FAIL: x')
  expect(spoiledPass('PASS\nI note them without failing the item.')).toBeUndefined()
  expect(spoiledPass('FAIL\nthe build fails')).toBeUndefined()
  expect(spoiledPass('UNVERIFIABLE\nthe build fails')).toBeUndefined()
  expect(spoiledPass('The build fails.')).toBeUndefined()
  expect(spoiledPass('')).toBeUndefined()
})

test('verifier loop: two agreeing PASS verdicts stand over failure prose; a verdict line that disagrees spoils them, and spoiledPass names it', async () => {
  const ok = 'PASS\n<verdict>\n- Verdict: PASS\n- Round: 1\n- Notes: the new tests cover negated and real-failure cases, without failing the item.\n</verdict>'
  expect(spoiledPass(ok)).toBeUndefined()
  const bad = `${ok.replace('\n</verdict>', '\n- Verdict: FAIL\n</verdict>')}`
  expect(verdictOf(bad)).toBeUndefined()
  expect(spoiledPass(bad)).toBe('- Verdict: FAIL')
  const bare = ok.replace('\n</verdict>', '\nFAIL: out of scope\n</verdict>')
  expect(spoiledPass(bare)).toBe('FAIL: out of scope')
  expect(spoiledPass('PASS\n3 tests failed')).toBe('3 tests failed')
  const s = scripted([ok])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'My report.', 3)
  expect(out).toContain('verifier loop: PASS after 1 round(s).')
  const s2 = scripted([bad, 'never asked'])
  const out2 = await runVerifierLoop(s2.deps, IMPL, TASK, 'My report.', 3)
  expect(out2).toContain('the verifier said PASS, but its answer also says "- Verdict: FAIL", so the loop stopped instead of taking the PASS')
})

test('verifier loop: a PASS that a line spoils stops the loop with a message that says so, naming the line', async () => {
  const long = `${'x'.repeat(200)} fails`
  const s = scripted(['PASS\nThe build fails on lint.', 'never asked'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'My report.', 3)
  expect(s.asked).toHaveLength(1)
  expect(out).toMatch(/^My report\.\n\n---\nagentgraph-panel verifier loop could not run: round 1: the verifier said PASS, but its answer also says "The build fails on lint\.", so the loop stopped instead of taking the PASS\.\nThe last findings:\nPASS\n/)
  expect(out).not.toContain('no PASS, FAIL or UNVERIFIABLE')
  expect(s.said).toContain('verifier loop could not run: round 1: the verifier said PASS, but its answer also says "The build fails on lint.", so the loop stopped instead of taking the PASS')
  // A long line is trimmed to about 120 characters.
  const lg = scripted([`PASS\n  ${long}  `])
  const out2 = await runVerifierLoop(lg.deps, IMPL, TASK, 'My report.', 3)
  const named = /also says "([^"]*)"/.exec(out2)![1]!
  expect(named.length).toBeLessThanOrEqual(120)
  expect(named.endsWith('...')).toBe(true)
})

test('verifier loop: an answer with no verdict at all keeps the old message, not the spoiled-PASS one', async () => {
  const s = scripted(['The build fails on lint and I found no verdict to give.', 'never asked'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'My report.', 3)
  expect(out).toContain('round 1: no PASS, FAIL or UNVERIFIABLE verdict was found in the verifier\'s answer.')
  expect(out).not.toContain('the verifier said PASS')
})

test('verifier loop: an UNVERIFIABLE verdict stops the loop at once: it is not a pass, with one verifier call and the findings kept', async () => {
  const s = scripted(['UNVERIFIABLE\nThe test runner is missing.', 'never asked'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'My report.', 3)
  expect(s.asked).toHaveLength(1)
  expect(out).toBe('My report.\n\n---\nagentgraph-panel verifier loop could not run: round 1: the verifier could not run the check (UNVERIFIABLE).\nThe last findings:\nUNVERIFIABLE\nThe test runner is missing.\n')
  const block = scripted(['<verdict>\n- Verdict: UNVERIFIABLE\n- Round: 1\n</verdict>', 'never asked'])
  const out2 = await runVerifierLoop(block.deps, IMPL, TASK, 'My report.', 3)
  expect(block.asked).toHaveLength(1)
  expect(out2).toContain('round 1: the verifier could not run the check (UNVERIFIABLE).')
  expect(block.said).toContain('verifier loop could not run: round 1: the verifier could not run the check (UNVERIFIABLE)')
})

test('verifier loop: a verifier that answers with its <verdict> block is read: a FAIL goes back, a PASS ends it', async () => {
  const s = scripted(['<verdict>\n- Verdict: FAIL\n- Round: 1\n- Findings: 1. src/b.ts changed.\n</verdict>', 'Pass two report.', '<verdict>\n- Verdict: PASS\n- Round: 2\n</verdict>'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'Pass one report.', 3)
  expect(s.asked.map(a => a.subagentType)).toEqual([VERIFIER, IMPL, VERIFIER])
  expect(s.asked[1]!.prompt).toContain('- Findings: 1. src/b.ts changed.')
  expect(out).toContain('verifier loop: PASS after 2 round(s).')
})

test('verifier loop: the verifier is told the round and the total, and what to do when no task was recorded', async () => {
  const s = scripted(['FAIL\nbad', 'Pass two.', 'PASS\nok'])
  await runVerifierLoop(s.deps, IMPL, TASK, 'Pass one.', 3)
  expect(s.asked[0]!.prompt).toContain('round 1 of 3')
  expect(s.asked[2]!.prompt).toContain('You check pass 2 of implementer in a work/check loop (round 2 of 3)')
  // No task recorded: it reruns what the report names, or answers UNVERIFIABLE; it does not judge from the report alone.
  const none = scripted(['PASS\nok'])
  await runVerifierLoop(none.deps, IMPL, '', 'I ran npm test.', 2)
  expect(none.asked[0]!.prompt).toContain("(not recorded: rerun the checks the implementer's report names; if none can be run, answer UNVERIFIABLE)")
  expect(none.asked[0]!.prompt).not.toContain('judge by the implementer')
  expect(none.asked[0]!.prompt).toContain('round 1 of 2')
})

test('verifier loop: the retry pass of the implementer keeps the model the first call asked for, and the verifier is given none', async () => {
  const input: { subagentType: string; model?: string }[] = []
  const answers = ['FAIL\nbad', 'I fixed it.', 'PASS\nok']
  const deps = {
    run: async (i: { subagentType: string; description: string; prompt: string; model?: string }) => {
      input.push(i)
      return { ok: true as const, answer: answers.shift()! }
    },
    say: () => undefined,
  }
  await runVerifierLoop(deps, IMPL, TASK, 'My report.', 3, 'opus')
  expect(input.map(i => [i.subagentType, i.model])).toEqual([[VERIFIER, undefined], [IMPL, 'opus'], [VERIFIER, undefined]])
  const none: { model?: string }[] = []
  const again = ['FAIL\nbad', 'Fixed.', 'PASS\nok']
  await runVerifierLoop({ ...deps, run: async i => { none.push(i); return { ok: true as const, answer: again.shift()! } } }, IMPL, TASK, 'My report.', 3)
  expect(none.every(i => !('model' in i))).toBe(true)
})

test('verifier loop: a verifier that fails, a pass that fails: the latest report and why, with the last findings', async () => {
  const none = scripted([{ ok: false, why: 'no answer within 30 minutes' }])
  expect(await runVerifierLoop(none.deps, IMPL, TASK, 'My report.', 3)).toBe('My report.\n\n---\nagentgraph-panel verifier loop could not run: round 1: no answer within 30 minutes.\n')
  const pass = scripted(['FAIL\nbad', { ok: false, why: 'implementer was refused: no more agents' }])
  expect(await runVerifierLoop(pass.deps, IMPL, TASK, 'My report.', 3)).toBe('My report.\n\n---\nagentgraph-panel verifier loop could not run: implementer pass 2: implementer was refused: no more agents.\nThe last findings:\nFAIL\nbad\n')
})

test('verifier loop: one round: a FAIL ends it after one round, with no second pass', async () => {
  const s = scripted(['FAIL\nbad', 'never asked'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'My report.', 1)
  expect(s.asked).toHaveLength(1)
  expect(out).toBe('My report.\n\n---\nagentgraph-panel verifier loop: FAIL after 1 round(s).\nThe last findings:\nFAIL\nbad\n')
})

test('verifier loop: the verdict is read from the first non-empty line, in bold or after a label; anything else is not a PASS', async () => {
  expect(verdictOf('PASS\nok')).toBe('PASS')
  expect(verdictOf('**PASS**\nok')).toBe('PASS')
  expect(verdictOf('\n\nVerdict: FAIL\nno')).toBe('FAIL')
  expect(verdictOf('## PASS - all met')).toBe('PASS')
  expect(verdictOf('**Verdict:** FAIL')).toBe('FAIL')
  expect(verdictOf('Final result = PASS')).toBe('PASS')
  expect(verdictOf('Pass 1 results follow\nPASS')).toBeUndefined()
  expect(verdictOf('PASSED')).toBeUndefined()
  expect(verdictOf('Not a PASS: FAIL')).toBeUndefined()
  expect(verdictOf('The checks pass')).toBeUndefined()
  expect(verdictOf('')).toBeUndefined()
})

test('verifier loop: verdictOf reads UNVERIFIABLE and a Verdict line of a <verdict> block, and the first line wins', async () => {
  expect(verdictOf('UNVERIFIABLE\nno runner')).toBe('UNVERIFIABLE')
  expect(verdictOf('**Verdict:** UNVERIFIABLE')).toBe('UNVERIFIABLE')
  expect(verdictOf('<verdict>\n- Verdict: FAIL\n- Round: 1\n</verdict>')).toBe('FAIL')
  expect(verdictOf('<verdict>\n- Verdict: PASS\n- Round: 1\n</verdict>')).toBe('PASS')
  expect(verdictOf('<verdict>\n- Verdict: UNVERIFIABLE\n</verdict>')).toBe('UNVERIFIABLE')
  expect(verdictOf('<verdict>\n* **Verdict:** fail\n</verdict>')).toBe('FAIL')
  expect(verdictOf('Notes first.\n- verdict: PASS')).toBe('PASS')
  // The first line decides when it carries a verdict, whatever a later line says.
  expect(verdictOf('FAIL\nVerdict: PASS')).toBe('FAIL')
  expect(verdictOf('UNVERIFIABLE\n- Verdict: PASS')).toBe('UNVERIFIABLE')
  // A word after the label, or a label with no verdict, is not one.
  expect(verdictOf('<verdict>\n- Verdict: PASSED\n</verdict>')).toBeUndefined()
  expect(verdictOf('<verdict>\n- Round: 1\n</verdict>')).toBeUndefined()
  // A line that lists the verdict words is a copied template, not a verdict: the real line below it is read, or none.
  expect(verdictOf('- Verdict: PASS | FAIL | UNVERIFIABLE\nVerdict: FAIL')).toBe('FAIL')
  expect(verdictOf('- Verdict: PASS | FAIL | UNVERIFIABLE')).toBeUndefined()
  expect(verdictOf('**Verdict:** PASS | FAIL | UNVERIFIABLE')).toBeUndefined()
  expect(verdictOf('Verdict: PASS/FAIL')).toBeUndefined()
  expect(verdictOf('Verdict: PASS or FAIL')).toBeUndefined()
  expect(verdictOf('PASS, FAIL or UNVERIFIABLE')).toBeUndefined()
  expect(verdictOf('PASS | FAIL')).toBeUndefined()
  expect(verdictOf('<verdict>\n- Verdict: PASS | FAIL | UNVERIFIABLE\n- Verdict: FAIL\n</verdict>')).toBe('FAIL')
  // One verdict word said twice is still a verdict.
  expect(verdictOf('FAIL: the tests fail\nmore')).toBe('FAIL')
  // Prose that names two verdicts is not a template: the first line decides, and a later line never turns it into a PASS.
  expect(verdictOf('FAIL: PASS on the old build\nVerdict: PASS')).toBe('FAIL')
  expect(verdictOf('FAIL: PASS on lint, FAIL on tests\n<verdict>\n- Verdict: PASS\n</verdict>')).toBe('FAIL')
  expect(verdictOf('FAIL, not PASS\nVerdict: PASS')).toBe('FAIL')
  expect(verdictOf('Verdict: FAIL \u2014 PASS on lint\nVerdict: PASS')).toBe('FAIL')
  expect(verdictOf('FAIL unverifiable\n- Verdict: PASS')).toBe('FAIL')
  expect(verdictOf('UNVERIFIABLE: PASS on lint cannot run\n- Verdict: PASS')).toBe('UNVERIFIABLE')
  expect(verdictOf('FAIL: PASS on lint')).toBe('FAIL')
  expect(verdictOf('FAIL (PASS on lint)')).toBe('FAIL')
  expect(verdictOf('PASS: nothing would fail')).toBe('PASS')
  expect(verdictOf('Verdict: PASS, nothing would fail')).toBe('PASS')
  // A PASS on the first line does not stand when a later line says FAIL: the whole answer is read.
  expect(verdictOf('PASS: nothing would fail\nVerdict: FAIL')).toBeUndefined()
  // A template that starts with FAIL or UNVERIFIABLE, or that spreads over lines, stops the loop and is never a PASS.
  expect(verdictOf('FAIL, PASS on lint\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('FAIL [PASS | UNVERIFIABLE]\n- Verdict: PASS')).toBeUndefined()
  expect(verdictOf('Verdict: FAIL, PASS on lint\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('UNVERIFIABLE / PASS\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('Verdict: PASS |\nFAIL |\nUNVERIFIABLE')).toBeUndefined()
  expect(verdictOf('Verdict: PASS |\nFAIL |\nUNVERIFIABLE\nVerdict: FAIL')).toBe('FAIL')
  // A fallback PASS needs a clean answer: an uppercase FAIL or UNVERIFIABLE anywhere makes it unclear, never a PASS.
  expect(verdictOf('Summary: FAIL on lint\n<verdict>\n- Verdict: PASS\n</verdict>')).toBeUndefined()
  expect(verdictOf('Notes first.\nFAIL: the tests fail\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('Notes first.\nUNVERIFIABLE: no runner\n- Verdict: PASS')).toBeUndefined()
  expect(verdictOf('Notes: the result was FAIL,\nFAIL: the tests fail\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('Notes:\nFAIL |\nFAIL: the tests fail\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('- Verdict: PASS | FAIL | UNVERIFIABLE\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('<verdict>\n- Verdict: PASS\n- Findings: none, FAIL was fixed\n</verdict>')).toBeUndefined()
  expect(verdictOf('Notes first.\n- verdict: PASS')).toBe('PASS')
  expect(verdictOf('Notes: the tests fail now and pass later.\nVerdict: PASS')).toBe('PASS')
  // A FAIL or UNVERIFIABLE Verdict line stands, whatever else the answer says.
  expect(verdictOf('Notes: PASS on lint.\n- Verdict: FAIL')).toBe('FAIL')
  expect(verdictOf('Notes first.\nFAIL: the tests fail\nVerdict: FAIL')).toBe('FAIL')
  // Any PASS, from the first line or a Verdict line, needs the whole answer free of FAIL, FAILED, FAILS, FAILURE and UNVERIFIABLE.
  expect(verdictOf('PASS\n<verdict>\n- Verdict: FAIL\n</verdict>')).toBeUndefined()
  expect(verdictOf('PASS and FAIL on lint')).toBeUndefined()
  expect(verdictOf('PASS\nFindings:\n1. FAIL: src/x.ts out of scope')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: pytest -> 3 FAILED')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: pytest -> 2 FAILURES')).toBeUndefined()
  expect(verdictOf('PASS\n- Verdict: UNVERIFIABLE')).toBeUndefined()
  // Inflected failure words count in any case, so a PASS with failing counts is never a PASS ...
  expect(verdictOf('PASS\nEvaluation: pytest -> 3 failed, 5 passed')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: pytest -> 2 failures')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: the build fails on lint')).toBeUndefined()
  expect(verdictOf('Notes first.\nEvaluation: 3 failed, 5 passed\nVerdict: PASS')).toBeUndefined()
  // ... except as a count of none.
  expect(verdictOf('PASS\nEvaluation: pytest -> 0 failed, 12 passed')).toBe('PASS')
  expect(verdictOf('PASS\nEvaluation: pytest -> no failures')).toBe('PASS')
  expect(verdictOf('PASS\nEvaluation: pytest -> 12 passed, 0 FAILED')).toBe('PASS')
  // A bare lowercase fail stays clean, with or without a lead-in on the line.
  expect(verdictOf('the tests fail now and pass later\nVerdict: PASS')).toBe('PASS')
  // "failing" counts like the other inflected words, except as a count of none.
  expect(verdictOf('PASS\nEvaluation: pytest -> 0 passing, 1 failing')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: pytest -> 12 passing, 0 failing')).toBe('PASS')
  // A failure word that is plainly negated, or counted as none, does not spoil a PASS ...
  expect(verdictOf('PASS\nI note them without failing the item.')).toBe('PASS')
  expect(verdictOf('PASS\nThe build is not failing.')).toBe('PASS')
  expect(verdictOf('PASS\nThe runner never fails here.')).toBe('PASS')
  expect(verdictOf('PASS\nThe runner never failed.')).toBe('PASS')
  expect(verdictOf('PASS\nNothing failed.')).toBe('PASS')
  expect(verdictOf('PASS\nNone failed.')).toBe('PASS')
  expect(verdictOf('PASS\nEvaluation: no tests failed')).toBe('PASS')
  expect(verdictOf('PASS\nEvaluation: no test failed')).toBe('PASS')
  expect(verdictOf('PASS\nEvaluation: 0 tests failed')).toBe('PASS')
  expect(verdictOf('PASS\nEvaluation: zero failures')).toBe('PASS')
  expect(verdictOf("PASS\nI didn't fail anything.")).toBe('PASS')
  // ... but a real failure line still does, and each word on a line is judged on its own.
  expect(verdictOf('PASS\nEvaluation: 3 failed')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: 2 failures')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: the build fails')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: tests failing')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: FAIL')).toBeUndefined()
  expect(verdictOf('PASS\nEvaluation: 1 test failed')).toBeUndefined()
  expect(verdictOf('PASS\nnothing failed but 2 tests failing')).toBeUndefined()
  expect(verdictOf('PASS\n10 tests failed')).toBeUndefined()
  expect(verdictOf('PASS\nwithout failing lint, the build fails')).toBeUndefined()
  // The live answer: a PASS block whose only failure word is negated.
  expect(verdictOf('PASS\n<verdict>\n- Verdict: PASS\n- Round: 1\n- Notes: two findings, both needed for the goal, and I note them without failing the item.\n</verdict>')).toBe('PASS')
  // Two verdicts that agree (a PASS first line and a PASS Verdict line): prose with failure words does not spoil it ...
  const agreeing = (mid: string) => `PASS\n<verdict>\n- Verdict: PASS\n- Round: 1\n${mid}\n</verdict>`
  expect(verdictOf(agreeing('- Notes: the new tests cover negated and real-failure cases, and I note them without failing the item.'))).toBe('PASS')
  expect(verdictOf(agreeing('- Notes: 3 tests failed before the fix and the build fails without it.'))).toBe('PASS')
  // ... unless a line is itself a FAIL or UNVERIFIABLE verdict.
  expect(verdictOf(agreeing('- Notes: real-failure cases\n- Verdict: FAIL'))).toBeUndefined()
  expect(verdictOf(agreeing('- Notes: real-failure cases\n- Verdict: UNVERIFIABLE'))).toBeUndefined()
  expect(verdictOf(agreeing('- Notes: real-failure cases\nFAIL: src/x.ts is out of scope'))).toBeUndefined()
  expect(verdictOf(agreeing('- Notes: real-failure cases\n**UNVERIFIABLE** lint'))).toBeUndefined()
  expect(verdictOf(agreeing('- Notes: real-failure cases\n- Verdict: PASS | FAIL | UNVERIFIABLE'))).toBeUndefined()
  // A capital FAIL, UNVERIFIABLE or FAILED anywhere in a line spoils it too, and spoiledPass names the line.
  for (const bad of ['- Evaluation: npm test -> FAIL', '- Findings: 1. UNVERIFIABLE: tsc could not run', 'FAILED: 2 tests', '- Evaluation: npm test -> 2 FAILED', '- Evaluation: 2 FAILURES', '- Evaluation: 3 tests FAILING', '- Evaluation: the build FAILS', '- Evaluation: 1 FAILURE', 'Fail: src/x.ts', 'Failed: 2 tests', '**Fail** lint']) {
    expect(verdictOf(agreeing(bad))).toBeUndefined()
    expect(spoiledPass(agreeing(bad))).toBe(bad)
  }
  // A count of none in capitals is fine, and lowercase prose stays allowed.
  expect(verdictOf(agreeing('- Evaluation: npm test -> 12 passed, 0 FAILED'))).toBe('PASS')
  expect(verdictOf(agreeing('- Evaluation: npm test -> 12 passed, 0 FAILURES'))).toBe('PASS')
  expect(verdictOf(agreeing('- Evaluation: no FAILURES, nothing FAILING'))).toBe('PASS')
  expect(verdictOf(agreeing('- Notes: Fail-safe paths and a failure-mode table are covered.'))).toBe('PASS')
  // The single-verdict rule is unchanged: capital words there follow the narrow rule.
  expect(verdictOf('PASS\nEvaluation: 2 FAILURES')).toBeUndefined()
  expect(spoiledPass(agreeing('- Notes: the new tests cover negated and real-failure cases, and I note them without failing the item.'))).toBeUndefined()
  // One verdict alone keeps the narrow rule: a real failure line spoils it.
  expect(verdictOf('PASS\n3 tests failed')).toBeUndefined()
  expect(verdictOf('<verdict>\n- Verdict: PASS\n3 tests failed\n</verdict>')).toBeUndefined()
  expect(verdictOf('PASS\nThe new tests cover real-failure cases.')).toBeUndefined()
  // A template line that names fail or unverifiable, in any case, stops a PASS that another line decided.
  expect(verdictOf('- Verdict: PASS, fail on scope\nVerdict: PASS')).toBeUndefined()
  expect(verdictOf('PASS\n<verdict>\n- Verdict: PASS | FAIL | UNVERIFIABLE\n</verdict>')).toBeUndefined()
  // A clean PASS, in a block, with lowercase fail counts, still passes.
  expect(verdictOf('PASS\n<verdict>\n- Verdict: PASS\n- Round: 2 of 3\n- Evaluation: npm test -> 239 pass, 0 fail\n- Findings: none\n</verdict>')).toBe('PASS')
})

test('verifier loop: an answer that is only a copied verdict template stops the loop with the no-verdict reason, never a PASS', async () => {
  const s = scripted(['<verdict>\n- Verdict: PASS | FAIL | UNVERIFIABLE\n- Round: 1\n</verdict>', 'never asked'])
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'My report.', 3)
  expect(s.asked).toHaveLength(1)
  expect(out).not.toContain('verifier loop: PASS')
  expect(out).toMatch(/^My report\.\n\n---\nagentgraph-panel verifier loop could not run: round 1: no PASS, FAIL or UNVERIFIABLE verdict was found in the verifier's answer\.\nThe last findings:\n<verdict>/)
})

test('verifier loop: a wait slice is answered by the agent\'s turn, or ends pending at its time, and an answer is kept for one that asks late', async () => {
  let fired: (() => void) | undefined
  let cancelled = 0
  const $ = { clock: { after: (_: number, fn: () => void) => ((fired = fn), { cancel: () => void (cancelled += 1) }) } } as never
  const turn = (answer: string, reason = 'answer') => ({ answer, reason, isAborted: reason === 'aborted' })
  const a = waitSlice($, 'ag-1', 1000)
  heardTurn('ag-1', turn('the answer'))
  expect(await a).toEqual({ ok: true, answer: 'the answer' })
  expect(cancelled).toBe(1)
  // An answer that came before anything waited for it.
  heardTurn('ag-2', turn('early'))
  expect(await waitSlice($, 'ag-2', 1000)).toEqual({ ok: true, answer: 'early' })
  // An aborted turn is no answer.
  const b = waitSlice($, 'ag-3', 1000)
  heardTurn('ag-3', turn('', 'aborted'))
  expect(await b).toEqual({ ok: false, why: 'its turn ended with aborted' })
  // Nothing answers: the slice ends pending.
  const c = waitSlice($, 'ag-4')
  fired!()
  expect(await c).toEqual({ ok: false, pending: true })
  // A clock that throws ends it at once.
  const broken = { clock: { after: () => { throw new Error('no clock') } } } as never
  expect(await waitSlice(broken, 'ag-5', 1000)).toEqual({ ok: false, why: 'no timer to wait with: no clock' })
})

// The wait, in slices: a hook's own time is bounded to 10 s, so the wait tool holds one slice and the loop calls it again.
const turnOf = (answer: string, reason = 'answer') => ({ answer, reason, isAborted: reason === 'aborted' })
const pendingJson = JSON.stringify({ ok: false, pending: true })

/** A `$` whose clock is moved by hand and whose wait tool answers from a script, one call at a time; `calls` is what it was asked. */
function sliceWorld(script: (call: number) => { deny?: string; result?: string } | Error, tick = 0) {
  const calls: Record<string, unknown>[] = []
  let now = 1_000_000
  const $ = {
    clock: { now: () => now, after: () => ({ cancel: () => undefined }) },
    tool: {
      call: async (input: Record<string, unknown>) => {
        calls.push(input)
        now += tick
        const got = script(calls.length)
        if (got instanceof Error) throw got
        return got
      },
    },
  } as never
  return { $, calls }
}

test('verifier loop: a wait slice holds at most a slice, leaves no waiter, and an answer that comes between slices is kept for the next one', async () => {
  let fired: (() => void) | undefined
  let slice = -1
  const cancelled: number[] = []
  const $ = { clock: { after: (ms: number, fn: () => void) => ((slice = ms), (fired = fn), { cancel: () => void cancelled.push(ms) }) } } as never
  // No answer within the slice: pending, and the slice is never longer than the hook's own time allows.
  const a = waitSlice($, 'sl-1', 10 * 60_000)
  expect(slice).toBe(7000)
  fired!()
  expect(await a).toEqual({ ok: false, pending: true })
  // The answer comes with no waiter: it is kept, and the next slice returns it at once.
  heardTurn('sl-1', turnOf('late but kept'))
  expect(await waitSlice($, 'sl-1')).toEqual({ ok: true, answer: 'late but kept' })
  // An answer inside a slice ends it, with the timer cancelled.
  const b = waitSlice($, 'sl-2')
  heardTurn('sl-2', turnOf('in time'))
  expect(await b).toEqual({ ok: true, answer: 'in time' })
  expect(cancelled).toContain(7000)
})

test('verifier loop: a timer that will not cancel does not hang the wait', async () => {
  const $ = { clock: { after: () => ({ cancel: () => { throw new Error('cannot cancel') } }) } } as never
  const a = waitSlice($, 'cx-1')
  heardTurn('cx-1', turnOf('answered'))
  expect(await a).toEqual({ ok: true, answer: 'answered' })
  // Nor does one that is cancelled after the slice fired.
  let fired: (() => void) | undefined
  const late = { clock: { after: (_: number, fn: () => void) => ((fired = fn), { cancel: () => { throw new Error('already fired') } }) } } as never
  const b = waitSlice(late, 'cx-2')
  fired!()
  expect(await b).toEqual({ ok: false, pending: true })
})

test('verifier loop: the wait calls the tool again slice after slice: an answer in the 3rd slice is returned', async () => {
  const s = sliceWorld(n => ({ result: n < 3 ? pendingJson : JSON.stringify({ ok: true, answer: 'PASS\nok' }) }), 7000)
  expect(await waitHeld(s.$, 'ag-1', 30 * 60_000)).toEqual({ ok: true, answer: 'PASS\nok' })
  expect(s.calls).toHaveLength(3)
  // Each call asks for one slice, never for the whole wait.
  expect(s.calls.every(c => c.tool === 'mcp__agentgraph-panel__verifier_wait' && c.agent_id === 'ag-1' && c.timeout_ms === 7000)).toBe(true)
})

test('verifier loop: the wait ends at its overall time with the no-answer reason, by the clock or, with none, by the slices waited', async () => {
  const slow = sliceWorld(() => ({ result: pendingJson }), 10 * 60_000)
  expect(await waitHeld(slow.$, 'ag-1', 30 * 60_000, 10 * 60_000)).toEqual({ ok: false, why: 'no answer within 30 minutes' })
  expect(slow.calls).toHaveLength(3)
  // The clock jumps: the time is up after one slice.
  const jump = sliceWorld(() => ({ result: pendingJson }), 40 * 60_000)
  expect(await waitHeld(jump.$, 'ag-1', 30 * 60_000)).toEqual({ ok: false, why: 'no answer within 30 minutes' })
  expect(jump.calls).toHaveLength(1)
  // No clock to read: the slices waited are counted (3 slices of 10 minutes).
  const calls: unknown[] = []
  const none = { clock: { now: () => { throw new Error('no clock') } }, tool: { call: async (i: unknown) => (calls.push(i), { result: pendingJson }) } } as never
  expect(await waitHeld(none, 'ag-1', 30 * 60_000, 10 * 60_000)).toEqual({ ok: false, why: 'no answer within 30 minutes' })
  expect(calls).toHaveLength(3)
})

test('verifier loop: a wait tool that is refused, fails or answers badly ends the wait at once with its reason, never a wait in the hook', async () => {
  const refused = sliceWorld(() => ({ deny: 'not allowed here' }))
  expect(await waitHeld(refused.$, 'ag-1', 30 * 60_000)).toEqual({ ok: false, why: 'the wait tool was refused: not allowed here' })
  expect(refused.calls).toHaveLength(1)
  const thrown = sliceWorld(() => new Error('boom'))
  expect(await waitHeld(thrown.$, 'ag-1', 30 * 60_000)).toEqual({ ok: false, why: 'the wait tool failed: boom' })
  expect((await waitHeld(sliceWorld(() => ({ result: 'not json' })).$, 'ag-1', 30 * 60_000))).toEqual({ ok: false, why: 'the wait tool gave no usable answer' })
  expect((await waitHeld(sliceWorld(() => ({})).$, 'ag-1', 30 * 60_000))).toEqual({ ok: false, why: 'the wait tool gave no usable answer' })
  // A real failure of the agent is given as it is.
  expect(await waitHeld(sliceWorld(() => ({ result: JSON.stringify({ ok: false, why: 'its turn ended with aborted' }) })).$, 'ag-1', 30 * 60_000)).toEqual({ ok: false, why: 'its turn ended with aborted' })
})

test('verifier loop: an implementer report with no verifier to start: the report as it was, and why', async ($, on) => {
  const r = spawnRig(on, type => (type === VERIFIER ? 'no more agents' : undefined))
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const { agentId } = await r.spawn($, 'general-purpose')
  const out = await r.report($, { agentId, subagentType: IMPL, text: 'My report.' })
  expect(r.started.map(s => s.type)).toEqual([IMPL])
  expect(out.text).toBe('My report.\n\n---\nagentgraph-panel verifier loop could not run: round 1: verifier was refused: no more agents.\n')
})

test('verifier loop: a verifier the engine starts with no agent id to wait on: the report as it was, and why', async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const { agentId } = await r.spawn($, 'general-purpose')
  const out = await r.report($, { agentId, subagentType: IMPL, text: 'My report.' })
  // The kit starts what a plugin starts with no id: the loop says so and gives the report back whole.
  expect(out.text).toBe('My report.\n\n---\nagentgraph-panel verifier loop could not run: round 1: verifier started with no agent id to wait on.\n')
  expect(r.notices.map(n => n.text)).toContain('verifier round 1: checking implementer')
  expect(r.notices.map(n => n.tool_use_id)).toEqual(['toolu_1', 'toolu_1', 'toolu_1'])
})

test('verifier loop: a BLOCKED report starts no verifier and carries the not-run footer', async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  for (const status of ['- Status: BLOCKED', '**Status:** BLOCKED', '- **Status**: BLOCKED', 'Status: blocked']) {
    const { agentId } = await r.spawn($, 'general-purpose')
    const text = `Needed a change outside scope.\n<loop>\n${status}\n- Attempts: 1\n</loop>`
    const out = await r.report($, { agentId, subagentType: IMPL, text })
    expect(out.text).toBe(`${text}\n\n---\nagentgraph-panel verifier loop: not run, the implementer reported BLOCKED.\n`)
  }
  // Only the four implementers were started: no verifier, no new pass.
  expect(r.started.map(s => s.type)).toEqual([IMPL, IMPL, IMPL, IMPL])
  // The report's own template line (`PASS | BLOCKED`) is no BLOCKED report: the loop runs.
  const { agentId } = await r.spawn($, 'general-purpose')
  const out = await r.report($, { agentId, subagentType: IMPL, text: 'Done.\n- Status: PASS | BLOCKED' })
  expect(out.text).not.toContain('reported BLOCKED')
  expect(out.text).toContain('agentgraph-panel verifier loop could not run')
})

test('verifier loop: a spawn that throws leaves the stop() footer, with the round, on the report (the catch path footer is the loopFailed check)', async ($, on) => {
  // The loop itself throwing (the report hook's catch): the report and why, never silence.
  expect(loopFailed('My report.', 'Cannot read properties of undefined')).toBe('My report.\n\n---\nagentgraph-panel verifier loop could not run: Cannot read properties of undefined.\n')
  // A spawn that throws, through the hooks: told in the footer of the report, with the round.
  const w = world(on, teamFiles())
  on('agent.spawn', (_, e) => {
    if (String((e as unknown as Req).subagentType) === VERIFIER) throw new Error('boom')
    return { model: 'claude-sonnet-5-5', agentId: 'ag-9' } as never
  })
  on('agent.report', (_, e) => ({ text: e.text }) as never)
  on('ui.notice', () => ({ value: undefined }) as never)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const got = await $.agent.report({ parentAgentId: undefined, provider: 'anthropic', status: 'completed', text: 'My report.', agentId: 'ag-9', subagentType: IMPL } as never)
  await w.clock.settle()
  // (The kit beneath turns a throwing spawn hook into a spawn with no agent id; either way the report carries the footer.)
  expect((got as { text?: string }).text).toMatch(/^My report\.\n\n---\nagentgraph-panel verifier loop could not run: round 1: .+\.\n$/)
})

test('verifier loop: a report that is not an implementer\'s, or did not complete, is untouched', async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  expect((await r.report($, { agentId: 'x-1', subagentType: 'agentgraph-panel:explorer', text: 'Found it.' })).text).toBe('Found it.')
  expect((await r.report($, { agentId: 'x-2', subagentType: IMPL, status: 'failed', text: 'Died.' })).text).toBe('Died.')
  expect((await r.report($, { agentId: 'x-3', subagentType: 'general-purpose', text: 'Done.' })).text).toBe('Done.')
  expect(r.started).toHaveLength(0)
})

test('verifier loop: verifierRounds 0 means no loop, and the spawn is still the default implementer', { options: { verifierRounds: 0 } }, async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const { agentId } = await r.spawn($, 'general-purpose')
  const out = await r.report($, { agentId, subagentType: IMPL, text: 'My report.' })
  expect(out.text).toBe('My report.')
  expect(r.started.map(s => s.type)).toEqual([IMPL])
  expect(r.notices[0]!.text).toMatch(/no verifier \(verifierRounds is 0\)/)
})

test('verifier loop: the wait tool answers only for an agent the loop started', async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const got = (await $.tool.call({ tool: 'mcp__agentgraph-panel__verifier_wait', agent_id: 'ag-9', timeout_ms: 1000 } as never)) as { result?: string }
  expect(JSON.parse(got.result!)).toEqual({ ok: false, why: 'nothing of the verifier loop waits on that agent' })
  expect(r.w.tools.map(t => [t.name, t.isDeferred])).toEqual([['graph', false], ['verifier_wait', true]])
})

// ---------------------------------------------------------------- the check loop on the canvas

/** An implementer at (6,3), a verifier at (30,3) and the sun, with the lines given. */
function checkFiles(edges: { id: string; from: string; to: string }[] = []): Map<string, string> {
  const files = machine()
  files.set(`${CONFIG}/agents/implementer.md`, agentFile('implementer', 'Implements.', 'sonnet'))
  files.set(`${CONFIG}/agents/verifier.md`, agentFile('verifier', 'Checks.', 'haiku'))
  const g = { ...emptyGraph('Test'), nodes: [node('n1', 'implementer', 6, 3), node('n2', 'verifier', 30, 3), sun(38, 10)], edges: edges.map(e => ({ ...e, text: '' })) }
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  return files
}

/**
 * The engine beneath, with its verifier start held until `release()`: an implementer's report whose loop starts a verifier
 * stays at its first round while it is held, and ends when it is let go (the kit gives a plugin's spawn no agent id).
 */
function holdRig(on: On, files: Map<string, string>) {
  const w = world(on, files)
  let release: () => void = () => undefined
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  on('agent.spawn', async (_, e) => {
    const input = e as unknown as Req
    if (String(input.subagentType ?? input.subagent_type) === VERIFIER) await gate
    return { model: 'claude-sonnet-5-5', agentId: 'ag-1' } as never
  })
  on('agent.report', (_, e) => ({ text: e.text }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  on('ui.notice', () => ({ value: undefined }) as never)
  const report = ($: Engine, id = 'a-1') =>
    $.agent.report({ parentAgentId: undefined, provider: 'anthropic', status: 'completed', text: 'I added the flag.', agentId: id, subagentType: IMPL } as never) as Promise<{ text?: string }>
  return { w, release: () => release(), report }
}
const picked = (p: Awaited<ReturnType<typeof picture>>) => Array.from({ length: ROWS }, (_, y) => p.line(y)).join('\n')

test('check loop on the canvas: while a verifier checks, two lines join the implementer and its verifier, lit, in the drawing only; the word stays when it ends, and it drops a while after', async ($, on) => {
  const r = holdRig(on, checkFiles())
  const { w } = r
  const ui = await pane($, w)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  expect((await canvasProps(ui)).graph.edges).toEqual([])
  const done = r.report($)
  await w.clock.settle()
  let props = await canvasProps(ui)
  // The verifier is drawn on a ring with its implementer: a planet of its own (the team's stays), and the two lines go to it.
  expect(props.graph.edges).toEqual([
    { id: 'chk-1-c', from: 'n1', to: 'pair-1', text: 'check' },
    { id: 'chk-1-f', from: 'pair-1', to: 'n1', text: 'fix' },
  ])
  expect(props.graph.nodes.find(n => n.id === 'n2')).toMatchObject({ x: 30, y: 3 })
  expect(props.graph.nodes.find(n => n.id === 'pair-1')).toMatchObject({ agent: 'verifier-2', model: 'sonnet', kind: 'preset' })
  const key = cycleKey(['chk-1-c', 'chk-1-f'])
  expect(props.states).toEqual({ [key]: 'verify 1/3' })
  expect(props.active).toEqual(['chk-1-c'])
  expect(picked(await picture(ui))).toContain('↻ 1 verify 1/3')
  // Never saved, no undo step.
  expect(w.saved().edges).toEqual([])
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  // The loop ends (the kit gives its verifier no agent id): the word stays, no line is lit.
  r.release()
  await done
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.states).toEqual({ [key]: 'failed' })
  expect(props.active).toEqual([])
  expect(picked(await picture(ui))).toContain('↻ 1 failed')
  // It drops after its 20 s, not before.
  await w.clock.advance(10_000)
  await w.clock.settle()
  expect((await canvasProps(ui)).graph.edges).toHaveLength(2)
  expect((await canvasProps(ui)).graph.nodes.some(n => n.id === 'pair-1')).toBe(true)
  await w.clock.advance(12_000)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.graph.edges).toEqual([])
  expect(props.graph.nodes.some(n => n.id === 'pair-1')).toBe(false)
  expect(props.states).toEqual({})
  expect(props.active).toEqual([])
  expect(picked(await picture(ui))).not.toContain('↻')
  await ui.unmount()
})

test('check loop on the canvas: lines the graph has between the two planets stay as they are, and the check has its own two on the ring', async ($, on) => {
  const r = holdRig(on, checkFiles([{ id: 'e1', from: 'n1', to: 'n2' }, { id: 'e2', from: 'n2', to: 'n1' }]))
  const ui = await pane($, r.w)
  const done = r.report($)
  await r.w.clock.settle()
  const props = await canvasProps(ui)
  expect(props.graph.edges.map(e => e.id)).toEqual(['e1', 'e2', 'chk-1-c', 'chk-1-f'])
  expect(props.states).toEqual({ [cycleKey(['chk-1-c', 'chk-1-f'])]: 'verify 1/3' })
  expect(props.active).toEqual(['chk-1-c'])
  r.release()
  await done
  await ui.unmount()
})

test('check loop on the canvas: with one line between the two planets drawn, the ring still has its own two, in the drawing only', async ($, on) => {
  const r = holdRig(on, checkFiles([{ id: 'e1', from: 'n1', to: 'n2' }]))
  const ui = await pane($, r.w)
  const done = r.report($)
  await r.w.clock.settle()
  const props = await canvasProps(ui)
  expect(props.graph.edges.map(e => e.id)).toEqual(['e1', 'chk-1-c', 'chk-1-f'])
  expect(props.states).toEqual({ [cycleKey(['chk-1-c', 'chk-1-f'])]: 'verify 1/3' })
  expect(props.active).toEqual(['chk-1-c'])
  expect(r.w.saved().edges.map(e => e.id)).toEqual(['e1'])
  r.release()
  await done
  await ui.unmount()
})

test('check loop on the canvas: its lines and its loop are read-only: no delete, wire, reverse, label or loop settings, from the canvas or in the pane', async ($, on) => {
  const r = holdRig(on, checkFiles([{ id: 'e1', from: 'n1', to: 'n2' }]))
  const { w } = r
  const ui = await pane($, w)
  const done = r.report($)
  await w.clock.settle()
  const key = cycleKey(['chk-1-c', 'chk-1-f'])
  let n = 0
  const post = async (ops: unknown[], sel?: unknown) => {
    await ui.post({ nonce: `chk${++n}`, ops: ops.map((op, i) => ({ seq: i + 1, op })), ...(sel ? { sel } : {}) } as never, { in: CANVAS })
    await w.clock.settle()
  }
  await post([{ t: 'del', nodes: [], edges: ['chk-1-f'] }])
  await post([{ t: 'edge', id: 'chk-1-f', text: 'hello' }])
  await post([{ t: 'edge', id: 'chk-1-f', reverse: true }])
  await post([{ t: 'connect', edge: { id: 'chk-9-c', from: 'n1', to: 'n1', text: '' } }])
  await post([{ t: 'batch', ops: [{ t: 'del', nodes: [], edges: ['chk-1-f'] }, { t: 'edge', id: 'e1', text: 'x' }] }])
  const text = w.files.get(`${CONFIG}/agentgraph-panel/ui-log.txt`) ?? ''
  const refused = 'refused: the check loop is drawn while a verifier checks, and cannot be edited'
  expect(text).toContain(`op 1 del nodes - edges chk-1-f ${refused}`)
  expect(text).toContain(`op 1 edge ${refused}`)
  expect(text).toContain(`op 1 connect n1→n1 (chk-9-c) ${refused}`)
  expect(text).toContain(`op 1 batch ${refused}`)
  expect(text).not.toMatch(/ applied/)
  expect(w.saved().edges).toEqual([{ id: 'e1', from: 'n1', to: 'n2', text: '' }])
  // A delete naming a real line and a check line takes the real one only.
  await post([{ t: 'del', nodes: [], edges: ['chk-1-f', 'e1'] }])
  expect(w.saved().edges).toEqual([])
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([{ id: 'e1', from: 'n1', to: 'n2', text: '' }])
  // Picked, a check line or its loop opens no sheet: nothing of it is the pane's to settle or run.
  await post([{ t: 'cmd', cmd: 'details' }], { kind: 'edge', ids: ['chk-1-f'] })
  await post([{ t: 'cmd', cmd: 'details' }], { kind: 'loop', ids: [key] })
  expect(await ui.find({ type: 'Button', key: 'run' })).toBeUndefined()
  expect(await ui.find({ type: 'Input', key: 'goal' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^verifier → implementer$/ })).toBeUndefined()
  r.release()
  await done
  await ui.unmount()
})

test('check loop on the canvas: Delete on a picked check line says why and sends nothing', async ($, on) => {
  const r = holdRig(on, checkFiles())
  const { w } = r
  const ui = await pane($, w)
  const done = r.report($)
  await w.clock.settle()
  // The implementer's planet is at the left, its verifier's on the ring at the lower right: the line runs between them.
  await click(ui, 12, 7)
  await w.clock.settle()
  await ui.key({ key: 'delete', in: CANVAS })
  await w.clock.settle()
  expect((await picture(ui)).status()).toBe('check lines are drawn, not edited')
  expect(w.files.get(`${CONFIG}/agentgraph-panel/ui-log.txt`) ?? '').not.toMatch(/ del /)
  expect((await canvasProps(ui)).graph.edges).toHaveLength(2)
  r.release()
  await done
  await ui.unmount()
})

// The lines of a check, from the records alone: every phase, a twin, a helper, what is missing.
const rec = (p: Partial<Check>): Check => ({ n: 1, implId: 'a-1', implType: IMPL, round: 1, max: 3, phase: 'verify', at: 0, ...p })
const pair = () => ({ ...emptyGraph('T'), nodes: [node('n1', 'implementer', 6, 3), node('n2', 'verifier', 30, 3), node('sub-a-2', 'implementer-2', 6, 8), node('sub-v-2', 'verifier-2', 30, 8)] }) as Graph
const planets = (id: string | undefined, type: string) => (id === 'a-2' ? 'sub-a-2' : id === 'v-2' ? 'sub-v-2' : type === VERIFIER ? 'n2' : 'n1')

test('check lines: each phase is a word and one lit line', () => {
  const g = pair()
  const at = (p: Partial<Check>) => checkLines([rec(p)], g, planets)
  const key = cycleKey(['chk-1-c', 'chk-1-f'])
  expect(at({}).edges).toEqual([{ id: 'chk-1-c', from: 'n1', to: 'n2', text: 'check' }, { id: 'chk-1-f', from: 'n2', to: 'n1', text: 'fix' }])
  expect(at({})).toMatchObject({ states: { [key]: 'verify 1/3' }, active: ['chk-1-c'] })
  expect(at({ phase: 'fix' })).toMatchObject({ states: { [key]: 'fix 1/3' }, active: ['chk-1-f'] })
  expect(at({ phase: 'verify', round: 2 })).toMatchObject({ states: { [key]: 'verify 2/3' }, active: ['chk-1-c'] })
  expect(at({ phase: 'pass', round: 2 })).toMatchObject({ states: { [key]: 'passed' }, active: [] })
  expect(at({ phase: 'fail', round: 3 })).toMatchObject({ states: { [key]: 'failed' }, active: [] })
  // Every word fits the canvas's badge (14 characters).
  for (const p of ['verify', 'fix', 'pass', 'fail'] as const) expect(Object.values(at({ phase: p, round: 10, max: 10 }).states)[0]!.length).toBeLessThanOrEqual(14)
})

test('check lines: an existing pair is reused, one line is completed, and a twin has a loop of its own', () => {
  const both = { ...pair(), edges: [{ id: 'e1', from: 'n1', to: 'n2', text: '' }, { id: 'e2', from: 'n2', to: 'n1', text: '' }] }
  expect(checkLines([rec({})], both, planets)).toEqual({ edges: [], states: { [cycleKey(['e1', 'e2'])]: 'verify 1/3' }, active: ['e1'] })
  expect(checkLines([rec({ phase: 'fix' })], both, planets).active).toEqual(['e2'])
  const one = { ...pair(), edges: [{ id: 'e2', from: 'n2', to: 'n1', text: '' }] }
  expect(checkLines([rec({ phase: 'fix' })], one, planets)).toEqual({ edges: [{ id: 'chk-1-c', from: 'n1', to: 'n2', text: 'check' }], states: { [cycleKey(['chk-1-c', 'e2'])]: 'fix 1/3' }, active: ['e2'] })
  // Two checks at once, the second between the twins: two loops, two words.
  const got = checkLines([rec({}), rec({ n: 2, implId: 'a-2', verifierId: 'v-2', round: 2 })], pair(), planets)
  expect(got.edges.map(e => [e.id, e.from, e.to]).sort()).toEqual([
    ['chk-1-c', 'n1', 'n2'],
    ['chk-1-f', 'n2', 'n1'],
    ['chk-2-c', 'sub-a-2', 'sub-v-2'],
    ['chk-2-f', 'sub-v-2', 'sub-a-2'],
  ])
  expect(got.states).toEqual({ [cycleKey(['chk-1-c', 'chk-1-f'])]: 'verify 1/3', [cycleKey(['chk-2-c', 'chk-2-f'])]: 'verify 2/3' })
  expect([...got.active].sort()).toEqual(['chk-1-c', 'chk-2-c'])
})

test('check lines: nothing is drawn to a node that is not there, to itself, or twice between the same two', () => {
  const g = pair()
  expect(checkLines([rec({})], g, () => undefined)).toEqual({ edges: [], states: {}, active: [] })
  expect(checkLines([rec({})], g, () => 'gone')).toEqual({ edges: [], states: {}, active: [] })
  expect(checkLines([rec({})], g, () => 'n1')).toEqual({ edges: [], states: {}, active: [] })
  const twice = checkLines([rec({ n: 1 }), rec({ n: 2, phase: 'fix' })], g, planets)
  // The newest check of a pair is the one drawn.
  expect(twice.edges.map(e => e.id)).toEqual(['chk-2-c', 'chk-2-f'])
  expect(twice.active).toEqual(['chk-2-f'])
})

// A check's pair, from the records alone: the verifier is a planet on a ring with its implementer, set where there is room.
/** Roomy: an implementer and a team verifier planet far apart, a second implementer and its twin below them. */
const roomy = () =>
  ({ ...emptyGraph('T'), nodes: [node('n1', 'implementer', 40, 12), node('n2', 'verifier', 140, 12), node('sub-a-2', 'implementer-2', 40, 50), node('sub-v-2', 'verifier-2', 140, 50), sun(90, 30)] }) as Graph
const RING = { model: 'opus' }

test('check pairs: the verifier is a planet of its own, opposite the implementer on one ring, the check one half and the fix the other', () => {
  const g = roomy()
  const got = checkLines([rec({})], g, planets, RING)
  expect(got.nodes).toHaveLength(1)
  const v = got.nodes![0]!
  expect(v).toMatchObject({ id: 'pair-1', agent: 'verifier-3', model: 'opus', kind: 'preset' })
  expect(isPair(v)).toBe(true)
  expect(got.pairs).toEqual([{ n: 1, node: 'pair-1', impl: 'n1', was: 'n2' }])
  // Its lines run implementer → verifier (the check) and back (the fix), lit as the phase says.
  expect(got.edges).toEqual([{ id: 'chk-1-c', from: 'n1', to: 'pair-1', text: 'check' }, { id: 'chk-1-f', from: 'pair-1', to: 'n1', text: 'fix' }])
  expect(got).toMatchObject({ states: { [cycleKey(['chk-1-c', 'chk-1-f'])]: 'verify 1/3' }, active: ['chk-1-c'] })
  expect(checkLines([rec({ phase: 'fix' })], g, planets, RING).active).toEqual(['chk-1-f'])
  // The two planets sit opposite each other on a ring PAIR_SPAN across, centred between them: equal distance from its middle.
  const A = centreOf(g.nodes[0]!)
  const B = centreOf(v)
  const mid = { x: ((A.x + B.x) / 2) * 7.8, y: ((A.y + B.y) / 2) * 16 }
  const da = Math.hypot(A.x * 7.8 - mid.x, A.y * 16 - mid.y)
  const db = Math.hypot(B.x * 7.8 - mid.x, B.y * 16 - mid.y)
  expect(Math.abs(da - db)).toBeLessThan(1e-6)
  expect(Math.abs(da * 2 - PAIR_SPAN)).toBeLessThan(PAIR_SPAN * 0.2)
  expect(Math.abs(A.x * 7.8 + B.x * 7.8 - 2 * mid.x)).toBeLessThan(1e-6)
  expect(Math.abs(A.y * 16 + B.y * 16 - 2 * mid.y)).toBeLessThan(1e-6)
  // It stands clear of every other planet and the ring of all of them; the graph it was given is as it was.
  for (const n of g.nodes.slice(1)) expect(clash(footprint(n), footprint(v))).toBe(false)
  const box = pairBox(g.nodes[0]!, v)
  for (const n of g.nodes.slice(1)) {
    const f = footprint(n)
    expect(box.x0 < f.x1 && f.x0 < box.x1 && box.y0 < f.y1 && f.y0 < box.y1).toBe(false)
  }
  expect(g.nodes.map(n => n.id)).toEqual(['n1', 'n2', 'sub-a-2', 'sub-v-2', 'hub'])
  // The team's own verifier planet is not moved, nor drawn again: the ring's is a node of its own.
  expect(got.nodes!.some(n => n.id === 'n2')).toBe(false)
  expect(g.nodes.find(n => n.id === 'n2')).toMatchObject({ x: 140, y: 12 })
})

test('check pairs: it is set where there is room, beside the planet on its right, else below, above or at a corner; it follows the implementer', () => {
  const at = (x: number, y: number) => checkLines([rec({})], { ...emptyGraph('T'), nodes: [node('n1', 'implementer', x, y), node('n2', 'verifier', 400, 90)] } as Graph, planets, RING).nodes![0]!
  // In the open: on the right, level with it.
  expect(at(40, 20)).toMatchObject({ x: 56, y: 20 })
  // The implementer moved: the pair is set down from where it is now.
  expect(at(70, 30)).toMatchObject({ x: 86, y: 30 })
  // Against the right edge of the canvas there is no room beside it: the left.
  const edge = at(990, 30)
  expect(edge.y).toBe(30)
  expect(edge.x).toBeLessThan(990)
  // In the top left corner: nothing to the left or above, and the ring would leave the canvas below: the corner to the lower right.
  const corner = at(3, 1)
  expect(corner.x).toBeGreaterThan(3)
  expect(corner.y).toBeGreaterThanOrEqual(1)
  // A planet in the way on the right: the ring is set where the way is clear.
  const blocked = checkLines([rec({})], { ...emptyGraph('T'), nodes: [node('n1', 'implementer', 40, 20), node('n2', 'verifier', 400, 90), node('b', 'blocker', 56, 20)] } as Graph, planets, RING).nodes![0]!
  expect(blocked).not.toMatchObject({ x: 56, y: 20 })
  expect(clash(footprint(blocked), footprint(node('b', 'blocker', 56, 20)))).toBe(false)
})

test('check pairs: two checks at once are two rings, each with its own verifier, clear of each other and of every planet', () => {
  const g = roomy()
  const got = checkLines([rec({}), rec({ n: 2, implId: 'a-2', verifierId: 'v-2', round: 2 })], g, planets, RING)
  expect(got.nodes!.map(n => n.id).sort()).toEqual(['pair-1', 'pair-2'])
  expect(new Set(got.nodes!.map(n => n.agent)).size).toBe(2)
  expect(got.pairs!.map(p => [p.node, p.impl, p.was]).sort()).toEqual([['pair-1', 'n1', 'n2'], ['pair-2', 'sub-a-2', 'sub-v-2']])
  expect(got.edges.map(e => [e.id, e.from, e.to]).sort()).toEqual([
    ['chk-1-c', 'n1', 'pair-1'],
    ['chk-1-f', 'pair-1', 'n1'],
    ['chk-2-c', 'sub-a-2', 'pair-2'],
    ['chk-2-f', 'pair-2', 'sub-a-2'],
  ])
  const all = [...g.nodes, ...got.nodes!]
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) expect(clash(footprint(all[i]!), footprint(all[j]!))).toBe(false)
  const [r1, r2] = [pairBox(g.nodes[0]!, got.nodes!.find(n => n.id === 'pair-1')!), pairBox(g.nodes[2]!, got.nodes!.find(n => n.id === 'pair-2')!)]
  expect(r1.x0 < r2.x1 && r2.x0 < r1.x1 && r1.y0 < r2.y1 && r2.y0 < r1.y1).toBe(false)
  expect(got.states).toEqual({ [cycleKey(['chk-1-c', 'chk-1-f'])]: 'verify 1/3', [cycleKey(['chk-2-c', 'chk-2-f'])]: 'verify 2/3' })
})

test('check pairs: with no room anywhere beside the implementer the two are joined by straight lines, as before, and nothing is put on another planet', () => {
  // The implementer in the corner, every place round it taken by planets.
  const crowd = [] as ReturnType<typeof node>[]
  for (let y = 1; y < 60; y += 6) for (let x = 3; x < 200; x += 12) if (x !== 3 || y !== 1) crowd.push(node(`o-${x}-${y}`, `o${x}x${y}`, x, y))
  const g = { ...emptyGraph('T'), nodes: [node('n1', 'implementer', 3, 1), node('n2', 'verifier', 300, 90), ...crowd] } as Graph
  const got = checkLines([rec({})], g, planets, RING)
  expect(got.nodes).toEqual([])
  expect(got.pairs).toEqual([])
  expect(got.edges).toEqual([{ id: 'chk-1-c', from: 'n1', to: 'n2', text: 'check' }, { id: 'chk-1-f', from: 'n2', to: 'n1', text: 'fix' }])
  expect(got.active).toEqual(['chk-1-c'])
})

test('check pairs: the ring and its planet are drawn only: the saved graph, the undo steps and the agent files never have them, and they cannot be moved or deleted from a post', async ($, on) => {
  const r = holdRig(on, checkFiles())
  const { w } = r
  const ui = await pane($, w)
  const done = r.report($)
  await w.clock.settle()
  const props = await canvasProps(ui)
  const pairNode = props.graph.nodes.find(n => n.id === 'pair-1')
  expect(pairNode).toMatchObject({ agent: 'verifier-2', model: 'sonnet' })
  expect(props.graph.edges.map(e => e.id)).toEqual(['chk-1-c', 'chk-1-f'])
  // Not saved yet, and a real edit saved while it is drawn leaves it out.
  expect(w.saved().nodes.map(n => n.id)).toEqual(['n1', 'n2', 'hub'])
  await ui.post({ nonce: 'p1', ops: [{ seq: 1, op: { t: 'move', to: [{ id: 'n1', x: 7, y: 3 }] } }] } as never, { in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.map(n => n.id)).toEqual(['n1', 'n2', 'hub'])
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 7, y: 3 })
  expect(w.saved().edges).toEqual([])
  // The pair is drawn again beside the planet where it is now.
  const moved = await canvasProps(ui)
  const impl = moved.graph.nodes.find(n => n.id === 'n1')!
  const pairNow = moved.graph.nodes.find(n => n.id === 'pair-1')!
  expect(Math.hypot((pairNow.x - impl.x) * 7.8, (pairNow.y - impl.y) * 16)).toBeGreaterThan(PAIR_SPAN * 0.5)
  expect(Math.hypot((pairNow.x - impl.x) * 7.8, (pairNow.y - impl.y) * 16)).toBeLessThan(PAIR_SPAN * 1.6)
  // A post that moves or deletes it changes nothing saved; Undo takes back the real move and nothing of the pair.
  await ui.post({ nonce: 'p2', ops: [{ seq: 1, op: { t: 'move', to: [{ id: 'pair-1', x: 2, y: 2 }] } }, { seq: 2, op: { t: 'del', nodes: ['pair-1'], edges: [] } }] } as never, { in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.map(n => n.id)).toEqual(['n1', 'n2', 'hub'])
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 3 })
  expect(w.saved().nodes.map(n => n.id)).toEqual(['n1', 'n2', 'hub'])
  // No agent file was written for it.
  expect([...w.files.keys()].some(k => k.includes('pair'))).toBe(false)
  r.release()
  await done
  await ui.unmount()
})

// ---------------------------------------------------------------- a subagent's own check loop, on its card

const REVIEWER = 'agentgraph-panel:reviewer'
/** An agent file with front matter lines of its own (`more`: tools, disallowedTools, model). */
const agentWith = (name: string, description: string, more: string) => `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${more}---\n\nYou are ${name}.\n`
/** The agent files and the saved graphs, as text: what a card's loop settings must never write. */
const filesKept = (w: ReturnType<typeof world>) => JSON.stringify([...w.files].filter(([k]) => k.includes('/agents/') || k.startsWith(GRAPHS)))
/** A Select of the pane: its value, and its options as [value, label]. */
const selectOf = async (ui: Mounted, key: string) => {
  const s = await ui.find({ type: 'Select', key })
  return s ? { value: s.props.value, options: (s.props.options as { value: string; label: string }[]).map(o => [o.value, o.label]) } : undefined
}
let picks = 0
/** Picks a planet on the canvas, as a click on it does. */
const pick = async (ui: Mounted, w: ReturnType<typeof world>, id: string) => {
  await ui.post({ nonce: `pick${++picks}`, sel: { kind: 'node', ids: [id] } } as never, { in: CANVAS })
  await w.clock.settle()
}
const toggleSaid = async (ui: Mounted) => (await ui.find({ type: 'Button', key: 'loop-on' }))?.props.label
/** The loop's rounds scripted, with the panel's settings for it answered by `live` from how many agents it has started, and what it marked. */
function liveScripted(answers: (string | { ok: false; why: string })[], live: (asked: number) => { rounds?: number; checker?: string; off?: boolean }) {
  const s = scripted(answers)
  const marks: string[] = []
  const deps = { ...s.deps, mark: (m: { phase: string; round: number; max: number }) => void marks.push(`${m.phase} ${m.round}/${m.max}`), live: () => live(s.asked.length) }
  return { ...s, marks, deps }
}

test('subagent loop: a subagent card shows its check loop as plain settings, off for a helper until turned on, with the checker and the round limit each under its label; nothing is written', async ($, on) => {
  const files = twoAgents()
  files.set(`${CONFIG}/agents/code-checker.md`, agentWith('code-checker', 'Reviews diffs and checks tests.', 'disallowedTools: Edit, Write\nmodel: sonnet\n'))
  // Not checkers: one that names another vendor's model, one that cannot run a check, one that can write.
  files.set(`${CONFIG}/agents/gemini-check.md`, agentWith('gemini-check', 'Checks the work with Gemini 3.', 'disallowedTools: Edit, Write\n'))
  files.set(`${CONFIG}/agents/read-check.md`, agentWith('read-check', 'Checks by reading only.', 'disallowedTools: Edit, Write, Bash\n'))
  files.set(`${CONFIG}/agents/fix-check.md`, agentWith('fix-check', 'Checks and fixes.', 'tools: Read, Edit, Bash\n'))
  files.set(`${PROJECT}/.claude/agents/test-judge.md`, agentWith('test-judge', 'Judges the test runs.', 'tools: Read, Grep, Bash\n'))
  const w = world(on, files)
  const ui = await pane($, w)
  w.loops.push({ id: 'h-2', type: 'general-purpose', status: 'running', description: 'Find the callers', label: 'general-purpose', startTime: w.clock.now() })
  await w.clock.advance(6000)
  await w.clock.settle()
  const before = filesKept(w)
  const saved = JSON.stringify(w.saved())
  await pick(ui, w, 'sub-h-2')
  expect(await ui.find({ type: 'Text', text: 'Find the callers' })).toBeDefined()
  // A helper that is no implementer is not checked until the person turns it on.
  expect(await toggleSaid(ui)).toBe('☐ Check its work')
  expect(await ui.find({ type: 'Text', text: 'Not checked: its report goes to Claude as it is.' })).toBeDefined()
  expect(await boxOf(ui, 'subloop')).toBeUndefined()
  await stockIs(ui, 'loop-on', '☐ Check its work')
  await stockIs(ui, 'loop-default', 'Use for new subagents')
  await ui.press({ key: 'loop-on' })
  await w.clock.settle()
  expect(await toggleSaid(ui)).toBe('☑ Check its work')
  await stockIs(ui, 'loop-on', '☑ Check its work')
  // Turned on, the loop reads as a plain form: what it does and who works, then the checker and the limit, each with its
  // label above it; nothing in it is filled or bordered.
  const c = await boxOf(ui, 'subloop')
  expect(c).toBeDefined()
  expect(keysUnder(c)).toEqual(['subloop', 'subloop-says', 'subloop-check-field', 'loop-checker', 'subloop-rounds-field', 'subloop-rounds-row', 'loop-rounds'])
  expect(looksUnder(c)).toEqual([])
  expect(elsIn(await boxOf(ui, 'subloop-says')).map(t => [textOf(t), t.props.dimColor === true])).toEqual([
    ['Repeat until verifier passes, up to 3 rounds', false],
    ['General-purpose does the work', true],
  ])
  for (const [key, label, under] of [['subloop-check', 'Checked by', 'loop-checker'], ['subloop-rounds', 'Up to', 'subloop-rounds-row']]) {
    const [above, field] = elsIn(await boxOf(ui, `${key}-field`))
    expect(above?.props).toMatchObject({ size: 'caption', dimColor: true })
    expect(textOf(above)).toBe(label)
    expect(field?.props.key).toBe(under)
  }
  expect(await ui.find({ type: 'Text', text: 'Repeat until verifier passes, up to 3 rounds' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'General-purpose does the work' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Checked by' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'rounds; a FAIL goes back to a new pass' })).toBeDefined()
  // The checkers: the panel's verifier (the default) and reviewer, then each read-only Claude checker of yours or the project's.
  expect(await selectOf(ui, 'loop-checker')).toEqual({
    value: VERIFIER,
    options: [
      [VERIFIER, 'verifier'],
      [REVIEWER, 'reviewer'],
      ['code-checker', 'code-checker (yours)'],
      ['test-judge', 'test-judge (project)'],
    ],
  })
  expect(await selectOf(ui, 'loop-rounds')).toEqual({ value: '3', options: Array.from({ length: 10 }, (_, i) => [String(i + 1), String(i + 1)]) })
  expect(await ui.find({ type: 'Text', text: 'For this subagent alone. While a check runs, a new limit or checker applies from the next round, and turning it off stops the check after the current round.' })).toBeDefined()
  await ui.select({ key: 'loop-checker', value: 'code-checker' })
  await w.clock.settle()
  await ui.select({ key: 'loop-rounds', value: '1' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Repeat until code-checker passes, up to 1 round' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'round; a FAIL goes back to a new pass' })).toBeDefined()
  expect(await selectOf(ui, 'loop-checker')).toMatchObject({ value: 'code-checker' })
  expect(await selectOf(ui, 'loop-rounds')).toMatchObject({ value: '1' })
  // Off again, its settings go and are kept for when it is turned on.
  await ui.press({ key: 'loop-on' })
  await w.clock.settle()
  expect(await boxOf(ui, 'subloop')).toBeUndefined()
  await ui.press({ key: 'loop-on' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Repeat until code-checker passes, up to 1 round' })).toBeDefined()
  // Nothing of it is written, and the session's default is as it was.
  expect(filesKept(w)).toBe(before)
  expect(JSON.stringify(w.saved())).toBe(saved)
  expect(await ui.find({ type: 'Text', text: 'Coding subagents work as the implementer · a verifier checks their work, up to 3 times' })).toBeDefined()
  await ui.unmount()
})

test('subagent loop: a helper turned on goes through the loop when it reports, checked by the checker and up to the limit its card set, for it alone', async ($, on) => {
  const w = world(on, twoAgents())
  const seen: { type: string; prompt: string }[] = []
  let release: () => void = () => undefined
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  let n = 1
  on('agent.spawn', async (_, e) => {
    const input = e as unknown as Req
    const type = String(input.subagentType ?? input.subagent_type)
    seen.push({ type, prompt: String(input.prompt ?? '') })
    if (type === REVIEWER) await gate
    return { model: 'claude-sonnet-5-5', agentId: `h-${++n}` } as never
  })
  on('agent.report', (_, e) => ({ text: e.text }) as never)
  on('turn.complete', () => ({ text: '' }) as never)
  on('ui.notice', () => ({ value: undefined }) as never)
  const ui = await pane($, w)
  const at = w.clock.now()
  const ask = (id: string, description: string, prompt: string) =>
    $.agent.spawn({ tool_use_id: `toolu_${id}`, prompt, description, subagentType: 'Explore', provider: 'anthropic', parentModel: 'claude-opus-5-5', background: true } as never)
  await ask('2', 'Find the callers', 'Find every caller of parseConfig and list them with file and line.')
  await ask('3', 'Find the tests', 'Find the tests of parseConfig.')
  w.loops.push({ id: 'h-2', type: 'Explore', status: 'running', description: 'Find the callers', label: 'Explore', startTime: at }, { id: 'h-3', type: 'Explore', status: 'running', description: 'Find the tests', label: 'Explore', startTime: at + 1 })
  await w.clock.advance(6000)
  await w.clock.settle()
  const before = filesKept(w)
  await pick(ui, w, 'sub-h-2')
  await ui.press({ key: 'loop-on' })
  await w.clock.settle()
  await ui.select({ key: 'loop-checker', value: REVIEWER })
  await w.clock.settle()
  await ui.select({ key: 'loop-rounds', value: '5' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Repeat until reviewer passes, up to 5 rounds' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Explore does the work' })).toBeDefined()
  // Its report is held while the reviewer checks it: round 1 of 5, with its task and its report.
  const report = (agentId: string, text: string) => $.agent.report({ parentAgentId: undefined, provider: 'anthropic', status: 'completed', text, agentId, subagentType: 'Explore' } as never) as Promise<{ text?: string }>
  const done = report('h-2', 'parseConfig is called from src/cli.ts:40 and src/app.ts:12.')
  await w.clock.settle()
  const check = seen.at(-1)!
  expect(check.type).toBe(REVIEWER)
  expect(check.prompt).toContain('Find every caller of parseConfig and list them with file and line.')
  expect(check.prompt).toContain('parseConfig is called from src/cli.ts:40 and src/app.ts:12.')
  expect(check.prompt).toContain('You check pass 1 of Explore in a work/check loop (round 1 of 5)')
  expect(Object.values((await canvasProps(ui)).states ?? {})).toContain('verify 1/5')
  // While it runs the card is the loop's, with the same settings.
  expect(await ui.find({ type: 'Text', text: 'Repeat until reviewer passes, up to 5 rounds' })).toBeDefined()
  release()
  // The kit gives a plugin's spawn no agent id: the loop says so under the report, which is whole.
  expect((await done).text).toBe('parseConfig is called from src/cli.ts:40 and src/app.ts:12.\n\n---\nagentgraph-panel verifier loop could not run: round 1: reviewer started with no agent id to wait on.\n')
  await w.clock.settle()
  // The other helper of the same type was not turned on: its report goes as it is, and no checker is started.
  const spawned = seen.length
  expect((await report('h-3', 'The tests are in tests/config.test.ts.')).text).toBe('The tests are in tests/config.test.ts.')
  expect(seen).toHaveLength(spawned)
  expect(filesKept(w)).toBe(before)
  await ui.unmount()
})

test('subagent loop: a new checker and round limit set while a round runs apply from the next round', async () => {
  const s = liveScripted(['FAIL\nbad 1', 'Pass two.', 'FAIL\nbad 2', 'Pass three.', 'PASS\nok'], asked => (asked >= 1 ? { rounds: 5, checker: REVIEWER } : { rounds: 3, checker: VERIFIER }))
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'Pass one.', 3)
  expect(s.asked.map(a => a.subagentType)).toEqual([VERIFIER, IMPL, REVIEWER, IMPL, REVIEWER])
  expect(s.asked[0]!.prompt).toContain('round 1 of 3')
  expect(s.asked[2]!.prompt).toContain('round 2 of 5')
  expect(s.marks).toEqual(['verify 1/3', 'fix 1/5', 'verify 2/5', 'fix 2/5', 'verify 3/5', 'pass 3/5'])
  expect(out).toBe('Pass three.\n\n---\nagentgraph-panel verifier loop: PASS after 3 round(s).\nPASS\nok\n')
  // A limit set lower while round 1 runs ends the loop at it, with the FAIL footer as ever.
  const lower = liveScripted(['FAIL\nbad 1', 'Pass two.', 'FAIL\nbad 2', 'never asked'], asked => ({ rounds: asked >= 1 ? 2 : 3 }))
  expect(await runVerifierLoop(lower.deps, IMPL, TASK, 'Pass one.', 3)).toBe('Pass two.\n\n---\nagentgraph-panel verifier loop: FAIL after 2 round(s).\nThe last findings:\nFAIL\nbad 2\n')
  expect(lower.asked).toHaveLength(3)
  // Set to a round already used while the new pass works: the loop ends there, and says that pass was not checked.
  const used = liveScripted(['FAIL\nbad 1', 'Pass two.', 'never asked'], asked => ({ rounds: asked >= 2 ? 1 : 3 }))
  expect(await runVerifierLoop(used.deps, IMPL, TASK, 'Pass one.', 3)).toBe(
    'Pass two.\n\n---\nagentgraph-panel verifier loop: stopped after 1 round(s), the person set the round limit to 1 in the panel. The pass above was not checked.\nThe last findings:\nFAIL\nbad 1\n',
  )
  expect(used.asked).toHaveLength(2)
  expect(used.said).toContain('verifier loop stopped after round 1: the person set the round limit to 1 in the panel')
  expect(used.marks.at(-1)).toBe('fail 1/1')
  // Settings that cannot be read leave the loop as it was started: the panel's verifier and the rounds it was given.
  const broken = liveScripted(['FAIL\nbad', 'Pass two.', 'PASS\nok'], () => {
    throw new Error('gone')
  })
  expect(await runVerifierLoop(broken.deps, IMPL, TASK, 'Pass one.', 3)).toBe('Pass two.\n\n---\nagentgraph-panel verifier loop: PASS after 2 round(s).\nPASS\nok\n')
  expect(broken.asked.map(a => a.subagentType)).toEqual([VERIFIER, IMPL, VERIFIER])
  expect(broken.marks).toEqual(['verify 1/3', 'fix 1/3', 'verify 2/3', 'pass 2/3'])
})

test('subagent loop: the check turned off while it runs stops after the current round, and the report says the person stopped it', async () => {
  const s = liveScripted(['FAIL\nbad', 'never asked'], asked => ({ off: asked >= 1 }))
  const out = await runVerifierLoop(s.deps, IMPL, TASK, 'Report 1.', 3)
  expect(out).toBe('Report 1.\n\n---\nagentgraph-panel verifier loop: stopped after 1 round(s), the person turned the check off in the panel.\nThe last findings:\nFAIL\nbad\n')
  expect(s.asked).toHaveLength(1)
  expect(s.said).toContain('verifier loop stopped after round 1: the person turned the check off in the panel')
  expect(s.marks).toEqual(['verify 1/3', 'fail 1/3'])
  // Turned off while a new pass works: that pass's report, not checked, and the findings it was sent.
  const fixing = liveScripted(['FAIL\nbad', 'Report 2.', 'never asked'], asked => ({ off: asked >= 2 }))
  expect(await runVerifierLoop(fixing.deps, IMPL, TASK, 'Report 1.', 3)).toBe(
    'Report 2.\n\n---\nagentgraph-panel verifier loop: stopped after 1 round(s), the person turned the check off in the panel. The pass above was not checked.\nThe last findings:\nFAIL\nbad\n',
  )
  expect(fixing.asked.map(a => a.subagentType)).toEqual([VERIFIER, IMPL])
  // A round that passes still passes.
  const passing = liveScripted(['PASS\nok'], asked => ({ off: asked >= 1 }))
  expect(await runVerifierLoop(passing.deps, IMPL, TASK, 'Report 1.', 3)).toBe('Report 1.\n\n---\nagentgraph-panel verifier loop: PASS after 1 round(s).\nPASS\nok\n')
})

test('subagent loop: any subagent type goes round: the checker set for it checks, and a FAIL goes back to a new pass of the same type with its model', async () => {
  const input: { subagentType: string; description: string; model?: string }[] = []
  const answers = ['FAIL\nmissed one caller', 'Found three callers.', 'PASS\nall three are real']
  const deps = {
    run: async (i: { subagentType: string; description: string; prompt: string; model?: string }) => {
      input.push(i)
      return { ok: true as const, answer: answers.shift()! }
    },
    say: () => undefined,
    live: () => ({ checker: 'code-checker', rounds: 2 }),
  }
  const out = await runVerifierLoop(deps, 'Explore', 'Find the callers.', 'Found two callers.', 2, 'haiku')
  expect(input.map(i => [i.subagentType, i.model, i.description])).toEqual([
    ['code-checker', undefined, 'verify Explore pass 1'],
    ['Explore', 'haiku', 'Explore pass 2'],
    ['code-checker', undefined, 'verify Explore pass 2'],
  ])
  expect(out).toBe('Found three callers.\n\n---\nagentgraph-panel verifier loop: PASS after 2 round(s).\nPASS\nall three are real\n')
})

test('subagent loop: the verifier on a check ring edits the loop of the implementer it checks; a new limit shows on the ring at once, and nothing is saved', async ($, on) => {
  const r = holdRig(on, checkFiles())
  const { w } = r
  const ui = await pane($, w)
  const before = filesKept(w)
  const saved = JSON.stringify(w.saved())
  const done = r.report($)
  await w.clock.settle()
  const key = cycleKey(['chk-1-c', 'chk-1-f'])
  expect((await canvasProps(ui)).states).toEqual({ [key]: 'verify 1/3' })
  await pick(ui, w, 'pair-1')
  expect(await ui.find({ type: 'Text', text: /^verifier$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'The verifier of a check, drawn going round with the subagent it checks.' })).toBeDefined()
  expect(await toggleSaid(ui)).toBe('☑ Check its work')
  expect(await ui.find({ type: 'Text', text: 'Repeat until verifier passes, up to 3 rounds' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Implementer does the work' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^This edits the loop of the implementer it checks, for that subagent alone\. While a check runs/ })).toBeDefined()
  // A new limit: the ring says it on its next draw.
  await ui.select({ key: 'loop-rounds', value: '5' })
  await w.clock.settle()
  expect((await canvasProps(ui)).states).toEqual({ [key]: 'verify 1/5' })
  expect(await ui.find({ type: 'Text', text: 'Repeat until verifier passes, up to 5 rounds' })).toBeDefined()
  // A new checker, for the next round.
  await ui.select({ key: 'loop-checker', value: REVIEWER })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /^reviewer$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^verifier$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Repeat until reviewer passes, up to 5 rounds' })).toBeDefined()
  // Round 1 had started its verifier before: it ends as it was (the kit gives it no agent id).
  r.release()
  expect((await done).text).toBe('I added the flag.\n\n---\nagentgraph-panel verifier loop could not run: round 1: verifier started with no agent id to wait on.\n')
  await w.clock.settle()
  expect((await canvasProps(ui)).states).toEqual({ [key]: 'failed' })
  expect(filesKept(w)).toBe(before)
  expect(JSON.stringify(w.saved())).toBe(saved)
  await ui.unmount()
})

test("subagent loop: Use for new subagents makes a card's loop this session's default for new coding subagents, said in the mode line; those already started keep theirs", async ($, on) => {
  const r = spawnRig(on)
  const { w } = r
  const ui = await pane($, w)
  // Two implementers started before the default is set (the first joins the graph, the second is a planet of its own by the sun), and a research helper.
  await r.spawn($, 'general-purpose')
  await r.spawn($, 'general-purpose', { tool_use_id: 'toolu_2', description: 'Research caching', prompt: 'Find out how other teams cache API responses and summarize what you find.' })
  await r.spawn($, 'general-purpose', { tool_use_id: 'toolu_4', description: 'Rename the helper', prompt: 'Rename getUser to loadUser across src/ and update the call sites.' })
  expect(r.started.map(s => s.type)).toEqual([IMPL, 'general-purpose', IMPL])
  const at = w.clock.now()
  w.loops.push(
    { id: 'ag-1', type: IMPL, status: 'running', description: 'Add the flag', label: 'implementer', startTime: at },
    { id: 'ag-2', type: 'general-purpose', status: 'running', description: 'Research caching', label: 'general-purpose', startTime: at + 1 },
    { id: 'ag-3', type: IMPL, status: 'running', description: 'Rename the helper', label: 'implementer', startTime: at + 2 },
  )
  await w.clock.advance(6000)
  await w.clock.settle()
  const before = filesKept(w)
  // An implementer's card has its loop on, as userConfig sets it.
  await pick(ui, w, 'sub-ag-3')
  expect(await ui.find({ type: 'Text', text: 'Another implementer subagent of this chat, working beside the first one.' })).toBeDefined()
  expect(await toggleSaid(ui)).toBe('☑ Check its work')
  expect(await ui.find({ type: 'Text', text: 'Repeat until verifier passes, up to 3 rounds' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Implementer does the work' })).toBeDefined()
  // The helper's loop, turned on with a reviewer and two rounds, made the default.
  await pick(ui, w, 'sub-ag-2')
  await ui.press({ key: 'loop-on' })
  await w.clock.settle()
  await ui.select({ key: 'loop-rounds', value: '2' })
  await w.clock.settle()
  await ui.select({ key: 'loop-checker', value: REVIEWER })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Coding subagents work as the implementer · a verifier checks their work, up to 3 times' })).toBeDefined()
  await ui.press({ key: 'loop-default' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Coding subagents work as the implementer · reviewer checks their work, up to 2 times, for this session' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /New coding subagents of this session start with this loop\.$/ })).toBeDefined()
  // The next coding subagent starts with it, and says so under its call.
  await r.spawn($, 'general-purpose', { tool_use_id: 'toolu_3', description: 'Fix the bug', prompt: 'Fix the off-by-one in src/page.ts.' })
  expect(r.started[3]!).toMatchObject({ id: 'ag-4', type: IMPL })
  expect(r.notices.at(-1)).toMatchObject({ tool_use_id: 'toolu_3' })
  expect(r.notices.at(-1)!.text).toContain('started as implementer, the default for coding work; reviewer checks its work, as set in the panel for this session.')
  const fresh = await r.report($, { agentId: 'ag-4', subagentType: IMPL, text: 'Fixed it.' })
  expect(r.started[4]!.type).toBe(REVIEWER)
  expect(String(r.started[4]!.input.prompt)).toContain('round 1 of 2')
  expect(fresh.text).toBe('Fixed it.\n\n---\nagentgraph-panel verifier loop could not run: round 1: reviewer started with no agent id to wait on.\n')
  // The implementers started before keep the panel's verifier and userConfig's three rounds.
  const old = await r.report($, { agentId: 'ag-1', subagentType: IMPL, text: 'I added the flag.' })
  expect(r.started[5]!.type).toBe(VERIFIER)
  expect(String(r.started[5]!.input.prompt)).toContain('round 1 of 3')
  expect(old.text).toBe('I added the flag.\n\n---\nagentgraph-panel verifier loop could not run: round 1: verifier started with no agent id to wait on.\n')
  await r.report($, { agentId: 'ag-3', subagentType: IMPL, text: 'Renamed it.' })
  expect(r.started[6]!.type).toBe(VERIFIER)
  // In memory only: no agent file and no saved graph is written.
  expect(filesKept(w)).toBe(before)
  // The session started again has userConfig's loop again.
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Coding subagents work as the implementer · a verifier checks their work, up to 3 times' })).toBeDefined()
  await ui.unmount()
})

test('subagent loop: an implementer whose check is turned off on its card reports as it is; the other implementer is still checked', async ($, on) => {
  const r = spawnRig(on)
  const { w } = r
  const ui = await pane($, w)
  await r.spawn($, 'general-purpose')
  await r.spawn($, 'general-purpose', { tool_use_id: 'toolu_2', description: 'Rename the helper', prompt: 'Rename getUser to loadUser across src/ and update the call sites.' })
  const at = w.clock.now()
  w.loops.push({ id: 'ag-1', type: IMPL, status: 'running', description: 'Add the flag', label: 'implementer', startTime: at }, { id: 'ag-2', type: IMPL, status: 'running', description: 'Rename the helper', label: 'implementer', startTime: at + 1 })
  await w.clock.advance(6000)
  await w.clock.settle()
  await pick(ui, w, 'sub-ag-2')
  await ui.press({ key: 'loop-on' })
  await w.clock.settle()
  expect(await toggleSaid(ui)).toBe('☐ Check its work')
  expect((await r.report($, { agentId: 'ag-2', subagentType: IMPL, text: 'Renamed it.' })).text).toBe('Renamed it.')
  expect(r.started.map(s => s.type)).toEqual([IMPL, IMPL])
  expect((await r.report($, { agentId: 'ag-1', subagentType: IMPL, text: 'I added the flag.' })).text).toBe('I added the flag.\n\n---\nagentgraph-panel verifier loop could not run: round 1: verifier started with no agent id to wait on.\n')
  expect(r.started.map(s => s.type)).toEqual([IMPL, IMPL, VERIFIER])
  await ui.unmount()
})

// [columns, surface, the engine draws in pixels, the toolbar's lines]. The desktop has no toolbar: the canvas's own buttons are in its
// corner. The terminal keeps one of plain Buttons, `[ Fit ]`, one row a line; 3D view needs a fine engine.
const FIT_CASES: [number, Surface, boolean, number][] = [
  [44, 'desktop', true, 0],
  [80, 'desktop', true, 0],
  [44, 'desktop', false, 0],
  [24, 'desktop', false, 0],
  [44, 'terminal', true, 1],
  [30, 'terminal', true, 2],
  [24, 'terminal', false, 2],
]
for (const [cols, surface, fine, lines] of FIT_CASES) {
  test(`19. the canvas leaves room for the whole toolbar at ${cols} columns on the ${surface}${fine ? ', on a fine engine' : ''}: the graph row, the canvas, ${lines} line${lines === 1 ? '' : 's'} of buttons and the mode line fit the body`, async ($, on) => {
    const BODY = 26
    const w = world(on, twoAgents(), false, fine)
    const ui = await finePane($, w, cols, ROWS, surface)
    if (ui === undefined) return
    const height = ((await ui.find({ type: 'Client', key: CANVAS }))!.props as { height: number }).height
    if (lines === 0) {
      // No toolbar: the graph row, the canvas and the mode line.
      expect(await boxOf(ui, 'tools')).toBeUndefined()
      expect(1 + height + 1).toBe(BODY)
      await ui.unmount()
      return
    }
    const tools = (await boxOf(ui, 'tools'))!
    // Each Button is its words in `[ ` and ` ]`; they wrap at the pane's width with a column between.
    const widths = kidsIn(tools).filter(k => k !== false && k !== undefined && k !== null).map(k => String((k as { props?: { label?: string } }).props?.label ?? textOf(k)).length + 4)
    expect(widths.length).toBe(fine ? 4 : 3)
    let got = 1
    let x = 0
    for (const wd of widths) {
      if (x > 0 && x + 1 + wd > cols) {
        got++
        x = wd
      } else x += (x > 0 ? 1 : 0) + wd
    }
    expect(got).toBe(lines)
    // The graph row, the canvas, the toolbar (a row a line and a row between lines) and the mode line.
    const used = 1 + height + (lines + (lines - 1)) + 1
    expect(used).toBe(BODY)
    await ui.unmount()
  })
}

test('python launcher: AGENTGRAPH_PYTHON is the only candidate when set; on Windows py -3 comes first; on macOS and Linux Homebrew follows python3', () => {
  expect(pythonCandidates('win32', {})).toEqual([['py', '-3'], ['python'], ['python3']])
  expect(pythonCandidates('posix', {})).toEqual([['python3'], ['/opt/homebrew/bin/python3'], ['/usr/local/bin/python3'], ['python']])
  expect(pythonCandidates('darwin', { AGENTGRAPH_PYTHON: '' })[0]).toEqual(['python3'])
  expect(pythonCandidates('linux', { AGENTGRAPH_PYTHON: '   ' })[0]).toEqual(['python3'])
  expect(pythonCandidates('win32', { AGENTGRAPH_PYTHON: '  /opt/py/bin/python3  ' })).toEqual([['/opt/py/bin/python3']])
  expect(pythonCandidates('posix', { AGENTGRAPH_PYTHON: '"  "' })[0]).toEqual(['python3'])
  expect(pythonCandidates('win32', { AGENTGRAPH_PYTHON: ' " " ' })[0]).toEqual(['py', '-3'])
  expect(pythonCandidates('posix', { AGENTGRAPH_PYTHON: '"C:\\Python 3\\python.exe"' })).toEqual([['C:\\Python 3\\python.exe']])
  expect(platformOf('Windows_NT', '/x')).toBe('win32')
  expect(platformOf(undefined, 'C:\\Users\\x\\plugin')).toBe('win32')
  expect(platformOf(undefined, '/tmp/agtest-plugin')).toBe('posix')
})

type Launch = (argv: string[]) => { exitCode: number; stdout: string; stderr: string }

/** Just enough of the plugin's API for `builder`: the session's folder, two environment variables, no files, and a process runner that answers each run with `launch` (a throw is a launcher that could not start). */
function launcherApi(variables: Record<string, string>, launch: Launch): Parameters<typeof builder>[0] {
  const api = {
    session: { cwd: async () => PROJECT },
    env: { get: async (name: string) => (name === 'HOME' ? HOME : name === 'CLAUDE_CONFIG_DIR' ? CONFIG : variables[name]) },
    fs: {
      read: async () => {
        throw new Error('ENOENT')
      },
      write: async () => undefined,
      exists: async () => false,
    },
    clock: { now: async () => 0 },
    plugin: { root: PLUGIN },
    process: { run: async (argv: string[]) => ({ ...launch(argv), isStdoutTruncated: false, isStderrTruncated: false }) },
  }
  return api as unknown as Parameters<typeof builder>[0]
}

test('python launcher: a launcher that throws or prints no answer falls through to the next Python; a real ccbuild answer, ok or not, is final', async () => {
  // python3 cannot start (ENOENT), the Homebrew one is a stub that only writes to stderr, the next prints no JSON, then python answers.
  const tried: string[] = []
  const first = launcherApi({}, argv => {
    tried.push(argv[0]!)
    if (argv[0] === 'python3') throw new Error('spawn python3 ENOENT')
    if (argv[0] === '/opt/homebrew/bin/python3') return { exitCode: 9009, stdout: '', stderr: 'Python was not found; run without arguments to install from the Store' }
    if (argv[0] === '/usr/local/bin/python3') return { exitCode: 0, stdout: 'not json at all', stderr: '' }
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, pong: 1 }), stderr: '' }
  })
  expect(await builder(first, { op: 'ping' })).toEqual({ ok: true, pong: 1 })
  expect(tried).toEqual(['python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', 'python'])

  // A real refusal from ccbuild stops at once: no other Python is asked.
  const asked: string[] = []
  const refused = launcherApi({}, argv => {
    asked.push(argv[0]!)
    return { exitCode: 0, stdout: JSON.stringify({ ok: false, error: 'no structure folder was named' }), stderr: '' }
  })
  expect(await builder(refused, { op: 'sync' })).toEqual({ error: 'no structure folder was named' })
  expect(asked).toEqual(['python3'])

  // Nothing ran anywhere: one error that says why.
  const none = await builder(
    launcherApi({}, () => {
      throw new Error('spawn ENOENT')
    }),
    { op: 'sync' },
  )
  expect(none.error).toContain('Python 3 was not found')
  expect(none.error).toContain('spawn ENOENT')
})

test('python launcher: AGENTGRAPH_PYTHON is run alone, and when it fails nothing else is tried', async () => {
  const tried: string[][] = []
  const api = launcherApi({ AGENTGRAPH_PYTHON: '/opt/chosen/python3' }, argv => {
    tried.push(argv.slice(0, -1))
    throw new Error('spawn /opt/chosen/python3 ENOENT')
  })
  const got = await builder(api, { op: 'sync' })
  expect(tried).toEqual([['/opt/chosen/python3']])
  expect(got.error).toContain('AGENTGRAPH_PYTHON')
})

test('python launcher: on Windows the first command is py -3, then python, then python3', async () => {
  const tried: string[][] = []
  const api = launcherApi({ OS: 'Windows_NT' }, argv => {
    tried.push(argv.slice(0, -1))
    return argv[0] === 'python3' ? { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' } : { exitCode: 9009, stdout: '', stderr: 'Python was not found' }
  })
  expect(await builder(api, { op: 'sync' })).toEqual({ ok: true })
  expect(tried).toEqual([['py', '-3'], ['python'], ['python3']])
})

test('python launcher: a run that times out is final: no other Python is asked to do the same work again', async () => {
  const tried: string[] = []
  const api = launcherApi({}, argv => {
    tried.push(argv[0]!)
    throw new Error('process timed out after 60000ms')
  })
  const got = await builder(api, { op: 'loop-start' })
  expect(tried).toEqual(['python3'])
  expect(got.error).toContain('loop-start')
  expect(got.error).toContain('took longer')
  // A result that says it timed out is the same.
  const flagged: string[] = []
  const second = launcherApi({}, argv => {
    flagged.push(argv[0]!)
    return { exitCode: 143, stdout: '', stderr: '', isTimedOut: true } as never
  })
  expect((await builder(second, { op: 'sync' })).error).toContain('took longer')
  expect(flagged).toEqual(['python3'])
})


test('Auto mode: Claude Code reads the Auto rule first at its next prompt; Ask leaves the section as it was; a toggle needs no reload', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const team = async () => ((await $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools: ['Read', 'Edit', 'Bash', 'Agent'], outputStyle: null, traits: [], } as never)).sections.find(x => x.id === TEAM_SECTION))!.text
  const RULE = 'Mode: AUTO. The user explicitly turned on Auto mode: do not pause to ask clarifying questions or wait for plan approval. Make sensible judgment calls, delegate and verify end-to-end, and stop only for truly destructive/irreversible actions or hard blockers.'
  const asked = await team()
  expect(asked.startsWith('# Agent graph: the team of this session')).toBe(true)
  expect(asked).not.toContain('Mode: AUTO')
  await ui.post({ nonce: 'am0', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'runs' } }] }, { in: CANVAS })
  await w.clock.settle()
  await ui.press({ key: 'mode-auto' })
  await w.clock.settle()
  expect(w.saved().mode).toBe('auto')
  const auto = await team()
  expect(auto.startsWith(`${RULE}\n\n# Agent graph: the team of this session`)).toBe(true)
  expect(auto.slice(RULE.length).trim()).toBe(asked.trim())
  await ui.press({ key: 'mode-ask' })
  await w.clock.settle()
  expect(await team()).toBe(asked)
  expect('mode' in w.saved()).toBe(false)
  await ui.unmount()
})

test('Auto mode and presets are kept by a stored graph and cleaned when they are not sound', async () => {
  const g = cleanGraph({ ...emptyGraph('X'), mode: 'auto', presets: { Fast: { planner: 'haiku', 'Bad Name': 'opus', coder: 'nope' }, '': { a: 'opus' }, Empty: {}, Many: 5 } })
  expect(g.mode).toBe('auto')
  expect(g.presets).toEqual({ Fast: { planner: 'haiku' } })
  const plain = cleanGraph({ ...emptyGraph('X'), mode: 'sure', presets: {} })
  expect('mode' in plain).toBe(false)
  expect('presets' in plain).toBe(false)
  expect(applyOp(g, { t: 'mode', mode: 'ask' }).mode).toBeUndefined()
  expect(invertOp(g, { t: 'mode', mode: 'ask' })).toEqual({ t: 'mode', mode: 'auto' })
})

test('Auto mode: a VP reads the Auto rule first through the graph tool, as the Chief of Staff does; Ask leaves its text as it was', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const RULE = 'Mode: AUTO. The user explicitly turned on Auto mode: do not pause to ask clarifying questions or wait for plan approval. Make sensible judgment calls, delegate and verify end-to-end, and stop only for truly destructive/irreversible actions or hard blockers.'
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'researcher'], text: 'Look and read in parallel.' })
  const asked = String((await vpView($, w, 'oracle')).result)
  expect(asked).toContain('# Agent graph: your team (crew)')
  expect(asked).not.toContain('Mode: AUTO')
  await ui.post({ nonce: 'am1', ops: [{ seq: 1, op: { t: 'cmd', cmd: 'runs' } }] }, { in: CANVAS })
  await w.clock.settle()
  await ui.press({ key: 'mode-auto' })
  await w.clock.settle()
  expect(w.saved().mode).toBe('auto')
  const auto = String((await vpView($, w, 'oracle')).result)
  expect(auto.startsWith(`${RULE}\n\n# Agent graph: your team (crew)`)).toBe(true)
  expect(auto.slice(RULE.length).trim()).toBe(asked.trim())
  expect(auto.split(RULE).length).toBe(2)
  await ui.press({ key: 'mode-ask' })
  await w.clock.settle()
  expect(String((await vpView($, w, 'oracle')).result)).toBe(asked)
  await ui.unmount()
})

// ---------------------------------------------------------------- council seats: names that follow the model, and + Add seat

test('councillorName: councillor-MODEL when free, -2, -3 when taken, and a valid current name is kept', () => {
  expect(core.councillorName('opus', [])).toBe('councillor-opus')
  expect(core.councillorName('haiku', ['councillor-opus', 'councillor-sonnet'])).toBe('councillor-haiku')
  expect(core.councillorName('inherit', [])).toBe('councillor-inherit')
  expect(core.councillorName('opus', ['councillor-opus'])).toBe('councillor-opus-2')
  expect(core.councillorName('opus', new Set(['councillor-opus', 'councillor-opus-2']))).toBe('councillor-opus-3')
  // A name that already fits the model is kept, with or without a number, so nothing churns.
  expect(core.councillorName('opus', ['councillor-opus'], 'councillor-opus')).toBe('councillor-opus')
  expect(core.councillorName('opus', ['councillor-opus', 'councillor-opus-2'], 'councillor-opus-2')).toBe('councillor-opus-2')
  // The model changed: the old name is let go, and a free base name is taken.
  expect(core.councillorName('sonnet', ['councillor-opus'], 'councillor-opus')).toBe('councillor-sonnet')
  expect(core.councillorName('sonnet', ['councillor-sonnet', 'councillor-opus-2'], 'councillor-opus-2')).toBe('councillor-sonnet-2')
  // Taken by someone else is not kept; another name of the same model is not a match.
  expect(core.councillorName('opus', ['councillor-opus', 'councillor-opus-x'], 'councillor-opus-x')).toBe('councillor-opus-2')
  expect(core.councillorName('opus', [], 'councillor-opusx')).toBe('councillor-opus')
})

test('presetOp: an unsaved council seat is named for its new model; a saved or team seat keeps its name', () => {
  const g = {
    ...emptyGraph('T'),
    nodes: [
      { id: 'a', agent: 'councillor-opus', x: 0, y: 0, model: 'opus', kind: 'draft' },
      { id: 'b', agent: 'councillor-haiku', x: 0, y: 0, model: 'haiku', kind: 'mine' },
      { id: 'c', agent: 'councillor-fable', x: 0, y: 0, model: 'fable', kind: 'preset' },
      { id: 'd', agent: 'planner', x: 0, y: 0, model: 'haiku', kind: 'draft' },
    ],
  } as Graph
  const op = core.presetOp(g, {}, 'sonnet')
  expect(op).toEqual({
    t: 'batch',
    ops: [
      { t: 'node', id: 'a', model: 'sonnet', agent: 'councillor-sonnet' },
      { t: 'node', id: 'b', model: 'sonnet' },
      { t: 'node', id: 'c', model: 'sonnet' },
      { t: 'node', id: 'd', model: 'sonnet' },
    ],
  })
})

test('+ Add seat: on the council card it adds a draft seat on the first model the council lacks, in the team, with its card open; its model sets its name, Save writes its file, and the council lists it', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const open = async (id: string) => {
    await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: [id] } }, { in: CANVAS })
    await w.clock.settle()
  }
  await open('t-council')
  expect((await ui.find({ type: 'Button', key: 'council-add-seat' }))?.props.label).toBe('+ Add seat')
  await ui.press({ key: 'council-add-seat' })
  await w.clock.settle()
  // The three default seats are all on haiku, so the first new one is on opus, the first model of opus, sonnet, haiku, fable the council lacks.
  let g = w.saved()
  const seat = seatOf(g, 'councillor-opus')
  expect(seat).toMatchObject({ kind: 'draft', model: 'opus', group: 'council' })
  expect(g.teams[0]!.members).toEqual(['t-councillor-haiku', 't-councillor-haiku-2', 't-councillor-haiku-3', seat.id])
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  // Its card is open, the name and the model as made, a description and instructions for a seat.
  expect(await ui.find({ type: 'Input', key: 'name' })).toMatchObject({ props: { value: 'councillor-opus' } })
  expect((await ui.find({ type: 'Select', key: 'model' }))?.props.value).toBe('opus')
  expect(String((await ui.find({ type: 'Input', key: 'description' }))?.props.value)).toMatch(/^A seat on the council/)
  expect(String((await ui.find({ type: 'Input', key: 'prompt' }))?.props.value)).toMatch(/independent angle/)
  // Another model: the name follows (haiku, haiku-2 and haiku-3 are taken, so -4).
  await ui.select({ key: 'model', value: 'haiku' })
  await w.clock.settle()
  expect((await ui.find({ type: 'Input', key: 'name' }))?.props.value).toBe('councillor-haiku-4')
  // A model whose name is free takes the plain name.
  await ui.select({ key: 'model', value: 'inherit' })
  await w.clock.settle()
  expect((await ui.find({ type: 'Input', key: 'name' }))?.props.value).toBe('councillor-inherit')
  await ui.select({ key: 'model', value: 'opus' })
  await w.clock.settle()
  await ui.press({ key: 'save' })
  await w.clock.settle()
  expect(w.files.get(`${CONFIG}/agents/councillor-opus.md`)).toMatch(/^---\nname: councillor-opus\n(?:.*\n)*?model: opus\n/)
  g = w.saved()
  expect(g.nodes.find(n => n.id === seat.id)).toMatchObject({ agent: 'councillor-opus', model: 'opus', kind: 'mine' })
  expect(g.teams[0]!.members).toContain(seat.id)
  // The council's own view lists the new seat among its members.
  const view = String((await vpView($, w, 'council')).result)
  expect(view).toContain('- `councillor-opus`, opus. Use for:')
  expect(view).toContain('- Council council: councillor-haiku, councillor-haiku-2, councillor-haiku-3, councillor-opus.')
  // Another seat: opus is seated now, so sonnet is the first model the council lacks.
  await open('t-council')
  await ui.press({ key: 'council-add-seat' })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'councillor-sonnet')).toMatchObject({ kind: 'draft', model: 'sonnet' })
  await ui.unmount()
})

test('+ Add seat: the seats sit in a Roman senate round the council, mirrored, grouped, never touching, smaller and in more tiers as the council grows', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const open = async () => {
    await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'team', ids: ['team-council'] } }, { in: CANVAS })
    await w.clock.settle()
  }
  const radii: number[] = []
  for (const total of [3, 4, 8, 16, 20]) {
    while ((await canvasProps(ui)).graph.teams[0]!.members.length < total) {
      await open()
      await ui.press({ key: 'council-add-seat' })
      await w.clock.settle()
    }
    const g = (await canvasProps(ui)).graph
    const team = g.teams[0]!
    const lead = g.nodes.find(n => n.id === team.lead)!
    const seats = team.members.map(id => g.nodes.find(n => n.id === id)!)
    expect(seats.length).toBe(total)
    const r = core.seatRadius(total)
    radii.push(r)
    const off = seats.map(n => ({ x: (n.x - lead.x) * core.CELL_W, y: (n.y - lead.y) * core.CELL_H }))
    // Mirrored about the line from the sun through the council (straight down on the starting graph), and no two seats touch.
    const cells = new Set(seats.map(n => `${n.x - lead.x},${n.y - lead.y}`))
    for (const n of seats) expect(cells.has(`${-(n.x - lead.x)},${n.y - lead.y}`)).toBe(true)
    off.forEach((a, i) => off.slice(i + 1).forEach(b => expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(2 * r + 2)))
    // Grouped round the council, below its name, not scattered; every seat is a seat of the council in the drawing's sizes.
    for (const a of off) expect(Math.hypot(a.x, a.y)).toBeLessThan(230)
    expect(core.isInOrbit(g, team)).toBe(true)
    for (const n of seats) expect(core.nodeRadius(g, n)).toBe(r)
    expect(core.nodeRadius(g, lead)).toBe(PLANET_R)
    expect(core.seatsOf(g).size).toBe(total)
  }
  // Smaller as more sit: 3 and 4 seats at 11, 8 at 9, 16 at 7, 20 at 6.
  expect(radii).toEqual([11, 11, 9, 7, 6])
  await ui.unmount()
})

test('+ Add seat: with every model seated the new seat is sonnet, named councillor-sonnet-2 when councillor-sonnet is taken; a name typed by the person is not renamed by the model', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const open = async (kind: string, id: string) => {
    await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind, ids: [id] } }, { in: CANVAS })
    await w.clock.settle()
  }
  // From the council's sheet this time.
  await open('team', 'team-council')
  expect((await ui.find({ type: 'Button', key: 'council-add-seat' }))?.props.label).toBe('+ Add seat')
  await ui.press({ key: 'council-add-seat' })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'councillor-opus')).toBeDefined()
  await open('team', 'team-council')
  await ui.press({ key: 'council-add-seat' })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'councillor-sonnet')).toMatchObject({ kind: 'draft', model: 'sonnet' })
  await open('team', 'team-council')
  await ui.press({ key: 'council-add-seat' })
  await w.clock.settle()
  expect(seatOf(w.saved(), 'councillor-fable')).toMatchObject({ kind: 'draft', model: 'fable' })
  await open('team', 'team-council')
  await ui.press({ key: 'council-add-seat' })
  await w.clock.settle()
  // Seated now: haiku (three), opus, sonnet, fable. The next falls back to sonnet.
  const fifth = w.saved().nodes.find(n => n.agent === 'councillor-sonnet-2')
  expect(fifth).toMatchObject({ kind: 'draft', model: 'sonnet' })
  await ui.input({ key: 'name', text: 'skeptic' })
  await ui.select({ key: 'model', value: 'fable' })
  await w.clock.settle()
  expect((await ui.find({ type: 'Input', key: 'name' }))?.props.value).toBe('skeptic')
  await ui.unmount()
})

test('+ Add seat: a preset renames the unsaved seat for its new model and keeps what was typed; the team seats keep their names', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: ['t-council'] } }, { in: CANVAS })
  await w.clock.settle()
  await ui.press({ key: 'council-add-seat' })
  await w.clock.settle()
  await ui.input({ key: 'description', text: 'Argues the other side.' })
  await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'runs' } }] }, { in: CANVAS })
  await w.clock.settle()
  await ui.press({ key: 'presets-toggle' })
  await w.clock.settle()
  await ui.press({ key: 'preset-max-opus' })
  await w.clock.settle()
  const g = w.saved()
  const seat = g.nodes.find(n => n.kind === 'draft')!
  expect(seat).toMatchObject({ agent: 'councillor-opus', model: 'opus' })
  expect(g.nodes.filter(n => n.agent.startsWith('councillor-') && n.kind === 'preset').map(n => n.agent).sort()).toEqual(['councillor-haiku', 'councillor-haiku-2', 'councillor-haiku-3'])
  await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: [seat.id] } }, { in: CANVAS })
  await w.clock.settle()
  expect((await ui.find({ type: 'Input', key: 'name' }))?.props.value).toBe('councillor-opus')
  expect((await ui.find({ type: 'Select', key: 'model' }))?.props.value).toBe('opus')
  expect((await ui.find({ type: 'Input', key: 'description' }))?.props.value).toBe('Argues the other side.')
  await ui.unmount()
})

// ---------------------------------------------------------------- every team works like the council: + Add member, members are sessions, the manager orchestrates

test('memberName and memberPrefix: any team member named for its model, PREFIX-MODEL then -2, -3; a typed name has no prefix', () => {
  expect(core.memberName('implementer', 'sonnet', [])).toBe('implementer-sonnet')
  expect(core.memberName('implementer', 'sonnet', ['implementer-sonnet'])).toBe('implementer-sonnet-2')
  expect(core.memberName('implementer', 'sonnet', ['implementer-sonnet', 'implementer-sonnet-2'], 'implementer-sonnet-2')).toBe('implementer-sonnet-2')
  expect(core.memberName('implementer', 'opus', ['implementer-sonnet'], 'implementer-sonnet')).toBe('implementer-opus')
  // The council's names are the same helper's.
  expect(core.councillorName('opus', ['councillor-opus'])).toBe(core.memberName('councillor', 'opus', ['councillor-opus']))
  expect(core.memberPrefix('implementer-sonnet')).toBe('implementer')
  expect(core.memberPrefix('implementer-haiku-12')).toBe('implementer')
  expect(core.memberPrefix('councillor-opus-2')).toBe('councillor')
  for (const typed of ['implementer', 'implementer-fast', 'councillor-skeptic', 'planner-opus', 'implementer-opus-1', 'implementer-opus-x']) expect(core.memberPrefix(typed)).toBeUndefined()
})

test('presetOp: an unsaved workforce member named for its model follows the new model; a typed name and a saved member keep theirs', () => {
  const g = {
    ...emptyGraph('T'),
    nodes: [
      { id: 'a', agent: 'implementer-sonnet', x: 0, y: 0, model: 'sonnet', kind: 'draft' },
      { id: 'b', agent: 'implementer-fast', x: 0, y: 0, model: 'sonnet', kind: 'draft' },
      { id: 'c', agent: 'implementer-haiku', x: 0, y: 0, model: 'haiku', kind: 'mine' },
      { id: 'd', agent: 'councillor-skeptic', x: 0, y: 0, model: 'haiku', kind: 'draft' },
    ],
  } as Graph
  expect(core.presetOp(g, {}, 'opus')).toEqual({
    t: 'batch',
    ops: [
      { t: 'node', id: 'a', model: 'opus', agent: 'implementer-opus' },
      { t: 'node', id: 'b', model: 'opus' },
      { t: 'node', id: 'c', model: 'opus' },
      { t: 'node', id: 'd', model: 'opus' },
    ],
  })
})

test('+ Add member: on a workforce manager\'s card and the workforce\'s sheet it adds a draft implementer-style member named for its model, in the team, card open; its model sets its name, a typed name stays, Save writes a leaf, and the manager lists it', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const open = async (kind: string, id: string) => {
    await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind, ids: [id] } }, { in: CANVAS })
    await w.clock.settle()
  }
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer'] })
  const crew = () => w.saved().teams.find(t => t.name === 'crew')!
  // The manager's card has + Add member; a council's has + Add seat, not + Add member.
  await open('node', 't-oracle')
  expect((await ui.find({ type: 'Button', key: 'team-add-member' }))?.props.label).toBe('+ Add member')
  expect(await ui.find({ type: 'Button', key: 'council-add-seat' })).toBeUndefined()
  await ui.press({ key: 'team-add-member' })
  await w.clock.settle()
  let g = w.saved()
  const first = seatOf(g, 'implementer-sonnet')
  expect(first).toMatchObject({ kind: 'draft', model: 'sonnet' })
  expect(crew().members).toEqual(['t-explorer', first.id])
  expect(new Set(g.nodes.map(n => `${n.x},${n.y}`)).size).toBe(g.nodes.length)
  expect(await ui.find({ type: 'Input', key: 'name' })).toMatchObject({ props: { value: 'implementer-sonnet' } })
  expect(String((await ui.find({ type: 'Input', key: 'description' }))?.props.value)).toMatch(/^A member of a workforce/)
  expect(String((await ui.find({ type: 'Input', key: 'prompt' }))?.props.value)).toMatch(/work\/check loop/)
  // Another model: the name follows it.
  await ui.select({ key: 'model', value: 'opus' })
  await w.clock.settle()
  expect((await ui.find({ type: 'Input', key: 'name' }))?.props.value).toBe('implementer-opus')
  await ui.press({ key: 'save' })
  await w.clock.settle()
  const file = w.files.get(`${CONFIG}/agents/implementer-opus.md`)!
  expect(file).toMatch(/^---\nname: implementer-opus\n(?:.*\n)*?model: opus\n/)
  expect(file).toContain('disallowedTools: Agent')
  expect(crew().members).toContain(first.id)
  // From the workforce's sheet: the next one is implementer-sonnet again, then -2.
  const crewId = crew().id
  await open('team', crewId)
  expect((await ui.find({ type: 'Button', key: 'team-add-member' }))?.props.label).toBe('+ Add member')
  await ui.press({ key: 'team-add-member' })
  await w.clock.settle()
  await open('team', crewId)
  await ui.press({ key: 'team-add-member' })
  await w.clock.settle()
  g = w.saved()
  expect(seatOf(g, 'implementer-sonnet')).toMatchObject({ kind: 'draft' })
  const third = seatOf(g, 'implementer-sonnet-2')
  expect(third).toMatchObject({ kind: 'draft', model: 'sonnet' })
  expect(crew().members).toHaveLength(4)
  // A name the person typed is not renamed by the model.
  await ui.input({ key: 'name', text: 'builder' })
  await ui.select({ key: 'model', value: 'haiku' })
  await w.clock.settle()
  expect((await ui.find({ type: 'Input', key: 'name' }))?.props.value).toBe('builder')
  // The council's sheet has + Add seat and no + Add member.
  await open('team', 'team-council')
  expect(await ui.find({ type: 'Button', key: 'team-add-member' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'council-add-seat' })).toBeDefined()
  // The manager's own view lists the saved member, and runs its members as sessions.
  const view = String((await vpView($, w, 'oracle')).result)
  expect(view).toContain('- `implementer-opus`, opus. Use for:')
  expect(view).toContain('- Workforce crew: explorer, implementer-opus, implementer-sonnet, implementer-sonnet-2.')
  await ui.unmount()
})

/** The keys of the Buttons, Selects and Inputs on the pane, in the order drawn. */
const controlKeys = async (ui: Mounted) => {
  const out: string[] = []
  walkAll(await ui.drawn(), e => {
    if (e.type === 'Button' || e.type === 'Select' || e.type === 'Input') out.push(String(e.props?.key))
  })
  return out
}

test('group controls come first on an agent card: a manager\'s team button and + Add member, a council manager\'s + Add seat, above Model, Instructions and Remove', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  const open = async (kind: string, id: string) => {
    await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind, ids: [id] } }, { in: CANVAS })
    await w.clock.settle()
  }
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer'] })
  const crewId = w.saved().teams.find(t => t.name === 'crew')!.id
  await open('node', 't-oracle')
  let keys = await controlKeys(ui)
  const below = ['model', 'prompt', 'save', 'remove']
  expect(keys.indexOf(`open-team-${crewId}`)).toBeGreaterThanOrEqual(0)
  expect(keys.indexOf('team-add-member')).toBeGreaterThan(keys.indexOf(`open-team-${crewId}`))
  for (const k of below.filter(x => keys.includes(x))) expect(keys.indexOf('team-add-member'), k).toBeLessThan(keys.indexOf(k))
  expect(keys.indexOf('team-add-member')).toBeLessThan(keys.indexOf('remove'))
  // The group row sits right under the header, and a manager is not offered to lead again.
  expect(keys.indexOf('close')).toBeLessThan(keys.indexOf(`open-team-${crewId}`))
  expect(keys).not.toContain('make-group-lead')
  // A council's manager: its team button, then + Add seat, first.
  await open('node', 't-council')
  keys = await controlKeys(ui)
  expect(keys).toContain('open-team-team-council')
  expect(keys).toContain('council-add-seat')
  expect(keys.indexOf('council-add-seat')).toBeGreaterThan(keys.indexOf('open-team-team-council'))
  for (const k of below.filter(x => keys.includes(x))) expect(keys.indexOf('council-add-seat'), k).toBeLessThan(keys.indexOf(k))
  expect(keys.indexOf('council-add-seat')).toBeLessThan(keys.indexOf('remove'))
  // A member of a team has its team's button on top and can still lead one of its own.
  await open('node', 't-explorer')
  keys = await controlKeys(ui)
  expect(keys.indexOf(`open-team-${crewId}`)).toBeLessThan(keys.indexOf('remove'))
  expect(keys).toContain('make-group-lead')
  await ui.unmount()
})

test('Make group lead: first on a card that leads nothing; one press makes a workforce it manages with a default draft member, in one undo step, and opens the team sheet with + Add member ready', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: ['t-oracle'] } }, { in: CANVAS })
  await w.clock.settle()
  const keys = await controlKeys(ui)
  expect(keys.indexOf('make-group-lead')).toBeGreaterThan(keys.indexOf('close'))
  for (const k of ['remove', 'loop-self']) expect(keys.indexOf('make-group-lead'), k).toBeLessThan(keys.indexOf(k))
  expect((await ui.find({ type: 'Button', key: 'make-group-lead' }))?.props.label).toBe('Make group lead')
  await ui.press({ key: 'make-group-lead' })
  await w.clock.settle()
  const g = w.saved()
  const team = g.teams.find(t => t.lead === 't-oracle')!
  expect(team).toMatchObject({ kind: 'workforce', members: [expect.any(String)] })
  expect(g.nodes.find(n => n.id === team.members[0])).toMatchObject({ agent: 'implementer-sonnet', kind: 'draft' })
  expect(g.teams.filter(t => t.lead === 't-oracle')).toHaveLength(1)
  // The team's sheet is open, with + Add member one press away.
  expect(await ui.find({ type: 'Input', key: 'team-name' })).toMatchObject({ props: { value: team.name } })
  expect(await ui.find({ type: 'Button', key: 'team-add-member' })).toBeDefined()
  // Back on the manager's card it is now a group lead: its team and + Add member, no Make group lead.
  await ui.post({ nonce: `ask${++asks}`, ops: [{ seq: 1, op: { t: 'cmd', cmd: 'details' } }], sel: { kind: 'node', ids: ['t-oracle'] } }, { in: CANVAS })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: `open-team-${team.id}` })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'make-group-lead' })).toBeUndefined()
  await ui.unmount()
})

test('routing text: every group goes through its manager only, members are sessions (Members requested / Seats requested), and no group is stood in for', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'researcher'] })
  for (const name of ['implementer', 'designer']) await callGraph($, w, { action: 'add_agent', name })
  await callGraph($, w, { action: 'team', name: 'scouts', kind: 'workforce', agents: ['implementer', 'designer'] })
  const text = (await teamSection($))!.text
  expect(text).toContain("Do not start the members yourself. All of this workforce's work goes to oracle only, with `Members requested: N` when a number of members is asked for; never stand in for it with other agents or by yourself.")
  expect(text).toContain('Do not start the members yourself. Every question for this council goes to council only, with `Seats requested: N` when a number of seats is asked for; never stand in for it with other agents or by yourself.')
  expect(text).toContain('Every request for a group goes to its manager only, with `Members requested: N` for a workforce or `Seats requested: N` for a council when a number is asked for: never call its members directly, and never stand in for a group with other agents or by yourself.')
  expect(text).toMatch(/VP: it manages crew \(explorer, researcher\)\. Give it the whole question or piece of work, never the pieces for its members; it runs its own team, as the orchestrator of its own chat, and returns one settled result\./)
  // A workforce the main chat manages: the main chat runs its members as sessions itself.
  expect(text).toContain('- Workforce scouts: implementer, designer. Plan the split yourself, start a member on each part at the same time, then check and combine the results. A member is a session, not an agent: when the brief says `Members requested: N`, run N member sessions')
  await ui.unmount()
})

test('routing text for a manager: whatever agent leads a team is the orchestrator of its own chat and runs it like the Chief of Staff, members as sessions', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'researcher'] })
  for (const name of ['reviewer', 'designer', 'verifier']) await callGraph($, w, { action: 'add_agent', name })
  await callGraph($, w, { action: 'team', name: 'panel', kind: 'council', manager: 'reviewer', agents: ['designer', 'verifier'] })
  for (const lead of ['oracle', 'reviewer', 'council']) {
    const view = String((await vpView($, w, lead)).result)
    expect(view).toContain('You are the orchestrator of your own chat: whoever started you hands you the goal, you drive your team to it, and you never hand the driving back.')
    expect(view).toContain('- Plan first: split your brief into parts')
    expect(view).toContain('- Fan out: run independent pieces at the same time')
    expect(view).toContain('- Treat each member you start as a work/check loop')
    expect(view).toContain('- Dispatch on return, always')
    expect(view).toContain('- Keep your own graph of the sub-work')
    expect(view).toContain('- Stay inside your team')
    expect(view).toContain('- Never hand the driving back: do not ask whoever started you to start your members')
    expect(view).toContain('- Return one settled, verified result to whoever started you')
  }
  const crew = String((await vpView($, w, 'oracle')).result)
  expect(crew).toContain('then check and combine the results. A member is a session, not an agent: when the brief says `Members requested: N`, run N member sessions, starting the members in turn (round-robin), each on its own distinct part, in parallel batches of up to 8 Agent calls per message; never refuse or quietly shrink N.')
  const panel = String((await vpView($, w, 'reviewer')).result)
  expect(panel).toContain('A seat is a session, not an agent: when the brief says `Seats requested: N`, run N seat sessions, starting the members in turn (round-robin)')
  await ui.unmount()
})

test('council routing: equal seat sessions per model (round N up to a multiple of the models), and a real adversarial argument in round 2+', async ($, on) => {
  const w = world(on, teamFiles())
  const ui = await pane($, w)
  // The default council is three Haiku seats, one model, and every graph text says so.
  const g = (await canvasProps(ui)).graph
  expect(['councillor-haiku', 'councillor-haiku-2', 'councillor-haiku-3'].map(n => seatOf(g, n).model)).toEqual(['haiku', 'haiku', 'haiku'])
  expect(g.nodes.some(n => ['councillor-fable', 'councillor-opus', 'councillor-sonnet'].includes(n.agent))).toBe(false)
  // The council's own brief carries the equal-per-model rule, whoever manages it.
  const own = String((await vpView($, w, 'council')).result)
  expect(own).toContain('an equal number of seat sessions from each distinct model')
  expect(own).toContain('round N up to the next multiple of M (24: 8 per model)')
  expect(own).toContain('balance the sessions per model rather than cycling names')
  expect(own).toContain('never refuse or quietly shrink N')
  // The main chat is told the council argues rather than agrees politely.
  expect(String((await teamSection($))!.text)).toContain('fight each other\'s answers to the death (an adversarial critique, never polite agreement)')
  // Round 2 is an argument: every seat challenges a peer by letter and none caves without proof.
  expect(own).toContain('to fight in an adversarial critique, not to review politely')
  expect(own).toContain('no polite filler ("great point"), no hedging, no averaging')
  expect(own).toContain('attack the strongest rival position by seat letter at its load-bearing assumption')
  expect(own).toContain('a failure mode designed to kill it')
  expect(own).toContain('concede only when an actual refutation kills it (naming the exact proof or evidence)')
  expect(own).toContain('never cave to a majority without concrete counter-evidence')
  expect(own).toContain('Never skip round 2 on a non-trivial question')
  expect(own).toContain('until each survivor has survived direct attempts to kill it')
  await ui.unmount()
})

test('a manager started as a subagent gets its own team in its brief, whatever agent it is; other agents, forks and resumes are started as asked', async ($, on) => {
  const r = spawnRig(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  await callGraph($, r.w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'oracle', agents: ['explorer', 'researcher'] })
  await r.spawn($, 'agentgraph-panel:oracle')
  const brief = String(r.started.at(-1)!.input.prompt)
  expect(brief.startsWith('Add the flag.\nScope: src/a.ts\n\n---\n')).toBe(true)
  expect(brief).toContain('# Agent graph: your team (crew)')
  expect(brief).toContain('You are `oracle`, a VP')
  expect(brief).toContain('You are the orchestrator of your own chat')
  expect(brief).toContain('- `agentgraph-panel:explorer`, haiku. Use for:')
  // The shipped council leads its seats the same way.
  await r.spawn($, 'agentgraph-panel:council')
  expect(String(r.started.at(-1)!.input.prompt)).toContain('# Agent graph: your team (council)')
  // A member, a fork, a resume, and a brief that carries the team already are left as asked.
  for (const [type, more] of [['agentgraph-panel:explorer', {}], ['agentgraph-panel:oracle', { fork: true }], ['agentgraph-panel:oracle', { resume: { agentId: 'ag-1' } }], ['agentgraph-panel:oracle', { prompt: 'Go.\n# Agent graph: your team (crew)' }]] as const) {
    await r.spawn($, type, more)
    expect(String(r.started.at(-1)!.input.prompt)).toBe('prompt' in more ? more.prompt : 'Add the flag.\nScope: src/a.ts')
  }
})

test('graph tool team: a manager whose own file denies the Agent tool is named in the answer, as it cannot start its members', async ($, on) => {
  const files = teamFiles()
  files.set(`${CONFIG}/agents/planner.md`, '---\nname: planner\ndescription: "Plans."\nmodel: sonnet\ndisallowedTools: Agent, WebFetch\n---\n\nYou are planner.\n')
  const w = world(on, files)
  const ui = await pane($, w)
  await callGraph($, w, { action: 'add_agent', name: 'planner' })
  const made = await callGraph($, w, { action: 'team', name: 'crew', kind: 'workforce', manager: 'planner', agents: ['explorer'] })
  expect(String(made.result)).toContain("Workforce crew: planner manages explorer. planner's file denies the Agent tool, so it cannot start its members yet: the person saves it again from its card in the panel, which lifts the denial.")
  // A manager that may start agents is not warned about.
  const fine = await callGraph($, w, { action: 'team', name: 'crew2', kind: 'workforce', manager: 'oracle', agents: ['researcher'] })
  expect(String(fine.result)).not.toContain('denies the Agent tool')
  await ui.unmount()
})
