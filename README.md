# VALIUM

One file. Two things: a **planner/executor split** and a **synchronous subagent**.

```
you → router → PLANNER (frontier, read-only) ──handoff(brief)──→ EXECUTOR (cheap, full tools) → answer
                      ↑                                                    │
                      └────────────────── escalate ─────────────────────────┘
```

| | |
|---|---|
| `extensions/valium.ts` | the split, the subagent, the commands — ~400 lines, no dependencies |
| `vendor/pi-observational-memory` | memory, vendored untouched |

## Install

```bash
pi install git:github.com/angelooo18/valium
```

Then in pi: `/login`, `/reload`, `/orchestrator on`.

No setup wizard. Models come from one optional file; the defaults work.

## Commands

| Command | Effect |
|---|---|
| `/orchestrator on` | validate both models, select `command-code/orchestrator`, phase = planning |
| `/orchestrator off` | phase = off, restore the tool set, switch to the executor's physical model |
| `/orchestrator status` | phase and the three model strings |

## Tools

| Tool | Phase | Effect |
|---|---|---|
| `handoff({ brief })` | planner | hands the brief to the executor and flips the phase |
| `escalate({ reason, evidence })` | executor | returns control to the planner with evidence |
| `subagent({ task \| tasks[] })` | both | runs `pi --print --no-session` and returns the report |

`subagent` is registered normally, so it works even with the orchestrator off. Up to eight tasks
per call, four at a time.

## Configuration

`~/.pi/agent/valium.json` — every field optional:

```json
{
  "planner": "command-code/google/gemini-4-neon:high",
  "executor": "command-code/deepseek/deepseek-v4.1-flash:medium",
  "subagent": "command-code/deepseek/deepseek-v4.1-flash:low",
  "timeoutMinutes": 15
}
```

`provider/model-id:thinking`. The suffix is only read as a thinking level when it names one.

## Three decisions worth knowing

**The gate is tool removal.** Planning runs with exactly `read, grep, find, ls, subagent,
handoff`. There is no plan file, no hash, no floor, no drift heuristic: the planner cannot write
because the tools are not in the request.

**The prompt is a function of the phase, nothing else.** No plan path, no hash, no counters. That
is what keeps the prefix cacheable: inside a phase the transcript only grows, and the system
prompt and tool declarations never change. The only prefix rewrite happens at handoff, where the
model changes anyway and the cache was already cold.

**The executor does not inherit the planner's scrollback.** At the handoff, the request is
rebuilt as the brief plus everything after it. This runs once, at the moment the cache was going
to be cold regardless, and it is the difference between the executor re-reading a whole
investigation on every request and re-reading a paragraph.

Memory is unaffected by that rewrite: it reads the session branch, not the request, so the
planner's exploration, the executor's work and every subagent report are all still observed.

## Why the subagent is a subprocess, not a pane

`pi.exec("pi", ["--print", "--no-session", "--model", …])` — the child answers and exits, and its
answer comes back as this tool's **result**.

That is the whole reason memory works here: a tool result sits directly under the call that asked
for it, so the observer distils `task → report` as one unit. A pane that steers its answer back
later is detached from the call, which is exactly what makes memory read badly.

It is also cheaper: no pane, no TUI, no session file, no polling, no widget. The child's cost is
reported through the tool result's usage field.

## Cost shape

Two cold prefixes per task: one when the executor starts, one when an escalation sends control
back. Everything else inside a phase is append-only.

If you want cache hits to actually happen, declare the cache lifetime on both models so pi can
keep the prefix warm, and fill in the prices so you can see misses:

```jsonc
// ~/.pi/agent/models.json
"command-code/google/gemini-4-neon": {
  "cost": { "input": 3.0, "output": 15.0, "cacheRead": 0.15, "cacheWrite": 0 },
  "promptCache": { "short": 300, "long": 3600 }
}
// ~/.pi/agent/settings.json
"cacheWarming": "idle",
"notices": { "cacheWarming": true, "compactionCosts": true, "reasoningDrops": true }
```

Prefer a model whose upstream is stable for the executor — `claude-haiku-5.5` or
`openai/gpt-5.6-luna`. Command Code load-balances open models across upstreams, and a different
upstream is a different cache, so the cheap cache-read price is a best case, not the normal case.

## Verify

```bash
npm run typecheck
```

In pi: `/orchestrator status` shows the phase, `/model` lists `command-code/orchestrator`, and
`subagent({ task: "reply PONG" })` returns the child's text.

## License

MIT. See [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

*Independent project. Not affiliated with Command Code, Google, or pi.dev.*
