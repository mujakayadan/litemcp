# 0007. Unified in-process and stdio loopback HTTP MCP hub (`litemcp serve`)

## Status

Proposed

## Context

Previously, `cursor-ops-plugins` shipped its own suite-specific HTTP server (`scripts/serve.ts`) hosting every provider's read tier in one Node.js process on `127.0.0.1:47821`, while `litemcp serve` (`ADR-0004`) independently implemented the same loopback security model (`127.0.0.1` bind, `Host`/`Origin` checks, constant-time Bearer token auth, `/health`, `/shutdown`) for generic `command` stdio servers. Running both creates port `47821` collisions and duplicates HTTP server lifecycle code across both repositories (`FR-07`, `FR-12`).

In addition, spawning 18+ separate child stdio processes for read-only suite providers inside `litemcp serve` wastes memory and startup latency compared to loading read handlers in-process, while write-tier MCP tools must stay per-harness on local `stdio` so they remain gated behind each harness's `beforeMcp` / `PreToolUse` approval and audit hooks (`NFR-04`).

## Decision

Consolidate all shared loopback HTTP MCP serving onto `litemcp serve` by adding declarative in-process suite handler support alongside managed stdio backends:

1. **Suite hub module contract:** `.litemcp/suite.json` may declare `hub: { entry: "<relative-path>" }`. That module exports an async factory returning `Record<string, RpcHandler>` (for `tickit`, mapping each provider's `read` tier to `/mcp/<provider>`, e.g. `/mcp/github`, `/mcp/vercel`).
2. **Unified mounting in `litemcp serve`:** `loadServeHandlersAndBackends` mounts in-process `hub.entry` routes first and any configured standalone stdio `command` backends second inside one `createServeHub` HTTP server on `127.0.0.1:<port>` (`DEFAULT_SERVE_PORT = 47821`).
3. **Clean removal of duplicate server:** `tickit` removes its standalone `scripts/serve.ts` HTTP server implementation and delegates hub hosting, detached startup, and `/health` probing solely to `litemcp serve` and `litemcp mcp-proxy --autostart`.
4. **Tier boundary preserved:** Only `read`-tier endpoints mount on `litemcp serve`; `write` and `privileged` tools remain `command` stdio servers per open harness behind `beforeMcp` hooks.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Keep both `ops serve` and `litemcp serve` | Zero changes to existing `scripts/serve.ts` | Two servers contend for port `47821`, duplicate HTTP security logic, and confuse users across harnesses | Violates single source of truth and `FR-12` consolidation |
| Run every read-tier suite plugin as a separate child stdio process under `litemcp serve` | Zero module-loader API needed | Spawns 18+ persistent Node.js processes (`~35 MB` each) instead of 1 shared process | Wastes >500 MB RAM for read tools already expressible in-process |
| Move write-tier MCP tools onto HTTP `127.0.0.1:47821` as well | Eliminates all stdio MCP processes | Allows any local client holding the loopback bearer token to bypass harness `beforeMcp` approval prompts | Weakens least-privilege defense in depth (`NFR-04`) |

## Consequences

- Easier: One HTTP server process (`litemcp serve`) serves all shared suite read endpoints plus optional third-party stdio MCPs across all 7 harnesses, with cross-harness `--autostart` (`T-015`, `T-016`).
- Harder: `litemcp serve` must dynamically import local TypeScript/JS hub entry modules cleanly under Node `>= 24` and validate route name collisions (`T-015`).
