# 0002. Zero runtime dependencies in src

## Status

Accepted

## Context

`litemcp` hooks (`litemcp hook`, `litemcp dispatch`) run synchronously in the critical path of agent tool invocations (`PreToolUse`, `PostToolUse`, `Stop`), and `litemcp mcp-proxy` runs inside harness subprocesses. Third-party dependency trees inflate startup latency, add supply-chain attack surface, and complicate `--runtime copy` or standalone bundling (`FR-02`, `FR-04`, `NFR-01`).

## Decision

Restrict all code under `src/` to Node.js built-in modules only (`>= 24`), executed directly as erasable TypeScript (`node ./src/cli.ts`) or compiled via `tsc` to `dist/`. Pin all `devDependencies` (`@biomejs/biome`, `@types/node`, `typescript`, `vitest`) to exact versions in `package.json`.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Use third-party YAML, CLI, and MCP SDK packages (`commander`, `zod`, `@modelcontextprotocol/sdk`) | Faster initial scaffolding for complex schemas | Adds cold-start module resolution latency, lockfile supply-chain surface, and bundler friction | Violates repository convention in `AGENTS.md` and degrades hook latency (`NFR-01`) |
| Ship a compiled binary (pkg / Bun single-file executable) | Single binary download | Large binary size (~50 MB+), platform-specific CI signing/release complexity | Node.js `>= 24` runs `.ts` natively on all target machines |

## Consequences

- Easier: Fast cold startup, zero production CVEs from transitive npm packages, direct TypeScript execution with Node 24.
- Harder: TOML/YAML frontmatter parsing, CLI flag parsing, Streamable HTTP framing, and OAuth 2.1 PKCE must be implemented cleanly in small built-in Node modules (`T-001` through `T-010`).
