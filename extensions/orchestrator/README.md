# Orchestrator (part of VALIUM)

The phase-routed planner/executor bundled in [VALIUM](../../README.md), built for Command Code
credits. This folder is the extension's own documentation; the package-level README covers the
whole stack.

One entry in `/model`. A frontier model plans and reviews; a cheap model executes. The
frontier model is only asked at phase boundaries, and it never ingests the executor's tool
output — it is not the model making those requests.

```
command-code/orchestrator
   │
   ├── planning      → planner   (frontier, read-only tools, no edit/write/bash)
   ├── ready         → planner   (waiting for plan_ready)
   ├── executing     → executor  (cheap, full tools + escalate)
   └── replanning    → planner   (the executor hit a blocker)
```

## Why

A single frontier session gets expensive in a specific way: **every request re-reads the whole
conversation on the expensive model**. A long execution phase produces 100–150k tokens of
file reads, build logs and test output; the moment the frontier model is asked "does this look
right?", you pay frontier input for all of it.

This extension splits the work so that cannot happen:

| | Planner | Executor |
|---|---|---|
| Model | `google/gemini-4-neon` (default) | `deepseek/deepseek-v4.1-flash` (default) |
| Thinking | `high` | `medium` |
| Tools | `read`, `grep`, `find`, `ls`, search, `subagent`, `plan_*` | everything, plus `escalate` |
| Sees | the task, the plan, blocked evidence | the whole working session |
| Called | 2–4 times per task | every tool continuation |

The planner is read-only, so "plan before you code" is enforced by tool removal rather than by
a prompt asking nicely. The executor cannot replan: its only route back is `escalate`.

## Install

Ships inside VALIUM, so installing the package is enough:

```bash
pi install git:github.com/angelooo18/valium
```

Requires pi ≥ 1.4 (virtual models) and Node 22.19+.

Then, in pi:

```text
/valium setup      # choose the planner and executor models (writes orchestrator.json)
/reload
/orchestrator on
```

That arms planning and selects `command-code/orchestrator` for you. If it could not set the
model automatically, pick it from `/model`.

## Commands

| Command | Effect |
|---|---|
| `/orchestrator on` | Arm. Validates both models, snapshots the tool set, phase = `planning`, selects the virtual model |
| `/orchestrator plan <task>` | Arm and send the task in one go |
| `/orchestrator status` | Phase, models, plan, escalation count, and the executor's current billing window |
| `/orchestrator off` | Phase = `off`, release tool gating, keep the current model |
| `/orchestrator reset` | Forget the plan and failures. Plan files on disk are untouched |

Tools registered by the extension (all inactive unless the phase enables them):

| Tool | Phase | Purpose |
|---|---|---|
| `plan_write` | planner | Write the plan to `.pi/plans/<slug>.md`; enforces the quality floor and freezes the acceptance criteria |
| `plan_ready` | planner | Hand the frozen plan to the executor |
| `escalate` | executor | Return control to the planner with evidence |
| `plan_status` | both | Read phase, plan path, escalation count |

## The plan gate

`plan_write` refuses to move the phase unless the plan clears a floor:

- at least `minPlanChars` (default 400) and `minPlanLines` (default 8)
- every heading in `requiredSections` (default: Goal, Approach, Files, Verification, Replan triggers)
- a non-empty `files` list — the executor's `edit`/`write` calls are checked against it

Nothing else arms execution. A model claiming "the plan is ready" in prose does not flip the
phase, so the boundary between planning and burning credits is a tool call the harness
validates, not a sentence.

The `## Verification` section is extracted and **frozen** at that moment. The executor receives
it verbatim, and a later review grades against that text instead of against a reinterpretation.

## Escalation

Control returns to the planner when, and only when:

1. the same `bash` command fails `repeatFailure` times (default 2),
2. the executor edits a file the plan does not list (`planDrift: "warn" | "escalate"`),
3. the executor calls `escalate` itself,
4. `verifierAgent` is configured and that agent reports `FAIL`/`BLOCKED`.

Each one flips the phase and steers a hidden message containing the reason, the evidence, the
plan path, and the frozen acceptance criteria. The next request therefore lands on the planner
with exactly what it needs to revise — not on a frontier model re-reading the failure from
scratch.

The gates never rewrite a tool result. Rewriting would drop `structuredContent` and change the
provider-facing shape of the transcript; the phase flip does the work instead.

## Configuration

`<agentDir>/orchestrator.json`, then `<project>/.pi/orchestrator.json` on top (only when the
project is trusted). `<agentDir>` is `$PI_CODING_AGENT_DIR` or `~/.pi/agent`.

```json
{
  "planner":  { "provider": "command-code", "id": "google/gemini-4-neon", "thinking": "high" },
  "executor": { "provider": "command-code", "id": "deepseek/deepseek-v4.1-flash", "thinking": "medium" },
  "virtual": { "provider": "command-code", "id": "orchestrator", "name": "Orchestrator" },
  "planDir": ".pi/plans",
  "minPlanChars": 400,
  "minPlanLines": 8,
  "requiredSections": ["Goal", "Approach", "Files", "Verification", "Replan triggers"],
  "repeatFailure": 2,
  "planDrift": "warn",
  "verifierAgent": null,
  "peakNotice": true
}
```

`planner.id` must differ from `executor.id` — `/orchestrator on` refuses otherwise, because a
phase split on one model buys nothing.

See [`examples/orchestrator.json`](examples/orchestrator.json) for the annotated version.

## Making pi's cost meter real

Command Code bills per token, so pi can show you the actual cost — but only if the model
entries carry prices. Out of the box, provider manifests often ship `cost: 0`.

Add the real rates to `~/.pi/agent/models.json` and `/session` becomes a live meter:

```json
"cost": { "input": 3.0, "output": 15.0, "cacheRead": 0.15, "cacheWrite": 0 }
```

Rates are per 1M tokens. Published Command Code list prices at the time of writing:

| Model | Input | Output | Cache read |
|---|---|---|---|
| Gemini 4 Neon | $3.00 | $15.00 | $0.15 |
| Gemini 4 Carbon | $2.00 | $10.00 | $0.10 |
| DeepSeek V4.1 Flash (off-peak) | $0.15 | $0.60 | $0.003 |
| DeepSeek V4.1 Flash (peak) | $0.30 | $1.20 | $0.006 |
| Muse Ember | $0.10 | $0.50 | $0.004 |

`extras/command-code-cost.json` has the same table in a copy-pasteable shape.

## The arithmetic that motivates the split

Illustrative, with the rates above and a 150k-token execution context:

| | Planner (Neon) | Executor (DeepSeek) | Per task |
|---|---|---|---|
| Everything on Neon | ~$1.35 (3 reviews × 150k cold) | ~$5.25 (100 requests × 150k cache reads) | **~$6.60** |
| Phase split | ~$0.09 (3 small planner calls) | ~$0.17 | **~$0.26** |

The saving is not "the cheap model is cheaper". It is that the frontier model stops being asked
to re-read the executor's output, and stops being asked at all outside phase boundaries.

Two rules follow, and the extension is built to respect them:

- **Cache beats size.** Cache reads are 20–50× cheaper than fresh input. Never rewrite the
  conversation mid-phase; let it grow append-only so the provider's cache keeps hitting.
- **Fewer calls, not just smaller ones.** Every model switch invalidates the prompt cache, so
  routing is sticky inside a phase by construction: `route()` only reads the phase, and the
  phase only changes at a tool boundary.

## reducING USAGE: what actually works

- `/orchestrator plan <task>` on a fresh session (`/clear` between unrelated tasks). Command
  Code's own guidance is the same: long conversations cost more because every turn re-reads
  the context.
- Keep `thinking: high` for the planner and `low`/`medium` for the executor.
- Executor output is 4–5× the price of executor input on every model in the catalog; the
  planner should produce a *short* plan, and the executor should produce a short report.
- DeepSeek V4 Flash is half price outside 01:00–04:00 and 06:00–10:00 UTC on weekdays, and all
  weekend. The footer shows the current window while executing.
- DeepSeek V4.1 Flash carries a boosted per-model allowance on Command Code (up to $110/mo on
  Pro), so the executor side is where the headroom is.

## Command Code compliance

This extension is designed to stay inside the provider's rules:

- **No account rotation.** It never touches keys, accounts or plan state. One key, one session.
- **No rate-window circumvention.** It does not schedule, batch or retry to dodge the rolling
  5-hour or weekly limits. It reduces usage by using cheaper models for cheaper work — the
  reduction the provider documents and prices for.
- **No resale.** It is a local extension; it does not proxy, share or resell access.
- **ZDR respected.** It sets no headers and makes no routing decisions that would bypass
  `CMD_ZDR=1`. Model choice stays whatever you configured.
- **Provider API only.** pi talks to the Command Code **Provider API**, which every plan except
  Go includes. On the $1 Go plan this setup is outside the plan; use GOAT, Pro, Max, Team or
  MOAT.

Nothing here is a billing workaround: it sends fewer tokens to the expensive model, which is
exactly the behaviour the published per-token pricing rewards.

## What this deliberately does not do

- **Rewrite the transcript.** No message filtering, no context pruning, no synthetic history.
  Cutting messages breaks tool-call/tool-result pairing and defeats the prompt cache; the cost
  win comes from model choice, which is safe.
- **Touch compaction.** `session_before_compact` is left alone, so
  [`pi-observational-memory`](https://pi.dev/packages/pi-observational-memory) keeps working
  and observes planning *and* execution in one ledger — the reason the executor runs in the
  main session instead of a pane.
- **Run subagents.** Fan-out is a different tool: use `pi-interactive-subagents` (or `subagent`)
  for parallel scouts. This extension owns the *phase*, not the fleet.
- **Background or async execution.** A phase machine that is not in your session cannot gate
  your tools.

## Limitations

- **Tool gating is per turn.** Tools are fixed when a turn starts. If the executor escalates
  mid-turn, the next request gets the planner model with the executor's toolset until the turn
  boundary. The planner simply does not edit; the phase prompt says so.
- **`route()` cannot see the current tool result.** Escalation detection lives in `tool_result`
  handlers for exactly this reason; routing is a consequence of the phase, never a guess.
- **One prompt-cache miss per phase switch.** Planning → executing, and each escalation. That
  is the intended budget: two or three per task, not one per request.
- **Restored sessions start with no tool baseline.** After `/resume`, the baseline is
  re-captured on the first turn, so the executor's set is whatever was active then.
- **Planner model availability.** `route()` throws when a configured model is missing from the
  catalog, which surfaces as a request error. That is deliberate: a silent fallback to the
  other model would quietly change what you are paying for.

## Verify it

```bash
# from the package directory
npm run typecheck
```

Manual checks:

1. `/orchestrator status` shows both models and `executing billing: off-peak (half price)`.
2. `/orchestrator on`, then ask for a small change: the planner should be unable to call
   `edit` (it is not in the request), and `plan_write` should reject a one-line plan.
3. Break a test on purpose and run the command twice: the second failure flips the phase, and
   the footer returns to the planner model.
4. `/session` should show cost only for the physical models that actually answered.

## License

MIT

---

*`commandcode-orchestrator` is an independent extension. It is not affiliated with, endorsed
by, or supported by Command Code, Google, or DeepSeek. Prices and plan rules quoted above are
theirs and can change; check `commandcode.ai/models` before relying on any number here.*
