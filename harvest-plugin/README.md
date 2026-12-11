# Harvest plugin

A tiny OpenCode server plugin that keeps session harvesting running by itself. When a session settles, and once shortly after OpenCode starts, it runs

```
agentgraph harvest --quiet --plugin-tick --time-budget <seconds>
```

in the background. It adds no model call and no cost, and it never blocks OpenCode.

## What it does

- **Startup catch-up.** About 5 seconds after start it runs one tick, so the heartbeat records `source: "plugin"` straight away and shows that the loop is alive.
- **Settle triggers.** It watches OpenCode's event stream for `session.idle`, `session.status` with an idle status, `session.updated` carrying an `idle_outcome` or a settled status, `message.updated` with finish `stop`, and the end of an execution (`session.execution.succeeded`, `.interrupted`, `.failed`). Every other event is ignored.
- **Debounce and throttle.** A burst of events becomes one run, 30 seconds after the first. Runs finish at least 60 seconds apart.
- **Single flight.** Two runs never overlap. Events that arrive during a run queue at most one follow-up, which starts after the interval.
- **Hard timeout.** A child that is still running after 45 seconds is killed and the lock is released. The child is also given `--time-budget <seconds>`, always strictly below that timeout (35 s at the default, so a 10 s margin for writes and lock waits; 60% of the timeout when it is under 15 s), so a slow first backfill stops by itself and saves its progress instead of being killed mid-read.
- **Event-stream reconnect.** If the event subscription throws or ends while the plugin is alive, it subscribes again after a pause that starts at 2 seconds, doubles each time up to 60 seconds, and resets once an event arrives.
- **Keepalive.** Every 10 minutes it asks for a run on its own, so harvesting and the `--plugin-tick` heartbeat keep going even if the event stream misses events or never works.
- **Never stuck.** Every run ends by exit, error or timeout, so the single-flight lock is always released. Failures are only counted (`consecutiveFailures`, reset by a clean exit) and never stop later runs.
- **Fail-silent.** A missing or non-executable command, a spawn error, a broken event stream or a bad context is swallowed. Nothing is thrown into OpenCode, and every timer and interval is unref'd, so the plugin never keeps the process alive.
- **Clean disposal.** `dispose()` aborts the subscription, clears the timers, kills a running child and blocks further runs.

## Liveness proof

`--plugin-tick` tells `agentgraph harvest` that the run came from the plugin, so the heartbeat it writes carries `source: "plugin"`. A recent plugin heartbeat means harvesting is running without anyone typing a command.

## Privacy

The plugin reads only the **type** of each event, plus its status or finish field. It never reads, stores or passes on message text, tool output or file contents. The child gets no arguments except `harvest --quiet --plugin-tick --time-budget <seconds>` and the optional `--home` and `--db` paths below.

## Settings

Every setting of the four behaviour plugins can also go in one optional file, `agentgraph-plugins.json`; see [One settings file for all four](../config/PLUGINS.md#one-settings-file-for-all-four) (the variable wins, then the shared file). Harvest's section takes one key, `enabled` (`true`, `false`, or the words of `AGENTGRAPH_HARVEST`).

| Setting | Default | Meaning |
|---|---|---|
| `AGENTGRAPH_HARVEST=off` (or `0`, `false`) | on | Disables the plugin completely: no subscription, no spawn |
| `options.enabled` | `true` | `false` disables it the same way |
| `options.bin` | none | Absolute path of the `agentgraph` command; a relative path is ignored |
| `AGENTGRAPH_BIN` | none | Absolute path, used when `options.bin` is not set; a relative value is ignored |
| (default command) | `~/.config/opencode/orchestration/bin/agentgraph` | Used when neither is set |
| `options.startupDelayMs` | `5000` | Delay of the startup tick; `0` runs at once; `null` or `false` skips it |
| `options.debounceMs` | `30000` | Window that coalesces a burst of settle events |
| `options.minIntervalMs` | `60000` | Minimum time between the end of one run and the start of the next |
| `options.timeoutMs` | `45000` | A child still running after this is killed |
| `options.keepaliveMs` | `600000` | Interval of the keepalive request; `null`, `false` or `0` turns it off |
| `options.reconnectBaseMs` | `2000` | First pause before the event stream is subscribed again; doubles each failure |
| `options.reconnectMaxMs` | `60000` | Longest pause between event-stream reconnects |
| `options.timeBudgetSec` | derived | Lowers the `--time-budget` given to the child; it can never exceed the safe value below `timeoutMs` |
| `options.home` | none | Passed as `--home <path>` |
| `options.db` | none | Passed as `--db <path>` |
| `options.spawn` | `child_process.spawn` | For tests: a stand-in for spawn |

## Install

Add the folder to OpenCode's plugin list, the same way as the other plugins in this repository (`mode-plugin/`, `rollover-plugin/`). The plugin has no dependencies beyond Node's built-in modules.

## Test

```
node harvest-plugin/test.js
```

It uses a fake event stream and a fake spawn: no Python, no database, no network.
