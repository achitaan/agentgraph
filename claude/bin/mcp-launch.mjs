#!/usr/bin/env node
// Starts the agentgraph MCP server (`python -P -m agentgraph.mcpserver ARGS`) with a Python 3.11 or newer, on macOS, Linux and Windows.
// A bare `python3` is often 3.9 (stock macOS) or the Microsoft Store stub (Windows), so each candidate is asked for its version first.
// Set AGENTGRAPH_PYTHON to a Python executable to skip the search. Stdout carries only the server's JSON-RPC; notes go to stderr.
import { spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const VERSION_CHECK = "import sys; sys.exit(sys.version_info < (3, 11))";

// The [command, ...leading arguments] to try, in order.
export function candidates(platform = process.platform) {
  if (platform === "win32") return [["py", "-3"], ["python"], ["python3"]];
  return [["python3"], ["/opt/homebrew/bin/python3"], ["/usr/local/bin/python3"], ["python3.13"], ["python3.12"], ["python3.11"], ["python"]];
}

export function worksAsPython(candidate) {
  const [cmd, ...lead] = candidate;
  const done = spawnSync(cmd, [...lead, "-c", VERSION_CHECK], { stdio: "ignore", timeout: 20000 });
  return !done.error && done.status === 0;
}

// The first candidate that is Python 3.11 or newer, or null.
export function findPython(env = process.env, platform = process.platform, works = worksAsPython) {
  if (env.AGENTGRAPH_PYTHON) {
    const own = [env.AGENTGRAPH_PYTHON];
    return works(own) ? own : null;
  }
  return candidates(platform).find(works) ?? null;
}

export function pythonPath(env = process.env, root = ROOT) {
  const parts = (env.PYTHONPATH || "").split(delimiter).filter(Boolean);
  return [root, ...parts.filter((part) => part !== root)].join(delimiter);
}

function main(argv) {
  const python = findPython();
  if (!python) {
    const wanted = process.env.AGENTGRAPH_PYTHON;
    process.stderr.write(wanted
      ? `agentgraph mcp: AGENTGRAPH_PYTHON (${wanted}) is not Python 3.11 or newer.\n`
      : "agentgraph mcp: no Python 3.11 or newer found (tried " + candidates().map((c) => c.join(" ")).join(", ") +
        "). Install Python 3.11+ or set AGENTGRAPH_PYTHON to its executable.\n");
    return 1;
  }
  const [cmd, ...lead] = python;
  const child = spawn(cmd, [...lead, "-P", "-m", "agentgraph.mcpserver", ...argv], {
    stdio: "inherit",
    env: { ...process.env, PYTHONPATH: pythonPath() },
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
  child.on("error", (err) => {
    process.stderr.write(`agentgraph mcp: could not start ${cmd}: ${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  return null;
}

let direct = false;
try { direct = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { /* imported */ }
if (direct) {
  const code = main(process.argv.slice(2));
  if (code !== null) process.exit(code);
}
