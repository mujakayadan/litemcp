# litemcp delivery plan

## Milestones

| ID | Milestone | Exit criteria | Target date (YYYY-MM-DD) |
| --- | --- | --- | --- |
| M1 | Core compiler and multiplexer baseline | Canonical model, 7 harness adapters, `litemcp hook`, and `--multiplex` dispatcher merged and green on Ubuntu/Windows CI | 2026-12-04 |
| M2 | Diagnostic clarity and stdio-to-HTTP MCP proxy | `cli.ts` respects `severity` and aggregates notices; `litemcp mcp-proxy` + `--stdio-env-proxy` eliminate Antigravity `variables` prompts | 2026-12-05 |
| M3 | Canonical HTTP MCP hub and centralized OAuth 2.1 | `litemcp serve` exposes loopback `/mcp/<name>` with detached `--autostart`; `mcp-proxy` handles upstream `401` browser PKCE + `0600` cache | 2026-12-06 |
| M4 | Workstation observability and hardening | `litemcp doctor` validates bundles, tokens, and `/health`; security/perf/docs checks verified across `pnpm run check && pnpm run build` | 2026-12-07 |

```mermaid
gantt
  title litemcp Delivery Plan
  dateFormat YYYY-MM-DD
  section M1 Baseline
  E-01 Compiler and dispatcher baseline :done, e01, 2026-12-01, 3d
  section M2 Proxy and Diagnostics
  E-02 Diagnostic polish and stdio MCP proxy :e02, 2026-12-04, 2d
  section M3 Hub and OAuth
  E-03 Canonical HTTP hub and OAuth 2.1 :e03, 2026-12-05, 2d
  section M4 Diagnostics and Hardening
  E-04 Doctor command and release hardening :e04, 2026-12-06, 2d
```

## Definition of done

Every task is done when all of these hold, in addition to its own acceptance criteria:

- [ ] Code, tests, and doc changes are merged into `dev` through a reviewed pull request with green `verify` checks on Ubuntu and Windows.
- [ ] Unit tests in `src/**/*.test.ts` cover new behavior, negative/error paths, and edge cases.
- [ ] Zero runtime dependencies added inside `src/`; `devDependencies` remain exact-pinned in `package.json`.
- [ ] No secrets, tokens, or personal/machine-specific paths appear in code, tests, fixtures, compiled manifests, or logs.
- [ ] `ARCHITECTURE.md`, `README.md`, `docs/runbook.md`, and affected ADRs match the current state of the code.

## E-01 Compiler, adapters, and single-process hook multiplexer

Maintain the canonical plugin model, seven target harness adapters, universal hook SDK, and single-process `--multiplex` dispatcher baseline.

### T-001 Canonical plugin model and seven harness adapters

- **Milestone:** M1
- **Depends on:** none
- **Traces:** FR-01, FR-02, NFR-05, ARCHITECTURE.md §5 Containers
- **Estimate:** 3d

Implemented in `src/types.ts`, `src/compiler.ts`, and `src/adapters/*.ts`, covering Cursor, Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, and Copilot readers/writers plus marketplace suite discovery.

**Acceptance criteria**

- [x] `detectPluginHarness`, `readPlugin`, `inspectPlugin`, and `compileSuite` pass tests across all 7 harnesses.
- [x] `pnpm run check && pnpm run build` passes with zero warnings or errors on `ubuntu-latest` and `windows-latest`.

### T-002 Single-process hook bridge and multiplexer

- **Milestone:** M1
- **Depends on:** T-001
- **Traces:** FR-03, NFR-01, ARCHITECTURE.md §7 Runtime flows
- **Estimate:** 2d

Implemented in `src/runtime/hook.ts`, `src/runtime/dispatch.ts`, `src/runtime/normalize.ts`, `src/runtime/serialize.ts`, and `src/adapters/antigravity.ts` (`--multiplex`, `_litemcp-dispatcher`, `.litemcp-hooks.json`).

**Acceptance criteria**

- [x] `litemcp dispatch` evaluates matching targets with bounded concurrency (`default: 4`) and strictest decision precedence (`deny > force_ask > ask > allow`).
- [x] `litemcp compile --to antigravity --multiplex` writes `_litemcp-dispatcher` and omits per-plugin `hooks.json`.

## E-02 Diagnostic polish and stdio-to-HTTP MCP proxy

Eliminate noisy compile warnings and manual token entry across suites by emitting accurate log severities, compiling env-gated HTTP servers to a stdio proxy, and reading credentials silently from `process.env` or `0600` token files.

### T-003 Respect diagnostic severity and aggregate suite variable notices in CLI

- **Milestone:** M2
- **Depends on:** T-001
- **Traces:** FR-08, NFR-04, ARCHITECTURE.md §11 Observability
- **Estimate:** 4h

Update `runCompile` in `src/cli.ts` to route `warning.severity === "info"` to `log.info` instead of `log.warn`, and summarize identical variable/diagnostic notices once across multi-plugin compiles (showing the affected plugin count and plugin names cleanly) instead of repeating N lines. Add tests in `src/cli.test.ts`.

**Acceptance criteria**

- [ ] `info` diagnostics log via `log.info`; only `warn`/`error` diagnostics emit `log.warn` or `log.error`.
- [ ] Repeated identical diagnostics across a compiled suite emit a single aggregated summary line with plugin list.
- [ ] CLI test verifies both `--json` raw array preservation and aggregated text stderr output.

### T-004 Implement stdio-to-Streamable-HTTP MCP proxy (`litemcp mcp-proxy`)

- **Milestone:** M2
- **Depends on:** T-001
- **Traces:** FR-04, NFR-02, NFR-04, ARCHITECTURE.md §9 Interfaces
- **Estimate:** 1d

Create `src/runtime/proxy.ts` exporting `createMcpProxyServer` / `runMcpProxyCli` and wire `litemcp mcp-proxy` in `src/cli.ts`. Read newline-delimited JSON-RPC from stdin, POST to `--url`, handle `200` JSON responses and `202` empty notification acks (plus optional SSE `text/event-stream` responses cleanly), write JSON-RPC lines to stdout, and map transport/auth errors to valid JSON-RPC error objects.

**Acceptance criteria**

- [ ] Handles `initialize`, request/response IDs, batch arrays, and notifications cleanly over stdio without interleaving non-JSON diagnostics on stdout.
- [ ] Supports `--header <k=v>` and `--header-env <Header=Prefix:VAR>` / `--token-env <ENV>` without logging credential values.
- [ ] In-process HTTP server tests in `src/runtime/proxy.test.ts` verify request forwarding, notification `202` handling, and error formatting.

### T-005 Resolve local token files silently and wire `--stdio-env-proxy` in Antigravity compiler

- **Milestone:** M2
- **Depends on:** T-003, T-004
- **Traces:** FR-04, FR-05, NFR-03, NFR-04, ARCHITECTURE.md §6 Deployment
- **Estimate:** 1d

Extend `src/runtime/proxy.ts` to resolve `--token-file <path>` (with `~/` home expansion and fallback candidates) after `--token-env <ENV>`, and add `stdioEnvProxy` / `--stdio-env-proxy` + `--token-file` support in `CompileOptions`, `src/cli.ts`, and `src/adapters/antigravity.ts` (`convertMcpServerForAntigravity`). When enabled, remote HTTP servers referencing `${env:X}` or `${X}` compile to a stdio `command` invoking `litemcp mcp-proxy` with `--url`, `--token-env`, and optional `--token-file`, omitting `url`, `headers`, and `variables`.

**Acceptance criteria**

- [ ] `convertMcpServerForAntigravity` rewrites env-gated remote servers to `litemcp mcp-proxy` when `stdioEnvProxy: true`, producing zero `variables` entries and zero disabled-plugin warnings.
- [ ] Compiled `mcp_config.json` contains no secret values and no `${...}` variable placeholders for rewritten servers.
- [ ] Token-file resolution expands `~/`, trims whitespace cleanly, and never prints secrets in debug/error messages.

## E-03 Canonical HTTP MCP hub and centralized OAuth 2.1

Run one shared local Streamable HTTP MCP hub with detached auto-start on demand, plus centralized OAuth 2.1 PKCE browser login cached once across all coding harnesses.

### T-006 Implement loopback token/OAuth cache store with `0600` file permissions

- **Milestone:** M3
- **Depends on:** T-004
- **Traces:** FR-06, NFR-04, ARCHITECTURE.md §8 Data
- **Estimate:** 4h

Create `src/runtime/oauth.ts` (or store helper) managing `$XDG_CONFIG_HOME/litemcp/oauth-cache.json` / `~/.litemcp/oauth-cache.json` with parent dir mode `0700` and file mode `0600`. Key cached records by normalized resource origin (`accessToken`, `refreshToken`, `expiresAtMs`, `tokenEndpoint`, `clientId`), support atomic replacement and corruption recovery without throwing unhandled errors.

**Acceptance criteria**

- [ ] Reads, saves, refreshes, and deletes cached tokens keyed by normalized resource URL.
- [ ] Enforces `0600` permissions on POSIX and handles missing directories safely on Windows.
- [ ] Unit tests verify corruption tolerance and expiration detection with margin.

### T-007 Implement centralized OAuth 2.1 PKCE browser flow on upstream HTTP `401`

- **Milestone:** M3
- **Depends on:** T-006
- **Traces:** FR-06, NFR-04, ARCHITECTURE.md §7 Runtime flows
- **Estimate:** 2d

Extend `src/runtime/oauth.ts` and wire `--oauth`, `--oauth-client-id`, and `--oauth-timeout-ms` into `src/runtime/proxy.ts`. On upstream `401` (when `--oauth` is set or `WWW-Authenticate` advertises Bearer metadata), discover RFC 9728 Protected Resource Metadata and RFC 8414 Authorization Server Metadata, register dynamically if no `--oauth-client-id` is given, spin up a `127.0.0.1` ephemeral callback listener with CSRF `state` and PKCE `S256`, launch system browser (`cmd /c start`, `open`, `xdg-open`, printing URL fallback to stderr), exchange code for tokens, persist to the `0600` cache, and replay the MCP request. Automatically refresh tokens using `refresh_token` before prompting again.

**Acceptance criteria**

- [ ] Single browser consent stores tokens in cache and authenticates subsequent `litemcp mcp-proxy` calls from any harness without re-prompting.
- [ ] Refresh token flow exchanges expired access tokens transparently before falling back to browser login.
- [ ] Enforces `127.0.0.1` loopback bind, strict `state` validation, single-use listener teardown, and clean timeout if no interactive browser completes login.
- [ ] Integration tests in `src/runtime/proxy.test.ts` exercise full OAuth 2.1 PKCE metadata + token exchange + refresh against an in-process mock auth server.

### T-008 Implement canonical loopback Streamable HTTP MCP hub (`litemcp serve`)

- **Milestone:** M3
- **Depends on:** T-004
- **Traces:** FR-07, NFR-02, NFR-04, ARCHITECTURE.md §5 Containers
- **Estimate:** 2d

Create `src/runtime/serve.ts` exporting `createServeHub` and `runServeCli`, plus wire `litemcp serve` in `src/cli.ts`. Bind strictly to `127.0.0.1` (default port `47821`), enforce `Host` (`127.0.0.1:<port>`, `localhost:<port>`) and block `Origin: http*` requests (`403`), authenticate `POST` via `timingSafeEqual` against `Bearer <token>` (generated and saved `0600` if missing when `--token-file` is set), expose `/health`, `/shutdown`, and `/mcp/<name>` routing JSON-RPC single and batch requests to managed persistent stdio child MCP processes (serialized cleanly per child request/response ID).

**Acceptance criteria**

- [ ] Spawns configured backend stdio MCP servers once lazily or eagerly and keeps them warm across concurrent harness clients.
- [ ] Enforces `Host`, `Origin`, method (`POST` on `/mcp/<name>`), body size limit, and `timingSafeEqual` Bearer token verification.
- [ ] Tests in `src/runtime/serve.test.ts` verify `/health`, `401` rejection, `403` DNS-rebinding/Origin rejection, JSON-RPC routing, batching, and `/shutdown`.

### T-009 Add detached daemon auto-start (`--autostart`) to `mcp-proxy`

- **Milestone:** M3
- **Depends on:** T-005, T-008
- **Traces:** FR-07, ARCHITECTURE.md §13 Resilience and disaster recovery
- **Estimate:** 1d

Extend `src/runtime/proxy.ts` with `--autostart <cmd>`, `--autostart-b64 <b64>`, `--health-url <url>`, and `--startup-timeout-ms <ms>`. When connecting to the local HTTP hub encounters `ECONNREFUSED` (or unhealthy probe), spawn the hub detached (`detached: true`, `stdio: "ignore"`, `unref()`), poll `/health` until `200 OK` within timeout, avoid duplicate concurrent launches in-process, and retry the JSON-RPC call.

**Acceptance criteria**

- [ ] Automatically starts an unstarted local hub on first tool call and delivers the initial JSON-RPC request without user intervention.
- [ ] Fails cleanly with a structured JSON-RPC error if the spawned daemon does not pass `/health` before timeout.

## E-04 Workstation doctor and hardening

Provide single-command verification for compiled bundles and HTTP hubs, plus full security, performance, docs, and cross-platform CI verification.

### T-010 Implement `litemcp doctor` diagnostic command

- **Milestone:** M4
- **Depends on:** T-003, T-005, T-008
- **Traces:** FR-09, NFR-05, ARCHITECTURE.md §9 Interfaces
- **Estimate:** 1d

Create `src/doctor.ts` and register `litemcp doctor [--dir <compiled-dir>] [--probe-url <url>] [--json]` in `src/cli.ts`. Validate Node.js version, compiled `plugin.json` and `mcp_config.json` syntax, Antigravity `variables` count (highlighting plugins that will start disabled), `.litemcp-hooks.json` target command/script existence, referenced `--token-file` / env var availability (without printing token contents), and optional HTTP `/health` probe reachability.

**Acceptance criteria**

- [ ] Reports structured pass/warn/fail checks in both human-readable text and `--json` mode.
- [ ] Flags missing dispatcher target scripts, malformed JSON manifests, disabled-by-variables plugins, and unreachable hub `/health` URLs with actionable remediation hints.
- [ ] Covered by `src/doctor.test.ts`.

### T-011 Update documentation, runbook, and examples for current CLI capabilities

- **Milestone:** M4
- **Depends on:** T-003, T-005, T-007, T-008, T-010
- **Traces:** NFR-05, ARCHITECTURE.md §14 Environments and delivery
- **Estimate:** 4h

Wait-free sync of `README.md`, `ARCHITECTURE.md`, `docs/runbook.md`, and `src/cli.ts` usage text so every flag (`--stdio-env-proxy`, `--token-file`, `mcp-proxy`, `serve`, `doctor`) and exported API matches tested implementation cleanly with current-state prose.

**Acceptance criteria**

- [ ] `README.md`, `ARCHITECTURE.md`, `docs/runbook.md`, and `litemcp --help` document every implemented subcommand and flag accurately.
- [ ] Zero stale flag names, broken relative links, or `architecture_check` errors remain.

### T-012 Verify security, performance, and cross-platform CI check suite

- **Milestone:** M4
- **Depends on:** T-007, T-008, T-009, T-010, T-011
- **Traces:** NFR-01, NFR-02, NFR-03, NFR-04, NFR-05, ARCHITECTURE.md §10 Security
- **Estimate:** 4h

Run full security review (loopback Host/Origin checks, `0600` permissions, zero secret emission), performance review (bounded dispatch worker pool, single-process hub reuse), `pnpm run check`, `pnpm run build`, and `architecture_check` before merging final PRs to `dev`.

**Acceptance criteria**

- [ ] `pnpm run check` and `pnpm run build` succeed cleanly after all edits.
- [ ] `architecture_check` reports zero errors; all `mermaid_preview` diagrams render without syntax errors.
