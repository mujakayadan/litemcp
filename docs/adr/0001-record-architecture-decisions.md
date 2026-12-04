# 0001. Record architecture decisions

## Status

Accepted

## Context

`litemcp` compiles plugins, MCP server definitions, rules, skills, subagents, and runtime hooks across seven AI coding harnesses (`cursor`, `antigravity`, `claude-code`, `codex`, `gemini-cli`, `opencode`, `copilot`). Significant design choices span CLI compilation contracts, runtime IPC boundaries, security controls, and cross-harness fidelity. Without a dedicated record, constraints behind transport, dependency, and schema tradeoffs would be lost or repeatedly revisited.

## Decision

Record significant architectural decisions as Markdown files under `docs/adr/NNNN-<decision>.md` following `ARCHITECTURE.md` §17 and link every ADR from the decisions table in `ARCHITECTURE.md`. Update an ADR in place when the active decision changes, and delete it if the subsystem is removed.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Document decisions only inside `README.md` | Single file to browse | Crowds user docs and lacks alternatives/consequences structure | Does not enforce systematic tradeoff comparison |
| Track decisions in commit messages and PR descriptions only | Zero extra files | Hard to query active invariants or verify with automated checks | Fails `architecture_check` and scatters current state across history |

## Consequences

- Every major architectural boundary has explicit context, alternatives, and task links (`T-001` through `T-015`).
- Automated validation (`architecture_check`) verifies ADR formatting, naming, and links on every architecture change.
