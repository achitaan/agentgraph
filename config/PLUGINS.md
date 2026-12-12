# The OpenCode plugins

The toolkit ships six OpenCode plugins. Two show the agent graph (the Desktop panel and the terminal sidebar); four
change how OpenCode itself behaves. Clone this repository to `~/.config/opencode/orchestration` (the prompts and plugins
expect that path), then set them all up with one command:

```sh
sh install.sh --with-plugins --dry-run   # what would be added, per file; writes nothing
sh install.sh --with-plugins             # on Windows: install.cmd --with-plugins
```

OpenCode loads the plugins at its next start, so restart it afterwards (the last line of the run says so). Without
`--with-plugins` the installer leaves every plugin and both config files alone.

## The six

| Plugin (folder in the checkout) | What it does | Set up as |
|---|---|---|
| `desktop-plugin` | An **Agent graph** tab in an OpenCode Desktop session's side panel: the roster, busy counts and the live task graph. [README](../desktop-plugin/README.md) | an entry in `opencode.json` |
| `tui-plugin` | The same graph as text in the terminal client's sidebar, and on demand in a session panel (`/graph`). [README](../tui-plugin/README.md) | an entry in `cli.json` |
| `harvest-plugin` | Keeps session harvesting running: when a session goes idle it runs `agentgraph harvest` in the background. No model call, no message text read. [README](../harvest-plugin/README.md) | a copy in `plugins/agentgraph-harvest/` |
| `mode-plugin` | Auto / Ask mode: in Auto it adds one line to the system prompt saying you opted out of clarifying questions and pauses; in Ask it adds nothing. [README](../mode-plugin/README.md) | a copy in `plugins/agentgraph-mode/` |
| `output-caps-plugin` | Cuts a tool result that is too long (read: 40,000 characters, other tools: 20,000) before it enters the chat, keeping the head and the tail. Opt-in `archive_chars` also saves a capped root `shell` result whole to a private `.opencode/returns/` file (mode 0600 on POSIX; on native Windows created by one fixed PowerShell script with a protected single-user ACL and checked before any byte is written, else nothing is saved) and points at it instead of advising a rerun. [README](../output-caps-plugin/README.md) | a copy in `plugins/agentgraph-output-caps/` |
| `rollover-plugin` | Lets a long worker lane write handoff notes and continue from a short summary built from them, without a model call. [docs/ROLLOVER.md](../docs/ROLLOVER.md) | a copy in `plugins/agentgraph-rollover/`, plus `"compaction": {"background": false}` in `opencode.json` |

All paths here are in OpenCode's config folder: `~/.config/opencode` (on Windows `%USERPROFILE%\.config\opencode`), or
`$OPENCODE_CONFIG_DIR` when that is set.

## What `--with-plugins` does

- **`opencode.json`**: adds the Desktop panel's entry to `plugins`, and `"background": false` to `compaction` when it
  installs the rollover plugin and you have no `compaction.background` of your own. **`cli.json`**: adds the terminal
  sidebar's entry to `plugins`. Each entry names the plugin folder by its absolute path, the absolute path of a Python
  3.11 or newer it found, and the checkout (`home`). On Windows the terminal entry is a `file:///C:/...` address and the
  Desktop entry a plain `C:\...` path.
- **Which Python.** `AGENTGRAPH_PYTHON` when it is set; it must itself be 3.11 or newer, else the entries get no
  `python` and the run says to add it (there is no fallback, as in `bin/_python.cmd`). Otherwise the same search as
  `claude/bin/mcp-launch.mjs`: on Windows `py -3`, then `python`, then `python3`; elsewhere `python3`, the Homebrew and
  `/usr/local` ones, `python3.13` to `python3.11`, then `python`. On Windows the first two are `bin/_python.cmd`'s order,
  the one `install.cmd` itself starts Python with, so the entries name the interpreter the install ran with; `python3`
  comes last, as in the MCP launcher, and only matters when neither of the others is a 3.11.
- The entry is **inserted as text**: everything else in the file (your keys, their order, your other plugins, the
  spacing, the line endings) stays byte for byte. The file is copied to `backups/<time>-pre-toolkit.*` first, so
  `sh install.sh --restore <name>` puts it back (its content and mode, even over a file made read-only since; the
  copy it replaces is kept in a `-pre-restore` backup).
- **A plugin you already have** is left alone and reported, never added twice or replaced. An entry under `plugins` is
  taken for the plugin by identity, never by a name in its address:
  - a path (absolute, `~`, `./` or `../` from the config folder, a drive letter, or a `file:` URL, also
    percent-encoded or with a `?query`) that leads to this checkout's plugin folder or a file inside it. Both are
    resolved and compared as the file system does, so another letter case on a case-insensitive disk, a trailing
    separator, `..` and a link to the folder are the same place; a path under this plugin folder's own
    `node_modules` is not this checkout's plugin;
  - a path elsewhere whose nearest folder that names itself names itself as the plugin, such as a second checkout of
    this toolkit, a fork, or an npm-installed copy (recognised by its own `package.json`): for `desktop-plugin` and
    `tui-plugin` the `name` in `package.json` (`agentgraph-desktop`, `agentgraph-tui`), for the four server plugins
    that `name` or one whole line of `index.js` that is `id: "agentgraph-<name>"`, with an optional trailing comma
    and spaces around it (`agentgraph-harvest`, `agentgraph-mode`, `agentgraph-output-caps`,
    `agentgraph-rollover`). The file is not parsed, only matched line by line (a byte order mark at its start is
    ignored): the same text with something else on its line (a `//` comment, a string, other code) does not count,
    but a line that is exactly that inside a `/* */` comment or a template literal does. The search goes up from the
    path and stops at the first folder with such a file or at a `node_modules` folder, and only the first 1 MiB of a
    `package.json` or `index.js` is read. So a fork that names itself as the plugin, or a `package.json` higher up
    the tree that does, counts as the plugin and this checkout's copy of it is not installed; to have this
    checkout's instead, remove that entry and run the install again;
  - a package name (not a path) equal to the plugin's own, with or without a version or tag (`agentgraph-tui@1.2.3`).

  Anything else is someone else's plugin, even when its address holds `tui-plugin` (another tool's `tui-plugin`
  folder, `@scope/tui-plugin`, a bare `tui-plugin`): it is left alone and this checkout's entry is added. An entry
  whose path holds the plugin's name but leads to a place that is missing or cannot be read is not counted either:
  the run says so (without printing the path), leaves it and adds this checkout's. A `compaction.background` you set
  to something else is left alone too; the run says the rollover plugin needs `false`.
- **An entry under the old `plugin` key** (singular, OpenCode 1's) does not count: OpenCode 2 reads only `plugins` (see
  [desktop-plugin/README.md](../desktop-plugin/README.md)). The run says so, leaves that entry where it is and adds the
  plugin under `plugins` as usual; `plugin_status` reports it as not registered.
- **A file this does not edit**: one with comments, trailing commas or a repeated key, a top level that is not an
  object, a `plugins` that is not a list, a `compaction` that is not an object, a file that is not UTF-8 or cannot be
  read, a **read-only** file, a link, or an `opencode.jsonc` or `cli.jsonc` without the `.json` file beside it. The run
  says why, prints what to add by hand and exits with code **3** (the rest of the install is done). For a read-only
  file it says: make it writable and run the install again, or add what is printed by hand.
- **A file you made read-only is never replaced or edited** where the install would otherwise replace or edit it: a
  config file (above), a server plugin's copy, a command, skill or prompt file you never changed (kept, with the
  toolkit's version beside it as `<name>.toolkit-new`) or `oh-my-opencode-slim.json` (left unmerged; the merge
  arrives on the first run after you make it writable). Each is reported and the run exits with code **3**. A toolkit
  file you changed, or one the manifest does not know, follows the usual rule whether it is read-only or not: it is
  kept, the toolkit's version is written beside it as `<name>.toolkit-new` when it moved on (the read-only file
  itself is not replaced), and the exit code is the usual one (0). Read-only means
  no write bit for the owner (the read-only attribute on Windows) or no write access for you, even when another rule
  would allow the write. A file the install does replace keeps the mode it had; only a new file takes the toolkit's.
- **A read-only folder** stops a run before its first write. Before a real run writes anything, it makes the same
  run without writing and lists every file it would create, replace, write beside another, remove (a `.toolkit-new`
  that is no longer needed) or back up, and the manifest; if the folder of any of them (the nearest one that exists)
  does not let you write into it, the run names that folder, changes nothing and exits with code 1. A run with
  nothing to write finishes as usual. A `--dry-run` prints each of these on its own line, as the real run does
  (`remove` for a stale copy, `backup` for each file copied to the backup folder first, `record` for the manifest),
  and when a folder would refuse a write it says that the real run would stop and exits with 1 like it.
  `--restore` (and `--restore --dry-run`) checks the folders it would write into the same way, with the same exit
  codes. A folder that becomes read-only between that check and the write is not foreseen: that
  is a failure part way (below). On Windows a folder's read-only attribute does not stop writes into it, so it is not
  treated as read-only there.
- **A failure part way** (a disk error, a permission the run did not foresee) ends with a plain message and exit code
  1. When it had replaced files, it names their backup and the `--restore` line that puts them back. When nothing had
  been replaced (a first install), there is nothing to undo: it says how many files it wrote before it stopped, and
  that running the install again after you fix the cause continues from there.
- **A missing file** is created holding only what is needed: `{"plugins": [<Desktop entry>], "compaction":
  {"background": false}}` for `opencode.json`, `{"plugins": [<terminal entry>]}` for `cli.json`.
- **The four server plugins** are copied (`index.js` and the settings file) to `plugins/agentgraph-<name>/` with the
  installer's usual rules: a later `--with-plugins` brings new code; a copy you changed is kept, with the toolkit's
  version beside it as `<name>.toolkit-new`. A settings file there (`rollover.json`, `output-caps.json`) is **never overwritten once you
  change it**: when the toolkit's changes, it is written beside yours as `<name>.toolkit-new`. A settings file you never
  changed (it is exactly the copy the last install made) is replaced by the new one, after a backup, like any other
  toolkit file; a read-only one is left alone with the new one beside it. A plugin already set
  up in another folder under `plugins/`, or listed in `opencode.json`, is not copied again.
- Nothing from the files is printed; `--dry-run` says per file which entries would be added.

## Setting them up by hand

**Desktop panel.** In `opencode.json`:

```json
"plugins": [
  { "package": "/absolute/path/to/orchestration/desktop-plugin",
    "options": { "python": "/absolute/path/to/python3" } }
]
```

**Terminal sidebar.** In `cli.json`:

```json
"plugins": [
  { "package": "/absolute/path/to/orchestration/tui-plugin",
    "options": { "python": "/absolute/path/to/python3" } }
]
```

`python` must be Python 3.11 or newer, given as an absolute path. The terminal plugin may leave it out: on macOS and
Linux it then uses `python3` from your `PATH` (which must be 3.11 or newer), on Windows it finds `py -3`, then `python`,
itself. Both take `home`, the checkout (default `~/.config/opencode/orchestration`). Write the paths out in full if your
OpenCode version does not expand `~`.

On Windows use the object form (not the legacy `[path, options]` tuple), a file URL such as
`file:///C:/Users/<you>/.config/opencode/orchestration/tui-plugin` for the terminal plugin, and a plain path such as
`C:\Users\<you>\.config\opencode\orchestration\desktop-plugin` for the Desktop one. Leave `options.python` out to let the
plugin find Python, or give the absolute path to your `python.exe`. The Desktop and terminal plugins need no shell,
`.cmd` file or PowerShell step. Reopen the terminal client and look for **Agent graph** in its command palette (`/graph`).

**The four server plugins.** Copy `index.js` (and the settings file, where there is one) of each folder to
`<config folder>/plugins/agentgraph-harvest/`, `agentgraph-mode/`, `agentgraph-output-caps/` and
`agentgraph-rollover/`; OpenCode loads them at the next start. For the rollover plugin also add to `opencode.json`:

```json
"compaction": { "background": false }
```

## One settings file for all four

The four behaviour plugins (harvest, mode, output caps, rollover) can read their settings from one optional file, so
every setting is in one place: `agentgraph-plugins.json` in the config folder (`$OPENCODE_CONFIG_DIR` when that is set
and absolute, else `~/.config/opencode`; on Windows `%USERPROFILE%\.config\opencode`). The file is optional: without it
every plugin behaves exactly as before, and the installer does not create it. The plugins ignore a relative `OPENCODE_CONFIG_DIR` and then use
`~/.config/opencode`; give it as an absolute path. Each section takes the keys the plugin's own file takes (for harvest, the one key `enabled`, with the meaning of `AGENTGRAPH_HARVEST`; for mode, `mode`):

```json
{
  "rollover": { "ask_at": 90000 },
  "output_caps": { "other_chars": 15000 },
  "mode": { "mode": "ask" },
  "harvest": { "enabled": true }
}
```

For each key the order is: the environment variable (where there is one), then the plugin's own file, then this file's
section, then the default. A plugin's own file that lacks a key lets the shared value through. A bad key, an unknown
section or key, a section that is not an object, a file that is not valid JSON or is larger than 256 KB each give one
warning and are ignored; nothing is thrown into OpenCode. The rollover and output-caps plugins write the warning to their
own log; harvest and mode have no log, so it goes to `options.warn` when the entry sets one and is otherwise kept only
in the plugin's `dispose.warnings` (nothing is printed). The file is read once when a plugin starts, so restart OpenCode
after changing it.

The `rollover.json` and `output-caps.json` that ship in the plugin folders are empty (`{}`) on purpose: the defaults live
in the code, so a key you put in the shared file is not hidden by a copy of the default in the plugin's own file. The
defaults are listed in the [rollover table](../docs/ROLLOVER.md) and in the [output caps README](../output-caps-plugin/README.md).
An older install whose own file still lists every key keeps those values: each key in it still wins, key by key, over
the shared file until you remove it from the own file (or delete the file).

## Settings and switches

| Plugin | Settings file | Environment variables |
|---|---|---|
| `desktop-plugin` | the entry's `options`: `python`, `home`, `intervalMs`, `demo` | none of its own; it runs `agentgraph` with OpenCode's environment, so `agentgraph`'s variables (such as `AGENTGRAPH_PERSONAL`) apply |
| `tui-plugin` | the entry's `options`: `python`, `home`, `mode`, `intervalMs`, `reducedMotion`, `picture`, `demo` | `AGENTGRAPH_TUI_HOME`, `AGENTGRAPH_TUI_DEMO`, `AGENTGRAPH_TUI_NOSEND`, `AGENTGRAPH_TUI_DEBUG` |
| `harvest-plugin` | none (defaults in the code); the optional shared file's `harvest` section | `AGENTGRAPH_HARVEST=off` turns it off; `AGENTGRAPH_BIN` (absolute) names the `agentgraph` launcher |
| `mode-plugin` | `agentgraph-mode.json` in the config folder (written by the view and the Desktop app) | `AGENTGRAPH_MODE_PLUGIN=off`, `AGENTGRAPH_MODE_FILE`, `AGENTGRAPH_MODE_METER=on\|off`, `AGENTGRAPH_PERSONAL` |
| `output-caps-plugin` | `plugins/agentgraph-output-caps/output-caps.json` (the caps, `return_chars`, `archive_chars`; also the shared file's `output_caps` section) | `AGENTGRAPH_OUTPUT_CAPS=off`, `AGENTGRAPH_OUTPUT_CAPS_HOME` (the log folder; default `<XDG_DATA_HOME or ~/.local/share>/agentgraph/output-caps/`) |
| `rollover-plugin` | `plugins/agentgraph-rollover/rollover.json` | `AGENTGRAPH_ROLLOVER=off`, `AGENTGRAPH_ROLLOVER_HOME`, `AGENTGRAPH_ROLLOVER_DEBUG`, `AGENTGRAPH_BIN`, `AGENTGRAPH_PYTHON` (Windows), `XDG_DATA_HOME` |

The harvest and rollover plugins run the `agentgraph` launcher of the checkout at `~/.config/opencode/orchestration`.
With the checkout elsewhere, set `AGENTGRAPH_BIN` to its `bin/agentgraph` for OpenCode (the install says so).

`agentgraph.installer.plugin_status(<config folder>)` (or `None` for the folder the install uses) reports, read-only and
without ever raising, which of the six are set up; its docstring says exactly what counts as set up for each.
