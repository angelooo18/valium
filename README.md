# VALIUM

One pi package for the whole stack: a **phase-routed planner/executor** for Command Code, tmux
subagents, observational memory, a permission gate and subagent limits.

A frontier model plans. A cheap model executes. The frontier model is only asked at phase
boundaries, and it never ingests the executor's tool output — it is not the model making those
requests.

```
you → router → ORCHESTRATOR (frontier, read-only) → plan frozen → EXECUTOR (cheap, full tools) → answer
                        ↑                                                  │
                        └──────────────── blocker ─────────────────────────┘
```

## Requirements

- [pi.dev](https://pi.dev) 1.4 or newer (virtual models)
- `tmux` for subagents
- One provider key that serves both a frontier and a cheap model. Command Code does, and its
  Provider API needs GOAT or higher — the $1 Go plan is CLI-only.

No npm dependencies. No second provider.

## Install

```bash
pi install git:github.com/angelooo18/valium
cd ~/.pi/agent/git/github.com/angelooo18/valium && ./scripts/setup.sh
```

## First run

```text
/login                 # Command Code
/reload
/valium setup          # planner, executor, memory and subagent models
/reload
/orchestrator on       # then describe the task
```

`/valium setup` writes three files and nothing else:

| File | Read by |
|---|---|
| `~/.pi/agent/orchestrator.json` | the router: planner, executor, thinking levels |
| `~/.pi/agent/settings.json` → `observational-memory.models` | memory observer + consolidator |
| `~/.pi/agent/agents/subagent.md` | every subagent spawn |

It backs up `settings.json` before touching it, and only rewrites an agent override that carries
the `valium-managed` marker. `/valium show` prints the effective result.

## What is inside

| Area | Entry point | Commands / tools |
|---|---|---|
| Setup | `extensions/setup/` | `/valium setup\|show` |
| Orchestrator | `extensions/orchestrator/` | `/orchestrator on\|plan\|status\|off\|reset`, `plan_write`, `plan_ready`, `escalate`, `plan_status` |
| Subagents | `vendor/pi-interactive-subagents` | `subagent`, `subagent_message`, `subagents_list`, `/subagent` |
| Limits | `extensions/subagent-limits.ts` | `subagent_limits`; 4 live / 4 per turn / depth 2 |
| Permissions | `extensions/permissions.ts` | `permissions_status`; headless deny + audit |
| Memory | `vendor/pi-observational-memory` | `/om`, `/om:status`, `/om:compact`, `/om:consolidate` |

## The orchestrator

One `/model` entry, `command-code/orchestrator`, routes each request to one of two physical
models:

| Phase | Model | Why |
|---|---|---|
| `planning`, `ready`, `replanning` | planner (frontier) | it decides what to do |
| `executing` | executor (cheap) | it does the heavy tool work |

`route()` is pure: it reads the phase and returns a model. Nothing changes the phase inside it,
so every tool continuation stays on the model that started the phase and the provider's prompt
cache stays warm.

### The plan gate

`plan_write` refuses to move the phase unless the plan clears a floor: minimum size, minimum
lines, every required heading (`Goal`, `Approach`, `Files`, `Verification`, `Replan triggers`),
and a non-empty `files` list.

The `## Verification` section is extracted and **frozen** at that moment. The executor receives
it verbatim, so a later review grades the agreed text instead of a reinterpretation.

`plan_ready` is the only edge into execution. A message claiming "the plan is ready" does
nothing, and there is no path from a user message straight to the executor.

### Escalation

Control returns to the planner only when:

1. the same `bash` command fails twice (`repeatFailure`),
2. the executor edits a file the plan does not list (`planDrift: off | warn | escalate`),
3. the executor calls `escalate`.

Each flip records a reason, so every move onto the frontier model is attributable —
`/orchestrator status` and `plan_status` print the last transitions.

## One subagent

There is one definition, `agents/subagent.md`, and every spawn is that same subagent: same name,
same tools, same capacity. No `model:` in the file, so a spawn inherits the session model
(`/valium setup` can stamp one model on it). No `subagent_agents:`, so a subagent cannot spawn
further subagents. Concurrency is a fixed 4.

Its prompt asks for a four-section report — `Result / Evidence / Rejected / Open` — because that
report is the only thing that survives the pane, and it is what memory distils.

## Memory

Memory is one ledger per session: `<project>/.memory/<sessionId>/`. Because both phases run in
the **same session**, the planner's reasoning and the executor's work share it, and a subagent's
report lands there too when it is steered back.

Panes never load memory at all: children spawn with `--no-extensions`, and the memory extension
registers no tools, so it cannot be re-enabled inside a child. No second memory root, no second
observer process.

Keep the observer off the planner model. `/valium setup` warns if you try, because memory is
distilled on every turn and would raise frontier usage outside the phase split.

## Cost

Measured against Command Code list prices, a 150k-token execution context, 3 planner calls:

| | Planner | Executor | Per task |
|---|---|---|---|
| Everything on one frontier model | ~$1.35 | ~$5.25 | **~$6.60** |
| Phase split | ~$0.09 | ~$0.17 | **~$0.26** |

The saving is not "the cheap model is cheaper". It is that the frontier model is not asked to
re-read 100 requests' worth of tool output, and is not asked at all outside phase boundaries.

Two rules the design follows:

- **Cache beats size.** Cache reads are 20–50× cheaper than fresh input, so nothing rewrites the
  conversation mid-phase; the phase, not the code, decides when a model changes.
- **Fewer calls.** Two or three model switches per task, never one per request.

`examples/command-code-cost.json` has the per-model rates to paste into `models.json` if you want
pi's `/session` cost meter to show real numbers.

## Compliance

VALIUM stays inside the provider's rules: one key, no account rotation, no rate-window
circumvention, no resale or proxying, no headers or routing tricks around `CMD_ZDR=1`. It reduces
usage the way the published per-token pricing rewards — by sending cheaper work to cheaper models.

## Performance

Nothing here can make model inference faster. What it does control is the overhead:

| Change | Effect |
|---|---|
| Disabled features return before registering | a fresh install contributes no extra tools and no prompt tokens |
| Config cached by mtime | per turn: two `stat` calls instead of reads, parses and merges |
| Tool set applied only on phase change | no `setActiveTools` round trip in a steady phase |
| Footer written only when the text changes | no redundant redraws |

Wall clock, in order: model latency, tmux pane creation (~100–300 ms), tool execution.

## Verify

```bash
npm run typecheck
```

In pi: `/valium show` should list the four model slots, `/model` should list
`command-code/orchestrator`, and `/subagent subagent "list the top-level directories"` should
open a pane and steer its report back.

## License

MIT. Vendored sources keep their own licenses — see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

*An independent project. Not affiliated with, endorsed by, or supported by Command Code, Google,
or pi.dev. Prices and plan rules quoted here are theirs and can change.*
