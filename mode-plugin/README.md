# agentgraph-mode

An OpenCode 2.3.x (V2 API) server plugin for the Auto / Ask execution mode that the web page and the Desktop app switch.

**What it does.** The toolkit keeps one small file, `agentgraph-mode.json`, beside `oh-my-opencode-slim.json` in OpenCode's config folder:
`{"version": 1, "mode": "ask" | "auto", "updated": "2026-12-05T09:30:00Z"}` (`agentgraph mode show|set auto|ask`, `POST /api/mode`, or the
mode switch in the page). On every turn the plugin's `context` hook reads it:

- **auto**: it adds ONE short text entry at the END of `event.system`: *Execution mode: AUTO. The user explicitly opted out of clarifying
  questions and plan confirmations. Make sensible judgment calls and finish end-to-end (implement, verify, fix) without calling the question
  tool or pausing for confirmation unless an action is destructive/irreversible or genuinely blocked by missing credentials/access.*
  It goes last so the start of the prompt (the cached prefix) never changes, and it is never added twice.
- **ask** (the default; also a missing, empty or damaged file): nothing is added, so the default mode costs nothing.

**Applies at once.** The file is checked with one `stat` per turn (modification time and size) and read again only when that changes, so a
switch made in the page applies on the very next turn, with no restart of OpenCode.

**Never throws into OpenCode.** A missing file, a damaged file, an event without a `system` list, a frozen list, a context without a hook:
each leaves the prompt as it was. Only the exact value `"auto"` turns auto on.

**Files**
- `index.js`: the plugin (`module.exports = {id: "agentgraph-mode", setup(ctx)}`); plain Node, no packages.
- `test.js`: no-network test with a fake context and scratch files: `node mode-plugin/test.js`.

**Where the file is.** `ctx.options.file`, else `$AGENTGRAPH_MODE_FILE`, else `~/.config/opencode/agentgraph-mode.json` (the same default as
`agentgraph/mode.py`).

**Turn off:** `AGENTGRAPH_MODE_PLUGIN=off` in the environment (checked on every turn), or set the mode to ask, or remove the folder.

**Install:** copy this folder to `~/.config/opencode/plugins/agentgraph-mode/` and restart OpenCode (once; later switches need no restart).
**Remove:** delete that folder and restart OpenCode.

**Where the hook shape comes from.** `ctx.session.hook("context", handler)` with `event.system` a list of `{type: "text", text}` parts that the
handler may append to: the shape the toolkit's plugin contract describes, not a live run with this plugin.
