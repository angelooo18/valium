# Third-party notices

VALIUM vendors two MIT-licensed pi packages. The vendored source keeps its original license
files.

The orchestrator under `extensions/orchestrator/` is original VALIUM code, MIT licensed
under the root `LICENSE`. It has no runtime dependencies.

## pi-interactive-subagents

- Source: https://github.com/amosblomqvist/pi-interactive-subagents
- Author: Amos Blomqvist
- License: MIT (see `vendor/pi-interactive-subagents/LICENSE`)
- Location: `vendor/pi-interactive-subagents`

## pi-observational-memory

- Source: https://github.com/amosblomqvist/pi-observational-memory
- Author: Amos Blomqvist
- License: MIT (see `vendor/pi-observational-memory/LICENSE`)
- Location: `vendor/pi-observational-memory`

## External dependencies

VALIUM has no runtime npm dependencies. Everything it needs at runtime is either in the pi
installation or vendored above; the only external tool is `tmux`, which subagents use.

## VALIUM code

The local extensions under `extensions/`, the agents under `agents/`, the scripts, and the
configuration examples are part of VALIUM and MIT licensed under the root `LICENSE`.
