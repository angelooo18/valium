# VALIUM

**One pi package for the whole stack.** A phase-routed planner/executor for Command Code
credits, plus tmux subagents, observational memory, browser debugging, DeepSeek web
search/fetch, a permission gate, subagent limits, and Mermaid rendering.

It is self-contained: the subagent, observational-memory and Mermaid sources are vendored here,
so you do not install `pi-interactive-subagents`, `pi-observational-memory` or `mermaid`
separately.

VALIUM supersedes [`aslan`](https://github.com/angelooo18/aslan) and adds the orchestrator. Do not
run both — the tools would register twice.

## Requirements

- [pi.dev](https://pi.dev) 1.4 or newer (virtual models are required by the orchestrator)
- `tmux` for interactive subagents
- A Command Code account for the orchestrator (GOAT plan or higher — the Provider API is not
  included in the $1 Go plan). Any provider works; Command Code just happens to serve a
  frontier and a cheap model under one key.
- `git` for the git install; Node.js 22.19+ (ships with pi)

Nothing else is required. Web search, Mermaid and the browser are **optional extras that are off
until you enable them**, and no bundled file pins a provider or a model.

## Install

```bash
pi install git:github.com/angelooo18/valium
cd ~/.pi/agent/git/github.com/angelooo18/valium
./scripts/setup.sh
```

Or clone it yourself:

```bash
git clone https://github.com/angelooo18/valium ~/valium
cd ~/valium
npm install --omit=dev
pi install ./
./scripts/setup.sh
```

Then in pi:

```text
/login                  # Command Code (orchestrator) and DeepSeek (search + agents)
/reload
/valium setup           # pick the planner, executor, memory and subagent models
/reload
/orchestrator on        # start a task
```

`/valium setup` is the whole configuration step: it writes `orchestrator.json`, the
`observational-memory.models` block in `settings.json`, and one managed agent override per
bundled agent. No file needs hand-editing. `/valium show` prints the effective model map.

`scripts/setup.sh` (run before `/valium setup`) installs production deps, downloads the
Playwright Chromium and the Puppeteer Chrome used by Mermaid, and copies `AGENTS.md`,
`permissions.json`, `subagent-limits.json` and `orchestrator.json` into `~/.pi/agent/` **only if
they do not already exist**. It merges DeepSeek defaults into `settings.json` without
overwriting existing keys. It never touches `auth.json`, sessions, or other private runtime
state.

## First run, in full

1. **Prerequisites** — pi ≥ 1.4, `tmux`, Node 22.19+. `scripts/setup.sh` installs only what your
   enabled extras need (core-only by default).
2. **Login** — `/login` for each provider you plan to use. The orchestrator needs a provider that
   serves both a frontier and a cheap model (Command Code ships both in one key).
3. **Choose models** — `/valium setup` asks, in order:
   - planner model + thinking level (frontier; plans and reviews)
   - executor model + thinking level (cheap; does the work) — the same model as the planner is
     rejected, since a phase split on one model buys nothing
   - memory model + thinking (defaults to the executor; cheap is the point). Choosing the
     planner model here triggers a warning, because memory is distilled every turn and would
     raise frontier usage outside the phase split.
   - one model for all bundled agents, or leave their frontmatter alone
   It shows the resulting configuration for confirmation, backs up `settings.json`, and writes
   only what it was told to.
4. **Reload** — `/reload`, then `/orchestrator on` and describe the task.

`/valium setup` is re-runnable: agent overrides it wrote carry a `valium-managed` marker, and
only those are ever rewritten. Hand-written overrides are left untouched.

## What is inside

| Area | Entry point | Commands / tools |
|---|---|---|
| **Setup** | `extensions/setup/index.ts` | `/valium setup\|show\|extras` |
| **Orchestrator** | `extensions/orchestrator/` | `/orchestrator on\|plan\|status\|off\|reset`, `plan_write`, `plan_ready`, `escalate`, `plan_status` |
| Subagents | `vendor/pi-interactive-subagents` | `subagent`, `subagent_message`, `subagents_list`, `/subagent` |
| Limits | `extensions/subagent-limits.ts` | `subagent_limits`; 4 live / 4 per turn / depth 2 |
| Permissions | `extensions/permissions.ts` | `permissions_status`; headless deny + audit |
| Web search *(extra)* | `extensions/web.ts` | `web_search`, `web_fetch` — Command Code-native |
| Web search (alt) | `extensions/deepseek-search.ts` | `deepseek_search`, `deepseek_fetch` — only when that backend is selected |
| Browser *(extra)* | `extensions/browser/index.ts` | `browser_goto`, `browser_eval`, `browser_console`, `browser_network`, `browser_fill`, `browser_click`, `browser_screenshot`, `browser_close`; `/browser on` |
| Mermaid *(extra)* | `vendor/mermaid` | `render_mermaid` |
| Observational memory | `vendor/pi-observational-memory` | `/om`, `/om:status`, `/om:compact`, `/om:consolidate` |

Observational memory is opt-in per session (`/om on`). The three extras additionally require
`/valium extras <name> on` and a `/reload`; until then their extensions return before registering
anything, so a fresh install carries no provider, no browser engine and no renderer.

## Two ways to delegate

They solve different problems, and VALIUM ships both:

| | Orchestrator phases | Subagents (tmux panes) |
|---|---|---|
| Context | **one session**, one memory ledger | one per pane, isolated |
| Models | planner now, executor next request | whatever the agent frontmatter says |
| Shape | sequential handoff | parallel fan-out |
| Cost model | frontier at phase boundaries only | cheap model per pane |
| Use for | the main task | recon, research, visual QA, parallel slices |

Rule of thumb: **the orchestrator owns the task; subagents own the errands.** Observations from
both land in the same session, so observational memory sees the plan, the execution and every
subagent report together.

## Orchestrator

One `/model` entry, `command-code/orchestrator`, routes each request to one of two physical
models:

```
planning / ready / replanning  →  planner   (frontier, read-only, no edit/write/bash)
executing / off                →  executor  (cheap, full tools + escalate)
```

The planner is called two to four times per task. The executor makes every tool continuation.
That is the whole cost model: the frontier model is never asked to re-read a file, a build log,
or a test run — it is not the model making those requests.

### Commands

| Command | Effect |
|---|---|
| `/orchestrator on` | Validate both models, snapshot tools, phase = `planning`, select the virtual model |
| `/orchestrator plan <task>` | Arm and send the task |
| `/orchestrator status` | Phase, models, plan, escalation count, executor billing window |
| `/orchestrator off` | Release tool gating, keep the current model |
| `/orchestrator reset` | Forget plan and failures (plan files stay on disk) |

### The plan gate

`plan_write` refuses to move the phase unless the plan clears a floor — size, non-empty lines,
and the required headings (`Goal`, `Approach`, `Files`, `Verification`, `Replan triggers`) —
and declares a non-empty `files` list. Nothing else arms execution, so "plan first" is enforced
by the harness rather than by a prompt asking nicely.

The `## Verification` section is extracted and **frozen** at that moment and handed to the
executor verbatim. Reviews grade against that text, not against the planner's memory of it.

### Escalation

Control returns to the planner only when:

1. the same `bash` command fails twice (`repeatFailure`),
2. the executor edits a file the plan does not list (`planDrift`),
3. the executor calls `escalate`,
4. `verifierAgent` is configured and that agent reports `FAIL`/`BLOCKED`.

Each flips the phase and steers a hidden message with the reason, the evidence, the plan path
and the frozen acceptance criteria — so the planner gets what it needs to revise, and does not
re-derive the failure from scratch.

### Configuration

`~/.pi/agent/orchestrator.json`, overridden per project by `<project>/.pi/orchestrator.json`
(when trusted). Full annotated example: [`examples/orchestrator.json`](examples/orchestrator.json)
and [`config/orchestrator.json`](config/orchestrator.json).

```json
{
  "planner":  { "provider": "command-code", "id": "google/gemini-4-neon", "thinking": "high" },
  "executor": { "provider": "command-code", "id": "deepseek/deepseek-v4.1-flash", "thinking": "medium" },
  "repeatFailure": 2,
  "planDrift": "warn",
  "verifierAgent": null
}
```

`planner.id` must differ from `executor.id`; `/orchestrator on` refuses otherwise, because a
phase split on one model buys nothing.

### Credit notes (Command Code)

List prices per 1M tokens, at the time of writing:

| Model | Input | Output | Cache read |
|---|---|---|---|
| Gemini 4 Neon | $3.00 | $15.00 | $0.15 |
| DeepSeek V4.1 Flash (off-peak) | $0.15 | $0.60 | $0.003 |
| DeepSeek V4.1 Flash (peak) | $0.30 | $1.20 | $0.006 |
| Muse Ember | $0.10 | $0.50 | $0.004 |

Two rules the design respects:

- **Cache beats size.** Cache reads are 20–50× cheaper than fresh input, so the extension never
  rewrites the conversation mid-phase; routing is sticky inside a phase because `route()` only
  reads the phase, and the phase only changes at a tool boundary.
- **Fewer calls, not just smaller ones.** Every model switch invalidates the prompt cache. Two
  or three switches per task is the intended budget.

DeepSeek V4 Flash is half price outside 01:00–04:00 and 06:00–10:00 UTC on weekdays, and all
weekend; the footer shows the live window while executing.

Set real `cost` values on your model entries in `~/.pi/agent/models.json` and `/session` becomes
a live spend meter (see `extras/command-code-cost.json`).

### Compliance

VALIUM is designed to stay inside the provider's rules: one key, no account rotation, no
rate-window circumvention, no resale or proxying, and no header or routing trickery around
`CMD_ZDR=1`. It reduces usage the way the published per-token pricing rewards — by sending
cheaper work to cheaper models.

## Agent roster

Four base agents ship enabled. All of them run **the same model with the same capacity** — you
pick one model once in `/valium setup` and every agent gets it, the way a homogeneous subagent
swarm behaves. Concurrency is a fixed number (4), not a per-role budget.

| Agent | Role | Tools |
|---|---|---|
| `scout` | Read-only codebase recon | `read`, `grep`, `find`, `ls` |
| `worker` | Implementation; can delegate to scout | `read`, `write`, `edit`, `bash`, `subagent_limits` |
| `verifier` | Independent read-only PASS/FAIL | `read`, `grep`, `find`, `ls`, `bash` |
| `vision` | Screenshots, diagrams, OCR, visual diff | `read`, `ls`, `find`, `bash` |

Two more arrive with an extra, because their tools do not exist without it:

| Agent | Enables with | Tools |
|---|---|---|
| `researcher` | `/valium extras web-search on` | `deepseek_search`, `deepseek_fetch`, `safe_bash` |
| `browser` | `/valium extras browser on` | `browser_*` + core |

Base definitions live in `agents/`, extra definitions in `extras/agents/`; `/valium extras`
copies the latter into `~/.pi/agent/agents/` for you. Any hand-written
`~/.pi/agent/agents/<name>.md` overrides a bundled agent and is never overwritten.

## Optional extras

| Extra | Default | What it adds | Needs |
|---|---|---|---|
| `web-search` | `auto` — on when a key exists | `web_search`, `web_fetch`, the `researcher` agent | a Command Code key (default) or a DeepSeek key |
| `mermaid` | off | `render_mermaid` | `npm install` in the package (mermaid-cli + puppeteer + sharp) |
| `browser` | off | `browser_*` tools, the `browser` agent | `npm install` + `npx playwright install chromium` |

```text
/valium extras                                   # what is on, backend, model
/valium extras mermaid on                        # write the flag, then /reload
/valium extras web-search on                     # enable the default backend
/valium extras web-search backend deepseek       # switch backend
/valium extras web-search model openai/gpt-5.6-luna
```

### Web search is the provider's own capability

`web_search` calls the Command Code Provider API's OpenAI Responses endpoint with the built-in
`web_search` tool, which their docs describe as forwarded to the upstream to accept or refuse.
No second provider and no extra key: the same credential that runs the models runs the search.

Two consequences worth knowing:

- The **model** matters, because the upstream decides whether to accept the built-in tool. Change
  it with `/valium extras web-search model <provider/id>`; a 400 from the search call usually
  means the model refused it.
- Under `CMD_ZDR=1` the request is refused, because zero-retention mode only allows tools your
  client executes. The tool says so instead of failing silently.

`web_fetch` is a plain HTTP GET with an HTML-to-text pass. The Provider API documents no fetch
endpoint, so this extension does not pretend one exists.

DeepSeek stays available as an alternative backend (`backend deepseek`) for anyone already paying
for it; the `researcher` agent is installed with the tool names of whichever backend is active.

Settings live in `~/.pi/agent/valium.json`. Disabled extras return from their extension factory
before registering a single tool, so they cost no prompt tokens and no provider dependency.

## Observational memory

Memory is per session: `<project>/.memory/<sessionId>/` (`INDEX.md`, topic files, `JOURNEY.md`),
written by a cheap observer and consolidator. Because the orchestrator runs both phases in the
**same session**, the planner's reasoning and the executor's work share one ledger — this is the
main reason the orchestrator is not built on panes.

Subagent reports land in that same ledger: results are steered into the main session, and the
observer reads the session branch, so whatever a pane concluded is remembered by the session that
asked. That is the point of a pane — the 60 files it read die with the pane, the conclusion does
not.

Two rules keep frontier usage explicable rather than mysterious:

- The observer and consolidator must not be the planner model. `/valium setup` warns if you try,
  and it defaults both to the executor for exactly this reason.
- Panes never load memory at all: children spawn with `--no-extensions`, and the memory extension
  registers no tools, so it cannot be re-enabled inside a child. No second memory root, no second
  observer process, no surprise spend.

## Configuration files

| Path | Purpose |
|---|---|
| `~/.pi/agent/permissions.json` | Permission gate policy and allowlist |
| `~/.pi/agent/subagent-limits.json` | Concurrency, per-turn spawns, depth |
| `~/.pi/agent/orchestrator.json` | Planner/executor models, plan floor, escalation rules |
| `~/.pi/agent/settings.json` | Provider defaults and the `observational-memory` block |

## Verify an install

```bash
npm run typecheck          # observational memory + orchestrator
```

In pi: `/orchestrator status` should print both models and the billing window; `/model` should
list `command-code/orchestrator`; `/subagent scout "list the top-level directories"` should open
a pane and steer its answer back.

## License

MIT. Vendored sources keep their own licenses — see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

*VALIUM is an independent project. It is not affiliated with, endorsed by, or supported by
Command Code, Google, DeepSeek, or pi.dev. Prices and plan rules quoted here are theirs and can
change.*
