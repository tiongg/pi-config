#!/usr/bin/env bash
# pi-entrypoint — pre-warm the page cache, then exec pi.
#
# pi-subagents schedules a synchronous ESM preload (subagent-executor.js and,
# with fleet view on, fleet.js — roughly 250-370 files / 4-5MB) one second
# after session start: off the startup path but ON the interactive path. On a
# cold container those reads come off the named volume mid-interaction and
# freeze the TUI for a few hundred milliseconds. Reading the same bytes here
# moves that cost to before the first paint, where it is not perceived.
#
# Only the agent volume's package tree needs this: pi's own image-layer
# modules are read during boot anyway (before the UI appears), so warming
# them would only duplicate IO. Best-effort: failures never block pi.
set -euo pipefail

AGENT_DIR="${PI_CODING_AGENT_DIR:-/root/.pi/agent}"
[ -d "$AGENT_DIR/npm/node_modules" ] \
  && find "$AGENT_DIR/npm/node_modules" -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' -o -name '*.json' \) -size -8M -print0 2>/dev/null \
    | xargs -0 -r cat > /dev/null 2>/dev/null || true

exec pi "$@"
