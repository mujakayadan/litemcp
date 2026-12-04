# 0004. Canonical HTTP MCP hub and stdio-to-HTTP proxy

## Status

Accepted

## Context

Harnesses treat remote Streamable HTTP MCP headers and environment variables inconsistently (`README.md`). Cursor (`${env:TOKEN}`), Codex (`bearer_token_env_var`), and OpenCode (`{env:TOKEN}`) expand environment variables natively, while Antigravity plugin `mcp_config.json` requires declaring `${TOKEN}` in `variables`, starting every plugin disabled until the user manually fills the UI form across every plugin in a suite (`FR-04`, `FR-05`, `NFR-03`). Meanwhile, spawning N independent stdio MCP servers per harness wastes memory and duplicates upstream sessions (`NFR-02`).

## Decision

Adopt a hub-and-bridge runtime topology:
1. Run one canonical Streamable HTTP MCP hub (`litemcp serve`) bound strictly to `127.0.0.1` (`Host` validation, `Origin` browser-request rejection, and constant-time Bearer verification via `timingSafeEqual`), multiplexing upstream stdio or handler-backed MCP servers under `/mcp/<server>` plus `/health` and `/shutdown` (`FR-05`, `FR-07`, `NFR-02`).
2. Provide `litemcp mcp-proxy` bridging stdio newline-delimited JSON-RPC from any harness to Streamable HTTP, supporting auto-start on `/health` refusal (`--autostart`, `--health-url`) and automatic local token resolution (`FR-04`, `FR-06`).
3. Add `--stdio-env-proxy` to `litemcp compile` (starting with Antigravity) to rewrite remote HTTP servers that reference environment variables into stdio `litemcp mcp-proxy` entries so no `variables` are declared and plugins start enabled by default (`NFR-03`).

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Require users to paste `OPS_MCP_TOKEN` into every Antigravity plugin UI | Zero runtime changes | Poor UX across suites (N manual form entries), starts every plugin disabled | Violates `NFR-03` zero-click plugin activation |
| Trigger a browser login popup for localhost IPC tokens | Visual confirmation | Breaks SSH/headless flows, cannot inject dynamic tokens into static Antigravity `mcp_config.json` without `variables` | Solves the wrong trust boundary; browser auth belongs to OAuth 2.1 (`ADR-0005`) |
| Write literal secret tokens into compiled `mcp_config.json` | Simple config generation | Exposes bearer secrets on disk in generated artifacts | Violates `NFR-04` and secure-by-default secret hygiene |

## Consequences

- Easier: Warm shared backend processes across all 7 harnesses simultaneously; zero-secret plugin configs on disk; automatic plugin enablement (`T-004`, `T-005`, `T-008`, `T-009`).
- Harder: Adds Streamable HTTP server/proxy lifecycle management (`litemcp serve`, `/health` auto-start probe) and requires `litemcp doctor` (`T-011`) to diagnose runtime connectivity clearly.
