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

mkdir -p "$AGENT_DIR"

# Optional capabilities decide how much gets installed. A fresh VALIUM is core-only:
# no browser engine, no diagram renderer, no web-search provider.
if [ ! -f "$AGENT_DIR/valium.json" ]; then
  cp "$VALIUM_DIR/config/valium.json" "$AGENT_DIR/valium.json"
  echo "installed valium.json (extras off by default)"
fi

read -r WANT_BROWSER WANT_MERMAID < <(node -e '
  const fs = require("node:fs");
  const p = process.argv[1];
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
  const extras = cfg.extras ?? {};
  console.log(`${extras.browser === true ? 1 : 0} ${extras.mermaid === true ? 1 : 0}`);
' "$AGENT_DIR/valium.json")

if [ "$WANT_BROWSER" = "1" ] || [ "$WANT_MERMAID" = "1" ]; then
  echo "Installing VALIUM dependencies (extras enabled)..."
  (cd "$VALIUM_DIR" && npm install --omit=dev --no-audit --no-fund)
else
  echo "Installing VALIUM dependencies (core only; extras are off)..."
  (cd "$VALIUM_DIR" && npm install --omit=dev --omit=optional --no-audit --no-fund)
fi

if [ "$WANT_BROWSER" = "1" ]; then
  echo "Installing Playwright Chromium (browser extra)..."
  (cd "$VALIUM_DIR" && npx playwright install chromium)
else
  echo "skipping Playwright Chromium (browser extra is off)"
fi

if [ "$WANT_MERMAID" = "1" ]; then
  echo "Installing Puppeteer Chrome (mermaid extra)..."
  (cd "$VALIUM_DIR" && npx puppeteer browsers install chrome) || \
    echo "warning: Puppeteer browser install failed; Mermaid may fall back to an existing Chrome."
else
  echo "skipping Puppeteer Chrome (mermaid extra is off)"
fi

if pi list 2>/dev/null | grep -Eq 'angelooo18/aslan|pi-interactive-subagents|pi-observational-memory|angelooo18/mermaid'; then
  echo "warning: a standalone stack package is still installed (aslan, subagents, observational-memory or mermaid)."
  echo "         Remove it from ~/.pi/agent/settings.json so VALIUM is not loaded twice."
fi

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
  2. Log in to the provider you want: /login
  3. Run: /reload
  4. Run: /valium setup     choose planner, executor, memory and subagent models
  5. Run: /reload
  6. Run: /orchestrator on  and describe the task

Optional capabilities are off by default:
  /valium extras                       what is available
  /valium extras web-search on         needs a DeepSeek key (/login)
  /valium extras mermaid on            then npm install in the VALIUM package
  /valium extras browser on            then npm install + npx playwright install chromium
EOF
