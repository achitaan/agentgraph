import { expect, mock, test } from 'claude-code/testing'
import type { Mounted as Drawing } from 'claude-code/testing'

import Canvas from './canvas'
import { CANVAS } from './canvas-key'
import { CELL_H, CELL_W, clash, emptyGraph, footprint, nodeAt, PLANET_R, seatRadius, seatsOf, senateOffsets, senateTiers } from './graph'
import type { Graph } from './graph'

/** The test runner's own, for the sizes the tests measure. */
declare const console: { log: (...parts: unknown[]) => void }

// The canvas's own gestures: paths drawn by clicks, details on demand, the
// overlay's buttons, fit and tidy, and the size of its tree. The world beneath
// is fake, as in register.test.tsx: files in a Map, made-up HOME and config
// paths, and bin/ccbuild.py answered in memory. With no engine version the
// canvas draws in whole cells; `fine` tells it 2.1.331, where it draws in pixels.

const HOME = '/tmp/agcanvas-home'
const CONFIG = `${HOME}/.claude`
const PROJECT = '/tmp/agcanvas-proj'
const GRAPHS = `${CONFIG}/agentgraph-panel/graphs`
const LOG = `${CONFIG}/agentgraph-panel/ui-log.txt`
const COLS = 44
const ROWS = 16
const PICK = '#dfa183'
const EDGE = '#b49e92'
const HUB_ONLY = 'the hub can only end a path'

const PANE = {
  plugin: 'agentgraph-panel',
  component: 'Pane',
  requestId: 'agentgraph',
  props: { title: 'Agent graph', isFocused: true, bodyColumns: COLS, placement: 'dock', scroll: { offset: 0, bodyRows: 26 }, view: {} },
} as const

type On = Parameters<typeof mock.clock>[0]
type Engine = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[0]
type Mounted = Drawing<'desktop', 'Pane'>
type Surface = 'desktop' | 'terminal'
/** The terminal: where the canvas draws the whole graph in cells, with no SVG under it. */
const CELLS: Surface = 'terminal'
type Path = Graph['paths'][number]

const agentFile = (name: string) => `---\nname: ${name}\ndescription: "The ${name}."\nmodel: sonnet\n---\n\nYou are ${name}.\n`
const node = (id: string, agent: string, x: number, y: number) => ({ id, agent, x, y, model: 'sonnet', kind: 'mine' })
const sun = (x: number, y: number) => ({ id: 'hub', agent: 'claude-code', x, y, model: 'inherit', kind: 'hub' })

/** A graph file and the agents' files: by default planner at (6,3), coder at (30,3), the sun at (38,10). */
function files(edges: [string, string, string][] = [], paths: Path[] = [], nodes = [node('n1', 'planner', 6, 3), node('n2', 'coder', 30, 3), sun(38, 10)]): Map<string, string> {
  const out = new Map([[`${CONFIG}/plugins/installed_plugins.json`, JSON.stringify({ version: 2, plugins: {} })]])
  for (const n of nodes) if (n.kind !== 'hub') out.set(`${CONFIG}/agents/${n.agent}.md`, agentFile(n.agent))
  const g = { ...emptyGraph('Test'), nodes, edges: edges.map(([id, from, to]) => ({ id, from, to, text: '' })), paths }
  out.set(`${GRAPHS}/test.json`, JSON.stringify(g))
  return out
}

function world(on: On, fs: Map<string, string>, fine = false) {
  const clock = mock.clock(on)
  mock.env(on, { HOME, CLAUDE_CONFIG_DIR: CONFIG })
  mock.store(on, {})
  if (fine) on('session.version', () => ({ value: { version: '2.1.331', base: '2.1.331' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: PROJECT }))
  on('session.id', () => ({ value: 'test' }))
  on('command.register', () => ({ value: { command: 'agentgraph' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.focus', () => ({ value: {} }) as never)
  const kids = (dir: string) => {
    const seen = new Map<string, 'file' | 'dir'>()
    for (const f of fs.keys()) {
      if (!f.startsWith(`${dir}/`)) continue
      const [first, ...rest] = f.slice(dir.length + 1).split('/')
      seen.set(first!, rest.length ? 'dir' : 'file')
    }
    return seen
  }
  on('fs.read', (_, e) => (fs.has(e.path) ? { value: fs.get(e.path)! } : { deny: `ENOENT: ${e.path}` }))
  on('fs.write', (_, e) => {
    fs.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: fs.has(e.path) || kids(e.path).size > 0 }))
  on('fs.list', (_, e) => {
    const seen = kids(e.path)
    if (seen.size === 0) return { deny: `ENOENT: ${e.path}` }
    return { value: [...seen].map(([name, kind]) => ({ name, kind, size: kind === 'file' ? fs.get(`${e.path}/${name}`)!.length : 0, mtimeMs: 0, isLink: false })) }
  })
  on('fs.stat', (_, e) =>
    fs.has(e.path) ? { value: { kind: 'file' as const, size: fs.get(e.path)!.length, mtimeMs: 0, isLink: false } } : kids(e.path).size ? { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } } : { deny: `ENOENT: ${e.path}` },
  )
  // ccbuild, in memory: every request is fine, and no run is ever started.
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ ok: true, flows: {}, skipped: [], notes: [] }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  const saved = () => JSON.parse(fs.get(`${GRAPHS}/test.json`) ?? 'null') as Graph
  return { clock, saved, log: () => fs.get(LOG) ?? '' }
}

/**
 * The pane, on the desktop by default, where the canvas draws only its overlay over the SVG scene it posts.
 * On the terminal (`CELLS`) it draws all of the graph itself, in cells: the drawing the look tests read.
 */
async function pane($: Engine, w: ReturnType<typeof world>, cols = COLS, rows = ROWS, surface: Surface = 'desktop'): Promise<Mounted> {
  await $.session.start({ cwd: PROJECT, surface, isInteractive: true })
  const ui = (await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: cols }, surface })) as unknown as Mounted
  await ui.resize({ columns: cols, rows, in: CANVAS })
  await w.clock.settle()
  return ui
}

/** The pane in pixels, or undefined where the engine is older and refuses such a tree. */
async function finePane($: Engine, w: ReturnType<typeof world>, cols: number, rows: number, surface: Surface = 'desktop'): Promise<Mounted | undefined> {
  try {
    return await pane($, w, cols, rows, surface)
  } catch (e) {
    expect(String(e)).toMatch(/Box prop "mono" is not allowed|must be an integer/)
    console.log('(this engine is before 2.1.331 and refuses a tree in pixels: the size is not checked here)')
    return undefined
  }
}

type El = { type?: string; props?: Record<string, unknown>; children?: unknown[] }
const kidsOf = (e: El): unknown[] => (Array.isArray(e.children) ? e.children : Array.isArray(e.props?.children) ? (e.props!.children as unknown[]) : e.props?.children !== undefined ? [e.props.children] : [])

/** The canvas as cells: what each shows and its Text props. */
function cellsOf(tree: unknown, cols: number, rows: number) {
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
  walk(tree)
  const at = (x: number, y: number) => cells.get(`${x},${y}`)
  const line = (y: number) => Array.from({ length: cols }, (_, x) => at(x, y)?.ch ?? ' ').join('')
  const planet = (name: string): [number, number] => {
    for (let y = 0; y < rows; y++) {
      const i = line(y).indexOf(name)
      if (i >= 0) return [Math.floor(i + name.length / 2 - 0.5), y - 2]
    }
    throw new Error(`no ${name} drawn`)
  }
  /** The cells drawn in a colour, in a box of cells. */
  const tinted = (color: string, x0: number, y0: number, x1: number, y1: number) => [...cells].filter(([k, c]) => {
    const [x, y] = k.split(',').map(Number) as [number, number]
    return x >= x0 && x < x1 && y >= y0 && y < y1 && c.props.color === color && c.ch.trim() !== ''
  }).length
  // The status line, without the canvas's own buttons at its right end (as 0.7.3 read it).
  return { at, line, planet, tinted, status: () => line(rows - 1).slice(0, cols - 7).replace(/ *− \+ *$/, '').trim() }
}
const picture = async (ui: Mounted, cols = COLS, rows = ROWS) => cellsOf(await ui.drawn({ in: CANVAS }), cols, rows)

/**
 * The status line where it is drawn: in the bottom row of cells, or, where the desktop draws the scene, in the scene,
 * in the canvas's own small type.
 */
const statusOf = async (ui: Mounted) => {
  const cells = (await picture(ui)).status()
  if (cells !== '') return cells
  const svg = (await sceneOf(ui))?.source ?? ''
  const said = /<text class="st"[^>]*>([^<]*)<\/text>/.exec(svg)?.[1] ?? ''
  return said.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}
const click = async (ui: Mounted, x: number, y: number, more: { alt?: true } = {}) => {
  await ui.pointer({ type: 'down', x, y, button: 'left', ...more, in: CANVAS })
  await ui.pointer({ type: 'up', x, y, button: 'left', ...more, in: CANVAS })
}
const named = async (ui: Mounted) => (await ui.find({ type: 'Input', key: 'name' }))?.props.value
const edgesOf = (g: Graph) => g.edges.map(e => `${e.from}>${e.to}`).sort()
const pathsOf = (g: Graph) => g.paths.map(p => p.nodes.join('>'))

// ---------------------------------------------------------------- paths, drawn by clicks

test('a path: a click on planner, one on coder, and Enter save it in one batch, with the line it needs', async ($, on) => {
  const w = world(on, files())
  const ui = await pane($, w)
  await click(ui, 6, 3)
  expect((await picture(ui)).status()).toBe('planner → …  c cancels')
  await click(ui, 30, 3)
  expect((await picture(ui)).status()).toBe('planner → coder → …  Enter saves')
  // The details open on request; asking leaves the path being drawn as it was.
  await ui.key({ key: 'i', in: CANVAS })
  await w.clock.settle()
  expect((await picture(ui)).status()).toBe('planner → coder → …  Enter saves')
  expect(await named(ui)).toBe('coder')
  // The step not yet a line is drawn dashed, in the accent, as it will be.
  expect((await picture(ui)).line(4).slice(9, 28)).toMatch(/^[┄ ]*┄[┄ ]*$/)
  await ui.key({ key: 'return', in: CANVAS })
  await w.clock.settle()
  const g = w.saved()
  expect(edgesOf(g)).toEqual(['n1>n2'])
  expect(pathsOf(g)).toEqual(['n1>n2'])
  expect(g.paths[0]).toMatchObject({ name: '', text: '', command: '' })
  expect(g.paths[0]!.id).toMatch(/^p-[a-z0-9]+-\d+$/)
  // Each click on an agent opens its details, as the original's inspector; i asks again.
  const log = w.log()
  expect(log).toMatch(/op 1 cmd details taken/)
  expect(log).toMatch(/op 2 cmd details taken/)
  expect(log).toMatch(/op 3 cmd details taken/)
  expect(log).toMatch(/op 4 batch applied/)
  expect(log).not.toMatch(/op 5 /)
  const pic = await picture(ui)
  expect(pic.status()).toBe('saved planner → coder')
  // The path picked: its line in the accent.
  expect(pic.tinted(PICK, 9, 3, 29, 5)).toBeGreaterThan(10)
  await ui.unmount()
})

test('a path: Backspace takes the last step back, a click on the newest step saves, and the sun ends a path at once', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  // The sun cannot start one.
  await click(ui, 38, 10)
  expect((await picture(ui)).status()).toBe(HUB_ONLY)
  await click(ui, 6, 3)
  await click(ui, 30, 3)
  await ui.key({ key: 'backspace', in: CANVAS })
  expect((await picture(ui)).status()).toBe('planner → …  c cancels')
  await ui.key({ key: 'i', in: CANVAS })
  await w.clock.settle()
  expect(await named(ui)).toBe('planner')
  await click(ui, 30, 3)
  // The newest step clicked again saves: the line was there, so the batch is the path alone.
  await click(ui, 30, 3)
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2'])
  expect(pathsOf(w.saved())).toEqual(['n1>n2'])
  // From coder to the sun: the sun's click saves at once.
  await click(ui, 30, 3)
  await click(ui, 38, 10)
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n2', 'n2>hub'])
  expect(pathsOf(w.saved())).toEqual(['n1>n2', 'n2>hub'])
  expect((await picture(ui)).status()).toBe('saved coder → Claude Code')
  // c starts one from the agent picked, and c again puts it away; a click on empty canvas does too, and drops the pick.
  await ui.key({ key: 'c', in: CANVAS })
  expect((await picture(ui)).status()).toBe('pick an agent to start a path')
  await click(ui, 6, 3)
  await ui.key({ key: 'c', in: CANVAS })
  expect((await picture(ui)).status()).toBe('')
  await ui.key({ key: 'c', in: CANVAS })
  expect((await picture(ui)).status()).toBe('planner → …  c cancels')
  await click(ui, 20, 12)
  expect((await picture(ui)).status()).toBe('')
  expect(await named(ui)).toBeUndefined()
  expect(w.saved().paths).toHaveLength(2)
  await ui.unmount()
})

test('a double-click on a planet, or the l key, makes a loop on it: its line back to itself and the path of it twice', async ($, on) => {
  const w = world(on, files())
  const ui = await pane($, w)
  await click(ui, 6, 3)
  await click(ui, 6, 3)
  await w.clock.settle()
  expect(edgesOf(w.saved())).toEqual(['n1>n1'])
  expect(pathsOf(w.saved())).toEqual(['n1>n1'])
  // The first click opened planner's details; the second made the loop.
  expect(w.log()).toMatch(/op 1 cmd details taken/)
  expect(w.log()).toMatch(/op 2 batch applied/)
  expect((await picture(ui)).status()).toBe('loop on planner: i sets its check')
  // Its badge, by the ring, above the planet.
  expect((await picture(ui)).line(2)).toContain('↻ 1')
  await click(ui, 30, 3)
  await ui.key({ key: 'l', in: CANVAS })
  await w.clock.settle()
  expect(pathsOf(w.saved())).toEqual(['n1>n1', 'n2>n2'])
  // The sun takes none.
  await click(ui, 38, 10)
  await ui.key({ key: 'l', in: CANVAS })
  expect((await picture(ui)).status()).toBe(HUB_ONLY)
  await ui.unmount()
})

test('a click on a line picks the drawn path it is on; with Alt, the line alone; and the pointer over it lights the whole path', async ($, on) => {
  const path: Path = { id: 'p1', name: '', text: '', nodes: ['n1', 'n2', 'hub'], command: '' }
  const w = world(on, files([['e1', 'n1', 'n2'], ['e2', 'n2', 'hub']], [path]))
  const ui = await pane($, w)
  // coder → the sun runs down and right from coder: its glyphs are in this box.
  const second = (pic: Awaited<ReturnType<typeof picture>>) => [pic.tinted(PICK, 31, 5, 38, 10), pic.tinted(EDGE, 31, 5, 38, 10)]
  expect(second(await picture(ui))[0]).toBe(0)
  await ui.pointer({ type: 'move', x: 18, y: 4, in: CANVAS })
  expect(second(await picture(ui))[0]).toBeGreaterThan(0)
  await ui.pointer({ type: 'leave', x: 18, y: 4, in: CANVAS })
  expect(second(await picture(ui))[0]).toBe(0)
  await click(ui, 18, 4)
  let pic = await picture(ui)
  expect(second(pic)[0]).toBeGreaterThan(0)
  expect(pic.tinted(PICK, 9, 3, 29, 5)).toBeGreaterThan(10)
  await click(ui, 18, 4, { alt: true })
  pic = await picture(ui)
  expect(second(pic)).toEqual([0, second(pic)[1]])
  expect(second(pic)[1]).toBeGreaterThan(0)
  expect(pic.tinted(PICK, 9, 3, 29, 5)).toBeGreaterThan(10)
  await ui.unmount()
})

// ---------------------------------------------------------------- details on demand

test('details: a right-click, the i key, or a press held still picks what is under it and asks for its details', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  await ui.pointer({ type: 'down', x: 6, y: 3, button: 'right', in: CANVAS })
  await ui.pointer({ type: 'up', x: 6, y: 3, button: 'right', in: CANVAS })
  await w.clock.settle()
  expect(w.log()).toMatch(/op 1 cmd details taken/)
  expect(await named(ui)).toBe('planner')
  // Nothing was moved or connected, and no path was started.
  expect(edgesOf(w.saved())).toEqual(['n1>n2'])
  expect((await picture(ui)).status()).toBe('')
  // A click on coder opens its details; so does the i key, with coder picked.
  await click(ui, 30, 3)
  await w.clock.settle()
  expect(w.log()).toMatch(/op 2 cmd details taken/)
  await ui.key({ key: 'c', in: CANVAS })
  await ui.key({ key: 'i', in: CANVAS })
  await w.clock.settle()
  expect(w.log()).toMatch(/op 3 cmd details taken/)
  // A press held still for 600 ms; its release does nothing more.
  await ui.pointer({ type: 'down', x: 6, y: 3, button: 'left', in: CANVAS })
  await ui.advance(700)
  await ui.pointer({ type: 'up', x: 6, y: 3, button: 'left', in: CANVAS })
  await w.clock.settle()
  expect(w.log()).toMatch(/op 4 cmd details taken/)
  expect(w.log()).not.toMatch(/op 5 /)
  expect(await named(ui)).toBe('planner')
  expect((await picture(ui)).status()).toBe('')
  // A right-click on empty canvas pans, and asks for nothing.
  await ui.pointer({ type: 'down', x: 20, y: 12, button: 'right', in: CANVAS })
  await ui.pointer({ type: 'up', x: 20, y: 12, button: 'right', in: CANVAS })
  await w.clock.settle()
  expect(w.log()).not.toMatch(/op 5 /)
  await ui.unmount()
})

// ---------------------------------------------------------------- the overlay and the view

test('the overlay: + asks for an agent, ≡ for the runs, ⌖ and f fit the graph in the view; no pane header is drawn', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  let pic = await picture(ui)
  expect(pic.line(ROWS - 1).slice(COLS - 7)).toBe(' ◌ ⌖ ≡ ')
  await click(ui, COLS - 6, ROWS - 1)
  await click(ui, COLS - 2, ROWS - 1)
  await w.clock.settle()
  expect(w.log()).toMatch(/op 1 cmd add taken/)
  expect(w.log()).toMatch(/op 2 cmd runs taken/)
  // Fitted: the view centred on the graph.
  await ui.key({ key: 'f', in: CANVAS })
  const fitted = (await picture(ui)).planet('coder')
  for (let i = 0; i < 2; i++) await ui.key({ key: 'right', in: CANVAS })
  pic = await picture(ui)
  expect(pic.planet('coder')).not.toEqual(fitted)
  await click(ui, COLS - 4, ROWS - 1)
  expect((await picture(ui)).planet('coder')).toEqual(fitted)
  // Nothing in the canvas is a Button: the overlay is drawn, and hit by the canvas.
  expect(await ui.find({ type: 'Button', in: CANVAS })).toBeUndefined()
  // A double-click on the overlay's row adds no agent.
  await click(ui, 20, ROWS - 1)
  await click(ui, 20, ROWS - 1)
  await w.clock.settle()
  expect(w.saved().nodes).toHaveLength(3)
  await ui.unmount()
})

test('the overlay: the attention chip is the one thing in it to press, and it asks for the runs', async () => {
  const g = JSON.parse(files([['e1', 'n1', 'n2']]).get(`${GRAPHS}/test.json`)!) as Graph
  const props = { graph: g, ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: false, activity: { working: 0, attention: 2, spent: 0, limit: 0 } }
  const c = canvasOn(props)
  expect(cellsOf(c.draw(), COLS, ROWS).line(0).trim()).toBe('! 2')
  // Pressed on the chip: a request for the runs. Elsewhere on the row: nothing.
  c.tap({ x: 8.5, y: 0.5 })
  c.draw()
  await wait(0)
  expect(opsSent(c)).not.toContain('"cmd":"runs"')
  c.tap({ x: 2.5, y: 0.5 })
  c.draw()
  await wait(0)
  expect(opsSent(c)).toContain('"cmd":"runs"')
})

test('tidy: r lays the agents out in columns by their depth from the first, the sun last, in one move', async ($, on) => {
  const nodes = [node('n1', 'planner', 30, 9), node('n2', 'coder', 6, 3), node('n3', 'reviewer', 20, 12), sun(8, 10)]
  const w = world(on, files([['e1', 'n1', 'n2'], ['e2', 'n2', 'n3'], ['e3', 'n3', 'hub'], ['e4', 'n1', 'n1']], [], nodes))
  const ui = await pane($, w, 80, 24)
  await ui.key({ key: 'r', in: CANVAS })
  await w.clock.settle()
  const g = w.saved()
  const at = (id: string) => g.nodes.find(n => n.id === id)!
  expect(at('n1').x).toBeLessThan(at('n2').x)
  expect(at('n2').x).toBeLessThan(at('n3').x)
  expect(at('n3').x).toBeLessThan(at('hub').x)
  expect(new Set(['n1', 'n2', 'n3', 'hub'].map(id => at(id).y)).size).toBe(1)
  // None overlaps another.
  const fs = g.nodes.map(footprint)
  for (let i = 0; i < fs.length; i++)
    for (let j = i + 1; j < fs.length; j++) {
      const [a, b] = [fs[i]!, fs[j]!]
      expect([i, j, a.x1 <= b.x0 || b.x1 <= a.x0 || a.y1 <= b.y0 || b.y1 <= a.y0]).toEqual([i, j, true])
    }
  expect(w.log()).toMatch(/op 1 move/)
  expect(w.log()).not.toMatch(/op 2 /)
  // And u puts it back.
  await ui.key({ key: 'u', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.find(n => n.id === 'n1')).toMatchObject({ x: 30, y: 9 })
  await ui.unmount()
})

test('a sheet opening shrinks the canvas: the planets stay where they were, and the picked one stays whole in view', async ($, on) => {
  const nodes = [node('n1', 'planner', 6, 3), node('n2', 'coder', 30, 3), node('n3', 'reviewer', 6, 15), sun(38, 10)]
  const w = world(on, files([['e1', 'n1', 'n2']], [], nodes))
  const ui = await pane($, w, COLS, 26)
  const shrink = async (rows: number) => {
    await ui.resize({ columns: COLS, rows, in: CANVAS })
    await w.clock.settle()
    return picture(ui, COLS, rows)
  }
  const tall = await picture(ui, COLS, 26)
  const planner = tall.planet('planner')
  const coder = tall.planet('coder')
  await click(ui, ...planner)
  await w.clock.settle()
  // Half the height, as when a sheet opens under it: nothing moves.
  const half = await shrink(13)
  expect(half.planet('planner')).toEqual(planner)
  expect(half.planet('coder')).toEqual(coder)
  // And back: still nothing moves.
  const back = await shrink(26)
  expect(back.planet('planner')).toEqual(planner)
  // The picked one low down: the view pans the least that keeps it whole, and only up.
  const reviewer = back.planet('reviewer')
  await click(ui, ...reviewer)
  await w.clock.settle()
  const low = await shrink(13)
  const [rx, ry] = low.planet('reviewer')
  expect(rx).toBe(reviewer[0])
  expect(ry).toBeLessThan(reviewer[1])
  expect(ry + 5).toBeLessThanOrEqual(12)
  await ui.unmount()
})

// ---------------------------------------------------------------- the overlay's numbers, from the props

/** The canvas drawn once on its own, with a surface of its own: for the props the hooks module does not hand over yet. */
function drawOnce(props: Record<string, unknown>, cols = COLS, rows = ROWS) {
  const posted: unknown[] = []
  const surface = {
    columns: cols,
    rows,
    state: undefined as unknown,
    elements: { Box: 'Box', Text: 'Text', Button: 'Button' },
    setState(s: unknown) {
      this.state = s
    },
    every() {},
    onPointer() {},
    onKey() {},
    post: (d: unknown) => void posted.push(d),
    isWindowFocused: true,
  }
  const run = () => (Canvas as unknown as (p: unknown, s: unknown) => unknown)(props, surface)
  run()
  return { tree: run(), posted }
}

test('an agent a run waits on gets a small dot on its rim, as in the original; none for the rest or for a bad prop', () => {
  const g = JSON.parse(files([['e1', 'n1', 'n2']]).get(`${GRAPHS}/test.json`)!) as Graph
  const base = { graph: g, ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true }
  // Each dot is a few plain boxes about one centre: count the centres.
  const dots = (tree: unknown) => {
    const at = new Set<string>()
    const walk = (x: unknown) => {
      if (x === null || typeof x !== 'object') return
      const e = x as El
      const p = e.props ?? {}
      if (e.type === 'Box' && p.backgroundColor === '#e8957f') at.add(`${Math.round(((p.left as number) + (p.width as number) / 2) * 10)},${Math.round(((p.top as number) + (p.height as number) / 2) * 10)}`)
      for (const k of kidsOf(e)) walk(k)
    }
    walk(tree)
    return at.size
  }
  expect(dots(drawOnce(base).tree)).toBe(0)
  expect(dots(drawOnce({ ...base, waiting: ['n1'] }).tree)).toBe(1)
  expect(dots(drawOnce({ ...base, waiting: ['n1', 'n2'] }).tree)).toBe(2)
  expect(dots(drawOnce({ ...base, waiting: 'n1' }).tree)).toBe(0)
  expect(dots(drawOnce({ ...base, waiting: [7, 'gone'] }).tree)).toBe(0)
})

test('markers: a planet out of view at any edge has a marker there, and never on row 0, which is the top of the pane', () => {
  // Planets above, left of, right of and below the view, and two whose marker would land on row 0: each is marked, none on row 0.
  const g = { ...emptyGraph('Test'), nodes: [node('n1', 'above', 20, -30), node('n2', 'left', -30, 8), node('n3', 'right', 200, 8), node('n4', 'below', 20, 200), node('n5', 'edge', 200, 0), sun(21, 8)] }
  const base = { graph: g, ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: false }
  const pic = cellsOf(drawOnce(base).tree, COLS, ROWS)
  const marks = ['▴', '◂', '▸', '▾']
  const found: [string, number, number][] = []
  for (let y = 0; y < ROWS; y++) for (let x = 0; x < COLS; x++) if (marks.includes(pic.at(x, y)?.ch ?? '')) found.push([pic.at(x, y)!.ch, x, y])
  expect(found.map(f => f[0]).sort()).toEqual(['▴', '▾', '▸', '▸', '◂'].sort())
  for (const [, , y] of found) expect(y).toBeGreaterThanOrEqual(1)
  expect(pic.line(0).trim()).toBe('')
  // The one above would have sat at row 0, and so would the one at the right edge on row 0: both are on row 1 instead.
  expect(found.some(([m, , y]) => m === '▴' && y === 1)).toBe(true)
  expect(found.filter(([m, x]) => m === '▸' && x === COLS - 1).map(f => f[2]).sort()).toEqual([1, 8])
})

test('the overlay: what is at work, what waits on you, and what it has cost, from the props', () => {
  const g = JSON.parse(files([['e1', 'n1', 'n2']]).get(`${GRAPHS}/test.json`)!) as Graph
  const base = { graph: g, ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: false }
  let pic = cellsOf(drawOnce(base).tree, COLS, ROWS)
  expect(pic.line(0).trim()).toBe('')
  const props = { ...base, activity: { working: 2, attention: 1, spent: 6.88, limit: 10 }, cost: { n1: 0.61 }, states: {} }
  pic = cellsOf(drawOnce(props).tree, COLS, ROWS)
  expect(pic.line(0)).toMatch(/^ ● 2 working  ! 1 .*\$6\.88 \/ \$10 $/)
  expect(pic.line(1).trim()).toMatch(/^▔+$/)
  expect(pic.line(5)).toContain('planner · $0.61')
  // No limit: the spend alone, and no bar.
  pic = cellsOf(drawOnce({ ...props, activity: { working: 0, attention: 0, spent: 1.5, limit: 0 } }).tree, COLS, ROWS)
  expect(pic.line(0).trim()).toBe('$1.50')
  expect(pic.line(1).trim()).toBe('')
  // Malformed props are read as none.
  pic = cellsOf(drawOnce({ ...base, activity: 'lots', cost: [1], active: 3, states: null }).tree, COLS, ROWS)
  expect(pic.line(0).trim()).toBe('')
})

test("what the session does: a busy agent's newest tool call is its zone's sign in its planet; the sun's is a chip with the calls before; tokens and the version are not drawn here", () => {
  const g = JSON.parse(files([['e1', 'n1', 'n2']]).get(`${GRAPHS}/test.json`)!) as Graph
  const base = { graph: g, ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true }
  const walk = (tree: unknown, f: (e: El) => void) => {
    const go = (x: unknown) => {
      if (x === null || typeof x !== 'object') return
      f(x as El)
      for (const k of kidsOf(x as El)) go(k)
    }
    go(tree)
  }
  const inked = (tree: unknown, c: string) => {
    let n = 0
    walk(tree, e => void (e.type === 'Box' && e.props?.backgroundColor === c && n++))
    return n
  }
  const words = (tree: unknown) => {
    const out: string[] = []
    walk(tree, e => void (e.type === 'Text' && typeof e.props?.children === 'string' && out.push(e.props.children)))
    walk(tree, e => void (e.type === 'Text' && Array.isArray(e.children) && out.push(...e.children.filter((c): c is string => typeof c === 'string'))))
    return out.join('|')
  }
  const live = {
    n1: { zone: 'files', verb: 'editing', target: 'x.ts', status: 'running', recent: [] },
    hub: { zone: 'terminal', verb: 'running', target: 'npm test', status: 'completed', recent: [{ zone: 'search', status: 'completed' }, { zone: 'files', status: 'error' }] },
  }
  // 24 rows, so the sun's trail has room under it. The sun's core is in the same light ink: count beyond what an idle canvas has.
  const idle = inked(drawOnce(base, COLS, 24).tree, '#fff1e5')
  // Busy: the sign's pixels in the busy ink, about twenty runs, in place of the middle dot.
  const busy = drawOnce({ ...base, running: ['n1'], live }, COLS, 24).tree
  const ink = inked(busy, '#fff1e5') - idle
  expect(ink).toBeGreaterThan(8)
  expect(ink).toBeLessThan(40)
  // Not busy, the same props draw no sign: a sign is for an agent at work.
  expect(inked(drawOnce({ ...base, live }, COLS, 24).tree, '#fff1e5')).toBe(idle)
  // The sun's chip: the verb in its zone's colour and what it is on; a ring for each call before, the failed one in red.
  expect(words(busy)).toContain('running')
  expect(words(busy)).toContain(' npm test')
  expect(inked(busy, '#a2abd6')).toBeGreaterThan(5)
  expect(inked(busy, '#9bbdd3f2')).toBeGreaterThan(0)
  expect(inked(busy, '#ed9583c7')).toBeGreaterThan(0)
  // In whole cells: the chip is a line of text with the zone's sign, and no pixels.
  const cells = cellsOf(drawOnce({ ...base, fine: false, running: ['n1'], live }).tree, COLS, ROWS)
  expect(Array.from({ length: ROWS }, (_, y) => cells.line(y)).join('\n')).toContain('› running npm test')
  // A busy planet's model line is its sign and verb.
  expect(Array.from({ length: ROWS }, (_, y) => cells.line(y)).join('\n')).toContain('≡ editing')
  // Bad props are read as none.
  for (const bad of ['x', [1], { n1: { zone: 'nowhere' } }, { hub: { zone: 7 } }]) expect(words(drawOnce({ ...base, running: ['n1'], live: bad }).tree)).not.toContain('running')
  // The top right is money only: the tokens and the version are in the panel's header.
  let pic = cellsOf(drawOnce({ ...base, fine: false, activity: { working: 0, attention: 0, spent: 4.12, limit: 0, tokensIn: 12500, tokensOut: 74200 } }).tree, COLS, ROWS)
  expect(pic.line(0).trim()).toBe('$4.12')
  const pixels = words(drawOnce({ ...base, fine: true, activity: { working: 0, attention: 0, spent: 4.12, limit: 0, tokensIn: 12500, tokensOut: 74200 } }).tree)
  expect(pixels).toContain('$4.12')
  expect(pixels).not.toMatch(/↑|↓|\bv\d+\.\d+\.\d+/)
  pic = cellsOf(drawOnce({ ...base, fine: false, activity: { working: 0, attention: 0, spent: 0, limit: 0, tokensIn: 950, tokensOut: 1200000 } }).tree, COLS, ROWS)
  expect(pic.line(0).trim()).toBe('')
})

// ---------------------------------------------------------------- the size of the tree

test('the tree stays under its bound: 12 agents, 20 lines, two loops and a loop on one agent at 120 by 32, with a path drawn and one picked', async ($, on) => {
  const names = ['planner', 'coder', 'reviewer', 'tester', 'writer', 'designer', 'researcher', 'debugger', 'deployer', 'auditor', 'analyst', 'scout']
  const nodes = [...names.map((a, i) => ({ ...node(`n${i}`, a, 8 + (i % 4) * 28, 3 + Math.floor(i / 4) * 9), model: ['opus', 'sonnet', 'haiku'][i % 3]! })), sun(50, 26)]
  const pairs = [[0, 1], [1, 0], [5, 6], [6, 10], [10, 5], [11, 11], [1, 2], [2, 3], [0, 4], [4, 5], [2, 6], [3, 7], [7, 11], [8, 9], [4, 8], [9, 10], [10, 11], [6, 7]]
  const edges: [string, string, string][] = pairs.map(([a, b], i) => [`e${i}`, `n${a}`, `n${b}`])
  edges.push(['e18', 'n3', 'hub'], ['e19', 'n11', 'hub'])
  const w = world(on, files(edges, [], nodes), true)
  const ui = await finePane($, w, 120, 32)
  if (!ui) return
  const size = async () => JSON.stringify(await ui.drawn({ in: CANVAS })).length
  const sizes: number[] = [await size()]
  // A path being drawn, the pointer on the next agent.
  await ui.pointer({ type: 'down', x: 8, y: 3, fine: { x: 8.5, y: 4 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'up', x: 8, y: 3, fine: { x: 8.5, y: 4 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 36, y: 3, fine: { x: 36.5, y: 4 }, in: CANVAS })
  sizes.push(await size())
  await ui.pointer({ type: 'down', x: 36, y: 3, fine: { x: 36.5, y: 4 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'up', x: 36, y: 3, fine: { x: 36.5, y: 4 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'move', x: 64, y: 3, fine: { x: 64.5, y: 4 }, in: CANVAS })
  sizes.push(await size())
  // Saved, and picked.
  await ui.key({ key: 'return', in: CANVAS })
  await w.clock.settle()
  expect(pathsOf(w.saved())).toEqual(['n0>n1'])
  sizes.push(await size())
  console.log(`12 agents, 20 lines, 120 by 32: ${sizes.join(', ')} characters (still, a path drawn, its second step, a path picked)`)
  for (const s of sizes) expect(s).toBeLessThan(90000)
  expect((await picture(ui, 120, 32)).status()).not.toMatch(/too busy/)
  await ui.unmount()
})

// ---------------------------------------------------------------- 3D, as the original's orbit view

/** The runner's own timer: the morph between 2D and 3D runs on the real clock, as the pane's does. */
declare const setTimeout: (f: () => void, ms: number) => unknown
const wait = (ms: number) => new Promise<void>(r => void setTimeout(r, ms))
const MORPH = 800

/** Where a name is drawn, in cells with their fractions: the middle of its row. */
function labelAt(tree: unknown, name: string): { x: number; y: number } {
  let out: { x: number; y: number } | undefined
  const walk = (n: unknown) => {
    if (out || n === null || typeof n !== 'object') return
    const e = n as El
    if (e.type === 'Box' && typeof e.props?.top === 'number' && typeof e.props.left === 'number') {
      const t = kidsOf(e).find(k => (k as El)?.type === 'Text') as El | undefined
      const text = t ? kidsOf(t).filter(k => typeof k === 'string').join('') : ''
      if (text.trim() === name) {
        out = { x: (e.props.left as number) + text.length / 2, y: (e.props.top as number) + 0.5 }
        return
      }
    }
    for (const k of kidsOf(e)) walk(k)
  }
  walk(tree)
  if (!out) throw new Error(`no ${name} drawn`)
  return out
}
const at3 = async (ui: Mounted, name: string) => labelAt(await ui.drawn({ in: CANVAS }), name)
const tap = async (ui: Mounted, p: { x: number; y: number }) => {
  const c = { x: Math.floor(p.x), y: Math.floor(p.y), fine: p, button: 'left' as const, in: CANVAS }
  await ui.pointer({ type: 'down', ...c })
  await ui.pointer({ type: 'up', ...c })
}

test('3D: D turns the graph into rings round the sun and back; a drag turns the view, and nothing there moves an agent or edits the graph', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]), true)
  const ui = await finePane($, w, COLS, ROWS, CELLS)
  if (!ui) return
  const nodes = JSON.stringify(w.saved().nodes)
  const flat = await at3(ui, 'coder')
  await ui.key({ key: 'd', in: CANVAS })
  expect((await picture(ui)).status()).toBe('3D: drag to turn it · D for 2D')
  await wait(MORPH)
  await ui.advance(200)
  const round = await at3(ui, 'coder')
  expect(round).not.toEqual(flat)
  // A drag on the sky turns the view by it, and the turning rests a while after.
  const sky = { x: 1.5, y: 0.5 }
  await ui.pointer({ type: 'down', x: 1, y: 0, fine: sky, button: 'left', in: CANVAS })
  for (const dx of [3, 6, 9, 12]) await ui.pointer({ type: 'move', x: 1 + dx, y: 0, fine: { x: sky.x + dx, y: sky.y }, in: CANVAS })
  await ui.pointer({ type: 'up', x: 13, y: 0, fine: { x: sky.x + 12, y: sky.y }, button: 'left', in: CANVAS })
  await ui.advance(200)
  const turned = await at3(ui, 'coder')
  expect(Math.hypot(turned.x - round.x, turned.y - round.y)).toBeGreaterThan(1)
  await ui.advance(500)
  expect(await at3(ui, 'coder')).toEqual(turned)
  // A click on a planet where it is drawn picks it; i asks for its details.
  await tap(ui, turned)
  await ui.key({ key: 'i', in: CANVAS })
  await w.clock.settle()
  expect(await named(ui)).toBe('coder')
  // Changing things is for 2D: n, Delete and a double-click say so, and change nothing.
  for (const key of ['n', 'delete', 'l']) {
    await ui.key({ key, in: CANVAS })
    expect((await picture(ui)).status()).toBe('3D is for looking: press D to change things in 2D.'.slice(0, COLS - 9).trim())
  }
  await tap(ui, { x: 20.5, y: 13.5 })
  await tap(ui, { x: 20.5, y: 13.5 })
  await ui.advance(1600)
  await w.clock.advance(1600)
  expect(w.saved().nodes).toHaveLength(3)
  expect(JSON.stringify(w.saved().nodes)).toBe(nodes)
  expect(edgesOf(w.saved())).toEqual(['n1>n2'])
  expect(w.log()).not.toMatch(/op \d+ (move|add|del|edge|connect)/)
  // D again: back where they were.
  await ui.key({ key: 'd', in: CANVAS })
  await wait(MORPH)
  await ui.advance(200)
  expect(await at3(ui, 'coder')).toEqual(flat)
  await ui.unmount()
})

test('3D: its button is first in the overlay, lit while 3D is on, each button says what it does under the pointer; whole cells have no 3D', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]), true)
  const ui = await finePane($, w, COLS, ROWS)
  if (!ui) return
  const hover = async (x: number) => {
    await ui.pointer({ type: 'move', x, y: ROWS - 1, fine: { x: x + 0.5, y: ROWS - 0.5 }, in: CANVAS })
    return statusOf(ui)
  }
  expect(await hover(COLS - 8)).toBe('3D view · D')
  expect(await hover(COLS - 6)).toBe('add an agent · N')
  expect(await hover(COLS - 4)).toBe('fit the graph · F')
  await ui.pointer({ type: 'leave', x: COLS - 4, y: ROWS - 1, in: CANVAS })
  await tap(ui, { x: COLS - 7.5, y: ROWS - 0.5 })
  expect(await statusOf(ui)).toBe('3D: drag to turn it · D for 2D')
  await wait(MORPH)
  await ui.advance(200)
  expect(await hover(COLS - 8)).toBe('2D view · D')
  expect(await hover(COLS - 6)).toBe('add an agent (in 2D) · N')
  expect(await hover(COLS - 4)).toBe('face the front · F')
  await ui.unmount()
})

test('the six controls on the desktop: − + 3D ◌ ⌖ ≡ in the canvas\'s bottom-right corner, each named under the pointer, each pressed by a click and by its key', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]), true)
  const ui = await finePane($, w, COLS, ROWS)
  if (!ui) return
  // Drawn by the canvas, in its own cells, two apart at the end of its bottom row: no Button anywhere in it.
  const row = (await picture(ui)).line(ROWS - 1)
  expect([row[COLS - 12], row[COLS - 10], row[COLS - 6], row[COLS - 4], row[COLS - 2]]).toEqual(['−', '+', '◌', '⌖', '≡'])
  expect(await ui.find({ type: 'Button', in: CANVAS })).toBeUndefined()
  const hover = async (x: number) => {
    await ui.pointer({ type: 'move', x, y: ROWS - 1, fine: { x: x + 0.5, y: ROWS - 0.5 }, in: CANVAS })
    return statusOf(ui)
  }
  expect(await hover(COLS - 12)).toBe('zoom out · -')
  expect(await hover(COLS - 10)).toBe('zoom in · +')
  expect(await hover(COLS - 8)).toBe('3D view · D')
  expect(await hover(COLS - 6)).toBe('add an agent · N')
  expect(await hover(COLS - 4)).toBe('fit the graph · F')
  expect(await hover(COLS - 2)).toBe('runs')
  await ui.pointer({ type: 'leave', x: COLS - 2, y: ROWS - 1, in: CANVAS })
  // − and + zoom about the middle, and say by how much; so do the - and + keys.
  const zoom = async () => Number(/^zoom (\d+)% · F to fit$/.exec(await statusOf(ui))?.[1] ?? NaN)
  await tap(ui, { x: COLS - 11.5, y: ROWS - 0.5 })
  const out = await zoom()
  expect(out).toBeGreaterThan(0)
  await tap(ui, { x: COLS - 9.5, y: ROWS - 0.5 })
  expect(await zoom()).toBeGreaterThan(out)
  await ui.key({ key: '-', in: CANVAS })
  expect(await zoom()).toBe(out)
  await ui.key({ key: '+', in: CANVAS })
  expect(await zoom()).toBeGreaterThan(out)
  // ⌖ fits the graph, and F does: the zoom is the fit's again, and the line says nothing.
  await tap(ui, { x: COLS - 3.5, y: ROWS - 0.5 })
  expect(await statusOf(ui)).toBe('')
  await ui.key({ key: '+', in: CANVAS })
  await ui.key({ key: 'f', in: CANVAS })
  expect(await statusOf(ui)).toBe('')
  // ◌ asks for an agent and ≡ for the runs; N adds one at once.
  await tap(ui, { x: COLS - 5.5, y: ROWS - 0.5 })
  await tap(ui, { x: COLS - 1.5, y: ROWS - 0.5 })
  await w.clock.settle()
  expect(w.log()).toMatch(/cmd add taken/)
  expect(w.log()).toMatch(/cmd runs taken/)
  await ui.key({ key: 'n', in: CANVAS })
  await w.clock.settle()
  expect(w.saved().nodes.some(n => n.agent === 'agent-1' && n.kind === 'draft')).toBe(true)
  // The 3D button, and D, turn the view to 3D and back.
  await tap(ui, { x: COLS - 7.5, y: ROWS - 0.5 })
  expect(await statusOf(ui)).toBe('3D: drag to turn it · D for 2D')
  await wait(MORPH)
  await ui.advance(200)
  await ui.key({ key: 'd', in: CANVAS })
  await wait(MORPH)
  await ui.advance(200)
  expect(await hover(COLS - 8)).toBe('3D view · D')
  await ui.unmount()
})

test('3D: an engine before 2.1.331 draws whole cells, with no 3D button, no spokes, and D says why', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]))
  const ui = await pane($, w)
  expect((await picture(ui)).line(ROWS - 1).slice(COLS - 7)).toBe(' ◌ ⌖ ≡ ')
  expect(JSON.stringify(await ui.drawn({ in: CANVAS }))).not.toContain('#65564e99')
  await ui.key({ key: 'd', in: CANVAS })
  expect((await picture(ui)).status()).toBe('3D needs Claude Code 2.1.331 or later')
  await ui.unmount()
})

test('in pixels the sun has a faint spoke to each agent with no line of its own to it, as the original draws', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2'], ['e2', 'n1', 'hub']]), true)
  const ui = await finePane($, w, COLS, ROWS, CELLS)
  if (!ui) return
  const spokes = async () => JSON.stringify(await ui.drawn({ in: CANVAS })).split('#65564e99').length - 1
  // coder has none of its own: a spoke. planner has its line to the sun: none.
  const one = await spokes()
  expect(one).toBeGreaterThan(0)
  // coder's own line to the sun, and the spoke goes.
  await click(ui, 30, 3)
  await click(ui, 38, 10)
  await w.clock.settle()
  expect(edgesOf(w.saved())).toContain('n2>hub')
  expect(await spokes()).toBe(0)
  await ui.unmount()
})

test('3D stays under the bound a Client is held to: 12 agents and 20 lines at 120 by 32, on the way there and there', async ($, on) => {
  const names = ['planner', 'coder', 'reviewer', 'tester', 'writer', 'designer', 'researcher', 'debugger', 'deployer', 'auditor', 'analyst', 'scout']
  const nodes = [...names.map((a, i) => ({ ...node(`n${i}`, a, 8 + (i % 4) * 28, 3 + Math.floor(i / 4) * 9), model: ['opus', 'sonnet', 'haiku'][i % 3]! })), sun(50, 26)]
  const pairs = [[0, 1], [1, 0], [5, 6], [6, 10], [10, 5], [11, 11], [1, 2], [2, 3], [0, 4], [4, 5], [2, 6], [3, 7], [7, 11], [8, 9], [4, 8], [9, 10], [10, 11], [6, 7]]
  const edges: [string, string, string][] = pairs.map(([a, b], i) => [`e${i}`, `n${a}`, `n${b}`])
  edges.push(['e18', 'n3', 'hub'], ['e19', 'n11', 'hub'])
  const paths: Path[] = [{ id: 'p1', nodes: ['n0', 'n1', 'n2', 'n3', 'hub'], name: 'build', text: '', command: '' }, { id: 'p2', nodes: ['n5', 'n6', 'n10'], name: '', text: '', command: '' }]
  const w = world(on, files(edges, paths, nodes), true)
  const ui = await finePane($, w, 120, 32, CELLS)
  if (!ui) return
  const size = async () => JSON.stringify(await ui.drawn({ in: CANVAS })).length
  await ui.key({ key: 'd', in: CANVAS })
  await wait(MORPH / 2)
  await ui.advance(100)
  const sizes = [await size()]
  await wait(MORPH / 2 + 100)
  await ui.advance(100)
  sizes.push(await size())
  await ui.advance(400)
  sizes.push(await size())
  console.log(`3D, 12 agents, 20 lines, 120 by 32: ${sizes.join(', ')} characters (half way, there, turning)`)
  for (const s of sizes) expect(s).toBeLessThan(90000)
  const pic = await picture(ui, 120, 32)
  expect(pic.status()).not.toMatch(/too busy/)
  // Each agent drawn with its name; a near one may cover a far one's, as in the original.
  const tree = await ui.drawn({ in: CANVAS })
  for (const a of names) expect(() => labelAt(tree, a)).not.toThrow()
  await ui.unmount()
})

// ---------------------------------------------------------------- the desktop's scene: one SVG under the canvas

/** The SVG the pane draws under the canvas, once the canvas has posted it, or undefined. */
async function sceneOf(ui: Mounted) {
  let svg: El | undefined
  const walk = (n: unknown) => {
    if (n === null || typeof n !== 'object') return
    const e = n as El
    // The scene's Svg: the only picture in the pane; a sheet's buttons are the app's own.
    if (e.type === 'Svg' && e.props?.alt === 'The agent graph') svg = e
    for (const k of kidsOf(e)) walk(k)
  }
  walk(await ui.drawn())
  return svg?.props as { source: string; alt: string; width: number; height: number } | undefined
}

test('on the desktop the graph is one SVG under the canvas, as the original draws it; the canvas over it keeps the pointer and the overlay', async ($, on) => {
  const w = world(on, files([['e1', 'n1', 'n2']]), true)
  const ui = await finePane($, w, COLS, ROWS)
  if (!ui) return
  await ui.advance(100)
  await w.clock.settle()
  const sc = await sceneOf(ui)
  expect(sc).toBeDefined()
  expect(sc!.source.startsWith('<svg')).toBe(true)
  expect(sc!.source.length).toBeLessThan(131072)
  expect(sc!.alt).toBe('The agent graph')
  // Each planet a disc with its rim and its name under it; the sun's name; the line with its open V.
  for (const name of ['planner', 'coder', 'Claude Code']) expect(sc!.source).toContain(`>${name}<`)
  expect(sc!.source).toContain('stroke="#97877e"')
  expect(sc!.source).toContain('<polyline')
  // Its animations start where they had got to: no phase is left unset.
  expect(sc!.source).not.toContain('§')
  // The canvas says it draws over a scene, and draws no name of its own.
  const client = await ui.find({ type: 'Client', key: CANVAS })
  expect(client!.props.props).toMatchObject({ vector: true })
  expect(JSON.stringify(await ui.drawn({ in: CANVAS }))).not.toContain('planner')
  // Still the canvas's to click: coder picked where its planet is drawn, and the scene shows it picked.
  await ui.pointer({ type: 'down', x: 30, y: 3, fine: { x: 30.5, y: 4 }, button: 'left', in: CANVAS })
  await ui.pointer({ type: 'up', x: 30, y: 3, fine: { x: 30.5, y: 4 }, button: 'left', in: CANVAS })
  await ui.advance(100)
  await w.clock.settle()
  const picked = await sceneOf(ui)
  expect(picked!.source).not.toBe(sc!.source)
  expect(picked!.source).toContain(`stroke="${PICK}" stroke-width="2"`)
  await ui.unmount()
})

test('in 3D the scene is lit balls on rings round the sun, and 12 agents with 20 lines stay under the bound an Svg is held to', async ($, on) => {
  const names = ['planner', 'coder', 'reviewer', 'tester', 'writer', 'designer', 'researcher', 'debugger', 'deployer', 'auditor', 'analyst', 'scout']
  const nodes = [...names.map((a, i) => ({ ...node(`n${i}`, a, 8 + (i % 4) * 28, 3 + Math.floor(i / 4) * 9), model: ['opus', 'sonnet', 'haiku'][i % 3]! })), sun(50, 26)]
  const pairs = [[0, 1], [1, 0], [5, 6], [6, 10], [10, 5], [11, 11], [1, 2], [2, 3], [0, 4], [4, 5], [2, 6], [3, 7], [7, 11], [8, 9], [4, 8], [9, 10], [10, 11], [6, 7]]
  const edges: [string, string, string][] = pairs.map(([a, b], i) => [`e${i}`, `n${a}`, `n${b}`])
  edges.push(['e18', 'n3', 'hub'], ['e19', 'n11', 'hub'])
  const w = world(on, files(edges, [], nodes), true)
  const ui = await finePane($, w, 120, 32)
  if (!ui) return
  await ui.advance(100)
  await w.clock.settle()
  const flat = await sceneOf(ui)
  await ui.key({ key: 'd', in: CANVAS })
  await wait(MORPH / 2)
  await ui.advance(100)
  await w.clock.settle()
  const half = await sceneOf(ui)
  await wait(MORPH / 2 + 100)
  await ui.advance(100)
  await w.clock.settle()
  const there = await sceneOf(ui)
  const all = [flat, half, there]
  console.log(`the scene, 12 agents, 20 lines, 120 by 32: ${all.map(s => s?.source.length).join(', ')} characters (2D, half way, 3D)`)
  for (const s of all) {
    expect(s).toBeDefined()
    expect(s!.source.length).toBeLessThan(131072)
  }
  expect(flat!.source).not.toContain('url(#sp)')
  expect(there!.source).toContain('url(#sp)')
  expect(there!.source).not.toBe(half!.source)
  // The canvas's own tree, the overlay over it, is small.
  expect(JSON.stringify(await ui.drawn({ in: CANVAS })).length).toBeLessThan(40000)
  await ui.unmount()
})

// ---------------------------------------------------------------- side chats as moons of the sun; groups; pools

/** The canvas on a surface of its own, as drawOnce, with its pointer and its keys to press, and what it posts. */
function canvasOn(props: Record<string, unknown>, cols = COLS, rows = ROWS) {
  const posted: { nonce?: string; sel?: unknown; ops?: unknown; moonAt?: Record<string, number>; scene?: { n: number; svg: string } }[] = []
  let pointer: (e: unknown) => void = () => {}
  let key: (k: unknown) => void = () => {}
  const surface = {
    columns: cols,
    rows,
    state: undefined as unknown,
    elements: { Box: 'Box', Text: 'Text', Button: 'Button' },
    setState(s: unknown) {
      this.state = s
    },
    every() {},
    onPointer(f: (e: unknown) => void) {
      pointer = f
    },
    onKey(f: (k: unknown) => void) {
      key = f
    },
    post: (d: unknown) => void posted.push(d as (typeof posted)[number]),
    isWindowFocused: true,
  }
  const draw = () => (Canvas as unknown as (p: unknown, s: unknown) => unknown)(props, surface)
  draw()
  const at = (p: { x: number; y: number }) => ({ x: Math.floor(p.x), y: Math.floor(p.y), fine: p, button: 'left' })
  /** The scene the canvas posted last, once what it has drawn is posted. */
  const scene = async () => {
    draw()
    await wait(0)
    return posted.filter(p => p.scene).at(-1)?.scene?.svg ?? ''
  }
  return {
    draw,
    posted,
    scene,
    pointer: (type: string, p: { x: number; y: number }, more: { shift?: true; alt?: true; button?: undefined } = {}) => pointer({ type, ...at(p), ...more }),
    /** The pane is made another size: what the next draw is given. */
    resize: (c: number, r: number) => {
      surface.columns = c
      surface.rows = r
    },
    tap: (p: { x: number; y: number }, more: { shift?: true } = {}) => {
      pointer({ type: 'down', ...at(p), ...more })
      pointer({ type: 'up', ...at(p), ...more })
    },
    key: (k: string) => key({ key: k }),
  }
}

/**
 * What the canvas says: what it draws and, where the desktop draws its scene, the scene too, which carries the status
 * line in the canvas's own small type.
 */
const said = async (c: ReturnType<typeof canvasOn>) => {
  const drawn = JSON.stringify(c.draw())
  await wait(0)
  return drawn + (c.posted.filter(p => p.scene).at(-1)?.scene?.svg ?? '')
}

/** The sun in the middle of 80 by 30, two agents in one group to its left, one in another to its right, one in none. */
const grouped = () =>
  ({
    ...emptyGraph('Test'),
    nodes: [
      { ...node('n1', 'explorer', 8, 9), group: 'understand' },
      { ...node('n2', 'researcher', 16, 3), group: 'understand' },
      { ...node('n3', 'builder', 62, 20), group: 'build', pool: 3 },
      { ...node('n4', 'checker', 64, 5), pool: 1 },
      sun(40, 14),
    ],
  }) as unknown as Graph
const WIDE = 80
const TALL = 30
const countOf = (text: string, part: string) => text.split(part).length - 1
const linesOf = (tree: unknown) => {
  const pic = cellsOf(tree, WIDE, TALL)
  return Array.from({ length: TALL }, (_, y) => pic.line(y)).join('\n')
}
/** Where the scene draws a moon, by its name, in cells with their fractions. */
const moonIn = (svg: string, name: string) => {
  const found = new RegExp(`translate\\(([\\d.-]+) ([\\d.-]+)\\)"(?: opacity="0")?>(?:<animate[^>]*/>)*<g[^>]*>(?:<animate[^>]*/>)*(?:<circle[^>]*/>)+</g><text class="el"[^>]*>${name}<`).exec(svg)
  if (!found) throw new Error(`no moon ${name} in the scene`)
  return { x: Number(found[1]) / 7.8, y: Number(found[2]) / 16 }
}

test('side chats are moons of the sun: each a small ball with its name, no line to it; a busy one is coral and circles; bad ones are left out', async () => {
  const base = { graph: grouped(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
  const moons = [
    { id: 'side-a', label: 'side chat', busy: false },
    { id: 'side-b', label: 'notes', busy: false },
  ]
  const none = await canvasOn(base, WIDE, TALL).scene()
  const still = await canvasOn({ ...base, moons }, WIDE, TALL).scene()
  expect(none).not.toContain('>side chat<')
  // Each once, in the dim small type, and nothing else new but its ball: no line is added.
  expect(countOf(still, '>side chat<')).toBe(1)
  expect(countOf(still, '>notes<')).toBe(1)
  expect(countOf(still, '<line') + countOf(still, '<path') + countOf(still, '<polyline')).toBe(countOf(none, '<line') + countOf(none, '<path') + countOf(none, '<polyline'))
  expect(countOf(still, '<circle r="11" fill="#302927"')).toBe(2)
  // Still, it stands: nothing in the scene takes a lap. No token of the canvas's own is left in it.
  expect(still).not.toContain('dur="24000ms"')
  expect(still).not.toMatch(/[⟪⟫⟦⟧§]/)
  // They are apart: the first up and to the left of the sun, the next on round it.
  const a = moonIn(still, 'side chat')
  const b = moonIn(still, 'notes')
  expect(a.x).toBeLessThan(40.5)
  expect(a.y).toBeLessThan(15)
  expect(Math.hypot((a.x - b.x) * 7.8, (a.y - b.y) * 16)).toBeGreaterThan(40)
  // Busy: the coral ball planets have, and one lap of the sun in 24 seconds from where it was.
  const busy = await canvasOn({ ...base, moons: [{ ...moons[0]!, busy: true }, moons[1]!] }, WIDE, TALL).scene()
  expect(busy).not.toBe(still)
  expect(countOf(busy, '<circle r="11" fill="#c47e5b"')).toBe(1)
  expect(countOf(busy, '<circle r="11" fill="#302927"')).toBe(1)
  expect(countOf(busy, 'dur="24000ms"')).toBe(1)
  expect(busy).not.toMatch(/[⟪⟫⟦⟧§]/)
  // Six at most; one with no `side-` id, a second with an id already there, or one that is no record is left out;
  // a name is cut short, and one with none is a side chat.
  const many = await canvasOn(
    { ...base, moons: [7, { id: 'chat-1', label: 'not one' }, { id: 'side-1' }, { id: 'side-1', label: 'again' }, ...[2, 3, 4, 5, 6, 7, 8].map(i => ({ id: `side-${i}`, label: `a long name for chat ${i}`, busy: false }))] },
    WIDE,
    TALL,
  ).scene()
  expect(countOf(many, '<circle r="11" fill="#302927"')).toBe(6)
  expect(many).not.toContain('not one')
  expect(many).not.toContain('again')
  expect(countOf(many, '>side chat<')).toBe(1)
  expect(countOf(many, '>a long name…<')).toBe(5)
  for (const bad of ['side-a', { id: 'side-a' }, [[]], null]) expect(await canvasOn({ ...base, moons: bad }, WIDE, TALL).scene()).not.toContain('<circle r="11"')
  // Where the canvas draws the scene itself: the ball and its name in pixels; in whole cells a mark and the name beside it.
  const inPixels = canvasOn({ ...base, vector: false, moons }, WIDE, TALL).draw()
  expect(labelAt(inPixels, 'side chat').y).toBeLessThan(15)
  expect(labelAt(inPixels, 'notes').x).toBeGreaterThan(labelAt(inPixels, 'side chat').x)
  const cells = linesOf(canvasOn({ ...base, fine: false, vector: false, moons: [{ ...moons[0]!, busy: true }, moons[1]!] }, WIDE, TALL).draw())
  expect(cells).toContain('side chat ●')
  expect(cells).toContain('● notes')
})

test('a click on a moon picks it, as a click on a chat does: its id is the selection posted, and it shows picked; it is not moved, wired or deleted', async () => {
  const base = { graph: grouped(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
  const moons = [
    { id: 'side-a', label: 'side chat', busy: false },
    { id: 'side-b', label: 'notes', busy: true },
  ]
  const c = canvasOn({ ...base, moons }, WIDE, TALL)
  const before = await c.scene()
  expect(before).not.toContain('stroke="#dfa183" stroke-width="2"')
  // The still one, where it is drawn.
  const a = moonIn(before, 'side chat')
  c.tap(a)
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-a'] })
  expect(JSON.stringify(c.posted.at(-1)!.ops)).toContain('"cmd":"details"')
  const picked = await c.scene()
  expect(picked).toContain('<circle r="19" fill="none" stroke="#dfa183" stroke-width="2"/>')
  // The busy one, where it is now: it has hardly moved yet.
  c.tap(moonIn(picked, 'notes'))
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-b'] })
  // Its name under it picks it too.
  c.tap({ x: a.x, y: a.y + 24 / 16 })
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-a'] })
  // A drag from it takes it round the sun and moves no agent and draws no line; it is tapped where it was let go.
  // Delete leaves it, and says why; no step of a path, no loop.
  c.pointer('down', a)
  c.pointer('move', { x: 8.5, y: 10 })
  c.pointer('up', { x: 8.5, y: 10 })
  const moved = moonIn(await c.scene(), 'side chat')
  expect(Math.hypot(moved.x - a.x, moved.y - a.y)).toBeGreaterThan(1)
  c.tap(moved)
  c.key('delete')
  expect(await said(c)).toContain('a chat is drawn from what it does')
  c.key('l')
  c.key('c')
  c.tap(moved)
  c.tap(moved)
  const ops = JSON.stringify(c.posted.map(p => p.ops))
  for (const t of ['move', 'del', 'connect', 'path', 'team', 'add']) expect(ops).not.toContain(`"t":"${t}"`)
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-a'] })
  // It stays picked while it is there, and is let go when it is gone.
  const props = { ...base, moons }
  const gone = canvasOn(props, WIDE, TALL)
  gone.tap(moonIn(await gone.scene(), 'side chat'))
  await gone.scene()
  expect(gone.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-a'] })
  props.moons = [moons[1]!]
  expect(await gone.scene()).not.toContain('>side chat<')
  expect(gone.posted.at(-1)!.sel).toMatchObject({ kind: 'none' })
  // In whole cells the mark and its name are what is clicked.
  const cells = canvasOn({ ...base, fine: false, vector: false, moons }, WIDE, TALL)
  const pic = cellsOf(cells.draw(), WIDE, TALL)
  const row = Array.from({ length: TALL }, (_, y) => y).find(y => pic.line(y).includes('side chat ●'))!
  cells.tap({ x: pic.line(row).indexOf('side chat ●') + 2.5, y: row + 0.5 })
  expect(cells.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-a'] })
  // In 3D it is under the sun through the far half of its way and over it through the near half, and a click still picks it.
  const turned = canvasOn({ ...base, moons }, WIDE, TALL)
  turned.key('d')
  await wait(MORPH + 100)
  const there = await turned.scene()
  expect(there).toContain('url(#sp)')
  expect(countOf(there, '>notes<')).toBe(2)
  expect(there).toContain('calcMode="discrete"')
  expect(there).not.toMatch(/[⟪⟫⟦⟧§]/)
  turned.tap(moonIn(there, 'side chat'))
  expect(turned.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-a'] })
})

test("groups and pools: each group's name once, in small capitals away from the sun; ×N after the name of an agent with a pool", async () => {
  const base = { graph: grouped(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
  const svg = await canvasOn(base, WIDE, TALL).scene()
  // Two groups among four agents: two names, each once, however many are in it; none for the agent in no group.
  expect(countOf(svg, 'class="gp"')).toBe(2)
  expect(countOf(svg, '>UNDERSTAND<')).toBe(1)
  expect(countOf(svg, '>BUILD<')).toBe(1)
  // Outside its planets, on the side away from the sun at (40.5, 15).
  const where = (name: string) => {
    const found = new RegExp(`<text class="gp" x="([\\d.-]+)" y="([\\d.-]+)"[^>]*>${name}<`).exec(svg)!
    return { x: Number(found[1]) / 7.8, y: Number(found[2]) / 16 }
  }
  expect(where('UNDERSTAND').x).toBeLessThan(12)
  expect(where('UNDERSTAND').y).toBeLessThan(10)
  expect(where('BUILD').x).toBeGreaterThan(62)
  expect(where('BUILD').y).toBeGreaterThan(21)
  // The pool: ×3 after builder's name; none for a pool of one, or for the rest.
  expect(svg).toContain('>builder<tspan class="co"> ×3</tspan>')
  expect(countOf(svg, '×')).toBe(1)
  // A name that is no group's is not drawn, nor a pool that is no count.
  const odd = grouped()
  odd.nodes = odd.nodes.map(n => (n.id === 'n1' ? { ...n, group: 'Not A Group' } : n.id === 'n2' ? ({ ...n, group: 7 } as unknown as typeof n) : n.id === 'n3' ? ({ ...n, pool: 2.5 } as typeof n) : n))
  const plain = await canvasOn({ ...base, graph: odd }, WIDE, TALL).scene()
  expect(countOf(plain, 'class="gp"')).toBe(1)
  expect(plain).not.toContain('×')
  // In whole cells and in the canvas's own pixels: the same names, once each, and the mark.
  for (const fine of [false, true]) {
    const tree = canvasOn({ ...base, fine, vector: false }, WIDE, TALL).draw()
    const text = fine ? JSON.stringify(tree) : linesOf(tree)
    expect(countOf(text, 'UNDERSTAND')).toBe(1)
    expect(countOf(text, 'BUILD')).toBe(1)
    expect(text).toContain(' ×3')
    if (!fine) expect(text).toContain('builder ×3')
  }
  // In 3D the names go with their planets as the view turns.
  const turned = canvasOn(base, WIDE, TALL)
  turned.key('d')
  await wait(MORPH + 100)
  const there = await turned.scene()
  expect(countOf(there, '>UNDERSTAND<')).toBe(1)
  expect(countOf(there, '>BUILD<')).toBe(1)
})

// ---- chats the main chat started: small suns, each with its own agents round it

/** The sun with an agent over it and the two chats it started under it, in 80 by 30. */
const started = () =>
  ({
    ...emptyGraph('Test'),
    nodes: [
      node('n1', 'explorer', 20, 5),
      sun(40, 11),
      { id: 'chat-a', agent: 'fix-the-login', x: 26, y: 20, model: 'working', kind: 'chat' },
      { id: 'chat-b', agent: 'write-the-docs', x: 54, y: 20, model: 'idle', kind: 'chat' },
    ],
    edges: [
      { id: 'ce-chat-a', from: 'hub', to: 'chat-a', text: 'started' },
      { id: 'ce-chat-b', from: 'hub', to: 'chat-b', text: 'started' },
    ],
  }) as unknown as Graph
const agentsOf = (n: number, busy: number) => Array.from({ length: n }, (_, i) => ({ label: `agent ${i + 1}`, busy: i < busy }))
/** A small planet of a small sun, as the scene draws it. */
const MINI = ' r="3.4"/>'
/** Where the scene draws a planet or a small sun, by its name, in cells with their fractions. */
const bodyIn = (svg: string, name: string) => {
  const i = svg.indexOf(`>${name}<`)
  const found = i < 0 ? null : /.*<g transform="translate\(([\d.-]+) ([\d.-]+)\)">/s.exec(svg.slice(0, i))
  if (!found) throw new Error(`no ${name} in the scene`)
  return { x: Number(found[1]) / 7.8, y: Number(found[2]) / 16 }
}

test('a chat the main chat started is a small sun: its agents small planets on one orbit round it, the busy ones coral and going round; bad ones are left out', async () => {
  const base = { graph: started(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: ['chat-a'], slug: 'test', fine: true, vector: true }
  const minis = { 'chat-a': agentsOf(5, 2), 'chat-b': agentsOf(3, 0) }
  // Alone: the sun's glow and a lit ball at a small sun's size, its name and what it is doing under it, no planets.
  const alone = await canvasOn(base, WIDE, TALL).scene()
  expect(countOf(alone, MINI)).toBe(0)
  expect(countOf(alone, '<circle r="16" fill="url(#b')).toBe(2)
  expect(countOf(alone, 'r="36.8" fill="url(#sg)"')).toBe(2)
  expect(alone).toContain('>fix-the-login<tspan class="co" x="0" dy="12" style="fill:#dfa183">working</tspan>')
  expect(alone).toContain('>write-the-docs<tspan class="co" x="0" dy="12">idle</tspan>')
  // Its line back to the main sun is there, dashed and light.
  expect(countOf(alone, 'stroke="#d9a98c"')).toBeGreaterThanOrEqual(2)
  // With its agents: one small ball each on one faint circle; the two busy ones coral, in the one group that goes round.
  const withThem = await canvasOn({ ...base, minis }, WIDE, TALL).scene()
  expect(countOf(withThem, MINI)).toBe(8)
  expect(countOf(withThem, '<g class="mo" fill="#c47e5b"')).toBe(1)
  expect(/<g class="mo"[^>]*>((?:<circle[^>]*\/>)+)<\/g>/.exec(withThem)![1]!.split('<circle').length - 1).toBe(2)
  expect(countOf(withThem, '<circle r="28.5" fill="none"')).toBe(2)
  // No name of theirs is drawn, and no token of the canvas's own is left in the scene.
  expect(withThem).not.toContain('agent 1')
  expect(withThem).not.toMatch(/[⟪⟫⟦⟧§]/)
  // Eight at most; what is no record is left out; a list that is none, one for no chat, or one for a chat not there, draws nothing.
  const many = await canvasOn({ ...base, minis: { 'chat-a': [7, null, 'x', ...agentsOf(12, 12)] } }, WIDE, TALL).scene()
  expect(countOf(many, MINI)).toBe(8)
  for (const bad of ['chat-a', [agentsOf(2, 0)], { 'chat-a': 'two' }, { 'chat-a': { label: 'one' } }, { n1: agentsOf(2, 0) }, { 'chat-zz': agentsOf(2, 0) }, null])
    expect(countOf(await canvasOn({ ...base, minis: bad }, WIDE, TALL).scene(), MINI)).toBe(0)
  // In the planets view they go with their small sun.
  const turned = canvasOn({ ...base, minis }, WIDE, TALL)
  turned.key('d')
  await wait(MORPH + 100)
  const there = await turned.scene()
  expect(there).toContain('url(#sp)')
  expect(countOf(there, MINI)).toBe(8)
  expect(there).not.toMatch(/[⟪⟫⟦⟧§]/)
  // Where the canvas draws the scene itself, in pixels and in whole cells: the name and what it is doing, and no fault.
  const inPixels = canvasOn({ ...base, vector: false, minis }, WIDE, TALL).draw()
  expect(labelAt(inPixels, 'fix-the-login').y).toBeGreaterThan(20)
  const cells = linesOf(canvasOn({ ...base, fine: false, vector: false, minis }, WIDE, TALL).draw())
  expect(cells).toContain('fix-the-login')
  expect(cells).toContain('write-the-docs')
})

test('a chat the main chat started is a small star: its flames burn while it works and are still embers while it waits, each crown its own and the same at every draw', async () => {
  const base = { graph: started(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, slug: 'test', fine: true, vector: true }
  const flames = (svg: string) => countOf(svg, '<g class="fs"')
  const EMBERS = '<g fill="#b8703f" opacity=".8">'
  const embers = (svg: string) => [...svg.matchAll(/<g fill="#b8703f" opacity="\.8">((?:<g transform="[^"]*"><polygon points="[^"]*"\/><\/g>)+)<\/g>/g)].map(m => m[1]!)
  // Both resting: no flame burns anywhere, and each small star has its nine embers, set its own way.
  const resting = await canvasOn({ ...base, running: [] }, WIDE, TALL).scene()
  expect(flames(resting)).toBe(0)
  expect(countOf(resting, EMBERS)).toBe(2)
  const crowns = embers(resting)
  expect(crowns.map(c => countOf(c, '<polygon'))).toEqual([9, 9])
  expect(crowns[0]).not.toBe(crowns[1])
  expect(embers(await canvasOn({ ...base, running: [] }, WIDE, TALL).scene())).toEqual(crowns)
  // One at work: its nine flames burn, each with a light core; the other keeps its embers.
  const one = await canvasOn({ ...base, running: ['chat-a'] }, WIDE, TALL).scene()
  const both = await canvasOn({ ...base, running: ['chat-a', 'chat-b'] }, WIDE, TALL).scene()
  expect(countOf(one, EMBERS)).toBe(1)
  expect(countOf(both, EMBERS)).toBe(0)
  expect(flames(both) - flames(one)).toBe(9)
  expect(countOf(both, '<polygon fill="#ffe7a6"') - countOf(one, '<polygon fill="#ffe7a6"')).toBe(9)
  // A working one glows round its ball too.
  expect(countOf(one, '<g class="fg" fill="#e0874a"><circle r=')).toBeGreaterThanOrEqual(1)
})

test('a click on a small sun, or on one of its small planets, picks the chat: no id of a small planet is ever posted', async () => {
  const base = { graph: started(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: ['chat-a'], slug: 'test', fine: true, vector: true }
  const c = canvasOn({ ...base, minis: { 'chat-a': agentsOf(5, 2), 'chat-b': agentsOf(3, 0) } }, WIDE, TALL)
  const svg = await c.scene()
  const a = bodyIn(svg, 'fix-the-login')
  const b = bodyIn(svg, 'write-the-docs')
  const picked = () => c.posted.filter(p => p.sel).at(-1)!.sel
  // The small sun itself.
  c.tap(a)
  expect(picked()).toEqual({ kind: 'node', ids: ['chat-a'] })
  // A small planet of the other: the first is straight over its sun, on its orbit.
  c.tap({ x: b.x, y: b.y - 28.5 / 16 })
  expect(picked()).toEqual({ kind: 'node', ids: ['chat-b'] })
  // The orbit between two of the first's, and its name under it.
  c.tap({ x: a.x - 27 / 7.8, y: a.y + 0.4 })
  expect(picked()).toEqual({ kind: 'node', ids: ['chat-a'] })
  c.tap(bodyIn(svg, 'explorer'))
  expect(picked()).toEqual({ kind: 'node', ids: ['n1'] })
  c.tap({ x: b.x, y: b.y + 44 / 16 })
  expect(picked()).toEqual({ kind: 'node', ids: ['chat-b'] })
  // Just outside its orbit is the sky.
  c.tap({ x: b.x + 40 / 7.8, y: b.y - 1.5 })
  expect(picked()).toMatchObject({ kind: 'none' })
  // Nothing posted names anything but the graph's own nodes.
  const ids = started().nodes.map(n => n.id)
  for (const p of c.posted) for (const id of ((p.sel as { ids?: string[] } | undefined)?.ids ?? [])) expect(ids).toContain(id)
  const ops = JSON.stringify(c.posted.map(p => p.ops))
  expect(ops).not.toContain('agent 1')
  for (const t of ['move', 'del', 'connect', 'path', 'team', 'add']) expect(ops).not.toContain(`"t":"${t}"`)
})

// ---- the scene in a smaller pane: pulled in together, then the planets view

/** Agents far out from the sun on every side: about 72 cells across and 38 rows tall. */
const spread = () =>
  ({
    ...emptyGraph('Test'),
    nodes: [node('n1', 'explorer', 8, 3), node('n2', 'researcher', 70, 3), node('n3', 'builder', 8, 36), node('n4', 'checker', 70, 36), sun(40, 19)],
  }) as unknown as Graph
const zoomOf = (svg: string) => Number(/<g transform="scale\((0\.\d+)\)">/.exec(svg)?.[1] ?? 1)

test('a pane too small for the graph pulls it in together, planets and names smaller with the distances; smaller still, it turns to the planets view, and back', async () => {
  const base = { graph: spread(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
  const c = canvasOn(base, 100, 50)
  const notice = () => said(c)
  // It fits: flat, at full size.
  const whole = await c.scene()
  expect(whole).not.toContain('url(#sp)')
  expect(zoomOf(whole)).toBe(1)
  const far = bodyIn(whole, 'explorer').x - bodyIn(whole, 'checker').x
  // Smaller: still flat, all of it in the pane, the planets nearer each other and smaller, their names with them.
  c.resize(64, 32)
  const pulled = await c.scene()
  expect(pulled).not.toContain('url(#sp)')
  const z = zoomOf(pulled)
  expect(z).toBeGreaterThanOrEqual(0.5)
  expect(z).toBeLessThan(1)
  expect(Math.abs((bodyIn(pulled, 'explorer').x - bodyIn(pulled, 'checker').x) / far - z)).toBeLessThan(0.02)
  for (const name of ['explorer', 'researcher', 'builder', 'checker']) {
    const p = bodyIn(pulled, name)
    expect(p.x).toBeGreaterThan(1)
    expect(p.x).toBeLessThan(63)
    expect(p.y).toBeGreaterThan(0.5)
    expect(p.y).toBeLessThan(31)
  }
  expect(pulled).toMatch(/<text class="nm" transform="translate\(0 [\d.]+\) scale\(0\.\d+\)"/)
  expect(await notice()).not.toContain('planets view')
  // Too small for that: the planets view, on its own, and it says so.
  c.resize(40, 20)
  c.draw()
  await wait(MORPH + 100)
  const small = await c.scene()
  expect(small).toContain('url(#sp)')
  expect(await notice()).toContain('planets view · D for flat')
  expect(small).not.toMatch(/[⟪⟫⟦⟧§]/)
  // The person's own choice stands at this size.
  c.key('d')
  await wait(MORPH + 100)
  expect(await c.scene()).not.toContain('url(#sp)')
  expect(await c.scene()).not.toContain('url(#sp)')
  // Big again, flat still; small again, the planets view again; and big again, flat again at full size.
  c.resize(100, 50)
  expect(await c.scene()).not.toContain('url(#sp)')
  c.resize(40, 20)
  c.draw()
  await wait(MORPH + 100)
  expect(await c.scene()).toContain('url(#sp)')
  c.resize(100, 50)
  c.draw()
  await wait(MORPH + 100)
  const back = await c.scene()
  expect(back).not.toContain('url(#sp)')
  expect(zoomOf(back)).toBe(1)
  expect(Math.abs(bodyIn(back, 'explorer').x - bodyIn(back, 'checker').x - far)).toBeLessThan(0.1)
  // Whole cells have no planets view and no smaller type: nothing changes there.
  expect(JSON.stringify(canvasOn({ ...base, fine: false, vector: false }, 40, 20).draw())).not.toContain('planets')
})

test('a pane made shorter at the same width pulls the scene in, too short turns to the planets view, and back; a sheet opening under the canvas changes neither', async () => {
  const p: Record<string, unknown> = { graph: spread(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true, full: 50 }
  const c = canvasOn(p, 100, 50)
  expect(zoomOf(await c.scene())).toBe(1)
  // A sheet opens: only the canvas is shorter, and the pane says it is as tall as before. The view stays at full size.
  c.resize(100, 25)
  expect(zoomOf(await c.scene())).toBe(1)
  // The pane itself made shorter: pulled in, still flat, all of it in the pane.
  p.full = 30
  c.resize(100, 30)
  const pulled = await c.scene()
  expect(pulled).not.toContain('url(#sp)')
  expect(zoomOf(pulled)).toBeLessThan(1)
  expect(zoomOf(pulled)).toBeGreaterThanOrEqual(0.5)
  expect(bodyIn(pulled, 'builder').y).toBeLessThan(29)
  // Too short for that: the planets view, by itself.
  p.full = 16
  c.resize(100, 16)
  c.draw()
  await wait(MORPH + 100)
  expect(await c.scene()).toContain('url(#sp)')
  // Tall again: flat, at full size.
  p.full = 50
  c.resize(100, 50)
  c.draw()
  await wait(MORPH + 100)
  const back = await c.scene()
  expect(back).not.toContain('url(#sp)')
  expect(zoomOf(back)).toBe(1)
})

test('pulled in, a click still picks the planet under it, and a drag moves it by whole cells of the graph', async () => {
  const base = { graph: spread(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
  const c = canvasOn(base, 64, 32)
  const svg = await c.scene()
  const z = zoomOf(svg)
  expect(z).toBeLessThan(1)
  for (const [name, id] of [['explorer', 'n1'], ['checker', 'n4'], ['builder', 'n3']] as const) {
    c.tap(bodyIn(svg, name))
    expect(c.posted.filter(p => p.sel).at(-1)!.sel).toEqual({ kind: 'node', ids: [id] })
  }
  // Six cells of the pane to the right and three down: that many, over the scale, in the graph's own.
  const from = bodyIn(svg, 'explorer')
  c.pointer('down', from)
  c.pointer('move', { x: from.x + 3, y: from.y + 1 })
  c.pointer('move', { x: from.x + 6, y: from.y + 3 })
  c.pointer('up', { x: from.x + 6, y: from.y + 3 })
  const sent = (c.posted.at(-1)!.ops as { op: { t: string; to?: { id: string; x: number; y: number }[] } }[]).map(o => o.op)
  const moves = sent.filter(o => o.t === 'move')
  expect(moves.length).toBe(1)
  expect(moves[0]!.to).toEqual([{ id: 'n1', x: 8 + Math.round(6 / z), y: 3 + Math.round(3 / z) }])
  expect(Math.round(6 / z)).toBeGreaterThan(6)
  // And it is drawn where it was let go.
  const after = bodyIn(await c.scene(), 'explorer')
  expect(Math.abs(after.x - (from.x + 6))).toBeLessThan(0.6)
  expect(Math.abs(after.y - (from.y + 3))).toBeLessThan(0.6)
})

// ---- a manager and its team: the members move with it, and a ring shows them circling it

/** Two teams of planets and one of the sun: manager leads n2 and n3; n3 leads n4 and n5; the sun leads n6 and n7. */
const crew = () => {
  const team = (id: string, lead: string, members: string[]) => ({ id, name: id, lead, members, text: '' })
  return {
    ...emptyGraph('Test'),
    nodes: [
      node('n1', 'manager', 30, 20),
      node('n2', 'scout', 16, 14),
      node('n3', 'subcommander', 44, 14),
      node('n4', 'archer', 60, 6),
      node('n5', 'smith', 66, 16),
      node('n6', 'cook', 80, 32),
      node('n7', 'clerk', 86, 24),
      sun(50, 30),
    ],
    teams: [team('t1', 'n1', ['n2', 'n3']), team('t2', 'n3', ['n4', 'n5']), team('t3', 'hub', ['n6', 'n7'])],
  } as unknown as Graph
}
const CREW = { graph: crew(), ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
const crewOn = () => canvasOn(CREW, 100, 40)
type Posted = ReturnType<typeof canvasOn>['posted']
/** The moves among the ops the canvas last posted: each the planets it moved, by id. */
const movesOf = (posted: Posted) => {
  const ops = (posted.filter(p => p.ops).at(-1)?.ops ?? []) as { op: { t: string; to?: { id: string; x: number; y: number }[] } }[]
  return ops.map(o => o.op).filter(o => o.t === 'move').map(o => o.to!)
}
const homes = new Map(crew().nodes.map(n => [n.id, n]))
/** Each planet a move holds, by how far it went from where the graph has it. */
const wentBy = (to: { id: string; x: number; y: number }[]) => to.map(n => `${n.id}:${n.x - homes.get(n.id)!.x},${n.y - homes.get(n.id)!.y}`).sort()
/** Drags a planet by its name from where it is drawn, over empty space, four cells right and three down. */
const dragBy = async (c: ReturnType<typeof canvasOn>, name: string, drop = true) => {
  const at = bodyIn(await c.scene(), name)
  // A quarter of a cell down from the planet's middle, so no rounding of the pointer's cell can lose a row.
  const from = { x: at.x, y: at.y + 0.25 }
  c.pointer('down', from)
  c.pointer('move', { x: from.x + 2, y: from.y + 1 })
  c.pointer('move', { x: from.x + 4, y: from.y + 3 })
  if (drop) c.pointer('up', { x: from.x + 4, y: from.y + 3 })
}

test('dragging a manager moves its members with it, and theirs in turn: one move, each by the same distance', async () => {
  const c = crewOn()
  expect(zoomOf(await c.scene())).toBe(1)
  await dragBy(c, 'manager')
  const moves = movesOf(c.posted)
  expect(moves.length).toBe(1)
  // n3 manages a team too: its members n4 and n5 come along. The sun's team does not.
  expect(wentBy(moves[0]!)).toEqual(['n1:4,3', 'n2:4,3', 'n3:4,3', 'n4:4,3', 'n5:4,3'])
  expect(await said(c)).toContain('moved 5 agents')
})

test('a member dragged on its own moves alone; one that manages a team moves it with it', async () => {
  const c = crewOn()
  await dragBy(c, 'scout')
  expect(wentBy(movesOf(c.posted).at(-1)!)).toEqual(['n2:4,3'])
  const d = crewOn()
  await dragBy(d, 'subcommander')
  expect(wentBy(movesOf(d.posted).at(-1)!)).toEqual(['n3:4,3', 'n4:4,3', 'n5:4,3'])
})

test('a selection that holds a manager moves with its members, each planet once', async () => {
  const c = crewOn()
  const svg = await c.scene()
  // The manager, one of its own members, and a planet of the sun's team.
  for (const name of ['manager', 'scout', 'clerk']) c.tap(bodyIn(svg, name), { shift: true })
  expect(c.posted.filter(p => p.sel).at(-1)!.sel).toEqual({ kind: 'nodes', ids: ['n1', 'n2', 'n7'] })
  await dragBy(c, 'manager')
  const to = movesOf(c.posted).at(-1)!
  expect(to.map(n => n.id).sort()).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n7'])
  expect(wentBy(to)).toEqual(['n1:4,3', 'n2:4,3', 'n3:4,3', 'n4:4,3', 'n5:4,3', 'n7:4,3'])
  expect(await said(c)).toContain('moved 6 agents')
})

test('the arrow keys on a picked manager move its members with it; on a member, it alone', async () => {
  const c = crewOn()
  c.tap(bodyIn(await c.scene(), 'manager'))
  c.key('right')
  expect(wentBy(movesOf(c.posted).at(-1)!)).toEqual(['n1:1,0', 'n2:1,0', 'n3:1,0', 'n4:1,0', 'n5:1,0'])
  const d = crewOn()
  d.tap(bodyIn(await d.scene(), 'archer'))
  d.key('down')
  expect(wentBy(movesOf(d.posted).at(-1)!)).toEqual(['n4:0,1'])
})

test('the sun brings no one: dragged or nudged with the arrows, it moves alone, and its team stays', async () => {
  const c = crewOn()
  await dragBy(c, 'Claude Code')
  expect(wentBy(movesOf(c.posted).at(-1)!)).toEqual(['hub:4,3'])
  const d = crewOn()
  d.tap(bodyIn(await d.scene(), 'Claude Code'))
  d.key('left')
  expect(wentBy(movesOf(d.posted).at(-1)!)).toEqual(['hub:-1,0'])
  // A member of the sun's team is a planet like the rest.
  const e = crewOn()
  await dragBy(e, 'clerk')
  expect(wentBy(movesOf(e.posted).at(-1)!)).toEqual(['n7:4,3'])
})

/** The rings the scene draws round managers: their colour, centre and radius. */
const ringsIn = (svg: string) => [...svg.matchAll(/<circle cx="([\d.-]+)" cy="([\d.-]+)" r="([\d.]+)" fill="none" stroke="(#[0-9a-f]{6})" stroke-width="1" stroke-dasharray="3 5"/g)].map(r => ({ x: Number(r[1]), y: Number(r[2]), r: Number(r[3]), c: r[4] }))
const far = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot((a.x - b.x) * 7.8, (a.y - b.y) * 16)

test('the desktop scene rings each planet that manages a team at its members\' mean distance, in the team\'s colour; none for the sun\'s team', async () => {
  const c = crewOn()
  const svg = await c.scene()
  const rings = ringsIn(svg)
  // Two teams of planets in the order of the graph's teams, the sun's team (the third) with none.
  expect(rings.map(r => r.c)).toEqual(['#e58fb0', '#8fcf9a'])
  const g = crew()
  const at = (id: string) => g.nodes.find(n => n.id === id)!
  const mean = (lead: string, ids: string[]) => ids.reduce((sum, id) => sum + far(at(lead), at(id)), 0) / ids.length
  expect(Math.abs((rings[0]!.r) - (mean('n1', ['n2', 'n3'])))).toBeLessThan(0.5)
  expect(Math.abs((rings[1]!.r) - (mean('n3', ['n4', 'n5'])))).toBeLessThan(0.5)
  // Each is centred on its manager's planet: its drawn middle, a cell and a half in and one down from its cell.
  expect(Math.abs((rings[0]!.x) - ((30 + 0.5) * 7.8))).toBeLessThan(0.5)
  expect(Math.abs((rings[0]!.y) - ((20 + 1) * 16))).toBeLessThan(0.5)
  // Under the planets and the lines, and nothing to click: the scene is the only place it is.
  expect(svg.indexOf('stroke-dasharray="3 5"')).toBeLessThan(svg.indexOf('>manager<'))
  expect(JSON.stringify(c.draw())).not.toContain('stroke-dasharray')
  // A team of the sun alone has none.
  const alone = canvasOn({ ...CREW, graph: { ...crew(), teams: crew().teams.filter(t => t.lead === 'hub') } }, 100, 40)
  expect(ringsIn(await alone.scene())).toEqual([])
})

test('a ring goes with its manager while it is dragged, and with the members\' preview; pulled in with the scene, it shrinks with it', async () => {
  const c = crewOn()
  const before = ringsIn(await c.scene())
  await dragBy(c, 'manager', false)
  const during = ringsIn(await c.scene())
  expect(during.length).toBe(2)
  // Both rings go the way the manager and its members go, and keep their size.
  for (const i of [0, 1]) {
    expect(Math.abs((during[i]!.x - before[i]!.x) - (4 * 7.8))).toBeLessThan(0.5)
    expect(Math.abs((during[i]!.y - before[i]!.y) - (3 * 16))).toBeLessThan(0.5)
    expect(Math.abs((during[i]!.r) - (before[i]!.r))).toBeLessThan(0.5)
  }
  const spreadTeam = { id: 't', name: 't', lead: 'n1', members: ['n2', 'n3'], text: '' }
  const squeezed = canvasOn({ ...CREW, graph: { ...spread(), teams: [spreadTeam] } }, 64, 32)
  const svg = await squeezed.scene()
  const z = zoomOf(svg)
  expect(z).toBeLessThan(1)
  const g = spread()
  const mean = (far(g.nodes[0]!, g.nodes[1]!) + far(g.nodes[0]!, g.nodes[2]!)) / 2
  expect(Math.abs((ringsIn(svg)[0]!.r) - (mean * z))).toBeLessThan(0.5)
  // The planets view is projected: no flat ring there.
  squeezed.resize(40, 20)
  squeezed.draw()
  await wait(MORPH + 100)
  const planets = await squeezed.scene()
  expect(planets).toContain('url(#sp)')
  expect(ringsIn(planets)).toEqual([])
})

// ---- a manager's members in the planets view: moons of the manager, not planets on lanes of their own

/** Where the scene's turning draws a planet, by its name, at each step of a whole turn: its middle in pixels. */
const stepsOf = (svg: string, name: string) => {
  const i = svg.indexOf(`>${name}<`)
  const from = i < 0 ? -1 : svg.slice(0, i).lastIndexOf('<g transform="translate(')
  const found = from < 0 ? null : /^<g transform="translate\([\d.-]+ [\d.-]+\)"[^>]*><animateTransform attributeName="transform" type="translate" values="([^"]+)"/.exec(svg.slice(from))
  if (!found) throw new Error(`no turning ${name} in the scene`)
  return found[1]!.split(';').map(v => ({ x: Number(v.split(' ')[0]), y: Number(v.split(' ')[1]) }))
}

test('in the planets view a manager\'s members go round it like moons, in a turning scene, and a click picks them where they are drawn; the sun\'s team keeps its lanes', async () => {
  const turned = canvasOn(CREW, 100, 40)
  turned.key('d')
  await wait(MORPH + 100)
  const svg = await turned.scene()
  expect(svg).toContain('url(#sp)')
  expect(svg).not.toMatch(/[⟪⟫⟦⟧§]/)
  const sunAt = bodyIn(svg, 'Claude Code')
  const sun = { x: sunAt.x * 7.8, y: sunAt.y * 16 }
  const at = (name: string) => stepsOf(svg, name)
  const [manager, scout, sub, archer, smith, cook, clerk] = ['manager', 'scout', 'subcommander', 'archer', 'smith', 'cook', 'clerk'].map(at)
  const gap = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y)
  // Each step, a member is a moon's reach from its manager, well under how far the manager is from the sun on average.
  const lane = manager!.reduce((t, p) => t + gap(p, sun), 0) / manager!.length
  const steps = manager!.length
  expect(steps).toBeGreaterThan(8)
  for (const [moon, lead] of [[scout, manager], [sub, manager], [archer, sub], [smith, sub]] as const) {
    expect(moon!.length).toBe(steps)
    for (let j = 0; j < steps; j++) {
      const d = gap(moon![j]!, lead![j]!)
      expect(d).toBeGreaterThan(8)
      expect(d).toBeLessThan(150)
      expect(d).toBeLessThan(lane * 0.6)
    }
    // And it goes round: the way it lies from its manager comes all the way round in a turn.
    const dirs = moon!.map((p, j) => Math.atan2(p.y - lead![j]!.y, p.x - lead![j]!.x))
    expect(Math.max(...dirs) - Math.min(...dirs)).toBeGreaterThan(5)
  }
  // The sun's team has lanes of its own, as ever: they are no moons of the manager, and go as far from it as a lane goes.
  for (const p of [cook!, clerk!]) expect(Math.max(...p.map((q, j) => gap(q, manager![j]!)))).toBeGreaterThan(150)
  // Two moons of one manager are apart, and the drawing is more than the one each: a moon is drawn behind and in front.
  expect(countOf(svg, '>scout<')).toBe(2)
  expect(countOf(svg, '>cook<')).toBe(1)
  expect(svg).toContain('calcMode="discrete"')
  // A click where a moon is drawn picks it, and one where its manager is picks that.
  const cells = (p: { x: number; y: number }) => ({ x: p.x / 7.8, y: p.y / 16 })
  turned.tap(cells(scout![0]!))
  expect(turned.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['n2'] })
  turned.tap(cells(archer![0]!))
  expect(turned.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['n4'] })
  // Back in 2D the members are where the graph has them.
  turned.key('d')
  await wait(MORPH + 100)
  const flat = await turned.scene()
  expect(flat).not.toContain('url(#sp)')
  expect(countOf(flat, '>scout<')).toBe(1)
})

test('in the planets view, drawn in the canvas\'s own pixels, a manager\'s members are drawn round it, and a manager with no members, or the sun with a team, changes nothing', async () => {
  const own = { ...CREW, vector: false }
  const turned = canvasOn(own, 100, 40)
  turned.key('d')
  await wait(MORPH + 100)
  const tree = turned.draw()
  const where = (name: string) => {
    const p = labelAt(tree, name)
    return { x: p.x * 7.8, y: p.y * 16 }
  }
  const lead = where('manager')
  const sun = where('Claude Code')
  for (const name of ['scout', 'subcommander']) {
    const p = where(name)
    expect(Math.hypot(p.x - lead.x, p.y - lead.y)).toBeLessThan(170)
    expect(Math.hypot(p.x - lead.x, p.y - lead.y)).toBeLessThan(Math.hypot(p.x - sun.x, p.y - sun.y))
  }
  // A click on a member's name picks it.
  const scout = labelAt(tree, 'scout')
  turned.tap(scout)
  expect(turned.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['n2'] })
  // With no team of a planet, no planet is drawn twice and none switches between behind and in front.
  const alone = canvasOn({ ...CREW, graph: { ...crew(), teams: crew().teams.filter(t => t.lead === 'hub') } }, 100, 40)
  alone.key('d')
  await wait(MORPH + 100)
  const before = await alone.scene()
  expect(countOf(before, '>scout<')).toBe(1)
  expect(countOf(before, '>cook<')).toBe(1)
  expect(before).not.toContain('calcMode="discrete"')
})

// ---- the person's zoom: keys, buttons and the wheel; it holds until they fit again

/** Four planets 20 cells apart round the sun, all of it far enough out that zooming out about the pane's middle is not stopped at the graph's edge. */
const middle = () =>
  ({
    ...emptyGraph('Test'),
    nodes: [node('n1', 'explorer', 140, 95), node('n2', 'researcher', 160, 95), node('n3', 'builder', 140, 105), node('n4', 'checker', 160, 105), sun(150, 100)],
  }) as unknown as Graph
const ZBASE = { ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
const ZW = 100
const ZH = 50
/** The scale the scene is drawn at: the one of the first group scaled, 1 where none is. */
const scaleOf = (svg: string) => Number(/<g transform="scale\(([\d.]+)\)">/.exec(svg)?.[1] ?? 1)
/** The view in `middle()`, worked out from where the scene draws two planets: its scale, its origin, and the graph point at a screen cell. */
const lookAt = (svg: string) => {
  const a = bodyIn(svg, 'explorer')
  const b = bodyIn(svg, 'researcher')
  const z = (b.x - a.x) / 20
  const ox = 140.5 - a.x / z
  const oy = 96 - a.y / z
  return { z, ox, oy, at: (sx: number, sy: number) => ({ x: sx / z + ox, y: sy / z + oy }), mid: { x: ZW / 2 / z + ox, y: (ZH - 1) / 2 / z + oy } }
}
const near = (a: number, b: number, eps = 0.05) => expect(Math.abs(a - b)).toBeLessThan(eps)
const zoomOn = (extra: Record<string, unknown> = {}, cols = ZW, rows = ZH, graph: Graph = middle()) => {
  const props: Record<string, unknown> = { ...ZBASE, graph, ...extra }
  return { props, c: canvasOn(props, cols, rows) }
}
const presses = (c: ReturnType<typeof canvasOn>, k: string, n: number) => {
  for (let i = 0; i < n; i++) c.key(k)
}
const picked = (c: ReturnType<typeof canvasOn>) => c.posted.filter(p => p.sel).at(-1)?.sel

test('zoom: + and = zoom in by a fifth, - and _ out, about the pane\'s middle: the graph point there stays there; the status says how far', async () => {
  const { c } = zoomOn()
  const from = lookAt(await c.scene())
  expect(from.z).toBe(1)
  const keep = (to: ReturnType<typeof lookAt>) => {
    near(to.mid.x, from.mid.x, 0.15)
    near(to.mid.y, from.mid.y, 0.15)
  }
  c.key('+')
  let at = lookAt(await c.scene())
  near(at.z, 1.2, 0.01)
  keep(at)
  expect(await said(c)).toContain('zoom 120% · F to fit')
  c.key('=')
  at = lookAt(await c.scene())
  near(at.z, 1.44, 0.01)
  keep(at)
  c.key('-')
  c.key('_')
  at = lookAt(await c.scene())
  expect(at.z).toBe(1)
  keep(at)
  c.key('-')
  at = lookAt(await c.scene())
  near(at.z, 0.83, 0.01)
  keep(at)
  expect(await said(c)).toContain('zoom 83% · F to fit')
  // Whole cells have no zoom: the keys say so, and the buttons are not drawn.
  const cells = canvasOn({ ...ZBASE, graph: middle(), fine: false, vector: false }, ZW, ZH)
  cells.draw()
  cells.key('+')
  expect(await said(cells)).toContain('zoom works on the desktop')
  expect(await said(cells)).not.toContain('−')
  // Nor is there anything to zoom on an empty graph.
  const none = canvasOn({ ...ZBASE, graph: emptyGraph('Test') }, ZW, ZH)
  none.draw()
  none.key('+')
  expect(await said(none)).toContain('nothing to zoom yet')
})

test('zoom: it stops at 35% and 250% and says so; names never grow past full size, and below 50% only the sun\'s, the picked one\'s and the pointed-at one\'s are drawn', async () => {
  const { c } = zoomOn()
  await c.scene()
  presses(c, '+', 5)
  let svg = await c.scene()
  expect(scaleOf(svg)).toBe(2.5)
  expect(await said(c)).toContain('zoom 250% · F to fit')
  c.key('+')
  expect(await said(c)).toContain('zoom 250% is the most')
  expect(scaleOf(await c.scene())).toBe(2.5)
  // Zoomed in the names stay at full size: set at a place under the planet, in no scale of their own.
  expect(svg).toMatch(/<text class="nm" y="[\d.]+"[^>]*>explorer</)
  expect(svg).not.toMatch(/<text class="nm" transform="translate\(0 [\d.]+\) scale\(/)
  presses(c, '-', 11)
  svg = await c.scene()
  expect(scaleOf(svg)).toBe(0.35)
  expect(await said(c)).toContain('zoom 35% · F to fit')
  c.key('-')
  expect(await said(c)).toContain('zoom 35% is the least')
  // Too small for names: the sun's only.
  expect(svg).toContain('>Claude Code<')
  for (const name of ['explorer', 'researcher', 'builder', 'checker']) expect(svg).not.toContain(`>${name}<`)
  // The picked one has its name, and the one pointed at has its own.
  const sunAt = bodyIn(svg, 'Claude Code')
  const z = 0.35
  const planet = (gx: number, gy: number) => ({ x: sunAt.x + (gx - 150) * z, y: sunAt.y + (gy - 100) * z })
  c.tap(planet(140, 95))
  expect(picked(c)).toEqual({ kind: 'node', ids: ['n1'] })
  svg = await c.scene()
  // Cut short in the middle, as a name is at that scale.
  expect(svg).toContain('>exp…er<')
  expect(svg).not.toContain('>checker<')
  c.pointer('move', planet(160, 105), { button: undefined })
  svg = await c.scene()
  expect(svg).toContain('>checker<')
  expect(svg).not.toContain('>builder<')
  // Three steps in, at 58%, all the names are there; a fourth, at 48%, is below the limit.
  const { c: half } = zoomOn()
  await half.scene()
  presses(half, '-', 3)
  const near58 = await half.scene()
  near(scaleOf(near58), 0.58, 0.02)
  expect(near58).toContain('>explorer<')
  half.key('-')
  const near48 = await half.scene()
  near(scaleOf(near48), 0.48, 0.02)
  expect(near48).not.toContain('>explorer<')
})

test('zoom: a person\'s zoom holds through a redraw, a resize and a graph edit, and the squeeze and the flip to the planets view do not undo it', async () => {
  const { props, c } = zoomOn({}, 100, 50, spread())
  await c.scene()
  c.key('-')
  c.key('-')
  const at0 = scaleOf(await c.scene())
  near(at0, 0.69, 0.01)
  // A redraw, and the same again: nothing changes.
  expect(scaleOf(await c.scene())).toBe(at0)
  // A smaller pane: the squeeze alone would pull the scene in to its own scale, but this is the person's.
  c.resize(64, 32)
  expect(scaleOf(await c.scene())).toBe(at0)
  // One too small for the whole graph even pulled in: no flip to the planets view.
  c.resize(40, 20)
  c.draw()
  await wait(MORPH + 100)
  const small = await c.scene()
  expect(small).not.toContain('url(#sp)')
  expect(scaleOf(small)).toBe(at0)
  expect(await said(c)).not.toContain('planets view')
  // A graph edit that makes the graph bigger: the zoom stays.
  c.resize(100, 50)
  const g = spread()
  props.graph = { ...g, nodes: [...g.nodes, node('n5', 'far', 150, 60)] }
  expect(scaleOf(await c.scene())).toBe(at0)
  // Another graph shown: the squeeze is the view's again, and what the zoom was is not carried on.
  props.slug = 'other'
  props.graph = spread()
  c.resize(64, 32)
  const other = scaleOf(await c.scene())
  expect(other).not.toBe(at0)
  expect(other).toBeLessThan(1)
  expect(other).toBeGreaterThanOrEqual(0.5)
})

test('zoom: F, 0 and the act prop\'s fit fit again: the squeeze is the view\'s once more, and a smaller pane flips to the planets view as before', async () => {
  const fitted = async (fit: (c: ReturnType<typeof canvasOn>, props: Record<string, unknown>) => void | Promise<void>) => {
    const { c, props } = zoomOn({}, 64, 32, spread())
    const auto = scaleOf(await c.scene())
    expect(auto).toBeLessThan(1)
    c.key('+')
    c.key('+')
    expect(scaleOf(await c.scene())).toBeGreaterThan(auto)
    await fit(c, props)
    expect(scaleOf(await c.scene())).toBe(auto)
    // Fitted again, the squeeze works as it did: a bigger pane puts it back at full size, a small one flips.
    c.resize(100, 50)
    expect(scaleOf(await c.scene())).toBe(1)
    c.resize(40, 20)
    c.draw()
    await wait(MORPH + 100)
    expect(await c.scene()).toContain('url(#sp)')
  }
  await fitted(c => c.key('f'))
  await fitted(c => c.key('0'))
  // The toolbar's Fit button: the panel sets the act prop, and the canvas fits once for it.
  await fitted(async (c, props) => {
    props.act = { n: 1, act: 'fit' }
    c.draw()
    await wait(0)
  })
})

test('act: zoomIn and zoomOut zoom about the pane\'s middle, once for each n, and nothing goes to the panel; not on a first draw', async () => {
  // First draw with an act already set: n is only remembered.
  const first = zoomOn({ act: { n: 4, act: 'zoomIn' } })
  expect(lookAt(await first.c.scene()).z).toBe(1)
  first.props.act = { n: 4, act: 'zoomIn' }
  expect(lookAt(await first.c.scene()).z).toBe(1)
  const { props, c } = zoomOn()
  const from = lookAt(await c.scene())
  const act = async (n: number, what: 'zoomIn' | 'zoomOut') => {
    props.act = { n, act: what }
    c.draw()
    await wait(0)
    return lookAt(await c.scene())
  }
  let at = await act(1, 'zoomIn')
  near(at.z, 1.2, 0.01)
  near(at.mid.x, from.mid.x, 0.2)
  near(at.mid.y, from.mid.y, 0.2)
  // The same n again, drawn again: once only.
  c.draw()
  await wait(0)
  expect(lookAt(await c.scene()).z).toBe(at.z)
  await act(2, 'zoomIn')
  await act(3, 'zoomOut')
  at = await act(4, 'zoomOut')
  expect(at.z).toBe(1)
  near((await act(5, 'zoomOut')).z, 0.83, 0.01)
  expect(await said(c)).toContain('zoom 83% · F to fit')
  // None of the acts went to the panel as a command or an op.
  const sent = JSON.stringify(c.posted.map(p => p.ops))
  expect(sent).toBe(JSON.stringify(c.posted.map(() => [])))
  // Malformed ones are ignored; the next good one works.
  for (const bad of [null, 'in', [], { n: 'x' }, { n: 6 }, { n: 7, act: 'spin' }, { n: Number.NaN, act: 'zoomIn' }]) {
    props.act = bad
    c.draw()
    await wait(0)
    near(lookAt(await c.scene()).z, 0.83, 0.01)
  }
  near((await act(9, 'zoomIn')).z, 1, 0.01)
  // An instance whose act first appears later acts for it.
  const late = zoomOn()
  expect(lookAt(await late.c.scene()).z).toBe(1)
  late.props.act = { n: 1, act: 'zoomIn' }
  late.c.draw()
  await wait(0)
  near(lookAt(await late.c.scene()).z, 1.2, 0.01)
})

test('act: zoomIn and zoomOut are for the desktop\'s SVG alone, as the keys are; a pane drawn in cells says so', async () => {
  const props: Record<string, unknown> = { ...ZBASE, vector: false, graph: middle() }
  const c = canvasOn(props, ZW, ZH)
  c.draw()
  props.act = { n: 1, act: 'zoomIn' }
  c.draw()
  await wait(0)
  expect(await said(c)).toContain('zoom works on the desktop')
})

test('act: fit fits the view once for each n, and not on a first draw; orbit turns 3D on and off', async () => {
  // Zoomed by hand, then fit by the act: the squeeze is the view's again.
  const { props, c } = zoomOn({}, 64, 32, spread())
  const auto = scaleOf(await c.scene())
  expect(auto).toBeLessThan(1)
  c.key('+')
  c.key('+')
  const zoomed = scaleOf(await c.scene())
  expect(zoomed).toBeGreaterThan(auto)
  props.act = { n: 1, act: 'fit' }
  c.draw()
  await wait(0)
  expect(scaleOf(await c.scene())).toBe(auto)
  // The same n again does nothing: zoom, draw again with n 1, and the zoom holds.
  c.key('+')
  c.key('+')
  c.draw()
  await wait(0)
  expect(scaleOf(await c.scene())).toBeGreaterThan(auto)
  // A first draw with a fit act ignores it.
  const first = zoomOn({ act: { n: 9, act: 'fit' } }, 64, 32, spread())
  first.c.key('+')
  first.c.key('+')
  first.c.draw()
  await wait(0)
  expect(scaleOf(await first.c.scene())).toBeGreaterThan(auto)
  // Orbit: 3D comes and goes, as D does.
  const o = zoomOn()
  await o.c.scene()
  o.props.act = { n: 1, act: 'orbit' }
  o.c.draw()
  await wait(0)
  expect(await said(o.c)).toContain('3D: drag to turn it')
  await wait(MORPH + 100)
  o.props.act = { n: 2, act: 'orbit' }
  o.c.draw()
  await wait(MORPH + 100)
  expect(await said(o.c)).not.toContain('3D: drag to turn it')
  // Orbit on whole cells has no 3D, and says why.
  const cellProps: Record<string, unknown> = { ...ZBASE, fine: false, vector: false, graph: middle() }
  const cells = canvasOn(cellProps, ZW, ZH)
  cells.draw()
  cellProps.act = { n: 1, act: 'orbit' }
  cells.draw()
  await wait(0)
  expect(await said(cells)).toContain('3D needs Claude Code 2.1.331 or later')
})

test('zoom: the zoom prop zooms once for each n, about the pointer\'s cell, ×1.1 a row and three rows at most; not on a first draw; malformed ones are ignored', async () => {
  const { props, c } = zoomOn({ zoom: { n: 5, by: -1, x: 30, y: 10 } })
  // First draw: n is only remembered.
  expect(lookAt(await c.scene()).z).toBe(1)
  props.zoom = { n: 5, by: -1, x: 30, y: 10 }
  expect(lookAt(await c.scene()).z).toBe(1)
  // Wheel up one row: in, and the graph point under the pointer stays under it.
  const before0 = lookAt(await c.scene())
  props.zoom = { n: 6, by: -1, x: 30.5, y: 10.5 }
  let at = lookAt(await c.scene())
  near(at.z, 1.1, 0.01)
  near(at.at(30.5, 10.5).x, before0.at(30.5, 10.5).x, 0.15)
  near(at.at(30.5, 10.5).y, before0.at(30.5, 10.5).y, 0.15)
  expect(await said(c)).toContain('zoom 110% · F to fit')
  // Drawn again with the same n: once only.
  expect(lookAt(await c.scene()).z).toBe(at.z)
  expect(lookAt(await c.scene()).z).toBe(at.z)
  // Up ten rows is three: in by 1.1³, about another cell.
  let before = at
  props.zoom = { n: 7, by: -10, x: 70.5, y: 40.5 }
  at = lookAt(await c.scene())
  near(at.z, 1.46, 0.02)
  near(at.at(70.5, 40.5).x, before.at(70.5, 40.5).x, 0.15)
  near(at.at(70.5, 40.5).y, before.at(70.5, 40.5).y, 0.15)
  // And down ten is three the other way.
  before = at
  props.zoom = { n: 8, by: 10, x: 20.5, y: 5.5 }
  at = lookAt(await c.scene())
  near(at.z, 1.1, 0.02)
  near(at.at(20.5, 5.5).x, before.at(20.5, 5.5).x, 0.15)
  near(at.at(20.5, 5.5).y, before.at(20.5, 5.5).y, 0.15)
  // Malformed: each is ignored, and the view is as it was.
  const z = at.z
  for (const bad of [null, 'in', [], { n: 'x' }, { n: 20 }, { n: 21, by: 'a', x: 1, y: 1 }, { n: 22, by: -1, x: null, y: 1 }, { n: 23, by: Number.NaN, x: 1, y: 1 }, { n: 24, by: -1, x: 1, y: Number.POSITIVE_INFINITY }, { n: 25, by: 0, x: 1, y: 1 }]) {
    props.zoom = bad
    expect(lookAt(await c.scene()).z).toBe(z)
  }
  // And the next good one works.
  props.zoom = { n: 30, by: -3, x: 50, y: 25 }
  expect(lookAt(await c.scene()).z).toBeGreaterThan(z)
  // A remount draws first with an n it has not seen, and does not zoom.
  const again = canvasOn({ ...ZBASE, graph: middle(), zoom: { n: 3, by: -3, x: 50, y: 25 } }, ZW, ZH)
  expect(lookAt(await again.scene()).z).toBe(1)
  // An instance whose prop first appears later zooms for it.
  const late = zoomOn()
  expect(lookAt(await late.c.scene()).z).toBe(1)
  late.props.zoom = { n: 1, by: -1, x: 50, y: 25 }
  near(lookAt(await late.c.scene()).z, 1.1, 0.01)
})

test('zoom: at 200% and at 50% a planet is picked where it is drawn and dragged by the right number of graph cells; a lasso covers what it covers', async () => {
  for (const [key, z] of [['+', 2.08], ['-', 0.48]] as const) {
    const fresh = async () => {
      const { c } = zoomOn()
      await c.scene()
      presses(c, key, 4)
      const svg = await c.scene()
      near(scaleOf(svg), z, 0.005)
      // Where the scene draws each, from the sun's name, which is always there: the names of the others are not at 48%.
      const sunAt = bodyIn(svg, 'Claude Code')
      const cell = (gx: number, gy: number) => ({ x: sunAt.x + (gx - 150) * z, y: sunAt.y + (gy - 100) * z })
      const spot = { explorer: cell(140, 95), researcher: cell(160, 95), builder: cell(140, 105), checker: cell(160, 105), 'Claude Code': cell(150, 100) }
      return { c, svg, spot }
    }
    // Each one is picked where the scene draws it, on a canvas of its own: planets tapped one after another start a path.
    for (const [name, id] of [['explorer', 'n1'], ['checker', 'n4'], ['builder', 'n3'], ['Claude Code', 'hub']] as const) {
      const { c, spot } = await fresh()
      c.tap(spot[name])
      expect(picked(c)).toEqual({ kind: 'node', ids: [id] })
    }
    // Empty space picks none.
    {
      const { c, spot } = await fresh()
      const e = spot.explorer
      c.tap(e)
      c.tap({ x: e.x - 12, y: e.y })
      expect(picked(c)).toMatchObject({ kind: 'none' })
    }
    // Seven cells of the pane to the left and four up, away from the sun: that many over the zoom, in whole cells of the graph.
    {
      const { c, spot } = await fresh()
      const from = spot.explorer
      c.pointer('down', from)
      c.pointer('move', { x: from.x - 3, y: from.y - 2 })
      c.pointer('move', { x: from.x - 7, y: from.y - 4 })
      // While it is dragged it is drawn where it will land, in whole cells of the graph (its name shows at 208%, not yet at 48%).
      if (z > 1) {
        const during = bodyIn(await c.scene(), 'explorer')
        near(during.x, from.x + Math.round(-7 / z) * z, 0.1)
        near(during.y, from.y + Math.round(-4 / z) * z, 0.1)
      }
      c.pointer('up', { x: from.x - 7, y: from.y - 4 })
      const moves = movesOf(c.posted)
      expect(moves.length).toBe(1)
      expect(moves[0]).toEqual([{ id: 'n1', x: 140 + Math.round(-7 / z), y: 95 + Math.round(-4 / z) }])
      expect(Math.round(-7 / z)).toBe(z > 1 ? -3 : -15)
      // And it is drawn where it was let go, to within the graph's own cell: picked there, its name shows.
      const landed = { x: spot['Claude Code'].x + (140 + Math.round(-7 / z) - 150) * z, y: spot['Claude Code'].y + (95 + Math.round(-4 / z) - 100) * z }
      c.tap(landed)
      expect(picked(c)).toEqual({ kind: 'node', ids: ['n1'] })
      const after = bodyIn(await c.scene(), 'explorer')
      near(after.x, from.x - 7, z / 2 + 0.1)
      near(after.y, from.y - 4, z / 2 + 0.1)
    }
    // A lasso picks what it covers, by graph cell: the two on the right, and not the sun beside them.
    {
      const { c, spot } = await fresh()
      const a = spot.researcher
      const b = spot.checker
      c.pointer('down', { x: a.x + 6, y: a.y - 4 })
      c.pointer('move', { x: a.x, y: b.y })
      c.pointer('move', { x: a.x - 1.5, y: b.y + 1 })
      c.pointer('up', { x: a.x - 1.5, y: b.y + 1 })
      const sel = picked(c) as { kind: string; ids: string[] }
      expect(sel.kind).toBe('nodes')
      expect([...sel.ids].sort()).toEqual(['n2', 'n4'])
    }
  }
})

test('zoom: the posted view is the whole cells of the graph in view, at 250% and at 35%', async () => {
  const { c } = zoomOn({}, 64, 32, spread())
  await c.scene()
  const viewOf = () => (c.posted.filter(p => 'view' in p).at(-1) as unknown as { view: { x0: number; y0: number; x1: number; y1: number } }).view
  presses(c, '+', 8)
  await c.scene()
  let v = viewOf()
  expect(scaleOf(await c.scene())).toBe(2.5)
  expect(Number.isInteger(v.x0) && Number.isInteger(v.y0) && Number.isInteger(v.x1) && Number.isInteger(v.y1)).toBe(true)
  near(v.x1 - v.x0, 64 / 2.5, 2)
  near(v.y1 - v.y0, 31 / 2.5, 2)
  presses(c, '-', 20)
  await c.scene()
  v = viewOf()
  expect(Number.isInteger(v.x0) && Number.isInteger(v.y0) && Number.isInteger(v.x1) && Number.isInteger(v.y1)).toBe(true)
  near(v.x1 - v.x0, 64 / 0.35, 2)
  near(v.y1 - v.y0, 31 / 0.35, 2)
})

test('zoom: small suns and a team\'s ring answer the pointer and follow the scale, at 200% and at 35%; a moon too where its name shows', async () => {
  const graph = started()
  const props = { ...ZBASE, graph, running: ['chat-a'], minis: { 'chat-a': agentsOf(5, 2) }, moons: [{ id: 'side-a', label: 'side chat', busy: false }] }
  for (const [keys, z] of [['++++', 2.08], ['------', 0.35]] as const) {
    const fresh = async () => {
      const c = canvasOn(props, WIDE, TALL)
      await c.scene()
      presses(c, keys[0]!, keys.length)
      const svg = await c.scene()
      near(scaleOf(svg), z, 0.005)
      return { c, svg }
    }
    // The sun is where the scene draws it, and the rest follow from the graph cell: the screen x of cell gx is (gx + .5 - ox) * z, the y of row gy (gy + 1 - oy) * z.
    const { svg } = await fresh()
    const sunAt = bodyIn(svg, 'Claude Code')
    const cell = (gx: number, gy: number) => ({ x: sunAt.x + (gx - 40) * z, y: sunAt.y + (gy - 11) * z })
    for (const [gx, gy, id] of [[26, 20, 'chat-a'], [54, 20, 'chat-b'], [20, 5, 'n1']] as const) {
      const { c } = await fresh()
      c.tap(cell(gx, gy))
      expect(picked(c)).toEqual({ kind: 'node', ids: [id] })
    }
    // The moon where the scene draws it, named where the names show.
    if (z > 1) {
      const { c, svg: there } = await fresh()
      c.tap(moonIn(there, 'side chat'))
      expect(picked(c)).toEqual({ kind: 'node', ids: ['side-a'] })
    }
  }
  // A team's ring follows the scale: round the manager, at the members' mean distance.
  const ring = canvasOn(CREW, 100, 40)
  const r0 = ringsIn(await ring.scene())[0]!.r
  presses(ring, '+', 3)
  const svg = await ring.scene()
  near(scaleOf(svg), 1.73, 0.01)
  near(ringsIn(svg)[0]!.r / r0, 1.73, 0.03)
})

test('zoom: in the planets view it scales the figure about the pane\'s middle, as a factor on the scale that view chose; F and 0 face the front and give it up', async () => {
  const { c } = zoomOn({}, 40, 20, spread())
  c.draw()
  await wait(MORPH + 100)
  const first = await c.scene()
  expect(first).toContain('url(#sp)')
  const auto = scaleOf(first)
  expect(auto).toBeGreaterThan(0)
  const sunAt = (svg: string) => bodyIn(svg, 'Claude Code')
  // In: the balls grow by the factor, the rings with them, about the middle where the sun is.
  c.key('+')
  const bigger = await c.scene()
  expect(bigger).toContain('url(#sp)')
  near(scaleOf(bigger) / auto, 1.2, 0.02)
  expect(await said(c)).toContain('zoom 120% · F to fit')
  near(sunAt(bigger).x, sunAt(first).x, 0.1)
  near(sunAt(bigger).y, sunAt(first).y, 0.1)
  // It stays through a redraw.
  expect(scaleOf(await c.scene())).toBe(scaleOf(bigger))
  // The limits: 250% and 50% of the scale the view chose.
  presses(c, '+', 12)
  near(scaleOf(await c.scene()) / auto, 2.5, 0.03)
  expect(await said(c)).toContain('zoom 250% is the most')
  presses(c, '-', 20)
  const least = await c.scene()
  near(scaleOf(least) / auto, 0.5, 0.01)
  expect(await said(c)).toContain('zoom 50% is the least')
  expect(least).toContain('url(#sp)')
  // F faces the front and gives the zoom up; so does 0.
  for (const k of ['f', '0']) {
    c.key('+')
    c.key('+')
    expect(scaleOf(await c.scene()) / auto).toBeGreaterThan(0.6)
    c.key(k)
    expect(scaleOf(await c.scene())).toBe(auto)
  }
})

// ---- moons taken round the sun, chat stars and helpers moved, and one scene in flight at a time

const DRAG_BASE = { ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }
const SIDE = [
  { id: 'side-a', label: 'side chat', busy: false },
  { id: 'side-b', label: 'notes', busy: false },
]
/** A point `r` pixels from a middle, at an angle, in cells. */
const polar = (mid: { x: number; y: number }, a: number, r: number) => ({ x: mid.x + (r * Math.cos(a)) / 7.8, y: mid.y + (r * Math.sin(a)) / 16 })
/** The angle of a point round a middle, as the scene's pixels have it. */
const angleOf = (mid: { x: number; y: number }, p: { x: number; y: number }) => Math.atan2((p.y - mid.y) * 16, (p.x - mid.x) * 7.8)
const turnApart = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)))
const opsSent = (c: ReturnType<typeof canvasOn>) => JSON.stringify(c.posted.map(p => p.ops))

test('a still moon dragged to another angle rests there: the angle is posted, the scene draws it there, and a redraw does not move it back', async () => {
  const c = canvasOn({ ...DRAG_BASE, graph: grouped(), moons: SIDE }, WIDE, TALL)
  const before = await c.scene()
  const sunAt = bodyIn(before, 'Claude Code')
  const from = moonIn(before, 'side chat')
  const other = moonIn(before, 'notes')
  const reach = Math.hypot((from.x - sunAt.x) * 7.8, (from.y - sunAt.y) * 16)
  // Down to the right of the sun, where neither moon is.
  const to = angleOf(sunAt, from) + 2.2
  const target = polar(sunAt, to, reach + 30)
  c.pointer('down', from)
  c.pointer('move', polar(sunAt, to - 1, reach))
  c.pointer('move', target)
  // Held, it follows the pointer in the scene already.
  const held = moonIn(await c.scene(), 'side chat')
  expect(turnApart(angleOf(sunAt, held), to)).toBeLessThan(0.05)
  c.pointer('up', target)
  const set = c.posted.at(-1)!.moonAt!
  expect(Object.keys(set)).toEqual(['side-a'])
  expect(turnApart(set['side-a']!, to)).toBeLessThan(0.05)
  // Where it was let go, at the ring it goes round on, and not the other moon's place.
  const after = await c.scene()
  const there = moonIn(after, 'side chat')
  expect(turnApart(angleOf(sunAt, there), to)).toBeLessThan(0.05)
  near(Math.hypot((there.x - sunAt.x) * 7.8, (there.y - sunAt.y) * 16), reach, 1)
  expect(moonIn(after, 'notes')).toEqual(other)
  // Still: no lap in the scene.
  expect(after).not.toContain('dur="24000ms"')
  // Drawn again, and again after a while, it stays.
  c.draw()
  await wait(50)
  const again = moonIn(await c.scene(), 'side chat')
  near(again.x, there.x, 0.01)
  near(again.y, there.y, 0.01)
  // It moves nothing, wires nothing, and the posts after it still carry the angle.
  const ops = opsSent(c)
  for (const t of ['move', 'del', 'connect']) expect(ops).not.toContain(`"t":"${t}"`)
  expect(turnApart(c.posted.at(-1)!.moonAt!['side-a']!, to)).toBeLessThan(0.05)
})

test('a busy moon dragged to another angle goes on circling from there once it is let go', async () => {
  const moons = [{ id: 'side-a', label: 'side chat', busy: true }]
  const c = canvasOn({ ...DRAG_BASE, graph: grouped(), moons }, WIDE, TALL)
  const before = await c.scene()
  expect(countOf(before, 'dur="24000ms"')).toBe(1)
  const sunAt = bodyIn(before, 'Claude Code')
  const from = moonIn(before, 'side chat')
  const reach = Math.hypot((from.x - sunAt.x) * 7.8, (from.y - sunAt.y) * 16)
  const to = angleOf(sunAt, from) + 2
  const target = polar(sunAt, to, reach)
  c.pointer('down', from)
  c.pointer('move', polar(sunAt, to - 0.5, reach))
  c.pointer('move', target)
  // While it is held it is not sent round: the scene has it at the pointer, and no lap.
  const held = await c.scene()
  expect(turnApart(angleOf(sunAt, moonIn(held, 'side chat')), to)).toBeLessThan(0.05)
  expect(held).not.toContain('dur="24000ms"')
  c.pointer('up', target)
  expect(turnApart(c.posted.at(-1)!.moonAt!['side-a']!, to)).toBeLessThan(0.05)
  // Let go, it circles again, from the new angle: a lap in 24 seconds, and it has hardly moved yet.
  const after = await c.scene()
  expect(countOf(after, 'dur="24000ms"')).toBe(1)
  expect(turnApart(angleOf(sunAt, moonIn(after, 'side chat')), to)).toBeLessThan(0.1)
  // After a little while it has gone on round the way it goes: a part of a lap further, not back to where it was.
  await wait(300)
  c.draw()
  const later = await c.scene()
  const gone = angleOf(sunAt, moonIn(later, 'side chat'))
  expect(turnApart(gone, to)).toBeLessThan(0.1)
  expect(turnApart(gone, angleOf(sunAt, from))).toBeGreaterThan(1)
})

test('a tap on a moon still picks it and posts no angle for it', async () => {
  const c = canvasOn({ ...DRAG_BASE, graph: grouped(), moons: SIDE }, WIDE, TALL)
  const svg = await c.scene()
  c.tap(moonIn(svg, 'notes'))
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-b'] })
  expect(JSON.stringify(c.posted.at(-1)!.ops)).toContain('"cmd":"details"')
  // A press that moves less than the threshold is a tap too.
  const a = moonIn(svg, 'side chat')
  c.pointer('down', a)
  c.pointer('up', a)
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['side-a'] })
  expect(c.posted.some(p => p.moonAt !== undefined)).toBe(false)
  // Nor does the picked scene have it anywhere else.
  const picked = await c.scene()
  near(moonIn(picked, 'side chat').x, a.x, 0.01)
  near(moonIn(picked, 'side chat').y, a.y, 0.01)
  expect(c.posted.some(p => p.moonAt !== undefined)).toBe(false)
})

/** The sun, a planet far to its left and one to its right, and a chat's star and a helper below them. */
const wandering = () =>
  ({
    ...emptyGraph('Test'),
    nodes: [
      node('n1', 'explorer', 8, 4),
      node('n2', 'builder', 62, 4),
      sun(40, 8),
      { id: 'chat-abc', agent: 'fix-the-login', x: 20, y: 20, model: 'idle', kind: 'chat' },
      { id: 'sub-1', agent: 'helper', x: 56, y: 20, model: 'sonnet', kind: 'mine' },
    ],
  }) as unknown as Graph
type MoveOp = { op: { t: string; to?: { id: string; x: number; y: number }[] } }
/** The moves in the ops the canvas last posted: the outbox goes with every post until it is acknowledged, so the last holds them all. */
const movesIn = (c: ReturnType<typeof canvasOn>) =>
  ((c.posted.filter(p => p.ops).at(-1)?.ops ?? []) as MoveOp[])
    .map(o => o.op)
    .filter(o => o.t === 'move')

test('a chat star dragged goes where it is let go, as a move of its id; dropped on another planet it only moves, and does not connect', async () => {
  const c = canvasOn({ ...DRAG_BASE, graph: wandering() }, WIDE, TALL)
  const svg = await c.scene()
  await dragBy(c, 'fix-the-login')
  let moves = movesIn(c)
  expect(moves.length).toBe(1)
  expect(moves[0]!.to).toEqual([{ id: 'chat-abc', x: 24, y: 23 }])
  // It is drawn there, and it stays picked.
  const after = bodyIn(await c.scene(), 'fix-the-login')
  near(after.x, bodyIn(svg, 'fix-the-login').x + 4, 0.6)
  near(after.y, bodyIn(svg, 'fix-the-login').y + 3, 0.6)
  // Dropped on the planet at the upper left, it goes there, and nothing is wired to it.
  const d = canvasOn({ ...DRAG_BASE, graph: wandering() }, WIDE, TALL)
  const scene = await d.scene()
  const star = bodyIn(scene, 'fix-the-login')
  const planet = bodyIn(scene, 'explorer')
  d.pointer('down', { x: star.x, y: star.y + 0.25 })
  d.pointer('move', { x: star.x - 2, y: star.y - 3 })
  d.pointer('move', planet)
  // While it is over it, no line is drawn to say it would connect.
  expect(await said(d)).not.toContain('connect')
  d.pointer('up', planet)
  moves = movesIn(d)
  expect(moves.length).toBe(1)
  expect(moves[0]!.to![0]!.id).toBe('chat-abc')
  expect(moves[0]!.to![0]!.x).toBeLessThan(20)
  expect(moves[0]!.to![0]!.y).toBeLessThan(10)
  expect(opsSent(d)).not.toContain('"t":"connect"')
  expect(opsSent(d)).not.toContain('"t":"edge"')
})

test('a helper node whose id begins sub- is moved by a drag, as a move of its id, and is not wired', async () => {
  const props = { ...DRAG_BASE, graph: wandering() }
  const c = canvasOn(props, WIDE, TALL)
  const svg = await c.scene()
  await dragBy(c, 'helper')
  const moves = movesIn(c)
  expect(moves.length).toBe(1)
  expect(moves[0]!.to).toEqual([{ id: 'sub-1', x: 60, y: 23 }])
  near(bodyIn(await c.scene(), 'helper').x, bodyIn(svg, 'helper').x + 4, 0.6)
  // Over the other helper-less planet it only moves too.
  const d = canvasOn(props, WIDE, TALL)
  const scene = await d.scene()
  const from = bodyIn(scene, 'helper')
  const planet = bodyIn(scene, 'builder')
  d.pointer('down', { x: from.x, y: from.y + 0.25 })
  d.pointer('move', { x: from.x, y: from.y - 3 })
  d.pointer('move', planet)
  d.pointer('up', planet)
  expect(movesIn(d).length).toBe(1)
  expect(opsSent(d)).not.toContain('"t":"connect"')
})

test('key R tidies the agents and leaves a chat star and a helper where they are: no entry of either in the move', async () => {
  const c = canvasOn({ ...DRAG_BASE, graph: wandering() }, WIDE, TALL)
  await c.scene()
  c.key('r')
  const moves = movesIn(c)
  expect(moves.length).toBe(1)
  const ids = moves[0]!.to!.map(n => n.id)
  expect(ids).toContain('n1')
  expect(ids).toContain('n2')
  expect(ids).not.toContain('chat-abc')
  expect(ids).not.toContain('sub-1')
  // With nothing but chats and helpers, there is nothing to tidy and nothing is sent.
  const only = canvasOn({ ...DRAG_BASE, graph: { ...wandering(), nodes: wandering().nodes.filter(n => n.id === 'chat-abc' || n.id === 'sub-1' || n.id === 'hub') } }, WIDE, TALL)
  await only.scene()
  only.key('r')
  expect(movesIn(only).length).toBe(0)
})

/** The graph with one more planet: a new scene. */
const withExtra = (n: number) => ({ ...grouped(), nodes: [...grouped().nodes, node(`x${n}`, `extra${n}`, 20 + n, 25)] }) as unknown as Graph
const scenesOf = (c: ReturnType<typeof canvasOn>) => c.posted.filter(p => p.scene)

test('where the props acknowledge scenes, the next one is posted only when the last is acknowledged, or after a while', async () => {
  const props: Record<string, unknown> = { ...DRAG_BASE, graph: grouped() }
  const c = canvasOn(props, WIDE, TALL)
  await c.scene()
  expect(scenesOf(c).length).toBe(1)
  const nonce = c.posted[0]!.nonce!
  expect(typeof nonce).toBe('string')
  // The hooks module has started to say which scene it drew, and it has drawn none yet.
  props.sceneAck = { nonce, n: 0 }
  props.graph = withExtra(1)
  await c.scene()
  props.graph = withExtra(2)
  await c.scene()
  expect(scenesOf(c).length).toBe(1)
  // A mark for another canvas is nothing to it.
  props.sceneAck = { nonce: `${nonce}-other`, n: 1 }
  await c.scene()
  expect(scenesOf(c).length).toBe(1)
  // The first is drawn: the newest scene goes at once, and it is the newest, not the one skipped.
  const first = scenesOf(c)[0]!.scene!
  props.sceneAck = { nonce, n: first.n }
  const newest = await c.scene()
  expect(scenesOf(c).length).toBe(2)
  expect(newest).toContain('>extra2<')
  expect(scenesOf(c)[1]!.scene!.n).toBeGreaterThan(first.n)
  // Not drawn yet, and changed again: held back, then let go after SCENE_WAIT_MS.
  props.graph = withExtra(3)
  await c.scene()
  expect(scenesOf(c).length).toBe(2)
  await wait(300)
  const late = await c.scene()
  expect(scenesOf(c).length).toBe(3)
  expect(late).toContain('>extra3<')
})

test('where the props never acknowledge a scene, each new one is posted at once', async () => {
  const props: Record<string, unknown> = { ...DRAG_BASE, graph: grouped() }
  const c = canvasOn(props, WIDE, TALL)
  await c.scene()
  expect(scenesOf(c).length).toBe(1)
  for (const n of [1, 2, 3]) {
    props.graph = withExtra(n)
    const svg = await c.scene()
    expect(scenesOf(c).length).toBe(n + 1)
    expect(svg).toContain(`>extra${n}<`)
  }
})

// ---------------------------------------------------------------- the check loop's lines

test('the check loop: its lines and loop are drawn with their word and lit by phase, and picked they can be looked at but never deleted, wired or changed', () => {
  const base = JSON.parse(files().get(`${GRAPHS}/test.json`)!) as Graph
  const g: Graph = { ...base, edges: [{ id: 'chk-1-c', from: 'n1', to: 'n2', text: 'check' }, { id: 'chk-1-f', from: 'n2', to: 'n1', text: 'fix' }] }
  const key = 'chk-1-c+chk-1-f'
  const props = { graph: g, ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: false, vector: false, states: { [key]: 'verify 1/3' }, active: ['chk-1-c'] }
  const c = canvasOn(props)
  const rows = () => cellsOf(c.draw(), COLS, ROWS)
  const rowOf = (pic: ReturnType<typeof cellsOf>) => Array.from({ length: ROWS }, (_, y) => y).find(y => pic.line(y).includes('↻ 1 verify 1/3'))
  const pic = rows()
  const y = rowOf(pic)
  expect(y).toBeDefined()
  // The loop's badge picks the loop, as any: it can be looked at.
  const x = pic.line(y!).indexOf('↻ 1')
  c.tap({ x: x + 1.5, y: y! + 0.5 })
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'loop', ids: [key] })
  c.key('i')
  expect(JSON.stringify(c.posted.at(-1)!.ops)).toContain('"cmd":"details"')
  // Delete says why and sends no del; a loop picked is no loop to delete a line from.
  c.key('delete')
  expect(rows().status()).toBe('check lines are drawn, not edited')
  const sent = JSON.stringify(c.posted.map(p => p.ops))
  expect(sent).not.toContain('"t":"del"')
  expect(sent).not.toContain('"t":"connect"')
  expect(sent).not.toContain('"t":"edge"')
  expect(sent).not.toContain('"t":"loop"')
})

// ---- a check's pair: the implementer and its verifier together on a ring

/** An implementer, its verifier on a ring beside it (as the panel draws it, never saved), and the sun, in 100 by 40. */
const ringed = () =>
  ({
    ...emptyGraph('Test'),
    nodes: [node('n1', 'implementer', 20, 12), { id: 'pair-1', agent: 'verifier', x: 36, y: 12, model: 'haiku', kind: 'preset' }, node('n2', 'planner', 70, 6), sun(60, 28)],
    edges: [
      { id: 'chk-1-c', from: 'n1', to: 'pair-1', text: 'check' },
      { id: 'chk-1-f', from: 'pair-1', to: 'n1', text: 'fix' },
    ],
  }) as unknown as Graph
const RING_KEY = 'chk-1-c+chk-1-f'
const ringProps = (word: string, active: string[], extra: Record<string, unknown> = {}) => ({
  graph: ringed(),
  ack: { nonce: '', seq: 0 },
  taken: [],
  pick: { id: '', n: 0 },
  running: [],
  slug: 'test',
  fine: true,
  vector: true,
  states: { [RING_KEY]: word },
  active,
  ...extra,
})
/** The arcs the scene draws: where each starts and ends, its radius and its stroke. */
const arcsIn = (svg: string) =>
  [...svg.matchAll(/<path d="M([\d.-]+) ([\d.-]+)A([\d.-]+) ([\d.-]+) 0 0 1 ([\d.-]+) ([\d.-]+)" stroke="(#[0-9a-f]{6})"/g)].map(r => ({ s: { x: Number(r[1]), y: Number(r[2]) }, r: Number(r[3]), e: { x: Number(r[5]), y: Number(r[6]) }, c: r[7] }))

test('a check\'s pair: the two planets are drawn on one ring, the check one half and the fix the other, the word inside it, the lit half in the lit colour', async () => {
  const c = canvasOn(ringProps('verify 2/3', ['chk-1-c']), 100, 40)
  const svg = await c.scene()
  const a = bodyIn(svg, 'implementer')
  const b = bodyIn(svg, 'verifier')
  const mid = { x: ((a.x + b.x) / 2) * 7.8, y: ((a.y + b.y) / 2) * 16 }
  const R = far(a, b) / 2
  const arcs = arcsIn(svg)
  // Two halves, each an arc of the circle through both planets' middles, centred between them.
  expect(arcs).toHaveLength(2)
  for (const arc of arcs) {
    expect(Math.abs(arc.r - R)).toBeLessThan(0.6)
    for (const p of [arc.s, arc.e]) expect(Math.abs(Math.hypot(p.x - mid.x, p.y - mid.y) - R)).toBeLessThan(0.6)
  }
  // On opposite sides of the middle: the check one way, the fix back.
  const half = (arc: (typeof arcs)[number]) => ({ x: (arc.s.x + arc.e.x) / 2 - mid.x, y: (arc.s.y + arc.e.y) / 2 - mid.y })
  const [h0, h1] = [half(arcs[0]!), half(arcs[1]!)]
  expect(h0.x * h1.x + h0.y * h1.y).toBeLessThan(0)
  // The planets are opposite: equal distance from the middle, on its two sides.
  const sides = [a, b].map(p => ({ x: p.x * 7.8 - mid.x, y: p.y * 16 - mid.y }))
  expect(Math.abs(Math.hypot(sides[0]!.x, sides[0]!.y) - Math.hypot(sides[1]!.x, sides[1]!.y))).toBeLessThan(0.6)
  expect(Math.abs(sides[0]!.x + sides[1]!.x)).toBeLessThan(0.6)
  expect(Math.abs(sides[0]!.y + sides[1]!.y)).toBeLessThan(0.6)
  // Each half has its arrowhead, and the lit one (the check, while it verifies) is in the lit colour, the other in the loop's.
  expect(arcs.map(x => x.c).sort()).toEqual(['#b39bb8', '#dfa183'])
  expect(countOf(svg, '<polyline')).toBeGreaterThanOrEqual(2)
  // The word sits inside the ring, with no badge number.
  const word = /<text class="lb" x="([\d.-]+)" y="([\d.-]+)"[^>]*>verify 2\/3/.exec(svg)
  expect(word).not.toBeNull()
  expect(Math.abs(Number(word![1]) - mid.x)).toBeLessThan(1)
  expect(Math.abs(Number(word![2]) - mid.y)).toBeLessThan(16)
  expect(svg).not.toContain('↻ 1')
  // The fix half is the lit one in its turn; a finished check shows its word and lights neither half.
  const fix = arcsIn(await canvasOn(ringProps('fix 2/3', ['chk-1-f']), 100, 40).scene())
  expect(fix.map(x => x.c).sort()).toEqual(['#b39bb8', '#dfa183'])
  expect(fix.find(x => x.c === '#dfa183')!.s.x).not.toBe(arcs.find(x => x.c === '#dfa183')!.s.x)
  const done = await canvasOn(ringProps('passed', []), 100, 40).scene()
  expect(arcsIn(done).map(x => x.c)).toEqual(['#b39bb8', '#b39bb8'])
  expect(done).toContain('>passed<')
})

test('a check\'s pair follows its implementer: moved, the ring is drawn round the planets where they are now, and with no engine of pixels the two are joined by straight lines', async () => {
  const g = ringed()
  const moved = { ...g, nodes: g.nodes.map(n => (n.id === 'n1' ? { ...n, x: 24, y: 18 } : n.id === 'pair-1' ? { ...n, x: 40, y: 18 } : n)) } as Graph
  const svg = await canvasOn(ringProps('verify 1/3', ['chk-1-c'], { graph: moved }), 100, 40).scene()
  const a = bodyIn(svg, 'implementer')
  const b = bodyIn(svg, 'verifier')
  const arcs = arcsIn(svg)
  expect(arcs).toHaveLength(2)
  expect(Math.abs(arcs[0]!.r - far(a, b) / 2)).toBeLessThan(0.6)
  // An engine of whole cells has no arcs: the pair is two straight lines, and its word is the loop's badge.
  const rows = cellsOf(canvasOn(ringProps('verify 1/3', ['chk-1-c'], { fine: false, vector: false }), 100, 40).draw(), 100, 40)
  expect(Array.from({ length: 40 }, (_, y) => rows.line(y)).join('\n')).toContain('↻ 1 verify 1/3')
  expect(arcsIn(await canvasOn(ringProps('verify 1/3', ['chk-1-c'], { fine: true, vector: false }), 100, 40).scene())).toEqual([])
})

test('the verifier on a ring cannot be dragged, wired or deleted: a click picks it, and nothing of it is posted as an edit', async () => {
  const c = canvasOn(ringProps('verify 1/3', ['chk-1-c']), 100, 40)
  const svg = await c.scene()
  const b = bodyIn(svg, 'verifier')
  const spot = { x: b.x, y: b.y }
  c.tap(spot)
  expect(c.posted.at(-1)!.sel).toEqual({ kind: 'node', ids: ['pair-1'] })
  // A drag by its body, a wire from its port (the Alt key) and Delete: each is refused, none posts an op of it.
  c.pointer('down', spot)
  c.pointer('move', { x: spot.x + 8, y: spot.y + 4 })
  c.pointer('up', { x: spot.x + 8, y: spot.y + 4 })
  c.pointer('down', spot, { alt: true })
  c.pointer('move', { x: spot.x + 12, y: spot.y + 2 }, { alt: true })
  c.pointer('up', { x: spot.x + 12, y: spot.y + 2 }, { alt: true })
  c.tap(spot)
  c.key('delete')
  const sent = JSON.stringify(c.posted.map(p => p.ops))
  expect(sent).not.toContain('pair-1')
  expect(sent).not.toContain('"t":"del"')
  expect(sent).not.toContain('"t":"connect"')
  expect(sent).not.toContain('"t":"move"')
})

test('in the planets view a running pair goes round its common centre, as a team goes round its manager, and stands still where it was when the check ends', async () => {
  const steps = async (word: string, active: string[]) => {
    const c = canvasOn(ringProps(word, active), 100, 40)
    c.key('d')
    await wait(MORPH + 100)
    const svg = await c.scene()
    const impl = stepsOf(svg, 'implementer')
    const veri = stepsOf(svg, 'verifier')
    expect(veri.length).toBe(impl.length)
    return { impl, veri, svg }
  }
  /** How far across the screen the verifier is from the implementer at each step of the turn. */
  const across = (p: { impl: { x: number; y: number }[]; veri: { x: number; y: number }[] }) => p.veri.map((q, j) => q.x - p.impl[j]!.x)
  const running = await steps('verify 1/3', ['chk-1-c'])
  const ended = await steps('passed', [])
  const n = running.impl.length
  expect(n).toBeGreaterThan(8)
  // The last step closes the loop, back where the first began.
  expect(ended.impl.length).toBe(n)
  expect(n % 2).toBe(1)
  // Running: the two are a pair's width apart (not far, not on each other) at every step.
  for (let j = 0; j < n; j++) {
    const d = Math.hypot(running.veri[j]!.x - running.impl[j]!.x, running.veri[j]!.y - running.impl[j]!.y)
    expect(d).toBeGreaterThan(20)
    expect(d).toBeLessThan(170)
  }
  // They move between two frames of the turn.
  expect(Math.abs(running.veri[3]!.x - running.veri[0]!.x)).toBeGreaterThan(1)
  const live = across(running)
  const still = across(ended)
  const crossings = (xs: number[]) => xs.slice(1).filter((x, j) => Math.sign(x) !== Math.sign(xs[j]!)).length
  // Seen across the screen, a verifier that stands still in the scene crosses its implementer twice in a turn, as the view
  // goes round. One that goes round the common centre once a turn as well crosses it four times.
  expect(crossings(still)).toBe(2)
  expect(crossings(live)).toBeGreaterThanOrEqual(4)
  // A pair that stopped is a fixed thing in the scene: half a turn on, it is on the other side of the view.
  const turnSteps = n - 1
  for (let j = 0; j < turnSteps / 2; j++) expect(Math.abs(still[j + turnSteps / 2]! + still[j]!)).toBeLessThan(0.2 * Math.abs(still[j]!) + 4)
  // The pair has no lane of its own: the verifier is drawn once, and the implementer's lane is one of the planets'.
  expect(countOf(running.svg, '>verifier<')).toBe(1)
})

// ---- a body drag is always a move; a line is drawn from the port, with Alt, or by the card

/** The ops the canvas last posted, by kind. */
const kindsSent = (c: ReturnType<typeof canvasOn>) => ((c.posted.filter(p => p.ops).at(-1)?.ops ?? []) as MoveOp[]).map(o => o.op.t)

test('a planet dragged by its body and let go over another is a move set down beside it: no line, no loop, nothing on top of the other', async () => {
  const c = canvasOn({ ...DRAG_BASE, graph: wandering() }, WIDE, TALL)
  const scene = await c.scene()
  const from = bodyIn(scene, 'explorer')
  const over = bodyIn(scene, 'builder')
  c.pointer('down', { x: from.x, y: from.y + 0.25 })
  c.pointer('move', { x: from.x + 10, y: from.y + 1 })
  c.pointer('move', over)
  // Over it, the status says where it will go, and no line is drawn to the other planet.
  const drawn = await said(c)
  expect(drawn).toContain('place explorer beside builder')
  expect(drawn).not.toContain('connect explorer')
  expect(await c.scene()).not.toContain('stroke-dasharray="5 5"')
  c.pointer('up', over)
  expect(kindsSent(c)).toEqual(['move'])
  const to = movesIn(c)[0]!.to!
  expect(to.length).toBe(1)
  expect(to[0]!.id).toBe('n1')
  // It is beside builder (near it), and clear of builder's footprint by the gap (2 columns, 1 row), not only not touching it.
  const moved = { ...wandering().nodes.find(n => n.id === 'n1')!, x: to[0]!.x, y: to[0]!.y }
  const there = wandering().nodes.find(n => n.id === 'n2')!
  expect(clash(footprint(moved), footprint(there))).toBe(false)
  expect(Math.abs(to[0]!.x - there.x)).toBeLessThan(30)
  expect(await said(c)).toContain('moved explorer')
})

test('over another planet, a body drag that carries a team moves the whole team by the same step, and still adds no line', async () => {
  const c = crewOn()
  const svg = await c.scene()
  const from = bodyIn(svg, 'subcommander')
  const over = bodyIn(svg, 'smith')
  c.pointer('down', { x: from.x, y: from.y + 0.25 })
  c.pointer('move', { x: from.x + 3, y: from.y + 1 })
  c.pointer('move', over)
  c.pointer('up', over)
  expect(kindsSent(c)).toEqual(['move'])
  const to = movesOf(c.posted)[0]!
  // subcommander manages archer and smith: all three go, none of them wired.
  expect(to.map(n => n.id).sort()).toEqual(['n3', 'n4', 'n5'])
  const step = (id: string) => `${to.find(n => n.id === id)!.x - homes.get(id)!.x},${to.find(n => n.id === id)!.y - homes.get(id)!.y}`
  expect(new Set(to.map(n => step(n.id))).size).toBe(1)
})

test('a line is still drawn from the port, and by Alt on the body, and a loop from the port back onto its own planet', async () => {
  const props = { ...DRAG_BASE, graph: wandering() }
  // From the port, just right of the planet: the dashed line follows, and release connects.
  const c = canvasOn(props, WIDE, TALL)
  const scene = await c.scene()
  const from = bodyIn(scene, 'explorer')
  const over = bodyIn(scene, 'builder')
  c.pointer('down', { x: from.x + 2.6, y: from.y })
  c.pointer('move', { x: from.x + 10, y: from.y + 1 })
  expect(await said(c)).toContain('connect explorer → ?')
  c.pointer('move', over)
  expect(await said(c)).toContain('connect explorer → builder')
  c.pointer('up', over)
  expect(kindsSent(c)).toEqual(['connect'])
  expect(opsSent(c)).toContain('"from":"n1","to":"n2"')
  // Alt on the body draws a line as the port does.
  const d = canvasOn(props, WIDE, TALL)
  const s2 = await d.scene()
  const a = bodyIn(s2, 'explorer')
  const b = bodyIn(s2, 'builder')
  d.pointer('down', { x: a.x, y: a.y + 0.25 }, { alt: true as const })
  d.pointer('move', { x: a.x + 10, y: a.y + 1 }, { alt: true as const })
  d.pointer('move', b, { alt: true as const })
  d.pointer('up', b, { alt: true as const })
  expect(kindsSent(d)).toEqual(['connect'])
  // A loop on one agent: from the port, released on the same planet.
  const e = canvasOn(props, WIDE, TALL)
  const s3 = await e.scene()
  const p = bodyIn(s3, 'explorer')
  e.pointer('down', { x: p.x + 2.6, y: p.y })
  e.pointer('move', { x: p.x + 8, y: p.y + 2 })
  e.pointer('move', { x: p.x, y: p.y + 0.25 })
  e.pointer('up', { x: p.x, y: p.y + 0.25 })
  expect(kindsSent(e)).toEqual(['connect'])
  expect(opsSent(e)).toContain('"from":"n1","to":"n1"')
})

// ---- a body drop beside a planet places the whole team, clear of every other planet and in view

const team = (id: string, lead: string, members: string[]) => ({ id, name: id, lead, members, text: '' })
/** The area the canvas last posted as in view. */
const viewOf = (c: ReturnType<typeof canvasOn>) => (c.posted.filter(p => (p as { view?: unknown }).view).at(-1) as unknown as { view: { x0: number; y0: number; x1: number; y1: number } }).view
/** Every planet of `graph` moved by what the canvas last sent (a move names the planets it moves). */
const afterMove = (c: ReturnType<typeof canvasOn>, graph: Graph) => {
  const to = new Map((movesIn(c)[0]?.to ?? []).map(n => [n.id, n]))
  return graph.nodes.map(n => ({ ...n, x: to.get(n.id)?.x ?? n.x, y: to.get(n.id)?.y ?? n.y }))
}
/** Drags `name` by its body onto `onto` and lets go. */
const dropOn = async (c: ReturnType<typeof canvasOn>, name: string, onto: string) => {
  const scene = await c.scene()
  const from = bodyIn(scene, name)
  const over = bodyIn(scene, onto)
  c.pointer('down', { x: from.x, y: from.y + 0.25 })
  c.pointer('move', { x: from.x + 3, y: from.y + 1 })
  c.pointer('move', over)
  c.pointer('up', over)
}
const clearOf = (all: Graph['nodes'], ids: string[], view: { x0: number; y0: number; x1: number; y1: number }) => {
  const mine = all.filter(n => ids.includes(n.id))
  const rest = all.filter(n => !ids.includes(n.id))
  for (const n of mine) {
    const f = footprint(n)
    expect([n.id, f.x0 >= view.x0, f.y0 >= view.y0, f.x1 <= view.x1, f.y1 <= view.y1]).toEqual([n.id, true, true, true, true])
    for (const o of rest) expect([n.id, o.id, clash(footprint(n), footprint(o))]).toEqual([n.id, o.id, false])
  }
}

/** planner manages coder and reviewer on its left; builder is below and to its right; the sun far off. */
const leadership = (): Graph =>
  ({
    ...emptyGraph('Test'),
    nodes: [node('n1', 'planner', 30, 10), node('n2', 'coder', 14, 10), node('n3', 'reviewer', 14, 17), node('n4', 'builder', 40, 18), sun(62, 4)],
    teams: [team('t1', 'n1', ['n2', 'n3'])],
  }) as unknown as Graph

test('a team dropped beside a planet is set down whole: every member clear of every other planet by the gap, the same shape as before', async () => {
  const g = leadership()
  const c = canvasOn({ ...DRAG_BASE, graph: g }, WIDE, TALL)
  await dropOn(c, 'planner', 'builder')
  expect(kindsSent(c)).toEqual(['move'])
  const moved = afterMove(c, g)
  expect(movesIn(c)[0]!.to!.map(n => n.id).sort()).toEqual(['n1', 'n2', 'n3'])
  clearOf(moved, ['n1', 'n2', 'n3'], viewOf(c))
  // The team keeps its shape: each member went by the same step.
  const step = (id: string) => [moved.find(n => n.id === id)!.x - g.nodes.find(n => n.id === id)!.x, moved.find(n => n.id === id)!.y - g.nodes.find(n => n.id === id)!.y].join(',')
  expect(new Set(['n1', 'n2', 'n3'].map(step)).size).toBe(1)
  // And it is beside builder, not far off.
  expect(Math.abs(moved.find(n => n.id === 'n1')!.x - 40)).toBeLessThan(40)
})

test('a team dropped near the edge stays whole and in view', async () => {
  // The same team at the right of the view, over a planet by the edge.
  const g = {
    ...emptyGraph('Test'),
    nodes: [node('n1', 'planner', 62, 10), node('n2', 'coder', 48, 10), node('n3', 'reviewer', 48, 17), node('n4', 'builder', 70, 20), sun(20, 4)],
    teams: [team('t1', 'n1', ['n2', 'n3'])],
  } as unknown as Graph
  const c = canvasOn({ ...DRAG_BASE, graph: g }, WIDE, TALL)
  await dropOn(c, 'planner', 'builder')
  expect(kindsSent(c)).toEqual(['move'])
  const to = movesIn(c)[0]!.to!
  expect(to.map(n => n.id).sort()).toEqual(['n1', 'n2', 'n3'])
  const moved = afterMove(c, g)
  clearOf(moved, ['n1', 'n2', 'n3'], viewOf(c))
  // No member was clamped on its own: they all went by one step.
  const step = (id: string) => `${moved.find(n => n.id === id)!.x - g.nodes.find(n => n.id === id)!.x},${moved.find(n => n.id === id)!.y - g.nodes.find(n => n.id === id)!.y}`
  expect(new Set(['n1', 'n2', 'n3'].map(step)).size).toBe(1)
})

test('a sun dropped beside a planet near the top keeps its extra row above and below, and the gap', async () => {
  const g = { ...emptyGraph('Test'), nodes: [node('n1', 'builder', 44, 2), sun(14, 14)] } as unknown as Graph
  const c = canvasOn({ ...DRAG_BASE, graph: g }, WIDE, TALL)
  await dropOn(c, 'Claude Code', 'builder')
  expect(kindsSent(c)).toEqual(['move'])
  const moved = afterMove(c, g)
  const hub = moved.find(n => n.id === 'hub')!
  const f = footprint(hub)
  // The sun's footprint is a row taller each way than a planet's.
  expect(f.y1 - f.y0).toBe(7)
  clearOf(moved, ['hub'], viewOf(c))
})

test('with no room beside the planet, nothing moves and the status says so', async () => {
  // A lattice of planets fills the view, 9 columns and 6 rows apart: no footprint plus its gap fits between them, and the one place left is far from the planet it is dropped on.
  const nodes = [] as Graph['nodes']
  for (let j = 0; j < 5; j++) for (let i = 0; i < 8; i++) if (j < 4 || i < 7) nodes.push(node(`n${j * 8 + i + 1}`, `a${j * 8 + i + 1}`, 4 + i * 9, 1 + j * 6) as Graph['nodes'][number])
  const g = { ...emptyGraph('Test'), nodes: [...nodes, sun(67, 25)] } as unknown as Graph
  const c = canvasOn({ ...DRAG_BASE, graph: g }, WIDE, TALL)
  await dropOn(c, 'a1', 'a12')
  expect(kindsSent(c)).toEqual([])
  expect(movesIn(c)).toEqual([])
  expect(await said(c)).toContain('no room beside a12')
})

// ---- a council: small seats in the tiers of a Roman senate round its manager, smaller as more take a seat

/** A council of `seats` seats round its manager `lead` at (60, 12), in the senate `senateOffsets` makes, and a planet of no council beside it. */
const councilOf = (seats: number, more: (n: ReturnType<typeof node>, i: number) => Record<string, unknown> = () => ({})) => {
  const lead = { ...node('lead', 'council', 60, 12), model: 'opus' }
  const places = senateOffsets(seats, Math.PI / 2)
  const members = Array.from({ length: seats }, (_, i) => ({ ...node(`s${i}`, `seat-${i}`, lead.x + places[i]!.dx, lead.y + places[i]!.dy), ...more(node(`s${i}`, `seat-${i}`, 0, 0), i) }))
  return {
    ...emptyGraph('Test'),
    nodes: [lead, ...members, { ...node('plain', 'plain', 12, 4), pool: 3 }, sun(60, 2)],
    teams: [{ id: 'tc', name: 'council', lead: 'lead', members: members.map(m => m.id), text: '', kind: 'council' }],
  } as unknown as Graph
}
const councilOn = (g: Graph) => canvasOn({ graph: g, ack: { nonce: '', seq: 0 }, taken: [], pick: { id: '', n: 0 }, running: [], slug: 'test', fine: true, vector: true }, 220, 70)
/** The radius each planet of the scene is drawn with, by where it is: its first disc, inside the scene's scale when it has one. */
const discsIn = (svg: string) => [...svg.matchAll(/<g transform="translate\(([\d.-]+) ([\d.-]+)\)"[^>]*>(?:<g transform="scale\(([\d.]+)\)">)?<circle r="([\d.]+)"/g)].map(m => ({ x: Number(m[1]), y: Number(m[2]), r: Number(m[4]) * Number(m[3] ?? 1) }))

test('council seats are drawn smaller than a planet, and smaller as the council grows: 3 seats, 8 and 20', async () => {
  expect([1, 4, 5, 9, 10, 18, 19, 40].map(seatRadius)).toEqual([11, 11, 9, 9, 7, 7, 6, 6])
  expect(seatRadius(3)).toBeLessThan(PLANET_R)
  const seen: number[] = []
  for (const n of [3, 8, 20]) {
    const g = councilOn(councilOf(n))
    const svg = await g.scene()
    const discs = discsIn(svg)
    // One planet of no council has the full size; all the seats of the council have the one size for its seats.
    const plain = discs.find(d => Math.abs(d.x - (12 + 0.5) * CELL_W) < 1.5 && Math.abs(d.y - (4 + 1) * CELL_H) < 1.5)!
    const seats = discs.filter(d => Math.abs(d.r - seatRadius(n) * (plain.r / PLANET_R)) < 0.2)
    expect(plain.r / PLANET_R).toBeGreaterThan(0.45)
    expect(seats.length).toBeGreaterThanOrEqual(n)
    seen.push(seatRadius(n))
    expect(seatRadius(n) * (plain.r / PLANET_R)).toBeLessThan(plain.r)
  }
  expect(seen[0]!).toBeGreaterThan(seen[1]!)
  expect(seen[1]!).toBeGreaterThan(seen[2]!)
  // A seat is hit by its small disc, not by a planet's: a point 22 px out of its middle is on no seat, and 15 px out of a planet's is on it.
  const g = councilOf(3)
  const seat = g.nodes.find(n => n.id === 's1')!
  const c = { x: seat.x + 0.5, y: seat.y + 1 }
  expect(nodeAt(g, c.x, c.y)?.node.id).toBe('s1')
  expect(nodeAt(g, c.x + 22 / CELL_W, c.y)?.node.id).not.toBe('s1')
  const plainAt = { x: 12 + 0.5, y: 4 + 1 }
  expect(nodeAt(g, plainAt.x + 15 / CELL_W, plainAt.y)?.node.id).toBe('plain')
})

test('a council seat never shows a pool ×N, and a planet of no council still does', async () => {
  const g = councilOf(4, (_, i) => ({ pool: i === 0 ? 3 : undefined }))
  const svg = await councilOn(g).scene()
  expect(svg.match(/ ×\d/g)).toEqual([' ×3'])
  expect(svg).toContain('>plain<tspan class="co"> ×3</tspan>')
  expect(svg).toContain('>seat-0<')
  expect(svg).not.toContain('>seat-0<tspan')
})

test('a council of six or more is drawn without its seats\' names, still clickable; four or more sit on curved benches', async () => {
  const few = councilOn(councilOf(3))
  const fewSvg = await few.scene()
  for (const i of [0, 1, 2]) expect(fewSvg).toContain(`>seat-${i}<`)
  // Three seats: no benches.
  expect(fewSvg).not.toContain('stroke-linecap="round" opacity=".13"')
  expect(fewSvg).toContain('>council<')
  const five = await councilOn(councilOf(5)).scene()
  for (const i of [0, 1, 2, 3, 4]) expect(five).toContain(`>seat-${i}<`)
  expect(five.match(/stroke-linecap="round" opacity="\.13"/g)!.length).toBeGreaterThanOrEqual(1)
  for (const n of [6, 12, 24]) {
    const c = councilOn(councilOf(n))
    const svg = await c.scene()
    expect(svg).not.toContain('>seat-')
    expect(svg).toContain('>council<')
    expect(svg.match(/stroke-linecap="round" opacity="\.13"/g)!.length).toBeGreaterThanOrEqual(senateTiers(n))
    expect(svg.length).toBeLessThan(131072)
    // The seats are there to click: each a disc of its own, and a tap on one picks it.
    const seatDiscs = discsIn(svg).filter(d => d.r < PLANET_R * 0.8)
    expect(seatDiscs.length).toBeGreaterThanOrEqual(n)
  }
  const c = councilOn(councilOf(12))
  await c.scene()
  const g = councilOf(12)
  const seat = g.nodes.find(n => n.id === 's3')!
  c.tap({ x: seat.x + 0.5, y: seat.y + 1 })
  expect(c.posted.filter(p => p.sel).at(-1)!.sel).toEqual({ kind: 'node', ids: ['s3'] })
  // Picked, its name is drawn.
  expect(await c.scene()).toContain('>seat-3<')
})

test('a senate of any size is symmetric, packed round its manager on every side it faces, its seats clear of each other and of the manager\'s name', () => {
  for (const facing of [0, 1, 2, 3].map(k => (k * Math.PI) / 2)) {
    for (let n = 1; n <= 30; n++) {
      const spots = senateOffsets(n, facing)
      expect(spots.length).toBe(n)
      const px = spots.map(o => ({ x: o.dx * CELL_W, y: o.dy * CELL_H }))
      const r = seatRadius(n)
      // No two seats touch, and the manager's name (a box under its planet) is clear.
      px.forEach((a, i) => {
        px.slice(i + 1).forEach(b => expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(2 * r + 2))
        expect(Math.hypot(a.x, a.y)).toBeGreaterThan(PLANET_R + r)
        expect(Math.abs(a.x) < 8 * CELL_W && a.y > CELL_H * 1.5 && a.y < CELL_H * 3.5).toBe(false)
        // Grouped: even 30 seats stay within three tiers of the manager.
        expect(Math.hypot(a.x, a.y)).toBeLessThan(230)
      })
      // Mirrored about the line it faces: the seats at the same distance along it are as far to either side.
      const along = (o: { dx: number; dy: number }) => (facing === 0 ? o.dx : facing === Math.PI ? -o.dx : facing === Math.PI / 2 ? o.dy : -o.dy)
      const across = (o: { dx: number; dy: number }) => (facing === 0 || facing === Math.PI ? o.dy : o.dx)
      const key = (a: number, b: number) => `${a}:${b}`
      const have = new Set(spots.map(o => key(along(o), across(o))))
      for (const o of spots) expect(have.has(key(along(o), -across(o)))).toBe(true)
      // Tiers: the seats of one row are about as far from the manager as one another, never more rows than the size allows.
      const rows = [...new Set(px.map(a => Math.round(Math.hypot(a.x, a.y) / (2 * r + 8))))]
      expect(rows.length).toBeLessThanOrEqual(senateTiers(n) + 2)
    }
  }
  expect([1, 6, 7, 15, 16, 30].map(senateTiers)).toEqual([1, 1, 2, 2, 3, 3])
  // Three seats face a straight row below the manager, the middle one under it.
  expect(senateOffsets(3, Math.PI / 2).map(o => o.dx)).toEqual([-6, 0, 6])
  expect(seatsOf(councilOf(5)).get('s2')).toBe(5)
  expect(seatsOf(councilOf(5)).has('lead')).toBe(false)
})
