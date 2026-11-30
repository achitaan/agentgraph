#!/bin/sh
# agentgraph plugin, SessionStart: make the toolkit reachable from this Claude Code session's commands.
#   AGENTGRAPH_ROOT   the plugin folder (GRAPH_FORMAT.md, LESSONS.md, bin/agentgraph); its bin/ goes on PATH
#   AGENTGRAPH_HOST   claude: loops and blocks started from this session run their agent turns on Claude Code
#   AGENTGRAPH_HOME   the ledger folder, only when the plugin was installed from a marketplace (its folder is replaced on
#                     every update) and you have not set one: the plugin's data folder, which updates keep
# Nothing is printed to the session; the variables reach every Bash command through CLAUDE_ENV_FILE.
root=${CLAUDE_PLUGIN_ROOT:-}
[ -n "$root" ] && [ -n "${CLAUDE_ENV_FILE:-}" ] || exit 0
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
{
  echo "export AGENTGRAPH_ROOT=$(quote "$root")"
  [ -n "${AGENTGRAPH_HOST:-}" ] || echo "export AGENTGRAPH_HOST=claude"
  echo "export PATH=$(quote "$root/bin"):\"\$PATH\""
  case "$root" in
    */plugins/cache/*)
      if [ -z "${AGENTGRAPH_HOME:-}" ] && [ -n "${CLAUDE_PLUGIN_DATA:-}" ]; then
        mkdir -p "$CLAUDE_PLUGIN_DATA/memory" 2>/dev/null && echo "export AGENTGRAPH_HOME=$(quote "$CLAUDE_PLUGIN_DATA/memory")"
      fi ;;
  esac
} >> "$CLAUDE_ENV_FILE"
exit 0
