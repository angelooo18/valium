#!/usr/bin/env bash
set -euo pipefail

VALIUM_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

echo "VALIUM setup: $VALIUM_DIR"

command -v pi >/dev/null 2>&1 || {
  echo "error: pi is not in PATH. Install pi.dev first: https://pi.dev" >&2
  exit 1
}
command -v tmux >/dev/null 2>&1 || echo "warning: tmux is not installed; subagents need it."

mkdir -p "$AGENT_DIR"

if pi list 2>/dev/null | grep -Eq 'angelooo18/aslan|pi-interactive-subagents|pi-observational-memory'; then
  echo "warning: a standalone stack package is still installed."
  echo "         Remove it from ~/.pi/agent/settings.json so VALIUM is not loaded twice."
fi

for file in AGENTS.md:AGENTS.md permissions.json:config/permissions.json \
            subagent-limits.json:config/subagent-limits.json orchestrator.json:config/orchestrator.json; do
  name="${file%%:*}"
  source="${file##*:}"
  if [ -f "$AGENT_DIR/$name" ]; then
    echo "kept existing $name"
  else
    cp "$VALIUM_DIR/$source" "$AGENT_DIR/$name"
    echo "installed $name"
  fi
done

node "$VALIUM_DIR/scripts/merge-settings.mjs" "$AGENT_DIR/settings.json" "$VALIUM_DIR/config/settings.example.json"

cat <<'MSG'

VALIUM is ready. Next:
  1. pi
  2. /login            one provider key (Command Code for the orchestrator)
  3. /reload
  4. /valium setup     choose planner, executor, memory and subagent models
  5. /reload
  6. /orchestrator on  and describe the task

Subagents need tmux: /subagent subagent "map this repository"
Memory is opt-in: /om on
MSG
