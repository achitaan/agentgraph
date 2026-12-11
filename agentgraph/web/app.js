(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const LIST_LIMIT = 200;
  const SEAT_NEAR = 54, COMPACT_SLOT = 66, COMPACT_IMPL_SLOT = 100, COMPACT_GROUP_GAP = 6, COMPACT_POWERS = [2, 2.6, 3.2, 3.8, 4.4, 5.2], COMPACT_TOP = 100, COMPACT_IMPL_ROW = 98, COMPACT_IMPL_FIRST = 162, COMPACT_GRID_FROM = 4;
  const EDGE = 12, SLOT = 104, GROUP_GAP = 34, SEAT_DISTANCE = 68, MEMBER_DISTANCE = 96, MEMBER_REACH = 40;
  // A full loop's agents sit on a circle of their own: neighbours RING_GAP apart, the circle never under RING_MIN.
  // A narrow canvas has little room beside the picture: there a loop of two or three is a smaller circle (n114).
  const RING_GAP = 124, RING_MIN = 82, RING_MIN_NARROW = 66, RING_MS = 240;
  // Out of the canvas counts against a place, but less than running into a circle or a name (n103).
  const RING_OUT = .25;
  const DETAIL_WIDTH = 340; // the details panel's default width beside a wide graph (style.css: --ag-detail-width); the user can drag it wider
  const READABLE_FULL = 11 / 12; // agent names are 12 px: the automatic view never shows them under 11 px; it pans instead
  // ...down to a panel 360 px wide. Narrower than that the whole picture shrinks with the panel (names 11 px at 360, about
  // 6 px at 200): the floor follows the width, never under half size.
  const NARROW_FROM = 360, NARROW_LEAST = .5;
  function readableFor(width) { return width > 0 && width < NARROW_FROM ? Math.max(NARROW_LEAST, READABLE_FULL * width / NARROW_FROM) : READABLE_FULL; }
  // The sun and its moons (n119), one model with the terminal (tui-plugin): a moon's lap round its planet, the tilt of the
  // moons' orbit planes, how much wider each next moon's orbit is (MOON_GROW, a share of the first's), the gap kept between moons and their planet at rest size, how far (in ring radii) a moon's depth is
  // from its planet's at the nearest and farthest point of its orbit, the least share of its size the 3D figure keeps
  // for its moons' orbits at rest size (n118 ruling 4: .5 with one ring, .75 with each moon's own orbit, the outer ones wider and
  // turned about the vertical: a canvas too small for both gets smaller orbits); the flare's glow (its outer edge in hub radii;
  // swelling to 1.03 it stays inside the spikes' 1.6) and how long the flare takes to die down.
  const MOON_LAP_MS = 24000, MOON_TILT = 1.1, MOON_GROW = .14, MOON_CLEAR = 8, MOON_DISC = .55, MOON_PICK = 12, MOON_LABEL = 13, MOON_DEPTH = .1, MOON_ROOM = .97, MOON_FLOOR = .86, MOON_FLOOR_NARROW = .4, FLARE_GLOW = 1.5, FLARE_DYING_MS = 700;
  let instance = 0;
  // The bottom sheet's height the user dragged to, per positions key, while the page is open (n103 item 7).
  const sheetShares = new Map();
  const STATES = { pending: 'Waiting', waiting: 'Waiting', running: 'Working', returned: 'Returned', passed: 'Passed', failed: 'Failed', blocked: 'Blocked' };
  const LOOP_STATES = { working: 'Revising', checking: 'In review', sent_back: 'Sent back', closed: 'Done', idle: 'Idle' };
  const WORK_LOOP_STATES = { working: 'Working', waiting: 'Waiting', stuck: 'Stuck', closed: 'Done', idle: 'Idle' };
  function el(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }
  function svg(tag, attrs, text) {
    const item = document.createElementNS(NS, tag);
    Object.entries(attrs || {}).forEach(([key, value]) => item.setAttribute(key, String(value)));
    if (text !== undefined) item.textContent = text;
    return item;
  }
  function text(value) { return value == null ? '' : typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value); }
  function cost(value) { return '$' + (Number(value) || 0).toFixed(2); }
  // MCP servers (read only): what the snapshot says of each, as text. A state outside this list is not trusted; a host's
  // reason is untrusted text: one line, cut at 200 characters, drawn with textContent only.
  const MCP_STATES = ['on', 'off', 'connected', 'failed', 'needs sign-in'];
  function mcpState(row) { return MCP_STATES.includes(row?.state) ? row.state : row?.enabled === false ? 'off' : 'on'; }
  function mcpReason(row) {
    if (typeof row?.reason !== 'string' || !['failed', 'needs sign-in'].includes(mcpState(row))) return '';
    return Array.from(row.reason.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
  }
  // How full and how worn the root session is, from `root.wear`; null when the snapshot has none.
  function wearOf(root) {
    const wear = root && root.wear;
    if (!wear || typeof wear !== 'object' || !Number.isFinite(Number(wear.context)) || wear.context == null) return null;
    const positive = value => (value != null && Number(value) > 0 ? Number(value) : 0);
    const context = Math.max(0, Number(wear.context)), limit = positive(wear.compact_at) || positive(wear.window) || 1000000;
    const share = Math.min(1, context / limit), summaries = Math.max(0, Math.floor(Number(wear.summaries) || 0));
    return { wear, context, limit, share, summaries, step: share >= 0.85 ? 'high' : share >= 0.6 ? 'mid' : 'low', toNext: positive(wear.compact_at) > 0 };
  }
  // The orchestrator's quiet outer arc: how full its context is against the ceiling the host asks or forces a summary at.
  function contextArcOf(root) {
    const info = wearOf(root); if (!info) return null;
    const positive = value => (value != null && Number(value) > 0 ? Number(value) : 0), ask = positive(info.wear.ask_at) || (info.toNext ? info.limit : 0), hard = positive(info.wear.hard_at), ceiling = hard || ask; // (the host sends compact_at, not ask_at: that is the ask line then)
    if (!ceiling) return null;
    return { share: Math.min(1, info.context / ceiling), level: hard && info.context >= hard * .9 ? 'hard' : ask && info.context >= ask * .85 ? 'ask' : 'ok', context: info.context, ceiling };
  }
  function contextRing() { const ring = svg('g', { class: 'ag-hub-context', 'aria-hidden': 'true', transform: 'rotate(-90)' }); ring.append(svg('circle', { class: 'ag-ctx-track' }), svg('circle', { class: 'ag-ctx-fill' })); return ring; }
  function plural(count, one, many) { return count + ' ' + (count === 1 ? one : many); }
  function wearTip(info) {
    const wear = info.wear, turns = Math.max(0, Math.floor(Number(wear.turns) || 0));
    return ['context ' + amount(info.context) + ' of ' + amount(info.limit) + (info.toNext ? ' before the next summary' : wear.window_known === false ? ' window (assumed)' : ' window'),
      info.summaries ? 'summarized ' + plural(info.summaries, 'time', 'times') : 'not summarized yet',
      turns ? plural(turns, 'turn', 'turns') : ''].filter(Boolean).join(' · ');
  }
  function amount(value) { const n = Number(value) || 0; return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(n >= 1e5 ? 0 : 1) + 'k' : String(Math.round(n)); }
  function named(labels, value) { return Object.hasOwn(labels, value) ? labels[value] : text(value); }
  function state(value) { return named(STATES, value); }
  // ---- The main chat's live detail (WEB_API.md: activity.zone, target, status, recent) ----
  // Experimental. Every tool call is sorted into a zone (web, terminal, files, search, ...) and the last few are shown as a
  // short fading trail: the two ideas of AgentMove (github.com/FoothillSolutions/agent-move, MIT). No code of it is used.
  // The hub's planet carries a "now" chip (a glyph, a verb and the target) and a row of its recent actions; the details panel
  // lists them. Every word of it reaches the page as textContent or an attribute, never as markup. Without `zone` (an older
  // back end, any other agent) none of this is drawn. The pure part sits between the markers: the test harness runs it alone.
  // live-activity:begin
  const LIVE_ZONES = ['files', 'terminal', 'search', 'web', 'thinking', 'messaging', 'tasks', 'spawn', 'tools'];
  const LIVE_STATUS = ['running', 'completed', 'error'];
  const LIVE_TRAIL = 5, LIVE_CHIP_CHARS = 26, LIVE_CHAR = 6.05;
  // One glyph for each zone on a 14 x 14 grid (a class `f` is a filled dot); `replying` is the hub writing text.
  const LIVE_GLYPHS = {
    web: [['circle', { cx: 7, cy: 7, r: 5.5 }], ['ellipse', { cx: 7, cy: 7, rx: 2.4, ry: 5.5 }], ['path', { d: 'M1.5 7h11' }]],
    terminal: [['path', { d: 'M2 3.5 6 7l-4 3.5' }], ['path', { d: 'M7.5 11h4.5' }]],
    files: [['path', { d: 'M3.5 1.5h5l3 3v8h-8z' }], ['path', { d: 'M8.5 1.5v3h3' }], ['path', { d: 'M5.5 8h4M5.5 10.5h4' }]],
    search: [['circle', { cx: 6, cy: 6, r: 3.9 }], ['path', { d: 'm9 9 3.6 3.6' }]],
    spawn: [['circle', { cx: 3.5, cy: 3, r: 1.5 }], ['circle', { cx: 3.5, cy: 11, r: 1.5 }], ['circle', { cx: 10.5, cy: 5, r: 1.5 }], ['path', { d: 'M3.5 4.5v5M10.5 6.5c0 2.4-2.6 3-7 3.4' }]],
    thinking: [['rect', { x: 1.5, y: 3, width: 11, height: 6.5, rx: 3.2 }], ['circle', { class: 'f', cx: 4.6, cy: 6.25, r: .9 }], ['circle', { class: 'f', cx: 7, cy: 6.25, r: .9 }], ['circle', { class: 'f', cx: 9.4, cy: 6.25, r: .9 }], ['path', { d: 'M4 9.5 2.8 12' }]],
    messaging: [['path', { d: 'M2 3h10v7H6.6L4 12.5V10H2z' }]],
    tasks: [['path', { d: 'm2.5 3.8 1.2 1.2 2.1-2.3M2.5 9.3l1.2 1.2 2.1-2.3M8 4.2h4M8 9.7h4' }]],
    tools: [['path', { d: 'M7 1.5 12 4.3v5.4L7 12.5 2 9.7V4.3z' }], ['path', { d: 'M2 4.3 7 7.1l5-2.8M7 7.1v5.4' }]],
    replying: [['path', { d: 'M2 3h10v7H6.6L4 12.5V10H2z' }], ['path', { d: 'M4.5 5.5h5M4.5 7.5h3' }]],
    // a planet busy with no zone to name (no activity from the back end yet): a loop arrow, "at work"
    working: [['path', { d: 'M11.5 7a4.5 4.5 0 1 1-1.4-3.3' }], ['path', { d: 'M11.6 1.6v2.8H8.8' }]],
  };
  // The verb of a tool; a tool not listed gets its zone's verb and its own name beside it.
  const LIVE_VERBS = { webfetch: 'fetching', shell: 'running', bash: 'running', execute: 'running', read: 'reading', write: 'writing', edit: 'editing', multiedit: 'editing', patch: 'editing', apply_patch: 'editing', grep: 'searching', glob: 'searching', websearch: 'searching', codesearch: 'searching', question: 'asking', skill: 'loading', subagent: 'starting', task: 'starting' };
  const LIVE_ZONE_VERBS = { web: 'browsing', terminal: 'running', files: 'reading', search: 'searching', thinking: 'thinking', messaging: 'messaging', tasks: 'planning', spawn: 'starting', tools: 'using' };
  const liveLine = (value, max) => (value == null ? '' : String(value)).replace(/\s+/g, ' ').trim().slice(0, max);
  const liveCut = (value, max) => value.length > max ? value.slice(0, max - 1).trimEnd() + '…' : value;
  function liveTaken(seconds) {
    if (!(seconds >= 0)) return '';
    return seconds < .05 ? '<0.1 s' : seconds < 60 ? (seconds < 10 ? seconds.toFixed(1) : String(Math.round(seconds))) + ' s' : Math.floor(seconds / 60) + ' min ' + String(Math.round(seconds % 60)) + ' s';
  }
  function liveOf(agent) {
    const doing = agent && agent.activity;
    if (!doing || typeof doing !== 'object') return null;
    const recent = (Array.isArray(doing.recent) ? doing.recent : []).filter(item => item && typeof item === 'object').slice(0, LIVE_TRAIL).map(item => ({
      zone: LIVE_ZONES.includes(item.zone) ? item.zone : 'tools', tool: liveLine(item.tool, 60) || 'tool', target: liveLine(item.target, 120),
      status: LIVE_STATUS.includes(item.status) ? item.status : '', seconds: Number.isFinite(item.seconds) && item.seconds >= 0 ? item.seconds : null,
    }));
    const kind = doing.kind === 'tool' || doing.kind === 'reasoning' || doing.kind === 'text' ? doing.kind : '';
    const zone = LIVE_ZONES.includes(doing.zone) ? doing.zone : kind === 'text' && recent.length ? 'replying' : '';
    if (!zone) return null;
    const tool = kind === 'tool' ? liveLine(doing.tool, 60).toLowerCase() : '';
    const target = kind === 'tool' ? liveLine(doing.target, 120) : '';
    const verb = kind === 'reasoning' ? 'thinking' : kind === 'text' ? 'replying' : LIVE_VERBS[tool] || LIVE_ZONE_VERBS[zone] || 'using';
    const status = kind === 'tool' && LIVE_STATUS.includes(doing.status) ? doing.status : '';
    const named = kind === 'tool' && tool && !LIVE_VERBS[tool];
    return { zone, kind, tool, target, status, recent, verb, named,
      chip: verb + (named ? ' ' + tool : ''), key: [zone, kind, tool, target].join('|'),
      line: verb + (named ? ' ' + tool : '') + (target ? ' · ' + target : '') };
  }
  // What a zone means in plain words (the details line "Now: ..."); a file tool that changes a file says so.
  const LIVE_NOW = { terminal: 'running a command', files: 'reading a file', search: 'searching', web: 'reading a site', messaging: 'talking to a worker', spawn: 'talking to a worker', thinking: 'thinking', tasks: 'planning', tools: 'using a tool', replying: 'replying' };
  const LIVE_EDITS = ['edit', 'multiedit', 'write', 'patch', 'apply_patch'];
  function liveNow(live) {
    if (!live) return '';
    return live.zone === 'files' && LIVE_EDITS.includes(live.tool) ? 'editing a file' : LIVE_NOW[live.zone] || '';
  }
  // How long ago the agent's newest item was written, against the snapshot's own clock: "3 s ago", "2 min ago"; nothing when unknown.
  function liveAgo(time, generated) {
    const at = Number.isFinite(Number(generated)) && Number(generated) > 0 ? Number(generated) : Date.now() / 1000;
    if (!(Number(time) > 0)) return '';
    const seconds = Math.max(0, Math.floor(at - Number(time)));
    return (seconds >= 3600 ? Math.floor(seconds / 3600) + ' h' : seconds >= 60 ? Math.floor(seconds / 60) + ' min' : seconds + ' s') + ' ago';
  }
  // What one agent has spent: the sum of its sessions' cost; '' under one cent (nothing is drawn then).
  function liveSpent(agent) {
    const sum = (Array.isArray(agent?.sessions) ? agent.sessions : []).reduce((total, session) => total + (Number(session && session.cost) > 0 ? Number(session.cost) : 0), 0);
    return sum >= .01 ? '$' + sum.toFixed(2) : '';
  }
  // The size of a worker's zone mark, by its circle (a small still glyph at its centre).
  const zoneMarkSize = r => Math.max(9, Math.min(14, Math.round((Number(r) || 0) * .42)));
  function liveGlyph(zone, size, centred) {
    const group = svg('g', { class: 'ag-live-glyph', 'aria-hidden': 'true', transform: (centred ? 'translate(' + (-size / 2) + ' ' + (-size / 2) + ') ' : '') + 'scale(' + (size / 14).toFixed(3) + ')' });
    (LIVE_GLYPHS[zone] || LIVE_GLYPHS.tools).forEach(([tag, attrs]) => group.append(svg(tag, attrs)));
    return group;
  }
  function liveTitle(item) { return item.tool + (item.target ? ': ' + item.target : '') + (item.seconds === null ? '' : ' (' + liveTaken(item.seconds) + ')') + (item.status === 'error' ? ' · failed' : ''); }
  // ---- Where each name goes (pure: boxes in, places out; no page needed) ----
  // A name is tried below its planet, above, right of it, left, then the four diagonals (below-right, below-left, above-right,
  // above-left), a small gap off the disc, and then all eight again at a second, wider gap (a place's id then ends in "+"),
  // before it gives up. Names are placed in order of standing (tier: 0 the orchestrator, 1 agents that need the user,
  // 2 working, 3 the chosen, hovered or focused, 4 the rest, 5 a group's seats), the nearer to the viewer (larger z) first
  // within a tier. A shown name never covers another shown name, ANY other planet's disc (in front of it or behind it: a name
  // over a planet behind it reads as that planet's), or a chip. A name that has no clean place is not shown, except one that
  // must be (item.forced: chosen, hovered, focused or an agent that needs the user), which is shown at the place that
  // covers least (a planet behind it before one in front). The orchestrator's name (item.claim) has first claim on its
  // spot: it is shown at its first place whatever is there, and everything else yields to it. With opts.depth (3D) the name
  // of a planet that planets in front of it cover for 60% of its disc or more is hidden (unless item.asked: chosen,
  // hovered or focused). Hysteresis: a shown name keeps its place while that place is free; when blocked it waits
  // `hold` ms before it moves or goes, and one that is hidden comes back only after a place has been free that long, so the
  // names do not jump or flicker while the view turns. A name never seen before is decided at once.
  // item: { id, w, h, asc, cx, cy, r, cr, z, tier, forced, asked, claim, dx, places, prev }; w, h, asc: the box with its
  // backing and the baseline's distance under its top; (cx, cy, r): the planet's disc as names keep clear of it, cr the disc
  // itself (default r); dx: a sideways shift of the name's centre (a narrow canvas); places: the exact ids to try, in order
  // (default labelOrder()); prev: what this returned for the item last time ({ place, shown, blockedSince, freeSince }) or nothing.
  // opts: { now, hold, gap, wide (the second gap), places, chips: [{ left, top, right, bottom }], depth (3D), bounds ({ left,
  // top, right, bottom }: the canvas; a place that leaves it is not free) }.
  // Returns { places: { id: { place, shown, held, buried, x, y, w, h, baseline, blockedSince, freeSince } }, pending }.
  const LABEL_PLACES = ['below', 'above', 'right', 'left'], LABEL_DIAGONALS = ['below-right', 'below-left', 'above-right', 'above-left'];
  function labelOrder(first) {
    const near = (Array.isArray(first) && first.length ? first : LABEL_PLACES).slice();
    LABEL_PLACES.concat(LABEL_DIAGONALS).forEach(place => { if (!near.includes(place)) near.push(place); });
    return near.concat(near.map(place => place + '+'));
  }
  const LABEL_ALL = labelOrder();
  // An implementer's name stays under its planet; when the place right under it is not free it may slide along that side (the name's
  // length times 0.17 to 0.43 either way: "below@-.26") before it is hidden.
  const LABEL_SLIDES = [.17, .26, .34, .43].flatMap(share => [-share, share].map(by => 'below@' + by));
  function labelBoxAt(item, place, gap, wide) {
    const slide = /^below@(-?[\d.]+)$/.exec(place);
    if (slide) { const at = labelBoxAt(item, 'below', gap, wide); return { left: at.left + Number(slide[1]) * item.w, top: at.top }; }
    const dx = Number(item.dx) || 0, far = place.endsWith('+'), name = far ? place.slice(0, -1) : place, g = far ? wide : gap, d = item.r * Math.SQRT1_2;
    if (name === 'above') return { left: item.cx + dx - item.w / 2, top: item.cy - item.r - g - item.h };
    if (name === 'right') return { left: item.cx + item.r + g, top: item.cy - item.h / 2 };
    if (name === 'left') return { left: item.cx - item.r - g - item.w, top: item.cy - item.h / 2 };
    if (name === 'below-right') return { left: item.cx + d + g, top: item.cy + d + g };
    if (name === 'below-left') return { left: item.cx - d - g - item.w, top: item.cy + d + g };
    if (name === 'above-right') return { left: item.cx + d + g, top: item.cy - d - g - item.h };
    if (name === 'above-left') return { left: item.cx - d - g - item.w, top: item.cy - d - g - item.h };
    return { left: item.cx + dx - item.w / 2, top: item.cy + item.r + g };
  }
  function boxMeetsBox(a, b) { return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top; }
  function boxMeetsDisc(box, d) {
    const x = Math.max(box.left, Math.min(d.cx, box.right)), y = Math.max(box.top, Math.min(d.cy, box.bottom));
    return (x - d.cx) ** 2 + (y - d.cy) ** 2 < d.r * d.r;
  }
  function discArea(box, d) { // how far a box reaches into a disc, roughly (for the least bad place)
    const x = Math.max(box.left, Math.min(d.cx, box.right)), y = Math.max(box.top, Math.min(d.cy, box.bottom));
    return Math.max(0, d.r - Math.hypot(x - d.cx, y - d.cy));
  }
  // Points over a disc (its centre, a ring at half its radius, a ring near its rim) to find how much of it other discs cover.
  const BURY_POINTS = [[0, 0]].concat(Array.from({ length: 6 }, (_, i) => [.5 * Math.cos(i * Math.PI / 3), .5 * Math.sin(i * Math.PI / 3)]), Array.from({ length: 12 }, (_, i) => [.9 * Math.cos(i * Math.PI / 6 + .26), .9 * Math.sin(i * Math.PI / 6 + .26)]));
  function discBuried(item, list, share) {
    const cr = item.cr > 0 ? item.cr : item.r, z = Number(item.z) || 0;
    if (!(cr > 0)) return false;
    const fronts = list.filter(other => other !== item && other.r > 0 && (Number(other.z) || 0) > z);
    if (!fronts.length) return false;
    let covered = 0;
    BURY_POINTS.forEach(([ux, uy]) => {
      const x = item.cx + ux * cr, y = item.cy + uy * cr;
      if (fronts.some(other => { const o = other.cr > 0 ? other.cr : other.r; return (x - other.cx) ** 2 + (y - other.cy) ** 2 < o * o; })) covered++;
    });
    return covered / BURY_POINTS.length >= share;
  }
  function placeLabels(items, opts = {}) {
    const now = Number.isFinite(opts.now) ? opts.now : 0, hold = Number.isFinite(opts.hold) ? opts.hold : 300, gap = Number.isFinite(opts.gap) ? opts.gap : 2;
    const wide = Number.isFinite(opts.wide) ? opts.wide : gap + 6, share = Number.isFinite(opts.bury) ? opts.bury : .6;
    const defaults = Array.isArray(opts.places) && opts.places.length ? opts.places : LABEL_ALL, chips = opts.chips || [], depth = !!(opts.depth ?? opts.frontOnly);
    const bounds = opts.bounds && Number.isFinite(opts.bounds.left) && Number.isFinite(opts.bounds.right) ? opts.bounds : null;
    const list = (items || []).filter(item => item && Number.isFinite(item.w) && Number.isFinite(item.cx) && Number.isFinite(item.cy));
    const sorted = list.slice().sort((a, b) => (a.tier - b.tier) || ((Number(b.z) || 0) - (Number(a.z) || 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const placed = [], out = {};
    let pending = false;
    // out of the canvas (item.bounds: this name's own canvas, e.g. an implementer's long name in a wide view, sides only)
    const outside = (box, item) => { const b = item && item.bounds && Number.isFinite(item.bounds.left) && Number.isFinite(item.bounds.right) ? item.bounds : bounds; return !!b && (box.left < b.left || box.right > b.right || box.top < b.top || box.bottom > b.bottom); };
    // 0 when nothing is covered; otherwise a measure of how much (for the least bad place).
    const cover = (item, box) => {
      let sum = 0;
      for (const other of placed) if (boxMeetsBox(box, other)) sum += 40 + Math.min(box.right, other.right) - Math.max(box.left, other.left);
      for (const chip of chips) if (boxMeetsBox(box, chip)) sum += 40 + Math.min(box.right, chip.right) - Math.max(box.left, chip.left);
      if (item && item.avoid) for (const chip of item.avoid) if (boxMeetsBox(box, chip)) sum += 40 + Math.min(box.right, chip.right) - Math.max(box.left, chip.left);
      if (outside(box, item)) sum += 400;
      for (const disc of list) {
        if (disc === item || !(disc.r > 0)) continue;
        if (boxMeetsDisc(box, disc)) sum += 40 + discArea(box, disc) + (depth && (Number(disc.z) || 0) > (Number(item.z) || 0) ? 60 : 0);
      }
      return sum;
    };
    sorted.forEach(item => {
      const prev = item.prev && typeof item.prev === 'object' ? item.prev : null;
      const order = Array.isArray(item.places) && item.places.length ? item.places : defaults;
      const boxes = new Map(order.map(place => { const at = labelBoxAt(item, place, gap, wide); return [place, { left: at.left, top: at.top, right: at.left + item.w, bottom: at.top + item.h }]; }));
      let place = order.includes(prev?.place) ? prev.place : order[0], shown = false, held = false, blockedSince = null, freeSince = null, buried = false;
      if (item.claim) {
        // The orchestrator's name: its own spot, shown whatever is there (others yield to it).
        place = order[0]; shown = true;
      } else {
        buried = depth && !item.asked && discBuried(item, list, share);
        const free = at => !buried && cover(item, boxes.get(at)) === 0;
        const firstFree = () => order.find(free) || null;
        if (!prev) {
          const at = firstFree();
          if (at) { place = at; shown = true; }
        } else if (prev.shown) {
          if (free(place)) shown = true;
          else {
            blockedSince = Number.isFinite(prev.blockedSince) ? prev.blockedSince : now;
            if (now - blockedSince < hold && !outside(boxes.get(place), item)) { shown = true; held = true; pending = true; } // (not held when it left the canvas)
            else { const at = firstFree(); if (at) { place = at; shown = true; blockedSince = null; } }
          }
        } else {
          const at = free(place) ? place : firstFree();
          if (at) {
            freeSince = Number.isFinite(prev.freeSince) ? prev.freeSince : now;
            if (now - freeSince >= hold) { place = at; shown = true; freeSince = null; } else pending = true;
          }
        }
        if (!shown && (item.forced || item.asked) && !(buried && !item.asked)) {
          // A name that must be shown goes at the place that covers least.
          let best = Infinity;
          order.forEach(at => { const c = cover(item, boxes.get(at)); if (c < best) { best = c; place = at; } });
          shown = true; held = false; blockedSince = null; freeSince = null;
          // ...unless that leaves the canvas of a name that has its own (an implementer's): never clipped, hidden.
          if (item.bounds && outside(boxes.get(place), item)) shown = false;
        }
        if (!shown) {
          // A hidden name rests at the place that covers least (inside the canvas when any is), so it never leaves the canvas unseen.
          let best = Infinity;
          order.forEach(at => { const c = cover(item, boxes.get(at)); if (c < best) { best = c; place = at; } });
        }
      }
      const box = boxes.get(place);
      if (shown) placed.push(box);
      out[item.id] = { place, shown, held, buried, x: box.left, y: box.top, w: item.w, h: item.h, baseline: box.top + (Number(item.asc) || 0), blockedSince, freeSince };
    });
    return { places: out, pending };
  }
  // The orchestrator's chip (with its row of icons): below the sun's name, above the sun, or beside it (right, then left): the
  // side that covers fewest planets, in that order when equal; it changes only after another side has been better for `hold` ms.
  // The chip is drawn over every planet, so what it covers is only what it hides of a planet (and no name may be under it).
  // chip: { cx, cy, r, s, top, bottom, width } (r the sun's radius, top/bottom the chip's and its row's reach under the centre at
  // size s = 1); planets: [{ cx, cy, r }] (the sun not among them); opts: { now, hold, prev }.
  // Returns { side, box, covers, since, dx, dy } (dx, dy: where the group moves, at size 1, from its place under the sun).
  const CHIP_SIDES = ['below', 'above', 'right', 'left'], CHIP_BESIDE = 40;
  function placeChip(chip, planets, opts = {}) {
    const now = Number.isFinite(opts.now) ? opts.now : 0, hold = Number.isFinite(opts.hold) ? opts.hold : 300, s = Number(chip.s) || 1;
    const height = chip.bottom - chip.top, width = chip.width, reach = (Number(chip.r) || 0) + CHIP_BESIDE;
    const shift = side => side === 'above' ? { dx: 0, dy: -(chip.top + chip.bottom) } : side === 'right' ? { dx: reach + width / 2, dy: -(chip.top + chip.bottom) / 2 } : side === 'left' ? { dx: -reach - width / 2, dy: -(chip.top + chip.bottom) / 2 } : { dx: 0, dy: 0 };
    const boxFor = side => {
      const { dx, dy } = shift(side), left = chip.cx + (dx - width / 2) * s, top = chip.cy + (chip.top + dy) * s;
      return { left, right: left + width * s, top, bottom: top + height * s };
    };
    const covers = {};
    const bounds = opts.bounds && Number.isFinite(opts.bounds.left) && Number.isFinite(opts.bounds.right) ? opts.bounds : null;
    // A narrow panel: a side that leaves the canvas counts against it like a planet it covers (twice over).
    CHIP_SIDES.forEach(side => { const box = boxFor(side); covers[side] = planets.reduce((sum, p) => sum + (boxMeetsDisc(box, p) ? 1 : 0), 0) + (opts.boxes || []).reduce((sum, other) => sum + (boxMeetsBox(box, other) ? 1 : 0), 0) + (bounds && (box.left < bounds.left || box.right > bounds.right || box.top < bounds.top || box.bottom > bounds.bottom) ? 2 : 0); });
    // Under the sun is where it belongs: another side only while below covers a planet that the other side does not, and back
    // under the sun as soon as that is no worse than where it is (a tie is not a reason to stay away).
    const better = CHIP_SIDES.reduce((best, side) => covers[side] < covers[best] ? side : best, 'below');
    const prev = opts.prev && CHIP_SIDES.includes(opts.prev.side) ? opts.prev : null;
    let side = prev ? prev.side : better, since = null;
    if (prev && better !== prev.side && (better === 'below' ? covers.below <= covers[prev.side] : covers[better] < covers[prev.side])) {
      since = Number.isFinite(prev.since) ? prev.since : now;
      if (now - since >= hold) { side = better; since = null; }
    }
    return { side, box: boxFor(side), covers, since, ...shift(side) };
  }
  // The chip and the trail under the hub's name, as one group around the hub's centre; r is the hub's radius.
  // `room`: the most stage units the chip may take (a narrow panel), or nothing.
  function liveGroup(live, r, fresh, room) {
    const group = svg('g', { class: 'ag-live', 'data-zone': live.zone, 'data-status': live.status, 'data-key': live.key, 'data-fresh': String(!!fresh), 'aria-hidden': 'true' });
    const fixed = 8 + 12 + 5 + 9 + live.chip.length * LIVE_CHAR + 6;
    const chars = room > 0 ? Math.max(4, Math.min(LIVE_CHIP_CHARS, Math.floor((room - fixed) / LIVE_CHAR))) : LIVE_CHIP_CHARS;
    const shown = live.target ? liveCut(live.target, chars) : '';
    const verbW = live.chip.length * LIVE_CHAR, targetW = shown.length * LIVE_CHAR;
    const width = 8 + 12 + 5 + verbW + (shown ? 6 + targetW : 0) + 9, top = r + 38, height = 20, left = -width / 2;
    // The reach of the chip and its row of icons under the hub's centre (labelsPlace puts them above when that covers fewer planets).
    group.dataset.boxW = String(width); group.dataset.boxTop = String(top - 2); group.dataset.boxBottom = String(live.recent.length ? top + height + 10 + 6.6 + 2 : top + height + 2);
    const chip = svg('g', { class: 'ag-live-chip' });
    chip.append(svg('rect', { class: 'ag-live-box', x: left, y: top, width, height, rx: height / 2 }));
    const icon = liveGlyph(live.zone, 12, true); icon.setAttribute('transform', 'translate(' + (left + 14) + ' ' + (top + height / 2) + ') ' + icon.getAttribute('transform'));
    chip.append(icon);
    chip.append(svg('text', { class: 'ag-live-verb', x: left + 25, y: top + height / 2 }, live.chip));
    if (shown) chip.append(svg('text', { class: 'ag-live-target', x: left + 25 + verbW + 6, y: top + height / 2 }, shown));
    chip.append(svg('title', {}, live.line + (live.status === 'error' ? ' (failed)' : '')));
    group.append(chip);
    if (live.recent.length) {
      const trail = svg('g', { class: 'ag-live-trail' });
      const sizes = live.recent.map((_, i) => 6.6 - i * .85), gap = 4;
      let x = -(sizes.reduce((sum, size) => sum + size * 2, 0) + gap * (sizes.length - 1)) / 2;
      live.recent.forEach((item, i) => {
        const size = sizes[i], dot = svg('g', { class: 'ag-live-dot', 'data-zone': item.zone, 'data-status': item.status, transform: 'translate(' + (x + size).toFixed(2) + ' ' + (top + height + 10).toFixed(2) + ')' });
        dot.style.opacity = (.95 - i * .17).toFixed(2); x += size * 2 + gap;
        dot.append(svg('circle', { class: 'ag-live-ring', r: size }), liveGlyph(item.zone, size * 1.3, true), svg('title', {}, liveTitle(item)));
        trail.append(dot);
      });
      group.append(trail);
    }
    return group;
  }
  // The details panel's list: newest first, a glyph, the tool, what it acted on, how long it took.
  function liveList(live) {
    const section = el('section', 'ag-detail-section ag-recent'); section.append(el('h3', '', 'Recent actions'));
    const list = el('ul', 'ag-recent-list');
    live.recent.forEach(item => {
      const row = el('li', 'ag-recent-row'); row.dataset.zone = item.zone; row.dataset.status = item.status; row.title = liveTitle(item);
      const icon = svg('svg', { class: 'ag-recent-icon', viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': 'true' }); icon.append(liveGlyph(item.zone, 14, false));
      row.append(icon, el('span', 'ag-recent-tool', item.tool), el('span', 'ag-recent-target', item.target || '—'),
        el('span', 'ag-recent-time', (item.status === 'error' ? 'failed' + (item.seconds === null ? '' : ' · ') : '') + (item.seconds === null ? '' : liveTaken(item.seconds))));
      list.append(row);
    });
    section.append(list);
    return section;
  }
  // live-activity:end
  // ---- A planet's model, as a symbol (no words): the family of its model picks one small mark for the centre of its circle ----
  // claude: six rays · openai: a hexagon with a triangle in it · gemini: a four-point star · anything else: a ring and a dot.
  function modelProvider(model) {
    const name = typeof model === 'string' ? model.toLowerCase() : '';
    if (!name) return 'other';
    if (/claude|opus|sonnet|haiku|fable|anthropic/.test(name)) return 'claude';
    if (/gpt|openai|codex/.test(name) || /(^|[^a-z0-9])(sol|astra|luna|o[134])(?![a-z])/.test(name)) return 'openai';
    if (/gemini|google|neon|carbon|flash|hydrogen/.test(name)) return 'gemini';
    return 'other';
  }
  // The model an agent runs: its own, else the one of the session working, else of its newest session.
  function modelOfAgent(agent) {
    if (typeof agent?.model === 'string' && agent.model) return agent.model;
    const sessions = (Array.isArray(agent?.sessions) ? agent.sessions : []).filter(session => session && typeof session.model === 'string' && session.model);
    return (sessions.find(session => session.busy) || sessions[0])?.model || '';
  }
  // The mark's half-size by its circle, as the zone mark's is (never more than half of a small seat's disc).
  const modelMarkR = r => Math.max(2.2, Math.min(zoneMarkSize(r) / 2, (Number(r) || 0) * .55));
  function modelGlyph(provider, R) {
    const group = svg('g', { class: 'ag-model-glyph', 'aria-hidden': 'true' });
    const at = (i, radius) => { const a = (i * 60 - 90) * Math.PI / 180; return (radius * Math.cos(a)).toFixed(2) + ' ' + (radius * Math.sin(a)).toFixed(2); };
    if (provider === 'claude') group.append(svg('path', { d: [0, 1, 2, 3, 4, 5].map(i => 'M' + at(i, R * .3) + 'L' + at(i, R)).join('') }));
    else if (provider === 'openai') {
      group.append(svg('path', { d: [0, 1, 2, 3, 4, 5].map(i => (i ? 'L' : 'M') + at(i, R)).join('') + 'Z' }), svg('path', { d: 'M' + at(0, R) + 'L' + at(2, R) + 'L' + at(4, R) + 'Z' }));
    } else if (provider === 'gemini') group.append(svg('path', { class: 'g', d: 'M0 ' + -R + ' Q0 0 ' + R + ' 0 Q0 0 0 ' + R + ' Q0 0 ' + -R + ' 0 Q0 0 0 ' + -R + ' Z' }));
    else group.append(svg('circle', { r: (R * .9).toFixed(2) }), svg('circle', { class: 'f', r: (R * .3).toFixed(2) }));
    return group;
  }
  function modelMarkOf(provider, R, className) {
    const mark = svg('g', { class: className, 'aria-hidden': 'true', 'data-provider': provider });
    mark.append(markPlate(R * 2), modelGlyph(provider, R)); return mark;
  }
  // A backplate behind a centred symbol (3D only: the style sheet shows it there), so the symbol stays sharp over the
  // sphere's highlight and shade. `size` is the symbol's whole width.
  function markPlate(size) { return svg('circle', { class: 'ag-mark-plate', r: (size * .58).toFixed(2) }); }
  // ---- end model marks ----
  // What the database confirms about a step (WEB_API.md `nodes[].liveness`), against the status the graph reports. Only
  // `live`, or no liveness at all (an older snapshot), reads as working; the others say what they are, in plain words.
  const unconfirmed = node => node?.status === 'running' && (node.liveness === 'quiet' || node.liveness === 'orphan');
  function idleFor(since, generated) {
    const at = Number.isFinite(Number(generated)) && Number(generated) > 0 ? Number(generated) : Date.now() / 1000;
    const seconds = Number(since) > 0 ? Math.max(0, Math.floor(at - Number(since))) : null;
    if (seconds === null) return 'idle';
    return 'idle ' + (seconds >= 3600 ? Math.floor(seconds / 3600) + 'h ' + Math.floor(seconds % 3600 / 60) + 'm' : seconds >= 60 ? Math.floor(seconds / 60) + 'm' : seconds + 's');
  }
  function liveWords(node, generated) {
    if (unconfirmed(node)) return node.liveness === 'orphan' ? 'Reported running · no session' : 'Reported running · ' + idleFor(node.idle_since, generated);
    return node?.liveness === 'unreported' && node.status !== 'running' ? 'Working · not marked running' : '';
  }
  function ago(time) { const s = Math.max(0, Date.now() / 1000 - (Number(time) || 0)); return s < 90 ? 'now' : s < 5400 ? Math.round(s / 60) + 'm' : s < 129600 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd'; }
  function clamp(value, min, max) { return Math.min(max, Math.max(min, value)); }
  function shorten(value) {
    const words = text(value).trim().split(/\s+/);
    const result = words.slice(0, 3).join(' ');
    return result.length > 24 ? result.slice(0, 22).trim() + '…' : result + (words.length > 3 ? '…' : '');
  }

  // A model spec ("provider/model#variant") as a short label for a button: "Sonnet 5.5 · high", "GPT-6.2 Sol Fast · xhigh".
  // A spec that does not read as words falls back to its model part as written.
  function shortModelLabel(spec) {
    if (typeof spec !== 'string' || !spec.trim()) return '';
    const [model, ...rest] = spec.trim().split('#'), variant = rest.join('#').trim();
    const raw = model.split('/').pop() || model;
    const words = raw.replace(/^claude-/i, '').split('-').filter(part => part && !/^\d{8}$/.test(part));
    const merged = [];
    words.forEach(word => {
      if (/^\d+$/.test(word) && /^\d+(\.\d+)*$/.test(merged.at(-1) || '') && merged.length) merged[merged.length - 1] += '.' + word; else merged.push(word);
    });
    const parts = [];
    merged.forEach(word => {
      const shown = /^gpt$/i.test(word) ? 'GPT' : /^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1);
      if (/^\d/.test(shown) && parts.length === 1 && parts[0] === 'GPT') parts[0] = 'GPT-' + shown; else parts.push(shown);
    });
    const base = parts.join(' ') || raw;
    return variant ? base + ' · ' + variant : base;
  }
  function fileSize(bytes) {
    const size = Number(bytes);
    if (!Number.isFinite(size) || size < 0) return '';
    return size < 1024 ? size + ' B' : size < 1048576 ? (size / 1024).toFixed(size < 10240 ? 1 : 0) + ' KB' : (size / 1048576).toFixed(1) + ' MB';
  }

  function mount(root, options) {
    if (!root || !options || typeof options.fetchSnapshot !== 'function') throw new Error('A root and fetchSnapshot are required');
    let READABLE = readableFor(root.clientWidth); // the smallest scale the automatic view uses; follows the panel's width
    let alive = true, snapshot = null, pending = null, selected = null, selectedOrigin = null;
    let initialSelection = root.dataset.initialSelection || '', detailSignature = '', highlightedStep = '', renderRevision = 0;
    const uid = 'ag-flow-' + (++instance);
    const cleanups = [], positions = new Map(), nodes = new Map(), lines = new Map(), loopViews = new Map(), workLoopViews = new Map(), openSteps = new Set();
    const openFolds = new Set();
    const lazySteps = new WeakMap();
    const camera = { x: 0, y: 0, scale: 1, initialized: false, touched: false, width: 0, height: 0 };
    // Each pan or zoom of the user's sets `own`: counted, so closing the details can tell whether the user moved the view
    // while they were open (n114).
    let ownView = false, userMoves = 0;
    Object.defineProperty(camera, 'own', { enumerable: true, get: () => ownView, set: value => { if (value) userMoves++; ownView = !!value; } });
    const pointers = new Map();
    let drag = null, pinch = null, suppressClick = false;
    // The blocker lens (the "! N" pill) and where focus goes back when the shortcut list closes.
    let blockerLens = false, lastKeysOrigin = null;
    // Drawing flows: only when the host can write the structure. A click starts a path at an agent, each
    // further click adds a step (nothing is saved yet), and Enter, a second click on the newest agent or a
    // double-click finishes it and asks the host to add the flow. Details open on a right-click (contextmenu),
    // on `i`, the context-menu key or Shift+F10, and on a touch long press; a left click never opens them.
    // A press that moves moves the agent, in every mode.
    const flowAction = options.actions && typeof options.actions.flow === 'function' ? options.actions.flow : null;
    const skillAction = options.actions && typeof options.actions.skills === 'function' ? options.actions.skills : null;
    // Skill changes asked of the host: the one pending per agent ("add:NAME", "remove:NAME" or "all"), the host's
    // answer until a snapshot shows it, and the lines said under the agent's skills after an answer.
    const skillPending = new Map(), skillOverride = new Map(), skillNotes = new Map();
    // The three back ends the details panel writes through (WEB_API.md): agents (add, remove, restore), skill text
    // (read, write, create, delete, restore) and groups ("teams" in code and files: add, members, text, remove).
    const action = name => options.actions && typeof options.actions[name] === 'function' ? options.actions[name] : null;
    // Contract n96: a host that can talk to the orchestrator runs a path ({ flow, goal }); without it the view copies
    // the run message ({ op: "prompt" } through actions.flow).
    const runAction = action('run');
    const RUN_GOAL_CHARS = 4000, RUN_GOAL_WARN = 3600;
    const goals = new Map(), runStates = new Map(), commandApplies = new Map(), pathErrors = new Map();
    const rosterAction = action('roster'), skillfileAction = action('skillfile'), teamAction = action('team');
    // Lines said in an agent's details after a change to it (added, a refused delete); the open skill's text; the
    // form a new group is being chosen in; the group line a left click picked (the target of Delete).
    const agentNotes = new Map();
    let skillView = null, teamDraft = null, pickedMember = '', formBusy = false;
    if (flowAction) root.dataset.agFlows = 'draw';
    const MOVE_PX = 5, NUDGE_PX = 12, LONG_PRESS_MS = 500, DOUBLE_MS = 500, UNDO_STEPS = 10, FLOW_TEXT_CHARS = 2000;
    // A touch press that may become a long press (details), and whether the browser's contextmenu event that a
    // keyboard opening is followed by should be swallowed.
    let hold = null, keyMenu = false;
    // One meaning per gesture. `lastClick` is the newest clean click on an agent (a drag forgets it), so two of
    // them on one lone agent within DOUBLE_MS are a double-click; `swallowClick` eats the browser's click after a
    // drag ends, and `swallowDouble` the dblclick after a double-click that was already acted on.
    let lastClick = null, swallowClick = false, swallowDouble = false;
    // The drawn flow (or loop on itself) a left click picked: marked on the canvas, the target of Delete.
    let pickedFlow = '';
    let trail = [], trailPending = false, press = null, hovered = '', busyFlows = 0, loneCancel = '';
    // Where the user put agents, per team and arrangement ("main:wide"): a body as { x, y } on the stage, a
    // council seat as { dx, dy } from its lead. Kept for the session and, where the host has localStorage, across
    // sessions under one key; an agent never moved keeps its automatic place. Nothing goes to the structure folder.
    const POSITIONS_KEY = typeof options.positionsKey === 'string' && options.positionsKey ? options.positionsKey : 'agentgraph.positions.v1';
    const moves = loadMoves();
    // The details sheet's height in a narrow pane (n103 item 7): the user's share of the pane (null: the default),
    // kept for the page and, where storage works, across reloads; clamped to the pane whenever it is used.
    // The side panel's width on a wide pane: dragged from its left edge (or with the arrow keys), kept in the page's storage.
    const DETAIL_KEY = 'agentgraph.detailWidth', DETAIL_MIN = 260, DETAIL_STEP = 24;
    let detailPx = loadDetailWidth(), detailDrag = null;
    const SHEET_KEY = POSITIONS_KEY + '.sheet', SHEET_MIN = 120, SHEET_GRAPH = 100, SHEET_FIGURES = 28;
    let sheetShare = loadSheetShare(), sheetDrag = null;
    // Presses since the last drag that moved something: a double-click counts only when its two clicks were clean.
    let cleanPresses = Infinity;
    const flowErrors = new Map(), flowHistory = [], routeViews = new Map(), freshRoutes = new Set(), timers = new Set();
    // Whether the details were open at the last resize, and the automatic view from before they opened (n103).
    let detailsWere = false, closedView = null;
    // (each council's senate as the layout made it: its seats' tiers and the seats of its seats' further sessions, see senateOf)
    let senates = new Map();
    let layoutSignature = '', layoutFrame = null, resizeFrame = null, generation = 0, renderStamp = '', layoutChange = { changed: [], steady: false };
    let arrangement = root.clientWidth > 0 && root.clientWidth <= 650 ? 'compact' : 'wide';
    let agentsByName = new Map(), stepsByAgent = new Map(), stepsById = new Map(), nodeOwners = new Map(), shownAgents = new Map();
    let visibleAgents = [], hubName = '', activeTeam = 'main';
    let teamChoice = null;
    const teamViews = new Map();
    let teamChoices = [];
    root.classList.add('agentgraph');
    root.dataset.state = 'loading';
    root.replaceChildren();
    function listen(target, name, handler, opts) {
      target.addEventListener(name, handler, opts);
      cleanups.push(() => target.removeEventListener(name, handler, opts));
    }
    root.dataset.agMotion = options.motion === 'none' ? 'none' : 'full';
    const schemePreference = ['light', 'dark'].includes(options.scheme) ? options.scheme : 'auto';
    const systemScheme = window.matchMedia('(prefers-color-scheme: dark)');
    function updateScheme() {
      if (!alive) return;
      let scheme = schemePreference;
      let source = 'override';
      if (scheme === 'auto') {
        scheme = '';
        source = 'system';
        for (let ancestor = root; ancestor; ancestor = ancestor.parentElement || ancestor.getRootNode?.().host || null) {
          const choice = ancestor.getAttribute('data-color-scheme');
          if (choice === 'light' || choice === 'dark') { scheme = choice; source = 'host'; break; }
        }
        if (!scheme) {
          const choice = document.documentElement.getAttribute('data-color-scheme');
          if (choice === 'light' || choice === 'dark') { scheme = choice; source = 'host'; }
          else scheme = systemScheme.matches ? 'dark' : 'light';
        }
      }
      root.dataset.agScheme = scheme;
      root.dataset.agSchemeSource = source;
    }
    const schemeObserver = new MutationObserver(updateScheme);
    schemeObserver.observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['data-color-scheme', 'data-theme'] });
    if (systemScheme.addEventListener) listen(systemScheme, 'change', updateScheme);
    else { systemScheme.addListener(updateScheme); cleanups.push(() => systemScheme.removeListener(updateScheme)); }
    updateScheme();

    const notice = el('div', 'ag-notice');
    notice.hidden = true;
    notice.setAttribute('role', 'status');
    const network = el('section', 'ag-network');
    network.setAttribute('aria-label', 'Agent network');
    const activity = el('div', 'ag-activity');
    activity.hidden = true; activity.setAttribute('aria-live', 'polite');
    const viewport = el('div', 'ag-viewport');
    viewport.tabIndex = 0;
    viewport.setAttribute('role', 'group');
    viewport.setAttribute('aria-label', 'Agent network');
    viewport.setAttribute('aria-keyshortcuts', 'F R N + - ArrowUp ArrowDown ArrowLeft ArrowRight Shift+Enter');
    const drawing = svg('svg', { class: 'ag-drawing', width: '100%', height: '100%', 'aria-label': 'Agents' });
    const defs = svg('defs');
    ['data', 'feedback', 'loop', 'work', 'work-stuck', 'work-closed', 'data-live', 'feedback-live', 'loop-live', 'work-live', 'route'].forEach(kind => {
      const marker = svg('marker', { id: uid + '-' + kind, viewBox: '-7 -5 9 10', refX: 0, refY: 0, markerWidth: 9, markerHeight: 10, markerUnits: 'userSpaceOnUse', orient: 'auto' });
      marker.append(svg('polyline', { class: 'ag-arrow ag-arrow-' + kind, points: '-6,-3 0,0 -6,3' }));
      defs.append(marker);
    });
    { // The arrowhead at the sun's end of a finished implementer loop's line (pointing along the line, back to the sun).
      const back = svg('marker', { id: uid + '-back', viewBox: '-7 -5 9 10', refX: 0, refY: 0, markerWidth: 9, markerHeight: 10, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse' });
      back.append(svg('polyline', { class: 'ag-arrow ag-arrow-back', points: '-6,-3 0,0 -6,3' }));
      defs.append(back);
    }
    const stage = svg('g');
    const edgeLayer = svg('g', { class: 'ag-edges', 'aria-hidden': 'true' });
    const spokeLayer = svg('g'), escalationLayer = svg('g'), flowLayer = svg('g');
    edgeLayer.append(spokeLayer, escalationLayer, flowLayer);
    // The edges' pointer bands (pack v4): a wide invisible stroke on every handoff and task-graph edge that takes the hover, the click and
    // the keyboard (the drawn edges themselves stay inert under aria-hidden). Moved with their edge; opens the edge inspector.
    const edgeHitLayer = svg('g', { class: 'ag-edge-links' });
    const nodeLayer = svg('g', { class: 'ag-nodes' });
    // A council's senate (renderSenates): its benches and the seats of its seats' further sessions, under the agents.
    const senateLayer = svg('g', { class: 'ag-senates' });
    const loopLayer = svg('g', { class: 'ag-loops' });
    const routeLayer = svg('g', { class: 'ag-routes' });
    // A group's lead joined to each member (WEB_API.md): drawn under the flows, picked by a left click like a flow.
    const teamLayer = svg('g', { class: 'ag-teams' });
    const trailLayer = svg('g', { class: 'ag-trail', 'aria-hidden': 'true' });
    const wire = svg('line', { class: 'ag-wire', 'aria-hidden': 'true' });
    wire.style.display = 'none';
    // The agent being added: a circle under the pointer until it is dropped, then the details name it.
    const draftLayer = svg('g', { class: 'ag-drafts', 'aria-hidden': 'true' });
    // The sun's flare (n119: the hub at work): spikes round its rim and a warm glow, under every line, ring, agent and name.
    const flareLayer = svg('g', { class: 'ag-flare', 'aria-hidden': 'true' });
    // The hub's ball (n119): its light, kept inside its circle.
    // The ball's light (n119): a gradient from a light at the upper left to shade at the lower right, one at rest and
    // one warmer for the working sun (colours from the style sheet).
    ['rest', 'fire'].forEach(kind => {
      const shade = svg('radialGradient', { id: uid + '-ball-' + kind, cx: .4, cy: .36, fx: .3, fy: .26, r: .72 });
      // (the working sun's core is warmer and brighter, .95 fading out by .64, with a soft shadow ring after it)
      (kind === 'fire' ? [[0, 'light', .95], [.32, 'light', .34], [.64, 'light', 0], [.8, 'dark', .1], [1, 'dark', .34]] : [[0, 'light', .9], [.3, 'light', .3], [.62, 'light', 0], [.78, 'dark', .12], [1, 'dark', .42]]).forEach(([at, tone, alpha]) => shade.append(svg('stop', { offset: at, class: 'ag-ball-' + tone + (kind === 'fire' && tone === 'light' ? ' ag-ball-fire' : ''), 'stop-opacity': alpha })));
      defs.append(shade);
    });
    // The side chat's moon (n8) is drawn in a layer of its own: it is not an agent, so it is never among the nodes.
    const sideLayer = svg('g', { class: 'ag-sidemoons' }), sideBack = svg('g', { class: 'ag-sidemoons ag-sidemoons-far' });
    // The hub's chip, drawn again over every planet and the side chat's moon in 3D (the original stays in its node for the pointer and is
    // hidden then): nothing is ever drawn over the chip's text.
    const chipLayer = svg('g', { class: 'ag-chips', 'aria-hidden': 'true' });
    chipLayer.style.pointerEvents = 'none';
    stage.append(flareLayer, edgeLayer, edgeHitLayer, teamLayer, loopLayer, routeLayer, trailLayer, wire, sideBack, senateLayer, nodeLayer, sideLayer, chipLayer, draftLayer); drawing.append(defs, stage);
    const teamLines = new Map(); // "id\nmember" -> { group, hit, line, team, member }
    const empty = el('div', 'ag-empty', 'Loading');
    viewport.append(drawing, empty);
    const panCue = el('button', 'ag-pan-cue');
    panCue.type = 'button'; panCue.hidden = true;
    viewport.append(panCue);
    const controls = el('div', 'ag-controls');
    const fit = el('button', 'ag-control ag-fit', '⌖');
    const runDetails = el('button', 'ag-control ag-run-button', '≡');
    [[fit, 'Fit'], [runDetails, 'Run details']].forEach(([button, label]) => {
      button.type = 'button'; button.setAttribute('aria-label', label); button.title = label;
    });
    // The + adds an agent: a glyph (no words) that opens a small menu of starting points anchored to it.
    const plus = el('button', 'ag-control ag-add', '+');
    plus.type = 'button'; plus.hidden = true; plus.setAttribute('aria-label', 'Add an agent'); plus.title = 'Add an agent';
    plus.setAttribute('aria-haspopup', 'menu'); plus.setAttribute('aria-expanded', 'false'); plus.setAttribute('aria-keyshortcuts', 'N');
    const addMenu = el('div', 'ag-add-menu');
    addMenu.hidden = true; addMenu.setAttribute('role', 'menu'); addMenu.setAttribute('aria-label', 'Add an agent');
    // The MCP button, right beside the menu button: a plug (no words), opening the list of all MCP servers over the graph.
    const mcpButton = el('button', 'ag-control ag-mcp-toggle');
    mcpButton.type = 'button'; mcpButton.hidden = true; mcpButton.setAttribute('aria-label', 'MCP servers'); mcpButton.title = 'MCP servers';
    mcpButton.setAttribute('aria-haspopup', 'true'); mcpButton.setAttribute('aria-expanded', 'false');
    const mcpIcon = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' });
    // Lines and a polyline only: the view's own checks keep every path in the picture for a loop's edge.
    mcpIcon.append(svg('line', { x1: 6, y1: 2, x2: 6, y2: 5 }), svg('line', { x1: 10, y1: 2, x2: 10, y2: 5 }), svg('polyline', { points: '4.5,5 11.5,5 11.5,8 10.4,10.3 8,11.2 5.6,10.3 4.5,8 4.5,5' }), svg('line', { x1: 8, y1: 11.2, x2: 8, y2: 14.5 }));
    mcpButton.append(mcpIcon);
    // The usage button, beside the others: a few bars with a line over them (no words); it opens the usage and telemetry details.
    const telemetryButton = el('button', 'ag-control ag-telemetry-toggle');
    telemetryButton.type = 'button'; telemetryButton.hidden = true; telemetryButton.setAttribute('aria-label', 'Usage & telemetry'); telemetryButton.title = 'Usage & telemetry';
    telemetryButton.setAttribute('aria-pressed', 'false'); telemetryButton.dataset.active = 'false';
    const telemetryIcon = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' });
    // Lines and a polyline only, as the plug's: the view's own checks keep every path in the picture for a loop's edge.
    telemetryIcon.append(svg('line', { x1: 3, y1: 14, x2: 3, y2: 10 }), svg('line', { x1: 7, y1: 14, x2: 7, y2: 7 }), svg('line', { x1: 11, y1: 14, x2: 11, y2: 9 }), svg('polyline', { points: '1.8,6.4 5,4.2 8.4,5.4 14,1.8' }));
    telemetryButton.append(telemetryIcon);
    const mcpPanel = el('div', 'ag-mcp-panel');
    mcpPanel.hidden = true; mcpPanel.tabIndex = -1; mcpPanel.setAttribute('role', 'region'); mcpPanel.setAttribute('aria-label', 'MCP servers');
    mcpButton.setAttribute('aria-controls', 'ag-mcp-panel-' + uid); mcpPanel.id = 'ag-mcp-panel-' + uid;
    controls.append(plus, fit, telemetryButton, mcpButton, runDetails);
    const status = el('div', 'ag-status');
    const attention = el('button', 'ag-attention');
    attention.type = 'button'; attention.hidden = true; attention.setAttribute('aria-label', 'Needs attention');
    // A refusal said where the user is looking when no details are open for it (Delete on an agent that stays):
    // shown for a few seconds in the status line, never in the graph. Screen readers hear it from the live region.
    const statusNote = el('span', 'ag-status-note');
    statusNote.hidden = true; statusNote.setAttribute('aria-hidden', 'true');
    // The execution mode's quiet pill: drawn only while the mode is Auto (nothing in Ask); it opens the run details at the mode.
    const modePill = el('button', 'ag-mode-pill', 'Auto');
    modePill.type = 'button'; modePill.hidden = true; modePill.dataset.modePill = 'auto';
    modePill.setAttribute('aria-label', 'Auto mode is on: open the run details'); modePill.title = 'Auto mode: agents do not pause to ask questions';
    // The freshness pill: drawn only while the host has stopped answering (see paintFresh); it says how old the picture is.
    const freshness = el('span', 'ag-freshness');
    freshness.hidden = true; freshness.setAttribute('role', 'status');
    status.append(activity, attention, modePill, freshness, statusNote);
    // The shortcut list (the ? key and the ? button): a small popover under the button, drawn each time it opens (keysFill), so it lists
    // only the keys that act in this host. Keys and short labels, no prose.
    const keysSheet = el('div', 'ag-keys-sheet');
    keysSheet.hidden = true; keysSheet.tabIndex = -1; keysSheet.id = 'ag-keys-' + uid; keysSheet.setAttribute('role', 'dialog'); keysSheet.setAttribute('aria-label', 'Keyboard shortcuts');
    const USAGE_OPEN = 'Open usage & telemetry', usage = el('button', 'ag-usage');
    // The usage figures are a control: one press opens the Usage view (even where the dock's own button is hidden).
    usage.type = 'button'; usage.hidden = true; usage.tabIndex = 0; usage.setAttribute('role', 'button'); usage.setAttribute('aria-label', USAGE_OPEN);
    const usageCost = el('span', 'ag-usage-cost'), usageTokens = el('span', 'ag-usage-tokens'), usageContext = el('span', 'ag-usage-context');
    usage.append(usageCost, usageTokens, usageContext);
    // n10: the total against the project's spend limit ("$7.65 / $50") and a thin line under it (see renderUsageLimit).
    const usageLimit = el('span', 'ag-usage-limit'), usageLine = el('span', 'ag-usage-line'); usageLine.append(el('i'));
    usageLimit.hidden = usageLine.hidden = true; usageLine.setAttribute('aria-hidden', 'true');
    usageCost.after(usageLimit); usage.append(usageLine);
    // The context bar: the track is the distance to the next summary, the fill is the context now.
    function renderWear(info) {
      const fill = el('i'), track = el('span', 'ag-wear-bar'), parts = [track, el('span', 'ag-wear-number', amount(info.context))];
      track.dataset.step = info.step; fill.style.width = (info.share * 100).toFixed(1) + '%'; track.append(fill);
      if (info.summaries) {
        const dots = el('span', 'ag-wear-dots');
        for (let i = 0; i < Math.min(5, info.summaries); i++) dots.append(el('i'));
        parts.push(dots, el('span', 'ag-wear-count', String(info.summaries)));
      }
      usageContext.dataset.level = String(info.wear.level || '');
      usageContext.replaceChildren(...parts);
    }
    // The pending path, for assistive technology only: nothing is written in the graph area.
    const trailStatus = el('div', 'ag-sr-only');
    trailStatus.setAttribute('role', 'status'); trailStatus.setAttribute('aria-live', 'polite');
    // ---- The top bar's right side: which host this is, Commands, ?, then the figures ----
    // The host is known from what the view is given, the same thing it checks before it falls back to "Copy run message": the OpenCode
    // Desktop panel passes actions.run (and onOpenSession); the plain page passes neither. Claude Code opens the same page and sends
    // nothing that tells it apart, so it has no tag of its own here.
    const hostDesktop = !!runAction || typeof options.onOpenSession === 'function';
    const HOST_WEB = { long: 'Web \u00b7 monitor & config', short: 'Web', why: 'Steering, stopping and side-chat input need OpenCode Desktop. Here, Run copies the run message.' };
    const tools = el('div', 'ag-tools'); tools.hidden = true;
    // A plain text tag with a dot, not a button to look at: only a dotted underline says there is more to read. It is a real button underneath
    // so the keyboard and a touch reach the note (Enter or a tap keeps it open, Escape closes it).
    const hostTag = el('button', 'ag-host');
    hostTag.type = 'button'; hostTag.hidden = hostDesktop; hostTag.setAttribute('aria-label', HOST_WEB.long);
    const hostDot = el('i', 'ag-host-dot'); hostDot.setAttribute('aria-hidden', 'true');
    hostTag.append(hostDot, el('span', 'ag-host-long', HOST_WEB.long), el('span', 'ag-host-short', HOST_WEB.short));
    const hostTip = el('div', 'ag-tip', HOST_WEB.why);
    hostTip.hidden = true; hostTip.id = 'ag-host-tip-' + uid; hostTip.setAttribute('role', 'tooltip'); hostTag.setAttribute('aria-describedby', hostTip.id);
    const macKeys = /Mac|iPhone|iPad|iPod/i.test(String((typeof navigator === 'object' && navigator && (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent)) || ''));
    const cmdKey = macKeys ? '\u2318K' : 'Ctrl K', undoKey = macKeys ? '\u2318Z' : 'Ctrl Z';
    const commandsButton = el('button', 'ag-tool ag-commands');
    commandsButton.type = 'button'; commandsButton.setAttribute('aria-label', 'Commands'); commandsButton.title = 'Commands \u00b7 ' + cmdKey;
    commandsButton.setAttribute('aria-haspopup', 'dialog'); commandsButton.setAttribute('aria-keyshortcuts', macKeys ? 'Meta+K' : 'Control+K');
    commandsButton.append(el('span', 'ag-tool-word', 'Commands'), el('span', 'ag-tool-key ag-key-long', cmdKey), el('span', 'ag-tool-key ag-key-short', macKeys ? '\u2318K' : 'K'));
    const helpButton = el('button', 'ag-tool ag-help', '?');
    helpButton.type = 'button'; helpButton.setAttribute('aria-label', 'Keyboard shortcuts'); helpButton.title = 'Keyboard shortcuts \u00b7 ?';
    helpButton.setAttribute('aria-haspopup', 'dialog'); helpButton.setAttribute('aria-expanded', 'false'); helpButton.setAttribute('aria-controls', keysSheet.id); helpButton.setAttribute('aria-keyshortcuts', '?');
    tools.append(hostTag, commandsButton, helpButton, usage);
    // The demo tour (see renderTour): one line under the top bar, only while the data is the staged demo run.
    const tourStrip = el('div', 'ag-tour');
    tourStrip.hidden = true; tourStrip.setAttribute('role', 'region'); tourStrip.setAttribute('aria-label', 'Demo tour');
    network.append(status, tools, tourStrip, viewport, controls, addMenu, mcpPanel, keysSheet, hostTip, trailStatus);
    // ---- The host tag's note: shown on hover and on focus, kept open by Enter or a tap, closed by Escape ----
    const hostNote = { pinned: false, timer: null };
    function tipPlace() {
      const pane = network.getBoundingClientRect(), anchor = hostTag.getBoundingClientRect();
      if (pane.width <= 0) return;
      const width = Math.max(120, Math.min(250, pane.width - 16));
      hostTip.style.width = width + 'px';
      hostTip.style.left = clamp(anchor.left - pane.left, 8, Math.max(8, pane.width - width - 8)) + 'px';
      hostTip.style.top = Math.max(8, anchor.bottom - pane.top + 6) + 'px';
    }
    function tipShow() {
      clearTimeout(hostNote.timer);
      if (!hostTag.getClientRects().length || !keysSheet.hidden) return;
      hostTip.hidden = false; tipPlace();
    }
    function tipHide(force) {
      clearTimeout(hostNote.timer);
      if (!force && hostNote.pinned) return;
      hostNote.pinned = false; hostTip.hidden = true;
    }
    // A short wait before it goes, so the pointer can cross the gap into the note and read it.
    function tipLater() { clearTimeout(hostNote.timer); hostNote.timer = later(() => { if (!hostTip.matches(':hover') && !(document.activeElement === hostTag && hostTag.matches(':focus-visible'))) tipHide(); }, 200); }
    listen(hostTag, 'pointerenter', event => { if (event.pointerType !== 'touch') tipShow(); });
    listen(hostTag, 'pointerleave', tipLater);
    listen(hostTip, 'pointerleave', tipLater);
    listen(hostTag, 'focus', tipShow);
    listen(hostTag, 'blur', () => tipHide(true));
    listen(hostTag, 'click', () => { if (hostNote.pinned && !hostTip.hidden) tipHide(true); else { tipShow(); hostNote.pinned = !hostTip.hidden; } });
    listen(document, 'pointerdown', event => { if (!hostTip.hidden && !hostTag.contains(event.target) && !hostTip.contains(event.target)) tipHide(true); }, true);
    listen(document, 'keydown', event => {
      if (event.key !== 'Escape' || hostTip.hidden) return;
      tipHide(true);
      if (document.activeElement === hostTag) { event.preventDefault(); event.stopPropagation(); }
    }, true);
    cleanups.push(() => clearTimeout(hostNote.timer));
    // ---- The demo tour ----
    // Only for the staged run (snapshot.source "demo"), and only for the stops that exist in the data. Each action is the same call a click on
    // that thing makes (focusStep, select): there is no second way in. Dismissed for good where the browser keeps it, for the session where not.
    const TOUR_KEY = 'agentgraph.tour.v1';
    const tour = { gone: false, visited: new Set(), sig: '', items: new Map(), sentence: null };
    function tourStore() { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch (_) { return null; } }
    function tourDismissed() {
      if (tour.gone) return true;
      try { if (new URLSearchParams(location.search).get('tour') === '1') return false; } catch (_) { /* no address to read */ }
      try { return tourStore()?.getItem(TOUR_KEY) === 'dismissed'; } catch (_) { return false; }
    }
    function tourTargets() {
      if (!snapshot || snapshot.source !== 'demo') return [];
      const list = [];
      if (stepsById.has('n6')) list.push({ id: 'n6', long: 'Stalled lane', short: 'n6', name: 'Stalled lane, n6', go: () => focusStep('n6') });
      if (stepsById.has('n9')) list.push({ id: 'n9', long: 'Refuted review', short: 'n9', name: 'Refuted review, n9', go: () => focusStep('n9') });
      if (sideInfo()) list.push({ id: 'chat', long: 'Side chat', short: 'Chat', name: 'Side chat', go: button => select('sidechat', '', button) });
      return list;
    }
    function tourDismiss() {
      tour.gone = true;
      try { tourStore()?.setItem(TOUR_KEY, 'dismissed'); } catch (_) { /* kept for this session only */ }
      const had = tourStrip.contains(document.activeElement);
      renderTour();
      if (had) viewport.focus({ preventScroll: true });
    }
    function tourBuild(targets) {
      tourStrip.textContent = ''; tour.items = new Map();
      tour.sentence = el('span', 'ag-tour-say'); tour.sentence.setAttribute('aria-live', 'polite');
      const dismiss = el('button', 'ag-close ag-tour-x', '\u00d7'); dismiss.type = 'button'; dismiss.setAttribute('aria-label', 'Dismiss tour'); dismiss.title = 'Dismiss tour';
      listen(dismiss, 'click', tourDismiss);
      tourStrip.append(el('span', 'ag-flag ag-tour-tag', 'Demo'), tour.sentence);
      targets.forEach(target => {
        const button = el('button', 'ag-text-button ag-tour-go'); button.type = 'button';
        const mark = el('span', 'ag-tour-mark'); mark.setAttribute('aria-hidden', 'true');
        button.append(mark, el('span', 'ag-tour-long', target.long), el('span', 'ag-tour-short', target.short));
        listen(button, 'click', () => { tour.visited.add(target.id); tourMarks(); target.go(button); });
        tour.items.set(target.id, { button, mark, target });
        tourStrip.append(button);
      });
      tourStrip.append(dismiss);
    }
    function tourMarks() {
      let n = 0, all = tour.items.size > 0;
      tour.items.forEach(({ button, mark, target }) => {
        const seen = tour.visited.has(target.id); n++;
        mark.textContent = seen ? '\u2713' : String(n); all = all && seen;
        button.setAttribute('aria-label', target.name + (seen ? ', visited' : '')); button.dataset.visited = String(seen);
      });
      const text = all ? 'That is the tour. Press ? for shortcuts.' : 'A staged run. Start here:';
      if (tour.sentence.textContent !== text) tour.sentence.textContent = text;
      tourStrip.dataset.done = String(all);
    }
    function tourSizing() { network.dataset.tour = tourStrip.hidden ? '' : 'on'; if (tourStrip.hidden) delete network.dataset.tour; }
    function renderTour() {
      const targets = tourDismissed() ? [] : tourTargets();
      const was = tourStrip.hidden;
      tourStrip.hidden = !targets.length;
      if (targets.length) {
        const sig = targets.map(target => target.id).join('|');
        if (sig !== tour.sig) { tour.sig = sig; tourBuild(targets); }
        tourMarks();
      }
      tourSizing();
      if (was !== tourStrip.hidden) scheduleResize();
    }
    const detail = el('aside', 'ag-detail');
    detail.hidden = true; detail.setAttribute('aria-label', 'Details');
    const detailHeader = el('div', 'ag-detail-header');
    const eyebrow = el('div', 'ag-eyebrow');
    const close = el('button', 'ag-close', '×');
    close.type = 'button'; close.setAttribute('aria-label', 'Close');
    detailHeader.append(eyebrow, close);
    const detailScroll = el('div', 'ag-detail-scroll');
    // The sheet's grab handle (narrow panes only): dragging it or its arrow keys resize the sheet, nothing else.
    const sheetHandle = el('div', 'ag-sheet-handle');
    sheetHandle.tabIndex = 0; sheetHandle.setAttribute('role', 'separator'); sheetHandle.setAttribute('aria-orientation', 'horizontal'); sheetHandle.setAttribute('aria-label', 'Details height');
    // The side panel's grab handle (wide panes only): a drag on its left edge, or Arrow keys, set the panel's width.
    const widthHandle = el('div', 'ag-width-handle');
    widthHandle.tabIndex = 0; widthHandle.setAttribute('role', 'separator'); widthHandle.setAttribute('aria-orientation', 'vertical'); widthHandle.setAttribute('aria-label', 'Sidebar width');
    widthHandle.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight Home End'); widthHandle.title = 'Drag to resize · double-click to reset';
    detail.append(widthHandle, sheetHandle, detailHeader, detailScroll); root.append(notice, network, detail);

    function renderActivity() {
      const working = snapshot ? visibleAgents.filter(agent => agent.busy > 0).length : 0;
      activity.hidden = !working;
      activity.textContent = working ? working + ' working' : '';
      activity.dataset.active = String(working > 0);
      const alerts = snapshot ? attentionAgents().size : 0;
      attention.hidden = !alerts; attention.textContent = alerts ? '! ' + alerts : '';
      // The marker says what it counts; its details list them.
      const said = alerts === 1 ? '1 agent needs attention' : alerts + ' agents need attention';
      attention.setAttribute('aria-label', alerts ? said + ': show only what is blocked' : 'Needs attention'); attention.title = alerts ? said : '';
      renderModePill();
      tools.hidden = !snapshot; renderTour();
      usage.hidden = !snapshot;
      if (!snapshot) return;
      usageCost.textContent = cost(snapshot.totals?.cost);
      renderUsageLimit();
      usageTokens.textContent = amount(snapshot.totals?.tokens_in) + '↑ ' + amount(snapshot.totals?.tokens_out) + '↓';
      const info = wearOf(snapshot.root);
      usageContext.hidden = !info && !snapshot.root?.context;
      let tip = '';
      if (info) { renderWear(info); tip = wearTip(info); }
      else { delete usageContext.dataset.level; usageContext.textContent = snapshot.root?.context ? 'ctx ' + amount(snapshot.root.context) : ''; }
      // The burn rate and the time to the cap, one line (only when there is something to say: a rate, or a cap).
      const burn = burnLine(); usage.dataset.burn = burn;
      if (burn !== 'Burn —') tip = tip ? tip + '\n' + burn : burn;
      if (tip) usage.title = tip; else usage.removeAttribute('title');
      fitFigures();
    }
    // The figures keep one row in the pane the details leave (beside or above them), never overlapping: what does not
    // fit goes, least important first: the summary dots, the token figure, the host tag's words (its dot stays, the note stays), the context bar, the working count. The
    // cost and the red "! N" always stay. Measured, because the pane (not the whole view) is what has to hold them.
    const FIGURE_DROPS = ['ag-drop-dots', 'ag-drop-tokens', 'ag-drop-host', 'ag-drop-context', 'ag-drop-counts'];
    function figuresFit() {
      const pane = network.getBoundingClientRect();
      if (pane.width <= 0 || tools.hidden || !tools.getClientRects().length) return true;
      const box = tools.getBoundingClientRect();
      const left = [...status.children].filter(item => !item.hidden && item.getClientRects().length).map(item => item.getBoundingClientRect().right);
      return box.left >= pane.left + 4 && (!left.length || Math.max(...left) + 8 <= box.left);
    }
    function fitFigures() {
      if (!alive) return;
      // In a pane of 440 px or less the top bar's Commands and ? buttons are icon-sized, the host tag and the demo tour use their short words.
      const bar = network.clientWidth > 0 && network.clientWidth <= 440 ? 'short' : 'full';
      if (network.dataset.bar !== bar) network.dataset.bar = bar;
      network.classList.remove(...FIGURE_DROPS);
      for (const drop of FIGURE_DROPS) { if (figuresFit()) return; network.classList.add(drop); }
    }
    // A step reported as running that the database does not confirm: quiet (no recent activity), an orphan (no session), or a
    // streaming turn that stopped moving. It is drawn as a calm hollow dashed ring, never as a pulse: still and open means
    // "not verified live", solid and breathing means working.
    function quietOf(node) {
      if (!node || node.status !== 'running') return null;
      if (node.liveness === 'orphan') return { liveness: 'orphan', words: 'No session' };
      if (node.stuck_streaming === true) return { liveness: 'quiet', words: 'Stuck streaming' };
      if (node.liveness === 'quiet') return { liveness: 'quiet', words: 'Quiet' };
      return null;
    }
    // The quiet look of each planet (an orphan outranks quiet): agent name -> 'quiet' | 'orphan'.
    function quietAgents() {
      const found = new Map();
      (snapshot?.graph?.nodes || []).forEach(node => {
        const quiet = quietOf(node), owner = nodeOwners.get(node.id);
        if (!quiet || !owner || owner === hubName || !shownAgents.has(owner)) return;
        if (!found.has(owner) || quiet.liveness === 'orphan') found.set(owner, quiet.liveness);
      });
      return found;
    }
    // Agents the user should look at: a step that failed, is blocked, stalled or quiet,
    // a work loop that is stuck, or work a reviewer sent back.
    function attentionAgents() {
      const found = new Map();
      (snapshot?.graph?.nodes || []).forEach(node => {
        const quiet = quietOf(node);
        if (!['failed', 'blocked'].includes(node.status) && !node.stalled && !quiet) return;
        const owner = nodeOwners.get(node.id);
        if (owner && shownAgents.has(owner) && !found.has(owner)) found.set(owner, node.stalled ? 'Stuck' : quiet ? quiet.words : state(node.status));
      });
      canvasWorkLoops().forEach(loop => { if (loop.state === 'stuck' && !found.has(loop.agent)) found.set(loop.agent, 'Stuck'); });
      implLoops().forEach(loop => { if (loop.state === 'stuck' && shownAgents.has(loop.planet) && !found.has(loop.planet)) found.set(loop.planet, 'Stuck'); });
      canvasLoops().forEach(loop => { if (loop.state === 'sent_back' && !found.has(loop.worker)) found.set(loop.worker, 'Sent back'); });
      return found;
    }
    function usageOf(sessions) {
      const known = sessions.filter(session => session.context), current = known.find(session => session.busy) || known[0];
      return { cost: sessions.reduce((sum, s) => sum + (Number(s.cost) || 0), 0), sent: sessions.reduce((sum, s) => sum + (Number(s.tokens_in) || 0), 0), received: sessions.reduce((sum, s) => sum + (Number(s.tokens_out) || 0), 0), context: current?.context || 0 };
    }
    function stats(parent, used) {
      const grid = el('div', 'ag-stats');
      [['Spent', cost(used.cost)], ['In', amount(used.sent)], ['Out', amount(used.received)], ['Context', used.context ? amount(used.context) : '']].forEach(([label, value]) => {
        if (!value) return;
        const cell = el('div', 'ag-stat'); cell.append(el('span', 'ag-stat-label', label), el('span', 'ag-stat-value', value)); grid.append(cell);
      });
      parent.append(grid);
    }
    function showEmpty() {
      empty.hidden = visibleAgents.length > 0;
      empty.textContent = root.dataset.state === 'loading' ? 'Loading' : root.dataset.state === 'error' ? 'Unavailable' : 'No agents';
    }

    // Names kept inside the canvas depend on where the camera is: when it moves they are placed again (narrow panels, implementers' names).
    let labelsLive = false;
    function transform() {
      stage.setAttribute('transform', 'translate(' + camera.x + ' ' + camera.y + ') scale(' + camera.scale + ')');
      updatePanCue();
      if (labelsLive && !orbit.shown && implLoops().length) labelsPlace();
    }
    // What an agent takes up round its centre: its circle, its name and its busy count (top right).
    function extentOf(p) {
      // A seat of a crowded senate has no name drawn (only on hover or focus): its circle alone.
      if (p.crowd) return { left: -p.r - 4, right: p.r + 4, top: -p.r - 4, bottom: p.r + 4 };
      // An implementer's planet carries its loop's ring round it and its name under it.
      const loop = p.looped ? p.r + 13 : 0;
      return { left: Math.min(-p.r - 14, p.labelMin ?? -40, -loop), right: Math.max(p.r + 14, p.labelMax ?? 40, loop), top: Math.min(-p.r - (p.labelUp ? 26 : 16), -loop), bottom: Math.max(p.r + (p.labelUp ? 16 : 28), loop, loop ? (p.labelBottom ?? 0) + 5 : 0) };
    }
    // extentOf, widened to where the name really is drawn once names have been placed (p.placedBox): a name set above its planet
    // (a crowded neighbourhood) reaches past the usual room under it, and the agent opened must come into view with it.
    function revealExtentOf(p) {
      const e = extentOf(p), named = p.crowd ? null : p.placedBox;
      return named ? { left: Math.min(e.left, named.left - 2), right: Math.max(e.right, named.right + 2), top: Math.min(e.top, named.top - 2), bottom: Math.max(e.bottom, named.bottom + 2) } : e;
    }
    // What the hub's drawn chip (with its trail) takes up round the hub's centre, on the side it is on now; null when there is none
    // (and in 3D, where it is not drawn).
    function chipReach(p) {
      if (orbit.shown && orbit.view) return null;
      const group = nodes.get(hubName)?.querySelector(':scope > .ag-live'), width = Number(group?.dataset.boxW), top = Number(group?.dataset.boxTop), bottom = Number(group?.dataset.boxBottom);
      if (!group || !(width > 0) || !Number.isFinite(top) || !Number.isFinite(bottom)) return null;
      const side = group.dataset.side, beside = (Number(p.r) || 0) + CHIP_BESIDE + width;
      return side === 'above' ? { left: -width / 2, right: width / 2, top: -bottom, bottom: -top }
        : side === 'right' ? { left: 0, right: beside, top: -(bottom - top) / 2, bottom: (bottom - top) / 2 }
        : side === 'left' ? { left: -beside, right: 0, top: -(bottom - top) / 2, bottom: (bottom - top) / 2 }
        : { left: -width / 2, right: width / 2, top, bottom };
    }
    function graphBounds() {
      // (Where agents are going: a fit during a glide fits where it ends.)
      const points = visibleAgents.map(a => finalOf(a.name)).filter(Boolean);
      if (!points.length) return null;
      const spans = points.map(p => { const e = extentOf(p); return { left: p.x + e.left, right: p.x + e.right, top: p.y + e.top, bottom: p.y + e.bottom }; });
      // And the seats of a senate's further sessions, round their council.
      senates.forEach((senate, lead) => { const p = finalOf(lead); if (p) senate.extras.forEach(extra => spans.push({ left: p.x + extra.dx - senate.r - 4, right: p.x + extra.dx + senate.r + 4, top: p.y + extra.dy - senate.r - 4, bottom: p.y + extra.dy + senate.r + 4 })); });
      // The hub's chip and trail hang off its circle (below it, above it or beside it): the view keeps room for them, so a chip
      // that has moved off the bottom is not cut at the panel's edge.
      const hubPoint = hubName ? finalOf(hubName) : null, wing = hubPoint && chipReach(hubPoint);
      if (wing) spans.push({ left: hubPoint.x + wing.left, right: hubPoint.x + wing.right, top: hubPoint.y + wing.top, bottom: hubPoint.y + wing.bottom });
      // And every loop's circle (n114): the fit shows it, and a drag reaches it.
      spans.push(...ringBoxes());
      return {
        left: Math.min(...spans.map(b => b.left)),
        right: Math.max(...spans.map(b => b.right)),
        top: Math.min(...spans.map(b => b.top)),
        bottom: Math.max(...spans.map(b => b.bottom))
      };
    }
    // The box (drawing units) of each loop's circle, of the loops through any of `names` (all when omitted): the circle
    // through its agents where they are going (a glide in progress), and as drawn (a step that bows round an agent).
    function ringBoxes(names) {
      const boxes = [];
      routes().forEach(flow => {
        const start = loopStart(flow.path), ring = start >= 0 ? [...new Set(flow.path.slice(start, -1))] : [];
        if (ring.length < 2 || (names && !ring.some(name => names.has(name)))) return;
        const p = ring.map(finalOf);
        if (p.some(point => !point)) return;
        let cx = (p[0].x + p[1].x) / 2, cy = (p[0].y + p[1].y) / 2, r = Math.hypot(p[1].x - p[0].x, p[1].y - p[0].y) / 2;
        if (p.length > 2) {
          const [a, b, c] = p, d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
          if (Math.abs(d) > 1e-6) {
            const aa = a.x * a.x + a.y * a.y, bb = b.x * b.x + b.y * b.y, cc = c.x * c.x + c.y * c.y;
            cx = (aa * (b.y - c.y) + bb * (c.y - a.y) + cc * (a.y - b.y)) / d; cy = (aa * (c.x - b.x) + bb * (a.x - c.x) + cc * (b.x - a.x)) / d; r = Math.hypot(a.x - cx, a.y - cy);
          }
        }
        const box = { left: cx - r - 6, right: cx + r + 6, top: cy - r - 6, bottom: cy + r + 6 };
        if (!glideState) routeViews.get(flow.id)?.steps.forEach(({ line }) => {
          const b = line.dataset.step === 'loop' && line.getBBox?.();
          if (b && (b.width || b.height)) { box.left = Math.min(box.left, b.x - 4); box.right = Math.max(box.right, b.x + b.width + 4); box.top = Math.min(box.top, b.y - 4); box.bottom = Math.max(box.bottom, b.y + b.height + 4); }
        });
        boxes.push(box);
      });
      return boxes;
    }
    function updatePanCue() {
      const bounds = graphBounds(), height = viewport.clientHeight;
      const below = !!bounds && bounds.bottom * camera.scale + camera.y > height + 1;
      const above = !!bounds && bounds.top * camera.scale + camera.y < -1;
      panCue.hidden = arrangement !== 'compact' || (!below && !above);
      panCue.dataset.direction = below ? 'down' : 'up';
      panCue.textContent = below ? '↓' : '↑';
      panCue.setAttribute('aria-label', below ? 'More below' : 'More above');
    }
    // The cost and context figures and the status line float over the top of the canvas, the controls over its
    // lower corner (canvas coordinates, with a 2 px margin). The graph is placed clear of them wherever panning can.
    // (The top bar's tag and buttons share the band above the figures, which every graph keeps clear: the figures stand for the whole row.)
    function coverRects() {
      const view = viewport.getBoundingClientRect();
      return [usage, status, controls, orbitDock].filter(item => !item.hidden && item.getClientRects().length).map(item => {
        const b = item.getBoundingClientRect();
        return { left: b.left - view.left - 2, right: b.right - view.left + 2, top: b.top - view.top - 2, bottom: b.bottom - view.top + 2 };
      }).filter(b => b.right - b.left > 6 && b.bottom - b.top > 6 && b.bottom > 0 && b.top < view.height);
    }
    // How far down the top band (the figures and the status line) reaches.
    function topInset() { return Math.max(8, ...coverRects().filter(b => b.top < 24).map(b => b.bottom)); }
    // After the camera is placed automatically: when a circle, name or count would sit under one of the covers,
    // the smallest vertical (else horizontal) shift that clears every cover, within the pan limits (and keeping
    // `keep`, the agent just brought into view, inside the canvas).
    function clearOfCovers(keep) {
      const covers = coverRects(), width = viewport.clientWidth, height = viewport.clientHeight, s = camera.scale;
      if (!covers.length || !width || !height) return;
      const boxes = visibleAgents.map(a => positions.get(a.name)).filter(Boolean).map(p => { const e = extentOf(p); return { left: (p.x + e.left) * s + camera.x, right: (p.x + e.right) * s + camera.x, top: (p.y + e.top) * s + camera.y, bottom: (p.y + e.bottom) * s + camera.y }; });
      const hits = (dx, dy) => boxes.some(b => {
        const l = Math.max(b.left + dx, 0), r = Math.min(b.right + dx, width), t = Math.max(b.top + dy, 0), d = Math.min(b.bottom + dy, height);
        return r - l > .5 && d - t > .5 && covers.some(c => Math.min(r, c.right) - Math.max(l, c.left) > .5 && Math.min(d, c.bottom) - Math.max(t, c.top) > .5);
      });
      if (!hits(0, 0)) return;
      const bounds = graphBounds(), limits = axis => {
        if (arrangement !== 'compact' || !bounds) return axis === 'y' ? [-height * .3, height * .3] : [-width * .3, width * .3];
        if (axis === 'y') return [height - 8 - bounds.bottom * s - camera.y, topInset() - bounds.top * s - camera.y].sort((a, b) => a - b);
        return [width - 2 - bounds.right * s - camera.x, 2 - bounds.left * s - camera.x].sort((a, b) => a - b);
      };
      const shifts = axis => {
        const [low, high] = limits(axis), out = new Set();
        boxes.forEach(b => covers.forEach(c => { if (axis === 'y') { out.add(c.bottom - b.top + 1); out.add(c.top - b.bottom - 1); } else { out.add(c.right - b.left + 1); out.add(c.left - b.right - 1); } }));
        return [...out].filter(d => d >= low - .01 && d <= high + .01).sort((a, b) => Math.abs(a) - Math.abs(b));
      };
      const kept = keep && (() => { const e = revealExtentOf(keep); return { left: (keep.x + e.left) * s + camera.x, right: (keep.x + e.right) * s + camera.x, top: (keep.y + e.top) * s + camera.y, bottom: (keep.y + e.bottom) * s + camera.y }; })();
      const inside = (dx, dy) => !kept || (kept.left + dx >= 0 && kept.right + dx <= width && kept.top + dy >= 0 && kept.bottom + dy <= height);
      const dy = shifts('y').find(d => inside(0, d) && !hits(0, d));
      if (dy !== undefined) { camera.y += dy; return; }
      const dx = shifts('x').find(d => inside(d, 0) && !hits(d, 0));
      if (dx !== undefined) camera.x += dx;
    }
    // The sidebar keeps a readable scale: what does not fit is reached by
    // panning, and the picture stays centred on the orchestrator.
    // `steady` (n103): a view already placed stays where it is while the whole graph is in it (no re-centring).
    function clampPan(steady) {
      if (arrangement !== 'compact') return;
      const bounds = graphBounds();
      if (!bounds) return;
      const width = viewport.clientWidth, height = viewport.clientHeight;
      // Panned to the top, the topmost agent sits below the figures.
      const top = topInset() - bounds.top * camera.scale, bottom = height - 8 - bounds.bottom * camera.scale;
      camera.y = bottom >= top ? (steady ? clamp(camera.y, top, bottom) : (top + bottom) / 2) : clamp(camera.y, bottom, top);
      const left = 2 - bounds.left * camera.scale, right = width - 2 - bounds.right * camera.scale;
      camera.x = right >= left ? clamp(steady ? camera.x : width / 2, left, right) : clamp(camera.x, right, left);
    }
    // After the picture changed under a view the user placed: it is not pulled to the picture's new edges (n114), only
    // back to it when none of it is left in view. (The pan limits apply again as soon as the user pans.)
    function holdPan() {
      const b = graphBounds(), s = camera.scale;
      if (!b || b.right * s + camera.x < 0 || b.left * s + camera.x > viewport.clientWidth || b.bottom * s + camera.y < 0 || b.top * s + camera.y > viewport.clientHeight) clampPan(true);
    }
    // Zooming out (wheel, pinch, keys) stops before names go under 11 px (agent names are 12 px in the drawing), the
    // floor Fit keeps too: the user's rule is that names are never drawn smaller.
    const nameFloor = () => READABLE;
    function zoomAt(next, x, y) {
      const rect = viewport.getBoundingClientRect();
      x = x === undefined ? rect.width / 2 : x; y = y === undefined ? rect.height / 2 : y;
      next = clamp(next, nameFloor(), 3);
      camera.x = x - (x - camera.x) * next / camera.scale;
      camera.y = y - (y - camera.y) * next / camera.scale;
      camera.scale = next; camera.touched = true; camera.own = true; transform();
    }
    // The narrow canvas moves down under the figures while the details are open (and back up as they close): a view the
    // user placed keeps the drawing where it was on screen (n114). Before anything measures the view against the canvas.
    function followCanvas() {
      const top = viewport.offsetTop, lowered = top - (camera.top ?? top);
      camera.top = top;
      if (lowered && camera.own && camera.initialized) camera.y -= lowered;
    }
    // Bring the selected agent, with its name and its count, fully into the space the details leave uncovered
    // (the graph may be larger than that space: it is never shrunk below a readable size).
    function reveal() {
      followCanvas();
      const point = selected?.type === 'agent' || selected?.type === 'work-loop' ? positions.get(selected.key) : null;
      const width = viewport.clientWidth, height = viewport.clientHeight;
      if (!point || !width || !height) return;
      // An open agent comes into view with the agents its paths join it to, when they fit together (n103).
      // (Not in a view the user placed: only the agent itself comes into view, n114.)
      if (selected.type === 'agent' && !camera.own) {
        const names = [selected.key, ...new Set(routes().flatMap(flow => (flow.path || []).flatMap((name, i, path) => name !== selected.key ? [] : [path[i - 1], path[i + 1]]).filter(name => name && name !== selected.key && positions.has(name))))];
        if (names.length > 1 && revealNames(names, true)) { clampPan(true); clearOfCovers(point); transform(); return; }
      }
      keepOpenInView(point);
    }
    // The open agent, with its name where the name really is drawn, inside the room the details leave. The names are placed
    // again each time the camera moves, so a first pass can leave a name that moved out of its room: this is also asked once
    // the names have settled (the end of labelsPlace), and looks again after each move.
    let keepingOpen = false;
    function keepOpenInView(point) {
      if (keepingOpen || !point || !viewport.clientWidth || !viewport.clientHeight) return;
      const width = viewport.clientWidth, height = viewport.clientHeight;
      const outsideNow = () => {
        const e = revealExtentOf(point), s = camera.scale;
        const top = (point.y + e.top) * s + camera.y, bottom = (point.y + e.bottom) * s + camera.y;
        const left = (point.x + e.left) * s + camera.x, right = (point.x + e.right) * s + camera.x;
        const inset = Math.max(EDGE, topInset());
        return top < inset || bottom > height - EDGE || left < EDGE || right > width - EDGE;
      };
      keepingOpen = true;
      try {
        for (let pass = 0; pass < 2 && outsideNow(); pass++) {
          // Only as far as it takes, so a view the user placed moves least (n103).
          revealNames([selected.key]);
          clampPan(camera.own); clearOfCovers(point); transform();
        }
      } finally { keepingOpen = false; }
    }
    // Whether the whole picture (agents and loop rings) is in the canvas: as it is, or (`scale`) at that zoom anywhere.
    function fitsView(scale) {
      const b = graphBounds(), width = viewport.clientWidth, height = viewport.clientHeight;
      if (!b || !width || !height) return true;
      if (scale) return (b.right - b.left) * scale <= width - 4 && (b.bottom - b.top) * scale <= height - topInset() - 8;
      const s = camera.scale;
      return b.left * s + camera.x >= -.5 && b.right * s + camera.x <= width + .5 && b.top * s + camera.y >= -.5 && b.bottom * s + camera.y <= height + .5;
    }
    function fitView(userAction) {
      if (!positions.size) return;
      const rect = viewport.getBoundingClientRect(), bounds = graphBounds();
      if (!rect.width || !rect.height || !bounds) return;
      READABLE = readableFor(root.clientWidth);
      if (arrangement === 'compact' && !userAction) {
        // Every agent, its name and its count fit in the space left (the details sheet takes the lower part):
        // full size when they fit, smaller as far as names stay readable; past that the graph pans.
        const pad = 8, fit = Math.min((rect.width - pad * 2) / (bounds.right - bounds.left), (rect.height - pad * 2) / (bounds.bottom - bounds.top));
        camera.scale = clamp(fit, READABLE, 1);
        camera.x = rect.width / 2 - (bounds.left + bounds.right) / 2 * camera.scale;
        camera.y = rect.height / 2 - (bounds.top + bounds.bottom) / 2 * camera.scale;
        clampPan();
      } else {
        const fitWith = pad => clamp(Math.min((rect.width - pad * 2) / (bounds.right - bounds.left), (rect.height - pad * 2) / (bounds.bottom - bounds.top), arrangement === 'compact' ? 1 : 1.3), .05, 3);
        camera.scale = fitWith(arrangement === 'compact' ? 6 : 26);
        // The automatic wide view keeps names readable: a narrower margin first, then the floor (and the graph pans).
        // Names stay readable, the user's Fit included: a narrower margin first, then the floor (and the graph pans).
        if (camera.scale < READABLE) camera.scale = Math.max(READABLE, fitWith(EDGE));
        camera.x = rect.width / 2 - (bounds.left + bounds.right) / 2 * camera.scale;
        camera.y = rect.height / 2 - (bounds.top + bounds.bottom) / 2 * camera.scale;
      }
      clearOfCovers();
      camera.width = rect.width; camera.height = rect.height;
      camera.initialized = true;
      camera.touched = !!userAction;
      // A fit (automatic or the user's) hands the view back: later changes of space refit it again.
      camera.own = false;
      transform();
    }

    // Where an agent is going (the end of a glide in progress), on the stage.
    function finalOf(name) {
      const item = glideState?.items.find(entry => entry.name === name), p = positions.get(name);
      return p && (item ? { ...p, x: item.tx, y: item.ty } : p);
    }
    // The smallest pan that brings the given agents (circle, name and count) into the space left uncovered; when they
    // cannot all fit, centred on them (or, `whole`, left alone: returns false). Returns whether they are now in view.
    function revealNames(names, whole) {
      const width = viewport.clientWidth, height = viewport.clientHeight, s = camera.scale;
      const points = names.map(finalOf).filter(Boolean);
      if (!points.length || !width || !height) return false;
      const spans = points.map(p => { const e = revealExtentOf(p); return { left: (p.x + e.left) * s + camera.x, right: (p.x + e.right) * s + camera.x, top: (p.y + e.top) * s + camera.y, bottom: (p.y + e.bottom) * s + camera.y }; });
      const box = { left: Math.min(...spans.map(b => b.left)), right: Math.max(...spans.map(b => b.right)), top: Math.min(...spans.map(b => b.top)), bottom: Math.max(...spans.map(b => b.bottom)) };
      // The margins the fit itself keeps (a narrow canvas is filled closer to its edges).
      let side = arrangement === 'compact' ? 2 : EDGE, foot = arrangement === 'compact' ? 8 : EDGE;
      let inset = Math.max(arrangement === 'compact' ? 8 : EDGE, topInset()), x0 = camera.x, y0 = camera.y;
      const fits = () => box.right - box.left <= width - 2 * side && box.bottom - box.top <= height - foot - inset;
      // What changed comes into view with the loop circles through it, when they fit too (n114: a loop just drawn is
      // never left cut by the edge).
      if (!whole) {
        const grown = { ...box };
        ringBoxes(new Set(names)).forEach(b => {
          grown.left = Math.min(grown.left, b.left * s + camera.x); grown.right = Math.max(grown.right, b.right * s + camera.x);
          grown.top = Math.min(grown.top, b.top * s + camera.y); grown.bottom = Math.max(grown.bottom, b.bottom * s + camera.y);
        });
        const kept = { ...box };
        Object.assign(box, grown);
        if (!fits()) Object.assign(box, kept);
      }
      // A set that must come into view together may use the margins too (the extents already pad each name).
      if (whole && !fits()) { side = 0; foot = 0; inset = Math.max(0, ...coverRects().filter(b => b.top < 24).map(b => b.bottom)); }
      if (whole && !fits()) return false;
      const shift = (low, high, from, to) => to - from > high - low ? (low + high) / 2 - (from + to) / 2 : from < low ? low - from : to > high ? high - to : 0;
      camera.x += shift(side, width - side, box.left, box.right);
      camera.y += shift(inset, height - foot, box.top, box.bottom);
      return whole || Math.abs(camera.x - x0) + Math.abs(camera.y - y0) > .01;
    }
    // After the layout changed under a camera already placed (n8 major 6, n103): a view the user panned or zoomed stays
    // as it is. An automatic view stays too when only a loop formed or went or an agent was added (nothing else moved,
    // so nothing else moves on screen); it only pans what moved (and the open agent) into view. Otherwise it is fitted again.
    function settleCamera() {
      if (orbitSettleLater()) return;
      followCanvas();
      if (camera.own) { holdPan(); transform(); return; }
      if (!layoutChange.steady) { fitView(false); return; }
      // A narrow automatic view whose picture no longer fits, but would at a readable size, is fitted again (n114: no
      // agent or ring left cut by the edge when a pan-free view exists).
      if (arrangement === 'compact' && !fitsView() && fitsView(READABLE)) { fitView(false); reveal(); return; }
      revealNames(layoutChange.changed);
      clampPan(true); transform();
      reveal();
    }
    function flows() { return snapshot?.graph?.flows || []; }
    function loops() { return snapshot?.graph?.loops || []; }
    function workLoops() { return snapshot?.graph?.work_loops || []; }
    // The implementer loops (snapshot.implementer_loops, WEB_API.md): an implementer session with its verifier and where it stands. Each
    // is drawn on its implementer's own planet like an ordinary work loop (a ring with an arrowhead): implement, debug and verify are
    // working, done is closed, stuck is stuck.
    const IMPL_REACH = 34, IMPL_SLOT = 170, IMPL_STAGES = ['implement', 'debug', 'verify'], IMPL_STATES = { working: 'Working', waiting: 'Waiting for the main chat', done: 'Done: the result went to the main chat', stuck: 'Stuck' };
    function implLoops() { return (Array.isArray(snapshot?.implementer_loops) ? snapshot.implementer_loops : []).filter(loop => loop && typeof loop === 'object' && typeof loop.planet === 'string' && loop.planet && IMPL_STAGES.concat('done', 'stuck').includes(loop.stage)); }
    function implLoopOf(name) { return implLoops().find(loop => loop.planet === name) || null; }
    // An implementer's name everywhere: `impl · <task>`, the task cut to IMPL_TASK characters with … (an older back end sends the longer
    // label); its stage, round and spend are in the details only.
    const IMPL_TASK = 20, IMPL_TASK_NARROW = 12, IMPL_SHORT_BELOW = 400;
    function implName(agent) {
      const label = typeof agent.label === 'string' ? agent.label : '', task = label.replace(/^(implementer|impl)( · )?/, '').trim() || label;
      // Under IMPL_SHORT_BELOW px of panel the task is cut to about 12 characters, at a word when there is one ("Middleware…").
      const narrow = root.clientWidth > 0 && root.clientWidth < IMPL_SHORT_BELOW, cap = narrow ? IMPL_TASK_NARROW : IMPL_TASK;
      if (task.length <= cap) return 'impl · ' + task;
      let cut = task.slice(0, cap - 1);
      if (narrow && task[cap - 1] !== ' ' && cut.includes(' ') && cut.lastIndexOf(' ') >= 4) cut = cut.slice(0, cut.lastIndexOf(' '));
      return 'impl · ' + cut.trimEnd() + '…';
    }
    // An implementer's loop is drawn as a work loop (the ring round its planet, updateWorkLoops): implement, debug and verify are
    // working (live while one of its sessions works), done is closed, stuck is stuck.
    // How wide an implementer's name is, about (layout runs before the names are drawn).
    const implLabelWidth = agent => 6.3 * implName(agent).length + 6;
    // The same, measured (a hidden text of the names' own style): 0 when the canvas shows nothing to measure on.
    const nameProbe = svg('text', { class: 'ag-agent-name', 'aria-hidden': 'true', visibility: 'hidden' });
    function implLabelMeasured(agent) {
      let width = 0;
      try { nodeLayer.append(nameProbe); nameProbe.textContent = implName(agent); width = nameProbe.getBBox().width; } catch (_) { width = 0; } finally { nameProbe.remove(); }
      return width > 0 ? width + 2 * LABEL_PAD + 2 : 0;
    }
    const implRingState = loop => loop.stage === 'done' ? 'closed' : loop.stage === 'stuck' ? 'stuck' : 'working';
    function implRings() {
      return implLoops().filter(loop => shownAgents.has(loop.planet)).map(loop => ({ agent: loop.planet, iloop: loop, state: implRingState(loop), rounds: Number(loop.round) || 1,
        active: implRingState(loop) === 'working' && !!(loop.implementer?.busy || loop.verifier?.busy) }));
    }
    function implLoopLine(loop) {
      const word = loop.stage === 'done' ? 'done' : loop.stage === 'stuck' ? 'stuck' : loop.stage;
      return word + ' · round ' + (Number(loop.round) || 1) + (loop.verdict && loop.stage !== 'done' ? ' · last ' + loop.verdict : '');
    }
    function canvasLoops() { return loops().filter(loop => allowedConnection(loop.worker, loop.evaluator)); }
    function canvasWorkLoops() {
      return workLoops().filter(loop => {
        const agent = shownAgents.get(loop.agent);
        return agent && agent.group !== 'hub' && agent.name !== hubName;
      });
    }
    // A review loop is a slim closed leaf between its two agents: out along
    // one edge, back along the other. It bows just far enough to pass clear of
    // every other agent and of the orchestrator's name.
    function reviewGeometry(a, b) {
      const dx = b.x - a.x, dy = b.y - a.y, distance = Math.hypot(dx, dy) || 1;
      const nx = -dy / distance, ny = dx / distance;
      const bulge = clamp(distance * .08, 8, 16);
      const obstacles = [], hub = positions.get(hubName);
      positions.forEach(p => { if (p !== a && p !== b) obstacles.push({ x: p.x, y: p.y, r: p.r + 9 }); });
      if (hub && hub !== a && hub !== b) obstacles.push({ x: hub.x, y: hub.y + hub.r + 18, r: 26 });
      const lanes = bow => [1, -1].map(side => {
        const from = side > 0 ? a : b, to = side > 0 ? b : a;
        const cx = (a.x + b.x) / 2 + nx * (bow + bulge * side) * 2, cy = (a.y + b.y) / 2 + ny * (bow + bulge * side) * 2;
        const out = Math.hypot(cx - from.x, cy - from.y) || 1, back = Math.hypot(cx - to.x, cy - to.y) || 1;
        return { cx, cy, sx: from.x + (cx - from.x) / out * (from.r + 6), sy: from.y + (cy - from.y) / out * (from.r + 6), ex: to.x + (cx - to.x) / back * (to.r + 8), ey: to.y + (cy - to.y) / back * (to.r + 8) };
      });
      const blocked = bow => {
        let penalty = 0;
        lanes(bow).forEach(lane => {
          for (let i = 0; i <= 14; i++) {
            const t = i / 14, u = 1 - t, x = u * u * lane.sx + 2 * u * t * lane.cx + t * t * lane.ex, y = u * u * lane.sy + 2 * u * t * lane.cy + t * t * lane.ey;
            obstacles.forEach(o => { penalty += Math.max(0, o.r - Math.hypot(x - o.x, y - o.y)) ** 2; });
          }
        });
        return penalty;
      };
      let bow = 0, best = blocked(0);
      for (let step = 8; best > 0 && step <= Math.max(48, distance * .7); step += 8) for (const candidate of [step, -step]) {
        const penalty = blocked(candidate);
        if (penalty < best) { best = penalty; bow = candidate; }
      }
      const [forward, back] = lanes(bow).map(lane => 'M ' + lane.sx + ' ' + lane.sy + ' Q ' + lane.cx + ' ' + lane.cy + ' ' + lane.ex + ' ' + lane.ey);
      return { forward, back, count: { x: (a.x + b.x) / 2 + nx * bow, y: (a.y + b.y) / 2 + ny * bow } };
    }
    function connectionKey(from, to) { return JSON.stringify([from, to].sort()); }
    function agentTeam(agent) { return agent.team !== undefined ? agent.team : 'main'; }
    function prepareRoster(data) {
      const rootTeam = data.team !== undefined ? data.team : 'main';
      const agents = data.agents.map(agent => {
        const team = agentTeam(agent), group = agent.group;
        const parent = agent.parent || '';
        return { ...agent, team, group, parent };
      });
      const teams = Array.from(new Set(agents.map(a => a.team))).sort((a, b) => Number(b === rootTeam) - Number(a === rootTeam) || a.localeCompare(b));
      if (teamChoice !== null && !teams.includes(teamChoice)) teamChoice = null;
      activeTeam = teamChoice !== null ? teamChoice : teams.includes(rootTeam) ? rootTeam : teams[0] || rootTeam;
      teamChoices = teams.map(team => {
        const roster = agents.filter(a => a.team === team && !a.hidden);
        const hub = roster.find(a => a.group === 'hub' && a.name === data.root?.agent) || roster.find(a => a.group === 'hub');
        return { team, label: (hub?.name || team) + ' · ' + roster.length };
      });
      root.dataset.team = activeTeam;
      visibleAgents = agents.filter(a => a.team === activeTeam && !a.hidden);
      shownAgents = new Map(visibleAgents.map(a => [a.name, a]));
      hubName = (visibleAgents.find(a => a.group === 'hub' && a.name === data.root?.agent) || visibleAgents.find(a => a.group === 'hub'))?.name || '';
      return agents;
    }
    function rememberTeam(team) {
      orbitSuspend();
      if (!camera.initialized) return;
      teamViews.set(team + ':' + arrangement, { positions: Array.from(positions, ([key, point]) => [key, { ...point }]), camera: { ...camera }, signature: layoutSignature, senates });
    }
    function restoreTeam(team) {
      stopLayout(); positions.clear();
      const saved = teamViews.get(team + ':' + arrangement), rect = viewport.getBoundingClientRect();
      if (saved) {
        saved.positions.forEach(([key, point]) => positions.set(key, { ...point }));
        Object.assign(camera, saved.camera);
        camera.x += (rect.width - camera.width) / 2; camera.y += (rect.height - camera.height) / 2;
        layoutSignature = saved.signature; senates = saved.senates || new Map();
      } else {
        Object.assign(camera, { x: 0, y: 0, scale: 1, initialized: false, touched: false });
        layoutSignature = '';
      }
      camera.width = rect.width; camera.height = rect.height;
      transform();
    }
    function switchTeam(team) {
      if (!snapshot || team === activeTeam) return;
      teamChoice = team;
      selected = null; detailSignature = ''; highlightedStep = '';
      detail.hidden = true; root.classList.remove('ag-details-open');
      render(snapshot); scheduleResize();
    }
    function allowedConnection(from, to) {
      const a = shownAgents.get(from), b = shownAgents.get(to);
      const isSeat = agent => agent.parent ? agent.parent !== hubName : agent.name.startsWith('councillor-');
      return a && b && !(a.group === 'hub' && isSeat(b)) && !(b.group === 'hub' && isSeat(a)) && (!isSeat(a) || a.parent === b.name) && (!isSeat(b) || b.parent === a.name);
    }
    function isHubAgent(name) { const agent = shownAgents.get(name); return !!agent && (agent.name === hubName || agent.group === 'hub'); }
    function isSeatAgent(agent) { return agent.parent ? agent.parent !== hubName : agent.name.startsWith('councillor-'); }
    // The agent a step of a flow stands for: a council seat stands for its council.
    function standIn(name) {
      const agent = shownAgents.get(name);
      if (!agent) return '';
      return isSeatAgent(agent) && agent.parent && shownAgents.has(agent.parent) ? agent.parent : name;
    }
    function later(fn, ms) {
      const timer = setTimeout(() => { timers.delete(timer); if (alive) fn(); }, ms);
      timers.add(timer); return timer;
    }
    function canvasFlows() {
      const loopPairs = new Set(canvasLoops().map(loop => connectionKey(loop.worker, loop.evaluator)));
      return flows().filter(f => f.from !== hubName && f.to !== hubName && allowedConnection(f.from, f.to) && !(['data', 'feedback'].includes(f.kind) && loopPairs.has(connectionKey(f.from, f.to))));
    }
    // An implementer session's planet carries its own label ("implementer · Limiter core": snapshot agents[].label); a council seat
    // drops its prefix; every other agent is its name.
    function displayName(agent) { return typeof agent.label === 'string' && agent.label ? (agent.loop && implLoopOf(agent.name) ? implName(agent) : agent.label) : agent.parent ? agent.name.replace(/^councillor-/, '') : agent.name; }
    function fullName(agent) { return typeof agent.label === 'string' && agent.label ? (agent.loop && implLoopOf(agent.name) ? implName(agent) : agent.label) : agent.name; }
    // Groups from the structure folder (structure.teams): a lead and the agents that report to it.
    function structureTeams() {
      return (snapshot?.structure?.teams || []).filter(team => team && typeof team.id === 'string' && typeof team.lead === 'string' && Array.isArray(team.members))
        .map(team => ({ id: team.id, lead: team.lead, members: team.members.filter(name => typeof name === 'string'), text: typeof team.text === 'string' ? team.text : '', rev: typeof team.rev === 'string' ? team.rev : '' }));
    }
    function teamById(id) { return structureTeams().find(team => team.id === id) || null; }
    function teamLedBy(name) { return structureTeams().find(team => team.lead === name) || null; }
    // An agent that can lead a group or sit in one: not the hub, not the council or one of its seats.
    function ordinaryAgent(name) {
      const agent = shownAgents.get(name);
      return !!agent && name !== hubName && agent.group !== 'hub' && !isSeatAgent(agent) && !visibleAgents.some(other => other.parent === name);
    }
    // Members drawn round their lead (member -> lead): ordinary agents that lead no group, each in the first group
    // that has it. Any other member keeps its place and is still joined to its lead.
    function satellites(byAgent) {
      const found = new Map(), leads = new Set(structureTeams().map(team => team.lead));
      structureTeams().forEach(team => {
        if (!byAgent.has(team.lead) || !ordinaryAgent(team.lead)) return;
        team.members.forEach(name => { if (name !== team.lead && byAgent.has(name) && ordinaryAgent(name) && !leads.has(name) && !found.has(name)) found.set(name, team.lead); });
      });
      return found;
    }
    // The circles of full loops (see loopStart): for each drawn flow that closes, in the order the flows are listed,
    // the agents on its ring and those of them that move onto it. The hub, the council and its seats, a group's
    // members (drawn round their lead) and an agent already on an earlier loop's circle stay where they are and the
    // ring is drawn through them. Keyed by its agents, so undoing a removal finds the same circle.
    function loopRings(byAgent, orbit) {
      const claimed = new Set(), rings = [];
      routes().forEach(flow => {
        const start = loopStart(flow.path);
        if (start < 0) return;
        const names = Array.from(new Set(flow.path.slice(start, -1)));
        if (names.length < 2 || names.some(name => !byAgent.has(name))) return;
        const movable = names.filter(name => ordinaryAgent(name) && !orbit.has(name) && !claimed.has(name));
        if (!movable.length) return;
        movable.forEach(name => claimed.add(name));
        // A, B, C, B: A leads into the circle (it stays near A).
        const into = start > 0 && byAgent.has(flow.path[start - 1]) && !names.includes(flow.path[start - 1]) ? flow.path[start - 1] : null;
        rings.push({ key: 'ring:' + names.slice().sort().join('|'), names, movable, into });
      });
      return rings;
    }
    // Where a full loop's circle goes (n103): in free space. Its line keeps RING_SPACE clear of every circle and name not
    // on it (none of them inside it), of the orchestrator's name always, and RING_APART from every other loop's line (two
    // loops meet only at an agent on both, and touch there rather than cross). Its moving agents, circle and name, land
    // clear of everything else. Of the places that do, the one that moves its agents least and grows the picture least.
    // Nothing else moves, so removing the loop puts every agent back.
    // RING_CLEAR: the floor under that (n114, the user's ruled 8 px), never given up for anything else.
    const RING_SPACE = 12, RING_CLEAR = RING_SPACE - 4, RING_APART = 24;
    // An agent's name box round its centre: as last drawn, else estimated from its length.
    function labelBox(name, r, labelUp, lead) {
      const p = positions.get(name);
      // Centred under the agent wherever it was last drawn (a narrow canvas slides a name in from its edge there), so
      // where a loop puts an agent does not depend on where it was before (n114).
      if (p && Number.isFinite(p.labelLeft) && Math.abs((p.r || r) - r) < .01 && !!p.labelUp === !!labelUp) { const shift = p.labelShift || 0; return { left: p.labelLeft - shift, right: p.labelRight - shift, top: p.labelTop, bottom: p.labelBottom }; }
      const agent = shownAgents.get(name), shown = agent ? displayName(agent) : name, size = name === hubName ? 18 : lead ? 15 : 12;
      const half = shown.length * size * .31 + 2, base = labelUp ? -r - 8 : r + 20;
      return { left: -half, right: half, top: base - size * .8, bottom: base + size * .25 };
    }
    // An agent as the loops see it: its circle (the orchestrator's with its outer ring) and its name box, on the stage.
    function shapeAt(name, x, y, r, labelUp, lead) {
      const b = labelBox(name, r, labelUp, lead);
      return { name, x, y, r: name === hubName ? r + 27 : r, box: { left: x + b.left, right: x + b.right, top: y + b.top, bottom: y + b.bottom } };
    }
    const boxNear = (b, x, y) => Math.hypot(Math.max(b.left - x, 0, x - b.right), Math.max(b.top - y, 0, y - b.bottom));
    const boxGap = (a, b) => Math.max(a.left - b.right, b.left - a.right, a.top - b.bottom, b.top - a.bottom);
    // How far shape `m` comes into shape `o` (0: clear), and how far a shape comes into the inside of a circle (c, R).
    const clashOf = (m, o) => Math.max(0, m.r + o.r + 14 - Math.hypot(m.x - o.x, m.y - o.y)) + Math.max(0, o.r + 4 - boxNear(m.box, o.x, o.y)) + Math.max(0, m.r + 4 - boxNear(o.box, m.x, m.y)) + Math.max(0, 4 - boxGap(m.box, o.box));
    // How far a circle (c, R) actually runs through or round a shape, and how far two shapes actually overlap.
    const realOf = (s, x, y, R) => Math.max(0, R + s.r - Math.hypot(s.x - x, s.y - y)) + Math.max(0, R - boxNear(s.box, x, y));
    const hitOf = (m, o) => Math.max(0, m.r + o.r - Math.hypot(m.x - o.x, m.y - o.y)) + Math.max(0, o.r - boxNear(m.box, o.x, o.y)) + Math.max(0, m.r - boxNear(o.box, m.x, m.y)) + Math.max(0, -boxGap(m.box, o.box));
    // A loop's line closer than RING_CLEAR (and the drawn curve's leeway) to a circle not on it: the user's ruled clearance
    // (n114). It outweighs everything else, so a loop goes anywhere clear first, out of the view if it must.
    const tightOf = (s, x, y, R) => 1000 * Math.max(0, R + s.r + RING_CLEAR + 2 - Math.hypot(s.x - x, s.y - y));
    const insideOf = (s, x, y, R) => Math.max(0, R + s.r + RING_SPACE - Math.hypot(s.x - x, s.y - y)) + Math.max(0, R + RING_SPACE - boxNear(s.box, x, y));
    function placeRings(rings, placed, targets, placedByUser, canvas) {
      const byName = new Map(targets.map(target => [target.name, target])), movers = new Set(rings.flatMap(ring => ring.movable).filter(name => !byName.get(name)?.pinned)), bands = [];
      // A narrow canvas draws a loop smaller (`small`) only where the full size finds no clear place in the room; never one
      // through a group's member (it sits close by its lead, and the smaller circle would pass the lead too near).
      const ringRadius = (count, names = [], small = false) => Math.max(small && !canvas.wide && !names.some(name => byName.get(name)?.parent) ? RING_MIN_NARROW : RING_MIN, RING_GAP / (2 * Math.sin(Math.PI / count)));
      const at = target => { const owner = target.parent && placed.get(target.parent); return owner ? { x: owner.x + target.dx, y: owner.y + target.dy } : { x: target.x, y: target.y }; };
      const lead = target => !target.parent && target.r === 29;
      const shapeOf = (target, p = at(target)) => shapeAt(target.name, p.x, p.y, target.r, !!target.parent && target.dy < -1, lead(target));
      const extent = list => ({ left: Math.min(...list.map(s => Math.min(s.x - s.r, s.box.left))), right: Math.max(...list.map(s => Math.max(s.x + s.r, s.box.right))), top: Math.min(...list.map(s => Math.min(s.y - s.r, s.box.top))), bottom: Math.max(...list.map(s => Math.max(s.y + s.r, s.box.bottom))) });
      // The picture as it is without loops; what stays put; and the room the canvas has round the picture's middle (the
      // figures take the top; a wide canvas as the details leave it), so a loop formed there stays in view.
      // (Agents the user put somewhere are left out of the room's measure: dropping or dragging one moves no loop, n114;
      // a loop still keeps clear of them.)
      const own = targets.filter(target => !target.pinned), area = extent((own.length ? own : targets).map(target => shapeOf(target))), shapes = targets.filter(target => !movers.has(target.name)).map(target => shapeOf(target));
      // A wide canvas shows the picture at up to 1.3 times, with the details open and closed: the room is what both show.
      const across = area.right - area.left || 1, high = area.bottom - area.top || 1;
      let half = Infinity, halfY = Infinity;
      // A narrow one as its fit shows it with the details open: as small as names stay readable (n114: the fit counts the
      // loops, so it zooms out that far for them), keeping 2 px each side and 8 px top and bottom.
      (canvas.wide ? [canvas.width, canvas.width + detailWidth()] : [canvas.width]).forEach(w => {
        const side = canvas.wide ? EDGE : 2, top = canvas.wide ? EDGE + 44 : 8;
        const s = canvas.wide ? clamp(Math.min((w - 2 * side) / across, (canvas.height - 2 * top) / high), READABLE, 1.3) : READABLE;
        // Less the room the view keeps round each circle and name when it brings one into view (extentOf).
        half = Math.min(half, (w / 2 - side) / s - 14); halfY = Math.min(halfY, (canvas.height / 2 - top) / s - 22);
      });
      half = Math.max(half, across / 2); halfY = Math.max(halfY, high / 2);
      // Of the places in that room, one in the narrow view as it is (up to full size) comes first: then the view need not
      // move or zoom out for the loop.
      const viewScale = canvas.wide ? 0 : clamp((canvas.width - 4) / across, READABLE, 1);
      const viewHalf = canvas.wide ? half : Math.max((canvas.width / 2 - 2) / viewScale - 14, across / 2), viewHalfY = canvas.wide ? halfY : Math.max((canvas.height / 2 - 8) / viewScale - 22, high / 2);
      const centre = (area.left + area.right) / 2, middle = (area.top + area.bottom) / 2;
      // The best place for one loop's circle, its `movable` agents moving onto it (null: it cannot be drawn).
      // `ahead`: later loops through one of this loop's moving agents (and otherwise free): each needs room on the far side
      // of that agent, touching this circle there, so this circle leaves it.
      const search = (ring, ahead = [], small = false) => {
        const count = ring.names.length, radius = ringRadius(count, ring.names, small), step = Math.PI * 2 / count;
        const spots = ring.names.map(name => byName.has(name) ? at(byName.get(name)) : null);
        if (spots.some(spot => !spot)) return;
        const fixed = ring.names.map((name, i) => i).filter(i => !ring.movable.includes(ring.names[i]));
        const others = shapes.filter(s => !ring.names.includes(s.name)), hub = shapes.find(s => s.name === hubName && ring.names.includes(s.name));
        // How far `e` takes the picture out of the room. A wide view stays where it is when a loop forms: the room round the
        // picture's middle. A narrow one is fitted again as the details open, round the whole picture (what stays, the
        // agents earlier loops moved and their circles): the whole may then be no wider or taller than the room (n114).
        const whole = extent([...shapes.filter(s => !byName.get(s.name)?.pinned), ...bands.map(band => ({ x: band.x, y: band.y, r: band.r, box: { left: band.x, right: band.x, top: band.y, bottom: band.y } }))]);
        const beyond = e => canvas.wide ? Math.max(0, centre - half - e.left) + Math.max(0, e.right - centre - half) + Math.max(0, middle - halfY - e.top) + Math.max(0, e.bottom - middle - halfY)
          : Math.max(0, Math.max(e.right, whole.right) - Math.min(e.left, whole.left) - 2 * half) + Math.max(0, Math.max(e.bottom, whole.bottom) - Math.min(e.top, whole.top) - 2 * halfY);
        let best = null;
        // The ring's line at (x, y): how far it comes into what stays and into the other loops.
        const lineBad = (x, y) => {
          let bad = hub ? Math.max(0, radius + RING_SPACE - boxNear(hub.box, x, y)) + 1000 * Math.max(0, radius + RING_CLEAR + 2 - boxNear(hub.box, x, y)) : 0;
          for (const s of others) { bad += insideOf(s, x, y, radius) + tightOf(s, x, y, radius); if (best && bad > best.bad) return bad; }
          bands.forEach(band => {
            const d = Math.hypot(x - band.x, y - band.y) || 1e-6, shared = ring.names.find(name => band.names.includes(name));
            if (!shared) { bad += Math.max(0, radius + band.r + RING_APART - d) + 1000 * Math.max(0, radius + band.r + RING_CLEAR - d); return; }
            // Through a common agent: they touch there (the second meeting point inside its circle), each outside the other.
            const s = placed.get(shared) || at(byName.get(shared)), ux = (band.x - x) / d, uy = (band.y - y) / d, along = (s.x - x) * ux + (s.y - y) * uy;
            const sx = 2 * (x + ux * along) - s.x, sy = 2 * (y + uy * along) - s.y;
            const apart = Math.hypot(sx - s.x, sy - s.y);
            // Nearly touching at the agent's centre is best: the two lines then leave it side by side and draw apart
            // fast, so a click a few px off one is nearer that one (n114); crossing there near its edge keeps them close.
            // A narrow canvas draws at about 11/12 (a wide one up to 1.3): there they must nearly touch.
            bad += Math.max(0, apart - (byName.get(shared).r + 10)) + .3 * Math.max(0, apart - 6) + Math.max(0, .9 * (radius + band.r) - d) + 1000 * ((canvas.wide ? 0 : Math.max(0, apart - 12)) + Math.max(0, .75 * (radius + band.r) - d));
          });
          return bad;
        };
        const consider = (x, y, start, dir, line) => {
          let bad = line, moved = 0;
          const made = [], list = [];
          for (let i = 0; i < count; i++) {
            const name = ring.names[i];
            if (!ring.movable.includes(name)) continue;
            const a = start + dir * i * step, px = x + radius * Math.cos(a), py = y + radius * Math.sin(a), m = shapeOf(byName.get(name), { x: px, y: py });
            for (const s of others) bad += clashOf(m, s);
            bands.forEach(band => { if (!band.names.includes(name)) bad += insideOf(m, band.x, band.y, band.r) + tightOf(m, band.x, band.y, band.r); });
            if (best && bad > best.bad + 1e-6) return;
            moved += Math.hypot(px - spots[i].x, py - spots[i].y); made.push([name, px, py]); list.push(m);
          }
          for (const next of ahead) {
            const spot = made.find(([name]) => name === next.name);
            if (!spot) continue;
            const nx = spot[1] + (spot[1] - x) / radius * next.radius, ny = spot[2] + (spot[2] - y) / radius * next.radius, skip = new Set([...ring.names, ...next.names]);
            for (const s of shapes) if (!skip.has(s.name)) bad += insideOf(s, nx, ny, next.radius);
            for (const s of list) if (!next.names.includes(s.name)) bad += insideOf(s, nx, ny, next.radius);
            bands.forEach(band => { if (!band.names.some(name => next.names.includes(name))) bad += Math.max(0, next.radius + band.r + RING_APART - Math.hypot(nx - band.x, ny - band.y)); });
            bad += RING_OUT * beyond(extent([...list, { x: nx, y: ny, r: next.radius, box: { left: nx, right: nx, top: ny, bottom: ny } }]));
            if (best && bad > best.bad + 1e-6) return;
          }
          // A, B, C, B: the circle stays near A, so the step into it is short and both come into view together.
          const from = ring.into && (placed.get(ring.into) || (byName.has(ring.into) && at(byName.get(ring.into)))), entry = made.find(([name]) => name === ring.names[0]) || [null, spots[0].x, spots[0].y];
          if (from) moved += 3 * Math.hypot(entry[1] - from.x, entry[2] - from.y);
          // A and the circle must fit in one view at the smallest readable size (the open agent and its
          // neighbours are shown together); that counts for more than staying inside the canvas.
          if (from && byName.has(ring.into)) {
            const both = extent([shapeOf(byName.get(ring.into), from), ...list]);
            bad += 3 * (Math.max(0, both.right - both.left + 28 - (canvas.width - 4) / READABLE) + Math.max(0, both.bottom - both.top + 44 - (canvas.height - 16) / READABLE));
            if (best && bad > best.bad + 1e-6) return;
          }
          list.push({ x, y, r: radius, box: { left: x, right: x, top: y, bottom: y } });
          const e = extent(list), grown = Math.max(0, area.left - e.left) + Math.max(0, e.right - area.right) + Math.max(0, area.top - e.top) + Math.max(0, e.bottom - area.bottom);
          // The canvas has no room to spare: a circle out of it would refit the view, which moves everything on
          // screen, so it counts as running into something.
          const over = beyond(e);
          const outView = canvas.wide ? 0 : Math.max(0, centre - viewHalf - e.left) + Math.max(0, e.right - centre - viewHalf) + Math.max(0, middle - viewHalfY - e.top) + Math.max(0, e.bottom - middle - viewHalfY);
          if (over + outView > 0) { bad += RING_OUT * (over + outView); if (best && bad > best.bad + 1e-6) return; }
          const cost = moved + 3 * grown + 1000 * over + 1000 * outView;
          if (!best || bad < best.bad - 1e-6 || cost < best.cost) best = { bad, cost, x, y, start, dir, made, over, radius };
        };
        if (fixed.length === 1) {
          // One agent stays (the orchestrator, a seat, one on an earlier loop): the circle passes through it.
          const i = fixed[0], f = spots[i];
          for (let k = 0; k < 120; k++) for (const dir of [1, -1]) {
            const angle = k * Math.PI / 60, x = f.x + radius * Math.cos(angle), y = f.y + radius * Math.sin(angle);
            consider(x, y, Math.atan2(f.y - y, f.x - x) - dir * i * step, dir, lineBad(x, y));
          }
        } else if (!fixed.length) {
          const turns = Array.from({ length: 12 }, (_, k) => k * step / 12);
          const tryAt = (x, y) => { const line = lineBad(x, y); if (best && line > best.bad + 1e-6) return; turns.forEach(turn => { consider(x, y, turn, 1, line); consider(x, y, turn, -1, line); }); };
          const reach = radius + 140;
          for (let x = area.left - reach; x <= area.right + reach; x += 24) for (let y = area.top - reach; y <= area.bottom + reach; y += 24) tryAt(x, y);
          if (best) { const cx = best.x, cy = best.y; for (let dx = -24; dx <= 24; dx += 6) for (let dy = -24; dy <= 24; dy += 6) tryAt(cx + dx, cy + dy); }
        } else {
          // Two or more stay where they are (the council's seats): the circle round their middle, turned so the others move least.
          const x = spots.reduce((sum, spot) => sum + spot.x, 0) / count, y = spots.reduce((sum, spot) => sum + spot.y, 0) / count;
          const line = lineBad(x, y);
          for (let k = 0; k < 72; k++) consider(x, y, k * Math.PI / 36, 1, line);
        }
        return best;
      };
      // One pass over the loops in order. `looking`: the loops that leave room for a later loop through one of their agents.
      const pass = (looking, order = rings.map((ring, index) => index)) => {
        const results = [];
        order.forEach(index => {
          const full = rings[index];
          const ahead = !looking.has(index) ? [] : looking.get(index).map(k => rings[k]).flatMap(next => {
            const common = next.names.filter(name => full.movable.includes(name));
            if (common.length !== 1 || next.names.some(name => name !== common[0] && (!next.movable.includes(name) || byName.get(name)?.pinned))) return [];
            return [{ name: common[0], names: next.names, radius: ringRadius(next.names.length, next.names) }];
          });
          // An agent the user put somewhere stays there and the circle goes through it, unless the circle would then run
          // into something; then it moves onto a circle in free space like the rest.
          let ring = { ...full, movable: full.movable.filter(name => !byName.get(name)?.pinned) }, best = search(ring, ahead);
          if (ring.movable.length < full.movable.length && (!best || best.bad > .5)) { const other = search(full, ahead); if (other && (!best || other.bad < best.bad)) { ring = full; best = other; } }
          if (!canvas.wide && (!best || best.bad > .5 || best.over > 1)) { const other = search(ring, ahead, true); if (other && (!best || other.bad < best.bad - 1e-6 || (other.bad <= best.bad + 1e-6 && other.cost < best.cost))) best = other; }
          const radius = best ? best.radius : ringRadius(ring.names.length, ring.names);
          results[index] = (best ? { bad: best.bad, x: best.x, y: best.y, radius, names: ring.names, made: best.made.map(([name]) => name), over: best.over } : null);
          if (!best) return;
          const shift = placedByUser[ring.key], sx = shift && Number.isFinite(shift.dx) ? shift.dx : 0, sy = shift && Number.isFinite(shift.dy) ? shift.dy : 0;
          best.made.forEach(([name, x, y]) => {
            const body = placed.get(name);
            if (!body) return;
            Object.assign(body, { x: x + sx, y: y + sy, still: true, ring: ring.key });
            const stayed = shapes.findIndex(shape => shape.name === name);
            if (stayed >= 0) shapes.splice(stayed, 1);
            shapes.push(shapeOf(byName.get(name), body));
          });
          bands.push({ x: best.x + sx, y: best.y + sy, r: radius, names: ring.names });
        });
        return results;
      };
      // Earlier loops stay where they are when a loop is added. Only when a later loop through an agent of an earlier one
      // then has no clear place does that earlier loop go where it leaves room for it (still a function of the loops
      // drawn, so removing one puts every agent back).
      const bodies = [...new Set(rings.flatMap(ring => ring.movable))].map(name => placed.get(name)).filter(Boolean), saved = bodies.map(body => ({ body, x: body.x, y: body.y, still: body.still, ring: body.ring })), shapes0 = shapes.slice();
      // No clear place: its line or a moved agent actually runs into an agent or a name (not only into the margins).
      const clashes = result => !result || shapes.some(s => !result.names.includes(s.name) && (realOf(s, result.x, result.y, result.radius) > 1 || result.made.some(name => { const m = shapes.find(t => t.name === name); return m && hitOf(m, s) > 1; })));
      // Out of the canvas counts too when comparing passes, but only a real clash makes an earlier loop make room.
      const blocked = result => clashes(result) || result.over > 1;
      // The earlier loop is then placed after every other loop (so it keeps clear of them too) and just before the loops
      // it makes room for; only when no other loop goes through its agents.
      const first = pass(new Map()), looking = new Map(), worse = list => [clashes, blocked].map(test => rings.filter((ring, index) => test(list[index])).length), before = worse(first);
      // (A narrow canvas has no room to spare: a later loop pushed out of the room counts too, n114.)
      rings.forEach((ring, k) => {
        if (!(canvas.wide ? clashes(first[k]) : blocked(first[k]))) return;
        const fixedOn = ring.names.filter(name => !ring.movable.includes(name));
        rings.forEach((earlier, j) => {
          if (j >= k || fixedOn.length !== 1 || !earlier.movable.includes(fixedOn[0]) || blocked(first[j])) return;
          if (rings.some((other, m) => m !== j && m !== k && other.names.some(name => earlier.names.includes(name)))) return;
          looking.set(j, [...(looking.get(j) || []), k]);
        });
      });
      if (!looking.size) return;
      const last = new Set([...looking.keys(), ...[...looking.values()].flat()]), order = rings.map((ring, index) => index).filter(index => !last.has(index));
      [...looking.keys()].sort((a, b) => a - b).forEach(j => { order.push(j); looking.get(j).forEach(k => { if (!order.includes(k)) order.push(k); }); });
      const keep = { bodies: bodies.map(body => ({ body, x: body.x, y: body.y, still: body.still, ring: body.ring })), shapes: shapes.slice(), bands: bands.slice() };
      saved.forEach(({ body, x, y, still, ring }) => Object.assign(body, { x, y, still, ring }));
      shapes.splice(0, shapes.length, ...shapes0); bands.length = 0;
      const second = pass(looking, order);
      // The second pass stays when fewer loops run into something, or as many and fewer leave the canvas.
      const after = worse(second);
      if (after[0] < before[0] || (after[0] === before[0] && after[1] < before[1])) return;
      keep.bodies.forEach(({ body, x, y, still, ring }) => Object.assign(body, { x, y, still, ring }));
      shapes.splice(0, shapes.length, ...keep.shapes); bands.splice(0, bands.length, ...keep.bands);
    }
    function positionStore() { try { return typeof localStorage === 'undefined' ? null : localStorage; } catch (_) { return null; } }
    function loadMoves() {
      const kept = {};
      try {
        const raw = positionStore()?.getItem(POSITIONS_KEY), saved = raw ? JSON.parse(raw) : null;
        Object.entries(saved && typeof saved.layouts === 'object' && saved.layouts ? saved.layouts : {}).forEach(([layout, agents]) => {
          if (!agents || typeof agents !== 'object') return;
          Object.entries(agents).forEach(([name, value]) => {
            const body = value && Number.isFinite(value.x) && Number.isFinite(value.y), seat = value && Number.isFinite(value.dx) && Number.isFinite(value.dy);
            // A group's member keeps both: its place round its lead, and the place it had before it joined.
            if (body || seat) (kept[layout] ||= {})[name] = { ...(body ? { x: value.x, y: value.y } : {}), ...(seat ? { dx: value.dx, dy: value.dy } : {}) };
          });
        });
      } catch (_) { /* no storage, or nothing usable in it: the automatic layout */ }
      return kept;
    }
    function saveMoves() {
      try {
        const store = positionStore();
        if (!store) return;
        if (Object.keys(moves).length) store.setItem(POSITIONS_KEY, JSON.stringify({ version: 1, layouts: moves }));
        else store.removeItem(POSITIONS_KEY);
      } catch (_) { /* storage full or refused: the positions still hold for this session */ }
    }
    function layoutKey() { return activeTeam + ':' + arrangement; }
    function movedHere() { return moves[layoutKey()] || {}; }
    function copyMoves(layout = layoutKey()) { return JSON.parse(JSON.stringify(moves[layout] || {})); }
    function stopLayout() {
      if (layoutFrame !== null) cancelAnimationFrame(layoutFrame);
      layoutFrame = null;
      // A glide cut short ends where it was going.
      if (glideState) { glideState.items.forEach(item => { const point = positions.get(item.name); if (point) { point.x = item.tx; point.y = item.ty; positionNode(item.name); } }); glideState = null; }
    }
    function cancelInteraction() {
      if (drag || pinch || pointers.size) suppressClick = true;
      if (press?.moved) { finishMove(press.before); swallowClick = true; lastClick = null; }
      cancelPress(); clearHold(); if (!trail.length || trailPending) wire.style.display = 'none';
      drag = null; pinch = null;
      const captured = Array.from(pointers.keys()); pointers.clear();
      captured.forEach(id => { if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id); });
      viewport.dataset.dragging = 'false';
    }
    function loadDetailWidth() {
      try { const width = Number(JSON.parse(positionStore()?.getItem('agentgraph.detailWidth') || 'null')); return Number.isFinite(width) && width > 0 ? width : null; } catch (_) { return null; }
    }
    // The widest the panel goes: up to 760 px, always leaving the graph 180 px (never under the 420 px a roomy pane allows).
    function detailMax() { return Math.max(420, Math.min(760, root.clientWidth - 180)); }
    function detailWidth() { return clamp(detailPx === null ? DETAIL_WIDTH : detailPx, DETAIL_MIN, detailMax()); }
    function paintDetailWidth() {
      if (root.classList.contains('ag-compact')) { root.style.removeProperty('--ag-detail-width'); return; }
      const width = detailWidth();
      root.style.setProperty('--ag-detail-width', width + 'px');
      widthHandle.setAttribute('aria-valuemin', String(DETAIL_MIN)); widthHandle.setAttribute('aria-valuemax', String(detailMax())); widthHandle.setAttribute('aria-valuenow', String(Math.round(width)));
    }
    function setDetailWidth(width, keep) {
      detailPx = width === null ? null : clamp(width, DETAIL_MIN, detailMax());
      paintDetailWidth(); scheduleResize();
      if (!keep) return;
      try { if (detailPx === null) positionStore()?.removeItem(DETAIL_KEY); else positionStore()?.setItem(DETAIL_KEY, JSON.stringify(Math.round(detailPx))); } catch (_) { /* no storage: kept for the page */ }
    }
    function updateDetailSpace() {
      paintDetailWidth();
      if (root.classList.contains('ag-compact') && !detail.hidden) {
        const height = sheetHeight(), { min, max } = sheetStops(), pane = root.clientHeight || 1;
        root.style.setProperty('--ag-sheet-height', height + 'px');
        sheetHandle.setAttribute('aria-valuemin', String(Math.round(min / pane * 100))); sheetHandle.setAttribute('aria-valuemax', String(Math.round(max / pane * 100)));
        sheetHandle.setAttribute('aria-valuenow', String(Math.round(height / pane * 100)));
      } else root.style.removeProperty('--ag-sheet-height');
    }
    // From a small minimum up to leaving the figures row and a strip of graph (enough to see the picked agent).
    function sheetStops() {
      const max = Math.max(0, root.clientHeight - (notice.hidden ? 0 : notice.offsetHeight) - SHEET_FIGURES - SHEET_GRAPH);
      return { min: Math.min(SHEET_MIN, max), max };
    }
    function sheetHeight() {
      const pane = root.clientHeight;
      if (sheetShare === null) return Math.max(0, Math.min(pane * .4, pane - 112));
      const { min, max } = sheetStops();
      return clamp(sheetShare * pane, min, max);
    }
    function loadSheetShare() {
      if (sheetShares.has(SHEET_KEY)) return sheetShares.get(SHEET_KEY);
      try { const share = Number(JSON.parse(positionStore()?.getItem(SHEET_KEY) || 'null')); return share > 0 && share < 1 ? share : null; } catch (_) { return null; }
    }
    // The graph above refits to what the sheet leaves (the resize observer: fitted with the open agent revealed, or
    // the user's own pan and zoom kept); the agents are laid out for the default sheet, so none of them moves.
    function setSheet(height, keep) {
      const pane = root.clientHeight;
      if (pane <= 0) return;
      const { min, max } = sheetStops();
      sheetShare = clamp(height, min, max) / pane;
      updateDetailSpace(); scheduleResize();
      if (!keep) return;
      sheetShares.set(SHEET_KEY, sheetShare);
      try { positionStore()?.setItem(SHEET_KEY, JSON.stringify(sheetShare)); } catch (_) { /* no storage: kept for the page */ }
    }
    function perimeter(a, b) { return Math.PI * (3 * (a + b) - Math.sqrt((3 * a + b) * (a + 3 * b))); }
    // Points by distance travelled round an ellipse, clockwise from the top.
    function ellipse(rx, ry, power = 2) {
      const steps = 360, points = [{ s: 0, x: 0, y: -ry }], across = power === 2 ? Math.cos : t => Math.sign(Math.cos(t)) * Math.abs(Math.cos(t)) ** (2 / power), down = power === 2 ? Math.sin : t => Math.sign(Math.sin(t)) * Math.abs(Math.sin(t)) ** (2 / power);
      let length = 0;
      for (let i = 1; i <= steps; i++) {
        const t = -Math.PI / 2 + i * Math.PI * 2 / steps, x = rx * across(t), y = ry * down(t), last = points[i - 1];
        length += Math.hypot(x - last.x, y - last.y);
        points.push({ s: length, x, y });
      }
      return { length, at(s) {
        s = ((s % length) + length) % length;
        let low = 0, high = steps;
        while (high - low > 1) { const middle = (low + high) >> 1; if (points[middle].s <= s) low = middle; else high = middle; }
        const a = points[low], b = points[high], t = (s - a.s) / ((b.s - a.s) || 1);
        return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      } };
    }
    // Seats sit evenly on a circle round their lead; no seat lands on the
    // lead's own label, which is straight below it.
    // A group's members (full-size agents with names) sit further out, on the same kind of circle.
    function seatOffsets(count, members = false, near = false) {
      const distance = members ? (count > 1 ? Math.max(MEMBER_DISTANCE, 46 / Math.sin(Math.PI / count)) : MEMBER_DISTANCE)
        : count > 1 ? Math.max(near ? SEAT_NEAR : SEAT_DISTANCE, 31 / Math.sin(Math.PI / count)) : (near ? SEAT_NEAR : SEAT_DISTANCE);
      const start = -Math.PI / 2 + (count % 2 ? 0 : Math.PI / count);
      return Array.from({ length: count }, (_, i) => ({ dx: Math.cos(start + i * Math.PI * 2 / count) * distance, dy: Math.sin(start + i * Math.PI * 2 / count) * distance, distance }));
    }
    // A council's seats sit as a Roman senate round it: small circles (smaller as there are more) on concentric curved
    // benches (tiers) over the council's top and sides, open at the bottom where the council's name is. A tier holds as
    // many seats as its arc has room for; the seats are shared over the fewest tiers that hold them all, in proportion to
    // each tier's length, and spaced evenly along it. Returns the seat radius, the tiers (radius and seat count), the arc
    // (from `start`, `span` radians clockwise) and each seat's offset from the council (tier by tier, left to right).
    function seatRadius(count) { return count <= 4 ? 12 : count <= 9 ? 9.5 : count <= 18 ? 7.5 : 6; }
    function seatSpark(r) { return Math.max(1.8, r * .22); }
    function seatHalo(r) { return r + Math.max(3, Math.round(r * .4)); }
    function romanSeatLayout(count, near = false) {
      // (the arc: 240 degrees for three seats, the ends a third of the way below the sides, up to 249 for a crowded senate)
      const r = seatRadius(count), span = Math.PI * (4 / 3 + .05 * Math.min(1, Math.max(0, count - 3) / 9)), start = -Math.PI / 2 - span / 2;
      // A small senate (up to five seats) reaches as far round the council as its seats always did (87, or 73 when packed tight), so the
      // rest of the picture stays where it was and its seats' lines show; a crowded one sits close (its lines are faint). No two
      // seats' halos (their pick targets), nor a seat's and the council's (its circle + 8), ever meet: the gaps are at least the halos' rims.
      const rim = seatHalo(r) - r, pitch = 2 * r + Math.max(count <= 6 ? 7 : count <= 16 ? 4.5 : 3.2, 2 * rim + .5);
      const inner = Math.max(count <= 5 ? (near ? 73 : 87) - r : 29 + r + (near ? 8 : 11), 29 + 8 + seatHalo(r) + .5), step = Math.max(2 * r + (count <= 6 ? 7 : count <= 16 ? 5 : 4), 2 * seatHalo(r) + .5);
      const radii = [], caps = [];
      // (a tier of k seats from one end of its arc to the other has its neighbours a chord of span / (k - 1) apart)
      for (let t = 0, held = 0; held < count; t++) { const R = inner + t * step, cap = Math.max(1, Math.floor(span / (2 * Math.asin(Math.min(1, pitch / (2 * R)))) + 1e-9) + 1); radii.push(R); caps.push(cap); held += cap; }
      // In proportion to each tier's radius (its length), never over a tier's room.
      const total = radii.reduce((sum, R) => sum + R, 0), counts = radii.map((R, t) => Math.min(caps[t], Math.floor(count * R / total)));
      for (let left = count - counts.reduce((sum, k) => sum + k, 0); left > 0; left--) {
        let best = -1, most = -Infinity;
        radii.forEach((R, t) => { const want = count * R / total - counts[t]; if (counts[t] < caps[t] && want > most) { most = want; best = t; } });
        counts[best]++;
      }
      const offsets = [];
      // Each tier's seats from one end of the arc to the other, evenly; one seat at the top, two a third of a turn apart over the council.
      counts.forEach((k, t) => { const wide = Math.min(span, (k - 1) * Math.PI * 2 / 3); for (let i = 0; i < k; i++) { const angle = k === 1 ? -Math.PI / 2 : -Math.PI / 2 - wide / 2 + wide * i / (k - 1); offsets.push({ dx: Math.cos(angle) * radii[t], dy: Math.sin(angle) * radii[t], tier: t, angle, distance: radii[t] }); } });
      // (its reach: to the outer seats' edge; in a tight canvas with room for the top seat's name too, a crowded senate a little more)
      const reach = radii[radii.length - 1] + r + (count <= 5 ? (near ? 10 : 0) : 6);
      return { r, start, span, tiers: radii.map((R, t) => ({ R, count: counts[t] })).filter(tier => tier.count > 0), offsets, reach, crowd: count >= 6 };
    }
    // How many seats a council seat fills now: one for each of its sessions working at once (at least its own).
    function seatSlots(agent) {
      const sessions = (Array.isArray(agent?.sessions) ? agent.sessions : []).filter(session => session && session.busy).length;
      return Math.max(1, Number(agent?.busy) || 0, sessions);
    }
    // A council's senate: its seats (by name) and one more seat for each further session of a seat working now (at most
    // SENATE_MAX seats in all). Each seat agent has a wedge of the benches of its own, left to right in name order; the
    // seat agent itself sits in its wedge's innermost seat nearest the wedge's middle, its other sessions round it.
    const SENATE_MAX = 48;
    function senateOf(seats, near) {
      let room = Math.max(0, SENATE_MAX - seats.length);
      const slots = seats.map(seat => { const more = Math.min(room, seatSlots(seat) - 1); room -= more; return 1 + more; });
      const count = slots.reduce((sum, k) => sum + k, 0), layout = romanSeatLayout(count, near);
      // (seats alone, one each, go round from the top as they always did: the first at the top, then clockwise)
      const round = count === seats.length, from = angle => ((angle + Math.PI / 2) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
      const order = layout.offsets.map((offset, i) => ({ ...offset, i })).sort((a, b) => round ? from(a.angle) - from(b.angle) || a.tier - b.tier : a.angle - b.angle || a.tier - b.tier);
      const offsets = [], extras = [];
      let cursor = 0;
      seats.forEach((seat, s) => {
        const wedge = order.slice(cursor, cursor + slots[s]); cursor += slots[s];
        const middle = (wedge[0].angle + wedge[wedge.length - 1].angle) / 2;
        const own = wedge.reduce((best, item) => !best || item.tier < best.tier || (item.tier === best.tier && Math.abs(item.angle - middle) < Math.abs(best.angle - middle)) ? item : best, null);
        offsets.push(own);
        wedge.filter(item => item !== own).forEach((item, j) => extras.push({ agent: seat.name, slot: j + 1, slots: slots[s], dx: item.dx, dy: item.dy }));
      });
      return { ...layout, count, offsets, extras };
    }
    function reseat() {
      if (orbitHold(reseat)) return;
      positions.forEach(point => {
        const lead = point.parent && positions.get(point.parent);
        if (lead) { point.x = lead.x + point.dx; point.y = lead.y + point.dy; point.fixed = false; }
      });
    }
    // Everything surrounds the orchestrator: one ring (a tall oval in a narrow
    // panel) with each group side by side on it. Manual pins still win.
    function addPositions(agents) {
      if (orbitHold(addPositions, agents)) return;
      const rect = { width: root.clientWidth, height: Math.max(1, root.clientHeight - (notice.hidden ? 0 : notice.offsetHeight)) };
      if (rect.width <= 0 || viewport.clientWidth <= 0 || viewport.clientHeight <= 0) return;
      const compact = arrangement === 'compact';
      READABLE = readableFor(root.clientWidth);
      // A narrow canvas is laid out for what the bottom sheet leaves of it (n103), open or not: every circle and name fits
      // above the sheet at a readable size, and opening or closing it never re-lays out the agents.
      const sheetOpen = compact && root.classList.contains('ag-details-open'), sheetHigh = Math.max(0, Math.min(root.clientHeight * .4, root.clientHeight - 112));
      const full = viewport.clientHeight + (sheetOpen ? (parseFloat(getComputedStyle(root).getPropertyValue('--ag-sheet-height')) || 0) + 28 : 0);
      const canvasHeight = Math.max(1, Math.round(compact ? full - sheetHigh - 28 : viewport.clientHeight));
      // Wide: the oval is shaped for the canvas the details panel (detailWidth()) leaves, open or not, so opening it
      // never re-lays out the agents and they still fit at a readable size beside it.
      // A canvas the details leave taller than wide (n103: 760 px) gets a taller oval, chosen below once its size is known.
      const open = (rect.width - detailWidth()) / rect.height, tall = open < 1;
      const aspect = Math.round(clamp(open, 1, 1.3) * 20) / 20;
      const byAgent = new Map(agents.map(a => [a.name, a])), orbit = satellites(byAgent), rings = loopRings(byAgent, orbit);
      const isSeat = a => { const lead = a.parent && a.parent !== a.name && a.parent !== hubName && byAgent.get(a.parent); return !!lead && !(lead.parent && byAgent.has(lead.parent)); };
      // (a council seat with sessions working at once fills a seat for each: the senate is laid out again as that number changes)
      const base = JSON.stringify([arrangement, compact ? [Math.round(rect.width), canvasHeight] : tall ? ['tall', Math.round(rect.width), Math.round(rect.height)] : aspect, hubName, snapshot?.structure?.source === 'folder' ? (snapshot.groups || []).map(group => group.id) : null, agents.map(a => isSeat(a) ? [a.name, a.group, a.parent, seatSlots(a)] : [a.name, a.group, a.parent]).sort(), [...orbit].sort()]);
      const signature = JSON.stringify([base, rings.map(ring => [ring.key, ring.names, ring.movable])]);
      if (signature === layoutSignature) return;
      // Only the loops changed: the agents that move glide to their places (once, briefly).
      const glide = !!layoutSignature && JSON.parse(layoutSignature)[0] === base && !reducedMotion();
      layoutSignature = signature;
      stopLayout();
      const seatsOf = new Map();
      agents.filter(isSeat).sort((a, b) => a.name.localeCompare(b.name)).forEach(a => { if (!seatsOf.has(a.parent)) seatsOf.set(a.parent, []); seatsOf.get(a.parent).push(a); });
      // A group's members sit round their lead as seats sit round the council (and leave the ring).
      agents.filter(a => orbit.has(a.name)).sort((a, b) => a.name.localeCompare(b.name)).forEach(a => { const lead = orbit.get(a.name); if (!seatsOf.has(lead)) seatsOf.set(lead, []); seatsOf.get(lead).push(a); });
      // An agent the user added and dropped somewhere stays there and takes no place on the ring, so adding it moves no
      // other agent (n103).
      const dropped = a => a.added === true && !isSeat(a) && !orbit.has(a.name) && a.name !== hubName && Number.isFinite(movedHere()[a.name]?.x) && !seatsOf.has(a.name);
      const ring = agents.filter(a => a.name !== hubName && !isSeat(a) && !orbit.has(a.name) && !dropped(a));
      const keys = Array.from(new Set(ring.map(a => a.group)));
      // With a structure folder the ring follows the folder order, first group at the top; otherwise the built-in order.
      const listed = snapshot?.structure?.source === 'folder' ? (snapshot.groups || []).map(group => group.id).filter(id => keys.includes(id)) : null;
      const order = listed ? listed.slice(1) : ['decide', 'build', 'verify', 'understand'];
      const lead = listed ? listed.slice(0, 1) : keys.filter(key => !order.includes(key)).sort((a, b) => Number(b === 'council') - Number(a === 'council') || String(a).localeCompare(String(b)));
      // With implementer loops on a canvas narrower than IMPL_NAME_FROM the picture is packed tighter, so that it fits the canvas (see `power` below).
      const tight = compact && root.clientWidth < IMPL_NAME_FROM && agents.some(a => implLoopOf(a.name));
      const slot = compact ? (tight ? COMPACT_SLOT : 100) : SLOT, gapBetween = tight ? COMPACT_GROUP_GAP : GROUP_GAP;
      const groups = [...lead, ...order.filter(key => keys.includes(key)), ...(listed ? keys.filter(key => !listed.includes(key)).sort() : [])].map(key => {
        const units = ring.filter(a => a.group === key).sort((a, b) => a.name.localeCompare(b.name)).map(agent => {
          const seats = seatsOf.get(agent.name) || [], members = seats.some(seat => orbit.has(seat.name));
          const senate = seats.length && !members ? senateOf(seats, tight) : null, offsets = senate ? senate.offsets : seatOffsets(seats.length, members, tight);
          // An implementer's planet carries its loop's markers (IMPL_REACH round its centre) and a long name: it takes a wider slot,
          // so two never overlap or stand on one another.
          const looped = !seats.length && !!implLoopOf(agent.name), reach = senate ? senate.reach : seats.length ? offsets[0].distance + MEMBER_REACH : looped ? IMPL_REACH : 23, labelW = looped ? implLabelWidth(agent) : 0;
          return { agent, seats, members, offsets, senate, reach, looped, labelW, width: seats.length ? Math.max(slot, 2 * reach + (tight ? COMPACT_GROUP_GAP : 34)) : looped ? Math.max(slot, compact ? COMPACT_IMPL_SLOT : IMPL_SLOT) : slot };
        });
        return { key, units, width: units.reduce((sum, unit) => sum + unit.width, 0) };
      });
      // Four or more implementers on a narrow canvas go into a grid under the sun (3 columns when their names fit side by side, else 2) in
      // the place the oval keeps for them: two rows instead of three, so the picture is shorter and stays clear of the controls below and
      // the figures on top (and the lower right corner is free).
      const gridUnits = tight ? groups.flatMap(group => group.units.filter(unit => unit.looped)) : [], gridded = gridUnits.length >= COMPACT_GRID_FROM;
      let gridCols = 2, gridPitch = 0, gridRows = 0;
      if (gridded) {
        // (their names as measured: the estimate runs long)
        gridUnits.forEach(unit => { const measured = implLabelMeasured(unit.agent); if (measured > 0) unit.labelW = Math.min(unit.labelW, measured); });
        const widest = Math.max(...gridUnits.map(unit => unit.labelW)), edge = rect.width / 2 / READABLE - widest / 2 - 6;
        gridCols = gridUnits.length >= 5 && edge >= widest + 10 ? 3 : 2;
        gridPitch = gridCols === 3 ? widest + 10 : 2 * Math.min(edge, widest / 2 + 10);
        gridRows = Math.ceil(gridUnits.length / gridCols);
        // (they keep the oval's bottom as one row's width, not a slot each: the oval is no longer than it needs to be)
        gridUnits.forEach(unit => { unit.width = slot; });
        groups.forEach(group => { group.width = group.units.reduce((sum, unit) => sum + unit.width, 0); });
      }
      const gridBottom = gridded ? COMPACT_IMPL_FIRST + (gridRows - 1) * COMPACT_IMPL_ROW + IMPL_REACH + 24 : 0;
      // With nothing to sit between them at the top, keep a gap there so the
      // first and last groups do not close up.
      if (!lead.length && groups.length > 2) groups.unshift({ key: '', units: [], width: slot });
      const depth = Math.max(0, ...groups.flatMap(group => group.units.map(unit => unit.seats.length ? unit.reach : 0)));
      const filled = groups.reduce((sum, group) => sum + group.width, 0), needed = filled + groups.length * gapBetween;
      // A narrow canvas is short above its sheet: the oval is as flat as the council's seats allow (n103).
      const least = 38 + (depth ? depth + (compact ? 24 : 64) : (compact ? 64 : 104));
      let power = 2;
      const lengthOf = (a, b) => tight ? ellipse(a, b, power).length : perimeter(a, b);
      const grow = fits => { let low = least, high = least + needed; for (let i = 0; i < 32; i++) { const middle = (low + high) / 2; if (fits(middle)) high = middle; else low = middle; } return high; };
      let rx, ry;
      if (compact) {
        // What the sheet leaves is wider than tall: the oval takes the width the canvas shows at the smallest readable
        // size (names either side) and is as flat as that allows.
        const narrowness = READABLE_FULL / READABLE; // 1 from 360 px up, more as the panel gets narrower
        rx = Math.max(60, (rect.width - 4) / READABLE / 2 - 50 - 80 * (1 - 1 / narrowness));
        // The oval is as round as the canvas's height allows: when the whole picture would be taller than the closed
        // canvas at the smallest readable size, the track squares off (a rounder-cornered box: more length for the
        // same width and height) step by step instead of the picture growing taller (the first that fits, else the
        // squarest). Each unit's reach up and down (its circle, its loop's markers and its name) is measured at the places
        // it would have on the track.
        const reachUp = unit => unit.looped ? IMPL_REACH + 4 : (unit.seats.length ? unit.reach : Math.max(unit.reach, 39)) + 6, reachDown = unit => unit.looped ? IMPL_REACH + 26 : (unit.seats.length ? unit.reach : Math.max(unit.reach, 51)) + 6;
        const spanOf = track => {
          const sweep = clamp((track.length - groups.length * gapBetween) / (filled || 1), 1, 1.25), between = groups.length ? (track.length - filled * sweep) / groups.length : 0;
          let top = 0, bottom = 0, along = groups.length ? -groups[0].width * sweep / 2 : 0;
          groups.forEach(group => { group.units.forEach(unit => { const width = unit.width * sweep, y = track.at(along + width / 2).y; along += width; top = Math.min(top, y - reachUp(unit)); bottom = Math.max(bottom, y + reachDown(unit)); }); along += between; });
          return Math.max(bottom, 60, gridBottom) - Math.min(top, -60);
        };
        const room = (full - COMPACT_TOP - 8) / READABLE;
        for (const next of tight ? COMPACT_POWERS : [2]) {
          power = next; ry = least;
          if (lengthOf(rx, ry) < needed) ry = grow(value => lengthOf(rx, value) >= needed);
          if (spanOf(ellipse(rx, ry, power)) <= room) break;
        }
        // A tall panel is used, not left empty: the oval grows into spare height above the sheet.
        // (with a grid under the sun: as tall as leaves the picture clear of the figures on top and the controls below, its bottom no lower than the grid's last row)
        ry = Math.max(ry, Math.min(rx * 2.2 * narrowness * narrowness, gridded ? Math.min((full - COMPACT_TOP - 8) / READABLE - Math.max(depth + 34, 96) - gridBottom, COMPACT_IMPL_FIRST + (gridRows - 1) * COMPACT_IMPL_ROW) : canvasHeight / 2 * narrowness - Math.max(depth + 34, 96)));
      } else {
        const oval = a => perimeter(a * least, least) < needed ? grow(value => perimeter(a * value, value) >= needed) : least;
        let shape = aspect;
        if (tall) {
          // Of the ovals from tall to round, the one the open canvas shows largest (names either side, the seats above
          // and the names below, the figures on top), while the closed canvas, as high and wider, still fits it at a
          // readable size.
          const across = rect.width - detailWidth() - 2 * EDGE, high = rect.height - 2 * EDGE;
          let best = -Infinity;
          for (let step = 0; step <= 12; step++) {
            const a = .4 + step * .05, value = oval(a), w = 2 * a * value + 110, h = 2 * value + depth + 60;
            const score = Math.min(across / w, high / h) + (high / h >= READABLE ? 10 : 0);
            if (score > best + 1e-9) { best = score; shape = a; }
          }
        }
        ry = oval(shape);
        rx = shape * ry;
      }
      const path = ellipse(rx, ry, tight ? power : 2), spread = clamp((path.length - groups.length * gapBetween) / (filled || 1), 1, 1.25);
      groups.forEach(group => { group.units.forEach(unit => { unit.width *= spread; }); group.width *= spread; });
      const gap = groups.length ? (path.length - filled * spread) / groups.length : 0;
      const seeds = new Map();
      senates = new Map();
      let cursor = groups.length ? -groups[0].width / 2 : 0;
      groups.forEach(group => {
        group.units.forEach(unit => {
          const point = path.at(cursor + unit.width / 2);
          cursor += unit.width;
          seeds.set(unit.agent.name, { x: point.x, y: point.y, r: unit.seats.length ? 29 : 23, reach: unit.reach, looped: unit.looped, labelW: unit.labelW, group: unit.agent.group, parent: '', dx: 0, dy: 0 });
          const r = unit.senate ? unit.senate.r : 23;
          unit.seats.forEach((seat, i) => seeds.set(seat.name, { x: 0, y: 0, r, reach: r, group: seat.group, parent: unit.agent.name, dx: unit.offsets[i].dx, dy: unit.offsets[i].dy, seat: !!unit.senate, crowd: !!unit.senate?.crowd }));
          if (unit.senate) senates.set(unit.agent.name, unit.senate);
        });
        cursor += gap;
      });
      gridUnits.forEach((unit, i) => {
        if (!gridded) return;
        const column = i % gridCols, row = Math.floor(i / gridCols);
        seeds.set(unit.agent.name, { x: (column - (gridCols - 1) / 2) * gridPitch, y: COMPACT_IMPL_FIRST + row * COMPACT_IMPL_ROW, r: 23, reach: unit.reach, looped: true, labelW: unit.labelW, group: unit.agent.group, parent: '', dx: 0, dy: 0 });
      });
      const hub = byAgent.get(hubName);
      if (hub) seeds.set(hub.name, { x: 0, y: 0, r: 38, reach: 38, group: hub.group, parent: '', dx: 0, dy: 0 });
      agents.filter(dropped).forEach(a => seeds.set(a.name, { x: 0, y: 0, r: 23, reach: 23, group: a.group, parent: '', dx: 0, dy: 0 }));
      const placedByUser = movedHere();
      const targets = Array.from(seeds, ([name, seed]) => {
        const saved = placedByUser[name], pinned = !seed.parent && !!saved && Number.isFinite(saved.x);
        const seat = !!seed.parent && !!saved && Number.isFinite(saved.dx) ? { dx: saved.dx, dy: saved.dy } : {};
        return { name, ...seed, ...seat, ...(pinned ? { x: saved.x, y: saved.y } : {}), pinned, still: pinned || name === hubName };
      });
      const bodies = targets.filter(target => !target.parent), limit = body => Math.max(0, rect.width / 2 * READABLE_FULL / READABLE - (body.looped ? Math.max(body.reach + EDGE, body.labelW / 2 + 6) : body.reach + EDGE));
      // What a planet takes up with its name: its ring and its name under it (an implementer's name is long, and shifted inward by
      // measureLabels when the planet is near a side of the canvas); the others as a circle with their name's width.
      const sideRoom = () => rect.width / 2 / (compact ? READABLE : 1);
      const footprint = body => {
        if (body.box) return body.box;
        if (body.name === hubName) return { left: body.x - 124, right: body.x + 124, top: body.y - 46, bottom: body.y + 122 }; // (the sun, its name and its chip under it)
        if (!body.looped) return { left: body.x - Math.max(body.reach, 46), right: body.x + Math.max(body.reach, 46), top: body.y - body.reach - 4, bottom: body.y + body.reach + 22 };
        const half = body.labelW / 2 + (gridded ? 0 : 3), room = Math.max(0, sideRoom() - half - 6), shift = compact ? clamp(body.x, -room, room) - body.x : 0, cx = body.x + shift;
        return { left: Math.min(body.x - body.reach - 2, cx - half), right: Math.max(body.x + body.reach + 2, cx + half), top: body.y - body.reach - 2, bottom: body.y + body.reach + 24 };
      };
      // The controls (fit, 3D, menu) lie over the canvas's lower right corner and the figures over its top: with implementer loops on a
      // narrow canvas the corner is kept clear, as a still box the planets are pushed away from (about where the picture's own
      // corner is: the track's bottom).
      const corner = tight && !gridded ? { name: '', x: 0, y: 0, reach: 0, looped: true, still: true, box: { left: rect.width / 2 / READABLE - 150 / READABLE, right: rect.width / 2 / READABLE + 6, top: ry + IMPL_REACH + 26 - 56 / READABLE, bottom: ry + IMPL_REACH + 60 } } : null;
      const crowd = corner ? [...bodies, corner] : bodies;
      const settle = () => {
        for (let iteration = 0; iteration < 200; iteration++) {
          let moved = false;
          for (let i = 0; i < crowd.length; i++) for (let j = i + 1; j < crowd.length; j++) {
            const a = crowd[i], b = crowd[j], room = a.reach + b.reach + (tight ? 10 : 18);
            if (a.still && b.still) continue;
            // An implementer's planet keeps the room for its name under it: the box of its ring and its name stays clear of every other planet's.
            if (a.looped || b.looped) {
              const fa = footprint(a), fb = footprint(b), ox = Math.min(fa.right, fb.right) - Math.max(fa.left, fb.left) + 4, oy = Math.min(fa.bottom, fb.bottom) - Math.max(fa.top, fb.top) + 4;
              if (ox <= 0 || oy <= 0) continue;
              // Along the axis it overlaps least, unless the canvas leaves no room for the one that moves that way.
              const side = Math.sign(b.x - a.x) || 1, share = !a.still && !b.still ? .5 : 1;
              const roomX = compact && ((!a.still && Math.abs(a.x - side * ox * share) > limit(a) + .5) || (!b.still && Math.abs(b.x + side * ox * share) > limit(b) + .5));
              const alongY = (oy <= ox || roomX) && !a.box && !b.box, sign = alongY ? Math.sign(b.y - a.y) || 1 : side, push = (alongY ? oy : ox) * share;
              if (!a.still) { if (alongY) a.y -= sign * push; else a.x -= sign * push; }
              if (!b.still) { if (alongY) b.y += sign * push; else b.x += sign * push; }
              moved = true;
              continue;
            }
            let dx = b.x - a.x, dy = b.y - a.y, distance = Math.hypot(dx, dy);
            if (distance >= room) continue;
            if (distance < .001) { dx = 0; dy = 1; distance = 1; }
            const push = (room - distance + .1) * (!a.still && !b.still ? .5 : 1);
            if (!a.still) { a.x -= dx / distance * push; a.y -= dy / distance * push; }
            if (!b.still) { b.x += dx / distance * push; b.y += dy / distance * push; }
            moved = true;
          }
          if (compact) bodies.forEach(body => { if (!body.still) body.x = clamp(body.x, -limit(body), limit(body)); });
          if (!moved) break;
        }
      };
      settle();
      const placed = new Map(bodies.map(body => [body.name, body]));
      // Full loops: their moving agents go onto an even circle, in path order, in free space (placeRings); nothing else moves.
      if (rings.length) placeRings(rings, placed, targets, placedByUser, compact ? { width: rect.width, height: canvasHeight } : { width: rect.width - detailWidth(), height: rect.height, wide: true });
      const before = new Map(Array.from(positions, ([name, point]) => [name, { x: point.x, y: point.y }]));
      // What this layout moved: agents new to the picture, and those going onto, off or along a loop's circle (`steady`
      // when nothing else moved: then the camera stays where it is, see settleCamera).
      const changed = [];
      let steady = true;
      targets.forEach(target => {
        if (target.parent) { const owner = placed.get(target.parent); target.x = owner.x + target.dx; target.y = owner.y + target.dy; }
        const point = positions.get(target.name) || {}, was = before.get(target.name);
        if (!was || Math.hypot(was.x - target.x, was.y - target.y) > .5) { changed.push(target.name); if (was && !target.ring && !point.ring && !(target.parent && placed.get(target.parent)?.ring)) steady = false; }
        positions.set(target.name, Object.assign(point, { x: target.x, y: target.y, r: target.r, reach: target.reach, group: target.group, parent: target.parent, dx: target.dx, dy: target.dy, fixed: target.pinned, ring: target.ring || '', seat: !!target.seat, crowd: !!target.crowd }));
      });
      layoutChange = { changed, steady: steady && before.size > 0 };
      // A re-laid-out picture (not only a loop or a new agent) has no view to go back to when the details close.
      if (!layoutChange.steady && changed.length) closedView = null;
      if (glide) glideFrom(before);
    }
    function reducedMotion() { return root.dataset.agMotion === 'none' || !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches; }
    // One short glide from where the agents were to where the layout put them (a loop formed or went), then still.
    let glideState = null;
    function glideFrom(before) {
      const items = [];
      positions.forEach((point, name) => { const from = before.get(name); if (from && Number.isFinite(from.x) && Math.hypot(from.x - point.x, from.y - point.y) > .5) items.push({ name, fx: from.x, fy: from.y, tx: point.x, ty: point.y }); });
      if (!items.length) return;
      const started = performance.now();
      glideState = { items };
      const frame = now => {
        if (!alive || !glideState || glideState.items !== items) return;
        // A frame's time can be a little before the glide began: never step backwards.
        const t = clamp((now - started) / RING_MS, 0, 1), ease = 1 - (1 - t) ** 3;
        items.forEach(item => { const point = positions.get(item.name); if (point) { point.x = item.fx + (item.tx - item.fx) * ease; point.y = item.fy + (item.ty - item.fy) * ease; positionNode(item.name); } });
        updateEdges();
        if (t < 1) layoutFrame = requestAnimationFrame(frame); else { layoutFrame = null; glideState = null; }
      };
      items.forEach(item => { const point = positions.get(item.name); point.x = item.fx; point.y = item.fy; });
      layoutFrame = requestAnimationFrame(frame);
    }
    function indexSteps() {
      agentsByName = new Map(snapshot.agents.map(a => [a.name, a]));
      const sessionOwners = new Map();
      stepsByAgent = new Map(snapshot.agents.map(a => [a.name, []])); nodeOwners = new Map();
      stepsById = new Map();
      snapshot.agents.forEach(a => a.sessions.forEach(s => sessionOwners.set(s.id, a.name)));
      (snapshot.graph?.nodes || []).forEach(node => {
        stepsById.set(node.id, node);
        const owner = sessionOwners.get(node.session) || (agentsByName.has(node.agent) ? node.agent : null);
        if (owner) { stepsByAgent.get(owner).push(node); nodeOwners.set(node.id, owner); }
      });
    }
    function stepsFor(agent) {
      return stepsByAgent.get(agent.name) || [];
    }
    function busySteps(agent) { return stepsFor(agent).filter(n => n.busy); }
    function sessionToOpen(agent) {
      if (typeof options.onOpenSession !== 'function' || !agent?.busy) return '';
      const own = agent.name === hubName;
      const pool = own ? visibleAgents.filter(other => other.name !== hubName).flatMap(other => other.sessions) : agent.sessions;
      const newest = pool.filter(session => session.busy && session.id !== snapshot?.root?.id).reduce((latest, session) => !latest || Number(session.updated || session.created || 0) > Number(latest.updated || latest.created || 0) ? session : latest, null);
      return newest?.id || (own && snapshot?.root?.id) || '';
    }
    function activateAgent(name, origin) { select('agent', name, origin); }
    // Opening a session is the user's explicit choice, made from the details. The graph stays where it is.
    function openSession(name) {
      const sessionID = sessionToOpen(agentsByName.get(name));
      if (!sessionID) return;
      try { Promise.resolve(options.onOpenSession({ agent: name, sessionID })).catch(() => {}); } catch (_) { /* the details stay open either way */ }
    }
    function learningLine(learning) { return [learning.total + (learning.total === 1 ? ' note' : ' notes'), learning.pending ? learning.pending + ' new' : '', learning.due ? 'change due' : '', learning.improvements ? learning.improvements + ' applied' : '', waitingProposals() ? waitingProposals() + (waitingProposals() === 1 ? ' proposal waiting' : ' proposals waiting') : ''].filter(Boolean).join(' · '); }
    function cells(parent, pairs) {
      const grid = el('div', 'ag-stats');
      pairs.forEach(([label, value]) => { const cell = el('div', 'ag-stat'); cell.append(el('span', 'ag-stat-label', label), el('span', 'ag-stat-value', value)); grid.append(cell); });
      parent.append(grid);
    }
    function notes(parent, list) { list.forEach(note => { const row = el('p', 'ag-note', text(note.text)); row.title = text(note.text); parent.append(row); }); }
    function positionNode(name) {
      const node = nodes.get(name), p = positions.get(name);
      if (!node || !p) return;
      node.setAttribute('transform', 'translate(' + p.x + ' ' + p.y + ')' + orbitNode(node, name));
      if (name === hubName) { flareLayer.setAttribute('transform', node.getAttribute('transform')); sidePaint(); }
      if (senateViews.has(name)) placeSenate(name);
    }
    // A council's senate as drawn (senateOf): its benches (a hairline arc along each tier, from four seats up) and a small
    // circle for each further session of a seat working now, in its seat agent's colours; a click on one opens its seat
    // agent's details at that session. They are not agents: no name, no line, no count; they follow their council.
    const senateViews = new Map(); // council -> { group, tiers, seats: Map(key -> element), stamp }
    let pickedSession = null; // { agent, id }: the session a click on a senate seat asked for (marked in the details)
    function senateSessions(agent) { return (Array.isArray(agent?.sessions) ? agent.sessions : []).filter(session => session && session.busy && typeof session.id === 'string'); }
    function renderSenates() {
      const seen = new Set();
      senates.forEach((senate, lead) => {
        if (!positions.has(lead) || !nodes.has(lead)) return;
        seen.add(lead);
        let view = senateViews.get(lead);
        if (!view) {
          const group = svg('g', { class: 'ag-senate', 'data-council': lead }), tiers = svg('g', { class: 'ag-council-tiers', 'aria-hidden': 'true' });
          group.append(tiers); senateLayer.append(group);
          view = { group, tiers, seats: new Map(), stamp: '' }; senateViews.set(lead, view);
        }
        const stamp = JSON.stringify([senate.count, senate.start, senate.span, senate.tiers]);
        if (view.stamp !== stamp) {
          view.stamp = stamp; view.group.dataset.seats = String(senate.count);
          const arc = R => { const a = senate.start, b = senate.start + senate.span; return 'M ' + (Math.cos(a) * R).toFixed(2) + ' ' + (Math.sin(a) * R).toFixed(2) + ' A ' + R.toFixed(2) + ' ' + R.toFixed(2) + ' 0 ' + (senate.span > Math.PI ? 1 : 0) + ' 1 ' + (Math.cos(b) * R).toFixed(2) + ' ' + (Math.sin(b) * R).toFixed(2); };
          view.tiers.replaceChildren(...(senate.count >= 4 ? senate.tiers.map(tier => svg('path', { class: 'ag-council-tier', d: arc(tier.R), 'data-radius': tier.R.toFixed(2) })) : []));
        }
        const keys = new Set();
        senate.extras.forEach(extra => {
          const key = extra.agent + '#' + extra.slot;
          keys.add(key);
          let item = view.seats.get(key);
          if (!item) {
            item = svg('g', { class: 'ag-seat-extra', role: 'button', 'data-seat-agent': extra.agent, 'data-seat-slot': String(extra.slot), 'data-busy': '1' });
            item.append(svg('circle', { class: 'ag-halo' }), svg('circle', { class: 'ag-core' }), svg('circle', { class: 'ag-spark' }), svg('title'));
            view.group.append(item); view.seats.set(key, item);
          }
          item.senateSeat = extra;
          const agent = shownAgents.get(extra.agent), session = senateSessions(agent)[extra.slot] || null, name = agent ? fullName(agent) : extra.agent;
          // (every further session's seat is at work: its centre shows the "at work" glyph)
          if (!item.querySelector(':scope > .ag-zone-mark')) { const mark = svg('g', { class: 'ag-zone-mark', 'aria-hidden': 'true', 'data-zone': 'working' }); mark.append(markPlate(zoneMarkSize(senate.r)), liveGlyph('working', zoneMarkSize(senate.r), true)); item.querySelector('.ag-spark').after(mark); }
          const said = name + (session?.title ? ' · ' + text(session.title) : '');
          item.dataset.seatSession = session?.id || ''; item.dataset.group = agent?.group || 'council';
          item.querySelector('title').textContent = said; item.setAttribute('aria-label', said + ', working');
        });
        view.seats.forEach((item, key) => { if (!keys.has(key)) { item.remove(); view.seats.delete(key); } });
        placeSenate(lead);
      });
      senateViews.forEach((view, lead) => { if (!seen.has(lead)) { view.group.remove(); senateViews.delete(lead); } });
    }
    // Where a senate is drawn: round its council in 2D; in 3D each further session's seat goes round on its seat agent's own
    // moon orbit (spaced evenly along it from the seat agent), sized and shrunk as a moon, the benches fading out with the morph.
    function placeSenate(lead) {
      const view = senateViews.get(lead), senate = senates.get(lead), p = positions.get(lead);
      if (!view || !senate || !p) return;
      const in3d = orbit.shown && !!orbit.base?.has(lead) && !!orbit.view, e = in3d ? orbit.k : 0;
      view.tiers.setAttribute('transform', 'translate(' + p.x + ' ' + p.y + ')');
      view.tiers.style.opacity = e > .001 ? Math.max(0, 1 - e).toFixed(3) : '';
      view.seats.forEach(item => {
        const extra = item.senateSeat;
        let x = p.x + extra.dx, y = p.y + extra.dy, s = 1, r = senate.r;
        if (in3d) {
          const b = orbit.base.get(lead), fx = b.x + extra.dx, fy = b.y + extra.dy, q = orbitSenateSeat(lead, extra, b);
          x = fx + (q.x - fx) * e; y = fy + (q.y - fy) * e; s = 1 + e * .3 * (q.depth + 1) / 2; r = senate.r * (1 - (1 - MOON_DISC) * e);
        }
        item.setAttribute('transform', 'translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ')' + (s > 1.0005 ? ' scale(' + s.toFixed(4) + ')' : ''));
        const k = r / senate.r;
        item.querySelector('.ag-core').setAttribute('r', r.toFixed(2));
        item.querySelector('.ag-spark').setAttribute('r', (seatSpark(senate.r) * k).toFixed(2));
        const seatMark = item.querySelector(':scope > .ag-zone-mark');
        if (seatMark) { if (Math.abs(k - 1) > .005) seatMark.setAttribute('transform', 'scale(' + k.toFixed(3) + ')'); else seatMark.removeAttribute('transform'); }
        item.querySelector('.ag-halo').setAttribute('r', (in3d ? Math.max(seatHalo(r), MOON_PICK / ((camera.scale || 1) * s)) : seatHalo(r)).toFixed(2));
      });
    }
    // A further session's seat in the 3D figure: on its seat agent's moon orbit, `slot` of `slots` of a turn ahead of it.
    function orbitSenateSeat(lead, extra, b) {
      const at = orbit.full?.get(lead), moon = orbit.moonOf?.get(extra.agent);
      if (!at) return { x: b.x + extra.dx, y: b.y + extra.dy, depth: 0 };
      const size = 1 + .3 * (at.depth + 1) / 2;
      if (!moon) return { x: at.x + extra.dx * size, y: at.y + extra.dy * size, depth: at.depth };
      const o = orbitAim(orbitMoonDir(moon.orb, moon.orb.phase + orbit.moon + 2 * Math.PI * extra.slot / extra.slots), orbit.view.turn, orbit.view.elevation), R = moon.ring.radius * moon.orb.grow;
      return { x: at.x + o.x * R * size, y: at.y - o.up * R * size, depth: at.depth + o.depth * MOON_DEPTH };
    }
    // A click on a senate seat: its seat agent's details, at that session.
    function openSenateSeat(item) {
      const name = item?.dataset.seatAgent;
      if (!name || !agentsByName.has(name)) return;
      pickedSession = item.dataset.seatSession ? { agent: name, id: item.dataset.seatSession } : null;
      select('agent', name, nodes.get(name));
      if (pickedSession) detailScroll.querySelector('[data-session="' + CSS.escape(pickedSession.id) + '"]')?.scrollIntoView({ block: 'nearest' });
    }
    // Move one agent to (x, y) on the stage, as far as it goes without landing on another. A lead carries its
    // seats; a seat moves on its own and keeps its new place beside its lead. The place is remembered.
    function moveNode(name, x, y) {
      if (orbitRefuseMove()) return;
      const point = positions.get(name);
      if (!point) return;
      const lead = point.parent && positions.get(point.parent);
      let dx = x - point.x, dy = y - point.y;
      // A lead carries its seats, so the council stays a circle while it moves; an agent on a loop's circle carries
      // the whole circle (and their seats), so the ring stays round.
      const ring = !lead && point.ring ? point.ring : '';
      const moving = new Set(ring ? Array.from(positions).filter(([, other]) => other.ring === ring).map(([key]) => key) : [name]);
      if (!lead) positions.forEach((child, childName) => { if (moving.has(child.parent)) moving.add(childName); });
      // Nothing is moved out of the canvas: each agent, its name and its count stay inside, EDGE px in. One already
      // outside (the space shrank) can still move, only not further out.
      const width = viewport.clientWidth, height = viewport.clientHeight;
      if (width > 0 && height > 0) {
        let lowX = -Infinity, highX = Infinity, lowY = -Infinity, highY = Infinity;
        moving.forEach(key => {
          const member = positions.get(key), e = extentOf(member);
          lowX = Math.max(lowX, (EDGE - camera.x) / camera.scale - e.left - member.x); highX = Math.min(highX, (width - EDGE - camera.x) / camera.scale - e.right - member.x);
          lowY = Math.max(lowY, (EDGE - camera.y) / camera.scale - e.top - member.y); highY = Math.min(highY, (height - EDGE - camera.y) / camera.scale - e.bottom - member.y);
        });
        if (lowX <= highX) dx = clamp(dx, Math.min(0, lowX), Math.max(0, highX));
        if (lowY <= highY) dy = clamp(dy, Math.min(0, lowY), Math.max(0, highY));
      }
      // Too close to another is refused, unless the move takes it further away (so a crowded agent can get out).
      const valid = (dx, dy) => {
        for (const key of moving) {
          const member = positions.get(key);
          for (const [otherName, other] of positions) {
            if (moving.has(otherName)) continue;
            // (a senate's seats sit closer to one another and to their council: their halos are their room)
            const senate = (member.seat && (other.parent === member.parent || otherName === member.parent)) || (other.seat && key === other.parent);
            const room = member.r + other.r + (senate ? 4 : 14), after = Math.hypot(member.x + dx - other.x, member.y + dy - other.y);
            if (after < room && after < Math.hypot(member.x - other.x, member.y - other.y) - .001) return false;
          }
        }
        return true;
      };
      if (!valid(dx, dy)) {
        let low = 0, high = 1;
        for (let i = 0; i < 18; i++) {
          const middle = (low + high) / 2;
          if (valid(dx * middle, dy * middle)) low = middle; else high = middle;
        }
        if (low < .0001) return;
        dx *= low; dy *= low;
      }
      moving.forEach(key => {
        const member = positions.get(key);
        member.x += dx; member.y += dy; positionNode(key); measureLabels(nodes.get(key), member);
      });
      const here = moves[layoutKey()] ||= {};
      // A member keeps the place it had before it joined its group (where removing the group puts it back), and the
      // other way round.
      const kept = here[name] || {};
      if (ring) { const shift = here[ring] || { dx: 0, dy: 0 }; here[ring] = { dx: shift.dx + dx, dy: shift.dy + dy }; }
      else if (lead) { point.dx = point.x - lead.x; point.dy = point.y - lead.y; here[name] = { ...(Number.isFinite(kept.x) ? { x: kept.x, y: kept.y } : {}), dx: point.dx, dy: point.dy }; }
      else { point.fixed = true; here[name] = { x: point.x, y: point.y, ...(Number.isFinite(kept.dx) ? { dx: kept.dx, dy: kept.dy } : {}) }; }
      updateEdges();
    }
    // A move is over: keep it (storage and undo) when it changed anything; the camera stays where it is.
    function finishMove(before, entry = {}) {
      cleanPresses = 0;
      const layout = layoutKey();
      if (JSON.stringify(before) === JSON.stringify(moves[layout] || {})) return;
      renderNodes(visibleAgents); updateEdges(); saveMoves();
      const last = flowHistory.at(-1);
      // Alt+arrow presses on one agent in a row are one move for undo.
      if (entry.agent && last?.op === 'move' && last.agent === entry.agent && last.layout === layout && last.by === 'key') return;
      remember({ op: 'move', layout, before, ...entry });
    }
    // Put the given positions back (undo), or none (every agent back in its automatic place).
    function applyMoves(layout, positionsThen, record) {
      const before = copyMoves(layout);
      if (JSON.stringify(before) === JSON.stringify(positionsThen)) return false;
      if (Object.keys(positionsThen).length) moves[layout] = JSON.parse(JSON.stringify(positionsThen)); else delete moves[layout];
      saveMoves();
      if (record) remember({ op: 'move', layout, before });
      if (layout !== layoutKey()) { teamViews.delete(layout); return true; }
      stopLayout(); layoutSignature = '';
      positions.forEach(point => { point.fixed = false; });
      addPositions(visibleAgents); renderNodes(visibleAgents); updateEdges();
      if (trail.length && !trailPending) trailChanged();
      return true;
    }
    function resetMoves() {
      if (applyMoves(layoutKey(), {}, true)) fitView(false);
    }
    // The dim amount after a name (".ag-agent-cost", "· $1.20"): its width with the gap before it (0 when none is drawn), and its place
    // to the right of the name whose centre is at x and whose width is `width`.
    const COST_GAP = 4;
    const costSizes = new Map();
    function costExtra(node) {
      const label = node.querySelector(':scope > .ag-agent-cost'), words = label ? label.textContent : '';
      if (!words) return 0;
      let width = costSizes.get(words);
      if (width === undefined) { width = label.getBBox().width; if (!(width > 0)) return 0; if (costSizes.size > 200) costSizes.clear(); costSizes.set(words, width); }
      return width + COST_GAP;
    }
    function costPlace(node, x, width) {
      const label = node.querySelector(':scope > .ag-agent-cost'), name = node.querySelector(':scope > .ag-agent-name');
      if (!label) return;
      const at = (x + width / 2 + COST_GAP).toFixed(2), y = name.getAttribute('y');
      if (label.getAttribute('x') !== at) label.setAttribute('x', at);
      if (label.getAttribute('y') !== y) label.setAttribute('y', y);
    }
    function measureLabels(node, point) {
      if (!node || !point) return false;
      let low = -point.r - 8, high = point.r + 8;
      ['.ag-agent-name'].forEach(selector => {
        const label = node.querySelector(selector), amount = costExtra(node);
        let measured = label.getBBox().width, shift = 0;
        if (arrangement === 'compact' && viewport.clientWidth > 0) {
          // (under 360 px the picture is drawn at the width's floor: the canvas is wider in the drawing's units than in pixels)
          const half = viewport.clientWidth / 2 / (READABLE < READABLE_FULL ? READABLE : 1), limit = Math.max(24, viewport.clientWidth - 12 - amount), original = label.textContent;
          let count = original.length;
          while (measured > limit && count > 1) {
            count = Math.max(1, Math.floor(count * limit / measured) - 1);
            label.textContent = original.slice(0, count).trim() + '…';
            measured = label.getBBox().width;
          }
          const room = Math.max(0, half - (measured + amount) / 2 - 6);
          shift = clamp(point.x, -room, room) - point.x;
        }
        // The name with its dim amount to its right is one box, centred where the name alone would be.
        const nameX = shift - amount / 2;
        label.setAttribute('x', nameX); label.setAttribute('y', point.labelUp ? -point.r - 8 : point.r + 20 + (node.dataset.iloop ? IMPL_REACH - 24 : 0)); // the layout's own place (under an implementer's loop markers) (labelsPlace moves it after)
        costPlace(node, nameX, measured);
        low = Math.min(low, shift - (measured + amount) / 2 - 2); high = Math.max(high, shift + (measured + amount) / 2 + 2);
        // The name's height, for lines that keep clear of it.
        const box = label.getBBox(); Object.assign(point, { labelLeft: box.x, labelRight: box.x + box.width + amount, labelTop: box.y, labelBottom: box.y + box.height, labelShift: shift });
      });
      point.looped = !!node.dataset.iloop;
      const changed = Math.abs((point.labelMin ?? 0) - low) > .1 || Math.abs((point.labelMax ?? 0) - high) > .1;
      point.labelMin = low; point.labelMax = high; point.labelWidth = Math.max(-low, high);
      return changed;
    }
    // ---- Names: where each goes (placeLabels, above), measured once for each text ----
    // The layout keeps its own name boxes (p.label*: under the planet, or over it for a seat above its lead); this moves the
    // drawn names so that none covers another, a planet in front of it or the orchestrator's chip (placeLabels), and gives the
    // lines (obstaclesFor) the places the names really have (p.placedBox). Run with each drawing of the lines (updateEdges).
    const LABEL_PAD = 3, LABEL_HOLD = 300, LABEL_GAP = 2, SIDE_KEY = '\u0000side';
    const labelSizes = new Map(), labelState = new Map();
    let labelChip = null, labelTimer = null, labelHover = '', labelFocus = '', chipMoved = false, chipRefitting = false;
    // The chip moved to another side of the sun: the picture's bounds changed (chipReach), so the narrow view's fit and pan
    // limits are taken again: an automatic view is fitted again, a view the user placed is only brought back when none of the
    // picture is left in view (n114).
    function chipRefit() {
      chipMoved = false;
      if (chipRefitting || arrangement !== 'compact' || orbit.shown || !camera.initialized || !positions.size) return;
      chipRefitting = true;
      try {
        if (camera.own) { holdPan(); transform(); } else { fitView(false); reveal(); }
      } finally { chipRefitting = false; }
    }
    function labelSize(label, kind) {
      const key = kind + '\n' + label.textContent;
      let size = labelSizes.get(key);
      if (!size) {
        const box = label.getBBox();
        if (!(box.width > 0)) return null;
        size = { w: box.width, h: box.height, asc: (Number(label.getAttribute('y')) || 0) - box.y };
        if (labelSizes.size > 500) labelSizes.clear();
        labelSizes.set(key, size);
      }
      return size;
    }
    // In a panel narrower than 360 px a name or the chip never leaves the canvas (the picture is shrunk to make room for them).
    // A panel narrower than IMPL_NAME_FROM keeps every name inside the canvas too, implementer names under their own planet
    // (implName shortens them further under IMPL_SHORT_BELOW).
    const IMPL_NAME_FROM = 520;
    const implNarrow = () => arrangement === 'compact' && root.clientWidth > 0 && root.clientWidth < IMPL_NAME_FROM;
    function narrowBounds() {
      if (arrangement !== 'compact' || !(READABLE < READABLE_FULL || (implNarrow() && implLoops().length)) || !(viewport.clientWidth > 0)) return null;
      const k = camera.scale || 1;
      return { left: -camera.x / k - LABEL_PAD, top: -camera.y / k - LABEL_PAD, right: (viewport.clientWidth - camera.x) / k + LABEL_PAD, bottom: (viewport.clientHeight - camera.y) / k + LABEL_PAD };
    }
    function labelsPlace() {
      if (!snapshot || !nodes.size) return;
      const now = performance.now(), in3d = !!(orbit.shown && orbit.view), calm = reducedMotion();
      // In a panel narrower than 360 px the 3D names are drawn at the size they have in 2D (the camera's scale, never under the width's
      // floor): they do not grow with the depth of their planet (`s`), which would crowd the planets of the small figure.
      const flat3d = in3d && READABLE < READABLE_FULL;
      const things = [];
      nodes.forEach((node, name) => {
        const p = positions.get(name), label = node.querySelector(':scope > .ag-agent-name');
        if (!p || !label || !node.isConnected) return;
        // A seat of a crowded senate (six seats or more) shows its name only while it is pointed at, focused or open.
        const quiet = !!p.crowd && !((selected?.type === 'agent' && selected.key === name) || labelHover === name || labelFocus === name);
        if (quiet) {
          if (label.style.opacity !== '0') label.style.opacity = '0';
          label.dataset.shown = '0'; label.dataset.quiet = '1'; p.placedBox = null; labelState.delete(name);
          const cost = node.querySelector(':scope > .ag-agent-cost'); if (cost && cost.style.opacity !== '0') cost.style.opacity = '0';
        } else delete label.dataset.quiet;
        const d = in3d ? orbit.depth.get(name) : null, s = d ? d.s : 1;
        things.push({ id: name, node, p, label, s, quiet, z: d ? d.z : 0, kind: name === hubName ? 'hub' : node.classList.contains('ag-council-lead') || node.classList.contains('ag-team-lead') ? 'lead' : '' });
      });
      const pose = side.pose, moon = side.node?.isConnected && pose ? side.node : null;
      // The chip first: below the sun or above it, whichever covers fewer planets.
      const hub = hubName && positions.get(hubName), hubThing = things.find(t => t.id === hubName), chipGroup = hubThing?.node.querySelector(':scope > .ag-live');
      const chips = [];
      let chipWaits = false;
      if (chipGroup && in3d) {
        // In 3D the chip and its trail are not drawn at all: the planets and names have the space.
        if (chipGroup.style.display !== 'none') chipGroup.style.display = 'none';
        labelChip = null; chipLayer.querySelector(':scope > .ag-live')?.remove();
      } else if (hub && chipGroup && Number(chipGroup.dataset.boxW) > 0) {
        if (chipGroup.style.display) chipGroup.style.display = '';
        const s = hubThing.s, top = Number(chipGroup.dataset.boxTop), bottom = Number(chipGroup.dataset.boxBottom);
        const discs = things.filter(t => t !== hubThing).map(t => ({ cx: t.p.x, cy: t.p.y, r: (t.p.r + 3) * t.s }));
        if (moon) discs.push({ cx: pose.x, cy: pose.y, r: (SIDE_R + 3) * pose.scale });
        // The names of the implementers' planets (under their planets) count against a side of the sun as a planet does.
        const names = things.filter(t => t.node.dataset.iloop).flatMap(t => {
          const size = labelSize(t.label, t.kind); if (!size) return [];
          const w = (size.w + 2 * LABEL_PAD) * (flat3d ? 1 : t.s), h = (size.h + LABEL_PAD) * (flat3d ? 1 : t.s), left = t.p.x + (Number(t.p.labelShift) || 0) * (flat3d ? 1 : t.s) - w / 2, top = t.p.y + ((t.p.r + 9) * t.s + 1) + LABEL_GAP;
          return [{ left, right: left + w, top, bottom: top + h }];
        });
        const chip = placeChip({ cx: hub.x, cy: hub.y, r: hub.r, s, top, bottom, width: Number(chipGroup.dataset.boxW) }, discs, { now, hold: LABEL_HOLD, prev: labelChip, bounds: narrowBounds(), boxes: names });
        labelChip = chip;
        chipWaits = chip.since !== null;
        const want = chip.dx || chip.dy ? 'translate(' + chip.dx.toFixed(2) + ' ' + chip.dy.toFixed(2) + ')' : '';
        if ((chipGroup.getAttribute('transform') || '') !== want) { if (want) chipGroup.setAttribute('transform', want); else chipGroup.removeAttribute('transform'); }
        if (chipGroup.dataset.side !== chip.side) { chipGroup.dataset.side = chip.side; chipMoved = true; }
        chips.push({ left: chip.box.left, right: chip.box.right, top: chip.box.top, bottom: chip.box.bottom });
        chipLayer.querySelector(':scope > .ag-live')?.remove();
      } else { labelChip = null; chipLayer.querySelector(':scope > .ag-live')?.remove(); }
      const items = things.map(t => {
        const size = !t.quiet && labelSize(t.label, t.kind);
        if (!size) return null;
        const { node, p, s } = t, busy = node.dataset.busy !== '0' && node.dataset.busy !== undefined, needs = node.dataset.attention === 'true';
        const chosen = (selected?.type === 'agent' && selected.key === t.id) || labelHover === t.id || labelFocus === t.id;
        const seat = !!p.parent && t.id !== hubName;
        const tier = t.id === hubName ? 0 : needs ? 1 : node.dataset.iloop ? 1.5 : busy ? 2 : chosen ? 3 : seat ? 5 : 4;
        const core = ((Number(p.r) || 0) + (node.dataset.iloop ? IMPL_REACH - 25 : 0)) * s, extra = costExtra(node);
        const ls = flat3d ? 1 : s;
        return { id: t.id, extra, w: (size.w + extra + 2 * LABEL_PAD) * ls, h: (size.h + LABEL_PAD) * ls, asc: (size.asc + LABEL_PAD / 2) * ls, cx: p.x, cy: p.y, r: core + (t.id === hubName ? 0 : (node.dataset.iloop ? 1 : 4) * s), cr: core, z: t.z, tier, forced: chosen || (needs && !node.dataset.iloop && !(in3d && root.clientWidth < 520)), asked: chosen, claim: t.id === hubName, dx: (Number(p.labelShift) || 0) * ls,
          // The orchestrator's name has the spot under it. A seat above its lead has its name above it first (in 2D, where that is where the layout put it).
          places: t.id === hubName ? ['below'] : !in3d && p.labelUp ? labelOrder(['above', 'below', 'right', 'left']) : node.dataset.iloop ? ['below', ...LABEL_SLIDES] : undefined, prev: labelState.get(t.id), size,
          // An implementer's name is long: in a view wide enough for no bounds it still stays inside the canvas sideways.
          bounds: node.dataset.iloop && !in3d && viewport.clientWidth > 0 ? (narrowBounds() ||  { left: -camera.x / (camera.scale || 1) - LABEL_PAD, top: -Infinity, right: (viewport.clientWidth - camera.x) / (camera.scale || 1) + LABEL_PAD, bottom: Infinity }) : undefined };
      }).filter(Boolean);
      if (moon) {
        const label = moon.querySelector('.ag-side-name'), size = labelSize(label, 'side'), busy = moon.dataset.busy === '1', chosen = selected?.type === 'sidechat' || labelHover === SIDE_KEY || labelFocus === SIDE_KEY;
        const hubY = hub ? hub.y : pose.y;
        if (size) items.push({ id: SIDE_KEY, w: (size.w + 2 * LABEL_PAD) * pose.scale, h: (size.h + LABEL_PAD) * pose.scale, asc: (size.asc + LABEL_PAD / 2) * pose.scale, cx: pose.x, cy: pose.y, r: (SIDE_R + 3) * pose.scale, z: pose.z, cr: SIDE_R * pose.scale, tier: busy ? 2 : chosen ? 3 : 4, forced: chosen, asked: chosen,
          places: !in3d && pose.y < hubY ? labelOrder(['above', 'below', 'right', 'left']) : undefined, prev: labelState.get(SIDE_KEY), size });
      }
      // In 3D a name stays inside the canvas (the fit leaves room for it below its planet, not beside it).
      const k = camera.scale || 1, bounds = (in3d || narrowBounds()) && viewport.clientWidth > 0 ? { left: -camera.x / k - LABEL_PAD, top: -camera.y / k - LABEL_PAD, right: (viewport.clientWidth - camera.x) / k + LABEL_PAD, bottom: (viewport.clientHeight - camera.y) / k + LABEL_PAD } : null;
      // What lies over the canvas (the figures on top, the controls) is an obstacle to an implementer's name as the chip is.
      const kk = camera.scale || 1, over = viewport.clientWidth > 0 ? coverRects().map(c => ({ left: (c.left - 4 - camera.x) / kk, right: (c.right + 4 - camera.x) / kk, top: (c.top - 4 - camera.y) / kk, bottom: (c.bottom + 4 - camera.y) / kk })) : [];
      items.forEach(item => { if (things.find(t => t.id === item.id)?.node.dataset.iloop) item.avoid = over; });
      const result = placeLabels(items, { now, hold: LABEL_HOLD, gap: LABEL_GAP, depth: in3d, chips, bounds });
      const seen = new Set();
      items.forEach(item => {
        const found = result.places[item.id];
        if (!found) return;
        seen.add(item.id);
        labelState.set(item.id, found);
        const thing = item.id === SIDE_KEY ? { node: moon, p: { x: pose.x, y: pose.y }, label: moon.querySelector('.ag-side-name'), s: pose.scale } : things.find(t => t.id === item.id);
        const { p, label, s } = thing;
        // (The 3D names of a narrow panel are drawn at their 2D size: undone from their planet's depth size, `flat`.)
        const flat = flat3d && item.id !== SIDE_KEY && s > 1.0005, ls = flat ? 1 : s;
        const extra = item.extra || 0, x = ((found.x + found.w / 2) - p.x) / ls - extra / 2, y = (found.baseline - p.y) / ls;
        const fx = x.toFixed(2), fy = y.toFixed(2);
        if (label.getAttribute('x') !== fx) label.setAttribute('x', fx);
        if (label.getAttribute('y') !== fy) label.setAttribute('y', fy);
        if (extra) costPlace(thing.node, x, item.size.w);
        const counter = flat ? 'scale(' + (1 / s).toFixed(4) + ')' : '';
        if (counter) { if (label.getAttribute('transform') !== counter) label.setAttribute('transform', counter); label.dataset.flat = '1'; } else if (label.hasAttribute('transform')) { label.removeAttribute('transform'); delete label.dataset.flat; }
        const shown = found.shown;
        if (calm) label.style.transition = 'none'; else if (label.style.transition) label.style.transition = '';
        // The orchestrator's name is drawn again in the top layer in 3D (nothing, a planet or the side chat's ball, is ever over it).
        let nameTop = item.id === hubName ? chipLayer.querySelector(':scope > .ag-agent-name') : null;
        const raise = item.id === hubName && in3d && shown;
        if (raise) {
          if (!nameTop) { nameTop = label.cloneNode(true); nameTop.removeAttribute('style'); nameTop.dataset.copy = '1'; chipLayer.append(nameTop); }
          if (nameTop.textContent !== label.textContent) nameTop.textContent = label.textContent;
          const at = 'translate(' + p.x.toFixed(2) + ' ' + p.y.toFixed(2) + ')' + (ls > 1.0005 ? ' scale(' + ls.toFixed(4) + ')' : '');
          if (nameTop.getAttribute('transform') !== at) nameTop.setAttribute('transform', at);
          nameTop.setAttribute('x', fx); nameTop.setAttribute('y', fy);
        } else nameTop?.remove();
        // The side chat's ball under the orchestrator's name (it is behind the sun there) is paled, so the name stays the clear one.
        if (item.id === hubName && moon) {
          const under = !!(shown && in3d && pose.z < 0 && boxMeetsDisc({ left: found.x, right: found.x + found.w, top: found.y, bottom: found.y + found.h }, { cx: pose.x, cy: pose.y, r: SIDE_R * pose.scale }));
          if (under) { if (moon.dataset.underName !== '1') moon.dataset.underName = '1'; } else if (moon.dataset.underName) delete moon.dataset.underName;
        }
        if (shown && !raise) { if (label.style.opacity) label.style.opacity = ''; } else if (label.style.opacity !== '0') label.style.opacity = '0';
        label.dataset.place = found.place; label.dataset.shown = shown ? '1' : '0'; label.dataset.held = found.held ? '1' : '0';
        const costText = thing.node?.querySelector?.(':scope > .ag-agent-cost');
        if (costText) { if (counter) { if (costText.getAttribute('transform') !== counter) costText.setAttribute('transform', counter); } else if (costText.hasAttribute('transform')) costText.removeAttribute('transform'); const quiet = label.style.opacity === '0' ? '0' : ''; if (costText.style.opacity !== quiet) costText.style.opacity = quiet; if (costText.style.transition !== label.style.transition) costText.style.transition = label.style.transition; }
        if (item.id !== SIDE_KEY) p.placedBox = shown ? { left: found.x + LABEL_PAD * ls - p.x, right: found.x + found.w - LABEL_PAD * ls - p.x, top: found.y + LABEL_PAD / 2 * ls - p.y, bottom: found.y + found.h - LABEL_PAD / 2 * ls - p.y } : null; // (the name's own box: the backing's margin is not an obstacle)
        else side.placedBox = shown ? { left: found.x, right: found.x + found.w, top: found.y, bottom: found.y + found.h } : null;
      });
      side.disc = moon ? { x: pose.x, y: pose.y, r: (SIDE_R + 3) * pose.scale } : null;
      if (!moon) side.placedBox = null;
      side.chipBox = chips[0] || null;
      labelState.forEach((_, id) => { if (!seen.has(id)) labelState.delete(id); });
      if (chipMoved) chipRefit();
      // A name that settled above or beside its planet may reach out of the canvas: the open agent is brought in with it.
      if (!detail.hidden && !camera.own && arrangement === 'compact' && !orbit.shown && selected?.type === 'agent') keepOpenInView(positions.get(selected.key));
      if ((result.pending || chipWaits) && !labelTimer) labelTimer = later(() => { labelTimer = null; labelsPlace(); }, LABEL_HOLD + 20);
    }
    // A name asked for (the pointer over a planet, or the focus on it) is shown whatever the room.
    function labelAsk(kind, event) {
      const target = event.target instanceof Element ? event.target.closest('.ag-agent, .ag-sidemoon') : null;
      const key = !target ? '' : target.classList.contains('ag-sidemoon') ? SIDE_KEY : target.dataset.agent || '';
      const next = event.type === 'pointerout' || event.type === 'focusout' ? '' : key;
      if (kind === 'hover') { if (labelHover === next) return; labelHover = next; } else { if (labelFocus === next) return; labelFocus = next; }
      labelsPlace();
    }
    ['pointerover', 'pointerout'].forEach(type => listen(drawing, type, event => labelAsk('hover', event)));
    ['focusin', 'focusout'].forEach(type => listen(drawing, type, event => labelAsk('focus', event)));
    cleanups.push(() => { if (labelTimer) { clearTimeout(labelTimer); timers.delete(labelTimer); labelTimer = null; } });
    function renderNodes(agents) {
      let labelsChanged = false;
      const names = new Set(agents.map(a => a.name));
      nodes.forEach((node, name) => { if (!names.has(name)) { node.remove(); nodes.delete(name); } });
      positions.forEach((_, name) => { if (!names.has(name)) positions.delete(name); });
      const alerts = attentionAgents(), quiet = quietAgents();
      const done = snapshot?.graph?.progress, share = done && done.total ? clamp(done.passed / done.total, 0, 1) : 0;
      agents.forEach(agent => {
        const p = positions.get(agent.name), busy = Number(agent.busy) || 0;
        if (!p) return;
        let node = nodes.get(agent.name);
        if (!node) {
          node = svg('g', { class: 'ag-agent', 'data-agent': agent.name, role: 'button', tabindex: 0 });
          node.style.setProperty('--ag-order', String(nodes.size)); node.style.setProperty('--ag-phase', (-(nodes.size * 1.37) % 7).toFixed(2) + 's');
          node.append(svg('title'), svg('circle', { class: 'ag-ping' }), svg('circle', { class: 'ag-halo' }), svg('circle', { class: 'ag-quiet-ring' }), svg('circle', { class: 'ag-hub-wake' }), svg('circle', { class: 'ag-hub-orbit' }), contextRing(), svg('circle', { class: 'ag-core' }), svg('circle', { class: 'ag-hub-progress', transform: 'rotate(-90)' }), svg('circle', { class: 'ag-spark' }));
          node.append(svg('text', { class: 'ag-agent-name', 'text-anchor': 'middle' }));
          // What the agent has spent, dim, on the line of its name (drawn only above one cent, and not for the orchestrator).
          node.append(svg('text', { class: 'ag-agent-cost', 'text-anchor': 'start', 'aria-hidden': 'true' }));
          // The only text on an agent is its name, and a count of its sessions working now when there are two or more.
          node.append(svg('text', { class: 'ag-busy-count', 'data-busy-count': agent.name, 'text-anchor': 'middle', 'dominant-baseline': 'central' }));
          node.append(svg('circle', { class: 'ag-learn-track' }), svg('g', { class: 'ag-learn-beads' }), svg('circle', { class: 'ag-learn-hit', 'data-learning': '', role: 'button', tabindex: 0, 'aria-label': 'Learning' }), svg('circle', { class: 'ag-alert', r: 4 }));
          node.querySelector('.ag-learn-hit').append(svg('title'));
          nodes.set(agent.name, node); nodeLayer.append(node);
        }
        const active = busySteps(agent), isHub = agent.name === hubName;
        // The task is in the accessible name and the details only, never drawn on the canvas.
        const work = busy && active.length ? text(active[0].goal || active[0].id) + (active.length > 1 ? ', and ' + (active.length - 1) + ' more' : '') : '';
        node.dataset.busy = String(busy); node.dataset.group = agent.group;
        // The hub's live detail (zone chip and trail), when the back end gives a zone; nothing otherwise.
        // A worker that is busy gets only a small still mark of its zone inside its circle (never a chip, never its target).
        const live = busy || isHub ? liveOf(agent) : null, shownLive = node.querySelector(':scope > .ag-live');
        const zoneMark = node.querySelector(':scope > .ag-zone-mark');
        if (!live || !isHub) { shownLive?.remove(); }  // (the hub's chip is kept, or replaced below, never removed and left out)
        if (!live) delete node.dataset.zone;
        // A smaller planet at work always shows one crisp glyph in its centre: the tool's zone, else "at work" (never a plain dot).
        // Idle, it shows its model's symbol there instead (data-mark says which is drawn).
        const markZone = isHub || !busy ? '' : live ? live.zone : 'working';
        if (!markZone) zoneMark?.remove();
        else {
          if (live) node.dataset.zone = live.zone;
          if (!zoneMark || zoneMark.dataset.zone !== markZone || zoneMark.dataset.r !== String(p.r)) {
            const next = svg('g', { class: 'ag-zone-mark', 'aria-hidden': 'true', 'data-zone': markZone, 'data-r': String(p.r) });
            const glyph = liveGlyph(markZone, zoneMarkSize(p.r), true); next.append(markPlate(zoneMarkSize(p.r)), glyph);
            if (zoneMark) zoneMark.replaceWith(next); else node.querySelector('.ag-spark').after(next);
          }
        }
        node.dataset.mark = isHub ? '' : markZone ? 'zone' : 'model';
        if (isHub) delete node.dataset.mark;
        let modelMark = node.querySelector(':scope > .ag-model-mark');
        if (isHub) modelMark?.remove();
        else {
          const provider = modelProvider(modelOfAgent(agent));
          if (!modelMark || modelMark.dataset.provider !== provider || modelMark.dataset.r !== String(p.r)) {
            const next = modelMarkOf(provider, modelMarkR(p.r), 'ag-model-mark'); next.dataset.r = String(p.r);
            if (modelMark) modelMark.replaceWith(next); else node.querySelector('.ag-spark').after(next);
          }
        }
        if (live && isHub) {
          // A panel narrower than 360 px: the chip's target is cut to what the panel's width can hold.
          const room = READABLE < READABLE_FULL && viewport.clientWidth > 0 ? Math.max(60, viewport.clientWidth - 16) : 0;
          const stamp = JSON.stringify([live, p.r, room]);
          if (!shownLive || shownLive.dataset.stamp !== stamp) {
            const next = liveGroup(live, p.r, !reducedMotion() && (!shownLive || shownLive.dataset.key !== live.key), room); next.dataset.stamp = stamp;
            if (shownLive) shownLive.replaceWith(next); else node.append(next);
          }
        }
        node.dataset.openChat = String(!!sessionToOpen(agent));
        node.dataset.attention = String(alerts.has(agent.name));
        // A quiet or orphan worker wears a still hollow ring, a little outside its circle, in place of the working pulse.
        if (quiet.has(agent.name) && !isHub) { node.dataset.liveness = quiet.get(agent.name); node.querySelector('.ag-quiet-ring').setAttribute('r', p.r + 6); }
        else delete node.dataset.liveness;
        // The outer loop sits round the centre: one bead for each thing the user said, filled until a prompt change answers it.
        const learn = isHub ? snapshot.learning : null, reach = p.r + 27, from = 158, sweep = 224, round = 2 * Math.PI * reach;
        // The hub always wears its ring: a faint resting track while the ledger is empty or missing (a fresh install, a PC with no notes yet), the
        // full ring once there are notes. Its hover text and accessible name say what the ledger holds.
        node.dataset.outer = !isHub ? 'off' : learn && learn.due ? 'due' : learn && countOf(learn.total) > 0 ? 'on' : 'rest';
        if (isHub) { const said = learningRingSummary(); const hit = node.querySelector('.ag-learn-hit'); hit.setAttribute('aria-label', said); const tip = hit.querySelector('title'); if (tip && tip.textContent !== said) tip.textContent = said; }
        [node.querySelector('.ag-learn-track'), node.querySelector('.ag-learn-hit')].forEach(ring => { ring.setAttribute('r', reach); ring.setAttribute('stroke-dasharray', (round * sweep / 360) + ' ' + round); ring.setAttribute('transform', 'rotate(' + from + ')'); });
        const beads = node.querySelector('.ag-learn-beads'), count = learn ? Math.min(40, Number(learn.total) || 0) : 0, fresh = learn ? Math.min(count, Number(learn.pending) || 0) : 0;
        if (beads.dataset.stamp !== count + ':' + fresh + ':' + reach) {
          beads.dataset.stamp = count + ':' + fresh + ':' + reach;
          beads.replaceChildren(...Array.from({ length: count }, (_, i) => {
            const angle = (from + (count === 1 ? sweep / 2 : i * sweep / (count - 1))) * Math.PI / 180;
            return svg('circle', { class: 'ag-learn-bead', 'data-fresh': String(i < fresh), cx: reach * Math.cos(angle), cy: reach * Math.sin(angle), r: 2.2 });
          }));
        }
        const mark = node.querySelector('.ag-alert'); mark.setAttribute('cx', -p.r * .72); mark.setAttribute('cy', -p.r * .72);
        node.dataset.parent = agent.parent; node.dataset.team = agent.team;
        node.querySelector('.ag-core').setAttribute('r', p.r);
        // The sun reads as a ball, at rest and at work, in 2D and 3D: darker toward its lower right, a soft light from
        // its upper left (n119); still.
        let ball = node.querySelector(':scope > .ag-sun-ball');
        if (isHub && !ball) {
          ball = svg('g', { class: 'ag-sun-ball', 'aria-hidden': 'true' });
          // (Many-sided shapes on the circle: the graph's own circles are its agents.)
          ball.append(svg('polygon', { class: 'ag-sun-light', fill: 'url(#' + uid + '-ball-rest)' }), svg('polygon', { class: 'ag-sun-fire', fill: 'url(#' + uid + '-ball-fire)' }));
          node.querySelector('.ag-core').after(ball);
        }
        if (!isHub && ball) { ball.remove(); ball = null; }
        if (ball) {
          const face = Array.from({ length: 64 }, (_, i) => (p.r * Math.cos(i * Math.PI / 32)).toFixed(2) + ',' + (p.r * Math.sin(i * Math.PI / 32)).toFixed(2)).join(' ');
          ball.querySelectorAll('polygon').forEach(item => item.setAttribute('points', face));
        }
        // (a council's seat is small, its halo and inner dot with it)
        node.querySelector('.ag-halo').setAttribute('r', p.seat ? seatHalo(p.r) : p.r + 8);
        node.querySelector('.ag-spark').setAttribute('r', isHub ? 6 : p.seat ? seatSpark(p.r).toFixed(2) : 4);
        node.classList.toggle('ag-seat-node', !!p.seat); node.classList.toggle('ag-seat-crowded', !!p.crowd);
        const orbit = node.querySelector('.ag-hub-orbit');
        orbit.setAttribute('r', p.r + 11); orbit.dataset.active = String(busy > 0);
        const wake = node.querySelector('.ag-hub-wake'); wake.setAttribute('r', p.r + 17); wake.dataset.active = String(busy > 0);
        node.querySelector('.ag-ping').setAttribute('r', p.r);
        node.dataset.ring = String(canvasWorkLoops().some(loop => loop.agent === agent.name));
        // The orchestrator's inner arc is the run's progress: steps passed.
        const arc = node.querySelector('.ag-hub-progress'), around = 2 * Math.PI * (p.r - 6);
        arc.setAttribute('r', p.r - 6); arc.setAttribute('stroke-dasharray', (around * share) + ' ' + around);
        arc.dataset.shown = String(isHub && share > 0);
        const ctxArc = isHub ? contextArcOf(snapshot.root) : null, ctxRing = node.querySelector('.ag-hub-context');
        ctxRing.dataset.shown = String(!!ctxArc);
        if (ctxArc) {
          const reachCtx = p.r + 34, aroundCtx = 2 * Math.PI * reachCtx;
          ctxRing.querySelectorAll('circle').forEach(ring => ring.setAttribute('r', reachCtx));
          ctxRing.querySelector('.ag-ctx-fill').setAttribute('stroke-dasharray', (aroundCtx * ctxArc.share).toFixed(2) + ' ' + aroundCtx.toFixed(2));
          ctxRing.dataset.level = ctxArc.level; node.dataset.contextShare = ctxArc.share.toFixed(3);
        } else delete node.dataset.contextShare;
        p.labelUp = !!p.parent && p.dy < -1;
        node.querySelector('.ag-agent-name').setAttribute('y', p.labelUp ? -p.r - 8 : p.r + 20);
        const badge = node.querySelector('.ag-busy-count'), corner = (p.r + 10) * Math.SQRT1_2;
        badge.setAttribute('x', corner); badge.setAttribute('y', -corner);
        // A council's seat shows its sessions working at once as seats of their own round the council (renderSenates), never as a count.
        const counted = busy >= 2 && !p.seat;
        badge.textContent = counted ? '×' + busy : ''; badge.dataset.shown = String(counted);
        node.classList.toggle('ag-hub', isHub);
        const council = visibleAgents.some(a => a.parent === agent.name);
        node.classList.toggle('ag-council-lead', council);
        // A group's lead with its members round it is drawn as the council is.
        node.classList.toggle('ag-team-lead', !council && Array.from(positions.values()).some(point => point.parent === agent.name));
        node.querySelector('.ag-agent-name').textContent = displayName(agent);
        // Beside its name a planet dims what it has spent (an implementer's stage, round and spend are in its details only).
        const loopNow = implLoopOf(agent.name), spent = loopNow || isHub ? '' : liveSpent(agent), costLabel = node.querySelector(':scope > .ag-agent-cost');
        if (costLabel.textContent !== '· ' + spent && (spent || costLabel.textContent)) costLabel.textContent = spent ? '· ' + spent : '';
        node.querySelector(':scope > title').textContent = flowErrors.get(agent.name) || fullName(agent);
        node.dataset.armed = String(!trailPending && trail.at(-1) === agent.name);
        node.dataset.trail = String(trail.includes(agent.name));
        const writes = (rosterAction ? (canAddAgent() ? ' N' : '') + (removableOf(agent.name).ok ? ' Delete' : '') : '');
        if (flowAction) node.setAttribute('aria-keyshortcuts', 'Enter Shift+Enter I Shift+F10 ContextMenu C L R Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight Backspace Escape' + writes);
        else if (writes) node.setAttribute('aria-keyshortcuts', writes.trim()); else node.removeAttribute('aria-keyshortcuts');
        node.setAttribute('aria-label', fullName(agent) + (busy ? ', working' + (work ? ', ' + work : '') + (live ? ', ' + (isHub ? live.line : liveNow(live)) : '') : ', idle') + (alerts.has(agent.name) ? ', ' + alerts.get(agent.name) : ''));
        paintImplLoop(node, agent);
        positionNode(agent.name);
        labelsChanged = measureLabels(node, p) || labelsChanged;
      });
      renderSenates();
      empty.hidden = agents.length > 0;
      labelsLive = true;
      sunFlare();
      labelsPlace();
      return labelsChanged;
    }
    // An implementer's loop: the planet is marked as having one (its stage and state); the loop itself is the work-loop ring round it
    // (updateWorkLoops). A finished loop (stage done) also gets an arrowhead at the sun's end of the line from the sun (updateEdges):
    // the result went back to the main chat.
    function paintImplLoop(node, agent) {
      const loop = implLoopOf(agent.name);
      node.querySelector(':scope > .ag-iloop')?.remove();
      if (!loop) { delete node.dataset.iloop; delete node.dataset.iloopState; return; }
      node.dataset.iloop = loop.stage; node.dataset.iloopState = text(loop.state);
    }
    // The sun fired up (n119): while the hub itself works, flame spikes round its rim shoot out and draw back, each at its
    // own seeded time (0.6 to 1.6 s; 7 to 12 by its size; at most 0.6 of its radius beyond the rim), and a warm glow
    // swells; they die down within a second of it stopping. With reduced motion, short still spikes. At rest nothing.
    // The layer is under everything else and follows the hub (positionNode).
    let flareStamp = '', flareTimer = null;
    function sunFlare() {
      const node = hubName ? nodes.get(hubName) : null, p = node && positions.get(hubName);
      if (flareTimer && (!node || node.dataset.busy !== '0')) { clearTimeout(flareTimer); timers.delete(flareTimer); flareTimer = null; }
      if (!node || !p) { flareLayer.replaceChildren(); flareLayer.dataset.state = ''; flareStamp = ''; return; }
      const r = Number(p.r) || 0, stamp = hubName + ':' + r;
      if (flareStamp !== stamp) {
        flareStamp = stamp;
        const sun = svg('g', { class: 'ag-flare-sun' }), count = clamp(Math.round(r / 4), 7, 12), seed = skySeed('flare:' + hubName);
        // The glow: three rings of warm light, fainter outward.
        const glow = svg('g', { class: 'ag-flare-glow' });
        [1, .88, .76].forEach(k => glow.append(svg('circle', { r: (r * (1 + (FLARE_GLOW - 1) * k)).toFixed(2) })));
        sun.append(glow);
        const flame = (w, L) => [[-w, 0], [-w * .55, -L * .35], [-w * .22, -L * .72], [0, -L], [w * .22, -L * .72], [w * .55, -L * .35], [w, 0]].map(([x, y]) => x.toFixed(2) + ',' + y.toFixed(2)).join(' ');
        for (let i = 0; i < count; i++) {
          const u = k => skyHash32(seed + i, k) / 4294967296;
          const angle = (i + (u(1) - .5) * .7) * 360 / count, ms = 600 + u(2) * 1000, length = r * (.44 + .16 * u(4)), width = r * (.2 + .1 * u(5));
          // From just inside the rim (the hub's circle covers the base) out to its tip, never past 1.6 r; a pale core.
          const arm = svg('g', { transform: 'rotate(' + angle.toFixed(1) + ') translate(0 ' + (-(r - 3)).toFixed(2) + ')' }), spike = svg('g', { class: 'ag-flare-spike' });
          spike.append(svg('polygon', { class: 'ag-flare-edge', points: flame(width / 2, length) }), svg('polygon', { class: 'ag-flare-heart', points: flame(width / 4, length * .55) }));
          spike.style.setProperty('--ag-spike-ms', Math.round(ms) + 'ms'); spike.style.setProperty('--ag-spike-delay', -Math.round(u(3) * ms) + 'ms');
          arm.append(spike); sun.append(arm);
        }
        flareLayer.replaceChildren(sun);
        positionNode(hubName);
      }
      const working = node.dataset.busy !== '0', was = flareLayer.dataset.state || '';
      if (working) flareLayer.dataset.state = 'on';
      else if (was === 'on') {
        if (reducedMotion()) flareLayer.dataset.state = '';
        else { flareLayer.dataset.state = 'dying'; flareTimer = later(() => { flareTimer = null; if (flareLayer.dataset.state === 'dying') flareLayer.dataset.state = ''; }, FLARE_DYING_MS); }
      } else if (!was) flareLayer.dataset.state = '';
    }
    function updateEdges() {
      if (!snapshot) return;
      labelsPlace();
      const workFlows = canvasFlows();
      const explained = new Set([...workFlows.filter(f => f.active).flatMap(f => [f.from, f.to]), ...canvasLoops().filter(loop => loop.active).flatMap(loop => [loop.worker, loop.evaluator])]);
      // Work that passes through the orchestrator travels along its spoke.
      const viaHub = new Set(flows().filter(f => f.active && (f.from === hubName || f.to === hubName)).map(f => f.from === hubName ? f.to : f.from));
      // A group's member reports to its lead (its group line), not to the hub.
      const reporting = new Set(structureTeams().filter(team => shownAgents.has(team.lead)).flatMap(team => team.members.filter(name => name !== team.lead)));
      const queue = [];
      // An agent the user added is connected to nothing until it is on a flow or in a group, or works in this task.
      const placed = new Set([...routes().flatMap(flow => flow.path), ...structureTeams().flatMap(team => [team.lead, ...team.members])]);
      const loose = a => a.added === true && !placed.has(a.name) && !(a.busy > 0) && !stepsFor(a).length;
      const edges = visibleAgents.filter(a => a.name !== hubName && (a.parent || hubName) && (a.parent || !reporting.has(a.name)) && !loose(a)).map(a => ({ from: a.parent || hubName, to: a.name, kind: 'handoff', relation: a.parent ? 'membership' : 'supervision', active: (a.busy > 0 && !explained.has(a.name)) || (!a.parent && viaHub.has(a.name)) }));
      // Settings alone draw nothing: an escalation route is drawn only once a task graph has used it.
      edges.push(...snapshot.escalation.filter(e => allowedConnection(e.from, e.to) && e.used).map(e => ({ ...e, kind: 'escalation', active: false })), ...workFlows);
      const directions = new Set(workFlows.map(f => JSON.stringify([f.from, f.to])));
      const keys = new Set();
      edges.forEach(edge => {
        if (!allowedConnection(edge.from, edge.to)) return;
        const a = positions.get(edge.from), b = positions.get(edge.to);
        if (!a || !b) return;
        const key = edge.kind + ':' + edge.from + '->' + edge.to; keys.add(key);
        let pair = lines.get(key);
        if (!pair) {
          const line = svg('line', { class: 'ag-edge', 'data-edge': edge.from + '->' + edge.to, 'data-kind': edge.kind });
          const flow = svg('line', { class: 'ag-flow', 'data-flow-kind': edge.kind, 'data-overlay-of': edge.from + '->' + edge.to });
          // Pulse overlays have no semantic edge hook; each flow is one edge.
          if (edge.kind === 'data' || edge.kind === 'feedback') line.setAttribute('marker-end', 'url(#' + uid + '-' + edge.kind + ')');
          const layer = edge.kind === 'handoff' ? spokeLayer : edge.kind === 'escalation' ? escalationLayer : flowLayer;
          layer.append(line, flow); pair = { line, flow, edge }; lines.set(key, pair);
        }
        pair.edge = edge;
        if (!pair.link && !(edge.relation === 'membership' && b.seat)) pair.link = edgeLinkNew();
        if (pair.link) edgeLinkPaint(pair.link, key, edge);
        pair.line.dataset.relation = edge.relation || '';
        { const done = edge.kind === 'handoff' && implLoopOf(edge.to)?.stage === 'done'; if (done) { pair.line.dataset.loop = 'done'; pair.line.setAttribute('marker-start', 'url(#' + uid + '-back)'); } else if (pair.line.dataset.loop) { delete pair.line.dataset.loop; pair.line.removeAttribute('marker-start'); } }
        pair.line.dataset.local = String(visibleAgents.some(a => a.name === edge.from && a.group === 'build') && visibleAgents.some(a => a.name === edge.to && a.group === 'build'));
        if (pair.link) pair.link.group.dataset.local = pair.line.dataset.local;
        const distance = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / distance, uy = (b.y - a.y) / distance;
        const work = edge.kind === 'data' || edge.kind === 'feedback';
        if (work) pair.line.setAttribute('marker-end', 'url(#' + uid + '-' + edge.kind + (edge.active ? '-live' : '') + ')');
        const reverse = directions.has(JSON.stringify([edge.to, edge.from]));
        const shift = work && (reverse || edge.from === hubName || edge.to === hubName) ? 5 : 0;
        const lead = pair.line.dataset.loop === 'done' ? 16 : 0; // a finished loop's arrowhead stands clear of the sun's flames
        // A council's seat sits close by it (the senate): its line is a short stub between the two circles; in a crowded senate
        // (six seats or more) its benches say whose seats they are, so the lines are faint.
        const senate = edge.relation === 'membership' && !!b.seat, from = senate ? 2 : 5 + lead, to = senate ? 2 : 6;
        pair.line.dataset.crowd = String(senate && !!b.crowd);
        const coordinates = { x1: a.x + ux * (a.r + from) - uy * shift, y1: a.y + uy * (a.r + from) + ux * shift, x2: b.x - ux * (b.r + to) - uy * shift, y2: b.y - uy * (b.r + to) + ux * shift };
        pair.line.dataset.active = String(!!edge.active);
        // A line moves only while work is travelling along it to an agent that is working.
        const moving = edge.active && edge.kind !== 'escalation' && (edge.kind !== 'feedback' || shownAgents.get(edge.to)?.busy > 0);
        pair.flow.style.display = moving ? '' : 'none';
        // 3D craft v2: while 3D shows, a line from the sun to an agent at work arches over the plane (bendLines' arch).
        const arch = orbit.shown && orbit.k > .01 && edge.active && edge.kind === 'handoff' && edge.from === hubName && !senate;
        queue.push({ from: edge.from, to: edge.to, arch, offset: edge.from < edge.to ? shift : -shift, gaps: [a.r + from, b.r + to], segment: [coordinates.x1, coordinates.y1, coordinates.x2, coordinates.y2],
          straight: () => { pair.line = shapeAs(pair.line, 'line'); pair.flow = shapeAs(pair.flow, 'line'); if (pair.flow.style.strokeWidth) pair.flow.style.strokeWidth = ''; [pair.line, pair.flow].forEach(line => Object.entries(coordinates).forEach(([key, value]) => line.setAttribute(key, value))); edgeLinkShape(pair, 'line', coordinates); },
          curve: (d, packet) => { pair.line = shapeAs(pair.line, 'path'); pair.flow = shapeAs(pair.flow, 'path'); pair.flow.style.strokeWidth = packet ? packet : ''; [pair.line, pair.flow].forEach(line => line.setAttribute('d', d)); edgeLinkShape(pair, 'path', { d }); } });
      });
      lines.forEach((pair, key) => { if (!keys.has(key)) { pair.line.remove(); pair.flow.remove(); pair.link?.group.remove(); lines.delete(key); } });
      bendQueue = queue;
      updateTeamLines();
      updateLoops();
      highlight();
    }
    // A line is the one element it always was: a straight <line>, or a <path> while it bends round an agent.
    function shapeAs(element, tag) {
      if (element.tagName.toLowerCase() === tag) return element;
      const next = svg(tag, {});
      Array.from(element.attributes).forEach(item => { if (!['x1', 'y1', 'x2', 'y2', 'd'].includes(item.name)) next.setAttribute(item.name, item.value); });
      element.replaceWith(next); return next;
    }
    // Lines round agents. A handoff, flow, escalation or group line between two agents stays straight unless it
    // passes through, or within CLEAR px of, a third agent's circle (NAME_CLEAR px of its name's box); then every line
    // on that pair bends together, as one smooth curve (a quadratic through the pair's middle), just far enough to
    // clear it. The seats round an end (its council or group members) are part of that end: a line bends for them
    // only when it would cross one.
    const CLEAR = 2, NAME_CLEAR = 1, BEND_STEP = 3;
    let bendQueue = [];
    function obstaclesFor(ends, box) {
      if (orbit.shown) return [];
      const list = [];
      positions.forEach((p, name) => {
        if (ends.includes(name) || !nodes.has(name) || !shownAgents.has(name)) return;
        // (a senate's seats are part of their council: a line to the council passes among them, under them)
        if (p.seat && ends.includes(p.parent)) return;
        const own = ends.includes(p.parent), r = p.r + (own ? 0 : CLEAR), pad = own ? 0 : NAME_CLEAR;
        // The name where labelsPlace put it (none when it is hidden); the layout's own box before it has placed any.
        const named = p.placedBox !== undefined ? p.placedBox : Number.isFinite(p.labelTop) && Number.isFinite(p.labelLeft) ? { left: p.labelLeft, right: p.labelRight, top: p.labelTop, bottom: p.labelBottom } : null;
        const title = named ? { left: p.x + named.left - pad, right: p.x + named.right + pad, top: p.y + named.top - pad, bottom: p.y + named.bottom + pad } : null;
        const left = Math.min(p.x - r, title ? title.left : Infinity), right = Math.max(p.x + r, title ? title.right : -Infinity);
        const top = Math.min(p.y - r, title ? title.top : Infinity), bottom = Math.max(p.y + r, title ? title.bottom : -Infinity);
        if (box && (right < box.left || left > box.right || bottom < box.top || top > box.bottom)) return;
        list.push({ x: p.x, y: p.y, r });
        if (title) list.push(title);
      });
      // The side chat's moon and its name, and the orchestrator's chip (under a line that does not end at the orchestrator).
      const hubEnd = ends.includes(hubName), pad = NAME_CLEAR, near = b => !box || !(b.right < box.left || b.left > box.right || b.bottom < box.top || b.top > box.bottom);
      if (side.disc) { const d = side.disc, b = { left: d.x - d.r, right: d.x + d.r, top: d.y - d.r, bottom: d.y + d.r }; if (near(b)) list.push({ x: d.x, y: d.y, r: d.r + (hubEnd ? 0 : CLEAR) }); }
      if (side.placedBox && !hubEnd && near(side.placedBox)) list.push({ left: side.placedBox.left - pad, right: side.placedBox.right + pad, top: side.placedBox.top - pad, bottom: side.placedBox.bottom + pad });
      if (side.chipBox && !hubEnd && near(side.chipBox)) list.push(side.chipBox);
      return list;
    }
    function blockedAt(points, obstacles) {
      let penalty = 0;
      for (const [x, y] of points) for (const o of obstacles) {
        if (o.r !== undefined) { const d = Math.hypot(x - o.x, y - o.y); if (d < o.r) penalty += (o.r - d + 1) ** 2; }
        else if (x > o.left && x < o.right && y > o.top && y < o.bottom) penalty += (Math.min(x - o.left, o.right - x, y - o.top, o.bottom - y) + 1) ** 2;
      }
      return penalty;
    }
    function segmentPoints(sx, sy, ex, ey) {
      const count = Math.max(2, Math.ceil(Math.hypot(ex - sx, ey - sy) / 4));
      return Array.from({ length: count + 1 }, (_, i) => [sx + (ex - sx) * i / count, sy + (ey - sy) * i / count]);
    }
    function quadPoints(sx, sy, cx, cy, ex, ey) {
      const count = Math.max(4, Math.ceil((Math.hypot(cx - sx, cy - sy) + Math.hypot(ex - cx, ey - cy)) / 4));
      return Array.from({ length: count + 1 }, (_, i) => { const t = i / count, u = 1 - t; return [u * u * sx + 2 * u * t * cx + t * t * ex, u * u * sy + 2 * u * t * cy + t * t * ey]; });
    }
    // The curve of one line when its pair bends by `bend` (sideways, in the pair's own frame, at the middle).
    function curveOf(entry, bend, p, q) {
      const a = positions.get(entry.from), b = positions.get(entry.to);
      const distance = Math.hypot(q.x - p.x, q.y - p.y) || 1, nx = -(q.y - p.y) / distance, ny = (q.x - p.x) / distance;
      const apex = bend + entry.offset, cx = (p.x + q.x) / 2 + nx * 2 * apex, cy = (p.y + q.y) / 2 + ny * 2 * apex;
      const out = Math.hypot(cx - a.x, cy - a.y) || 1, back = Math.hypot(cx - b.x, cy - b.y) || 1;
      const sx = a.x + (cx - a.x) / out * entry.gaps[0], sy = a.y + (cy - a.y) / out * entry.gaps[0], ex = b.x + (cx - b.x) / back * entry.gaps[1], ey = b.y + (cy - b.y) / back * entry.gaps[1];
      return { d: 'M ' + sx + ' ' + sy + ' Q ' + cx + ' ' + cy + ' ' + ex + ' ' + ey, points: quadPoints(sx, sy, cx, cy, ex, ey) };
    }
    // An active line from the sun in 3D: its middle lifted ORBIT_ARCH of a ring radius out of the figure's plane (+z, scaled by the morph so
    // it is straight in 2D), seen through the camera as a quadratic curve; the packets swell with the agent's depth.
    function archOf(entry, p, q) {
      if (!p || !q) return null;
      const risen = orbit.view?.risen, a = risen?.points.get(entry.from), b = risen?.points.get(entry.to);
      if (!a || !b || !orbit.view) return null;
      const camera3d = orbitCamera(orbitFigure(), orbit.view.turn, orbit.view.elevation), mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
      const low = camera3d(mid), high = camera3d([mid[0], mid[1], mid[2] + ORBIT_ARCH * orbit.k * 2]);
      const cx = (p.x + q.x) / 2 + (high.x - low.x), cy = (p.y + q.y) / 2 + (high.y - low.y);
      const out = Math.hypot(cx - p.x, cy - p.y) || 1, back = Math.hypot(cx - q.x, cy - q.y) || 1;
      const sx = p.x + (cx - p.x) / out * entry.gaps[0], sy = p.y + (cy - p.y) / out * entry.gaps[0], ex = q.x + (cx - q.x) / back * entry.gaps[1], ey = q.y + (cy - q.y) / back * entry.gaps[1];
      return { d: 'M ' + sx.toFixed(2) + ' ' + sy.toFixed(2) + ' Q ' + cx.toFixed(2) + ' ' + cy.toFixed(2) + ' ' + ex.toFixed(2) + ' ' + ey.toFixed(2), packet: (1.5 * (orbit.depth.get(entry.to)?.s || 1)).toFixed(2) + 'px' };
    }
    function bendLines(entries) {
      const pairs = new Map();
      entries.forEach(entry => {
        if (entry.arch) { const arched = archOf(entry, positions.get(entry.from), positions.get(entry.to)); if (arched) { entry.curve(arched.d, arched.packet); return; } }
        if (entry.from === entry.to) { entry.straight(); return; } const key = pairKey(entry.from, entry.to); if (!pairs.has(key)) pairs.set(key, []); pairs.get(key).push(entry); });
      pairs.forEach((list, key) => {
        const [first, second] = key.split('\n'), p = positions.get(first), q = positions.get(second);
        if (!p || !q) { list.forEach(entry => entry.straight()); return; }
        const distance = Math.hypot(q.x - p.x, q.y - p.y), limit = Math.max(60, distance * .9), reach = limit * 1.2 + 40;
        const obstacles = obstaclesFor([first, second], { left: Math.min(p.x, q.x) - reach, right: Math.max(p.x, q.x) + reach, top: Math.min(p.y, q.y) - reach, bottom: Math.max(p.y, q.y) + reach });
        if (list.every(entry => !blockedAt(segmentPoints(...entry.segment), obstacles))) { list.forEach(entry => entry.straight()); return; }
        const cost = bend => list.reduce((sum, entry) => sum + blockedAt(curveOf(entry, bend, p, q).points, obstacles), 0);
        let found = null, fallback = 0, least = Infinity;
        for (let size = BEND_STEP; size <= limit && found === null; size += BEND_STEP) for (const sign of [1, -1]) {
          const penalty = cost(sign * size);
          if (!penalty) { if (found === null) found = sign * size; }
          else if (penalty < least) { least = penalty; fallback = sign * size; }
        }
        // Just far enough: the smallest bend between the last step that did not clear and the first that did.
        if (found !== null) {
          const sign = Math.sign(found); let low = Math.abs(found) - BEND_STEP, high = Math.abs(found);
          for (let i = 0; i < 5; i++) { const middle = (low + high) / 2; if (cost(sign * middle)) low = middle; else high = middle; }
          found = sign * high;
        }
        list.forEach(entry => entry.curve(curveOf(entry, found ?? fallback, p, q).d));
      });
    }
    // Each group's lead joined to each member by a straight line (dotted, no arrow, no text). A left click picks one
    // (Delete then takes that member out of the group); a right-click, `i` or Enter opens the lead's details.
    function updateTeamLines() {
      const shown = new Set();
      structureTeams().forEach(team => team.members.forEach(member => {
        const a = positions.get(team.lead), b = positions.get(member);
        if (!a || !b || member === team.lead || !nodes.has(team.lead) || !nodes.has(member)) return;
        const key = team.id + '\n' + member;
        shown.add(key);
        let view = teamLines.get(key);
        if (!view) {
          const group = svg('g', { class: 'ag-team-line', 'data-team-line': key, role: 'button', tabindex: 0 });
          const hit = svg('line', { class: 'ag-team-hit' }), line = svg('line', { class: 'ag-team-edge', 'data-team-edge': team.lead + '->' + member });
          group.append(hit, line); teamLayer.append(group);
          view = { group, hit, line }; teamLines.set(key, view);
        }
        Object.assign(view, { team, member });
        view.group.dataset.teamId = team.id; view.group.dataset.member = member; view.group.dataset.lead = team.lead;
        view.group.setAttribute('aria-label', member + ' reports to ' + team.lead + ', group');
        if (teamAction) view.group.setAttribute('aria-keyshortcuts', 'Enter I Shift+F10 ContextMenu Delete'); else view.group.removeAttribute('aria-keyshortcuts');
        const distance = Math.hypot(b.x - a.x, b.y - a.y) || 1, ux = (b.x - a.x) / distance, uy = (b.y - a.y) / distance;
        const coordinates = { x1: a.x + ux * (a.r + 5), y1: a.y + uy * (a.r + 5), x2: b.x - ux * (b.r + 5), y2: b.y - uy * (b.r + 5) };
        bendQueue.push({ from: team.lead, to: member, offset: 0, gaps: [a.r + 5, b.r + 5], segment: [coordinates.x1, coordinates.y1, coordinates.x2, coordinates.y2],
          straight: () => { view.hit = shapeAs(view.hit, 'line'); view.line = shapeAs(view.line, 'line'); [view.hit, view.line].forEach(line => Object.entries(coordinates).forEach(([k, value]) => line.setAttribute(k, value))); },
          curve: d => { view.hit = shapeAs(view.hit, 'path'); view.line = shapeAs(view.line, 'path'); [view.hit, view.line].forEach(line => line.setAttribute('d', d)); } });
      }));
      teamLines.forEach((view, key) => { if (!shown.has(key)) { view.group.remove(); teamLines.delete(key); } });
      if (pickedMember && !teamLines.has(pickedMember)) pickedMember = '';
    }
    function updateLoops() {
      const shown = new Set(), counted = new Map(canvasWorkLoops().filter(loop => loop.rounds >= 2).map(loop => [loop.agent, loop.rounds]));
      canvasLoops().forEach(loop => {
        const a = positions.get(loop.worker), b = positions.get(loop.evaluator);
        if (!a || !b) return;
        shown.add(loop.id);
        let view = loopViews.get(loop.id);
        if (!view) {
          const group = svg('g', { class: 'ag-loop', 'data-loop-id': loop.id, role: 'button', tabindex: 0 });
          const forward = svg('path', { class: 'ag-loop-half', 'data-loop': loop.id, 'data-loop-half': 'forward', 'marker-end': 'url(#' + uid + '-loop)' });
          const back = svg('path', { class: 'ag-loop-half', 'data-loop': loop.id, 'data-loop-half': 'return', 'marker-end': 'url(#' + uid + '-loop)' });
          const hits = [svg('path', { class: 'ag-line-hit' }), svg('path', { class: 'ag-line-hit' })];
          const title = svg('title'); group.append(...hits, forward, back, title); loopLayer.append(group);
          view = { group, forward, back, hits, title, count: null, loop }; loopViews.set(loop.id, view);
        }
        view.loop = loop;
        view.group.dataset.state = loop.state; view.group.dataset.active = String(!!loop.active);
        view.group.dataset.moving = String(!!loop.active && [loop.worker, loop.evaluator].some(name => shownAgents.get(name)?.busy > 0));
        view.group.setAttribute('aria-label', loop.worker + ' and ' + loop.evaluator + ', review loop, ' + loop.rounds + (loop.rounds === 1 ? ' round, ' : ' rounds, ') + named(LOOP_STATES, loop.state));
        view.title.textContent = edgeTitle(loop.worker, loop.evaluator);
        const geometry = reviewGeometry(a, b);
        view.geometry = geometry;
        view.forward.setAttribute('d', geometry.forward); view.back.setAttribute('d', geometry.back);
        view.hits[0].setAttribute('d', geometry.forward); view.hits[1].setAttribute('d', geometry.back);
        const liveHalf = loop.state === 'checking' ? 'forward' : ['working', 'sent_back'].includes(loop.state) ? 'return' : '';
        [view.forward, view.back].forEach(path => {
          path.dataset.live = String(path.dataset.loopHalf === liveHalf);
          path.dataset.loopState = loop.state;
          path.setAttribute('marker-end', 'url(#' + uid + (loop.active && path.dataset.loopHalf === liveHalf ? '-loop-live' : '-loop') + ')');
        });
        if (loop.rounds >= 2 && counted.get(loop.worker) !== loop.rounds) {
          if (!view.count) { view.count = svg('text', { class: 'ag-loop-count', 'data-loop-count': loop.id, 'text-anchor': 'middle', 'dominant-baseline': 'central' }); view.group.append(view.count); }
          view.count.textContent = '×' + loop.rounds;
          view.count.setAttribute('x', geometry.count.x); view.count.setAttribute('y', geometry.count.y);
        } else if (view.count) { view.count.remove(); view.count = null; }
      });
      loopViews.forEach((view, id) => { if (!shown.has(id)) { view.group.remove(); loopViews.delete(id); } });
      updateRoutes();
      updateWorkLoops();
    }
    // Flows drawn in the structure: an open step is a straight line with an arrowhead (bent only round a third
    // agent); the closed part of a loop (loopStart) is a dotted ring. Steps of different flows on one pair are offset
    // so none hides another. A flow at rest is still; a new one draws in once. The pending path is drawn dimmed.
    function routes() { return (snapshot?.structure?.flows || []).filter(flow => flow && typeof flow.id === 'string' && Array.isArray(flow.path) && flow.path.length >= 2 && flow.path.every(name => typeof name === 'string')); }
    function routeById(id) { return routes().find(flow => flow.id === id) || null; }
    // Step `index` (path[index] -> path[index + 1]) goes back to an agent already on the path; the hub ending a path adds no return.
    function returnsAt(path, index) {
      const to = path[index + 1];
      return path.slice(0, index + 1).includes(to) && !(index + 1 === path.length - 1 && isHubAgent(to));
    }
    function pairKey(a, b) { return a < b ? a + '\n' + b : b + '\n' + a; }
    function isSelfLoop(path) { return path.length === 2 && path[0] === path[1]; }
    // THE definition of a loop in this view: a path that ends at an agent it already passed through. It returns where
    // the closed part starts (0 for A, B, ..., A; 1 for A, B, C, B, whose lead-in A -> B stays an open step), or -1
    // for a path that does not close. A loop on one agent (A, A) is drawn on its own (selfLoopPath). Every step of
    // the closed part is drawn as one closed, dotted ring through its agents in order; every other step is a
    // straight solid line that bends only to clear a third agent. The agents of a full loop move onto a circle of
    // their own (loopRings).
    function loopStart(path) {
      if (isSelfLoop(path)) return -1;
      const start = path.indexOf(path.at(-1));
      return start < path.length - 2 ? start : -1;
    }
    function lerpPoint(a, b, t) { return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }; }
    function cubicAt(c, t) { const u = 1 - t; return { x: u * u * u * c[0].x + 3 * u * u * t * c[1].x + 3 * u * t * t * c[2].x + t * t * t * c[3].x, y: u * u * u * c[0].y + 3 * u * u * t * c[1].y + 3 * u * t * t * c[2].y + t * t * t * c[3].y }; }
    function splitCubic(c, t) { const a = lerpPoint(c[0], c[1], t), b = lerpPoint(c[1], c[2], t), d = lerpPoint(c[2], c[3], t), e = lerpPoint(a, b, t), f = lerpPoint(b, d, t), g = lerpPoint(e, f, t); return [[c[0], a, e, g], [g, f, d, c[3]]]; }
    // Step i of a ring through `points` (agents in path order, closing back to the first): a cubic whose handles
    // follow the ring's tangents and are sized so that agents on an even circle give a round circle. Two agents make
    // a circle on their distance; the step stops short of both rims, as a straight step does.
    function ringCurve(points, i, scale = 1) {
      const m = points.length, a = points[i], b = points[(i + 1) % m], chord = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      let ta, tb;
      if (m === 2) { ta = { x: -(b.y - a.y) / chord, y: (b.x - a.x) / chord }; tb = { x: -ta.x, y: -ta.y }; }
      else {
        const tangent = j => { const before = points[(j - 1 + m) % m], after = points[(j + 1) % m], d = Math.hypot(after.x - before.x, after.y - before.y) || 1; return { x: (after.x - before.x) / d, y: (after.y - before.y) / d }; };
        ta = tangent(i); tb = tangent((i + 1) % m);
      }
      const h = chord * scale / (3 * Math.cos(Math.PI / (2 * m)) ** 2);
      const curve = [{ x: a.x, y: a.y }, { x: a.x + ta.x * h, y: a.y + ta.y * h }, { x: b.x - tb.x * h, y: b.y - tb.y * h }, { x: b.x, y: b.y }];
      const away = (t, p, r) => Math.hypot(cubicAt(curve, t).x - p.x, cubicAt(curve, t).y - p.y) >= r;
      let low = 0, high = .5;
      for (let k = 0; k < 18; k++) { const middle = (low + high) / 2; if (away(middle, a, a.r + 6)) high = middle; else low = middle; }
      const t0 = high; low = .5; high = 1;
      for (let k = 0; k < 18; k++) { const middle = (low + high) / 2; if (away(middle, b, b.r + 9)) low = middle; else high = middle; }
      const t1 = low, tail = splitCubic(curve, t0)[1], part = splitCubic(tail, (t1 - t0) / (1 - t0 || 1))[0];
      const f = v => Math.round(v * 100) / 100;
      return { d: 'M ' + f(part[0].x) + ' ' + f(part[0].y) + ' C ' + part.slice(1).map(q => f(q.x) + ' ' + f(q.y)).join(' '), points: Array.from({ length: 41 }, (_, k) => { const q = cubicAt(part, k / 40); return [q.x, q.y]; }) };
    }
    // A ring step keeps clear of third agents by bowing further out (or less) when it has to.
    function ringStep(names, points, i) {
      const ends = [names[i], names[(i + 1) % names.length]], first = ringCurve(points, i), obstacles = obstaclesFor(ends);
      if (!obstacles.length || !blockedAt(first.points, obstacles)) return first.d;
      // A step that has to bow round a circle bows, when it can, far enough to keep RING_CLEAR from it (the loops' ruled clearance).
      const roomy = obstacles.map(o => o.r !== undefined ? { ...o, r: o.r + RING_CLEAR - CLEAR } : o), scales = [1.3, 1.6, 2, 2.5, .75, .5];
      for (const scale of scales) { const shape = ringCurve(points, i, scale); if (!blockedAt(shape.points, roomy)) return shape.d; }
      for (const scale of scales) { const shape = ringCurve(points, i, scale); if (!blockedAt(shape.points, obstacles)) return shape.d; }
      return first.d;
    }
    // An agent's loop on itself: a small round loop (↻) just off its outer side (away from the hub), never over its name
    // below it. A true circle of radius R beside the planet, drawn as four circular cubics over 295° of it; the gap faces
    // the planet, so both ends sit just off its edge.
    function selfLoopPath(p, name) {
      const hub = positions.get(hubName);
      let ux = 0, uy = -1;
      if (hub && name !== hubName) { const d = Math.hypot(p.x - hub.x, p.y - hub.y); if (d > 1) { ux = (p.x - hub.x) / d; uy = (p.y - hub.y) / d; } }
      if (uy > -.35) { const n = Math.hypot(ux || 1, .35); ux = (ux < 0 ? -1 : 1) / n; uy = -.35 / n; }
      const R = Math.max(10, Math.min(13, p.r * .62)), cx = p.x + ux * (p.r + R + 3), cy = p.y + uy * (p.r + R + 3);
      const sweep = 295 * Math.PI / 180, start = Math.atan2(-uy, -ux) + (2 * Math.PI - sweep) / 2, parts = 4, step = sweep / parts;
      const k = 4 / 3 * Math.tan(step / 4) * R, f = v => Math.round(v * 100) / 100;
      const at = a => [cx + R * Math.cos(a), cy + R * Math.sin(a)], pair = (x, y) => f(x) + ' ' + f(y);
      let d = 'M ' + pair(...at(start));
      for (let i = 0; i < parts; i++) {
        const a0 = start + i * step, a1 = a0 + step, [x0, y0] = at(a0), [x1, y1] = at(a1);
        d += ' C ' + pair(x0 - k * Math.sin(a0), y0 + k * Math.cos(a0)) + ' ' + pair(x1 + k * Math.sin(a1), y1 - k * Math.cos(a1)) + ' ' + pair(x1, y1);
      }
      return d;
    }
    // What else is drawn on each pair, as the band of sideways offsets it covers in the pair's own frame
    // (the pair in name order): a straight line (a hub spoke, a work line, a used escalation)
    // covers the middle, and a review loop from the task graph covers its two curved lanes.
    function takenBands() {
      const taken = new Map();
      const cover = (key, lo, hi) => { const band = taken.get(key); taken.set(key, band ? { lo: Math.min(band.lo, lo), hi: Math.max(band.hi, hi) } : { lo, hi }); };
      lines.forEach(pair => { if (pair.line.isConnected) cover(pairKey(pair.edge.from, pair.edge.to), -6, 6); });
      loopViews.forEach(view => {
        const { worker, evaluator } = view.loop, a = positions.get(worker), b = positions.get(evaluator), count = view.geometry?.count;
        if (!a || !b || !count || !view.group.isConnected) return;
        const distance = Math.hypot(b.x - a.x, b.y - a.y) || 1, nx = -(b.y - a.y) / distance, ny = (b.x - a.x) / distance;
        const bow = ((count.x - (a.x + b.x) / 2) * nx + (count.y - (a.y + b.y) / 2) * ny) * (worker < evaluator ? 1 : -1);
        const bulge = clamp(distance * .08, 8, 16);
        cover(pairKey(worker, evaluator), bow - bulge - 3, bow + bulge + 3);
      });
      return taken;
    }
    // The sideways offset of the `index`-th of `count` flow steps on a pair, and the side a return bows to.
    // Alone on a pair, steps are spread round the middle; next to anything else, they go beside it, on the
    // side nearer the middle, so a flow is never drawn on top of a line or a loop.
    function laneOf(band, index, count) {
      if (!band) { const offset = (index - (count - 1) / 2) * 8; return { offset, side: offset < 0 ? -1 : 1 }; }
      const side = band.hi + 6 <= -(band.lo - 6) ? 1 : -1;
      return { offset: side > 0 ? band.hi + 6 + index * 8 : band.lo - 6 - index * 8, side };
    }
    // A forward step: straight, offset sideways in the pair's own frame (bendLines may bend it round an agent).
    // The room between a step and the circle it starts or ends at (`gap`); a senate's small seat has a smaller one.
    function stepGap(p, gap) { return p?.seat ? gap - 2 : gap; }
    function straightStep(a, b, from, to, lane) {
      const p = from < to ? a : b, q = from < to ? b : a;
      const distance = Math.hypot(q.x - p.x, q.y - p.y) || 1, nx = -(q.y - p.y) / distance, ny = (q.x - p.x) / distance;
      const offset = lane.offset, ux = (b.x - a.x) / distance, uy = (b.y - a.y) / distance;
      const segment = [a.x + ux * (a.r + stepGap(a, 6)) + nx * offset, a.y + uy * (a.r + stepGap(a, 6)) + ny * offset, b.x - ux * (b.r + stepGap(b, 9)) + nx * offset, b.y - uy * (b.r + stepGap(b, 9)) + ny * offset];
      return { d: 'M ' + segment[0] + ' ' + segment[1] + ' L ' + segment[2] + ' ' + segment[3], segment };
    }
    function updateRoutes() {
      const list = routes(), lanes = new Map(), shown = new Set(), taken = takenBands();
      list.forEach(flow => flow.path.slice(1).forEach((to, i) => {
        const key = pairKey(flow.path[i], to);
        if (!lanes.has(key)) lanes.set(key, []);
        lanes.get(key).push(flow.id + '#' + i);
      }));
      list.forEach(flow => {
        const points = flow.path.map(name => positions.get(name));
        if (points.some(p => !p)) return;
        shown.add(flow.id);
        let view = routeViews.get(flow.id);
        if (!view) {
          const group = svg('g', { class: 'ag-route', 'data-route': flow.id, role: 'button', tabindex: 0 });
          if (flowAction) group.setAttribute('aria-keyshortcuts', 'Enter I Shift+F10 ContextMenu Delete Backspace' + (canRun() ? ' G' : ''));
          const title = svg('title'); group.append(title); routeLayer.append(group);
          view = { group, title, steps: [], flow }; routeViews.set(flow.id, view);
        }
        view.flow = flow;
        while (view.steps.length > flow.path.length - 1) { const step = view.steps.pop(); step.hit.remove(); step.line.remove(); }
        while (view.steps.length < flow.path.length - 1) {
          const hit = svg('path', { class: 'ag-route-hit' }), line = svg('path', { class: 'ag-route-step', pathLength: 1, 'marker-end': 'url(#' + uid + '-route)' });
          view.group.insertBefore(hit, view.title); view.group.insertBefore(line, view.title); view.steps.push({ hit, line });
        }
        const start = loopStart(flow.path), ringNames = start >= 0 ? flow.path.slice(start, -1) : null, ringPoints = ringNames && ringNames.map(name => positions.get(name));
        view.group.dataset.loop = start === 0 ? 'full' : start > 0 ? 'part' : isSelfLoop(flow.path) ? 'self' : 'none';
        view.steps.forEach((step, i) => {
          const key = pairKey(flow.path[i], flow.path[i + 1]), sharing = lanes.get(key), lane = laneOf(taken.get(key), sharing.indexOf(flow.id + '#' + i), sharing.length);
          const self = isSelfLoop(flow.path), ring = start >= 0 && i >= start, back = !self && !ring && returnsAt(flow.path, i), set = d => { step.line.setAttribute('d', d); step.hit.setAttribute('d', d); };
          step.line.dataset.step = self ? 'self' : ring ? 'loop' : back ? 'return' : 'forward'; step.line.dataset.index = String(i);
          // A ring's dots are measured in drawing units, the same all round; the other steps draw in by length.
          if (ring) step.line.removeAttribute('pathLength'); else step.line.setAttribute('pathLength', 1);
          if (self) { set(selfLoopPath(points[0], flow.path[0])); return; }
          if (ring) { set(ringStep(ringNames, ringPoints, i - start)); return; }
          const line = straightStep(points[i], points[i + 1], flow.path[i], flow.path[i + 1], lane);
          bendQueue.push({ from: flow.path[i], to: flow.path[i + 1], offset: lane.offset, gaps: [points[i].r + stepGap(points[i], 6), points[i + 1].r + stepGap(points[i + 1], 9)], segment: line.segment, straight: () => set(line.d), curve: set });
        });
        view.group.setAttribute('aria-label', 'Flow ' + flow.path.join(' → ')); view.title.textContent = flow.path.join(' → ');
        if (freshRoutes.has(flow.id)) {
          freshRoutes.delete(flow.id); view.group.dataset.fresh = 'true';
          later(() => { delete view.group.dataset.fresh; }, 400);
        }
      });
      routeViews.forEach((view, id) => { if (!shown.has(id)) { view.group.remove(); routeViews.delete(id); } });
      const queue = bendQueue; bendQueue = [];
      bendLines(queue);
      updateTrail();
    }
    function updateTrail() {
      const queue = [];
      trailLayer.replaceChildren();
      trailLayer.dataset.pending = String(trailPending);
      const start = loopStart(trail), ringNames = start >= 0 ? trail.slice(start, -1) : null, ringPoints = ringNames && ringNames.map(name => positions.get(name));
      if (ringPoints?.some(point => !point)) return;
      trail.slice(1).forEach((to, i) => {
        const a = positions.get(trail[i]), b = positions.get(to);
        if (!a || !b) return;
        if (trail[i] === to) { trailLayer.append(svg('path', { class: 'ag-trail-step', 'data-step': 'self', d: selfLoopPath(a, to), 'marker-end': 'url(#' + uid + '-route)' })); return; }
        if (start >= 0 && i >= start) {
          trailLayer.append(svg('path', { class: 'ag-trail-step', 'data-step': 'loop', d: ringStep(ringNames, ringPoints, i - start), 'marker-end': 'url(#' + uid + '-route)' }));
          return;
        }
        const back = returnsAt(trail, i);
        const lane = laneOf(takenBands().get(pairKey(trail[i], to)), 0, 1);
        const line = straightStep(a, b, trail[i], to, lane);
        const step = svg('path', { class: 'ag-trail-step', 'data-step': back ? 'return' : 'forward', d: line.d, 'marker-end': 'url(#' + uid + '-route)' });
        trailLayer.append(step);
        queue.push({ from: trail[i], to, offset: lane.offset, gaps: [a.r + stepGap(a, 6), b.r + stepGap(b, 9)], segment: line.segment, straight: () => step.setAttribute('d', line.d), curve: d => step.setAttribute('d', d) });
      });
      bendLines(queue);
    }
    function updateWorkLoops() {
      const shown = new Set();
      [...canvasWorkLoops(), ...implRings()].forEach(loop => {
        const p = positions.get(loop.agent);
        if (!p) return;
        shown.add(loop.agent);
        const mine = loop.iloop || null;
        let view = workLoopViews.get(loop.agent);
        if (!view || !!view.mine !== !!mine) {
          view?.group.remove();
          const group = svg('g', { class: 'ag-work-loop', role: 'button', tabindex: 0 });
          if (mine) group.dataset.iloopRing = loop.agent; else group.dataset.workLoopId = loop.agent;
          const ring = svg('path', { class: 'ag-work-loop-edge', 'data-work-loop': loop.agent }), hit = svg('path', { class: 'ag-line-hit' });
          const title = svg('title'); group.append(hit, ring, title); loopLayer.append(group);
          view = { group, ring, hit, title, loop, mine: !!mine }; workLoopViews.set(loop.agent, view);
        }
        view.loop = loop;
        const planet = shownAgents.get(loop.agent), busy = Number(planet?.busy) || 0, moving = !!loop.active && (!!mine || busy > 0);
        view.group.dataset.loopState = loop.state; view.group.dataset.active = String(!!loop.active);
        view.group.dataset.moving = String(moving);
        view.group.dataset.quiet = String(['closed', 'idle'].includes(loop.state) && !busy);
        if (mine) view.group.dataset.stage = mine.stage;
        view.ring.dataset.loopState = loop.state; view.ring.dataset.active = String(!!loop.active);
        // (In 3D the ring follows its planet's size at its depth.)
        const depth = orbit.shown && orbit.depth.get(loop.agent)?.s > 1 ? orbit.depth.get(loop.agent).s : 1;
        const radius = (p.r + 9) * depth, open = busy >= 2 ? .46 : .17, start = -Math.PI / 4 + open, end = -Math.PI / 4 - open;
        view.ring.setAttribute('d', 'M ' + (p.x + radius * Math.cos(start)) + ' ' + (p.y + radius * Math.sin(start)) + ' A ' + radius + ' ' + radius + ' 0 1 1 ' + (p.x + radius * Math.cos(end)) + ' ' + (p.y + radius * Math.sin(end)));
        view.hit.setAttribute('d', view.ring.getAttribute('d'));
        view.ring.setAttribute('marker-end', 'url(#' + uid + (loop.state === 'stuck' ? '-work-stuck' : loop.state === 'closed' ? '-work-closed' : loop.state === 'working' && loop.active ? '-work-live' : '-work') + ')');
        view.group.setAttribute('aria-label', (mine && planet ? fullName(planet) : loop.agent) + ', work loop, ' + loop.rounds + (loop.rounds === 1 ? ' round, ' : ' rounds, ') + named(WORK_LOOP_STATES, loop.state) + (mine ? ', ' + mine.stage : ''));
        view.title.textContent = mine && planet ? fullName(planet) : loop.agent;
      });
      workLoopViews.forEach((view, agent) => { if (!shown.has(agent)) { view.group.remove(); workLoopViews.delete(agent); } });
    }
    function highlight() {
      paintLens(); paintSpotlight();
      // With flow drawing the pressed state is the newest step of the pending path.
      nodes.forEach((node, key) => { const active = !!selected && ['agent', 'work-loop'].includes(selected.type) && selected.key === key; node.dataset.selected = String(active); node.setAttribute('aria-pressed', String(flowAction ? !trailPending && trail.at(-1) === key : active)); });
      const selecting = !!selected && ['agent', 'work-loop'].includes(selected.type);
      const chosenFlow = selected?.type === 'flow' ? selected.key : '';
      if (pickedFlow && !routeById(pickedFlow)) pickedFlow = '';
      routeLayer.dataset.selecting = String(!!selected && !['run', 'learning', 'telemetry', 'stream'].includes(selected.type));
      routeViews.forEach((view, id) => {
        const marked = chosenFlow === id || pickedFlow === id;
        view.group.dataset.selected = String(marked); view.group.setAttribute('aria-pressed', String(marked));
        view.group.dataset.related = String(chosenFlow ? chosenFlow === id : selecting && view.flow.path.includes(selected.key));
      });
      const chosenEdge = selected?.type === 'edge' ? selected.key : '';
      edgeLayer.dataset.selecting = String(selecting || !!chosenEdge);
      lines.forEach((pair, key) => {
        const related = (selecting && (pair.edge.from === selected.key || pair.edge.to === selected.key)) || (!!chosenEdge && key === chosenEdge);
        pair.line.dataset.related = String(!!related); pair.flow.dataset.related = String(!!related);
        if (pair.link) { pair.link.group.dataset.selected = String(!!chosenEdge && key === chosenEdge); pair.link.group.setAttribute('aria-pressed', String(!!chosenEdge && key === chosenEdge)); }
      });
      loopLayer.dataset.selecting = String(!!selected && !['run', 'learning', 'telemetry', 'stream'].includes(selected.type));
      loopViews.forEach((view, id) => {
        const related = selected?.type === 'loop' ? selected.key === id : selecting && [view.loop.worker, view.loop.evaluator].includes(selected.key);
        view.group.dataset.related = String(!!related);
        view.group.setAttribute('aria-pressed', String(selected?.type === 'loop' && selected.key === id));
      });
      teamLayer.dataset.selecting = String(selecting);
      teamLines.forEach((view, key) => {
        const marked = pickedMember === key;
        view.group.dataset.selected = String(marked); view.group.setAttribute('aria-pressed', String(marked));
        view.group.dataset.related = String(selecting && [view.team.lead, view.member].includes(selected.key));
      });
      workLoopViews.forEach((view, agent) => {
        const review = selected?.type === 'loop' ? loopViews.get(selected.key)?.loop : null;
        const related = selecting ? selected.key === agent : selected?.type === 'iloop' ? selected.key === agent : !!review && [review.worker, review.evaluator].includes(agent);
        view.group.dataset.related = String(related); view.group.setAttribute('aria-pressed', String(selected?.type === (view.mine ? 'iloop' : 'work-loop') && selected.key === agent));
      });
    }

    function select(type, key, origin, step) {
      const agent = type === 'agent' && agentsByName.get(key);
      if (type === 'agent' && !agent) return;
      if (type !== 'new-agent') failedDraft = null;
      // A circle whose add is still out stays until its answer (which is always shown).
      if (type !== 'new-agent' && draft && !draft.pending) { draft = null; drawDraft(); }
      // An added agent's instruction is read again each time its details open.
      if (!(selected?.type === type && selected.key === key)) agentTexts.clear();
      if (type !== 'skill') skillView = null;
      if (!(type === 'agent' && teamDraft?.lead === key)) teamDraft = null;
      if (agent && agent.team !== activeTeam) switchTeam(agent.team);
      selected = { type, key }; selectedOrigin = origin || selectedOrigin; highlightedStep = step || '';
      if (step) { openSteps.add(step); openFolds.add('steps'); }
      if (detail.hidden) rememberClosedView();
      detailSignature = ''; detail.hidden = false; root.classList.add('ag-details-open'); renderDetail(); chatSync(); updateEdges(); scheduleResize();
      reveal(); telemetryPaint();
      // Focus lands on the details panel itself, not the ×: a second Enter on the agent must not close what the first one opened.
      // (The panel stays when its contents are drawn again, so keyboard focus is never lost to the page.)
      detail.tabIndex = -1; detail.focus({ preventScroll: true });
      if (step) Array.from(detailScroll.querySelectorAll('[data-step]')).find(row => row.dataset.step === step)?.scrollIntoView({ block: 'nearest' });
    }
    function closeDetails() {
      failedDraft = null; agentTexts.clear();
      if (draft && !draft.pending) { draft = null; drawDraft(); }
      selected = null; highlightedStep = ''; pickedSession = null; detail.hidden = true; root.classList.remove('ag-details-open'); detailSignature = ''; telemetryPaint(); chatSync(); updateEdges(); scheduleResize();
      if (selectedOrigin && selectedOrigin.isConnected) selectedOrigin.focus({ preventScroll: true });
      else viewport.focus({ preventScroll: true });
    }
    function appendList(parent, items, draw) {
      items.slice(0, LIST_LIMIT).forEach(draw);
      if (items.length > LIST_LIMIT) parent.append(el('p', 'ag-list-more', '+' + (items.length - LIST_LIMIT) + ' more'));
    }
    function listText(items, format = text, separator = ' · ') {
      return items.slice(0, LIST_LIMIT).map(format).join(separator) + (items.length > LIST_LIMIT ? '\n+' + (items.length - LIST_LIMIT) + ' more' : '');
    }
    function section(parent, label, value, code, format = text) {
      const item = el('section', 'ag-detail-section'); item.append(el('h3', '', label));
      if (Array.isArray(value)) { const list = el('ul'); item.append(list); appendList(item, value, v => list.append(el('li', '', format(v)))); }
      else if (value !== undefined) { const p = el('p'); p.append(el(code ? 'code' : 'span', '', text(value) || '—')); item.append(p); }
      parent.append(item); return item;
    }
    // An agent's skills as shown: undo puts a skill back where it was in the list (skillOrder), whatever order the
    // file keeps.
    // The order is kept with the positions (same storage, its own key), so a reload still shows the skill in its place
    // although the back end appends it to the file.
    const SKILL_ORDER_KEY = POSITIONS_KEY + ':skill-order';
    const skillOrder = loadSkillOrder(), skillGhosts = new Map();
    function loadSkillOrder() {
      const kept = new Map();
      try {
        const raw = positionStore()?.getItem(SKILL_ORDER_KEY), saved = raw ? JSON.parse(raw) : null;
        Object.entries(saved && typeof saved === 'object' ? saved : {}).forEach(([name, list]) => {
          if (Array.isArray(list) && list.every(item => typeof item === 'string')) kept.set(name, list.slice());
        });
      } catch (_) { /* nothing usable: the back end's order */ }
      return kept;
    }
    function setSkillOrder(name, list) {
      if (list) skillOrder.set(name, list); else skillOrder.delete(name);
      try {
        const store = positionStore();
        if (!store) return;
        if (skillOrder.size) store.setItem(SKILL_ORDER_KEY, JSON.stringify(Object.fromEntries(skillOrder))); else store.removeItem(SKILL_ORDER_KEY);
      } catch (_) { /* storage full or refused: the order still holds for this session */ }
    }
    // A later change keeps the order an undo put back: a skill added goes last (where the back end puts it), a skill
    // removed leaves the others in place; "every skill" hands the order back to the back end.
    function keepSkillOrder(name, request) {
      const order = skillOrder.get(name);
      if (!order) return;
      if (request.all) setSkillOrder(name, null);
      else if (request.on) setSkillOrder(name, [...order.filter(skill => skill !== request.skill), request.skill]);
    }
    function skillsOf(agent) {
      const list = skillOverride.get(agent.name) || agent.skills || [], order = skillOrder.get(agent.name);
      if (!order) return list;
      const rank = name => { const i = order.indexOf(name); return i < 0 ? order.length : i; };
      return list.map((name, i) => [name, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([name]) => name);
    }
    // A skill just removed keeps its row (struck, its control off) until the pointer leaves the list or a second
    // passes, so the next row never slides under a second click.
    function ghostSkill(agentName, name, index) {
      const list = skillGhosts.get(agentName) || [];
      list.push({ name, index }); skillGhosts.set(agentName, list);
      later(() => clearGhosts(agentName), 1000);
    }
    function clearGhosts(agentName) { if (skillGhosts.delete(agentName)) redrawDetail(); }
    // An agent's skills. Read-only without actions.skills (or for an agent whose skills cannot be set here: a council
    // seat, a hub outside the roster, which then shows why); otherwise each skill row has a remove control, a closed
    // fold offers the installed skills it lacks, and one control gives it every skill.
    function skillSection(agent) {
      const everything = (snapshot.skills || []).filter(skill => skill && typeof skill.name === 'string');
      const about = new Map(everything.map(skill => [skill.name, skill.description]));
      const editable = !!skillAction && agent.skills_editable === true, list = skillsOf(agent), busy = skillPending.get(agent.name) || '';
      const control = (label, aria, request, key) => {
        const button = el('button', 'ag-text-button ag-skill-control', label); button.type = 'button';
        button.dataset.skillRequest = JSON.stringify(request); button.dataset.skillKey = key; button.setAttribute('aria-label', aria);
        if (busy) button.disabled = true;
        return button;
      };
      const row = (parent, name, on) => {
        const item = el('div', 'ag-skill-row'); item.dataset.skill = text(name);
        // With actions.skillfile a skill's name opens its text.
        if (skillfileAction) { const open = el('button', 'ag-skill-name ag-skill-open', text(name)); open.type = 'button'; open.dataset.skillOpen = text(name); open.setAttribute('aria-label', 'Open the text of ' + text(name)); item.append(open); }
        else item.append(el('span', 'ag-skill-name', text(name)));
        if (about.get(name)) item.append(el('span', 'ag-skill-about', text(about.get(name))));
        item.title = text(about.get(name) || name);
        if (editable && on !== undefined) {
          const key = (on ? 'add:' : 'remove:') + name;
          if (busy === key) { item.dataset.pending = 'true'; item.setAttribute('aria-busy', 'true'); }
          item.classList.add('ag-skill-editable');
          item.append(control(on ? 'add' : 'remove', (on ? 'Add ' : 'Remove ') + name + (on ? ' to ' : ' from ') + agent.name, { agent: agent.name, skill: name, on }, key));
        }
        parent.append(item);
      };
      const fold = (parent, id, title, names, on) => {
        const item = el('details', 'ag-run-fold ag-skill-fold'); item.dataset.runFold = id; item.open = openFolds.has(id);
        const summary = el('summary'); summary.append(el('span', '', title), el('span', 'ag-fold-count', String(names.length)));
        item.append(summary);
        const fill = () => {
          if (item.querySelector('.ag-fold-body')) return;
          const body = el('div', 'ag-fold-body');
          appendList(body, names, name => row(body, name, on));
          item.append(body);
        };
        lazySteps.set(item, fill); if (item.open || names.some(name => busy.endsWith(':' + name))) { item.open = true; fill(); }
        parent.append(item);
      };
      let holder = null;
      if (list.includes('*')) {
        // "all" is every installed skill: say so, and let the reader open what that is.
        holder = section(detailScroll, 'Skills', 'all' + (everything.length ? ' · ' + everything.length : ''));
        if (everything.length) fold(holder, 'agent-skills', 'Installed skills', everything.map(skill => skill.name), editable ? false : undefined);
      } else if (list.length || editable) {
        holder = section(detailScroll, 'Skills · ' + list.length);
        const shown = list.slice(), ghosts = (skillGhosts.get(agent.name) || []).filter(ghost => !list.includes(ghost.name));
        ghosts.forEach(ghost => shown.splice(Math.min(ghost.index, shown.length), 0, ghost.name));
        appendList(holder, shown, name => {
          row(holder, name, editable ? false : undefined);
          if (list.includes(name)) return;
          const gone = holder.lastElementChild; gone.dataset.removed = 'true'; gone.setAttribute('aria-disabled', 'true');
          // Its control is spent: it stays in place, says so and does nothing.
          gone.querySelectorAll('[data-skill-request]').forEach(button => { const spent = el('button', 'ag-text-button ag-skill-control', 'removed'); spent.type = 'button'; spent.disabled = true; spent.setAttribute('aria-label', name + ' removed'); button.replaceWith(spent); });
        });
        if (ghosts.length) holder.addEventListener('pointerleave', () => clearGhosts(agent.name), { once: true });
        if (editable) {
          const missing = everything.map(skill => skill.name).filter(name => !list.includes(name));
          if (missing.length) fold(holder, 'agent-skills-add', 'Add skills', missing, true);
          const every = control('Give it every skill', 'Give ' + agent.name + ' every installed skill', { agent: agent.name, all: true }, 'all');
          const line = el('div', 'ag-skill-all'); line.append(every);
          if (skillfileAction) { const fresh = el('button', 'ag-text-button ag-skill-new', 'New skill'); fresh.type = 'button'; fresh.dataset.skillNew = agent.name; line.append(fresh); }
          if (busy === 'all') { line.dataset.pending = 'true'; line.setAttribute('aria-busy', 'true'); }
          holder.append(line);
        }
      }
      if (!skillAction) return;
      if (!editable && agent.skills_reason) (holder || section(detailScroll, 'Skills')).append(el('p', 'ag-skill-reason', text(agent.skills_reason)));
      const notes = skillNotes.get(agent.name);
      // A refusal is brought into view, never left clipped below the panel's edge.
      if (notes?.length && holder) {
        notes.forEach(note => { const line = el('p', 'ag-skill-note', note.text); line.dataset.kind = note.kind; line.setAttribute('role', note.kind === 'error' ? 'alert' : 'status'); holder.append(line); });
        const error = holder.querySelector('.ag-skill-note[data-kind="error"]');
        if (error) later(() => error.isConnected && error.scrollIntoView({ block: 'nearest' }), 0);
      }
    }
    // The MCP servers an agent may use, by name, each with its state (settings alone: on or off; the Desktop app adds what
    // the host knows). Read only. An agent the plugin does not manage has no list (`mcps` null): no row.
    function mcpSection(agent) {
      if (!Array.isArray(agent.mcps)) return;
      const known = new Map((Array.isArray(snapshot.mcp) ? snapshot.mcp : []).filter(row => row && typeof row.name === 'string').map(row => [row.name, row]));
      const names = agent.mcps.filter(name => typeof name === 'string');
      const holder = section(detailScroll, 'MCP' + (names.length ? ' · ' + names.length : '')); holder.classList.add('ag-mcp-section');
      if (!names.length) { holder.append(el('p', 'ag-mcp-none', 'none')); return; }
      const chips = el('div', 'ag-mcp-chips'); holder.append(chips);
      const failed = [];
      appendList(holder, names, name => {
        const row = known.get(name), state = mcpState(row), reason = mcpReason(row);
        const chip = el('span', 'ag-mcp-chip'); chip.dataset.mcp = name; chip.dataset.state = state;
        chip.append(el('span', 'ag-mcp-name', name), el('span', 'ag-mcp-state', state));
        chip.title = name + ' · ' + state + (reason ? ' · ' + reason : '');
        chips.append(chip);
        if (reason) failed.push({ name, reason, state });
      });
      failed.forEach(item => { const line = el('p', 'ag-mcp-reason', item.name + ' · ' + item.reason); line.dataset.state = item.state; holder.append(line); });
    }
    function redrawDetail() {
      if (!selected || selected.type !== 'agent') return;
      const key = document.activeElement?.closest?.('[data-skill-key]')?.dataset.skillKey;
      detailSignature = ''; renderDetail();
      if (key) Array.from(detailScroll.querySelectorAll('[data-skill-key]')).find(button => button.dataset.skillKey === key)?.focus({ preventScroll: true });
    }
    function skillKey(request) { return request.all ? 'all' : (request.on ? 'add:' : 'remove:') + request.skill; }
    // Ask the host for one skill change. `record` false for an undo. One change per agent at a time.
    function askSkill(request, record = true) {
      const agent = agentsByName.get(request.agent);
      if (!skillAction || !agent || skillPending.has(agent.name)) return Promise.reject(Object.assign(new Error('busy'), { busy: true }));
      const before = skillsOf(agent).slice();
      skillPending.set(agent.name, skillKey(request)); skillNotes.delete(agent.name); redrawDetail();
      let answer;
      answer = call(skillAction, JSON.parse(JSON.stringify(request)));
      return answer.then(async result => {
        const reply = result && typeof result === 'object' ? result : {};
        if (!alive) return reply;
        skillPending.delete(agent.name);
        const after = Array.isArray(reply.skills) ? reply.skills.filter(name => typeof name === 'string') : null;
        if (after) skillOverride.set(agent.name, after);
        // Where it went and when it applies: the back end's own message, else what the command does.
        const notes = reply.changed === false ? [{ kind: 'done', text: 'No change needed.' }] : [{ kind: 'done', text: (agent.added === true ? 'Changed in ' + agent.name + '\'s agent file. ' : 'Changed in every preset that lists ' + agent.name + ' and in SKILLS.md. ') + (text(reply.message || '') || 'Applies after OpenCode restarts; running sessions keep their skills.') }];
        (Array.isArray(reply.warnings) ? reply.warnings : []).forEach(warning => notes.push({ kind: 'warning', text: text(warning) }));
        skillNotes.set(agent.name, notes);
        if (record && reply.changed !== false) { remember({ op: 'skill', agent: agent.name, request, before, after: after || before, rev: typeof reply.rev === 'string' ? reply.rev : '' }); keepSkillOrder(agent.name, request); }
        redrawDetail();
        if (pending) await pending; // a snapshot asked for before the change may not show it
        await refresh();
        return reply;
      }, error => {
        if (alive) {
          skillPending.delete(agent.name);
          skillNotes.set(agent.name, [{ kind: 'error', text: message(error, 'The skills could not be changed') }]);
          redrawDetail();
        }
        throw error;
      });
    }
    // Undo one skill change: the opposite request, or (after "every skill") a remove for each skill it lacked before.
    function undoSkill(last) {
      const { agent, request, before } = last, installed = (snapshot.skills || []).map(skill => skill.name);
      const requests = request.all ? (before.includes('*') ? [] : installed.filter(name => !before.includes(name)).map(skill => ({ agent, skill, on: false })))
        : request.on ? [{ agent, skill: request.skill, on: false }]
        : before.includes('*') ? [{ agent, all: true }] : [{ agent, skill: request.skill, on: true }];
      // The first request expects the rev the change produced; each after it, the rev the one before it wrote.
      requests.reduce((chain, next, index) => chain.then(() => askSkill(index ? next : withRev(next, last.rev), false)), Promise.resolve()).then(() => { if (alive && !before.includes('*')) { setSkillOrder(agent, before.slice()); redrawDetail(); } }, error => {
        if (!alive) return;
        const said = undoRefused(last, error);
        skillNotes.set(agent, [{ kind: 'error', text: said }]); redrawDetail(); announceLine(said);
      });
    }
    // ---- Undo after a refusal ----
    // Each step's undo expects the rev its own write produced (brought along this view's later writes), so it never
    // lands on something changed since, or on another thing that took the same id. Refused (stale, or with a reason),
    // the step is dropped, so older steps stay reachable, and the view says what could not be undone and why. With no
    // answer, a failed connection, or a change to the same thing still out, the step stays for another Ctrl/Cmd+Z.
    const UNDO_WHAT = { text: 'the path\'s instruction', name: 'the path\'s name', command: 'the path\'s command', add: 'adding the path', remove: 'removing the path',
      skill: 'the skill change', 'agent-remove': 'deleting the agent', 'agent-add': 'adding the agent', 'agent-rename': 'the rename', 'agent-text': 'the agent\'s instruction',
      skillfile: 'the change to the skill', 'skillfile-create': 'making the skill', 'team-add': 'making the group', 'team-members': 'the group\'s members',
      'team-text': 'the group\'s instruction', 'team-remove': 'removing the group' };
    const FLOW_STEPS = new Set(['text', 'name', 'command', 'add', 'remove']);
    function sentence(said) { said = text(said).trim(); return !said || /[.!?…]$/.test(said) ? said : said + '.'; }
    function keepStep(error) { return error?.noAnswer === true || error?.busy === true || error?.transport === true || error?.looking === true || error instanceof TypeError; }
    function undoSaid(last, error) {
      if (error?.busy === true) return 'Not undone yet: a change to it is still being made. Ctrl+Z tries again.';
      if (keepStep(error)) return 'Not undone: ' + sentence(message(error, 'agentgraph could not be reached')) + (error?.noAnswer === true ? '' : ' Ctrl+Z tries again.');
      const why = isStale(error) ? (error.unloaded === true ? 'it was changed somewhere else since, and the latest did not load within 15 seconds.' : 'it was changed somewhere else since. The view now shows the latest.') : sentence(message(error, 'it was refused'));
      return 'Could not undo ' + (UNDO_WHAT[last.op] || 'that change') + ': ' + why;
    }
    function undoRefused(last, error) { if (keepStep(error)) flowHistory.push(last); return undoSaid(last, error); }
    // ---- Agents, skill text and groups, written through actions.roster, actions.skillfile and actions.team ----
    // Every change is one request; its answer is followed by a fresh snapshot, and undo (Ctrl/Cmd+Z) sends the
    // opposite request. Refusals are shown beside what was asked, in the user's words kept where they typed them.
    function ask(fn, request) {
      return call(fn, JSON.parse(JSON.stringify(request))).then(result => result && typeof result === 'object' ? result : {});
    }
    // ---- No write from a stale view (contract n8 r4) ----
    // Every write that names an existing thing carries `expect`: the rev of it this view is showing (a text field keeps
    // the rev it was drawn with, so a change that arrived while the user typed is not overwritten). A snapshot without
    // rev (an older back end) sends none. A stale refusal (409) brings the view up to date before the refusal is
    // handled, is said plainly, and the user's typing stays where it was.
    const NOT_CONFIRMED = 'Not confirmed as sent. Look in the orchestrator\'s chat before you send it again.';
    const STALE_SAID = 'This was changed somewhere else since you opened it. The view now shows the latest; try again.';
    const EXPECTING = { flow: ['text', 'name', 'command', 'remove', 'prompt'], team: ['members', 'text', 'remove'], roster: ['text', 'rename', 'remove'], skillfile: ['write', 'delete'] };
    // A write, or the refresh after a stale refusal, that gets no answer in 15 s is given up: what was typed stays,
    // the queue for that thing goes on, and an answer that comes later is dropped (never drawn over newer state).
    const ANSWER_MS = 15000;
    const NO_ANSWER_SAID = 'agentgraph did not answer within 15 seconds, so the view stopped waiting. Try again.';
    const STALE_UNLOADED = 'This was changed somewhere else since you opened it, and the latest did not load within 15 seconds. Try again.';
    const clock = options.clock && typeof options.clock.setTimeout === 'function' && typeof options.clock.clearTimeout === 'function' ? options.clock
      : { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) };
    const ceilings = new Set();
    const noAnswer = () => Object.assign(new Error(NO_ANSWER_SAID), { noAnswer: true });
    function within(work, limit = ANSWER_MS) {
      return new Promise((resolve, reject) => {
        let done = false;
        const timer = clock.setTimeout(() => { if (done) return; done = true; ceilings.delete(timer); reject(noAnswer()); }, limit);
        ceilings.add(timer);
        const finish = fn => value => { if (done) return; done = true; ceilings.delete(timer); clock.clearTimeout(timer); fn(value); };
        Promise.resolve(work).then(finish(resolve), finish(reject));
      });
    }
    function isStale(error) { return !!error && typeof error === 'object' && (error.status === 409 || error.stale === true); }
    // A write's reply gives the thing's new rev; until a snapshot fetched after that reply is drawn, it is the one shown.
    let fetchesStarted = 0, renderedFetch = 0;
    const replyRevs = new Map(), writing = new Map();
    function revOf(kind, key) {
      const own = replyRevs.get(kind + ':' + key);
      if (own && renderedFetch <= own.seq) return own.rev;
      if (own) replyRevs.delete(kind + ':' + key);
      const list = kind === 'flow' ? snapshot?.structure?.flows : kind === 'team' ? snapshot?.structure?.teams : kind === 'skill' ? snapshot?.skills : null;
      const item = kind === 'agent' ? agentsByName.get(key) : Array.isArray(list) ? list.find(entry => entry && (kind === 'skill' ? entry.name : entry.id) === key) : null;
      return item && typeof item.rev === 'string' ? item.rev : '';
    }
    function withRev(request, rev) { return rev ? { ...request, expect: rev } : request; }
    // Revs this view's own accepted writes moved on from: a write that expected A and was answered with B means A
    // became B by this view's hand. A field drawn at A, a request queued expecting A, or an undo step that wrote A
    // then expects B (and on along the chain); anything changed by someone else breaks the chain and is refused.
    const ownMoves = new Map(), OWN_MOVES = 400;
    function follow(id, rev) {
      for (let hops = 0; rev && hops < 64 && ownMoves.has(id + '\n' + rev); hops++) rev = ownMoves.get(id + '\n' + rev);
      return rev;
    }
    function moved(id, from, to) {
      if (!id || !from || !to || from === to) return;
      ownMoves.set(id + '\n' + from, to);
      if (ownMoves.size > OWN_MOVES) ownMoves.delete(ownMoves.keys().next().value);
    }
    // A rename carries the agent's revs over to its new name.
    function renamedRevs(from, to) {
      Array.from(ownMoves).forEach(([key, rev]) => { if (key.startsWith('agent:' + from + '\n')) ownMoves.set('agent:' + to + key.slice(('agent:' + from).length), rev); });
    }
    // What a write names: [kind, key], or ['', ''] for an add, a read or a restore.
    function thingOf(fn, request) {
      if (!request || typeof request !== 'object') return ['', ''];
      const op = request.op;
      return fn === flowAction && EXPECTING.flow.includes(op) ? ['flow', request.id]
        : fn === teamAction && EXPECTING.team.includes(op) ? ['team', request.id]
        : fn === rosterAction && EXPECTING.roster.includes(op) ? ['agent', request.name]
        : fn === skillfileAction && EXPECTING.skillfile.includes(op) ? ['skill', request.id]
        : fn === skillAction && typeof request.agent === 'string' ? ['agent', request.agent]
        : fn === runAction && typeof request.flow === 'string' ? ['flow', request.flow] : ['', ''];
    }
    // The request as sent: `expect` from what is shown, unless the caller gave the rev its field was drawn with (or an
    // undo step the rev its write produced); either way brought along this view's own writes since.
    function stamped(fn, request) {
      const [kind, key] = thingOf(fn, request);
      if (!kind) return request;
      return 'expect' in request ? { ...request, expect: follow(kind + ':' + key, request.expect) } : withRev(request, follow(kind + ':' + key, revOf(kind, key)));
    }
    // The rev a reply gives the thing it changed (an agent's under its new name after a rename).
    function replyRev(kind, request, result) {
      const rev = kind === 'flow' ? result?.flow?.rev : kind === 'team' ? result?.team?.rev : kind === 'skill' || kind === 'agent' ? result?.rev : undefined;
      return typeof rev === 'string' ? rev : '';
    }
    // Writes to one thing go one after another, each expecting what the one before it wrote (its reply's rev).
    // A write sent before reset() is never answered as far as the view goes: its reply and its refusal are dropped.
    const UNHEARD = () => new Promise(() => {});
    function call(fn, request) {
      const looking = fn === filesAction ? null : orbitWriteRefused(request); if (looking) return looking; // the files are only read: 3D allows them
      const [kind, key] = thingOf(fn, request), id = kind ? kind + ':' + key : '', before = id ? writing.get(id) : null, born = generation;
      const send = () => {
        if (born !== generation) return UNHEARD();
        let answer, sent = request;
        try { sent = stamped(fn, request); answer = within(fn(sent)); } catch (error) { answer = Promise.reject(error); }
        return answer.then(result => {
          if (born !== generation) return UNHEARD();
          const rev = replyRev(kind, request, result), renamed = kind === 'agent' && request.op === 'rename' && typeof request.to === 'string' ? request.to : '';
          const now = renamed ? 'agent:' + renamed : id;
          if (renamed) renamedRevs(key, renamed);
          if (id && rev) { replyRevs.set(now, { rev, seq: fetchesStarted }); moved(now, sent.expect, rev); }
          return result;
        }, error => born !== generation ? UNHEARD() : Promise.reject(error));
      };
      const answer = before ? before.then(send, send) : send();
      if (id) { const settled = answer.then(() => {}, () => {}); writing.set(id, settled); settled.then(() => { if (writing.get(id) === settled) writing.delete(id); }); }
      return answer.catch(async error => {
        if (isStale(error) && alive) {
          try { await within(afterChange()); } catch (failed) { if (failed?.noAnswer) { try { error.unloaded = true; } catch (_) { /* a frozen error is said as stale */ } } }
        }
        throw error;
      });
    }
    // A stale refusal or no answer: what was typed is kept (the details may be drawn again).
    function keepsTyping(error) { return isStale(error) || error?.noAnswer === true || error?.looking === true; }
    // After a stale refusal: the field the user typed in (drawn again or not) holds their text and the latest rev.
    function keepTyped(old, selector, value, rev) {
      const field = old?.isConnected ? old : detailScroll.querySelector(selector);
      if (!field) return null;
      // The box the user typed in still holds their newest typing; one drawn again gets it, unless the user has typed in
      // that one since (it differs from what it was drawn with): then its own is newer and stays. (No box: what was sent.)
      const typed = !old ? value : old.isConnected || field.value === field.dataset.saved ? old.value : field.value;
      if (field !== old && field.value !== typed) field.value = typed;
      if (rev) field.dataset.rev = rev; else delete field.dataset.rev;
      return field;
    }
    async function afterChange() { if (!alive) return; if (pending) await pending; await refresh(); }
    function rosterInfo() {
      const value = snapshot?.roster && typeof snapshot.roster === 'object' ? snapshot.roster : {};
      return { editable: value.editable === true, why: text(value.why || ''), models: Array.isArray(value.models) ? value.models.filter(model => typeof model === 'string' && model) : [] };
    }
    function canAddAgent() { return !!rosterAction && rosterInfo().editable; }
    // Whether Delete can turn an agent off, and why not. The orchestrator, the council and its seats never go.
    function removableOf(name) {
      const agent = agentsByName.get(name);
      if (!rosterAction || !agent || !shownAgents.has(name)) return { ok: false, why: '' };
      const fixed = name === hubName || agent.group === 'hub' ? 'The orchestrator cannot be deleted.' : isSeatAgent(agent) ? 'A council seat cannot be deleted.' : visibleAgents.some(other => other.parent === name) ? 'The council cannot be deleted.' : '';
      const value = agent.removable, own = value && typeof value === 'object' ? value : null;
      const said = text((own && (own.why || own.reason)) || agent.removable_reason || agent.removable_why || '');
      const ok = !fixed && rosterInfo().editable && (own ? own.ok === true || own.removable === true || own.value === true : value === true);
      return { ok, why: ok ? '' : said || fixed || (!rosterInfo().editable ? rosterInfo().why : '') || 'This agent cannot be deleted here.' };
    }
    function installedSkill(id) { return (snapshot?.skills || []).find(skill => skill && skill.name === id) || null; }
    function forceDetail() { detailSignature = ''; renderDetail(true); }
    function setNotes(name, kind, said) { agentNotes.set(name, [{ kind, text: said }]); }
    function undoFailed(last, error, name = hubName) { if (!alive) return; refuseFlow(name, undoRefused(last, error)); }
    // Delete an agent: one request also takes its flows and groups; undo puts all of it back from the record.
    function removeAgent(name) {
      if (formBusy || !removableOf(name).ok) return;
      formBusy = true; agentNotes.delete(name);
      const added = agentsByName.get(name)?.added === true, open = selected?.type === 'agent' && selected.key === name;
      ask(rosterAction, { op: 'remove', name }).then(async reply => {
        formBusy = false;
        if (!alive) return;
        remember({ op: 'agent-remove', name, record: reply.record });
        if (trail.includes(name) && !trailPending) dropTrail();
        // When it applies, as the back end says: at once for an added agent, after a restart for a default one.
        const when = text(reply.message || '') || (added ? '' : 'Applies after OpenCode restarts.');
        announceLine(name + ' deleted. ' + when);
        if (open) {
          if (hubName && agentsByName.has(hubName)) { setNotes(hubName, 'done', name + ' deleted.' + (when ? ' ' + when : '') + ' Ctrl+Z puts it back.'); select('agent', hubName, nodes.get(hubName)); }
          else closeDetails();
        }
        keepFocus();
        await afterChange();
      }, error => {
        formBusy = false;
        if (!alive) return;
        // The agent stays; its details say why.
        setNotes(name, 'error', message(error, 'The agent could not be deleted'));
        if (selected?.type === 'agent' && selected.key === name) forceDetail(); else select('agent', name, nodes.get(name));
      });
    }
    function eligibleMembers(lead, taken = []) { return visibleAgents.map(agent => agent.name).filter(name => name !== lead && ordinaryAgent(name) && !taken.includes(name)).sort(); }
    function formError(form, said) {
      const line = form.querySelector('[data-form-error]');
      if (line) { line.textContent = said; line.hidden = !said; }
    }
    // Skill text: read when opened; Save writes it (refused when the file changed underneath, the user's text kept).
    // Text typed and not saved outlives the details (Escape, a click away): opened again, the skill shows it, and a
    // save of it still expects the rev it was typed against.
    const skillDrafts = new Map();
    function openSkill(id, from, origin) {
      if (!skillfileAction) return;
      const view = { id, from, state: 'loading', text: '', description: '', draft: null, error: '', note: '' };
      skillView = view;
      select('skill', id, origin);
      ask(skillfileAction, { op: 'read', id }).then(reply => {
        if (!alive || skillView !== view) return;
        Object.assign(view, { state: 'ready', text: text(reply.text), description: text(reply.description ?? installedSkill(id)?.description ?? ''), rev: typeof reply.rev === 'string' ? reply.rev : revOf('skill', id) });
        const kept = skillDrafts.get(id);
        if (kept && kept.draft !== view.text) Object.assign(view, { draft: kept.draft, rev: kept.rev || view.rev }); else skillDrafts.delete(id);
        if (selected?.type === 'skill') forceDetail();
      }, error => {
        if (!alive || skillView !== view) return;
        Object.assign(view, { state: 'error', error: message(error, 'The skill could not be read') });
        if (selected?.type === 'skill') forceDetail();
      });
    }
    // After a skill save, create or delete the details are drawn again; focus goes back to the control used (or the
    // skill's row), never to the close button, unless the user has since put it somewhere else.
    // A details section's heading without its count ("Skills · 2" is "Skills").
    function headingOf(section) { return (section?.querySelector('h3')?.textContent || '').replace(/\s*·\s*\d+$/, ''); }
    const SKILL_CONTROLS = ['skillSave', 'skillCancel', 'skillDelete', 'skillText', 'skillOpen', 'skillNew'];
    function refocusDetail(target) {
      const now = document.activeElement;
      if (now && now !== document.body && now !== close && now.isConnected) return;
      const node = typeof target === 'function' ? target() : detailScroll.querySelector(target);
      node?.focus({ preventScroll: true });
    }
    function skillRowControl(id) {
      const row = Array.from(detailScroll.querySelectorAll('.ag-skill-row')).find(item => item.dataset.skill === id);
      return row?.querySelector('button:not([disabled])') || null;
    }
    function skillEditable(id) { return !!skillfileAction && installedSkill(id)?.editable === true; }
    function saveSkill() {
      const view = skillView, box = detailScroll.querySelector('[data-skill-text]');
      if (!view || !box || formBusy || !skillEditable(view.id)) return;
      const value = box.value, before = view.text;
      if (value === before) return;
      const used = document.activeElement === box ? '[data-skill-text]' : '[data-skill-save]';
      formBusy = true; view.error = ''; view.note = 'Saving'; forceDetail(); refocusDetail(used);
      ask(skillfileAction, withRev({ op: 'write', id: view.id, text: value }, view.rev || revOf('skill', view.id))).then(async reply => {
        formBusy = false;
        if (!alive) return;
        remember({ op: 'skillfile', id: view.id, undo: reply.record ? { op: 'restore', record: reply.record } : { op: 'write', id: view.id, text: before }, rev: typeof reply.rev === 'string' ? reply.rev : '' });
        Object.assign(view, { text: value, draft: null, note: 'Saved', rev: typeof reply.rev === 'string' ? reply.rev : '' });
        if (skillDrafts.get(view.id)?.draft === value) skillDrafts.delete(view.id);
        if (skillView === view) { forceDetail(); refocusDetail(used); }
        await afterChange();
        if (skillView === view) refocusDetail(used);
      }, error => {
        formBusy = false;
        if (!alive) return;
        // Refused (the file changed underneath, or read-only): the message, and the user's text still in the box.
        Object.assign(view, { draft: value, note: '', error: message(error, 'Not saved') });
        if (isStale(error)) { view.rev = revOf('skill', view.id); if (skillDrafts.has(view.id)) skillDrafts.set(view.id, { draft: value, rev: view.rev }); }
        if (skillView === view) { forceDetail(); refocusDetail(used); }
      });
    }
    function deleteSkill() {
      const view = skillView;
      if (!view || formBusy || !skillEditable(view.id)) return;
      formBusy = true; view.error = ''; forceDetail(); refocusDetail('[data-skill-delete]');
      // Deleted from an agent's details: focus goes to that agent's skill list, where the skill was offered.
      const skillsPlace = () => Array.from(detailScroll.querySelectorAll('.ag-detail-section')).find(item => /^Skills/.test(item.querySelector('h3')?.textContent || ''))?.querySelector('button:not([disabled]), summary') || null;
      ask(skillfileAction, { op: 'delete', id: view.id }).then(async reply => {
        formBusy = false;
        if (!alive) return;
        remember({ op: 'skillfile', id: view.id, undo: { op: 'restore', record: reply.record } });
        const back = skillView === view && view.from && agentsByName.has(view.from);
        if (skillView === view) { skillView = null; if (back) { select('agent', view.from, nodes.get(view.from)); skillsPlace()?.focus({ preventScroll: true }); } else closeDetails(); }
        await afterChange();
        if (back && selected?.type === 'agent' && selected.key === view.from) refocusDetail(skillsPlace);
      }, error => {
        formBusy = false;
        if (!alive) return;
        view.error = message(error, 'The skill could not be deleted');
        if (skillView === view) { forceDetail(); refocusDetail('[data-skill-delete]'); }
      });
    }
    // A new skill, made and given to this agent in one request.
    function submitSkill(form, agentName) {
      if (formBusy || !skillfileAction) return;
      const id = form.querySelector('[data-new="id"]').value.trim(), description = form.querySelector('[data-new="description"]').value.trim(), body = form.querySelector('[data-new="text"]').value;
      if (!id) { formError(form, 'An id is needed.'); return; }
      formBusy = true; formError(form, ''); form.dataset.pending = 'true';
      ask(skillfileAction, { op: 'create', id, description, text: body, assign: agentName }).then(async reply => {
        formBusy = false; delete form.dataset.pending;
        if (!alive) return;
        remember({ op: 'skillfile-create', id, agent: agentName });
        // Where it went is the view's to say, when it applies the back end's.
        skillNotes.set(agentName, [{ kind: 'done', text: 'Made ' + id + ' and gave it to ' + agentName + '. ' + (text(reply.message || '') || 'Applies after OpenCode restarts.') }]);
        await afterChange();
        // Focus goes to the new skill's row in the agent's list.
        if (agentsByName.has(agentName)) { select('agent', agentName, nodes.get(agentName)); skillRowControl(id)?.focus({ preventScroll: true }); }
      }, error => {
        formBusy = false; delete form.dataset.pending;
        if (alive) formError(form, message(error, 'The skill could not be made'));
      });
    }
    // Groups: one request per change, followed by a fresh snapshot; the lead's details show what went wrong.
    function askTeam(request, lead, done) {
      if (!teamAction || formBusy) return Promise.resolve(null);
      formBusy = true; agentNotes.delete(lead);
      return ask(teamAction, request).then(async reply => {
        formBusy = false;
        if (!alive) return reply;
        done(reply);
        await afterChange();
        return reply;
      }, error => {
        formBusy = false;
        if (!alive) return null;
        setNotes(lead, 'error', message(error, 'The group could not be changed'));
        if (selected?.type === 'agent' && selected.key === lead) forceDetail(); else if (agentsByName.has(lead)) select('agent', lead, nodes.get(lead));
        return null;
      });
    }
    function createTeam(lead, members) {
      askTeam({ op: 'add', lead, members }, lead, reply => { teamDraft = null; if (reply.team?.id) remember({ op: 'team-add', id: reply.team.id, rev: replyRev('team', null, reply) }); }).then(reply => {
        if (!alive || !reply?.team?.id || !agentsByName.has(lead)) return;
        // A group just made opens its lead's details with the instruction focused and its made-up text selected.
        select('agent', lead, nodes.get(lead));
        const box = detailScroll.querySelector('[data-team-text]');
        if (box && !box.readOnly) { box.focus({ preventScroll: true }); box.select(); box.scrollIntoView({ block: 'nearest' }); }
      });
    }
    // A group's members as its last answer gave them, until a snapshot fetched after that answer is drawn: a change
    // made before the refresh builds on them, never on the older snapshot's list (which would put a member back).
    const teamOverride = new Map();
    function noteMembers(id, reply) {
      const members = reply?.team?.members;
      if (Array.isArray(members)) teamOverride.set(text(reply.team.id || id), { members: members.filter(name => typeof name === 'string'), seq: fetchesStarted });
    }
    function membersOf(team) {
      const own = teamOverride.get(team.id);
      if (own && renderedFetch <= own.seq) return own.members.slice();
      if (own) teamOverride.delete(team.id);
      return team.members.slice();
    }
    function setMembers(team, members) {
      const before = membersOf(team);
      if (!members.length) { removeTeam(team); return; }
      askTeam({ op: 'members', id: team.id, members }, team.lead, reply => { noteMembers(team.id, reply); remember({ op: 'team-members', id: team.id, before, after: members.slice(), rev: replyRev('team', null, reply) }); });
    }
    function removeMember(key) { const view = teamLines.get(key), team = view && teamById(view.team.id); if (team) setMembers(team, membersOf(team).filter(name => name !== view.member)); }
    function removeTeam(team) {
      const box = detailScroll.querySelector('[data-team-text]'), words = box && box.dataset.teamText === team.id && !box.readOnly ? box.dataset.saved : team.text;
      askTeam({ op: 'remove', id: team.id }, team.lead, () => remember({ op: 'team-remove', id: team.id, lead: team.lead, members: membersOf(team), text: words }));
    }
    function setTeamState(kind, said) {
      const state = detailScroll.querySelector('[data-team-state]');
      if (!state) return;
      state.dataset.teamState = kind; state.textContent = said || { saved: 'Saved', unsaved: 'Saving', saving: 'Saving' }[kind]; state.title = state.textContent;
    }
    // The instruction is saved as a flow's is (saveTyped); blank makes it again.
    function saveTeamText(box, explicit = false) {
      const id = box.dataset.teamText;
      if (!teamAction || !teamById(id)) return;
      saveTyped(box, explicit, {
        key: 'team:' + id, selector: '[data-team-text="' + CSS.escape(id) + '"]', state: setTeamState, limit: overLimit, shown: () => revOf('team', id),
        send: (value, rev, answered) => ask(teamAction, withRev({ op: 'text', id, text: value }, rev)).then(async reply => { if (!alive) return reply; answered(reply); await afterChange(); return reply; }),
        savedOf: (reply, value) => typeof reply.team?.text === 'string' ? reply.team.text : value, revOf: reply => replyRev('team', null, reply),
        latest: () => ({ text: teamById(id)?.text, rev: revOf('team', id) }),
        step: (before, after, rev) => ({ op: 'team-text', id, before, after, rev })
      });
    }
    // Undo for the three back ends: the opposite request.
    function undoOther(last) {
      const done = () => afterChange();
      switch (last.op) {
        case 'agent-remove': ask(rosterAction, { op: 'restore', record: last.record }).then(done, error => undoFailed(last, error)); return true;
        case 'agent-add': ask(rosterAction, withRev({ op: 'remove', name: last.name }, last.rev)).then(() => {
          if (last.layout) { const now = copyMoves(last.layout); if (now[last.name] && !last.before[last.name]) { delete now[last.name]; if (Object.keys(now).length) moves[last.layout] = now; else delete moves[last.layout]; saveMoves(); } }
          if (selected?.type === 'agent' && selected.key === last.name) closeDetails();
          return done();
        }, error => undoFailed(last, error, last.name)); return true;
        // The rename's record gives the old name back byte for byte (refused, nothing changed, when anything it wrote
        // was changed since or the old name now belongs to another agent).
        case 'agent-rename': ask(rosterAction, { op: 'restore', record: last.record }).then(() => {
          if (!alive) return;
          movePlace(last.to, last.from);
          if (selected?.type === 'agent' && selected.key === last.to) { agentNotes.delete(last.to); setNotes(last.from, 'done', 'Renamed ' + last.to + ' back to ' + last.from + '.'); }
          return done().then(() => { if (alive && selected?.type === 'agent' && selected.key === last.to && agentsByName.has(last.from)) select('agent', last.from, nodes.get(last.from)); });
        }, error => undoFailed(last, error, agentsByName.has(last.to) ? last.to : last.from)); return true;
        case 'skillfile': ask(skillfileAction, last.undo.op === 'write' ? withRev(last.undo, last.rev) : last.undo).then(() => { if (skillView?.id === last.id) { skillView = null; if (selected?.type === 'skill') closeDetails(); } return done(); }, error => undoFailed(last, error)); return true;
        case 'skillfile-create':
          (skillAction ? askSkill({ agent: last.agent, skill: last.id, on: false }, false) : Promise.resolve())
            .then(() => ask(skillfileAction, { op: 'delete', id: last.id })).then(done, error => undoFailed(last, error, last.agent));
          return true;
        case 'team-add': ask(teamAction, withRev({ op: 'remove', id: last.id }, last.rev)).then(done, error => undoFailed(last, error)); return true;
        case 'team-members': ask(teamAction, withRev({ op: 'members', id: last.id, members: last.before }, last.rev)).then(reply => { noteMembers(last.id, reply); return done(); }, error => undoFailed(last, error)); return true;
        case 'team-text': ask(teamAction, withRev({ op: 'text', id: last.id, text: last.before }, last.rev)).then(done, error => undoFailed(last, error)); return true;
        case 'agent-text': ask(rosterAction, withRev({ op: 'text', name: last.name, text: last.before }, last.rev)).then(reply => {
          if (!alive) return;
          const view = agentTexts.get(last.name);
          if (view?.state === 'ready') Object.assign(view, { text: typeof reply.text === 'string' ? reply.text : last.before, rev: typeof reply.rev === 'string' ? reply.rev : view.rev });
          if (selected?.type === 'agent' && selected.key === last.name) forceDetail();
          return done();
        }, error => undoFailed(last, error, agentsByName.has(last.name) ? last.name : hubName)); return true;
        case 'team-remove':
          ask(teamAction, { op: 'add', lead: last.lead, members: last.members, text: last.text }).then(reply => {
            // A group put back may get a new id: later steps that name it follow it.
            if (reply.team?.id) flowHistory.forEach(entry => { if (entry.op?.startsWith('team-') && entry.id === last.id) entry.id = reply.team.id; });
            return done();
          }, error => undoFailed(last, error, last.lead));
          return true;
        case 'output': return undoOutput(last);
        default: return false;
      }
    }
    // ---- A step's output opened, edited and saved (contract n110/n111, through actions.output) ----
    // In an agent's details, under the task being shown, its steps that have outputs: each output's name and size (one
    // that cannot be edited says why, and offers nothing to open). Opening one reads its text ({ op: "read" }) into a
    // monospace box that scrolls inside the sheet. Save (or Ctrl/Cmd+Enter) writes it as the output's next revision
    // ({ op: "write", text, expect }) by the path-text rules (saveTyped, always explicit): a stale refusal keeps the
    // typing and sends nothing until the user saves again, no answer in 15 s is given up and a late answer dropped.
    // The answer names the later steps that now need a rerun (the view never starts one). Undo (Ctrl/Cmd+Z) sends
    // { op: "restore", record }: one step. What was typed and not saved outlives the details (outputViews).
    // Hooks elsewhere: outputsSection and outputHeld (renderDetail), undoOutput (undoOther), a null step (remember).
    const outputAction = action('output');
    const OUTPUT_BYTES = 262144;
    const outputViews = new Map(), diffViews = new Map();
    let outputOpen = '';
    UNDO_WHAT.output = 'the edit of the step\'s output';
    function outputKey(task, node, artifact) { return JSON.stringify([task, node, artifact]); }
    function outputEntry(task, node, artifact) {
      if (snapshot?.graph?.task !== task) return null;
      return (stepsById.get(node)?.artifacts || []).find(item => item && typeof item === 'object' && item.id === artifact) || null;
    }
    function outputSize(size) {
      const n = Number(size);
      if (size == null || !Number.isFinite(n)) return 'no file';
      return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
    }
    function outputLimit(value) { const bytes = new TextEncoder().encode(value).length; return bytes > OUTPUT_BYTES ? 'Too long: ' + bytes.toLocaleString('en-US') + ' of ' + OUTPUT_BYTES.toLocaleString('en-US') + ' bytes' : ''; }
    // A step by name: its id and the agent that ran it.
    function outputStepName(step) { return text(step?.id) + (step?.agent ? ' (' + text(step.agent) + ')' : ''); }
    function outputSteps(agent) { return stepsFor(agent).filter(step => Array.isArray(step.artifacts) && step.artifacts.some(item => item && typeof item === 'object' && typeof item.id === 'string' && item.id)); }
    function outputsSection(agent) {
      const task = snapshot?.graph?.task;
      if (!outputAction || typeof task !== 'string' || !task || !outputSteps(agent).length) return;
      const holder = section(detailScroll, 'Outputs in ' + task); holder.classList.add('ag-output-section'); holder.dataset.outputSection = agent.name;
      fillOutputs(holder, agent, task);
    }
    function fillOutputs(holder, agent, task) {
      appendList(holder, outputSteps(agent), step => {
        const group = el('div', 'ag-output-step'); group.dataset.outputStep = text(step.id);
        const name = el('p', 'ag-output-step-name', outputStepName(step)); if (step.goal) name.title = text(step.goal);
        group.append(name);
        step.artifacts.filter(item => item && typeof item === 'object' && typeof item.id === 'string' && item.id).forEach(item => {
          const key = outputKey(task, step.id, item.id), row = el('div', 'ag-output-row'), size = outputSize(item.size) + (item.revision != null ? ' · r' + text(item.revision) : '');
          row.dataset.outputRow = key;
          if (item.editable === true) {
            const open = el('button', 'ag-family-link ag-output-open', text(item.id)); open.type = 'button'; open.dataset.outputOpen = key;
            open.setAttribute('aria-expanded', String(outputOpen === key)); open.setAttribute('aria-label', 'Open ' + text(item.id) + ' from ' + text(step.id));
            row.append(open, el('span', 'ag-output-size', size));
          } else {
            row.append(el('span', 'ag-output-name', text(item.id)), el('span', 'ag-output-size', size));
            row.append(el('p', 'ag-form-reason ag-output-why', text(item.why) || 'This output cannot be opened here.'));
          }
          // From revision 2 on, the change from the revision before (a read: { op: "diff" }) is one press away, shown right here.
          // A diff read for an older revision is dropped: the revision has moved on.
          if (diffViews.get(key) && diffViews.get(key).revision !== item.revision) diffViews.delete(key);
          if (Number(item.revision) > 1) {
            const shown = diffViews.has(key), toggle = el('button', 'ag-text-button ag-output-diff-button', 'Diff r' + (Number(item.revision) - 1) + '→r' + Number(item.revision));
            toggle.type = 'button'; toggle.dataset.outputDiff = key; toggle.setAttribute('aria-expanded', String(shown));
            toggle.setAttribute('aria-label', 'Show what changed in ' + text(item.id) + ' from revision ' + (Number(item.revision) - 1) + ' to ' + Number(item.revision));
            row.append(toggle);
          }
          group.append(row);
          if (diffViews.has(key)) outputDiff(group, key);
          if (item.editable === true && outputOpen === key) outputEditor(group, key, text(step.id), text(item.id));
        });
        holder.append(group);
      });
    }
    // The revision diff as the back end gives it: { has_diff, revision, previous_revision, lines: [{ kind, text }], added, removed,
    // truncated }. Turned into the unified text the diff box already draws (a sign for each line, never colour alone).
    const DIFF_SIGNS = { add: '+', added: '+', '+': '+', del: '-', delete: '-', deleted: '-', remove: '-', removed: '-', '-': '-' };
    function revisionDiffText(lines) {
      return (Array.isArray(lines) ? lines : []).filter(line => line && typeof line === 'object').map(line => {
        const kind = text(line.kind).toLowerCase(), body = text(line.text);
        return kind === 'hunk' || kind === '@@' ? (body.startsWith('@@') ? body : '@@ ' + body + ' @@') : (DIFF_SIGNS[kind] || ' ') + body;
      }).join('\n');
    }
    function outputDiff(parent, key) {
      const view = diffViews.get(key), item = el('div', 'ag-output-diff'); item.dataset.outputDiffView = key;
      if (!view || view.state === 'loading') item.append(el('p', 'ag-form-reason', 'Loading'));
      else if (view.state === 'error') { const line = el('p', 'ag-form-error', view.error); line.setAttribute('role', 'alert'); item.append(line); }
      else {
        const reply = view.reply, added = countOf(reply.added), removed = countOf(reply.removed), head = el('p', 'ag-diff-head');
        const from = reply.previous_revision != null ? 'r' + text(reply.previous_revision) : '', to = reply.revision != null ? 'r' + text(reply.revision) : '';
        const shownLines = (Array.isArray(reply.lines) ? reply.lines : []).filter(line => line && typeof line === 'object');
        if (reply.has_diff === false) item.append(el('p', 'ag-form-reason ag-diff-same', from ? 'Revision ' + from + ' is not on disk.' : 'Earlier revision is not on disk.'));
        else if (!shownLines.length) item.append(el('p', 'ag-form-reason ag-diff-same', 'No difference between revisions.'));
        else {
          head.append(el('span', 'ag-diff-revs', from && to ? from + ' → ' + to : 'Changes'), el('span', 'ag-diff-count ag-diff-count-add', '+' + added), el('span', 'ag-diff-count ag-diff-count-del', '−' + removed));
          head.setAttribute('aria-label', added + ' added, ' + removed + ' removed');
          // Unified (the default) or Split: Split only where the drawer is wide enough for two columns; narrower it is Unified, whatever was chosen.
          const wide = splitRoom(), chosen = diffModes.get(key) || 'unified', layout = chosen === 'split' && wide ? 'split' : 'unified';
          head.append(diffModeBar(key, chosen, wide)); item.dataset.diffLayout = layout;
          const entry = (() => { try { const [task, node, artifact] = JSON.parse(key); return outputEntry(task, node, artifact); } catch (_) { return null; } })();
          item.append(head, diffBox({ diff: revisionDiffText(reply.lines), path: 'the output', lang: synLang(entry?.path) || synLang(entry?.id) || synLang(reply.path) }, layout));
          if (reply.truncated === true) item.append(el('p', 'ag-form-reason ag-diff-cut', 'The diff is cut short.'));
        }
      }
      parent.append(item);
    }
    // Press once to read the diff, again to hide it. A failure is said in place; pressing again tries again.
    function toggleOutputDiff(key) {
      if (diffViews.has(key)) { diffViews.delete(key); refillOutputs(); return; }
      if (!outputAction) return;
      const [task, node, artifact] = JSON.parse(key), view = { state: 'loading', reply: null, error: '', revision: outputEntry(task, node, artifact)?.revision };
      diffViews.set(key, view);
      ask(outputAction, { op: 'diff', task, node, artifact }).then(reply => {
        if (!alive || diffViews.get(key) !== view) return;
        if (!reply || typeof reply !== 'object') throw new Error('empty');
        Object.assign(view, { state: 'ready', reply });
        refillOutputs();
      }).catch(error => {
        if (!alive || diffViews.get(key) !== view) return;
        Object.assign(view, { state: 'error', error: message(error, 'The change could not be read') });
        refillOutputs();
      });
      refillOutputs();
    }
    function outputEditor(parent, key, node, artifact) {
      const view = outputViews.get(key), item = el('div', 'ag-output-editor'); item.dataset.outputEditor = key;
      if (!view || view.state === 'loading') item.append(el('p', 'ag-form-reason', 'Loading'));
      else if (view.state === 'error') { const line = el('p', 'ag-form-error', view.error); line.setAttribute('role', 'alert'); item.append(line); }
      else {
        const box = el('textarea', 'ag-route-text ag-output-text');
        box.value = view.draft ?? view.text; box.dataset.outputText = key; box.dataset.outputAgent = selected?.key || ''; box.dataset.saved = view.text; if (view.rev) box.dataset.rev = view.rev;
        // Opened again while a save of it is out: saving too, so a Save here waits for that answer and its rev.
        if (view.out?.dataset.saving === 'true') box.dataset.saving = 'true';
        box.rows = 12; box.spellcheck = false; box.setAttribute('aria-label', 'Text of ' + artifact + ' from ' + node); box.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
        const row = el('div', 'ag-route-actions'), state = el('p', 'ag-route-state', view.note || (view.draft != null ? 'Changed' : 'Saved')), save = el('button', 'ag-text-button ag-btn-primary', 'Save');
        state.dataset.outputState = view.noteKind || (view.draft != null ? 'unsaved' : 'saved'); state.setAttribute('aria-live', 'polite');
        save.type = 'button'; save.dataset.outputSave = key; save.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
        row.append(state, save); item.append(box, row);
        if (view.result) item.append(outputResult(view.result));
      }
      parent.append(item);
    }
    // What a save (or its undo) did: the revision saved, and by name the later steps that now need a rerun.
    function outputResult(result) {
      const item = el('div', 'ag-output-result'); item.dataset.outputResult = ''; item.setAttribute('role', 'status');
      const revision = result.revision != null ? ' revision ' + text(result.revision) : '';
      if (result.restored) { item.append(el('p', 'ag-output-saved', 'Put back' + revision + '.')); return item; }
      item.append(el('p', 'ag-output-saved', result.changed === false ? 'Nothing changed: the text was the same.' : 'Saved as' + (revision || ' a new revision') + '.'));
      if (!result.stale.length) { item.append(el('p', 'ag-output-rerun', 'No later step reads it.')); return item; }
      item.append(el('p', 'ag-output-rerun', 'These steps read the older revision and now need a rerun (nothing was run):'));
      const list = el('ul', 'ag-output-stale');
      appendList(item, result.stale, step => { const line = el('li', '', outputStepName(step)); line.dataset.outputStale = text(step?.id); if (step?.goal) line.title = text(step.goal); list.append(line); });
      item.append(list);
      return item;
    }
    function showOutputResult(key) {
      const editor = detailScroll.querySelector('[data-output-editor="' + CSS.escape(key) + '"]'), view = outputViews.get(key);
      if (!editor || !view?.result) return;
      editor.querySelector('[data-output-result]')?.remove();
      editor.append(outputResult(view.result));
    }
    function setOutputState(key, kind, said) {
      const view = outputViews.get(key), words = said || { saved: 'Saved', unsaved: 'Changed', saving: 'Saving' }[kind] || '';
      if (view) Object.assign(view, { note: words, noteKind: kind });
      const state = detailScroll.querySelector('[data-output-editor="' + CSS.escape(key) + '"] [data-output-state]');
      if (!state) return;
      state.dataset.outputState = kind; state.textContent = words; state.title = words;
    }
    // Redraw the outputs in place (the rest of the details is left alone); focus goes back to the control that had it.
    function refillOutputs() {
      const holder = detailScroll.querySelector('[data-output-section]'), agent = selected?.type === 'agent' ? agentsByName.get(selected.key) : null, task = snapshot?.graph?.task;
      if (!holder || !agent || holder.dataset.outputSection !== agent.name || typeof task !== 'string') return;
      const focused = holder.contains(document.activeElement) ? document.activeElement : null;
      const again = focused?.dataset.diffMode !== undefined ? '[data-diff-key="' + CSS.escape(focused.dataset.diffKey) + '"][data-diff-mode="' + focused.dataset.diffMode + '"]' : focused?.dataset.outputDiff !== undefined ? '[data-output-diff="' + CSS.escape(focused.dataset.outputDiff) + '"]' : focused?.dataset.outputOpen !== undefined ? '[data-output-open="' + CSS.escape(focused.dataset.outputOpen) + '"]' : focused?.dataset.outputSave !== undefined ? '[data-output-save="' + CSS.escape(focused.dataset.outputSave) + '"]' : '';
      holder.replaceChildren(holder.querySelector('h3') || el('h3', '', 'Outputs in ' + task));
      fillOutputs(holder, agent, task);
      if (again) holder.querySelector(again)?.focus({ preventScroll: true });
    }
    // Open (read again, unless it holds typing not saved) or close an output; one is open at a time.
    function toggleOutput(key) {
      if (outputOpen === key) { outputOpen = ''; refillOutputs(); return; }
      const [task, node, artifact] = JSON.parse(key), entry = outputEntry(task, node, artifact);
      if (!outputAction || entry?.editable !== true) return;
      outputOpen = key;
      const old = outputViews.get(key);
      if (!(old?.state === 'ready' && old.draft != null)) {
        const view = { state: 'loading', text: '', rev: '', draft: null, note: '', noteKind: '', result: old?.result || null };
        outputViews.set(key, view);
        ask(outputAction, { op: 'read', task, node, artifact }).then(reply => {
          if (!alive || outputViews.get(key) !== view) return;
          Object.assign(view, { state: 'ready', text: text(reply.text ?? ''), rev: typeof reply.rev === 'string' ? reply.rev : text(outputEntry(task, node, artifact)?.rev || '') });
          refillOutputs();
        }, error => {
          if (!alive || outputViews.get(key) !== view) return;
          Object.assign(view, { state: 'error', error: message(error, 'The output could not be read') });
          refillOutputs();
        });
      }
      refillOutputs();
    }
    // The box being typed in (or holding typing not saved) is not rebuilt under the user's hands.
    function outputHeld() {
      const box = selected?.type === 'agent' ? detailScroll.querySelector('[data-output-text]') : null;
      return !!box && box.dataset.outputAgent === selected.key && agentsByName.has(selected.key) && (document.activeElement === box || box.value !== box.dataset.saved);
    }
    function saveOutput(box) {
      const key = box.dataset.outputText, view = outputViews.get(key);
      if (!outputAction || !view || view.state !== 'ready' || !box.isConnected) return;
      const [task, node, artifact] = JSON.parse(key), entry = outputEntry(task, node, artifact);
      if (entry?.editable !== true) { setOutputState(key, 'error', text(entry?.why) || 'This output cannot be edited here.'); return; }
      const wasSave = document.activeElement?.dataset?.outputSave === key;
      let reply = null;
      // While it is out, a box drawn again for this output (closed and opened) is saving too; once answered it is free,
      // and a Save asked on it meanwhile goes then, with the answer's rev (after a refusal it is not resent).
      const sendOutput = out => {
        view.out = box;
        const free = ok => () => {
          if (view.out === box) view.out = null;
          const live = detailScroll.querySelector('[data-output-text="' + CSS.escape(key) + '"]');
          if (!live || live === box || live.dataset.saving !== 'true') return;
          const queued = live.dataset.queued === 'true';
          live.dataset.saving = 'false'; delete live.dataset.queued; delete live.dataset.queuedExplicit;
          if (ok) later(() => { if (!alive || !live.isConnected) return; if (queued) saveOutput(live); else setOutputState(key, live.value === live.dataset.saved ? 'saved' : 'unsaved'); }, 0);
        };
        out.then(free(true), free(false));
        return out;
      };
      saveTyped(box, true, {
        key: 'output:' + key, selector: '[data-output-text="' + CSS.escape(key) + '"]', state: (kind, said) => setOutputState(key, kind, said), limit: outputLimit,
        shown: () => outputViews.get(key)?.rev || text(outputEntry(task, node, artifact)?.rev || ''),
        // Checked again when it goes (a save queued behind another goes later, perhaps after a snapshot said no).
        send: (value, rev, answered) => sendOutput(outputEntry(task, node, artifact)?.editable !== true ? Promise.reject(new Error(text(outputEntry(task, node, artifact)?.why) || 'This output cannot be edited here.')) : ask(outputAction, withRev({ op: 'write', task, node, artifact, text: value }, rev)).then(async got => {
          if (!alive) return got;
          reply = got; answered(got);
          // The output closed and opened again while this was out: the box shown now saves on from this answer.
          const live = detailScroll.querySelector('[data-output-text="' + CSS.escape(key) + '"]'), shown = live || box;
          if (live && live !== box) { live.dataset.saved = box.dataset.saved; if (box.dataset.rev) live.dataset.rev = box.dataset.rev; }
          Object.assign(view, { text: box.dataset.saved, rev: box.dataset.rev || view.rev, draft: shown.value === box.dataset.saved ? null : shown.value,
            result: { revision: got.output?.revision, stale: Array.isArray(got.stale) ? got.stale.filter(item => item && typeof item === 'object') : [], changed: got.changed !== false } });
          showOutputResult(key);
          await afterChange();
          if (alive && wasSave && !detailScroll.contains(document.activeElement)) detailScroll.querySelector('[data-output-save="' + CSS.escape(key) + '"]')?.focus({ preventScroll: true });
          return got;
        })),
        savedOf: (got, value) => value, revOf: got => typeof got.rev === 'string' ? got.rev : '',
        // The latest is read again (an output's text is not in the snapshot).
        latest: () => ask(outputAction, { op: 'read', task, node, artifact }).then(got => {
          const latest = { text: text(got.text ?? ''), rev: typeof got.rev === 'string' ? got.rev : '' };
          if (outputViews.get(key) === view) Object.assign(view, { text: latest.text, rev: latest.rev || view.rev });
          return latest;
        }),
        // An unchanged text has no record: nothing to undo.
        step: (before, after, rev) => typeof reply?.record === 'string' && reply.record ? { op: 'output', key, task, node, artifact, owner: nodeOwners.get(node) || '', record: reply.record, before, after, rev } : null
      });
    }
    function undoOutput(last) {
      if (!outputAction || !last.record) return true;
      ask(outputAction, { op: 'restore', record: last.record }).then(async reply => {
        if (!alive) return;
        const view = outputViews.get(last.key), box = detailScroll.querySelector('[data-output-text="' + CSS.escape(last.key) + '"]');
        if (view?.state === 'ready') {
          const restored = typeof reply.text === 'string' ? reply.text : last.before, rev = typeof reply.rev === 'string' ? reply.rev : '';
          const typing = !!box && box.value !== box.dataset.saved;
          if (box) { box.dataset.saved = restored; if (rev) box.dataset.rev = rev; if (!typing) box.value = restored; }
          Object.assign(view, { text: restored, rev: rev || view.rev, draft: typing ? box.value : null, result: { restored: true, revision: reply.output?.revision, stale: [] } });
          setOutputState(last.key, typing ? 'unsaved' : 'saved');
          showOutputResult(last.key);
        }
        announceLine(sentence(text(reply.message ?? '')) || 'The output was put back.');
        await afterChange();
      }, error => undoFailed(last, error, agentsByName.has(last.owner) ? last.owner : hubName));
      return true;
    }
    listen(detailScroll, 'click', event => {
      const open = event.target.closest('[data-output-open]');
      if (open) { toggleOutput(open.dataset.outputOpen); return; }
      const diff = event.target.closest('[data-output-diff]');
      if (diff) { toggleOutputDiff(diff.dataset.outputDiff); return; }
      const save = event.target.closest('[data-output-save]');
      if (save) { const box = detailScroll.querySelector('[data-output-text="' + CSS.escape(save.dataset.outputSave) + '"]'); if (box) saveOutput(box); }
    });
    listen(detailScroll, 'input', event => {
      const box = event.target.closest?.('[data-output-text]'), view = box && outputViews.get(box.dataset.outputText);
      if (!view) return;
      view.draft = box.value === box.dataset.saved ? null : box.value;
      if (box.dataset.saving !== 'true' && box.dataset.manual !== 'true') setOutputState(box.dataset.outputText, box.value === box.dataset.saved ? 'saved' : 'unsaved');
    });
    listen(detailScroll, 'keydown', event => {
      const box = event.target.closest?.('[data-output-text]');
      if (box && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); saveOutput(box); }
    });
    // ---- end of a step's output ----
    function flowSection(agent, incoming, relevant) {
      const list = relevant.filter(f => (incoming ? f.to : f.from) === agent.name);
      const container = section(detailScroll, incoming ? 'Receives from' : 'Hands to');
      if (!list.length) { container.append(el('p', 'ag-flow-empty', 'None')); return; }
      appendList(container, list, flow => {
        const peer = incoming ? flow.from : flow.to;
        const current = shownAgents.has(peer);
        const row = el(current ? 'button' : 'div', 'ag-flow-row');
        if (current) { row.type = 'button'; row.dataset.flowPeer = peer; }
        else row.dataset.pastAgent = '';
        const heading = el('span', 'ag-flow-heading');
        heading.append(el('span', 'ag-flow-peer', peer + (current ? '' : ' · past agent')), el('span', 'ag-flow-type', flow.kind === 'feedback' ? 'Feedback' : 'Work'));
        row.dataset.kind = flow.kind; row.dataset.active = String(!!flow.active);
        const pairs = listText(flow.pairs, pair => listText(pair, text, ' → '));
        const artifacts = flow.artifacts.slice(0, 3).map(a => shorten(a)).join(', ');
        row.append(heading, el('span', 'ag-flow-meta', pairs));
        if (artifacts) row.append(el('span', 'ag-flow-artifacts', artifacts + (flow.artifacts.length > 3 ? ' +' + (flow.artifacts.length - 3) + ' more' : '')));
        row.title = peer + ': ' + pairs + (flow.artifacts.length ? '\nArtifacts: ' + listText(flow.artifacts, text, ', ') : '');
        container.append(row);
      });
    }
    // ---- what a step is holding up, and what is holding it ----
    // The steps below each step (who lists it in depends_on), built once for each snapshot.
    let blockCache = null, spanCache = null;
    function downstream() {
      if (blockCache?.snap === snapshot) return blockCache.down;
      const down = new Map();
      (snapshot?.graph?.nodes || []).forEach(node => (Array.isArray(node.depends_on) ? node.depends_on : []).forEach(id => { if (!down.has(id)) down.set(id, []); down.get(id).push(node); }));
      blockCache = { snap: snapshot, down }; return down;
    }
    // A step that is failed, blocked, stalled or quiet holds up every pending step that depends on it, however far down.
    function troubled(step) { return ['failed', 'blocked'].includes(step.status) || step.stalled === true || !!quietOf(step); }
    function blocksOf(step) {
      if (!troubled(step)) return 0;
      const down = downstream(), seen = new Set([step.id]), queue = [step.id];
      let count = 0;
      while (queue.length) for (const node of down.get(queue.pop()) || []) { if (seen.has(node.id)) continue; seen.add(node.id); queue.push(node.id); if (node.status === 'pending') count++; }
      return count;
    }
    // A pending step whose every dependency has passed, the newest more than a minute before the snapshot: it should have
    // started. Whole minutes of waiting, else 0.
    function lagOf(step) {
      const needs = Array.isArray(step.depends_on) ? step.depends_on : [], generated = Number(snapshot?.generated);
      if (step.status !== 'pending' || !needs.length || !(generated > 0)) return 0;
      let newest = 0;
      for (const id of needs) { const up = stepsById.get(id); if (!up || up.status !== 'passed') return 0; newest = Math.max(newest, Number(up.finished) || 0); }
      return newest > 0 && generated - newest > 60 ? Math.floor((generated - newest) / 60) : 0;
    }
    // The flags of a step: what it blocks, how long it has waited to start.
    function stepFlags(step) {
      const flags = [], blocks = blocksOf(step), lag = lagOf(step);
      if (blocks > 0) { const flag = el('span', 'ag-flag ag-blocks', 'blocks ' + blocks); flag.dataset.blocks = String(blocks); flag.title = 'Holds up ' + plural(blocks, 'step', 'steps') + ' that wait on it'; flags.push(flag); }
      if (lag > 0) { const flag = el('span', 'ag-flag ag-lag', 'Waiting to start · ' + lag + 'm'); flag.dataset.lag = String(lag); flag.title = 'Everything it needs passed ' + lag + ' min ago, and it has not started'; flags.push(flag); }
      return flags;
    }
    // The graph's time span: the first start to the snapshot (or the last thing recorded after it).
    function graphSpan() {
      if (spanCache?.snap === snapshot) return spanCache.span;
      const list = snapshot?.graph?.nodes || [], starts = list.map(node => Number(node.started)).filter(value => value > 0);
      let span = null;
      if (starts.length) {
        const start = Math.min(...starts), end = Math.max(Number(snapshot?.generated) || 0, ...list.map(node => Number(node.finished) || 0), ...starts);
        if (end > start) span = { start, end };
      }
      spanCache = { snap: snapshot, span }; return span;
    }
    // A 3 px track: where the step ran inside the graph's span, its quiet tail (idle_since to the snapshot) in diagonal stripes.
    function stepBar(step) {
      const span = graphSpan(), started = Number(step.started);
      if (!span || !(started > 0)) return null;
      const finished = Number(step.finished), end = finished >= started ? finished : span.end, length = span.end - span.start;
      const at = time => clamp((time - span.start) / length, 0, 1) * 100, place = (item, from, to) => {
        const width = Math.max(1.5, at(to) - at(from));
        item.style.left = Math.min(at(from), 100 - width).toFixed(2) + '%'; item.style.width = width.toFixed(2) + '%';
      };
      const track = el('span', 'ag-step-bar'), run = el('i', 'ag-step-run'), idle = Number(step.idle_since);
      track.dataset.status = step.status; track.setAttribute('aria-hidden', 'true'); place(run, started, end); track.append(run);
      if (idle >= started && idle < end) { const tail = el('i', 'ag-step-idle'); place(tail, idle, end); track.append(tail); }
      return track;
    }
    function stepRow(parent, step, compact = false) {
      const row = el('details', 'ag-step' + (compact ? ' ag-step-compact' : '')); row.dataset.step = step.id; row.dataset.status = step.status; if (step.liveness) row.dataset.liveness = step.liveness;
      row.dataset.highlighted = String(step.id === highlightedStep); row.open = openSteps.has(step.id);
      const summary = el('summary');
      const meta = el('span', 'ag-step-meta'); meta.append(el('span', '', step.id), el('span', 'ag-status', liveWords(step, snapshot?.generated) || state(step.status)));
      summary.append(meta, el('span', 'ag-step-goal', step.goal || step.id));
      const flags = stepFlags(step);
      if (flags.length) { const line = el('span', 'ag-step-flags'); line.append(...flags); summary.append(line); }
      const bar = stepBar(step); if (bar) summary.append(bar);
      row.append(summary);
      let built = false;
      const build = () => {
        if (built) return;
        built = true;
        const body = el('div', 'ag-step-body');
        body.append(el('p', 'ag-loop-meta', (step.attempts || 0) + ((step.attempts || 0) === 1 ? ' try' : ' tries') + (step.stalled ? ' · Stalled' : '') + (step.pattern ? ' · ' + step.pattern : '')));
        { const ask = askSideButton('step', step.id); if (ask) { const line = el('div', 'ag-ask-row'); line.append(ask); body.append(line); } }
        section(body, 'Passes when', step.done_when, true);
        section(body, 'Agent trail', step.tiers?.length ? step.tiers : step.agent);
        section(body, 'Baseline', step.baseline);
        section(body, 'Latest evidence', step.evidence);
        if (step.failure_kind) section(body, 'Failure kind', step.failure_kind);
        if (step.verdict) section(body, 'Review verdict', step.verdict);
        if (step.outputs) section(body, 'Outputs', step.outputs);
        const artifactText = artifact => typeof artifact === 'string' ? artifact : [artifact.id || artifact.artifact || artifact.name || artifact.path, artifact.revision != null ? 'r' + artifact.revision : '', artifact.from ? 'from ' + artifact.from : '', artifact.stale ? 'stale' : ''].filter(Boolean).join(' · ');
        if (step.artifacts?.length) section(body, 'Artifacts', step.artifacts, false, artifactText);
        if (step.inputs?.length) section(body, 'Inputs', step.inputs, false, artifactText);
        if (step.changed_paths?.length) section(body, 'Changed files', step.changed_paths);
        if (step.scope?.length) section(body, 'Scope', step.scope);
        if (step.depends_on?.length) section(body, 'Depends on', step.depends_on);
        row.append(body);
      };
      lazySteps.set(row, build);
      if (row.open) build();
      parent.append(row);
    }
    // An empty block is one short row: its name on the left, a quiet None on the right (data-empty; style.css).
    function runNone(block) { block.dataset.empty = 'true'; block.append(el('p', 'ag-run-empty', 'None')); }
    function runSection(label, key) {
      const item = section(detailScroll, label);
      item.classList.add('ag-run-section'); item.dataset.runSection = key;
      return item;
    }
    // One block for the root session: a line chart of the context over its turns, then plain facts.
    function renderWearDetail(info) {
      const wear = info.wear, section = runSection('Session', 'wear');
      const history = (Array.isArray(wear.history) ? wear.history : []).map(Number).filter(Number.isFinite).slice(-60);
      if (history.length) {
        const width = 240, height = 44, top = Math.max(info.limit * (info.toNext ? 1 : 0), ...history, 1);
        const point = (value, index) => [history.length > 1 ? index / (history.length - 1) * (width - 6) + 3 : width / 2, height - 3 - Math.max(0, value) / top * (height - 6)];
        const chart = svg('svg', { class: 'ag-wear-chart', viewBox: '0 0 ' + width + ' ' + height, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Context over the session' });
        const points = history.map(point);
        if (points.length > 1) chart.append(svg('polyline', { class: 'ag-wear-history', points: points.map(item => item[0].toFixed(1) + ',' + item[1].toFixed(1)).join(' ') }));
        chart.append(svg('circle', { class: 'ag-wear-last', cx: points[points.length - 1][0].toFixed(1), cy: points[points.length - 1][1].toFixed(1), r: 2.5 }));
        section.append(chart);
      }
      const fact = value => section.append(el('p', 'ag-wear-fact', value));
      fact('context now ' + amount(info.context) + (info.toNext ? ' · next summary at ' + amount(info.limit) : ' · window ' + amount(info.limit) + (wear.window_known === false ? ' (assumed)' : '') + ' · no automatic summary'));
      fact(info.summaries ? 'summarized ' + plural(info.summaries, 'time', 'times') : 'not summarized yet');
      if (wear.level === 'worn') fact('early work has been condensed ' + info.summaries + ' times; details from the start may be gone');
      const turns = Number(wear.turns), since = Number(wear.turns_since_summary);
      if (wear.turns != null && Number.isFinite(turns)) fact(plural(turns, 'turn', 'turns') + ' in all' + (info.summaries && wear.turns_since_summary != null && Number.isFinite(since) ? ' · ' + since + ' since the last summary' : ''));
      const per = wear.per_turn || {}, start = per.start == null ? NaN : Number(per.start), recent = per.recent == null ? NaN : Number(per.recent);
      const costs = [Number.isFinite(start) ? cost(start) + ' at the start' : '', Number.isFinite(recent) ? cost(recent) + ' now' : ''].filter(Boolean);
      if (costs.length) fact('cost per turn ' + costs.join(' · '));
    }
    function runRow(parent, item) {
      const actionable = item.step || item.review || item.work;
      const row = el(actionable ? 'button' : 'div', 'ag-run-item');
      if (actionable) row.type = 'button';
      if (item.step) row.dataset.runStep = item.step;
      if (item.review) row.dataset.runReview = item.review;
      if (item.work) row.dataset.runWork = item.work;
      const copy = el('span', 'ag-run-item-copy');
      copy.append(el('span', 'ag-run-item-title', item.title));
      if (item.detail) copy.append(el('span', 'ag-run-item-detail', item.detail));
      const flagged = item.step ? stepsById.get(item.step) : null, flags = flagged ? stepFlags(flagged) : [];
      if (flags.length) { const line = el('span', 'ag-step-flags'); line.append(...flags); copy.append(line); }
      row.append(copy, el('span', 'ag-run-item-meta', item.meta || ''));
      row.title = [item.title, item.detail, item.meta].filter(Boolean).join(' · ');
      parent.append(row);
    }
    function runFold(label, key, count, build) {
      const row = el('details', 'ag-run-fold'); row.dataset.runFold = key; row.open = openFolds.has(key);
      const summary = el('summary'); summary.append(el('span', '', label), el('span', 'ag-fold-count', String(count)));
      row.append(summary);
      let built = false;
      const fill = () => {
        if (built) return;
        built = true; const body = el('div', 'ag-fold-body'); build(body); row.append(body);
      };
      lazySteps.set(row, fill); if (row.open) fill(); detailScroll.append(row);
    }
    // One server in the list of all of them: its name and state, where it is declared, why it failed (the host's words, as
    // text), and the agents that may use it; an agent's name picks that agent as a click on it would.
    function mcpRow(server) {
      const state = mcpState(server), reason = mcpReason(server);
      const row = el('div', 'ag-mcp-row'); row.dataset.mcp = server.name; row.dataset.state = state;
      const head = el('div', 'ag-mcp-head'); head.dataset.state = state; head.append(el('span', 'ag-mcp-name', server.name), el('span', 'ag-mcp-state', state)); row.append(head);
      const meta = [server.kind === 'local' || server.kind === 'remote' ? server.kind : '', server.source === 'opencode' ? 'from OpenCode\'s settings' : server.source === 'plugin' ? 'from the plugin' : ''].filter(Boolean).join(' · ');
      if (meta) row.append(el('span', 'ag-mcp-meta', meta));
      if (reason) { const line = el('span', 'ag-mcp-reason', reason); line.dataset.state = state; row.append(line); }
      const users = (Array.isArray(server.agents) ? server.agents : []).filter(name => typeof name === 'string');
      const agents = el('div', 'ag-mcp-agents');
      if (!users.length) agents.append(el('span', 'ag-mcp-none', '—'));
      users.slice(0, LIST_LIMIT).forEach(name => {
        if (agentsByName.has(name)) { const link = el('button', 'ag-family-link', name); link.type = 'button'; link.dataset.flowPeer = name; agents.append(link); }
        else agents.append(el('span', 'ag-mcp-agent', name));
      });
      row.append(agents);
      row.title = server.name + ' · ' + state + (reason ? ' · ' + reason : '');
      return row;
    }
    // The list of all servers, opened from the plug beside the menu button. Reading only: a click on an agent's name picks it.
    function mcpServers() { return Array.isArray(snapshot.mcp) ? snapshot.mcp.filter(row => row && typeof row.name === 'string') : []; }
    function drawMcpPanel() {
      const servers = mcpServers(), top = mcpPanel.scrollTop, parts = [];
      if (!servers.length) parts.push(el('p', 'ag-run-empty', 'None'));
      const holder = el('div', 'ag-mcp-list');
      appendList(holder, servers, server => holder.append(mcpRow(server)));
      parts.push(holder);
      mcpPanel.replaceChildren(...parts); mcpPanel.scrollTop = top;
    }
    function openMcpPanel(fromKey) {
      if (!Array.isArray(snapshot.mcp)) return;
      closeAddMenu(false);
      drawMcpPanel(); mcpPanel.hidden = false; mcpButton.setAttribute('aria-expanded', 'true');
      if (fromKey) mcpPanel.focus({ preventScroll: true });
    }
    function closeMcpPanel(refocus) {
      if (mcpPanel.hidden) return;
      mcpPanel.hidden = true; mcpButton.setAttribute('aria-expanded', 'false');
      if (refocus) mcpButton.focus({ preventScroll: true });
    }
    function updateMcp() {
      const has = Array.isArray(snapshot.mcp);
      mcpButton.hidden = !has;
      if (!has) closeMcpPanel(false); else if (!mcpPanel.hidden) drawMcpPanel();
    }
    // ---- n10: the spend limit, the active preset and the saved setups (actions.spend, actions.setup) ----
    // All of it is in the run details, which the top total opens: nothing is added to the graph. Writes go through
    // call() (refused in 3D with the look-only sentence, a stale refusal brings the view up to date); a row asks once
    // before it changes anything; every change keeps one Undo; a refusal is shown as the back end said it, and
    // nothing changes. Names and dates are text, never markup.
    const setupAction = action('setup'), spendAction = action('spend');
    // The execution mode (Auto or Ask) and the read-only file browser (the toolkit's and the project's files).
    const modeAction = action('mode'), filesAction = action('files');
    const SETUP_NAME = /^[a-z0-9][a-z0-9-]{0,79}$/, LIMIT_TEXT = /^\$?\s*(\d{1,7}(?:\.\d{1,2})?)$/;
    const PRESET_APPLIES = 'It applies at the next start of OpenCode; a session already open keeps its models.';
    let setupAsking = '', setupWhere = '', setupLine = null, setupUndo = null, setupBusy = new Set(), setupDraft = '', limitDraft = '', limitOpen = false, presetPick = '', presetDraft = '', setupRefocus = null;
    // The new-preset form, the model boxes and the drawer's open agent.
    let presetForm = null, modelCustom = '', modelDraft = '', modelOpen = '', modelCardOpen = '';
    // The council's seats: the add-seat form (open, the model picked, a custom model and its draft, the angle) and the seat asked about removing.
    let seatFormOpen = false, seatModel = '', seatCustom = false, seatDraft = '', seatPrompt = '', seatRemoving = '';
    const spendOf = () => { const figures = snapshot?.spend; return figures && typeof figures === 'object' ? figures : null; };
    const setupOf = () => { const value = snapshot?.setup; return value && typeof value === 'object' ? value : null; };
    const dollars = value => Number.isInteger(value) ? '$' + value : cost(value);
    // none (no limit), under, warn (from the warning amount), at or over the limit.
    function limitState() {
      const figures = spendOf(), limit = Number(figures?.limit), spent = Number(snapshot?.totals?.cost) || 0;
      if (!figures || !(limit > 0)) return { state: 'none', limit: 0, spent };
      const warn = Number(figures.warn);
      const state = spent > limit + 0.005 ? 'over' : spent >= limit - 0.005 ? 'at' : figures.warn != null && warn > 0 && spent >= warn ? 'warn' : 'under';
      return { state, limit, spent, share: Math.min(1, spent / limit) };
    }
    // The top total against the limit: "$7.65 / $50" and a thin line under it filling toward the limit.
    function renderUsageLimit() {
      const found = limitState();
      usage.dataset.limit = found.state;
      usageLimit.hidden = usageLine.hidden = found.state === 'none';
      if (found.state === 'none') { usageLimit.textContent = ''; usage.setAttribute('aria-label', USAGE_OPEN); return; }
      usageLimit.textContent = '/ ' + dollars(found.limit) + (found.state === 'over' ? ' · over' : found.state === 'at' ? ' · at limit' : '');
      usageLine.firstChild.style.width = (found.share * 100).toFixed(1) + '%';
      usage.setAttribute('aria-label', USAGE_OPEN + ': ' + cost(found.spent) + ' of the ' + dollars(found.limit) + ' limit' + (found.state === 'over' ? ', over the limit' : found.state === 'at' ? ', at the limit' : ''));
    }
    // Is a box of this place being typed in (or holding what was typed)? Then the details are not rebuilt under it.
    function setupFieldHeld() {
      return selected?.type === 'run' && [...detailScroll.querySelectorAll('[data-setup-field]')].some(box => document.activeElement === box || box.value !== box.dataset.saved);
    }
    // One write: ask, say the answer, refresh, draw again. `done(reply)` says what happened and what undoes it.
    function setupWrite(fn, request, where, done, after) {
      const lane = fn === spendAction ? 'spend' : fn === modeAction ? 'mode' : 'setup';
      if (!fn || setupBusy.has(lane)) return;
      if (setupWhere !== where) setupUndo = null;
      setupBusy.add(lane); setupLine = null; setupWhere = where;
      const finish = () => {
        setupAsking = ''; setupBusy.delete(lane);
        if (!alive) return;
        forceDetail();
        const wanted = setupRefocus; setupRefocus = null;
        if (wanted) wanted()?.focus({ preventScroll: true });
      };
      ask(fn, request).then(async reply => {
        if (!alive) return;
        done(reply);
        try { await afterChange(); } catch (_) { /* the refusal of a refresh is said by the next one */ }
        if (alive && typeof after === 'function') after(reply);
      }, error => {
        if (!alive) return;
        setupLine = { kind: 'error', text: sentence(message(error, 'Not changed')) };
      }).then(finish, finish);
    }
    function setupOpenAsk(key) { setupAsking = key; setupLine = null; forceDetail(); detailScroll.querySelector('[data-setup-confirm]')?.focus({ preventScroll: true }); }
    function setupCancel() { setupAsking = ''; forceDetail(); }
    function setupButton(label, attrs, onPress, className = 'ag-text-button') {
      const button = el('button', className, label); button.type = 'button';
      Object.entries(attrs || {}).forEach(([key, value]) => { button.dataset[key] = value; });
      button.addEventListener('click', onPress); return button;
    }
    // The line said after a change or a refusal, and the one Undo.
    function setupSaid(parent, where) {
      if (setupWhere !== where) return;
      if (setupLine) { const line = el('p', setupLine.kind === 'error' ? 'ag-form-error ag-setup-line' : 'ag-form-reason ag-setup-line', setupLine.text); line.dataset.setupLine = setupLine.kind; line.setAttribute('role', setupLine.kind === 'error' ? 'alert' : 'status'); parent.append(line); }
      if (setupUndo) {
        const row = el('p', 'ag-setup-undo'); row.append(el('span', '', setupUndo.what + ' '), setupButton('Undo', { setupUndo: setupUndo.kind }, () => {
          const last = setupUndo; if (!last || setupBusy.size) return;
          setupWrite(last.fn(), last.request, setupWhere, reply => { setupUndo = null; setupLine = { kind: 'ok', text: last.undone(reply) }; }, last.after);
        }));
        parent.append(row);
      }
    }
    // A box refused before anything is asked (a bad amount or name): the sentence is put in its place; nothing is drawn again.
    function setupInvalid(box, where, said) {
      setupWhere = where; setupLine = { kind: 'error', text: said }; setupUndo = null;
      const parent = box.closest('.ag-field')?.parentNode; if (!parent) { forceDetail(); return; }
      parent.querySelectorAll(':scope > [data-setup-line], :scope > .ag-setup-undo').forEach(item => item.remove());
      setupSaid(parent, where);
    }
    function renderLimitBlock() {
      const figures = spendOf(); if (!figures) return;
      const found = limitState(), block = runSection('Spend limit', 'limit');
      const line = el('p', 'ag-limit-line'); line.dataset.limit = found.state;
      line.textContent = found.state === 'none' ? 'No limit' : cost(found.spent) + ' / ' + dollars(found.limit) + (found.state === 'over' ? ' · over' : found.state === 'at' ? ' · at limit' : found.state === 'warn' ? ' · past ' + dollars(Number(figures.warn)) : '');
      if (found.state !== 'none') line.title = 'Nothing is stopped at the limit; it only marks the total.';
      // One row: the name, the figure and the Edit toggle; the bar is a thin line under it.
      const head = el('div', 'ag-limit-head'); head.append(block.querySelector('h3'), line);
      if (spendAction) {
        const edit = setupButton('Edit', { limitEdit: '' }, () => { limitOpen = !limitOpen; forceDetail(); detailScroll.querySelector('[data-limit-edit]')?.focus({ preventScroll: true }); }, 'ag-text-button ag-limit-edit');
        edit.setAttribute('aria-expanded', String(limitOpen)); edit.setAttribute('aria-label', 'Edit the spend limit'); head.append(edit);
      }
      block.append(head);
      if (found.state !== 'none') { const bar = el('span', 'ag-limit-bar'), fill = el('i'); bar.dataset.limit = found.state; fill.style.width = (found.share * 100).toFixed(1) + '%'; bar.append(fill); block.append(bar); }
      // The rate (over the last 30 minutes) and the chat-against-workers split, on one short muted line.
      const facts = el('p', 'ag-wear-fact ag-spend-facts');
      if (figures.rate != null && Number.isFinite(Number(figures.rate))) { const rate = el('span', '', cost(figures.rate) + '/hr'); rate.dataset.spendRate = ''; rate.title = 'Spend rate over the last 30 minutes'; facts.append(rate, ' · '); }
      const split = el('span', '', 'chat ' + cost(figures.chat) + ' · workers ' + cost(figures.workers)); split.dataset.spendSplit = ''; facts.append(split); block.append(facts);
      if (!spendAction) return;
      if (!limitOpen) { setupSaid(block, 'limit'); return; }
      const field = el('label', 'ag-field ag-limit-field'), box = el('input', 'ag-input'); box.type = 'text'; box.inputMode = 'decimal'; box.autocomplete = 'off'; box.maxLength = 12;
      box.dataset.setupField = 'limit'; box.dataset.saved = ''; box.value = limitDraft; box.placeholder = found.state === 'none' ? '50' : dollars(found.limit).slice(1);
      box.addEventListener('input', () => { limitDraft = box.value; });
      field.append(el('span', 'ag-form-label', found.state === 'none' ? 'Limit ($)' : 'New limit ($)'), box);
      const set = () => {
        const match = LIMIT_TEXT.exec(box.value.trim()), amountNow = match ? Number(match[1]) : NaN;
        if (!(amountNow > 0)) { setupInvalid(box, 'limit', 'Give the limit as dollars, such as 50 or 7.50.'); return; }
        setupWrite(spendAction, { op: 'limit', limit: amountNow }, 'limit', reply => {
          limitDraft = ''; limitOpen = false; const before = reply?.previous || {};
          setupLine = { kind: 'ok', text: reply?.changed === false ? 'The limit is already ' + dollars(amountNow) + '.' : 'The limit is ' + dollars(amountNow) + '.' };
          setupUndo = reply?.changed === false ? setupUndo : { kind: 'limit', what: 'The limit changed.', fn: () => spendAction, request: before.limit != null ? { op: 'limit', limit: before.limit, warn: before.warn } : { op: 'off' }, undone: () => before.limit != null ? 'The limit is back to ' + dollars(before.limit) + '.' : 'The limit is removed.' };
        });
      };
      box.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); set(); } });
      const actions = el('div', 'ag-form-actions'), buttons = el('div', 'ag-form-buttons');
      buttons.append(setupButton(found.state === 'none' ? 'Set limit' : 'Change', { setupLimit: 'set' }, set, 'ag-form-submit'));
      if (found.state !== 'none') buttons.append(setupButton('Remove limit', { setupLimit: 'off' }, () => setupWrite(spendAction, { op: 'off' }, 'limit', reply => {
        const before = reply?.previous || {}; limitOpen = false;
        setupLine = { kind: 'ok', text: 'The limit is removed.' };
        setupUndo = before.limit != null ? { kind: 'limit', what: 'The limit was removed.', fn: () => spendAction, request: { op: 'limit', limit: before.limit, warn: before.warn }, undone: () => 'The limit is back at ' + dollars(before.limit) + '.' } : null;
      })));
      actions.append(buttons); field.append(actions); block.append(field);
      setupSaid(block, 'limit');
    }
    // ---- the execution mode: Ask (asks before non-trivial plans, changes and unclear choices) or Auto (runs through) ----
    const MODE_WORDS = { ask: 'Asks before non-trivial plans, changes, or ambiguous choices.', auto: 'Runs end-to-end without pausing to ask questions (stops only for destructive actions or blockers).' };
    const MODE_SAID = { ask: 'Ask mode on — agents ask before non-trivial plans, changes or unclear choices.', auto: 'Auto mode on — agents will not pause to ask questions.' };
    function modeNow() { return snapshot?.mode && typeof snapshot.mode === 'object' && snapshot.mode.mode === 'auto' ? 'auto' : 'ask'; }
    function renderModePill() { modePill.hidden = !snapshot || modeNow() !== 'auto'; }
    function pickMode(mode) {
      if (!modeAction || mode === modeNow()) return;
      setupRefocus = () => [...detailScroll.querySelectorAll('[data-mode-pick]')].find(item => item.dataset.modePick === mode);
      setupWrite(modeAction, { op: 'set', mode }, 'mode', reply => {
        const got = reply?.mode === 'auto' ? 'auto' : reply?.mode === 'ask' ? 'ask' : mode;
        // Shown until the next snapshot says the same.
        if (snapshot) snapshot.mode = { mode: got, updated: typeof reply?.updated === 'string' ? reply.updated : null };
        setupLine = { kind: 'ok', text: MODE_SAID[got] }; setupUndo = null;
        renderModePill();
      });
    }
    function renderModeBlock() {
      if (!modeAction && !(snapshot?.mode && typeof snapshot.mode === 'object')) return;
      const block = runSection('Mode', 'mode'), now = modeNow(), seg = el('div', 'ag-seg');
      seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Execution mode');
      ['ask', 'auto'].forEach(mode => {
        const button = setupButton(mode === 'ask' ? 'Ask' : 'Auto', { modePick: mode }, () => pickMode(mode), 'ag-seg-btn');
        button.title = MODE_WORDS[mode];
        button.setAttribute('aria-pressed', String(mode === now)); if (!modeAction) button.disabled = true;
        seg.append(button);
      });
      block.append(seg);
      setupSaid(block, 'mode');
    }
    // ---- a model per agent, as buttons: on the agent's details and in the run details (Models) ----
    const PRESET_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
    const MODEL_SPEC = /^[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,127}\/[A-Za-z0-9_][A-Za-z0-9_.:@+\/-]{0,199}(#[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,63})?$/;
    const modelList = (setup, current) => {
      const list = (Array.isArray(setup?.models) ? setup.models : []).filter(item => typeof item === 'string' && item).slice(0, LIST_LIMIT);
      return current && !list.includes(current) ? [current, ...list] : list;
    };
    const agentModelOf = (setup, name) => setup?.agent_models && typeof setup.agent_models === 'object' && Object.hasOwn(setup.agent_models, name) && typeof setup.agent_models[name] === 'string' ? setup.agent_models[name] : '';
    // The council seat of the setup's active council preset with this name (`councillor-KEY`), or null; and the preset's seats.
    const councilSeats = setup => (Array.isArray(setup?.council?.seats) ? setup.council.seats : []).filter(seat => seat && typeof seat === 'object' && typeof seat.name === 'string' && seat.name && typeof seat.model === 'string').slice(0, LIST_LIMIT);
    const seatOf = (setup, name) => councilSeats(setup).find(seat => seat.name === name) || null;
    function modelSet(agent, spec, where, before) {
      if (!setupAction || setupBusy.size) return;
      const fromCard = where.startsWith('model:');
      setupRefocus = () => fromCard
        ? detailScroll.querySelector('[data-model-toggle]')
        : [...detailScroll.querySelectorAll('[data-model-agent]')].find(item => item.dataset.modelAgent === agent);
      // A council seat is renamed after its new model (reply.new_agent): its card moves to the new name.
      let renamed = '';
      setupWrite(setupAction, { op: 'model-set', agent, model: spec }, where, reply => {
        modelCustom = ''; modelDraft = ''; modelCardOpen = ''; modelOpen = '';
        const label = shortModelLabel(spec) || spec;
        renamed = reply?.renamed === true && typeof reply.new_agent === 'string' && reply.new_agent && reply.new_agent !== agent ? reply.new_agent : '';
        if (renamed && fromCard) setupWhere = 'model:' + renamed;
        setupLine = { kind: 'ok', text: reply?.changed === false ? agent + ' already uses ' + label + '.' : (renamed ? agent + ' is now ' + renamed + ', on ' : agent + ' now uses ') + label + '. ' + PRESET_APPLIES };
        setupUndo = reply?.changed !== false && typeof reply?.record === 'string' && reply.record ? { kind: 'model', what: (renamed ? agent + ' was renamed ' + renamed + '.' : agent + '’s model changed.'), fn: () => setupAction, request: { op: 'preset-restore', record: reply.record }, undone: () => (renamed ? renamed + ' is back as ' + agent + ' on ' : agent + ' is back to ') + (shortModelLabel(before) || before || 'what it was') + '. ' + PRESET_APPLIES,
          after: renamed ? () => { movePlace(renamed, agent); if (fromCard) setupWhere = 'model:' + agent; if (agentsByName.has(agent)) select('agent', agent, nodes.get(agent)); } : undefined } : null;
      }, () => {
        if (!renamed) return;
        movePlace(agent, renamed);
        if (agentsByName.has(renamed)) select('agent', renamed, nodes.get(renamed));
      });
    }
    // The model choices of one agent (shown inside its open dropdown) and a Custom… button for any other model.
    function modelPills(agent, current, list, where) {
      const wrap = el('div', 'ag-model-pills ag-model-menu'), group = el('div', 'ag-pill-group'), key = where;
      group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Model for ' + agent);
      list.forEach(spec => {
        const on = spec === current, button = setupButton(shortModelLabel(spec) || spec, { modelPick: spec, modelFor: agent }, () => { if (!on) modelSet(agent, spec, where, current); }, 'ag-pill-btn ag-model-pill');
        button.title = spec; button.setAttribute('aria-pressed', String(on)); if (on) button.dataset.modelActive = 'true';
        group.append(button);
      });
      const custom = modelCustom === key, more = setupButton('Custom…', { modelCustom: key }, () => {
        modelCustom = custom ? '' : key; forceDetail();
        (custom ? [...detailScroll.querySelectorAll('[data-model-custom]')].find(item => item.dataset.modelCustom === key) : detailScroll.querySelector('[data-model-field]'))?.focus({ preventScroll: true });
      }, 'ag-pill-btn ag-pill-add');
      more.setAttribute('aria-expanded', String(custom)); group.append(more); wrap.append(group);
      if (custom) {
        const form = el('div', 'ag-model-custom'), field = el('label', 'ag-field'), box = el('input', 'ag-input');
        box.type = 'text'; box.autocomplete = 'off'; box.spellcheck = false; box.maxLength = 160; box.placeholder = 'provider/model#variant'; box.value = modelDraft;
        box.dataset.modelField = agent; box.dataset.saved = '';
        box.addEventListener('input', () => { modelDraft = box.value; });
        field.append(el('span', 'ag-form-label', 'Any other model'), box);
        const set = () => {
          const spec = box.value.trim();
          if (!MODEL_SPEC.test(spec)) { setupInvalid(box, where, 'Write the model as provider/model, or provider/model#variant.'); return; }
          modelSet(agent, spec, where, current);
        };
        box.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); set(); } });
        const buttons = el('div', 'ag-form-buttons');
        buttons.append(setupButton('Set', { modelSet: agent }, set, 'ag-pill-btn ag-pill-primary'));
        form.append(field, buttons); wrap.append(form);
      }
      return wrap;
    }
    // On an agent's details: one compact dropdown button showing its live model (or preset model) until clicked.
    function modelSection(agent) {
      const setup = setupOf(); if (!setup || !setupAction) return;
      // A council seat keeps its model in the council's own preset (which an override of the agents' preset does not touch).
      const seat = isSeatAgent(agent) ? seatOf(setup, agent.name) : null;
      if (setup.override && !seat) return;
      if (!seat && isSeatAgent(agent) && councilSeats(setup).length) return; // a seat of another council preset: nothing to set here
      const presetSpec = seat ? seat.model : agentModelOf(setup, agent.name), list = modelList(setup, '');
      const liveSpec = typeof agent.session_model === 'string' ? agent.session_model : '';
      const overridden = Boolean(liveSpec && presetSpec && liveSpec !== presetSpec);
      const shown = liveSpec || presetSpec || (list.length && typeof agent.model === 'string' ? agent.model : '');
      if (!shown) return;
      const item = el('section', 'ag-detail-section ag-model-section'), where = 'model:' + agent.name;
      const open = modelCardOpen === agent.name;
      item.dataset.agentModels = agent.name;
      const trigger = setupButton('', { modelToggle: agent.name, modelCurrent: shown }, () => {
        modelCardOpen = open ? '' : agent.name; forceDetail();
        detailScroll.querySelector('[data-model-toggle]')?.focus({ preventScroll: true });
      }, 'ag-model-head ag-model-trigger');
      trigger.setAttribute('aria-expanded', String(open));
      trigger.setAttribute('aria-haspopup', 'listbox');
      trigger.title = shown;
      trigger.append(el('span', 'ag-model-trigger-label', shortModelLabel(shown) || shown), el('span', 'ag-file-chev', open ? '▴' : '▾'));
      item.append(el('h3', '', 'Model'), trigger);
      if (overridden) {
        const note = el('p', 'ag-wear-fact ag-model-override', 'In this chat · preset default: ' + (shortModelLabel(presetSpec) || presetSpec));
        note.dataset.modelOverride = liveSpec;
        if (MODEL_SPEC.test(liveSpec)) {
          note.append(' ', setupButton('Save to preset', { modelSync: agent.name }, () => modelSet(agent.name, liveSpec, where, presetSpec), 'ag-text-button'));
        }
        item.append(note);
      }
      if (open) {
        const choices = modelList(setup, presetSpec || shown);
        if (liveSpec && !choices.includes(liveSpec)) choices.unshift(liveSpec);
        item.append(modelPills(agent.name, presetSpec || shown, choices, where));
      }
      setupSaid(item, where); detailScroll.append(item);
    }
    // On a seat's details: Remove seat (asks once, then seat-remove; Undo through preset-restore). The last seat stays.
    function seatRemoveSection(agent) {
      const setup = setupOf(); if (!setup || !setupAction || !isSeatAgent(agent) || !seatOf(setup, agent.name) || councilSeats(setup).length < 2) return;
      const item = el('section', 'ag-detail-section ag-seat-section'), where = 'seat:' + agent.name, asking = seatRemoving === agent.name;
      item.dataset.seatSection = agent.name;
      const row = el('div', 'ag-seat-row');
      const remove = setupButton(asking ? 'Yes, remove it' : 'Remove seat', { seatRemove: agent.name }, () => {
        if (!seatRemoving || seatRemoving !== agent.name) { seatRemoving = agent.name; setupWhere = where; setupLine = null; setupUndo = null; forceDetail(); detailScroll.querySelector('[data-seat-remove]')?.focus({ preventScroll: true }); return; }
        if (setupBusy.size) return;
        const lead = agent.parent && agentsByName.has(agent.parent) ? agent.parent : '';
        setupRefocus = () => detailScroll.querySelector('[data-seat-add], [data-seat-remove]');
        setupWrite(setupAction, { op: 'seat-remove', agent: agent.name }, where, reply => {
          seatRemoving = ''; if (lead) setupWhere = 'seat:add'; // said on the council's card, where the user lands
          const gone = typeof reply?.removed === 'string' && reply.removed ? reply.removed : agent.name;
          setupLine = { kind: 'ok', text: 'Removed ' + gone + '. ' + PRESET_APPLIES };
          setupUndo = typeof reply?.record === 'string' && reply.record ? { kind: 'seat', what: gone + ' was removed.', fn: () => setupAction, request: { op: 'preset-restore', record: reply.record }, undone: () => gone + ' is back. ' + PRESET_APPLIES,
            after: () => { setupWhere = where; if (agentsByName.has(agent.name)) select('agent', agent.name, nodes.get(agent.name)); } } : null;
        }, () => { if (!agentsByName.has(agent.name) && lead) select('agent', lead, nodes.get(lead)); });
      }, 'ag-pill-btn ag-seat-remove' + (asking ? ' ag-pill-primary' : ''));
      remove.setAttribute('aria-label', asking ? 'Remove ' + agent.name + ' from the council' : 'Remove seat ' + agent.name);
      row.append(remove);
      if (asking) {
        row.append(el('span', 'ag-wear-fact ag-seat-ask', 'Remove ' + agent.name + ' from the council?'));
        row.append(setupButton('Keep', { seatKeep: agent.name }, () => { seatRemoving = ''; forceDetail(); detailScroll.querySelector('[data-seat-remove]')?.focus({ preventScroll: true }); }, 'ag-pill-btn'));
      }
      item.append(row); setupSaid(item, where); detailScroll.append(item);
    }
    // On the council's details, under its seats: + Add seat opens a compact form (a model, an angle) that asks seat-add.
    function seatAddBlock(parent) {
      const setup = setupOf(); if (!setup || !setupAction || !Array.isArray(setup.council?.seats)) return;
      const where = 'seat:add', block = el('div', 'ag-seat-add-block');
      const toggle = setupButton('+ Add seat', { seatAdd: '' }, () => {
        seatFormOpen = !seatFormOpen; setupWhere = where; setupLine = null; setupUndo = null; forceDetail();
        detailScroll.querySelector(seatFormOpen ? '[data-seat-model], [data-seat-pick]' : '[data-seat-add]')?.focus({ preventScroll: true });
      }, 'ag-pill-btn ag-pill-add ag-seat-add');
      toggle.setAttribute('aria-expanded', String(seatFormOpen)); block.append(toggle);
      if (seatFormOpen) {
        const form = el('div', 'ag-seat-form'); form.dataset.seatForm = '';
        const group = el('div', 'ag-pill-group'); group.setAttribute('role', 'group'); group.setAttribute('aria-label', 'Model for the new seat');
        modelList(setup, '').forEach(spec => {
          const on = !seatCustom && spec === seatModel, pick = setupButton(shortModelLabel(spec) || spec, { seatPick: spec }, () => { seatModel = spec; seatCustom = false; forceDetail(); }, 'ag-pill-btn ag-model-pill');
          pick.title = spec; pick.setAttribute('aria-pressed', String(on)); group.append(pick);
        });
        const more = setupButton('Custom…', { seatCustom: '' }, () => { seatCustom = !seatCustom; forceDetail(); detailScroll.querySelector(seatCustom ? '[data-seat-model]' : '[data-seat-custom]')?.focus({ preventScroll: true }); }, 'ag-pill-btn ag-pill-add');
        more.setAttribute('aria-pressed', String(seatCustom)); group.append(more); form.append(group);
        let modelBox = null;
        if (seatCustom) {
          const field = el('label', 'ag-field'); modelBox = el('input', 'ag-input');
          modelBox.type = 'text'; modelBox.autocomplete = 'off'; modelBox.spellcheck = false; modelBox.maxLength = 160; modelBox.placeholder = 'provider/model#variant'; modelBox.value = seatDraft;
          modelBox.dataset.seatModel = ''; modelBox.dataset.saved = ''; modelBox.addEventListener('input', () => { seatDraft = modelBox.value; });
          field.append(el('span', 'ag-form-label', 'Any other model'), modelBox); form.append(field);
        }
        const angle = el('label', 'ag-field'), promptBox = el('input', 'ag-input');
        promptBox.type = 'text'; promptBox.autocomplete = 'off'; promptBox.maxLength = 600; promptBox.placeholder = 'Angle or focus (optional)'; promptBox.value = seatPrompt;
        promptBox.dataset.seatPrompt = ''; promptBox.dataset.saved = ''; promptBox.addEventListener('input', () => { seatPrompt = promptBox.value; });
        angle.append(el('span', 'ag-form-label', 'Angle'), promptBox); form.append(angle);
        const create = () => {
          const spec = seatCustom ? (modelBox?.value || '').trim() : seatModel;
          if (!MODEL_SPEC.test(spec)) { setupWhere = where; setupLine = { kind: 'error', text: 'Choose a model, or write provider/model, or provider/model#variant.' }; setupUndo = null; forceDetail(); return; }
          if (setupBusy.size) return;
          const request = { op: 'seat-add', model: spec }, angleText = promptBox.value.trim();
          if (angleText) request.prompt = angleText;
          setupRefocus = () => detailScroll.querySelector('[data-seat-add]');
          setupWrite(setupAction, request, where, reply => {
            seatFormOpen = false; seatModel = ''; seatCustom = false; seatDraft = ''; seatPrompt = '';
            const added = typeof reply?.seat === 'string' && reply.seat ? reply.seat : 'a new seat';
            setupLine = { kind: 'ok', text: 'Added ' + added + ' (' + (shortModelLabel(spec) || spec) + '). ' + PRESET_APPLIES };
            setupUndo = typeof reply?.record === 'string' && reply.record ? { kind: 'seat', what: added + ' was added.', fn: () => setupAction, request: { op: 'preset-restore', record: reply.record }, undone: () => added + ' is gone again. ' + PRESET_APPLIES } : null;
          });
        };
        [modelBox, promptBox].forEach(box => box?.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); create(); } }));
        const buttons = el('div', 'ag-form-buttons');
        buttons.append(setupButton('Add seat', { seatCreate: '' }, create, 'ag-pill-btn ag-pill-primary'),
          setupButton('Cancel', { seatCancel: '' }, () => { seatFormOpen = false; seatCustom = false; setupLine = null; forceDetail(); detailScroll.querySelector('[data-seat-add]')?.focus({ preventScroll: true }); }, 'ag-pill-btn'));
        form.append(buttons); block.append(form);
      }
      parent.append(block); setupSaid(parent, where);
    }
    // In the run details: every agent of the active preset with its model; an agent opens to its dropdown choices.
    function renderModelsFold() {
      const setup = setupOf(); if (!setup || !setupAction || setup.override) return;
      const entries = Object.entries(setup.agent_models && typeof setup.agent_models === 'object' ? setup.agent_models : {}).filter(([name, model]) => name && typeof model === 'string' && model).slice(0, LIST_LIMIT);
      if (!entries.length) return;
      runFold('Models', 'models', String(entries.length), body => {
        entries.forEach(([name, model]) => {
          const row = el('div', 'ag-model-row'), open = modelOpen === name, where = 'models:' + name;
          row.dataset.modelRow = name;
          const liveAgent = snapshot?.agents?.find(item => item.name === name);
          const liveSpec = typeof liveAgent?.session_model === 'string' && liveAgent.session_model !== model ? liveAgent.session_model : '';
          const head = setupButton('', { modelAgent: name }, () => {
            modelOpen = open ? '' : name; forceDetail();
            [...detailScroll.querySelectorAll('[data-model-agent]')].find(item => item.dataset.modelAgent === name)?.focus({ preventScroll: true });
          }, 'ag-model-head');
          head.setAttribute('aria-expanded', String(open)); head.title = liveSpec || model;
          head.append(el('span', 'ag-file-chev', open ? '▾' : '▸'), el('span', 'ag-model-agent-name', name), el('span', 'ag-model-now', liveSpec ? (shortModelLabel(liveSpec) || liveSpec) + ' · chat' : (shortModelLabel(model) || model)));
          row.append(head);
          if (open) {
            if (liveSpec) row.append(el('p', 'ag-wear-fact ag-model-override', 'In this chat · preset default: ' + (shortModelLabel(model) || model)));
            const choices = modelList(setup, model);
            if (liveSpec && !choices.includes(liveSpec)) choices.unshift(liveSpec);
            row.append(modelPills(name, model, choices, where));
          }
          setupSaid(row, where);
          body.append(row);
        });
      });
    }
    function renderPresetBlock() {
      const setup = setupOf(); if (!setup) return;
      const block = runSection('Preset', 'preset'), active = typeof setup.preset === 'string' ? setup.preset : '';
      const names = (Array.isArray(setup.presets) ? setup.presets : []).filter(name => typeof name === 'string' && name).slice(0, LIST_LIMIT);
      const override = setup.override === 'env' ? 'the environment variable OH_MY_OPENCODE_SLIM_PRESET' : setup.override === 'project' ? 'a project config (.opencode/oh-my-opencode-slim)' : '';
      const editable = !!setupAction && !override;
      // One row: the name, a dropdown of the presets (the active one shown) and + New.
      if (!names.includes(presetPick) || presetPick === active || !editable) presetPick = '';
      const head = el('div', 'ag-preset-head'), select = el('select', 'ag-preset-select');
      select.dataset.presetSelect = ''; select.dataset.setupActive = active; select.setAttribute('aria-label', 'Preset');
      if (!active) { const none = el('option', '', 'No preset is set'); none.value = ''; select.append(none); }
      names.forEach(name => { const item = el('option', '', name === active ? name + ' (active)' : name); item.value = name; select.append(item); });
      if (!names.length) { const none = el('option', '', 'No presets'); none.value = ''; select.append(none); }
      select.value = presetPick || active; select.disabled = !editable || names.length < 2;
      select.addEventListener('change', () => {
        if (setupBusy.size) { select.value = presetPick || active; return; }
        presetPick = select.value === active ? '' : select.value; setupAsking = ''; setupLine = null; forceDetail();
        detailScroll.querySelector('[data-preset-select]')?.focus({ preventScroll: true });
      });
      head.append(block.querySelector('h3'), select);
      if (editable && names.length && !presetForm) head.append(setupButton('+ New', { presetNew: '' }, () => {
        if (setupBusy.size) return;
        presetForm = { base: '', defaultModel: '', models: {} }; setupAsking = ''; presetPick = ''; setupLine = null; forceDetail();
        detailScroll.querySelector('[data-preset-field]')?.focus({ preventScroll: true });
      }, 'ag-pill-btn ag-pill-add'));
      block.append(head);
      if (override) { const said = el('p', 'ag-wear-fact ag-setup-override', 'Set by ' + override + '; it overrides the preset, so switching here would change nothing.'); said.dataset.setupOverride = setup.override; block.append(said); }
      if (!names.length) block.append(el('p', 'ag-run-empty', 'No presets'));
      // A different preset is picked: Use and Remove for it, each asking once, on one line under the row.
      if (presetPick) {
        const name = presetPick, row = el('div', 'ag-preset-pick'), buttons = el('span', 'ag-form-buttons ag-pill-group');
        row.dataset.preset = name;
        if (setupAsking === 'preset:' + name) {
          row.dataset.asking = 'true';
          row.append(el('span', 'ag-setup-ask', 'Use ' + name + '? ' + PRESET_APPLIES));
          buttons.append(setupButton('Use', { setupConfirm: 'preset', setupName: name }, () => setupWrite(setupAction, { op: 'preset-switch', name }, 'preset', reply => {
            presetPick = '';
            setupLine = { kind: 'ok', text: 'Switched to ' + name + '. ' + PRESET_APPLIES };
            setupUndo = typeof reply?.record === 'string' && reply.record ? { kind: 'preset', what: 'The preset changed.', fn: () => setupAction, request: { op: 'preset-restore', record: reply.record }, undone: () => 'The preset is back to ' + (active || 'what it was') + '. ' + PRESET_APPLIES } : null;
          }), 'ag-pill-btn ag-pill-primary'), setupButton('Cancel', { setupCancel: '' }, setupCancel, 'ag-pill-btn'));
        } else if (setupAsking === 'premove:' + name) {
          row.dataset.asking = 'true';
          row.append(el('span', 'ag-setup-ask', 'Remove the preset ' + name + '? Undo puts it back.'));
          buttons.append(setupButton('Remove', { setupConfirm: 'preset-remove', setupName: name }, () => setupWrite(setupAction, { op: 'preset-remove', name }, 'preset', reply => {
            presetPick = '';
            setupLine = { kind: 'ok', text: 'Removed the preset ' + name + '.' };
            setupUndo = typeof reply?.record === 'string' && reply.record ? { kind: 'preset-remove', what: name + ' was removed.', fn: () => setupAction, request: { op: 'preset-restore', record: reply.record }, undone: () => 'The preset ' + name + ' is back.' } : null;
          }), 'ag-pill-btn ag-pill-danger'), setupButton('Cancel', { setupCancel: '' }, setupCancel, 'ag-pill-btn'));
        } else {
          row.append(el('span', 'ag-setup-name', name));
          buttons.append(setupButton('Use', { setupUse: name }, () => { if (!setupBusy.size) setupOpenAsk('preset:' + name); }, 'ag-pill-btn'));
          if (names.length > 1) buttons.append(setupButton('Remove', { presetRemove: name }, () => { if (!setupBusy.size) setupOpenAsk('premove:' + name); }, 'ag-pill-btn ag-pill-quiet'));
        }
        row.append(buttons); block.append(row);
      }
      if (editable && names.length && presetForm) block.append(presetFormBlock(names, active));
      setupSaid(block, 'preset');
    }
    // + New preset: build one here. A name; where it starts (From scratch: the active preset's agents, roles and prompts,
    // or a copy of another preset); a default model for every agent; and each agent's own model. The back end makes it
    // (preset-add, with `default_model` and `models` for what was changed) and does not make it the active one.
    function presetFormBlock(names, active) {
      const setup = setupOf(), form = el('div', 'ag-preset-form'), field = el('label', 'ag-field'), box = el('input', 'ag-input');
      form.dataset.presetForm = '';
      box.type = 'text'; box.autocomplete = 'off'; box.spellcheck = false; box.maxLength = 64; box.placeholder = 'fast-custom';
      box.dataset.setupField = 'preset'; box.dataset.presetField = 'name'; box.dataset.saved = ''; box.value = presetDraft;
      box.addEventListener('input', () => { presetDraft = box.value; });
      field.append(el('span', 'ag-form-label', 'Name'), box); form.append(field);
      form.append(el('span', 'ag-form-label', 'Start from'));
      const bases = el('div', 'ag-pill-group'); bases.setAttribute('role', 'group'); bases.setAttribute('aria-label', 'Start from');
      const refocus = query => () => detailScroll.querySelector(query);
      ['', ...names].forEach(name => {
        const button = setupButton(name || 'From scratch', { presetBase: name }, () => {
          presetForm.base = name; forceDetail();
          [...detailScroll.querySelectorAll('[data-preset-base]')].find(item => item.dataset.presetBase === name)?.focus({ preventScroll: true });
        }, 'ag-pill-btn');
        if (!name) button.title = 'The agents, roles and prompts of ' + (active || 'the active preset') + ', with the models you pick here';
        button.setAttribute('aria-pressed', String(name === presetForm.base)); bases.append(button);
      });
      form.append(bases);
      // The models: known only for the active preset (agent_models); another preset's own models stay unless changed here.
      const fromActive = !presetForm.base || presetForm.base === active, choices = modelList(setup, '');
      const roster = Object.entries(setup?.agent_models && typeof setup.agent_models === 'object' ? setup.agent_models : {}).filter(([agent, spec]) => agent && typeof spec === 'string' && spec).slice(0, LIST_LIMIT);
      const option = (select, value, label) => { const item = el('option', '', label); item.value = value; if (value) item.title = value; select.append(item); };
      const keepLabel = fromActive ? 'Keep each agent’s model' : 'As in ' + presetForm.base;
      if (choices.length) {
        const pick = el('label', 'ag-field ag-preset-default'), select = el('select', 'ag-input');
        select.dataset.presetDefaultModel = ''; select.dataset.setupField = 'preset-default';
        option(select, '', keepLabel); modelList(setup, presetForm.defaultModel).forEach(spec => option(select, spec, shortModelLabel(spec) || spec));
        select.value = presetForm.defaultModel; select.dataset.saved = select.value;
        select.addEventListener('change', () => {
          // A default applies to every agent of the draft: the agents' own picks give way to it.
          presetForm.defaultModel = select.value; presetForm.models = {}; select.dataset.saved = select.value;
          setupRefocus = null; forceDetail(); refocus('[data-preset-default-model]')()?.focus({ preventScroll: true });
        });
        pick.append(el('span', 'ag-form-label', 'Default model'), select); form.append(pick);
      }
      if (roster.length && choices.length) {
        form.append(el('span', 'ag-form-label', 'Agent models'));
        const list = el('div', 'ag-preset-agents'); list.setAttribute('role', 'group'); list.setAttribute('aria-label', 'Agent models');
        roster.forEach(([agent, spec]) => {
          const baseline = presetForm.defaultModel || (fromActive ? spec : ''), value = presetForm.models[agent] || baseline;
          const row = el('label', 'ag-preset-agent'), select = el('select', 'ag-input');
          select.dataset.presetAgentModel = agent; select.dataset.setupField = 'preset-agent'; select.setAttribute('aria-label', 'Model for ' + agent);
          if (!baseline) option(select, '', keepLabel);
          const specs = modelList(setup, value); if (baseline && !specs.includes(baseline)) specs.unshift(baseline);
          specs.forEach(item => option(select, item, shortModelLabel(item) || item));
          select.value = value; select.dataset.saved = select.value; select.title = value || keepLabel;
          select.addEventListener('change', () => {
            if (!select.value || select.value === baseline) delete presetForm.models[agent]; else presetForm.models[agent] = select.value;
            select.dataset.saved = select.value; select.title = select.value || keepLabel;
            row.dataset.changed = String(Object.hasOwn(presetForm.models, agent));
          });
          row.dataset.changed = String(Object.hasOwn(presetForm.models, agent));
          row.append(el('span', 'ag-preset-agent-name', agent), select); list.append(row);
        });
        form.append(list);
      }
      const create = () => {
        const name = box.value.trim(), base = presetForm.base && names.includes(presetForm.base) ? presetForm.base : '';
        if (!PRESET_ID.test(name)) { setupInvalid(box, 'preset', 'A preset name uses lowercase letters, digits and "-", starting with a letter or digit (64 characters at most).'); return; }
        if (names.includes(name)) { setupInvalid(box, 'preset', 'There is already a preset named ' + name + '.'); return; }
        const models = Object.fromEntries(Object.entries(presetForm.models).filter(([agent, spec]) => agent && MODEL_SPEC.test(spec)));
        const defaultModel = MODEL_SPEC.test(presetForm.defaultModel) ? presetForm.defaultModel : '', changed = Object.keys(models).length;
        const request = { op: 'preset-add', name, ...(base ? { base } : {}), ...(defaultModel ? { default_model: defaultModel } : {}), ...(changed ? { models } : {}) };
        setupWrite(setupAction, request, 'preset', reply => {
          presetDraft = ''; presetForm = null;
          const how = [defaultModel ? 'every agent on ' + (shortModelLabel(defaultModel) || defaultModel) : '', changed ? changed + (changed === 1 ? ' agent model' : ' agent models') + ' set' : ''].filter(Boolean).join(', ');
          setupLine = { kind: 'ok', text: 'Created ' + name + (base ? ', a copy of ' + base : ' from scratch') + (how ? ' (' + how + ')' : '') + '. Pick it in the Preset menu to make it the active one.' };
          setupUndo = typeof reply?.record === 'string' && reply.record ? { kind: 'preset-add', what: name + ' was created.', fn: () => setupAction, request: { op: 'preset-restore', record: reply.record }, undone: () => 'The preset ' + name + ' is removed again.' } : null;
        });
      };
      box.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); create(); } });
      const buttons = el('div', 'ag-form-buttons ag-pill-group');
      buttons.append(setupButton('Create', { presetCreate: '' }, create, 'ag-pill-btn ag-pill-primary'), setupButton('Cancel', { presetCancel: '' }, () => { presetForm = null; presetDraft = ''; forceDetail(); }, 'ag-pill-btn'));
      form.append(buttons);
      return form;
    }
    function renderSavedBlock() {
      const setup = setupOf(); if (!setup) return;
      const saved = (Array.isArray(setup.saved) ? setup.saved : []).filter(item => item && typeof item.name === 'string' && item.name).slice(0, LIST_LIMIT);
      // Tucked in a fold like Models and Files, with how many are kept on its heading; a press inside it keeps it open.
      runFold('Saved setups', 'setups', saved.length, block => {
      const list = el('ul', 'ag-setup-list'); block.append(list);
      saved.forEach(item => {
        const row = el('li', 'ag-setup-row ag-saved-row'); row.dataset.savedSetup = item.name; const damaged = item.damaged === true || (typeof item.damaged === 'string' && item.damaged !== ''); row.dataset.damaged = String(damaged);
        const when = typeof item.saved === 'string' ? item.saved.slice(0, 10) : '';
        row.append(el('span', 'ag-setup-name', item.name), el('span', 'ag-setup-meta', [when, item.preset ? 'preset ' + item.preset : ''].filter(Boolean).join(' · ')));
        if (damaged) row.append(el('span', 'ag-setup-tag ag-setup-damaged', 'damaged: cannot be restored'));
        if (setupAction) {
          const ownAsk = setupAsking.endsWith(':' + item.name) ? setupAsking.split(':')[0] : '';
          if (ownAsk === 'restore' || ownAsk === 'remove') {
            row.dataset.asking = 'true';
            row.append(el('span', 'ag-setup-ask', ownAsk === 'restore' ? 'Restore ' + item.name + '? It replaces the preset file, the agents, groups and paths in use now with the saved ones; Undo puts them back.' : 'Remove ' + item.name + '? It is moved to the backups; Undo brings it back.'));
            const buttons = el('span', 'ag-form-buttons');
            const request = { op: ownAsk, name: item.name, ...(typeof item.rev === 'string' && item.rev ? { expect: item.rev } : {}) };
            buttons.append(setupButton(ownAsk === 'restore' ? 'Restore' : 'Remove', { setupConfirm: ownAsk, setupName: item.name }, () => setupWrite(setupAction, request, 'saved', reply => {
              setupLine = { kind: 'ok', text: ownAsk === 'restore' ? (reply?.changed === false ? 'Nothing to change: the files are already as saved.' : 'Restored ' + item.name + '. ' + PRESET_APPLIES) : 'Removed ' + item.name + '.' };
              setupUndo = reply?.changed !== false && typeof reply?.record === 'string' && reply.record ? { kind: ownAsk, what: ownAsk === 'restore' ? 'The setup was restored.' : item.name + ' was removed.', fn: () => setupAction, request: { op: 'undo', record: reply.record }, undone: () => ownAsk === 'restore' ? 'The files are back as they were before the restore.' : item.name + ' is back.' } : null;
            }), 'ag-form-submit'), setupButton('Cancel', { setupCancel: '' }, setupCancel));
            row.append(buttons);
          } else {
            const buttons = el('span', 'ag-form-buttons');
            if (!damaged) buttons.append(setupButton('Restore', { setupRestore: item.name }, () => { if (!setupBusy.size) setupOpenAsk('restore:' + item.name); }));
            buttons.append(setupButton('Remove', { setupRemove: item.name }, () => { if (!setupBusy.size) setupOpenAsk('remove:' + item.name); }));
            row.append(buttons);
          }
        }
        list.append(row);
      });
      if (!saved.length) block.append(el('p', 'ag-run-empty', 'None saved'));
      if (setupAction) {
        const names = new Set(saved.map(item => item.name)), field = el('label', 'ag-field ag-setup-save'), box = el('input', 'ag-input');
        box.type = 'text'; box.autocomplete = 'off'; box.spellcheck = false; box.maxLength = 80; box.placeholder = 'cheap-week';
        box.dataset.setupField = 'save'; box.dataset.saved = ''; box.value = setupDraft;
        box.addEventListener('input', () => { setupDraft = box.value; });
        field.append(el('span', 'ag-form-label', 'Save current as…'), box);
        const replacing = setupAsking.startsWith('replace:') ? setupAsking.slice(8) : '';
        const send = (name, replace) => {
          const found = saved.find(item => item.name === name);
          setupWrite(setupAction, { op: 'save', name, ...(replace ? { replace: true } : {}), ...(replace && typeof found?.rev === 'string' && found.rev ? { expect: found.rev } : {}) }, 'saved', reply => {
            setupDraft = ''; setupLine = { kind: 'ok', text: (replace ? 'Replaced ' : 'Saved ') + name + (Number.isInteger(reply?.files) ? ' (' + reply.files + ' files).' : '.') };
            setupUndo = typeof reply?.record === 'string' && reply.record ? { kind: 'save', what: name + ' was saved.', fn: () => setupAction, request: { op: 'undo', record: reply.record }, undone: () => replace ? name + ' is back as it was.' : name + ' is removed again.' } : null;
          });
        };
        const save = () => {
          const name = box.value.trim();
          if (!SETUP_NAME.test(name)) { setupInvalid(box, 'saved', 'A setup name uses lowercase letters, digits and "-", starting with a letter or digit (80 characters at most).'); return; }
          if (names.has(name)) { setupAsking = 'replace:' + name; setupLine = null; forceDetail(); detailScroll.querySelector('[data-setup-confirm]')?.focus({ preventScroll: true }); return; }
          send(name, false);
        };
        box.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); save(); } });
        const actions = el('div', 'ag-form-actions'), buttons = el('div', 'ag-form-buttons');
        if (replacing) {
          actions.dataset.asking = 'true';
          actions.append(el('span', 'ag-setup-ask', 'A setup named ' + replacing + ' exists. Replace it? The old one is kept in the backups; Undo puts it back.'));
          buttons.append(setupButton('Replace', { setupConfirm: 'replace', setupName: replacing }, () => send(replacing, true), 'ag-form-submit'), setupButton('Cancel', { setupCancel: '' }, setupCancel));
        } else buttons.append(setupButton('Save', { setupSave: '' }, save, 'ag-form-submit'));
        actions.append(buttons); field.append(actions); block.append(field);
      }
      setupSaid(block, 'saved');
      });
    }
    // The blocks, below the totals of the run details. Not drawn without the snapshot's field or the host's action.
    function renderSetupPlace() { renderModeBlock(); renderLimitBlock(); renderPresetBlock(); renderModelsFold(); renderFilesFold(); renderSavedBlock(); }
    // ---- end n10 ----
    // ---- files: a read-only browser of the toolkit's and the project's files (actions.files), in the run details ----
    // Reading only (so it works in 3D too): { op: 'list', root, path } and { op: 'read', root, path }. A folder opens to its
    // entries, read when first opened and kept until Refresh; a file opens in a viewer inside the section, its text set as
    // text, never as markup. Names and contents are the back end's words.
    const FILES_DEPTH = 8, FILES_ROOTS = [['toolkit', 'Toolkit'], ['project', 'Project']];
    const files = { root: 'toolkit', cache: new Map(), loading: new Set(), open: new Set(), viewing: null, last: '', filter: '' };
    function filesReset() { files.cache.clear(); files.loading.clear(); files.open.clear(); files.viewing = null; files.last = ''; files.filter = ''; }
    // The filter: a case-insensitive substring of an entry's name or path, over what is loaded. A folder stays when it
    // matches or a loaded entry below it does (a folder is not opened by the filter and nothing is read for it).
    function filesMatch(rootName, entry, needle, depth) {
      if (entry.name.toLowerCase().includes(needle) || entry.path.toLowerCase().includes(needle)) return true;
      if (entry.kind !== 'dir' || depth >= FILES_DEPTH) return false;
      const below = files.cache.get(rootName + ':' + entry.path);
      return !!below?.entries?.some(item => filesMatch(rootName, item, needle, depth + 1));
    }
    function filesList(rootName, path) {
      const key = rootName + ':' + path;
      if (!filesAction || files.cache.has(key) || files.loading.has(key)) return;
      files.loading.add(key);
      ask(filesAction, { op: 'list', root: rootName, path }).then(reply => {
        if (!alive) return;
        const entries = (Array.isArray(reply.entries) ? reply.entries : []).filter(item => item && typeof item.name === 'string' && item.name && typeof item.path === 'string' && (item.kind === 'dir' || item.kind === 'file')).slice(0, LIST_LIMIT)
          .map(item => ({ name: item.name, path: item.path, kind: item.kind, size: item.size })).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'dir' ? -1 : 1) || a.name.localeCompare(b.name));
        files.cache.set(key, { entries, label: typeof reply.label === 'string' ? reply.label : '' });
      }, error => { if (alive) files.cache.set(key, { error: sentence(message(error, 'The files could not be listed')) }); })
        .then(() => { files.loading.delete(key); if (alive) filesDraw(); });
    }
    function filesRead(rootName, path) {
      if (!filesAction) return;
      const mine = { root: rootName, path, loading: true }; files.viewing = mine; files.last = path; filesDraw(() => detailScroll.querySelector('[data-file-back]'));
      ask(filesAction, { op: 'read', root: rootName, path }).then(reply => {
        if (!alive || files.viewing !== mine) return;
        Object.assign(mine, { loading: false, size: Number.isFinite(Number(reply.size)) ? Number(reply.size) : null, truncated: reply.truncated === true, text: typeof reply.text === 'string' ? reply.text : text(reply.text) });
      }, error => { if (alive && files.viewing === mine) Object.assign(mine, { loading: false, error: sentence(message(error, 'The file could not be read')) }); })
        .then(() => { if (alive && files.viewing === mine) filesDraw(() => detailScroll.querySelector('[data-file-back]')); });
    }
    function filesDraw(focus) { const holder = detailScroll.querySelector('[data-files-body]'); if (holder) filesFill(holder, focus); }
    function filesTree(parent, rootName, path, depth) {
      const found = files.cache.get(rootName + ':' + path);
      if (!found) { filesList(rootName, path); const note = el('p', 'ag-file-note', 'Loading…'); note.dataset.filesLoading = ''; parent.append(note); return; }
      if (found.error) { const note = el('p', 'ag-file-note ag-form-error', found.error); note.setAttribute('role', 'alert'); parent.append(note); return; }
      if (!found.entries.length) { parent.append(el('p', 'ag-file-note', 'Empty')); return; }
      const needle = files.filter.trim().toLowerCase(), shown = needle ? found.entries.filter(entry => filesMatch(rootName, entry, needle, depth)) : found.entries;
      if (!shown.length) { if (!depth) { const note = el('p', 'ag-file-note', 'No matching files'); note.dataset.filesNone = ''; parent.append(note); } return; }
      shown.forEach(entry => {
        // Each entry is an item holding its row and, when it is an open folder, its branch: the item draws the connector to its row.
        const item = el('div', 'ag-file-item');
        const row = el('button', 'ag-file-row'); row.type = 'button'; row.title = entry.path;
        if (entry.kind === 'dir') {
          const key = rootName + ':' + entry.path, open = files.open.has(key), deep = depth >= FILES_DEPTH;
          row.classList.add('ag-file-dir'); row.dataset.fileDir = entry.path; row.setAttribute('aria-expanded', String(open && !deep));
          row.append(el('span', 'ag-file-chev', open && !deep ? '▾' : '▸'), el('span', 'ag-file-name', entry.name));
          if (deep) row.disabled = true;
          row.addEventListener('click', () => {
            if (files.open.has(key)) files.open.delete(key); else files.open.add(key);
            filesDraw(() => [...detailScroll.querySelectorAll('[data-file-dir]')].find(item => item.dataset.fileDir === entry.path));
          });
          item.append(row);
          if (open && !deep) { const children = el('div', 'ag-file-children'); children.setAttribute('role', 'group'); children.setAttribute('aria-label', entry.name); filesTree(children, rootName, entry.path, depth + 1); item.append(children); }
        } else {
          row.classList.add('ag-file-leaf'); row.dataset.fileOpen = entry.path;
          row.append(el('span', 'ag-file-chev', ''), el('span', 'ag-file-name', entry.name));
          const size = fileSize(entry.size); if (size) row.append(el('span', 'ag-file-size', size));
          row.addEventListener('click', () => filesRead(rootName, entry.path));
          item.append(row);
        }
        parent.append(item);
      });
    }
    const FILES_KEYS = ['fileDir', 'fileOpen', 'filesRoot', 'filesRefresh', 'fileBack', 'fileCopy', 'filesFilterClear'];
    function filesFill(holder, focus) {
      // A control that has the focus keeps it when the section is drawn again (an answer comes after the press).
      const held = holder.contains(document.activeElement) ? document.activeElement : null, heldKey = held ? FILES_KEYS.find(key => key in held.dataset) : '';
      const parts = [], bar = el('div', 'ag-files-bar'), seg = el('div', 'ag-seg');
      seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Files of');
      FILES_ROOTS.forEach(([name, label]) => {
        const button = el('button', 'ag-seg-btn', label); button.type = 'button'; button.dataset.filesRoot = name; button.setAttribute('aria-pressed', String(files.root === name));
        button.addEventListener('click', () => { if (files.root === name) return; files.root = name; files.viewing = null; filesDraw(() => [...detailScroll.querySelectorAll('[data-files-root]')].find(item => item.dataset.filesRoot === name)); });
        seg.append(button);
      });
      const refresh = el('button', 'ag-pill-btn ag-files-refresh', 'Refresh'); refresh.type = 'button'; refresh.dataset.filesRefresh = '';
      refresh.addEventListener('click', () => {
        [...files.cache.keys()].filter(key => key.startsWith(files.root + ':')).forEach(key => files.cache.delete(key));
        files.viewing = null; filesDraw(() => detailScroll.querySelector('[data-files-refresh]'));
      });
      bar.append(seg, refresh); parts.push(bar);
      const view = files.viewing;
      // Typing in the filter field draws the list again, never the field itself, so the caret and the focus stay.
      const filterHeld = held && held.matches?.('[data-files-filter]') ? { start: held.selectionStart, end: held.selectionEnd } : null;
      if (view && view.root === files.root) {
        const head = el('div', 'ag-file-head'), back = el('button', 'ag-pill-btn', '← Back'); back.type = 'button'; back.dataset.fileBack = '';
        back.addEventListener('click', () => { const was = files.last; files.viewing = null; filesDraw(() => [...detailScroll.querySelectorAll('[data-file-open]')].find(item => item.dataset.fileOpen === was) || detailScroll.querySelector('[data-files-root]')); });
        const meta = el('span', 'ag-file-meta'); meta.append(el('span', 'ag-file-path', view.path));
        if (!view.loading && !view.error) { const size = fileSize(view.size); if (size || view.truncated) meta.append(el('span', 'ag-file-size', [size, view.truncated ? '(truncated)' : ''].filter(Boolean).join(' '))); }
        const copy = el('button', 'ag-pill-btn ag-file-copy', view.copied ? 'Copied' : 'Copy path'); copy.type = 'button'; copy.dataset.fileCopy = '';
        copy.addEventListener('click', () => {
          // The relative path only. "Copied" only once the clipboard says it has it; a clipboard that is missing or refuses is no
          // alert, only a quiet "Copy failed" on the button for a moment.
          const done = ok => {
            if (!alive) return;
            view.copied = ok; copy.textContent = ok ? 'Copied' : 'Copy failed';
            later(() => { view.copied = false; if (copy.isConnected) copy.textContent = 'Copy path'; }, 1600);
          };
          copyText(view.path).then(done, () => done(false));
        });
        head.append(back, copy, meta); parts.push(head);
        if (view.loading) parts.push(el('p', 'ag-file-note', 'Loading…'));
        else if (view.error) { const note = el('p', 'ag-file-note ag-form-error', view.error); note.setAttribute('role', 'alert'); parts.push(note); }
        else { const pre = el('pre', 'ag-file-view'); if (!synFill(pre, view.text, synLang(view.path))) pre.textContent = view.text; pre.tabIndex = 0; pre.setAttribute('aria-label', 'Contents of ' + view.path); parts.push(pre); }
      } else {
        const tree = () => { const box = el('div', 'ag-file-tree'); box.setAttribute('role', 'group'); box.setAttribute('aria-label', 'Files'); box.dataset.filesRootShown = files.root; filesTree(box, files.root, '', 0); return box; };
        const row = el('div', 'ag-files-filter'), box = el('input', 'ag-input'), clear = el('button', 'ag-pill-btn', 'Clear'), shown = tree();
        box.type = 'text'; box.value = files.filter; box.placeholder = 'Filter files…'; box.dataset.filesFilter = ''; box.setAttribute('aria-label', 'Filter files'); box.autocomplete = 'off'; box.spellcheck = false;
        clear.type = 'button'; clear.dataset.filesFilterClear = '';
        const apply = () => { holder.querySelector('.ag-file-tree')?.replaceWith(tree()); };
        box.addEventListener('input', () => { files.filter = box.value; apply(); });
        clear.addEventListener('click', () => { files.filter = ''; box.value = ''; apply(); box.focus({ preventScroll: true }); });
        row.append(box, clear); parts.push(row, shown);
      }
      holder.replaceChildren(...parts);
      const wanted = focus?.() || (filterHeld ? holder.querySelector('[data-files-filter]') : null) || (heldKey ? [...holder.querySelectorAll('button')].find(item => item.dataset[heldKey] === held.dataset[heldKey] && heldKey in item.dataset) : null);
      wanted?.focus({ preventScroll: true });
      if (filterHeld && wanted?.matches('[data-files-filter]') && filterHeld.start !== null) { try { wanted.setSelectionRange(filterHeld.start, filterHeld.end); } catch (error) { /* not a text field */ } }
    }
    function renderFilesFold() {
      if (!filesAction) return;
      runFold('Files', 'files', '', body => { const holder = el('div', 'ag-files'); holder.dataset.filesBody = ''; body.append(holder); filesFill(holder); });
    }
    // ---- end files ----
    // ---- n24: improvement proposals, in the Learning area (actions.improve) ----
    // One row per proposal, newest first; a row opens to why, the evidence, the evaluation, each change as a unified diff,
    // the history and the actions its state allows. Everything shown is what the back end last said: a write's answer is
    // the proposal as it now is, a refusal is said in plain words beside the buttons, and the row is read again after it.
    // The host's action takes `{ op: 'read' }` (the list), `{ op: 'read', id }` (one, with its diffs) and
    // `{ op: 'approve' | 'reject' | 'reopen' | 'revert', id, note? }` (WEB_API.md, /api/improve). No timer, no motion.
    // The page (index.html) passes no `improve` action: on http(s) with a writing host it reads and writes /api/improve itself.
    const improveFetch = async request => {
      const path = typeof options.improveUrl === 'string' && options.improveUrl ? options.improveUrl : '/api/improve';
      const read = request.op === 'read';
      const response = await fetch(read ? path + (request.id ? '?id=' + encodeURIComponent(request.id) : '') : path, read ? { cache: 'no-store' }
        : { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: request.op, id: request.id, ...(request.note ? { note: request.note } : {}) }) });
      let data = null;
      try { data = await response.json(); } catch (_) { /* the status says it */ }
      if (!response.ok || !data || data.error) throw Object.assign(new Error(data?.error || 'The proposals could not be read or changed (' + response.status + ')'), { status: response.status });
      return data;
    };
    const improveAction = action('improve') || (options.actions && typeof fetch === 'function' && /^https?:$/.test(typeof location === 'object' ? location.protocol : '') ? improveFetch : null);
    const PROPOSAL_FRESH_MS = 10000, DIFF_LINES = 300;
    const proposals = { list: null, at: 0, loading: false, error: '' };
    const proposalFull = new Map(), proposalNotes = new Map(), proposalDraft = new Map(), proposalReading = new Set(), proposalBusy = new Set();
    let proposalOpen = '', proposalAsking = null, proposalWanted = '';
    const proposalWaiting = item => item.state === 'drafted' || item.state === 'evaluated';
    const waitingProposals = () => (proposals.list || []).filter(proposalWaiting).length;
    const proposalHere = () => !!improveAction && alive && (selected?.type === 'learning' || selected?.type === 'run');
    // The list entry a whole proposal stands for.
    function proposalEntry(full) {
      return { id: full.id, created: full.created, title: full.title, state: full.state, summary: full.summary, added: full.added, removed: full.removed, files: (full.files || []).map(file => file.path) };
    }
    function proposalTake(full) {
      if (!full || typeof full.id !== 'string') return;
      proposalFull.set(full.id, full);
      const list = (proposals.list || []).filter(item => item.id !== full.id); list.push(proposalEntry(full));
      proposals.list = list.sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
    }
    // The list, read again when it is older than a few seconds (or when asked); drawn again only when it changed.
    function proposalsLoad(force) {
      if (!improveAction || proposals.loading || (!force && proposals.list && Date.now() - proposals.at < PROPOSAL_FRESH_MS)) return;
      proposals.loading = true;
      const before = JSON.stringify([proposals.list, proposals.error]);
      ask(improveAction, { op: 'read' }).then(reply => {
        if (!alive) return;
        proposals.list = (Array.isArray(reply.proposals) ? reply.proposals : []).filter(item => item && typeof item.id === 'string').sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
        proposals.error = '';
      }, error => {
        if (!alive) return;
        proposals.error = sentence(message(error, 'The proposals could not be read'));
      }).then(() => {
        proposals.loading = false; proposals.at = Date.now();
        if (alive && before !== JSON.stringify([proposals.list, proposals.error]) && proposalHere()) forceDetail();
      });
    }
    // One proposal read whole (its diffs are against the files as they are now).
    function proposalRead(id) {
      if (!improveAction || proposalReading.has(id)) return;
      proposalReading.add(id);
      ask(improveAction, { op: 'read', id }).then(reply => { if (alive) { proposalTake(reply); proposalNotes.delete(id + ':read'); } },
        error => { if (alive) proposalNotes.set(id + ':read', { kind: 'error', text: sentence(message(error, 'The proposal could not be read')) }); })
        .then(() => { proposalReading.delete(id); if (alive && proposalHere() && proposalOpen === id) forceDetail(); });
    }
    function proposalRedraw(wanted = '') { proposalWanted = wanted; forceDetail(); }
    // One write: ask, take the answer as the proposal's state, say what happened, read the snapshot again.
    function proposalWrite(id, op, note, said) {
      if (!improveAction || proposalBusy.size) return;
      proposalBusy.add(id); proposalNotes.delete(id);
      let wanted = id + ':head';
      proposalRedraw(wanted);
      ask(improveAction, { op, id, ...(note ? { note } : {}) }).then(async reply => {
        if (!alive) return;
        proposalTake(reply); proposalAsking = null; proposalDraft.delete(id);
        proposalNotes.set(id, { kind: 'ok', text: said(reply) });
        try { await afterChange(); } catch (_) { /* the refusal of a refresh is said by the next one */ }
      }, error => {
        if (!alive) return;
        proposalNotes.set(id, { kind: 'error', text: sentence(message(error, 'Not changed')) });
        if (op !== 'reject') proposalAsking = null;
        wanted = id + ':head';
        proposalRead(id); proposalsLoad(true); // what the refusal says may be that it changed elsewhere: show it as it is now
      }).then(() => { proposalBusy.delete(id); if (alive) proposalRedraw(wanted); });
    }
    const PROPOSAL_STATE = { drafted: 'drafted', evaluated: 'evaluated', applied: 'applied', rejected: 'rejected', reverted: 'reverted' };
    const PROPOSAL_VERDICT = {
      better: 'Better: the held-out pass rate is higher and the tune rate is not lower.',
      'better on tune only': 'Better on tune only: the tune rate is higher but the held-out rate did not move, so the fix is not confirmed on cases it was not written from.',
      worse: 'Worse: it passes fewer than before on the tune or the held-out cases.',
      'no difference': 'No difference in the pass rates.',
      'not enough runs': 'Not enough runs to judge: at least 2 held-out results before and after are needed.'
    };
    // The four counts the verdict rests on, in words: "held-out 3/9 → 3/9 · tune 3/6 → 5/6".
    function proposalCounts(summary) {
      const side = (label, pair) => pair && Array.isArray(pair.before) && Array.isArray(pair.after) && (Number(pair.before[1]) > 0 || Number(pair.after[1]) > 0) ? label + ' ' + passes(pair.before).replace(' / ', '/') + ' → ' + passes(pair.after).replace(' / ', '/') : '';
      return [side('held-out', summary?.held_out), side('tune', summary?.tune)].filter(Boolean).join(' · ');
    }
    const passes = pair => Array.isArray(pair) && Number(pair[1]) > 0 ? Number(pair[0]) + ' / ' + Number(pair[1]) : '—';
    // The unified diff as rows with a sign in a gutter (+ added, - removed), so colour is never the only difference.
    function diffBox(file, mode = 'unified') {
      const lines = String(file.diff || '').split('\n'); if (lines[lines.length - 1] === '') lines.pop();
      if (lines[0]?.startsWith('--- ') && lines[1]?.startsWith('+++ ')) lines.splice(0, 2);
      const box = el('div', 'ag-diff'); box.tabIndex = 0; box.setAttribute('role', 'region'); box.setAttribute('aria-label', 'Changes to ' + text(file.path));
      if (!lines.length) { box.append(el('p', 'ag-diff-none', file.diff_against === 'backup' ? 'The backup and the new text are the same.' : 'No difference from the file as it is now.')); return box; }
      // Warm syntax colour by the file's kind (the path, or the artifact's own name); a file of a kind not known stays plain.
      const lang = typeof file.lang === 'string' ? file.lang : synLang(file.path), before = { block: false }, after = { block: false }, rows = [];
      lines.slice(0, DIFF_LINES).forEach(line => {
        const kind = line.startsWith('@@') ? 'hunk' : line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line[0] === '\\' ? 'note' : 'same';
        // An open /* comment belongs to one side: the old text (deleted and context lines) or the new (added and context); a hunk starts both afresh.
        if (kind === 'hunk') before.block = after.block = false;
        rows.push({ kind, row: diffRow(kind, line, lang, kind === 'add' ? after : before) });
        if (kind === 'same') after.block = before.block;
      });
      if (lang) box.dataset.syntax = lang;
      if (mode === 'split') { box.dataset.layout = 'split'; diffSplit(box, rows); } else rows.forEach(item => box.append(item.row));
      if (lines.length > DIFF_LINES) box.append(el('p', 'ag-diff-none', '+' + (lines.length - DIFF_LINES) + ' more lines not shown.' + (file.proposal ? ' The whole diff: agentgraph improve show ' + text(file.proposal) : '')));
      return box;
    }
    function proposalTable(full) {
      const summary = full.summary || {}, rows = full.evaluation || {};
      const mean = phase => { const known = (Array.isArray(rows[phase]) ? rows[phase] : []).map(row => row?.cost).filter(value => typeof value === 'number' && Number.isFinite(value)); return known.length ? cost(known.reduce((sum, value) => sum + value, 0) / known.length) : ''; };
      const table = el('table', 'ag-eval'), head = el('tr');
      head.append(el('th'), el('th', '', 'Before'), el('th', '', 'After')); head.children[1].scope = head.children[2].scope = 'col'; head.firstChild.append(el('span', 'ag-eval-unit', 'passed / total'));
      const body = el('tbody'), line = (label, before, after) => { const tr = el('tr'), th = el('th', '', label); th.scope = 'row'; tr.append(th, el('td', '', before || '—'), el('td', '', after || '—')); body.append(tr); };
      line('Tune', passes(summary.tune?.before), passes(summary.tune?.after));
      line('Held-out', passes(summary.held_out?.before), passes(summary.held_out?.after));
      if (mean('before') || mean('after')) line('Cost per run', mean('before'), mean('after'));
      table.append(el('thead'), body); table.firstChild.append(head);
      return table;
    }
    function proposalControl(label, id, kind, onPress, className = 'ag-form-submit') {
      const button = setupButton(label, { proposalControl: id + ':' + kind, proposalAction: kind }, onPress, className);
      if (proposalBusy.has(id)) button.setAttribute('aria-disabled', 'true');
      return button;
    }
    function proposalActions(body, full) {
      const id = full.id, state = full.state, busy = () => proposalBusy.size > 0;
      const box = el('div', 'ag-proposal-actions'); body.append(box);
      const writes = (full.files || []).map(file => text(file.path));
      const open = kind => { if (busy()) return; proposalAsking = { id, kind }; proposalNotes.delete(id); proposalRedraw(id + ':' + (kind === 'approve' ? 'confirm' : 'reason')); };
      const asking = proposalAsking && proposalAsking.id === id ? proposalAsking.kind : '';
      const done = (kind, reply) => kind === 'approve' ? 'Approved. ' + plural(writes.length, 'file was', 'files were') + ' written' + (reply.applications?.length ? '; the backup is in ' + text(reply.applications[reply.applications.length - 1].backup) + '.' : '.')
        : kind === 'reject' ? 'Rejected. No file was changed. Reopen puts it back.' : kind === 'revert' ? 'Reverted. The files are as they were before it was applied. Approve again puts it back.'
        : 'Reopened: it is ' + text(reply.state) + ' again.';
      if (asking === 'approve' && (state === 'drafted' || state === 'evaluated' || state === 'reverted')) {
        const dialog = el('div', 'ag-proposal-ask'); dialog.setAttribute('role', 'group'); dialog.setAttribute('aria-label', 'Confirm approval');
        dialog.append(el('p', '', 'Approve this? It writes ' + (writes.length === 1 ? 'this file' : 'these ' + writes.length + ' files') + ': ' + writes.join(', ') + '. A backup of each existing file is made first; Revert puts the originals back.'));
        const buttons = el('span', 'ag-form-buttons');
        buttons.append(proposalControl('Approve and write', id, 'confirm', () => proposalWrite(id, 'approve', '', reply => done('approve', reply))),
          proposalControl('Cancel', id, 'cancel', () => { proposalAsking = null; proposalRedraw(id + ':approve'); }, 'ag-text-button'));
        dialog.append(buttons); box.append(dialog); return;
      }
      if (asking === 'reject' && (state === 'drafted' || state === 'evaluated')) {
        const dialog = el('div', 'ag-proposal-ask'), field = el('label', 'ag-field'), input = el('input', 'ag-input');
        input.type = 'text'; input.maxLength = 300; input.autocomplete = 'off'; input.dataset.proposalField = id; input.dataset.proposalControl = id + ':reason'; input.value = proposalDraft.get(id) || '';
        input.addEventListener('input', () => { proposalDraft.set(id, input.value); });
        field.append(el('span', 'ag-form-label', 'Why reject it? A few words, kept with the proposal.'), input);
        const send = () => {
          const reason = input.value.trim();
          if (!reason) { proposalNotes.set(id, { kind: 'error', text: 'Say in a few words why, so the reason is kept.' }); proposalRedraw(id + ':reason'); return; }
          proposalWrite(id, 'reject', reason, reply => done('reject', reply));
        };
        input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); send(); } });
        const buttons = el('span', 'ag-form-buttons');
        buttons.append(proposalControl('Reject', id, 'send', send), proposalControl('Cancel', id, 'cancel', () => { proposalAsking = null; proposalRedraw(id + ':reject'); }, 'ag-text-button'));
        dialog.append(field, buttons); box.append(dialog); return;
      }
      const buttons = el('span', 'ag-form-buttons');
      if (state === 'drafted' || state === 'evaluated' || state === 'reverted') {
        buttons.append(proposalControl(state === 'reverted' ? 'Approve again' : 'Approve', id, 'approve', () => open('approve')));
        if (state !== 'reverted') buttons.append(proposalControl('Reject', id, 'reject', () => open('reject')));
      } else if (state === 'applied') buttons.append(proposalControl('Revert', id, 'revert', () => proposalWrite(id, 'revert', '', reply => done('revert', reply))));
      else if (state === 'rejected') buttons.append(proposalControl('Reopen', id, 'reopen', () => proposalWrite(id, 'reopen', '', reply => done('reopen', reply))));
      box.append(buttons);
    }
    function proposalBody(row, full) {
      const body = el('div', 'ag-proposal-body');
      const part = (label, child) => { const item = el('section', 'ag-proposal-part'); item.append(el('h4', '', label)); if (child) item.append(child); body.append(item); return item; };
      part('Why', el('p', 'ag-proposal-why', text(full.why) || '—'));
      const evidence = full.evidence || {}, refs = [['Cases', evidence.cases], ['Notes', evidence.notes], ['Runs', evidence.runs]].filter(([, list]) => Array.isArray(list) && list.length);
      const quotes = Array.isArray(evidence.quotes) ? evidence.quotes.filter(Boolean) : [];
      const proof = part('Evidence');
      refs.forEach(([label, list]) => { const line = el('p', 'ag-proposal-ref'); line.append(el('span', 'ag-proposal-ref-label', label), el('span', '', list.map(text).join(', '))); proof.append(line); });
      quotes.forEach(quote => proof.append(el('p', 'ag-note', text(quote))));
      if (!refs.length && !quotes.length) proof.append(el('p', 'ag-run-empty', 'None given'));
      const evaluation = part('Evaluation'); evaluation.append(proposalTable(full));
      const verdict = el('p', 'ag-proposal-verdictline'); verdict.dataset.verdict = text(full.summary?.verdict);
      verdict.append(el('span', 'ag-proposal-verdicttext', PROPOSAL_VERDICT[full.summary?.verdict] || text(full.summary?.text)));
      const tally = proposalCounts(full.summary); if (tally) verdict.append(el('span', 'ag-proposal-counts', tally));
      evaluation.append(verdict);
      (full.files || []).forEach(file => {
        const item = part('Change');
        const head = el('p', 'ag-proposal-file'); head.append(el('code', 'ag-proposal-path', text(file.path)), el('span', 'ag-proposal-size', '+' + (Number(file.added) || 0) + ' -' + (Number(file.removed) || 0)));
        item.append(head);
        if (file.error) item.append(el('p', 'ag-form-error', sentence(plainWords(text(file.error)))));
        else if (full.state !== 'applied' && file.base_matches === false) item.append(el('p', 'ag-proposal-warn', 'This file changed since the proposal was drafted, so Approve will be refused.'));
        else if (full.state === 'applied' && file.after_matches === false) item.append(el('p', 'ag-proposal-warn', 'This file was edited after the proposal was applied, so Revert will be refused.'));
        if (full.state === 'applied' && file.diff_against === 'file' && !file.error) item.append(el('p', 'ag-proposal-warn', 'The backup of this file is gone, so this compares with the file as it is now.'));
        item.append(diffBox({ ...file, proposal: full.id }));
      });
      const history = part('History');
      (Array.isArray(full.history) ? full.history : []).forEach(entry => {
        const line = el('div', 'ag-history-row'); line.append(el('span', 'ag-history-when', ago(entry.time)), el('span', 'ag-history-what', text(entry.state) + ' by ' + text(entry.who)), el('span', 'ag-history-note', text(entry.note)));
        line.title = text(entry.note); history.append(line);
      });
      const last = Array.isArray(full.applications) && full.applications.length ? full.applications[full.applications.length - 1] : null;
      if (last && full.state === 'applied') body.append(el('p', 'ag-proposal-backup', 'Backup of the files before this: ' + text(last.backup)));
      proposalActions(body, full);
      row.append(body);
    }
    function proposalRow(list, item) {
      const open = proposalOpen === item.id, full = proposalFull.get(item.id), shown = full || item;
      const row = el('div', 'ag-proposal'); row.dataset.proposal = item.id; row.dataset.state = shown.state; row.dataset.open = String(open);
      const head = el('button', 'ag-proposal-head'); head.type = 'button'; head.setAttribute('aria-expanded', String(open)); head.dataset.proposalControl = item.id + ':head';
      const verdict = text(shown.summary?.verdict);
      head.append(el('span', 'ag-proposal-title', text(shown.title) || item.id));
      const meta = el('span', 'ag-proposal-meta'), size = el('span', 'ag-proposal-size', '+' + (Number(shown.added) || 0) + ' -' + (Number(shown.removed) || 0));
      size.title = plural(Number(shown.added) || 0, 'line', 'lines') + ' added, ' + plural(Number(shown.removed) || 0, 'line', 'lines') + ' removed';
      const state = el('span', 'ag-proposal-state', PROPOSAL_STATE[shown.state] || text(shown.state)); state.dataset.waiting = String(proposalWaiting(shown));
      const outcome = el('span', 'ag-proposal-verdict', verdict); outcome.dataset.verdict = verdict;
      { const tally = proposalCounts(shown.summary); if (tally) outcome.title = tally; }
      meta.append(state, outcome, size, el('span', 'ag-proposal-age', ago(shown.created)));
      head.append(meta);
      head.addEventListener('click', () => {
        proposalOpen = open ? '' : item.id; proposalAsking = null;
        if (!open) proposalRead(item.id);
        proposalRedraw(item.id + ':head');
      });
      row.append(head);
      if (open) {
        const note = proposalNotes.get(item.id + ':read'), said = proposalNotes.get(item.id);
        const line = (kind, words) => { const item = el('p', (kind === 'error' ? 'ag-form-error' : 'ag-form-reason') + ' ag-proposal-line', words); item.dataset.proposalLine = kind; item.setAttribute('role', kind === 'error' ? 'alert' : 'status'); return item; };
        if (full) proposalBody(row, full);
        else row.append(note ? line('error', note.text) : el('p', 'ag-run-empty ag-proposal-line', 'Reading the proposal…'));
        const lines = [full && note ? line('error', note.text) : null, said ? line(said.kind, said.text) : proposalBusy.has(item.id) ? el('p', 'ag-form-reason ag-proposal-line', 'Waiting for the answer…') : null].filter(Boolean);
        const actions = row.querySelector('.ag-proposal-actions');
        lines.forEach(item => actions ? actions.before(item) : row.append(item));
      }
      list.append(row);
    }
    // The section: a line that counts what waits, then the rows. Not drawn without the host's action or the ledger.
    function renderProposals() {
      if (!improveAction || !snapshot?.learning) return;
      proposalsLoad(false);
      const block = runSection('Proposals', 'proposals'), list = proposals.list || [];
      const waiting = waitingProposals(), applied = list.filter(item => item.state === 'applied').length;
      const line = el('p', 'ag-learning-line ag-proposals-line', proposals.list ? [waiting ? waiting + ' waiting' : 'none waiting', applied ? applied + ' applied' : '', plural(list.length, 'proposal', 'proposals')].filter(Boolean).join(' · ') : proposals.error ? '' : 'Reading the proposals…');
      line.dataset.waiting = String(waiting); if (line.textContent) block.append(line);
      if (proposals.error) { const said = el('p', 'ag-form-error ag-proposal-line', proposals.error); said.setAttribute('role', 'alert'); said.dataset.proposalLine = 'error'; block.append(said); }
      const rows = el('div', 'ag-proposal-list'); block.append(rows);
      appendList(rows, list, item => proposalRow(rows, item));
      if (proposals.list && !list.length) block.append(el('p', 'ag-run-empty', 'No proposals yet'));
    }
    const proposalFieldHeld = () => [...detailScroll.querySelectorAll('[data-proposal-field]')].some(box => document.activeElement === box);
    // ---- end n24 ----
    // ---- v4: loops, in the details of a flow (actions.loops; the contract is agentgraph-loops/v1/r1/api.md) ----
    // A flow that goes from one agent back to itself (A -> A) can be a loop: the controller runs the agent, runs a check
    // command, and goes on until the check exits 0 or a limit is reached. The details of such a flow get a Loop section:
    // the settings (saved with Save, taken back with Remove, each with one Undo), Run, and the runs of the flow newest
    // first; a run opens to what it was pinned to, every attempt and its final status. Everything shown is what the
    // back end last said; a refusal is its own words beside the form. The host's action takes `{ op: 'read' }` (the
    // loops, their settings and runs), `{ op: 'read', run }` (one run) and `{ op: 'save' | 'remove' | 'start' | 'cancel', ... }`
    // as POST /api/loop takes them. A run that is not over (queued, running or waiting) is polled, and a run the page itself just started
    // until the list holds it (one timer, only while its flow is open and the page is shown).
    const lcFetch = async request => {
      const read = request.op === 'read';
      const response = await fetch(read ? (request.run ? '/api/loop/run?id=' + encodeURIComponent(request.run) : '/api/loops') : '/api/loop', read ? { cache: 'no-store' }
        : { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
      let data = null;
      try { data = await response.json(); } catch (_) { /* the status says it */ }
      if (!response.ok || !data || data.error) throw Object.assign(new Error(data?.error || 'The loops could not be read or changed (' + response.status + ')'), { status: response.status, ...(typeof data?.rev === 'string' ? { rev: data.rev } : {}) });
      return data;
    };
    const lcAction = action('loops') || (options.actions && typeof fetch === 'function' && /^https?:$/.test(typeof location === 'object' ? location.protocol : '') ? lcFetch : null);
    const LC_FRESH_MS = 10000, LC_OUTPUT_LINES = 12, LC_POLL_MS = Number(options.loopPollMs) >= 20 ? Number(options.loopPollMs) : 2000;
    const lc = { data: null, at: 0, loading: false, error: '' };
    const lcRuns = new Map(), lcReading = new Set(), lcBusy = new Set(), lcDrafts = new Map(), lcNotes = new Map(), lcUndo = new Map(), lcStarts = new Map();
    // Runs the page started that the list has not shown yet (followed until it does), and the flows whose path was read again.
    const lcFresh = new Map(), lcResumed = new Map(), lcAsked = new Map(), LC_FOLLOW_MS = 120000, LC_FOLLOWED = ['queued', 'running'];
    // v7: a waiting run is read slowly (a person has to answer first), a paused or interrupted one not at all (it only changes when someone acts, and
    // the page reads again on return to the tab and after each of its own writes); queued and running runs at the live rate.
    const LC_SLOW_MS = LC_POLL_MS * 15, LC_QUIET = ['waiting', 'paused', 'interrupted'];
    let lcOpen = '', lcCancelAsk = '', lcTimer = null, lcTimerMs = 0, lcWanted = '', lcLate = false;
    let lcWrites = 0, lcKeepAsk = '', lcHintSync = null; // v7 r3: writes finished so far (a list read that began before one is stale); the trial whose Keep is being confirmed; redraws the hint beside Run while typing
    // v7 r4: only for a server that sends no `answered`: run -> the question (step, attempt, since) whose answer the server said it already holds (a 409), so Resume is offered and not a dead end.
    // With the field the record decides. An entry goes when the run is not waiting any more, and it belongs to its question only.
    const lcAnswered = new Map();
    const lcQuestion = (run, info, wait) => [wait.step, wait.since, (Array.isArray(info.attempts) ? info.attempts : []).length].join('|');
    let lcAnswer = null, lcInspect = null; // the answer being confirmed ({ run, kind, note }); the step whose history is open ({ run, step })
    const lcCompare = { mode: '', runs: [], run: '', attempts: [] }, lcBoxes = new Set(); // what is picked to compare; the <details> left open (by flow)
    const LC_STATUS = { queued: 'Queued', waiting: 'Waiting for an answer', paused: 'Paused', running: 'Running', passed: 'Passed', failed: 'Failed', limit: 'Stopped at a limit', invalid: 'Not started', check_error: 'Check could not run', inconclusive: 'Check inconclusive', stalled: 'Stalled', agent_error: 'Agent error', cancelled: 'Cancelled', interrupted: 'Interrupted' };
    const LC_GLOSS = {
      queued: 'It is about to start.', waiting: 'It is waiting for an answer.', paused: 'It is paused.',
      running: 'The loop is working now.', passed: 'The check exited 0.', failed: 'Every attempt was used and the last check failed.', limit: 'A time or spend limit was reached, so no new attempt began.',
      invalid: 'It was refused before any attempt (no check command or no goal, for example).', check_error: 'The check command could not be run.', inconclusive: 'The check could not tell whether the work is right.',
      stalled: 'The last turn was stopped at its time limit.', agent_error: 'The agent could not finish a turn.', cancelled: 'It was cancelled.', interrupted: 'Its controller is gone: it stopped without finishing.'
    };
    const LC_AGENT = { returned: 'returned', stalled: 'stalled at its time limit', agent_error: 'agent error' };
    const LC_CHECK = { pass: 'passed', fail: 'failed', inconclusive: 'inconclusive', check_error: 'could not run' };
    // The controller's reason as the page shows it: a sentence says something; "check: check_error" or "work: cancelled" only repeats the status.
    const lcReason = said => { const line = text(said).trim(); return /^(?:[a-z_]+:\s*)?(?:queued|running|waiting|paused|passed|failed|limit|invalid|check_error|inconclusive|stalled|agent_error|cancelled|interrupted)$/.test(line) ? '' : line; };
    // A path A -> A is a loop on one agent; A -> J1 ... -> A has a worker and judges, and may run without a check.
    const lcSelf = entry => !Array.isArray(entry.path) || entry.path.length <= 2;
    const lcTeamOf = path => ({ worker: text(path?.[0]), judges: Array.isArray(path) && path.length > 2 ? [...new Set(path.slice(1, -1).map(text))] : [] });
    const lcNeedsCheck = entry => lcSelf(entry) && !text(entry.settings?.check?.command).trim();
    const lcWord = status => LC_STATUS[status] || text(status) || 'Unknown';
    const lcKnown = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
    // An unknown cost is "cost unknown", never $0 or a dash.
    const lcCost = value => lcKnown(value) ? (Number(value) > 0 && Number(value) < 0.005 ? '< $0.01' : cost(value)) : 'cost unknown';
    const lcTime = value => { if (!lcKnown(value)) return '—'; const s = Number(value); return s < 1 ? '< 1 s' : s < 10 ? s.toFixed(1) + ' s' : s < 90 ? Math.round(s) + ' s' : s < 5400 ? Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s' : Math.floor(s / 3600) + ' h ' + Math.round(s % 3600 / 60) + ' min'; };
    const lcHere = () => !!lcAction && alive && selected?.type === 'flow' && !!routeById(selected.key);
    const lcEntry = id => (lc.data?.loops || []).find(item => item.flow === id) || null;
    const lcRunsOf = id => (lc.data?.runs || []).filter(run => run.flow === id).sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
    const lcFieldHeld = () => selected?.type === 'flow' && [...detailScroll.querySelectorAll('[data-loop-field]')].some(box => document.activeElement === box && box.matches('textarea, input[type="text"]'));
    const lcActive = run => LC_FOLLOWED.includes(run.status) || (run.live === true && !LC_QUIET.includes(run.status));
    // The instruction box of the open flow is held (it has the focus, or text not yet saved): the detail is not rebuilt under it.
    function routeEditHeld() {
      const editing = selected?.type === 'flow' ? detailScroll.querySelector('[data-route-text]') : null;
      return !!editing && editing.dataset.routeText === selected.key && !!routeById(selected.key) && (document.activeElement === editing || editing.value !== editing.dataset.saved);
    }
    // The Loop section alone is drawn again in place, for when the rest of the details must stay as they are.
    function lcPatch() {
      const flow = routeById(selected.key), old = detailScroll.querySelector('[data-loop-for="' + selected.key + '"]');
      if (!flow || !old) return;
      const keep = old.contains(document.activeElement) ? document.activeElement : null, wanted = keep?.dataset.loopControl ? 'c:' + keep.dataset.loopControl : keep?.dataset.loopField ? 'f:' + keep.dataset.loopField : '';
      const next = lcSection(flow), anchor = detailScroll.querySelector('.ag-route-detail');
      if (!next) { old.remove(); return; }
      if (next.dataset.loopRunnable === 'true' && old.dataset.loopRunnable !== 'true' && anchor) { old.remove(); anchor.after(next); } else old.replaceWith(next);
      if (wanted) Array.from(next.querySelectorAll('[data-loop-control], [data-loop-field]')).find(item => (item.dataset.loopControl ? 'c:' + item.dataset.loopControl : 'f:' + item.dataset.loopField) === wanted)?.focus({ preventScroll: true });
    }
    function lcRedraw(wanted = '', force = true) {
      if (!lcHere()) return;
      if (!force && lcFieldHeld()) { lcLate = true; return; }
      if (!force && routeEditHeld()) { lcPatch(); return; } // a read's answer reaches the section even while the instruction box is held
      lcWanted = wanted; forceDetail();
    }
    function lcClean(reply) {
      return { project: text(reply.project), loops: (Array.isArray(reply.loops) ? reply.loops : []).filter(item => item && typeof item.flow === 'string'), orphans: (Array.isArray(reply.orphans) ? reply.orphans : []).filter(item => typeof item === 'string'),
        runs: (Array.isArray(reply.runs) ? reply.runs : []).filter(item => item && typeof item.run === 'string') };
    }
    // The loops, read again when older than a few seconds (or when asked); drawn again only when they changed.
    function lcLoad(force) {
      if (!lcAction || lc.loading || (!force && (lc.data || lc.error) && Date.now() - lc.at < LC_FRESH_MS)) return Promise.resolve();
      lc.loading = true;
      const before = JSON.stringify([lc.data, lc.error]), stamp = lcWrites;
      let stale = false; // v7 r3: a write finished while this read was out, so its answer may be from before the write: it is dropped and the loops are read again
      return ask(lcAction, { op: 'read' }).then(reply => { if (!alive) return; if (stamp !== lcWrites) { stale = true; return; } lc.data = lcClean(reply); lc.error = ''; lcAnswered.forEach((key, id) => { const row = lc.data.runs.find(one => one.run === id); if (!row || row.status !== 'waiting') lcAnswered.delete(id); }); },
        error => { if (!alive) return; if (stamp !== lcWrites) { stale = true; return; } lc.error = sentence(text(error?.message) || 'The loops could not be read'); }).then(() => {
        lc.loading = false;
        if (!alive) return;
        if (stale) return lcLoad(true);
        lc.at = Date.now();
        (lc.data?.runs || []).forEach(run => lcFresh.delete(run.run));
        lcSyncOpen(); lcSchedule();
        // A flow the list does not know (yet) shows "Reading…" until this read says otherwise.
        const waiting = lcHere() && !lc.error && !!lc.data && !lcEntry(selected.key);
        if (waiting || before !== JSON.stringify([lc.data, lc.error])) lcRedraw('', false);
      });
    }
    // The open run is read again when the list says it moved (and always while it is live).
    function lcSyncOpen() {
      if (!lcOpen) return;
      const row = (lc.data?.runs || []).find(run => run.run === lcOpen), full = lcRuns.get(lcOpen);
      if (row && (!full || row.live || full.run?.status !== row.status || (typeof row.reason === 'string' && text(full.run?.reason) !== row.reason) || (typeof row.answered === 'boolean' && full.run?.answered !== row.answered) || (full.run?.attempts || []).length !== row.attempts)) lcReadRun(lcOpen);
    }
    function lcReadRun(id) {
      if (!lcAction || lcReading.has(id)) return;
      lcReading.add(id);
      ask(lcAction, { op: 'read', run: id }).then(reply => { if (alive && reply.run) { lcRuns.set(id, reply); lcNotes.delete('run:' + id); } },
        error => { if (alive) lcNotes.set('run:' + id, { kind: 'error', text: sentence(text(error?.message) || 'The run could not be read') }); })
        .then(() => { lcReading.delete(id); if (alive && (lcOpen === id || (lcCompare.mode === 'run' && lcCompare.runs.includes(id)))) lcRedraw('', false); });
    }
    // One timer, only while the page is shown and the open flow has a run that is not over (queued, running, waiting) or one the
    // page just started that the list does not hold yet: it reads the loops again, which reads the open run. Nothing else polls.
    const lcSaid = run => run.status + '\n' + text(run.reason);
    function lcFollowing() {
      if (!lcHere() || document.hidden) return false;
      const now = Date.now(), id = selected.key;
      // v10: a run just resumed is followed until the list says something other than what it said when Resume was pressed (the controller
      // writes a moment after it answers, so the first read can still say paused or interrupted), for at most LC_FOLLOW_MS.
      const resumed = [...lcResumed].some(([run, item]) => {
        const now_ = lcRunsOf(item.flow).find(one => one.run === run);
        if (now - item.at >= LC_FOLLOW_MS || (now_ && lcSaid(now_) !== item.from)) { lcResumed.delete(run); return false; }
        return item.flow === id;
      });
      return resumed || lcRunsOf(id).some(lcActive) || [...lcFresh.values()].some(item => item.flow === id && now - item.at < LC_FOLLOW_MS);
    }
    // How often to read: the live rate, the slow one (only waiting runs), or never (0).
    function lcPace() {
      if (!lcHere() || document.hidden) return 0;
      if (lcFollowing()) return LC_POLL_MS;
      return lcRunsOf(selected.key).some(run => run.status === 'waiting') ? LC_SLOW_MS : 0;
    }
    function lcSchedule() {
      const pace = lcPace();
      if (!pace) { if (lcTimer) { clearTimeout(lcTimer); timers.delete(lcTimer); lcTimer = null; } return; }
      if (lcTimer && lcTimerMs === pace) return;
      if (lcTimer) { clearTimeout(lcTimer); timers.delete(lcTimer); }
      lcTimerMs = pace;
      lcTimer = later(() => { lcTimer = null; if (!lcHere() || document.hidden) return; if (lc.loading) lcSchedule(); else lcLoad(true); }, pace);
    }
    listen(document, 'visibilitychange', () => { if (!document.hidden && lcHere() && !lcTimer && (lcFollowing() || lcRunsOf(selected.key).some(run => LC_QUIET.includes(run.status)))) lcLoad(true); });
    // The form's values as text: what is drafted, else what is saved.
    // A route to the worker is the default for a failed judge or check: the form calls it 'work'.
    const lcRouteOf = (route, worker) => !route || route === worker ? 'work' : text(route);
    function lcValues(settings, path) {
      const limits = settings?.limits || {}, fromNumber = value => lcKnown(value) ? String(value) : '';
      const values = { goal: text(settings?.goal), check: text(settings?.check?.command), attempts: fromNumber(limits.attempts), attempt_seconds: fromNumber(limits.attempt_seconds), seconds: fromNumber(limits.seconds), cost: fromNumber(limits.cost),
        session: settings?.session === 'fresh' ? 'fresh' : 'reuse', allow_asks: settings?.allow_asks === true, ...lcSchedValues(settings?.timing) };
      if (Array.isArray(path) && path.length > 2) {
        const { worker, judges } = lcTeamOf(path), steps = settings?.steps || {}, one = steps[worker] || {};
        values.approval = settings?.approval === 'before_pass'; values.artifacts = (Array.isArray(settings?.artifacts) ? settings.artifacts : []).map(text).join('\n');
        values['steps.' + worker + '.session'] = one.session === 'fresh' || one.session === 'reuse' ? one.session : '';
        values['steps.' + worker + '.retries'] = fromNumber(one.retries); values['steps.' + worker + '.escalate_after'] = fromNumber(one.escalate?.after); values['steps.' + worker + '.escalate_to'] = text(one.escalate?.to);
        judges.forEach(name => { const judge = steps[name] || {};
          values['steps.' + name + '.session'] = judge.session === 'reuse' ? 'reuse' : 'fresh'; values['steps.' + name + '.handoff'] = judge.handoff === 'report' ? 'report' : 'none';
          values['steps.' + name + '.retries'] = fromNumber(judge.retries); values['steps.' + name + '.fail'] = lcRouteOf(judge.on?.fail, worker); });
        values['steps.check.fail'] = lcRouteOf(steps.check?.on?.fail, worker);
      }
      return values;
    }
    const lcCurrent = entry => lcDrafts.get(entry.flow) || { ...lcValues(entry.settings, entry.path), rev: text(entry.rev) };
    function lcEdit(entry, patch) { lcDrafts.set(entry.flow, { ...lcCurrent(entry), ...patch }); if (lcHintSync) lcHintSync(); }
    // The form holds values that are not the saved ones (a field typed back to the saved value is not a change).
    // With `kept` (settings about to be put in the form) it is also false when the form already holds exactly those values: nothing would be lost.
    function lcDirty(entry, kept) {
      const draft = lcDrafts.get(entry.flow); if (!draft) return false;
      const differs = base => Object.keys(base).some(key => key in draft && JSON.stringify(draft[key]) !== JSON.stringify(base[key]));
      return differs(lcValues(entry.settings, entry.path)) && (!kept || differs(lcValues(kept, entry.path)));
    }
    // The settings to save from the form, or the sentence that refuses them (nothing is sent then).
    function lcBuild(entry, values) {
      const number = (raw, top, name, whole) => {
        const said = String(raw).trim().replace(/^\$/, '');
        if (!said) return { none: true };
        const value = Number(said);
        if (!/^\d+(\.\d+)?$/.test(said) || !(value > 0) || value > top || (whole && !Number.isInteger(value))) return { error: name + ' must be a number above 0 and at most ' + top + '.' };
        return { value };
      };
      const attempts = String(values.attempts).trim(), noAttempts = values.schedule === 'timebox' && !attempts; // a time box may have no attempt limit
      if (!noAttempts && (!/^\d+$/.test(attempts) || Number(attempts) < 1 || Number(attempts) > 50)) return { error: values.schedule === 'timebox' ? 'Attempts must be a whole number from 1 to 50, or empty for no limit.' : 'Attempts is required: a whole number from 1 to 50.' };
      const each = number(values.attempt_seconds, 86400, 'Seconds per attempt'), total = number(values.seconds, 604800, 'Seconds in total'), spend = number(values.cost, 10000, 'The spend amount');
      const bad = [each, total, spend].find(item => item.error); if (bad) return { error: bad.error };
      const old = entry.settings?.check || {}, command = values.check.trim();
      const settings = { version: 1, flow: entry.flow };
      if (values.goal.trim()) settings.goal = values.goal;
      if (command) settings.check = { command, timeout: lcKnown(old.timeout) ? old.timeout : 300, inconclusive_codes: Array.isArray(old.inconclusive_codes) ? old.inconclusive_codes : [75] };
      settings.session = values.session === 'fresh' ? 'fresh' : 'reuse';
      settings.limits = noAttempts ? {} : { attempts: Number(attempts) };
      if (!each.none) settings.limits.attempt_seconds = each.value;
      if (!total.none) settings.limits.seconds = total.value;
      if (!spend.none) settings.limits.cost = spend.value;
      settings.allow_asks = values.allow_asks === true;
      // The schedule: the form's own fields (v11). A save always says what it is for a loop that has one (the server refuses a save that leaves it out): the block, or null for "run once".
      const timed = lcBuildTiming(entry, values, spend, each); if (timed.error) return timed;
      if (timed.timing !== undefined) settings.timing = timed.timing;
      if (!lcSelf(entry)) { const team = lcBuildTeam(entry, values, !!command); if (team.error) return team; Object.assign(settings, team.extra); }
      return { settings };
    }
    // The settings only a worker-and-judge loop has: what each agent's step does, the required files, asking before it passes. A field left at its default is
    // left out; whatever the form does not edit (another outcome's route) stays as it was saved.
    function lcBuildTeam(entry, values, hasCheck) {
      const { worker, judges } = lcTeamOf(entry.path), saved = entry.settings?.steps || {}, steps = {}, extra = {};
      const whole = (raw, low, high, name) => {
        const said = String(raw ?? '').trim();
        if (!said) return { none: true };
        if (!/^\d+$/.test(said) || Number(said) < low || Number(said) > high) return { error: name + ' must be a whole number from ' + low + ' to ' + high + '.' };
        return { value: Number(said) };
      };
      const route = (block, value) => {
        const on = { ...(block.on || {}) };
        if (value === 'work') delete on.fail; else on.fail = value;
        if (Object.keys(on).length) block.on = on; else delete block.on;
      };
      const mine = { ...(saved[worker] || {}) };
      const pick = (name, field) => values['steps.' + name + '.' + field];
      if (pick(worker, 'session')) mine.session = pick(worker, 'session'); else delete mine.session;
      const tries = whole(pick(worker, 'retries'), 0, 3, 'Retries for ' + worker);
      if (tries.error) return tries;
      if (tries.none || tries.value === 0) delete mine.retries; else mine.retries = tries.value;
      const after = whole(pick(worker, 'escalate_after'), 1, 50, 'Escalate after'), to = String(pick(worker, 'escalate_to') ?? '').trim();
      if (after.error) return after;
      if (!after.none || to) {
        if (after.none || !to) return { error: 'Escalate needs both: after how many attempts, and to which agent.' };
        mine.escalate = { after: after.value, to };
      } else delete mine.escalate;
      if (Object.keys(mine).length) steps[worker] = mine;
      for (const name of judges) {
        const judge = { ...(saved[name] || {}) }, retries = whole(pick(name, 'retries'), 0, 3, 'Retries for ' + name);
        if (retries.error) return retries;
        if (pick(name, 'session') === 'reuse') judge.session = 'reuse'; else delete judge.session;
        if (pick(name, 'handoff') === 'report') judge.handoff = 'report'; else delete judge.handoff;
        if (retries.none || retries.value === 1) delete judge.retries; else judge.retries = retries.value;
        route(judge, pick(name, 'fail') || 'work');
        if (Object.keys(judge).length) steps[name] = judge;
      }
      if (hasCheck) {
        const check = { ...(saved.check || {}) };
        route(check, pick('check', 'fail') || 'work');
        if (Object.keys(check).length) steps.check = check;
      }
      if (Object.keys(steps).length) extra.steps = steps;
      const files = String(values.artifacts ?? '').split('\n').map(line => line.trim()).filter(Boolean);
      if (files.length > 20) return { error: 'At most 20 required files can be listed.' };
      if (files.length) extra.artifacts = files;
      if (values.approval === true) extra.approval = 'before_pass';
      return { extra };
    }
    function lcApply(id, settings, rev) { const entry = lcEntry(id); if (entry) { entry.settings = settings; entry.rev = rev; } }
    // One write: ask, take the answer, say what happened, read the loops again. A refusal is the server's own words.
    // A click while another write for this flow is out is not dropped silently: the page says so, and the caller keeps whatever it was asking.
    function lcFree(id, wanted, runId = '') {
      if (!lcBusy.has(id)) return true;
      lcNotes.set(id, { kind: 'error', text: 'A change is still being made. Try again in a moment.', ...(runId ? { run: runId } : {}) });
      lcRedraw(wanted || ''); return false;
    }
    function lcWrite(id, request, done, wanted, runId = '') {
      if (!lcAction || lcBusy.has(id)) return;
      lcBusy.add(id); lcNotes.delete(id);
      lcRedraw(wanted);
      ask(lcAction, request).then(reply => { if (alive) { lcWrites++; done(reply); } }, error => {
        if (!alive) return;
        lcWrites++;
        lcNotes.set(id, { kind: 'error', text: sentence(lcPlain(text(error?.message))) || 'Not changed.', ...(runId ? { run: runId } : {}) });
        const draft = lcDrafts.get(id); if (draft && isStale(error) && typeof error.rev === 'string') draft.rev = error.rev;
      }).then(() => { lcBusy.delete(id); if (alive) { lcRedraw(wanted); lcLoad(true); } });
    }
    // Settings sent back to the server (an Undo, a kept trial) say their schedule out loud: the block they had, or null for none. A save with no `timing`
    // key for a loop that is timed is refused, and an old version that was untimed must not take the schedule that is stored now.
    const lcExplicit = settings => ({ ...settings, timing: settings.timing ?? null });
    function lcSave(entry) {
      const values = lcCurrent(entry), built = lcBuild(entry, values);
      if (built.error) { lcNotes.set(entry.flow, { kind: 'error', text: built.error }); lcRedraw('c:save'); return; }
      lcSaveAs(entry, built.settings, typeof values.rev === 'string' ? values.rev : text(entry.rev), 'Saved.', 'The loop settings were saved.', 'c:save');
    }
    // One save of settings, with its one-step Undo (the form's Save, and "Keep this version" of a trial).
    function lcSaveAs(entry, settings, rev, said, what, wanted, runId = '') {
      lcWrite(entry.flow, { op: 'save', flow: entry.flow, settings, rev }, reply => {
        lcDrafts.delete(entry.flow);
        const now = reply.settings && typeof reply.settings === 'object' ? reply.settings : settings, back = reply.before && typeof reply.before === 'object' ? reply.before : null;
        lcApply(entry.flow, now, text(reply.rev));
        lcNotes.set(entry.flow, { kind: 'ok', text: said });
        lcUndo.set(entry.flow, { what, request: back ? { op: 'save', flow: entry.flow, settings: lcExplicit(back), rev: text(reply.rev) } : { op: 'remove', flow: entry.flow, rev: text(reply.rev) },
          undone: back ? 'The settings are back as they were.' : 'The settings are removed again.' });
      }, wanted, runId);
    }
    // Go back to a kept version: the page's rev goes with it, so a change made elsewhere since is refused in the server's words.
    function lcRestore(entry, version) {
      lcWrite(entry.flow, { op: 'restore', flow: entry.flow, version, rev: text(lcCurrent(entry).rev) }, reply => {
        lcDrafts.delete(entry.flow);
        const now = reply.settings && typeof reply.settings === 'object' ? reply.settings : entry.settings, back = reply.before && typeof reply.before === 'object' ? reply.before : null;
        lcApply(entry.flow, now, text(reply.rev));
        lcNotes.set(entry.flow, { kind: 'ok', text: 'Went back to that version.' });
        if (back) lcUndo.set(entry.flow, { what: 'The loop went back to an earlier version.', request: { op: 'save', flow: entry.flow, settings: lcExplicit(back), rev: text(reply.rev) }, undone: 'The settings are back as they were.' });
        else lcUndo.delete(entry.flow);
      }, 'c:restore:' + version);
    }
    // Try without saving: a run with the form's values; nothing is written, so there is nothing to undo.
    function lcTrial(entry) {
      if (!lcFree(entry.flow, 'c:trial')) return;
      const built = lcBuild(entry, lcCurrent(entry));
      if (built.error) { lcNotes.set(entry.flow, { kind: 'error', text: built.error }); lcRedraw('c:trial'); return; }
      if (lcSelf(entry) && !built.settings.check) { lcNotes.set(entry.flow, { kind: 'error', text: 'A loop on one agent needs a check command to run. Enter one above.' }); lcRedraw('c:trial'); return; }
      if (!built.settings.goal) { lcStarts.set(entry.flow, { goal: '', workdir: '', settings: built.settings }); lcNotes.delete(entry.flow); lcRedraw('f:run_goal'); return; }
      lcStart(entry, { settings: built.settings });
    }
    function lcRemove(entry) {
      lcWrite(entry.flow, { op: 'remove', flow: entry.flow, rev: text(lcCurrent(entry).rev) }, reply => {
        lcDrafts.delete(entry.flow); lcApply(entry.flow, null, '');
        lcNotes.set(entry.flow, { kind: 'ok', text: 'The saved settings are removed.' });
        if (reply.before && typeof reply.before === 'object') lcUndo.set(entry.flow, { what: 'The loop settings were removed.', request: { op: 'save', flow: entry.flow, settings: lcExplicit(reply.before), rev: '' }, undone: 'The settings are back.' });
        else lcUndo.delete(entry.flow);
      }, 'c:remove');
    }
    function lcUndoNow(entry) {
      const last = lcUndo.get(entry.flow); if (!last || !lcFree(entry.flow, 'c:save')) return;
      lcWrite(entry.flow, last.request, reply => {
        lcUndo.delete(entry.flow); lcDrafts.delete(entry.flow);
        if (last.request.op === 'save') lcApply(entry.flow, reply.settings && typeof reply.settings === 'object' ? reply.settings : last.request.settings, text(reply.rev)); else lcApply(entry.flow, null, '');
        lcNotes.set(entry.flow, { kind: 'ok', text: last.undone });
      }, 'c:save');
    }
    // Run: with a goal saved it starts at once; without one it asks for the goal and, if wanted, a work folder.
    function lcStart(entry, request) {
      lcWrite(entry.flow, { op: 'start', flow: entry.flow, ...request }, reply => {
        lcStarts.delete(entry.flow);
        const id = text(reply.run); lcOpen = id; lcCancelAsk = '';
        if (id && reply.status !== 'invalid') lcFresh.set(id, { flow: entry.flow, at: Date.now() });
        lcNotes.set(entry.flow, { kind: reply.status === 'invalid' ? 'error' : 'ok', text: reply.status === 'invalid' ? 'Not started: ' + (sentence(lcReason(reply.reason)) || 'it was refused.') : request.settings ? 'Started as a trial. The saved loop on disk is unchanged. The run is open below.' : 'Started. The run is open below.' });
        if (id) lcReadRun(id);
      }, 'c:run');
    }
    function lcRunPressed(entry) {
      if (lcNeedsCheck(entry) || !lcFree(entry.flow, 'c:run')) return;
      if (text(entry.settings?.goal).trim()) { lcStart(entry, {}); return; }
      lcStarts.set(entry.flow, { goal: lcCurrent(entry).goal, workdir: '' }); lcNotes.delete(entry.flow); lcRedraw('f:run_goal');
    }
    function lcStartForm(entry) {
      const ask = lcStarts.get(entry.flow), box = el('div', 'ag-loop-start');
      const goal = el('textarea', 'ag-route-text ag-loop-goal'); goal.rows = 3; goal.spellcheck = false; goal.value = ask.goal; goal.dataset.loopField = 'run_goal'; goal.setAttribute('aria-required', 'true');
      goal.addEventListener('input', () => { ask.goal = goal.value; });
      const folder = el('input', 'ag-input'); folder.type = 'text'; folder.autocomplete = 'off'; folder.spellcheck = false; folder.value = ask.workdir; folder.dataset.loopField = 'workdir'; folder.placeholder = text(lc.data?.project);
      folder.addEventListener('input', () => { ask.workdir = folder.value; });
      const one = el('label', 'ag-field'), two = el('label', 'ag-field');
      one.append(el('span', 'ag-form-label', 'Goal for this run (required)'), goal);
      two.append(el('span', 'ag-form-label', 'Work folder (optional; the project folder if empty)'), folder);
      const buttons = el('span', 'ag-form-buttons');
      buttons.append(setupButton('Start', { loopControl: 'start' }, () => {
        if (!lcFree(entry.flow, 'c:run')) return;
        const said = ask.goal.trim(), where = ask.workdir.trim();
        if (!said) { lcNotes.set(entry.flow, { kind: 'error', text: 'Say what the loop should do: a goal is needed.' }); lcRedraw('f:run_goal'); return; }
        lcStart(entry, { goal: said, ...(where ? { workdir: where } : {}), ...(ask.settings ? { settings: ask.settings } : {}) });
      }, 'ag-form-submit'), setupButton('Cancel', { loopControl: 'start-cancel' }, () => { lcStarts.delete(entry.flow); lcNotes.delete(entry.flow); lcRedraw('c:run'); }));
      box.append(one, two, buttons);
      return box;
    }
    function lcFieldRow(entry, label, name, kind, hint, options) {
      const values = lcCurrent(entry), field = el('label', 'ag-field ag-loop-field');
      let box;
      if (kind === 'textarea') { box = el('textarea', 'ag-route-text ag-loop-goal'); box.rows = name === 'artifacts' ? 2 : 3; box.spellcheck = false; }
      else if (kind === 'select') {
        box = el('select', 'ag-input'); const known = options.slice();
        if (!known.some(([value]) => value === values[name])) known.push([values[name], 'As saved: ' + text(values[name])]);
        known.forEach(([value, said]) => { const option = el('option', '', said); option.value = value; box.append(option); });
      }
      else if (kind === 'session') {
        box = el('select', 'ag-input'); [['reuse', 'One session for every attempt'], ['fresh', 'A fresh session for each attempt']].forEach(([value, said]) => { const option = el('option', '', said); option.value = value; box.append(option); });
      } else { box = el('input', 'ag-input'); box.type = kind === 'datetime' ? 'datetime-local' : 'text'; box.autocomplete = 'off'; box.spellcheck = false; if (kind === 'number') box.inputMode = 'decimal'; }
      box.value = values[name]; box.dataset.loopField = name; box.dataset.saved = text(lcValues(entry.settings, entry.path)[name]);
      if (name === 'attempts' && values.schedule !== 'timebox') box.setAttribute('aria-required', 'true');
      const edit = () => lcEdit(entry, { [name]: box.value });
      box.addEventListener(kind === 'session' || kind === 'select' ? 'change' : 'input', edit);
      box.addEventListener('blur', () => { if (lcLate) { lcLate = false; later(() => lcRedraw('', false), 0); } });
      field.append(el('span', 'ag-form-label', label), box);
      if (hint) field.append(el('span', 'ag-loop-hint', hint));
      return field;
    }
    // The agents of a worker-and-judge path in drawn order: the worker first, then each judge (the path's last agent is the worker again).
    function lcPathList(entry) {
      const { worker, judges } = lcTeamOf(entry.path), list = el('ol', 'ag-loop-path'); list.dataset.loopPath = '';
      [['work', worker, 'works'], ...judges.map(name => ['judge', name, 'judges'])].forEach(([role, name, said], i) => {
        const item = el('li', '', name + ' ' + said); item.dataset.loopRole = role; item.dataset.loopAgent = name; item.dataset.loopOrder = String(i + 1); list.append(item);
      });
      return list;
    }
    const LC_DEFAULTS = (worker) => 'When a field is left empty: ' + worker + ' uses the loop\'s session (one session for every attempt unless the loop says fresh), is not tried again after an error (no retries), and a missing required file sends it back to itself. '
      + 'A judge uses a fresh session, is tried once more if its turn fails, is not shown the worker\'s reply, and a failed verdict is sent back to ' + worker + '; if it cannot decide or errors, the run stops. '
      + 'The check: a failure is sent back to ' + worker + '; if it cannot run or is inconclusive, the run stops.';
    function lcMore(entry) {
      const { worker, judges } = lcTeamOf(entry.path), more = el('details', 'ag-loop-more'), key = 'more:' + entry.flow;
      more.dataset.loopMore = ''; more.open = lcBoxes.has(key); more.addEventListener('toggle', () => { if (more.open) lcBoxes.add(key); else lcBoxes.delete(key); });
      more.append(el('summary', '', 'More: how each agent is run'));
      const defaults = el('p', 'ag-loop-hint', LC_DEFAULTS(worker)); defaults.dataset.loopDefaults = ''; more.append(defaults);
      const routes = [['work', 'Send it back to ' + worker], ['human', 'Ask me'], ['stop', 'Stop the run']];
      const group = (title, rows) => { const box = el('div', 'ag-loop-agentbox'); box.append(el('p', 'ag-loop-agent-title', title)); rows.forEach(row => box.append(row)); more.append(box); };
      group(worker + ' (works)', [lcFieldRow(entry, 'Session', 'steps.' + worker + '.session', 'select', '', [['', 'The loop\'s session'], ['reuse', 'One session for every attempt'], ['fresh', 'A fresh session each time']]),
        lcFieldRow(entry, 'Retries after an error (0 to 3)', 'steps.' + worker + '.retries', 'number', 'Left empty: none.'),
        lcFieldRow(entry, 'Hand over to another agent after this many attempts (optional)', 'steps.' + worker + '.escalate_after', 'number'),
        lcFieldRow(entry, 'Hand over to (an agent not on this path)', 'steps.' + worker + '.escalate_to', 'text')]);
      judges.forEach(name => group(name + ' (judges)', [lcFieldRow(entry, 'Session', 'steps.' + name + '.session', 'select', '', [['fresh', 'A fresh session each time'], ['reuse', 'One session for every attempt']]),
        lcFieldRow(entry, 'Shown the worker\'s reply', 'steps.' + name + '.handoff', 'select', '', [['none', 'No: only the files'], ['report', 'Yes: the reply too']]),
        lcFieldRow(entry, 'Retries after an error (0 to 3)', 'steps.' + name + '.retries', 'number', 'Left empty: once.'),
        lcFieldRow(entry, 'When it fails the work', 'steps.' + name + '.fail', 'select', '', routes)]));
      group('The check', [lcFieldRow(entry, 'When it fails', 'steps.check.fail', 'select', 'Used only when a check command is saved.', routes.filter(([value]) => value !== 'human'))]);
      return more;
    }
    // A schedule in one plain line: the kind, how often, when it ends.
    function lcTimingText(timing) {
      const ends = [timing.until ? 'at ' + text(timing.until) : '', lcKnown(timing.for) ? 'after ' + Number(timing.for) + '\u00a0s' : '', lcKnown(timing.ticks) ? 'after ' + plural(Number(timing.ticks), 'tick', 'ticks') : ''].filter(Boolean);
      return 'Timed loop: ' + (timing.kind === 'interval' ? 'wakes the agent every ' + Number(timing.every) + '\u00a0s' : 'works until the check passes or the deadline') + (ends.length ? ', ends ' + ends.join(' or ') : '') + '.';
    }
    // ---- v11: timed loops: the status panel, its buttons, and the schedule in the form ----
    const LC_UNITS = [['s', 'seconds', 1], ['min', 'minutes', 60], ['h', 'hours', 3600]];
    const lcPick = seconds => { const s = Number(seconds), at = s % 3600 === 0 ? 2 : s % 60 === 0 ? 1 : 0; return [String(s / LC_UNITS[at][2]), LC_UNITS[at][0]]; };
    // A length of time in the two largest units that say it: "10 min", "2 h", "1 min 30 s", "1 h 30 min".
    function lcSpan(seconds) {
      let left = Math.max(0, Math.round(Number(seconds) || 0));
      const parts = [['d', 86400], ['h', 3600], ['min', 60], ['s', 1]].map(([name, size]) => { const n = Math.floor(left / size); left -= n * size; return [n, name]; });
      const first = parts.findIndex(([n]) => n > 0);
      if (first < 0) return '0 s';
      return parts.slice(first, first + 2).filter(([n]) => n > 0).map(([n, name]) => n + ' ' + name).join(' ');
    }
    // A countdown: seconds under a minute, minutes and seconds under an hour, hours and minutes beyond (no seconds: they would only flicker).
    function lcCountdown(seconds) {
      const s = Math.max(0, Math.floor(Number(seconds) || 0)), pad = n => String(n).padStart(2, '0');
      return s < 60 ? s + ' s' : s < 3600 ? Math.floor(s / 60) + ' min ' + pad(s % 60) + ' s' : Math.floor(s / 3600) + ' h ' + pad(Math.floor(s % 3600 / 60)) + ' min';
    }
    const LC_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], LC_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    function lcClock(epoch) {
      const when = new Date(Number(epoch) * 1000), pad = n => String(n).padStart(2, '0'), hm = pad(when.getHours()) + ':' + pad(when.getMinutes());
      return when.toDateString() === new Date().toDateString() ? hm : LC_DAYS[when.getDay()] + ' ' + when.getDate() + ' ' + LC_MONTHS[when.getMonth()] + ' ' + hm;
    }
    const lcCountText = (kind, at) => { const left = Number(at) - Date.now() / 1000; return left <= 0 ? (kind === 'next' ? 'any moment' : 'time is up') : 'in ' + lcCountdown(left); };
    const lcPlain = said => plainWords(said).replace(/\btiming\.every\b/g, 'The interval').replace(/\btiming\.for\b/g, 'The time to keep going').replace(/\btiming\.until\b/g, 'The end time')
      .replace(/\btiming\.ticks\b/g, 'The number of ticks').replace(/\blimits\.cost\b/g, 'the spend limit (dollars)').replace(/\blimits\.attempt_seconds\b/g, 'Seconds per attempt');
    const lcPad2 = n => String(n).padStart(2, '0');
    // A stored `until` (ISO 8601 with an offset, or Unix seconds) as the local "YYYY-MM-DDTHH:MM" a date-time field holds; '' for none or one that cannot be read.
    function lcUntilLocal(raw) {
      if (raw === undefined || raw === null || raw === '') return '';
      const ms = typeof raw === 'number' ? raw * 1000 : Date.parse(raw);
      if (!Number.isFinite(ms)) return '';
      const d = new Date(ms);
      return d.getFullYear() + '-' + lcPad2(d.getMonth() + 1) + '-' + lcPad2(d.getDate()) + 'T' + lcPad2(d.getHours()) + ':' + lcPad2(d.getMinutes());
    }
    // The schedule as form values (text): which kind, the interval, the end(s).
    function lcSchedValues(timing) {
      const none = { schedule: 'once', every_n: '', every_unit: 'min', for_n: '', for_unit: 'h', until: '', ticks: '' };
      if (!timing || typeof timing !== 'object' || (timing.kind !== 'interval' && timing.kind !== 'timebox')) return none;
      const every = lcKnown(timing.every) ? lcPick(timing.every) : ['', 'min'], span = lcKnown(timing.for) ? lcPick(timing.for) : ['', 'h'];
      return { schedule: timing.kind, every_n: every[0], every_unit: every[1], for_n: span[0], for_unit: span[1], until: lcUntilLocal(timing.until), ticks: lcKnown(timing.ticks) ? String(timing.ticks) : '' };
    }
    // The schedule to save from the form: `{ timing: block | null }`, `{}` when there is none and none was saved (the key is left out), or `{ error }`. The server judges
    // too; these are its rules (looptime.validate) said before anything is sent. A value left as it was saved is sent as it was stored.
    function lcBuildTiming(entry, values, spend, each) {
      const saved = entry.settings?.timing && typeof entry.settings.timing === 'object' ? entry.settings.timing : null, kind = values.schedule;
      if (kind !== 'interval' && kind !== 'timebox') return { timing: saved ? null : undefined };
      if (spend.none) return { error: 'A timed loop needs a spend limit: fill in the dollars above.' };
      if (each.none) return { error: 'A timed loop needs Seconds per attempt (above): the most one turn may take.' };
      const base = lcSchedValues(saved), same = saved && saved.kind === kind;
      const timing = same ? { ...saved } : { kind, ...(saved && lcKnown(saved.cache_seconds) ? { cache_seconds: saved.cache_seconds } : {}), ...(saved && typeof saved.notes === 'string' ? { notes: saved.notes } : {}) };
      ['every', 'for', 'until', 'ticks'].forEach(key => { delete timing[key]; });
      const amount = (n, unit) => { const said = String(n ?? '').trim(); return /^\d+(\.\d+)?$/.test(said) ? Math.round(Number(said) * LC_UNITS.find(item => item[0] === unit)[2] * 1e6) / 1e6 : NaN; };
      const keep = (names, key) => same && saved[key] !== undefined && names.every(name => String(values[name] ?? '') === String(base[name]));
      if (kind === 'interval') {
        if (!String(values.every_n ?? '').trim()) return { error: 'Say how often to wake the agent: a number and a unit.' };
        const every = keep(['every_n', 'every_unit'], 'every') ? saved.every : amount(values.every_n, values.every_unit);
        if (!(every >= 10 && every <= 86400)) return { error: 'The agent can be woken every 10 seconds up to every 24 hours.' };
        timing.every = every;
      }
      if (String(values.for_n ?? '').trim()) {
        const span = keep(['for_n', 'for_unit'], 'for') ? saved.for : amount(values.for_n, values.for_unit);
        if (!(span > 0 && span <= 31536000)) return { error: 'The time to ' + (kind === 'interval' ? 'stop after' : 'keep going for') + ' must be above 0 and at most 365 days.' };
        timing.for = span;
      }
      const until = String(values.until ?? '').trim();
      if (until) {
        if (keep(['until'], 'until')) timing.until = saved.until;
        else {
          const when = new Date(until);
          if (!Number.isFinite(when.getTime())) return { error: 'Until needs a date and a time.' };
          if (when.getTime() / 1000 > Date.now() / 1000 + 31536000) return { error: 'Until is more than 365 days ahead.' };
          const offset = -when.getTimezoneOffset(), sign = offset < 0 ? '-' : '+';
          timing.until = until.slice(0, 16) + ':00' + sign + lcPad2(Math.floor(Math.abs(offset) / 60)) + ':' + lcPad2(Math.abs(offset) % 60);
        }
      } else if (same && saved.until !== undefined && base.until === '') timing.until = saved.until; // one the form cannot show is not dropped by accident
      if (kind === 'interval' && String(values.ticks ?? '').trim()) {
        const said = String(values.ticks).trim();
        if (!(keep(['ticks'], 'ticks') || (/^\d+$/.test(said) && Number(said) >= 1 && Number(said) <= 1000000))) return { error: 'The number of ticks must be a whole number from 1 to 1000000.' };
        timing.ticks = keep(['ticks'], 'ticks') ? saved.ticks : Number(said);
      }
      if (kind === 'interval' && !['for', 'until', 'ticks'].some(key => timing[key] !== undefined)) return { error: 'The loop needs an end: give a time, a date and time, or a number of ticks.' };
      if (kind === 'timebox' && !['for', 'until'].some(key => timing[key] !== undefined)) return { error: 'A time-boxed loop needs an end: a time to keep going for, or a date and time to stop at.' };
      // The saved block's own key order is kept, so a save that changes nothing sends the block as it was stored.
      const ordered = {}; [...(same ? Object.keys(saved) : []), ...Object.keys(timing)].forEach(name => { if (name in timing && !(name in ordered)) ordered[name] = timing[name]; });
      return { timing: ordered };
    }
    function lcDurationRow(entry, label, numberName, unitName, hint) {
      const values = lcCurrent(entry), saved = lcValues(entry.settings, entry.path), field = el('div', 'ag-field ag-loop-field'), row = el('span', 'ag-loop-duration');
      const number = el('input', 'ag-input'); number.type = 'text'; number.autocomplete = 'off'; number.spellcheck = false; number.inputMode = 'decimal';
      number.value = values[numberName]; number.dataset.loopField = numberName; number.dataset.saved = text(saved[numberName]); number.setAttribute('aria-label', label);
      const unit = el('select', 'ag-input'); LC_UNITS.forEach(([value, said]) => { const option = el('option', '', said); option.value = value; unit.append(option); });
      unit.value = values[unitName]; unit.dataset.loopField = unitName; unit.dataset.saved = text(saved[unitName]); unit.setAttribute('aria-label', label + ', unit');
      number.addEventListener('input', () => lcEdit(entry, { [numberName]: number.value })); unit.addEventListener('change', () => lcEdit(entry, { [unitName]: unit.value }));
      number.addEventListener('blur', () => { if (lcLate) { lcLate = false; later(() => lcRedraw('', false), 0); } });
      row.append(number, unit); field.append(el('span', 'ag-form-label', label), row);
      if (hint) field.append(el('span', 'ag-loop-hint', hint));
      return field;
    }
    function lcTimingFields(form, entry) {
      const values = lcCurrent(entry), box = el('div', 'ag-loop-schedule'); box.dataset.loopSchedule = '';
      const pick = el('label', 'ag-field ag-loop-field'), select = el('select', 'ag-input');
      [['once', 'Run once (normal)'], ['interval', 'Every … (interval)'], ['timebox', 'Keep going for … or until …']].forEach(([value, said]) => { const option = el('option', '', said); option.value = value; select.append(option); });
      select.value = values.schedule; select.dataset.loopField = 'schedule'; select.dataset.saved = text(lcValues(entry.settings, entry.path).schedule);
      select.addEventListener('change', () => { lcEdit(entry, { schedule: select.value }); lcRedraw('f:schedule'); });
      pick.append(el('span', 'ag-form-label', 'Schedule'), select); box.append(pick);
      if (values.schedule === 'interval') {
        box.append(lcDurationRow(entry, 'Wake the agent every', 'every_n', 'every_unit', 'From 10 seconds to 24 hours.'), lcDurationRow(entry, 'Stop after (optional)', 'for_n', 'for_unit'),
          lcFieldRow(entry, 'Or stop at (optional)', 'until', 'datetime'), lcFieldRow(entry, 'Or after this many ticks (optional)', 'ticks', 'number', 'Give at least one way to stop. A timed loop also needs the spend and the seconds per attempt above.'));
      } else if (values.schedule === 'timebox') {
        box.append(lcDurationRow(entry, 'Keep going for (optional)', 'for_n', 'for_unit'), lcFieldRow(entry, 'Or until (optional)', 'until', 'datetime', 'Works until the check passes or the first of these is reached; give at least one. A timed loop also needs the spend and the seconds per attempt above.'));
      }
      form.append(box);
    }
    // The state of a timed run in four words and a few more: running, paused, finished (the check passed or the schedule ran out), stopped.
    const LC_ENDED = /^(?:deadline\b|the schedule ended)/i;
    function lcTimedState(run) {
      const status = run.status;
      if (status === 'passed' || (status === 'limit' && LC_ENDED.test(text(run.reason)))) return ['finished', 'Finished'];
      if (status === 'queued') return ['starting', 'Starting'];
      if (status === 'running') return ['running', 'Running'];
      if (status === 'paused') return ['paused', 'Paused'];
      if (status === 'waiting') return ['waiting', 'Waiting for your answer'];
      if (status === 'interrupted') return ['interrupted', 'Interrupted'];
      return ['stopped', 'Stopped'];
    }
    function lcTimedKind(timing) {
      const ends = [];
      if (lcKnown(timing.deadline)) ends.push(/^until/.test(text(timing.end)) || !lcKnown(timing.anchor) ? 'until ' + lcClock(timing.deadline) : 'for ' + lcSpan(Number(timing.deadline) - Number(timing.anchor)));
      if (lcKnown(timing.ticks_limit)) ends.push((ends.length ? 'or after ' : 'for ') + plural(Number(timing.ticks_limit), 'tick', 'ticks'));
      if (timing.kind === 'interval') return 'Wakes the agent every ' + (lcKnown(timing.every) ? lcSpan(timing.every) : '…') + (ends.length ? ', ' + ends.join(' ') : '') + '.';
      return 'Keeps going until the check passes' + (ends.length ? ', ' + (/^until/.test(ends[0]) ? ends[0] : 'for up to ' + ends[0].slice(4)) : '') + '.';
    }
    const LC_PHASE = { waiting: 'waiting for the next wake', watch: 'checking now', wake: 'the agent is working' };
    let lcStopAsk = '', lcCountTimer = null;
    function lcCountTick() {
      lcCountTimer = null;
      if (!lcHere() || document.hidden) return;
      const nodes = [...detailScroll.querySelectorAll('[data-loop-countdown]')]; if (!nodes.length) return;
      let fast = false;
      nodes.forEach(node => { const at = Number(node.dataset.at), said = lcCountText(node.dataset.loopCountdown, at); if (node.textContent !== said) node.textContent = said; if (at - Date.now() / 1000 < 3600) fast = true; });
      lcCountTimer = later(lcCountTick, fast ? 1000 : 15000);
    }
    const lcCountStart = () => { if (!lcCountTimer && lcHere() && !document.hidden) lcCountTimer = later(lcCountTick, 1000); };
    listen(document, 'visibilitychange', () => { if (document.hidden || !lcHere()) return; if (lcCountTimer) { clearTimeout(lcCountTimer); timers.delete(lcCountTimer); lcCountTimer = null; } lcCountTick(); });
    function lcTimedPanel(item, entry) {
      const run = lcRunsOf(entry.flow).find(one => one.timing && typeof one.timing === 'object'); if (!run) return;
      const timing = run.timing, [key, word] = lcTimedState(run), id = run.run, busy = lcBusy.has(entry.flow), over = key === 'finished' || key === 'stopped';
      const box = el('div', 'ag-timed'); box.dataset.loopTimed = id; box.dataset.state = key; box.setAttribute('role', 'group'); box.setAttribute('aria-label', 'Timed loop status');
      const head = el('p', 'ag-timed-head'), state = el('span', 'ag-timed-state', word); state.dataset.state = key; head.append(state);
      if (key === 'running' && LC_PHASE[timing.phase]) head.append(el('span', 'ag-timed-phase', ' · ' + LC_PHASE[timing.phase]));
      box.append(head, el('p', 'ag-timed-kind', lcTimedKind(timing)));
      const row = (name, label, value) => { const line = el('p', 'ag-timed-row'); line.dataset.loopTimedRow = name; const v = el('span', 'ag-timed-value'); v.append(...(Array.isArray(value) ? value : [value])); line.append(el('span', 'ag-timed-label', label), v); box.append(line); };
      const count = (kind, at) => { const span = el('span', 'ag-timed-count', lcCountText(kind, at)); span.dataset.loopCountdown = kind; span.dataset.at = String(at); return span; };
      if (timing.kind === 'interval' && key === 'running' && timing.phase === 'waiting' && lcKnown(timing.next_at)) row('next', 'Next wake', count('next', Number(timing.next_at)));
      if (timing.kind === 'interval') { const woke = lcKnown(timing.wakes) ? Number(timing.wakes) : lcKnown(timing.counts?.woken) ? Number(timing.counts.woken) : null; row('wakes', 'Wakes so far', woke === null ? 'not known' : String(woke)); }
      else { const seen = Number(run.attempts) || 0, limit = Number(run.limit) || 0; row('attempts', 'Attempts so far', limit ? seen + ' of ' + limit : String(seen)); }
      if (over) { if (lcKnown(run.ended)) row('ends', 'Ended', lcClock(run.ended)); }
      else if (lcKnown(timing.deadline)) row('ends', 'Ends', [document.createTextNode(lcClock(timing.deadline) + ' ('), count('end', Number(timing.deadline)), document.createTextNode(')')]);
      row('spent', over ? 'Spent' : 'Spent so far', lcCost(run.cost));
      if (busy) box.append(el('p', 'ag-loop-hint ag-timed-busy', 'Working on it…'));
      const stoppable = ['starting', 'running', 'paused', 'waiting', 'interrupted'].includes(key);
      if (lcStopAsk === id && stoppable) {
        const dialog = el('div', 'ag-loop-ask'); dialog.dataset.loopTimedAsk = ''; dialog.setAttribute('role', 'group'); dialog.setAttribute('aria-label', 'Confirm stop');
        dialog.append(el('p', '', ['paused', 'interrupted'].includes(key) ? 'Stop this loop? It cannot be resumed after that.' : 'Stop this loop? The turn now running is stopped and no new wake begins.'));
        const buttons = el('span', 'ag-form-buttons');
        buttons.append(setupButton('Stop the loop', { loopControl: 'timed-stop-confirm:' + id }, () => {
          if (lcBusy.has(entry.flow)) return;
          lcStopAsk = '';
          lcWrite(entry.flow, { op: 'cancel', run: id }, reply => { lcNotes.set(entry.flow, { kind: 'ok', text: reply?.result === 'cancelled' ? 'The loop is stopped.' : 'Stop asked. The loop ends at once or before its next wake.', run: id, cancel: true }); }, 'c:timed-stop:' + id, id);
        }, 'ag-form-submit'), setupButton('Keep it going', { loopControl: 'timed-stop-keep:' + id }, () => { lcStopAsk = ''; lcRedraw('c:timed-stop:' + id); }));
        if (busy) buttons.querySelectorAll('button').forEach(button => button.setAttribute('aria-disabled', 'true'));
        dialog.append(buttons); box.append(dialog);
      } else if (stoppable) {
        const buttons = el('span', 'ag-form-buttons ag-timed-buttons');
        const press = (name, label, go, className) => { const button = setupButton(label, { loopControl: 'timed-' + name + ':' + id }, () => { if (lcBusy.has(entry.flow)) return; go(); }, className); if (busy) button.setAttribute('aria-disabled', 'true'); buttons.append(button); };
        if (key === 'running') press('pause', 'Pause', () => lcRunOp(run, { op: 'pause', run: id }, 'Pause asked. The loop finishes the step it is on, then waits.', 'c:timed-pause:' + id));
        if (key === 'paused' || key === 'interrupted') press('resume', 'Resume', () => lcRunOp(run, { op: 'resume', run: id }, 'Resumed. The loop goes on.', 'c:timed-resume:' + id), 'ag-form-submit');
        press('stop', 'Stop', () => { lcStopAsk = id; lcRedraw('c:timed-stop-confirm:' + id); });
        box.append(buttons);
      }
      const said = lcNotes.get(entry.flow), reason = key === 'running' ? '' : lcReason(run.reason);
      if (said && said.run === id && lcOpen !== id) { const line = el('p', said.kind === 'error' ? 'ag-form-error ag-loop-line' : 'ag-form-reason ag-loop-line', said.text); line.dataset.loopLine = said.kind; line.setAttribute('role', said.kind === 'error' ? 'alert' : 'status'); box.append(line); }
      else if (reason) box.append(el('p', 'ag-loop-hint ag-timed-reason', sentence(reason)));
      if (box.querySelector('[data-loop-countdown]')) lcCountStart();
      item.append(box);
    }
    function lcForm(item, entry) {
      const team = !lcSelf(entry), form = el('div', 'ag-loop-form'); form.dataset.loopForm = entry.flow;
      if (team) form.append(lcPathList(entry), el('p', 'ag-loop-hint', 'Then back to ' + lcTeamOf(entry.path).worker + '.'));
      form.append(lcFieldRow(entry, 'Goal', 'goal', 'textarea'), lcFieldRow(entry, team ? 'Check command (optional)' : 'Check command', 'check', 'text', team ? 'With a judge the loop can pass without a check: it passes when the check (if any) exits 0 and every judge passes.' : 'The loop is done when it exits 0.'),
        lcFieldRow(entry, lcCurrent(entry).schedule === 'timebox' ? 'Attempts (1 to 50, optional when time-boxed)' : 'Attempts (1 to 50, required)', 'attempts', 'number'), lcFieldRow(entry, 'Seconds per attempt (optional)', 'attempt_seconds', 'number'),
        lcFieldRow(entry, 'Seconds in total (optional)', 'seconds', 'number'), lcFieldRow(entry, 'No new attempt once spend reaches… (dollars, optional)', 'cost', 'number', 'Checked before each attempt; an attempt already begun can pass it.'),
        lcFieldRow(entry, 'Session', 'session', 'session'));
      lcTimingFields(form, entry);
      if (team) {
        form.append(lcFieldRow(entry, 'Files the worker must write (optional, one path per line)', 'artifacts', 'textarea', 'A turn that leaves one of them out is sent back to the worker.'));
        const approval = el('label', 'ag-check ag-loop-asks'), tick = el('input'); tick.type = 'checkbox'; tick.checked = lcCurrent(entry).approval === true; tick.dataset.loopField = 'approval';
        tick.addEventListener('change', () => lcEdit(entry, { approval: tick.checked }));
        approval.append(tick, el('span', '', 'Ask me before it passes')); form.append(approval);
      }
      const asks = el('label', 'ag-check ag-loop-asks'), box = el('input'); box.type = 'checkbox'; box.checked = lcCurrent(entry).allow_asks === true; box.dataset.loopField = 'allow_asks';
      box.addEventListener('change', () => lcEdit(entry, { allow_asks: box.checked }));
      asks.append(box, el('span', '', 'Allow actions that would ask')); form.append(asks);
      form.append(el('p', 'ag-loop-hint', 'Off: an action that would ask for permission is refused. On: the agent can do anything its agent file does not deny; use a folder you can afford to lose.'));
      if (team) form.append(lcMore(entry));
      const actions = el('div', 'ag-form-actions'), buttons = el('div', 'ag-form-buttons'), busy = lcBusy.has(entry.flow);
      const save = setupButton('Save', { loopControl: 'save' }, () => { if (lcFree(entry.flow, 'c:save')) lcSave(entry); }, 'ag-form-submit');
      buttons.append(save, setupButton('Try without saving', { loopControl: 'trial' }, () => lcTrial(entry)));
      if (entry.settings) buttons.append(setupButton('Remove', { loopControl: 'remove' }, () => { if (lcFree(entry.flow, 'c:remove')) lcRemove(entry); }));
      if (busy) buttons.querySelectorAll('button').forEach(button => button.setAttribute('aria-disabled', 'true'));
      actions.append(buttons); form.append(actions);
      form.append(el('p', 'ag-loop-hint', 'Try without saving runs once with the values above. The saved loop is not changed.'));
      item.append(form);
    }
    function lcLines(item, entry) {
      const said = lcNotes.get(entry.flow);
      if (said && !said.run) { const line = el('p', said.kind === 'error' ? 'ag-form-error ag-loop-line' : 'ag-form-reason ag-loop-line', said.text); line.dataset.loopLine = said.kind; line.setAttribute('role', said.kind === 'error' ? 'alert' : 'status'); item.append(line); }
      else if (lcBusy.has(entry.flow) && !said) item.append(el('p', 'ag-form-reason ag-loop-line', 'Waiting for the answer…'));
      const undo = lcUndo.get(entry.flow);
      if (undo) { const row = el('p', 'ag-setup-undo'); row.append(el('span', '', undo.what + ' '), setupButton('Undo', { loopControl: 'undo' }, () => lcUndoNow(entry))); item.append(row); }
    }
    // What a run was pinned to: the check and the limits it used, in the words of the settings.
    function lcDefinition(full) {
      const box = el('div', 'ag-loop-definition'); box.dataset.loopDefinition = '';
      const settings = full.definition?.settings || {}, limits = settings.limits || {}, line = (label, value) => { const p = el('p', 'ag-loop-def'); p.append(el('span', 'ag-loop-def-label', label), el('span', 'ag-loop-def-value', value)); box.append(p); return p; };
      line('Pinned', 'what this run used, even if the settings changed since');
      if (settings.check?.command) { const p = line('Check', ''); const code = el('code', '', text(settings.check.command)); p.lastChild.append(code, document.createTextNode(lcKnown(settings.check.timeout) ? ' (stops after ' + Number(settings.check.timeout) + ' s)' : '')); }
      else line('Check', lcIsTeam(full) ? 'none: the judges decide' : 'none');
      if (lcIsTeam(full)) {
        const path = Array.isArray(full.definition?.path) ? full.definition.path : [];
        line('Steps', (full.definition.steps || []).map(step => lcStepName(step.id, path)).join(' → ') + ' → ' + text(path[0]));
        if (settings.approval === 'before_pass') line('Approval', 'asked before it passes');
        if (Array.isArray(settings.artifacts) && settings.artifacts.length) line('Files', settings.artifacts.slice(0, 20).map(text).join(', '));
      }
      const bits = [lcKnown(limits.attempts) ? plural(Number(limits.attempts), 'attempt', 'attempts') : 'no attempt limit'];
      if (lcKnown(limits.attempt_seconds)) bits.push(Number(limits.attempt_seconds) + '\u00a0s per attempt');
      if (lcKnown(limits.seconds)) bits.push(Number(limits.seconds) + '\u00a0s in total');
      if (lcKnown(limits.cost)) bits.push('no new attempt once spend reaches ' + cost(limits.cost));
      line('Limits', bits.join(' · '));
      if (settings.timing) line('Timing', lcTimingText(settings.timing));
      line('Session', (settings.session === 'fresh' ? 'a fresh one for each attempt' : 'one for every attempt') + ' · actions that would ask: ' + (settings.allow_asks ? 'allowed' : 'refused'));
      if (full.definition?.goal) line('Goal', text(full.definition.goal).trim());
      if (full.definition?.workdir) line('Folder', text(full.definition.workdir));
      return box;
    }
    const lcClip = line => Array.from(line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')).slice(0, 400).join('');
    // ---- v7: the steps of a worker-and-judge run, a person's answers, recovery, history, compare and versions ----
    const lcIsTeam = full => (Array.isArray(full?.definition?.steps) ? full.definition.steps : []).some(step => step.role === 'judge' || String(step.id).startsWith('judge:'));
    // A step id as a name: the worker's agent, "the check", a judge's agent.
    const lcStepName = (id, path) => id === 'work' ? text(path?.[0]) || 'the worker' : id === 'check' ? 'the check' : text(id).replace(/^judge:/, '');
    const LC_STEP_WORDS = {
      work: { returned: 'returned', stalled: 'stopped at its time limit', agent_error: 'agent error', no_artifact: 'did not write a required file' },
      judge: { pass: 'passed the work', fail: 'failed the work', inconclusive: 'could not decide', agent_error: 'agent error', stalled: 'stopped at its time limit' },
      check: { pass: 'passed', fail: 'failed', inconclusive: 'inconclusive', check_error: 'could not run' }
    };
    const lcStepKind = step => step?.kind === 'check' || step?.step === 'check' ? 'check' : step?.role === 'judge' || String(step?.step).startsWith('judge:') ? 'judge' : 'work';
    const lcStepOutcome = step => step?.outcome ? LC_STEP_WORDS[lcStepKind(step)][step.outcome] || text(step.outcome).replace(/_/g, ' ') : 'not finished';
    // Where a step's result sent the run, in words ("sent back to impl-openai", "asked you", "stopped").
    function lcRouteWords(route, from, path) {
      if (!route) return '';
      if (route === 'done') return 'finished the loop';
      if (route === 'human') return 'asked you';
      if (route === 'stop') return 'stopped';
      if (route === 'retry') return 'tried the turn again';
      if (route === 'work' && from !== 'work') return 'sent back to ' + lcStepName('work', path);
      return 'went on to ' + lcStepName(route, path);
    }
    const lcAgo = time => { const said = ago(time); return said === 'now' ? 'just now' : said + ' ago'; };
    function lcStepLine(step, path) {
      const bits = [lcStepOutcome(step) + (Number(step.try) > 1 ? ' (try ' + Number(step.try) + ')' : '')];
      if (lcStepKind(step) === 'check' && lcKnown(step.exit)) bits.push('exit ' + Number(step.exit));
      const route = lcRouteWords(step.route, step.step, path); if (route) bits.push(route);
      if (lcKnown(step.seconds)) bits.push(lcTime(step.seconds));
      if (lcStepKind(step) !== 'check' && step.outcome) bits.push(lcCost(step.cost));
      if (step.error) bits.push(sentence(lcClip(text(step.error))));
      return bits.join(' · ');
    }
    // A long text shows its first lines and folds the rest, so a page of findings does not push the run away.
    function lcTextBlock(parent, label, value) {
      const whole = text(value).replace(/\u0000/g, '').replace(/\n+$/, '');
      if (!whole.trim()) return;
      const lines = whole.split('\n'), head = lines.slice(0, 6).map(lcClip).join('\n'), cut = lines.length > 6 || lines.some(line => line.length > 400);
      parent.append(el('p', 'ag-loop-hint', label));
      const pre = el('pre', 'ag-loop-output', head); pre.dataset.loopText = ''; pre.tabIndex = 0; pre.setAttribute('aria-label', label); parent.append(pre);
      if (cut) {
        const fold = el('details', 'ag-loop-fold'); fold.dataset.loopFold = '';
        fold.append(el('summary', '', 'Show all of it (' + plural(lines.length, 'line', 'lines') + ', ' + whole.length + ' characters)'));
        const all = el('pre', 'ag-loop-output', whole.replace(/[\u0001-\u0008\u000b-\u001f\u007f]/g, '')); all.tabIndex = 0; all.setAttribute('aria-label', label + ', in full'); fold.append(all); parent.append(fold);
      }
    }
    function lcOutputBlock(item, given, n) {
      const output = text(given?.check_output).replace(/\n+$/, '');
      if (!output) return;
      const lines = output.split('\n'), shown = lines.slice(-LC_OUTPUT_LINES);
      if (lines.length > shown.length || given?.check_output_truncated) item.append(el('p', 'ag-loop-hint', (lines.length > shown.length ? plural(lines.length - shown.length, 'earlier line', 'earlier lines') + ' not shown' : 'The output was cut') + (given?.check_output_truncated ? '; only its last part was kept' : '') + '.'));
      const pre = el('pre', 'ag-loop-output', shown.map(lcClip).join('\n')); pre.tabIndex = 0; pre.setAttribute('aria-label', 'Last lines of the check output, attempt ' + n); item.append(pre);
    }
    function lcPassedBy(by, judges) {
      const parts = text(by).split('+').filter(Boolean), who = parts.filter(part => part !== 'approval').map(part => part === 'check' ? 'the check' : part === 'judges' ? (judges > 1 ? 'the judges' : 'the judge') : part);
      if (!parts.length) return '';
      if (parts.length === 1 && parts[0] === 'watch') return 'Passed: the watch command exited with its done code.';
      return 'Passed' + (who.length ? ' by ' + who.join(' and ') : '') + (parts.includes('approval') ? ' with your approval' : '') + '.';
    }
    function lcStepRows(item, attempt, given, ctx) {
      (Array.isArray(attempt.steps) ? attempt.steps : []).forEach(step => {
        const row = el('div', 'ag-loop-step'), kind = lcStepKind(step), id = text(step.step);
        row.dataset.loopStepRow = id; row.dataset.outcome = text(step.outcome);
        const label = kind === 'check' ? 'Check' : lcStepName(id, ctx.path) + ' · ' + (kind === 'work' ? 'work' : 'judge'), here = lcInspect?.run === ctx.run && lcInspect.step === id;
        const chip = setupButton(label, { loopControl: 'inspect:' + ctx.run + ':' + id }, () => { lcInspect = here ? null : { run: ctx.run, step: id }; lcRedraw('c:inspect:' + ctx.run + ':' + id); }, 'ag-text-button ag-loop-chip');
        chip.title = 'Show every try of this step'; chip.setAttribute('aria-pressed', String(here));
        row.append(chip, el('span', 'ag-loop-step-text', lcStepLine(step, ctx.path)));
        const texts = (Array.isArray(given?.steps) ? given.steps : []).find(one => one.step === id && Number(one.try) === Number(step.try));
        if (kind === 'check') lcOutputBlock(row, given, attempt.n);
        else if (kind === 'judge') lcTextBlock(row, 'What ' + lcStepName(id, ctx.path) + ' found', texts?.findings);
        item.append(row);
      });
    }
    function lcAttempt(parent, attempt, given, next, ctx = {}) {
      const item = el('div', 'ag-loop-attempt'); item.dataset.attempt = String(attempt.n);
      const head = el('div', 'ag-loop-attempt-head'); head.append(el('h4', '', 'Attempt ' + attempt.n));
      if (ctx.run) {
        const picked = lcCompare.mode === 'attempt' && lcCompare.run === ctx.run && lcCompare.attempts.includes(attempt.n);
        const pick = setupButton(picked ? 'Picked to compare' : 'Compare', { loopControl: 'compare-attempt:' + ctx.run + ':' + attempt.n }, () => lcPickAttempt(ctx.run, attempt.n), 'ag-text-button ag-loop-tool');
        pick.setAttribute('aria-pressed', String(picked)); head.append(pick);
      }
      item.append(head);
      if (ctx.team) { lcStepRows(item, attempt, given, ctx); parent.append(item); return; }
      const agent = el('p', 'ag-loop-agent'), turn = attempt.agent;
      agent.textContent = turn ? 'Agent: ' + (LC_AGENT[turn.outcome] || text(turn.outcome) || 'no outcome') + ' · ' + lcTime(turn.seconds) + ' · ' + lcCost(turn.cost) + (turn.error ? ' · ' + sentence(lcClip(text(turn.error))) : '') : 'Agent: working…';
      item.append(agent);
      const check = el('p', 'ag-loop-check'), result = attempt.check;
      if (result) {
        check.dataset.outcome = text(result.outcome);
        check.textContent = 'Check: ' + (LC_CHECK[result.outcome] || text(result.outcome) || 'no outcome') + (lcKnown(result.exit) ? ' · exit ' + Number(result.exit) : '') + (result.timed_out ? ' · timed out' : '') + ' · ' + lcTime(result.seconds) + (result.error ? ' · ' + sentence(lcClip(text(result.error))) : '');
      } else check.textContent = turn ? 'Check: not run yet' : 'Check: waiting for the agent';
      item.append(check);
      lcOutputBlock(item, given, attempt.n);
      if (attempt.feedback && next?.message) {
        item.append(el('p', 'ag-loop-hint', 'Sent to the agent next:'));
        const pre = el('pre', 'ag-loop-feedback', text(next.message).replace(/\n+$/, '')); item.append(pre);
      }
      parent.append(item);
    }
    // One step across the attempts: every try, what it said and where it sent the run.
    function lcHistory(body, run, full, stepId, ctx) {
      const panel = el('div', 'ag-loop-history'); panel.dataset.loopHistory = stepId;
      const head = el('div', 'ag-loop-attempt-head'), kind = lcStepKind({ step: stepId, role: String(stepId).startsWith('judge:') ? 'judge' : '' });
      const title = el('h4', '', (kind === 'check' ? 'The check' : lcStepName(stepId, ctx.path) + (kind === 'judge' ? ' (judge)' : ' (work)')) + ': every try'); title.dataset.loopHistoryTitle = '';
      head.append(title, setupButton('Close', { loopControl: 'history-close' }, () => { lcInspect = null; lcRedraw('c:inspect:' + run.run + ':' + stepId); }, 'ag-text-button ag-loop-tool'));
      panel.append(head);
      let count = 0;
      (Array.isArray(full.run?.attempts) ? full.run.attempts : []).forEach(attempt => {
        const given = (Array.isArray(full.attempts) ? full.attempts : []).find(one => one.n === attempt.n);
        (Array.isArray(attempt.steps) ? attempt.steps : []).filter(step => step.step === stepId).forEach(step => {
          const one = el('div', 'ag-loop-try'); one.dataset.loopTry = String(++count);
          one.append(el('h5', '', 'Attempt ' + attempt.n + (Number(step.try) > 1 ? ', try ' + Number(step.try) : '')), el('p', 'ag-loop-step-text', lcStepLine(step, ctx.path)));
          const texts = (Array.isArray(given?.steps) ? given.steps : []).find(item => item.step === stepId && Number(item.try) === Number(step.try));
          if (kind === 'check') lcOutputBlock(one, given, attempt.n);
          else { lcTextBlock(one, 'Message sent', texts?.message); lcTextBlock(one, 'Reply', texts?.reply); lcTextBlock(one, 'Findings', texts?.findings); }
          panel.append(one);
        });
      });
      if (!count) panel.append(el('p', 'ag-run-empty', 'This step has not run yet'));
      body.append(panel);
    }
    // A person is asked: the question in words and the three answers, each confirmed here before it is sent.
    function lcWaiting(body, run, full) {
      const info = full.run || {}, wait = info.waiting || run.waiting || {}, path = full.definition?.path || [], worker = lcStepName('work', path), id = run.run;
      const box = el('div', 'ag-loop-waiting'); box.dataset.loopWaiting = '';
      const who = wait.step ? lcStepName(wait.step, path) + ' ' + lcStepOutcome({ step: wait.step, outcome: wait.outcome, role: String(wait.step).startsWith('judge:') ? 'judge' : '', kind: wait.step === 'check' ? 'check' : 'agent' }) : 'The run';
      box.append(el('p', 'ag-loop-waiting-q', who + (wait.outcome === 'pass' ? '. Nothing counts as passed until you answer.' : '. The run is waiting for you.')));
      // v7 r3: a run that says it waits but has no controller reads no answer: the page says so, and an answer is followed by a resume.
      // `answered` is the run record's: an answer is saved and not taken yet. Without it (an older server) only a 409 from an answer tells.
      const alone = (typeof info.live === 'boolean' ? info.live : run.live) === false, key = lcQuestion(run, info, wait);
      if (lcAnswered.has(id) && lcAnswered.get(id) !== key) lcAnswered.delete(id);
      const field = typeof info.answered === 'boolean' ? info.answered : typeof run.answered === 'boolean' ? run.answered : null;
      const saved = alone && (field !== null ? field : lcAnswered.has(id));
      if (alone) {
        const gone = el('p', 'ag-loop-waiting-alone', (saved ? 'Your answer is saved. Nothing is running the run. Resume starts it so it can read the answer.' : 'The run is waiting for your answer, but nothing is running it.') + (saved ? '' : ' Your answer is saved and the run is started again with it.')); gone.dataset.loopAlone = '';
        box.append(gone);
      }
      if (saved) {
        const buttons = el('span', 'ag-form-buttons');
        buttons.append(setupButton('Resume', { loopControl: 'resume:' + id }, () => lcRunOp(run, { op: 'resume', run: id }, 'Resumed. The run goes on.', 'c:resume:' + id), 'ag-form-submit'));
        box.append(buttons); body.append(box); return;
      }
      box.append(el('p', 'ag-loop-hint', 'Approve carries on. Send back returns the work to ' + worker + ', with a note if you write one. Stop ends the run.'));
      const send = (answer, said) => () => {
        if (!lcFree(run.flow, 'c:confirm-' + answer + ':' + id, id)) return;
        const note = answer === 'reject' ? text(lcAnswer?.note).trim() : '';
        lcAnswer = null;
        const request = { op: 'answer', run: id, answer, ...(note ? { note } : {}) };
        if (alone) lcAnswerAlone(run, request, 'c:' + answer + ':' + id, key); else lcRunOp(run, request, said, 'c:' + answer + ':' + id);
      };
      if (lcAnswer?.run === id) {
        const kind = lcAnswer.kind, dialog = el('div', 'ag-loop-ask'); dialog.dataset.loopAsk = kind; dialog.setAttribute('role', 'group'); dialog.setAttribute('aria-label', 'Confirm your answer');
        dialog.append(el('p', '', kind === 'approve' ? 'Approve and carry on?' : kind === 'reject' ? 'Send the work back to ' + worker + '?' : 'End this run here? It is not counted as passed.'));
        if (kind === 'reject') {
          const field = el('label', 'ag-field'), note = el('textarea', 'ag-route-text ag-loop-goal'); note.rows = 3; note.spellcheck = false; note.value = text(lcAnswer.note); note.dataset.loopField = 'note';
          note.addEventListener('input', () => { if (lcAnswer) lcAnswer.note = note.value; });
          field.append(el('span', 'ag-form-label', 'Note for ' + worker + ' (optional)'), note); dialog.append(field);
        }
        const buttons = el('span', 'ag-form-buttons');
        buttons.append(setupButton(kind === 'approve' ? 'Approve' : kind === 'reject' ? 'Send back' : 'Stop the run', { loopControl: 'confirm-' + kind + ':' + id }, send(kind, 'Your answer was sent.'), 'ag-form-submit'),
          setupButton('Not yet', { loopControl: 'not-yet:' + id }, () => { const was = lcAnswer?.kind; lcAnswer = null; lcRedraw('c:' + was + ':' + id); }));
        dialog.append(buttons); box.append(dialog);
      } else {
        const buttons = el('span', 'ag-form-buttons');
        [['approve', 'Approve'], ['reject', 'Send back'], ['stop', 'Stop']].forEach(([kind, label]) => buttons.append(setupButton(label, { loopControl: kind + ':' + id }, () => { lcAnswer = { run: id, kind, note: '' }; lcRedraw(kind === 'reject' ? 'f:note' : 'c:confirm-' + kind + ':' + id); })));
        box.append(buttons);
      }
      body.append(box);
    }
    // The controller's own words for why a run is not going, without the command lines it also prints.
    const lcCutReason = said => text(said).replace(/\.?\s*Resume with --.*$/i, '').replace(/[:;,]?\s*\(?`?agentgraph loop .*$/i, '').trim();
    function lcPaused(body, run, full) {
      const info = full.run || {}, status = info.status || run.status, id = run.run, box = el('div', 'ag-loop-paused'); box.dataset.loopPaused = status;
      const reason = lcCutReason(lcReason(info.reason || run.reason)) || (status === 'interrupted' ? LC_GLOSS.interrupted : 'It is paused.');
      const why = el('p', 'ag-loop-paused-why'); why.append(el('strong', '', (status === 'interrupted' ? 'Interrupted. ' : 'Paused. ') + 'What happened: '), document.createTextNode(sentence(reason)));
      box.append(why);
      const cursor = info.cursor || {}, unsure = cursor.phase === 'started' && (Array.isArray(info.recoveries) ? info.recoveries : []).some(item => item.action === 'pause' && item.step === cursor.step);
      const buttons = el('span', 'ag-form-buttons'), go = (request, said, wanted) => () => lcRunOp(run, request, said, wanted);
      if (unsure) {
        const judge = String(cursor.step).startsWith('judge:');
        buttons.append(setupButton('Ask the agent again', { loopControl: 'redo:' + id }, go({ op: 'resume', run: id, choice: 'redo' }, 'The turn is asked again.', 'c:redo:' + id), 'ag-form-submit'));
        if (!judge) buttons.append(setupButton('Take the turn as done', { loopControl: 'accept:' + id }, go({ op: 'resume', run: id, choice: 'accept' }, 'The turn is taken as done, and the run goes on.', 'c:accept:' + id)));
        const redo = el('p', 'ag-loop-hint', 'Ask the agent again: if the first turn did run, the agent may do the work twice.'); redo.dataset.loopRisk = 'redo';
        box.append(buttons, redo);
        if (judge) box.append(el('p', 'ag-loop-hint', 'A judge\'s turn cannot be taken as done: its verdict would be missing. It can only be asked again.'));
        else { const accept = el('p', 'ag-loop-hint', 'Take the turn as done: if it never ran, its work is missing and the loop goes on without it.'); accept.dataset.loopRisk = 'accept'; box.append(accept); }
      } else { buttons.append(setupButton('Resume', { loopControl: 'resume:' + id }, go({ op: 'resume', run: id }, 'Resumed. The run goes on.', 'c:resume:' + id), 'ag-form-submit')); box.append(buttons); }
      body.append(box);
    }
    function lcRunOp(run, request, said, wanted) {
      lcWrite(run.flow, request, reply => {
        lcNotes.set(run.flow, { kind: 'ok', text: reply?.result === 'cancelled' ? 'The run is cancelled.' : said, run: run.run, ...(request.op === 'resume' ? { resumed: true } : {}) });
        if (request.op === 'resume') { lcAnswered.delete(run.run); lcResumed.set(run.run, { flow: run.flow, at: Date.now(), from: lcSaid(run) }); }
      }, wanted, run.run);
    }
    // An answer to a run nothing is running: it is written, then the run is resumed so it reads it (one confirm, two posts under one busy hold).
    // When the resume is refused the answer stays saved: the page says so and offers Resume alone.
    function lcAnswerAlone(run, request, wanted, key) {
      const flow = run.flow;
      if (!lcAction || lcBusy.has(flow)) return;
      lcBusy.add(flow); lcNotes.delete(flow); lcRedraw(wanted);
      const refused = error => sentence(plainWords(text(error?.message))) || 'It was refused.';
      ask(lcAction, request).then(() => {
        if (!alive) return;
        lcWrites++;
        return ask(lcAction, { op: 'resume', run: run.run }).then(() => {
          if (!alive) return;
          lcWrites++; lcAnswered.delete(run.run);
          lcNotes.set(flow, { kind: 'ok', text: 'Answered. The run was started again and goes on.', run: run.run, resumed: true });
          lcResumed.set(run.run, { flow, at: Date.now(), from: lcSaid(run) });
        }, error => {
          if (!alive) return;
          lcWrites++; lcAnswered.set(run.run, key);
          lcNotes.set(flow, { kind: 'error', text: 'Your answer is saved, but the run was not started: ' + refused(error) + ' Press Resume to try again.', run: run.run });
        });
      }, error => {
        if (!alive) return;
        lcWrites++;
        // v7 r4: "already has an answer" means one is saved and nothing took it: Resume is the way on, so it is offered (never a dead end).
        const held = /already has an answer/i.test(text(error?.message));
        if (held) lcAnswered.set(run.run, key);
        lcNotes.set(flow, { kind: 'error', text: (sentence(plainWords(text(error?.message))) || 'Not changed.') + (held ? ' Nothing is running the run: press Resume so it can read that answer.' : ''), run: run.run });
      })
        .then(() => { lcBusy.delete(flow); if (alive) { lcRedraw(wanted); lcLoad(true); } });
    }
    // ---- compare ----
    function lcPickRun(id) {
      if (lcCompare.mode !== 'run') { lcCompare.mode = 'run'; lcCompare.runs = []; }
      const at = lcCompare.runs.indexOf(id);
      if (at >= 0) lcCompare.runs.splice(at, 1); else { lcCompare.runs.push(id); if (lcCompare.runs.length > 2) lcCompare.runs.shift(); }
      lcCompare.runs.forEach(one => { if (!lcRuns.has(one)) lcReadRun(one); });
      lcRedraw('c:compare:' + id);
    }
    function lcPickAttempt(run, n) {
      if (lcCompare.mode !== 'attempt' || lcCompare.run !== run) { lcCompare.mode = 'attempt'; lcCompare.run = run; lcCompare.attempts = []; }
      const at = lcCompare.attempts.indexOf(n);
      if (at >= 0) lcCompare.attempts.splice(at, 1); else { lcCompare.attempts.push(n); if (lcCompare.attempts.length > 2) lcCompare.attempts.shift(); }
      lcRedraw('c:compare-attempt:' + run + ':' + n);
    }
    const lcSum = list => list.reduce((total, value) => total + Number(value), 0);
    // What one attempt of a run came to, as plain strings that can be set side by side.
    function lcFacts(full, n) {
      const info = full.run || {}, a = (Array.isArray(info.attempts) ? info.attempts : []).find(item => item.n === n), given = (Array.isArray(full.attempts) ? full.attempts : []).find(item => item.n === n), path = full.definition?.path || [];
      if (!a) return { work: 'no attempt', exit: 'no attempt', tail: '', verdicts: '—', time: '—', cost: 'cost unknown' };
      const steps = Array.isArray(a.steps) ? a.steps : [], work = steps.find(step => step.step === 'work'), check = a.check;
      const seconds = steps.length ? steps.map(step => step.seconds).filter(lcKnown) : [a.agent?.seconds, a.check?.seconds].filter(lcKnown);
      const costs = (steps.length ? steps.filter(step => lcStepKind(step) !== 'check').map(step => step.cost) : [a.agent?.cost]), known = costs.filter(lcKnown);
      return {
        work: work ? lcStepOutcome(work) : a.agent ? LC_AGENT[a.agent.outcome] || text(a.agent.outcome) || 'no outcome' : 'not run',
        exit: check ? (lcKnown(check.exit) ? 'exit ' + Number(check.exit) : LC_CHECK[check.outcome] || 'no result') : 'not run',
        tail: text(given?.check_output).replace(/\n+$/, '').split('\n').slice(-3).map(lcClip).join('\n'),
        verdicts: steps.filter(step => lcStepKind(step) === 'judge').map(step => lcStepName(step.step, path) + ' ' + lcStepOutcome(step)).join('; ') || 'no judge',
        time: seconds.length ? lcTime(lcSum(seconds)) : '—',
        cost: known.length ? lcCost(lcSum(known)) + (known.length < costs.length ? ' and some unknown' : '') : 'cost unknown'
      };
    }
    function lcComparePanel() {
      let titles, rows;
      if (lcCompare.mode === 'attempt' && lcCompare.attempts.length === 2) {
        const full = lcRuns.get(lcCompare.run); if (!full) return null;
        const [x, y] = lcCompare.attempts.slice().sort((p, q) => p - q), A = lcFacts(full, x), B = lcFacts(full, y);
        titles = ['Attempt ' + x, 'Attempt ' + y];
        rows = [['Work', A.work, B.work], ['Check exit', A.exit, B.exit], ['Check output', A.tail, B.tail], ['Verdicts', A.verdicts, B.verdicts], ['Time', A.time, B.time], ['Cost', A.cost, B.cost]];
      } else if (lcCompare.mode === 'run' && lcCompare.runs.length === 2) {
        const fulls = lcCompare.runs.map(id => lcRuns.get(id)); if (fulls.some(one => !one)) return null;
        const listed = lcCompare.runs.map(id => (lc.data?.runs || []).find(one => one.run === id) || {}), last = fulls.map(one => lcFacts(one, (Array.isArray(one.run?.attempts) ? one.run.attempts : []).length)), [A, B] = last;
        titles = listed.map(one => (one.trial ? 'Trial, ' : '') + 'started ' + lcAgo(one.created));
        const status = fulls.map((one, i) => lcWord(one.run?.status || listed[i].status)), used = fulls.map((one, i) => (Array.isArray(one.run?.attempts) ? one.run.attempts.length : 0) + (Number(one.run?.limits?.attempts) || Number(listed[i].limit) ? ' of ' + (Number(one.run?.limits?.attempts) || Number(listed[i].limit)) : ''));
        const total = key => fulls.map((one, i) => key === 'time' ? lcTime(one.run?.totals?.seconds ?? listed[i].seconds) : lcCost(one.run?.totals?.cost ?? listed[i].cost));
        rows = [['Status', status[0], status[1]], ['Attempts used', used[0], used[1]], ['Work', A.work, B.work], ['Check exit', A.exit, B.exit], ['Check output', A.tail, B.tail], ['Verdicts', A.verdicts, B.verdicts], ['Time', ...total('time')], ['Cost', ...total('cost')]];
      } else return null;
      const panel = el('div', 'ag-loop-compare'); panel.dataset.loopCompare = lcCompare.mode;
      const head = el('div', 'ag-loop-attempt-head'); head.append(el('h4', '', 'Side by side'), setupButton('Clear', { loopControl: 'compare-clear' }, () => { lcCompare.mode = ''; lcCompare.runs = []; lcCompare.attempts = []; lcRedraw('c:compare-clear'); }, 'ag-text-button ag-loop-tool'));
      const titleRow = el('div', 'ag-loop-cmp-row ag-loop-cmp-head'); titleRow.append(el('span', 'ag-loop-cmp-label', ''), el('span', 'ag-loop-cmp-value', titles[0]), el('span', 'ag-loop-cmp-value', titles[1]));
      panel.append(head, titleRow);
      rows.forEach(([label, a, b]) => {
        // An unknown cost or time on either side is not a match and not a difference: the page cannot tell.
        const unknown = ['Cost', 'Time'].includes(label) && [a, b].some(value => !value || value === '\u2014' || /unknown/i.test(value)), differs = a !== b, row = el('div', 'ag-loop-cmp-row'); row.dataset.compareRow = label; row.dataset.differs = unknown ? 'unknown' : String(differs);
        const one = el('span', 'ag-loop-cmp-value', a || '—'), two = el('span', 'ag-loop-cmp-value', b || '—'); one.dataset.compareValue = ''; two.dataset.compareValue = '';
        row.append(el('span', 'ag-loop-cmp-label', label), one, two, el('span', 'ag-loop-cmp-mark', unknown ? 'can\'t tell: a value is not known' : differs ? 'differs' : 'same'));
        panel.append(row);
      });
      return panel;
    }
    // ---- versions ----
    const LC_FIELD_WORDS = { goal: 'the goal', 'check.command': 'the check command', 'check.timeout': 'the check time limit', 'limits.attempts': 'attempts', 'limits.attempt_seconds': 'seconds per attempt', 'limits.seconds': 'seconds in total', 'limits.cost': 'the spend limit', session: 'the session', allow_asks: 'allowing actions that ask', approval: 'asking before it passes', artifacts: 'the required files' };
    function lcFlat(value, prefix = '', into = {}) {
      if (value && typeof value === 'object' && !Array.isArray(value)) Object.keys(value).forEach(key => lcFlat(value[key], prefix ? prefix + '.' + key : key, into)); else into[prefix] = JSON.stringify(value);
      return into;
    }
    // Which fields of one settings differ from another, in words (the version list carries no settings; a run that used it does).
    function lcDiffWords(one, two) {
      const a = lcFlat(one || {}), b = lcFlat(two || {}), names = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => !['version', 'flow'].includes(key) && a[key] !== b[key]);
      const word = key => LC_FIELD_WORDS[key] || (/^steps\./.test(key) ? key.replace(/^steps\./, '').replace(/\./g, ' ') : key.replace(/_/g, ' ').replace(/\./g, ' '));
      return names.length ? [...new Set(names.map(word))].slice(0, 5).join(', ') + (names.length > 5 ? ' and ' + (names.length - 5) + ' more' : '') : 'nothing that shows in the settings';
    }
    // v7 r3: the server's `changed` (dotted setting paths; [] is identical) in words, by first segment.
    const LC_CHANGED = { goal: 'the goal', workdir: 'the folder', check: 'the check', limits: 'the limits', steps: 'the agents\' settings', artifacts: 'the required files', approval: 'asking before a pass', session: 'the session rule' };
    const lcChangedWords = changed => {
      const names = [...new Set(changed.map(path => LC_CHANGED[text(path).split('.')[0]] || 'other settings'))];
      return names.length ? 'differs from the saved loop in: ' + names.join(', ') : 'same as the saved loop';
    };
    function lcVersions(item, entry, runs) {
      const key = 'versions:' + entry.flow, box = el('details', 'ag-loop-versions'); box.dataset.loopVersions = ''; box.open = lcBoxes.has(key);
      box.addEventListener('toggle', () => { if (box.open) lcBoxes.add(key); else lcBoxes.delete(key); });
      const versions = Array.isArray(entry.versions) ? entry.versions : [];
      box.append(el('summary', '', 'Versions and how each did'));
      if (!versions.length) box.append(el('p', 'ag-loop-hint', 'No earlier version is kept yet. Each Save keeps the one before it.'));
      const list = el('ul', 'ag-loop-version-list');
      // An older server sends no `changed`: the rows say what they can (a run that used the version, once opened), and one sentence above the list says the rest.
      const rows = versions.slice(0, 50).map(version => {
        const saved = !!entry.rev && version.sha256 === entry.rev, found = runs.map(run => run.settings_sha256 === version.sha256 ? lcRuns.get(run.run)?.definition?.settings : null).find(Boolean);
        const words = saved ? 'same as the saved loop' : Array.isArray(version.changed) ? lcChangedWords(version.changed) : found ? 'differs from the saved loop in ' + lcDiffWords(found, entry.settings) : '';
        return { version, saved, words };
      });
      if (rows.some(one => !one.words)) { const old = el('p', 'ag-loop-hint', 'What differs from the saved loop shows once a run that used a version is opened.'); old.dataset.loopVersionsOld = ''; box.append(old); }
      rows.forEach(({ version, saved, words }) => {
        const row = el('li', 'ag-loop-version'); row.dataset.loopVersion = text(version.version);
        const said = el('span', 'ag-loop-version-text', 'Kept ' + lcAgo(version.time) + (words ? ' · ' + words : ''));
        row.append(said);
        if (!saved) row.append(setupButton('Go back to this version', { loopControl: 'restore:' + version.version }, () => { if (lcFree(entry.flow, 'c:restore:' + version.version)) lcRestore(entry, text(version.version)); }, 'ag-text-button ag-loop-tool'));
        list.append(row);
      });
      box.append(list);
      if (runs.length) {
        const groups = new Map();
        runs.forEach(run => { const sha = text(run.settings_sha256) || 'unknown'; if (!groups.has(sha)) groups.set(sha, []); groups.get(sha).push(run); });
        const table = el('table', 'ag-loop-version-table'); table.dataset.loopVersionTable = '';
        const head = el('tr'); ['Settings', 'Runs', 'Passed', 'Attempts used', 'Cost', 'Time'].forEach(label => head.append(Object.assign(el('th', '', label), { scope: 'col' })));
        table.append(el('thead')); table.firstChild.append(head);
        const body = el('tbody');
        [...groups.entries()].forEach(([sha, group]) => {
          const trials = group.filter(run => run.trial).length, kept = versions.find(version => version.sha256 === sha), tr = el('tr'); tr.dataset.sha = sha;
          // A version is kept when a Save replaces it: its time is when it stopped being the saved loop.
          const label = trials === group.length ? 'Trial' : sha === entry.rev ? 'The saved loop' : kept ? 'Earlier version, replaced ' + lcAgo(kept.time) : 'Earlier settings';
          const costs = group.map(run => run.cost), known = costs.filter(lcKnown), seconds = group.map(run => run.seconds), knownTime = seconds.filter(lcKnown);
          // Attempts used is over the runs that are over: a queued or running run has not used its attempts yet.
          const finished = group.filter(run => !['queued', 'running', 'waiting', 'paused', 'interrupted'].includes(run.status)), attempts = lcSum(finished.map(run => Number(run.attempts) || 0));
          const mixed = trials > 0 && trials < group.length, won = group.filter(run => run.status === 'passed'), trialWon = won.filter(run => run.trial).length;
          const cells = [label + ' · ' + sha.slice(0, 8), mixed ? plural(group.length, 'run', 'runs') + ', ' + (trials === 1 ? '1 of them a trial' : trials + ' of them trials') : String(group.length),
            mixed ? String(won.length - trialWon) + (trialWon ? ', and ' + trialWon + ' in a trial' : '') : String(won.length),
            finished.length ? (attempts / finished.length).toFixed(1) + ' per finished run' : 'no run is over yet', known.length ? lcCost(lcSum(known)) + (known.length < costs.length ? ' + unknown on ' + (costs.length - known.length) : '') : 'cost unknown',
            knownTime.length ? lcTime(lcSum(knownTime)) + (knownTime.length < seconds.length ? ' + unknown on ' + (seconds.length - knownTime.length) : '') : 'time unknown'];
          const names = ['Settings', 'Runs', 'Passed', 'Attempts used', 'Cost', 'Time'];
          cells.forEach((said, i) => { const cell = el(i ? 'td' : 'th', '', said); cell.dataset.label = names[i]; if (!i) cell.scope = 'row'; tr.append(cell); });
          body.append(tr);
        });
        table.append(body); box.append(table);
      }
      item.append(box);
    }
    function lcRunLine(body, run) {
      const said = lcNotes.get(run.flow);
      if (!said || said.run !== run.run) return;
      // v7 r3: what the note said when the click was answered is checked against what the run reads now.
      let words = said.text;
      const stopped = ['paused', 'interrupted'].includes(run.status);
      if (said.resumed && stopped && !lcResumed.has(run.run)) words = 'The run stopped again. What happened is shown below.';
      if (said.cancel && run.status === 'cancelled') words = 'The run is cancelled.';
      else if (said.cancel && ['paused', 'interrupted', 'waiting'].includes(run.status)) words = 'Cancel was asked, but the run ' + (run.status === 'waiting' ? 'is waiting for you' : 'paused first') + '. It is ' + run.status + ', not cancelled. Press Cancel run to end it.';
      const line = el('p', said.kind === 'error' ? 'ag-form-error ag-loop-line' : 'ag-form-reason ag-loop-line', words); line.dataset.loopLine = said.kind; line.setAttribute('role', said.kind === 'error' ? 'alert' : 'status'); body.append(line);
    }
    function lcBody(row, run, full) {
      const body = el('div', 'ag-loop-body'), info = full.run || {}, status = info.status || run.status, id = run.run, path = Array.isArray(full.definition?.path) ? full.definition.path : [];
      const live = info.live === true || run.live === true || ['queued', 'running'].includes(status), team = lcIsTeam(full), trial = run.trial === true || info.trial === true;
      const ctx = { run: id, path, team };
      if (live || ['paused', 'interrupted', 'waiting'].includes(status)) {
        if (lcCancelAsk === id) {
          const dialog = el('div', 'ag-loop-ask'); dialog.setAttribute('role', 'group'); dialog.setAttribute('aria-label', 'Confirm cancel');
          dialog.append(el('p', '', 'Cancel this run? The turn now running is stopped and no new attempt begins.'));
          const buttons = el('span', 'ag-form-buttons');
          buttons.append(setupButton('Cancel run', { loopControl: 'cancel-confirm:' + id }, () => { if (!lcFree(run.flow, 'c:cancel-confirm:' + id, id)) return; lcCancelAsk = ''; lcWrite(run.flow, { op: 'cancel', run: id }, reply => { lcNotes.set(run.flow, reply?.result === 'cancelled' ? { kind: 'ok', text: 'The run is cancelled.', run: id } : { kind: 'ok', text: 'Cancel asked. The run stops at once or before its next attempt.', run: id, cancel: true }); }, 'c:cancel-run:' + id, id); }, 'ag-form-submit'),
            setupButton('Keep it running', { loopControl: 'cancel-keep:' + id }, () => { lcCancelAsk = ''; lcRedraw('c:cancel-run:' + id); }));
          dialog.append(buttons); body.append(dialog);
        } else {
          const buttons = el('span', 'ag-form-buttons');
          if (status === 'running') buttons.append(setupButton('Pause', { loopControl: 'pause:' + id }, () => lcRunOp(run, { op: 'pause', run: id }, 'Pause asked. The run finishes the step in progress, then waits.', 'c:pause:' + id)));
          buttons.append(setupButton('Cancel run', { loopControl: 'cancel-run:' + id }, () => { lcCancelAsk = id; lcRedraw('c:cancel-confirm:' + id); }));
          body.append(buttons);
          if (status === 'running') body.append(el('p', 'ag-loop-hint', 'Pause finishes the step in progress, then waits.'));
        }
      }
      lcRunLine(body, run);
      if (trial) {
        const note = el('div', 'ag-loop-trialnote'); note.dataset.loopTrialNote = '';
        note.append(el('p', '', 'This was a trial: it used the form\'s values without saving them. The saved loop on disk is unchanged.'));
        const buttons = el('span', 'ag-form-buttons'), entry = lcEntry(run.flow);
        if (entry && full.definition?.settings) {
          const keep = () => { lcKeepAsk = ''; lcSaveAs(entry, lcExplicit(full.definition.settings), text(lcCurrent(entry).rev), 'Kept: these settings are now the saved loop.', 'The loop settings were saved from a trial.', 'c:keep:' + id, id); };
          if (lcKeepAsk === id && lcDirty(entry, full.definition.settings)) {
            // v7 r3: keeping replaces the form's values: asked in place when the form holds unsaved edits.
            const dialog = el('div', 'ag-loop-ask'); dialog.dataset.loopKeepAsk = ''; dialog.setAttribute('role', 'group'); dialog.setAttribute('aria-label', 'Confirm keeping this version');
            dialog.append(el('p', '', 'The form has unsaved changes. Keeping this version replaces them with this version\'s values.'));
            const ask = el('span', 'ag-form-buttons');
            ask.append(setupButton('Keep this version', { loopControl: 'keep-confirm:' + id }, () => { if (lcFree(run.flow, 'c:keep-confirm:' + id, id)) keep(); }, 'ag-form-submit'),
              setupButton('Not yet', { loopControl: 'keep-not-yet:' + id }, () => { lcKeepAsk = ''; lcRedraw('c:keep:' + id); }));
            dialog.append(ask); note.append(dialog);
          } else {
            buttons.append(setupButton('Keep this version', { loopControl: 'keep:' + id }, () => { if (!lcFree(run.flow, 'c:keep:' + id, id)) return; if (lcDirty(entry, full.definition.settings)) { lcKeepAsk = id; lcRedraw('c:keep-confirm:' + id); return; } keep(); }),
              setupButton('Discard', { loopControl: 'discard:' + id }, () => { lcNotes.set(run.flow, { kind: 'ok', text: 'Nothing was saved, so there is nothing to remove: the trial never changed the saved loop.' }); lcRedraw('c:discard:' + id); }));
            note.append(buttons);
          }
        }
        body.append(note);
      }
      if (status === 'waiting') lcWaiting(body, run, full);
      if (status === 'paused' || status === 'interrupted') lcPaused(body, run, full);
      if (lcInspect?.run === id && team) lcHistory(body, run, full, lcInspect.step, ctx);
      body.append(lcDefinition(full));
      const given = new Map((Array.isArray(full.attempts) ? full.attempts : []).map(item => [item.n, item]));
      (Array.isArray(info.attempts) ? info.attempts : []).forEach(attempt => lcAttempt(body, attempt, given.get(attempt.n), given.get(attempt.n + 1), ctx));
      if (!(Array.isArray(info.attempts) && info.attempts.length)) body.append(el('p', 'ag-run-empty', live ? 'No attempt has finished yet' : 'No attempt was made'));
      const final = el('p', 'ag-loop-final'), word = el('span', 'ag-loop-final-status', lcWord(status)); word.dataset.status = text(status); if (status === 'passed') word.dataset.pass = 'true';
      final.append(word); // v7 r3: a paused or interrupted run's reason is in its own block above, once
      final.append(el('span', 'ag-loop-final-reason', ['paused', 'interrupted'].includes(status) ? '' : lcReason(info.reason || run.reason)));
      body.append(final);
      const by = lcPassedBy(info.passed_by || run.passed_by, lcTeamOf(path).judges.length);
      if (status === 'passed' && by) { const line = el('p', 'ag-loop-passedby', by); line.dataset.loopPassedby = ''; body.append(line); }
      row.append(body);
    }
    function lcRunRow(list, run) {
      const open = lcOpen === run.run, full = lcRuns.get(run.run), row = el('div', 'ag-loop-run');
      row.dataset.loopRun = run.run; row.dataset.status = text(run.status); row.dataset.open = String(open); row.dataset.trial = String(run.trial === true);
      const head = el('button', 'ag-loop-run-head'); head.type = 'button'; head.setAttribute('aria-expanded', String(open)); head.dataset.loopControl = 'open:' + run.run;
      const status = el('span', 'ag-loop-status', lcWord(run.status)); status.dataset.status = text(run.status); status.title = LC_GLOSS[run.status] || '';
      if (run.status === 'passed') status.dataset.pass = 'true';
      const meta = el('span', 'ag-loop-meta'), seen = Number(run.attempts) || 0, limit = Number(run.limit) || 0;  // no limit (a timebox with none): just the count
      const age = ago(run.created);
      meta.append(el('span', 'ag-loop-attempts', limit ? seen + ' of ' + limit + (limit === 1 ? ' attempt' : ' attempts') : plural(seen, 'attempt', 'attempts')), el('span', 'ag-loop-time', lcTime(run.seconds)), el('span', 'ag-loop-cost', lcCost(run.cost)), el('span', 'ag-loop-age', age === 'now' ? 'just now' : age + ' ago'));
      head.append(status);
      if (run.trial === true) { const mark = el('span', 'ag-loop-trial', 'Trial'); mark.dataset.loopTrial = ''; head.append(mark); }
      head.append(meta);
      head.addEventListener('click', () => { lcOpen = open ? '' : run.run; lcCancelAsk = ''; lcKeepAsk = ''; lcAnswer = null; lcInspect = null; if (!open && !lcRuns.has(run.run)) lcReadRun(run.run); else if (!open) lcSyncOpen(); lcRedraw('c:open:' + run.run); });
      row.append(head);
      const picked = lcCompare.mode === 'run' && lcCompare.runs.includes(run.run), tools = el('div', 'ag-loop-run-tools');
      const pick = setupButton(picked ? 'Picked to compare' : 'Compare', { loopControl: 'compare:' + run.run }, () => lcPickRun(run.run), 'ag-text-button ag-loop-tool'); pick.setAttribute('aria-pressed', String(picked));
      tools.append(pick); row.append(tools);
      if (open) {
        const note = lcNotes.get('run:' + run.run);
        if (full) lcBody(row, run, full); else row.append(note ? el('p', 'ag-form-error ag-loop-line', note.text) : el('p', 'ag-run-empty ag-loop-line', 'Reading the run…'));
      }
      list.append(row);
    }
    // The section of one flow. Not drawn without the host's action, nor for a flow the loops list does not know.
    function lcSection(flow) {
      if (!lcAction) return null;
      lcLoad(false); lcSchedule();
      const entry = lcEntry(flow.id), item = el('section', 'ag-detail-section ag-loopbox');
      // A flow the list does not hold, or holds with another path, is read for once more (the flow may be newer than the list).
      const sig = flow.path.join('>');
      if (entry && (!Array.isArray(entry.path) || entry.path.join('>') === sig)) lcAsked.delete(flow.id);
      else if (lc.data && !lc.error && !lc.loading && lcAsked.get(flow.id) !== sig) { lcAsked.set(flow.id, sig); lcLoad(true); }
      item.dataset.loopFor = flow.id;
      item.append(el('h3', '', 'Loop'));
      if (lc.error) {
        const line = el('p', 'ag-form-error ag-loop-line', lc.error); line.dataset.loopLine = 'error'; line.setAttribute('role', 'alert'); item.append(line);
        const again = el('p', 'ag-setup-undo'); again.append(setupButton('Try again', { loopControl: 'retry' }, () => { lc.error = ''; lcLoad(true); lcRedraw('c:retry'); })); item.append(again);
      }
      if (!entry) { if (!lc.error && (!lc.data || lc.loading)) item.append(el('p', 'ag-run-empty', 'Reading the loop settings…')); return lc.data && !lc.error && !lc.loading ? null : item; }
      item.dataset.loopRunnable = String(entry.runnable === true);
      if (entry.runnable !== true) item.append(Object.assign(el('p', 'ag-form-reason ag-loop-reason', text(entry.reason) || 'This flow cannot be a loop.'), { }));
      if (entry.runnable !== true) item.lastChild.dataset.loopReason = '';
      if (entry.problem) { const line = el('p', 'ag-form-error ag-loop-problem', 'The saved settings cannot be used: ' + sentence(plainWords(text(entry.problem)))); line.dataset.loopProblem = ''; item.append(line); }
      if (entry.runnable === true) {
        item.append(el('p', 'ag-loop-intro', lcSelf(entry) ? 'Runs this agent again and again. After each turn your check command runs; the loop is done when it exits 0, or when a limit is reached.'
          : lcTeamOf(entry.path).worker + ' works, then each judge reads the result. A failed check or judge sends the work back to ' + lcTeamOf(entry.path).worker + '; the loop is done when the check (if any) exits 0 and every judge passes, or when a limit is reached.'));
        lcTimedPanel(item, entry); lcForm(item, entry); lcLines(item, entry);
        const runRow = el('div', 'ag-loop-runrow'), blocked = lcNeedsCheck(entry);
        // A loop with no saved check command cannot run: said before Run, and Run is off with that reason (Save still works).
        const why = 'A loop on one agent needs a check command to run. Enter one above and press Save.';
        if (blocked) { const need = el('p', 'ag-form-reason ag-loop-need', why); need.dataset.loopNeed = 'check'; runRow.append(need); }
        if (lcStarts.has(entry.flow)) runRow.append(lcStartForm(entry));
        else {
          const run = setupButton('Run', { loopControl: 'run' }, () => lcRunPressed(entry), 'ag-form-submit');
          if (blocked) { run.setAttribute('aria-disabled', 'true'); run.dataset.loopBlocked = 'true'; run.title = why; }
          runRow.append(run);
        }
        item.append(runRow);
        // v7 r3: Run starts the saved loop; while the form holds other values, the page says so beside it and shows where the form's values go.
        lcHintSync = () => {
          const button = runRow.querySelector('[data-loop-control="run"]'), now = lcEntry(entry.flow); if (!button || !now) return;
          const hint = runRow.querySelector('[data-loop-run-hint]'), dirty = lcDirty(now);
          if (dirty && !hint) { const one = el('span', 'ag-loop-hint ag-loop-run-hint', 'Runs the saved loop. Use Try without saving for the values in the form.'); one.dataset.loopRunHint = ''; button.after(one); }
          else if (!dirty && hint) hint.remove();
        };
        lcHintSync();
        const runs = lcRunsOf(flow.id), list = el('div', 'ag-loop-runs');
        lcVersions(item, entry, runs);
        item.append(el('p', 'ag-form-label ag-loop-runs-label', 'Runs'));
        const cmp = lcComparePanel(); if (cmp) item.append(cmp);
        else if (lcCompare.mode) item.append(el('p', 'ag-loop-hint ag-loop-cmp-hint', lcCompare.mode === 'run' ? 'Pick two runs with Compare to set them side by side.' : 'Pick two attempts of the run to set them side by side.'));
        item.append(list);
        appendList(list, runs, run => lcRunRow(list, run));
        if (!runs.length) list.append(el('p', 'ag-run-empty', 'No runs yet'));
      }
      const orphans = lc.data?.orphans || [];
      if (orphans.length) { const line = el('p', 'ag-form-reason ag-loop-orphans', 'Saved loop settings with no flow: ' + orphans.slice(0, 20).map(text).join(', ') + (orphans.length > 20 ? ' and ' + (orphans.length - 20) + ' more' : '') + '.'); line.dataset.loopOrphans = ''; item.append(line); }
      return item;
    }
    // ---- end v4 ----
    // ---- blocks: a loop body built from control blocks (agentgraph.blocks; GET/POST /api/blocks, GET /api/blocks/run) ----
    // Under a flow's Loop section: the flow's saved blocks drawn as nested blocks (a C-shaped block holds the blocks it runs), a
    // palette that adds a block to the end of the body, the body as JSON to edit, Save / Remove / Start from the drawing, Run with a
    // goal, and the flow's runs. Everything shown is what the back end last said; a refusal is its own words beside the form.
    const bkFetch = async request => {
      const read = request.op === 'read';
      const response = await fetch(read ? (request.run ? '/api/blocks/run?id=' + encodeURIComponent(request.run) : '/api/blocks') : '/api/blocks', read ? { cache: 'no-store' }
        : { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
      let data = null;
      try { data = await response.json(); } catch (_) { /* the status says it */ }
      if (!response.ok || !data || data.error) throw Object.assign(new Error(data?.error || 'The blocks could not be read or changed (' + response.status + ')'), { status: response.status, ...(typeof data?.rev === 'string' ? { rev: data.rev } : {}) });
      return data;
    };
    const bkAction = action('blocks') || (options.actions && typeof fetch === 'function' && /^https?:$/.test(typeof location === 'object' ? location.protocol : '') ? bkFetch : null);
    const bk = { data: null, at: 0, loading: false, error: '' }, bkDrafts = new Map(), bkNotes = new Map(), bkGoals = new Map(), bkRuns = new Map();
    let bkOpen = '', bkTimer = null;
    const BK_TEMPLATES = {
      agent: () => ({ kind: 'agent', agent: '', task: 'Work toward the goal: {goal}' }),
      judge: () => ({ kind: 'agent', agent: '', task: 'Judge the work against the goal from the files themselves.', verdict: true, session: 'fresh' }),
      check: () => ({ kind: 'check', command: '' }),
      branch: () => ({ kind: 'branch', if: { last: 'fail' }, then: [], else: [] }),
      parallel: () => ({ kind: 'parallel', join: 'all', lanes: [[], []] }),
      for_each: () => ({ kind: 'for_each', items: [], as: 'item', body: [] }),
      escalate: () => ({ kind: 'escalate', ladder: [{ after: 0, body: [] }, { after: 2, body: [] }] }),
      call: () => ({ kind: 'call', flow: '' })
    };
    const BK_WORDS = { agent: 'Agent', judge: 'Judge', check: 'Check', branch: 'If / else', parallel: 'At once', for_each: 'For each', escalate: 'Escalate', call: 'Call a flow' };
    const bkEntry = id => (bk.data?.flows || []).find(row => row.flow === id) || null;
    const bkRunsOf = id => (bk.data?.runs || []).filter(run => run.flow === id);
    function bkLoad(force) {
      if (!bkAction || bk.loading || (!force && (bk.data || bk.error) && Date.now() - bk.at < LC_FRESH_MS)) return;
      bk.loading = true;
      ask(bkAction, { op: 'read' }).then(reply => { bk.data = { flows: Array.isArray(reply.flows) ? reply.flows : [], runs: Array.isArray(reply.runs) ? reply.runs : [] }; bk.error = ''; },
        error => { bk.error = sentence(text(error?.message) || 'The blocks could not be read'); }).then(() => {
        bk.loading = false; bk.at = Date.now();
        if (!alive) return;
        const live = (bk.data?.runs || []).some(run => run.status === 'queued' || run.status === 'running');
        clearTimeout(bkTimer); bkTimer = live ? setTimeout(() => bkLoad(true), LC_POLL_MS) : null;
        if (bkOpen) bkReadRun(bkOpen);
        lcRedraw('', false);
      });
    }
    function bkReadRun(run) {
      ask(bkAction, { op: 'read', run }).then(reply => { bkRuns.set(run, reply); }, error => { bkRuns.set(run, { error: sentence(text(error?.message)) }); }).then(() => lcRedraw('', false));
    }
    function bkWrite(flow, request, said) {
      bkNotes.set(flow, { kind: 'info', text: 'Working…' }); lcRedraw('', true);
      ask(bkAction, request).then(reply => {
        bkNotes.set(flow, { kind: 'info', text: said(reply) });
        if (request.op !== 'start') bkDrafts.delete(flow);
        if (request.op === 'start' && reply.run) bkOpen = reply.run;
      }, error => {
        bkNotes.set(flow, { kind: 'error', text: sentence(text(error?.message) || 'The change was refused') + (error?.status === 409 ? ' ' + STALE_SAID : '') });
      }).then(() => bkLoad(true));
    }
    // One block as the page draws it: a coloured strip with what it does; a block that holds others draws them inside it.
    function bkBlock(block) {
      const kind = block?.kind === 'agent' && block.verdict ? 'judge' : text(block?.kind);
      const box = el('div', 'ag-bk-block ag-bk-' + kind.replace(/[^a-z_]/g, '')), head = el('div', 'ag-bk-head');
      head.append(el('span', 'ag-bk-kind', BK_WORDS[kind] || kind));
      const what = kind === 'agent' || kind === 'judge' ? text(block.agent) + ': ' + text(block.task).split('\n')[0]
        : kind === 'check' ? text(block.command) : kind === 'call' ? text(block.flow) + (block.goal ? ' · ' + text(block.goal) : '')
        : kind === 'branch' ? 'if ' + (block.if?.last ? 'the last block ' + (block.if.last === 'pass' ? 'passed' : 'failed') : text(block.if?.block) + ' ' + (block.if?.is === 'pass' ? 'passed' : 'failed'))
        : kind === 'parallel' ? 'join ' + text(block.join || 'all') : kind === 'for_each' ? text(block.as || 'item') + ' in ' + (Array.isArray(block.items) ? block.items.map(text).join(', ') : '')
        : '';
      if (what) head.append(el('span', 'ag-bk-what', Array.from(what).slice(0, 140).join('')));
      if (block?.id) head.append(el('span', 'ag-bk-id', '#' + text(block.id)));
      if (block?.keep_going) head.append(el('span', 'ag-bk-id', 'keeps going'));
      box.append(head);
      const mouth = (label, blocks) => { const inner = el('div', 'ag-bk-mouth'); if (label) inner.append(el('p', 'ag-bk-label', label)); (Array.isArray(blocks) ? blocks : []).slice(0, 60).forEach(child => inner.append(bkBlock(child))); if (!blocks?.length) inner.append(el('p', 'ag-bk-empty', 'empty')); box.append(inner); };
      if (kind === 'branch') { mouth('then', block.then); mouth('else', block.else); }
      else if (kind === 'parallel') (block.lanes || []).forEach((lane, i) => mouth('lane ' + (i + 1), lane));
      else if (kind === 'for_each') mouth('', block.body);
      else if (kind === 'escalate') (block.ladder || []).forEach(rung => mouth('from attempt ' + ((Number(rung.after) || 0) + 1), rung.body));
      return box;
    }
    function bkDraftOf(entry) {
      if (bkDrafts.has(entry.flow)) return bkDrafts.get(entry.flow);
      const saved = entry.blocks ? { ...entry.blocks } : null;
      if (saved) { delete saved.version; delete saved.flow; }
      return saved ? JSON.stringify(saved, null, 2) : '';
    }
    function bkSection(flow) {
      if (!bkAction) return null;
      bkLoad(false);
      const item = el('section', 'ag-detail-section ag-loopbox ag-bk'), entry = bkEntry(flow.id);
      item.dataset.blocksFor = flow.id;
      item.append(el('h3', '', 'Blocks'));
      item.append(el('p', 'ag-loop-intro', 'Build the loop body from blocks instead of one prompt: agent turns, judges, checks, if / else, lanes that run at once, for each, escalation, and other flows called as functions. The body repeats until the check passes or the attempts run out.'));
      if (bk.error) { const line = el('p', 'ag-form-error', bk.error); line.setAttribute('role', 'alert'); item.append(line); }
      if (!entry) { item.append(el('p', 'ag-run-empty', bk.data ? 'This flow is not in the list yet.' : 'Reading the blocks…')); return item; }
      if (entry.problem) item.append(el('p', 'ag-form-error', 'The saved blocks cannot be used: ' + sentence(text(entry.problem))));
      const draft = bkDraftOf(entry);
      let parsed = null, parseError = '';
      if (draft.trim()) { try { parsed = JSON.parse(draft); } catch (error) { parseError = 'Not valid JSON yet: ' + text(error.message); } }
      if (parsed && typeof parsed === 'object') {
        const top = el('div', 'ag-bk-tree'), repeat = parsed.repeat || {};
        const loopHead = el('div', 'ag-bk-block ag-bk-repeat'), head = el('div', 'ag-bk-head');
        head.append(el('span', 'ag-bk-kind', 'Repeat'), el('span', 'ag-bk-what', 'up to ' + text(repeat.attempts ?? '?') + ' attempts until ' + ((repeat.until || (parsed.check ? 'check' : 'body')) === 'check' ? 'the check passes: ' + text(parsed.check?.command) : 'the body passes')));
        loopHead.append(head);
        const inner = el('div', 'ag-bk-mouth'); (Array.isArray(parsed.body) ? parsed.body : []).slice(0, 60).forEach(block => inner.append(bkBlock(block)));
        if (!parsed.body?.length) inner.append(el('p', 'ag-bk-empty', 'Add blocks from the palette below.'));
        loopHead.append(inner); top.append(loopHead); item.append(top);
      } else if (!draft.trim()) item.append(el('p', 'ag-run-empty', 'No blocks yet. Start from the drawing, or add blocks from the palette.'));
      const palette = el('div', 'ag-bk-palette');
      Object.keys(BK_TEMPLATES).forEach(kind => palette.append(setupButton('+ ' + BK_WORDS[kind], { blocksAdd: kind }, () => {
        let doc = null; try { doc = draft.trim() ? JSON.parse(draft) : null; } catch (_) { bkNotes.set(flow.id, { kind: 'error', text: 'Fix the JSON before adding a block.' }); lcRedraw('', true); return; }
        doc = doc && typeof doc === 'object' ? doc : { repeat: { attempts: 5, until: 'body' }, body: [] };
        if (!Array.isArray(doc.body)) doc.body = [];
        const block = BK_TEMPLATES[kind](); if ('agent' in block) block.agent = text(flow.path[0]);
        doc.body.push(block); bkDrafts.set(flow.id, JSON.stringify(doc, null, 2)); lcRedraw('', true);
      }, 'ag-text-button ag-bk-add')));
      item.append(palette);
      const box = el('textarea', 'ag-route-text ag-bk-json'); box.value = draft; box.rows = 14; box.spellcheck = false; box.dataset.loopField = 'blocks';
      box.setAttribute('aria-label', 'Blocks as JSON');
      box.addEventListener('input', () => bkDrafts.set(flow.id, box.value));
      item.append(box);
      if (parseError) item.append(el('p', 'ag-form-error', parseError));
      const buttons = el('div', 'ag-route-actions');
      buttons.append(setupButton('Save', { blocksControl: 'save' }, () => {
        let doc; try { doc = JSON.parse(bkDraftOf(entry)); } catch (_) { bkNotes.set(flow.id, { kind: 'error', text: 'The blocks are not valid JSON.' }); lcRedraw('', true); return; }
        bkWrite(flow.id, { op: 'save', flow: flow.id, blocks: doc, rev: text(entry.rev) }, () => 'Saved.');
      }, 'ag-form-submit'));
      buttons.append(setupButton(entry.blocks ? 'Replace with the drawing' : 'Start from the drawing', { blocksControl: 'init' }, () =>
        bkWrite(flow.id, { op: 'init', flow: flow.id, rev: text(entry.rev) }, () => 'Blocks drawn from ' + flow.path.join(' → ') + '. Add a check to repeat until it passes.')));
      if (entry.blocks) buttons.append(setupButton('Remove', { blocksControl: 'remove' }, () => bkWrite(flow.id, { op: 'remove', flow: flow.id, rev: text(entry.rev) }, () => 'Removed.')));
      if (bkDrafts.has(flow.id)) buttons.append(setupButton('Discard edits', { blocksControl: 'discard' }, () => { bkDrafts.delete(flow.id); lcRedraw('', true); }));
      item.append(buttons);
      const note = bkNotes.get(flow.id);
      if (note) { const line = el('p', note.kind === 'error' ? 'ag-form-error' : 'ag-form-reason', note.text); line.setAttribute('role', note.kind === 'error' ? 'alert' : 'status'); item.append(line); }
      if (entry.blocks) {
        const runRow = el('div', 'ag-loop-runrow'), goal = el('input', 'ag-input ag-bk-goal'); goal.type = 'text'; goal.autocomplete = 'off'; goal.placeholder = entry.blocks.goal ? 'Goal (saved: ' + Array.from(text(entry.blocks.goal)).slice(0, 40).join('') + ')' : 'Goal';
        goal.value = bkGoals.get(flow.id) || ''; goal.dataset.loopField = 'blocks-goal'; goal.setAttribute('aria-label', 'Goal of the run');
        goal.addEventListener('input', () => bkGoals.set(flow.id, goal.value));
        runRow.append(goal, setupButton('Run blocks', { blocksControl: 'run' }, () => {
          const said = (bkGoals.get(flow.id) || '').trim();
          bkWrite(flow.id, { op: 'start', flow: flow.id, ...(said ? { goal: said } : {}) }, reply => 'Started run ' + text(reply.run) + '.');
        }, 'ag-form-submit'));
        item.append(runRow);
      }
      const runs = bkRunsOf(flow.id);
      if (runs.length) {
        item.append(el('p', 'ag-form-label ag-loop-runs-label', 'Block runs'));
        const list = el('div', 'ag-loop-runs');
        appendList(list, runs, run => {
          const row = el('div', 'ag-bk-run'), open = bkOpen === run.run;
          row.append(setupButton((open ? '▾ ' : '▸ ') + text(run.run) + ' · ' + lcWord(run.status) + (run.reason && !/^(the check exited 0|the body passed)$/.test(run.reason) ? ' · ' + text(run.reason) : ''), { blocksRun: run.run }, () => {
            bkOpen = open ? '' : run.run; if (bkOpen) bkReadRun(bkOpen); else lcRedraw('', true);
          }));
          if (run.status === 'queued' || run.status === 'running') row.append(setupButton('Cancel', { blocksCancel: run.run }, () => bkWrite(flow.id, { op: 'cancel', run: run.run }, () => 'Cancel requested.')));
          if (open) {
            const detail = bkRuns.get(run.run), steps = el('ol', 'ag-bk-steps');
            if (detail?.error) row.append(el('p', 'ag-form-error', detail.error));
            (detail?.run?.steps || []).slice(-80).forEach(step => steps.append(el('li', 'ag-bk-step ag-bk-' + (step.outcome || 'running'),
              'attempt ' + text(step.attempt) + ' · ' + text(step.path) + ' · ' + (step.kind === 'agent' ? (step.verdict ? 'judge ' : 'agent ') + text(step.agent) : step.kind === 'check' ? 'check' : 'call ' + text(step.flow)) + ' · ' + (step.outcome || 'running'))));
            if (detail?.run) row.append(steps);
          }
          list.append(row);
        });
        item.append(list);
      }
      return item;
    }
    // ---- end blocks ----
    // ---- liveness: is each loop still turning? Two readouts at the top of the run details, from the snapshot's own fields ----
    // The agent loops (snapshot.loop_health, worked out from the graph and the implementer loops when an older snapshot lacks it)
    // and the self-learning loop (snapshot.learning.harvest, the session harvest's heartbeat).
    const spanWords = seconds => seconds < 5 ? 'just now' : seconds < 90 ? Math.round(seconds) + 's' : seconds < 5400 ? Math.round(seconds / 60) + 'm' : seconds < 129600 ? Math.round(seconds / 3600) + 'h' : Math.round(seconds / 86400) + 'd';
    const agoWords = seconds => seconds < 5 ? 'just now' : spanWords(seconds) + ' ago';
    const countOf = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : 0;
    function ageOfStamp(stamp, age) {
      if (Number.isFinite(Number(stamp)) && stamp !== null && Number(stamp) > 0) return Math.max(0, Date.now() / 1000 - Number(stamp));
      return Number.isFinite(Number(age)) && age !== null ? Math.max(0, Number(age)) : null;
    }
    function loopHealthOf(graph) {
      const given = snapshot?.loop_health;
      if (given && typeof given === 'object') {
        return { state: ['active', 'stalled', 'idle'].includes(given.state) ? given.state : 'idle', active: countOf(given.active_loops), stalled: countOf(given.stalled_loops), quiet: countOf(given.quiet_nodes), round: countOf(given.max_round), age: ageOfStamp(given.last_activity, given.age_seconds), summary: typeof given.summary === 'string' ? given.summary : '' };
      }
      const work = canvasWorkLoops(), review = canvasLoops(), impl = implRings();
      const live = work.filter(loop => loop.active ?? loop.state === 'working').length + review.filter(loop => loop.active ?? ['working', 'checking'].includes(loop.state)).length + impl.filter(loop => loop.state === 'working').length;
      const stuck = work.filter(loop => loop.state === 'stuck').length + impl.filter(loop => loop.state === 'stuck').length;
      const quiet = (graph?.nodes || []).filter(unconfirmed).length;
      const round = [...work, ...review, ...impl].reduce((top, loop) => Math.max(top, countOf(loop?.rounds)), 0);
      const times = (graph?.events || []).map(event => Number(event.time)).filter(time => Number.isFinite(time) && time > 0);
      return { state: stuck || quiet ? 'stalled' : live ? 'active' : 'idle', active: live, stalled: stuck, quiet, round, age: times.length ? ageOfStamp(times.reduce((a, b) => Math.max(a, b), 0)) : null, summary: '' };
    }
    function loopReadout(graph) {
      const h = loopHealthOf(graph), when = h.age === null ? '' : h.state === 'stalled' ? spanWords(h.age) + ' quiet' : agoWords(h.age);
      const parts = h.state === 'stalled' ? ['Stalled', h.stalled ? h.stalled + ' stuck' : '', h.quiet ? h.quiet + (h.quiet === 1 ? ' quiet step' : ' quiet steps') : '', when]
        : h.state === 'active' ? [h.active + ' active', h.round ? 'round ' + h.round : '', when] : ['Idle', h.active + ' active', h.round && when ? 'round ' + h.round : '', when];
      return { state: h.state, text: parts.filter(Boolean).join(' · '), title: h.summary };
    }
    const TRIGGERS = [['errors', 'tool_errors', 'count'], ['cache', 'cache_compaction', 'count'], ['cost', 'cost_outliers', 'count'], ['solo', 'delegation', 'over_solo']];
    function triggerLine(harvest) {
      const triggers = harvest.triggers && typeof harvest.triggers === 'object' ? harvest.triggers : {};
      return TRIGGERS.filter(([, key]) => triggers[key] && typeof triggers[key] === 'object').map(([label, key, field]) => label + ' ' + countOf(triggers[key][field]) + '/' + countOf(triggers[key].threshold)).join(' · ');
    }
    // A harvest error as one short line: a string as it is, an object by its message, anything else as "unknown error"; cut to 120 characters.
    function errorNote(value) {
      if (value === null || value === undefined || value === false || value === '') return '';
      const raw = typeof value === 'string' ? value : typeof value?.message === 'string' ? value.message : value === true || typeof value === 'object' || typeof value === 'number' ? 'unknown error' : String(value);
      const one = raw.replace(/\s+/g, ' ').trim();
      return one ? (one.length > 120 ? one.slice(0, 119) + '…' : one) : '';
    }
    // The heartbeat's state is worked out from the snapshot every time it is drawn: an error shows red while `last_error` is set, and the
    // line goes back to Live the moment it clears with the harvest alive.
    function harvestReadout() {
      const learning = snapshot?.learning, harvest = learning && typeof learning === 'object' ? learning.harvest : null;
      if (!harvest || typeof harvest !== 'object' || Array.isArray(harvest)) return { state: 'unknown', text: learning ? 'No heartbeat reported' : 'Not reporting', sub: '', title: '' };
      const age = ageOfStamp(harvest.last_harvest, harvest.age_seconds), total = countOf(harvest.total_14d), sessions = total + (total === 1 ? ' session' : ' sessions');
      const failed = errorNote(harvest.last_error), alive = harvest.alive === true;
      const state = failed ? 'error' : !alive ? 'stale' : harvest.due === true ? 'due' : 'live';
      const parts = state === 'error' ? ['Error', age === null ? 'no harvest yet' : 'last harvest ' + agoWords(age), sessions + ' (14d)']
        : state === 'stale' ? ['Stale', age === null ? 'no recent harvest' : 'last harvest ' + agoWords(age), sessions + ' (14d)']
        : state === 'due' ? ['Change due', sessions, age === null ? '' : agoWords(age)] : ['Live', sessions + ' (14d)', age === null ? '' : agoWords(age)];
      const reasons = Array.isArray(harvest.due_reasons) ? harvest.due_reasons.filter(item => typeof item === 'string' && item).join(', ') : '';
      return { state, text: parts.filter(Boolean).join(' · '), sub: failed ? 'last error: ' + failed : triggerLine(harvest), title: [reasons && 'Due: ' + reasons, failed && 'Last error: ' + failed].filter(Boolean).join('\n') };
    }
    // Nothing here may stop the run details from drawing: a readout that cannot be worked out says so quietly.
    function safely(work, fallback) { try { return work(); } catch (_) { return fallback; } }
    const LOOPS_FALLBACK = { state: 'unknown', text: 'Not available', title: '' }, HARVEST_FALLBACK = { state: 'unknown', text: 'Not available', sub: '', title: '' };
    function renderLiveness(graph) {
      const card = el('div', 'ag-beat'); card.dataset.beat = ''; card.setAttribute('role', 'group'); card.setAttribute('aria-label', 'Loop liveness');
      const rows = [['loops', 'Agent loops', safely(() => loopReadout(graph), LOOPS_FALLBACK), 'Show the loops'], ['learning', 'Self-learning', safely(harvestReadout, HARVEST_FALLBACK), 'Open the learning details']];
      rows.forEach(([key, label, info, hint]) => {
        const row = el('button', 'ag-beat-row'); row.type = 'button'; row.dataset.beatRow = key; row.dataset.state = info.state;
        const text = el('span', 'ag-beat-text', info.text); text.dataset.beatText = '';
        const copy = el('span', 'ag-beat-copy'); copy.append(el('span', 'ag-beat-label', label), text);
        if (info.sub) { const sub = el('span', 'ag-beat-sub', info.sub); sub.title = info.sub; copy.append(sub); }
        row.append(el('span', 'ag-beat-dot'), copy);
        row.title = [hint, info.title].filter(Boolean).join('\n'); row.setAttribute('aria-label', label + ': ' + info.text + (info.sub ? '. ' + info.sub : ''));
        card.append(row);
      });
      detailScroll.append(card);
      liveSchedule();
    }
    // The ages say how long ago, so they are redrawn every 15 s while the card is shown (no new snapshot is needed to see a loop go quiet).
    let liveTimer = null;
    function liveSchedule() {
      if (liveTimer !== null) return;
      liveTimer = later(() => {
        liveTimer = null;
        if (!snapshot || detail.hidden || selected?.type !== 'run' || !detailScroll.querySelector('[data-beat]')) return;
        const loopsRow = detailScroll.querySelector('[data-beat-row="loops"]'), learnRow = detailScroll.querySelector('[data-beat-row="learning"]');
        const a = safely(() => loopReadout(snapshot.graph), LOOPS_FALLBACK), b = safely(harvestReadout, HARVEST_FALLBACK);
        [[loopsRow, a], [learnRow, b]].forEach(([row, info]) => {
          if (!row) return;
          row.dataset.state = info.state;
          const copy = row.querySelector('.ag-beat-copy'), textNode = row.querySelector('[data-beat-text]');
          if (textNode && textNode.textContent !== info.text) textNode.textContent = info.text;
          let sub = row.querySelector('.ag-beat-sub');
          if (info.sub) { if (!sub) { sub = el('span', 'ag-beat-sub'); copy?.append(sub); } if (sub.textContent !== info.sub) { sub.textContent = info.sub; sub.title = info.sub; } }
          else sub?.remove();
          row.setAttribute('aria-label', (row.dataset.beatRow === 'loops' ? 'Agent loops' : 'Self-learning') + ': ' + info.text + (info.sub ? '. ' + info.sub : ''));
        });
        liveSchedule();
      }, 15000);
    }
    // The session harvest's heartbeat, in the Learning details: whether it is alive and where it reads from, how many sessions it
    // has seen, each trigger's count against its threshold, and the agents it has seen most of.
    function renderHarvestDetail(learning) {
      const block = section(detailScroll, 'Session harvest & heartbeat'); block.classList.add('ag-harvest'); block.dataset.harvest = '';
      // Malformed fields never reach renderDetail(): the section keeps its heading and says it cannot be shown.
      try { renderHarvestBody(block, learning); } catch (_) { block.replaceChildren(el('h3', '', 'Session harvest & heartbeat'), el('p', 'ag-run-empty', 'The heartbeat could not be shown')); }
    }
    function renderHarvestBody(block, learning) {
      const harvest = learning?.harvest;
      if (!harvest || typeof harvest !== 'object' || Array.isArray(harvest)) { block.append(el('p', 'ag-run-empty', 'No heartbeat reported yet')); return; }
      const info = harvestReadout(), age = ageOfStamp(harvest.last_harvest, harvest.age_seconds);
      const head = el('p', 'ag-harvest-state', info.text); head.dataset.state = info.state; block.append(head);
      const source = harvest.source === 'plugin' ? 'plugin' : harvest.source === 'cli' ? 'cli' : 'none';
      cells(block, [['Alive', harvest.alive === true ? 'yes' : 'no'], ['Source', source], ['Last harvest', age === null ? '—' : agoWords(age)], ['Today', String(countOf(harvest.today))], ['Last 14 days', String(countOf(harvest.total_14d))], ['In the graph', String(countOf(harvest.in_graph_14d))]]);
      const failed = errorNote(harvest.last_error);
      if (failed) { const bad = el('p', 'ag-harvest-error', 'Last error: ' + failed); bad.setAttribute('role', 'status'); bad.title = failed; block.append(bad); }
      const triggers = harvest.triggers && typeof harvest.triggers === 'object' ? harvest.triggers : {};
      const meters = el('div', 'ag-meters');
      [['Tool errors', 'tool_errors', 'count', 'top_agent'], ['Cache and compaction', 'cache_compaction', 'count', 'top_agent'], ['Cost outliers', 'cost_outliers', 'count', 'top_agent'], ['Delegation', 'delegation', 'over_solo', '']].forEach(([label, key, field, who]) => {
        const trigger = triggers[key]; if (!trigger || typeof trigger !== 'object') return;
        const count = countOf(trigger[field]), limit = countOf(trigger.threshold);
        const row = el('div', 'ag-meter'); row.dataset.trigger = key; row.dataset.due = String(!!trigger.due);
        const bar = el('span', 'ag-meter-bar'), fill = el('i'); fill.style.width = (limit ? Math.min(100, count / limit * 100) : count ? 100 : 0) + '%'; bar.append(fill);
        bar.setAttribute('role', 'meter'); bar.setAttribute('aria-label', label); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', String(limit)); bar.setAttribute('aria-valuenow', String(count));
        const note = [who && typeof trigger[who] === 'string' ? trigger[who] : '', key === 'tool_errors' && typeof trigger.top_tool === 'string' ? trigger.top_tool : '', key === 'delegation' && countOf(trigger.unverified_impl) ? countOf(trigger.unverified_impl) + ' unverified' : ''].filter(Boolean).map(text).join(' · ');
        row.append(el('span', 'ag-meter-label', label), bar, el('span', 'ag-meter-count', count + '/' + limit));
        if (note) row.append(el('span', 'ag-meter-note', note));
        meters.append(row);
      });
      if (meters.childNodes.length) block.append(meters);
      const agents = harvest.agents && typeof harvest.agents === 'object' ? Object.entries(harvest.agents).filter(([, item]) => item && typeof item === 'object').sort((a, b) => countOf(b[1].sessions) - countOf(a[1].sessions)) : [];
      if (agents.length) {
        const list = el('div', 'ag-harvest-agents');
        appendList(list, agents, ([name, item]) => {
          const row = el('div', 'ag-harvest-agent'); row.dataset.agent = name;
          const facts = [countOf(item.sessions) + (countOf(item.sessions) === 1 ? ' session' : ' sessions'), countOf(item.tool_error_sessions) ? countOf(item.tool_error_sessions) + ' with errors' : '', countOf(item.failed_sessions) ? countOf(item.failed_sessions) + ' failed' : '', countOf(item.compactions) ? countOf(item.compactions) + ' compactions' : '', Number.isFinite(Number(item.avg_cache_share)) && item.avg_cache_share !== null ? 'cache ' + Math.round(Number(item.avg_cache_share) * 100) + '%' : '', Number(item.total_cost) > 0 ? cost(Number(item.total_cost)) : ''].filter(Boolean);
          row.append(el('span', 'ag-harvest-name', text(name)), el('span', 'ag-harvest-facts', facts.join(' · '))); list.append(row);
        });
        block.append(el('h4', 'ag-harvest-sub', 'Agents seen'), list);
      }
    }
    // ---- end liveness ----
    // ---- usage & telemetry (the usage button in the dock): charts and figures, almost no words ----
    let telemetryMetric = 'spend';
    const TELE_METRICS = [['spend', 'Spend'], ['sessions', 'Sessions'], ['cache', 'Cache %']];
    const known = value => { const n = Number(value); return value !== null && value !== undefined && value !== '' && value !== false && Number.isFinite(n) ? n : null; };
    const percent = value => Math.round(value * 100) + '%';
    // The last 14 days of the harvest, whatever came: entries that are not objects are left out, a figure that is not a number is 0
    // (a cache share that is missing stays unknown).
    function dailyOf(harvest) {
      const list = harvest && typeof harvest === 'object' && Array.isArray(harvest.daily) ? harvest.daily : [];
      return list.filter(item => item && typeof item === 'object' && !Array.isArray(item)).slice(-14).map(item => {
        const share = known(item.cache_share);
        return { day: text(item.day).replace(/[^0-9A-Za-z-]/g, '').slice(0, 10), sessions: countOf(item.sessions), cost: Math.max(0, known(item.cost) ?? 0), tokens: countOf(item.tokens), cache: share === null ? null : Math.min(1, Math.max(0, share > 1 ? share / 100 : share)), errors: countOf(item.errors) };
      });
    }
    const dot = (x, y, className) => svg('line', { class: className, x1: x.toFixed(2), y1: y.toFixed(2), x2: (x + .01).toFixed(2), y2: y.toFixed(2) });
    function teleChart(days) {
      const metric = telemetryMetric, W = 280, H = 84;
      const value = day => metric === 'spend' ? day.cost : metric === 'sessions' ? day.sessions : day.cache ?? 0;
      const top = metric === 'cache' ? 1 : days.reduce((most, day) => Math.max(most, value(day)), metric === 'spend' ? .01 : 1);
      const format = amountOf => metric === 'spend' ? cost(amountOf) : metric === 'sessions' ? String(Math.round(amountOf)) : percent(amountOf);
      const chart = svg('svg', { class: 'ag-tele-chart', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Last 14 days: ' + TELE_METRICS.find(item => item[0] === metric)[1] });
      chart.append(svg('line', { class: 'ag-tele-grid', x1: 0, y1: H - .5, x2: W, y2: H - .5 }), svg('line', { class: 'ag-tele-grid', x1: 0, y1: .5, x2: W, y2: .5 }));
      const step = W / days.length, at = (i) => (i + .5) * step, up = day => Math.max(0, value(day)) / top * (H - 6);
      // A day with no sessions is a gap, not a zero: a small dot on the baseline, no bar, and the line never bridges it.
      const quiet = day => day.sessions === 0;
      if (metric === 'cache') {
        let run = [];
        const flush = () => { if (run.length > 1) chart.append(svg('polyline', { class: 'ag-tele-line', points: run.map(point => point[0].toFixed(1) + ',' + point[1].toFixed(1)).join(' ') })); run.forEach(point => chart.append(dot(point[0], point[1], 'ag-tele-dot'))); run = []; };
        days.forEach((day, i) => { if (day.cache === null || quiet(day)) flush(); else run.push([at(i), H - 3 - up(day)]); });
        flush();
      } else days.forEach((day, i) => { const high = value(day) > 0 ? Math.max(1.5, up(day)) : 0; if (high) chart.append(svg('line', { class: 'ag-tele-bar', x1: at(i).toFixed(2), y1: H, x2: at(i).toFixed(2), y2: (H - high).toFixed(2), 'stroke-width': (step * .62).toFixed(2) })); });
      days.forEach((day, i) => { if (quiet(day) && !(metric !== 'cache' && value(day) > 0)) { const gap = dot(at(i), H - 2, 'ag-tele-gap'); gap.dataset.day = day.day; chart.append(gap); } });
      days.forEach((day, i) => {
        const hit = svg('line', { class: 'ag-tele-hit', x1: at(i).toFixed(2), y1: 0, x2: at(i).toFixed(2), y2: H, 'stroke-width': step.toFixed(2) });
        hit.append(svg('title', {}, [day.day, cost(day.cost), day.sessions + (day.sessions === 1 ? ' session' : ' sessions'), day.cache === null ? '' : percent(day.cache) + ' cache'].filter(Boolean).join(' · ')));
        chart.append(hit);
      });
      const plot = el('div', 'ag-tele-plot'), axis = el('div', 'ag-tele-axis'), edge = day => day ? day.day.slice(-5) : '';
      axis.append(el('span', '', format(top)), el('span', '', format(0)));
      const dates = el('div', 'ag-tele-dates'); dates.append(el('span', '', edge(days[0])), el('span', '', edge(days[days.length - 1])));
      plot.append(axis, chart, el('span'), dates);
      return plot;
    }
    // Without a history: this session's tokens in and out as one bar, and its cost.
    function teleNow(box) {
      const sent = countOf(snapshot.totals?.tokens_in), got = countOf(snapshot.totals?.tokens_out), all = sent + got;
      if (all) { const bar = el('div', 'ag-tele-stack'); const a = el('i'), b = el('i'); a.style.width = (sent / all * 100) + '%'; b.style.width = (got / all * 100) + '%'; bar.append(a, b); bar.title = amount(sent) + ' in · ' + amount(got) + ' out · ' + cost(snapshot.totals?.cost); box.append(bar); }
      box.append(el('p', 'ag-tele-note', 'No 14d history yet'));
    }
    function teleContext(box) {
      const info = wearOf(snapshot.root);
      if (!info) { const used = countOf(snapshot.root?.context); box.append(el('div', 'ag-tele-read', used ? 'ctx ' + amount(used) : 'ctx —')); return; }
      const wear = info.wear, positive = amountOf => known(amountOf) > 0 ? Number(amountOf) : 0;
      const history = (Array.isArray(wear.history) ? wear.history : []).map(Number).filter(Number.isFinite).slice(-60);
      const ask = positive(wear.ask_at) || (info.toNext ? info.limit : 0), hard = positive(wear.hard_at);
      const W = 280, H = 52, top = Math.max(1, info.context, hard, ask, info.limit, ...history.slice(-60));
      const y = amountOf => H - 3 - Math.max(0, amountOf) / top * (H - 6);
      const chart = svg('svg', { class: 'ag-tele-chart ag-tele-ctx', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Context over the session' });
      if (ask) chart.append(svg('line', { class: 'ag-tele-ceil', x1: 0, y1: y(ask).toFixed(1), x2: W, y2: y(ask).toFixed(1) }));
      if (hard) chart.append(svg('line', { class: 'ag-tele-ceil ag-tele-hard', x1: 0, y1: y(hard).toFixed(1), x2: W, y2: y(hard).toFixed(1) }));
      const points = history.map((amountOf, i) => [history.length > 1 ? i / (history.length - 1) * (W - 6) + 3 : W / 2, y(amountOf)]);
      if (points.length > 1) chart.append(svg('polyline', { class: 'ag-tele-line', points: points.map(point => point[0].toFixed(1) + ',' + point[1].toFixed(1)).join(' ') }));
      if (points.length) chart.append(dot(points[points.length - 1][0], points[points.length - 1][1], 'ag-tele-dot'));
      const read = el('div', 'ag-tele-read'); read.append(el('span', '', amount(info.context) + ' / ' + amount(hard || ask || info.limit)), el('span', '', info.summaries ? '↺ ' + info.summaries : ''));
      read.title = 'context now / ceiling' + (info.summaries ? ' · summarized ' + plural(info.summaries, 'time', 'times') : '');
      box.append(chart, read);
    }
    function teleSplit(box) {
      const given = snapshot.spend && typeof snapshot.spend === 'object' ? snapshot.spend : {}, hub = hubName ? agentsByName.get(hubName) : null;
      let chat = known(given.chat), workers = known(given.workers);
      if (chat === null && workers === null) { chat = hub ? usageOf(hub.sessions || []).cost : 0; workers = Math.max(0, (known(snapshot.totals?.cost) ?? 0) - chat); }
      chat = Math.max(0, chat ?? 0); workers = Math.max(0, workers ?? 0);
      const all = chat + workers, bar = el('div', 'ag-tele-split'), a = el('i'), b = el('i');
      a.style.width = all ? chat / all * 100 + '%' : '0%'; b.style.width = all ? workers / all * 100 + '%' : '0%'; bar.append(a, b);
      const figures = el('div', 'ag-tele-figures'), one = (label, amountOf, className) => { const item = el('span'); item.append(el('i', className), el('span', '', label + ' ' + cost(amountOf))); return item; };
      figures.append(one('Chat', chat, 'ag-tele-chat'), one('Workers', workers, 'ag-tele-workers'));
      box.append(bar, figures);
    }
    function renderTelemetry() {
      eyebrow.textContent = '';
      detailScroll.append(el('h2', 'ag-detail-title', 'Usage'));
      const learning = snapshot.learning && typeof snapshot.learning === 'object' ? snapshot.learning : null, harvest = learning && learning.harvest && typeof learning.harvest === 'object' && !Array.isArray(learning.harvest) ? learning.harvest : null;
      const days = safely(() => dailyOf(harvest), []);
      const cr = countOf(snapshot.totals?.cache_read), cw = countOf(snapshot.totals?.cache_write), ti = countOf(snapshot.totals?.tokens_in), cacheDenom = ti >= cr + cw ? ti : ti + cr + cw;
      const fromTotals = known(snapshot.totals?.cache_read) !== null && cacheDenom > 0 ? cr / cacheDenom : null;
      const lastCache = [...days].reverse().find(day => day.cache !== null)?.cache ?? fromTotals;
      const rate = known(snapshot.spend?.rate);
      cells(detailScroll, [['Spent', cost(snapshot.totals?.cost)], ['Burn $/hr (30m)', rate === null ? '—' : cost(rate)], ['Cache %', lastCache === null ? '—' : percent(lastCache)], ['Sessions 14d', harvest ? String(countOf(harvest.total_14d)) : '—']]);
      detailScroll.lastElementChild.classList.add('ag-tele-kpi');
      { const burn = burnLine(), line = el('p', 'ag-burn-line', burn); line.dataset.burn = ''; line.dataset.state = burn === 'Over cap' ? 'over' : burn === 'At cap' ? 'at' : burn === 'Burn —' ? 'unknown' : 'ok'; line.title = 'Dollars a minute over the run so far, and how long until the spend limit at that rate'; detailScroll.append(line); }
      // The 14 days.
      const chart = el('section', 'ag-detail-section ag-tele'); chart.dataset.tele = 'days';
      const head = el('div', 'ag-tele-head'), pills = el('div', 'ag-tele-pills'); pills.setAttribute('role', 'group'); pills.setAttribute('aria-label', 'Chart');
      TELE_METRICS.forEach(([key, label]) => {
        const pill = el('button', 'ag-tele-pill', label); pill.type = 'button'; pill.dataset.teleMetric = key; pill.setAttribute('aria-pressed', String(telemetryMetric === key));
        pill.addEventListener('click', () => { telemetryMetric = key; forceDetail(); detailScroll.querySelector('[data-tele-metric="' + key + '"]')?.focus({ preventScroll: true }); });
        pills.append(pill);
      });
      head.append(el('h3', '', '14 days'), pills); chart.append(head);
      if (days.length) safely(() => { chart.append(teleChart(days)); return 0; }, 0); else teleNow(chart);
      if (days.length && !chart.querySelector('.ag-tele-chart')) teleNow(chart);
      detailScroll.append(chart);
      const context = el('section', 'ag-detail-section ag-tele'); context.dataset.tele = 'context'; context.append(el('h3', '', 'Context'));
      safely(() => teleContext(context), 0); detailScroll.append(context);
      const split = el('section', 'ag-detail-section ag-tele'); split.dataset.tele = 'spend'; split.append(el('h3', '', 'Spend'));
      safely(() => teleSplit(split), 0);
      const totals = snapshot.totals || {}, root0 = snapshot.root || {}, cacheOf = key => known(totals[key]) ?? known(root0[key]);
      const figure = amountOf => amountOf === null ? '—' : amount(amountOf);
      cells(split, [['Input', figure(known(totals.tokens_in))], ['Output', figure(known(totals.tokens_out))], ['Cache read', figure(cacheOf('cache_read'))], ['Cache write', figure(cacheOf('cache_write'))]]);
      detailScroll.append(split);
      const agentsBox = el('section', 'ag-detail-section ag-tele ag-tele-agents'); agentsBox.dataset.tele = 'agents'; agentsBox.append(el('h3', '', 'By agent'));
      const spenders = safely(() => visibleAgents.map(agent => ({ name: agent.name, used: usageOf(agent.sessions || []) })).filter(item => item.used.cost > 0).sort((a, b) => b.used.cost - a.used.cost).slice(0, 8), []);
      const most = spenders[0]?.used.cost || 1, byAgent = harvest && harvest.agents && typeof harvest.agents === 'object' ? harvest.agents : {};
      if (!spenders.length) agentsBox.append(el('p', 'ag-run-empty', '—'));
      spenders.forEach(item => {
        const row = el('button', 'ag-spend-row'); row.type = 'button'; row.dataset.flowPeer = item.name;
        const bar = el('span', 'ag-spend-bar'), fill = el('i'); fill.style.width = Math.max(2, item.used.cost / most * 100) + '%'; bar.append(fill);
        const share = known(byAgent[item.name]?.avg_cache_share), turns = countOf(byAgent[item.name]?.sessions);
        const tail = [cost(item.used.cost), share === null ? '' : percent(Math.min(1, Math.max(0, share > 1 ? share / 100 : share)))].filter(Boolean).join(' · ');
        row.title = item.name + ' · ' + tail + (turns ? ' · ' + turns + ' sessions' : '');
        row.append(el('span', 'ag-spend-name', item.name), bar, el('span', 'ag-spend-cost', tail)); agentsBox.append(row);
      });
      detailScroll.append(agentsBox);
      // Health: the harvest's four triggers as one-line meters, the heartbeat and the loops.
      const health = el('section', 'ag-detail-section ag-tele'); health.dataset.tele = 'health'; health.append(el('h3', '', 'Health'));
      safely(() => {
        const triggers = harvest && harvest.triggers && typeof harvest.triggers === 'object' ? harvest.triggers : {}, meters = el('div', 'ag-meters');
        [['Tool errors', 'tool_errors', 'count'], ['Cache/compact', 'cache_compaction', 'count'], ['Cost outliers', 'cost_outliers', 'count'], ['Delegation', 'delegation', 'over_solo']].forEach(([label, key, field]) => {
          const trigger = triggers[key]; if (!trigger || typeof trigger !== 'object') return;
          const count = countOf(trigger[field]), limit = countOf(trigger.threshold), row = el('div', 'ag-meter'); row.dataset.trigger = key; row.dataset.due = String(trigger.due === true);
          const bar = el('span', 'ag-meter-bar'), fill = el('i'); fill.style.width = (limit ? Math.min(100, count / limit * 100) : count ? 100 : 0) + '%'; bar.append(fill);
          row.append(el('span', 'ag-meter-label', label), bar, el('span', 'ag-meter-count', count + '/' + limit)); meters.append(row);
        });
        if (meters.childNodes.length) health.append(meters);
        // Which host ran the sessions: one bar of two segments, OpenCode and Claude Code (counts only).
        const hostCounts = harvest && harvest.hosts && typeof harvest.hosts === 'object' ? { opencode: countOf(harvest.hosts.opencode), claude: countOf(harvest.hosts.claude) } : null;
        if (hostCounts && hostCounts.opencode + hostCounts.claude > 0) {
          const total = hostCounts.opencode + hostCounts.claude, box = el('div', 'ag-hosts'), bar = el('span', 'ag-hosts-bar'), key = el('div', 'ag-hosts-key');
          box.dataset.hosts = ''; bar.setAttribute('role', 'img'); bar.setAttribute('aria-label', 'OpenCode ' + hostCounts.opencode + ', Claude ' + hostCounts.claude);
          [['opencode', 'OpenCode'], ['claude', 'Claude']].forEach(([name, label]) => {
            const part = el('i'); part.dataset.host = name; part.style.flex = hostCounts[name] ? hostCounts[name] + ' 1 0' : '0 0 0'; if (!hostCounts[name]) part.style.display = 'none'; bar.append(part);
            const item = el('span'), dot = el('i'); dot.dataset.host = name; item.dataset.hostCount = name; item.append(dot, el('span', '', label + ' ' + hostCounts[name])); key.append(item);
          });
          box.append(bar, key); health.append(box);
        }
        const beat = harvestReadout(), source = harvest && (harvest.source === 'plugin' || harvest.source === 'cli') ? harvest.source : '', age = harvest ? ageOfStamp(harvest.last_harvest, harvest.age_seconds) : null;
        const loopsNow = loopHealthOf(snapshot.graph);
        cells(health, [['Heartbeat', harvest ? [source, age === null ? '' : spanWords(age)].filter(Boolean).join(' · ') || beat.state : '—'], ['Loops', loopsNow.active + ' active' + (loopsNow.stalled || loopsNow.quiet ? ' · ' + (loopsNow.stalled + loopsNow.quiet) + ' stuck' : '')]]);
        const line = health.querySelector('.ag-stats'); if (line) line.dataset.state = beat.state;
      }, 0);
      detailScroll.append(health);
    }
    // ---- end usage & telemetry ----
    function renderRunDetail(graph) {
      eyebrow.textContent = '';
      { const head = el('div', 'ag-run-head'); head.append(el('h2', 'ag-detail-title ag-run-title', 'Run'), runTools()); detailScroll.append(head); }
      if (teamChoices.length > 1) {
        const field = el('label', 'ag-run-team'), choice = el('select', 'ag-team-select'); choice.dataset.runTeam = ''; choice.dataset.teamSwitch = '';
        choice.setAttribute('aria-label', 'Team');
        teamChoices.slice(0, LIST_LIMIT).forEach(option => { const item = el('option', '', option.label); item.value = option.team; choice.append(item); });
        choice.value = activeTeam; field.append(el('span', '', 'Team'), choice); detailScroll.append(field);
      }
      stats(detailScroll, { cost: snapshot.totals?.cost, sent: snapshot.totals?.tokens_in, received: snapshot.totals?.tokens_out, context: snapshot.root?.context || 0 });
      renderLiveness(graph);
      renderSetupPlace(); // n10: the spend limit, the preset and the saved setups
      const wearInfo = wearOf(snapshot.root);
      if (wearInfo) renderWearDetail(wearInfo);
      const learning = snapshot.learning;
      if (learning) {
        const lesson = runSection('Learning', 'learning');
        const line = el('p', 'ag-learning-line', learningLine(learning));
        line.dataset.due = String(!!learning.due); lesson.append(line);
        notes(lesson, (learning.notes || []).slice(0, 3));
        renderProposals(); // n24
      }
      if (graph) {
        const progressLine = el('div', 'ag-run-progress');
        progressLine.append(el('strong', 'ag-run-number', graph.progress.passed + ' / ' + graph.progress.total), el('span', '', 'steps passed'), el('span', 'ag-run-state', graph.status === 'passed' ? 'Complete' : state(graph.status)));
        detailScroll.append(progressLine);
        const notices = graph.problems.length + snapshot.warnings.length;
        if (notices) { const link = el('button', 'ag-text-button ag-run-notices', notices + (notices === 1 ? ' notice' : ' notices')); link.type = 'button'; link.dataset.runOpenFold = 'advice'; detailScroll.append(link); }

        const trouble = graph.nodes.filter(node => ['failed', 'blocked'].includes(node.status) || node.stalled || node.verdict === 'refuted' || quietOf(node));
        const troubleIDs = new Set(trouble.map(node => node.id));
        const issues = trouble.map(node => ({ title: nodeOwners.get(node.id) || node.agent, detail: node.goal, meta: node.stalled ? 'Stuck' : node.verdict === 'refuted' ? 'Sent back' : quietOf(node) && !['failed', 'blocked'].includes(node.status) ? quietOf(node).words : state(node.status), step: node.id }));
        canvasLoops().filter(loop => loop.state === 'sent_back' && !loop.pairs.some(pair => troubleIDs.has(pair[1]))).forEach(loop => issues.push({ title: loop.worker, detail: loop.evaluator, meta: 'Sent back · ' + loop.rounds, review: loop.id }));
        canvasWorkLoops().filter(loop => loop.state === 'stuck' && !loop.nodes.some(id => troubleIDs.has(id))).forEach(loop => issues.push({ title: loop.agent, detail: 'Work loop', meta: 'Stuck · ' + loop.rounds, work: loop.agent }));
        const drawWorking = () => {
          const running = runSection('Working now', 'working');
          const busy = graph.nodes.filter(node => node.busy), busyAgents = new Set(busy.map(node => nodeOwners.get(node.id) || node.agent));
          const live = busy.map(node => ({ title: nodeOwners.get(node.id) || node.agent, detail: node.goal, meta: node.id, step: node.id }));
          visibleAgents.filter(agent => agent.busy && !busyAgents.has(agent.name)).forEach(agent => live.push({ title: agent.name, meta: 'Working' }));
          if (!live.length) runNone(running);
          appendList(running, live, item => runRow(running, item));
        };
        const drawAttention = () => {
          const attention = runSection('Needs attention', 'attention');
          if (!issues.length) runNone(attention);
          else { const key = el('p', 'ag-run-empty ag-attention-key', '“! ' + attentionAgents().size + '” above the graph · a red dot on each'); key.title = 'A step failed, is blocked, stuck or quiet, or work was sent back.'; attention.append(key); }
          appendList(attention, issues, item => runRow(attention, item));
        };
        // What needs a person comes first: above the work in flight, whenever there is any.
        if (issues.length) { drawAttention(); drawWorking(); } else { drawWorking(); drawAttention(); }

        const spend = runSection('Spend', 'spend');
        const spenders = visibleAgents.map(agent => ({ name: agent.name, used: usageOf(agent.sessions) })).filter(item => item.used.cost > 0).sort((a, b) => b.used.cost - a.used.cost);
        const most = spenders[0]?.used.cost || 1;
        if (!spenders.length) runNone(spend);
        appendList(spend, spenders, item => {
          const row = el('button', 'ag-spend-row'); row.type = 'button'; row.dataset.flowPeer = item.name;
          const bar = el('span', 'ag-spend-bar'), fill = el('i'); fill.style.width = Math.max(2, item.used.cost / most * 100) + '%'; bar.append(fill);
          row.append(el('span', 'ag-spend-name', item.name), bar, el('span', 'ag-spend-cost', cost(item.used.cost))); spend.append(row);
        });

        const circuits = runSection('Loops', 'loops');
        const loopItems = [...canvasWorkLoops().map(loop => ({ title: loop.agent, detail: 'Work · ' + named(WORK_LOOP_STATES, loop.state), meta: loop.rounds + (loop.rounds === 1 ? ' round' : ' rounds'), work: loop.agent, active: loop.active })), ...canvasLoops().map(loop => ({ title: loop.worker + ' ↔ ' + loop.evaluator, detail: 'Review · ' + named(LOOP_STATES, loop.state), meta: loop.rounds + (loop.rounds === 1 ? ' round' : ' rounds'), review: loop.id, active: loop.active }))].sort((a, b) => Number(b.active) - Number(a.active));
        if (!loopItems.length) runNone(circuits);
        appendList(circuits, loopItems, item => runRow(circuits, item));

        const objectives = runSection('Objectives', 'objectives'), list = el('ul', 'ag-objectives'); objectives.append(list);
        if (!graph.objectives.length) runNone(objectives);
        appendList(objectives, graph.objectives, objective => {
          const item = el('li', 'ag-objective'); item.dataset.complete = String(!!objective.delivered);
          item.setAttribute('aria-label', (objective.delivered ? 'Complete: ' : 'Not complete: ') + objective.text);
          item.append(el('span', 'ag-objective-mark', objective.delivered ? '✓' : '○'), el('span', '', objective.text)); list.append(item);
        });

        const states = ['In progress', 'Reported running', 'Ready for review', 'Needs attention', 'Waiting', 'Passed'];
        const groupOf = node => unconfirmed(node) ? states[1] : node.status === 'running' ? states[0] : node.status === 'returned' ? states[2] : ['failed', 'blocked'].includes(node.status) ? states[3] : node.status === 'passed' ? states[5] : states[4];
        const ordered = [...graph.nodes].sort((a, b) => states.indexOf(groupOf(a)) - states.indexOf(groupOf(b)));
        const highlighted = ordered.findIndex(node => node.id === highlightedStep);
        if (highlighted >= LIST_LIMIT) ordered.unshift(...ordered.splice(highlighted, 1));
        // (A step picked on the graph opens the list in select(), once; shut by hand it stays shut, the heading still saying how far the run is.)
        const working = graph.nodes.filter(node => groupOf(node) === states[0]).length;
        runFold('Steps', 'steps', (working ? working + ' active · ' : '') + graph.progress.passed + '/' + graph.progress.total, steps => {
          if (ordered.length) stepsToggle(steps);
          if (stepsMode === 'timeline' && ordered.length) { renderTimeline(steps, graph); return; }
          const groups = new Map();
          if (!ordered.length) steps.append(el('p', 'ag-run-empty', 'None'));
          appendList(steps, ordered, node => {
            const key = groupOf(node);
            if (!groups.has(key)) { const group = el('div', 'ag-step-group'); group.dataset.state = key; const heading = el('h4', '', key); heading.append(el('span', '', String(graph.nodes.filter(n => groupOf(n) === key).length))); group.append(heading); steps.append(group); groups.set(key, group); }
            stepRow(groups.get(key), node, true);
          });
        });
      }
      const catalogue = snapshot.skills || [];
      if (catalogue.length) runFold('Skills', 'skills', catalogue.length, body => appendList(body, catalogue, skill => {
        const users = visibleAgents.filter(agent => (agent.skills || []).includes(skill.name)).map(agent => agent.name);
        const row = el('div', 'ag-skill-row'); row.dataset.skill = text(skill.name);
        row.append(el('span', 'ag-skill-name', text(skill.name)), el('span', 'ag-skill-users', users.join(' · ') || '—'), el('span', 'ag-skill-about', text(skill.description)));
        row.title = text(skill.description); body.append(row);
      }));
      runFold('History', 'history', graph?.events.length || 0, body => section(body, 'Recent activity', graph?.events.length ? [...graph.events].reverse() : 'None', false, event => [event.node, event.event, text(event.note)].filter(Boolean).join(' · ')));
      runFold('Amendments', 'amendments', graph?.amendments.length || 0, body => section(body, 'Amendments', graph?.amendments.length ? graph.amendments : 'None'));
      runFold('Lessons', 'lessons', graph?.lessons.length || 0, body => section(body, 'Lessons', graph?.lessons.length ? graph.lessons : 'None'));
      runFold('Advice', 'advice', (graph?.advice.length || 0) + (graph?.problems.length || 0) + snapshot.warnings.length, body => {
        if (graph?.advice.length) section(body, 'Graph notes', graph.advice);
        section(body, 'Validation', graph?.problems.length ? graph.problems : 'None');
        section(body, 'Warnings', snapshot.warnings.length ? snapshot.warnings : 'None');
        section(body, 'Usage', snapshot.totals.sessions + ' sessions · ' + cost(snapshot.totals.cost) + '\n' + snapshot.totals.tokens_in.toLocaleString() + ' input tokens · ' + snapshot.totals.tokens_out.toLocaleString() + ' output tokens');
      });
      renderChimeBlock(); // pack v4: Alert chime Off | On (a preference, last of the run details)
    }
    // Lines under an agent's name after a change to it, then its own controls: Add agent on the orchestrator (or why
    // the roster cannot be written), Delete agent (or why it cannot go).
    function agentActions(agent) {
      (agentNotes.get(agent.name) || []).forEach(note => { const line = el('p', 'ag-agent-note', note.text); line.dataset.kind = note.kind; line.setAttribute('role', note.kind === 'error' ? 'alert' : 'status'); detailScroll.append(line); });
      if (!rosterAction) return;
      if (renamable(agent)) {
        const box = input('rename', agent.name); box.dataset.rename = agent.name; box.setAttribute('aria-label', 'Name');
        box.setAttribute('aria-keyshortcuts', 'Enter Escape Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight');
        const label = el('label', 'ag-field ag-rename'); label.append(el('span', 'ag-form-label', 'Name'), box); detailScroll.append(label);
      }
      const row = el('div', 'ag-agent-actions'), button = (label, data, keys) => { const item = el('button', 'ag-text-button', label); item.type = 'button'; item.setAttribute(data, agent.name); if (keys) item.setAttribute('aria-keyshortcuts', keys); return item; };
      // Agents are added with the + on the canvas; when the roster cannot be written, the orchestrator says why.
      if (agent.name === hubName && !canAddAgent() && rosterInfo().why) row.append(el('p', 'ag-form-reason ag-roster-reason', rosterInfo().why));
      const removable = removableOf(agent.name);
      if (removable.ok) row.append(button('Delete agent', 'data-agent-remove', 'Delete'));
      else if (removable.why && !(agent.name === hubName && !rosterInfo().editable && removable.why === rosterInfo().why)) row.append(el('p', 'ag-form-reason ag-remove-reason', removable.why));
      if (row.childNodes.length) detailScroll.append(row);
    }
    // An added agent's instruction (the system prompt in its file): read when its details open ({ op: "read" }) and
    // edited as a path's instruction is ({ op: "text", name, text } with expect; the same save, stale and undo rules,
    // saveTyped). A blank agent's is empty until the user writes it.
    const agentTexts = new Map();
    function agentTextSection(agent) {
      if (!rosterAction || agent.added !== true) return;
      const holder = section(detailScroll, 'Instruction'); holder.classList.add('ag-agent-text');
      let view = agentTexts.get(agent.name);
      if (!view) { view = { state: 'loading', text: '', rev: '', error: '' }; agentTexts.set(agent.name, view); readAgentText(agent.name, view); }
      fillAgentText(holder, agent, view);
    }
    function fillAgentText(holder, agent, view) {
      if (view.state === 'loading') { holder.append(el('p', 'ag-form-reason', 'Loading')); return; }
      if (view.state === 'error') { const line = el('p', 'ag-form-error', view.error); line.setAttribute('role', 'alert'); holder.append(line); return; }
      const box = el('textarea', 'ag-route-text ag-agent-instruction');
      box.value = view.text; box.dataset.agentText = agent.name; box.dataset.saved = view.text; if (view.rev) box.dataset.rev = view.rev;
      box.rows = 5; box.spellcheck = false; box.placeholder = 'Say what this agent does.'; box.setAttribute('aria-label', 'Instruction of ' + agent.name);
      holder.append(box);
      if (!canAddAgent()) { box.readOnly = true; return; }
      box.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
      const actions = el('div', 'ag-route-actions'), state = el('p', 'ag-route-state', 'Saved');
      state.dataset.agentState = 'saved'; state.setAttribute('aria-live', 'polite'); actions.append(state); holder.append(actions);
    }
    function readAgentText(name, view) {
      ask(rosterAction, { op: 'read', name }).then(reply => {
        if (!alive || agentTexts.get(name) !== view) return;
        Object.assign(view, { state: 'ready', text: text(reply.text ?? ''), rev: typeof reply.rev === 'string' ? reply.rev : revOf('agent', name) });
        refillAgentText(name, view);
      }, error => {
        if (!alive || agentTexts.get(name) !== view) return;
        Object.assign(view, { state: 'error', error: message(error, 'The instruction could not be read') });
        refillAgentText(name, view);
      });
    }
    // The answer fills its own section in place: the rest of the details (a name being typed, focus) is left alone.
    function refillAgentText(name, view) {
      const holder = selected?.type === 'agent' && selected.key === name ? detailScroll.querySelector('.ag-agent-text') : null, agent = agentsByName.get(name);
      if (!holder || !agent) return;
      holder.replaceChildren(holder.querySelector('h3') || el('h3', '', 'Instruction'));
      fillAgentText(holder, agent, view);
    }
    function setAgentTextState(kind, said) {
      const state = detailScroll.querySelector('[data-agent-state]');
      if (!state) return;
      state.dataset.agentState = kind; state.textContent = said || { saved: 'Saved', unsaved: 'Saving', saving: 'Saving' }[kind]; state.title = state.textContent;
    }
    function saveAgentText(box, explicit = false) {
      const name = box.dataset.agentText;
      if (!rosterAction || !canAddAgent() || !agentsByName.has(name)) return;
      const keep = (saved, rev) => { const view = agentTexts.get(name); if (view?.state === 'ready') Object.assign(view, { text: saved, rev: rev || view.rev }); };
      saveTyped(box, explicit, {
        key: 'agent:' + name, selector: '[data-agent-text="' + CSS.escape(name) + '"]', state: setAgentTextState, shown: () => agentTexts.get(name)?.rev || revOf('agent', name),
        send: (value, rev, answered) => ask(rosterAction, withRev({ op: 'text', name, text: value }, rev)).then(async reply => {
          if (!alive) return reply;
          answered(reply); keep(box.dataset.saved, box.dataset.rev);
          await afterChange();
          return reply;
        }),
        savedOf: (reply, value) => typeof reply.text === 'string' ? reply.text : value, revOf: reply => replyRev('agent', null, reply),
        // The latest is read again (an agent's instruction is not in the snapshot).
        latest: () => ask(rosterAction, { op: 'read', name }).then(reply => {
          const latest = { text: text(reply.text ?? ''), rev: typeof reply.rev === 'string' ? reply.rev : '' };
          keep(latest.text, latest.rev);
          return latest;
        }),
        step: (before, after, rev) => ({ op: 'agent-text', name, before, after, rev })
      });
    }
    // An agent's group: whom it reports to; for a lead, its members (each with remove), an add-member control, the
    // instruction (edited as a flow's is) and Remove group; otherwise a way to make it a lead and choose members.
    function teamSection(agent) {
      const led = teamLedBy(agent.name), above = structureTeams().filter(team => team.members.includes(agent.name) && team.lead !== agent.name && shownAgents.has(team.lead));
      if (above.length) {
        const holder = section(detailScroll, 'Reports to'); holder.dataset.reportsTo = ''; holder.classList.add('ag-group-block');
        const tray = el('div', 'ag-chip-row'); holder.append(tray);
        above.forEach(team => { const link = el('button', 'ag-family-link', team.lead); link.type = 'button'; link.dataset.flowPeer = team.lead; tray.append(link); });
      }
      if (led) {
        const holder = section(detailScroll, 'Group · ' + led.members.length); holder.dataset.teamSection = led.id; holder.classList.add('ag-group-block');
        const tray = el('div', 'ag-chip-row'); holder.append(tray);
        led.members.forEach(name => {
          const row = el('div', 'ag-team-member'), link = el('button', 'ag-family-link', name); link.type = 'button'; link.dataset.flowPeer = name; row.append(link);
          if (teamAction) { const drop = el('button', 'ag-text-button ag-btn-quiet', 'remove'); drop.type = 'button'; drop.dataset.teamDrop = name; drop.setAttribute('aria-label', 'Take ' + name + ' out of the group'); row.append(drop); }
          tray.append(row);
        });
        if (teamAction) {
          const others = eligibleMembers(agent.name, led.members);
          if (others.length) {
            const line = el('div', 'ag-team-add'), choice = el('select', 'ag-input'), add = el('button', 'ag-text-button ag-btn-primary', 'Add member');
            choice.dataset.teamAdd = led.id; choice.setAttribute('aria-label', 'Agent to add to the group');
            others.forEach(name => { const option = el('option', '', name); option.value = name; choice.append(option); });
            add.type = 'button'; add.dataset.teamAddButton = led.id; line.append(choice, add); holder.append(line);
          }
        }
        const box = el('textarea', 'ag-route-text ag-team-text');
        box.value = led.text; box.dataset.teamText = led.id; box.dataset.saved = led.text; if (led.rev) box.dataset.rev = text(led.rev); box.rows = 3; box.spellcheck = false; box.setAttribute('aria-label', 'Group instruction');
        holder.append(el('h4', 'ag-form-label', 'Instruction'), box);
        if (teamAction) {
          const actions = el('div', 'ag-route-actions'), state = el('p', 'ag-route-state', 'Saved'), remove = el('button', 'ag-text-button ag-btn-quiet', 'Remove group');
          state.dataset.teamState = 'saved'; state.setAttribute('aria-live', 'polite'); remove.type = 'button'; remove.dataset.teamRemove = led.id;
          actions.append(state, remove); holder.append(actions);
        } else box.readOnly = true;
      } else if (teamAction && ordinaryAgent(agent.name)) {
        const holder = section(detailScroll, 'Group'); holder.classList.add('ag-group-block');
        if (teamDraft?.lead === agent.name) {
          const list = el('div', 'ag-team-pick'), others = eligibleMembers(agent.name);
          others.forEach(name => { const label = el('label', 'ag-check'), box = el('input'); box.type = 'checkbox'; box.value = name; box.dataset.teamPick = ''; box.checked = teamDraft.members.includes(name); label.append(box, el('span', '', name)); list.append(label); });
          if (!others.length) list.append(el('p', 'ag-form-reason', 'No agent can join it.'));
          const actions = el('div', 'ag-route-actions'), create = el('button', 'ag-text-button ag-btn-primary', 'Create group'), cancel = el('button', 'ag-text-button ag-btn-quiet', 'Cancel');
          create.type = 'button'; create.dataset.teamCreate = agent.name; cancel.type = 'button'; cancel.dataset.teamCancel = '';
          actions.append(create, cancel); holder.append(el('p', 'ag-form-reason', 'Members report to ' + agent.name + '.'), list, actions);
        } else { const start = el('button', 'ag-text-button ag-btn-primary', 'Make it a group lead'); start.type = 'button'; start.dataset.teamStart = agent.name; holder.append(start); }
      }
    }
    function field(form, label, control) { const item = el('label', 'ag-field'); item.append(el('span', 'ag-form-label', label), control); form.append(item); return control; }
    function input(key, value = '') { const item = el('input', 'ag-input'); item.type = 'text'; item.dataset.new = key; item.value = value; item.spellcheck = false; item.autocomplete = 'off'; return item; }
    function formEnd(form, label) {
      const actions = el('div', 'ag-form-actions'), submit = el('button', 'ag-form-submit', label), error = el('p', 'ag-form-error');
      submit.type = 'submit'; error.dataset.formError = ''; error.setAttribute('role', 'alert'); error.hidden = true;
      actions.append(submit); form.append(actions, error);
    }
    // ---- The +: a new agent from a blank, a copy or the verifier, dropped where the user wants it ----
    let draft = null, failedDraft = null;
    function freeName(base, from) { for (let i = from; ; i++) { const name = base + '-' + i; if (!agentsByName.has(name)) return name; } }
    function updatePlus() {
      const can = canAddAgent();
      plus.hidden = !can;
      if (!can) { closeAddMenu(false); if (draft) dropDraft(); }
    }
    function openAddMenu(fromKey) {
      if (!canAddAgent()) return;
      const item = (label, kind, source) => { const button = el('button', 'ag-add-item', label); button.type = 'button'; button.setAttribute('role', 'menuitem'); button.tabIndex = -1; button.dataset.addKind = kind; if (source) button.dataset.addSource = source; return button; };
      const copies = visibleAgents.filter(agent => ordinaryAgent(agent.name)).map(agent => agent.name).sort();
      const parts = [item('Blank agent', 'blank'), item('Verifier', 'verifier')];
      if (copies.length) { const head = el('div', 'ag-add-head', 'Copy of'); head.setAttribute('role', 'presentation'); parts.push(head, ...copies.map(name => item(name, 'copy', name))); }
      addMenu.replaceChildren(...parts);
      addMenu.hidden = false; plus.setAttribute('aria-expanded', 'true');
      if (fromKey) addMenu.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
    }
    function closeAddMenu(refocus) {
      if (addMenu.hidden) return;
      addMenu.hidden = true; plus.setAttribute('aria-expanded', 'false');
      if (refocus) plus.focus({ preventScroll: true });
    }
    // A spot where a new circle and its name sit clear of every agent's circle and name (n103): the one asked for, or
    // the nearest free. At least as far from each agent as the layout keeps agents apart, so adding it moves no other.
    function freeSpot(x, y, name = draft?.name || 'agent', room = 30) {
      const others = Array.from(positions, ([key, p]) => ({ p, shape: shapeAt(key, p.x, p.y, p.r, !!p.labelUp, p.r === 29) }));
      const clear = (px, py) => {
        const mine = shapeAt(name, px, py, 23, false, false);
        return others.every(({ p, shape }) => Math.hypot(p.x - px, p.y - py) >= Math.max(p.r + 23 + room, p.parent ? 0 : (p.reach || p.r) + 23 + 18) + .5 && !clashOf(mine, shape));
      };
      if (clear(x, y)) return { x, y };
      for (let ring = 1; ring <= 60; ring++) {
        const distance = ring * 6, count = Math.max(8, Math.round(distance / 4));
        for (let i = 0; i < count; i++) { const angle = i * Math.PI * 2 / count, px = x + distance * Math.cos(angle), py = y + distance * Math.sin(angle); if (clear(px, py)) return { x: px, y: py }; }
      }
      return { x, y };
    }
    function drawDraft() {
      if (!draft) { draftLayer.replaceChildren(); return; }
      if (!draftLayer.firstChild) {
        const node = svg('g', { class: 'ag-agent ag-draft', 'data-draft': '' });
        node.append(svg('circle', { class: 'ag-core', r: 23 }), svg('text', { class: 'ag-agent-name', 'text-anchor': 'middle', y: 43 }));
        draftLayer.append(node);
      }
      const node = draftLayer.firstChild;
      node.setAttribute('transform', 'translate(' + draft.x + ' ' + draft.y + ')');
      node.dataset.following = String(draft.following);
      node.querySelector('text').textContent = draft.name;
    }
    // Choosing a starting point: by pointer the circle follows it until a click or a release drops it; by keyboard
    // it is placed at once at a free spot near the middle (Alt+arrows move it while it is being named).
    function startDraft(kind, source, event) {
      closeAddMenu(false);
      if (draft) dropDraft();
      const name = kind === 'verifier' ? freeName('verifier', 2) : kind === 'copy' ? freeName(source, 2) : freeName('agent', 1);
      draft = { kind, source: source || '', name, x: 0, y: 0, following: !!event, held: !!event && event.type === 'pointerdown', startX: event?.clientX ?? 0, startY: event?.clientY ?? 0 };
      if (event) { const point = stagePoint(event.clientX, event.clientY); draft.x = point.x; draft.y = point.y; drawDraft(); }
      else {
        const rect = viewport.getBoundingClientRect(), middle = stagePoint(rect.left + rect.width / 2, rect.top + rect.height / 2), hub = positions.get(hubName) || middle;
        // By keyboard: with room round it for Alt+arrows (two presses any way stay clear of every agent).
        const spot = freeSpot(hub.x + 140, hub.y - 40, name, 14 + 2 * NUDGE_PX); Object.assign(draft, spot); placeDraft();
      }
    }
    function followDraft(event) {
      if (!draft?.following) return;
      const point = stagePoint(event.clientX, event.clientY); draft.x = point.x; draft.y = point.y; drawDraft();
    }
    // Dropped: it settles beside any agent it would cover and is added at once (`roster add`) under its default
    // name; its details then open with the name selected, to be typed over.
    function placeDraft() {
      if (!draft || draft.pending) return;
      Object.assign(draft, freeSpot(draft.x, draft.y), { following: false, held: false, placed: true, pending: true, error: '' });
      drawDraft(); createDraft();
    }
    function createDraft() {
      const made = draft, request = { op: 'add', name: made.name };
      // What the details showed when the circle was dropped: an answer never takes away what the user opened since.
      const shownAt = () => selected ? selected.type + ':' + selected.key : '', openedAt = shownAt();
      failedDraft = null;
      if (made.kind === 'verifier') request.template = 'verifier';
      else if (made.kind === 'copy') request.copy_of = made.source;
      else {
        // A blank agent says so; no model, so the back end's default (the default verifier's) applies, as on the
        // command line.
        request.template = 'blank';
      }
      formBusy = true;
      ask(rosterAction, request).then(async reply => {
        formBusy = false;
        if (!alive) return;
        const name = text(reply.agent?.name || reply.name || '') || made.name;
        // Its place is kept: where it was dropped.
        const layout = layoutKey(), before = copyMoves(layout);
        (moves[layout] ||= {})[name] = { x: made.x, y: made.y }; saveMoves();
        remember({ op: 'agent-add', name, layout, before, rev: typeof reply.rev === 'string' ? reply.rev : '' });
        // When it applies is the back end's to say (an added agent is live at once).
        const said = text(reply.message || '');
        setNotes(name, 'done', name + ' added.' + (said ? ' ' + said : ''));
        announceLine(name + ' added.' + (said ? ' ' + said : ''));
        await afterChange();
        if (draft === made) { draft = null; drawDraft(); }
        const untouched = shownAt() === openedAt || selected?.type === 'new-agent';
        if (!untouched) return;
        if (agentsByName.has(name)) { select('agent', name, nodes.get(name)); focusRename(); }
        else if (selected?.type === 'new-agent') closeDetails();
      }, error => {
        formBusy = false;
        if (!alive) return;
        // Refused: the circle goes at once (nothing was added); the reason stays in the details, with Try again. It is
        // always shown, whatever the user opened while it was out (unless another circle is being placed: then said).
        Object.assign(made, { pending: false, error: message(error, 'The agent could not be added') });
        if (draft === made) draft = null;
        announceLine(made.error);
        if (draft) return;
        failedDraft = made; drawDraft(); select('new-agent', '', plus);
      });
    }
    function focusRename() {
      const box = detailScroll.querySelector('[data-rename]');
      if (box) { box.focus({ preventScroll: true }); box.select(); }
    }
    function dropDraft() {
      if (draft?.pending) return;
      draft = null; failedDraft = null; drawDraft();
      if (selected?.type === 'new-agent') closeDetails();
    }
    // Only when adding failed: the reason, and the choice to try again or let it go.
    function renderNewAgent() {
      eyebrow.textContent = 'New agent';
      const shown = draft || failedDraft;
      if (!shown) { detailScroll.append(el('p', 'ag-form-reason', 'Choose a starting point with the + button.')); return; }
      detailScroll.append(el('h2', 'ag-detail-title', shown.name));
      if (shown.error) { const line = el('p', 'ag-form-error', shown.error); line.setAttribute('role', 'alert'); detailScroll.append(line); }
      const row = el('div', 'ag-agent-actions');
      const again = el('button', 'ag-text-button', 'Try again'); again.type = 'button'; again.dataset.draftRetry = '';
      const cancel = el('button', 'ag-text-button ag-btn-quiet', 'Cancel'); cancel.type = 'button'; cancel.dataset.draftCancel = '';
      row.append(again, cancel); detailScroll.append(row);
    }
    // An agent the user added can be renamed in its details, on flows and in groups too: one roster request
    // { op: "rename", name, to } (one step, one undo record; flows and groups keep their ids). The back end refuses what
    // it cannot rename, and a refusal changes nothing.
    function renamable(agent) { return !!agent && agent.added === true && canAddAgent(); }
    // Moves the agent's place in every layout from one name to the other.
    function movePlace(from, to) {
      let changed = false;
      Object.keys(moves).forEach(layout => { const here = moves[layout]; if (here[from]) { here[to] = here[from]; delete here[from]; changed = true; } });
      if (changed) saveMoves();
    }
    function renameAgent(from, to, box) {
      if (formBusy || !to || to === from) return;
      if (agentsByName.has(to)) { setNotes(from, 'error', to + ' is already an agent.'); forceDetail(); focusRename(); return; }
      formBusy = true; if (box) box.dataset.saving = 'true';
      ask(rosterAction, { op: 'rename', name: from, to }).then(async reply => {
        formBusy = false;
        if (!alive) return;
        movePlace(from, to);
        const last = flowHistory.at(-1);
        // Renaming an agent just added is part of adding it: undo deletes it under its new name.
        if (last?.op === 'agent-add' && last.name === from) { last.name = to; if (last.before) delete last.before[to]; if (typeof reply.rev === 'string' && reply.rev) last.rev = reply.rev; }
        else remember({ op: 'agent-rename', from, to, record: reply.record });
        // Its instruction's undo steps follow it to the new name (its revs did, in call()).
        flowHistory.forEach(entry => { if (entry.op === 'agent-text' && entry.name === from) entry.name = to; });
        agentNotes.delete(from); setNotes(to, 'done', 'Renamed ' + from + ' to ' + to + '.');
        announceLine('Renamed ' + from + ' to ' + to + '.');
        await afterChange();
        if (agentsByName.has(to)) select('agent', to, nodes.get(to));
        keepFocus();
      }, error => {
        formBusy = false;
        if (!alive) return;
        const said = message(error, 'The agent could not be renamed');
        setNotes(from, 'error', said); announceLine(said);
        if (selected?.type === 'agent' && selected.key === from) { forceDetail(); if (keepsTyping(error)) keepTyped(null, '[data-rename]', to, ''); focusRename(); }
      });
    }
    // Undo keeps working after the element that had focus is removed (a deleted line, a removed skill row): while
    // the last thing the user touched was inside the view, focus that would fall to the page comes back to the
    // canvas, and Ctrl/Cmd+Z pressed on the page itself still reaches the view.
    let lastInside = false;
    function keepFocus() {
      const settle = () => { if (alive && lastInside && (!document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected)) viewport.focus({ preventScroll: true }); };
      settle(); later(settle, 0);
    }
    function announceLine(said) { trailStatus.textContent = ''; later(() => { if (!trail.length) trailStatus.textContent = said; }, 30); }
    function renderNewSkill(agentName) {
      eyebrow.textContent = 'New skill';
      detailScroll.append(el('h2', 'ag-detail-title', 'New skill for ' + agentName));
      const form = el('form', 'ag-form'); form.dataset.form = 'new-skill:' + agentName; form.noValidate = true;
      field(form, 'Id', input('id'));
      field(form, 'Description', input('description'));
      const body = el('textarea', 'ag-route-text ag-skill-text'); body.dataset.new = 'text'; body.rows = 10; body.spellcheck = false;
      field(form, 'Text', body);
      formEnd(form, 'Create skill');
      detailScroll.append(form);
    }
    function renderSkill(id) {
      const view = skillView && skillView.id === id ? skillView : null, info = installedSkill(id), editable = skillEditable(id);
      eyebrow.textContent = 'Skill';
      detailScroll.append(el('h2', 'ag-detail-title', id));
      if (view?.from && agentsByName.has(view.from)) { const back = el('button', 'ag-family-link', '← ' + view.from); back.type = 'button'; back.dataset.flowPeer = view.from; detailScroll.append(back); }
      const about = view?.description || info?.description;
      if (about) detailScroll.append(el('p', 'ag-detail-about', text(about)));
      const form = el('div', 'ag-form'); form.dataset.form = 'skill:' + id;
      if (!view || view.state === 'loading') form.append(el('p', 'ag-form-reason', 'Loading'));
      else if (view.state === 'ready') {
        const box = el('textarea', 'ag-route-text ag-skill-text');
        box.value = view.draft ?? view.text; box.dataset.skillText = id; box.rows = 14; box.spellcheck = false; box.readOnly = !editable; box.setAttribute('aria-label', 'Skill text');
        form.append(box);
        if (editable) {
          const actions = el('div', 'ag-route-actions'), state = el('p', 'ag-route-state', view.note || (view.draft != null && view.draft !== view.text ? 'Changed' : 'Saved'));
          const save = el('button', 'ag-text-button ag-btn-primary', 'Save'), cancel = el('button', 'ag-text-button ag-btn-quiet', 'Cancel'), remove = el('button', 'ag-text-button ag-btn-quiet', 'Delete skill');
          state.dataset.skillState = ''; state.setAttribute('aria-live', 'polite');
          // Busy: aria-disabled, not disabled, so the button used keeps focus while its request is out.
          [[save, 'skillSave'], [cancel, 'skillCancel'], [remove, 'skillDelete']].forEach(([item, key]) => { item.type = 'button'; item.dataset[key] = id; if (formBusy) item.setAttribute('aria-disabled', 'true'); });
          const buttons = el('span', 'ag-form-buttons'); buttons.append(save, cancel, remove);
          actions.append(state, buttons); form.append(actions);
        } else form.append(el('p', 'ag-form-reason ag-skill-readonly', text(info?.why) || (skillfileAction ? 'This skill is read-only here.' : 'Skill text cannot be changed here.')));
      }
      if (view?.error) { const error = el('p', 'ag-form-error', view.error); error.setAttribute('role', 'alert'); form.append(error); }
      detailScroll.append(form);
    }
    // ---- Instructions: the first message a session was given (the brief the main chat wrote), read on demand ----
    // A right-click on any node (the sun, a planet, a loop's stage marker, the side chat) shows the first message of its session next
    // to what the details already say. It is not in the snapshot: it is read when the details open, through actions.chat(id,
    // { limit: 1, first: true }) where the host gives it, else from options.chatUrl (?first=1), once for each session (a session's first
    // message never changes), at most INSTR_CAP characters, shown as plain text in a box that scrolls. Reading changes nothing, so it
    // works in 3D too.
    const INSTR_CAP = 4000, instr = new Map(), instrBusy = new Set();
    function instrFetch(id) {
      if (action('chat')) return action('chat')(id, { limit: 1, first: true });
      return fetch((typeof options.chatUrl === 'string' && options.chatUrl ? options.chatUrl : '/api/chat') + '?session=' + encodeURIComponent(id) + '&first=1' + (options.chatDemo ? '&demo=1' : ''), { cache: 'no-store' })
        .then(response => { if (!response.ok) throw new Error('The instructions could not be read (' + response.status + ')'); return response.json(); });
    }
    function instrPaint(body, id) {
      const got = instr.get(id);
      let words = '';
      if (!id) words = 'This node has no session yet.';
      else if (!got) { words = 'Reading…'; instrLoad(id); }
      else if (got.error) words = got.error;
      else words = got.text ? got.text + (got.cut ? '\n… (cut at ' + INSTR_CAP.toLocaleString('en-US') + ' characters)' : '') : 'This session has no first message.';
      if (body.textContent !== words) body.textContent = words;
      body.dataset.state = !id || !got ? 'wait' : got.error ? 'error' : 'ready';
    }
    function instrLoad(id) {
      if ((typeof fetch !== 'function' && !action('chat')) || instrBusy.has(id)) return;
      instrBusy.add(id);
      let work;
      try { work = within(instrFetch(id)); } catch (error) { work = Promise.reject(error); }
      work.then(feed => {
        const item = feed && Array.isArray(feed.items) ? feed.items.find(entry => entry && entry.kind === 'user' && typeof entry.text === 'string') : null, body = item ? item.text : '';
        if (instr.size > 64) instr.delete(instr.keys().next().value);
        instr.set(id, { text: body.slice(0, INSTR_CAP), cut: !!item && (item.cut === true || body.length > INSTR_CAP) });
      }).catch(() => { instr.set(id, { error: 'The instructions could not be read.' }); setTimeout(() => instr.get(id)?.error && instr.delete(id), 4000); })
        .finally(() => {
          instrBusy.delete(id);
          if (alive) detailScroll.querySelectorAll('.ag-instr').forEach(box => { if (box.dataset.instr === id) instrPaint(box.querySelector('.ag-instr-text'), id); });
        });
    }
    function instrSection(parent, id, heading, live) {
      const box = el('section', 'ag-detail-section ag-instr'), body = el('div', 'ag-instr-text');
      box.dataset.instr = id || ''; if (live) box.dataset.live = '1';
      body.tabIndex = 0; body.setAttribute('role', 'region'); body.setAttribute('aria-label', heading);
      box.append(el('h3', '', heading), body); parent.append(box);
      instrPaint(body, id || '');
      return box;
    }
    // The chat's own session choice (older, newer) moves the instructions of the details with it.
    function instrSync(target) {
      const box = detailScroll.querySelector('.ag-instr[data-live]');
      if (!box) return;
      const id = target?.session?.id || '';
      if (box.dataset.instr === id) return;
      box.dataset.instr = id; instrPaint(box.querySelector('.ag-instr-text'), id);
    }
    // ---- A chat on every agent (loop n5): what it is thinking, a way to steer and stop it, a transcript otherwise ----
    // An agent's details hold its chat: the newest session's feed (agentgraph.chatfeed, WEB_API.md), read through
    // actions.chat(sessionID, { limit }) where the host gives it, else (the page itself) from options.chatUrl (default /api/chat). Only the
    // agent whose details are open is read: every CHAT_POLL_MS while its session is busy, once when it is not, never
    // while the page is hidden, and one read in flight at a time. The box (actions.send) and Stop (actions.stop) show
    // only where the host gives them and the session can take them; without them the chat is a transcript. Feed text
    // reaches the page as textContent only: no markup, link or URL is ever made from it. Reading, sending and stopping
    // are not changes to the setup, so they work in 3D too (ORBIT_READING names .ag-chat).
    const chatAction = action('chat'), sendAction = action('send'), stopAction = action('stop');
    const CHAT_POLL_MS = 1500, CHAT_LIMIT = 40, CHAT_ITEMS = 200, CHAT_TEXT = 2000, CHAT_NEAR = 24, CHAT_KINDS = ['reasoning', 'text', 'tool', 'user', 'note'];
    const chatUrl = typeof options.chatUrl === 'string' && options.chatUrl ? options.chatUrl : '/api/chat', chatCanRead = !!(chatAction || typeof fetch === 'function');
    // `sending` and `stopping` hold the session id a request is out for; `set` is the scroll position the view itself set
    // last (its scroll event is not the user's).
    const chat = { session: '', signature: '', feed: null, failed: false, loaded: false, staleBusy: true, busy: false, inflight: false, again: false, timer: null, token: 0, follow: true, top: 0, set: -1, sending: '', stopping: '', confirm: false, result: null, choice: new Map(), drafts: new Map() };
    const oneLine = (value, max = 200) => text(value).replace(/\s+/g, ' ').trim().slice(0, max);
    function chatBuild() {
      chat.el = el('section', 'ag-detail-section ag-chat');
      chat.title = el('h3', '', 'Chat');
      chat.sessions = el('div', 'ag-chat-sessions');
      const newer = el('button', 'ag-text-button', '‹'), older = el('button', 'ag-text-button', '›');
      newer.type = older.type = 'button'; newer.dataset.chatStep = 'newer'; older.dataset.chatStep = 'older';
      newer.setAttribute('aria-label', 'Newer session'); older.setAttribute('aria-label', 'Older session');
      chat.which = el('span', 'ag-chat-which'); chat.sessions.append(newer, chat.which, older);
      chat.log = el('div', 'ag-chat-log'); chat.log.setAttribute('role', 'log'); chat.log.setAttribute('aria-label', 'Chat'); chat.log.setAttribute('aria-live', 'off'); chat.log.tabIndex = 0;
      chat.status = el('p', 'ag-chat-status'); chat.status.setAttribute('aria-live', 'polite');
      chat.compose = el('div', 'ag-chat-compose');
      chat.box = el('textarea', 'ag-chat-box'); chat.box.rows = 2; chat.box.spellcheck = false; chat.box.dataset.chatBox = ''; chat.box.setAttribute('aria-keyshortcuts', 'Enter');
      chat.send = el('button', 'ag-text-button ag-btn-primary ag-chat-send', 'Send'); chat.send.type = 'button'; chat.send.dataset.chatSend = '';
      chat.count = el('p', 'ag-chat-count'); chat.count.setAttribute('aria-live', 'polite');
      const row = el('div', 'ag-route-actions'); row.append(chat.count, chat.send); chat.compose.append(chat.box, row);
      chat.stopRow = el('div', 'ag-chat-stop-row');
      chat.note = el('p', 'ag-chat-result'); chat.note.setAttribute('aria-live', 'polite');
      listen(chat.log, 'scroll', () => {
        if (chat.log.scrollTop === chat.set) { chat.set = -1; return; }
        chat.set = -1; chat.top = chat.log.scrollTop;
        chat.follow = chat.log.scrollHeight - chat.log.scrollTop - chat.log.clientHeight <= CHAT_NEAR;
      });
      listen(chat.sessions, 'click', event => {
        const step = event.target.closest('[data-chat-step]'), target = step && chatTarget();
        if (!target || target.side) return;
        const at = target.list.indexOf(target.session), next = target.list[at + (step.dataset.chatStep === 'older' ? 1 : -1)];
        if (next) { chat.choice.set(target.agent.name, next.id); chatSync(); }
      });
      listen(chat.box, 'keydown', event => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault(); chatSend();
      });
      listen(chat.box, 'input', () => { if (chat.session) chat.drafts.set(chat.session, chat.box.value); chatCount(); });
      listen(chat.send, 'click', () => chatSend());
      listen(chat.stopRow, 'click', event => {
        const button = event.target.closest('button');
        if (!button) return;
        if ('chatStop' in button.dataset) { chat.confirm = true; chatPaint(); chat.stopRow.querySelector('[data-chat-stop-no]')?.focus({ preventScroll: true }); }
        else if ('chatStopNo' in button.dataset) { chat.confirm = false; chatPaint(); chat.stopRow.querySelector('[data-chat-stop]')?.focus({ preventScroll: true }); }
        else if ('chatStopYes' in button.dataset) chatStop();
      });
      listen(document, 'visibilitychange', () => { if (!document.hidden) chatSync(); });
      cleanups.push(() => { chat.token++; if (chat.timer !== null) clock.clearTimeout(chat.timer); chat.timer = null; });
    }
    // The agent whose details are open (null when none are, so nothing is read), its sessions newest first and the one
    // shown: the user's choice, else the orchestrator's root session, else the newest.
    function chatTarget() {
      if (!alive || !snapshot || detail.hidden) return null;
      // The side chat (n8): one session, only its transcript; never steered, stopped or paged through.
      if (selected?.type === 'sidechat') {
        const info = sideInfo(), session = info?.session ? { id: info.session, title: 'side chat', busy: info.busy } : null;
        return info ? { agent: null, side: true, session, list: session ? [session] : [], own: false } : null;
      }
      if (selected?.type !== 'agent') return null;
      const agent = agentsByName.get(selected.key);
      if (!agent) return null;
      const list = (Array.isArray(agent.sessions) ? agent.sessions : []).filter(session => session && typeof session.id === 'string' && session.id);
      const own = agent.name === hubName;
      const session = list.find(item => item.id === chat.choice.get(agent.name)) || (own && list.find(item => item.id === snapshot.root?.id)) || list[0] || null;
      return { agent, session, list, own };
    }
    // What the box would do: steer a busy session, or (the orchestrator, idle) a plain prompt; null: no box.
    function chatMode(target) {
      if (!sendAction || !target?.session || target.side) return null;
      return target.session.busy ? 'steer' : target.own ? 'prompt' : null;
    }
    function chatReset(id) {
      if (chat.session) chat.drafts.set(chat.session, chat.box.value);
      chat.token++; if (chat.timer !== null) clock.clearTimeout(chat.timer);
      Object.assign(chat, { session: id, signature: '', feed: null, failed: false, loaded: false, staleBusy: true, inflight: false, again: false, timer: null, follow: true, top: 0, set: -1, confirm: false, result: null });
      chat.box.value = id ? chat.drafts.get(id) || '' : '';
    }
    function chatSync() {
      const target = chatTarget(), id = target?.session?.id || '';
      if (id !== chat.session) chatReset(id);
      instrSync(target);
      if (!target) return;
      chat.busy = !!target.session?.busy || (!!target.side && side.sending);
      chatPaint();
      chatSchedule();
    }
    // A read starts when none is out or waiting: while busy (the timer asks again), when the last answer failed, when
    // nothing was read yet, and once more after the session stops being busy (it ends with its last words).
    function chatSchedule() {
      if (!chatCanRead || !chat.session || document.hidden || chat.inflight) return;
      if (chat.timer !== null) {
        if (chat.busy || !chat.staleBusy) return;
        clock.clearTimeout(chat.timer); chat.timer = null;
      }
      if (chat.busy || chat.failed || !chat.loaded || chat.staleBusy) chatRead();
    }
    function chatFetch(id) {
      if (chatAction) return chatAction(id, { limit: CHAT_LIMIT });
      return fetch(chatUrl + '?session=' + encodeURIComponent(id) + '&limit=' + CHAT_LIMIT + (options.chatDemo ? '&demo=1' : ''), { cache: 'no-store' })
        .then(response => { if (!response.ok) throw new Error('The chat could not be read (' + response.status + ')'); return response.json(); });
    }
    function chatTidy(feed) {
      const items = feed.items.filter(item => item && typeof item === 'object' && CHAT_KINDS.includes(item.kind)).slice(-CHAT_ITEMS).map(item => {
        const body = typeof item.text === 'string' ? item.text : '';
        return { kind: item.kind, time: Number(item.time) || 0, text: body.slice(0, CHAT_TEXT), cut: item.cut === true || body.length > CHAT_TEXT, name: oneLine(item.name, 80), status: oneLine(item.status, 40), pending: item.pending === true };
      });
      return { items, more: feed.more === true, truncated: feed.truncated === true, busy: typeof feed.busy === 'boolean' ? feed.busy : null, warning: feed.warning ? oneLine(feed.warning) : '' };
    }
    function chatRead() {
      if (chat.inflight || !chatCanRead || !chat.session) return;
      const id = chat.session, token = chat.token, busyAtRead = chat.busy, after = side.local;
      chat.inflight = true;
      let work;
      try { work = within(chatFetch(id)); } catch (error) { work = Promise.reject(error); }
      work.then(feed => {
        if (!alive || token !== chat.token) return;
        if (!feed || typeof feed !== 'object' || !Array.isArray(feed.items)) throw new Error('The chat came back in a form that cannot be shown');
        chat.feed = chatTidy(feed); chat.failed = false; chat.loaded = true; chat.staleBusy = busyAtRead;
        if (after && side.local === after) side.local = null; // a read that began after the answer shows it from the feed
      }).catch(() => { if (alive && token === chat.token) chat.failed = true; }).finally(() => {
        if (!alive || token !== chat.token) return;
        chat.inflight = false; chatPaint();
        if (chat.again) { chat.again = false; chatRead(); return; }
        if ((chat.busy || chat.failed) && !document.hidden) chat.timer = clock.setTimeout(() => { chat.timer = null; chatSync(); }, CHAT_POLL_MS);
        else chatSchedule();
      });
    }
    // Soon after a message or a stop: the chat shows what it did.
    function chatReadAgain() { if (chat.inflight) chat.again = true; else chatRead(); }
    function chatScroll() {
      if (!chat.el.isConnected) return;
      chat.log.scrollTop = chat.follow ? chat.log.scrollHeight : chat.top;
      chat.set = chat.log.scrollTop; chat.top = chat.set;
    }
    function chatItem(item) {
      const row = el('div', 'ag-chat-item'), body = el('span', 'ag-chat-body');
      row.dataset.kind = item.kind;
      if (item.time) row.title = ago(item.time);
      if (item.kind === 'tool') body.textContent = [item.name, item.status].filter(Boolean).join(' · ') || 'tool';
      else if (item.kind === 'note') body.textContent = 'note';
      else body.textContent = item.text;
      const label = item.kind === 'reasoning' ? 'thinking' : item.kind === 'user' ? (item.pending ? 'you · waiting' : 'you') : '';
      if (item.pending) row.dataset.pending = 'true';
      if (label) row.append(el('span', 'ag-chat-label', label), ' ');
      row.append(body);
      if (item.cut && (item.kind === 'reasoning' || item.kind === 'text' || item.kind === 'user')) row.append(el('span', 'ag-chat-cut', ' … cut'));
      return row;
    }
    function chatCount() {
      const counted = goalCount(chat.box.value);
      chat.count.textContent = counted ? counted.said : ''; if (counted) chat.count.dataset.kind = counted.kind; else delete chat.count.dataset.kind;
    }
    function chatPaint() {
      const target = chatTarget();
      if (!target) return;
      const session = target.session, mode = chatMode(target), canStop = !!(stopAction && session?.busy && !target.side), feed = chat.feed;
      const streaming = (!!session?.busy && feed?.busy !== false) || (!!target.side && side.sending);
      const extras = target.side ? sideExtras(feed) : [];
      if (!canStop || chat.stopping === session?.id) chat.confirm = false;
      chat.el.dataset.chatSession = session?.id || ''; chat.el.dataset.busy = String(!!session?.busy);
      chat.el.dataset.state = !session ? 'none' : !chatCanRead ? 'unavailable' : chat.failed ? 'error' : chat.loaded ? 'ready' : 'loading';
      // Sessions: the newest shows; with more, a small way to step through them.
      const at = session ? target.list.indexOf(session) : -1;
      chat.which.textContent = target.list.length > 1 ? (at + 1) + ' of ' + target.list.length : '';
      chat.which.title = session ? oneLine(session.title, 120) : '';
      chat.sessions.querySelector('[data-chat-step="newer"]').disabled = at <= 0;
      chat.sessions.querySelector('[data-chat-step="older"]').disabled = at < 0 || at >= target.list.length - 1;
      // The log, drawn again only when the feed or the busy mark changed.
      const signature = JSON.stringify([feed, streaming, !!session, extras]);
      if (signature !== chat.signature) {
        chat.signature = signature; chat.log.replaceChildren();
        if (feed) {
          if (feed.more || feed.truncated) chat.log.append(el('div', 'ag-chat-edge', [feed.more ? 'Older chat is not shown.' : '', feed.truncated ? 'Long text is cut.' : ''].filter(Boolean).join(' ')));
          feed.items.forEach(item => chat.log.append(chatItem(item)));
        }
        extras.forEach(item => chat.log.append(chatItem(item)));
        if (streaming) { const caret = el('span', 'ag-chat-caret'); caret.setAttribute('aria-hidden', 'true'); chat.log.append(caret); }
        chatScroll();
      }
      chat.el.dataset.streaming = String(streaming);
      chat.status.textContent = !session ? (extras.length ? '' : 'No session yet.') : !chatCanRead ? 'The chat cannot be read here.' : chat.failed ? 'Could not read the chat. Trying again.' : feed?.warning ? feed.warning : chat.loaded && !feed.items.length && !extras.length ? 'Nothing said yet.' : '';
      chat.status.dataset.kind = session && chatCanRead && chat.failed ? 'error' : '';
      // The box: only where the host can send and the session takes it.
      if (mode) {
        const said = mode === 'steer' ? 'Steer this agent' : 'Message the orchestrator';
        chat.box.placeholder = said + '…'; chat.box.setAttribute('aria-label', said);
        chat.send.textContent = chat.sending === session.id ? 'Sending…' : 'Send';
        if (chat.sending === session.id) chat.send.setAttribute('aria-disabled', 'true'); else chat.send.removeAttribute('aria-disabled');
        chat.compose.dataset.mode = mode;
      }
      // Stop, and its one question.
      if (canStop) {
        const stopping = chat.stopping === session.id;
        chat.stopRow.dataset.confirming = String(chat.confirm);
        const want = chat.confirm ? 'confirm' : stopping ? 'stopping' : 'stop';
        if (chat.stopRow.dataset.shown !== want || !chat.stopRow.firstChild) {
          chat.stopRow.dataset.shown = want; chat.stopRow.replaceChildren();
          const button = (label, key, extra) => { const item = el('button', 'ag-text-button ' + (extra || ''), label); item.type = 'button'; item.dataset[key] = ''; return item; };
          if (want === 'confirm') chat.stopRow.append(el('span', 'ag-chat-ask', 'Stop this agent?'), button('Stop', 'chatStopYes', 'ag-chat-stop-yes'), button('Keep going', 'chatStopNo', 'ag-chat-stop-no'));
          else { const stop = button(stopping ? 'Stopping…' : 'Stop', 'chatStop', 'ag-chat-stop'); if (stopping) stop.setAttribute('aria-disabled', 'true'); chat.stopRow.append(stop); }
        }
      }
      const said = chat.result && chat.result.session === session?.id ? chat.result : null;
      chat.note.textContent = said ? said.text : ''; if (said) chat.note.dataset.kind = said.kind; else delete chat.note.dataset.kind;
      // The parts that show, in order; replaced only when the set changes (a box with the focus keeps it).
      const wanted = [chat.title, target.list.length > 1 ? chat.sessions : null, session || extras.length ? chat.log : null, chat.status.textContent ? chat.status : null, mode ? chat.compose : null, canStop ? chat.stopRow : null, chat.note.textContent ? chat.note : null].filter(Boolean);
      const current = [...chat.el.children];
      if (wanted.length !== current.length || wanted.some((part, index) => part !== current[index])) {
        const focused = chat.el.contains(document.activeElement) ? document.activeElement : null;
        chat.el.replaceChildren(...wanted);
        if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
        if (chat.el.isConnected) chatScroll();
      }
      chatCount();
    }
    function chatSay(id, said, kind) { chat.result = said ? { session: id, text: said, kind } : null; }
    async function chatSend() {
      const target = chatTarget(), mode = chatMode(target);
      if (!mode) return;
      const id = target.session.id;
      if (chat.sending === id) return;
      const value = chat.box.value, message = value.trim();
      if (!message) { chatSay(id, 'Write a message first.', 'error'); chatPaint(); return; }
      if (chars(value) > RUN_GOAL_CHARS) { chatSay(id, goalCount(value).said, 'error'); chatPaint(); return; }
      chat.sending = id; chatSay(id, '', ''); chatPaint();
      let reply;
      try { reply = await within(sendAction(id, message, { steer: mode === 'steer' })); }
      catch (error) { reply = { ok: false, error: error?.noAnswer ? 'Not confirmed as sent. Look in the chat before you send it again.' : error?.message }; }
      if (chat.sending === id) chat.sending = '';
      if (!alive) return;
      if (reply && reply.ok === true) {
        if (chat.drafts.get(id) === value) chat.drafts.delete(id);
        if (chat.session === id && chat.box.value === value) chat.box.value = '';
        chatSay(id, 'Sent.', 'ok'); chatReadAgain();
      } else chatSay(id, oneLine(reply?.error) || 'Not sent.', 'error');
      chatPaint();
    }
    async function chatStop() {
      const target = chatTarget(), session = target?.session;
      if (!stopAction || !session?.busy || chat.stopping === session.id) return;
      const id = session.id;
      chat.confirm = false; chat.stopping = id; chatSay(id, '', ''); chatPaint();
      let reply;
      try { reply = await within(stopAction(id)); }
      catch (error) { reply = { ok: false, error: error?.noAnswer ? NO_ANSWER_SAID : error?.message }; }
      if (chat.stopping === id) chat.stopping = '';
      if (!alive) return;
      if (reply && reply.ok === true) { chatSay(id, 'Stop sent.', 'ok'); chatReadAgain(); } else chatSay(id, oneLine(reply?.error) || 'Not stopped.', 'error');
      chatPaint();
      chat.stopRow.querySelector('[data-chat-stop]')?.focus?.({ preventScroll: true });
    }
    // What an agent that is working is doing now (agents[].activity), for the line under its name.
    function activityLine(agent) {
      const doing = agent.activity;
      if (!doing || typeof doing !== 'object') return '';
      const line = doing.kind === 'tool' ? 'running ' + (oneLine(doing.tool, 80) || 'a tool') : doing.kind === 'reasoning' ? 'thinking' : doing.kind === 'text' ? 'replying' : '';
      // The hub's target (a site, a command, a file), as text after the old words.
      const target = doing.kind === 'tool' ? liveOf(agent)?.target : '';
      return target ? line + ' · ' + target : line;
    }
    chatBuild();
    // ---- The side chat (n8) ----
    // A small moon of the orchestrator, drawn only when the snapshot says it is installed. It is not an agent: no lines,
    // no place in the roster, group or skill editors, never counted as working. It goes round the orchestrator only while
    // it is busy (on the moons' clock) and stands still otherwise or under reduced motion; in 3D it goes round on a plane of
    // its own. Choosing it (as an agent is chosen: Enter, right-click, a long press) opens its panel: a quiet line, its model
    // and spend, its transcript (the chat section) and, where the host gives actions.side, a box to ask it. A reply
    // is { ok: true, answer } or { ok: false, error }; text from it reaches the page as textContent only.
    const sideAction = action('side');
    const SIDE_WAIT_MS = 170000, SIDE_MIX_MAX = .3, SIDE_R = 11, SIDE_GAP = 44, SIDE_TILT = .6, SIDE_START = -2.2;
    const SIDE_AXES = [[1, 0, 0], [0, Math.cos(SIDE_TILT), Math.sin(SIDE_TILT)]];
    const side = { sending: false, pending: '', local: null, note: null, angle: SIDE_START, raf: 0, last: 0, node: null, pose: null };
    function sideInfo() {
      const state = snapshot?.sidechat;
      if (!state || typeof state !== 'object' || state.installed !== true) return null;
      return { session: typeof state.session === 'string' ? state.session : '', model: typeof state.model === 'string' ? oneLine(state.model, 80) : '', busy: state.busy === true, spent: typeof state.spent === 'number' && Number.isFinite(state.spent) && state.spent >= 0 ? state.spent : null };
    }
    function sideSpend(value) { return '$' + value.toFixed(value < .1 ? 4 : 2); }
    function sideMoves() { return !!sideInfo()?.busy && !reducedMotion() && !document.hidden && !!side.node?.isConnected; }
    function sideRun() { if (alive && !side.raf && sideMoves()) side.raf = requestAnimationFrame(sideTick); }
    function sideTick(now) {
      side.raf = 0;
      if (!alive || !sideMoves()) { side.last = 0; return; }
      const dt = side.last ? clamp(now - side.last, 0, 100) : 16;
      side.last = now; side.angle = (side.angle + dt * 2 * Math.PI / MOON_LAP_MS) % (2 * Math.PI);
      sidePaint(); labelsPlace();
    }
    cleanups.push(() => { if (side.raf) cancelAnimationFrame(side.raf); side.raf = 0; });
    function sideNode() {
      if (side.node) return side.node;
      const node = svg('g', { class: 'ag-sidemoon', 'data-sidechat': '', role: 'button', tabindex: 0, 'aria-label': 'side chat' });
      const name = svg('text', { class: 'ag-side-name', 'text-anchor': 'middle' });
      name.textContent = 'side chat';
      // A ball as the planets and the sun are (many-sided shapes on the core's circle): the sun's light at rest and in 2D,
      // the planets' light toward the sun in 3D, and the depth's muted colour over it.
      const face = Array.from({ length: 64 }, (_, i) => (SIDE_R * Math.cos(i * Math.PI / 32)).toFixed(2) + ',' + (SIDE_R * Math.sin(i * Math.PI / 32)).toFixed(2)).join(' ');
      const ball = svg('polygon', { class: 'ag-side-ball', points: face, fill: 'url(#' + uid + '-ball-rest)', 'aria-hidden': 'true' });
      const sphere = svg('polygon', { class: 'ag-side-sphere', points: face, fill: 'url(#' + uid + '-sphere)', 'aria-hidden': 'true' });
      const mix = svg('polygon', { class: 'ag-side-mix', points: face, 'aria-hidden': 'true' });
      sphere.style.display = 'none'; mix.style.display = 'none';
      node.append(svg('circle', { class: 'ag-side-halo', r: SIDE_R + 8 }), svg('circle', { class: 'ag-side-core', r: SIDE_R }), ball, mix, sphere, name); // (the light over the muted colour: the highlight stays at every depth)
      return side.node = node;
    }
    // Where the moon is now: round the orchestrator's place at the moons' phase, flat in 2D, on its own tilted plane in 3D
    // (as far along the morph as the figure has risen), nearer ones a little larger and farther ones paler. In 3D it is
    // drawn over the orchestrator when it is nearer and under it when it is farther (two layers either side of the nodes).
    function sidePaint() {
      const info = sideInfo(), hub = hubName && positions.get(hubName);
      if (!info || !hub) {
        side.node?.remove(); side.last = 0; side.pose = null;
        if (!info && selected?.type === 'sidechat') closeDetails();
        return;
      }
      const node = sideNode();
      // Its model as a symbol on the ball, as the planets have (the mark is drawn over the ball and under the name).
      const provider = modelProvider(info.model);
      if (node.querySelector(':scope > .ag-model-mark')?.dataset.provider !== provider) {
        node.querySelector(':scope > .ag-model-mark')?.remove();
        node.querySelector('.ag-side-sphere').after(modelMarkOf(provider, SIDE_R * .45, 'ag-model-mark'));
      }
      if (!node.querySelector(':scope > .ag-zone-mark')) { const at = svg('g', { class: 'ag-zone-mark', 'aria-hidden': 'true', 'data-zone': 'working' }); at.append(markPlate(SIDE_R * .9), liveGlyph('working', SIDE_R * .9, true)); node.querySelector('.ag-side-sphere').after(at); }
      node.dataset.busy = info.busy ? '1' : '0'; node.dataset.selected = String(selected?.type === 'sidechat'); node.setAttribute('aria-pressed', String(selected?.type === 'sidechat'));
      const reach = (Number(hub.r) || 29) + SIDE_GAP, a = side.angle, in3d = !!(orbit.shown && orbit.view);
      let x = hub.x + reach * Math.cos(a), y = hub.y + reach * Math.sin(a), scale = 1, depth = 1, z = 0, e = 0;
      if (in3d) {
        const o = orbitAim(orbitMoonDir({ axes: SIDE_AXES }, a), orbit.view.turn, orbit.view.elevation);
        e = orbit.k;
        x += (hub.x + o.x * reach - x) * e; y += (hub.y - o.up * reach - y) * e;
        scale = 1 + .25 * o.depth * e; depth = o.depth; z = o.depth * reach / (orbit.figure?.radius || reach) * e;
        node.dataset.plane = [SIDE_AXES[0][1] * SIDE_AXES[1][2] - SIDE_AXES[0][2] * SIDE_AXES[1][1], SIDE_AXES[0][2] * SIDE_AXES[1][0] - SIDE_AXES[0][0] * SIDE_AXES[1][2], SIDE_AXES[0][0] * SIDE_AXES[1][1] - SIDE_AXES[0][1] * SIDE_AXES[1][0]].map(n => n.toFixed(3)).join(',');
      } else delete node.dataset.plane;
      // The layer: over the nodes, or (in 3D, farther than the orchestrator) under them.
      const layer = in3d && depth < 0 ? sideBack : sideLayer;
      if (node.parentNode !== layer) {
        const focused = document.activeElement;
        if (node.isConnected && layer.moveBefore) layer.moveBefore(node, null); else layer.append(node);
        if (focused === node && document.activeElement !== node) node.focus({ preventScroll: true });
      }
      node.dataset.side = depth >= 0 ? 'near' : 'far';
      node.setAttribute('transform', 'translate(' + x.toFixed(2) + ' ' + y.toFixed(2) + ')' + (Math.abs(scale - 1) > .0005 ? ' scale(' + scale.toFixed(4) + ')' : ''));
      // The ball's light: the sun's at rest (and while 2D), the planets' (toward the orchestrator) as the figure rises.
      const [ball, sphere, mix] = ['ag-side-ball', 'ag-side-sphere', 'ag-side-mix'].map(name => node.querySelector('.' + name));
      const lit = in3d && e > 0 && !!sky.defs;
      ball.style.opacity = lit ? (1 - e).toFixed(3) : '';
      sphere.style.display = lit ? '' : 'none'; mix.style.display = lit ? '' : 'none';
      if (lit) {
        const toward = Math.atan2(hub.y - y, hub.x - x) * 180 / Math.PI + 135;
        const paled = info.busy ? 0 : e * Math.min(orbitMix(depth), SIDE_MIX_MAX);
        sphere.setAttribute('transform', 'rotate(' + toward.toFixed(1) + ')'); sphere.style.opacity = (e * (1 - paled)).toFixed(3);
        mix.style.opacity = paled.toFixed(3); // (a small ball paled by depth as a planet is, but it keeps its shading)
      }
      // The ball is drawn over every planet (near) or under every one (far), so that is its depth for the names.
      side.pose = { x, y, scale, z: in3d ? (depth >= 0 ? 1e3 : -1e3) : z };
      sideRun();
    }
    // The question out, the text in the box, the note: what the details' ask box shows.
    function sideBuild() {
      side.el = el('section', 'ag-detail-section ag-side');
      side.box = el('textarea', 'ag-chat-box ag-side-box'); side.box.rows = 2; side.box.spellcheck = false; side.box.dataset.sideBox = '';
      side.box.placeholder = 'Ask the side chat…'; side.box.setAttribute('aria-label', 'Ask the side chat'); side.box.setAttribute('aria-keyshortcuts', 'Enter');
      side.send = el('button', 'ag-text-button ag-btn-primary ag-side-send', 'Send'); side.send.type = 'button'; side.send.dataset.sideSend = '';
      side.count = el('p', 'ag-chat-count ag-side-count'); side.count.setAttribute('aria-live', 'polite');
      side.noteEl = el('p', 'ag-chat-result ag-side-note'); side.noteEl.setAttribute('aria-live', 'polite');
      const row = el('div', 'ag-route-actions'); row.append(side.count, side.send);
      side.el.append(side.box, row, side.noteEl);
      listen(side.box, 'keydown', event => {
        if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
        event.preventDefault(); sideSend();
      });
      listen(side.box, 'input', sidePanel);
      listen(side.send, 'click', () => sideSend());
    }
    sideBuild();
    function sideSay(said, kind) { side.note = said ? { text: said, kind } : null; }
    function sidePanel() {
      const info = sideInfo(), counted = goalCount(side.box.value), blocked = side.sending || !!info?.busy;
      side.send.textContent = side.sending ? 'Asking…' : 'Send';
      if (blocked) side.send.setAttribute('aria-disabled', 'true'); else side.send.removeAttribute('aria-disabled');
      side.el.dataset.state = side.sending ? 'asking' : info?.busy ? 'busy' : 'ready';
      side.count.textContent = counted ? counted.said : ''; if (counted) side.count.dataset.kind = counted.kind; else delete side.count.dataset.kind;
      side.box.rows = clamp(side.box.value.split('\n').length, 2, 8); // (facts put in the box by Ask side chat show whole)
      side.noteEl.textContent = side.note ? side.note.text : ''; if (side.note) side.noteEl.dataset.kind = side.note.kind; else delete side.noteEl.dataset.kind;
    }
    // What the chat adds to the feed until the feed has it: the question out (pending) or the question and its answer.
    function sideExtras(feed) {
      const items = feed ? feed.items : [], last = items[items.length - 1];
      if (side.pending) {
        const text = side.pending.slice(0, CHAT_TEXT);
        return last && last.kind === 'user' && last.text.trim() === text.trim() ? [] : [{ kind: 'user', time: 0, text, cut: side.pending.length > CHAT_TEXT, pending: true }];
      }
      return side.local ? [{ kind: 'user', time: 0, text: side.local.question.slice(0, CHAT_TEXT) }, { kind: 'text', time: 0, text: side.local.answer.slice(0, CHAT_TEXT) }] : [];
    }
    function sideSync() { sidePaint(); sidePanel(); }
    async function sideSend() {
      const info = sideInfo();
      if (!sideAction || !info || side.sending) return;
      const value = side.box.value, question = value.trim();
      if (info.busy) { sideSay('The side chat is busy. Ask again when it has answered.', 'error'); sidePanel(); return; }
      if (!question) { sideSay('Write a question first.', 'error'); sidePanel(); return; }
      if (chars(value) > RUN_GOAL_CHARS) { sideSay(goalCount(value).said, 'error'); sidePanel(); return; }
      side.sending = true; side.pending = question; side.local = null; sideSay('', ''); sidePanel(); chatSync();
      let reply;
      try { reply = await within(sideAction(question), SIDE_WAIT_MS); }
      catch (error) { reply = { ok: false, error: error?.noAnswer ? 'No answer yet. Look in the side chat before you ask again.' : error?.message }; }
      side.sending = false; side.pending = '';
      if (!alive) return;
      if (reply && reply.ok === true) {
        if (side.box.value === value) side.box.value = '';
        side.local = typeof reply.answer === 'string' && reply.answer ? { question, answer: reply.answer } : null; sideSay('', '');
        chatSync(); chatReadAgain();
      } else { sideSay(oneLine(reply?.error) || 'Not answered.', 'error'); chatSync(); }
      sidePanel();
    }
    function renderDetail(force = false) {
      if (!selected || !snapshot) return;
      const graph = snapshot.graph;
      const agent = selected.type === 'agent' ? agentsByName.get(selected.key) : null;
      const steps = agent ? stepsFor(agent) : [];
      const relevant = agent ? flows().filter(f => f.from === agent.name || f.to === agent.name) : [];
      const loop = selected.type === 'loop' ? loops().find(item => item.id === selected.key) : null;
      const workLoop = selected.type === 'work-loop' ? workLoops().find(item => item.agent === selected.key) : null;
      // Do not serialize a whole graph (including unopened step lists) merely
      // to detect refreshes. Only the bounded, visible detail content is built.
      const signature = renderRevision + ':' + selected.type + ':' + selected.key + ':' + highlightedStep;
      if (detailSignature === signature) return;
      // An instruction being edited is never rebuilt under the user's hands; it is rebuilt once they leave it.
      const editing = selected.type === 'flow' ? detailScroll.querySelector('[data-route-text]') : null;
      if (editing && routeEditHeld()) return;
      // Nor a path's goal or name while it has focus (they are redrawn in place when their answer comes).
      const holding = selected.type === 'flow' && detailScroll.contains(document.activeElement) ? document.activeElement.closest('[data-run-goal], [data-route-name]') : null;
      if (!force && holding && routeById(selected.key)) return;
      // Nor is a group's instruction, or a form being filled in (it is rebuilt when its answer comes).
      const teamBox = selected.type === 'agent' ? detailScroll.querySelector('[data-team-text]') : null;
      if (teamBox && teamById(teamBox.dataset.teamText) && (document.activeElement === teamBox || teamBox.value !== teamBox.dataset.saved)) return;
      // Nor an added agent's instruction.
      const ownBox = selected.type === 'agent' ? detailScroll.querySelector('[data-agent-text]') : null;
      if (ownBox && ownBox.dataset.agentText === selected.key && agentsByName.has(selected.key) && (document.activeElement === ownBox || ownBox.value !== ownBox.dataset.saved)) return;
      if (outputHeld()) return; // a step's output being edited
      if (!force && setupFieldHeld()) return; // n10: a limit or a setup name being typed
      if (!force && [...detailScroll.querySelectorAll('[data-model-field], [data-seat-model], [data-seat-prompt]')].some(box => document.activeElement === box || box.value !== box.dataset.saved)) return; // a model being typed
      if (!force && proposalFieldHeld()) return; // n24: a reason for rejecting being typed
      if (!force && lcFieldHeld()) { lcLate = true; return; } // v4: a loop field being typed in
      if (!force && detailScroll.querySelector('[data-form]')?.dataset.form === selected.type + ':' + selected.key) return;
      // Nor the name of an agent being renamed.
      const renaming = selected.type === 'agent' ? detailScroll.querySelector('[data-rename]') : null;
      if (!force && renaming && renaming.dataset.rename === selected.key && agentsByName.has(selected.key) && (document.activeElement === renaming || renaming.value !== selected.key)) return;
      detailSignature = signature;
      chatSync();
      const scroll = detailScroll.scrollTop;
      const focused = document.activeElement;
      const focusedChat = chat.el.contains(focused) || side.el.contains(focused) ? focused : null;
      const focusedStep = detailScroll.contains(focused) ? focused.closest('[data-step]')?.dataset.step : null;
      // A skill control with focus gets it back after the rebuild (the same control of the same skill).
      const focusedSkill = detailScroll.contains(focused) ? SKILL_CONTROLS.find(key => key in focused.dataset) : null, focusedValue = focusedSkill ? focused.dataset[focusedSkill] : null;
      const focusedProposal = detailScroll.contains(focused) ? focused.closest('[data-proposal-control]')?.dataset.proposalControl : '';
      const focusedLoop = detailScroll.contains(focused) && focused.closest?.('[data-loop-control]') ? 'c:' + focused.closest('[data-loop-control]').dataset.loopControl : '';
      const focusedSection = detailScroll.contains(focused) ? headingOf(focused.closest('.ag-detail-section')) : '';
      detailScroll.replaceChildren();
      if (selected.type === 'learning') {
        const learning = snapshot.learning;
        eyebrow.textContent = 'Loop';
        detailScroll.append(el('h2', 'ag-detail-title', 'Learning'));
        if (learning) {
          const line = el('p', 'ag-detail-intro ag-learning-line', learningLine(learning)); line.dataset.due = String(!!learning.due); detailScroll.append(line);
          cells(detailScroll, [['Notes', text(learning.total)], ['New', text(learning.pending)], ['Applied', text(learning.improvements)], ['Runs', text(learning.runs)]]);
          renderHarvestDetail(learning);
          const rate = side => learning.trend?.[side]?.first_pass_rate == null ? '—' : Math.round(learning.trend[side].first_pass_rate * 100) + '%';
          const rounds = side => learning.trend?.[side]?.mean_attempts == null ? '—' : Number(learning.trend[side].mean_attempts).toFixed(1);
          if (learning.trend) cells(section(detailScroll, 'Since the last change'), [['First pass', rate('before') + ' → ' + rate('after')], ['Rounds', rounds('before') + ' → ' + rounds('after')]]);
          const said = learning.notes || [], waiting = said.slice(0, Number(learning.pending) || 0), answered = said.slice(waiting.length);
          const rows = (parent, list) => appendList(parent, list, note => { const row = el('div', 'ag-note-row'); row.append(el('p', 'ag-note', text(note.text)), el('span', 'ag-note-meta', [note.agent, ago(note.time)].filter(Boolean).join(' · '))); row.title = text(note.text); parent.append(row); });
          if (waiting.length) rows(section(detailScroll, 'New'), waiting);
          if (learning.changes?.length) { const applied = section(detailScroll, 'Applied'); appendList(applied, learning.changes, change => { const row = el('div', 'ag-history-row'); row.append(el('span', 'ag-history-when', ago(change.time)), el('span', 'ag-history-what', text(change.summary)), el('span', 'ag-history-note', text(change.file))); applied.append(row); }); }
          if (answered.length) rows(section(detailScroll, 'Answered'), answered);
          if (learning.lessons?.length) section(detailScroll, 'Lessons', learning.lessons);
          renderProposals(); // n24
        } else {
          // The resting ring opens here with nothing in the ledger yet: a calm empty line and the heartbeat's own empty state.
          const line = el('p', 'ag-detail-intro ag-learning-line', 'No notes yet'); line.dataset.due = 'false'; line.dataset.empty = ''; detailScroll.append(line);
          cells(detailScroll, [['Notes', '0'], ['New', '0'], ['Applied', '0'], ['Runs', '0']]);
          renderHarvestDetail(null);
        }
      } else if (selected.type === 'flow') {
        const flow = routeById(selected.key);
        eyebrow.textContent = 'Flow';
        detailScroll.append(el('h2', 'ag-detail-title ag-route-title', flow ? flow.path.join(' → ') : 'Unavailable'));
        if (flow) {
          const named = pathNameSection(flow);
          if (named) detailScroll.append(named);
          const item = el('section', 'ag-detail-section ag-route-detail'), box = el('textarea', 'ag-route-text');
          box.value = flow.text; box.dataset.routeText = flow.id; box.dataset.saved = flow.text; if (flow.rev) box.dataset.rev = text(flow.rev);
          box.rows = 6; box.spellcheck = false; box.setAttribute('aria-label', 'Instruction');
          item.append(el('h3', '', 'Instruction'), box);
          if (flowAction) {
            const actions = el('div', 'ag-route-actions'), state = el('p', 'ag-route-state', 'Saved'), remove = el('button', 'ag-text-button ag-btn-quiet ag-route-remove', 'Remove');
            state.dataset.routeState = 'saved'; state.setAttribute('aria-live', 'polite');
            remove.type = 'button'; remove.dataset.routeRemove = flow.id; remove.setAttribute('aria-label', 'Remove this flow');
            actions.append(state, remove); item.append(actions);
          } else box.readOnly = true;
          detailScroll.append(item);
          const looping = lcSection(flow); // v4: before Run for a flow that can loop, last otherwise
          [looping?.dataset.loopRunnable === 'true' ? looping : null, bkSection(flow), pathRunSection(flow), costSection(flow), commandSection(flow), looping?.dataset.loopRunnable === 'true' ? null : looping].forEach(part => { if (part) detailScroll.append(part); });
        }
      } else if (selected.type === 'new-agent') renderNewAgent();
      else if (selected.type === 'new-skill') renderNewSkill(selected.key);
      else if (selected.type === 'skill') renderSkill(selected.key);
      else if (selected.type === 'telemetry') renderTelemetry();
      else if (selected.type === 'stream') renderStream();
      else if (selected.type === 'edge') renderEdgeDetail();
      else if (selected.type === 'work-loop') {
        eyebrow.textContent = 'Loop';
        detailScroll.append(el('h2', 'ag-detail-title', workLoop ? workLoop.agent : 'Unavailable'));
        if (workLoop) {
          detailScroll.append(el('p', 'ag-detail-intro', named(WORK_LOOP_STATES, workLoop.state) + ' · ' + workLoop.rounds + (workLoop.rounds === 1 ? ' round' : ' rounds')));
          section(detailScroll, 'Agent', workLoop.agent);
          const steps = section(detailScroll, 'Steps in this loop');
          if (!workLoop.nodes.length) steps.append(el('p', '', 'None'));
          appendList(steps, workLoop.nodes, id => {
            const step = stepsById.get(id);
            if (step) stepRow(steps, step); else steps.append(el('p', '', id));
          });
        }
      } else if (selected.type === 'loop') {
        eyebrow.textContent = 'Review';
        detailScroll.append(el('h2', 'ag-detail-title', loop ? loop.worker + ' ↔ ' + loop.evaluator : 'Unavailable'));
        if (loop) {
          detailScroll.append(el('p', 'ag-detail-intro', named(LOOP_STATES, loop.state) + ' · ' + loop.rounds + (loop.rounds === 1 ? ' round' : ' rounds')));
          section(detailScroll, 'Worker', loop.worker);
          section(detailScroll, 'Evaluator', loop.evaluator);
          section(detailScroll, 'Step pairs', loop.pairs, false, pair => pair[0] + ' → ' + pair[1] + ' → ' + pair[0]);
          section(detailScroll, 'Artifacts sent back', loop.artifacts.length ? loop.artifacts : 'None');
          renderEdgeBody(loop.worker, loop.evaluator, 'review', null);
        }
      } else if (selected.type === 'iloop') {
        // An implementer's loop: implement, debug (the same implementer session sent the verifier's findings), verify (the verifier
        // session), up to three rounds; the result goes to the main chat after a PASS. Both sessions' briefs are read on demand.
        const planet = agentsByName.get(selected.key), loop = implLoopOf(selected.key);
        eyebrow.textContent = 'Loop';
        detailScroll.append(el('h2', 'ag-detail-title', planet ? fullName(planet) : 'Unavailable'));
        if (planet && loop) {
          const flow = el('p', 'ag-detail-activity ag-iloop-line', IMPL_STAGES.map(name => name === (loop.stage === 'done' || loop.stage === 'stuck' ? '' : loop.stage) ? '[' + name + ']' : name).join(' → ') + (loop.stage === 'done' ? ' → main chat' : loop.stage === 'stuck' ? ' · stuck' : ''));
          flow.dataset.stage = loop.stage; detailScroll.append(flow);
          detailScroll.append(el('p', 'ag-detail-intro', named(WORK_LOOP_STATES, implRingState(loop)) + ' · ' + (Number(loop.round) || 1) + ((Number(loop.round) || 1) === 1 ? ' round' : ' rounds') + ' · ' + loop.stage + (loop.verdict && loop.stage !== 'done' ? ' · last ' + loop.verdict : '')));
          const both = [loop.implementer, loop.verifier].filter(Boolean), spent = both.reduce((sum, item) => sum + (Number(item.cost) || 0), 0);
          cells(detailScroll, [['Stage', loop.stage], ['Round', text(loop.round)], ['Verdict', loop.verdict || '—'], ['Spent', cost(spent)]]);
          detailScroll.append(el('p', 'ag-detail-intro', [loop.implementer?.agent, loop.implementer?.model, loop.implementer?.effort ? loop.implementer.effort + ' effort' : ''].filter(Boolean).join(' · ')));
          const sessionRow = (parent, session, role) => {
            const row = el('div', 'ag-session');
            row.append(el('div', 'ag-session-title', (session.busy ? '● Active · ' : '') + role + ' · ' + text(session.agent)));
            row.append(el('div', 'ag-session-meta', [text(session.title), cost(session.cost)].filter(Boolean).join(' · ')), el('div', 'ag-session-meta', text(session.id)));
            parent.append(row);
          };
          const sessions = section(detailScroll, 'Sessions');
          sessionRow(sessions, loop.implementer, 'Implementer');
          if (loop.verifier) sessionRow(sessions, loop.verifier, 'Verifier'); else sessions.append(el('p', '', 'No verifier pass yet'));
          instrSection(detailScroll, loop.implementer.id, 'Instructions · implementer');
          if (loop.verifier) instrSection(detailScroll, loop.verifier.id, 'Instructions · verifier');
          if (sessionToOpen(planet)) { const opener = el('button', 'ag-open-session', 'Open session'); opener.type = 'button'; opener.dataset.openSession = planet.name; detailScroll.append(opener); }
        }
      } else if (selected.type === 'sidechat') {
        eyebrow.textContent = 'Side chat';
        detailScroll.append(el('h2', 'ag-detail-title', 'side chat'));
        const info = sideInfo();
        if (!info) detailScroll.append(el('p', 'ag-detail-intro', 'Unavailable'));
        else {
          detailScroll.append(el('p', 'ag-detail-intro ag-side-about', 'Reads the main chat and task graph and answers only you. It changes nothing.'));
          const line = [info.model, info.spent === null ? '' : sideSpend(info.spent)].filter(Boolean).join(' · ');
          if (line) detailScroll.append(el('p', 'ag-detail-activity ag-side-model', line));
          instrSection(detailScroll, info.session || '', 'Instructions', true);
          detailScroll.append(chat.el);
          if (sideAction) { sidePanel(); detailScroll.append(side.el); }
        }
      } else if (selected.type === 'agent') {
        eyebrow.textContent = 'Agent';
        if (!agent) { detailScroll.append(el('h2', 'ag-detail-title', 'Unavailable')); return; }
        detailScroll.append(el('h2', 'ag-detail-title', fullName(agent)));
        const planet = typeof agent.role === 'string' && agent.role !== '', planetLoop = planet ? implLoopOf(agent.name) : null;
        const recent = liveOf(agent), words = agent.busy ? liveNow(recent) : '';
        if (words) {
          // "Now: reading a file · 3 s ago", then what it is working on (its cleaned target) on a line of its own, dim and cut short.
          const ago = liveAgo(agent.activity.time, snapshot?.generated), line = el('p', 'ag-detail-activity ag-detail-now', 'Now: ' + words + (ago ? ' · ' + ago : ''));
          line.dataset.kind = text(agent.activity.kind); line.dataset.zone = recent.zone; detailScroll.append(line);
          if (recent.target) { detailScroll.append(el('p', 'ag-detail-target', recent.target)); }
        } else if (agent.busy) {
          const doing = activityLine(agent);
          if (doing) { const line = el('p', 'ag-detail-activity', doing); line.dataset.kind = text(agent.activity.kind); detailScroll.append(line); }
        }
        if (recent && recent.recent.length) detailScroll.append(liveList(recent));
        if (agent.about) detailScroll.append(el('p', 'ag-detail-about', text(agent.about)));
        detailScroll.append(el('p', 'ag-detail-intro', (planet ? agent.role + ' · ' : '') + (agent.model || '—')));
        if (planetLoop) detailScroll.append(el('p', 'ag-detail-activity ag-iloop-line', 'Loop: ' + implLoopLine(planetLoop) + ' · implement → debug → verify'));
        const badges = el('div', 'ag-detail-badges');
        badges.append(el('span', 'ag-badge', agent.busy ? agent.busy + ' active' : 'Idle'));
        if (agent.effort) badges.append(el('span', 'ag-badge', agent.effort + ' effort'));
        if (agent.pool) badges.append(el('span', 'ag-badge', 'Pool of ' + agent.pool));
        detailScroll.append(badges);
        { const ask = askSideButton('agent', agent.name); if (ask) { const line = el('div', 'ag-ask-row'); line.append(ask); detailScroll.append(line); } }
        // The red dot on its circle (and the "! N" above the graph): what it means for this agent.
        const trouble = attentionAgents().get(agent.name);
        if (trouble) { const line = el('p', 'ag-agent-note ag-attention-note', 'Needs attention: ' + trouble + '.'); line.title = 'The red dot on its circle, counted in the “! N” above the graph.'; line.dataset.kind = 'error'; detailScroll.append(line); }
        // Group and council first, right under the header: who leads whom is what a person comes here to change.
        if (!planet) teamSection(agent);
        const children = snapshot.agents.filter(a => a.parent === agent.name);
        if (children.length || agent.parent) {
          const family = section(detailScroll, agent.parent ? 'Council lead' : 'Council seats'); family.classList.add('ag-group-block');
          const seatSetup = agent.parent ? null : setupOf(), tray = el('div', 'ag-chip-row');
          family.append(tray);
          appendList(tray, agent.parent ? snapshot.agents.filter(a => a.name === agent.parent) : children, a => {
            const link = el('button', 'ag-family-link', a.name); link.type = 'button'; link.dataset.flowPeer = a.name; tray.append(link);
            // A seat of the council shows its model beside its name.
            const seat = seatSetup && isSeatAgent(a) ? seatOf(seatSetup, a.name) : null;
            if (seat && seat.model) { const label = shortModelLabel(seat.model) || seat.model; link.title = seat.model; link.append(el('span', 'ag-family-model', label)); }
          });
          if (!agent.parent && children.some(isSeatAgent)) seatAddBlock(family);
        }
        if (!planet) { modelSection(agent); seatRemoveSection(agent); }
        stats(detailScroll, usageOf(agent.sessions));
        instrSection(detailScroll, chatTarget()?.session?.id || '', 'Instructions', true);
        detailScroll.append(chat.el);
        if (sessionToOpen(agent)) { const opener = el('button', 'ag-open-session', 'Open session'); opener.type = 'button'; opener.dataset.openSession = agent.name; detailScroll.append(opener); }
        if (!planet) { agentActions(agent); agentTextSection(agent); skillSection(agent); mcpSection(agent); }
        const record = !planet && snapshot.learning?.agents && Object.hasOwn(snapshot.learning.agents, agent.name) ? snapshot.learning.agents[agent.name] : null;
        if (record) {
          const past = section(detailScroll, 'Track record');
          cells(past, [['Steps', text(record.steps)], ['First pass', record.first_pass_rate == null ? '—' : Math.round(record.first_pass_rate * 100) + '%'], ['Rounds', record.mean_attempts == null ? '—' : Number(record.mean_attempts).toFixed(1)]]);
        }
        flowSection(agent, true, relevant); flowSection(agent, false, relevant);
        const work = section(detailScroll, 'Steps in this run' + (steps.length ? ' · ' + steps.length : ''));
        if (!steps.length) work.append(el('p', '', 'None'));
        appendList(work, steps, step => stepRow(work, step));
        outputsSection(agent); // a step's output
        const own = new Set(steps.map(step => step.id)), happened = (graph?.events || []).filter(event => own.has(event.node)).slice(-12).reverse();
        if (happened.length) {
          const history = section(detailScroll, 'History');
          happened.forEach(event => { const row = el('div', 'ag-history-row'); row.append(el('span', 'ag-history-when', ago(event.time)), el('span', 'ag-history-what', event.node + ' ' + event.event), el('span', 'ag-history-note', text(event.note))); row.title = text(event.note); history.append(row); });
        }
        const said = (snapshot.learning?.notes || []).filter(note => note.agent === agent.name).slice(0, 5);
        if (said.length) notes(section(detailScroll, 'From you'), said);
        const sessions = section(detailScroll, 'Sessions · ' + agent.sessions.length);
        if (!agent.sessions.length) sessions.append(el('p', '', 'None'));
        appendList(sessions, agent.sessions, session => {
          const row = el('div', 'ag-session');
          row.dataset.session = session.id;
          if (pickedSession && pickedSession.agent === agent.name && pickedSession.id === session.id) row.dataset.picked = 'true';
          row.append(el('div', 'ag-session-title', (session.busy ? '● Active · ' : '') + session.title));
          row.append(el('div', 'ag-session-meta', [session.model, session.effort ? session.effort + ' effort' : '', cost(session.cost), amount(session.tokens_in) + '↑ ' + amount(session.tokens_out) + '↓', session.context ? 'ctx ' + amount(session.context) : ''].filter(Boolean).join(' · ')));
          row.append(el('div', 'ag-session-meta', session.id)); sessions.append(row);
        });
      } else {
        renderRunDetail(graph);
      }
      detailScroll.scrollTop = scroll;
      if (side.el.isConnected && focusedChat && side.el.contains(focusedChat) && document.activeElement !== focusedChat) focusedChat.focus({ preventScroll: true });
      if (chat.el.isConnected) { chatScroll(); if (focusedChat?.isConnected && document.activeElement !== focusedChat) focusedChat.focus({ preventScroll: true }); }
      { const wanted = lcWanted || focusedLoop; lcWanted = ''; if (wanted) Array.from(detailScroll.querySelectorAll('[data-loop-control], [data-loop-field]')).find(item => (item.dataset.loopControl ? 'c:' + item.dataset.loopControl : 'f:' + item.dataset.loopField) === wanted)?.focus({ preventScroll: true }); }
      { const wanted = proposalWanted || focusedProposal; proposalWanted = ''; if (wanted) Array.from(detailScroll.querySelectorAll('[data-proposal-control]')).find(item => item.dataset.proposalControl === wanted)?.focus({ preventScroll: true }); }
      if (focusedStep) Array.from(detailScroll.querySelectorAll('[data-step]')).find(row => row.dataset.step === focusedStep)?.querySelector('summary').focus({ preventScroll: true });
      if (focusedSkill && !detailScroll.contains(document.activeElement)) Array.from(detailScroll.querySelectorAll('button, textarea')).find(item => item.dataset[focusedSkill] === focusedValue)?.focus({ preventScroll: true });
      // Its control gone (a skill deleted, a row taken away): the first control of the same section.
      if (focusedSection && !detailScroll.contains(document.activeElement)) Array.from(detailScroll.querySelectorAll('.ag-detail-section')).find(item => headingOf(item) === focusedSection)?.querySelector('button:not([disabled]), summary')?.focus({ preventScroll: true });
      keepFocus();
    }

    function stagePoint(clientX, clientY) {
      const rect = viewport.getBoundingClientRect();
      return { x: (clientX - rect.left - camera.x) / camera.scale, y: (clientY - rect.top - camera.y) / camera.scale };
    }
    function agentAt(clientX, clientY) {
      const point = stagePoint(clientX, clientY);
      let found = '', best = Infinity;
      visibleAgents.forEach(agent => {
        const p = positions.get(agent.name);
        if (!p || !nodes.has(agent.name)) return;
        const distance = Math.hypot(point.x - p.x, point.y - p.y);
        if (distance <= p.r + 8 && distance < best) { best = distance; found = agent.name; }
      });
      return found;
    }
    function showWire(from, x, y) {
      const p = positions.get(from);
      if (!p) { wire.style.display = 'none'; return; }
      [['x1', p.x], ['y1', p.y], ['x2', x], ['y2', y]].forEach(([key, value]) => wire.setAttribute(key, value));
      wire.style.display = '';
    }
    // Only a valid next step is highlighted under the pointer: any agent but the newest step (a seat stands for its council).
    function aim(name) {
      const step = name && trail.length && !trailPending ? standIn(name) : '';
      const next = step && step !== trail.at(-1) ? step : '';
      if (next === hovered) return;
      const old = nodes.get(hovered);
      if (old) delete old.dataset.target;
      hovered = next;
      if (hovered && nodes.get(hovered)) nodes.get(hovered).dataset.target = 'true';
    }
    function setTitle(name) {
      const title = nodes.get(name)?.querySelector(':scope > title');
      if (title) title.textContent = flowErrors.get(name) || name;
    }
    function markArmed() {
      nodes.forEach((node, key) => { node.dataset.armed = String(!trailPending && trail.at(-1) === key); node.dataset.trail = String(trail.includes(key)); node.dataset.pendingEnd = String(trailPending && trail.at(-1) === key); });
      highlight();
    }
    function announce() {
      // In 3D (and either morph) nothing is drawn, so the line offers no step: it says what is picked and what 3D does.
      trailStatus.textContent = !trail.length ? '' : trailPending ? 'Adding the flow ' + trail.join(' → ')
        : orbit.shown ? (trail.length === 1 ? trail[0] + ' picked. Enter or i opens its details, Escape lets go.' : 'Flow so far: ' + trail.join(' → ') + ', kept for 2D. Escape lets it go.')
        : trail.length > 1 && isHubAgent(trail.at(-1)) ? 'Flow so far: ' + trail.join(' → ') + '. ' + trail.at(-1) + ' ends it: Enter or a click on it adds the flow, Backspace removes the last step, Escape cancels.'
        : 'Flow so far: ' + trail.join(' → ') + '. Click or press Enter on another agent to add a step; Enter on ' + trail.at(-1) + ' finishes, Backspace removes the last step, Escape cancels. With one agent, a double-click or l adds its loop on itself.';
      if (trail.length) root.dataset.agTrail = trail.join(' '); else delete root.dataset.agTrail;
    }
    function trailChanged() {
      const last = trail.at(-1), p = last && positions.get(last);
      if (p && !trailPending) showWire(last, p.x, p.y); else wire.style.display = 'none';
      aim(''); updateTrail(); markArmed(); announce();
    }
    function startTrail(name) {
      const step = standIn(name);
      if (!step || trailPending) return;
      loneCancel = '';
      trail = [step]; flowErrors.delete(step); setTitle(step); if (agentNotes.get(step)?.[0]?.kind === 'error') agentNotes.delete(step); trailChanged();
    }
    function dropTrail() { if (trailPending) return; trail = []; trailChanged(); }
    function backStep() { if (trailPending) return; trail.pop(); trailChanged(); }
    function addStep(name) {
      const step = standIn(name);
      if (!step || trailPending || !trail.length) return;
      // A second click on a lone armed agent cancels it; a double-click there then makes its loop on itself.
      if (step === trail.at(-1)) { loneCancel = trail.length === 1 ? step : ''; finishTrail(); return; }
      // The hub can only end a path: once it is the newest step, only finishing it, Backspace or Escape is left.
      if (trail.length > 1 && isHubAgent(trail.at(-1))) { refuseFlow(step, trail.at(-1) + ' ends this flow: press Enter or click it again to add the flow', false); return; }
      trail.push(step); trailChanged();
    }
    // A double-click (or `l`) on an agent with no path pending: its loop on itself, added once; if it has one,
    // that flow is selected instead. It is never removed or doubled this way.
    function loopOnItself(name) {
      const step = standIn(name);
      if (!flowAction || !step || trailPending) return;
      loneCancel = '';
      const own = routes().find(flow => isSelfLoop(flow.path) && flow.path[0] === step);
      if (own) { if (trail.length) dropTrail(); select('flow', own.id, routeViews.get(own.id)?.group); return; }
      addFlow([step, step]);
    }
    function cancelPress() { press = null; }
    // Escape during a drag: the agent goes back to where it was, the canvas back to where it was, and nothing else.
    function cancelDrag() {
      if (press?.moved) {
        const current = press; press = null;
        applyMoves(layoutKey(), current.before, false);
        if (arrangement === 'compact') { clampPan(); transform(); }
      } else if (drag?.moved) {
        camera.x = drag.x; camera.y = drag.y; clampPan(); transform(); drag = null;
      } else return false;
      viewport.dataset.dragging = 'false'; swallowClick = true; lastClick = null; cleanPresses = 0;
      if (trail.length && !trailPending) trailChanged();
      return true;
    }
    function clearHold() { if (hold?.timer) { clearTimeout(hold.timer); timers.delete(hold.timer); } hold = null; }
    // The learning ring under the pointer. The resting ring (no notes yet) is a thin band that gives way to a flow, loop or group line there.
    function learningRingHit(event) {
      const ring = event.target.closest?.('[data-learning]');
      if (!ring) return null;
      if (ring.closest('[data-agent]')?.dataset.outer === 'rest' && event.clientX !== undefined) { const line = lineAt(event.clientX, event.clientY, null); if (line && !line.matches('[data-edge-link]')) return null; }
      return ring;
    }
    // What a right-click, a long press or `i` opens: a node (the hub's learning ring opens learning), a drawn flow,
    // a review loop or a work loop. Anything else (empty canvas, the controls) is not a target.
    function infoTarget(element) {
      if (!element?.closest || !viewport.contains(element)) return null;
      if (element.closest('[data-learning]')) return { type: 'learning', key: '', origin: element.closest('[data-learning]') };
      // An implementer's loop ring opens the loop's details; the planet itself, the agent's.
      const iring = element.closest('[data-iloop-ring]');
      if (iring && loopLayer.contains(iring) && agentsByName.has(iring.dataset.iloopRing) && implLoopOf(iring.dataset.iloopRing)) return { type: 'iloop', key: iring.dataset.iloopRing, origin: iring };
      const node = element.closest('[data-agent]');
      if (node && nodeLayer.contains(node)) return { type: 'agent', key: node.dataset.agent, origin: node };
      // (a senate seat stands for its seat agent)
      const seat = element.closest('[data-seat-agent]');
      if (seat && senateLayer.contains(seat) && agentsByName.has(seat.dataset.seatAgent)) return { type: 'agent', key: seat.dataset.seatAgent, origin: nodes.get(seat.dataset.seatAgent) || seat };
      const moon = element.closest('[data-sidechat]');
      if (moon && (sideLayer.contains(moon) || sideBack.contains(moon))) return { type: 'sidechat', key: '', origin: moon };
      const route = element.closest('[data-route]');
      if (route) return { type: 'flow', key: route.dataset.route, origin: route };
      const member = element.closest('[data-team-line]');
      if (member) return { type: 'team-line', key: member.dataset.teamLine, origin: member };
      const link = element.closest('[data-edge-link]');
      if (link && edgeHitLayer.contains(link) && lines.has(link.dataset.edgeLink)) return { type: 'edge', key: link.dataset.edgeLink, origin: link };
      const work = element.closest('[data-work-loop-id]');
      if (work) return { type: 'work-loop', key: work.dataset.workLoopId, origin: work };
      const loop = element.closest('[data-loop-id]');
      if (loop) return { type: 'loop', key: loop.dataset.loopId, origin: loop };
      return null;
    }
    // The line under the pointer. Every flow, loop and group line has a band LINE_BAND screen px wide that takes the
    // click, the right-click and the hover; where bands overlap, the line nearest the pointer wins. Returns the
    // line's group (a flow, a group line, a review or work loop) or null.
    const LINE_OWNER = '[data-route], [data-team-line], [data-loop-id], [data-work-loop-id], [data-edge-link]';
    function lineAt(clientX, clientY, fallback) {
      const owners = new Map(), links = new Map();
      let ringOver = false;
      (document.elementsFromPoint?.(clientX, clientY) || []).forEach(element => {
        if (!element.matches?.('.ag-route-hit, .ag-team-hit, .ag-line-hit, .ag-edge-link-hit') || !viewport.contains(element)) return;
        if (element.closest('[data-iloop-ring]')) ringOver = true; // an implementer's loop ring keeps its own clicks
        const owner = element.closest(LINE_OWNER);
        if (owner) (owner.matches('[data-edge-link]') ? links : owners).set(element, owner);
      });
      // An edge's band (pack v4) only answers where no flow, loop or group line is under the pointer: those lines keep their clicks.
      if (!owners.size && links.size && !ringOver) links.forEach((owner, element) => owners.set(element, owner));
      if (!owners.size) { const owner = fallback?.closest?.(LINE_OWNER); return owner && !fallback.closest('[data-agent]') ? owner : null; }
      let best = null, least = Infinity;
      owners.forEach((owner, element) => {
        const distance = distanceTo(element, clientX, clientY);
        if (distance < least) { least = distance; best = owner; }
      });
      return best;
    }
    function distanceTo(element, clientX, clientY) {
      const matrix = element.getScreenCTM();
      if (!matrix) return Infinity;
      let least = Infinity;
      if (element.tagName.toLowerCase() === 'line') {
        const a = new DOMPoint(+element.getAttribute('x1'), +element.getAttribute('y1')).matrixTransform(matrix), b = new DOMPoint(+element.getAttribute('x2'), +element.getAttribute('y2')).matrixTransform(matrix);
        const dx = b.x - a.x, dy = b.y - a.y, t = clamp(((clientX - a.x) * dx + (clientY - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
        return Math.hypot(a.x + dx * t - clientX, a.y + dy * t - clientY);
      }
      const length = element.getTotalLength?.() || 0, count = Math.max(8, Math.min(120, Math.ceil(length * (matrix.a || 1) / 3)));
      const gap = at => { const q = element.getPointAtLength(clamp(at, 0, length)).matrixTransform(matrix); return Math.hypot(q.x - clientX, q.y - clientY); };
      let near = 0;
      for (let i = 0; i <= count; i++) { const d = gap(length * i / count); if (d < least) { least = d; near = length * i / count; } }
      // Then to a fraction of a px round the nearest sample, so where two lines run a few px apart (rings that meet at an
      // agent) the nearer one wins (n114).
      for (let span = length / count; span > .05; span /= 2) for (const at of [near - span / 2, near + span / 2]) { const d = gap(at); if (d < least) { least = d; near = at; } }
      return least;
    }
    // Hovering any part of a line marks the whole of it (a flow's every step) and fades the others; only while the
    // pointer is there.
    let hoverLine = null;
    function hoverOn(owner) {
      if (owner === hoverLine) return;
      if (hoverLine) delete hoverLine.dataset.hover;
      hoverLine = owner && owner.isConnected ? owner : null;
      if (hoverLine) hoverLine.dataset.hover = 'true';
      // (an edge's own band only lights that edge: it does not dim every flow, loop and group line)
      stage.dataset.hovering = String(!!hoverLine && !hoverLine.matches('[data-edge-link]'));
    }
    // Opening details touches nothing else: a pending path stays pending.
    function openInfo(target) {
      if (target.type === 'agent') activateAgent(target.key, target.origin);
      else if (target.type === 'team-line') { const view = teamLines.get(target.key); if (view) select('agent', view.team.lead, target.origin); }
      else select(target.type, target.key, target.origin);
    }
    function pickFlow(id) { if (pickedFlow === id && !pickedMember) return; pickedFlow = id; pickedMember = ''; highlight(); }
    function pickMember(key) { if (pickedMember === key && !pickedFlow) return; pickedMember = key; pickedFlow = ''; highlight(); }
    // What Delete is about, one target per press: the focused node, flow, group line or loop; else the picked flow
    // or group line; else the lone armed agent (a path of exactly one step); else what the open details show (a flow
    // or an agent). Backspace asks the same question but never deletes an agent (see the keydown handler).
    function deleteTarget(element) {
      const focused = infoTarget(element);
      if (focused) return focused;
      if (pickedFlow && routeById(pickedFlow)) return { type: 'flow', key: pickedFlow };
      if (pickedMember && teamLines.has(pickedMember)) return { type: 'team-line', key: pickedMember };
      if (trail.length === 1 && !trailPending) return { type: 'agent', key: trail[0] };
      if (selected?.type === 'flow' && routeById(selected.key)) return { type: 'flow', key: selected.key };
      if (selected?.type === 'agent' && shownAgents.has(selected.key)) return { type: 'agent', key: selected.key };
      return null;
    }
    // How each kind of target is deleted, or null when it cannot be: a drawn flow or loop on itself (actions.flow),
    // an agent the roster lets go (actions.roster; never the orchestrator, the council or a seat), a member's line
    // in a group (actions.team). The hub's and council's lines and everything from a live task graph are not the
    // user's data.
    function deleter(target) {
      switch (target?.type) {
        case 'flow': return flowAction && routeById(target.key) ? () => removeFlow(target.key) : null;
        case 'agent': return removableOf(target.key).ok ? () => removeAgent(target.key) : null;
        case 'team-line': return teamAction && teamLines.has(target.key) ? () => removeMember(target.key) : null;
        default: return null; // a review or work loop, the learning ring
      }
    }
    function infoKey(event) { return (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey) || (event.key.toLowerCase() === 'i' && !event.shiftKey)) && !event.ctrlKey && !event.metaKey && !event.altKey; }
    function message(error, fallback) { if (error?.noAnswer === true) return NO_ANSWER_SAID; if (isStale(error)) return error.unloaded === true ? STALE_UNLOADED : STALE_SAID; return plainWords(text(error && typeof error === 'object' && 'message' in error ? error.message : error).replace(/\s+/g, ' ').trim()) || fallback; }
    // Back-end reasons that speak of its files and fields, said in the user's terms (anything else is shown as it is).
    const PLAIN = [
      [/^unknown agent ([^:\s]+): there is no \S+\.md in the structure folder\.?$/i, (all, name) => name + ' is one of OpenCode\'s own agents, not one of this toolkit\'s, so it cannot be on a path or in a group.'],
      [/^description is required \(or start from a template or a copy of an agent\)\.?$/i, () => 'A blank agent needs a description here: start from the verifier or from a copy of an agent instead.'],
      [/^'?([a-z][a-z0-9_-]*)'? (?:is already an agent file in the agents folder|already has a file in the structure folder)\b.*$/i, (all, name) => 'There is already an agent called ' + name + '.'],
      [/^model is required \(expected provider\/model\)\.?$/i, () => 'Choose a model for the new agent.'],
    ];
    function plainWords(said) { const found = PLAIN.find(([pattern]) => pattern.test(said)); return found ? said.replace(found[0], found[1]) : said; }
    // A refused change: the agent shakes once (its red ring goes with the shake), and the reason is a line in its
    // details (opened with `show`), announced in the live region and kept as the agent's tooltip.
    function refuseFlow(name, error, show = true) {
      if (!name) return;
      const said = message(error, 'The flow could not be changed');
      flowErrors.set(name, said); setTitle(name);
      const node = nodes.get(name);
      if (node) { node.dataset.shake = 'true'; later(() => { delete node.dataset.shake; }, 400); }
      announceLine(said);
      if (!show) noteInStatus(said);
      if (!show || !agentsByName.has(name)) return;
      setNotes(name, 'error', said);
      if (selected?.type === 'agent' && selected.key === name) forceDetail(); else select('agent', name, node);
    }
    let statusNoteTimer = 0;
    const STATUS_NOTE_MS = 6000;
    function noteInStatus(said) {
      statusNote.textContent = said; statusNote.hidden = !said;
      const mine = ++statusNoteTimer;
      later(() => { if (mine === statusNoteTimer) { statusNote.hidden = true; statusNote.textContent = ''; } }, STATUS_NOTE_MS);
    }
    // Ask the host for a change; `before` runs on its answer, before the next snapshot is drawn.
    function askFlow(request, before) {
      busyFlows++;
      return call(flowAction, request).then(async result => {
        const reply = result && typeof result === 'object' ? result : {};
        if (!alive) return reply;
        if (before) before(reply);
        if (pending) await pending; // a snapshot asked for before the change may not show it
        await refresh();
        return reply;
      }).finally(() => { busyFlows--; });
    }
    function remember(entry) { if (!entry) return; flowHistory.push(entry); if (flowHistory.length > UNDO_STEPS) flowHistory.shift(); }
    function finishTrail() {
      if (trailPending) return; // the same path is never asked for twice
      const path = trail.slice();
      if (path.length < 2) { dropTrail(); return; }
      addFlow(path);
    }
    function addFlow(path) {
      if (trailPending) return;
      trail = path.slice(); trailPending = true; trailChanged();
      askFlow({ op: 'add', path }, reply => {
        if (reply.flow?.id) freshRoutes.add(reply.flow.id);
      }).then(reply => {
        if (!alive) return;
        // The pending path gives way to the flow in the same frame the flow is drawn: no gap between them.
        trailPending = false; trail = []; trailChanged();
        const flow = reply.flow;
        if (flow?.id) {
          remember({ op: 'add', id: flow.id, path: flow.path || path, text: flow.text, rev: replyRev('flow', null, reply) });
          if (routeById(flow.id)) {
            // A flow just made opens its details with the instruction box focused and its made-up text selected:
            // typing replaces it, and Escape or a click away keeps it.
            select('flow', flow.id, routeViews.get(flow.id)?.group);
            const box = [...detailScroll.querySelectorAll('[data-route-text]')].find(item => item.dataset.routeText === flow.id);
            if (box && !box.readOnly) { box.focus({ preventScroll: true }); box.select(); }
          }
        }
      }, error => {
        if (!alive) return;
        trailPending = false; trail = []; trailChanged();
        // The first agent keeps the reason as its tooltip too (the newest shakes and shows it in its details).
        if (path[0] && path[0] !== path.at(-1) && agentsByName.has(path[0])) { flowErrors.set(path[0], message(error, 'The flow could not be changed')); setTitle(path[0]); }
        refuseFlow(path.at(-1), error);
      });
    }
    function setRouteState(kind, said) {
      const state = detailScroll.querySelector('[data-route-state]');
      if (!state) return;
      state.dataset.routeState = kind;
      // Typing saves by itself after a short pause, so the box never asks the user to do anything.
      state.textContent = said || { saved: 'Saved', unsaved: 'Saving', saving: 'Saving' }[kind];
      state.title = state.textContent;
    }
    // The instruction's limit counts characters (code points), as the command does, not UTF-16 units.
    function overLimit(value) { const length = [...value].length; return length > FLOW_TEXT_CHARS ? 'Too long: ' + length + ' of ' + FLOW_TEXT_CHARS + ' characters' : ''; }
    function saveRouteText(box, explicit = false) {
      if (!flowAction) return;
      const id = box.dataset.routeText;
      saveTyped(box, explicit, {
        key: 'flow:' + id, selector: '[data-route-text="' + CSS.escape(id) + '"]', state: setRouteState, limit: overLimit, shown: () => revOf('flow', id),
        send: (value, rev, answered) => askFlow(withRev({ op: 'text', id, text: value }, rev), answered),
        // A blank text comes back as the one made from the path.
        savedOf: (reply, value) => typeof reply.flow?.text === 'string' ? reply.flow.text : value, revOf: reply => replyRev('flow', null, reply),
        latest: () => ({ text: routeById(id)?.text, rev: revOf('flow', id) }),
        step: (before, after, rev) => ({ op: 'text', id, before, after, rev })
      });
    }
    // One instruction box's save (a path's, a group's, an added agent's), with the rules every one of them keeps:
    // one save at a time per box, one asked for meanwhile going after it so a newer edit is never dropped; each save
    // expects the rev the box was drawn with (or its last save's); one undo step per editing session (from focus in to
    // leaving the box), not one per pause. Refused as stale, the typing stays, nothing queued goes, the box's saved
    // text becomes the latest and auto-save stops for it: the user saves it (leaving the box, Ctrl/Cmd+Enter), and
    // that save expects the latest and undoes back to it.
    const textSessions = new Map();
    function saveTyped(box, explicit, spec) {
      if (box.readOnly) return;
      if (box.dataset.manual === 'true') { if (!(explicit && box.isConnected)) return; delete box.dataset.manual; }
      if (box.dataset.saving === 'true') { box.dataset.queued = 'true'; if (explicit) box.dataset.queuedExplicit = 'true'; return; }
      const before = box.dataset.saved, value = box.value;
      if (value === before) return;
      const long = spec.limit ? spec.limit(value) : '';
      if (long) { spec.state('error', long); return; }
      const next = () => {
        if (box.dataset.queued !== 'true') return;
        const again = box.dataset.queuedExplicit === 'true';
        delete box.dataset.queued; delete box.dataset.queuedExplicit;
        if (alive && box.isConnected && box.value !== box.dataset.saved) saveTyped(box, again, spec);
      };
      box.dataset.saving = 'true'; spec.state('saving');
      spec.send(value, box.dataset.rev || spec.shown(), reply => {
        box.dataset.saved = spec.savedOf(reply, value);
        if (box.value === value) box.value = box.dataset.saved;
        box.dataset.rev = spec.revOf(reply);
      }).then(() => {
        box.dataset.saving = 'false';
        if (!alive) return;
        // The next save expects what this one wrote (the reply's rev, else the snapshot that followed it).
        const rev = spec.shown(); if (rev && !box.dataset.rev) box.dataset.rev = rev;
        const open = textSessions.get(spec.key);
        if (open && flowHistory.at(-1) === open) Object.assign(open, { after: box.dataset.saved, rev: box.dataset.rev });
        else { const step = spec.step(before, box.dataset.saved, box.dataset.rev); remember(step); textSessions.set(spec.key, step); }
        // A save the user asked for (Ctrl/Cmd+Enter, leaving the box) closes the step: what comes after is a new one.
        if (explicit) textSessions.delete(spec.key);
        spec.state(box.value === box.dataset.saved ? 'saved' : 'unsaved');
        next();
      }, async error => {
        box.dataset.saving = 'false';
        if (!alive) return;
        if (isStale(error)) {
          delete box.dataset.queued; delete box.dataset.queuedExplicit; textSessions.delete(spec.key);
          const field = keepTyped(box, spec.selector, value, spec.shown()) || box;
          field.dataset.manual = 'true'; spec.state('error', message(error, 'Not saved'));
          const latest = await Promise.resolve(spec.latest()).catch(() => null);
          if (!alive || !latest) return;
          if (typeof latest.text === 'string') field.dataset.saved = latest.text;
          if (latest.rev) field.dataset.rev = latest.rev;
          return;
        }
        if (keepsTyping(error)) keepTyped(box, spec.selector, value, spec.shown());
        spec.state('error', message(error, 'Not saved'));
        next();
      });
    }
    // ---- A path's name, run, cost and command (contract n96 r1; the user's word for a flow is path) ----
    function chars(value) { return [...value].length; }
    function pathLine(cls, said, kind) {
      const line = el('p', cls, said);
      if (kind) line.dataset.kind = kind;
      if (kind === 'error') { line.classList.add('ag-form-error'); line.setAttribute('role', 'alert'); }
      return line;
    }
    // Name: a field saved with Enter or on leaving it ({ op: "name" }; empty clears it), undoable.
    function pathNameSection(flow) {
      const name = text(flow.name || '');
      if (!flowAction && !name) return null;
      const item = el('section', 'ag-detail-section ag-path-name'), field = el('input', 'ag-input');
      field.type = 'text'; field.value = name; field.dataset.routeName = flow.id; field.dataset.saved = name; if (flow.rev) field.dataset.rev = text(flow.rev);
      field.spellcheck = false; field.autocomplete = 'off'; field.setAttribute('aria-label', 'Name of this path');
      if (!flowAction) field.readOnly = true; else field.setAttribute('aria-keyshortcuts', 'Enter Escape');
      item.append(el('h3', '', 'Name'), field);
      const error = pathErrors.get('name:' + flow.id);
      if (error) item.append(pathLine('ag-path-name-error', error, 'error'));
      return item;
    }
    function saveName(field) {
      if (!flowAction || field.readOnly || field.dataset.saving === 'true') return;
      const id = field.dataset.routeName, before = field.dataset.saved, value = field.value.trim();
      if (value === before) { field.value = before; return; }
      field.dataset.saving = 'true';
      let rev = '';
      askFlow(withRev({ op: 'name', id, name: value }, field.dataset.rev || revOf('flow', id)), reply => {
        field.dataset.saved = typeof reply.flow?.name === 'string' ? reply.flow.name : value;
        rev = replyRev('flow', null, reply);
      }).then(() => {
        field.dataset.saving = 'false';
        pathErrors.delete('name:' + id);
        remember({ op: 'name', id, before, after: field.dataset.saved, rev });
        announceLine(field.dataset.saved ? 'Named ' + field.dataset.saved + '.' : 'Name cleared.');
        redrawPath(id, '[data-route-name]');
      }, error => {
        field.dataset.saving = 'false';
        // Refused like any other change: the reason as the field's error line and in the live region; the typed name stays.
        const said = message(error, 'The name was not changed');
        pathErrors.set('name:' + id, said); announceLine(said);
        const shown = keepsTyping(error) ? keepTyped(field, '[data-route-name="' + CSS.escape(id) + '"]', value, revOf('flow', id)) || field : field;
        const item = shown.closest('.ag-path-name');
        item?.querySelector('.ag-path-name-error')?.remove();
        item?.append(pathLine('ag-path-name-error', said, 'error'));
      });
    }
    // Rebuild the open path's details, keeping focus on the control that had it.
    function redrawPath(id, keep, held) {
      if (!alive || selected?.type !== 'flow' || selected.key !== id) return;
      const had = held || (keep && detailScroll.contains(document.activeElement) && document.activeElement.matches(keep));
      forceDetail();
      if (had) detailScroll.querySelector(keep)?.focus({ preventScroll: true });
    }
    // Run: a goal (required, at most 4,000 characters) and Run (actions.run) or Copy run message ({ op: "prompt" }).
    function canRun() { return !!(runAction || flowAction); }
    function goalCount(value) {
      const length = chars(value);
      if (length > RUN_GOAL_CHARS) return { kind: 'error', said: 'Too long: ' + length.toLocaleString('en-US') + ' of ' + RUN_GOAL_CHARS.toLocaleString('en-US') + ' characters' };
      if (length >= RUN_GOAL_WARN) return { kind: 'near', said: length.toLocaleString('en-US') + ' of ' + RUN_GOAL_CHARS.toLocaleString('en-US') };
      return null;
    }
    function pathRunSection(flow) {
      if (!canRun()) return null;
      const state = runStates.get(flow.id) || {}, item = el('section', 'ag-detail-section ag-path-run');
      item.dataset.runFor = flow.id;
      const goal = el('textarea', 'ag-route-text ag-run-goal');
      goal.rows = 3; goal.spellcheck = false; goal.value = goals.get(flow.id) || ''; goal.dataset.runGoal = flow.id;
      goal.setAttribute('aria-label', 'Goal for this run'); goal.setAttribute('aria-required', 'true');
      goal.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
      item.append(el('h3', '', 'Run'), goal);
      const row = el('div', 'ag-route-actions'), count = el('p', 'ag-run-count'), go = el('button', 'ag-text-button ag-btn-primary ag-run-go', runAction ? (state.busy ? 'Sending…' : 'Run') : (state.busy ? 'Copying…' : 'Copy run message'));
      count.dataset.runCount = flow.id; count.setAttribute('aria-live', 'polite');
      const counted = goalCount(goal.value);
      if (counted) { count.textContent = counted.said; count.dataset.kind = counted.kind; }
      go.type = 'button'; go.dataset.runGo = flow.id; go.setAttribute('aria-keyshortcuts', 'Control+Enter Meta+Enter');
      go.setAttribute('aria-label', runAction ? 'Run this path with the goal' : 'Copy the run message for this path with the goal');
      if (state.busy) { go.disabled = true; go.setAttribute('aria-busy', 'true'); }
      row.append(count, go); item.append(row);
      if (state.note) item.append(pathLine('ag-run-note', state.note.text, state.note.kind));
      if (state.copy) {
        const copy = el('textarea', 'ag-route-text ag-run-copy');
        copy.readOnly = true; copy.value = state.copy; copy.rows = 8; copy.dataset.runCopy = flow.id; copy.setAttribute('aria-label', 'Run message to copy');
        item.append(copy);
      }
      return item;
    }
    // Redraw the run part in place (the rest of the details, and a goal being typed, stay as they are).
    function setRun(id, state, focus) {
      runStates.set(id, state);
      if (selected?.type !== 'flow' || selected.key !== id) return;
      const old = detailScroll.querySelector('.ag-path-run'), flow = routeById(id);
      if (!old || !flow) return;
      const typing = document.activeElement?.matches?.('[data-run-goal]') && old.contains(document.activeElement);
      const at = typing ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
      const fresh = pathRunSection(flow);
      old.replaceWith(fresh);
      if (typing) { const goal = fresh.querySelector('[data-run-goal]'); goal.focus({ preventScroll: true }); goal.setSelectionRange(at[0], at[1]); }
      if (focus) { const target = fresh.querySelector(focus); if (target) { target.focus({ preventScroll: true }); if (target.select) target.select(); } }
      else if (!typing && !detailScroll.contains(document.activeElement)) fresh.querySelector('[data-run-go]:not([disabled])')?.focus({ preventScroll: true });
      fresh.querySelector('.ag-run-note[data-kind="error"]')?.scrollIntoView?.({ block: 'nearest' });
    }
    function runPath(id) {
      const flow = routeById(id), state = runStates.get(id) || {};
      if (!flow || state.busy || !canRun()) return;
      const box = [...detailScroll.querySelectorAll('[data-run-goal]')].find(item => item.dataset.runGoal === id);
      const goal = box ? box.value : goals.get(id) || '';
      goals.set(id, goal);
      if (!goal.trim()) { setRun(id, { note: { kind: 'error', text: 'A goal is required.' } }, '[data-run-goal]'); announceLine('A goal is required.'); return; }
      const counted = goalCount(goal);
      if (counted?.kind === 'error') { setRun(id, { note: { kind: 'error', text: counted.said } }); announceLine(counted.said); return; }
      setRun(id, { busy: true });
      const fail = (error, fallback) => {
        if (!alive) return;
        const said = message(error, fallback);
        setRun(id, { note: { kind: 'error', text: said } }); announceLine(said);
      };
      if (runAction) {
        let answer;
        answer = call(runAction, { flow: id, goal });
        answer.then(result => {
          if (!alive) return;
          const reply = result && typeof result === 'object' ? result : {};
          // Sent only when the host says so (Desktop resolves { sent: true, session } and rejects on any failure).
          if (reply.sent === false) { fail(reply.message, 'Not sent'); return; }
          if (reply.sent !== true) { fail('', NOT_CONFIRMED); return; }
          // Sent: the goal has gone; the host's own words win.
          goals.delete(id);
          const said = text(reply.message || '') || 'Sent to the orchestrator' + (text(reply.session || '') ? ' (session ' + text(reply.session) + ').' : '.');
          setRun(id, { note: { kind: 'done', text: said } }); announceLine(said);
          const box = [...detailScroll.querySelectorAll('[data-run-goal]')].find(item => item.dataset.runGoal === id);
          if (box) box.value = '';
        }, error => fail(error, 'Not sent'));
        return;
      }
      let answer;
      answer = call(flowAction, { op: 'prompt', id, goal });
      answer.then(result => {
        if (!alive) return;
        const said = typeof result?.text === 'string' ? result.text : '';
        if (!said) { fail('', 'No run message came back'); return; }
        const shown = () => { setRun(id, { note: { kind: 'notice', text: 'The clipboard was refused: the run message is below, selected. Copy it and paste it into the orchestrator\'s chat.' }, copy: said }, '[data-run-copy]'); announceLine('The clipboard was refused: the run message is shown, selected.'); };
        let copying;
        try { copying = navigator.clipboard && navigator.clipboard.writeText ? Promise.resolve(navigator.clipboard.writeText(said)) : Promise.reject(new Error('no clipboard')); } catch (error) { copying = Promise.reject(error); }
        copying.then(() => {
          if (!alive) return;
          const done = 'Copied the run message: paste it into the orchestrator\'s chat.';
          setRun(id, { note: { kind: 'done', text: done } }); announceLine(done);
        }, () => { if (alive) shown(); });
      }, error => fail(error, 'The run message could not be made'));
    }
    // Open a path's details at its goal box (the key G on a focused or picked path).
    function openRun(id) {
      const flow = routeById(id);
      if (!flow || !canRun()) return;
      select('flow', id, routeViews.get(id)?.group);
      const goal = [...detailScroll.querySelectorAll('[data-run-goal]')].find(item => item.dataset.runGoal === id);
      if (goal) { goal.focus({ preventScroll: true }); goal.scrollIntoView?.({ block: 'nearest' }); }
    }
    // Cost: the path's stats as one block; null stats "Not run yet", a null field a dash (never a zero).
    function costSection(flow) {
      if (!('stats' in flow)) return null;
      const item = el('section', 'ag-detail-section ag-path-cost'), stats = flow.stats && typeof flow.stats === 'object' ? flow.stats : null;
      item.append(el('h3', '', 'Cost'));
      if (!stats) { item.append(el('p', 'ag-path-none', 'Not run yet')); return item; }
      const known = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
      const count = value => known(value) ? String(Math.round(Number(value))) : '—';
      const round = value => known(value) ? String(Math.round(Number(value) * 10) / 10) : '—';
      const money = value => known(value) ? cost(value) : '—';
      const when = value => {
        if (value === null || value === undefined || value === '') return '—';
        let seconds = Number(value);
        if (!Number.isFinite(seconds)) { const parsed = Date.parse(String(value)); if (!Number.isFinite(parsed)) return '—'; seconds = parsed / 1000; } else if (seconds > 1e12) seconds /= 1000;
        const said = ago(seconds);
        return said === 'now' ? 'just now' : said + ' ago';
      };
      cells(item, [['Runs', count(stats.runs)], ['Passed', count(stats.passed)],
        ['Rounds', round(stats.rounds?.avg) + ' avg · ' + count(stats.rounds?.max) + ' most'],
        ['Cost', money(stats.cost?.total) + ' total · ' + money(stats.cost?.avg) + ' avg'], ['Last run', when(stats.last)]]);
      return item;
    }
    // Command: a switch "Use as a command" that needs a name; on, it shows /NAME and when it applies, as reported.
    // The back end reports it as `live` (a new command works without a restart) and `applies` (its sentence on it):
    // in the command reply, else structure.commands_live / commands_applies in the snapshot. What it says is put in
    // plain words: a command written now is not in OpenCode until OpenCode reloads (/reload, when the sentence names
    // it) or restarts; a sentence that says neither is shown as sent.
    function noteApplies(id, reply, on) {
      if (reply && (typeof reply.live === 'boolean' || typeof reply.applies === 'string')) commandApplies.set(id, { live: reply.live, applies: reply.applies, on });
    }
    function appliesLines(flow, on = true) {
      const reported = commandApplies.get(flow.id), structure = snapshot?.structure || {}, fresh = !!reported && reported.on === on;
      const live = fresh && typeof reported.live === 'boolean' ? reported.live : on && typeof structure.commands_live === 'boolean' ? structure.commands_live : null;
      const said = text(fresh && typeof reported.applies === 'string' ? reported.applies : on && typeof structure.commands_applies === 'string' ? structure.commands_applies : '');
      const name = '/' + text(flow.command || flow.name || ''), reload = /\/reload\b/.test(said) ? ' (type /reload)' : '';
      if (live === true) return on ? ['Live now.'] : [];
      if (live === false || (live === null && /reload|restart/i.test(said))) {
        if (said && !/reload|restart/i.test(said)) return [plainWords(said)];
        if (!on) return [name + ' stays in OpenCode until OpenCode reloads' + reload + ' or restarts.'];
        return [fresh ? 'Not in OpenCode yet: ' + name + ' works once OpenCode reloads' + reload + ' or restarts.' : 'A new command works once OpenCode reloads' + reload + ' or restarts.'];
      }
      return said ? [plainWords(said)] : [];
    }
    function appliesLine(flow, on = true) { return appliesLines(flow, on)[0] || ''; }
    function commandSection(flow) {
      const name = text(flow.name || ''), command = text(flow.command || '');
      if (!flowAction && !command) return null;
      const item = el('section', 'ag-detail-section ag-path-command'), toggle = el('button', 'ag-switch', 'Use as a command');
      toggle.type = 'button'; toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(!!command)); toggle.dataset.routeCommand = flow.id;
      item.append(el('h3', '', 'Command'), toggle);
      if (!flowAction) toggle.disabled = true;
      else if (!name && !command) {
        // Not available without a name: the switch says why (and stays reachable, so the reason is read out).
        const reason = el('p', 'ag-form-reason ag-command-reason', 'Give this path a name to use it as a command.');
        reason.id = uid + '-command-reason'; toggle.setAttribute('aria-disabled', 'true'); toggle.setAttribute('aria-describedby', reason.id);
        item.append(reason);
      }
      if (command) {
        item.append(el('p', 'ag-command-name', '/' + command));
        const first = appliesLine(flow);
        if (first) item.append(el('p', 'ag-command-applies', first));
      } else {
        // Just turned off: OpenCode keeps the command until it reloads, as the back end said.
        const gone = commandApplies.get(flow.id)?.on === false ? appliesLine(flow, false) : '';
        if (gone) item.append(el('p', 'ag-command-applies', gone));
      }
      const error = pathErrors.get('command:' + flow.id);
      if (error) item.append(pathLine('ag-command-error', error, 'error'));
      return item;
    }
    // A path's remove or command switch already out is not asked for again (a double click, a held key).
    const flowsOut = new Set();
    function setCommand(id, on, undoing) {
      const flow = routeById(id);
      if (!flowAction || !flow || (on && !text(flow.name || ''))) return Promise.resolve();
      if (!undoing && flowsOut.has('command:' + id)) return Promise.resolve();
      // The switch keeps focus across the redraw (the refresh in between rebuilds the details).
      const held = detailScroll.contains(document.activeElement) && document.activeElement.matches('[data-route-command]');
      let rev = '';
      if (!undoing) flowsOut.add('command:' + id);
      return askFlow({ op: 'command', id, on }, reply => {
        noteApplies(id, reply, on); rev = replyRev('flow', null, reply);
      }).finally(() => { if (!undoing) flowsOut.delete('command:' + id); }).then(() => {
        pathErrors.delete('command:' + id);
        if (!undoing) remember({ op: 'command', id, before: !on, rev });
        const now = routeById(id);
        announceLine(on ? '/' + text(now?.command || now?.name || flow.name) + ' is a command. ' + appliesLine(now || flow) : ('No longer a command. ' + appliesLine({ ...flow, ...(now || {}), command: flow.command || flow.name }, false)).trim());
        redrawPath(id, '[data-route-command]', held);
      }, error => {
        const said = message(error, 'The command was not changed');
        pathErrors.set('command:' + id, said); announceLine(said);
        redrawPath(id, '[data-route-command]', held);
        if (undoing) throw error;
      });
    }
    function removeFlow(id) {
      const flow = routeById(id);
      if (!flowAction || !flow || flowsOut.has('remove:' + id)) return;
      // Undo puts back the newest instruction: one being saved as the remove goes, else the last one saved.
      const box = [...detailScroll.querySelectorAll('[data-route-text]')].find(item => item.dataset.routeText === id);
      const undoText = box && !box.readOnly ? (box.dataset.saving === 'true' && !overLimit(box.value) ? box.value : box.dataset.saved) : flow.text;
      flowsOut.add('remove:' + id);
      // The rev it had when it went: older steps whose writes led up to it follow it to the path put back.
      const gone = follow('flow:' + id, revOf('flow', id));
      askFlow({ op: 'remove', id }).finally(() => flowsOut.delete('remove:' + id)).then(() => {
        if (!alive) return;
        remember({ op: 'remove', id, path: flow.path, text: undoText, name: text(flow.name || ''), command: !!flow.command, rev: gone });
        if (selected?.type === 'flow' && selected.key === id) closeDetails();
      }, error => {
        if (!alive) return;
        // The flow stays; its details say why, as a line.
        refuseFlow(flow.path[0], error, false);
        if (routeById(id) && !(selected?.type === 'flow' && selected.key === id)) select('flow', id, routeViews.get(id)?.group);
        setRouteState('error', message(error, 'Not removed'));
      });
    }
    function undoFlow() {
      const last = flowHistory.pop();
      if (!last) return;
      if (last.op === 'skill') { undoSkill(last); return; }
      if (last.op === 'move') { applyMoves(last.layout, last.before, false); return; }
      if (undoOther(last)) return;
      if (last.op === 'name' || last.op === 'command') {
        const request = withRev(last.op === 'name' ? { op: 'name', id: last.id, name: last.before } : { op: 'command', id: last.id, on: last.before }, last.rev);
        askFlow(request, reply => { if (last.op === 'command') noteApplies(last.id, reply); })
          .then(() => { pathErrors.delete(last.op + ':' + last.id); redrawPath(last.id); }, error => {
            if (!alive) return;
            const said = undoRefused(last, error);
            pathErrors.set(last.op + ':' + last.id, said); announceLine(said); redrawPath(last.id);
          });
        return;
      }
      // A removed path comes back in one request, with its name and its command, so one undo cannot stop half way.
      const back = last.op === 'remove' ? { op: 'add', path: last.path, text: last.text, ...(last.name ? { name: last.name } : {}), ...(last.name && last.command ? { command: true } : {}) } : null;
      const request = back || withRev(last.op === 'add' ? { op: 'remove', id: last.id } : { op: 'text', id: last.id, text: last.before }, last.rev);
      askFlow(request, reply => {
        // A flow put back gets a new file, so later steps that name it (path steps only) follow it there.
        if (last.op === 'remove' && reply.flow?.id) flowHistory.forEach(entry => {
          if (!FLOW_STEPS.has(entry.op) || entry.id !== last.id) return;
          if (entry.rev && last.rev && follow('flow:' + last.id, entry.rev) === last.rev) entry.rev = replyRev('flow', null, reply);
          entry.id = reply.flow.id;
        });
        if (back?.command && reply.flow?.id) noteApplies(reply.flow.id, reply, true);
        if (last.op !== 'add' && selected?.type === 'flow' && selected.key === last.id && reply.flow?.id) selected.key = reply.flow.id;
      }).then(async reply => {
        if (alive && last.op === 'add' && selected?.type === 'flow' && selected.key === last.id) closeDetails();
        if (alive && last.op === 'remove' && reply?.flow?.id) redrawPath(reply.flow.id);
      }, error => {
        if (!alive) return;
        refuseFlow((last.path || routeById(last.id)?.path || [])[0], undoRefused(last, error));
      });
    }
    // A click (or Enter) on an agent while flows can be drawn: start a path, add a step, or finish on the newest.
    function pressAgent(name) {
      if (trailPending) return;
      if (!trail.length) startTrail(name);
      else addStep(name);
    }
    // A clean pointer click on an agent. Two on the same lone agent within DOUBLE_MS, with no path pending before
    // the first, are a double-click: the second makes its loop on itself at once (never "cancel"), and the
    // browser's dblclick that follows is swallowed. A slower second click cancels the lone agent as before.
    function clickAgent(name) {
      const step = standIn(name), now = performance.now();
      if (step && !trailPending && trail.length === 1 && trail[0] === step && lastClick?.step === step && lastClick.lone && now - lastClick.at <= DOUBLE_MS) {
        lastClick = null; swallowDouble = true; loopOnItself(step); return;
      }
      const lone = !trail.length;
      pressAgent(name);
      lastClick = step ? { step, at: now, lone: lone && trail.length === 1 && trail[0] === step } : null;
    }
    function focusNext(name, step) {
      const list = Array.from(nodes.values()).filter(node => node.isConnected), index = list.indexOf(nodes.get(name));
      if (list.length) list[(index + step + list.length) % list.length].focus({ preventScroll: true });
    }

    // ---- orbit lane (n105): the 3D view, a planetary system that turns ----
    // The terminal's model (tui-plugin/src/scene.js): the orchestrator is the sun at the centre, each group has its own
    // ring round it, each ring tilted differently (INCLINATIONS), its agents on it near where the flat view has them;
    // the system turns once in ORBIT_TURN_MS, seen from ORBIT_ELEVATION above its plane, and the camera moves between
    // the views in ORBIT_CHANGE_MS. Council seats and a group's members stay round their lead as in 2D.
    // How it is drawn: while 3D is shown `positions` holds where each agent is on screen (the 2D place blended with
    // its projection, so every line, loop, pick and badge follows); the 2D places are kept in `orbit.base`, and any 2D
    // layout code (addPositions, reseat) runs on them through orbitHold. Depth is size and a mix toward the muted colour (orbitNode,
    // from positionNode) and order (nearer agents drawn last). Going back puts the 2D places and camera back exactly.
    // In 3D lines do not bend round agents (obstaclesFor gives none): a line may pass in front of or behind an agent,
    // and every line and loop ring turns smoothly with the system. A frame is drawn only when the angle or the data
    // changed. The switch is one morph (the terminal's morphCamera): the camera at the side view (ORBIT_ELEVATION)
    // while the rings rise and every agent travels from its 2D place to its 3D place, and back the same way; D or the
    // button during it turns it round from where it is (orbitEnter and orbitLeave start from orbit.k).
    // The flat view is where the work is done; 3D is for looking. In 3D a click picks (an agent or a line), a
    // right-click, Enter or i opens the details to read, Escape lets go and undo works; everything that would change
    // something (drawing a path, a double-click's loop, N and the +, Delete and Backspace, G's run, moving an agent,
    // typing or pressing a control in the details) is refused with one sentence in the status line (ORBIT_LOOK_SAID).
    // The sky (n104 sky.md), 3D only, fading in and out with the morph: a sparse star field from a fixed seed (the same
    // sky every time) in the layer behind the graph (the drawing's first child, no pointer, no text), shifting as the
    // view turns and tilts at ORBIT_SKY_RATE of the agents' movement; a warmer, brighter star for each finished run
    // (each path's stats.passed, placed by the path's id and the run's number, at most SKY_RUNS_MAX: those of the
    // lowest run numbers); a shooting star when a run finishes while 3D is shown (one per run, spaced out, none on
    // load or on entering 3D), its star appearing where it ends. The orchestrator glows as the sun (swelling while
    // it works) and every other agent is shaded as a sphere lit from it. Nothing of it moves by itself or exists in
    // 2D; with reduced motion there is no streak, swell or fade. The sky is redrawn only with the frames above.
    // One model with the terminal (tui-plugin/src/scene.js): TURN_MS, CHANGE_MS, ELEVATION_3D, PERSPECTIVE, RESUME_MS,
    // PARALLAX, INCLINATIONS, TURN_STEP and ELEVATION_STEP, ELEVATION_MIN/MAX, DEPTH_MIX, SKY_SEED, RUN_STARS_MAX,
    // STREAK_MS, STREAK_GAP_MS and its hashes are its numbers. In pixels, not cells: the drag's rate (per pixel), the
    // screen scale (one radius for both axes, the rings fitted to the free canvas), the field's density (one star per
    // 9,000 px², a cell taken as 8 x 16 px, over a sky a quarter taller than the view above and below instead of
    // wrapping rows), the depth mix (continuous in depth, not six steps) and the streak (a line, not characters).
    const ORBIT_TURN_MS = 40000, ORBIT_CHANGE_MS = 700, ORBIT_ELEVATION = .5, ORBIT_ELEVATION_NARROW = 1.05, ORBIT_STRETCH_MAX = 2.4, ORBIT_PERSPECTIVE = 4, ORBIT_RESUME_MS = 3000, ORBIT_POLISH_MS = 400, ORBIT_SKY_RATE = 1 / 3;
    const SKY_SEED = 0x5ca1ab1e, SKY_DENSITY = 9000, SKY_FIELD_MAX = 400, SKY_RUNS_MAX = 200, SKY_MARGIN = .25, SKY_STREAK_MS = 900, SKY_STREAK_GAP = 700, SKY_STREAKS_MAX = 8;
    const ORBIT_INCLINATIONS = [.9, -1.05, .7, -.8, 1.15, -.6, 1, -.9], ORBIT_MIX_CAP = .5, ORBIT_DEPTH_MIX = [1, .8333, .625, .4167, .2083, 0].map(share => share * ORBIT_MIX_CAP);
    const ORBIT_LOW = 0, ORBIT_HIGH = Math.PI / 2, ORBIT_TURN_PX = .008, ORBIT_TILT_PX = .006, ORBIT_KEY_TURN = Math.PI / 12, ORBIT_KEY_TILT = Math.PI / 24;
    const ORBIT_KEY = POSITIONS_KEY + ':view';
    // 3D craft v2: a drag lets go with some speed and the view coasts (damped each frame, never with reduced motion or a fixed angle); an
    // active line from the sun arches over the plane; the deep stars drift at DEEP_RATE of the near ones.
    const ORBIT_COAST_DAMP = .88, ORBIT_COAST_STOP = .0004, ORBIT_COAST_MIN = .01, ORBIT_COAST_MAX = .12, ORBIT_COAST_FRESH_MS = 90, ORBIT_ARCH = .24, SKY_DEEP_RATE = .55;
    const ORBIT_LOOK_SAID = '3D is for looking: press D to change things in 2D.';
    const orbit = { want: '2d', shown: false, k: 0, change: null, turn: 0, moon: 0, elevation: ORBIT_ELEVATION, home: ORBIT_ELEVATION, tuned: null, fast: false, polish: null, base: null, saved: null, from3d: null, figure: null, depth: new Map(), order: '', raf: 0, last: 0, pausedUntil: 0, resume: null, waiting: false, holding: false, grab: null, coast: null, fixed: false, frames: 0, frameMs: [] };
    const orbitLayer = svg('g', { class: 'ag-orbits', 'aria-hidden': 'true' });
    stage.insertBefore(orbitLayer, edgeLayer);
    // The near halves of the rings where they cross the sun or their planet, and the sun's near corona: over the agents, never taking the pointer.
    const orbitFrontLayer = svg('g', { class: 'ag-orbit-front', 'aria-hidden': 'true' });
    orbitFrontLayer.style.pointerEvents = 'none';
    nodeLayer.after(orbitFrontLayer);
    const orbitCross = new Map(); // 'g:key' / 'm:moon' -> the path drawn over the sun or the planet
    // An <svg> of its own (not a <g>, which would read as the camera's stage), turned by the one layer inside it.
    const orbitSkyBox = svg('svg', { class: 'ag-sky', 'aria-hidden': 'true', focusable: 'false' }), orbitSky = svg('g', { class: 'ag-sky-turn' });
    orbitSkyBox.append(orbitSky);
    drawing.insertBefore(orbitSkyBox, drawing.firstChild);
    const sky = { size: '', V: 0, W: 0, H: 0, tx: 0, tile: null, streaks: null, defs: null, deep: null, deepV: 0, runs: null, next: 0, timers: new Set() };
    // The terminal's hashes: hash32 and unit (a number in [0, 1) from two integers) and nameSeed (FNV-1a of a string).
    function skyHash32(a, b) {
      let x = Math.imul((a | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b | 0) + 0x632be5ab, 0xc2b2ae35);
      x = Math.imul(x ^ (x >>> 16), 0x7feb352d); x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
      return (x ^ (x >>> 16)) >>> 0;
    }
    const skyUnit = (a, b) => skyHash32(a, b) / 4294967296;
    function skySeed(text) { let h = 2166136261; for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619); return h >>> 0; }
    // Field star i, as the terminal has it: its place (u across the sky, v down it; here the sky is SKY_MARGIN taller
    // than the view above and below, for the tilt's shift) and its size, most of them faint.
    const SKY_FIELD = Array.from({ length: SKY_FIELD_MAX }, (_, i) => { const k = skyHash32(SKY_SEED + i, 3) % 10; return { u: skyUnit(SKY_SEED + i, 1), v: -SKY_MARGIN + skyUnit(SKY_SEED + i, 2) * (1 + 2 * SKY_MARGIN), size: k < 6 ? 'faint' : k < 9 ? 'dim' : 'bright' }; });
    const SKY_RADIUS = { faint: .7, dim: 1, bright: 1.35 };
    // The finished runs' stars (the terminal's runStars): every path's first run, then every path's second, and so on,
    // in the snapshot's order, at most SKY_RUNS_MAX; past that a new run adds no star and no streak.
    function skyRunKeys() {
      const runs = [...(sky.runs?.counts || [])], keys = [];
      for (let n = 1; keys.length < SKY_RUNS_MAX && runs.some(([, passed]) => passed >= n); n++) runs.forEach(([id, passed]) => { if (passed >= n && keys.length < SKY_RUNS_MAX) keys.push(id + '#' + n); });
      return keys;
    }
    function skyRunPlace(key) { const seed = skySeed(key); return { x: skyUnit(seed, 1) * sky.V, y: skyUnit(seed, 2) * sky.H, down: (seed & 1) === 1 }; }
    // The tile (stars at their places in the view) and its copy one view to the left, so the shift wraps round.
    function skyCopy() {
      const copy = sky.tile.cloneNode(true);
      copy.setAttribute('class', 'ag-sky-copy'); copy.setAttribute('transform', 'translate(' + (-sky.V).toFixed(1) + ' 0)');
      orbitSky.querySelector(':scope > .ag-sky-copy')?.remove();
      orbitSky.insertBefore(copy, sky.streaks);
    }
    // The sky is V wide (the view at least: a full turn moves it exactly V, so it is the same at 0 and 2 PI) and wraps.
    function skyBuild(V, W, H) {
      const size = V.toFixed(1) + 'x' + W + 'x' + H;
      if (sky.tile && sky.size === size) return;
      Object.assign(sky, { size, V, W, H });
      if (!sky.defs) {
        // The sun's glow and a sphere's light (highlight towards the upper left, turned towards the sun by each agent).
        sky.defs = svg('defs');
        // The sun's corona (warm, the working colour), a sphere's stylised terminator (sunlit upper left, warm shade lower right;
        // the colours are the style sheet's), one symmetric rim for every planet (never turned) and a calm atmosphere ring.
        const sun = svg('radialGradient', { id: uid + '-sun' }), sphere = svg('radialGradient', { id: uid + '-sphere', cx: .38, cy: .38, fx: .25, fy: .24, r: .82 });
        const rim = svg('linearGradient', { id: uid + '-rim', x1: 0, y1: 0, x2: 0, y2: 1 }), air = svg('radialGradient', { id: uid + '-air' });
        [[0, .46], [.28, .3], [.62, .12], [1, 0]].forEach(([at, alpha]) => sun.append(svg('stop', { class: 'ag-sky-stop-sun', offset: at, 'stop-opacity': alpha })));
        [['hi', 0, .72], ['mid', .22, .32], ['lo', .43, 0], ['sh1', .56, .04], ['sh2', .72, .18], ['sh3', 1, .48]].forEach(([tone, at, alpha]) => sphere.append(svg('stop', { class: 'ag-sky-stop-' + tone, offset: at, 'stop-opacity': alpha })));
        [0, .5, 1].forEach(at => rim.append(svg('stop', { class: 'ag-sky-stop-rim', offset: at, 'stop-opacity': at === .5 ? .5 : 1 })));
        [[0, .8], [.7, 1], [1, 0]].forEach(([at, alpha]) => air.append(svg('stop', { class: 'ag-sky-stop-sun', offset: at, 'stop-opacity': alpha })));
        sky.defs.append(sun, sphere, rim, air); orbitSkyBox.insertBefore(sky.defs, orbitSky);
      }
      sky.tile = svg('g', { class: 'ag-sky-tile' });
      const count = clamp(Math.round(V * H * (1 + 2 * SKY_MARGIN) / SKY_DENSITY), 1, SKY_FIELD_MAX);
      SKY_FIELD.slice(0, count).forEach(star => sky.tile.append(svg('circle', { class: 'ag-sky-star', 'data-size': star.size, cx: (star.u * V).toFixed(1), cy: (star.v * H).toFixed(1), r: SKY_RADIUS[star.size] })));
      sky.streaks = svg('g', { class: 'ag-sky-streaks' });
      orbitSky.replaceChildren(sky.tile, sky.streaks);
      skyDeepBuild(V, W, H);
      skyRunStars([]);
    }
    // The deep field (3D craft v2): a second, sparser layer of small warm specks behind the first, drifting at SKY_DEEP_RATE of its
    // shift, so a turn or a tilt moves the near and the far stars by different amounts. Its tile is SKY_DEEP_RATE of the near one's
    // width (so a full turn moves it exactly one tile, as the near one) and repeated to fill the view.
    function skyDeepBuild(V, W, H) {
      sky.deep?.remove();
      const deepV = V * SKY_DEEP_RATE, copies = Math.ceil(W / deepV) + 1, count = clamp(Math.round(deepV * H * (1 + 2 * SKY_MARGIN) / (SKY_DENSITY * 1.5)), 1, 200), seed = SKY_SEED + 7919;
      const deep = svg('g', { class: 'ag-sky-deep' });
      for (let i = 0; i < count; i++) {
        const u = skyUnit(seed + i, 1), v = -SKY_MARGIN + skyUnit(seed + i, 2) * (1 + 2 * SKY_MARGIN), k = skyHash32(seed + i, 3) % 10, size = k < 6 ? 'faint' : k < 9 ? 'dim' : 'bright';
        for (let j = -1; j < copies - 1; j++) deep.append(svg('circle', { class: 'ag-sky-deep-star', 'data-size': size, cx: ((u + j) * deepV).toFixed(1), cy: (v * H).toFixed(1), r: size === 'faint' ? .45 : size === 'dim' ? .6 : .8 }));
      }
      sky.deep = deep; sky.deepV = deepV;
      orbitSkyBox.insertBefore(deep, orbitSky);
    }
    // The run stars now; `fresh` (runs just finished, 3D shown) each get a shooting star, their stars shown at its end.
    function skyRunStars(fresh) {
      sky.tile.querySelectorAll('.ag-sky-run').forEach(star => star.remove());
      const flying = !reducedMotion() ? new Set(fresh) : new Set();
      skyRunKeys().forEach(key => {
        const at = skyRunPlace(key), star = svg('circle', { class: 'ag-sky-star ag-sky-run', 'data-run': key, cx: at.x.toFixed(1), cy: at.y.toFixed(1), r: 1.7 });
        if (flying.has(key) || orbitSky.querySelector('.ag-sky-run[data-pending="true"][data-run="' + CSS.escape(key) + '"]')) star.dataset.pending = 'true';
        sky.tile.append(star);
      });
      skyCopy();
      flying.forEach(key => { if (sky.tile.querySelector('.ag-sky-run[data-run="' + CSS.escape(key) + '"]')) skyStreak(key); });
    }
    function skyReveal(key) { orbitSky.querySelectorAll('.ag-sky-run[data-run="' + CSS.escape(key) + '"]').forEach(star => star.removeAttribute('data-pending')); }
    // Several at once are spaced SKY_STREAK_GAP apart.
    function skyStreak(key) {
      const now = performance.now(), start = Math.max(now, sky.next);
      sky.next = start + SKY_STREAK_GAP;
      const id = later(() => { sky.timers.delete(id); skyFly(key); }, start - now);
      sky.timers.add(id);
    }
    function skyFly(key) {
      if (!sky.tile || !(orbit.shown && orbit.want === '3d') || reducedMotion()) { skyReveal(key); return; }
      // To the star's place in whichever copy is in view, a short bright stretch travelling down a diagonal (the
      // terminal's: one column and one row a step, here 8 by 16 px): down from the left or the right by the run's seed,
      // up from below when the star is too near the top, from the other side when it would start off the view.
      const at = skyRunPlace(key), x = at.x + sky.tx < sky.V ? at.x : at.x - sky.V, length = clamp(sky.W * .22, 90, 200);
      const step = [8 / Math.hypot(8, 16), 16 / Math.hypot(8, 16)], lift = Number(/translate\([-\d.]+ ([-\d.]+)/.exec(orbitSky.getAttribute('transform') || '')?.[1]) || 0;
      const dy = at.y + lift - length * step[1] >= 0 ? 1 : -1;
      let dx = at.down ? 1 : -1;
      const startX = x + sky.tx - dx * length * step[0];
      if (startX < 0 || startX > sky.W) dx = -dx;
      const line = svg('line', { class: 'ag-sky-streak', x1: (x - dx * length * step[0]).toFixed(1), y1: (at.y - dy * length * step[1]).toFixed(1), x2: x.toFixed(1), y2: at.y.toFixed(1) });
      const stretch = Math.min(70, length * .45);
      line.style.strokeDasharray = stretch + ' ' + (length + stretch);
      sky.streaks.append(line);
      let over = false;
      const done = () => { if (over) return; over = true; line.remove(); skyReveal(key); };
      const flight = line.animate([{ strokeDashoffset: stretch + 'px', opacity: 0 }, { opacity: .55, offset: .25 }, { opacity: .55, offset: .7 }, { strokeDashoffset: -(length - stretch) + 'px', opacity: 0 }], { duration: SKY_STREAK_MS, easing: 'ease-in' });
      flight.finished.then(done, done);
      const id = later(() => { sky.timers.delete(id); done(); }, SKY_STREAK_MS + 400);
      sky.timers.add(id);
    }
    // The sky for this frame: built for the view's size, shifted with the turn and the tilt, faded with the morph.
    function skyDraw() {
      const W = viewport.clientWidth, H = viewport.clientHeight;
      if (W <= 0 || H <= 0) return;
      // The terminal's skyPlace: V = max(view, 2 PI x the near side's movement per radian x PARALLAX); shifted toward
      // the far side by V a full turn, and up as the camera rises by PARALLAX of the figure's movement.
      const front = orbitFigure().radius * (camera.scale || 1), V = Math.max(W, 2 * Math.PI * front * ORBIT_SKY_RATE);
      skyBuild(V, W, H);
      const full = 2 * Math.PI, turn = ((orbit.view.turn % full) + full) % full;
      const lift = clamp(-(orbit.view.elevation - orbitHome()) * front * ORBIT_SKY_RATE, -SKY_MARGIN * H, SKY_MARGIN * H);
      sky.tx = (turn / full * sky.V) % sky.V;
      orbitSky.setAttribute('transform', 'translate(' + sky.tx.toFixed(2) + ' ' + lift.toFixed(2) + ')');
      sky.deep?.setAttribute('transform', 'translate(' + (sky.tx * SKY_DEEP_RATE).toFixed(2) + ' ' + (lift * SKY_DEEP_RATE).toFixed(2) + ')');
      orbitSkyBox.style.opacity = orbit.k < .999 ? orbit.k.toFixed(3) : '';
    }
    // Back in 2D nothing of the sky is left: the stars, the streaks under way, the glow and the shading.
    function skyClear() {
      sky.timers.forEach(id => { clearTimeout(id); timers.delete(id); }); sky.timers.clear();
      orbitSky.replaceChildren(); orbitSky.removeAttribute('transform'); orbitSkyBox.style.opacity = '';
      sky.defs?.remove(); sky.deep?.remove(); Object.assign(sky, { size: '', tile: null, streaks: null, defs: null, deep: null, deepV: 0, next: 0, tx: 0 });
      nodeLayer.querySelectorAll('.ag-sun-glow, .ag-sphere, .ag-phase, .ag-spec, .ag-sun-corona, .ag-depth-mix, .ag-rim, .ag-atmos').forEach(item => item.remove());
      orbitFrontLayer.replaceChildren(); orbitFrontLayer.style.opacity = ''; orbitCross.clear();
      flareLayer.querySelectorAll('.ag-flare-glow').forEach(item => { item.style.opacity = ''; });
    }
    // Each snapshot (render's hook): the finished runs per path; the ones new since the last snapshot of this source
    // fly in if 3D is shown, else their stars are simply there when it is (history does not replay).
    function orbitRuns() {
      const counts = new Map();
      (snapshot?.structure?.flows || []).forEach(flow => { const n = Math.floor(Number(flow?.stats?.passed)); if (typeof flow?.id === 'string' && n > 0) counts.set(flow.id, n); });
      const was = sky.runs, fresh = [];
      if (was && was.generation === generation) counts.forEach((n, id) => { for (let k = (was.counts.has(id) ? was.counts.get(id) : (snapshot.structure.flows.some(flow => flow.id === id && was.ids.has(id)) ? 0 : n)) + 1; k <= n && fresh.length < SKY_STREAKS_MAX; k++) fresh.push(id + '#' + k); });
      sky.runs = { generation, counts, ids: new Set((snapshot?.structure?.flows || []).map(flow => flow?.id)) };
      if (sky.tile) skyRunStars(orbit.shown && orbit.want === '3d' ? fresh : []);
    }
    // The sun's glow and the planets' light (orbitNode's part, 3D only). A planet's layers, in paint order: the core, the depth's
    // muted mix, the light and shade (paler as the mix grows, so a far planet dims but keeps its form), the symmetric rim,
    // then its symbols; a busy planet has a calm atmosphere behind the core. Each is made once and only moved when out of place.
    function orbitLight(node, name, mix = 0, depth = null) {
      const core = node.querySelector(':scope > .ag-core');
      if (!core) return;
      const fade = orbit.k < .999 ? orbit.k.toFixed(3) : '', r = Number(core.getAttribute('r')) || 0;
      if (name === hubName) {
        let glow = node.querySelector(':scope > .ag-sun-glow');
        if (!glow) { glow = svg('circle', { class: 'ag-sun-glow', fill: 'url(#' + uid + '-sun)' }); node.insertBefore(glow, node.firstChild); }
        glow.setAttribute('r', (r * 2.4).toFixed(1)); glow.style.opacity = fade;
        orbitCorona(node, r, fade);
        // The flare's own glow gives way to the 3D sun's with the morph (its spikes stay).
        const flareGlow = flareLayer.querySelector('.ag-flare-glow');
        if (flareGlow) flareGlow.style.opacity = (1 - orbit.k).toFixed(3);
        return;
      }
      let shade = node.querySelector(':scope > .ag-sphere');
      if (!shade) shade = svg('circle', { class: 'ag-sphere', fill: 'url(#' + uid + '-sphere)' });
      let rim = node.querySelector(':scope > .ag-rim');
      if (!rim) rim = svg('circle', { class: 'ag-rim', fill: 'none', stroke: 'url(#' + uid + '-rim)', 'stroke-width': .8 });
      let air = node.querySelector(':scope > .ag-atmos');
      if (!air) air = svg('circle', { class: 'ag-atmos', fill: 'url(#' + uid + '-air)' });
      // The phase (3D craft v2): the night side as the sun would leave it for the planet's real place, and a warm line along its
      // sunward limb; between the light and shade and the rim. The catch-light is over the rim, under the symbols.
      let phase = node.querySelector(':scope > .ag-phase'), spec = node.querySelector(':scope > .ag-spec');
      if (!phase) { phase = svg('g', { class: 'ag-phase' }); phase.append(svg('path', { class: 'ag-phase-night' }), svg('path', { class: 'ag-phase-lit' })); }
      if (!spec) spec = svg('circle', { class: 'ag-spec' });
      const mixer = node.querySelector(':scope > .ag-depth-mix') || core;
      if (mixer.nextElementSibling !== shade) mixer.after(shade);
      if (shade.nextElementSibling !== phase) shade.after(phase);
      if (phase.nextElementSibling !== rim) phase.after(rim);
      if (rim.nextElementSibling !== spec) rim.after(spec);
      if (core.previousElementSibling !== air) core.before(air);
      const p = positions.get(name), sun = positions.get(hubName);
      const away = p && sun && (Math.abs(sun.x - p.x) > .01 || Math.abs(sun.y - p.y) > .01), heading = away ? Math.atan2(sun.y - p.y, sun.x - p.x) : 0;
      const toward = heading * 180 / Math.PI + 135, fresh = 1 - clamp(mix, 0, 1);
      shade.setAttribute('r', r); shade.setAttribute('transform', 'rotate(' + toward.toFixed(1) + ')'); shade.style.opacity = (orbit.k * fresh).toFixed(3);
      rim.setAttribute('r', Math.max(0, r - .5).toFixed(2)); rim.style.strokeOpacity = fade;
      air.setAttribute('r', (r * 1.4).toFixed(2)); air.style.opacity = (orbit.k * .22).toFixed(3);
      orbitPhase(phase, spec, p, sun, heading, r, depth?.z ?? 0, fresh);
    }
    // One planet's phase from where it really is: its depth `z` (+1 nearest) against the sun's (0) gives how much of the sun's way is
    // toward the viewer. A planet in front of the sun (z over .25) is backlit: mostly night with a warm crescent along the sunward limb;
    // across from the sun (|z| .25 or less) it is half lit; behind it (z under -.25) it is nearly all day, with a thin night edge.
    function orbitPhase(phase, spec, p, sun, heading, r, z, fresh) {
      const night = phase.firstChild, lit = phase.lastChild, k = orbit.k, R = orbit.figure?.radius || 1;
      const sx = p && sun ? sun.x - p.x : 0, sy = p && sun ? sun.y - p.y : 0, sz = -z * R * k, length = Math.hypot(sx, sy, sz) || 1, c = sz / length;
      const tier = z > .25 ? 'back' : z < -.25 ? 'day' : 'half', f = (1 - c) / 2;
      phase.dataset.phase = tier;
      const rx = Math.max(.01, r * Math.abs(c)).toFixed(2), rr = r.toFixed(2), deg = (heading * 180 / Math.PI).toFixed(1);
      phase.setAttribute('transform', 'rotate(' + deg + ')');
      night.setAttribute('d', 'M0 -' + rr + 'A' + rr + ' ' + rr + ' 0 0 0 0 ' + rr + 'A' + rx + ' ' + rr + ' 0 0 ' + (c > 0 ? 1 : 0) + ' 0 -' + rr + 'Z');
      night.style.opacity = (k * fresh * (.14 + .46 * f)).toFixed(3);
      const edge = Math.max(0, r - .6).toFixed(2);
      lit.setAttribute('d', 'M0 -' + edge + 'A' + edge + ' ' + edge + ' 0 0 1 0 ' + edge);
      lit.style.opacity = (k * fresh * clamp(-c * 1.5, 0, .9)).toFixed(3);
      // The catch-light: toward the sun, from .2 of the radius out (a planet in front of the sun, z 1) to .48 (behind it, z -1), brighter the more of its day side faces us; none on a disc of no size.
      const reach = r * (.2 + .14 * (1 - z)), ax = Math.cos(heading) * reach, ay = Math.sin(heading) * reach;
      spec.setAttribute('cx', ax.toFixed(2)); spec.setAttribute('cy', ay.toFixed(2)); spec.setAttribute('r', Math.max(1.1, r * .12).toFixed(2));
      spec.style.opacity = r > 0 ? (k * fresh * (.12 + .5 * clamp((c + 1) / 2, 0, 1))).toFixed(3) : '0';
    }
    // The sun's equatorial corona (3D craft v2): two thin rings round it in the figure's plane, seen at the camera's tilt as ellipses; the
    // far half is in the sun's node (under its disc), the near half in the layer over the agents (over its disc).
    function orbitCorona(node, r, fade) {
      const hub = positions.get(hubName), d = orbit.depth.get(hubName);
      if (!hub || !d) return;
      const tilt = Math.sin(Math.PI / 2 + (orbit.view.elevation - Math.PI / 2) * orbit.k), ring = (cx, cy, s, flip) => [1.35, 1.85].map(m => {
        const rx = r * m * s, ry = rx * tilt;
        return 'M' + (cx - rx).toFixed(2) + ' ' + cy.toFixed(2) + 'A' + rx.toFixed(2) + ' ' + ry.toFixed(2) + ' 0 0 ' + flip + ' ' + (cx + rx).toFixed(2) + ' ' + cy.toFixed(2);
      }).join('');
      let far = node.querySelector(':scope > .ag-sun-corona'), near = orbitFrontLayer.querySelector(':scope > .ag-sun-corona');
      if (!far) { far = svg('path', { class: 'ag-sun-corona', 'data-side': 'far' }); node.querySelector(':scope > .ag-sun-glow').after(far); }
      if (!near) { near = svg('path', { class: 'ag-sun-corona', 'data-side': 'near' }); orbitFrontLayer.prepend(near); }
      far.setAttribute('d', ring(0, 0, 1, 1)); far.style.opacity = fade;
      // (the near half is drawn in pieces round any planet in front of the sun, which covers it)
      const covered = (x, y) => orbitCovered(x, y, hubName, d.z), steps = 48, edge = [1.35, 1.85].map(m => { const rx = r * m * d.s, ry = rx * tilt; return Array.from({ length: steps + 1 }, (_, i) => { const t = i / steps * Math.PI; return [hub.x + rx * Math.cos(t), hub.y + ry * Math.sin(t)]; }); });
      if (edge.some(points => points.some(([x, y]) => covered(x, y)))) {
        near.setAttribute('d', edge.map(points => { let path = '', pen = false; points.forEach(([x, y]) => { if (covered(x, y)) { pen = false; return; } path += (pen ? 'L' : 'M') + x.toFixed(2) + ' ' + y.toFixed(2); pen = true; }); return path; }).join(''));
      } else near.setAttribute('d', ring(hub.x, hub.y, d.s, 0));
      near.style.opacity = ''; // (the layer fades with the morph)
      far.dataset.working = near.dataset.working = String(node.dataset.busy !== undefined && node.dataset.busy !== '0');
    }
    const orbitButton = el('button', 'ag-control ag-orbit-toggle');
    orbitButton.type = 'button'; orbitButton.setAttribute('aria-label', '3D view'); orbitButton.title = '3D view (D)';
    orbitButton.setAttribute('aria-pressed', 'false'); orbitButton.setAttribute('aria-keyshortcuts', 'D');
    const orbitIcon = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' });
    orbitIcon.append(svg('circle', { r: 7, transform: 'translate(8 8) rotate(-20) scale(1 .42)', 'vector-effect': 'non-scaling-stroke' }), svg('circle', { cx: 8, cy: 8, r: 2.6 }));
    orbitButton.append(orbitIcon);
    // Beside the other controls, in their row (kept just left of them as they change width), and a cover the camera
    // keeps the graph clear of, as theirs is.
    const orbitDock = el('div', 'ag-orbit-dock');
    orbitDock.append(orbitButton); controls.after(orbitDock);
    const orbitDockPlace = () => { orbitDock.style.right = (8 + controls.offsetWidth + (controls.offsetWidth ? 2 : 0)) + 'px'; };
    const orbitDockWatch = new ResizeObserver(orbitDockPlace);
    orbitDockWatch.observe(controls); orbitDockPlace();
    cleanups.push(() => orbitDockWatch.disconnect());
    const orbitNote = el('span', 'ag-orbit-note');
    orbitNote.hidden = true; orbitNote.setAttribute('role', 'status'); orbitNote.setAttribute('aria-live', 'polite');
    status.append(orbitNote);
    viewport.setAttribute('aria-keyshortcuts', viewport.getAttribute('aria-keyshortcuts') + ' D');
    let orbitNoteTimer = null;
    function orbitSay(said) {
      orbitNote.textContent = said; orbitNote.hidden = false;
      if (orbitNoteTimer) { clearTimeout(orbitNoteTimer); timers.delete(orbitNoteTimer); }
      orbitNoteTimer = later(() => { orbitNoteTimer = null; orbitNote.hidden = true; orbitNote.textContent = ''; }, 3500);
    }
    function orbitStore(value) { if (orbit.fixed) return null; try { const store = positionStore(); if (store) { if (value === undefined) return store.getItem(ORBIT_KEY); store.setItem(ORBIT_KEY, value); } } catch (_) { /* no storage (the Desktop panel may have none) */ } return null; }
    function orbitMark() {
      root.dataset.agView = orbit.want;
      orbitDockPlace(); // (the dock follows the controls' width at once: the usage button waits out 3D in a narrow pane)
      orbitButton.setAttribute('aria-pressed', String(orbit.want === '3d'));
      // What the camera is doing, for tests and hosts (no text in the graph area): the blend (0 flat, 1 3D), the angle,
      // the frames drawn and the mean time of the last ones, in ms.
      root.dataset.agBlend = orbit.k === 0 || orbit.k === 1 ? String(orbit.k) : orbit.k.toFixed(3); root.dataset.agTurn = orbit.turn.toFixed(4); root.dataset.agElevation = orbit.elevation.toFixed(4);
      root.dataset.agFrames = String(orbit.frames); root.dataset.agMoon = orbit.moon.toFixed(4);
      root.dataset.agFrameMs = orbit.frameMs.length ? (orbit.frameMs.reduce((t, v) => t + v, 0) / orbit.frameMs.length).toFixed(2) : '';
      // The 95th percentile of the same frames (worked out every eighth frame, not each one).
      if (orbit.frameMs.length && orbit.frames % 8 === 0) root.dataset.agFrameP95 = [...orbit.frameMs].sort((x, y) => x - y)[Math.min(orbit.frameMs.length - 1, Math.floor(orbit.frameMs.length * .95))].toFixed(2);
      const blend3d = orbit.k.toFixed(3); if (root.style.getPropertyValue('--ag-3d') !== blend3d) root.style.setProperty('--ag-3d', blend3d);
    }
    const orbitSmooth = t => t * t * (3 - 2 * t);
    // The figure, from the 2D places: one ring per group (its node line through the middle of its agents, as the
    // terminal draws it) and each ring agent's point on it, in ring radii round the hub (z up).
    function orbitFigure() {
      if (orbit.figure) return orbit.figure;
      const base = orbit.base, hub = base.get(hubName) || { x: 0, y: 0 }, byKey = new Map(), points = new Map();
      let total = 0, count = 0;
      positions.forEach((p, name) => {
        const b = base.get(name);
        if (!b || name === hubName || (p.parent && base.has(p.parent))) return;
        const dx = b.x - hub.x, dy = b.y - hub.y, key = p.group || 'build';
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push({ name, azimuth: Math.atan2(dx, -dy) });
        total += Math.hypot(dx, dy); count++;
      });
      const groups = [...byKey].map(([key, members]) => {
        const node = Math.atan2(members.reduce((t, m) => t + Math.sin(m.azimuth), 0), members.reduce((t, m) => t + Math.cos(m.azimuth), 0));
        const along = (node + 2 * Math.PI) % (2 * Math.PI);
        return { key, members, node, along: along > 2 * Math.PI - .6 ? along - 2 * Math.PI : along };
      }).sort((a, b) => a.along - b.along);
      // figure3D(L, k): the rings' tilt scaled by k (the morph's rise); at 1 the full tilt (the points kept here).
      const narrowFigure = orbitNarrow();
      if (!narrowFigure) orbit.tuned = null;
      // (`fast`: the canvas is being resized and there is a spread from the size before to start from: see orbitSpread)
      const fast = narrowFigure && orbit.fast && !!orbit.tuned;
      // (`tune`: a narrow panel's spread (orbitSpread): the ring's radius as a share of the unit, and how far each member has moved round it.)
      const rings = groups.map((group, gi) => {
        const tilt = ORBIT_INCLINATIONS[gi % ORBIT_INCLINATIONS.length], node = group.node, saved = narrowFigure ? orbit.tuned?.get(group.key) : null, tune = saved ? { scale: saved.scale, turn: saved.turn, shift: new Map(saved.shift) } : { scale: 1, turn: 0, shift: new Map() };
        const ring = k => {
          const inc = tilt * k, n = [Math.sin(node), Math.cos(node), 0], m = [Math.cos(node) * Math.cos(inc), -Math.sin(node) * Math.cos(inc), Math.sin(inc)], z = tune.scale;
          const at = u => { const x = Math.cos(u) * n[0] + Math.sin(u) * m[0], y = Math.cos(u) * n[1] + Math.sin(u) * m[1], c = Math.cos(tune.turn), s = Math.sin(tune.turn); return [z * (x * c + y * s), z * (-x * s + y * c), z * Math.sin(u) * m[2]]; };
          const place = new Map(group.members.map(member => { const beta = member.azimuth - node; return [member.name, at(Math.atan2(Math.sin(beta), Math.cos(beta) * Math.cos(inc)) + (tune.shift.get(member.name) || 0))]; }));
          return { at, place };
        };
        ring(1).place.forEach((point, name) => points.set(name, point));
        return { key: group.key, ring, group, tune, tilt, node };
      });
      // The moons (n119, n118 ruling 4): the agents under another agent (agents[].parent) round their planet, each on
      // an orbit of its own: moons ordered by name, i = 0 .. n-1; the plane the single ring had, turned about the vertical axis
      // through the planet by 360 i / n degrees; the radius times 1 + .14 i; the phase 360 i / n degrees at time 0.
      const moons = new Map();
      positions.forEach((p, name) => {
        if (!orbitIsMoon(name, p)) return;
        if (!moons.has(p.parent)) moons.set(p.parent, []);
        moons.get(p.parent).push(name);
      });
      moons.forEach((names, lead) => {
        names.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        // The ring's plane: across the planet's way round the sun, and out from the sun tilted MOON_TILT up from the
        // figure's plane (seen from above, it is narrow toward and away from the sun, where the canvas is short).
        const q = points.get(lead) || [1, 0, 0], h = Math.hypot(q[0], q[1]) || 1;
        const axes = [[-q[1] / h, q[0] / h, 0], [q[0] / h * Math.cos(MOON_TILT), q[1] / h * Math.cos(MOON_TILT), Math.sin(MOON_TILT)]];
        const orbits = names.map((name, i) => {
          const t = 2 * Math.PI * i / names.length, c = Math.cos(t), s = Math.sin(t);
          return { name, grow: 1 + MOON_GROW * i, phase: t, axes: axes.map(v => [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]]) };
        });
        const rest = orbitMoonRadius(lead, names);
        moons.set(lead, { names, radius: rest, rest, orbits });
      });
      // The sun at the middle of the canvas the details leave, the rings as wide as the 2D view's agents are from it,
      // narrower where anything drawn round an agent would leave that canvas at some turn or elevation (orbitFit).
      const frame = orbit.frame || { x: hub.x, y: hub.y, room: null }, wide = count ? total / count * 1.08 : 180;
      points.set(hubName, [0, 0, 0]);
      const fitNow = probe => { moons.forEach(ring => { ring.radius = ring.rest; }); return frame.room ? orbitFit(frame.room, wide, points, moons, probe) : { radius: wide, moonScale: 1, fits: true }; };
      let fitted = fitNow();
      // A narrow panel: the planets are spread round their rings so no two discs (nor an implementer's name) meet at the home view. The
      // spread is made for the size the figure was fitted to and kept when the figure still fits with the planets where it put them; when
      // not, the figure is fitted again (smaller) and the planets spread again, a few times at most.
      if (narrowFigure && frame.room) {
        for (let round = 0; round < 6; round++) {
          moons.forEach(ring => { ring.radius = ring.rest * fitted.moonScale; });
          orbitSpread({ rings, points, moons, frame, radius: fitted.radius, stretch: fitted.stretch || 1, wide, fast });
          rings.forEach(item => item.ring(1).place.forEach((point, name) => points.set(name, point)));
          if (fitNow(fitted).fits) break;
          fitted = fitNow();
        }
      }
      const { radius, moonScale } = fitted;
      moons.forEach(ring => { ring.radius *= moonScale; });
      orbit.figure = { rings, points, moons, hub: { x: frame.x, y: frame.y }, radius, stretch: fitted.stretch || 1, shrink: Math.max(.6, radius / wide), fast };
      return orbit.figure;
    }
    // The spread of a narrow panel's 3D figure (n120): at the home view (turn 0, ORBIT_ELEVATION_NARROW) no two planet discs meet, an
    // implementer's name under its planet meets no disc or other name, and nothing is under the figures on top or the controls or outside the
    // canvas. Each planet can only move along its own ring (`tune.shift`, in radians) and each ring can be smaller (`tune.scale`): the
    // planets are tried at 48 places round their rings, the worst-placed first, then the rings at smaller radii, a few times over. A
    // planet turning away from the home view may pass behind another; its name then waits to be free again (placeLabels' hold) or hides.
    // While the canvas is being resized (`fast`, from orbitQuick) the spread starts from the one made for the size before and only descends
    // (no cooling search, which takes a fifth of a second or more; the other names are left out at once when the size before had none),
    // so a drag of the pane's edge does not wait on every step; the full spread is made once, ORBIT_POLISH_MS after the last change.
    function orbitSpread({ rings, moons, frame, radius: R, stretch: S, fast }) {
      const elevation = orbitHome(), ce = Math.cos(elevation), se = Math.sin(elevation), room = frame.room, k = camera.scale || 1, flat = READABLE < READABLE_FULL;
      const view = q => { const up = q[1] * se + q[2] * ce, d = -q[1] * ce + q[2] * se, pk = ORBIT_PERSPECTIVE / (ORBIT_PERSPECTIVE - d); return { x: q[0] * pk * R, y: -up * pk * R * S, s: 1 + .3 * (d + 1) / 2 }; };
      const covers = viewport.clientWidth > 0 ? coverRects().map(c => ({ left: (c.left - 4 - camera.x) / k - frame.x, right: (c.right + 4 - camera.x) / k - frame.x, top: (c.top - 4 - camera.y) / k - frame.y, bottom: (c.bottom + 4 - camera.y) / k - frame.y })) : [];
      const sizeOf = (name, kind) => { const node = nodes.get(name), label = node?.querySelector(':scope > .ag-agent-name'), size = label && labelSize(label, kind); return size ? { w: size.w + costExtra(node) + 2 * LABEL_PAD, h: size.h + LABEL_PAD } : { w: 90, h: 16 }; };
      const hubP = positions.get(hubName), hubR = (Number(hubP?.r) || 40) * 1.15, hubSize = sizeOf(hubName, 'hub');
      const fixed = [{ discs: [{ x: 0, y: 0, r: hubR + 2 }], box: { left: -hubSize.w / 2, right: hubSize.w / 2, top: hubR + LABEL_GAP, bottom: hubR + LABEL_GAP + hubSize.h } }];
      const discGap = (a, b) => Math.max(0, a.r + b.r + 6 - Math.hypot(a.x - b.x, a.y - b.y));
      const boxDisc = (box, d) => Math.max(0, d.r + 6 - Math.hypot(d.x - Math.max(box.left, Math.min(d.x, box.right)), d.y - Math.max(box.top, Math.min(d.y, box.bottom))));
      const boxBox = (a, b) => { const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left) + 6, oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) + 6; return ox > 0 && oy > 0 ? Math.min(ox, oy) : 0; };
      const between = (a, b) => {
        let sum = 0;
        a.discs.forEach(x => b.discs.forEach(y => { sum += discGap(x, y); }));
        if (a.box) b.discs.forEach(y => { sum += boxDisc(a.box, y); });
        if (b.box) a.discs.forEach(x => { sum += boxDisc(b.box, x); });
        if (a.box && b.box) sum += boxBox(a.box, b.box);
        return sum;
      };
      const alone = a => {
        let sum = 0;
        a.discs.forEach(d => {
          sum += Math.max(0, d.x + d.r - room.right) + Math.max(0, -room.left - (d.x - d.r)) + Math.max(0, -room.top - (d.y - d.r)) + Math.max(0, d.y + d.r - room.bottom);
          covers.forEach(c => { sum += boxDisc(c, d); });
        });
        if (a.box) {
          sum += Math.max(0, a.box.right - room.right) + Math.max(0, -room.left - a.box.left) + Math.max(0, -room.top - a.box.top) + Math.max(0, a.box.bottom - room.bottom);
          covers.forEach(c => { sum += boxBox(c, a.box); });
        }
        return sum;
      };
      const bodies = [];
      rings.forEach(item => item.group.members.forEach(member => {
        const p = positions.get(member.name), node = nodes.get(member.name), impl = !!node?.dataset.iloop, beta = member.azimuth - item.node;
        if (!p) return;
        bodies.push({ name: member.name, item, p, impl, base: Math.atan2(Math.sin(beta), Math.cos(beta) * Math.cos(item.tilt)), size: sizeOf(member.name, node?.classList.contains('ag-council-lead') || node?.classList.contains('ag-team-lead') ? 'lead' : ''), moons: moons.get(member.name) || null, shift: item.tune.shift.get(member.name) || 0, parts: null });
      }));
      let named = true;
      const partsAt = (body, shift) => {
        const v = view(body.item.ring(1).at(body.base + shift)), discs = [{ x: v.x, y: v.y, r: (body.p.r + (body.impl ? 11 : 4)) * v.s }];
        let box = null;
        // (its name under it: an implementer's always, the others' when `named`: so the other names, first in line, leave the implementers' places free)
        if (body.impl || named) { const ls = flat ? 1 : v.s, w = body.size.w * ls, top = v.y + (body.p.r + (body.impl ? 9 : 3)) * v.s + 1 + LABEL_GAP; box = { left: v.x - w / 2, right: v.x + w / 2, top, bottom: top + body.size.h * ls }; }
        // (its moons, where they are at the home view with the moons' lap at its start)
        if (body.moons) body.moons.orbits.forEach(orb => { const o = orbitAim(orbitMoonAt(orb, 0), 0, elevation), reach = body.moons.radius * orb.grow; discs.push({ x: v.x + o.x * reach * v.s, y: v.y - o.up * reach * v.s, r: orbitDisc(orb.name) * v.s + 4 }); });
        return { discs, box };
      };
      const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
      const cost = (body, parts) => {
        let sum = 0;
        fixed.forEach(other => { const v = between(parts, other); sum += v * v; });
        bodies.forEach(other => { if (other !== body) { const v = between(parts, other.parts); sum += v * v; } });
        const v = alone(parts);
        return sum + v * v;
      };
      const refresh = () => bodies.forEach(body => { body.parts = partsAt(body, body.shift); });
      const solve = () => {
      refresh();
      const STEPS = 96;
      const descend = () => { for (let pass = 0; pass < 40; pass++) {
        let moved = false;
        bodies.map(body => ({ body, load: cost(body, body.parts) })).sort((a, b) => b.load - a.load || (a.body.name < b.body.name ? -1 : 1)).forEach(({ body }) => {
          const prior = shift => .6 * Math.abs(wrap(shift));
          let best = cost(body, body.parts) + prior(body.shift), bestShift = body.shift, bestParts = body.parts;
          const tries = [];
          for (let i = 0; i < STEPS; i++) tries.push(wrap(i * 2 * Math.PI / STEPS));
          [-.12, -.06, -.03, .03, .06, .12].forEach(by => tries.push(body.shift + by));
          tries.forEach(shift => { const parts = partsAt(body, shift), c = cost(body, parts) + prior(shift); if (c < best - 1e-6) { best = c; bestShift = shift; bestParts = parts; } });
          if (bestShift !== body.shift) { body.shift = bestShift; body.parts = bestParts; moved = true; }
        });
        rings.forEach(item => {
          const mine = bodies.filter(body => body.item === item), total = () => mine.reduce((sum, body) => sum + cost(body, body.parts), 0) + 3 * (1 - item.tune.scale) + 2 * Math.abs(wrap(item.tune.turn));
          const before = [item.tune.scale, item.tune.turn];
          let best = total(), bestAt = before;
          [0, .26, -.26, .52, -.52, .79, -.79, 1.05, -1.05, 1.57, -1.57, 2.09, -2.09, 3.14].forEach(turn => [1, .92, .84, .76, .68, .6].forEach(scale => {
            item.tune.scale = scale; item.tune.turn = turn; mine.forEach(body => { body.parts = partsAt(body, body.shift); });
            const c = total();
            if (c < best - 1e-6) { best = c; bestAt = [scale, turn]; }
          }));
          [item.tune.scale, item.tune.turn] = bestAt; mine.forEach(body => { body.parts = partsAt(body, body.shift); });
          if (bestAt[0] !== before[0] || bestAt[1] !== before[1]) moved = true;
        });
        if (!moved) break;
      } };
      const energy = () => bodies.reduce((sum, body) => sum + cost(body, body.parts), 0);
      const save = () => ({ shifts: bodies.map(body => body.shift), rings: rings.map(item => [item.tune.scale, item.tune.turn]), energy: energy() });
      const restore = state => { bodies.forEach((body, i) => { body.shift = state.shifts[i]; }); rings.forEach((item, i) => { [item.tune.scale, item.tune.turn] = state.rings[i]; }); refresh(); };
      descend();
      // Still some meeting (the planets can only move along their rings, one at a time): a cooling random search from there (the same
      // seed every time, so a figure is the same whenever it is drawn), kept only when it ends better.
      let best = save(), seed = 1234567;
      const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
      for (let round = 0; round < (fast ? 0 : 4) && best.energy > 1; round++) {
        const N = 5000, hot = 60, cold = .3;
        for (let i = 0; i < N; i++) {
          const heat = hot * Math.pow(cold / hot, i / N), reach = Math.PI * (.08 + .92 * heat / hot);
          if (random() < .85) {
            const body = bodies[Math.floor(random() * bodies.length)], shift = wrap(body.shift + (random() - .5) * 2 * reach), was = cost(body, body.parts), parts = partsAt(body, shift), now = cost(body, parts);
            if (now <= was || random() < Math.exp((was - now) / heat)) { body.shift = shift; body.parts = parts; }
          } else {
            const item = rings[Math.floor(random() * rings.length)], mine = bodies.filter(body => body.item === item), was = mine.reduce((sum, body) => sum + cost(body, body.parts), 0), at = [item.tune.scale, item.tune.turn];
            item.tune.scale = clamp(at[0] + (random() - .5) * .3, .6, 1); item.tune.turn = wrap(at[1] + (random() - .5) * reach);
            mine.forEach(body => { body.parts = partsAt(body, body.shift); });
            const now = mine.reduce((sum, body) => sum + cost(body, body.parts), 0);
            if (!(now <= was || random() < Math.exp((was - now) / heat))) { [item.tune.scale, item.tune.turn] = at; mine.forEach(body => { body.parts = partsAt(body, body.shift); }); }
          }
        }
        descend();
        const now = save();
        if (now.energy < best.energy) best = now;
        else restore(best);
      }
      restore(best);
      return best.energy;
      };
      // Every name first; when no spread has room for all of them, the implementers' alone.
      const restart = () => { bodies.forEach(body => { body.shift = 0; }); rings.forEach(item => { item.tune.scale = 1; item.tune.turn = 0; }); };
      named = !(fast && orbit.tuned.named === false);
      let energy = solve();
      if (energy > 1 && named) {
        named = false;
        if (!fast) restart();
        energy = solve();
      }
      if (energy > 1 && fast) { restart(); solve(); }
      bodies.forEach(body => { body.item.tune.shift.set(body.name, body.shift); });
      // (kept for the next time the figure is made, at another size: it starts from this spread)
      orbit.tuned = new Map(rings.map(item => [item.key, { scale: item.tune.scale, turn: item.tune.turn, shift: new Map(item.tune.shift) }]));
      orbit.tuned.named = named;
    }
    // A moon: an agent whose snapshot names a parent (not the hub) drawn round it (a seat, not a group's member).
    function orbitIsMoon(name, p) { return !!p.parent && p.parent !== hubName && name !== hubName && !!orbit.base?.has(p.parent) && orbit.base.has(name) && shownAgents.get(name)?.parent === p.parent; }
    // A moon's radius in 3D (drawing units): MOON_DISC of its 2D radius (a planet's is its own).
    function orbitDisc(name) { const r = orbit.base?.get(name)?.r ?? positions.get(name)?.r ?? 0; return orbitIsMoon(name, positions.get(name) || {}) ? r * MOON_DISC : r; }
    // The innermost orbit's radius (drawing units; n118 ruling 5): the planet's radius + the largest moon's 3D radius +
    // MOON_CLEAR, so seen face on a moon's disc clears the planet's by MOON_CLEAR. The others are wider (MOON_GROW).
    function orbitMoonRadius(lead, names) {
      return (Number(positions.get(lead)?.r) || 0) + Math.max(...names.map(orbitDisc)) + MOON_CLEAR;
    }
    // A moon's place on its own orbit at `lap` (the clock's turn), as a 3D direction (unit length) round its planet: the
    // plane tilted MOON_TILT about the line across its planet's way (the group rings are tilted 0.6 rad or more about their
    // own node lines), turned about the vertical axis by the moon's share of a turn, the moon at its share of a turn ahead.
    function orbitMoonAt(orb, lap) { return orbitMoonDir(orb, orb.phase + lap); }
    function orbitMoonDir(orb, a) { const [u, w] = orb.axes, c = Math.cos(a), s = Math.sin(a); return [u[0] * c + w[0] * s, u[1] * c + w[1] * s, u[2] * c + w[2] * s]; }
    // A direction seen by the camera, without perspective: across, up the screen and depth (+ toward the camera).
    function orbitAim(v, turn, elevation) {
      const ct = Math.cos(turn), st = Math.sin(turn), ce = Math.cos(elevation), se = Math.sin(elevation);
      const x = v[0] * ct + v[1] * st, y = -v[0] * st + v[1] * ct;
      return { x, up: y * se + v[2] * ce, depth: -y * ce + v[2] * se };
    }
    // A panel under 520 px wide (the tall, narrow canvas): its 3D figure is seen from higher up (ORBIT_ELEVATION_NARROW) and spread
    // (orbitSpread), the camera's home tilt following the width; a camera the user has tilted is left as it is.
    function orbitNarrow() { return root.clientWidth > 0 && root.clientWidth < 520; }
    function orbitHome() { return orbitNarrow() ? ORBIT_ELEVATION_NARROW : ORBIT_ELEVATION; }
    function orbitHomeTake() { const home = orbitHome(); if (Math.abs(orbit.elevation - orbit.home) < 1e-9) orbit.elevation = home; orbit.home = home; }
    // The canvas the details leave, as the 3D figure has it: the sun at its middle (below the top band) and the room
    // from there to each side, in the drawing's units at the camera's scale. Taken again when the canvas changes size.
    function orbitFrame() {
      const W = viewport.clientWidth, H = viewport.clientHeight, s = camera.scale || 1, pad = 4, top = Math.max(pad, topInset());
      const cx = W / 2, cy = (top + H - pad) / 2, slack = 2 / s;
      return { size: W + 'x' + H, x: (cx - camera.x) / s, y: (cy - camera.y) / s, room: { left: (cx - pad) / s - slack, right: (W - pad - cx) / s - slack, top: (cy - top) / s - slack, bottom: (H - pad - cy) / s - slack } };
    }
    // The largest ring radius (at most `wide`) at which everything drawn round every agent stays in the room at every
    // turn and elevation (sampled every 7.5 degrees of both, the elevation from the plane to straight above): each
    // agent's point seen by that camera, and its reach (its circle, name and count, and its seats or members with
    // theirs, those offsets scaled by the figure's shrink) drawn at 1 + .3 (d + 1)/2 of its size at depth d; the sun
    // (depth 0) with its glow.
    function orbitFit(room, wide, points, moons, probe) {
      const base = orbit.base, seatsOf = new Map(), leads = [];
      positions.forEach((p, name) => {
        if (!base.has(name)) return;
        if (name !== hubName && p.parent && base.has(p.parent)) { if (!orbitIsMoon(name, p)) { if (!seatsOf.has(p.parent)) seatsOf.set(p.parent, []); seatsOf.get(p.parent).push(name); } }
        else leads.push(name);
      });
      // In a panel under 520 px the figure is fitted by the planets (circle, ring, the name's height under it), not by the width of their
      // names: it fills the canvas as the 2D fit does, and a name with no room beside the others is hidden (labelsPlace).
      const narrow3d = root.clientWidth > 0 && root.clientWidth < 520, extent = p => { const e = extentOf(p); return narrow3d ? { ...e, left: -(p.r + 14), right: p.r + 14 } : e; };
      const reach = (name, shrink) => {
        const p = positions.get(name), l = base.get(name), b = { ...extent(p) };
        if (name === hubName) { const glow = (Number(p.r) || 0) * 2.4; b.left = Math.min(b.left, -glow); b.right = Math.max(b.right, glow); b.top = Math.min(b.top, -glow); b.bottom = Math.max(b.bottom, glow); }
        (seatsOf.get(name) || []).forEach(seat => {
          const o = base.get(seat), e = extent(positions.get(seat)), dx = (o.x - l.x) * shrink, dy = (o.y - l.y) * shrink;
          b.left = Math.min(b.left, dx + e.left); b.right = Math.max(b.right, dx + e.right); b.top = Math.min(b.top, dy + e.top); b.bottom = Math.max(b.bottom, dy + e.bottom);
        });
        return b;
      };
      const views = [];
      for (let t = 0; t < 48; t++) for (let e = 0; e <= 12; e++) { const T = t * Math.PI / 24, E = e * Math.PI / 24; views.push([Math.cos(T), Math.sin(T), Math.cos(E), Math.sin(E)]); }
      // A planet's moons: what they take up round their own places (each at most .15 MOON_DEPTH larger than its
      // planet), and, in each view, how far across and up each moon's orbit reaches (an ellipse: its two axes seen).
      const moonReach = new Map();
      moons?.forEach((ring, lead) => {
        const m = 1 + .15 * MOON_DEPTH, b = { left: 0, right: 0, top: 0, bottom: 0 };
        ring.names.forEach(moon => { const q0 = positions.get(moon), d0 = orbitDisc(moon), e = { left: narrow3d ? -d0 - 10 : Math.min(-d0 - 10, q0.labelMin ?? -40), right: narrow3d ? d0 + 10 : Math.max(d0 + 10, q0.labelMax ?? 40), top: -d0 - 10, bottom: d0 + MOON_LABEL + 5 }; b.left = Math.min(b.left, m * e.left); b.right = Math.max(b.right, m * e.right); b.top = Math.min(b.top, m * e.top); b.bottom = Math.max(b.bottom, m * e.bottom); });
        moonReach.set(lead, { ...b, radius: ring.radius, orbits: ring.orbits });
      });
      const seen = new Map(leads.map(name => {
        const q = name === hubName ? null : points.get(name);
        if (!q) return [name, [{ x: 0, up: 0, size: 1.15 }]];
        return [name, views.map(([ct, st, ce, se]) => {
          const x = q[0] * ct + q[1] * st, y = -q[0] * st + q[1] * ct, up = y * se + q[2] * ce, d = -y * ce + q[2] * se, k = ORBIT_PERSPECTIVE / (ORBIT_PERSPECTIVE - d);
          const reaches = (moonReach.get(name)?.orbits || []).map(({ axes, grow }) => { const a = orbitAim(axes[0], Math.atan2(st, ct), Math.atan2(se, ce)), c = orbitAim(axes[1], Math.atan2(st, ct), Math.atan2(se, ce)); return { across: grow * Math.hypot(a.x, c.x), high: grow * Math.hypot(a.up, c.up) }; });
          return { x: x * k, up: up * k, size: 1 + .3 * (d + 1) / 2, reaches };
        })];
      }));
      let stretch = 1; // (a narrow panel's figure is taller than it is wide: the up axis times `stretch`)
      const fits = (R, mu = 1) => {
        const shrink = Math.max(.6, R / wide);
        return leads.every(name => {
          const b = reach(name, shrink), o = moonReach.get(name);
          return seen.get(name).every(({ x, up, size, reaches }) => {
            let { left, right, top, bottom } = b;
            if (o) reaches.forEach(({ across, high }) => { const w = o.radius * mu * across, h = o.radius * mu * high; left = Math.min(left, -w + o.left); right = Math.max(right, w + o.right); top = Math.min(top, -h + o.top); bottom = Math.max(bottom, h + o.bottom); });
            return R * x + size * right <= room.right && R * x + size * left >= -room.left && -R * stretch * up + size * top >= -room.top && -R * stretch * up + size * bottom <= room.bottom;
          });
        });
      };
      // (`probe`: only whether the figure as it was fitted before still fits with these points)
      if (probe) { stretch = probe.stretch || 1; return { ...probe, fits: fits(probe.radius, probe.moonScale) }; }
      const largest = mu => {
        if (fits(wide, mu)) return wide;
        let low = 0, high = wide;
        for (let i = 0; i < 24; i++) { const mid = (low + high) / 2; if (fits(mid, mu)) low = mid; else high = mid; }
        return low;
      };
      // The moons' orbits at rest size (n119) unless that leaves the figure under MOON_ROOM of the size it has with its
      // moons drawn at their planets: then their rings are as much smaller as that size needs (the moons may touch).
      // A narrow panel: the figure is as tall as the canvas lets it be (at most ORBIT_STRETCH_MAX times its width), once its size is settled.
      const taller = result => {
        if (!narrow3d) return result;
        const was = fits(result.radius, result.moonScale);
        if (!was) return result;
        let low = 1, high = ORBIT_STRETCH_MAX;
        stretch = high;
        if (!fits(result.radius, result.moonScale)) { stretch = 1; for (let i = 0; i < 16; i++) { const mid = (low + high) / 2; stretch = mid; if (fits(result.radius, result.moonScale)) low = mid; else high = mid; } stretch = low; }
        return { ...result, stretch };
      };
      const free = largest(1);
      if (!moons?.size) return taller({ radius: Math.max(free, wide * .1), moonScale: 1 });
      const least = largest(0) * MOON_ROOM;
      if (free >= least) return taller({ radius: Math.max(free, wide * .1), moonScale: 1 });
      let low = 0, high = 1;
      for (let i = 0; i < 16; i++) { const mid = (low + high) / 2; if (fits(least, mid)) low = mid; else high = mid; }
      // (never under MOON_FLOOR of the rest radius: the figure takes what is left, so the orbits stay readable)
      const scale = Math.max(low, narrow3d ? MOON_FLOOR_NARROW : MOON_FLOOR);
      return taller({ radius: Math.max(largest(scale), wide * .1), moonScale: scale });
    }
    // The canvas changed size while 3D is shown (the details opened or closed, the pane resized): the figure is fitted
    // again into the new canvas (scheduleResize's part, after the 2D camera has been placed).
    function orbitRefit() {
      if (!orbit.shown || !orbit.frame || orbit.frame.size === viewport.clientWidth + 'x' + viewport.clientHeight) return;
      // The figure is fitted for the camera as it is now (the canvas may have moved under the figures and the camera
      // with it): the drawing shows that camera, not the one from before (n119: moons reach the canvas' edges).
      orbitQuick(); orbitAutoCamera(); orbit.frame = orbitFrame(); orbit.figure = null; orbitHomeTake(); orbitProject(); transform(); orbit.dirty = true; orbitRequest();
    }
    // A narrow canvas with the automatic view: the camera is fitted to the 2D places as the 2D rules fit it (else a figure fitted at the scale of
    // a wider canvas has no room at a small width, which a fresh load of that width has). The user's own view is left as it is.
    function orbitAutoCamera() { if (orbit.shown && orbitNarrow() && camera.initialized && !camera.own && orbit.base) fitView(false); }
    // The canvas is changing size (the layout it makes in 2D too): spreads are searched for briefly (orbitSpread's `fast`) until the size
    // has not changed for ORBIT_POLISH_MS, when the full spread is made once.
    function orbitQuick() {
      if (!orbit.shown) return;
      orbit.fast = true;
      if (orbit.polish) { clearTimeout(orbit.polish); timers.delete(orbit.polish); }
      orbit.polish = later(() => {
        orbit.polish = null;
        // (a resize still waiting, or a canvas the figure was not fitted to yet: not now)
        if (orbit.shown && (resizeFrame !== null || (orbit.frame && orbit.frame.size !== viewport.clientWidth + 'x' + viewport.clientHeight))) { orbitQuick(); return; }
        orbit.fast = false;
        if (!orbit.shown || !orbit.figure?.fast) return;
        orbit.figure = null; orbitProject(); transform(); orbit.dirty = true; orbitRequest();
      }, ORBIT_POLISH_MS);
    }
    // The figure k of the way up (figure3D(L, k)): each ring's line and its agents' points, the hub at the middle.
    function orbitRise(figure, k) {
      if (k >= 1) return { rings: figure.rings.map(ring => ({ key: ring.key, at: ring.ring(1).at })), points: figure.points };
      const points = new Map([[hubName, [0, 0, 0]]]), rings = figure.rings.map(item => { const ring = item.ring(k); ring.place.forEach((point, name) => points.set(name, point)); return { key: item.key, at: ring.at }; });
      return { rings, points };
    }
    // The camera: the figure turned by `turn` round its upright axis, seen from `elevation` above its plane (PI/2:
    // straight above, as the 2D view). -> stage point and depth (+1 nearest, -1 farthest).
    function orbitCamera(figure, turn, elevation) {
      const ct = Math.cos(turn), st = Math.sin(turn), ce = Math.cos(elevation), se = Math.sin(elevation), R = figure.radius, S = figure.stretch || 1;
      return p => {
        const x = p[0] * ct + p[1] * st, y = -p[0] * st + p[1] * ct, up = y * se + p[2] * ce, depth = -y * ce + p[2] * se;
        const s = ORBIT_PERSPECTIVE / (ORBIT_PERSPECTIVE - depth);
        return { x: figure.hub.x + x * s * R, y: figure.hub.y - up * s * R * S, depth };
      };
    }
    // Where everything is now (no drawing): `positions` gets each agent's place on screen, `orbit.depth` its depth.
    // The morph (the terminal's morphCamera): the camera stays at the 3D angle; the figure rises k of the way
    // (orbitRise) and each point goes in a straight line on screen from its 2D place (here the agent's own 2D place,
    // and for a ring its circle seen from straight above) to where the camera shows it, k of the way.
    function orbitProject() {
      const e = orbit.k, figure = orbitFigure(), risen = orbitRise(figure, e), full = new Map();
      orbit.view = { turn: orbit.turn, elevation: orbit.elevation, risen };
      const camera3d = orbitCamera(figure, orbit.view.turn, orbit.view.elevation);
      const project = p => { const q = camera3d(p), fx = figure.hub.x + p[0] * figure.radius, fy = figure.hub.y - p[1] * figure.radius; return { x: fx + (q.x - fx) * e, y: fy + (q.y - fy) * e, depth: q.depth }; };
      orbit.depth.clear();
      positions.forEach((p, name) => {
        if (!orbit.base.has(name)) orbit.base.set(name, { x: p.x, y: p.y, r: p.r });
        const point = risen.points.get(name);
        if (point) { full.set(name, camera3d(point)); return; }
        if (!(p.parent && orbit.base.has(p.parent))) full.set(name, { ...orbit.base.get(name), depth: 0 });
      });
      const moonOf = new Map();
      figure.moons.forEach((ring, lead) => ring.orbits.forEach(orb => moonOf.set(orb.name, { lead, ring, orb })));
      orbit.moonOf = moonOf;
      positions.forEach((p, name) => {
        if (full.has(name) || moonOf.has(name)) return;
        // A seat or a member: round its lead as in 2D, at its lead's depth and size.
        const lead = full.get(p.parent) || { ...orbit.base.get(p.parent), depth: 0 }, b = orbit.base.get(name), l = orbit.base.get(p.parent), size = (1 + .3 * (lead.depth + 1) / 2) * figure.shrink;
        full.set(name, { x: lead.x + (b.x - l.x) * size, y: lead.y + (b.y - l.y) * size, depth: lead.depth + 1e-4 });
      });
      // A moon (n119): on its own orbit round its planet at the moons' phase, the orbit's radius times its planet's size; its depth
      // its planet's, a little nearer on the near half of its ring and farther on the far half (MOON_DEPTH: it passes in
      // front of its planet and behind it, and is sized as a planet there).
      moonOf.forEach(({ lead: name, ring, orb }, moon) => {
        const lead = full.get(name) || { ...orbit.base.get(name), depth: 0 }, size = 1 + .3 * (lead.depth + 1) / 2;
        const o = orbitAim(orbitMoonAt(orb, orbit.moon), orbit.view.turn, orbit.view.elevation), R = ring.radius * orb.grow;
        full.set(moon, { x: lead.x + o.x * R * size, y: lead.y - o.up * R * size, depth: lead.depth + o.depth * MOON_DEPTH });
      });
      positions.forEach((p, name) => {
        const b = orbit.base.get(name), q = full.get(name);
        p.x = b.x + (q.x - b.x) * e; p.y = b.y + (q.y - b.y) * e;
        // A moon's disc shrinks with the morph to MOON_DISC of its 2D radius (and grows back); a planet's is as it was.
        if (moonOf.has(name)) p.r = b.r * (1 - (1 - MOON_DISC) * e);
        orbit.depth.set(name, { z: q.depth, s: 1 + e * .3 * (q.depth + 1) / 2, mix: e * orbitMix(q.depth) });
      });
      orbit.full = full;
      return project;
    }
    // The terminal's DEPTH_MIX (its six levels, far to near, toward the muted colour), here continuous in depth.
    function orbitMix(depth) {
      const x = clamp((depth + 1) / 2 * 6 - .5, 0, 5), i = Math.min(4, Math.floor(x));
      return ORBIT_DEPTH_MIX[i] + (ORBIT_DEPTH_MIX[i + 1] - ORBIT_DEPTH_MIX[i]) * (x - i);
    }
    // positionNode's part: an agent's size for its depth ('' in 2D), its colour mixed toward the muted one (not while
    // it works, as in the terminal), its light.
    function orbitNode(node, name) {
      const d = orbit.shown && orbit.depth.get(name), label = node.querySelector(':scope > .ag-agent-name');
      if (d && orbit.moonOf?.has(name)) orbitMoonBody(node, positions.get(name), d);
      if (label?.hasAttribute('transform') && label.dataset.flat !== '1') label.removeAttribute('transform'); // (labelsPlace puts every name where it is free)
      if (!d) { if (node.style.opacity) node.style.opacity = ''; return ''; }
      const core = node.querySelector(':scope > .ag-core');
      let mix = 0;
      if (core && name !== hubName) {
        let mixer = node.querySelector(':scope > .ag-depth-mix');
        if (!mixer) mixer = svg('circle', { class: 'ag-depth-mix' });
        if (core.nextElementSibling !== mixer) core.after(mixer); // (paint order: core, mixer, light and shade, rim, symbols)
        mix = node.dataset.busy && node.dataset.busy !== '0' ? 0 : d.mix;
        mixer.setAttribute('r', core.getAttribute('r')); mixer.style.opacity = mix.toFixed(3);
      }
      orbitLight(node, name, mix, d);
      return d.s > 1.0005 ? ' scale(' + d.s.toFixed(4) + ')' : '';
    }
    // A moon's disc and what scales with it (its ring, halo, inner dot, count and alert marks) at the radius it has now
    // (renderNodes sets them from the 2D radius), its name under it at the same size as ever; the pick target (the halo)
    // never under MOON_PICK px on screen.
    function orbitMoonBody(node, p, d) {
      const r = p.r, was = orbit.base.get(node.dataset.agent)?.r || r, k = r / was;
      node.querySelector(':scope > .ag-core')?.setAttribute('r', r);
      node.querySelector(':scope > .ag-ping')?.setAttribute('r', r);
      node.querySelector(':scope > .ag-halo')?.setAttribute('r', Math.max(p.seat ? seatHalo(r) : r + 8, MOON_PICK / ((camera.scale || 1) * d.s)).toFixed(2));
      node.querySelector(':scope > .ag-spark')?.setAttribute('r', ((p.seat ? seatSpark(was) : 4) * k).toFixed(2));
      for (const kept of [':scope > .ag-zone-mark', ':scope > .ag-model-mark']) {
        const item = node.querySelector(kept);
        if (item) { if (Math.abs(k - 1) > .005) item.setAttribute('transform', 'scale(' + k.toFixed(3) + ')'); else item.removeAttribute('transform'); }
      }
      const mark = node.querySelector(':scope > .ag-alert'); if (mark) { mark.setAttribute('cx', -r * .72); mark.setAttribute('cy', -r * .72); }
      const badge = node.querySelector(':scope > .ag-busy-count'), corner = (r + 10) * Math.SQRT1_2;
      if (badge) { badge.setAttribute('x', corner); badge.setAttribute('y', -corner); }
    }
    // Nearer agents over farther ones (and their names): the node order follows depth, moved without losing focus.
    // Without depth (back in 2D) the order is the one 2D had (orbit.dom), any agent added meanwhile after it.
    function orbitOrder(byDepth) {
      const list = [...nodes].filter(([, node]) => node.parentNode === nodeLayer), was = new Map((orbit.dom || []).map((node, i) => [node, i]));
      if (byDepth) list.sort((a, b) => ((orbit.depth.get(a[0])?.z ?? 0) - (orbit.depth.get(b[0])?.z ?? 0)) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); // (equal depths: by name, so the order never depends on how the agents arrived)
      else list.sort((a, b) => (was.get(a[1]) ?? Infinity) - (was.get(b[1]) ?? Infinity));
      const order = list.map(([name]) => name).join('\n');
      if (order === orbit.order) return;
      orbit.order = order;
      const focused = document.activeElement;
      list.forEach(([, node]) => { if (nodeLayer.moveBefore) nodeLayer.moveBefore(node, null); else nodeLayer.append(node); });
      if (focused && focused !== document.activeElement && focused.isConnected) focused.focus({ preventScroll: true });
    }
    // The rings: each a thin line, its far half fainter; they rise with the morph and fade in and out with it.
    function orbitRings(project) {
      const figure = orbit.view.risen, shown = new Set();
      orbitLayer.style.opacity = orbitFrontLayer.style.opacity = orbit.k < .999 ? orbit.k.toFixed(3) : '';
      const sun = positions.get(hubName), sunScale = orbit.depth.get(hubName)?.s || 1, sunZ = orbit.depth.get(hubName)?.z ?? 0, sunR = sun ? (Number(sun.r) || 0) * sunScale : 0;
      figure.rings.forEach(ring => {
        shown.add(ring.key);
        let view = [...orbitLayer.children].filter(item => item.dataset.group === ring.key);
        if (view.length !== 2) { view.forEach(item => item.remove()); view = ['near', 'far'].map(side => svg('path', { class: 'ag-orbit-ring', 'data-group': ring.key, 'data-side': side })); orbitLayer.append(...view); }
        const parts = { near: '', far: '' }, steps = 96;
        // The part of the near half over the sun's disc (clear of any other disc) is drawn again over the agents.
        let last = null, cross = '', pen = false;
        for (let i = 0; i <= steps; i++) {
          const q = project(ring.at(i / steps * 2 * Math.PI)), side = q.depth >= 0 ? 'near' : 'far', xy = q.x.toFixed(1) + ' ' + q.y.toFixed(1);
          if (last && last.side === side) parts[side] += ' L ' + xy;
          else { if (last) parts[last.side] += ' L ' + xy; parts[side] += ' M ' + (last ? last.xy : xy) + (last ? ' L ' + xy : ''); }
          last = { side, xy };
          if (sunR && side === 'near' && Math.hypot(q.x - sun.x, q.y - sun.y) < sunR && !orbitCovered(q.x, q.y, hubName, sunZ)) { cross += (pen ? ' L ' : ' M ') + xy; pen = true; } else pen = false;
        }
        view[0].setAttribute('d', parts.near.trim()); view[1].setAttribute('d', parts.far.trim());
        orbitCrossView('g:' + ring.key, 'ag-orbit-cross', { 'data-group': ring.key }).setAttribute('d', cross.trim());
      });
      [...orbitLayer.children].forEach(item => { if (item.classList.contains('ag-orbit-ring') && !shown.has(item.dataset.group)) item.remove(); });
      orbitCrossPrune('g:', new Set([...shown].map(key => 'g:' + key)));
      orbitMoonRings();
    }
    // The path over the agents for one ring (made once, its `d` set each frame; '' draws nothing).
    function orbitCrossView(key, name, attrs) {
      let view = orbitCross.get(key);
      if (!view) { view = svg('path', { class: name, ...attrs }); orbitFrontLayer.append(view); orbitCross.set(key, view); }
      return view;
    }
    function orbitCrossPrune(prefix, keep) { orbitCross.forEach((view, key) => { if (key.startsWith(prefix) && !keep.has(key)) { view.remove(); orbitCross.delete(key); } }); }
    // Whether the disc of an agent nearer than `minZ` (the depth of the body drawn over: the sun's 0, a planet's own; not `skip` itself) covers
    // this point, so a ring or the sun's corona drawn over that body leaves it alone, while a planet behind it never does.
    function orbitCovered(x, y, skip, minZ) {
      for (const [name, p] of positions) {
        if (name === skip || !nodes.has(name)) continue;
        const d = orbit.depth.get(name); if (!d || !(d.z > minZ)) continue;
        if (Math.hypot(x - p.x, y - p.y) < (Number(p.r) || 0) * d.s + 2) return true;
      }
      return false;
    }
    // The moons' orbits (n119, n118 ruling 4): one thin line for each moon round its planet, in the moon's own plane and at its
    // own radius, its far half (behind the planet) fainter, from its circle seen from straight above round the planet's 2D
    // place to where the camera shows it, with the morph.
    function orbitMoonRings() {
      const figure = orbitFigure(), e = orbit.k, shown = new Set();
      figure.moons.forEach((ring, lead) => {
        const q = orbit.full?.get(lead), b = orbit.base.get(lead);
        if (!q || !b) return;
        ring.orbits.forEach(orb => {
          shown.add(orb.name);
          let view = [...orbitLayer.children].filter(item => item.dataset.moon === orb.name);
          if (view.length !== 2) { view.forEach(item => item.remove()); view = ['near', 'far'].map(side => svg('path', { class: 'ag-moon-ring', 'data-moons': lead, 'data-moon': orb.name, 'data-side': side })); orbitLayer.append(...view); }
          // Round the planet's 3D place at its size there, as its moons are (orbitProject).
          const size = 1 + .3 * (q.depth + 1) / 2, R = ring.radius * orb.grow, parts = { near: '', far: '' }, steps = 72;
          // The near half where it crosses its planet's disc (never over a moon of it) is drawn again over the agents.
          const host = positions.get(lead), hostR = host ? (Number(host.r) || 0) * (orbit.depth.get(lead)?.s || 1) : 0, moons = ring.names.map(moon => { const m = positions.get(moon), md = orbit.depth.get(moon); return m && md ? { x: m.x, y: m.y, r: (Number(m.r) || 0) * md.s + 3 } : null; }).filter(Boolean);
          let last = null, cross = '', pen = false;
          for (let i = 0; i <= steps; i++) {
            const a = i / steps * 2 * Math.PI, v = orbitMoonDir(orb, a), o = orbitAim(v, orbit.view.turn, orbit.view.elevation);
            const flatX = b.x + R * Math.cos(a), flatY = b.y - R * Math.sin(a), x = flatX + (q.x + o.x * R * size - flatX) * e, y = flatY + (q.y - o.up * R * size - flatY) * e;
            const side = o.depth >= 0 ? 'near' : 'far', xy = x.toFixed(1) + ' ' + y.toFixed(1);
            if (last && last.side === side) parts[side] += ' L ' + xy;
            else { if (last) parts[last.side] += ' L ' + xy; parts[side] += ' M ' + (last ? last.xy : xy) + (last ? ' L ' + xy : ''); }
            last = { side, xy };
            if (hostR && side === 'near' && Math.hypot(x - host.x, y - host.y) < hostR && !moons.some(m => Math.hypot(x - m.x, y - m.y) < m.r) && !orbitCovered(x, y, lead, q.depth)) { cross += (pen ? ' L ' : ' M ') + xy; pen = true; } else pen = false;
          }
          view[0].setAttribute('d', parts.near.trim()); view[1].setAttribute('d', parts.far.trim());
          orbitCrossView('m:' + orb.name, 'ag-orbit-cross', { 'data-moon-host': lead, 'data-moon-cross': orb.name }).setAttribute('d', cross.trim());
          view.forEach(item => { item.dataset.radius = R.toFixed(2); item.dataset.rest = (ring.rest * orb.grow).toFixed(2); });
        });
      });
      [...orbitLayer.children].forEach(item => { if (item.classList.contains('ag-moon-ring') && !shown.has(item.dataset.moon)) item.remove(); });
      orbitCrossPrune('m:', new Set([...shown].map(key => 'm:' + key)));
    }
    function orbitDraw() {
      const started = performance.now();
      const project = orbitProject();
      skyDraw();
      nodes.forEach((_, name) => positionNode(name));
      orbitOrder(true);
      orbitRings(project);
      updateEdges();
      const wireFrom = flowAction && trail.length && !trailPending && positions.get(trail.at(-1));
      if (wireFrom && wire.style.display !== 'none') { wire.setAttribute('x1', wireFrom.x); wire.setAttribute('y1', wireFrom.y); }
      root.dataset.agCameraElevation = orbit.view.elevation.toFixed(4);
      orbit.frames++;
      orbit.frameMs.push(performance.now() - started); if (orbit.frameMs.length > 240) orbit.frameMs.shift();
      orbitMark();
    }
    function orbitSpins() {
      return !orbit.fixed && orbit.want === '3d' && !reducedMotion() && !document.hidden && root.dataset.stale !== 'true' && root.clientWidth > 0 && !pointers.size && !draft?.held && performance.now() >= orbit.pausedUntil;
    }
    function orbitRequest() { if (alive && orbit.shown && !orbit.raf) orbit.raf = requestAnimationFrame(orbitTick); }
    function orbitTick(now) {
      orbit.raf = 0;
      if (!alive || !orbit.shown) return;
      const dt = orbit.last ? clamp(now - orbit.last, 0, 100) : 16;
      orbit.last = now;
      let again = false;
      if (orbit.change) {
        const c = orbit.change, t = clamp((now - c.at) / ORBIT_CHANGE_MS, 0, 1);
        orbit.k = c.from + (c.to - c.from) * orbitSmooth(t);
        if (c.to === 0 && orbit.from3d && c.from > 0) {
          // Going back, the camera returns to where the 2D view had it.
          const f = orbit.k / c.from, s = orbit.saved, b = orbit.from3d;
          camera.x = s.x + (b.x - s.x) * f; camera.y = s.y + (b.y - s.y) * f; camera.scale = s.scale + (b.scale - s.scale) * f; transform();
        }
        if (t >= 1) { orbit.change = null; if (c.to === 0) { orbitRestore(true); return; } } else again = true;
      }
      // The moons go round their planets on the same clock as the system turns (one lap in MOON_LAP_MS), and stand
      // still whenever it does (reduced motion, a hidden page, a hand on the view).
      if (orbitSpins()) { orbit.turn += dt * 2 * Math.PI / ORBIT_TURN_MS; if (orbit.figure?.moons.size) orbit.moon = (orbit.moon + dt * 2 * Math.PI / MOON_LAP_MS) % (2 * Math.PI); again = true; }
      // A coast after a drag (the hand's speed, damped); it holds the self-turn off as the hand did.
      if (orbit.coast) {
        const c = orbit.coast, e = orbit.elevation + c.vElev * dt / 16;
        orbit.turn += c.vTurn * dt / 16; orbit.elevation = clamp(e, ORBIT_LOW, ORBIT_HIGH);
        if (e !== orbit.elevation) c.vElev = 0;
        const damp = Math.pow(ORBIT_COAST_DAMP, dt / 16); c.vTurn *= damp; c.vElev *= damp;
        orbit.pausedUntil = performance.now() + ORBIT_RESUME_MS;
        // (the coast's end starts the wait for the self-turn afresh: a timer armed when the hand let go would fire while it still ran)
        if (Math.abs(c.vTurn) < ORBIT_COAST_STOP && Math.abs(c.vElev) < ORBIT_COAST_STOP) { orbit.coast = null; orbitTurned(); } else again = true;
      }
      // A frame only when the camera or the data changed (orbit.dirty: new places from 2D layout code, or entering).
      const angle = orbit.k + ' ' + orbit.turn + ' ' + orbit.elevation + ' ' + orbit.moon;
      if (orbit.dirty || angle !== orbit.drawn) { orbit.dirty = false; orbit.drawn = angle; orbitDraw(); }
      if (again) orbitRequest(); else orbit.last = 0;
      // Held off with nothing left to wake it: the wait for the self-turn is armed again (it would never turn otherwise).
      if (!again && !orbit.resume && orbit.want === '3d' && !orbit.fixed && now < orbit.pausedUntil) orbitTurned();
    }
    // The 2D places and camera back exactly; `draw` false when 2D code is about to draw (a team or arrangement change).
    function orbitRestore(draw) {
      if (!orbit.shown) return;
      if (orbit.raf) { cancelAnimationFrame(orbit.raf); orbit.raf = 0; }
      positions.forEach((p, name) => { const b = orbit.base.get(name); if (b) { p.x = b.x; p.y = b.y; p.r = b.r; } });
      orbit.shown = false; orbit.k = 0; orbit.change = null; orbit.grab = null; orbit.coast = null; orbit.depth.clear(); orbit.last = 0;
      labelState.clear(); // the names are placed afresh in 2D, so the 2D view does not depend on where they were in 3D
      if (trail.length && orbit.want === '2d') announce(); // not for 2D's moment inside 3D (a team change)
      const saved = orbit.saved, view = viewport.getBoundingClientRect(), settle = orbit.settle; orbit.settle = null;
      const resized = !!saved && (Math.abs(view.width - saved.width) > .5 || Math.abs(view.height - saved.height) > .5);
      // All of the 2D camera, the canvas size and offset it was placed for included (a Fit or the details in 3D change
      // them); whose view it is and the count of the user's moves are put back as they were, not counted as a move.
      if (saved && camera.initialized) { Object.assign(camera, { x: saved.x, y: saved.y, scale: saved.scale, touched: saved.touched, width: saved.width, height: saved.height, top: saved.top }); ownView = saved.own; userMoves = saved.moves; }
      if (orbit.polish) { clearTimeout(orbit.polish); timers.delete(orbit.polish); orbit.polish = null; }
      orbit.fast = false;
      orbit.base = null; orbit.saved = null; orbit.from3d = null; orbit.figure = null; orbit.frame = null; orbit.full = null; orbit.moonOf = null;
      orbitLayer.replaceChildren(); orbitLayer.style.opacity = ''; skyClear(); delete root.dataset.agCameraElevation;
      orbitOrder(false); orbit.dom = null;
      nodes.forEach(node => { node.style.opacity = ''; });
      if (draw && snapshot) {
        renderNodes(visibleAgents); updateEdges();
        // The space changed while 3D was shown (the details opened or closed, the pane resized): the 2D rules place the
        // camera as if it had changed in 2D (scheduleResize's, which left the 2D camera alone meanwhile: an automatic view
        // fitted again or put back as it was before the details opened, the user's own kept). Otherwise the layout
        // changes that came meanwhile settle it as they would have (an agent added comes into view).
        if (resized && camera.initialized) scheduleResize(); else if (settle) { layoutChange = settle; settleCamera(); }
        transform();
      }
      sidePaint();
      orbitMark();
      // Back in the flat view the usual rules go on: what a refusal in 3D left typed and not saved is saved.
      if (draw && orbit.want === '2d') flushTyping();
    }
    // settleCamera's part: a layout change while 3D is shown (a snapshot added an agent, a loop formed) is kept for the
    // way back instead of moving the 3D camera; the changes add up.
    function orbitSettleLater() {
      if (!orbit.shown) return false;
      const was = orbit.settle;
      orbit.settle = { changed: [...new Set([...(was?.changed || []), ...layoutChange.changed])], steady: (was ? was.steady : true) && layoutChange.steady };
      return true;
    }
    // 2D layout code while 3D is shown: it runs on the 2D places, which are then kept, and the projection follows.
    function orbitHold(fn, ...args) {
      if (!orbit.shown || orbit.holding) return false;
      if (!camera.initialized) { orbitSuspend(); return false; }
      orbit.holding = true;
      let changed = false;
      try {
        positions.forEach((p, name) => { const b = orbit.base.get(name); if (b) { p.x = b.x; p.y = b.y; p.r = b.r; } });
        fn(...args);
        stopLayout();
        const next = new Map();
        positions.forEach((p, name) => next.set(name, { x: p.x, y: p.y, r: p.r }));
        changed = next.size !== orbit.base.size || [...next].some(([name, b]) => { const was = orbit.base.get(name); return !was || Math.abs(was.x - b.x) > .01 || Math.abs(was.y - b.y) > .01 || Math.abs(was.r - b.r) > .01; });
        orbit.base = next;
      } finally { orbit.holding = false; }
      if (changed) { orbit.figure = null; if (orbit.frame) { orbitAutoCamera(); orbit.frame = orbitFrame(); } }
      orbitProject();
      if (changed) { orbit.dirty = true; orbitRequest(); }
      return true;
    }
    // A team or arrangement change (or a reset) while 3D is shown: 2D for that moment, then 3D again once laid out.
    function orbitSuspend() { if (!orbit.shown) return; orbitRestore(false); orbitWait(); }
    function orbitWait() {
      if (orbit.waiting) return;
      orbit.waiting = true;
      later(function check() {
        if (orbit.want !== '3d' || orbit.shown) { orbit.waiting = false; return; }
        if (snapshot && camera.initialized && positions.size && !orbit.holding && root.clientWidth > 0) { orbit.waiting = false; orbitEnter(false); return; }
        later(check, 200);
      }, 0);
    }
    function orbitEnter(animate) {
      orbit.want = '3d'; orbitStore('3d'); orbitMark();
      if (!snapshot || !camera.initialized || !positions.size) { orbitWait(); return; }
      if (!orbit.shown) {
        stopLayout();
        orbit.base = new Map(); positions.forEach((p, name) => orbit.base.set(name, { x: p.x, y: p.y, r: p.r }));
        orbit.saved = { x: camera.x, y: camera.y, scale: camera.scale, own: camera.own, moves: userMoves, touched: camera.touched, width: camera.width, height: camera.height, top: camera.top };
        orbit.figure = null; orbit.shown = true; orbit.k = 0; orbit.order = ''; orbit.dom = [...nodeLayer.children];
        labelState.clear();
        if (trail.length) announce();
        orbit.frame = orbitFrame();
        orbitHomeTake();
      }
      orbit.from3d = null; orbit.dirty = true;
      if (animate && !reducedMotion()) orbit.change = { from: orbit.k, to: 1, at: performance.now() };
      else { orbit.change = null; orbit.k = 1; }
      orbitRequest();
    }
    function orbitLeave(animate) {
      orbit.want = '2d'; orbitStore('2d'); orbitMark();
      orbit.coast = null;
      if (!orbit.shown) return;
      orbit.grab = null;
      if (animate && !reducedMotion() && orbit.k > 0) {
        orbit.from3d = { x: camera.x, y: camera.y, scale: camera.scale };
        orbit.change = { from: orbit.k, to: 0, at: performance.now() };
        orbitRequest();
      } else orbitRestore(true);
    }
    function orbitToggle() {
      if (press?.moved || (drag?.moved && !orbit.grab)) return;
      if (orbit.want === '3d') orbitLeave(true); else { if (!orbit.shown) orbitSaveTyped(); orbitEnter(true); }
    }
    // The moment the user switches to 3D, before it shows: what is typed and not saved is saved at once, as leaving its
    // box does (a box with the focus is left for the canvas; a save already out finishes and its answer is applied, one
    // queued behind it waits for 2D), and a new circle still being placed is let go (as Escape does).
    function orbitSaveTyped() {
      if (draft && !draft.pending) dropDraft();
      if (detailScroll.contains(document.activeElement) && document.activeElement.matches('textarea, input')) viewport.focus({ preventScroll: true });
      detailScroll.querySelectorAll('[data-route-name]').forEach(field => saveName(field));
      detailScroll.querySelectorAll('[data-route-text]').forEach(box => { if (box.value !== box.dataset.saved) saveRouteText(box, true); });
      detailScroll.querySelectorAll('[data-team-text]').forEach(box => { if (box.value !== box.dataset.saved) saveTeamText(box, true); });
      detailScroll.querySelectorAll('[data-agent-text]').forEach(box => { if (box.value !== box.dataset.saved) saveAgentText(box, true); });
    }
    // Turning by hand pauses the self-turn; it starts again ORBIT_RESUME_MS after the last input.
    function orbitTurned() {
      orbit.pausedUntil = performance.now() + ORBIT_RESUME_MS;
      if (orbit.resume) { clearTimeout(orbit.resume); timers.delete(orbit.resume); }
      orbit.resume = later(() => { orbit.resume = null; orbitRequest(); }, ORBIT_RESUME_MS + 20);
      orbitRequest();
    }
    function orbitReset() { orbit.coast = null; orbit.turn = 0; orbit.home = orbit.elevation = orbitHome(); orbitTurned(); }
    // moveNode's guard: an agent is moved in 2D only.
    function orbitRefuseMove() { if (!orbit.shown) return false; orbitSay(ORBIT_LOOK_SAID); return true; }
    // 3D is for looking, and so is either morph: anything but the flat 2D view (a click there still picks).
    function orbitLooking() { return orbit.shown; }
    function orbitRefuse(event) { event.preventDefault(); event.stopImmediatePropagation(); orbitSay(ORBIT_LOOK_SAID); }
    function orbitPlainKey(event) { return !event.ctrlKey && !event.metaKey && !event.altKey; }
    listen(orbitButton, 'click', orbitToggle);
    // `d` switches the views wherever the view has the keys (not while typing).
    listen(root, 'keydown', event => {
      if (event.defaultPrevented || event.target.closest('textarea, input, select')) return;
      if (event.key === 'Escape' && orbit.grab && drag?.moved) { orbit.turn = orbit.grab.turn; orbit.elevation = orbit.grab.elevation; orbit.grab = null; orbitRequest(); return; }
      if ((event.key === 'd' || event.key === 'D') && !event.shiftKey && orbitPlainKey(event) && !event.repeat) { event.preventDefault(); orbitToggle(); }
    }, true);
    listen(viewport, 'keydown', event => {
      if (!orbit.shown || event.defaultPrevented) return;
      const node = event.target.closest('[data-agent]'), arrow = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key];
      // Moving an agent from the keyboard is 2D only: the status line says so.
      if (node && arrow && (event.altKey || event.shiftKey) && !event.ctrlKey && !event.metaKey) { orbitRefuse(event); return; }
      if (event.target !== viewport && !node) return;
      if (orbitLooking() && orbitPlainKey(event)) {
        const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
        // Enter and Space on an agent open its details (in 2D, with a path pending, they would draw).
        if (node && (key === 'Enter' || key === ' ')) { event.preventDefault(); event.stopImmediatePropagation(); activateAgent(node.dataset.agent, node); return; }
        // Drawing (Enter finishing, l's loop), adding (n), deleting (Delete, Backspace) and running (g): refused.
        if (['Delete', 'Backspace', 'n', 'g'].includes(key) || (key === 'l' && node) || (key === 'Enter' && trail.length)) { orbitRefuse(event); return; }
      }
      if ((event.key === 'r' || event.key === 'R') && !event.shiftKey && orbitPlainKey(event)) { event.preventDefault(); event.stopImmediatePropagation(); orbitReset(); return; }
      if (event.target === viewport && arrow && !event.shiftKey && orbitPlainKey(event)) {
        event.preventDefault(); event.stopImmediatePropagation();
        orbit.coast = null; orbit.turn += arrow[0] * ORBIT_KEY_TURN; orbit.elevation = clamp(orbit.elevation + arrow[1] * ORBIT_KEY_TILT, ORBIT_LOW, ORBIT_HIGH);
        orbitTurned();
      }
    }, true);
    listen(viewport, 'wheel', event => {
      if (!orbit.shown) return;
      event.preventDefault(); event.stopImmediatePropagation();
      const rect = viewport.getBoundingClientRect();
      zoomAt(camera.scale * Math.exp(-clamp(event.deltaY, -160, 160) * .007), event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false, capture: true });
    // A drag in 3D, on empty space or starting on an agent, turns the system (past the same MOVE_PX as every drag);
    // it never moves an agent or pans. Two pointers still pinch to zoom.
    listen(viewport, 'pointermove', event => {
      if (!orbit.shown || pinch || pointers.size > 1 || !pointers.has(event.pointerId)) return;
      const id = event.pointerId, held = press && press.id === id ? press : drag && drag.id === id ? drag : null;
      if (!held) return;
      if (!orbit.grab || orbit.grab.id !== id) {
        if (Math.hypot(event.clientX - held.startX, event.clientY - held.startY) <= MOVE_PX) return;
        orbit.grab = { id, x: held.startX, y: held.startY, turn: orbit.turn, elevation: orbit.elevation, at: performance.now(), vTurn: 0, vElev: 0, samples: 0 };
        if (held === press) { cancelPress(); drag = { id, route: '', member: '', startX: held.startX, startY: held.startY, x: camera.x, y: camera.y, moved: true }; }
        else drag.moved = true;
        clearHold(); suppressClick = true; lastClick = null; viewport.dataset.dragging = 'true';
      }
      event.stopImmediatePropagation();
      pointers.set(id, { x: event.clientX, y: event.clientY });
      orbitCoastStop();
      const before = { turn: orbit.turn, elevation: orbit.elevation }, now = performance.now(), grab = orbit.grab;
      orbit.turn = grab.turn - (event.clientX - grab.x) * ORBIT_TURN_PX;
      orbit.elevation = clamp(grab.elevation + (event.clientY - grab.y) * ORBIT_TILT_PX, ORBIT_LOW, ORBIT_HIGH);
      // The speed of the hand (radians a 16 ms frame), smoothed over the last few moves; what the view coasts on when let go.
      // (the first move after the grab starts covers the distance from the press, not a step of time: it only sets the clock)
      if (grab.samples++) {
        const span = Math.max(now - grab.at, 4);
        grab.vTurn = grab.vTurn * .4 + (orbit.turn - before.turn) / span * 16 * .6; grab.vElev = grab.vElev * .4 + (orbit.elevation - before.elevation) / span * 16 * .6;
      }
      grab.at = now;
      orbitTurned();
    }, true);
    // A click in 3D picks: on an agent it picks that one (a lone armed agent, as a first click in 2D; again lets it go),
    // never drawing a path or making a loop; on a line it picks the line, letting go of a picked agent first.
    listen(viewport, 'pointerup', event => {
      if (!orbitLooking() || pinch || (hold?.id === event.pointerId && hold.fired)) return;
      if (press && press.id === event.pointerId && !press.moved) {
        const name = press.key, step = standIn(name);
        cancelPress(); suppressClick = true; lastClick = null; pickFlow('');
        if (flowAction && step && !trailPending) { if (trail.length === 1 && trail[0] === step) dropTrail(); else startTrail(name); }
      } else if (drag && drag.id === event.pointerId && !drag.moved && trail.length && !trailPending && (drag.route || drag.member)) dropTrail();
    }, true);
    // Everything in the details, the + and its menu that would change something is refused in 3D: typing in a field,
    // pressing a control (a button, a choice, a box to tick). Reading stays: closing, the links between agents, opening
    // a session or a skill's text, the notices, the folds.
    const ORBIT_READING = '.ag-chat, .ag-side, .ag-close, .ag-family-link, .ag-open-session, .ag-skill-open, .ag-spend-row, .ag-run-notices, summary, [data-output-open], .ag-files, [data-model-agent], [data-model-toggle]';
    // call()'s part: while anything but the flat view shows no write is asked of the host, whatever started it (a key, a
    // save queued in 2D, the pause after typing, leaving a box, the page hidden, undo); reads are. Refused with the same
    // sentence; whoever asked keeps the typing (marked not saved) and the undo step; back in 2D the usual rules go on.
    // A write asked in 2D (the saves at the switch) goes, after the one to the same thing before it.
    function orbitWriteRefused(request) {
      if (request?.op === 'read' || request?.op === 'diff' || !orbit.shown) return null;
      orbitSay(ORBIT_LOOK_SAID);
      return Promise.reject(Object.assign(new Error(ORBIT_LOOK_SAID), { looking: true }));
    }
    // The keys that change things, refused before anything changes wherever the focus is in the view (the canvas, an
    // agent, the 3D control, the details) or on the page after a press in it: undo (Ctrl/Cmd+Z), Delete, Backspace, N,
    // G, l on an agent and Enter finishing a path. In a field, typing is refused where it is typed (beforeinput).
    listen(document, 'keydown', event => {
      if (!alive || !orbit.shown || event.defaultPrevented) return;
      const target = event.target, inside = root.contains(target), page = target === document.body || target === document.documentElement || target === document;
      if (!inside && !(page && lastInside)) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === 'z') { orbitRefuse(event); return; }
      if (!inside || !orbitPlainKey(event) || target.closest('textarea, input, select')) return;
      if (['Delete', 'Backspace', 'n', 'g'].includes(key) || (key === 'l' && target.closest('[data-agent]')) || (key === 'Enter' && trail.length && !target.closest('.ag-detail, button, [data-agent]'))) orbitRefuse(event);
    }, true);
    const orbitControl = target => {
      const control = target?.closest?.('button, select, input, label, textarea');
      if (!control || !control.closest('.ag-detail, .ag-add-menu, .ag-add') || control.closest(ORBIT_READING)) return null;
      return control;
    };
    ['click', 'pointerdown', 'mousedown'].forEach(name => listen(root, name, event => {
      if (!orbitLooking()) return;
      const control = orbitControl(event.target);
      if (!control || (control.matches('textarea, input') && !/^(checkbox|radio|button|submit)$/.test(control.type))) return;
      if (name === 'click') orbitRefuse(event); else { event.preventDefault(); event.stopImmediatePropagation(); }
    }, true));
    listen(root, 'beforeinput', event => { if (orbitLooking() && orbitControl(event.target)) orbitRefuse(event); }, true);
    listen(root, 'keydown', event => {
      if (!orbitLooking() || !orbitControl(event.target) || !event.target.matches('textarea, input, select')) return;
      // In a field: Enter saves or runs, a choice's keys change it, Alt+arrows move the agent being named.
      if (event.key === 'Enter' || (event.target.matches('select') && /^(Arrow|Home|End|Page| )/.test(event.key)) || (event.altKey && event.key.startsWith('Arrow'))) orbitRefuse(event);
    }, true);
    // After any press (a click as well as a turn) the self-turn goes on: it stopped while the pointer was down.
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => listen(viewport, name, event => { if (orbit.grab?.id === event.pointerId) { const grab = orbit.grab; orbit.grab = null; orbitTurned(); if (name === 'pointerup') orbitCoastStart(grab); } else orbitRequest(); }, true));
    // Rotational inertia (3D craft v2): a drag let go at speed goes on turning and tilting, slower each frame (ORBIT_COAST_DAMP a 16 ms frame),
    // until it is under ORBIT_COAST_STOP. Never with reduced motion or a fixed angle, nor after a slow drag or a hand that rested before letting go;
    // any new press, the keys, a reset, leaving 3D and closing the view stop it.
    function orbitCoastStart(grab) {
      orbit.coast = null;
      if (orbit.fixed || reducedMotion() || !orbit.shown || performance.now() - grab.at > ORBIT_COAST_FRESH_MS) return;
      const vTurn = clamp(grab.vTurn, -ORBIT_COAST_MAX, ORBIT_COAST_MAX), vElev = clamp(grab.vElev, -ORBIT_COAST_MAX, ORBIT_COAST_MAX);
      if (Math.hypot(vTurn, vElev) < ORBIT_COAST_MIN) return;
      orbit.coast = { vTurn, vElev }; orbit.last = 0; orbitRequest();
    }
    function orbitCoastStop() { orbit.coast = null; }
    listen(viewport, 'pointerdown', orbitCoastStop, true);
    // A double-click on empty space resets the angle in 3D (in 2D it puts the agents back in their places).
    listen(viewport, 'dblclick', event => {
      // On an agent a double-click would make its loop on itself: refused in 3D.
      if (orbitLooking() && (event.target.closest?.('[data-agent]') || agentAt(event.clientX, event.clientY))) { orbitRefuse(event); return; }
      if (!orbit.shown || event.target.closest?.('[data-agent], [data-route], [data-team-line], [data-loop-id], [data-work-loop-id], [data-edge-link], [data-learning], button') || agentAt(event.clientX, event.clientY)) return;
      event.preventDefault(); event.stopImmediatePropagation(); orbitReset();
    }, true);
    listen(document, 'visibilitychange', () => { if (!document.hidden) { orbit.last = 0; orbitRequest(); } });
    cleanups.push(() => { if (orbit.raf) cancelAnimationFrame(orbit.raf); orbit.raf = 0; orbit.coast = null; });
    // The look-only option (index.html: ?view=3d&turn=DEG&tilt=DEG): 3D held at an angle, nothing turning, nothing stored.
    if (root.dataset.look === '3d') {
      const deg = Number(root.dataset.lookTurn), tilt = Number(root.dataset.lookTilt);
      orbit.fixed = true; orbit.want = '3d';
      if (root.dataset.lookTurn !== undefined && root.dataset.lookTurn !== '' && Number.isFinite(deg)) orbit.turn = deg * Math.PI / 180;
      if (root.dataset.lookTilt !== undefined && root.dataset.lookTilt !== '' && Number.isFinite(tilt)) { orbit.elevation = clamp(tilt * Math.PI / 180, ORBIT_LOW, ORBIT_HIGH); orbit.home = NaN; }
      orbitWait();
    } else if (orbitStore() === '3d') { orbit.want = '3d'; orbitWait(); }
    orbitMark();
    // ---- orbit lane (n105) ----

    listen(plus, 'click', event => { if (addMenu.hidden) { closeMcpPanel(false); openAddMenu(event.detail === 0); } else closeAddMenu(false); });
    listen(mcpButton, 'click', event => { if (mcpPanel.hidden) openMcpPanel(event.detail === 0); else closeMcpPanel(false); });
    listen(mcpPanel, 'click', event => {
      const link = event.target.closest('[data-flow-peer]');
      if (!link) return;
      closeMcpPanel(false);
      select('agent', link.dataset.flowPeer, nodes.get(link.dataset.flowPeer)); detailScroll.scrollTop = 0;
    });
    listen(document, 'keydown', event => {
      if (event.key !== 'Escape' || mcpPanel.hidden) return;
      const inside = mcpPanel.contains(document.activeElement) || document.activeElement === mcpButton;
      if (inside) { event.preventDefault(); event.stopPropagation(); }
      closeMcpPanel(inside);
    }, true);
    listen(document, 'pointerdown', event => { if (!mcpPanel.hidden && !mcpPanel.contains(event.target) && !mcpButton.contains(event.target)) closeMcpPanel(false); }, true);
    // A press on a starting point takes the new circle at once: drag it out and release to drop it, or click and
    // then click where it goes.
    listen(addMenu, 'pointerdown', event => {
      const item = event.target.closest('[data-add-kind]');
      if (!item || event.button !== 0) return;
      event.preventDefault();
      startDraft(item.dataset.addKind, item.dataset.addSource, event);
    });
    listen(addMenu, 'click', event => {
      const item = event.target.closest('[data-add-kind]');
      if (item && event.detail === 0) startDraft(item.dataset.addKind, item.dataset.addSource, null);
    });
    listen(addMenu, 'keydown', event => {
      const items = [...addMenu.querySelectorAll('[role="menuitem"]')], index = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus({ preventScroll: true }); }
      else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); items[event.key === 'Home' ? 0 : items.length - 1]?.focus({ preventScroll: true }); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeAddMenu(true); }
      else if (event.key === 'Tab') closeAddMenu(false);
    });
    listen(document, 'pointerdown', event => { if (!addMenu.hidden && !addMenu.contains(event.target) && !plus.contains(event.target)) closeAddMenu(false); }, true);
    listen(document, 'pointermove', followDraft);
    listen(document, 'pointerup', event => {
      if (!draft?.held) return;
      const moved = Math.hypot(event.clientX - draft.startX, event.clientY - draft.startY) > MOVE_PX, rect = viewport.getBoundingClientRect();
      const inside = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
      if (moved && inside) { followDraft(event); placeDraft(); } else draft.held = false;
    });
    // While the new circle follows the pointer, a press on the canvas drops it there and does nothing else.
    listen(viewport, 'pointerdown', event => {
      if (!draft?.following) return;
      event.preventDefault(); event.stopImmediatePropagation(); swallowClick = true;
      followDraft(event); placeDraft();
    }, true);
    listen(document, 'pointerdown', event => { lastInside = root.contains(event.target); }, true);
    listen(document, 'focusin', event => { lastInside = root.contains(event.target); }, true);
    listen(document, 'keydown', event => {
      if (!alive || !lastInside || root.contains(event.target)) return;
      const page = event.target === document.body || event.target === document.documentElement || event.target === document;
      if (!page || event.defaultPrevented) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z' && flowHistory.length) { event.preventDefault(); undoFlow(); viewport.focus({ preventScroll: true }); }
      else if (event.key === 'Escape' && draft) { event.preventDefault(); dropDraft(); }
    });
    listen(close, 'click', closeDetails);
    // The sheet's handle: one gesture, one meaning. A drag on it only resizes the sheet (never pans, picks, moves or
    // closes); Arrow keys resize it a step, Page keys a larger one, Home and End go to the smallest and largest.
    listen(sheetHandle, 'pointerdown', event => {
      event.stopPropagation();
      if (event.button !== 0 || !root.classList.contains('ag-compact')) return;
      // Pressed, it takes the keys (preventing the default would otherwise keep focus where it was).
      event.preventDefault(); sheetHandle.focus({ preventScroll: true });
      try { sheetHandle.setPointerCapture(event.pointerId); } catch (_) { /* a synthetic pointer */ }
      sheetDrag = { id: event.pointerId, y: event.clientY, from: sheetHeight() };
    });
    listen(sheetHandle, 'pointermove', event => {
      event.stopPropagation();
      if (!sheetDrag || event.pointerId !== sheetDrag.id) return;
      event.preventDefault(); setSheet(sheetDrag.from + sheetDrag.y - event.clientY, false);
    });
    const endSheetDrag = event => {
      event.stopPropagation();
      if (!sheetDrag || event.pointerId !== sheetDrag.id) return;
      sheetDrag = null; setSheet(sheetHeight(), true);
    };
    listen(sheetHandle, 'pointerup', endSheetDrag); listen(sheetHandle, 'pointercancel', endSheetDrag);
    listen(sheetHandle, 'click', event => event.stopPropagation());
    listen(sheetHandle, 'dblclick', event => event.stopPropagation());
    listen(sheetHandle, 'keydown', event => {
      if (!root.classList.contains('ag-compact') || event.altKey || event.ctrlKey || event.metaKey) return;
      const { min, max } = sheetStops(), now = sheetHeight(), steps = { ArrowUp: 24, ArrowDown: -24, PageUp: 96, PageDown: -96 };
      const next = event.key in steps ? now + steps[event.key] : event.key === 'Home' ? min : event.key === 'End' ? max : null;
      if (next === null) return;
      event.preventDefault(); event.stopPropagation(); setSheet(next, true);
    });
    // The width handle: a drag on it only resizes the panel (it never pans, picks or closes); Arrow keys step 24 px (Left
    // widens, Right narrows), Home and End go to the narrowest and widest, a double click to the default.
    listen(widthHandle, 'pointerdown', event => {
      event.stopPropagation();
      if (event.button !== 0 || root.classList.contains('ag-compact')) return;
      event.preventDefault(); widthHandle.focus({ preventScroll: true });
      try { widthHandle.setPointerCapture(event.pointerId); } catch (_) { /* a synthetic pointer */ }
      detailDrag = { id: event.pointerId, x: event.clientX, from: detailWidth() }; widthHandle.dataset.dragging = 'true'; root.dataset.agResizing = 'true';
    });
    listen(widthHandle, 'pointermove', event => {
      event.stopPropagation();
      if (!detailDrag || event.pointerId !== detailDrag.id) return;
      event.preventDefault(); setDetailWidth(detailDrag.from + detailDrag.x - event.clientX, false);
    });
    const endWidthDrag = event => {
      event.stopPropagation();
      if (!detailDrag || event.pointerId !== detailDrag.id) return;
      detailDrag = null; widthHandle.dataset.dragging = 'false'; delete root.dataset.agResizing; setDetailWidth(detailWidth(), true);
    };
    listen(widthHandle, 'pointerup', endWidthDrag); listen(widthHandle, 'pointercancel', endWidthDrag);
    listen(widthHandle, 'click', event => event.stopPropagation());
    listen(widthHandle, 'dblclick', event => { event.stopPropagation(); if (!root.classList.contains('ag-compact')) setDetailWidth(null, true); });
    listen(widthHandle, 'keydown', event => {
      if (root.classList.contains('ag-compact') || event.altKey || event.ctrlKey || event.metaKey) return;
      const now = detailWidth(), steps = { ArrowLeft: DETAIL_STEP, ArrowRight: -DETAIL_STEP };
      const next = event.key in steps ? now + steps[event.key] : event.key === 'Home' ? DETAIL_MIN : event.key === 'End' ? detailMax() : null;
      if (next === null) return;
      event.preventDefault(); event.stopPropagation(); setDetailWidth(next, true);
    });
    // The usage button opens the usage view and shuts the details when pressed again; it shows pressed while that view is open.
    function telemetryPaint() {
      const open = selected?.type === 'telemetry' && !detail.hidden;
      telemetryButton.setAttribute('aria-pressed', String(open)); telemetryButton.dataset.active = String(open);
      usage.dataset.active = String(open);
    }
    const toggleTelemetry = origin => { if (selected?.type === 'telemetry' && !detail.hidden) closeDetails(); else select('telemetry', '', origin); };
    listen(telemetryButton, 'click', () => toggleTelemetry(telemetryButton));
    listen(runDetails, 'click', () => select('run', '', runDetails));
    // The figures top right open Usage too: always one press away, also in the narrow panes where the dock's button is hidden.
    listen(usage, 'click', () => toggleTelemetry(usage));
    listen(modePill, 'click', () => { select('run', '', modePill); detailScroll.querySelector('[data-run-section="mode"]')?.scrollIntoView({ block: 'start' }); });
    // ---- the blocker lens: "! N" dims what is healthy and keeps the trouble and what it waits on ----
    // The agents kept clear: those that need attention, the agents of every step they depend on (all the way up), and the hub.
    function lensKeep() {
      const keep = new Set(attentionAgents().keys()), nodesById = new Map((snapshot?.graph?.nodes || []).map(node => [node.id, node]));
      const queue = [...keep].flatMap(name => stepsFor(agentsByName.get(name) || {}).filter(node => ['failed', 'blocked'].includes(node.status) || node.stalled || quietOf(node)));
      const seen = new Set();
      while (queue.length) {
        const node = queue.pop();
        if (!node || seen.has(node.id)) continue;
        seen.add(node.id);
        (Array.isArray(node.depends_on) ? node.depends_on : []).forEach(id => { const up = nodesById.get(id); if (up) { const owner = nodeOwners.get(up.id); if (owner) keep.add(owner); queue.push(up); } });
      }
      if (hubName) keep.add(hubName);
      return keep;
    }
    function paintLens() {
      if (blockerLens && snapshot && !attentionAgents().size) blockerLens = false;
      const on = blockerLens && !!snapshot, keep = on ? lensKeep() : null;
      if (on) root.dataset.blockerLens = 'true'; else delete root.dataset.blockerLens;
      attention.setAttribute('aria-pressed', String(on));
      nodes.forEach((node, name) => { if (on) node.dataset.lens = keep.has(name) ? 'keep' : 'dim'; else delete node.dataset.lens; });
      lines.forEach(pair => { const value = on ? (keep.has(pair.edge.from) && keep.has(pair.edge.to) ? 'keep' : 'dim') : ''; [pair.line, pair.flow].forEach(item => { if (value) item.dataset.lens = value; else delete item.dataset.lens; }); });
    }
    function setLens(on) { blockerLens = !!on; paintLens(); }
    // The agent's own step in trouble (the first), so its evidence opens with it.
    function troubledStep(name) {
      const agent = agentsByName.get(name), list = agent ? stepsFor(agent) : [];
      return (list.find(node => ['failed', 'blocked'].includes(node.status) || node.stalled) || list.find(node => quietOf(node)) || {}).id || '';
    }
    function showAgent(name, stepId) {
      if (!name || !agentsByName.has(name)) return;
      select('agent', name, nodes.get(name), stepId || undefined);
      if (!stepId) detailScroll.scrollTop = 0;
    }
    // `!` goes to the next agent that needs attention (round and round) and opens its failing or quiet step.
    function nextAttention(direction = 1) {
      const names = [...attentionAgents().keys()].filter(name => agentsByName.has(name));
      if (!names.length) return false;
      const at = selected?.type === 'agent' ? names.indexOf(selected.key) : -1;
      const name = names[at < 0 ? (direction > 0 ? 0 : names.length - 1) : (at + direction + names.length) % names.length];
      showAgent(name, troubledStep(name)); return true;
    }
    // `[` and `]` step back and forward through the agents on the graph (only the lit ones while the lens is on).
    function stepAgent(direction) {
      const keep = blockerLens ? lensKeep() : null, names = visibleAgents.map(agent => agent.name).filter(name => !keep || keep.has(name));
      if (!names.length) return false;
      const at = selected?.type === 'agent' ? names.indexOf(selected.key) : -1;
      showAgent(names[at < 0 ? (direction > 0 ? 0 : names.length - 1) : (at + direction + names.length) % names.length]); return true;
    }
    listen(attention, 'click', () => {
      if (blockerLens) { setLens(false); return; }
      setLens(true); nextAttention(1);
    });
    // ==== Desktop UI Pack v3 ====================================================================================================
    // The live stream, the steps' timeline, the spotlight, the command palette, "Ask side chat", the needs-attention toasts and
    // the ASCII live graph. All of it reads the snapshot and draws with textContent and attributes: no word the host sent is ever
    // made into markup. Nothing polls; the only thing that runs between snapshots is the camera's own short glide (one frame at a
    // time, only while it moves).
    const PACK_ROWS = 80, PACK_LAG_SECONDS = 15, PACK_COPIED_MS = 1800, PACK_GLIDE_MS = 340, PACK_ASCII_WIDTH = 74;
    const toastPassMs = Number(options.toastPassMs) > 0 ? Number(options.toastPassMs) : 6000; // (a host or a check may shorten it)
    const STEP_MARK = { pending: '○', returned: '◎', passed: '✓', failed: '✗', blocked: '×', running: '▶' };
    const stepMark = step => step.status === 'running' && unconfirmed(step) ? '▷' : STEP_MARK[step.status] || '?';
    const packNow = () => (Number(snapshot?.generated) > 0 ? Number(snapshot.generated) : Date.now() / 1000);
    // 42 s, 4 m, 1 h 5 m: the shortest honest words for a span of seconds.
    function packSpan(seconds) {
      const s = Math.max(0, Math.round(Number(seconds) || 0));
      return s < 60 ? s + 's' : s < 3600 ? Math.max(1, Math.round(s / 60)) + 'm' : Math.floor(s / 3600) + 'h ' + Math.round(s % 3600 / 60) + 'm';
    }
    const sinceWords = time => Number(time) > 0 ? packSpan(Math.max(0, packNow() - Number(time))) : '';
    function packFocus(selector) { detailScroll.querySelector(selector)?.focus({ preventScroll: true }); }
    // A planet and its details in one move (the camera glides there): an agent, with a step of it open.
    function focusAgent(name, step) {
      if (!name || !agentsByName.has(name)) return false;
      select('agent', name, nodes.get(name), step || undefined);
      if (!step) detailScroll.scrollTop = 0;
      centerOn(name); return true;
    }
    // A step: its agent's details with the step open, else the run's with it open.
    function focusStep(id) {
      const step = stepsById.get(id);
      if (!step) return false;
      const owner = nodeOwners.get(id);
      if (owner && agentsByName.has(owner)) return focusAgent(owner, id);
      select('run', '', runDetails, id); return true;
    }

    // ---- the camera's glide: pan and zoom to a place in about a third of a second (at once under reduced motion) ----
    let glide = null;
    function glideStop() { if (glide) { cancelAnimationFrame(glide.raf); glide = null; } }
    cleanups.push(glideStop);
    function glideTo(to, done) {
      glideStop();
      const from = { x: camera.x, y: camera.y, scale: camera.scale };
      const finish = () => { camera.x = to.x; camera.y = to.y; camera.scale = to.scale; clampPan(true); transform(); if (done) done(); };
      if (reducedMotion() || document.hidden || (Math.abs(from.x - to.x) + Math.abs(from.y - to.y) + Math.abs(from.scale - to.scale)) < .5) { finish(); return; }
      const started = performance.now(), mine = glide = { raf: 0 };
      const tick = now => {
        if (glide !== mine || !alive) return;
        const k = Math.min(1, (now - started) / PACK_GLIDE_MS), e = 1 - Math.pow(1 - k, 3);
        if (k >= 1) { glide = null; finish(); return; }
        camera.x = from.x + (to.x - from.x) * e; camera.y = from.y + (to.y - from.y) * e; camera.scale = from.scale + (to.scale - from.scale) * e;
        clampPan(true); transform(); mine.raf = requestAnimationFrame(tick);
      };
      mine.raf = requestAnimationFrame(tick);
    }
    // The planet to the middle of the room the figures and the details leave, at the scale it is seen at.
    function centerOn(name) {
      const p = finalOf(name);
      if (!p || !viewport.clientWidth || !camera.initialized) return;
      const s = camera.scale, w = viewport.clientWidth, h = viewport.clientHeight, top = topInset();
      camera.touched = true; camera.own = true;
      glideTo({ scale: s, x: w / 2 - p.x * s, y: (top + h - 8) / 2 - p.y * s });
    }
    listen(viewport, 'pointerdown', glideStop, true);
    listen(viewport, 'wheel', glideStop, { capture: true, passive: true });

    // ---- 1. the live stream: what the agents do now and what the graph recorded, newest first ----
    let streamFilter = 'all';
    const STREAM_FILTERS = [['all', 'All'], ['tools', 'Tools'], ['errors', 'Errors'], ['graph', 'Graph']];
    const BAD_EVENTS = new Set(['stalled', 'invalidated', 'blocked', 'escalated', 'failed']);
    const badEvent = event => BAD_EVENTS.has(event.event) || (event.event === 'evaluated' && /fail|refut/i.test(text(event.note)));
    function streamItems() {
      const items = [];
      visibleAgents.forEach(agent => {
        const doing = agent.activity;
        if (!agent.busy || !doing || typeof doing !== 'object') return;
        const provider = modelProvider(modelOfAgent(agent)), live = liveOf(agent), kind = doing.kind;
        items.push({ type: 'tool', agent: agent.name, provider, zone: live?.zone || 'tools',
          tool: kind === 'tool' ? liveLine(doing.tool, 60) || 'tool' : kind === 'reasoning' ? 'thinking' : kind === 'text' ? 'replying' : 'working',
          target: kind === 'tool' ? live?.target || '' : liveLine(doing.text, 120), status: live?.status === 'error' ? 'error' : live?.status === 'completed' ? 'done' : 'running',
          time: Number(doing.time) || 0, seconds: null });
        (Array.isArray(doing.recent) ? doing.recent : []).slice(0, LIVE_TRAIL).forEach(raw => {
          if (!raw || typeof raw !== 'object') return;
          items.push({ type: 'tool', agent: agent.name, provider, zone: LIVE_ZONES.includes(raw.zone) ? raw.zone : 'tools', tool: liveLine(raw.tool, 60) || 'tool', target: liveLine(raw.target, 120),
            status: raw.status === 'error' ? 'error' : raw.status === 'running' ? 'running' : 'done', time: Number(raw.time) || 0, seconds: Number.isFinite(raw.seconds) && raw.seconds >= 0 ? raw.seconds : null });
        });
      });
      (Array.isArray(snapshot?.graph?.events) ? snapshot.graph.events : []).forEach(event => {
        if (!event || typeof event !== 'object') return;
        items.push({ type: 'graph', node: liveLine(event.node, 40) || 'graph', event: liveLine(event.event, 24) || 'event', note: liveLine(event.note, 160), time: Number(event.time) || 0, bad: badEvent(event) });
      });
      return items.map((item, at) => ({ item, at })).sort((a, b) => (b.item.time - a.item.time) || (a.at - b.at)).map(entry => entry.item);
    }
    const streamKeeps = (item, filter) => filter === 'all' || (filter === 'tools' ? item.type === 'tool' : filter === 'graph' ? item.type === 'graph' : (item.type === 'tool' && item.status === 'error') || (item.type === 'graph' && item.bad));
    function streamRow(item) {
      const row = el('button', 'ag-stream-row'); row.type = 'button'; row.dataset.streamType = item.type;
      const mark = el('span', 'ag-stream-mark'), main = el('span', 'ag-stream-main'), head = el('span', 'ag-stream-head'), when = el('span', 'ag-stream-when');
      if (item.type === 'tool') {
        row.dataset.streamAgent = item.agent; row.dataset.status = item.status; row.dataset.zone = item.zone;
        const symbol = svg('svg', { class: 'ag-stream-symbol', viewBox: '-7 -7 14 14', 'aria-hidden': 'true', focusable: 'false' });
        symbol.append(modelGlyph(item.provider, 5.2)); mark.append(symbol);
        head.append(el('span', 'ag-stream-who', item.agent), el('span', 'ag-stream-what', item.tool), el('span', 'ag-stream-state', item.status === 'running' ? '● running' : item.status === 'error' ? '✗ error' : '✓ done'));
        if (item.target) main.append(head, el('span', 'ag-stream-note', item.target)); else main.append(head);
        when.textContent = item.status === 'running' ? sinceWords(item.time) || 'now' : item.seconds !== null ? liveTaken(item.seconds).replace(' s', 's').replace(' min ', 'm ') : sinceWords(item.time);
        row.title = item.agent + ' · ' + item.tool + (item.target ? ': ' + item.target : '') + ' · ' + item.status;
      } else {
        row.dataset.streamNode = item.node; row.dataset.status = item.bad ? 'error' : 'event'; row.dataset.event = item.event;
        mark.textContent = '◆';
        head.append(el('span', 'ag-stream-who', item.node), el('span', 'ag-stream-what', item.event));
        if (item.note) main.append(head, el('span', 'ag-stream-note', item.note)); else main.append(head);
        when.textContent = sinceWords(item.time);
        row.title = item.node + ' · ' + item.event + (item.note ? ': ' + item.note : '');
      }
      row.append(mark, main, when);
      return row;
    }
    function renderStream() {
      eyebrow.textContent = '';
      detailScroll.append(el('h2', 'ag-detail-title ag-stream-title', 'Live stream'));
      const all = streamItems(), bar = el('div', 'ag-stream-bar'), pills = el('div', 'ag-stream-pills');
      pills.setAttribute('role', 'group'); pills.setAttribute('aria-label', 'Filter');
      STREAM_FILTERS.forEach(([key, label]) => {
        const pill = el('button', 'ag-stream-pill', label), count = all.filter(item => streamKeeps(item, key)).length;
        pill.type = 'button'; pill.dataset.streamFilter = key; pill.dataset.count = String(count); pill.title = plural(count, 'item', 'items'); pill.setAttribute('aria-pressed', String(streamFilter === key));
        pills.append(pill);
      });
      const running = all.filter(item => item.type === 'tool' && item.status === 'running').length;
      bar.append(pills, el('span', 'ag-stream-live', running ? running + ' running' : 'quiet'));
      detailScroll.append(bar);
      const list = el('div', 'ag-stream-list'), shown = all.filter(item => streamKeeps(item, streamFilter));
      list.setAttribute('role', 'list'); list.setAttribute('aria-live', 'off');
      if (!shown.length) list.append(el('p', 'ag-run-empty', streamFilter === 'all' ? 'Nothing yet' : 'Nothing here'));
      shown.slice(0, PACK_ROWS).forEach(item => list.append(streamRow(item)));
      detailScroll.append(list);
      if (shown.length > PACK_ROWS) detailScroll.append(el('p', 'ag-run-empty', '+' + (shown.length - PACK_ROWS) + ' older'));
    }

    // ---- 2. the steps as lanes in time: bars on one axis, waves stacked, the longest chain marked ----
    let stepsMode = 'list';
    // The longest chain through depends_on, each step weighing `weight(step)`: { ids, length } or null.
    function criticalPath(list, weight) {
      const byId = new Map(list.map(step => [step.id, step])), memo = new Map(), open = new Set();
      const best = id => {
        if (memo.has(id)) return memo.get(id);
        if (open.has(id)) return { length: 0, via: '' };
        open.add(id);
        let top = { length: 0, via: '' };
        (Array.isArray(byId.get(id).depends_on) ? byId.get(id).depends_on : []).forEach(need => { if (!byId.has(need)) return; const found = best(need); if (found.length > top.length) top = { length: found.length, via: need }; });
        open.delete(id);
        const result = { length: top.length + weight(byId.get(id)), via: top.via }; memo.set(id, result); return result;
      };
      let end = '', most = 0;
      list.forEach(step => { const found = best(step.id); if (found.length > most) { most = found.length; end = step.id; } });
      if (!end) return null;
      const ids = []; for (let at = end; at && !ids.includes(at); at = memo.get(at).via) ids.unshift(at);
      return { ids, length: most };
    }
    function stepsToggle(parent) {
      const seg = el('div', 'ag-seg ag-steps-view'); seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Steps view');
      [['list', 'List'], ['timeline', 'Timeline']].forEach(([key, label]) => {
        const button = el('button', 'ag-seg-btn', label); button.type = 'button'; button.dataset.stepsMode = key; button.setAttribute('aria-pressed', String(stepsMode === key)); seg.append(button);
      });
      parent.append(seg);
    }
    function renderTimeline(body, graph) {
      const list = graph.nodes.slice(0, LIST_LIMIT), byId = new Map(list.map(step => [step.id, step])), now = packNow();
      const startOf = step => Number(step.started) > 0 ? Number(step.started) : 0, endOf = step => Number(step.finished) >= startOf(step) && Number(step.finished) > 0 ? Number(step.finished) : 0;
      const timed = list.some(step => startOf(step) > 0);
      const waveOf = step => Number.isFinite(Number(step.wave)) ? Math.max(0, Math.floor(Number(step.wave))) : Math.max(0, (graph.waves || []).findIndex(ids => Array.isArray(ids) && ids.includes(step.id)));
      const waves = new Map();
      list.forEach(step => { const w = waveOf(step); if (!waves.has(w)) waves.set(w, []); waves.get(w).push(step); });
      const order = [...waves.keys()].sort((a, b) => a - b), waveCount = Math.max(1, (order.at(-1) ?? 0) + 1);
      let t0 = 0, t1 = 1;
      if (timed) {
        const starts = list.map(startOf).filter(value => value > 0), running = list.some(step => startOf(step) > 0 && !endOf(step) && step.status === 'running');
        t0 = Math.min(...starts); t1 = Math.max(running ? now : 0, ...list.map(endOf), ...starts); if (!(t1 > t0)) t1 = t0 + 1;
      }
      const pct = value => clamp(value, 0, 1) * 100;
      const at = time => pct((time - t0) / (t1 - t0));
      const weight = step => timed ? (startOf(step) > 0 ? Math.max(0, (endOf(step) || t1) - startOf(step)) : 0) : 1;
      const critical = criticalPath(list, weight), inCritical = new Set(critical && critical.length > 0 ? critical.ids : []);
      const chart = el('div', 'ag-tl'); chart.dataset.timeline = timed ? 'time' : 'waves'; chart.setAttribute('role', 'group'); chart.setAttribute('aria-label', 'Steps on a time axis');
      const axis = el('div', 'ag-tl-axis'); axis.setAttribute('aria-hidden', 'true');
      axis.append(el('span', 'ag-tl-id'), el('span', 'ag-tl-ends'));
      axis.lastChild.append(el('span', '', timed ? '0' : 'wave 1'), el('span', '', timed ? packSpan(t1 - t0) : 'wave ' + waveCount));
      chart.append(axis);
      order.forEach(w => {
        const group = el('div', 'ag-tl-wave'); group.dataset.wave = String(w);
        const head = el('div', 'ag-tl-wave-head', 'Wave ' + (w + 1)); head.append(el('span', '', String(waves.get(w).length))); group.append(head);
        waves.get(w).forEach(step => {
          const row = el('button', 'ag-tl-row'); row.type = 'button'; row.dataset.tlStep = step.id; row.dataset.status = step.status;
          if (step.stalled) row.dataset.stalled = 'true';
          if (inCritical.has(step.id)) row.dataset.critical = 'true';
          row.dataset.highlighted = String(step.id === highlightedStep);
          const track = el('span', 'ag-tl-track'); track.setAttribute('aria-hidden', 'true');
          let words = step.id + ' · ' + oneLine(step.goal || step.id, 80) + ' · ' + state(step.status);
          if (timed) {
            const from = startOf(step), to = endOf(step) || t1;
            if (from > 0) {
              const left = at(from), width = Math.max(1.6, at(to) - left), bar = el('i', 'ag-tl-bar');
              bar.style.left = Math.min(left, 100 - width).toFixed(2) + '%'; bar.style.width = width.toFixed(2) + '%'; track.append(bar);
              const needs = (Array.isArray(step.depends_on) ? step.depends_on : []).map(id => byId.get(id)).filter(Boolean);
              const done = needs.length && needs.every(up => endOf(up) > 0) ? Math.max(...needs.map(endOf)) : 0;
              if (done > 0 && from - done > PACK_LAG_SECONDS) {
                const gap = el('i', 'ag-tl-lag'), begin = at(done); gap.dataset.lag = String(Math.round(from - done));
                gap.style.left = begin.toFixed(2) + '%'; gap.style.width = Math.max(.8, left - begin).toFixed(2) + '%'; track.append(gap);
                words += ' · waited ' + packSpan(from - done) + ' to start';
              }
              words += ' · ' + packSpan(to - from);
            } else { row.dataset.waiting = 'true'; words += ' · not started'; }
          } else {
            const left = waveOf(step) / waveCount * 100, bar = el('i', 'ag-tl-bar'); bar.style.left = left.toFixed(2) + '%'; bar.style.width = (92 / waveCount).toFixed(2) + '%'; track.append(bar);
          }
          row.title = words; row.setAttribute('aria-label', words);
          row.append(el('span', 'ag-tl-id', step.id), track); group.append(row);
        });
        chart.append(group);
      });
      body.append(chart);
      if (critical && critical.length > 0) {
        const foot = el('div', 'ag-tl-foot'), caption = el('p', 'ag-tl-caption', 'Critical path · ' + (timed ? packSpan(critical.length) : plural(critical.ids.length, 'step', 'steps')));
        caption.dataset.criticalPath = critical.ids.join(' ');
        const chain = el('span', 'ag-tl-chain', critical.ids.join(' → ')); chain.title = critical.ids.join(' → ');
        foot.append(caption, chain); body.append(foot);
      }
      const shown = highlightedStep && byId.get(highlightedStep);
      if (shown) { const holder = el('div', 'ag-tl-detail'); stepRow(holder, shown); body.append(holder); }
    }

    // ---- 3. the spotlight: what is working stays lit, the rest fades; the camera frames the lit ones ----
    let spotlight = false, spotSaved = null, spotPainted = false;
    const spotPill = el('button', 'ag-spot-pill'); spotPill.type = 'button'; spotPill.hidden = true; spotPill.setAttribute('aria-pressed', 'true'); spotPill.setAttribute('aria-keyshortcuts', 'F');
    spotPill.title = 'Spotlight on: what is working stays lit. Press F to show everything.';
    status.append(spotPill);
    // The agents kept lit: the hub, every agent working now, in trouble or quiet, the owners of steps that run or wait for a decision, the open agent.
    function spotKeep() {
      const keep = new Set(); if (hubName) keep.add(hubName);
      visibleAgents.forEach(agent => { if (agent.busy > 0) keep.add(agent.name); });
      attentionAgents().forEach((_, name) => keep.add(name)); quietAgents().forEach((_, name) => keep.add(name));
      (snapshot?.graph?.nodes || []).forEach(step => { if (['running', 'returned', 'failed', 'blocked'].includes(step.status) || step.stalled) { const owner = nodeOwners.get(step.id); if (owner && shownAgents.has(owner)) keep.add(owner); } });
      if (selected?.type === 'agent' && shownAgents.has(selected.key)) keep.add(selected.key);
      [...keep].forEach(name => { const parent = shownAgents.get(name)?.parent; if (parent && shownAgents.has(parent)) keep.add(parent); });
      return keep;
    }
    function spotMark(item, value) { if (!item) return; if (value) { if (item.dataset.spot !== value) item.dataset.spot = value; } else if ('spot' in item.dataset) delete item.dataset.spot; }
    function paintSpotlight() {
      if (!spotlight && !spotPainted) return;
      const keep = spotlight && snapshot ? spotKeep() : null, quiet = !!keep && keep.size <= (hubName ? 1 : 0);
      spotPainted = !!keep;
      if (keep) root.dataset.spotlight = 'true'; else delete root.dataset.spotlight;
      const lit = (...names) => keep ? (names.every(name => keep.has(name)) ? 'keep' : 'dim') : '';
      nodes.forEach((node, name) => spotMark(node, lit(name)));
      lines.forEach(pair => { const value = lit(pair.edge.from, pair.edge.to); spotMark(pair.line, value); spotMark(pair.flow, value); });
      loopViews.forEach(view => spotMark(view.group, lit(view.loop.worker, view.loop.evaluator)));
      workLoopViews.forEach((view, name) => spotMark(view.group, lit(name)));
      routeViews.forEach(view => spotMark(view.group, lit(...(view.flow.path || []))));
      teamLines.forEach(view => spotMark(view.group, lit(view.team.lead, view.member)));
      senateViews.forEach((view, lead) => spotMark(view.group, lit(lead)));
      spotPill.hidden = !keep;
      if (keep) { spotPill.textContent = quiet ? 'Spotlight: no active agents' : 'Spotlight · ' + (keep.size - (hubName ? 1 : 0)); spotPill.dataset.quiet = String(quiet); }
      root.dataset.spotCount = keep ? String(keep.size) : '';
    }
    // The camera's place that shows the lit agents (names kept readable), as Fit does for all of them.
    function spotTarget(keep) {
      const w = viewport.clientWidth, h = viewport.clientHeight, points = [...keep].map(finalOf).filter(Boolean);
      if (!points.length || !w || !h) return null;
      const boxes = points.map(p => { const e = revealExtentOf(p); return { left: p.x + e.left, right: p.x + e.right, top: p.y + e.top, bottom: p.y + e.bottom }; });
      const box = { left: Math.min(...boxes.map(b => b.left)), right: Math.max(...boxes.map(b => b.right)), top: Math.min(...boxes.map(b => b.top)), bottom: Math.max(...boxes.map(b => b.bottom)) };
      const inset = topInset(), pad = arrangement === 'compact' ? 8 : 26, room = { w: w - pad * 2, h: h - inset - pad };
      const fitScale = Math.min(room.w / Math.max(1, box.right - box.left), room.h / Math.max(1, box.bottom - box.top), arrangement === 'compact' ? 1 : 1.3);
      const scale = clamp(fitScale, READABLE, 3);
      return { scale, x: w / 2 - (box.left + box.right) / 2 * scale, y: (inset + h - pad) / 2 - (box.top + box.bottom) / 2 * scale };
    }
    function setSpotlight(on, restore = true) {
      on = !!on && !!snapshot;
      if (on === spotlight) return;
      spotlight = on;
      if (on) {
        spotSaved = camera.initialized ? { x: camera.x, y: camera.y, scale: camera.scale, own: camera.own, touched: camera.touched, view: orbit.want, moves: 0 } : null;
        paintSpotlight();
        const target = camera.initialized && spotKeep().size > 1 ? spotTarget(spotKeep()) : null;
        if (target && spotSaved) { glideTo(target, () => { spotSaved.moves = userMoves; }); camera.own = true; spotSaved.moves = userMoves; }
      } else {
        paintSpotlight();
        const saved = spotSaved; spotSaved = null;
        // The user's earlier pan and zoom come back as they were, unless the user has moved the view since or the view (2D or 3D) changed.
        if (saved && restore && camera.initialized && saved.view === orbit.want && userMoves === saved.moves) {
          if (saved.own) glideTo({ x: saved.x, y: saved.y, scale: saved.scale }, () => { camera.touched = saved.touched; });
          else {
            const now = { x: camera.x, y: camera.y, scale: camera.scale };
            fitView(false); const back = { x: camera.x, y: camera.y, scale: camera.scale };
            Object.assign(camera, now); transform();
            glideTo(back, () => { camera.own = false; camera.touched = saved.touched; });
          }
        }
      }
      root.dataset.agSpotlight = String(spotlight); spotPill.hidden = !spotlight;
      if (!spotlight) spotPill.textContent = '';
    }
    const toggleSpotlight = () => setSpotlight(!spotlight);
    listen(fit, 'click', () => { glideStop(); if (spotlight) setSpotlight(false, false); });
    listen(spotPill, 'click', () => { setSpotlight(false); viewport.focus({ preventScroll: true }); });

    // ---- 5. Ask side chat: the side chat's box, filled with the facts about one agent or step, never sent ----
    const SIDE_CONTEXT_CHARS = 1800;
    const cut = (value, max) => { const line = oneLine(value, max + 1); return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line; };
    function recentActions(agent) {
      const doing = agent?.activity, rows = [];
      if (doing && typeof doing === 'object') {
        const live = liveOf(agent); if (live) rows.push(live.line + (live.status ? ' (' + live.status + ')' : ''));
        (Array.isArray(doing.recent) ? doing.recent : []).slice(0, 4).forEach(raw => { if (raw && typeof raw === 'object') rows.push(cut(raw.tool, 40) + (raw.target ? ': ' + cut(raw.target, 70) : '') + (raw.status === 'error' ? ' (error)' : '')); });
      }
      return rows;
    }
    function revisionLine(step) {
      const moved = (Array.isArray(step.artifacts) ? step.artifacts : []).filter(item => item && Number(item.revision) > 1).map(item => cut(item.id || item.path || 'output', 40) + ' r' + (Number(item.revision) - 1) + '→r' + Number(item.revision));
      const stale = (Array.isArray(step.inputs) ? step.inputs : []).filter(item => item && item.stale).map(item => cut(item.artifact || item.from, 40) + ' from ' + cut(item.from, 20) + ' is stale');
      return [...moved, ...stale].join(' · ');
    }
    function sideContext(kind, key) {
      const rows = [];
      if (kind === 'step') {
        const step = stepsById.get(key); if (!step) return '';
        rows.push('Step ' + step.id + (step.type ? ' (' + step.type + ')' : '') + ' · agent ' + (nodeOwners.get(step.id) || step.agent || '—'));
        rows.push('Status: ' + state(step.status) + [step.stalled ? 'stalled' : '', quietOf(step)?.words || '', step.verdict || '', step.failure_kind || ''].filter(Boolean).map(word => ' · ' + word).join('') + ' · ' + plural(step.attempts || 0, 'try', 'tries'));
        if (step.goal) rows.push('Goal: ' + cut(step.goal, 240));
        if (step.evidence) rows.push('Evidence: ' + cut(step.evidence, 400));
        const owner = agentsByName.get(nodeOwners.get(step.id)), actions = recentActions(owner);
        if (actions.length) rows.push('Recent actions: ' + actions.slice(0, 4).join(' | '));
        const diff = revisionLine(step); if (diff) rows.push('Since the last revision: ' + diff);
        if (blocksOf(step)) rows.push('It holds up ' + plural(blocksOf(step), 'step', 'steps') + '.');
      } else {
        const agent = agentsByName.get(key); if (!agent) return '';
        rows.push('Agent ' + agent.name + ' · ' + (shortModelLabel(modelOfAgent(agent)) || modelOfAgent(agent) || '—'));
        const trouble = attentionAgents().get(agent.name);
        rows.push('Status: ' + (agent.busy ? agent.busy + ' working' : 'idle') + (trouble ? ' · needs attention: ' + trouble : ''));
        const actions = recentActions(agent); if (actions.length) rows.push('Recent actions: ' + actions.slice(0, 4).join(' | '));
        const mine = stepsFor(agent), bad = mine.filter(step => troubled(step) || step.status === 'running' || step.status === 'returned').slice(0, 3);
        bad.forEach(step => rows.push('Step ' + step.id + ': ' + state(step.status) + (step.stalled ? ' · stalled' : '') + (step.goal ? ' · ' + cut(step.goal, 100) : '') + (step.evidence ? ' · evidence: ' + cut(step.evidence, 160) : '') + (revisionLine(step) ? ' · ' + revisionLine(step) : '')));
      }
      return rows.join('\n').slice(0, SIDE_CONTEXT_CHARS);
    }
    const sideReady = () => !!sideAction && !!sideInfo();
    function askSideButton(kind, key) {
      if (!sideReady()) return null;
      const button = el('button', 'ag-text-button ag-ask-side', 'Ask side chat'); button.type = 'button'; button.dataset.askSide = kind + ':' + key;
      button.title = 'Open the side chat with the facts about this ' + kind + ' in the box. Nothing is sent until you press Send.';
      return button;
    }
    function askSide(kind, key, origin) {
      if (!sideReady()) return false;
      const head = sideContext(kind, key); if (!head) return false;
      select('sidechat', '', origin || nodes.get(hubName) || runDetails);
      const current = side.box.value, before = side.box.dataset.seeded || '';
      // What the user already typed stays after the facts; a facts block put there earlier is replaced.
      const tail = before && current.startsWith(before) ? current.slice(before.length) : current;
      const seeded = 'Context · ' + head + '\n\nQuestion: ';
      side.box.value = seeded + tail; side.box.dataset.seeded = seeded; side.note = null; sidePanel();
      side.box.focus({ preventScroll: false }); side.box.setSelectionRange(seeded.length, seeded.length);
      return true;
    }

    // ---- 7. the ASCII live graph: the CLI's Live Graph as a card of text, one press to copy ----
    function asciiPill(glyph, ids, tag) { return '[' + glyph + ' ' + ids + (tag ? ' ' + tag : '') + ']'; }
    function asciiFlow(graph) {
      if (!graph || !graph.nodes.length) return ['Flow  no task graph'];
      const waves = new Map();
      graph.nodes.forEach(step => { const w = Number.isFinite(Number(step.wave)) ? Number(step.wave) : 0; if (!waves.has(w)) waves.set(w, []); waves.get(w).push(step); });
      const ordered = [...waves.keys()].sort((a, b) => a - b).map(w => waves.get(w));
      const tagOf = step => step.stalled ? 'STALLED' : blocksOf(step) ? '!' + blocksOf(step) : step.stuck_streaming === true ? 'STUCK' : unconfirmed(step) ? 'QUIET' : '';
      const pillsOf = steps => {
        const passed = steps.filter(step => step.status === 'passed' && !step.stalled), pending = steps.filter(step => step.status === 'pending' && !troubled(step)), grouped = new Set([...passed, ...pending]), out = [];
        if (passed.length) out.push(asciiPill('✓', passed.map(step => step.id).join(', ')));
        steps.filter(step => !grouped.has(step)).forEach(step => out.push(asciiPill(stepMark(step), step.id, tagOf(step))));
        if (pending.length) out.push(asciiPill('○', pending.map(step => step.id).join(', ')));
        return out;
      };
      const build = fold => {
        const tokens = []; let start = 0;
        if (fold) { while (start < ordered.length && ordered[start].every(step => step.status === 'passed' && !step.stalled)) start++; if (start) tokens.push({ lead: '', body: asciiPill('✓', ordered.slice(0, start).reduce((sum, steps) => sum + steps.length, 0) + ' passed') }); }
        ordered.slice(start).forEach(steps => pillsOf(steps).forEach((body, i) => tokens.push({ lead: i === 0 ? (tokens.length ? ' ──▶ ' : '') : ' ', body })));
        return tokens;
      };
      const lay = tokens => {
        const rows = []; let current = 'Flow  ';
        tokens.forEach(({ lead, body }) => {
          if (current.length + lead.length + body.length <= PACK_ASCII_WIDTH || current.trim() === 'Flow') { current += lead + body; return; }
          rows.push(current.trimEnd()); current = '      ' + lead.replace(/^ /, '') + body;
        });
        rows.push(current.trimEnd()); return rows;
      };
      let rows = lay(build(false));
      if (rows.length > 3) rows = lay(build(true));
      if (rows.length > 3) { rows = rows.slice(0, 3); rows[2] = rows[2].slice(0, PACK_ASCII_WIDTH - 9).trimEnd() + ' +more…'; }
      return rows;
    }
    function asciiGraph() {
      if (!snapshot) return '';
      const graph = snapshot.graph, working = visibleAgents.filter(agent => agent.busy > 0 && agent.name !== hubName), hub = shownAgents.get(hubName), rows = [];
      const nowOf = agent => { const live = liveOf(agent); return live ? live.line : agent.activity ? activityLine(agent) || 'working' : 'working'; };
      const model = agent => { const label = shortModelLabel(modelOfAgent(agent)).split(' · ')[0]; return label.length > 18 ? label.slice(0, 17) + '…' : label; };
      rows.push('Live Graph' + (graph ? ' · ' + cut(graph.task, 28) + ' · ' + graph.progress.passed + '/' + graph.progress.total + ' passed' : '') + ' · ' + (working.length ? working.length + ' running' : 'all idle'));
      if (hub) rows.push('◉ ' + hub.name + (model(hub) ? '  ' + model(hub) : '') + (hub.busy > 0 ? ' · ' + cut(nowOf(hub), 40) : ' · idle'));
      const wide = Math.min(16, Math.max(6, ...working.map(agent => agent.name.length)));
      working.slice(0, 6).forEach((agent, i, shown) => rows.push((i === shown.length - 1 && working.length <= 6 ? '└─▶ ' : '├─▶ ') + cut(agent.name, 16).padEnd(wide) + '  ' + cut(nowOf(agent), 44)));
      if (working.length > 6) rows.push('└─▶ +' + (working.length - 6) + ' more running');
      if (!working.length) rows.push('└─ all idle');
      const idle = visibleAgents.filter(agent => !(agent.busy > 0) && agent.name !== hubName).map(agent => agent.name);
      if (idle.length) {
        let line = 'Idle (' + idle.length + '): ', used = 0;
        idle.forEach((name, i) => { if (used === i && (line + name).length + 12 < PACK_ASCII_WIDTH) { line += (i ? ' · ' : '') + name; used++; } });
        rows.push(line + (used < idle.length ? (used ? ' · ' : '') + '+' + (idle.length - used) + ' more' : ''));
      }
      rows.push(...asciiFlow(graph));
      return rows.join('\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
    }
    function copyLegacy(value) {
      const holder = document.activeElement, box = document.createElement('textarea');
      box.value = value; box.setAttribute('readonly', ''); box.setAttribute('aria-hidden', 'true'); box.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
      root.append(box); box.select();
      let ok = false; try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
      box.remove(); if (holder && holder.isConnected && holder.focus) holder.focus({ preventScroll: true });
      return ok;
    }
    function copyText(value) {
      try { if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') return Promise.resolve(navigator.clipboard.writeText(value)).then(() => true, () => copyLegacy(value)); } catch (_) { /* the fallback below */ }
      return Promise.resolve(copyLegacy(value));
    }
    let asciiCopied = 0, asciiFailed = false;
    const asciiLabel = () => asciiCopied ? (asciiFailed ? 'Copy failed' : 'Copied ASCII') : 'Copy ASCII';
    function asciiPaint() { detailScroll.querySelectorAll('[data-copy-ascii]').forEach(button => { button.textContent = asciiLabel(); button.dataset.copied = String(!!asciiCopied && !asciiFailed); }); }
    function copyAscii() {
      const value = asciiGraph(); if (!value) return Promise.resolve(false);
      return copyText(value).then(ok => {
        if (!alive) return ok;
        const mine = asciiCopied = Date.now(); asciiFailed = !ok; asciiPaint(); noteInStatus(ok ? 'Copied ASCII' : 'Could not copy');
        later(() => { if (asciiCopied === mine) { asciiCopied = 0; asciiFailed = false; asciiPaint(); } }, PACK_COPIED_MS);
        return ok;
      });
    }
    function runTools() {
      const tools = el('div', 'ag-run-tools');
      const copy = el('button', 'ag-text-button ag-copy-ascii', asciiLabel()); copy.type = 'button'; copy.dataset.copyAscii = ''; copy.title = 'Copy the live graph as text'; copy.dataset.copied = String(!!asciiCopied && !asciiFailed);
      const feed = el('button', 'ag-text-button ag-open-stream', 'Stream'); feed.type = 'button'; feed.dataset.openStream = ''; feed.title = 'The live stream of actions and graph events';
      tools.append(feed, copy); return tools;
    }

    // ---- 6. needs-attention toasts: a quiet pill when something turns bad, never at load; a sound only if the user turned the chime on (pack v4) ----
    const toastBox = el('div', 'ag-toasts'); toastBox.setAttribute('role', 'status'); toastBox.setAttribute('aria-live', 'polite');
    network.append(toastBox);
    const toasts = [], TOAST_MAX = 3;
    let toastMem = null;
    function toastDrop(toast) { const at = toasts.indexOf(toast); if (at >= 0) toasts.splice(at, 1); toast.element.remove(); }
    function toastPush(kind, id, said) {
      if (kind !== 'passed') chimeDue = true; // a sticky pill (stalled, stuck, failed, needs you) rings once for the whole scan when the chime is on
      const key = kind + ':' + id, old = toasts.find(toast => toast.key === key);
      if (old) toastDrop(old);
      const element = el('div', 'ag-toast'); element.dataset.toast = kind; element.dataset.toastFor = id;
      const main = el('button', 'ag-toast-main', said + (kind === 'passed' ? '' : ' · Jump')); main.type = 'button';
      const dismiss = el('button', 'ag-toast-x', '×'); dismiss.type = 'button'; dismiss.setAttribute('aria-label', 'Dismiss');
      element.append(main, dismiss);
      const toast = { key, kind, id, element };
      main.addEventListener('click', () => { toastDrop(toast); if (kind === 'passed') select('run', '', runDetails); else if (!focusStep(id)) select('run', '', runDetails); });
      dismiss.addEventListener('click', () => toastDrop(toast));
      toasts.push(toast); toastBox.append(element);
      while (toasts.length > TOAST_MAX) toastDrop(toasts[0]);
      if (kind === 'passed') later(() => { if (toasts.includes(toast)) toastDrop(toast); }, toastPassMs);
    }
    // What a step's flags were and are: only a change from the one before shows a toast. The first snapshot (and a different graph) only sets the baseline.
    const toastFlags = step => ({
      failed: step.status === 'failed' || step.verdict === 'refuted',
      stalled: step.stalled === true && step.status !== 'passed',
      stuck: step.stuck_streaming === true && step.status === 'running',
      needs: step.type === 'human' && !['passed', 'failed', 'blocked'].includes(step.status) && !step.verdict && (Array.isArray(step.depends_on) ? step.depends_on : []).every(id => stepsById.get(id)?.status === 'passed')
    });
    function toastScan() {
      const graph = snapshot?.graph;
      if (!graph) { toastMem = null; return; }
      const flags = new Map(graph.nodes.map(step => [step.id, toastFlags(step)])), before = toastMem;
      toastMem = { task: graph.task, passed: graph.status === 'passed', flags };
      if (!before || before.task !== graph.task) return;
      graph.nodes.forEach(step => {
        const was = before.flags.get(step.id) || {}, now = flags.get(step.id);
        if (now.failed && !was.failed) toastPush('failed', step.id, step.id + ' failed');
        else if (now.stalled && !was.stalled) toastPush('stalled', step.id, step.id + ' stalled');
        else if (now.stuck && !was.stuck) toastPush('stalled', step.id, step.id + ' stuck');
        if (now.needs && !was.needs) toastPush('needs', step.id, step.id + ' needs you');
      });
      if (!before.passed && graph.status === 'passed') toastPush('passed', '', 'Graph passed · ' + graph.progress.passed + '/' + graph.progress.total);
      if (chimeDue) { chimeDue = false; chimePlay(); }
    }
    cleanups.push(() => { toasts.length = 0; toastBox.replaceChildren(); });

    // ---- 4. the command palette: Ctrl or Cmd+K; agents, steps, views, presets and skills, found as you type ----
    const palette = { open: false, items: [], shown: [], at: 0, back: null, query: '' };
    const paletteScrim = el('div', 'ag-palette-scrim'); paletteScrim.hidden = true;
    const paletteBox = el('div', 'ag-palette'); paletteBox.setAttribute('role', 'dialog'); paletteBox.setAttribute('aria-modal', 'true'); paletteBox.setAttribute('aria-label', 'Command palette');
    const paletteInput = el('input', 'ag-palette-input'); paletteInput.type = 'text'; paletteInput.autocomplete = 'off'; paletteInput.spellcheck = false; paletteInput.placeholder = 'Jump to an agent, a step or a view';
    paletteInput.setAttribute('role', 'combobox'); paletteInput.setAttribute('aria-expanded', 'true'); paletteInput.setAttribute('aria-autocomplete', 'list'); paletteInput.setAttribute('aria-label', 'Search agents, steps and views');
    const paletteList = el('ul', 'ag-palette-list'); paletteList.setAttribute('role', 'listbox'); paletteList.id = 'ag-palette-list-' + uid; paletteInput.setAttribute('aria-controls', paletteList.id);
    const paletteHint = el('div', 'ag-palette-foot'); paletteHint.setAttribute('aria-hidden', 'true');
    [['↑↓', 'move'], ['Enter', 'open'], ['Esc', 'close']].forEach(([key, label]) => { const part = el('span'); part.append(el('kbd', '', key), ' ' + label); paletteHint.append(part); });
    paletteBox.append(paletteInput, paletteList, paletteHint); paletteScrim.append(paletteBox); root.append(paletteScrim);
    function paletteEntries() {
      const entries = [], add = (section, label, hint, run, extra = {}) => entries.push({ section, label, hint, run, ...extra });
      const modeWord = modeNow() === 'auto' ? 'Auto' : 'Ask';
      add('Views & toggles', 'Toggle 2D / 3D', orbit.want === '3d' ? '3D' : '2D', () => orbitToggle(), { keys: 'd' });
      add('Views & toggles', 'Toggle Active Spotlight (F)', spotlight ? 'on' : 'off', () => toggleSpotlight(), { keys: 'f' });
      add('Views & toggles', 'Open Live Stream', '', () => select('stream', '', runDetails), { keys: 'stream feed' });
      add('Views & toggles', 'Open Usage & Telemetry', cost(snapshot?.totals?.cost), () => select('telemetry', '', telemetryButton), { keys: 'usage cost spend' });
      add('Views & toggles', 'Toggle Blocker Lens (!)', attentionAgents().size ? '! ' + attentionAgents().size : 'nothing blocked', () => { if (attentionAgents().size) setLens(!blockerLens); else noteInStatus('Nothing needs attention'); }, { keys: 'attention blocked' });
      add('Views & toggles', 'Switch Auto / Ask Mode', modeWord, () => { if (modeAction) pickMode(modeNow() === 'auto' ? 'ask' : 'auto'); else noteInStatus('The mode cannot be changed here'); }, { keys: 'mode execution' });
      add('Views & toggles', 'Toggle Alert Chime', chimeOn ? 'on' : 'off', () => setChime(!chimeOn), { keys: 'sound alert audio mute chime' });
      add('Views & toggles', 'Copy ASCII Live Graph', '', () => copyAscii(), { keys: 'copy text graph' });
      add('Views & toggles', 'Fit View', '', () => { glideStop(); setSpotlight(false, false); reseat(); visibleAgents.forEach(agent => positionNode(agent.name)); updateEdges(); fitView(true); }, { keys: 'fit zoom reset' });
      add('Views & toggles', 'Open Run details', '', () => select('run', '', runDetails), { keys: 'run' });
      visibleAgents.forEach(agent => add('Agents', agent.name, (agent.busy > 0 ? '● ' : '○ ') + (shortModelLabel(modelOfAgent(agent)).split(' · ')[0] || ''), () => focusAgent(agent.name), { dot: agent.busy > 0 ? 'busy' : 'idle', rank: agent.busy > 0 ? 0 : 1 }));
      (snapshot?.graph?.nodes || []).slice(0, LIST_LIMIT).forEach(step => add('Task steps', step.id + ' ' + cut(step.goal || '', 60), (blocksOf(step) ? 'blocks ' + blocksOf(step) : state(step.status)), () => focusStep(step.id), { glyph: stepMark(step), rank: troubled(step) ? 0 : step.status === 'running' ? 1 : 2, keys: (nodeOwners.get(step.id) || step.agent || '') + ' ' + step.status }));
      const setup = setupOf();
      if (setup && Array.isArray(setup.presets)) setup.presets.filter(name => typeof name === 'string' && name).slice(0, 30).forEach(name => add('Presets & skills', 'Preset ' + name, name === setup.preset ? 'active' : '', () => { select('run', '', runDetails); if (name !== setup.preset && setupAction) { presetPick = name; forceDetail(); } detailScroll.querySelector('[data-run-section="preset"]')?.scrollIntoView({ block: 'start' }); }, { keys: 'switch' }));
      (Array.isArray(snapshot?.skills) ? snapshot.skills : []).slice(0, LIST_LIMIT).forEach(skill => { if (skill && typeof skill.name === 'string') add('Presets & skills', 'Skill ' + skill.name, skillfileAction ? '' : 'read only', () => { if (skillfileAction) openSkill(skill.name, '', runDetails); else select('run', '', runDetails); }, { keys: cut(skill.description, 80) }); });
      return entries;
    }
    // Every word of the query must be inside the entry's words (anywhere), else its letters must follow in order; sooner and tighter is better.
    function paletteScore(entry, query) {
      if (!query) return entry.section === 'Views & toggles' ? 40 : entry.section === 'Agents' ? 30 - (entry.rank || 0) : entry.section === 'Task steps' ? 20 - (entry.rank || 0) * 3 : 5;
      const label = entry.label.toLowerCase(), haystack = (entry.label + ' ' + (entry.keys || '') + ' ' + entry.section + ' ' + entry.hint).toLowerCase();
      let score = 0;
      for (const word of query.split(/\s+/).filter(Boolean)) {
        const at = label.indexOf(word), anywhere = haystack.indexOf(word);
        if (at === 0) score += 100; else if (at > 0 && /[\s\-_/.:]/.test(label[at - 1])) score += 80; else if (at > 0) score += 60 - Math.min(30, at); else if (anywhere >= 0) score += 30 - Math.min(20, anywhere / 4);
        else { let k = 0; for (const ch of label) if (ch === word[k]) k++; if (k === word.length && word.length > 1) score += 8; else return -1; }
      }
      return score + (entry.section === 'Views & toggles' ? 4 : 0) - (entry.rank || 0);
    }
    function paletteFilter() {
      const query = palette.query.trim().toLowerCase();
      const scored = palette.items.map((entry, at) => ({ entry, at, score: paletteScore(entry, query) })).filter(row => row.score >= 0);
      scored.sort((a, b) => b.score - a.score || a.at - b.at);
      const limit = query ? 40 : 30, out = []; const per = new Map();
      for (const row of scored) { const used = per.get(row.entry.section) || 0; if (!query && used >= (row.entry.section === 'Views & toggles' ? 9 : row.entry.section === 'Agents' ? 8 : 5)) continue; per.set(row.entry.section, used + 1); out.push(row.entry); if (out.length >= limit) break; }
      return out;
    }
    function paletteDraw() {
      palette.shown = paletteFilter(); palette.at = clamp(palette.at, 0, Math.max(0, palette.shown.length - 1));
      paletteList.replaceChildren();
      let section = '';
      palette.shown.forEach((entry, i) => {
        if (entry.section !== section) { section = entry.section; const head = el('li', 'ag-palette-head', section); head.setAttribute('role', 'presentation'); paletteList.append(head); }
        const item = el('li', 'ag-palette-item'); item.id = paletteList.id + '-' + i; item.setAttribute('role', 'option'); item.dataset.paletteIndex = String(i); item.setAttribute('aria-selected', String(i === palette.at));
        if (entry.dot) { const dot = el('span', 'ag-palette-dot'); dot.dataset.dot = entry.dot; dot.setAttribute('aria-hidden', 'true'); item.append(dot); }
        if (entry.glyph) { const glyph = el('span', 'ag-palette-glyph', entry.glyph); glyph.setAttribute('aria-hidden', 'true'); item.append(glyph); }
        item.append(el('span', 'ag-palette-label', entry.label), el('span', 'ag-palette-meta', entry.hint));
        paletteList.append(item);
      });
      if (!palette.shown.length) { const none = el('li', 'ag-palette-none', 'Nothing matches'); none.setAttribute('role', 'presentation'); paletteList.append(none); }
      paletteMark();
    }
    function paletteMark() {
      paletteList.querySelectorAll('.ag-palette-item').forEach(item => item.setAttribute('aria-selected', String(Number(item.dataset.paletteIndex) === palette.at)));
      const current = paletteList.querySelector('.ag-palette-item[aria-selected="true"]');
      if (current) { paletteInput.setAttribute('aria-activedescendant', current.id); current.scrollIntoView({ block: 'nearest' }); } else paletteInput.removeAttribute('aria-activedescendant');
    }
    function paletteOpen() {
      if (palette.open || !snapshot) return;
      palette.open = true; palette.back = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
      palette.items = paletteEntries(); palette.query = ''; palette.at = 0; paletteInput.value = '';
      paletteScrim.hidden = false; root.dataset.palette = 'open'; paletteDraw(); paletteInput.focus({ preventScroll: true });
    }
    function paletteClose(restore = true) {
      if (!palette.open) return;
      palette.open = false; paletteScrim.hidden = true; delete root.dataset.palette;
      const back = palette.back; palette.back = null;
      if (restore) (back && back.isConnected ? back : viewport).focus({ preventScroll: true });
    }
    function paletteRun(at = palette.at) {
      const entry = palette.shown[at]; if (!entry) return;
      paletteClose(true);
      try { entry.run(); } catch (error) { noteInStatus(oneLine(error?.message, 80) || 'That did not work'); }
    }
    listen(paletteInput, 'input', () => { palette.query = paletteInput.value; palette.at = 0; paletteDraw(); });
    listen(paletteScrim, 'keydown', event => {
      if (!palette.open) return;
      const key = event.key;
      if (key === 'Escape') { event.preventDefault(); event.stopPropagation(); paletteClose(true); return; }
      if (key === 'ArrowDown' || key === 'ArrowUp') { event.preventDefault(); event.stopPropagation(); const n = palette.shown.length; if (n) { palette.at = (palette.at + (key === 'ArrowDown' ? 1 : -1) + n) % n; paletteMark(); } return; }
      if (key === 'Home' || key === 'End') { if (palette.shown.length && event.target !== paletteInput) { event.preventDefault(); palette.at = key === 'Home' ? 0 : palette.shown.length - 1; paletteMark(); } return; }
      if (key === 'Enter' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); paletteRun(); return; }
      if (key === 'Tab') { event.preventDefault(); paletteInput.focus({ preventScroll: true }); return; }
      if (paletteKey(event)) { event.preventDefault(); event.stopPropagation(); paletteClose(true); return; }
      event.stopPropagation();
    });
    listen(paletteList, 'click', event => { const item = event.target.closest('.ag-palette-item'); if (item) paletteRun(Number(item.dataset.paletteIndex)); });
    listen(paletteList, 'pointermove', event => { const item = event.target.closest('.ag-palette-item'); if (item && Number(item.dataset.paletteIndex) !== palette.at) { palette.at = Number(item.dataset.paletteIndex); paletteMark(); } });
    listen(paletteScrim, 'pointerdown', event => { if (event.target === paletteScrim) { event.preventDefault(); paletteClose(true); } });
    listen(paletteScrim, 'focusin', event => { if (palette.open && !paletteBox.contains(event.target)) paletteInput.focus({ preventScroll: true }); });
    cleanups.push(() => { palette.open = false; });
    // Ctrl or Cmd+K, from anywhere inside the view (and on a page of its own, from anywhere on it).
    const paletteKey = event => (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.key === 'k' || event.key === 'K');
    listen(root, 'keydown', event => {
      if (!alive || !snapshot || !paletteKey(event) || event.defaultPrevented) return;
      // Not from a text field (a side chat box, an instruction editor): the keys there are the field's own. The palette's own box still closes it.
      if (!palette.open && event.target.closest?.(FIELD)) return;
      event.preventDefault(); event.stopPropagation();
      if (palette.open) paletteClose(true); else paletteOpen();
    });
    if (options.autofocus === true) listen(document, 'keydown', event => {
      if (!alive || !snapshot || !paletteKey(event) || event.defaultPrevented || root.contains(event.target) || event.target.closest?.(FIELD)) return;
      event.preventDefault(); paletteOpen();
    });

    // One listener for the pack's controls inside the details.
    listen(detailScroll, 'click', event => {
      const filter = event.target.closest('[data-stream-filter]');
      if (filter) { streamFilter = filter.dataset.streamFilter; forceDetail(); packFocus('[data-stream-filter="' + streamFilter + '"]'); return; }
      const feedAgent = event.target.closest('[data-stream-agent]');
      if (feedAgent) { focusAgent(feedAgent.dataset.streamAgent); return; }
      const feedNode = event.target.closest('[data-stream-node]');
      if (feedNode) { if (!focusStep(feedNode.dataset.streamNode)) select('run', '', runDetails); return; }
      const mode = event.target.closest('[data-steps-mode]');
      if (mode) { stepsMode = mode.dataset.stepsMode; openFolds.add('steps'); forceDetail(); packFocus('[data-steps-mode="' + stepsMode + '"]'); return; }
      const lane = event.target.closest('[data-tl-step]');
      if (lane) {
        const id = lane.dataset.tlStep; highlightedStep = id; openSteps.add(id); openFolds.add('steps'); forceDetail();
        packFocus('[data-tl-step="' + CSS.escape(id) + '"]'); detailScroll.querySelector('.ag-tl-detail')?.scrollIntoView({ block: 'nearest' }); return;
      }
      const ask = event.target.closest('[data-ask-side]');
      if (ask) { const [kind, ...rest] = ask.dataset.askSide.split(':'); askSide(kind, rest.join(':'), ask); return; }
      if (event.target.closest('[data-copy-ascii]')) { copyAscii(); return; }
      if (event.target.closest('[data-open-stream]')) { select('stream', '', runDetails); return; }
    });
    // ==== end Desktop UI Pack v3 ================================================================================================
    // ==== Desktop UI Pack v4 ====================================================================================================
    // The learning ring's resting words, the edge and handoff inspector, warm syntax colour with a Unified | Split diff, and the live
    // burn rate with an off-by-default alert chime. Everything is drawn with textContent and attributes (no word the host or a file
    // sent is ever made into markup), and the colours are the warm palette only.

    // ---- 1. the learning ring: what the ledger holds, as one line for the hover text and the accessible name ----
    function learningRingSummary() {
      const learn = snapshot?.learning && typeof snapshot.learning === 'object' ? snapshot.learning : null;
      const total = countOf(learn?.total), pending = Math.min(total, countOf(learn?.pending)), answered = Math.max(0, total - pending);
      const harvest = learn?.harvest && typeof learn.harvest === 'object' && !Array.isArray(learn.harvest) ? learn.harvest : null;
      const triggers = harvest?.triggers && typeof harvest.triggers === 'object' ? Object.values(harvest.triggers).filter(item => item && typeof item === 'object' && item.due === true).length : 0;
      const due = triggers || (harvest?.due === true && Array.isArray(harvest.due_reasons) ? harvest.due_reasons.filter(item => typeof item === 'string' && item).length : 0);
      const parts = [];
      if (!total) parts.push('no notes yet');
      else { if (pending) parts.push(pending + ' pending'); if (answered) parts.push(answered + ' answered'); }
      if (due) parts.push(due + (due === 1 ? ' trigger due' : ' triggers due'));
      if (!total && !due) parts.push('click to inspect');
      return 'Learning · ' + parts.join(' · ');
    }

    // ---- 2. the edge and handoff inspector: a click, Enter or Space on a drawn edge opens the two ends, the steps between them, their rounds and artifacts ----
    const edgeIndex = { snap: null, map: new Map() };
    const EDGE_RULES = {
      handoff: (a, b, edge) => edge?.relation === 'membership' ? b + ' sits in the council of ' + a + '.' : a + ' hands work to ' + b + ' and gets the result back.',
      escalation: (a, b) => 'When ' + a + ' cannot pass a step, the work moves up to ' + b + '.',
      data: (a, b) => b + ' reads what ' + a + ' produces.',
      feedback: (a, b) => a + ' sends the work back to ' + b + ' when it does not pass.',
      review: (a, b) => a + ' works, ' + b + ' checks it and sends it back until it passes.'
    };
    const edgePair = (a, b) => [a, b].sort().join('\n');
    // Every step relation (depends_on, feedback_to) between two different agents, indexed by the pair once for each snapshot.
    function edgeRelations(a, b) {
      if (edgeIndex.snap !== snapshot) {
        const map = new Map(), add = (x, y, row) => { if (!x || !y || x === y) return; const key = edgePair(x, y); if (!map.has(key)) map.set(key, []); map.get(key).push(row); };
        (Array.isArray(snapshot?.graph?.nodes) ? snapshot.graph.nodes : []).forEach(step => {
          const owner = nodeOwners.get(step.id); if (!owner) return;
          (Array.isArray(step.depends_on) ? step.depends_on : []).forEach(dep => add(nodeOwners.get(dep), owner, { rel: 'depends_on', from: dep, to: step.id, ids: [dep, step.id] }));
          (Array.isArray(step.feedback_to) ? step.feedback_to : []).forEach(target => add(owner, nodeOwners.get(target), { rel: 'feedback_to', from: step.id, to: target, ids: [step.id, target] }));
        });
        edgeIndex.snap = snapshot; edgeIndex.map = map;
      }
      return edgeIndex.map.get(edgePair(a, b)) || [];
    }
    function edgeSteps(a, b) {
      const seen = new Set(), list = [];
      edgeRelations(a, b).forEach(row => row.ids.forEach(id => { const step = stepsById.get(id); if (step && !seen.has(id)) { seen.add(id); list.push(step); } }));
      return list;
    }
    // "impl-claude ↔ verifier · n1 r2 · PASSED": the pair, the step that matters most (one running, else the newest) with its round and status.
    function edgeTitle(a, b) {
      const steps = edgeSteps(a, b), main = steps.find(step => step.status === 'running') || steps[steps.length - 1];
      const rounds = main && Number(main.attempts) > 0 ? ' r' + Math.floor(Number(main.attempts)) : '';
      return a + ' ↔ ' + b + (main ? ' · ' + text(main.id) + rounds + ' · ' + state(main.status).toUpperCase() : '');
    }
    const EDGE_KIND_WORDS = { handoff: 'handoff', escalation: 'escalation route', data: 'data flow', feedback: 'feedback flow' };
    function edgeLinkNew() {
      const group = svg('g', { class: 'ag-edge-link', role: 'button', tabindex: 0 });
      const glow = svg('line', { class: 'ag-edge-link-glow' }), hit = svg('line', { class: 'ag-edge-link-hit' }), title = svg('title');
      group.append(glow, hit, title); edgeHitLayer.append(group);
      return { group, glow, hit, title };
    }
    function edgeLinkPaint(link, key, edge) {
      const said = edgeTitle(edge.from, edge.to);
      link.group.dataset.edgeLink = key; link.group.dataset.kind = edge.kind; link.group.dataset.active = String(!!edge.active);
      if (link.title.textContent !== said) link.title.textContent = said;
      link.group.setAttribute('aria-label', said + ', ' + (EDGE_KIND_WORDS[edge.kind] || 'edge'));
    }
    function edgeLinkShape(pair, tag, attrs) {
      const link = pair.link; if (!link) return;
      link.hit = shapeAs(link.hit, tag); link.glow = shapeAs(link.glow, tag);
      [link.hit, link.glow].forEach(shape => Object.entries(attrs).forEach(([name, value]) => shape.setAttribute(name, value)));
    }
    // An active session of one end that a session of the other end started (when the snapshot says whose child it is).
    function edgeSessions(a, b) {
      const ends = [shownAgents.get(a), shownAgents.get(b)], found = [];
      [[0, 1], [1, 0]].forEach(([p, c]) => {
        const parents = new Map((Array.isArray(ends[p]?.sessions) ? ends[p].sessions : []).filter(item => item && typeof item.id === 'string').map(item => [item.id, item]));
        (Array.isArray(ends[c]?.sessions) ? ends[c].sessions : []).forEach(item => {
          const up = parents.get(item?.parent_id ?? item?.parent);
          if (item && item.busy && up) found.push({ parent: up, child: item, from: p === 0 ? a : b, to: p === 0 ? b : a });
        });
      });
      return found;
    }
    function edgeEnd(name) {
      const agent = agentsByName.get(name), button = el('button', 'ag-edge-end'); button.type = 'button'; button.dataset.edgeJump = name;
      const glyph = svg('svg', { class: 'ag-edge-glyph', viewBox: '-7 -7 14 14', 'aria-hidden': 'true', focusable: 'false' });
      glyph.append(modelGlyph(modelProvider(modelOfAgent(agent)), 5.5));
      button.append(glyph, el('span', 'ag-edge-end-name', text(name)));
      button.dataset.provider = modelProvider(modelOfAgent(agent));
      button.setAttribute('aria-label', 'Open ' + name);
      if (!agent) button.disabled = true; else button.addEventListener('click', () => focusAgent(name));
      return button;
    }
    const edgeRounds = step => { const n = Math.max(0, Math.floor(Number(step.attempts) || 0)); return n === 0 ? 'not started' : n <= 4 ? Array.from({ length: n }, (_, i) => 'r' + (i + 1)).join(' → ') : 'r1 → … → r' + n; };
    function edgeStepCard(step) {
      const card = el('div', 'ag-edge-step'); card.dataset.edgeStep = text(step.id); card.dataset.status = text(step.status);
      const head = el('div', 'ag-edge-step-head'), jump = el('button', 'ag-edge-step-id', text(step.id)); jump.type = 'button'; jump.dataset.edgeStepJump = text(step.id);
      jump.setAttribute('aria-label', 'Open step ' + text(step.id)); jump.addEventListener('click', () => { if (!focusStep(step.id)) select('run', '', runDetails); });
      head.append(jump, el('span', 'ag-edge-chip', state(step.status).toUpperCase()));
      if (step.verdict) { const verdict = el('span', 'ag-edge-chip ag-edge-verdict', text(step.verdict).toUpperCase()); verdict.dataset.verdict = text(step.verdict).toLowerCase(); head.append(verdict); }
      card.append(head);
      if (step.goal) card.append(el('p', 'ag-edge-goal', cut(step.goal, 110)));
      const rounds = el('p', 'ag-edge-rounds'); rounds.append(el('span', 'ag-edge-label', 'Rounds'), el('span', 'ag-edge-round-list', edgeRounds(step))); card.append(rounds);
      const arts = (Array.isArray(step.artifacts) ? step.artifacts : []).filter(item => item && typeof item === 'object' && (item.id || item.path)).slice(0, 8);
      if (arts.length) {
        const row = el('p', 'ag-edge-artifacts'); row.append(el('span', 'ag-edge-label', 'Artifacts'));
        arts.forEach(item => { const pill = el('span', 'ag-edge-pill', cut(item.id || item.path, 28) + (item.revision != null ? ' r' + text(item.revision) : '')); pill.dataset.revision = text(item.revision ?? ''); row.append(pill); });
        card.append(row);
      }
      if (step.evidence) { const evidence = el('p', 'ag-edge-evidence', cut(step.evidence, 200)); evidence.title = text(step.evidence); card.append(evidence); }
      return card;
    }
    // The body of the inspector: ends, the contract between them, then the round history. `edge` is the drawn edge (null for a review loop).
    function renderEdgeBody(a, b, kind, edge) {
      const ends = section(detailScroll, 'Endpoints'); ends.classList.add('ag-edge-section'); ends.dataset.edgeSection = 'ends';
      const row = el('div', 'ag-edge-ends'); row.append(edgeEnd(a), el('span', 'ag-edge-arrow', kind === 'review' ? '↔' : '→'), edgeEnd(b)); ends.append(row);
      const relations = edgeRelations(a, b), sessions = edgeSessions(a, b), steps = edgeSteps(a, b);
      const contract = section(detailScroll, 'Contract & edges'); contract.classList.add('ag-edge-section'); contract.dataset.edgeSection = 'contract';
      const rule = (routes().find(flow => flow.path.some((name, i) => (name === a && flow.path[i + 1] === b) || (name === b && flow.path[i + 1] === a))) || {}).text;
      if (relations.length || sessions.length) {
        const list = el('ul', 'ag-edge-list');
        relations.slice(0, 20).forEach(rel => list.append(el('li', 'ag-edge-rel', rel.from + (rel.rel === 'feedback_to' ? ' ⟲ ' : ' → ') + rel.to + ' · ' + rel.rel)));
        sessions.slice(0, 10).forEach(item => list.append(el('li', 'ag-edge-rel', 'delegated · ' + cut(item.parent.title || item.parent.id, 28) + ' → ' + cut(item.child.title || item.child.id, 28))));
        contract.append(list);
      }
      if (rule) { const text1 = el('p', 'ag-edge-rule', cut(rule, 300)); contract.append(text1); }
      if (!relations.length && !sessions.length) contract.append(el('p', 'ag-edge-rule ag-edge-empty', (EDGE_RULES[kind] || EDGE_RULES.handoff)(a, b, edge)));
      const history = section(detailScroll, 'Round history & artifacts'); history.classList.add('ag-edge-section'); history.dataset.edgeSection = 'history';
      if (steps.length) appendList(history, steps, step => history.append(edgeStepCard(step)));
      else history.append(el('p', 'ag-run-empty ag-edge-none', 'No task steps run between these two yet.'));
    }
    function renderEdgeDetail() {
      const pair = lines.get(selected.key), edge = pair?.edge;
      eyebrow.textContent = 'Handoff';
      if (!edge) { detailScroll.append(el('h2', 'ag-detail-title', 'Unavailable')); return; }
      detailScroll.append(el('h2', 'ag-detail-title ag-edge-title', edge.from + ' → ' + edge.to));
      const steps = edgeSteps(edge.from, edge.to), intro = el('p', 'ag-detail-intro ag-edge-intro', [EDGE_KIND_WORDS[edge.kind] || 'edge', edge.active ? 'moving now' : 'quiet', plural(steps.length, 'step', 'steps')].join(' · '));
      intro.dataset.active = String(!!edge.active); detailScroll.append(intro);
      renderEdgeBody(edge.from, edge.to, edge.kind, edge);
    }

    // ---- 3. warm syntax colour: a small line scanner that makes spans of text, never markup ----
    // Only warm colours (see the style sheet): keywords rose, strings sand, numbers gold, comments dim, names ink. A line over SYN_LINE
    // characters or a file over SYN_LINES lines stays plain text, so the view is never slowed by a huge input.
    const SYN_LINE = 2000, SYN_LINES = 1500;
    const SYN_LANGS = { py: 'py', js: 'js', cjs: 'js', mjs: 'js', ts: 'js', json: 'json', md: 'md', css: 'css', sh: 'sh', yml: 'yml', yaml: 'yml' };
    const SYN_WORDS = {
      js: 'async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield',
      py: 'None True False and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return self try while with yield',
      sh: 'case do done elif else esac exit export fi for function if in local return set source then unset until while',
      json: 'false null true', yml: 'false no null true yes off on', css: 'important inherit initial none auto', md: ''
    };
    const SYN_SETS = Object.fromEntries(Object.entries(SYN_WORDS).map(([lang, words]) => [lang, new Set(words.split(' ').filter(Boolean))]));
    function synLang(path) { const match = /\.([A-Za-z0-9]+)$/.exec(String(path || '')); return match && Object.hasOwn(SYN_LANGS, match[1].toLowerCase()) ? SYN_LANGS[match[1].toLowerCase()] : ''; }
    // One line as [class, text] pieces (class '' is plain). `state.block` carries an open /* comment from one line to the next.
    function synTokens(line, lang, state) {
      const out = []; let plain = '', i = 0; const n = line.length, words = SYN_SETS[lang];
      const flush = () => { if (plain) { out.push(['', plain]); plain = ''; } };
      const push = (cls, value) => { flush(); out.push([cls, value]); };
      if (lang === 'md') {
        if (/^\s*(```|~~~)/.test(line)) { push('com', line); return out; }
        if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) { push('kw', line); return out; }
        if (/^\s*>/.test(line)) { push('com', line); return out; }
        const mark = /^(\s*(?:[-*+]|\d{1,3}[.)])\s)/.exec(line); if (mark) { push('num', mark[1]); i = mark[1].length; }
        while (i < n) { const tick = line.indexOf('`', i), close = tick < 0 ? -1 : line.indexOf('`', tick + 1); if (tick < 0 || close < 0) { plain += line.slice(i); break; } plain += line.slice(i, tick); push('str', line.slice(tick, close + 1)); i = close + 1; }
        flush(); return out;
      }
      const lineMark = lang === 'js' ? '//' : lang === 'py' || lang === 'sh' || lang === 'yml' ? '#' : '', blocks = lang === 'js' || lang === 'css';
      const word = lang === 'css' || lang === 'yml' || lang === 'sh' ? /[A-Za-z_$][\w$-]*/y : /[A-Za-z_$][\w$]*/y, number = /(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)/y, hex = /#[0-9a-fA-F]{3,8}\b/y;
      const after = at => { let k = at; while (k < n && (line[k] === ' ' || line[k] === '\t')) k++; return line[k] || ''; };
      while (i < n) {
        if (state.block) { const end = line.indexOf('*/', i); if (end < 0) { push('com', line.slice(i)); i = n; } else { push('com', line.slice(i, end + 2)); i = end + 2; state.block = false; } continue; }
        const c = line[i];
        if (blocks && c === '/' && line[i + 1] === '*') { const end = line.indexOf('*/', i + 2); if (end < 0) { push('com', line.slice(i)); state.block = true; i = n; } else { push('com', line.slice(i, end + 2)); i = end + 2; } continue; }
        if (lineMark && line.startsWith(lineMark, i) && (lineMark === '//' || i === 0 || /\s/.test(line[i - 1]))) { push('com', line.slice(i)); i = n; continue; }
        if (c === '"' || c === "'" || (c === '`' && lang === 'js')) {
          let j = i + 1; while (j < n && line[j] !== c) { if (line[j] === '\\') j++; j++; }
          const end = Math.min(n, j + 1), key = (lang === 'json' || lang === 'yml') && after(end) === ':';
          push(key ? 'key' : 'str', line.slice(i, end)); i = end; continue;
        }
        if (lang === 'css' && c === '#') { hex.lastIndex = i; const found = hex.exec(line); if (found) { push('num', found[0]); i += found[0].length; continue; } }
        if (lang === 'css' && c === '@') { word.lastIndex = i + 1; const found = word.exec(line); if (found) { push('kw', '@' + found[0]); i += 1 + found[0].length; continue; } }
        if (c >= '0' && c <= '9' && !/[\w$]/.test(line[i - 1] || '')) { number.lastIndex = i; const found = number.exec(line); if (found) { push('num', found[0]); i += found[0].length; continue; } }
        if (/[A-Za-z_$]/.test(c)) {
          word.lastIndex = i; const found = word.exec(line)[0], next = after(i + found.length);
          push(words && words.has(found) ? 'kw' : (lang === 'css' || lang === 'yml') && next === ':' ? 'key' : next === '(' ? 'fn' : 'id', found); i += found.length; continue;
        }
        plain += c; i++;
      }
      flush(); return out;
    }
    // A line of text into `parent`: coloured spans when the language is known and the line is not huge, else the plain text.
    function synLine(parent, line, lang, state) {
      if (!lang || line.length > SYN_LINE) { parent.append(line); return; }
      synTokens(line, lang, state).forEach(([cls, value]) => { if (cls) parent.append(el('span', 'ag-tok ag-tok-' + cls, value)); else parent.append(value); });
    }
    // A whole file into a <pre>: false (nothing drawn) when it is not coloured, so the caller sets it as plain text.
    function synFill(parent, body, lang) {
      const all = String(body ?? '').split('\n');
      if (!lang || all.length > SYN_LINES) return false;
      const state = { block: false };
      all.forEach((line, i) => { if (i) parent.append('\n'); synLine(parent, line, lang, state); });
      parent.dataset.syntax = lang; return true;
    }
    // The diff of an output as unified rows or as two columns (Split, only where the drawer is wide enough to hold both).
    const SPLIT_FROM = 520;
    // An open diff is drawn again when the drawer crosses the width Split needs (so it never clips narrow, and comes back wide).
    function diffFit() {
      const open = detailScroll.querySelector('.ag-output-diff[data-diff-layout]');
      if (!open) return;
      const wide = splitRoom();
      if ([...detailScroll.querySelectorAll('.ag-output-diff[data-diff-layout]')].some(item => (item.dataset.diffLayout === 'split') !== (wide && diffModes.get(item.dataset.outputDiffView) === 'split'))) refillOutputs();
    }
    const diffModes = new Map();
    const splitRoom = () => !detail.hidden && detail.clientWidth >= SPLIT_FROM;
    function diffRow(kind, line, lang, state) {
      const row = el('div', 'ag-diff-line'); row.dataset.kind = kind;
      const body = el('span', 'ag-diff-text'), shown = kind === 'hunk' || kind === 'note' ? line : line.slice(1);
      if (kind === 'hunk' || kind === 'note') body.append(shown); else synLine(body, shown, lang, state);
      row.append(el('span', 'ag-diff-sign', kind === 'add' ? '+' : kind === 'del' ? '-' : ''), body);
      return row;
    }
    // Deleted and added lines that sit together are paired side by side; a context line stands on both sides.
    function diffSplit(box, rows) {
      const pair = (left, right, whole) => { const item = el('div', 'ag-diff-pair'); if (whole) item.dataset.whole = ''; item.append(left, right); box.append(item); };
      const blank = () => { const cell = el('div', 'ag-diff-line'); cell.dataset.kind = 'empty'; cell.setAttribute('aria-hidden', 'true'); return cell; };
      for (let i = 0; i < rows.length;) {
        const { kind, row } = rows[i];
        if (kind === 'hunk' || kind === 'note') { const note = row; pair(note, el('div', 'ag-diff-line ag-diff-spare'), true); i++; continue; }
        if (kind === 'same') { const copy = row.cloneNode(true); copy.setAttribute('aria-hidden', 'true'); pair(row, copy); i++; continue; }
        const dels = [], adds = [];
        while (i < rows.length && rows[i].kind === 'del') dels.push(rows[i++].row);
        while (i < rows.length && rows[i].kind === 'add') adds.push(rows[i++].row);
        if (!dels.length && !adds.length) { i++; continue; }
        for (let k = 0; k < Math.max(dels.length, adds.length); k++) pair(dels[k] || blank(), adds[k] || blank());
      }
    }
    function diffModeBar(key, mode, wide) {
      const bar = el('span', 'ag-seg ag-diff-mode'); bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Diff layout'); bar.dataset.diffModeBar = key;
      [['unified', 'Unified'], ['split', 'Split']].forEach(([name, label]) => {
        const button = el('button', 'ag-seg-btn', label); button.type = 'button'; button.dataset.diffMode = name; button.dataset.diffKey = key;
        const on = name === 'split' ? mode === 'split' && wide : !(mode === 'split' && wide);
        button.setAttribute('aria-pressed', String(on));
        if (name === 'split' && !wide) { button.disabled = true; button.title = 'Split needs a drawer ' + SPLIT_FROM + ' px wide or more'; button.dataset.narrow = ''; }
        button.addEventListener('click', () => { if (button.disabled || diffModes.get(key) === name || (!diffModes.has(key) && name === 'unified')) return; diffModes.set(key, name); refillOutputs(); });
        bar.append(button);
      });
      return bar;
    }

    // ---- 4. the live burn rate, the time to the cap, and the alert chime (off until the user turns it on) ----
    const BURN_WINDOW_S = 300, BURN_MIN_S = 10, CHIME_KEY = 'agentgraph.chime.v1';
    const burnSamples = [];
    function burnSample() {
      const spent = Number(snapshot?.totals?.cost);
      if (!Number.isFinite(spent)) return;
      const at = packNow(), last = burnSamples[burnSamples.length - 1];
      if (last && (spent < last.cost - 1e-9 || at < last.at - 1)) burnSamples.length = 0; // a new run or a clock that went back: start again
      if (burnSamples.length && burnSamples[burnSamples.length - 1].at === at) burnSamples[burnSamples.length - 1].cost = spent; else burnSamples.push({ at, cost: spent });
      while (burnSamples.length > 1 && at - burnSamples[0].at > BURN_WINDOW_S) burnSamples.shift();
      if (burnSamples.length > 120) burnSamples.splice(0, burnSamples.length - 120);
    }
    // Dollars a minute: the server's rate when it gives one, else the cost seen to grow across the last five minutes of snapshots, else
    // (with no chat spend before the graph) the cost over the graph's time so far, once it is over 10 s old; null (shown as —) when neither is known. Never NaN or Infinity.
    function burnRate() {
      const spent = Number(snapshot?.totals?.cost);
      if (!Number.isFinite(spent) || !(spent > 0)) return null;
      // The server's own burn rate (dollars an hour over 30 minutes) is the first word, so the chip and the Usage figure agree.
      const served = Number(snapshot?.spend?.rate);
      if (snapshot?.spend?.rate != null && Number.isFinite(served) && served > 0) return served / 60;
      // Then the cost seen to grow across the snapshots of the last five minutes.
      if (burnSamples.length > 1) {
        const first = burnSamples[0], last = burnSamples[burnSamples.length - 1], seconds = last.at - first.at, delta = last.cost - first.cost;
        if (seconds > BURN_MIN_S && delta > 0) { const rate = delta / (seconds / 60); if (Number.isFinite(rate) && rate > 0) return rate; }
      }
      // Last, the whole cost over the graph's time so far, only when no chat came before the graph (that spend is not the graph's).
      const chat = Number(snapshot?.spend?.chat);
      if (snapshot?.graph && snapshot.graph.status !== 'passed' && !(Number.isFinite(chat) && chat > 0)) {
        const span = graphSpan(), elapsed = span ? span.end - span.start : 0;
        if (elapsed > BURN_MIN_S) { const rate = spent / (elapsed / 60); if (Number.isFinite(rate) && rate > 0) return rate; }
      }
      return null;
    }
    const burnWords = rate => rate === null ? '—' : rate < .005 ? '<$0.01/min' : '$' + (rate >= 10 ? rate.toFixed(1) : rate.toFixed(2)) + '/min';
    const capWords = minutes => { if (minutes < 1) return '<1m'; if (minutes >= 600) return '>10h'; const whole = Math.round(minutes); return '~' + (whole < 60 ? whole + 'm' : Math.floor(whole / 60) + 'h ' + (whole % 60) + 'm'); };
    // "Burn $0.42/min · ~18m to cap", "Burn $0.42/min" (no cap), "Burn —" (rate unknown) or "Over cap".
    function burnLine() {
      const found = limitState(), rate = burnRate();
      if (found.state === 'over') return 'Over cap';
      if (found.state === 'at') return 'At cap';
      const base = 'Burn ' + burnWords(rate);
      if (found.state === 'none' || rate === null) return base;
      const left = found.limit - found.spent;
      return left > 0 ? base + ' · ' + capWords(left / rate) + ' to cap' : 'At cap';
    }
    let chimeOn = (() => { try { return positionStore()?.getItem(CHIME_KEY) === 'on'; } catch (_) { return false; } })();
    let chimeDue = false, chimeCtx = null;
    function setChime(on) {
      chimeOn = !!on;
      try { positionStore()?.setItem(CHIME_KEY, chimeOn ? 'on' : 'off'); } catch (_) { /* kept for this visit only */ }
      detailScroll.querySelectorAll('[data-chime-pick]').forEach(button => button.setAttribute('aria-pressed', String((button.dataset.chimePick === 'on') === chimeOn)));
      detailScroll.querySelector('[data-chime-group]')?.setAttribute('aria-label', 'Alert chime: ' + (chimeOn ? 'On' : 'Off'));
      if (chimeOn) chimeWarm(); // inside the click: a strict autoplay policy lets the context start here, and not later from a pill
      noteInStatus('Alert chime ' + (chimeOn ? 'on' : 'off'));
    }
    function chimeWarm() {
      try {
        if (typeof options.onChime === 'function') return;
        const Audio = window.AudioContext || window.webkitAudioContext; if (!Audio) return;
        if (!chimeCtx) chimeCtx = new Audio();
        if (chimeCtx.state === 'suspended' && typeof chimeCtx.resume === 'function') Promise.resolve(chimeCtx.resume()).catch(() => {});
      } catch (_) { /* silent */ }
    }
    // Two soft notes (about 440 and 554 Hz, 180 ms in all, a gain of .06). Nothing plays unless the chime is on; a page that blocks or lacks
    // audio is left in silence, never an error.
    function chimePlay() {
      if (!chimeOn || !alive) return;
      try {
        if (typeof options.onChime === 'function') { options.onChime(); return; }
        chimeWarm(); if (!chimeCtx) return;
        const t0 = chimeCtx.currentTime;
        [[440, 'sine', 0], [554.37, 'triangle', .09]].forEach(([hertz, shape, delay]) => {
          const tone = chimeCtx.createOscillator(), gain = chimeCtx.createGain(), start = t0 + delay, end = start + .09;
          tone.type = shape; tone.frequency.value = hertz;
          gain.gain.setValueAtTime(0.0001, start); gain.gain.linearRampToValueAtTime(.06, start + .012); gain.gain.exponentialRampToValueAtTime(0.0001, end);
          tone.connect(gain); gain.connect(chimeCtx.destination); tone.start(start); tone.stop(end + .02);
        });
      } catch (_) { /* silent */ }
    }
    cleanups.push(() => { chimeDue = false; try { chimeCtx?.close?.(); } catch (_) { /* nothing to close */ } chimeCtx = null; });
    function renderChimeBlock() {
      const block = runSection('Alert chime', 'chime'), seg = el('div', 'ag-seg'); seg.dataset.chimeGroup = '';
      seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'Alert chime: ' + (chimeOn ? 'On' : 'Off'));
      [['off', 'Off'], ['on', 'On']].forEach(([mode, label]) => {
        const button = setupButton(label, { chimePick: mode }, () => setChime(mode === 'on'), 'ag-seg-btn');
        button.setAttribute('aria-pressed', String((mode === 'on') === chimeOn)); button.title = mode === 'on' ? 'A soft two-note tone when a lane stalls or fails or a gate needs you' : 'No sound';
        seg.append(button);
      });
      block.title = 'A soft tone for a stall, a failure or a gate that needs you. Off until you turn it on.'; block.append(seg);
    }
    // ==== end Desktop UI Pack v4 ================================================================================================
    // The list is drawn each time it opens, so it names only the keys that act here (no 3D keys in 2D, no editing keys where nothing can be edited).
    function keysFill() {
      keysSheet.textContent = '';
      const editing = !!(flowAction || skillAction || rosterAction || teamAction || skillfileAction), looking = orbit.shown;
      const groups = [
        ['Anywhere', [[cmdKey, 'Commands'], ['d', '2D / 3D'], ['f', 'Spotlight'], ['!', 'Next issue'], ['[ ]', 'Previous / next'], ['?', 'This list'], ['Esc', 'Close']]],
        ['On the canvas', [['+ -', 'Zoom'], ['Arrows', looking ? 'Turn' : 'Pan'], ['r', looking ? 'Reset angle' : 'Reset layout'], ['i', 'Open details']]]
      ];
      if (editing) groups.push(['Editing', [...(canAddAgent() ? [['n', 'Add an agent']] : []), ['c', 'Start a path'], ['Del', 'Remove'], [undoKey, 'Undo']]]);
      groups.forEach(([heading, rows]) => {
        const group = el('div', 'ag-keys-group'); group.setAttribute('role', 'group'); group.setAttribute('aria-label', heading);
        group.append(el('div', 'ag-keys-head', heading));
        rows.forEach(([key, label]) => { const row = el('div', 'ag-keys-row'); row.append(el('kbd', '', key), el('span', '', label)); group.append(row); });
        keysSheet.append(group);
      });
    }
    // Under the ? button, inside the pane (the button's right edge is the sheet's right edge when there is room).
    function keysPlace() {
      const pane = network.getBoundingClientRect(), anchor = helpButton.getBoundingClientRect();
      if (pane.width <= 0) return;
      const width = Math.max(120, Math.min(264, pane.width - 16));
      const left = clamp(anchor.right - pane.left - width, 8, Math.max(8, pane.width - width - 8));
      const top = Math.max(8, anchor.bottom - pane.top + 6);
      keysSheet.style.width = width + 'px'; keysSheet.style.left = left + 'px'; keysSheet.style.top = top + 'px';
      keysSheet.style.maxHeight = Math.max(80, pane.height - top - 8) + 'px';
    }
    function keysClose(refocus) {
      if (keysSheet.hidden) return;
      keysSheet.hidden = true; helpButton.setAttribute('aria-expanded', 'false');
      if (refocus) (lastKeysOrigin?.isConnected ? lastKeysOrigin : viewport).focus({ preventScroll: true });
    }
    function keysOpen(origin) {
      // From a key the focus goes back to where it was; from the button, to the button.
      lastKeysOrigin = origin || document.activeElement;
      tipHide(true); keysFill(); keysSheet.hidden = false; keysPlace(); helpButton.setAttribute('aria-expanded', 'true');
      keysSheet.focus({ preventScroll: true });
    }
    listen(helpButton, 'click', () => { if (keysSheet.hidden) keysOpen(helpButton); else keysClose(true); });
    listen(commandsButton, 'click', () => { if (typeof paletteOpen === 'function') paletteOpen(); });
    listen(keysSheet, 'focusout', event => { if (!keysSheet.hidden && event.relatedTarget && !keysSheet.contains(event.relatedTarget) && event.relatedTarget !== helpButton) keysClose(false); });
    // A text field, in this page or in the view (a side chat box, an instruction editor), keeps every key to itself.
    const FIELD = 'textarea, input, select, [contenteditable]:not([contenteditable="false"])';
    // The keys only act outside a field, never with Ctrl, Cmd or Alt, and never over another key's own handling.
    listen(root, 'keydown', event => {
      if (!alive || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || !snapshot) return;
      if (event.target.closest?.(FIELD)) return;
      if (event.key === '?') { event.preventDefault(); if (keysSheet.hidden) keysOpen(); else keysClose(true); return; }
      if (event.key === 'f' || event.key === 'F') { event.preventDefault(); toggleSpotlight(); return; }
      if (event.key === '!') { if (nextAttention(1)) event.preventDefault(); return; }
      if ((event.key === '[' || event.key === ']') && stepAgent(event.key === ']' ? 1 : -1)) event.preventDefault();
    });
    listen(document, 'keydown', event => {
      if (event.key !== 'Escape' || keysSheet.hidden) return;
      event.preventDefault(); event.stopPropagation(); keysClose(true);
    }, true);
    listen(document, 'pointerdown', event => { if (!keysSheet.hidden && !keysSheet.contains(event.target) && !helpButton.contains(event.target)) keysClose(false); }, true);
    listen(detailScroll, 'change', event => { if (event.target.matches('[data-run-team]')) switchTeam(event.target.value); });
    listen(detailScroll, 'click', event => {
      const liveLink = event.target.closest('[data-beat-row]');
      if (liveLink) {
        if (liveLink.dataset.beatRow === 'learning') select('learning', '', liveLink);
        else detailScroll.querySelector('[data-run-section="loops"]')?.scrollIntoView({ block: 'start' });
        return;
      }
      const stepLink = event.target.closest('[data-run-step]');
      if (stepLink) { const node = stepsById.get(stepLink.dataset.runStep), owner = node && nodeOwners.get(node.id); if (node) select(owner ? 'agent' : 'run', owner || '', nodes.get(owner) || runDetails, node.id); return; }
      const reviewLink = event.target.closest('[data-run-review]');
      if (reviewLink) { select('loop', reviewLink.dataset.runReview, loopViews.get(reviewLink.dataset.runReview)?.group); return; }
      const workLink = event.target.closest('[data-run-work]');
      if (workLink) { select('work-loop', workLink.dataset.runWork, workLoopViews.get(workLink.dataset.runWork)?.group); return; }
      const foldLink = event.target.closest('[data-run-open-fold]');
      if (foldLink) { const row = [...detailScroll.querySelectorAll('[data-run-fold]')].find(item => item.dataset.runFold === foldLink.dataset.runOpenFold); if (row) { row.open = true; lazySteps.get(row)?.(); row.scrollIntoView({ block: 'nearest' }); } return; }
      const opener = event.target.closest('[data-open-session]');
      if (opener) { openSession(opener.dataset.openSession); return; }
      const skillButton = event.target.closest('[data-skill-request]');
      if (skillButton) {
        if (skillButton.disabled) return;
        const request = JSON.parse(skillButton.dataset.skillRequest), owner = agentsByName.get(request.agent);
        if (owner && request.on === false && request.skill && !skillPending.has(owner.name) && skillsOf(owner).includes(request.skill)) ghostSkill(owner.name, request.skill, skillsOf(owner).indexOf(request.skill));
        askSkill(request).catch(() => { if (alive) clearGhosts(request.agent); });
        return;
      }
      const removeRoute = event.target.closest('[data-route-remove]');
      if (removeRoute) { removeFlow(removeRoute.dataset.routeRemove); return; }
      const runGo = event.target.closest('[data-run-go]');
      if (runGo) { if (!runGo.disabled) runPath(runGo.dataset.runGo); return; }
      const commandSwitch = event.target.closest('[data-route-command]');
      if (commandSwitch) { if (!commandSwitch.disabled && commandSwitch.getAttribute('aria-disabled') !== 'true') setCommand(commandSwitch.dataset.routeCommand, commandSwitch.getAttribute('aria-checked') !== 'true'); return; }
      const control = event.target.closest('button');
      if (control && !control.disabled) {
        const data = control.dataset, current = selected?.type === 'agent' ? selected.key : '';
        if ('draftCancel' in data) { dropDraft(); plus.focus({ preventScroll: true }); return; }
        if ('draftRetry' in data) {
          // Try again puts the circle back where it was and asks again.
          if (!draft && failedDraft) { draft = failedDraft; failedDraft = null; }
          if (draft && !draft.pending) { draft.pending = true; draft.error = ''; drawDraft(); createDraft(); }
          return;
        }
        if ('agentRemove' in data) { removeAgent(data.agentRemove); return; }
        if ('skillOpen' in data) { openSkill(data.skillOpen, current, control); return; }
        if ('skillNew' in data) { select('new-skill', data.skillNew, control); return; }
        if ('skillSave' in data) { saveSkill(); return; }
        if ('skillCancel' in data) { if (skillView && !formBusy) { skillDrafts.delete(skillView.id); Object.assign(skillView, { draft: null, error: '', note: '' }); forceDetail(); } return; }
        if ('skillDelete' in data) { deleteSkill(); return; }
        if ('teamStart' in data) { teamDraft = { lead: data.teamStart, members: [] }; forceDetail(); detailScroll.querySelector('[data-team-pick]')?.focus({ preventScroll: true }); return; }
        if ('teamCancel' in data) { teamDraft = null; forceDetail(); return; }
        if ('teamCreate' in data) { const members = [...detailScroll.querySelectorAll('[data-team-pick]:checked')].map(box => box.value); if (members.length) createTeam(data.teamCreate, members); return; }
        const team = teamLedBy(current);
        if ('teamDrop' in data && team) { setMembers(team, membersOf(team).filter(name => name !== data.teamDrop)); return; }
        if ('teamAddButton' in data && team) { const choice = detailScroll.querySelector('[data-team-add]'); if (choice?.value && !membersOf(team).includes(choice.value)) setMembers(team, [...membersOf(team), choice.value]); return; }
        if ('teamRemove' in data && team) { removeTeam(team); return; }
      }
      const link = event.target.closest('[data-flow-peer]');
      if (link) { select('agent', link.dataset.flowPeer, nodes.get(link.dataset.flowPeer)); detailScroll.scrollTop = 0; }
    });
    // The instruction is saved when focus leaves it or on Ctrl/Cmd+Enter; its state shows beside it.
    listen(detailScroll, 'submit', event => {
      event.preventDefault();
      const form = event.target.closest('[data-form]');
      if (form?.dataset.form.startsWith('new-skill:')) submitSkill(form, form.dataset.form.slice(10));
    });
    listen(detailScroll, 'change', event => {
      const basis = event.target.closest('[data-new="basis"]');
      if (basis) { const model = basis.form?.querySelector('[data-new="model"]'); if (model) { model.closest('label').hidden = basis.value !== 'typed'; if (basis.value === 'typed') model.focus({ preventScroll: true }); } }
      const pick = event.target.closest('[data-team-pick]');
      if (pick && teamDraft) teamDraft.members = [...detailScroll.querySelectorAll('[data-team-pick]:checked')].map(box => box.value);
    });
    listen(detailScroll, 'input', event => {
      const skill = event.target.closest('[data-skill-text]');
      if (skill && skillView?.id === skill.dataset.skillText) {
        if (skill.value === skillView.text) skillDrafts.delete(skillView.id); else skillDrafts.set(skillView.id, { draft: skill.value, rev: skillDrafts.get(skillView.id)?.rev || skillView.rev });
        skillView.draft = skill.value; skillView.note = ''; const state = detailScroll.querySelector('[data-skill-state]'); if (state) state.textContent = skill.value === skillView.text ? 'Saved' : 'Changed'; }
      const team = event.target.closest('[data-team-text]');
      if (team && team.dataset.saving !== 'true' && team.dataset.manual !== 'true') { const long = overLimit(team.value); setTeamState(long ? 'error' : team.value === team.dataset.saved ? 'saved' : 'unsaved', long); }
      if (team) savePaused(team, saveTeamText);
      const route = event.target.closest('[data-route-text]');
      if (route) savePaused(route, saveRouteText);
      const own = event.target.closest('[data-agent-text]');
      if (own && own.dataset.saving !== 'true' && own.dataset.manual !== 'true') setAgentTextState(own.value === own.dataset.saved ? 'saved' : 'unsaved');
      if (own) savePaused(own, saveAgentText);
      const goal = event.target.closest('[data-run-goal]');
      if (goal) {
        goals.set(goal.dataset.runGoal, goal.value);
        const count = goal.closest('.ag-path-run')?.querySelector('[data-run-count]'), counted = goalCount(goal.value);
        if (count) { count.textContent = counted ? counted.said : ''; if (counted) count.dataset.kind = counted.kind; else delete count.dataset.kind; }
        const state = runStates.get(goal.dataset.runGoal);
        if (state?.note?.kind === 'error' && goal.value.trim() && !(counted?.kind === 'error')) { runStates.set(goal.dataset.runGoal, {}); goal.closest('.ag-path-run')?.querySelector('.ag-run-note')?.remove(); }
      }
    });
    // An instruction is saved after a short pause in typing (as well as on leaving the box, Escape and Ctrl/Cmd+Enter),
    // and whatever is still unsaved goes when the page is hidden or closed.
    const pauses = new WeakMap(), TYPE_PAUSE_MS = 700;
    function savePaused(box, save) {
      clearTimeout(pauses.get(box));
      if (box.dataset.manual === 'true') return; // after a stale refusal it waits for the user
      const timer = later(() => { if (alive && box.isConnected && box.value !== box.dataset.saved) save(box); }, TYPE_PAUSE_MS);
      pauses.set(box, timer);
    }
    function flushTyping() {
      detailScroll.querySelectorAll('[data-route-text]').forEach(box => { if (box.value !== box.dataset.saved) saveRouteText(box); });
      detailScroll.querySelectorAll('[data-team-text]').forEach(box => { if (box.value !== box.dataset.saved) saveTeamText(box); });
      detailScroll.querySelectorAll('[data-agent-text]').forEach(box => { if (box.value !== box.dataset.saved) saveAgentText(box); });
    }
    listen(window, 'pagehide', flushTyping);
    listen(document, 'visibilitychange', () => { if (document.hidden) flushTyping(); });
    listen(detailScroll, 'input', event => { const box = event.target.closest('[data-route-text]'); if (box && box.dataset.saving !== 'true' && box.dataset.manual !== 'true') { const long = overLimit(box.value); if (long) setRouteState('error', long); else setRouteState(box.value === box.dataset.saved ? 'saved' : 'unsaved'); } });
    listen(detailScroll, 'focusout', event => { const named = event.target.closest('[data-route-name]'); if (named) saveName(named); const box = event.target.closest('[data-route-text]'); if (box) saveRouteText(box, true); const team = event.target.closest('[data-team-text]'); if (team) saveTeamText(team, true); const own = event.target.closest('[data-agent-text]'); if (own) saveAgentText(own, true); });
    // Focus coming into an instruction box starts its editing session: its saves until it is left are one undo step.
    listen(detailScroll, 'focusin', event => {
      const box = event.target.closest('[data-route-text], [data-team-text], [data-agent-text]');
      if (box) textSessions.delete(box.dataset.routeText !== undefined ? 'flow:' + box.dataset.routeText : box.dataset.teamText !== undefined ? 'team:' + box.dataset.teamText : 'agent:' + box.dataset.agentText);
    });
    listen(detailScroll, 'change', event => { const rename = event.target.closest?.('[data-rename]'); if (rename && rename.value.trim() && rename.value.trim() !== rename.dataset.rename) renameAgent(rename.dataset.rename, rename.value.trim(), rename); });
    listen(detailScroll, 'keydown', event => {
      // A held Enter or Space on Remove or the command switch asks once.
      if (event.repeat && (event.key === 'Enter' || event.key === ' ') && event.target.closest('[data-route-command], [data-route-remove]')) { event.preventDefault(); return; }
      const rename = event.target.closest('[data-rename]');
      if (rename) {
        const name = rename.dataset.rename, way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
        // Alt+arrows move the agent being named (by keyboard it was placed at a free spot).
        if (way && event.altKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault(); const p = positions.get(name); if (!p) return;
          stopLayout(); const before = copyMoves(); moveNode(name, p.x + way[0] * NUDGE_PX, p.y + way[1] * NUDGE_PX); finishMove(before, { agent: name, by: 'key' }); return;
        }
        if (event.key === 'Enter') { event.preventDefault(); renameAgent(name, rename.value.trim(), rename); return; }
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); rename.value = name; rename.blur(); viewport.focus({ preventScroll: true }); return; }
      }
      const named = event.target.closest('[data-route-name]');
      if (named && event.key === 'Enter') { event.preventDefault(); saveName(named); return; }
      if (named && event.key === 'Escape' && named.value !== named.dataset.saved) { event.preventDefault(); event.stopPropagation(); named.value = named.dataset.saved; return; }
      // Enter in the goal box is a new line; Ctrl/Cmd+Enter runs (or copies).
      const goal = event.target.closest('[data-run-goal]');
      if (goal && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); runPath(goal.dataset.runGoal); return; }
      const box = event.target.closest('[data-route-text]');
      if (box && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); saveRouteText(box, true); }
      const team = event.target.closest('[data-team-text]');
      if (team && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); saveTeamText(team, true); }
      const own = event.target.closest('[data-agent-text]');
      if (own && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); saveAgentText(own, true); }
      if (event.target.closest('[data-skill-text]') && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); saveSkill(); }
    });
    listen(root, 'keydown', event => {
      if (event.key === 'Escape' && draft?.following) { event.preventDefault(); dropDraft(); return; }
      if (event.key === 'Escape' && (press?.moved || drag?.moved)) { event.preventDefault(); cancelDrag(); return; }
      const typing = !!event.target.closest('textarea, input, select');
      if (!typing && !event.defaultPrevented && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z') {
        if (flowHistory.length) { event.preventDefault(); undoFlow(); }
        return;
      }
      if ((flowAction || skillAction || rosterAction || teamAction || skillfileAction) && !typing && !event.defaultPrevented) {
        const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
        // Delete and Backspace edit text in a field (excluded above) and do nothing on the details panel's controls.
        const inPanel = !!event.target.closest('.ag-detail');
        if (event.key === 'Escape' && (pickedFlow || pickedMember) && !trail.length && !press && !inPanel) { pickFlow(''); }
        if (event.key === 'Escape' && (trail.length || press)) { event.preventDefault(); if (press?.moved) finishMove(press.before); cancelPress(); dropTrail(); return; }
        // Backspace drops the newest step of a pending path; with none it deletes a flow or a group line, never an agent.
        if (event.key === 'Backspace' && plain && trail.length && !inPanel) { event.preventDefault(); backStep(); return; }
        if (event.key === 'Enter' && plain && trail.length && !event.target.closest('.ag-detail, button, [data-agent]')) { event.preventDefault(); finishTrail(); return; }
        // Delete with a path of two or more steps pending does nothing (Backspace and Escape edit the path).
        if ((event.key === 'Delete' && trail.length <= 1 || event.key === 'Backspace' && !trail.length) && plain && !inPanel) {
          // A held key deletes once.
          if (event.repeat) { event.preventDefault(); return; }
          const target = deleteTarget(event.target), remove = event.key === 'Backspace' && target?.type === 'agent' ? null : deleter(target);
          if (remove) { event.preventDefault(); remove(); }
          // An agent that stays (the orchestrator, the council, a seat, one the roster keeps) says why every time: it
          // shakes, the reason is its tooltip and is announced, whether or not its details are open.
          else if (event.key === 'Delete' && target?.type === 'agent') { const why = removableOf(target.key).why; if (why) refuseFlow(target.key, why, false); }
          return;
        }
      }
      if (event.key === 'Escape' && (selected || blockerLens)) { event.preventDefault(); if (blockerLens) setLens(false); if (selected) closeDetails(); }
    });
    listen(detailScroll, 'toggle', event => {
      const row = event.target;
      if (row.open) lazySteps.get(row)?.();
      if (row.dataset.runFold) { if (row.open) openFolds.add(row.dataset.runFold); else openFolds.delete(row.dataset.runFold); }
      if (row.dataset.step) {
        if (row.open) openSteps.add(row.dataset.step);
        else openSteps.delete(row.dataset.step);
      }
    }, true);
    listen(fit, 'click', () => { reseat(); visibleAgents.forEach(agent => positionNode(agent.name)); updateEdges(); fitView(true); });
    listen(panCue, 'click', () => {
      camera.y += (panCue.dataset.direction === 'down' ? -1 : 1) * viewport.clientHeight * .7;
      camera.touched = true; camera.own = true; clampPan(); transform();
    });
    listen(viewport, 'wheel', event => {
      event.preventDefault(); const rect = viewport.getBoundingClientRect();
      // A plain wheel zooms at every width, as Ctrl+wheel and a pinch do (n114: one gesture, one meaning); a drag pans.
      zoomAt(camera.scale * Math.exp(-clamp(event.deltaY, -160, 160) * .007), event.clientX - rect.left, event.clientY - rect.top);
    }, { passive: false });
    listen(nodeLayer, 'click', event => {
      const ring = learningRingHit(event);
      if (ring) { select('learning', '', ring); return; }
      if (event.target.closest('[data-learning]')) return; // (a resting ring that gave way to a line)
      const node = event.target.closest('[data-agent]');
      // A left click builds (with actions.flow); it never opens details, which a right-click does.
      if (node && !suppressClick && flowAction) pressAgent(node.dataset.agent);
    });
    // While a worker-and-judge run is open in the loop's own details, a click on one of the loop's lines on the canvas shows the history of the step
    // that line stands for: the first line the worker's, each later one its judge's. Without an open run a line click does what it did.
    listen(viewport, 'click', event => {
      const hit = event.target.closest?.('.ag-route-hit'), group = hit && hit.closest('[data-route]'), view = group && routeViews.get(group.dataset.route);
      if (!view || !lcOpen || !(selected?.type === 'flow' && selected.key === group.dataset.route)) return;
      const full = lcRuns.get(lcOpen); if (!full || !lcIsTeam(full) || (lc.data?.runs || []).find(run => run.run === lcOpen)?.flow !== group.dataset.route) return;
      const at = view.steps.findIndex(step => step.hit === hit), name = view.flow.path[Math.max(0, at)];
      lcInspect = { run: lcOpen, step: at <= 0 ? 'work' : 'judge:' + name }; lcRedraw('c:inspect:' + lcOpen + ':' + lcInspect.step);
    });
    // Moving between agents with the keyboard while a path is pending draws the line to the focused one.
    function aimAtFocus() {
      const node = document.activeElement?.closest?.('[data-agent]'), p = node && nodeLayer.contains(node) && positions.get(node.dataset.agent);
      if (!flowAction || !trail.length || trailPending || !p) return;
      showWire(trail.at(-1), p.x, p.y); aim(node.dataset.agent);
    }
    listen(nodeLayer, 'focusin', aimAtFocus);
    // A right-click (two-finger click, Ctrl+click on a Mac) on a node, a flow or a loop opens its details and
    // replaces the browser's menu there only. It is never a click: the press it began is forgotten, so it does
    // not arm, connect, finish or cancel a path, start a drag or count towards a double-click.
    listen(root, 'contextmenu', event => {
      if (keyMenu) { keyMenu = false; event.preventDefault(); return; }
      // During a drag a right-click is ignored: the drag goes on and no menu opens.
      if (press?.moved || drag?.moved) { event.preventDefault(); return; }
      const line = !event.target.closest?.('[data-agent], [data-sidechat]') && event.clientX !== undefined ? lineAt(event.clientX, event.clientY, event.target) : null; // (the side chat's moon wins over a line behind it)
      const target = infoTarget(line || event.target);
      if (!target) return;
      event.preventDefault();
      if (hold && !hold.fired) { clearTimeout(hold.timer); timers.delete(hold.timer); hold.timer = null; hold.fired = true; openInfo(target); return; }
      if (hold?.fired) return;
      if (press && !press.moved) press = null;
      if (drag && !drag.moved) drag = null;
      openInfo(target);
    });
    listen(viewport, 'keydown', event => {
      const ring = event.target.closest('[data-learning]');
      if (ring && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); select('learning', '', ring); return; }
      const moon = event.target.closest('[data-sidechat]');
      if (moon && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); select('sidechat', '', moon); return; }
      const iring = event.target.closest('[data-iloop-ring]');
      if (iring && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); select('iloop', iring.dataset.iloopRing, iring); return; }
      const work = event.target.closest('[data-work-loop-id]');
      if (work && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); select('work-loop', work.dataset.workLoopId, work); return; }
      const loop = event.target.closest('[data-loop-id]');
      if (loop && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); select('loop', loop.dataset.loopId, loop); return; }
      const route = event.target.closest('[data-route]');
      if (route && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); select('flow', route.dataset.route, route); return; }
      const member = event.target.closest('[data-team-line]');
      if (member && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); openInfo(infoTarget(member)); return; }
      const edgeLink = event.target.closest('[data-edge-link]');
      if (edgeLink && edgeHitLayer.contains(edgeLink) && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); const target = infoTarget(edgeLink); if (target) openInfo(target); return; }
      // `g` opens a focused or picked path's details at its goal box, to run it.
      if (event.key.toLowerCase() === 'g' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && canRun()) {
        const id = route ? route.dataset.route : event.target === viewport ? pickedFlow : '';
        if (id && routeById(id)) { event.preventDefault(); openRun(id); return; }
      }
      // `n` opens the +'s menu (where the roster can be written).
      if ((event.target === viewport || event.target.closest('[data-agent]')) && event.key.toLowerCase() === 'n' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && canAddAgent()) { event.preventDefault(); openAddMenu(true); return; }
      // `i`, the context-menu key and Shift+F10 open the focused node's, flow's or loop's details; nothing else changes.
      if (infoKey(event)) {
        const target = infoTarget(event.target);
        if (target) {
          event.preventDefault();
          if (event.key !== 'i' && event.key !== 'I') { keyMenu = true; later(() => { keyMenu = false; }, 600); }
          openInfo(target); return;
        }
      }
      const node = event.target.closest('[data-agent]');
      // Shift+Enter opens an agent's details whatever is pending; `r` puts every agent back in its automatic place.
      if (node && event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); activateAgent(node.dataset.agent, node); return; }
      if ((node || event.target === viewport) && event.key.toLowerCase() === 'r' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); resetMoves(); return; }
      if (node && flowAction && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const key = node.dataset.agent;
        if ((event.key === 'Enter' || event.key === ' ') && trail.length) { event.preventDefault(); pressAgent(key); return; }
        if (event.key.toLowerCase() === 'c' && !event.shiftKey) { event.preventDefault(); if (trail.length === 1 && trail[0] === standIn(key)) dropTrail(); else startTrail(key); return; }
        // `l`: the keyboard's double-click, the agent's loop on itself (only with no path of two or more pending).
        if (event.key.toLowerCase() === 'l' && !event.shiftKey) { event.preventDefault(); if (trail.length <= 1 && !trailPending) loopOnItself(key); return; }
        if (!event.shiftKey && event.key.startsWith('Arrow')) { event.preventDefault(); focusNext(key, event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1); aimAtFocus(); return; }
      }
      if (node && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); activateAgent(node.dataset.agent, node, event.shiftKey); return; }
      // Alt+arrow (or Shift+arrow) moves the focused agent; the presses in a row on one agent undo as one move.
      if (node && (event.altKey || event.shiftKey) && !event.ctrlKey && !event.metaKey && event.key.startsWith('Arrow')) {
        const key = node.dataset.agent, p = positions.get(key);
        if (!p) return;
        stopLayout(); let x = p.x, y = p.y;
        if (event.key === 'ArrowLeft') x -= NUDGE_PX;
        else if (event.key === 'ArrowRight') x += NUDGE_PX;
        else if (event.key === 'ArrowUp') y -= NUDGE_PX;
        else if (event.key === 'ArrowDown') y += NUDGE_PX;
        else return;
        event.preventDefault(); camera.touched = true;
        const before = copyMoves(); moveNode(key, x, y); finishMove(before, { agent: key, by: 'key' });
        // The user's own pan and zoom stay (n8 major 6): only an automatic view is fitted again.
        if (arrangement === 'compact' || camera.own) { clampPan(); transform(); } else fitView(false);
        return;
      }
      if (event.target !== viewport) return;
      if (event.key === '+' || event.key === '=') zoomAt(camera.scale * 1.2);
      else if (event.key === '-') zoomAt(camera.scale / 1.2);
      else if (event.key === 'ArrowLeft') camera.x += 45;
      else if (event.key === 'ArrowRight') camera.x -= 45;
      else if (event.key === 'ArrowUp') camera.y += 45;
      else if (event.key === 'ArrowDown') camera.y -= 45;
      else return;
      event.preventDefault(); camera.touched = true; camera.own = true; clampPan(); transform();
    });
    listen(viewport, 'pointerdown', event => {
      keyMenu = false;
      if (event.button !== 0 && event.pointerType !== 'touch') return;
      // While an agent is pressed or dragged, a second pointer is ignored.
      if (press && press.id !== event.pointerId) return;
      swallowClick = false; swallowDouble = false;
      if (learningRingHit(event)) return;
      // A resting ring that gives way to a line is not the planet it sits on: the press is the line's.
      const ringYields = !!event.target.closest('[data-learning]');
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      clearHold();
      // Touch: a press held still opens the details of what it is on; one that moves first is a drag or a pan.
      const touched = event.pointerType === 'touch' && pointers.size === 1 && infoTarget(event.target);
      if (touched) {
        const id = event.pointerId;
        hold = { id, x: event.clientX, y: event.clientY, fired: false, timer: null };
        hold.timer = later(() => { if (hold?.id === id && !hold.fired) { hold.timer = null; hold.fired = true; openInfo(touched); } }, LONG_PRESS_MS);
      }
      if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values()), rect = viewport.getBoundingClientRect();
        pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), scale: camera.scale, x: ((a.x + b.x) / 2 - rect.left - camera.x) / camera.scale, y: ((a.y + b.y) / 2 - rect.top - camera.y) / camera.scale };
        drag = null; suppressClick = true;
        if (press?.moved) finishMove(press.before);
        cancelPress(); clearHold();
      } else if (pointers.size === 1 && !ringYields && event.target.closest('[data-agent]')) {
        // On an agent a press is a click, whatever its length; once it moves past MOVE_PX it moves the agent
        // instead, and then it never arms, selects, starts or finishes a path.
        const node = event.target.closest('[data-agent]'), key = node.dataset.agent, p = positions.get(key);
        cancelPress(); drag = null; suppressClick = false;
        press = { id: event.pointerId, key, startX: event.clientX, startY: event.clientY, x: p ? p.x : 0, y: p ? p.y : 0, moved: false, before: null };
        node.focus({ preventScroll: true });
      } else if (pointers.size === 1) {
        const seat = event.target.closest?.('[data-seat-agent]'), loop = seat ? null : lineAt(event.clientX, event.clientY, event.target);
        drag = { id: event.pointerId, route: loop?.dataset.route || '', member: loop?.dataset.teamLine || '', edge: loop?.dataset.edgeLink || '', seat: seat && senateLayer.contains(seat) ? seat : null, startX: event.clientX, startY: event.clientY, x: camera.x, y: camera.y, moved: false };
        suppressClick = false;
        if (loop) loop.focus({ preventScroll: true });
      }
      viewport.setPointerCapture(event.pointerId);
    });
    listen(viewport, 'pointermove', event => {
      if (!pointers.size && event.pointerType !== 'touch') hoverOn(event.target.closest?.('[data-agent]') ? null : lineAt(event.clientX, event.clientY, event.target));
      if (flowAction && trail.length && !trailPending && !press) { const point = stagePoint(event.clientX, event.clientY); showWire(trail.at(-1), point.x, point.y); aim(agentAt(event.clientX, event.clientY)); }
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (hold?.id === event.pointerId && !hold.fired && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > MOVE_PX) clearHold();
      if (pinch && pointers.size >= 2) {
        const [a, b] = Array.from(pointers.values()), rect = viewport.getBoundingClientRect();
        camera.scale = clamp(pinch.scale * Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, pinch.distance), nameFloor(), 3);
        camera.x = (a.x + b.x) / 2 - rect.left - pinch.x * camera.scale;
        camera.y = (a.y + b.y) / 2 - rect.top - pinch.y * camera.scale;
        camera.touched = true; camera.own = true; transform(); return;
      }
      if (press && press.id === event.pointerId) {
        const dx = event.clientX - press.startX, dy = event.clientY - press.startY;
        if (!press.moved && Math.hypot(dx, dy) <= MOVE_PX) return;
        if (!positions.has(press.key)) return;
        if (!press.moved) { press.moved = true; press.before = copyMoves(); stopLayout(); suppressClick = true; camera.touched = true; viewport.dataset.dragging = 'true'; }
        moveNode(press.key, press.x + dx / camera.scale, press.y + dy / camera.scale);
        // A pending path stays as it was: its line waits at the newest step instead of following the pointer.
        const last = flowAction && trail.length && !trailPending && positions.get(trail.at(-1));
        if (last) { showWire(trail.at(-1), last.x, last.y); aim(''); }
        return;
      }
      if (!drag || drag.id !== event.pointerId) return;
      const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
      // One threshold for every drag: the background pans, like an agent moves, only past MOVE_PX.
      if (!drag.moved && Math.hypot(dx, dy) <= MOVE_PX) return;
      drag.moved = true; suppressClick = true; viewport.dataset.dragging = 'true';
      camera.x = drag.x + dx; camera.y = drag.y + dy; clampPan();
      // The view becomes the user's only when the camera actually moved (a narrow view that fits is held in place).
      if (Math.abs(camera.x - drag.x) > .01 || Math.abs(camera.y - drag.y) > .01) { camera.touched = true; camera.own = true; }
      transform();
    });
    function pointerUp(event) {
      if (!pointers.has(event.pointerId)) return;
      // A long press already opened details: its release is not a click.
      const held = hold?.id === event.pointerId && hold.fired;
      clearHold();
      if (press && press.id === event.pointerId) {
        const current = press; cancelPress();
        if (current.moved) {
          // Dropped where it is: the camera does not move, so the agent stays under the pointer. The browser's
          // click (and dblclick) after it is swallowed, and the double-click timer starts again.
          swallowClick = true; lastClick = null;
          finishMove(current.before);
          if (arrangement === 'compact') { clampPan(); transform(); }
          if (trail.length && !trailPending) trailChanged();
        } else if (event.type === 'pointerup' && !pinch && !held) {
          cleanPresses++;
          // A click builds: on a canvas that draws flows it starts a path or adds a step. It never opens details.
          pickFlow('');
          if (flowAction) clickAgent(current.key);
        }
        suppressClick = true;
      }
      if (drag?.moved) { cleanPresses = 0; swallowClick = true; lastClick = null; } else if (event.type === 'pointerup' && drag && !pinch && !held) cleanPresses++;
      // A click on empty canvas (or on a line) while a path is pending drops the whole path. Otherwise a click
      // on a drawn flow picks it (Delete removes it), and anywhere else lets it go.
      if (event.type === 'pointerup' && drag && !drag.moved && !pinch && !held) {
        if (drag.seat) openSenateSeat(drag.seat);
        else if (trail.length) dropTrail();
        else if (drag.edge && lines.get(drag.edge)?.link) { pickFlow(''); select('edge', drag.edge, lines.get(drag.edge).link.group); }
        else if (drag.member && teamLines.has(drag.member)) pickMember(drag.member);
        else pickFlow(drag.route && routeById(drag.route) ? drag.route : '');
      }
      if (drag && !drag.moved) suppressClick = true;
      pointers.delete(event.pointerId); pinch = null; drag = null; viewport.dataset.dragging = 'false';
      if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
    }
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => listen(viewport, name, pointerUp));
    listen(viewport, 'pointerleave', () => hoverOn(null));
    // The click a browser fires after a drag (or an Escape-cancelled drag) ends is not a click.
    listen(viewport, 'click', event => { if (swallowClick) { swallowClick = false; event.stopPropagation(); event.preventDefault(); } }, true);
    // A double-click is two clicks first: on an agent with no path the second click has already made its loop on
    // itself (see clickAgent); this only catches a double-click slower than DOUBLE_MS (a long system setting),
    // where the second click cancelled. With a path pending the two clicks have already finished it there.
    // A double-click on empty canvas puts every agent back in its automatic place. One whose clicks were part of a
    // drag does nothing.
    listen(viewport, 'dblclick', event => {
      if (swallowDouble) { swallowDouble = false; event.preventDefault(); loneCancel = ''; return; }
      if (cleanPresses < 2) { loneCancel = ''; return; }
      const name = event.target.closest?.('[data-agent]')?.dataset.agent || agentAt(event.clientX, event.clientY);
      if (!name && !event.target.closest?.('[data-route], [data-team-line], [data-loop-id], [data-work-loop-id], [data-edge-link], [data-learning], button')) { event.preventDefault(); resetMoves(); return; }
      if (!flowAction || trailPending) return;
      const step = name && standIn(name);
      if (!step) return;
      if ((!trail.length && loneCancel === step) || (trail.length === 1 && trail[0] === step)) { event.preventDefault(); loopOnItself(step); }
      loneCancel = '';
    });

    function render(data) {
      const previousTeam = activeTeam;
      snapshot = { ...data, agents: prepareRoster(data) };
      // The liveness fields count as a change (a cleared harvest error must redraw the details), but not their ages, which move with every poll.
      const plain = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
      const beat = plain(data.loop_health) ? { ...data.loop_health, age_seconds: 0 } : data.loop_health;
      const learned = plain(data.learning) ? { ...data.learning, harvest: plain(data.learning.harvest) ? { ...data.learning.harvest, age_seconds: 0 } : data.learning.harvest } : data.learning;
      const stamp = JSON.stringify([data.agents, data.graph, data.warnings, data.totals, data.escalation, data.root?.wear, data.structure, data.skill_warnings, data.skills, data.roster, data.mcp, data.sidechat, data.spend, data.setup, beat, learned, data.implementer_loops]);
      if (stamp !== renderStamp) { renderStamp = stamp; renderRevision++; }
      // The host's answer stands for an agent's skills only until a snapshot shows the same list.
      skillOverride.forEach((list, name) => { const agent = (data.agents || []).find(item => item?.name === name); if (!agent || JSON.stringify(agent.skills) === JSON.stringify(list)) skillOverride.delete(name); });
      indexSteps();
      burnSample();
      chatSync();
      sideSync();
      if (activeTeam !== previousTeam) { rememberTeam(previousTeam); restoreTeam(activeTeam); }
      if (trail.some(name => !shownAgents.has(name))) dropTrail();
      const graph = data.graph;
      telemetryButton.hidden = false;
      toastScan();
      runDetails.dataset.notices = String(data.warnings.length + (graph ? graph.problems.length : 0) > 0 || !!data.learning?.due);
      renderActivity(); updatePlus(); updateMcp();
      orbitRuns();
      const previousLayout = layoutSignature;
      if (root.clientWidth > 0 && viewport.clientWidth > 0) {
        addPositions(visibleAgents);
        const labelsChanged = renderNodes(visibleAgents); updateEdges();
        if (!camera.initialized) fitView(false);
        else if (previousLayout !== layoutSignature) settleCamera();
        // Names measured again just after a loop formed or an agent came, nothing else moved: the view stays (n103).
        else if (labelsChanged && !camera.touched && !orbitSettleLater()) { if (layoutChange.steady) { revealNames(layoutChange.changed); clampPan(true); transform(); } else fitView(false); }
      }
      root.dataset.state = visibleAgents.length || graph ? 'ready' : 'empty';
      showEmpty();
      if (initialSelection) {
        const key = initialSelection, step = graph?.nodes.find(n => n.id === key);
        initialSelection = '';
        const agent = agentsByName.get(key) || (step && agentsByName.get(nodeOwners.get(step.id)));
        if (agent) select('agent', agent.name, nodes.get(agent.name), step?.id);
        else if (step) select('run', '', runDetails, step.id);
      }
      // A flow removed elsewhere closes its details; one this view is changing waits for the answer.
      if (selected?.type === 'flow' && !routeById(selected.key) && !busyFlows) closeDetails();
      else renderDetail();
      highlight();
      keepFocus();
      // On a page of its own (options.autofocus) the graph takes the keys once it is drawn, so N works without a click;
      // never from something the user is already in, and never in a host's panel (no autofocus there).
      if (options.autofocus === true && !autofocused && visibleAgents.length) {
        autofocused = true;
        const current = document.activeElement;
        if (!current || current === document.body || current === document.documentElement) viewport.focus({ preventScroll: true });
      }
    }
    let autofocused = false;
    const paneSize = { width: 0, height: 0 };
    function scheduleResize() {
      if (!alive || resizeFrame !== null) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null;
        if (!alive || root.clientWidth <= 0 || root.clientHeight <= 0) return;
        orbitQuick();
        root.classList.toggle('ag-compact', root.clientWidth <= 650);
        READABLE = readableFor(root.clientWidth);
        updateDetailSpace();
        fitFigures();
        diffFit();
        const rect = viewport.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const next = root.clientWidth <= 650 ? 'compact' : 'wide';
        const resized = next !== arrangement || Math.abs(rect.width - camera.width) > .1 || Math.abs(rect.height - camera.height) > .1;
        if (resized) cancelInteraction();
        root.classList.toggle('ag-canvas-compact', next === 'compact');
        const switched = next !== arrangement;
        // The pane itself changed size (not only the space the details leave inside it).
        const paneResized = Math.abs(root.clientWidth - paneSize.width) > .5 || Math.abs(root.clientHeight - paneSize.height) > .5;
        paneSize.width = root.clientWidth; paneSize.height = root.clientHeight;
        if (snapshot && next !== arrangement) {
          rememberTeam(activeTeam);
          arrangement = next;
          restoreTeam(activeTeam);
        } else arrangement = next;
        if (snapshot) { reseat(); addPositions(visibleAgents); renderNodes(visibleAgents); updateEdges(); }
        // The user's own pan and zoom survive anything that did not change the space.
        // When the details open or close the graph refits into the space left, unless the user panned or zoomed since
        // (then their view stays). A change of the pane's own size, or of arrangement, refits as before.
        // Closing the details puts an automatic view back where it was before they opened (n103: a loop drawn while
        // they were open moves nothing else on screen); only what moved meanwhile is panned into view.
        // While 3D is shown the 2D camera is left as it was (and the view to go back to when the details close): the
        // 2D rules place it on the way back (orbitRestore). The figure is fitted into the new canvas.
        if (orbit.shown) { orbitRefit(); return; }
        // A view the user placed (n114) stays as it is on screen while the details open (the canvas only moves down under
        // the figures), and goes back where it was when they close, unless the user panned or zoomed meanwhile.
        followCanvas();
        const shown = !detail.hidden, before = closedView;
        if (!shown || paneResized || switched) closedView = null;
        const back = !shown && detailsWere && before && before.pane === root.clientWidth + 'x' + root.clientHeight && before.arrangement === arrangement && resized && (!camera.own || before.moves === userMoves) && !switched && !paneResized;
        const kept = !back && camera.own && camera.initialized && !switched && !paneResized;
        detailsWere = shown;
        if (kept) { Object.assign(camera, { width: rect.width, height: rect.height }); transform(); }
        else if (back) {
          Object.assign(camera, { x: before.x, y: before.y, scale: before.scale, width: rect.width, height: rect.height });
          const moved = visibleAgents.map(a => a.name).filter(name => before.at.get(name) !== JSON.stringify(finalOf(name) && [finalOf(name).x, finalOf(name).y]));
          if (moved.length) revealNames(moved);
          if (camera.own) holdPan(); else clampPan(true);
          transform();
        } else if ((resized || !camera.initialized) && !(camera.own && camera.initialized && !switched && !paneResized)) { fitView(false); reveal(); } else { clampPan(); transform(); }
        orbitRefit();
      });
    }
    // The view as the details open (before anything pans for them), to go back to when they close.
    // While 3D is shown it is the 2D view kept for the way back (orbit.saved, orbit.base), never the 3D camera.
    function rememberClosedView() {
      const flat = orbit.shown ? orbit.saved : { ...camera, moves: userMoves }, place = name => orbit.shown ? orbit.base.get(name) : finalOf(name);
      closedView = camera.initialized ? { x: flat.x, y: flat.y, scale: flat.scale, moves: flat.moves, pane: root.clientWidth + 'x' + root.clientHeight, arrangement, at: new Map(visibleAgents.map(a => [a.name, JSON.stringify(place(a.name) && [place(a.name).x, place(a.name).y])])) } : null;
    }
    const resize = new ResizeObserver(scheduleResize);
    root.classList.toggle('ag-compact', root.clientWidth > 0 && root.clientWidth <= 650);
    root.classList.toggle('ag-canvas-compact', arrangement === 'compact');
    resize.observe(root); resize.observe(viewport);
    // ---- the freshness gate: a frozen host must never look alive ----
    // Live polling only (never the demo, which has no host to ask). Two polls missed in a row, or no good snapshot for 15 s:
    // the picture is marked stale (root data-stale), every animation holds still (style.css), and a pill in the top bar
    // says how old it is. The next good snapshot clears all of it.
    const STALE_MISSES = 2, STALE_MS = 15000;
    let lastFreshAt = 0, pollMisses = 0;
    function ageWords(ms) {
      const seconds = Math.max(1, Math.round(ms / 1000));
      return seconds < 60 ? seconds + 's' : seconds < 3600 ? Math.floor(seconds / 60) + 'm' : Math.floor(seconds / 3600) + 'h';
    }
    function paintFresh() {
      if (!alive) return;
      const watching = options.chatDemo !== true && !!snapshot && lastFreshAt > 0, age = watching ? Date.now() - lastFreshAt : 0;
      const stale = watching && (pollMisses >= STALE_MISSES || age > STALE_MS), was = root.dataset.stale === 'true';
      if (stale) {
        root.dataset.stale = 'true'; freshness.hidden = false;
        freshness.textContent = 'Stale · ' + ageWords(age) + ' ago';
        freshness.title = 'The host has not answered for ' + ageWords(age) + ': what is drawn may be out of date.';
      } else { delete root.dataset.stale; freshness.hidden = true; freshness.textContent = ''; freshness.removeAttribute('title'); }
      if (stale !== was) { fitFigures(); if (!stale) orbitRequest(); } // (the 3D self-turn holds still while stale and starts again here)
    }
    function refresh() {
      if (!alive) return Promise.resolve();
      if (pending) return pending;
      const requestGeneration = generation;
      let number = 0;
      const request = Promise.resolve().then(() => {
        if (alive && requestGeneration === generation) { number = ++fetchesStarted; return within(options.fetchSnapshot()); }
      }).then(data => {
        if (!alive || requestGeneration !== generation) return;
        if (!data || data.error || data.version !== 1 || !Array.isArray(data.agents)) {
          const error = new Error(data?.error ? text(data.error) : 'Snapshot is not available');
          error.documentError = true;
          throw error;
        }
        lastFreshAt = Date.now(); pollMisses = 0;
        renderedFetch = number; render(data); notice.hidden = true; paintFresh();
      }).catch(error => {
        if (!alive || requestGeneration !== generation) return;
        pollMisses++; paintFresh();
        // A snapshot that does not come in 15 s: what is drawn stays and the next refresh can start.
        if (error?.noAnswer && snapshot) return;
        root.dataset.state = 'error'; notice.hidden = false;
        notice.textContent = text(error?.message).replace(/\s+/g, ' ').trim() || 'Unavailable';
        notice.title = notice.textContent;
        showEmpty();
      }).finally(() => { if (pending === request) pending = null; });
      pending = request;
      return pending;
    }
    function reset() {
      if (!alive) return Promise.resolve();
      generation++; pending = null; snapshot = null; stopLayout(); lastFreshAt = 0; pollMisses = 0; paintFresh(); setLens(false); keysClose(false);
      paletteClose(false); glideStop(); toasts.slice().forEach(toastDrop); toastMem = null; spotlight = false; spotSaved = null; paintSpotlight(); root.dataset.agSpotlight = 'false';
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame);
      resizeFrame = null;
      pointers.forEach((_, id) => { if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id); });
      pointers.clear(); drag = null; pinch = null; suppressClick = false;
      viewport.dataset.dragging = 'false';
      cancelPress(); trail = []; trailPending = false; hovered = ''; wire.style.display = 'none';
      // Writes sent before this are not heard (call()); what waited on them starts clean.
      busyFlows = 0; skillPending.clear(); flowsOut.clear(); replyRevs.clear(); writing.clear(); ownMoves.clear(); teamOverride.clear(); textSessions.clear(); agentTexts.clear(); skillDrafts.clear(); outputViews.clear(); diffViews.clear(); outputOpen = '';
      if (draft || failedDraft) { draft = null; failedDraft = null; drawDraft(); }
      freshRoutes.clear(); flowErrors.clear(); flowHistory.length = 0; routeViews.clear(); teamLines.clear(); agentNotes.clear(); skillView = null; teamDraft = null; pickedMember = ''; pickedFlow = ''; formBusy = false; setupAsking = ''; setupWhere = ''; setupLine = null; setupUndo = null; setupBusy.clear(); setupDraft = ''; limitDraft = ''; limitOpen = false; presetPick = ''; presetForm = null; presetDraft = ''; modelCustom = ''; modelDraft = ''; modelOpen = ''; modelCardOpen = ''; filesReset(); trailStatus.textContent = ''; delete root.dataset.agTrail;
      selected = null; selectedOrigin = null; initialSelection = ''; highlightedStep = ''; detailSignature = '';
      teamChoice = null; activeTeam = 'main'; teamChoices = []; layoutSignature = ''; renderStamp = '';
      arrangement = root.clientWidth > 0 && root.clientWidth <= 650 ? 'compact' : 'wide';
      visibleAgents = []; hubName = ''; openSteps.clear(); openFolds.clear(); teamViews.clear(); positions.clear(); nodes.clear(); lines.clear(); loopViews.clear(); workLoopViews.clear();
      agentsByName.clear(); stepsByAgent.clear(); stepsById.clear(); nodeOwners.clear(); shownAgents.clear();
      nodeLayer.replaceChildren(); spokeLayer.replaceChildren(); escalationLayer.replaceChildren(); flowLayer.replaceChildren(); edgeHitLayer.replaceChildren(); loopLayer.replaceChildren(); routeLayer.replaceChildren(); teamLayer.replaceChildren(); trailLayer.replaceChildren();
      detailScroll.replaceChildren(); detail.hidden = true; root.classList.remove('ag-details-open'); telemetryPaint(); chat.choice.clear(); chat.drafts.clear(); chatSync();
      root.style.removeProperty('--ag-sheet-height');
      delete root.dataset.team; root.dataset.state = 'loading';
      notice.hidden = true; notice.textContent = ''; notice.title = '';
      activity.hidden = true; activity.textContent = ''; attention.hidden = true; statusNoteTimer++; statusNote.hidden = true; statusNote.textContent = ''; usage.hidden = true; telemetryButton.hidden = true; delete runDetails.dataset.notices;
      showEmpty();
      Object.assign(camera, { x: 0, y: 0, scale: 1, initialized: false, touched: false, width: 0, height: 0 }); transform();
      return refresh();
    }
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, Math.max(250, Number(options.intervalMs) || 1500));
    listen(document, 'visibilitychange', () => { if (!document.hidden) refresh(); });
    // The age on the pill moves between polls; checked each second (not while the page is hidden, when nothing polls).
    const freshTimer = setInterval(() => { if (!document.hidden) paintFresh(); }, 1000);
    refresh();
    return { refresh, reset, asciiGraph, spotlight: setSpotlight, openPalette: paletteOpen, destroy() {
      if (!alive) return;
      alive = false; generation++; stopLayout(); if (resizeFrame !== null) cancelAnimationFrame(resizeFrame); clearInterval(timer); clearInterval(freshTimer); timers.forEach(clearTimeout); timers.clear(); ceilings.forEach(id => clock.clearTimeout(id)); ceilings.clear(); resize.disconnect(); schemeObserver.disconnect(); cleanups.forEach(fn => fn());
      pointers.forEach((_, id) => { if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id); });
      pointers.clear(); teamViews.clear(); root.replaceChildren(); root.classList.remove('agentgraph', 'ag-compact', 'ag-canvas-compact', 'ag-details-open'); root.style.removeProperty('--ag-sheet-height'); root.style.removeProperty('--ag-detail-width'); root.style.removeProperty('--ag-header-height'); delete root.dataset.state; delete root.dataset.stale; delete root.dataset.blockerLens; delete root.dataset.team; delete root.dataset.agScheme; delete root.dataset.agSchemeSource; delete root.dataset.agMotion; delete root.dataset.agFlows; delete root.dataset.agTrail;
    } };
  }
  window.AgentGraph = { mount, placeLabels, placeChip, labelOrder };
})();
