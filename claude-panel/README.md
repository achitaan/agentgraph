# agentgraph-panel

A side panel in Claude Code where you draw your own agent graph. You add agents, connect them with lines, and drag a
line back to make a loop. Then you can run that loop with Claude Code.

It is a scratch space for trying out a new way of working, and a place to build your own agent team. It draws in
Claude Code's own panel. There is no browser and no server, and it never runs OpenCode.

Each chat has one graph of its own. A new chat starts with the team: explorer, researcher and oracle above the sun, and
a council below it. It never starts from another chat's graph. The agents that do the work join when the main chat
starts one, or when you bring one in.

## Install

```
claude plugin marketplace add achitaan/agentgraph
claude plugin install agentgraph-panel@agentgraph
```

The panel opens when a session starts. To open it again, press **Agent graph** above the message box, or type
`/agentgraph`.

It needs Python 3 (standard library only) to run its builder, `bin/ccbuild.py`. It looks for one in this order: the
command in `AGENTGRAPH_PYTHON`, if you set it (it is the only one tried, so a wrong path is an error and not a quiet
fallback); on Windows, `py -3`, then `python`, then `python3`; on macOS and Linux, `python3`, then Homebrew's
`/opt/homebrew/bin/python3` and `/usr/local/bin/python3` (a desktop app's `PATH` often lacks them), then `python`. A
command that cannot start, or that starts but prints no answer (the Windows Store stub does this), is skipped for the
next; an answer from `ccbuild.py` itself, a refusal too, is final. It needs the `agentgraph` plugin to sync and run
loops. Without that plugin you can still draw, save graphs and write agent files.

The builder only works inside this panel's own folders: a graph's structure folder must be
`<config>/agentgraph-panel/graphs/<name>/structure`, with no link in it that leads elsewhere, and the `agentgraph`
command it runs must lie inside the plugin's own folder.

Maintainers: after editing `hooks/graph.ts`, run `python3 bin/inline-core.py` (and `--check` to verify); then
`claude plugin test .` and `python -m pytest tests` (for example `uv run --with pytest python -m pytest -q tests`).

## The panel

- **Graph row** (one quiet row at the top): the graph's name (press it for the graph's details), how many agents it has,
  and, on the right, the tokens used and the plugin's version.
- **Canvas**: nearly the whole height. The agents as planets, the sun, and the lines and paths you drew. Six small
  buttons sit in its bottom-right corner, as in the agentgraph view: **−** zooms out, **+** zooms in, the orbit icon turns
  on **3D**, **◌** asks for the **Add** sheet, **⌖** fits the graph in the view, and **≡** asks for the **Runs** sheet. With
  the pointer on one, the status line says what it does and its key. On the terminal, which has no zoom, the canvas has
  **◌ ⌖ ≡** in its corner (and the 3D icon from Claude Code 2.1.331), and a row of plain buttons under it: **Fit**,
  **3D view**, **Add agent** and **Runs**.
- On the desktop the whole pane is on agentgraph's dark ground (#131111), edge to edge, with no other colour or border
  round the canvas. With Claude Code 2.1.331 or later its words are in agentgraph's ink (#e8e0da), and its quieter words
  in agentgraph's muted colour (#b0a39c).
  While a verifier loop runs, the canvas draws the implementer and its verifier together on a ring, the check going one way
  round it and the fix the other, with the round written inside ("verify 2/3", "fix 2/3", "passed", "failed"). In the planets view the two go round
  their common centre while it runs. The ring is only drawn: it is never saved, and its verifier cannot be wired, dragged or deleted.
- **A sheet** opens under the canvas only when it is asked for, on the same ground with no seam. It reads like one of
  Claude Code's own settings forms: a short header with the name in bold, a muted line under it saying what it is (for an
  agent, its kind, its model and its file), and **Close** beside them; then each setting with its label above it, small,
  muted and in sentence case. Every button is Claude Code's own Button with its normal look, on the desktop and on the
  terminal alike: the panel gives none of them a colour, a border or a picture of its own. A tick box is a Button too,
  ticked (☑) when it is on and not (☐) when it is off. A few buttons only open or fold something and do nothing else, so
  they are plain text: the graph's name above the sheet (opens the graph's own details), a path in the graph's details,
  a side chat in the list of side chats, a step or a run in the blocks, and the **Blocks** and **Settings** lines, which
  fold a part of the sheet open or shut. The sheets:
  - **Add** (the canvas's **◌**, or **Add agent** on the terminal), headed **Add agents**: under **New agent**, **Blank
    agent** and **Verifier**; **Copy an agent** (a copy of an agent on the canvas or of one of your agent files);
    **Bring in a team agent** (one of the team's other agents); and under **Add several**, **Your whole setup**, **Your
    agents** (yours and the project's) and **The default team** (the starting team, if you removed some of it).
  - **Details** (asked for on the canvas, or opened by a new draft): the settings of what is picked. For an agent: its
    name, and under it a muted line with its kind, model and file. Then **Name**, **Model** (a dropdown, showing only the current model until opened; Save writes it to the file), **Pick it when**,
    **Description**, **Instructions**, **Team**, **Run at once** and **If stuck, hand to**. Under **Loops**, each loop it
    is in is one line, "Repeat until" a checker "passes, up to" some rounds, with who does the work and who checks under
    it and a button that opens it; **Repeat until checked** and **Review loop with** make new ones. Under **Hands result
    to**, each line out is a row of **Hand result to** and the agent it hands to (press either to pick that agent), and
    **Pick an agent…** adds a line. **Receives from** has a button for each line in. Then **Save**, a button named for
    the team the agent is in (it opens that team), **Remove** and the rest, then **Spent** and **History**. **Receives
    from**, **Spent** and **History** show only when there is something in them. A team or project agent is read-only:
    its name, model and description are shown as its file has them, read again each time the card opens, so the card
    and the graph follow a model changed in the file; **Make my own copy** gives you one to edit. Picking something and
    then picking nothing closes the details of that pick. The graph's own details, opened from its name above the sheet,
    stay open until **Close**.
  - **Runs** (the canvas's **≡**, or **Runs** on the terminal): each run's status, "N of M attempts", time and cost, and what it allows: Pause,
    Resume, Approve, Send back (with a note), Stop. A run that waits says who is asking and what.
    The same sheet holds three more controls:
    - **Mode**: **Ask** (the default) or **Auto**, the active one marked **●**. In
      **Auto**, Claude Code is told, first in what it reads of the graph, not to pause for clarifying questions or plan
      approval, and to stop only for destructive actions or real blockers; the graph row shows a quiet **Auto** while it is on,
      and the very next prompt follows the change. It is saved with the graph (`mode`); Ask is not stored.
    - **Presets** (folded at first): **Balanced**, **Fast** and **Max Opus** set the model of every agent on the graph in one
      press, as one undo step. **+ New preset** opens a form to make your own: a **Name**, an **Every agent on** picker that
      sets each agent to one model in one pick, and a picker per agent on the graph to set any of them on its own (each starts on
      the model it has now); **Save** keeps it under the name, its button applies it, **Remove** drops it. The three built-in presets stay as they are. Saved presets are kept with the graph (`presets`, by agent name).
    - **Files** (folded at first): a read-only browser with **Project**, **Graph** and **Plugin** roots, a tree where every level is indented under guide lines (`├─`, `└─`, `│`) and folders open in
      place (**▸** / **▾**) and a plain-text preview of a file, up to 64 KiB, with **Back** beside its path, and a **Filter** box (with **Clear**) that
      narrows the loaded entries by name or path, ignoring case. It never writes, never follows a
      link out of its root, and hides `.git`, dependency and cache folders, environment, key, certificate (`.pem`, `.p12`, `.pfx`), `.npmrc`, `.netrc`, database and
      credential files, and agent-host config files.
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
| Connect A to B | Drag from just right of A's planet (its port) onto B, or Alt-drag from A onto B. Or open A's card and pick B under its **Hands result to**. |
| Make a loop | Connect A to B, then connect B back to A (drag from just right of B onto A). Or use **Review loop with** on A's card. |
| Loop on one agent | Drag from just right of the planet and release on the same planet, pick it and press **L**, or press **Repeat until checked** on its card. |
| Move an agent | Drag the planet itself. It is always a move: let go over another planet and it is set down beside it, never on it, and no line is made. A team goes whole, each member clear of every other planet and in view; if there is no room beside that planet, nothing moves and the status says "no room beside" it. |
| Draw a path | Pick an agent and press **C**, then click planets to add steps. **Enter** saves a path of two or more steps (so does a click on the last step again, or on the sun, which ends it). **Backspace** drops the last step first. **C** again puts the path away. |
| Pick | Click a planet, a line or a loop badge. Shift-click adds or removes a planet. |
| Pick many | Drag a box on empty canvas. Then **Make council** and **Make workforce** are in the details. |
| Pan | Shift-drag or right-drag on empty canvas, or middle-drag anywhere. With nothing picked, the arrow keys pan. |
| Zoom | The mouse wheel or trackpad over the canvas zooms about the pointer (over the canvas it zooms instead of scrolling the pane). The **+** and **−** buttons in the canvas's corner, or the **+** and **-** keys, zoom about the middle. It goes from 35% to 250%. **0**, **F** or the **⌖** button fits the graph again. Zoom is on the desktop only. |
| Nudge | With agents picked, the arrow keys move them one cell. |
| Delete | **Delete** or **Backspace** removes what is picked. The sun stays. |
| Undo, redo | **u** or **z** undoes. **Z** (Shift-z) redoes. Arrow-key moves of the same agents less than 0.6 s apart are one step. |
| Edit | **Enter** opens the details and moves focus to their first field. |
| Cancel a drag | Press any key while dragging. |
| 3D | Press **D**, or the orbit icon in the canvas's corner (**3D view** on the terminal). **D** again goes back to 2D. |

While you drag a line, a dashed wire follows the pointer and the planet under it gets a halo. The status line at the
bottom says what will happen when you let go.

The sun can only end a path. A line may go to it (an agent reports back), but a drag that starts at the sun makes no line,
and the status line says "the hub can only end a path".

An agent is never cut off at the edge of the view. When one is out of view, a marker (`▸ ◂ ▾ ▴`) stands at the edge in
its place. Click the marker to pan to it.

## 3D

**D**, or the orbit icon in the canvas's corner, turns the graph into the agentgraph view's 3D orbit view. The sun moves to the middle.
Each team the main chat manages, or else each path, gets its own tilted ring round the sun, and its agents sit on that
ring in the direction they had in 2D. The agents in no team or path share one more ring. The members of a team that an
agent manages have no ring: they go round their manager like moons, on a small tilted circle that goes with it round
the sun. The view turns slowly by itself, over stars that drift with it. Nearer planets are drawn bigger and brighter,
and over the farther ones.

- Drag to turn it round and tilt it. It stays where you leave it for 3 seconds, then turns on.
- The arrow keys turn and tilt it a step. **F** faces it to the front again.
- Click a planet, or its name, to pick it. **I**, a right-click, or a press held still opens its details.
- 3D is for looking. On the canvas, adding and deleting are refused there, and the status line says "3D is for
  looking: press D to change things in 2D." A drag on a planet or port turns the view, so nothing moves or connects.
  The **◌** button still opens the **Add** sheet. Undo and redo still work there, and they can add, delete or move
  agents. Press **D** to go back.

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
writes the agent file. A new agent is a draft until you save it. Its **Hands result to** and **Receives from** list its lines as buttons; press one to
pick the agent at its other end. **Spent** adds up what the agent cost in this graph's runs.

- **Blank agent** is `agent-1`, `agent-2`, ... on sonnet.
- **Verifier** is `verifier-2`, ... on opus at high effort, with a prompt that checks work against a goal and reports pass or fail. Its
  file denies Edit, Write and NotebookEdit.
- **Copy of** an agent starts from that agent's file (its other settings kept) under the name `<agent>-2`, ...
- **Your agents** puts your own agents and the project's agents on the canvas.
- **The default team** puts the starting team back at its places. **Bring in…** adds one of the team's other agents
  (oracle-lite, implementer, designer, verifier, reviewer) beside the sun, with its role.
  An agent whose description names a model from another vendor gets a ⚠ tag. Here it runs on Claude.
- Agents from the project or the team are read-only here. **Make my own copy** makes a draft you can change.
- **Remove** takes an agent off the canvas. **Delete file** moves your agent's file aside. Undo brings it back.

## The team, councils and workforces

The panel has its own agent files, each on a Claude model. A new graph starts with seven of them:

- **explorer**, **researcher** and **oracle**, the advisers, above the sun.
- **council** and its three seats (**councillor-haiku**, **councillor-haiku-2**, **councillor-haiku-3**, all on Haiku, the cheapest Claude model), under the sun.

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
in a team has a button named for the team in its details, which opens the team's sheet. There you set its name, its kind, its
manager, what it is for, and its members.

- A **council** gets one question. Every member answers it at the same time, each alone. The manager then sends each
  member the others' answers without their names for a fight, not polite agreement: no filler or hedging, and every seat
  must attack the strongest rival positions by letter at their load-bearing assumptions (counterexamples, math flaws,
  failure modes), defend its own claim, concede only to an actual refutation it names, and never cave to the majority.
  Round 2 is never skipped on a non-trivial or design-mode question: every survivor must have survived attempts to kill it. That runs for up to three rounds, stopping early when they agree or stop moving. It settles on one view (`## Council Response`).
  - **+ Add seat** (on the council's own card and on the council's sheet) adds a seat in one click: a new draft agent on
    the first model the council does not use yet (opus, sonnet, haiku, then fable; else sonnet; with the three Haiku seats drawn, that is opus), already a member, with
    a council-seat description and instructions, and its card open. A seat's name follows its model: it is
    `councillor-<model>`, or `councillor-<model>-2`, `-3` when that is taken. Pick another model in the card and the
    name changes with it (a name you typed yourself is left alone); Save writes `~/.claude/agents/<name>.md`. A preset
    renames unsaved seats the same way; the team's own seats keep the names of their files. **council** reads its
    seats from the graph, so it asks as many as there are.
  - A council's seats are drawn like a Roman senate, not as full planets: small discs in curved tiers round **council**, on the side
    away from the sun (one tier up to 6 seats, two up to 15, three beyond), smaller as the council grows (11, 9, 7, then 6 px,
    against a planet's 18) and with no `×N` badge. From 4 seats a faint bench is drawn behind each tier; from 6 their names are left
    out (a pick, a hover or the card still names one). A second session of a seat that works at the same time takes a small seat of its own in the senate.
  - Ask for more seats than are drawn ("a 23-seat council") and **council** still runs them all: a seat is a session,
    so it reuses its seat agents in turn, each session with its own angle, labelled Seat A to Z, then AA and on. The council always runs an equal number of sessions from each distinct model: when the number asked is not a multiple of the number of models (23 seats across 3 models), it rounds up to the next multiple (24: 8 per model) and says so, and uneven seat agents per model (two haiku, one opus) are balanced per model, not cycled by name. Every
    council request goes to **council**; Claude does not stand in for one with other agents.
  - For new designs or algorithms, ask for design mode: each seat proposes its own candidate, the rounds test them,
    and the answer lists several **Candidates** (change, expected win, risk, how to benchmark) for you to build and
    benchmark side by side.
- A **workforce** gets one piece of work. The manager splits it, the members do the parts at the same time, and the
  manager checks and combines them.
  - **+ Add member** (on the manager's own card and on the workforce's sheet) works like **+ Add seat**: a new draft
    member in one click, implementer-style (it works its part as a work/check loop inside its scope and may not start
    agents), on sonnet, already a member, and its card open. Its name follows its model: `implementer-<model>`, or
    `implementer-<model>-2`, `-3` when that is taken, and it changes with the model until you type a name of your own.
    A preset renames unsaved members the same way.
  - **Make group lead** (the **Group** row at the very top of an agent's card, with its team button and the add buttons)
    makes the agent the manager of a new workforce in one click. A team needs a manager and at least one member, so it
    starts with one draft `implementer-<model>` member; both are one undo step, and the team's sheet opens with
    **+ Add member** ready.
  - A member is a session, not an agent: ask for more members than are drawn (`Members requested: 12`) and the manager
    still runs them all, starting its members in turn, each session on its own part, in batches of up to 8 at a time.
- The manager is one of the agents, or the main chat itself (**Managed by the main chat**).
- Every team works the same way, whatever agent manages it. All of a team's work goes to its manager, with
  `Members requested: N` or `Seats requested: N` when a number is asked for; Claude never calls the members directly
  and never stands in for a team with other agents.

### A chain of command

The graph is run recursively. The main chat is the **Chief of Staff**. The agents it starts are its **VPs**. A VP is
either one agent that does bounded work itself, or an agent that manages a team: it owns that team as its own graph and
runs it by the same rules the Chief of Staff runs the whole graph by, one level down. **council** is such a VP, with its
three seats as its team. A member of a team can manage a team of its own (a sub-VP); a circle of managers is refused when
you make the team, in the sheet or with the `graph` tool.

A manager is the orchestrator of its own chat: not just **council**, but any agent you make the manager of a team. When
it is started, by the main chat or by a VP above it, the panel puts its team, as the graph reads then, under its brief
(the same text the `graph` tool's show gives a VP). From that it plans the split, starts its members in parallel, treats
each one as a work/check loop, checks every return and gives out the next step at once, keeps its own graph of the
sub-work, never reaches outside its members, never asks whoever started it to drive, and returns one settled, verified
result.

- The Chief of Staff hands a VP the whole question or piece of work, never the pieces for its members, and does not start
  the members itself. The VP fans out to its members, checks what comes back, runs any rounds, and returns one settled,
  verified result to whoever started it. To consult the council, Claude calls **council**, not the councillors.
- A team the main chat manages itself (**Managed by the main chat**) has no VP: the main chat runs it directly.
- An agent with no team under it is a leaf. Its file denies the `Agent` tool, so it does its work and reports to whoever
  started it. An agent that manages a team needs the `Agent` tool: **council** has it, and when you save your own agent
  that manages a team, the panel takes `Agent` out of its denied tools. The team's sheet says so when the manager's file
  (a team's or the project's, which are not edited here) still denies it, and so does the `graph` tool's answer when
  Claude makes such a team.
- Claude Code allows three layers of subagents below the main chat, so keep chains short.

Two rules are told to the Chief of Staff, and to each VP for its own team, in the prompt section and the `graph` tool's
text:

- **Delegating is essential for larger work.** Claude does not take a large, multi-file or test-and-fix task on in the
  main chat itself. It delegates it and runs the independent lanes in parallel. Small work it can check itself stays its own.
- **It always loops on return.** Each time a VP or subagent returns while a loop (an implement, verify and debug loop, a
  drawn review or work loop, or a path) or any objective is still open, Claude must dispatch the next step of the loop or
  the next unlocked task in the same turn. It never stops, or only reports, after one return while something is open.

When an agent manages a team, the members are its moons. They sit on a ring round it, and the ring is drawn faintly in
the team's colour. Drag the manager and they all move with it. Make an agent the manager, or change who is in the team,
and the members go to the ring in the same step, so one undo takes both back. A team the main chat manages has the sun
at its centre, so its members stay where they are. A graph saved before this is drawn with the members on the ring,
and saved that way at its next change.

Leaf agents never call each other. The main chat starts each VP and passes the results on; a VP starts its own team.
A subagent started by a VP is drawn as its planet like any other, so a team at work lights up on its manager's ring.

### How Claude reads the graph

Claude in the chat has a `graph` tool. `show` answers with the agents, what each is for (VPs and the teams they own are
marked), what is drawn between them, and how to run work through them. `show` with `agent` set to a VP answers with only
that VP's team, as the VP reads it; a VP that calls `show` with no agent gets its own team. The Chief of Staff is told to
**dispatch on return, always**: each time a VP or subagent returns, it evaluates the result and gives out the next tasks at once
(steps the result unblocks, rework for a failure, new tasks for gaps and follow-up work) until every objective passes its
final check. A VP follows the same rule inside its own team. The same tool adds agents, lines, loops, paths and teams when you ask Claude to
change the graph. The agents also appear in Claude's list of subagents, each with its description.

Some builds of the desktop app keep plugins you installed out of Claude Code's system prompt. There the graph is not
part of the prompt, and the graph row says "Claude reads it with its graph tool". Ask Claude to use your team, or to
show the graph, and it reads it then.

## Other chats and side chats

- A **side chat** is a chat you made of this one: a fork you made in the app, or one a command such as `/btw` started.
  It is a moon of the sun and moves while it works. Click a moon to see what it was asked, what it is doing, and the
  list of this chat's other side chats. Drag a moon round the sun and it rests where you let go; a busy one goes on
  round from there.
- A chat's details have **Open chat**, which opens that chat in the app (the panel hands the chat's app link to the
  system, as a click on its row in the sidebar does), and, for a chat this one started, **Open beside this one**, which
  shows it in a split beside this chat when the app allows it. If neither works, the panel says the name the chat has
  in the sidebar.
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

   **Blocks**, closed too, builds each attempt from steps: agent turns, judges, checks, if / else, lanes at once, for
   each, escalate and calls to another flow. Under **Repeat** are **Times, at most** and **Until**. Under **Steps** each
   step is one line, its kind and then what it does in muted words; the steps an **If / else**, **At once**, **For each**
   or **Escalate** holds are listed under it, indented, each list under a muted label saying when it runs (**Then**,
   **Else**, **Lane 1**, **From attempt 3**). Under **Add a step**, a button for each kind (its name says what it does)
   adds one, into **the main steps** or into the list chosen in **Into**. Open a step to change its settings, each with
   its label above it, or to move it **Up** or **Down**, or **Remove** it. **Edit as JSON** shows the steps as JSON for the rare change the form has no field for.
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

- **Default implementer** (`defaultImplementer`, on). A plain Agent call, the `general-purpose` type, whose brief asks
  for a change to code or files is started as `agentgraph-panel:implementer` instead. Only coding spawns: a brief that
  says it is read-only, or that is research, a question or a search, stays a plain `general-purpose` helper with no
  verifier. The brief is read sentence by sentence and clause by clause.
  It counts as coding when a clause asks to implement, fix, refactor, migrate, optimize, bump or tune something; to add,
  rename, update, edit, change, remove, delete or improve anything (not "update me" or "update the team", where the object is a person; "update the user's avatar" is a change); to stop something from failing; or to write, create,
  set, convert, document or make something with a file or a part of a program (a file name or path, a function, a test,
  a flag, a config) in the same clause, or to make something faster, blue and the like. A clause that only names a
  thing (a noun or participle before the verb), or denies the change ("do not edit the tests", "edit nothing in src"),
  does not count, and another clause ("but add a test file") still can; "don't hesitate to fix" is no denial. A sentence
  that ends in a question mark is a question and asks for nothing, unless it opens with "can you" or "please". A brief that
  says the whole task is read-only ("read-only", "research only", "no code", "no edits", or a sentence that only says "do not change any files") is plain, whatever its other
  clauses say. When it is unclear the call stays
  plain: that costs one verifier run, where a research brief wrongly sent to the implementer would start a verifier on it. A fork, a workflow's agent, a resume, a teammate and another plugin's spawn
  are left as they were asked, and an Agent call for any other type is too. If the engine refuses the swap, the spawn
  goes ahead as `general-purpose`. A notice under the Agent call says what happened, and the pane's mode line shows the
  state. Set `defaultImplementer` to false to turn it off. There is one implementer: it runs on sonnet, and for big,
  cross-module or subtle work Claude passes model `opus` on the Agent call (the verifier loop's retry passes keep that
  model). **A swapped call loses the web tools:** `implementer` disallows WebFetch, WebSearch and Agent, so research
  that a `general-purpose` call would do on the web needs the explorer or another agent. A graph saved with the older
  `impl-openai`, `impl-claude` or `impl-hard` loads with them as `implementer` (one planet, their lines kept); the three
  old agent files are gone and the one implementer took their place.
- **Verifier rounds** (`verifierRounds`, 3; 0 turns the verifier loop off). When `implementer` finishes, its report is held while `agentgraph-panel:verifier` checks it. The verifier is given the task, the report and the
  round, reruns the checks and answers with PASS, FAIL or UNVERIFIABLE on its first line, then its `<verdict>` block.
  The verdict is read from that first line; when the first line has none, a `Verdict:` line anywhere (the block's) is
  read. A PASS stands when the first line and a `Verdict:` line both say PASS, unless another line is a FAIL or UNVERIFIABLE
  verdict (a `Verdict:` line, or a line that starts with the word) or a copied template line such as `PASS | FAIL | UNVERIFIABLE`;
  lowercase failure words in the prose do not spoil it then, but a capital FAIL, FAILED, FAILS, FAILING, FAILURE, FAILURES or UNVERIFIABLE anywhere in the answer still does ("0 FAILED" and "no FAILURES" are fine), as does a line that starts with Fail or Failed. With one verdict alone, a line that says FAIL or UNVERIFIABLE in capitals, or
  failed, fails, failing, failure or failures in any case, spoils it, unless the word is negated or counted as none ("0 failed",
  "no tests failed", "zero failures", "nothing failed", "without failing", "never fails"). When a PASS is spoiled the loop stops, and
  the message names the line that did it; anything else without a clear verdict is unclear, and the loop stops. A FAIL
  starts a new pass of the same implementer, with the verifier's findings and its last report, until PASS or the rounds are used. UNVERIFIABLE (the verifier could not run the check) is not a pass and stops the
  loop, as does an answer with no PASS, FAIL or UNVERIFIABLE verdict. A report whose `Status:` line says BLOCKED is
  not checked: it comes back with "verifier loop: not run, the implementer reported BLOCKED". The report you get
  carries the verdict under it ("verifier loop: PASS after 2 round(s)", "FAIL after 3 round(s)"), or why the loop could
  not run. Each wait is cut at 30 minutes. Agents the loop starts are not looped on again.

What Claude is told, in the team section of its prompt and in the graph tool's text: coding work goes to a plain Agent
call that asks for a change (with the default implementer on) or to `implementer`, briefed with the check it must run; the panel's verifier
loop checks that work on its own, so Claude does not start `verifier` for it, and it reads the verdict under the report
before accepting. Only for any other worker, and only when `verifier` is on the canvas, is Claude told to have the
verifier check each pass itself and send the findings back. With `verifierRounds` at 0 the loop is off, and Claude is
told only the second part.

While a check runs it shows on the canvas as a loop between the implementer and its verifier ("verify 1/3", "fix 1/3",
then "passed" or "failed", kept about 20 seconds). It uses the lines between the two if the graph has them, and
otherwise two lines of its own, drawn only: they are never saved, and you cannot delete, wire or edit them. Each agent
the loop starts is a planet of its own, or a twin beside its type's planet when another of the type is at work. The
loop's agents are never grouped.

**A subagent's own loop.** Click a subagent's planet and its card shows the loop it runs in, said the way the team
card says a loop: "Repeat until verifier passes, up to 3 rounds" and who does the work, then **Checked by** and **Up
to**, each with its label above it. **Check its work** turns the loop on or off for that subagent alone. An implementer's loop is on, with
the options above. Any other subagent's loop is off until you turn it on; then its report goes through the same loop,
and a FAIL goes back to a new pass of the same type. The checker is the panel's verifier unless you pick `reviewer` or
one of your own or the project's agents that is read-only, can run Bash, runs on Claude and says in its name or
description that it checks, verifies, reviews, audits, judges or tests. The round limit is 1 to 10. While a check
runs, a new limit or checker applies from the next round, and the ring shows the new limit at once. Turning the check
off stops it after the current round, and the report ends with "stopped after 1 round(s), the person turned the check
off in the panel". The verifier on a check's ring has the same card, and changing it there changes the loop of the
implementer it checks. A subagent drawn on its team's own planet has no card of its own; its loop is on the ring's
verifier card while a check runs. **Use for new subagents** makes the card's settings the loop for the coding
subagents this session starts next, in place of `verifierRounds`, and the mode line says so. Subagents already
started keep their loop. All of this is kept in memory for the session only: nothing is written to agent files, the
graph or the plugin's options, and a new session starts with the options again.

**Skills.** The panel carries nine skills from OpenCode's agentgraph team in `skills/`, and each agent file names the
ones it uses: `implementer` has `engineering-delivery`, `code-assurance`, `supabase-postgres-best-practices`,
`codebase-map`, `research-software-engineering`, `performance-speedup`, `ml-experiment-standards` and `sympy`; `verifier` has
`code-assurance` and `playwright-cli`; `explorer` has `codebase-map`; `reviewer` has `code-assurance`,
`research-software-engineering` and `ml-experiment-standards`. They load with the Skill tool, as
`agentgraph-panel:<name>`.

**Project interview.** A tenth skill, `project-interview`, is for the main chat (the Chief of Staff) and its routing text
tells it to run it before any new project or non-trivial task. It scores how much of the idea is still on a whim (0 to 3),
reads the repo for the facts it can check, then asks rounds of 4 to 6 numbered questions with a bold recommended default
across the design tree (intent and demo, the v1 cut line, UX and anti-preferences, data and integrations, constraints
and privacy, the verification bar), asking more the more it is a whim. It ends in a frozen Project Breakdown (objective,
must-haves, out of scope, decisions, constraints, done when) that the task breakdown starts from. It is skipped for tiny
mechanical edits, in Auto mode, or when you say not to ask, and you can end it any time with "enough, build it".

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
- After the plugin reloads, a fork a command started that is still working shows as a helper, not as a moon.
- In the planets view of a very small pane, names can lie over each other.
