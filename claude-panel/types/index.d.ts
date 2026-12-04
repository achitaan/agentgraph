/** What is picked on the canvas: nothing, one or more agents, a line, a loop (by its cycle key), a team or a path. */
export type Pick = { kind: 'none' | 'node' | 'nodes' | 'edge' | 'loop' | 'team' | 'path'; ids: string[] }

/** One saved graph, as the graph list shows it. */
export type GraphEntry = { slug: string; name: string }

/** The sheet open under the canvas: none, the add menu, the details of the selection, or the runs. */
export type Sheet = 'none' | 'add' | 'details' | 'runs'

/**
 * What the pane shows around the canvas. A graph change alone does not touch it, so the pane is not drawn again.
 * Which graph is open (`<config>/agentgraph-panel/graphs/<slug>.json`) is kept in the hooks module, read while drawing.
 */
export type PanelUi = {
  sel: Pick
  /** Counts changes made outside the canvas (a sheet, undo), so the canvas is handed the graph again. */
  rev: number
  /** A node the canvas should pick (a new draft from the add sheet), with a counter. */
  pick: { id: string; n: number }
  /** The sheet open under the canvas. */
  sheet: Sheet
  /** The newest thing the panel did or could not do. */
  note: string
  /** The result of the newest sync to agentgraph: `Synced`, or why not. */
  sync: string
  isSyncFailed: boolean
  /** The canvas stopped (its module threw or overran): why. */
  fault: string
}

/** One loop run, as the runs sheet shows it. */
export type RunRow = {
  id: string
  /** The loop's cycle key in the graph it was started from. */
  key: string
  slug: string
  flow: string
  /** agentgraph's status: queued, running, paused, waiting, passed, failed, limit, invalid, cancelled, ... */
  status: string
  attempt: number
  /** The attempts it may take; 0 when not known. */
  limit: number
  /** Dollars spent so far; -1 when not known. */
  cost: number
  /** Seconds it has run. */
  seconds: number
  /** Dollars spent by each agent, by agent name. */
  costs: Record<string, number>
  /** The step it is on: work, review or check ("" before the first). */
  phase: string
  /** Who asks, when it waits for you. */
  asking: string
  question: string
  /** The worker is on the work you sent back. */
  isSentBack: boolean
  /** A run of settings that were not saved (Try without saving). */
  isTrial: boolean
  /** Paused on a step whose fate is unknown: resume needs redo or accept. */
  needsChoice: boolean
  reason: string
  /** While a turn runs: its agent and the turn's newest tool calls, newest first (from the turn's transcript). */
  doing?: { agent: string; steps: LiveStep[] }
}

export type Runs = { list: RunRow[] }

/** A sort of tool call, by what it works on; each has its sign on the canvas. */
export type Zone = 'files' | 'terminal' | 'search' | 'web' | 'thinking' | 'messaging' | 'tasks' | 'spawn' | 'tools'

/** One tool call a loop of this session made: its zone, its verb ("reading", "using foo"), what it was on, and how it went. */
export type LiveStep = { zone: Zone; verb: string; target: string; status: 'running' | 'completed' | 'error' }

/** What one loop of this session is doing: its newest tool call, up to five before it (newest first), and when it began. */
export type LiveLoop = LiveStep & { recent: LiveStep[]; at: number }

/**
 * What this session's loops are doing, kept from its tool calls: the main chat as `main`, each subagent by its id;
 * and the tokens its turns have used since the panel began counting (input with what the cache served or wrote, and output).
 */
export type Live = { by: Record<string, LiveLoop>; tokensIn: number; tokensOut: number }

declare module 'claude-code' {
  interface PluginState {
    'agentgraph-panel': {
      ui: Shaped<PanelUi>
      runs: Shaped<Runs>
      live: Shaped<Live>
    }
  }
}
