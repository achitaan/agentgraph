import { expect, mock, test } from 'claude-code/testing'
import type { Mounted as Drawing } from 'claude-code/testing'

import { cleanGraph, cycles, emptyGraph } from './graph'
import type { GNode, Graph, Path, Team } from './graph'
import { CANVAS, VERSION } from './canvas-key'
import { withFields } from './register'

// The pane around the canvas: one quiet row with the graph list, the canvas
// nearly its whole height, and the sheets the canvas asks for under it (add,
// details, runs). The world beneath is fake, as in register.test.tsx: files in
// a Map (never on disk), made-up HOME and config folders, and bin/ccbuild.py
// answered in memory, so no loop ever really runs.

const HOME = '/tmp/agpanel-home'
const CONFIG = `${HOME}/.claude`
const PLUGIN = '/tmp/agpanel-plugin'
const PROJECT = '/tmp/agpanel-proj'
const GRAPHS = `${CONFIG}/agentgraph-panel/graphs`
const COLS = 44
const ROWS = 16
const BODY_ROWS = 26
/** The canvas's rows on the desktop: all but the graph row and the mode line (its buttons are in its own corner, so there is no toolbar). */
const FULL = BODY_ROWS - 2

const PANE = {
  plugin: 'agentgraph-panel',
  component: 'Pane',
  requestId: 'agentgraph',
  props: { title: 'Agent graph', isFocused: true, bodyColumns: COLS, placement: 'dock', scroll: { offset: 0, bodyRows: BODY_ROWS }, view: {} },
} as const

type On = Parameters<typeof mock.clock>[0]
type Engine = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[0]
type Req = Record<string, unknown>
type Mounted = Drawing<'desktop', 'Pane'>
type El = { type?: string; props?: Record<string, unknown>; children?: unknown[] }

const agentFile = (name: string, description: string, model = 'sonnet') => `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nmodel: ${model}\n---\n\nYou are ${name}.\n`
const node = (id: string, agent: string, x: number, y: number) => ({ id, agent, x, y, model: 'sonnet', kind: 'mine' })
const sun = (x: number, y: number) => ({ id: 'hub', agent: 'claude-code', x, y, model: 'inherit', kind: 'hub' })

/** planner at (6,3), coder at (30,3), the sun at (38,10), in a graph called Test; the agentgraph plugin installed, with a preset verifier. */
function twoAgents(edges: [string, string, string][] = [], paths: Path[] = []): Map<string, string> {
  const files = new Map([
    [`${CONFIG}/plugins/installed_plugins.json`, JSON.stringify({ version: 2, plugins: { 'agentgraph@agentgraph': [{ installPath: PLUGIN }] } })],
    [`${PLUGIN}/bin/agentgraph`, '#!/bin/sh\n'],
    [`${PLUGIN}/claude/agents/verifier.md`, agentFile('verifier', 'Checks one pass.', 'haiku')],
    [`${CONFIG}/agents/planner.md`, agentFile('planner', 'Plans.')],
    [`${CONFIG}/agents/coder.md`, agentFile('coder', 'Codes.')],
    [`${CONFIG}/agents/reviewer.md`, agentFile('reviewer', 'Reviews.', 'opus')],
  ])
  const g = { ...emptyGraph('Test'), nodes: [node('n1', 'planner', 6, 3), node('n2', 'coder', 30, 3), sun(38, 10)], edges: edges.map(([id, from, to]) => ({ id, from, to, text: '' })), paths }
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  return files
}

/** The same graph with more on it: planets (a preset, a project agent, a joined one), teams, paths. */
function plus(files: Map<string, string>, more: { nodes?: Partial<GNode>[]; teams?: Team[] }): Map<string, string> {
  const g = JSON.parse(files.get(`${GRAPHS}/test.json`)!) as Graph
  g.nodes.push(...(more.nodes ?? []).map(n => ({ x: 20, y: 12, model: 'sonnet', kind: 'preset', ...n }) as GNode))
  g.teams.push(...(more.teams ?? []))
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  return files
}

/** The world beneath the panel. `run` is what loop-status says of r1 next; `syncError` makes every sync fail. */
function world(on: On, files: Map<string, string>, syncError = '') {
  const clock = mock.clock(on)
  mock.env(on, { HOME, CLAUDE_CONFIG_DIR: CONFIG })
  mock.store(on, {})
  const asked: Req[] = []
  const state: { run: Record<string, unknown> } = { run: { id: 'r1', status: 'queued', attempt: 0, limit: 3, cost: -1, seconds: 0 } }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: PROJECT }))
  // The session's graph is the file named by its id.
  on('session.id', () => ({ value: 'test' }))
  on('command.register', () => ({ value: { command: 'agentgraph' } }))
  // The system prompt as the engine composes it, before any plugin adds to it.
  on('prompt.compose', () => ({ sections: [{ id: 'core', text: 'You are Claude Code.', scope: 'shared' as const }] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.focus', () => ({ value: {} }) as never)
  const kids = (dir: string) => {
    const seen = new Map<string, 'file' | 'dir'>()
    for (const f of files.keys()) {
      if (!f.startsWith(`${dir}/`)) continue
      const [first, ...rest] = f.slice(dir.length + 1).split('/')
      seen.set(first!, rest.length ? 'dir' : 'file')
    }
    return seen
  }
  on('fs.read', (_, e) => (files.has(e.path) ? { value: files.get(e.path)! } : { deny: `ENOENT: ${e.path}` }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) || kids(e.path).size > 0 }))
  on('fs.list', (_, e) => {
    const seen = kids(e.path)
    if (seen.size === 0) return { deny: `ENOENT: ${e.path}` }
    return { value: [...seen].map(([name, kind]) => ({ name, kind, size: kind === 'file' ? files.get(`${e.path}/${name}`)!.length : 0, mtimeMs: 0, isLink: false })) }
  })
  on('fs.stat', (_, e) =>
    files.has(e.path) ? { value: { kind: 'file' as const, size: files.get(e.path)!.length, mtimeMs: 0, isLink: false } } : kids(e.path).size ? { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } } : { deny: `ENOENT: ${e.path}` },
  )
  on('process.run', (_, e) => {
    const isBuilder = e.argv.some(a => a.endsWith('/bin/ccbuild.py'))
    const req = JSON.parse(e.init?.stdin ?? '{}') as Req
    if (isBuilder) asked.push(req)
    const doc = !isBuilder ? { ok: false, error: 'not ccbuild' } : answer(req)
    return { value: { exitCode: 0, stdout: JSON.stringify(doc), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const answer = (req: Req): unknown => {
    switch (req.op) {
      case 'sync':
        if (syncError) return { ok: false, error: syncError }
        return { ok: true, flows: Object.fromEntries(cycles(cleanGraph(req.graph)).map(c => [c.key, `flow-${c.n}`])), skipped: [], notes: [] }
      case 'loop-start':
        return { ok: true, run: { id: 'r1', status: 'queued', text: 'run r1 started', trial: req.trial !== undefined } }
      case 'loop-status':
        return { ok: true, run: { ...state.run, id: req.run } }
      case 'files-list': {
        const tree: Record<string, unknown[]> = {
          '': [{ name: 'src', path: 'src', kind: 'dir', size: 0 }, { name: 'README.md', path: 'README.md', kind: 'file', size: 5 }],
          src: [{ name: 'a.ts', path: 'src/a.ts', kind: 'file', size: 17 }],
        }
        return req.root === 'graph' ? { ok: true, root: 'graph', path: '', entries: [] } : { ok: true, root: req.root, path: req.path, entries: tree[String(req.path)] ?? [] }
      }
      case 'files-read':
        return req.path === 'src/a.ts' ? { ok: true, root: req.root, path: req.path, size: 17, truncated: false, text: 'line one\nline two' } : { ok: false, error: 'that is not a file' }
      default:
        return { ok: true }
    }
  }
  const saved = (slug = 'test') => JSON.parse(files.get(`${GRAPHS}/${slug}.json`) ?? 'null') as Graph
  const last = (op: string) => [...asked].reverse().find(r => r.op === op)
  return { clock, asked, files, saved, state, last }
}

async function pane($: Engine, w: ReturnType<typeof world>) {
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.resize({ columns: COLS, rows: ROWS, in: CANVAS })
  await w.clock.settle()
  return ui
}

/** The pane on the terminal, which draws its canvas in cells and keeps a toolbar of plain Buttons under it. */
async function terminalPane($: Engine, w: ReturnType<typeof world>) {
  await $.session.start({ cwd: PROJECT, surface: 'terminal', isInteractive: true })
  const ui = (await $.ui.mount({ ...PANE, surface: 'terminal' })) as unknown as Mounted
  await ui.resize({ columns: COLS, rows: ROWS, in: CANVAS })
  await w.clock.settle()
  return ui
}

const kidsOf = (e: El): unknown[] => (Array.isArray(e.children) ? e.children : Array.isArray(e.props?.children) ? (e.props!.children as unknown[]) : e.props?.children !== undefined ? [e.props.children] : [])
/** Every element of the pane's own tree (the canvas's is a tree of its own). */
async function elements(ui: Mounted): Promise<El[]> {
  const out: El[] = []
  const walk = (n: unknown) => {
    if (n === null || typeof n !== 'object') return
    out.push(n as El)
    for (const k of kidsOf(n as El)) walk(k)
  }
  walk(await ui.drawn())
  return out
}

let seq = 0
/** What a canvas says: ops, and (when given) what is picked. */
async function say(ui: Mounted, w: ReturnType<typeof world>, ops: unknown[], sel?: { kind: string; ids: string[] }) {
  await ui.post({ nonce: 'tp', ops: ops.map(op => ({ seq: ++seq, op })), ...(sel ? { sel } : {}) } as never, { in: CANVAS })
  await w.clock.settle()
}
const cmd = (c: string) => ({ t: 'cmd', cmd: c })
const value = async (ui: Mounted, key: string) => (await ui.find({ key }))?.props.value
const textOf = (n: unknown): string => (typeof n === 'string' ? n : typeof n === 'number' ? String(n) : n !== null && typeof n === 'object' ? kidsOf(n as El).map(textOf).join('') : '')
/** The element with this key, wherever it is in the pane. */
const byKey = async (ui: Mounted, key: string) => (await elements(ui)).find(e => e.props?.key === key)
/** The keys of the buttons and selects the pane shows, in the order drawn. */
const controls = async (ui: Mounted) => (await elements(ui)).filter(e => e.type === 'Button' || e.type === 'Select').map(e => String(e.props?.key))
const optionsOf = async (ui: Mounted, key: string) => (((await ui.find({ type: 'Select', key }))?.props.options ?? []) as { value: string; label: string }[]).map(o => [o.value, o.label])
const canvasProps = async (ui: Mounted) => (await ui.find({ type: 'Client', key: CANVAS }))!.props.props as Record<string, unknown>

// ---------------------------------------------------------------- the pane

test("the pane: one quiet header row with the session's one graph, its agents and its use, then the canvas with its own buttons in its corner; no toolbar on the desktop; no sync text", async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  const all = await elements(ui)
  // The buttons of the pane while no sheet is open: the graph's own name, which opens its details (a session has one graph, so there is
  // no list of them). The canvas's buttons are drawn in its corner by the canvas itself, so the desktop has no toolbar of words.
  expect(all.filter(e => e.type === 'Button').map(e => [e.props?.key, e.props?.label, e.props?.plain])).toEqual([['graph', 'Test', true]])
  expect(all.some(e => e.props?.key === 'tools')).toBe(false)
  for (const word of ['Fit', 'Add agent', 'Runs', 'Zoom in', 'Zoom out', '3D view']) expect(await ui.find({ type: 'Text', text: word })).toBeUndefined()
  expect(all.some(e => e.type === 'Select')).toBe(false)
  // The header row: the name, the count, and (on the right) the version; no sentence about how Claude reads the team.
  const row = (await byKey(ui, 'graph-row'))!
  expect(textOf(row)).toBe(`2 agentsv${VERSION}`)
  expect(textOf(await ui.find({ type: 'Text', text: '2 agents' }))).toBe('2 agents')
  expect(await ui.find({ type: 'Text', text: `v${VERSION}` })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /this session's team|graph tool|works by it/ })).toBeUndefined()
  expect((await ui.find({ type: 'Client', key: CANVAS }))?.props.height).toBe(FULL)
  // The canvas sits in a Box that clips what it draws.
  expect(all.find(e => e.type === 'Box' && kidsOf(e).some(k => (k as El)?.type === 'Client'))?.props?.overflow).toBe('hidden')
  // A compose that leaves the graph out (a worker has no team) changes nothing in the pane; one that adds the section adds it to the prompt only.
  const compose = (tools: string[]) => $.prompt.compose({ model: 'claude-opus-5-5', promptModel: 'claude-opus-5-5', surfaces: ['desktop'], tools, outputStyle: null, traits: [] } as never)
  const redraw = async () => {
    await say(ui, w, [cmd('add')])
    await say(ui, w, [cmd('add')])
  }
  expect((await compose(['Read'])).sections.some(x => x.id === 'agentgraph-panel:team')).toBe(false)
  await redraw()
  expect((await compose(['Read', 'Agent'])).sections.some(x => x.id === 'agentgraph-panel:team')).toBe(true)
  await redraw()
  expect(await ui.find({ type: 'Text', text: /this session's team|graph tool|works by it/ })).toBeUndefined()
  // A change syncs a moment later; a sync that works says nothing.
  await say(ui, w, [{ t: 'move', to: [{ id: 'n1', x: 8, y: 3 }] }])
  await w.clock.advance(1500)
  expect(w.asked.filter(r => r.op === 'sync')).toHaveLength(1)
  expect(await ui.find({ type: 'Text', text: /Synced/ })).toBeUndefined()
  // Undo and redo are the canvas's keys: they come as ops.
  await say(ui, w, [{ t: 'undo' }])
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 3 })
  await say(ui, w, [{ t: 'redo' }])
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 8, y: 3 })
  await ui.unmount()
})

test('a sync that fails is one muted line under the canvas', async ($, on) => {
  const w = world(on, twoAgents(), 'agentgraph said no')
  const ui = await pane($, w)
  await say(ui, w, [{ t: 'move', to: [{ id: 'n1', x: 8, y: 3 }] }])
  await w.clock.advance(1500)
  const line = await ui.find({ type: 'Text', text: /^Sync failed: agentgraph said no/ })
  expect(line?.props.dimColor).toBe(true)
  await ui.unmount()
})

test('arrow-key moves of the same agents within 600 ms are one undo step; a later one is its own', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  for (const x of [7, 8, 9]) {
    await say(ui, w, [{ t: 'move', to: [{ id: 'n1', x, y: 3 }] }])
    await w.clock.advance(100)
  }
  await w.clock.advance(1000)
  await say(ui, w, [{ t: 'move', to: [{ id: 'n1', x: 9, y: 4 }] }])
  await say(ui, w, [{ t: 'undo' }])
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 9, y: 3 })
  await say(ui, w, [{ t: 'undo' }])
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 6, y: 3 })
  await say(ui, w, [{ t: 'redo' }])
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 9, y: 3 })
  await ui.unmount()
})

// ---------------------------------------------------------------- the add sheet

test('add: the sheet offers a blank agent, a verifier, a copy of each agent, yours and the preset; Close closes it', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  for (const key of ['add-blank', 'add-verifier', 'add-mine', 'import', 'close']) expect(await ui.find({ type: 'Button', key })).toBeDefined()
  const copies = (await ui.find({ type: 'Select', key: 'add-copy' }))!.props.options as { value: string; label: string }[]
  expect(copies.map(o => o.label)).toEqual(['Copy of…', 'Copy of coder', 'Copy of planner', 'Copy of reviewer'])
  await ui.press({ key: 'close' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'add-blank' })).toBeUndefined()

  // A blank agent: a draft, picked, its details open on it.
  await say(ui, w, [cmd('add')])
  await ui.press({ key: 'add-blank' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'add-blank' })).toBeUndefined()
  expect(await value(ui, 'name')).toBe('agent-1')
  expect(await value(ui, 'model')).toBe('sonnet')
  expect(w.saved().nodes.find(n => n.agent === 'agent-1')?.kind).toBe('draft')
  await ui.unmount()
})

test('add: the verifier draft has the verifier body and may not write; Save writes it to your agents', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  await ui.press({ key: 'add-verifier' })
  await w.clock.settle()
  // verifier is the preset's name, so the draft is verifier-2.
  expect(await value(ui, 'name')).toBe('verifier-2')
  expect(await value(ui, 'model')).toBe('opus')
  expect(await value(ui, 'description')).toBe('Checks work against a goal and reports pass or fail, with the evidence for each.')
  expect(String(await value(ui, 'prompt'))).toMatch(/^You are given a goal and the work done for it\./)
  await ui.press({ key: 'save' })
  await w.clock.settle()
  const file = w.files.get(`${CONFIG}/agents/verifier-2.md`)!
  expect(file).toMatch(/^---\nname: verifier-2\ndescription: "Checks work against a goal and reports pass or fail, with the evidence for each."\nmodel: opus\neffort: high\ndisallowedTools: Edit, Write, NotebookEdit\n---\n\nYou are given a goal/)
  expect(file).toMatch(/Do not edit, write or delete files\./)
  expect(w.saved().nodes.find(n => n.agent === 'verifier-2')?.kind).toBe('mine')
  await ui.unmount()
})

test('add: a copy of an agent on the canvas, and of one of your agent files, starts from its file', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  await ui.select({ key: 'add-copy', value: 'node:n1' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('planner-2')
  expect(await value(ui, 'description')).toBe('Plans.')
  expect(await value(ui, 'prompt')).toBe('You are planner.')
  await ui.press({ key: 'save' })
  await w.clock.settle()
  expect(w.files.get(`${CONFIG}/agents/planner-2.md`)).toBe('---\nname: planner-2\ndescription: "Plans."\nmodel: sonnet\n---\n\nYou are planner.\n')

  await say(ui, w, [cmd('add')])
  await ui.select({ key: 'add-copy', value: 'file:reviewer' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('reviewer-2')
  expect(await value(ui, 'model')).toBe('opus')
  await ui.unmount()
})

// ---------------------------------------------------------------- details

test('details: asked for, the picked agent shows in sections; a hand-off picks the other agent; Close closes, and so does picking nothing', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  // Picked only: no details yet.
  await say(ui, w, [], { kind: 'node', ids: ['n1'] })
  expect(await ui.find({ type: 'Input', key: 'name' })).toBeUndefined()
  await say(ui, w, [cmd('details')], { kind: 'node', ids: ['n1'] })
  expect(await value(ui, 'name')).toBe('planner')
  // planner has a line out and nothing else: it reads as a settings form, each setting under its label, and only what
  // has something to show is drawn.
  for (const words of ['Name', 'Model', 'Pick it when', 'Team', 'Run at once', 'If stuck, hand to', 'Loops', 'Hands result to']) expect(await ui.find({ type: 'Text', text: words })).toBeDefined()
  await isPlain(ui)
  for (const head of ['In the team', 'Build', 'Receives from', 'Spent', 'History']) expect(await ui.find({ type: 'Text', text: head })).toBeUndefined()
  for (const none of ['None', 'Nothing yet', 'No runs yet']) expect(await ui.find({ type: 'Text', text: none })).toBeUndefined()
  const models = (await ui.find({ type: 'Select', key: 'model' }))!.props.options as { value: string }[]
  expect(models.map(o => o.value)).toEqual(['opus', 'sonnet', 'haiku', 'fable', 'inherit'])
  expect((await ui.find({ type: 'Button', key: 'out-e1' }))?.props.label).toBe('coder')
  await ui.press({ key: 'out-e1' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('coder')
  // Now it is coder that has a line in and none out.
  expect((await ui.find({ type: 'Button', key: 'in-e1' }))?.props.label).toBe('planner')
  expect(await ui.find({ type: 'Text', text: 'Receives from' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'out-e1' })).toBeUndefined()
  await ui.press({ key: 'close' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Input', key: 'name' })).toBeUndefined()

  await say(ui, w, [cmd('details')], { kind: 'node', ids: ['n2'] })
  expect(await value(ui, 'name')).toBe('coder')
  await say(ui, w, [], { kind: 'none', ids: [] })
  expect(await ui.find({ type: 'Input', key: 'name' })).toBeUndefined()
  await ui.unmount()
})

test('details: the graph\'s own details, opened from its name, stay open until Close; picking something and then nothing closes a pick\'s details', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await ui.press({ key: 'graph' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Input', key: 'graph-name' })).toBeDefined()
  // Nothing is picked and nothing changes: the sheet stays.
  await say(ui, w, [], { kind: 'none', ids: [] })
  expect(await ui.find({ type: 'Input', key: 'graph-name' })).toBeDefined()
  // Close closes it.
  await ui.press({ key: 'close' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Input', key: 'graph-name' })).toBeUndefined()
  // A pick's details go when nothing is picked any more.
  await say(ui, w, [cmd('details')], { kind: 'node', ids: ['n2'] })
  expect(await value(ui, 'name')).toBe('coder')
  await say(ui, w, [], { kind: 'none', ids: [] })
  expect(await ui.find({ type: 'Input', key: 'name' })).toBeUndefined()
  await ui.unmount()
})

test('details: a new draft from the canvas opens its details at once', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [{ t: 'add', node: { id: 'n-c-1', agent: 'agent-1', x: 14, y: 8, model: 'sonnet', kind: 'draft' } }])
  expect(await value(ui, 'name')).toBe('agent-1')
  await ui.unmount()
})

test('details: a hand-off line has its text, Reverse and Delete; a team its name, lead, members and Add member', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  await say(ui, w, [cmd('details')], { kind: 'edge', ids: ['e1'] })
  expect(await ui.find({ type: 'Text', text: 'planner → coder' })).toBeDefined()
  await ui.input({ key: 'edge-text', text: 'the plan' })
  await w.clock.settle()
  expect(w.saved().edges[0]).toMatchObject({ from: 'n1', to: 'n2', text: 'the plan' })
  // The sheet's buttons are the app's own, with their normal look: no colour, no block round them.
  expect((await ui.find({ type: 'Button', key: 'reverse' }))?.props.label).toBe('Reverse')
  expect((await ui.find({ type: 'Button', key: 'delete-edge' }))?.props.label).toBe('Delete')
  expect(await labelOf(ui, 'edge-text')).toBe('Hand-off')
  await isPlain(ui)
  await ui.press({ key: 'reverse' })
  await w.clock.settle()
  expect(w.saved().edges[0]).toMatchObject({ from: 'n2', to: 'n1' })
  await ui.press({ key: 'delete-edge' })
  await w.clock.settle()
  expect(w.saved().edges).toEqual([])
  expect(await ui.find({ type: 'Input', key: 'edge-text' })).toBeUndefined()

  await say(ui, w, [cmd('details')], { kind: 'nodes', ids: ['n1', 'n2'] })
  await ui.press({ key: 'make-team' })
  await w.clock.settle()
  expect(w.saved().teams).toEqual([{ id: 't-1', name: 'team-1', lead: 'n1', members: ['n2'], text: '', kind: 'workforce' }])
  expect(await ui.find({ type: 'Text', text: 'Workforce' })).toBeDefined()
  await ui.input({ key: 'team-name', text: 'builders' })
  await w.clock.settle()
  await ui.input({ key: 'team-text', text: 'For the login page.' })
  await w.clock.settle()
  await ui.press({ key: 'unmember-n2' })
  await w.clock.settle()
  expect(w.saved().teams[0]).toMatchObject({ name: 'builders', text: 'For the login page.', members: [] })
  // Only agents not in the team are offered; the sun never is.
  expect(await optionsOf(ui, 'add-member')).toEqual([['', 'Add member…'], ['n2', 'coder']])
  await ui.select({ key: 'add-member', value: 'n2' })
  await w.clock.settle()
  expect(w.saved().teams[0]!.members).toEqual(['n2'])
  await ui.press({ key: 'delete-team' })
  await w.clock.settle()
  expect(w.saved().teams).toEqual([])
  await ui.unmount()
})

// ---------------------------------------------------------------- the agent sheet

/** Picks something and asks for its details; the canvas only posts a pick that changed, so the last pick is cleared first. */
async function detailsOn(ui: Mounted, w: ReturnType<typeof world>, kind: string, ids: string[]) {
  await say(ui, w, [], { kind: 'none', ids: [] })
  await say(ui, w, [cmd('details')], { kind, ids })
}
const detailsOf = (ui: Mounted, w: ReturnType<typeof world>, id: string) => detailsOn(ui, w, 'node', [id])
/** The labels withFields draws above fields: the first child of each Box keyed `${key}-field` (the engine keeps no key on a Text). */
const labelTexts = (all: El[]) => all.filter(e => e.type === 'Box' && String(e.props?.key ?? '').endsWith('-field')).map(e => kidsOf(e)[0] as El)
/** The section heads (small captions), not the labels above fields. */
const heads = async (ui: Mounted) => {
  const all = await elements(ui)
  const labels = labelTexts(all)
  return all.filter(e => e.type === 'Text' && e.props?.size === 'caption' && !labels.includes(e)).map(e => textOf(e))
}
/** The elements among a Box's children, nested lists flattened and nothing (false, null) left out. */
const elementsIn = (xs: unknown[]): El[] => xs.flatMap(x => (Array.isArray(x) ? elementsIn(x) : x !== null && typeof x === 'object' ? [x as El] : []))
/** A card's header: its title, bold, and the muted line under it (a Text keeps no key, so both are found in their Box). */
const headOf = async (ui: Mounted) => {
  const [title, sub] = elementsIn(kidsOf((await byKey(ui, 'head-text'))!))
  expect(title?.props?.bold).toBe(true)
  if (sub) expect(sub.props?.dimColor).toBe(true)
  return { title: textOf(title), sub: sub === undefined ? undefined : textOf(sub) }
}
/**
 * A setting as the app's own settings forms draw it: a plain column Box `${key}-field` (no fill, no border), a small
 * muted label first, in sentence case, and what sets it under the label. Returns the label's words and what is under it.
 */
const fieldOf = async (ui: Mounted, key: string) => {
  const box = await byKey(ui, `${key}-field`)
  expect(box, `no field ${key}`).toBeDefined()
  expect(box!.props?.flexDirection).toBe('column')
  for (const prop of ['backgroundColor', 'borderColor', 'borderStyle']) expect(box!.props, `${key} ${prop}`).not.toHaveProperty(prop)
  const [label, ...under] = elementsIn(kidsOf(box!))
  expect(label?.type).toBe('Text')
  expect(label?.props).toMatchObject({ size: 'caption', dimColor: true })
  expect(textOf(label).charAt(0)).toBe(textOf(label).charAt(0).toUpperCase())
  return { label: textOf(label), under }
}
/** The label above a field: the Input or Select itself straight under it, with its own key and no label of its own. */
const labelOf = async (ui: Mounted, key: string) => {
  const { label, under } = await fieldOf(ui, key)
  expect(['Input', 'Select']).toContain(under[0]?.type)
  expect(under[0]?.props?.key).toBe(key)
  expect(under[0]?.props?.label).toBeUndefined()
  return label
}
/** The Buttons that open or fold a row (a disclosure, a link to something else): drawn with no chrome, as they were. */
const DISCLOSURE = /^(graph|bk-show|bk-open-|loop-more|open-path-|pick-|presets-toggle|files-toggle|dir-toggle-|file-open-)/
/**
 * The plain design, as the app's own settings forms are: outside the canvas no Box has a fill or a border (on the desktop
 * only the root and the canvas's Box hold agentgraph's ground), no Text has a fill, nothing is a block, a hat, a slot, a
 * C-block's arm or a coloured tag, and every Button is the app's own with its normal look: no colour, no variant, no
 * chrome taken off an action, and no Client of the panel's over it.
 */
async function isPlain(ui: Mounted) {
  // The tree is drawn afresh at each ask: its root is the first element of this one.
  const all = await elements(ui)
  const root = all[0]
  const holdsCanvas = (b: El) => kidsOf(b).some(k => (k as El)?.type === 'Client' || (k as El)?.props?.key === 'scene')
  expect(all.filter(e => e.type === 'Box' && e.props?.backgroundColor !== undefined && e !== root && !holdsCanvas(e)).map(e => e.props?.key)).toEqual([])
  expect(all.filter(e => e.props?.borderColor !== undefined || e.props?.borderStyle !== undefined).map(e => e.props?.key)).toEqual([])
  expect(all.filter(e => e.type === 'Text' && e.props?.backgroundColor !== undefined).map(textOf)).toEqual([])
  expect(all.filter(e => /-(block|slot|hat|cap|top|arm|foot|inner|pill|tag)$/.test(String(e.props?.key ?? ''))).map(e => e.props?.key)).toEqual([])
  const buttons = all.filter(e => e.type === 'Button')
  expect(buttons.length).toBeGreaterThan(0)
  for (const b of buttons) {
    const key = String(b.props?.key)
    for (const prop of ['backgroundColor', 'color', 'borderColor', 'variant']) expect(b.props, `${key} ${prop}`).not.toHaveProperty(prop)
    if (!DISCLOSURE.test(key)) expect(b.props?.plain, key).toBeUndefined()
  }
  expect(all.filter(e => e.type === 'Client').map(e => e.props?.key)).toEqual([CANVAS])
}

test('agent sheet: an agent of yours reads as a settings form: its name, a muted line with its kind, model and file, then each setting under its label (name, model, use-when, description, instructions, team, pool, escalate); Save and Delete file, no copy button', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n1')
  // A short plain header: the name, then what it is, its model and its file, muted; Close beside it.
  expect(await headOf(ui)).toEqual({ title: 'planner', sub: 'Your agent · sonnet · ~/.claude/agents/planner.md' })
  expect((kidsOf((await byKey(ui, 'head'))!) as El[]).map(e => e.props?.key)).toEqual(['head-text', 'close'])
  expect((await ui.find({ type: 'Button', key: 'close' }))?.props).toMatchObject({ label: 'Close', role: 'dismiss' })
  expect(await value(ui, 'name')).toBe('planner')
  expect(await value(ui, 'model')).toBe('sonnet')
  expect(await value(ui, 'description')).toBe('Plans.')
  expect(await value(ui, 'prompt')).toBe('You are planner.')
  // Each setting, top to bottom, with its label above it in sentence case: no blocks, no slots, no colours.
  const labels: [string, string][] = [['name', 'Name'], ['model', 'Model'], ['when-n1', 'Pick it when'], ['description', 'Description'], ['prompt', 'Instructions'], ['group', 'Team'], ['pool', 'Run at once'], ['up', 'If stuck, hand to']]
  for (const [key, words] of labels) expect(await labelOf(ui, key)).toBe(words)
  const order = (await elements(ui)).filter(e => String(e.props?.key ?? '').endsWith('-field')).map(e => String(e.props?.key).replace(/-field$/, ''))
  expect(order.filter(k => labels.some(([key]) => key === k))).toEqual(labels.map(([key]) => key))
  // The instructions field is three rows tall, the use-when and description two.
  expect((await ui.find({ type: 'Input', key: 'prompt' }))?.props.rows).toBe(3)
  expect((await ui.find({ type: 'Input', key: 'when-n1' }))?.props.rows).toBe(2)
  // Its loops: a button that makes a work loop on it, under the label Loops.
  expect((await fieldOf(ui, 'loops')).label).toBe('Loops')
  expect((await ui.find({ type: 'Button', key: 'loop-self' }))?.props.label).toBe('Repeat until checked')
  expect(await labelOf(ui, 'loop-with')).toBe('Review loop with')
  // The controls in the order of the form.
  expect((await controls(ui)).filter(k => ['model', 'group', 'pool', 'up'].includes(k))).toEqual(['model', 'group', 'pool', 'up'])
  await isPlain(ui)
  // The actions row: Save, Remove and Delete file, the app's own Buttons; no team button (it is in none), no copy.
  const keys = await controls(ui)
  expect(keys).toEqual(expect.arrayContaining(['save', 'remove', 'retire']))
  expect(keys).not.toContain('own-copy')
  expect(keys.some(k => k.startsWith('open-team-'))).toBe(false)
  expect((await ui.find({ type: 'Button', key: 'retire' }))?.props.label).toBe('Delete file')
  await ui.unmount()
})

test('agent sheet: a draft says draft, not saved yet, and has Save but not Delete file', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  await ui.press({ key: 'add-blank' })
  await w.clock.settle()
  expect(await headOf(ui)).toEqual({ title: 'agent-1', sub: 'Draft · sonnet · draft, not saved yet' })
  const keys = await controls(ui)
  expect(keys).toEqual(expect.arrayContaining(['save', 'remove']))
  expect(keys).not.toContain('retire')
  expect(keys).not.toContain('own-copy')
  await ui.unmount()
})

test("agent sheet: a read-only agent of the team has its name, model and where it comes from in the header, its name and model as values under their labels, its description beyond the use-when line cut to 140 characters, no fields to edit, and Make my own copy", async ($, on) => {
  const rest = 'Reruns the evaluation and audits the change against the criteria. '.repeat(6).trim()
  const files = plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', model: 'haiku', kind: 'preset', when: 'One implementer pass', group: 'verify' }] })
  files.set(`${PLUGIN}/claude/agents/verifier.md`, agentFile('verifier', `One implementer pass. ${rest}`, 'haiku'))
  const w = world(on, files)
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n3')
  expect(await headOf(ui)).toEqual({ title: 'verifier', sub: "Team agent · haiku · the team's agent, read-only" })
  // Read-only: its name and model are values under their labels, not fields.
  const name = await fieldOf(ui, 'name')
  expect([name.label, name.under.map(e => [e.type, textOf(e)])]).toEqual(['Name', [['Text', 'verifier']]])
  const model = await fieldOf(ui, 'model')
  expect([model.label, model.under.map(e => [e.type, textOf(e)])]).toEqual(['Model', [['Text', 'haiku']]])
  // What the file says beyond the "use when" line, under Description; no Read-only hint.
  const description = await fieldOf(ui, 'description')
  expect(description.label).toBe('Description')
  const said = textOf(description.under[0])
  expect(said).toHaveLength(140)
  expect(said).toBe(`${rest.slice(0, 139)}…`)
  for (const gone of ['name', 'model', 'description', 'prompt', 'save', 'retire']) expect(await ui.find({ key: gone })).toBeUndefined()
  expect(await ui.find({ type: 'Input', key: 'prompt' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Instructions' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Read-only here/ })).toBeUndefined()
  // Its place on the canvas can still be set: use-when, team, pool and who takes over.
  for (const [key, words] of [['when-n3', 'Pick it when'], ['group', 'Team'], ['pool', 'Run at once'], ['up', 'If stuck, hand to']]) expect(await labelOf(ui, key!)).toBe(words)
  expect((await ui.find({ type: 'Button', key: 'own-copy' }))?.props.label).toBe('Make my own copy')
  await isPlain(ui)
  await ui.press({ key: 'own-copy' })
  await w.clock.settle()
  // A draft copy beside it: its own name, the preset's model and description, the original untouched.
  expect(w.saved().nodes.find(n => n.agent === 'verifier-2')).toMatchObject({ kind: 'draft', model: 'haiku' })
  expect(w.saved().nodes.find(n => n.id === 'n3')).toMatchObject({ agent: 'verifier', kind: 'preset' })
  expect(await value(ui, 'name')).toBe('verifier-2')
  expect(await value(ui, 'description')).toBe(`One implementer pass. ${rest}`)
  await ui.unmount()
})

test("agent sheet: a team agent follows its file as it is now: a model changed there since it joined is the one its card shows and the one kept on the graph", async ($, on) => {
  // The verifier joined when its file said haiku; the file says opus now.
  const files = plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', model: 'haiku', kind: 'preset', when: 'One implementer pass', group: 'verify' }] })
  files.set(`${PLUGIN}/claude/agents/verifier.md`, agentFile('verifier', 'One implementer pass. Reruns the evaluation.', 'opus'))
  const w = world(on, files)
  const ui = await pane($, w)
  expect(w.saved().nodes.find(n => n.id === 'n3')?.model).toBe('haiku')
  await detailsOf(ui, w, 'n3')
  expect((await headOf(ui)).sub).toBe("Team agent · opus · the team's agent, read-only")
  expect((await fieldOf(ui, 'model')).under.map(textOf)).toEqual(['opus'])
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n3')?.model).toBe('opus')
  // Changed again in the file, the card follows it the next time it opens: nothing stale is kept.
  w.files.set(`${PLUGIN}/claude/agents/verifier.md`, agentFile('verifier', 'One implementer pass. Reruns the evaluation.', 'sonnet'))
  await detailsOf(ui, w, 'n2')
  await detailsOf(ui, w, 'n3')
  expect((await fieldOf(ui, 'model')).under.map(textOf)).toEqual(['sonnet'])
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n3')?.model).toBe('sonnet')
  // An agent of yours is not changed under you: its model is what you set on its card until you save.
  await detailsOf(ui, w, 'n1')
  await ui.select({ key: 'model', value: 'haiku' })
  await detailsOf(ui, w, 'n2')
  await detailsOf(ui, w, 'n1')
  expect(await value(ui, 'model')).toBe('haiku')
  await ui.unmount()
})

test("agent sheet: a project agent says its .claude/agents file and that it is read-only; a short description beyond the use-when line is shown whole", async ($, on) => {
  const files = plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'auditor', model: 'opus', kind: 'project' }] })
  files.set(`${PROJECT}/.claude/agents/auditor.md`, agentFile('auditor', 'Audits the billing code.', 'opus'))
  const w = world(on, files)
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n3')
  expect(await headOf(ui)).toEqual({ title: 'auditor', sub: 'Project agent · opus · .claude/agents/auditor.md, read-only' })
  expect(textOf((await fieldOf(ui, 'description')).under[0])).toBe('Audits the billing code.')
  expect(await ui.find({ type: 'Button', key: 'own-copy' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'retire' })).toBeUndefined()
  await ui.unmount()
})

test('agent sheet: a planet that joined because the main chat started it says so; one drawn or brought in does not', async ($, on) => {
  const files = plus(twoAgents(), { nodes: [{ id: 's-1', agent: 'verifier', model: 'haiku', kind: 'preset' }] })
  const w = world(on, files)
  const ui = await pane($, w)
  await detailsOf(ui, w, 's-1')
  expect(await ui.find({ type: 'Text', text: 'Joined when the main chat started it. New chats start without it.' })).toBeDefined()
  await detailsOf(ui, w, 'n1')
  expect(await ui.find({ type: 'Text', text: /^Joined when the main chat started it/ })).toBeUndefined()
  await ui.unmount()
})

test("agent sheet: pick it when, then team, pool and who takes over, each under its own label; each choice is saved on the agent, and the current up shows even when it is not on the canvas", async ($, on) => {
  const files = plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'implementer', model: 'sonnet', kind: 'preset', group: 'build', pool: 3, up: 'oracle', when: 'Bounded tasks' }] })
  files.set(`${PLUGIN}/claude/agents/implementer.md`, agentFile('implementer', 'Bounded tasks.'))
  const w = world(on, files)
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n3')
  expect((await controls(ui)).filter(k => ['group', 'pool', 'up'].includes(k))).toEqual(['group', 'pool', 'up'])
  expect(await labelOf(ui, 'when-n3')).toBe('Pick it when')
  expect(await labelOf(ui, 'group')).toBe('Team')
  expect(await labelOf(ui, 'pool')).toBe('Run at once')
  expect(await labelOf(ui, 'up')).toBe('If stuck, hand to')
  expect(await value(ui, 'when-n3')).toBe('Bounded tasks')
  expect(await optionsOf(ui, 'group')).toEqual([['', 'None'], ['understand', 'understand'], ['decide', 'decide'], ['council', 'council'], ['build', 'build'], ['verify', 'verify']])
  expect(await value(ui, 'group')).toBe('build')
  const pools = await optionsOf(ui, 'pool')
  expect(pools.slice(0, 3)).toEqual([['1', 'One'], ['2', 'Up to 2'], ['3', 'Up to 3']])
  expect(pools).toHaveLength(9)
  expect(await value(ui, 'pool')).toBe('3')
  // Who can take over: the agents on the canvas, and the one its seat names though it has not joined.
  expect(await optionsOf(ui, 'up')).toEqual([['', 'Nobody'], ['planner', 'planner'], ['coder', 'coder'], ['oracle', 'oracle']])
  expect(await value(ui, 'up')).toBe('oracle')
  expect(await ui.find({ type: 'Text', text: /^Claude Code reads these with its next prompt/ })).toBeUndefined()

  await ui.select({ key: 'group', value: 'verify' })
  await ui.select({ key: 'pool', value: '2' })
  await ui.select({ key: 'up', value: 'coder' })
  await ui.input({ key: 'when-n3', text: 'Any bounded task with a check.' })
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n3')).toMatchObject({ group: 'verify', pool: 2, up: 'coder', when: 'Any bounded task with a check.' })
  // One at a time and nobody take the settings away.
  await ui.select({ key: 'pool', value: '1' })
  await ui.select({ key: 'up', value: '' })
  await ui.select({ key: 'group', value: '' })
  await w.clock.settle()
  const n3 = w.saved().nodes.find(n => n.id === 'n3')!
  expect([n3.pool, n3.up, n3.group]).toEqual([undefined, undefined, undefined])
  await ui.unmount()
})

test('agent sheet: a button for a loop on itself, a review-loop choice and its hand-offs, one under another; each draws the lines it says, and a loop it is in says what it repeats until, who works and who checks', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n1')
  // Without a work loop: a Button under Loops, and the review-loop choice under its own label.
  expect((await fieldOf(ui, 'loops')).label).toBe('Loops')
  expect((await ui.find({ type: 'Button', key: 'loop-self' }))?.props.label).toBe('Repeat until checked')
  expect(await labelOf(ui, 'loop-with')).toBe('Review loop with')
  // The existing line out is a row under Hands result to (the words and the agent both press); the choice that adds one is under it.
  const hands = await fieldOf(ui, 'hand-offs')
  expect(hands.label).toBe('Hands result to')
  expect(hands.under.map(e => e.props?.key)).toEqual(['hand-e1', 'hand-to'])
  expect(elementsIn(kidsOf(hands.under[0]!)).map(e => [e.type, e.props?.key, e.props?.label])).toEqual([
    ['Button', 'hand-words-e1', 'Hand result to'],
    ['Button', 'out-e1', 'coder'],
  ])
  expect(hands.under[1]!.type).toBe('Select')
  await isPlain(ui)
  // Review loop with: every other agent; hand off to: not itself and not one it hands to already, the sun included.
  expect(await optionsOf(ui, 'loop-with')).toEqual([['', 'Pick an agent…'], ['n2', 'coder']])
  expect(await optionsOf(ui, 'hand-to')).toEqual([['', 'Pick an agent…'], ['hub', 'Claude Code']])
  await ui.select({ key: 'hand-to', value: 'hub' })
  await w.clock.settle()
  expect(w.saved().edges.map(e => [e.from, e.to])).toEqual([['n1', 'n2'], ['n1', 'hub']])
  const toHub = w.saved().edges[1]!.id
  expect(elementsIn(kidsOf((await byKey(ui, `hand-${toHub}`))!)).map(e => e.props?.label)).toEqual(['Hand result to', 'Claude Code'])
  await ui.select({ key: 'loop-with', value: 'n2' })
  await w.clock.settle()
  expect(w.saved().edges.map(e => [e.from, e.to])).toEqual([['n1', 'n2'], ['n1', 'hub'], ['n2', 'n1']])
  // The loop's sheet opens on it.
  expect(await ui.find({ type: 'Text', text: /^↻ loop 1 · review loop$/ })).toBeDefined()
  await detailsOf(ui, w, 'n1')
  // The review loop under Loops: a line on what it repeats until, a muted line each on who works and who checks, and a Button that opens it.
  const key = loopKey(w)
  const entry = (await byKey(ui, `loop-${key}`))!
  expect(entry.props?.backgroundColor).toBeUndefined()
  const lines = elementsIn(kidsOf(entry))
  expect(lines.slice(0, 3).map(e => [e.type, textOf(e), e.props?.dimColor])).toEqual([
    ['Text', 'Repeat until coder passes, up to 3 rounds', undefined],
    ['Text', 'Planner does the work', true],
    ['Text', 'Coder checks it', true],
  ])
  expect((await ui.find({ type: 'Button', key: `loop-open-${key}` }))?.props.label).toBe('Open the loop with coder')
  // Pressing it opens the loop.
  await ui.press({ key: `loop-open-${key}` })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /^↻ loop 1 · review loop$/ })).toBeDefined()
  await detailsOf(ui, w, 'n1')
  await ui.press({ key: 'loop-self' })
  await w.clock.settle()
  expect(w.saved().edges.some(e => e.from === 'n1' && e.to === 'n1')).toBe(true)
  await detailsOf(ui, w, 'n1')
  expect((await ui.find({ type: 'Button', key: 'loop-self' }))?.props.label).toBe('Open its work loop')
  // Its own loop says so too: with no check set yet, its line says that.
  const own = (await elements(ui)).find(e => e.type === 'Box' && String(e.props?.key ?? '').startsWith('loop-') && textOf(elementsIn(kidsOf(e))[0]).startsWith('Repeat until its check passes'))!
  expect(elementsIn(kidsOf(own)).slice(0, 3).map(textOf)).toEqual(['Repeat until its check passes, up to 3 rounds', 'Planner does the work', 'A check still to set'])
  await isPlain(ui)
  // Opening its own loop says what the loop does, as the block that made it did: the note is not lost by the open.
  const said = { type: 'Text', text: 'Work loop on planner: it works, then the check runs, until the check passes.' } as const
  await detailsOf(ui, w, 'n2')
  expect(await ui.find(said)).toBeUndefined()
  await detailsOf(ui, w, 'n1')
  expect(await ui.find(said)).toBeUndefined()
  await ui.press({ key: 'loop-self' })
  await w.clock.settle()
  expect(await ui.find(said)).toBeDefined()
  await ui.unmount()
})

test('agent sheet: pressing a hand-off picks the agent it hands to; a receives-from button picks the sender', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n1')
  // Either Button of the row presses: its words, or the agent it hands to.
  expect((await ui.find({ type: 'Button', key: 'hand-words-e1' }))?.props.label).toBe('Hand result to')
  await ui.press({ key: 'hand-words-e1' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('coder')
  // Receives from: a plain Button for each sender, under its label.
  const receives = await fieldOf(ui, 'receives')
  expect(receives.label).toBe('Receives from')
  expect(elementsIn(kidsOf(receives.under[0]!)).map(e => [e.type, e.props?.key, e.props?.label])).toEqual([['Button', 'in-e1', 'planner']])
  await isPlain(ui)
  await ui.press({ key: 'in-e1' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('planner')
  await ui.press({ key: 'out-e1' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('coder')
  await ui.unmount()
})

test('agent sheet: receives from, Spent and History appear when the agent has something to show', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2'], ['e2', 'n2', 'n1']]))
  const ui = await pane($, w)
  const key = loopKey(w)
  await say(ui, w, [cmd('details')], { kind: 'loop', ids: [key] })
  await ui.input({ key: 'goal', text: 'Ship the login page.' })
  await ui.press({ key: 'run' })
  await w.clock.settle()
  w.state.run = { status: 'running', attempt: 2, limit: 5, cost: 0.12, seconds: 75, costs: { planner: 0.05, coder: 0.07 }, phase: 'work' }
  await w.clock.advance(3000)
  await detailsOf(ui, w, 'n1')
  expect(await heads(ui)).toEqual(['Spent', 'History'])
  expect((await fieldOf(ui, 'receives')).label).toBe('Receives from')
  expect((await ui.find({ type: 'Button', key: 'in-e2' }))?.props.label).toBe('coder')
  expect((await ui.find({ type: 'Button', key: 'out-e1' }))?.props.label).toBe('coder')
  expect(await ui.find({ type: 'Text', text: '$0.05 in 1 run' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'r1 · Working · 2 of 5 attempts · 1m 15s · $0.12' })).toBeDefined()
  await ui.unmount()
})

test('agent sheet: the sun says what it is, Manages a button for each team the main chat manages, and Receives from only when a line ends at it', async ($, on) => {
  const teams: Team[] = [
    { id: 't-1', name: 'council', lead: 'hub', members: ['n1', 'n2'], text: '', kind: 'council' },
    { id: 't-2', name: 'builders', lead: 'hub', members: ['n3'], text: '', kind: 'workforce' },
    { id: 't-3', name: 'own', lead: 'n3', members: ['n1'], text: '' },
  ]
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', kind: 'preset', model: 'haiku' }], teams }))
  const ui = await pane($, w)
  await detailsOf(ui, w, 'hub')
  expect(await headOf(ui)).toEqual({ title: 'Claude Code', sub: 'Agent' })
  expect(await ui.find({ type: 'Text', text: 'This session. A path can end here, when an agent reports back; none starts here.' })).toBeDefined()
  expect((await fieldOf(ui, 'manages')).label).toBe('Manages')
  expect((await ui.find({ type: 'Button', key: 'open-team-t-1' }))?.props.label).toBe('Council')
  expect((await ui.find({ type: 'Button', key: 'open-team-t-2' }))?.props.label).toBe('Workforce builders')
  await isPlain(ui)
  expect(await ui.find({ type: 'Button', key: 'open-team-t-3' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Receives from' })).toBeUndefined()
  await ui.press({ key: 'open-team-t-2' })
  await w.clock.settle()
  expect(await value(ui, 'team-name')).toBe('builders')
  // A line that ends at the sun gives it Receives from; with no team it manages, no Manages.
  await ui.press({ key: 'delete-team' })
  await w.clock.settle()
  await detailsOn(ui, w, 'team', ['t-1'])
  await ui.press({ key: 'delete-team' })
  await w.clock.settle()
  expect(w.saved().teams.map(t => t.id)).toEqual(['t-3'])
  await say(ui, w, [{ t: 'connect', edge: { id: 'e9', from: 'n1', to: 'hub', text: 'done' } }])
  await detailsOf(ui, w, 'hub')
  expect(await ui.find({ type: 'Text', text: 'Manages' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Receives from' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'in-e9' }))?.props.label).toBe('planner · done')
  await ui.unmount()
})

test("agent sheet: the team button is in the actions row, and says Council, or Workforce and the team's name; it opens the team", async ($, on) => {
  const teams: Team[] = [{ id: 't-1', name: 'council', lead: 'hub', members: ['n1'], text: '', kind: 'council' }, { id: 't-2', name: 'builders', lead: 'n2', members: [], text: '', kind: 'workforce' }]
  const w = world(on, plus(twoAgents(), { teams }))
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n1')
  expect((await ui.find({ type: 'Button', key: 'open-team-t-1' }))?.props.label).toBe('Council')
  await detailsOf(ui, w, 'n2')
  expect((await ui.find({ type: 'Button', key: 'open-team-t-2' }))?.props.label).toBe('Workforce builders')
  await ui.press({ key: 'open-team-t-2' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Workforce' })).toBeDefined()
  expect(await value(ui, 'team-name')).toBe('builders')
  await ui.unmount()
})

// ---------------------------------------------------------------- the team sheet

const council: Team = { id: 't-1', name: 'council', lead: 'hub', members: ['n1', 'n2'], text: '', kind: 'council' }
const teamOf = (w: ReturnType<typeof world>) => w.saved().teams[0]!
const openTeam = (ui: Mounted, w: ReturnType<typeof world>) => detailsOn(ui, w, 'team', ['t-1'])

test('team sheet: the head says Council or Workforce, the name, the kind and the manager sit in one row, and a hint says what the kind does', async ($, on) => {
  const w = world(on, plus(twoAgents(), { teams: [council] }))
  const ui = await pane($, w)
  await openTeam(ui, w)
  expect(await headOf(ui)).toEqual({ title: 'Council', sub: undefined })
  expect(await value(ui, 'team-name')).toBe('council')
  expect(await labelOf(ui, 'team-name')).toBe('Name')
  // The kind and the manager side by side, each under its label.
  expect((kidsOf((await byKey(ui, 'team-kind-row'))!) as El[]).map(e => e.props?.key)).toEqual(['team-kind-field', 'lead-field'])
  expect(await labelOf(ui, 'team-kind')).toBe('Kind')
  expect(await labelOf(ui, 'lead')).toBe('Manager')
  expect(await optionsOf(ui, 'team-kind')).toEqual([['council', 'Council'], ['workforce', 'Workforce']])
  expect(await value(ui, 'team-kind')).toBe('council')
  // The manager: the main chat first, then everyone in the team.
  expect(await optionsOf(ui, 'lead')).toEqual([['hub', 'Managed by the main chat'], ['n1', 'Manager: planner'], ['n2', 'Manager: coder']])
  expect(await value(ui, 'lead')).toBe('hub')
  const council_says = "The manager is a VP that owns this team: every member gets the same question at the same time, each alone, they criticize each other's answers, and the manager settles on one view."
  expect(await ui.find({ type: 'Text', text: council_says })).toBeDefined()
  expect(await labelOf(ui, 'team-text')).toBe('For')
  expect((await ui.find({ type: 'Button', key: 'unmember-n1' }))?.props.label).toBe('Remove')
  expect((await ui.find({ type: 'Button', key: 'unmember-n2' }))?.props.label).toBe('Remove')
  expect((await ui.find({ type: 'Button', key: 'delete-team' }))?.props.label).toBe('Delete')
  await isPlain(ui)
  // Another kind: the head and the hint change, and it is saved.
  await ui.select({ key: 'team-kind', value: 'workforce' })
  await w.clock.settle()
  expect(teamOf(w).kind).toBe('workforce')
  expect(await ui.find({ type: 'Text', text: 'Workforce' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: council_says })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'The manager is a VP that owns this team: it splits the work, the members do the parts at the same time, and it checks and combines them.' })).toBeDefined()
  await ui.unmount()
})

test('team sheet: a manager whose file denies the Agent tool is warned about', async ($, on) => {
  const blocked = { ...council, lead: 'n1', members: ['n2'] }
  const files = plus(twoAgents(), { teams: [blocked] })
  files.set(`${CONFIG}/agents/planner.md`, '---\nname: planner\ndescription: "Plans."\nmodel: sonnet\ndisallowedTools: Edit, Agent\n---\n\nYou are planner.\n')
  const w = world(on, files)
  const ui = await pane($, w)
  await openTeam(ui, w)
  expect(await ui.find({ type: 'Text', text: /^planner's file keeps it from starting agents.*Save it again from its card/ })).toBeDefined()
  await ui.unmount()
})

test('team sheet: a manager whose file denies nothing gets no warning', async ($, on) => {
  const w = world(on, plus(twoAgents(), { teams: [{ ...council, lead: 'n2', members: ['n1'] }] }))
  const ui = await pane($, w)
  await openTeam(ui, w)
  expect(await ui.find({ type: 'Text', text: /keeps it from starting agents/ })).toBeUndefined()
  await ui.unmount()
})

test('team sheet: choosing a member as manager takes it out of the members; choosing the main chat makes the old manager a member', async ($, on) => {
  const w = world(on, plus(twoAgents(), { teams: [council] }))
  const ui = await pane($, w)
  await openTeam(ui, w)
  await ui.select({ key: 'lead', value: 'n2' })
  await w.clock.settle()
  expect(teamOf(w)).toMatchObject({ lead: 'n2', members: ['n1'] })
  expect(await value(ui, 'lead')).toBe('n2')
  expect(await optionsOf(ui, 'lead')).toEqual([['hub', 'Managed by the main chat'], ['n2', 'Manager: coder'], ['n1', 'Manager: planner']])
  expect(await ui.find({ type: 'Button', key: 'unmember-n2' })).toBeUndefined()
  await ui.select({ key: 'lead', value: 'hub' })
  await w.clock.settle()
  expect(teamOf(w)).toMatchObject({ lead: 'hub', members: ['n2', 'n1'] })
  // The sun is never a member, and everyone is still offered as a manager.
  expect(await optionsOf(ui, 'lead')).toEqual([['hub', 'Managed by the main chat'], ['n2', 'Manager: coder'], ['n1', 'Manager: planner']])
  expect(await ui.find({ type: 'Button', key: 'unmember-hub' })).toBeUndefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- several agents picked

const several = (ui: Mounted, w: ReturnType<typeof world>, ids: string[]) => detailsOn(ui, w, 'nodes', ids)

test('several picked: Make council makes a council the main chat manages, of all of them, named council-N, and opens its sheet', async ($, on) => {
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', kind: 'preset', model: 'haiku' }] }))
  const ui = await pane($, w)
  await several(ui, w, ['n2', 'n1', 'n3'])
  expect(await ui.find({ type: 'Text', text: '3 agents' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'make-council' }))?.props.label).toBe('Make council')
  expect((await ui.find({ type: 'Button', key: 'make-team' }))?.props.label).toBe('Make workforce')
  expect((await ui.find({ type: 'Button', key: 'remove-many' }))?.props.label).toBe('Remove')
  await isPlain(ui)
  expect(await ui.find({ type: 'Text', text: "A council asks them all the same question, has them criticize each other's answers and settles on one view. A workforce splits one piece of work between them. A manager, one of them, is a VP that runs the team as its own graph." })).toBeDefined()
  await ui.press({ key: 'make-council' })
  await w.clock.settle()
  expect(w.saved().teams).toEqual([{ id: 't-1', name: 'council-1', lead: 'hub', members: ['n2', 'n1', 'n3'], text: '', kind: 'council' }])
  expect(await ui.find({ type: 'Text', text: 'Council' })).toBeDefined()
  expect(await value(ui, 'team-name')).toBe('council-1')
  await ui.unmount()
})

test('several picked: Make workforce makes a team of kind workforce, the first picked its manager and the rest members, named team-N', async ($, on) => {
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', kind: 'preset', model: 'haiku' }], teams: [council] }))
  const ui = await pane($, w)
  await several(ui, w, ['n3', 'n1', 'n2'])
  await ui.press({ key: 'make-team' })
  await w.clock.settle()
  // t-1 is taken, so the new team is the second.
  expect(w.saved().teams[1]).toEqual({ id: 't-2', name: 'team-2', lead: 'n3', members: ['n1', 'n2'], text: '', kind: 'workforce' })
  expect(await ui.find({ type: 'Text', text: 'Workforce' })).toBeDefined()
  expect(await value(ui, 'lead')).toBe('n3')
  await ui.unmount()
})

test('several picked with the sun: the sun is named, never a member, and one agent and the sun get Remove and no team buttons or hint', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await several(ui, w, ['n1', 'n2', 'hub'])
  expect(await ui.find({ type: 'Text', text: '2 agents and Claude Code' })).toBeDefined()
  await ui.press({ key: 'make-council' })
  await w.clock.settle()
  expect(w.saved().teams[0]).toMatchObject({ lead: 'hub', members: ['n1', 'n2'], kind: 'council' })

  await several(ui, w, ['n1', 'hub'])
  expect(await ui.find({ type: 'Text', text: '1 agent and Claude Code' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'make-council' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'make-team' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^A council asks them all/ })).toBeUndefined()
  await ui.press({ key: 'remove-many' })
  await w.clock.settle()
  expect(w.saved().nodes.map(n => n.id)).toEqual(['n2', 'hub'])
  await ui.unmount()
})

// ---------------------------------------------------------------- the add sheet, the team's agents

const bench = ['oracle-lite · decide', 'implementer · build', 'designer · build', 'verifier · verify', 'reviewer · verify']

test('add: the sheet is a short form: the five ways in as Buttons in two rows under their labels, and the two choices under theirs', async ($, on) => {
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'reviewer', kind: 'preset', model: 'opus' }] }))
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  expect(await headOf(ui)).toEqual({ title: 'Add agents', sub: undefined })
  const row = async (key: string) => {
    const f = await fieldOf(ui, key)
    return [f.label, elementsIn(kidsOf(f.under[0]!)).map(e => [e.type, e.props?.key, e.props?.label])]
  }
  expect(await row('new')).toEqual(['New agent', [['Button', 'add-blank', 'Blank agent'], ['Button', 'add-verifier', 'Verifier']]])
  expect(await row('setups')).toEqual(['Add several', [['Button', 'add-all', 'Your whole setup'], ['Button', 'add-mine', 'Your agents'], ['Button', 'import', 'The default team']]])
  expect(await labelOf(ui, 'add-copy')).toBe('Copy an agent')
  expect(await labelOf(ui, 'bring-in')).toBe('Bring in a team agent')
  // The sheet's Close is the app's own, with its dismiss role and its normal look.
  expect((await ui.find({ type: 'Button', key: 'close' }))?.props).toMatchObject({ label: 'Close', role: 'dismiss' })
  expect((await ui.find({ type: 'Button', key: 'close' }))?.props.plain).toBeUndefined()
  await isPlain(ui)
  // Pressing a Button adds the agent.
  await ui.press({ key: 'add-blank' })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.agent === 'agent-1' && n.kind === 'draft')).toBe(true)
  await ui.unmount()
})

test("add: the sheet is its first row, Bring in…, then the second row; Bring in lists the team's agents not on the canvas as NAME · GROUP", async ($, on) => {
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'reviewer', kind: 'preset', model: 'opus' }] }))
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  expect(await controls(ui)).toEqual(['graph', 'close', 'add-blank', 'add-verifier', 'add-copy', 'bring-in', 'add-all', 'add-mine', 'import'])
  expect((await optionsOf(ui, 'bring-in')).map(o => o[1])).toEqual(['Bring in…', ...bench.slice(0, 4)])
  expect((await optionsOf(ui, 'bring-in'))[1]).toEqual(['oracle-lite', 'oracle-lite · decide'])
  expect((await ui.find({ type: 'Button', key: 'add-all' }))?.props.label).toBe('Your whole setup')
  expect((await ui.find({ type: 'Button', key: 'add-mine' }))?.props.label).toBe('Your agents')
  expect((await ui.find({ type: 'Button', key: 'import' }))?.props.label).toBe('The default team')
  await ui.unmount()
})

test('add: Bring in puts the agent beside the sun with its seat settings, closes the sheet, and the agent is no longer offered', async ($, on) => {
  const files = twoAgents()
  files.set(`${PLUGIN}/claude/agents/implementer.md`, agentFile('implementer', 'Bounded tasks.'))
  const w = world(on, files)
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  expect((await optionsOf(ui, 'bring-in')).map(o => o[1])).toEqual(['Bring in…', ...bench])
  await ui.select({ key: 'bring-in', value: 'implementer' })
  await w.clock.settle()
  const added = w.saved().nodes.find(n => n.agent === 'implementer')!
  expect(added).toMatchObject({ kind: 'preset', group: 'build', pool: 3, up: 'oracle', model: 'sonnet' })
  expect(added.when).toMatch(/^Coding work: any change/)
  const sun = w.saved().nodes.find(n => n.id === 'hub')!
  expect(Math.abs(added.x - sun.x) <= 40 && Math.abs(added.y - sun.y) <= 40).toBe(true)
  expect(w.saved().nodes.filter(n => n.agent === 'implementer')).toHaveLength(1)
  // The sheet is closed; asking again leaves it out.
  expect(await ui.find({ type: 'Button', key: 'add-blank' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Brought in implementer.' })).toBeDefined()
  await say(ui, w, [cmd('add')])
  expect((await optionsOf(ui, 'bring-in')).map(o => o[1])).toEqual(['Bring in…', ...bench.filter(b => !b.startsWith('implementer'))])
  // A seat with no file says so and adds nothing.
  await ui.select({ key: 'bring-in', value: 'designer' })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.agent === 'designer')).toBe(false)
  expect(await ui.find({ type: 'Text', text: 'There is no agent file called designer.' })).toBeDefined()
  await ui.unmount()
})

test('add: with every team agent on the canvas there is no Bring in', async ($, on) => {
  const nodes = bench.map((b, i) => ({ id: `b${i}`, agent: b.split(' · ')[0]!, kind: 'preset' as const, model: 'sonnet', x: 2 + i * 3, y: 12 }))
  const w = world(on, plus(twoAgents(), { nodes }))
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  expect(await ui.find({ type: 'Select', key: 'bring-in' })).toBeUndefined()
  expect(await controls(ui)).toEqual(['graph', 'close', 'add-blank', 'add-verifier', 'add-copy', 'add-all', 'add-mine', 'import'])
  await ui.unmount()
})

// ---------------------------------------------------------------- another chat's agents

test('chat sheet: a linked chat whose record carries agents shows Agents (n), the busy ones marked working while the chat works', async ($, on) => {
  const w = world(on, twoAgents())
  on('tool.call', { tool: /^mcp__ccd_session__start_session$/ }, () => ({ result: 'Started session "Fix the login" (session_id: local_abc12345-0000, name: fix-login). It runs on its own.' }) as never)
  const ui = await pane($, w)
  const dir = `${CONFIG}/agentgraph-panel/chats`
  await $.tool.call({ tool: 'mcp__ccd_session__start_session', initiation: 'user_asked', title: 'Fix the login', prompt: 'Fix the login page so the form submits again.', context: 'fresh' } as never)
  await w.clock.settle()
  const now = w.clock.now()
  const rec = (more: Record<string, unknown>) => JSON.stringify({ v: 1, id: 'child-1', title: 'Fix the login', cwd: PROJECT, startedAt: now + 1000, at: now + 2000, status: 'running', first: 'Fix the login page so the form submits again.', spawned: [], ...more })
  w.files.set(`${dir}/child-1.json`, rec({ agents: [{ name: 'planner', busy: true }, { name: 'coder', busy: false }] }))
  await w.clock.advance(6000)
  await w.clock.settle()
  await detailsOf(ui, w, 'chat-child1')
  const said = async (text: string | RegExp) => (await elements(ui)).some(e => e.type === 'Text' && (typeof text === 'string' ? textOf(e) === text : text.test(textOf(e))))
  expect(await said('● Working')).toBe(true)
  expect(await said('Agents (2)')).toBe(true)
  expect(await said('planner (working), coder')).toBe(true)
  // Once the chat is idle nothing is marked working; a chat with no agents has no line.
  w.files.set(`${dir}/child-1.json`, rec({ status: 'idle', at: now + 7000, agents: [{ name: 'planner', busy: true }, { name: 'coder', busy: false }] }))
  await w.clock.advance(6000)
  await w.clock.settle()
  await detailsOf(ui, w, 'chat-child1')
  expect(await said('● Idle, waiting for a reply')).toBe(true)
  expect(await said('Agents (2)')).toBe(true)
  expect(await said('planner, coder')).toBe(true)
  expect(await said('planner (working), coder')).toBe(false)
  w.files.set(`${dir}/child-1.json`, rec({ status: 'idle', at: now + 12000 }))
  await w.clock.advance(6000)
  await w.clock.settle()
  await detailsOf(ui, w, 'chat-child1')
  expect(await said(/^Agents \(/)).toBe(false)
  await ui.unmount()
})

// ---------------------------------------------------------------- loops

const loopKey = (w: ReturnType<typeof world>) => cycles(w.saved())[0]!.key

test('a loop: every setting round-trips through the sheet, the saved graph and the sync request', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2'], ['e2', 'n2', 'n1']]))
  const ui = await pane($, w)
  const key = loopKey(w)
  await say(ui, w, [cmd('details')], { kind: 'loop', ids: [key] })
  expect(await ui.find({ type: 'Text', text: /^↻ loop 1 · review loop$/ })).toBeDefined()
  // The goal's count shows from 3,600 of its 4,000 characters.
  await ui.input({ key: 'goal', text: 'g'.repeat(3599), kind: 'change' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /of 4,000/ })).toBeUndefined()
  await ui.input({ key: 'goal', text: 'g'.repeat(3700), kind: 'change' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: '3,700 of 4,000' })).toBeDefined()
  await ui.input({ key: 'goal', text: 'g'.repeat(4100), kind: 'change' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Too long: 4,100 of 4,000 characters' })).toBeDefined()
  // A form like the others: its header, Goal and Check under their labels, and Run, Save and Try as the app's own Buttons.
  expect(await headOf(ui)).toEqual({ title: 'Loop', sub: undefined })
  expect(await labelOf(ui, 'goal')).toBe('Goal')
  expect(await labelOf(ui, 'check')).toBe('Check · optional')
  for (const [k, words] of [['run', 'Run'], ['save-loop', 'Save'], ['try', 'Try without saving']]) expect((await ui.find({ type: 'Button', key: k! }))?.props.label).toBe(words)
  await isPlain(ui)
  await ui.press({ key: 'save-loop' })
  await w.clock.settle()
  expect(w.saved().loops[key]).toBeUndefined()

  await ui.input({ key: 'goal', text: 'Ship the login page.' })
  await ui.input({ key: 'check', text: 'npm test' })
  // The settings open from their one line, and stay open through a save.
  expect(await ui.find({ type: 'Input', key: 'attempts' })).toBeUndefined()
  await ui.press({ key: 'loop-more' })
  await ui.input({ key: 'attempts', text: '7' })
  await ui.input({ key: 'cost', text: '3.5' })
  await ui.input({ key: 'attempt-seconds', text: '600' })
  await ui.input({ key: 'seconds', text: '3600' })
  await ui.input({ key: 'files', text: 'src/login.ts\nsrc/login.test.ts' })
  await ui.select({ key: 'session', value: 'fresh' })
  await ui.select({ key: 'worker', value: 'n2' })
  // Off by default, with its one line.
  expect((await ui.find({ type: 'Button', key: 'allow-asks' }))?.props.label).toBe('☐ Allow actions that would ask')
  expect(await ui.find({ type: 'Text', text: /^Off: an action that would ask for permission is refused\./ })).toBeDefined()
  await ui.press({ key: 'approval' })
  await ui.press({ key: 'allow-asks' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /^On: the agent can do anything its agent file does not deny/ })).toBeDefined()
  await ui.press({ key: 'save-loop' })
  await w.clock.settle()
  const cfg = { check: 'npm test', attempts: 7, maxCost: 3.5, session: 'fresh', goal: 'Ship the login page.', worker: 'n2', attemptSeconds: 600, seconds: 3600, files: ['src/login.ts', 'src/login.test.ts'], approval: true, allowAsks: true }
  expect(w.saved().loops[key]).toEqual(cfg)
  await w.clock.advance(1500)
  expect((w.last('sync')!.graph as Graph).loops[key]).toEqual(cfg)
  expect(w.last('sync')).toMatchObject({ config: CONFIG, structure: `${GRAPHS}/test/structure` })

  // Shown back as saved.
  expect(await value(ui, 'goal')).toBe('Ship the login page.')
  expect(await value(ui, 'check')).toBe('npm test')
  expect(await value(ui, 'attempts')).toBe('7')
  expect(await value(ui, 'cost')).toBe('3.5')
  expect(await value(ui, 'attempt-seconds')).toBe('600')
  expect(await value(ui, 'seconds')).toBe('3600')
  expect(await value(ui, 'files')).toBe('src/login.ts\nsrc/login.test.ts')
  expect(await value(ui, 'session')).toBe('fresh')
  expect(await value(ui, 'worker')).toBe('n2')
  expect((await ui.find({ type: 'Button', key: 'approval' }))?.props.label).toBe('☑ Ask me before it passes')
  expect((await ui.find({ type: 'Button', key: 'allow-asks' }))?.props.label).toBe('☑ Allow actions that would ask')
  expect(await ui.find({ type: 'Text', text: 'with Claude Code · at most $3.50' })).toBeDefined()

  // A file outside the project is refused, and so is an attempt count past 50.
  await ui.input({ key: 'files', text: '../secret' })
  await ui.press({ key: 'save-loop' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /is not a file in the project/ })).toBeDefined()
  await ui.input({ key: 'files', text: 'src/login.ts' })
  await ui.input({ key: 'attempts', text: '51' })
  await ui.press({ key: 'save-loop' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Attempts: a whole number from 1 to 50/ })).toBeDefined()
  expect(w.saved().loops[key]).toEqual(cfg)

  // Reset to defaults.
  expect((await ui.find({ type: 'Button', key: 'remove-loop' }))?.props.label).toBe('Reset to defaults')
  // Every setting under its own label, the toggles the app's own Buttons ticked or not.
  for (const [k, words] of [['attempts', 'Attempts'], ['cost', 'Most $'], ['attempt-seconds', 'Seconds per attempt'], ['seconds', 'Seconds in total'], ['session', 'Each attempt'], ['worker', 'Worker'], ['files', 'Files the worker must write']]) expect(await labelOf(ui, k!)).toBe(words)
  await isPlain(ui)
  await ui.press({ key: 'remove-loop' })
  await w.clock.settle()
  expect(w.saved().loops[key]).toBeUndefined()
  await ui.unmount()
})

test('Run saves and starts the loop flow; Try without saving runs the values shown once and leaves the saved loop', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2'], ['e2', 'n2', 'n1']]))
  const ui = await pane($, w)
  const key = loopKey(w)
  await say(ui, w, [cmd('details')], { kind: 'loop', ids: [key] })
  await ui.input({ key: 'goal', text: 'Ship the login page.' })
  await ui.press({ key: 'run' })
  await w.clock.settle()
  const start = w.last('loop-start')!
  expect(start).toMatchObject({ flow: 'flow-1', goal: 'Ship the login page.', structure: `${GRAPHS}/test/structure` })
  expect(start.trial).toBeUndefined()
  expect(w.saved().loops[key]?.goal).toBe('Ship the login page.')
  // The runs sheet opens on it.
  expect(await ui.find({ type: 'Text', text: 'Queued' })).toBeDefined()

  await say(ui, w, [cmd('details')], { kind: 'loop', ids: [key] })
  await ui.press({ key: 'loop-more' })
  await ui.input({ key: 'attempts', text: '9' })
  expect((await ui.find({ type: 'Button', key: 'try' }))?.props.label).toBe('Try without saving')
  await ui.press({ key: 'try' })
  await w.clock.settle()
  const trial = w.last('loop-start')!
  expect(trial.trial).toMatchObject({ attempts: 9, goal: 'Ship the login page.' })
  expect(w.saved().loops[key]?.attempts).toBe(3)
  await ui.unmount()
})

// ---------------------------------------------------------------- runs

test('runs: status, attempts, time and cost; Pause, Resume, Send back with a note, Approve and Stop ask ccbuild for the right thing', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2'], ['e2', 'n2', 'n1']]))
  const ui = await pane($, w)
  const key = loopKey(w)
  await say(ui, w, [cmd('details')], { kind: 'loop', ids: [key] })
  await ui.input({ key: 'goal', text: 'Ship the login page.' })
  await ui.press({ key: 'run' })
  await w.clock.settle()
  const ref = { structure: `${GRAPHS}/test/structure`, run: 'r1' }

  w.state.run = { status: 'running', attempt: 2, limit: 5, cost: 0.12, seconds: 75, costs: { planner: 0.05, coder: 0.07 }, phase: 'work' }
  await w.clock.advance(3000)
  expect(await ui.find({ type: 'Text', text: 'Working' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '2 of 5 attempts · 1m 15s · $0.12' })).toBeDefined()
  let props = await canvasProps(ui)
  expect(props.activity).toEqual({ working: 1, attention: 0, spent: 0.12, limit: 0, tokensIn: 0, tokensOut: 0 })
  expect(props.cost).toEqual({ n1: 0.05, n2: 0.07 })
  expect((props.active as string[]).sort()).toEqual(['e1', 'e2'])
  expect(props.states).toEqual({ [key]: 'Revising' })
  expect(props.live).toEqual({})
  // The turn's newest calls, from its transcript: the newest on its agent's planet, the ones before behind it.
  const calls = [
    { tool: 'Read', input: { file_path: '/p/src/a.ts' }, status: 'completed' },
    { tool: 'Bash', input: { command: 'npm test' }, status: 'error' },
    { tool: 'Edit', input: { file_path: '/p/src/a.ts' }, status: 'running' },
  ]
  w.state.run = { ...w.state.run, doing: { agent: 'coder', calls } }
  await w.clock.advance(3000)
  props = await canvasProps(ui)
  const coder = (props.live as Record<string, Doing>).n2!
  expect(coder).toMatchObject({ zone: 'files', verb: 'editing', target: 'a.ts', status: 'running' })
  expect(coder.recent.map(r => [r.zone, r.verb, r.status])).toEqual([
    ['terminal', 'running', 'error'],
    ['files', 'reading', 'completed'],
  ])
  // An agent not on the graph, or calls that are not calls, light nothing.
  w.state.run = { ...w.state.run, doing: { agent: 'stranger', calls } }
  await w.clock.advance(3000)
  expect((await canvasProps(ui)).live).toEqual({})
  w.state.run = { ...w.state.run, doing: { agent: 'coder', calls: [7, { tool: '' }, null] } }
  await w.clock.advance(3000)
  expect((await canvasProps(ui)).live).toEqual({})
  w.state.run = { ...w.state.run, doing: { agent: 'coder', calls } }
  await w.clock.advance(3000)
  expect(Object.keys((await canvasProps(ui)).live as object)).toEqual(['n2'])
  // Between turns the builder says nothing of it, and the planet goes quiet.
  w.state.run = { status: 'running', attempt: 2, limit: 5, cost: 0.12, seconds: 75, costs: { planner: 0.05, coder: 0.07 }, phase: 'work' }
  await w.clock.advance(3000)
  expect((await canvasProps(ui)).live).toEqual({})

  w.state.run = { ...w.state.run, status: 'paused' }
  // The runs sheet: its header, and each run's Buttons the app's own.
  expect(await headOf(ui)).toEqual({ title: 'Runs', sub: undefined })
  expect((await ui.find({ type: 'Button', key: 'pause-r1' }))?.props.label).toBe('Pause')
  expect((await ui.find({ type: 'Button', key: 'stop-r1' }))?.props.label).toBe('Stop')
  await isPlain(ui)
  await ui.press({ key: 'pause-r1' })
  await w.clock.settle()
  expect(w.last('loop-pause')).toMatchObject(ref)
  expect(await ui.find({ type: 'Text', text: 'Paused' })).toBeDefined()
  props = await canvasProps(ui)
  expect(props.states).toEqual({ [key]: 'Stuck' })
  expect(props.active).toEqual([])

  w.state.run = { ...w.state.run, status: 'waiting', asking: 'coder', question: 'Pass the login page?' }
  expect((await ui.find({ type: 'Button', key: 'resume-r1' }))?.props.label).toBe('Resume')
  await ui.press({ key: 'resume-r1' })
  await w.clock.settle()
  expect(w.last('loop-resume')).toMatchObject(ref)
  expect(w.last('loop-resume')!.choice).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Waiting for you' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Coder asks: Pass the login page?' })).toBeDefined()
  props = await canvasProps(ui)
  expect(props.activity).toEqual({ working: 0, attention: 1, spent: 0.12, limit: 0, tokensIn: 0, tokensOut: 0 })
  expect(props.states).toEqual({ [key]: 'Waiting' })

  await ui.input({ key: 'note-r1', text: 'Add a test for a wrong password.' })
  expect(await labelOf(ui, 'note-r1')).toBe('Note')
  expect((await ui.find({ type: 'Button', key: 'send-back-r1' }))?.props.label).toBe('Send back')
  expect((await ui.find({ type: 'Button', key: 'approve-r1' }))?.props.label).toBe('Approve')
  await isPlain(ui)
  await ui.press({ key: 'send-back-r1' })
  await w.clock.settle()
  expect(w.last('loop-answer')).toMatchObject({ ...ref, answer: 'reject', note: 'Add a test for a wrong password.' })
  await ui.press({ key: 'approve-r1' })
  await w.clock.settle()
  expect(w.last('loop-answer')).toMatchObject({ ...ref, answer: 'approve' })
  await ui.press({ key: 'stop-r1' })
  await w.clock.settle()
  expect(w.last('loop-answer')).toMatchObject({ ...ref, answer: 'stop' })

  w.state.run = { ...w.state.run, status: 'running', phase: 'review', asking: '', question: '' }
  await w.clock.advance(3000)
  expect(await ui.find({ type: 'Text', text: 'In review' })).toBeDefined()
  expect((await canvasProps(ui)).states).toEqual({ [key]: 'In review' })
  await ui.press({ key: 'stop-r1' })
  await w.clock.settle()
  expect(w.last('loop-cancel')).toMatchObject(ref)

  // Interrupted mid-step: Resume offers the two choices.
  w.state.run = { ...w.state.run, status: 'interrupted', needsChoice: true }
  await w.clock.advance(3000)
  expect(await ui.find({ type: 'Button', key: 'resume-r1' })).toBeUndefined()
  await ui.press({ key: 'redo-r1' })
  await w.clock.settle()
  expect(w.last('loop-resume')).toMatchObject({ ...ref, choice: 'redo' })
  await ui.press({ key: 'accept-r1' })
  await w.clock.settle()
  expect(w.last('loop-resume')).toMatchObject({ ...ref, choice: 'accept' })

  // The cmd closes the runs sheet as it opened it.
  await say(ui, w, [cmd('runs')])
  expect(await ui.find({ type: 'Button', key: 'accept-r1' })).toBeUndefined()
  await say(ui, w, [cmd('runs')])
  expect(await ui.find({ type: 'Button', key: 'accept-r1' })).toBeDefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- paths

test('a path that is a loop has Run next to Delete, the app\'s own Buttons in one row', async ($, on) => {
  const path: Path = { id: 'p-1', name: 'Ship it', text: '', nodes: ['n1', 'n2', 'n1'], command: '' }
  const w = world(on, twoAgents([['e1', 'n1', 'n2'], ['e2', 'n2', 'n1']], [path]))
  const ui = await pane($, w)
  await say(ui, w, [cmd('details')], { kind: 'path', ids: ['p-1'] })
  const run = (await elements(ui)).find(e => e.type === 'Box' && elementsIn(kidsOf(e)).some(k => k.props?.key === 'run-path'))!
  expect(elementsIn(kidsOf(run)).map(e => [e.type, e.props?.key, e.props?.label])).toEqual([
    ['Button', 'run-path', 'Run'],
    ['Button', 'delete-path', 'Delete'],
  ])
  expect(run.props).toMatchObject({ gap: 1, flexWrap: 'wrap' })
  await isPlain(ui)
  await ui.unmount()
})

test('a path that is not a loop has Delete and no Run', async ($, on) => {
  const path: Path = { id: 'p-1', name: 'Ship it', text: '', nodes: ['n1', 'n2'], command: '' }
  const w = world(on, twoAgents([['e1', 'n1', 'n2']], [path]))
  const ui = await pane($, w)
  await say(ui, w, [cmd('details')], { kind: 'path', ids: ['p-1'] })
  expect(await ui.find({ type: 'Button', key: 'run-path' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'delete-path' }))?.props.label).toBe('Delete')
  await isPlain(ui)
  await ui.unmount()
})

test('a path: its name, instruction and /command are saved and synced; turning the command off clears it', async ($, on) => {
  const path: Path = { id: 'p-1', name: 'Ship it', text: '', nodes: ['n1', 'n2'], command: '' }
  const w = world(on, twoAgents([['e1', 'n1', 'n2']], [path]))
  const ui = await pane($, w)
  await say(ui, w, [cmd('details')], { kind: 'path', ids: ['p-1'] })
  expect(await value(ui, 'path-name')).toBe('Ship it')
  await ui.input({ key: 'path-text', text: 'Plan the login page, then code it.' })
  await w.clock.settle()
  expect(w.saved().paths[0]!.text).toBe('Plan the login page, then code it.')
  expect((await ui.find({ type: 'Button', key: 'path-command' }))?.props.label).toBe('☐ Use as /command')
  await ui.press({ key: 'path-command' })
  await w.clock.settle()
  expect(w.saved().paths[0]!.command).toBe('ship-it')
  expect(await value(ui, 'command-name')).toBe('ship-it')
  await w.clock.advance(1500)
  const sync = w.last('sync')!
  expect((sync.graph as Graph).paths).toEqual([{ ...path, text: 'Plan the login page, then code it.', command: 'ship-it' }])
  // The command file goes to the config folder the panel was given (here the test's), by ccbuild.
  expect(sync.config).toBe(CONFIG)

  // A name Claude Code has already, or not a command name, is refused.
  await ui.input({ key: 'command-name', text: 'help' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: /^\/help is a Claude Code command already/ })).toBeDefined()
  await ui.input({ key: 'command-name', text: 'Ship It' })
  await w.clock.settle()
  expect(w.saved().paths[0]!.command).toBe('ship-it')
  await ui.input({ key: 'command-name', text: 'ship-login' })
  await w.clock.settle()
  expect(w.saved().paths[0]!.command).toBe('ship-login')

  await ui.press({ key: 'path-command' })
  await w.clock.settle()
  expect(w.saved().paths[0]!.command).toBe('')
  await w.clock.advance(1500)
  expect((w.last('sync')!.graph as Graph).paths[0]!.command).toBe('')
  expect(await labelOf(ui, 'path-name')).toBe('Name')
  expect(await labelOf(ui, 'path-text')).toBe('Instruction')
  await ui.press({ key: 'delete-path' })
  await w.clock.settle()
  expect(w.saved().paths).toEqual([])
  await ui.unmount()
})

// ---------------------------------------------------------------- what the session is doing

const HUB_ID = 'hub'
type Doing = { zone: string; verb: string; target: string; status: string; recent: { zone: string; verb: string; status: string }[] }

test("tool calls: the main chat's newest is on the sun, the ones before trail it, a failed one says so; each turn adds its tokens", async ($, on) => {
  const w = world(on, twoAgents())
  // Beneath the panel, the tools answer: Bash fails.
  on('tool.call', ($, e) => (e.tool === 'Bash' ? { result: 'exit 1', isError: true } : { result: 'ok' }) as never)
  on('turn.complete', ($, e) => ({ text: (e as { text?: string }).text ?? '' }) as never)
  const ui = await pane($, w)
  expect((await canvasProps(ui)).live).toEqual({})
  await $.tool.call({ tool: 'Read', file_path: '/p/src/app.js' } as never)
  await $.tool.call({ tool: 'Grep', pattern: 'login' } as never)
  await $.tool.call({ tool: 'Bash', command: 'npm   test' } as never)
  await w.clock.settle()
  let props = await canvasProps(ui)
  let hub = (props.live as Record<string, Doing>)[HUB_ID]!
  expect(hub).toMatchObject({ zone: 'terminal', verb: 'running', target: 'npm test', status: 'error' })
  expect(hub.recent.map(r => [r.zone, r.verb, r.status])).toEqual([
    ['search', 'searching', 'completed'],
    ['files', 'reading', 'completed'],
  ])
  // A tool it does not know: its zone by the words of its name, and its own name beside the verb.
  await $.tool.call({ tool: 'mcp__Claude_Browser__navigate', url: 'https://example.com/a/b' } as never)
  await w.clock.settle()
  hub = ((await canvasProps(ui)).live as Record<string, Doing>)[HUB_ID]!
  expect(hub).toMatchObject({ zone: 'web', verb: 'browsing navigate', target: 'example.com', status: 'completed' })
  expect(hub.recent).toHaveLength(3)
  // A subagent's call is kept apart from the main chat's: no running agent of a type on the graph, so no planet lights.
  await $.tool.call({ tool: 'Edit', file_path: '/p/x.ts', agentId: 'a9' } as never)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(Object.keys(props.live as object)).toEqual([HUB_ID])
  expect(((props.live as Record<string, Doing>)[HUB_ID]!).zone).toBe('web')
  // Each turn's tokens: the input with what the cache served or wrote, and the output.
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1000, isAborted: false, text: 'done', reason: 'completed', usage: { input_tokens: 1200, cache_read_input_tokens: 11000, cache_creation_input_tokens: 300, output_tokens: 74200 } } as never)
  await $.turn.complete({ turnId: 't2', answer: 'done', durationMs: 1000, isAborted: false, text: 'done', reason: 'completed', agentId: 'a9', usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 } } as never)
  await w.clock.settle()
  props = await canvasProps(ui)
  expect(props.activity).toMatchObject({ tokensIn: 12510, tokensOut: 74205 })
  await ui.unmount()
})


/** An engine that draws in pixels (2.1.331), so the toolbar has all its buttons. */
const fine = (on: On) => on('session.version', () => ({ value: { version: '2.1.331', base: '2.1.331' } }))

test('the header: the count says one agent or n, the version stands on the right, and tokens come in front of it once a turn used some', async ($, on) => {
  const w = world(on, twoAgents())
  on('turn.complete', ($, e) => ({ text: (e as { text?: string }).text ?? '' }) as never)
  const ui = await pane($, w)
  const row = async () => textOf((await elements(ui)).find(e => e.props?.key === 'graph-row'))
  expect(await row()).toBe(`2 agentsv${VERSION}`)
  // Nothing used yet: the version alone, with no token text and no zero.
  expect(await ui.find({ type: 'Text', text: /tokens/ })).toBeUndefined()
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1000, isAborted: false, text: 'done', reason: 'completed', usage: { input_tokens: 1200, cache_read_input_tokens: 11000, cache_creation_input_tokens: 300, output_tokens: 74200 } } as never)
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: `Tokens: 12.5k in, 74.2k out · v${VERSION}` })).toBeDefined()
  expect(await row()).toBe(`2 agentsTokens: 12.5k in, 74.2k out · v${VERSION}`)
  // The canvas draws neither: they are the header's alone.
  expect((await canvasProps(ui)).activity).toMatchObject({ tokensIn: 12500, tokensOut: 74200 })
  // The count follows the graph.
  await $.tool.call({ tool: 'mcp__agentgraph-panel__graph', action: 'add_agent', name: 'scribe', model: 'haiku', description: 'Writes.', prompt: 'You write.', save: false } as never)
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: '3 agents' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '2 agents' })).toBeUndefined()
  await ui.unmount()
})

test('the header: one agent is "1 agent", not "1 agents"', async ($, on) => {
  const files = twoAgents()
  const g = JSON.parse(files.get(`${GRAPHS}/test.json`)!) as Graph
  g.nodes = g.nodes.filter(n => n.id !== 'n2')
  files.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  const w = world(on, files)
  const ui = await pane($, w)
  expect(await ui.find({ type: 'Text', text: '1 agent' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '1 agents' })).toBeUndefined()
  await ui.unmount()
})

test('the toolbar: the terminal has Fit, 3D view, Add agent and Runs under its canvas as plain Buttons, with no coloured block round them', async ($, on) => {
  const w = world(on, twoAgents())
  fine(on)
  const ui = await terminalPane($, w)
  const all = await elements(ui)
  const tools = all.find(e => e.props?.key === 'tools')!
  const kids = kidsOf(tools).map(k => k as El)
  expect(kids.map(b => [b.type, b.props?.key, b.props?.label])).toEqual([
    ['Button', 'fit', 'Fit'],
    ['Button', 'view-3d', '3D view'],
    ['Button', 'add-agent', 'Add agent'],
    ['Button', 'show-runs', 'Runs'],
  ])
  // Plain Buttons as the terminal draws them, `[ Fit ]`: no block Box round them and no colour of their own.
  for (const b of kids) expect(b.props).not.toHaveProperty('backgroundColor')
  for (const key of ['fit-block', 'view-3d-block', 'add-agent-block', 'show-runs-block', 'zoom-in-block', 'zoom-out-block']) expect(all.some(e => e.props?.key === key)).toBe(false)
  expect(await controls(ui)).toEqual(['graph', 'fit', 'view-3d', 'add-agent', 'show-runs'])
  await ui.unmount()
})

test('the terminal toolbar presses are acts for the canvas: Fit and 3D view set the act prop, its n one more each time, and none changes the graph', async ($, on) => {
  const w = world(on, twoAgents())
  fine(on)
  const ui = await terminalPane($, w)
  // No press yet: no act at all.
  expect((await canvasProps(ui)).act).toBeUndefined()
  const before = JSON.stringify(w.saved())
  const press = async (key: string) => {
    await ui.press({ key })
    await w.clock.settle()
    return (await canvasProps(ui)).act as { n: number; act: string }
  }
  const first = await press('fit')
  expect(first).toEqual({ n: expect.any(Number), act: 'fit' })
  expect(first.n).toBe(1)
  expect(await press('view-3d')).toEqual({ n: 2, act: 'orbit' })
  expect(await press('view-3d')).toEqual({ n: 3, act: 'orbit' })
  expect(await press('fit')).toEqual({ n: 4, act: 'fit' })
  // An act is a view act: the saved graph is as it was, and no sheet opened.
  expect(JSON.stringify(w.saved())).toBe(before)
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  await ui.unmount()
})

test('the canvas\'s ◌ and ≡ (cmd add and cmd runs) open their sheets under the canvas and shrink it; pressed again they close it, and each takes the other\'s place', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  const height = async () => (await ui.find({ type: 'Client', key: CANVAS }))?.props.height
  expect(await height()).toBe(FULL)
  expect(await ui.find({ key: 'add-blank' })).toBeUndefined()
  // ◌: the add sheet, and a canvas of half the body.
  await say(ui, w, [cmd('add')])
  expect(await ui.find({ type: 'Text', text: 'Add agents' })).toBeDefined()
  expect(await ui.find({ key: 'add-blank' })).toBeDefined()
  expect(await height()).toBe(Math.round(BODY_ROWS * 0.5))
  // Again: it closes.
  await say(ui, w, [cmd('add')])
  expect(await ui.find({ key: 'add-blank' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Add agents' })).toBeUndefined()
  expect(await height()).toBe(FULL)
  // ≡: its sheet, with a hint while there is none.
  await say(ui, w, [cmd('runs')])
  expect(await ui.find({ type: 'Text', text: 'Runs' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeDefined()
  expect(await height()).toBe(Math.round(BODY_ROWS * 0.5))
  // ◌ while Runs is open: it takes the place, it does not close it.
  await say(ui, w, [cmd('add')])
  expect(await ui.find({ key: 'add-blank' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeUndefined()
  await say(ui, w, [cmd('runs')])
  expect(await ui.find({ key: 'add-blank' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeDefined()
  await say(ui, w, [cmd('runs')])
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeUndefined()
  expect(await height()).toBe(FULL)
  // The Close in a sheet's head closes it too.
  await say(ui, w, [cmd('add')])
  await ui.press({ key: 'close' })
  await w.clock.settle()
  expect(await ui.find({ key: 'add-blank' })).toBeUndefined()
  await ui.unmount()
})

test('withFields: a labelled Input or Select gets its label above it as a dim caption, in a column Box of its own; one with no label is drawn as it is', () => {
  const el = withFields({ Box: 'Box', Text: 'Text', Input: 'Input', Select: 'Select', Button: 'Button' } as never) as unknown as Record<'Input' | 'Select', (p: unknown) => El>
  const f = () => undefined
  const field = (n: El) => n as El
  const input = field(el.Input({ key: 'name', label: 'Name', value: 'x', placeholder: 'p', onInput: f, onSubmit: f }))
  expect(input.type).toBe('Box')
  expect(input.props).toMatchObject({ key: 'name-field', flexDirection: 'column' })
  expect(input.props).not.toHaveProperty('backgroundColor')
  expect(input.props).not.toHaveProperty('borderStyle')
  expect((input.children as El[]).map(c => c.type)).toEqual(['Text', 'Input'])
  expect(textOf((input.children as El[])[0])).toBe('Name')
  expect((input.children as El[])[0]!.props).toMatchObject({ size: 'caption', dimColor: true })
  expect((input.children as El[])[0]!.props).not.toHaveProperty('color')
  // The control is the app's own, straight under its label: its key and props kept, and no label of its own.
  const inputIn = (input.children as El[])[1]!
  expect(inputIn.props).toMatchObject({ key: 'name', value: 'x', placeholder: 'p' })
  expect(inputIn.props).not.toHaveProperty('label')
  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
  const select = field(el.Select({ key: 'model', label: 'Model', value: 'a', options, onSelect: f }))
  expect(select.props).toMatchObject({ key: 'model-field', flexDirection: 'column' })
  expect((select.children as El[]).map(c => c.type)).toEqual(['Text', 'Select'])
  expect(textOf((select.children as El[])[0])).toBe('Model')
  const selectIn = (select.children as El[])[1]!
  expect(selectIn.type).toBe('Select')
  expect(selectIn.props).toMatchObject({ key: 'model', value: 'a', options })
  expect(selectIn.props).not.toHaveProperty('label')
  // No label, or an empty one: the control alone, with no Box and no caption.
  for (const bare of [el.Input({ key: 'name', value: 'x', onInput: f, onSubmit: f }), el.Input({ key: 'name', label: '', value: 'x', onInput: f, onSubmit: f })]) {
    expect(bare.type).toBe('Input')
    expect(bare.props).toMatchObject({ key: 'name', value: 'x' })
    expect(bare.children).toBeUndefined()
  }
  const plainSelect = el.Select({ key: 'model', value: 'a', options, onSelect: f })
  expect(plainSelect.type).toBe('Select')
  expect(plainSelect.props).toMatchObject({ key: 'model', value: 'a' })
  // On the desktop's dark ground the label is in agentgraph's muted colour instead of the app's dim.
  const dark = withFields({ Box: 'Box', Text: 'Text', Input: 'Input', Select: 'Select', Button: 'Button' } as never, true) as unknown as Record<'Input', (p: unknown) => El>
  const onDark = dark.Input({ key: 'name', label: 'Name', value: 'x', onInput: f, onSubmit: f })
  expect((onDark.children as El[])[0]!.props).toMatchObject({ size: 'caption', color: '#b0a39c' })
  expect((onDark.children as El[])[0]!.props).not.toHaveProperty('dimColor')
})

// ---------------------------------------------------------------- the desktop's sheets on agentgraph's ground

/** agentgraph's dark scheme: the ground, the words on it, and the muted words. */
const AG = { ground: '#131111', ink: '#e8e0da', muted: '#b0a39c' }
/** The pane on an engine that draws pictures (2.1.331): the scene is a picture under the canvas, on agentgraph's ground. */
async function drawnPane($: Engine, on: On, w: ReturnType<typeof world>, cols = COLS) {
  fine(on)
  await $.session.start({ cwd: PROJECT, surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: cols }, surface: 'desktop' })
  await ui.resize({ columns: cols, rows: ROWS, in: CANVAS })
  await w.clock.settle()
  return ui
}
/** Words on the dark ground: a Text with no colour of its own is in agentgraph's ink, a dim one (a label among them) in its muted colour. */
async function inkOnGround(ui: Mounted) {
  const texts = (await elements(ui)).filter(e => e.type === 'Text')
  expect(texts.filter(t => t.props?.color === undefined).map(textOf)).toEqual([])
  expect(texts.filter(t => t.props?.dimColor === true).map(textOf)).toEqual([])
  expect(texts.filter(t => t.props?.size === 'caption' && t.props?.color !== AG.muted).map(textOf)).toEqual([])
  expect(texts.some(t => t.props?.color === AG.ink)).toBe(true)
}

test('the ground: on the desktop the pane\'s root and its canvas are agentgraph\'s ground, edge to edge, with the scene as wide as the canvas', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await drawnPane($, on, w)
  const root = (await ui.drawn()) as El
  expect(root.props?.backgroundColor).toBe(AG.ground)
  const canvasBox = (await elements(ui)).find(e => e.type === 'Box' && kidsOf(e).some(k => (k as El)?.props?.key === 'scene'))
  expect(canvasBox?.props).toMatchObject({ backgroundColor: AG.ground, width: '100%', mono: true })
  // The scene's Box is the canvas's width in cells, and its picture as wide as the box lets it be.
  const scene = (await elements(ui)).find(e => e.props?.key === 'scene')!
  expect(scene.props).toMatchObject({ mono: true, width: COLS })
  const svg = kidsOf(scene).find(k => (k as El)?.type === 'Svg') as El
  expect(svg.props).toMatchObject({ alt: 'The agent graph', width: 4096 })
  expect(String(svg.props?.source)).toContain('preserveAspectRatio="none"')
  // A sheet open under it keeps the ground: the root and the canvas hold it, and no Box of the sheet has a fill of its own.
  await say(ui, w, [cmd('add')])
  expect(((await ui.drawn()) as El).props?.backgroundColor).toBe(AG.ground)
  await isPlain(ui)
  // On the terminal there is no ground of the panel's own: the terminal's colours.
  await ui.unmount()
  const t = await terminalPane($, w)
  expect(((await t.drawn()) as El).props?.backgroundColor).toBeUndefined()
  await t.unmount()
})

test("the desktop's sheets: every button is the app's own Button with its normal look, with no picture or Client of the panel's over it; the only picture is the scene, the only Client the canvas; the Close is the app's and closes", async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await drawnPane($, on, w)
  expect((await elements(ui)).filter(e => e.type === 'Svg').map(e => e.props?.alt)).toEqual(['The agent graph'])
  await say(ui, w, [cmd('add')])
  const all = await elements(ui)
  expect(all.filter(e => e.type === 'Button').map(e => e.props?.key)).toEqual(['graph', 'close', 'add-blank', 'add-verifier', 'add-all', 'add-mine', 'import'])
  expect((await ui.find({ type: 'Button', key: 'add-blank' }))?.props.label).toBe('Blank agent')
  await isPlain(ui)
  // No picture but the scene's (redrawn by the canvas for its new height).
  expect(all.filter(e => e.type === 'Svg' && e.props?.alt !== 'The agent graph').map(e => e.props?.alt)).toEqual([])
  expect(all.filter(e => String(e.props?.key ?? '').startsWith('agb:')).map(e => e.props?.key)).toEqual([])
  // The Close: the app's own, labelled Close, with its dismiss role.
  expect((await ui.find({ type: 'Button', key: 'close' }))?.props).toMatchObject({ label: 'Close', role: 'dismiss' })
  // The fields are the app's own, each under its label in agentgraph's muted colour.
  const copy = (await byKey(ui, 'add-copy-field'))!
  const [label, field] = elementsIn(kidsOf(copy))
  expect([label!.type, textOf(label), label!.props?.color, label!.props?.size]).toEqual(['Text', 'Copy an agent', AG.muted, 'caption'])
  expect([field!.type, field!.props?.key, field!.props?.backgroundColor]).toEqual(['Select', 'add-copy', undefined])
  await inkOnGround(ui)
  // Close closes.
  await ui.press({ key: 'close' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'add-blank' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  // A press runs the Button's own press: a blank agent, its details open on it.
  await say(ui, w, [cmd('add')])
  await ui.press({ key: 'add-blank' })
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.agent === 'agent-1')?.kind).toBe('draft')
  expect(await value(ui, 'name')).toBe('agent-1')
  await ui.unmount()
})

test("the desktop's agent card: the plain header and the labels above its fields read on the dark ground, every button the app's own; its controls work when pressed", async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2']]))
  const ui = await drawnPane($, on, w)
  await detailsOf(ui, w, 'n1')
  // The header: the name in ink, bold, then the muted line with its kind, model and file.
  const [title, sub] = elementsIn(kidsOf((await byKey(ui, 'head-text'))!))
  expect([textOf(title), title!.props?.bold, title!.props?.color]).toEqual(['planner', true, AG.ink])
  expect([textOf(sub), sub!.props?.color]).toEqual(['Your agent · sonnet · ~/.claude/agents/planner.md', AG.muted])
  // Each setting under its label, in sentence case.
  for (const [key, words] of [['name', 'Name'], ['model', 'Model'], ['when-n1', 'Pick it when'], ['description', 'Description'], ['prompt', 'Instructions'], ['group', 'Team'], ['pool', 'Run at once'], ['up', 'If stuck, hand to'], ['loop-with', 'Review loop with']]) {
    const [label, field] = elementsIn(kidsOf((await byKey(ui, `${key}-field`))!))
    expect([textOf(label), label!.props?.color, field!.props?.key], key).toEqual([words, AG.muted, key])
  }
  await isPlain(ui)
  await inkOnGround(ui)
  // Its controls work as pressed: a hand-off picks coder, a receives-from picks planner back, the loop button makes a work loop.
  await ui.press({ key: 'out-e1' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('coder')
  await ui.press({ key: 'in-e1' })
  await w.clock.settle()
  expect(await value(ui, 'name')).toBe('planner')
  await ui.press({ key: 'loop-self' })
  await w.clock.settle()
  expect(w.saved().edges.some(e => e.from === 'n1' && e.to === 'n1')).toBe(true)
  // Save writes the file; Remove takes it off the canvas.
  await detailsOf(ui, w, 'n1')
  await ui.input({ key: 'description', text: 'Plans the work.' })
  await ui.press({ key: 'save' })
  await w.clock.settle()
  expect(w.files.get(`${CONFIG}/agents/planner.md`)).toContain('description: "Plans the work."')
  await ui.press({ key: 'remove' })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.id === 'n1')).toBe(false)
  await ui.unmount()
})

test("the desktop's sheets at a narrow width: each row of Buttons wraps, so the next goes under when there is no room beside it, and the Close stays beside the card's name, which gives way to it", async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await drawnPane($, on, w, 20)
  await say(ui, w, [cmd('add')])
  const head = (await byKey(ui, 'head'))!
  expect(elementsIn(kidsOf(head)).map(k => k.props?.key)).toEqual(['head-text', 'close'])
  expect(elementsIn(kidsOf(head))[0]!.props).toMatchObject({ flexShrink: 1 })
  /** The Box each sheet Button sits in: a column, a row that wraps, or a Box of its own. */
  const holders = (els: El[]) =>
    els
      .filter(b => b.type === 'Button' && b.props?.key !== 'graph' && b.props?.key !== 'close')
      .map(b => els.find(e => e.type === 'Box' && elementsIn(kidsOf(e)).includes(b))!)
  const wraps = (p: El) => p.props?.flexDirection === 'column' || p.props?.flexWrap === 'wrap' || elementsIn(kidsOf(p)).length === 1
  const add = holders(await elements(ui))
  expect(add.length).toBeGreaterThan(1)
  for (const p of add) expect(wraps(p), String(p.props?.key)).toBe(true)
  // An agent's details: Save, Remove and Delete file in one row, which wraps.
  await detailsOf(ui, w, 'n1')
  const rows = holders(await elements(ui))
  expect(rows.length).toBeGreaterThan(1)
  for (const p of rows) expect(wraps(p), String(p.props?.key)).toBe(true)
  const actions = rows.find(p => elementsIn(kidsOf(p)).some(k => k.props?.key === 'save'))!
  expect(elementsIn(kidsOf(actions)).map(k => k.props?.key)).toEqual(['save', 'remove', 'retire'])
  expect(actions.props?.flexWrap).toBe('wrap')
  await ui.unmount()
})

test('the terminal keeps the app\'s own Buttons in its sheets: no picture, no Client but the canvas, and its Close is the app\'s Button', async ($, on) => {
  const w = world(on, twoAgents())
  fine(on)
  const ui = await terminalPane($, w)
  await say(ui, w, [cmd('add')])
  const all = await elements(ui)
  expect(all.some(e => e.type === 'Svg')).toBe(false)
  await isPlain(ui)
  for (const key of ['add-blank', 'add-verifier', 'add-mine', 'import', 'close']) expect(await ui.find({ type: 'Button', key })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'close' }))?.props).toMatchObject({ label: 'Close', role: 'dismiss' })
  expect(await labelOf(ui, 'add-copy')).toBe('Copy an agent')
  await ui.press({ key: 'close' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'add-blank' })).toBeUndefined()
  await ui.unmount()
})


// ---------------------------------------------------------------- ≡: mode, presets, files

const labelOfKey = async (ui: Mounted, key: string) => (await ui.find({ type: 'Button', key }))?.props.label
const modelsSaved = (w: ReturnType<typeof world>) => Object.fromEntries(w.saved().nodes.filter(n => n.kind !== 'hub').map(n => [n.agent, n.model]))

test('≡ mode: Ask is the default and is marked; Auto is one press, saved on the graph, said in the top row, and one press takes it back', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  expect(await ui.find({ type: 'Text', text: 'Auto' })).toBeUndefined()
  await say(ui, w, [cmd('runs')])
  expect(await labelOfKey(ui, 'mode-ask')).toBe('● Ask')
  expect(await labelOfKey(ui, 'mode-auto')).toBe('Auto')
  // No sentence under the buttons: the marked button says which way it is.
  expect(await ui.find({ type: 'Text', text: 'Asks before non-trivial plans, changes, or ambiguous choices.' })).toBeUndefined()
  expect((await fieldOf(ui, 'mode')).label).toBe('Mode')
  await isPlain(ui)
  await ui.press({ key: 'mode-auto' })
  await w.clock.settle()
  expect(w.saved().mode).toBe('auto')
  expect(await labelOfKey(ui, 'mode-auto')).toBe('● Auto')
  expect(await labelOfKey(ui, 'mode-ask')).toBe('Ask')
  expect(await ui.find({ type: 'Text', text: 'Runs end-to-end without pausing to ask questions (stops only for destructive actions or blockers).' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Asks before non-trivial plans, changes, or ambiguous choices.' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Auto' })).toBeDefined()
  await ui.press({ key: 'mode-ask' })
  await w.clock.settle()
  expect('mode' in w.saved()).toBe(false)
  expect(await ui.find({ type: 'Text', text: 'Auto' })).toBeUndefined()
  await ui.unmount()
})

test('≡ presets: collapsed at first; Balanced, Fast and Max Opus set the models as one undo step; a new preset is applied and removed by its buttons', async ($, on) => {
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', model: 'opus', kind: 'preset' }, { id: 'n4', agent: 'oracle', model: 'haiku', kind: 'preset' }] }))
  const ui = await pane($, w)
  await say(ui, w, [cmd('runs')])
  expect(await ui.find({ type: 'Button', key: 'preset-balanced' })).toBeUndefined()
  expect(await labelOfKey(ui, 'presets-toggle')).toBe('▸ Presets')
  await ui.press({ key: 'presets-toggle' })
  await w.clock.settle()
  expect(await labelOfKey(ui, 'presets-toggle')).toBe('▾ Presets')
  expect(await labelOfKey(ui, 'preset-balanced')).toBe('Balanced')
  expect(await labelOfKey(ui, 'preset-fast')).toBe('Fast')
  expect(await labelOfKey(ui, 'preset-max-opus')).toBe('Max Opus')
  await isPlain(ui)
  await ui.press({ key: 'preset-balanced' })
  await w.clock.settle()
  expect(modelsSaved(w)).toEqual({ planner: 'sonnet', coder: 'sonnet', verifier: 'haiku', oracle: 'opus' })
  await ui.press({ key: 'preset-max-opus' })
  await w.clock.settle()
  expect(modelsSaved(w)).toEqual({ planner: 'opus', coder: 'opus', verifier: 'sonnet', oracle: 'opus' })
  // One undo step: one Undo brings Balanced back.
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(modelsSaved(w)).toEqual({ planner: 'sonnet', coder: 'sonnet', verifier: 'haiku', oracle: 'opus' })
  await ui.press({ key: 'preset-fast' })
  await w.clock.settle()
  expect(modelsSaved(w)).toEqual({ planner: 'haiku', coder: 'haiku', verifier: 'haiku', oracle: 'sonnet' })
  // + New preset: a name and Save keep the models now (each agent's picker starts on its model); a bad or built-in name is refused with a word.
  await ui.press({ key: 'preset-add' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Input', key: 'preset-name' })).toBeDefined()
  await ui.input({ key: 'preset-name', text: 'Fast' })
  await ui.press({ key: 'preset-save' })
  await w.clock.settle()
  expect(w.saved().presets).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Fast is a built-in preset: pick another name.' })).toBeDefined()
  expect(await labelOfKey(ui, 'preset-save')).toBe('Save')
  // Enter in the name field saves too.
  await ui.input({ key: 'preset-name', text: 'Cheap team' })
  await w.clock.settle()
  expect(w.saved().presets).toEqual({ 'Cheap team': { planner: 'haiku', coder: 'haiku', verifier: 'haiku', oracle: 'sonnet' } })
  expect(await ui.find({ type: 'Input', key: 'preset-name' })).toBeUndefined()
  await ui.press({ key: 'preset-max-opus' })
  await w.clock.settle()
  expect(modelsSaved(w).planner).toBe('opus')
  await ui.press({ key: 'preset-use-Cheap team' })
  await w.clock.settle()
  expect(modelsSaved(w)).toEqual({ planner: 'haiku', coder: 'haiku', verifier: 'haiku', oracle: 'sonnet' })
  await ui.press({ key: 'preset-del-Cheap team' })
  await w.clock.settle()
  expect(w.saved().presets).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'preset-use-Cheap team' })).toBeUndefined()
  await ui.unmount()
})

test('≡ presets: + New preset builds your own: a name, one model for every agent or each agent\'s own, saved exactly as picked and applied by its button', async ($, on) => {
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', model: 'opus', kind: 'preset' }, { id: 'n4', agent: 'oracle', model: 'haiku', kind: 'preset' }] }))
  const ui = await pane($, w)
  await say(ui, w, [cmd('runs')])
  await ui.press({ key: 'presets-toggle' })
  await w.clock.settle()
  expect(await labelOfKey(ui, 'preset-add')).toBe('+ New preset')
  await ui.press({ key: 'preset-add' })
  await w.clock.settle()
  expect(((await ui.find({ type: 'Select', key: 'preset-default-model' }))?.props.options as { value: string }[]).map(o => o.value)).toEqual(['', 'opus', 'sonnet', 'haiku', 'fable', 'inherit'])
  // Each agent's picker starts on the model it has now.
  expect(await value(ui, 'preset-agent-planner')).toBe('sonnet')
  expect(await value(ui, 'preset-agent-oracle')).toBe('haiku')
  await isPlain(ui)
  // One pick sets them all; then one agent is changed on its own.
  await ui.select({ key: 'preset-default-model', value: 'haiku' })
  await w.clock.settle()
  expect(await value(ui, 'preset-agent-planner')).toBe('haiku')
  expect(await value(ui, 'preset-agent-verifier')).toBe('haiku')
  await ui.select({ key: 'preset-agent-coder', value: 'opus' })
  await w.clock.settle()
  // Enter in the name saves what is picked.
  await ui.input({ key: 'preset-name', text: 'Mine' })
  await w.clock.settle()
  // Saved as picked, not as the canvas is; the canvas is untouched until the preset is applied.
  expect(w.saved().presets).toEqual({ Mine: { planner: 'haiku', coder: 'opus', verifier: 'haiku', oracle: 'haiku' } })
  expect(modelsSaved(w)).toEqual({ planner: 'sonnet', coder: 'sonnet', verifier: 'opus', oracle: 'haiku' })
  await ui.press({ key: 'preset-use-Mine' })
  await w.clock.settle()
  expect(modelsSaved(w)).toEqual({ planner: 'haiku', coder: 'opus', verifier: 'haiku', oracle: 'haiku' })
  // Cancel drops the draft: the next form starts on the canvas models again.
  await ui.press({ key: 'preset-add' })
  await w.clock.settle()
  await ui.select({ key: 'preset-agent-planner', value: 'fable' })
  await w.clock.settle()
  await ui.press({ key: 'preset-cancel' })
  await w.clock.settle()
  await ui.press({ key: 'preset-add' })
  await w.clock.settle()
  expect(await value(ui, 'preset-agent-planner')).toBe('haiku')
  await ui.unmount()
})

test('≡ files: the tree is indented with guide lines (├─ └─ │) and its rows are plain text beside a plain disclosure, not boxes', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [cmd('runs')])
  await ui.press({ key: 'files-toggle' })
  await w.clock.settle()
  await ui.press({ key: 'dir-toggle-project:src' })
  await w.clock.settle()
  const rows = (await elements(ui)).filter(e => e.type === 'Box' && /^(dir|file)-project:/.test(String(e.props?.key ?? '')))
  const guides = rows.map(e => [e.props?.key, textOf(kidsOf(e)[0])])
  // src is not the last row (├─); its file is the last of src and sits under src's line (│  └─); README.md is the last at the top (└─).
  expect(guides).toEqual([['dir-project:src', '├─'], ['file-project:src/a.ts', '│  └─'], ['file-project:README.md', '└─']])
  expect(await labelOfKey(ui, 'dir-toggle-project:src')).toBe('▾ src/')
  await isPlain(ui)
  await ui.unmount()
})

test('agent card: the model is a dropdown (only the current model shows until opened); selecting another changes it and Save writes it', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n1')
  expect(((await ui.find({ type: 'Select', key: 'model' }))?.props.options as { value: string }[]).map(o => o.value)).toEqual(['opus', 'sonnet', 'haiku', 'fable', 'inherit'])
  expect(await value(ui, 'model')).toBe('sonnet')
  await ui.select({ key: 'model', value: 'opus' })
  await w.clock.settle()
  expect(await value(ui, 'model')).toBe('opus')
  await ui.press({ key: 'save' })
  await w.clock.settle()
  expect(w.files.get(`${CONFIG}/agents/planner.md`)).toMatch(/\nmodel: opus\n/)
  expect(w.saved().nodes.find(n => n.id === 'n1')?.model).toBe('opus')
  await ui.unmount()
})

test('≡ files: collapsed at first; a root switcher; folders open in place; a file opens as a read-only preview with Back', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [cmd('runs')])
  expect(await labelOfKey(ui, 'files-toggle')).toBe('▸ Files')
  expect(await ui.find({ type: 'Button', key: 'files-root-project' })).toBeUndefined()
  expect(w.last('files-list')).toBeUndefined()
  await ui.press({ key: 'files-toggle' })
  await w.clock.settle()
  expect(await labelOfKey(ui, 'files-toggle')).toBe('▾ Files')
  expect(w.last('files-list')).toMatchObject({ root: 'project', path: '' })
  expect(await labelOfKey(ui, 'files-root-project')).toBe('● Project')
  expect(await labelOfKey(ui, 'files-root-graph')).toBe('Graph')
  expect(await labelOfKey(ui, 'files-root-plugin')).toBe('Plugin')
  expect(await labelOfKey(ui, 'dir-toggle-project:src')).toBe('▸ src/')
  expect(await labelOfKey(ui, 'file-open-project:README.md')).toBe('README.md')
  await isPlain(ui)
  await ui.press({ key: 'dir-toggle-project:src' })
  await w.clock.settle()
  expect(w.last('files-list')).toMatchObject({ root: 'project', path: 'src' })
  expect(await labelOfKey(ui, 'dir-toggle-project:src')).toBe('▾ src/')
  await ui.press({ key: 'file-open-project:src/a.ts' })
  await w.clock.settle()
  expect(w.last('files-read')).toMatchObject({ root: 'project', path: 'src/a.ts' })
  expect(await ui.find({ type: 'Text', text: 'src/a.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '17 B' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'line one' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'line two' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'files-root-project' })).toBeUndefined()
  await ui.press({ key: 'file-back' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'line one' })).toBeUndefined()
  // The Graph root is asked with the graph's structure folder, and an empty folder says so.
  await ui.press({ key: 'files-root-graph' })
  await w.clock.settle()
  expect(w.last('files-list')).toMatchObject({ root: 'graph', path: '', structure: `${GRAPHS}/test/structure` })
  expect(await labelOfKey(ui, 'files-root-graph')).toBe('● Graph')
  expect(await ui.find({ type: 'Text', text: 'Nothing here.' })).toBeDefined()
  // Folded, it is gone; the sheet's state is read-only: nothing was ever written by it.
  await ui.press({ key: 'files-toggle' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'files-root-graph' })).toBeUndefined()
  await ui.unmount()
})

test('≡ files: a Filter box narrows the loaded entries by name or path, case-insensitively, says when none match, and Clear brings them back', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await say(ui, w, [cmd('runs')])
  await ui.press({ key: 'files-toggle' })
  await w.clock.settle()
  await ui.press({ key: 'dir-toggle-project:src' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Input', key: 'files-filter' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'files-filter-clear' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'file-open-project:README.md' })).toBeDefined()
  // By name, upper case typed: README.md stays, the src folder and its file go.
  await ui.input({ key: 'files-filter', text: 'READ' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'file-open-project:README.md' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'dir-toggle-project:src' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'files-filter-clear' })).toBeDefined()
  // By path: a loaded file inside a folder keeps its folder.
  await ui.input({ key: 'files-filter', text: 'src/a' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'file-open-project:src/a.ts' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'file-open-project:README.md' })).toBeUndefined()
  // Nothing matches.
  await ui.input({ key: 'files-filter', text: 'zzz' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'No matching files.' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'file-open-project:README.md' })).toBeUndefined()
  await ui.press({ key: 'files-filter-clear' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'No matching files.' })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'file-open-project:README.md' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'files-filter-clear' })).toBeUndefined()
  // The preview shows its relative path beside Back.
  await ui.press({ key: 'file-open-project:src/a.ts' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Button', key: 'file-back' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'src/a.ts' })).toBeDefined()
  await ui.unmount()
})
