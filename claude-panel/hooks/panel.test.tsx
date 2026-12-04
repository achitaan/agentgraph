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

test("the pane: one quiet header row with the session's one graph, its agents and its use, then the canvas, then a toolbar of words; no sync text", async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  const all = await elements(ui)
  // The buttons of the pane while no sheet is open: the graph's own name, which opens its details (a session has one graph, so there is
  // no list of them), and the toolbar under the canvas. Where the engine is old (no pixels), no zoom and no 3D.
  expect(all.filter(e => e.type === 'Button').map(e => [e.props?.key, e.props?.label, e.props?.plain])).toEqual([
    ['graph', 'Test', true],
    ['fit', 'Fit', true],
    ['add-agent', 'Add agent', true],
    ['show-runs', 'Runs', true],
  ])
  expect(all.some(e => e.type === 'Select')).toBe(false)
  // The header row: the name, the count, and (on the right) the version; no sentence about how Claude reads the team.
  const row = (await byKey(ui, 'graph-row'))!
  expect(textOf(row)).toBe(`2 agentsv${VERSION}`)
  expect(textOf(await ui.find({ type: 'Text', text: '2 agents' }))).toBe('2 agents')
  expect(await ui.find({ type: 'Text', text: `v${VERSION}` })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /this session's team|graph tool|works by it/ })).toBeUndefined()
  expect((await ui.find({ type: 'Client', key: CANVAS }))?.props.height).toBe(BODY_ROWS - 3)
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
  expect(await value(ui, 'model')).toBe('haiku')
  expect(await value(ui, 'description')).toBe('Checks work against a goal and reports pass or fail, with the evidence for each.')
  expect(String(await value(ui, 'prompt'))).toMatch(/^You are given a goal and the work done for it\./)
  await ui.press({ key: 'save' })
  await w.clock.settle()
  const file = w.files.get(`${CONFIG}/agents/verifier-2.md`)!
  expect(file).toMatch(/^---\nname: verifier-2\ndescription: "Checks work against a goal and reports pass or fail, with the evidence for each."\nmodel: haiku\ndisallowedTools: Edit, Write, NotebookEdit\n---\n\nYou are given a goal/)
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
  // planner has a line out and nothing else: only the sections with something to show are drawn.
  for (const head of ['Agent', 'Model', 'Role', 'Hands to']) {
    const t = await ui.find({ type: 'Text', text: head })
    expect(t?.props).toMatchObject({ size: 'caption', dimColor: true })
  }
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
  expect(await ui.find({ type: 'Text', text: 'Hands to' })).toBeUndefined()
  await ui.press({ key: 'close' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Input', key: 'name' })).toBeUndefined()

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
/** The label drawn above a field: a small dim caption in the Box `${key}-field`, over the control itself (which has no label prop). */
const labelOf = async (ui: Mounted, key: string) => {
  const box = (await byKey(ui, `${key}-field`))!
  expect(box.props?.flexDirection).toBe('column')
  const [label, control] = kidsOf(box) as El[]
  expect(label?.type).toBe('Text')
  expect(label?.props).toMatchObject({ size: 'caption', dimColor: true })
  expect(control?.props?.key).toBe(key)
  expect(control?.props?.label).toBeUndefined()
  return textOf(label)
}

test('agent sheet: an agent of yours is one line (its name in bold, then its file) over Name, Model, Description and Prompt; Save and Delete file, no copy button', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n1')
  const line = (await byKey(ui, 'agent-line'))!
  const [name, from] = kidsOf(line) as El[]
  expect([textOf(name), name!.props?.bold]).toEqual(['planner', true])
  expect([textOf(from), from!.props?.dimColor]).toEqual(['~/.claude/agents/planner.md', true])
  expect(await value(ui, 'description')).toBe('Plans.')
  expect(await value(ui, 'prompt')).toBe('You are planner.')
  expect(await heads(ui)).toEqual(['Agent', 'Model', 'Role', 'Loops and hand-offs'])
  // The fields each have their label above them.
  for (const [key, text] of [['name', 'Name'], ['description', 'Description'], ['prompt', 'Prompt'], ['when-n1', 'Use when'], ['group', 'Group'], ['pool', 'Runs at once'], ['up', 'If stuck, hand to']] as const) expect(await labelOf(ui, key)).toBe(text)
  // The actions row: Save, Remove and Delete file; no team button (it is in none), no copy.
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
  const line = (await byKey(ui, 'agent-line'))!
  expect((kidsOf(line) as El[]).map(textOf)).toEqual(['agent-1', 'draft, not saved yet'])
  const keys = await controls(ui)
  expect(keys).toEqual(expect.arrayContaining(['save', 'remove']))
  expect(keys).not.toContain('retire')
  expect(keys).not.toContain('own-copy')
  await ui.unmount()
})

test("agent sheet: a read-only agent of the team is one line with its model and where it comes from, its description beyond the use-when line cut to 140 characters, no fields, and Make my own copy", async ($, on) => {
  const rest = 'Reruns the evaluation and audits the change against the criteria. '.repeat(6).trim()
  const files = plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'verifier', model: 'haiku', kind: 'preset', when: 'One implementer pass', group: 'verify' }] })
  files.set(`${PLUGIN}/claude/agents/verifier.md`, agentFile('verifier', `One implementer pass. ${rest}`, 'haiku'))
  const w = world(on, files)
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n3')
  const line = (await byKey(ui, 'agent-line'))!
  expect((kidsOf(line) as El[]).map(textOf)).toEqual(['verifier', "haiku · the team's agent, read-only"])
  // What the file says beyond the "use when" line: no Model or Description section, no Read-only hint.
  const said = textOf((await elements(ui)).find(e => e.type === 'Text' && textOf(e).startsWith('Reruns the evaluation')))
  expect(said).toHaveLength(140)
  expect(said).toBe(`${rest.slice(0, 139)}…`)
  for (const gone of ['name', 'model', 'description', 'prompt', 'save', 'retire']) expect(await ui.find({ key: gone })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Model' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Description' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Read-only here/ })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'own-copy' }))?.props.label).toBe('Make my own copy')
  await ui.press({ key: 'own-copy' })
  await w.clock.settle()
  // A draft copy beside it: its own name, the preset's model and description, the original untouched.
  expect(w.saved().nodes.find(n => n.agent === 'verifier-2')).toMatchObject({ kind: 'draft', model: 'haiku' })
  expect(w.saved().nodes.find(n => n.id === 'n3')).toMatchObject({ agent: 'verifier', kind: 'preset' })
  expect(await value(ui, 'name')).toBe('verifier-2')
  expect(await value(ui, 'description')).toBe(`One implementer pass. ${rest}`)
  await ui.unmount()
})

test("agent sheet: a project agent says its .claude/agents file and that it is read-only; a short description beyond the use-when line is shown whole", async ($, on) => {
  const files = plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'auditor', model: 'opus', kind: 'project' }] })
  files.set(`${PROJECT}/.claude/agents/auditor.md`, agentFile('auditor', 'Audits the billing code.', 'opus'))
  const w = world(on, files)
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n3')
  expect((kidsOf((await byKey(ui, 'agent-line'))!) as El[]).map(textOf)).toEqual(['auditor', 'opus · .claude/agents/auditor.md, read-only'])
  expect(await ui.find({ type: 'Text', text: 'Audits the billing code.' })).toBeDefined()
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

test("agent sheet: Role holds Use when, then one row of group, pool and who takes over; each choice is saved on the agent, and the current up shows even when it is not on the canvas", async ($, on) => {
  const files = plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'impl-openai', model: 'sonnet', kind: 'preset', group: 'build', pool: 3, up: 'impl-claude', when: 'Bounded tasks' }] })
  files.set(`${PLUGIN}/claude/agents/impl-openai.md`, agentFile('impl-openai', 'Bounded tasks.'))
  const w = world(on, files)
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n3')
  const row = (await byKey(ui, 'team-row'))!
  expect((kidsOf(row) as El[]).map(e => e.props?.key)).toEqual(['group-field', 'pool-field', 'up-field'])
  expect(await value(ui, 'when-n3')).toBe('Bounded tasks')
  expect(await optionsOf(ui, 'group')).toEqual([['', 'None'], ['understand', 'understand'], ['decide', 'decide'], ['council', 'council'], ['build', 'build'], ['verify', 'verify']])
  expect(await value(ui, 'group')).toBe('build')
  const pools = await optionsOf(ui, 'pool')
  expect(pools.slice(0, 3)).toEqual([['1', 'One'], ['2', 'Up to 2'], ['3', 'Up to 3']])
  expect(pools).toHaveLength(9)
  expect(await value(ui, 'pool')).toBe('3')
  // Who can take over: the agents on the canvas, and the one its seat names though it has not joined.
  expect(await optionsOf(ui, 'up')).toEqual([['', 'Nobody'], ['planner', 'planner'], ['coder', 'coder'], ['impl-claude', 'impl-claude']])
  expect(await value(ui, 'up')).toBe('impl-claude')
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

test('agent sheet: Loops and hand-offs has the work-loop button, the review-loop choice and the hand-off choice, one under another; each draws the lines it says', async ($, on) => {
  const w = world(on, twoAgents([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  await detailsOf(ui, w, 'n1')
  const row = (await byKey(ui, 'build-row'))!
  expect((kidsOf(row) as El[]).map(e => e.props?.key)).toEqual(['loop-self-row', 'loop-with-field', 'hand-to-field'])
  expect(row.props?.flexDirection).toBe('column')
  expect(await ui.find({ type: 'Text', text: 'Loops and hand-offs' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'loop-self' }))?.props.label).toBe('Add a work loop on itself')
  // Review loop with: every other agent; hand off to: not itself and not one it hands to already, the sun included.
  expect(await labelOf(ui, 'loop-with')).toBe('Review loop with')
  expect(await labelOf(ui, 'hand-to')).toBe('Hand off to')
  expect(await optionsOf(ui, 'loop-with')).toEqual([['', 'Pick an agent…'], ['n2', 'coder']])
  expect(await optionsOf(ui, 'hand-to')).toEqual([['', 'Pick an agent…'], ['hub', 'Claude Code']])
  await ui.select({ key: 'hand-to', value: 'hub' })
  await w.clock.settle()
  expect(w.saved().edges.map(e => [e.from, e.to])).toEqual([['n1', 'n2'], ['n1', 'hub']])
  await ui.select({ key: 'loop-with', value: 'n2' })
  await w.clock.settle()
  expect(w.saved().edges.map(e => [e.from, e.to])).toEqual([['n1', 'n2'], ['n1', 'hub'], ['n2', 'n1']])
  // The loop's sheet opens on it.
  expect(await ui.find({ type: 'Text', text: /^↻ loop 1 · review loop$/ })).toBeDefined()
  await detailsOf(ui, w, 'n1')
  await ui.press({ key: 'loop-self' })
  await w.clock.settle()
  expect(w.saved().edges.some(e => e.from === 'n1' && e.to === 'n1')).toBe(true)
  await detailsOf(ui, w, 'n1')
  expect((await ui.find({ type: 'Button', key: 'loop-self' }))?.props.label).toBe('Open its work loop')
  await ui.unmount()
})

test('agent sheet: Receives from, Hands to, Spent and History appear when the agent has something to show', async ($, on) => {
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
  expect(await heads(ui)).toEqual(['Agent', 'Model', 'Role', 'Loops and hand-offs', 'Receives from', 'Hands to', 'Spent', 'History'])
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
  expect(textOf(await ui.find({ type: 'Text', text: 'Claude Code' }))).toBe('Claude Code')
  expect(await ui.find({ type: 'Text', text: 'Manages' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'open-team-t-1' }))?.props.label).toBe('Council')
  expect((await ui.find({ type: 'Button', key: 'open-team-t-2' }))?.props.label).toBe('Workforce builders')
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
  expect(await ui.find({ type: 'Text', text: 'Council' })).toBeDefined()
  expect(await value(ui, 'team-name')).toBe('council')
  expect((kidsOf((await byKey(ui, 'team-kind-row'))!) as El[]).map(e => e.props?.key)).toEqual(['team-kind', 'lead'])
  expect(await optionsOf(ui, 'team-kind')).toEqual([['council', 'Council'], ['workforce', 'Workforce']])
  expect(await value(ui, 'team-kind')).toBe('council')
  // The manager: the main chat first, then everyone in the team.
  expect(await optionsOf(ui, 'lead')).toEqual([['hub', 'Managed by the main chat'], ['n1', 'Manager: planner'], ['n2', 'Manager: coder']])
  expect(await value(ui, 'lead')).toBe('hub')
  const council_says = 'Every member gets the same question at the same time, each alone; the manager combines the answers into one view.'
  expect(await ui.find({ type: 'Text', text: council_says })).toBeDefined()
  expect(await labelOf(ui, 'team-text')).toBe('For')
  expect(await ui.find({ type: 'Button', key: 'unmember-n1' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'unmember-n2' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'delete-team' })).toBeDefined()
  // Another kind: the head and the hint change, and it is saved.
  await ui.select({ key: 'team-kind', value: 'workforce' })
  await w.clock.settle()
  expect(teamOf(w).kind).toBe('workforce')
  expect(await ui.find({ type: 'Text', text: 'Workforce' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: council_says })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'The manager splits the work, the members do the parts at the same time, and the manager checks and combines them.' })).toBeDefined()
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
  expect(await ui.find({ type: 'Button', key: 'remove-many' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'A council asks them all the same question and combines the answers. A workforce splits one piece of work between them.' })).toBeDefined()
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

const bench = ['oracle-lite · decide', 'impl-openai · build', 'impl-claude · build', 'impl-hard · build', 'designer · build', 'verifier · verify', 'reviewer · verify']

test("add: the sheet is its first row, Bring in…, then the second row; Bring in lists the team's agents not on the canvas as NAME · GROUP", async ($, on) => {
  const w = world(on, plus(twoAgents(), { nodes: [{ id: 'n3', agent: 'reviewer', kind: 'preset', model: 'opus' }] }))
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  expect(await controls(ui)).toEqual(['graph', 'fit', 'add-agent', 'show-runs', 'close', 'add-blank', 'add-verifier', 'add-copy', 'bring-in', 'add-all', 'add-mine', 'import'])
  expect((await optionsOf(ui, 'bring-in')).map(o => o[1])).toEqual(['Bring in…', ...bench.slice(0, 6)])
  expect((await optionsOf(ui, 'bring-in'))[1]).toEqual(['oracle-lite', 'oracle-lite · decide'])
  expect((await ui.find({ type: 'Button', key: 'add-all' }))?.props.label).toBe('Your whole setup')
  expect((await ui.find({ type: 'Button', key: 'add-mine' }))?.props.label).toBe('Your agents')
  expect((await ui.find({ type: 'Button', key: 'import' }))?.props.label).toBe('The default team')
  await ui.unmount()
})

test('add: Bring in puts the agent beside the sun with its seat settings, closes the sheet, and the agent is no longer offered', async ($, on) => {
  const files = twoAgents()
  files.set(`${PLUGIN}/claude/agents/impl-openai.md`, agentFile('impl-openai', 'Bounded tasks.'))
  const w = world(on, files)
  const ui = await pane($, w)
  await say(ui, w, [cmd('add')])
  expect((await optionsOf(ui, 'bring-in')).map(o => o[1])).toEqual(['Bring in…', ...bench])
  await ui.select({ key: 'bring-in', value: 'impl-openai' })
  await w.clock.settle()
  const added = w.saved().nodes.find(n => n.agent === 'impl-openai')!
  expect(added).toMatchObject({ kind: 'preset', group: 'build', pool: 3, up: 'impl-claude', model: 'sonnet' })
  expect(added.when).toMatch(/^Engineer work by default/)
  const sun = w.saved().nodes.find(n => n.id === 'hub')!
  expect(Math.abs(added.x - sun.x) <= 40 && Math.abs(added.y - sun.y) <= 40).toBe(true)
  expect(w.saved().nodes.filter(n => n.agent === 'impl-openai')).toHaveLength(1)
  // The sheet is closed; asking again leaves it out.
  expect(await ui.find({ type: 'Button', key: 'add-blank' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Brought in impl-openai.' })).toBeDefined()
  await say(ui, w, [cmd('add')])
  expect((await optionsOf(ui, 'bring-in')).map(o => o[1])).toEqual(['Bring in…', ...bench.filter(b => !b.startsWith('impl-openai'))])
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
  expect(await controls(ui)).toEqual(['graph', 'fit', 'add-agent', 'show-runs', 'close', 'add-blank', 'add-verifier', 'add-copy', 'add-all', 'add-mine', 'import'])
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
  await ui.press({ key: 'pause-r1' })
  await w.clock.settle()
  expect(w.last('loop-pause')).toMatchObject(ref)
  expect(await ui.find({ type: 'Text', text: 'Paused' })).toBeDefined()
  props = await canvasProps(ui)
  expect(props.states).toEqual({ [key]: 'Stuck' })
  expect(props.active).toEqual([])

  w.state.run = { ...w.state.run, status: 'waiting', asking: 'coder', question: 'Pass the login page?' }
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

test('the toolbar: where the engine draws in pixels it has Zoom out, Zoom in, Fit, 3D view, Add agent and Runs, in that order, as words', async ($, on) => {
  const w = world(on, twoAgents())
  fine(on)
  const ui = await pane($, w)
  const tools = (await elements(ui)).find(e => e.props?.key === 'tools')!
  const buttons = kidsOf(tools).map(k => k as El)
  expect(buttons.map(b => [b.type, b.props?.key, b.props?.label])).toEqual([
    ['Button', 'zoom-out', 'Zoom out'],
    ['Button', 'zoom-in', 'Zoom in'],
    ['Button', 'fit', 'Fit'],
    ['Button', 'view-3d', '3D view'],
    ['Button', 'add-agent', 'Add agent'],
    ['Button', 'show-runs', 'Runs'],
  ])
  // The four that act on the view are quiet; Add agent and Runs open sheets and are not.
  expect(buttons.map(b => [b.props?.key, b.props?.dimColor === true])).toEqual([['zoom-out', true], ['zoom-in', true], ['fit', true], ['view-3d', true], ['add-agent', false], ['show-runs', false]])
  for (const b of buttons) expect(b.props?.plain).toBe(true)
  // The graph's name, then the toolbar: the whole control list.
  expect(await controls(ui)).toEqual(['graph', 'zoom-out', 'zoom-in', 'fit', 'view-3d', 'add-agent', 'show-runs'])
  await ui.unmount()
})

test('the toolbar presses are acts for the canvas: Fit, Zoom in, Zoom out and 3D view set the act prop, its n one more each time, and none changes the graph', async ($, on) => {
  const w = world(on, twoAgents())
  fine(on)
  const ui = await pane($, w)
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
  expect(await press('zoom-in')).toEqual({ n: 2, act: 'zoomIn' })
  expect(await press('zoom-in')).toEqual({ n: 3, act: 'zoomIn' })
  expect(await press('zoom-out')).toEqual({ n: 4, act: 'zoomOut' })
  expect(await press('view-3d')).toEqual({ n: 5, act: 'orbit' })
  expect(await press('fit')).toEqual({ n: 6, act: 'fit' })
  // An act is a view act: the saved graph is as it was, and no sheet opened.
  expect(JSON.stringify(w.saved())).toBe(before)
  expect(await ui.find({ type: 'Button', key: 'close' })).toBeUndefined()
  await ui.unmount()
})

test('Add agent and Runs open their sheets under the canvas and shrink it; pressed again they close it, and each takes the other\'s place', async ($, on) => {
  const w = world(on, twoAgents())
  const ui = await pane($, w)
  const height = async () => (await ui.find({ type: 'Client', key: CANVAS }))?.props.height
  expect(await height()).toBe(BODY_ROWS - 3)
  expect(await ui.find({ key: 'add-blank' })).toBeUndefined()
  // Add agent: the add sheet, and a canvas of half the body.
  await ui.press({ key: 'add-agent' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Add agents' })).toBeDefined()
  expect(await ui.find({ key: 'add-blank' })).toBeDefined()
  expect(await height()).toBe(Math.round(BODY_ROWS * 0.5))
  // Again: it closes.
  await ui.press({ key: 'add-agent' })
  await w.clock.settle()
  expect(await ui.find({ key: 'add-blank' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'Add agents' })).toBeUndefined()
  expect(await height()).toBe(BODY_ROWS - 3)
  // Runs: its sheet, with a hint while there is none.
  await ui.press({ key: 'show-runs' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Runs' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeDefined()
  expect(await height()).toBe(Math.round(BODY_ROWS * 0.5))
  // Add agent while Runs is open: it takes the place, it does not close it.
  await ui.press({ key: 'add-agent' })
  await w.clock.settle()
  expect(await ui.find({ key: 'add-blank' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeUndefined()
  await ui.press({ key: 'show-runs' })
  await w.clock.settle()
  expect(await ui.find({ key: 'add-blank' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeDefined()
  await ui.press({ key: 'show-runs' })
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'No runs yet. Pick a loop, open its details and press Run.' })).toBeUndefined()
  expect(await height()).toBe(BODY_ROWS - 3)
  // The Close in a sheet's head closes it too.
  await ui.press({ key: 'add-agent' })
  await w.clock.settle()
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
  expect((input.children as El[]).map(c => c.type)).toEqual(['Text', 'Input'])
  expect(textOf((input.children as El[])[0])).toBe('Name')
  expect((input.children as El[])[0]!.props).toMatchObject({ size: 'caption', dimColor: true })
  // The control keeps its key and props, and has no label of its own.
  expect((input.children as El[])[1]!.props).toMatchObject({ key: 'name', value: 'x', placeholder: 'p' })
  expect((input.children as El[])[1]!.props).not.toHaveProperty('label')
  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
  const select = field(el.Select({ key: 'model', label: 'Model', value: 'a', options, onSelect: f }))
  expect(select.props).toMatchObject({ key: 'model-field', flexDirection: 'column' })
  expect((select.children as El[]).map(c => c.type)).toEqual(['Text', 'Select'])
  expect(textOf((select.children as El[])[0])).toBe('Model')
  expect((select.children as El[])[1]!.props).toMatchObject({ key: 'model', value: 'a', options })
  expect((select.children as El[])[1]!.props).not.toHaveProperty('label')
  // No label, or an empty one: the control alone, with no Box and no caption.
  for (const bare of [el.Input({ key: 'name', value: 'x', onInput: f, onSubmit: f }), el.Input({ key: 'name', label: '', value: 'x', onInput: f, onSubmit: f })]) {
    expect(bare.type).toBe('Input')
    expect(bare.props).toMatchObject({ key: 'name', value: 'x' })
    expect(bare.children).toBeUndefined()
  }
  const plainSelect = el.Select({ key: 'model', value: 'a', options, onSelect: f })
  expect(plainSelect.type).toBe('Select')
  expect(plainSelect.props).toMatchObject({ key: 'model', value: 'a' })
})
