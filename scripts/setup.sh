#!/usr/bin/env bash
set -euo pipefail

VALIUM_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

echo "VALIUM setup: $VALIUM_DIR"

command -v pi >/dev/null 2>&1 || {
  echo "error: pi is not in PATH. Install pi.dev first: https://pi.dev" >&2
  exit 1
}
command -v npx >/dev/null 2>&1 || {
  echo "error: npx is not in PATH (Node.js is required by pi)." >&2
  exit 1
}
if ! command -v tmux >/dev/null 2>&1; then
  echo "warning: tmux is not installed; subagents need it."
fi

# When VALIUM was cloned instead of installed by pi, make sure production deps exist.
if [ ! -d "$VALIUM_DIR/node_modules/playwright" ]; then
  echo "Installing VALIUM npm dependencies..."
  (cd "$VALIUM_DIR" && npm install --omit=dev --no-audit --no-fund)
fi

echo "Installing Playwright Chromium (browser tools)..."
(cd "$VALIUM_DIR" && npx playwright install chromium)

echo "Installing Puppeteer Chrome (Mermaid rendering)..."
(cd "$VALIUM_DIR" && npx puppeteer browsers install chrome) || \
  echo "warning: Puppeteer browser install failed; Mermaid may fall back to an existing Chrome."

if pi list 2>/dev/null | grep -Eq 'angelooo18/aslan|pi-interactive-subagents|pi-observational-memory|angelooo18/mermaid'; then
  echo "warning: a standalone stack package is still installed (aslan, subagents, observational-memory or mermaid)."
  echo "         Remove it from ~/.pi/agent/settings.json so VALIUM is not loaded twice."
fi

mkdir -p "$AGENT_DIR"

if [ ! -f "$AGENT_DIR/AGENTS.md" ]; then
  cp "$VALIUM_DIR/AGENTS.md" "$AGENT_DIR/AGENTS.md"
  echo "installed AGENTS.md"
else
  echo "kept existing AGENTS.md (reference: $VALIUM_DIR/AGENTS.md)"
fi

for file in permissions.json subagent-limits.json orchestrator.json; do
  if [ ! -f "$AGENT_DIR/$file" ]; then
    cp "$VALIUM_DIR/config/$file" "$AGENT_DIR/$file"
    echo "installed $file"
  else
    echo "kept existing $file"
  fi
done

node "$VALIUM_DIR/scripts/merge-settings.mjs" \
  "$AGENT_DIR/settings.json" \
  "$VALIUM_DIR/config/settings.example.json"

cat <<'EOF'

VALIUM is ready. Next:
  1. Run: pi
  2. Log in to your provider: /login    (Command Code for the orchestrator, DeepSeek for search/subagents)
  3. Run: /reload
  4. Orchestrator: /orchestrator on      then describe the task
  5. Subagents:    /subagent scout "map this repository"
  6. Memory:       /om on                then /om:status

The agent definitions are bundled in VALIUM/agents; no global copy is required.
EOF
