# agentgraph-panel

A side panel in Claude Code where you draw your own agent graph. You add agents, connect them with lines, and drag a
line back to make a loop. Then you can run that loop with Claude Code.

It is a scratch space for trying out a new way of working, and a place to build your own agent team. It draws in
Claude Code's own panel. There is no browser and no server, and it never runs OpenCode.

Each chat has one graph of its own. A new one starts with a small team round the sun: three advisers (explorer,
researcher, oracle) and a council. The agents that do the work join when the main chat starts one, or when you bring
one in.

## Install

```
claude plugin marketplace add achitaan/agentgraph
claude plugin install agentgraph-panel@agentgraph
```

The panel opens when a session starts. To open it again, press **◉ Agent graph** above the message box, or type
`/agentgraph`.

It needs Python 3 on `PATH` (standard library only). It needs the `agentgraph` plugin to sync and run loops. Without that
plugin you can still draw, save graphs and write agent files.

## The panel

- **Graph row** (one quiet row at the top): the graph's name, how many agents it has, and how Claude reads it.
- **Canvas**: nearly the whole height. The agents as planets, the sun, and the lines and paths you drew. Its own
  corner buttons turn on **3D**, ask for the **Add** sheet, fit the graph in the view (**⌖**), and ask for the **Runs**
  sheet. Each says what it does when the pointer is on it.
- **A sheet** opens under the canvas only when it is asked for, and **✕** closes it:
  - **Add** (the canvas's **◌**): a blank agent, a verifier, a copy of an agent on the canvas or of one of your agent
    files, **Bring in…** (one of the team's other agents), **Your whole setup**, **Your agents** (yours and the
    project's), and **The team** (the starting team, if you removed some of it).
  - **Details** (asked for on the canvas, or opened by a new draft): the settings of what is picked. For an agent:
    one line with its name, model and where it comes from, its ROLE (when to use it, its group, how many run at once,
    who takes over when it is stuck), and its loops and hand-offs. RECEIVES FROM, HANDS TO, SPENT and HISTORY show
    only when there is something in them. Picking nothing closes it.
  - **Runs** (the canvas's **≡**): each run's status, "N of M attempts", time and cost, and what it allows: Pause,
    Resume, Approve, Send back (with a note), Stop. A run that waits says who is asking and what.
- A sync that fails is one muted line under the canvas. A sync that works says nothing.
- When the app is slow to start the canvas (it can be, just after a reload), the panel says "The canvas was slow to
  start. Starting it again…" and starts it again by itself: after 1.5, 4, 10 and 20 seconds. **Start it now** does not
  wait. After four tries, or when the canvas failed while it ran, it says why it stopped and waits for **Start it again**.

It is drawn as the agentgraph view is. Each agent is a round planet with its name under it; its model is in its
details. **Claude Code**, the session itself, is the sun: a glowing orange planet in the middle of a new graph. The sun
has a faint line to each agent that has no line of its own to or from it, as the agentgraph view draws who hands out the
work. A draft (an agent not yet saved) is drawn faint. A busy agent (in a run, or started by the main chat) is orange
and glows.

## Gestures

| To do this | Do this |
| --- | --- |
| Add an agent | Double-click empty canvas, press **N**, or use the **Add** sheet. |
| Connect A to B | Drag A onto B. You can also drag from just right of A's planet, or Alt-drag from A. |
| Make a loop | Connect A to B, then drag B back onto A. |
| Loop on one agent | Drag from just right of the planet and release on the same planet, or pick it and press **L**. |
| Move an agent | Drag it onto empty canvas. |
| Pick | Click a planet, a line or a loop badge. Shift-click adds or removes a planet. |
| Pick many | Drag a box on empty canvas. Then **Make council** and **Make workforce** are in the details. |
| Pan | Shift-drag, or right- or middle-drag. With nothing picked, the arrow keys pan. |
| Zoom | The mouse wheel or trackpad over the canvas zooms about the pointer (over the canvas it zooms instead of scrolling the pane). The **+** and **−** buttons at the bottom right, or the **+** and **-** keys, zoom about the middle. It goes from 35% to 250%. **0**, **F** or **⌖** fits the graph again. |
| Nudge | With agents picked, the arrow keys move them one cell. |
| Delete | **Delete** or **Backspace** removes what is picked. The sun stays. |
| Undo, redo | **u** or **z** undoes. **Z** (Shift-z) redoes. Arrow-key moves of the same agents less than 0.6 s apart are one step. |
| Edit | **Enter** opens the details and moves focus to their first field. |
| Cancel a drag | Press any key while dragging. |
| 3D | Press **D**, or the first corner button. **D** again goes back to 2D. |

While you drag a line, a dashed wire follows the pointer and the planet under it gets a halo. The status line at the
bottom says what will happen when you let go.

The sun can only end a path. A line may go to it (an agent reports back), but a drag that starts at the sun makes no line,
and the status line says "the hub can only end a path".

An agent is never cut off at the edge of the view. When one is out of view, a marker (`▸ ◂ ▾ ▴`) stands at the edge in
its place. Click the marker to pan to it.

## 3D

**D**, or the first corner button, turns the graph into the agentgraph view's 3D orbit view. The sun moves to the middle.
Each team the main chat manages, or else each path, gets its own tilted ring round the sun, and its agents sit on that
ring in the direction they had in 2D. The agents in no team or path share one more ring. The members of a team that an
agent manages have no ring: they go round their manager like moons, on a small tilted circle that goes with it round
the sun. The view turns slowly by itself, over stars that drift with it. Nearer planets are drawn bigger and brighter,
and over the farther ones.

- Drag to turn it round and tilt it. It stays where you leave it for 3 seconds, then turns on.
- The arrow keys turn and tilt it a step. **F**, or **⌖**, faces it to the front again.
- Click a planet, or its name, to pick it. **I**, a right-click, or a press held still opens its details.
- 3D is for looking. Adding, connecting, moving and deleting are refused there, and the status line says "3D is for
  looking: press D to change things in 2D." Press **D** to go back. The agents are where they were.

Nothing about 3D is saved: going there and back changes no file.

## How lines are drawn

A line is thin and straight, from rim to rim, with an open V arrowhead at the target. When A→B and B→A both exist, each
is set a little to its own side, so the pair reads as two lines. A picked or hovered line turns orange and shows its
text, if it has any, at its middle.

A line in a loop is mauve, and the loop has a badge such as `↻ 1` at its middle. Click the badge to set the loop up. A
loop on one agent is a small ring on the planet's rim, on the side away from the sun.

### Which Claude Code draws it

The full look needs Claude Code 2.1.331 or later. That is the first to take fractions of a cell, `mono` and blur in a
Client tree. On an older engine the panel draws in whole cells instead. Lines are box-drawing characters (`─ │ ╱ ╲`,
dotted `┄ ┆` for a loop) with an arrow such as `→` by the target. Planets are small round boxes. There is no glow, no
ring for a loop on one agent, no faint colours (a draft is drawn dim), no line from the sun to each agent, and no 3D
(**D** says it needs 2.1.331). The model is on the row under each name. The other gestures and hit areas are the same
in both.

## Agents

An agent's details hold its name, model (opus, sonnet, haiku, fable or inherit), description and prompt. **Save**
writes the agent file. A new agent is a draft until you save it. RECEIVES FROM and HANDS TO list its lines; press one to
pick the agent at its other end. SPENT adds up what the agent cost in this graph's runs.

- **Blank agent** is `agent-1`, `agent-2`, ... on sonnet.
- **Verifier** is `verifier-2`, ... on haiku, with a prompt that checks work against a goal and reports pass or fail. Its
  file denies Edit, Write and NotebookEdit.
- **Copy of** an agent starts from that agent's file (its other settings kept) under the name `<agent>-2`, ...
- **Your agents** puts your own agents and the project's agents on the canvas.
- **The team** puts the starting team back at its places. **Bring in…** adds one of the team's other agents
  (oracle-lite, impl-openai, impl-claude, impl-hard, designer, verifier, reviewer) beside the sun, with its role.
  An agent whose description names a model from another vendor gets a ⚠ tag. Here it runs on Claude.
- Agents from the project or the team are read-only here. **Make my own copy** makes a draft you can change.
- **Remove** takes an agent off the canvas. **Delete file** moves your agent's file aside. Undo brings it back.

## The team, councils and workforces

The panel has its own agent files, each on a Claude model. A new graph starts with seven of them:

- **explorer**, **researcher** and **oracle**, the advisers, above the sun.
- **council** and its three seats (**councillor-fable**, **councillor-opus**, **councillor-sonnet**), under the sun.

The others are not on a new graph. When the main chat starts one of them as a subagent, it joins the graph beside the
sun for that chat ("Joined when the main chat started it"), and a new chat starts without it. Only an agent with a file
joins the graph.

A **helper** is any other subagent the main chat starts: one of Claude Code's built-in types (general-purpose, Explore,
Plan), or a copy of the main chat that it starts itself to do a part in the background. A helper is a planet beside the
sun, lit while it works. It stays a short while after it finishes and is never saved in the graph. Click it to see what
it was asked, and press **Show its work** to read its transcript in the chat.

Every subagent at work is a planet of its own, never one planet for several. When the main chat starts an agent of the
graph while another of the same agent is still working (three planners at once, say), the first lights the agent's
planet and each one more is a planet beside it ("planner 2", "planner 3"), lit while it works and gone a short while
after it finishes. The small systems of linked chats count them the same way.

A team groups agents under a manager. Pick several agents and press **Make council** or **Make workforce**. An agent
in a team has the team's button in its details, which opens the team's sheet. There you set its name, its kind, its
manager, what it is for, and its members.

- A **council** gets one question. Every member answers it at the same time, each alone, and the manager combines the
  answers into one view.
- A **workforce** gets one piece of work. The manager splits it, the members do the parts at the same time, and the
  manager checks and combines them.
- The manager is one of the agents, or the main chat itself (**Managed by the main chat**).

When an agent manages a team, the members are its moons. They sit on a ring round it, and the ring is drawn faintly in
the team's colour. Drag the manager and they all move with it. Make an agent the manager, or change who is in the team,
and the members go to the ring in the same step, so one undo takes both back. A team the main chat manages has the sun
at its centre, so its members stay where they are. A graph saved before this is drawn with the members on the ring,
and saved that way at its next change.

Agents never call each other. The main chat starts each one and passes the results on.

### How Claude reads the graph

Claude in the chat has a `graph` tool. `show` answers with the agents, what each is for, what is drawn between them,
and how to run work through them. The same tool adds agents, lines, loops, paths and teams when you ask Claude to
change the graph. The agents also appear in Claude's list of subagents, each with its description.

Some builds of the desktop app keep plugins you installed out of Claude Code's system prompt. There the graph is not
part of the prompt, and the graph row says "Claude reads it with its graph tool". Ask Claude to use your team, or to
show the graph, and it reads it then.

## Other chats and side chats

- A **side chat** is a chat you made of this one: a fork you made in the app, or one a command such as `/btw` started.
  It is a moon of the sun and moves while it works. Click a moon to see what it was asked, what it is doing, and the
  list of this chat's other side chats. Drag a moon round the sun and it rests where you let go; a busy one goes on
  round from there.
- The panel cannot open another chat of the app by itself. **Ask Claude to open it** writes the request in the prompt
  box. Send it, and Claude opens that chat or answers with its link. If the prompt box takes no text, the panel says
  the name the chat has in the sidebar.
- In a side chat's own panel, the chat it was made of sits above the sun on a line marked "side chat".
- A **chat the main chat started** is a small star of its own, with a line back to this chat's sun and its own agents
  circling it. While it works its flames burn and flicker; when it waits, they are still embers. Click it to see what
  it was asked and what it is doing. Chat stars and helpers can be dragged anywhere and stay there.
- Where you put them is kept with this chat, in its own file, and not in the graph, so it is no undo step and no other
  chat's graph holds it.
- A side chat made under an older version of the panel has no note of the chat it was made of. The panel finds it from
  the start of its transcript, so it is a moon too.
- When the app carries this chat on into a new Claude Code session, the chats it started stay with it, also when the
  shell had moved to another folder in between.

The panel only shows other chats. Nothing here runs them or writes to them. A chat shows what it is doing once its own
panel has loaded.

### A small pane

As the pane gets narrower the whole scene pulls in: the sun, the planets, the small suns and the distances between them
shrink together, down to half size, and long names are shortened. When the scene still does not fit, the canvas goes to
the planets view by itself, and back to the flat view when the pane is wide again. Making the pane shorter does the
same: the scene pulls in, and when it is too short the canvas goes to the planets view. A sheet opening under the canvas
changes neither. **D** changes the view at any time.

## Paths

A path is a route you drew through two or more agents. Its details hold a name, an instruction (up to 2,000
characters), **Use as /command** with the command's name, **Delete**, and **Run** when the path is a loop. Each path is
synced to agentgraph as a flow of its own, with its name and instruction. Lines that are on no path are synced as the
longest chains they make. With **Use as /command** on, the sync writes `<config>/commands/<name>.md`, so `/<name> <goal>`
runs the path from the prompt. Turning it off, or deleting the path, removes that file at the next sync. A name Claude
Code has already (`/help`, `/review`, ...) is refused.

## Where files are saved

`<config>` is `CLAUDE_CONFIG_DIR`, or `~/.claude` when that is not set.

- Each graph: `<config>/agentgraph-panel/graphs/<slug>.json`. It is saved as you change it.
- Each graph's agentgraph setup: `<config>/agentgraph-panel/graphs/<slug>/structure/`. The panel keeps it in step with
  the graph, 1.5 seconds after your last change. The sun is not an agent file, so it is never written into it: a path's
  last step at the sun is dropped, and a path that is only one agent and the sun is not synced.
- Agent files you save: `<config>/agents/<name>.md`.
- A path's /command: `<config>/commands/<name>.md`. Never OpenCode's commands folder.
- Agent files you delete: moved to `<config>/agentgraph-panel/removed/`.
- `<config>/agentgraph-panel/ui-log.txt`: the canvas's last 80 pointer downs and ups, with what each hit, for when a
  gesture does not do what you expect.

The panel never writes to the `agentgraph` plugin's own folder or to OpenCode's settings.

## How a loop runs

1. Pick the loop's badge and open its details. Set the goal (up to 4,000 characters; the count shows from 3,600) and the
   check (a shell command, optional for a loop between agents). The rest is under **Settings**, closed by default, its
   line saying what is set (for example "3 attempts · one session"): the attempts (1 to 50), the most it may spend, the
   seconds per attempt and in total (empty for no limit), and whether each attempt is the same session or a fresh one.
   A loop between agents also has its worker, the files the worker must write (one per line), and **Ask me before it
   passes**. **Allow actions that would ask** is off by default: then an action that would ask for permission is
   refused. The default is 3 attempts and at most $2.00. **Reset to defaults** sets them back.

   **Blocks**, closed too, builds each attempt from steps. Pick a step from **Add a step** (an agent, a check, a branch,
   a judge and the rest, each with what it does), open a step to change it or move it up or down, and **✕ Remove** it.
   **Edit as JSON** shows the steps as JSON for the rare change the form has no field for.
2. Press **Run**, which saves the settings first, or **Try without saving**, which runs once with what the sheet shows
   and leaves the saved loop as it was.
3. The panel syncs the graph to its structure folder through `bin/ccbuild.py`. Then it calls
   `agentgraph loop start <flow> --host claude` in the session's project folder, with `--attempt-seconds`, `--seconds`,
   `--artifact` for each file, `--approval before_pass` and `--allow-asks` or `--no-allow-asks` as set. Each turn of
   the loop is Claude Code (`claude -p --agent <name>`). The host is forced to `claude`, so OpenCode is never used.
4. The Runs sheet follows the run. **Pause** pauses it (`agentgraph loop pause`), **Resume** goes
   on (after an interrupted step it asks whether to do the step again or keep it), **Approve** and **Send back** answer
   a run that waits for you, and **Stop** ends it. The canvas shows the loop's state by its badge (Working, Revising,
   In review, Waiting, Stuck, Done) and what each agent has cost.

Run is turned off, with the reason shown, when the `agentgraph` plugin is not installed or the session has no project
folder. Run also says what is missing when an agent in the loop is an unsaved draft, when a loop on one agent has no
check, or when there is no goal.

## The default implementer and the verifier loop

Two things the panel does on its own, each with a switch in the plugin's options (`/config`):

- **Default implementer** (`defaultImplementer`, on). A plain Agent call, the `general-purpose` type, is started as
  `agentgraph-panel:impl-openai` instead. A fork, a workflow's agent, a resume, a teammate and another plugin's spawn
  are left as they were asked, and an Agent call for any other type is too. If the engine refuses the swap, the spawn
  goes ahead as `general-purpose`. A notice under the Agent call says what happened, and the pane's mode line shows the
  state. Set `defaultImplementer` to false to turn it off. **A swapped call loses the web tools:** `impl-openai`
  disallows WebFetch, WebSearch and Agent, so research that a `general-purpose` call would do on the web needs the
  explorer or another agent.
- **Verifier loop** (`verifierRounds`, 3; 0 turns it off). When `impl-openai`, `impl-claude` or `impl-hard` finishes,
  its report is held while `agentgraph-panel:verifier` checks it. The verifier is given the task, the report and the
  round, reruns the checks and answers with PASS or FAIL on its first line. A FAIL starts a new pass of the same
  implementer, with the verifier's findings and its last report, until PASS or the rounds are used. The report you get
  carries the verdict under it ("verifier loop: PASS after 2 round(s)", "FAIL after 3 round(s)", or why the loop could not
  run). Each wait is cut at 30 minutes, and a verifier that answers with neither PASS nor FAIL stops the loop. Agents
  the loop starts are not looped on again.

While a check runs it shows on the canvas as a loop between the implementer and its verifier ("verify 1/3", "fix 1/3",
then "passed" or "failed", kept about 20 seconds). It uses the lines between the two if the graph has them, and
otherwise two lines of its own, drawn only: they are never saved, and you cannot delete, wire or edit them. Each agent
the loop starts is a planet of its own, or a twin beside its type's planet when another of the type is at work. The
loop's agents are never grouped.

**Skills.** The panel carries nine skills from OpenCode's agentgraph team in `skills/`, and each agent file names the
ones it uses: `impl-openai` has `engineering-delivery`, `code-assurance` and `supabase-postgres-best-practices`;
`impl-claude` has `engineering-delivery`, `code-assurance` and `codebase-map`; `impl-hard` has `code-assurance`,
`research-software-engineering`, `performance-speedup`, `ml-experiment-standards` and `sympy`; `verifier` has
`code-assurance` and `playwright-cli`; `explorer` has `codebase-map`; `reviewer` has `code-assurance`,
`research-software-engineering` and `ml-experiment-standards`. They load with the Skill tool, as
`agentgraph-panel:<name>`.

## For developers

`hooks/graph.ts` is the graph's pure core: types, ops, undo and hit-testing, with no imports. The canvas
(`hooks/canvas.tsx`) is a Client module loaded on its own, so it may import only types. It holds a copy of the core
between two markers. After you change `graph.ts`, run `python3 bin/inline-core.py` to update the copy, and
`python3 bin/inline-core.py --check` to see it is current. `tests/test_inline_core.py` checks both rules.

Tests: `claude plugin test .` and `python3 -m pytest tests`.

## Not done yet

- A graph cannot be deleted from the panel. Delete its `.json` file and its folder by hand.
- Renaming one of your agents writes the new file. Undo puts the old name back on the planet but leaves the new file.
- Agents from the project or the team cannot be edited here.
- In a crowded graph the lines cross and are hard to read. Move the agents apart.
- A pane cannot hold a link to another chat of the app, so a side chat is opened by asking Claude.
- After the plugin reloads, a fork a command started that is still working shows as a helper, not as a moon.
- In the planets view of a very small pane, names can lie over each other.
