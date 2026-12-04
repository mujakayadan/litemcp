# 0003. Single-process hook multiplexer for plugin suites

## Status

Accepted

## Context

Compiling a multi-plugin suite (such as 16 security, Ops, and docs plugins) to Antigravity previously emitted a separate `hooks.json` entry per plugin. Every tool call spawned N concurrent Node processes (`NFR-01`), exhausting process limits and slowing down every edit or shell check.

## Decision

Support `--multiplex` during `litemcp compile` for targets that support plugin hook groups. Skip per-plugin `hooks.json`, write a shared manifest (`.litemcp-hooks.json`) and a single `_litemcp-dispatcher` plugin invoking `litemcp dispatch --manifest <path>`, evaluate matching targets in-process with bounded concurrency (`default: 4`), and merge outcomes using strictest-decision precedence (`deny > force_ask > ask > allow`) while keeping diagnostic context from all relevant targets (`FR-03`, `FR-08`).

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Keep per-plugin `hooks.json` processes | Simple isolation | Spawns 10 to 20 processes on every tool invocation; fails `NFR-01` latency budget | Unacceptable overhead across multi-plugin suites |
| Persistent background hook daemon | Zero Node cold start | Extra long-lived process lifecycle, socket management, and platform pipe differences on Windows | Overkill for stateless stdin/stdout hooks; `litemcp dispatch` already collapses N hooks into 1 process |

## Consequences

- Easier: One hook process per agent event with deterministic strictest-decision merging (`FR-03`).
- Harder: Harnesses must discover the newly generated `_litemcp-dispatcher` directory on reload, and `.litemcp-hooks.json` must remain synchronized with compiled plugins (verified by `T-011`).
