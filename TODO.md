# litemcp delivery plan

## Milestones

| ID | Milestone | Exit criteria | Target date (YYYY-MM-DD) |
| --- | --- | --- | --- |
| M1 | Core compiler and multiplexer baseline | Canonical model, 7 harness adapters, `litemcp hook`, and `--multiplex` dispatcher merged and green on Ubuntu/Windows CI | 2026-12-04 |
| M2 | Diagnostic clarity and stdio-to-HTTP MCP proxy | `cli.ts` respects `severity` and aggregates notices; `litemcp mcp-proxy` + `--stdio-env-proxy` eliminate Antigravity `variables` prompts | 2026-12-05 |
| M3 | Canonical HTTP MCP hub and centralized OAuth 2.1 | `litemcp serve` exposes loopback `/mcp/<name>` with detached `--autostart`; `mcp-proxy` handles upstream `401` browser PKCE + `0600` cache | 2026-12-06 |
| M4 | Workstation observability and hardening | `litemcp doctor` validates bundles, tokens, and `/health`; security/perf/docs checks verified across `pnpm run check && pnpm run build` | 2026-12-07 |
| M5 | Canonical on-disk format and hook runtime | `.litemcp/suite.json` + `.litemcp/plugin.json` reader/writer, `canonical` source/target, and `--from canonical` hook pass-through pass CI | 2026-12-10 |
| M6 | Unified hub module and Cursor suite target | `litemcp serve` hosts `hub.entry` read handlers in-process; `--to cursor` compiles full canonical suites cleanly without external `ops serve` | 2026-12-12 |
| M7 | Standalone repository hooks and built-in guards | `litemcp hooks init|install|uninstall|list|test`, 5 in-process built-in guards, and non-destructive 5-harness merge/uninstall pass CI | 2026-12-14 |
| M8 | Decentralized package registry and DAG lockfile | `litemcp.json`, `litemcp.lock`, flat DAG solver, `~/.litemcp/store`, `add|remove|install|graph|audit|publish-index`, and permission escalation audit pass CI | 2026-12-14 |
| M9 | Two-tier MoE Decision Router and lazy schema loading | `src/router/`, `POST /route`, fixed 3-tool `/mcp/_router`, `litemcp route`, and ADR-0010 pass CI | 2026-12-15 |

```mermaid
gantt
  title litemcp Delivery Plan
  dateFormat YYYY-MM-DD
  section M1 Baseline
  E-01 Compiler and dispatcher baseline :done, e01, 2026-12-01, 3d
  section M2 Proxy and Diagnostics
  E-02 Diagnostic polish and stdio MCP proxy :done, e02, 2026-12-04, 2d
  section M3 Hub and OAuth
  E-03 Canonical HTTP hub and OAuth 2.1 :done, e03, 2026-12-05, 2d
  section M4 Diagnostics and Hardening
  E-04 Doctor command and release hardening :done, e04, 2026-12-06, 2d
  section M5 Canonical Format
  E-05 Canonical .litemcp format and hooks :done, e05, 2026-12-08, 3d
  section M6 Unified Hub and Cursor
  E-06 Unified serve hub and Cursor suite :done, e06, 2026-12-10, 3d
  section M7 Standalone Repo Hooks
  E-07 Standalone repo hooks and built-ins :done, e07, 2026-12-10, 2d
  section M8 Decentralized Registry
  E-08 Decentralized package registry and DAG lockfile :done, e08, 2026-12-10, 2d
  section M9 MoE Decision Router
  E-09 Two-tier MoE Decision Router and lazy schema loading :done, e09, 2026-12-10, 2d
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

- [x] `info` diagnostics log via `log.info`; only `warn`/`error` diagnostics emit `log.warn` or `log.error`.
- [x] Repeated identical diagnostics across a compiled suite emit a single aggregated summary line with plugin list.
- [x] CLI test verifies both `--json` raw array preservation and aggregated text stderr output.

### T-004 Implement stdio-to-Streamable-HTTP MCP proxy (`litemcp mcp-proxy`)

- **Milestone:** M2
- **Depends on:** T-001
- **Traces:** FR-04, NFR-02, NFR-04, ARCHITECTURE.md §9 Interfaces
- **Estimate:** 1d

Create `src/runtime/proxy.ts` exporting `createMcpProxyServer` / `runMcpProxyCli` and wire `litemcp mcp-proxy` in `src/cli.ts`. Read newline-delimited JSON-RPC from stdin, POST to `--url`, handle `200` JSON responses and `202` empty notification acks (plus optional SSE `text/event-stream` responses cleanly), write JSON-RPC lines to stdout, and map transport/auth errors to valid JSON-RPC error objects.

**Acceptance criteria**

- [x] Handles `initialize`, request/response IDs, batch arrays, and notifications cleanly over stdio without interleaving non-JSON diagnostics on stdout.
- [x] Supports `--header <Name=Val>` and `--header-env <Name=ENV>` / `--token-env <ENV>` without logging credential values.
- [x] In-process HTTP server tests in `src/runtime/proxy.test.ts` verify request forwarding, notification `202` handling, and error formatting.

### T-005 Resolve local token files silently and wire `--stdio-env-proxy` in Antigravity compiler

- **Milestone:** M2
- **Depends on:** T-003, T-004
- **Traces:** FR-04, FR-05, NFR-03, NFR-04, ARCHITECTURE.md §6 Deployment
- **Estimate:** 1d

Extend `src/runtime/proxy.ts` to resolve `--token-file <path>` (with `~/` home expansion and fallback candidates) after `--token-env <ENV>`, and add `stdioEnvProxy` / `--stdio-env-proxy` + `--token-file` support in `CompileOptions`, `src/cli.ts`, and `src/adapters/antigravity.ts` (`convertMcpServerForAntigravity`). When enabled, remote HTTP servers referencing `${env:X}` or `${X}` compile to a stdio `command` invoking `litemcp mcp-proxy` with `--url`, `--token-env`, and optional `--token-file`, omitting `url`, `headers`, and `variables`.

**Acceptance criteria**

- [x] `convertMcpServerForAntigravity` rewrites env-gated remote servers to `litemcp mcp-proxy` when `stdioEnvProxy: true`, producing zero `variables` entries and zero disabled-plugin warnings.
- [x] Compiled `mcp_config.json` contains no secret values and no `${...}` variable placeholders for rewritten servers.
- [x] Token-file resolution expands `~/`, trims whitespace cleanly, and never prints secrets in debug/error messages.

## E-03 Canonical HTTP MCP hub and centralized OAuth 2.1

Run one shared local Streamable HTTP MCP hub with detached auto-start on demand, plus centralized OAuth 2.1 PKCE browser login cached once across all coding harnesses.

### T-006 Implement loopback token/OAuth cache store with `0600` file permissions

- **Milestone:** M3
- **Depends on:** T-004
- **Traces:** FR-06, NFR-04, ARCHITECTURE.md §8 Data
- **Estimate:** 4h

Create `src/runtime/oauth.ts` (or store helper) managing `$XDG_CONFIG_HOME/litemcp/oauth-cache.json` / `~/.litemcp/oauth-cache.json` with parent dir mode `0700` and file mode `0600`. Key cached records by normalized resource origin (`accessToken`, `refreshToken`, `expiresAtMs`, `tokenEndpoint`, `clientId`), support atomic replacement and corruption recovery without throwing unhandled errors.

**Acceptance criteria**

- [x] Reads, saves, refreshes, and deletes cached tokens keyed by normalized resource URL.
- [x] Enforces `0600` permissions on POSIX and handles missing directories safely on Windows.
- [x] Unit tests verify corruption tolerance and expiration detection with margin.

### T-007 Implement centralized OAuth 2.1 PKCE browser flow on upstream HTTP `401`

- **Milestone:** M3
- **Depends on:** T-006
- **Traces:** FR-06, NFR-04, ARCHITECTURE.md §7 Runtime flows
- **Estimate:** 2d

Extend `src/runtime/oauth.ts` and wire `--oauth`, `--oauth-client-id`, and `--oauth-timeout-ms` into `src/runtime/proxy.ts`. On upstream `401` (when `--oauth` is set or `WWW-Authenticate` advertises Bearer metadata), discover RFC 9728 Protected Resource Metadata and RFC 8414 Authorization Server Metadata, register dynamically if no `--oauth-client-id` is given, spin up a `127.0.0.1` ephemeral callback listener with CSRF `state` and PKCE `S256`, launch system browser (`cmd /c start`, `open`, `xdg-open`, printing URL fallback to stderr), exchange code for tokens, persist to the `0600` cache, and replay the MCP request. Automatically refresh tokens using `refresh_token` before prompting again.

**Acceptance criteria**

- [x] Single browser consent stores tokens in cache and authenticates subsequent `litemcp mcp-proxy` calls from any harness without re-prompting.
- [x] Refresh token flow exchanges expired access tokens transparently before falling back to browser login.
- [x] Enforces `127.0.0.1` loopback bind, strict `state` validation, single-use listener teardown, and clean timeout if no interactive browser completes login.
- [x] Integration tests in `src/runtime/proxy.test.ts` exercise full OAuth 2.1 PKCE metadata + token exchange + refresh against an in-process mock auth server.

### T-008 Implement canonical loopback Streamable HTTP MCP hub (`litemcp serve`)

- **Milestone:** M3
- **Depends on:** T-004
- **Traces:** FR-07, NFR-02, NFR-04, ARCHITECTURE.md §5 Containers
- **Estimate:** 2d

Create `src/runtime/serve.ts` exporting `createServeHub` and `runServeCli`, plus wire `litemcp serve` in `src/cli.ts`. Bind strictly to `127.0.0.1` (default port `47821`), enforce `Host` (`127.0.0.1:<port>`, `localhost:<port>`) and block `Origin: http*` requests (`403`), authenticate `POST` via `timingSafeEqual` against `Bearer <token>` (generated and saved `0600` if missing when `--token-file` is set), expose `/health`, `/shutdown`, and `/mcp/<name>` routing JSON-RPC single and batch requests to managed persistent stdio child MCP processes (serialized cleanly per child request/response ID).

**Acceptance criteria**

- [x] Spawns configured backend stdio MCP servers once lazily or eagerly and keeps them warm across concurrent harness clients.
- [x] Enforces `Host`, `Origin`, method (`POST` on `/mcp/<name>`), body size limit, and `timingSafeEqual` Bearer token verification.
- [x] Tests in `src/runtime/serve.test.ts` verify `/health`, `401` rejection, `403` DNS-rebinding/Origin rejection, JSON-RPC routing, batching, and `/shutdown`.

### T-009 Add detached daemon auto-start (`--autostart`) to `mcp-proxy`

- **Milestone:** M3
- **Depends on:** T-005, T-008
- **Traces:** FR-07, ARCHITECTURE.md §13 Resilience and disaster recovery
- **Estimate:** 1d

Extend `src/runtime/proxy.ts` with `--autostart <cmd>`, `--autostart-b64 <b64>`, `--health-url <url>`, and `--startup-timeout-ms <ms>`. When connecting to the local HTTP hub encounters `ECONNREFUSED` (or unhealthy probe), spawn the hub detached (`detached: true`, `stdio: "ignore"`, `unref()`), poll `/health` until `200 OK` within timeout, avoid duplicate concurrent launches in-process, and retry the JSON-RPC call.

**Acceptance criteria**

- [x] Automatically starts an unstarted local hub on first tool call and delivers the initial JSON-RPC request without user intervention.
- [x] Fails cleanly with a structured JSON-RPC error if the spawned daemon does not pass `/health` before timeout.

## E-04 Workstation doctor and hardening

Provide single-command verification for compiled bundles and HTTP hubs, plus full security, performance, docs, and cross-platform CI verification.

### T-010 Implement `litemcp doctor` diagnostic command

- **Milestone:** M4
- **Depends on:** T-003, T-005, T-008
- **Traces:** FR-09, NFR-05, ARCHITECTURE.md §9 Interfaces
- **Estimate:** 1d

Create `src/doctor.ts` and register `litemcp doctor [--dir <compiled-dir>] [--probe-url <url>] [--json]` in `src/cli.ts`. Validate Node.js version, compiled `plugin.json` and `mcp_config.json` syntax, Antigravity `variables` count (highlighting plugins that will start disabled), `.litemcp-hooks.json` target command/script existence, referenced `--token-file` / env var availability (without printing token contents), and optional HTTP `/health` probe reachability.

**Acceptance criteria**

- [x] Reports structured pass/warn/fail checks in both human-readable text and `--json` mode.
- [x] Flags missing dispatcher target scripts, malformed JSON manifests, disabled-by-variables plugins, and unreachable hub `/health` URLs with actionable remediation hints.
- [x] Covered by `src/doctor.test.ts`.

### T-011 Update documentation, runbook, and examples for current CLI capabilities

- **Milestone:** M4
- **Depends on:** T-003, T-005, T-007, T-008, T-010
- **Traces:** NFR-05, ARCHITECTURE.md §14 Environments and delivery
- **Estimate:** 4h

Wait-free sync of `README.md`, `ARCHITECTURE.md`, `docs/runbook.md`, and `src/cli.ts` usage text so every flag (`--stdio-env-proxy`, `--token-file`, `mcp-proxy`, `serve`, `doctor`) and exported API matches tested implementation cleanly with current-state prose.

**Acceptance criteria**

- [x] `README.md`, `ARCHITECTURE.md`, `docs/runbook.md`, and `litemcp --help` document every implemented subcommand and flag accurately.
- [x] Zero stale flag names, broken relative links, or `architecture_check` errors remain.

### T-012 Verify security, performance, and cross-platform CI check suite

- **Milestone:** M4
- **Depends on:** T-007, T-008, T-009, T-010, T-011
- **Traces:** NFR-01, NFR-02, NFR-03, NFR-04, NFR-05, ARCHITECTURE.md §10 Security
- **Estimate:** 4h

Run full security review (loopback Host/Origin checks, `0600` permissions, zero secret emission), performance review (bounded dispatch worker pool, single-process hub reuse), `pnpm run check`, `pnpm run build`, and `architecture_check` before merging final PRs to `dev`.

**Acceptance criteria**

- [x] `pnpm run check` and `pnpm run build` succeed cleanly after all edits.
- [x] `architecture_check` reports zero errors; all `mermaid_preview` diagrams render without syntax errors.

## E-05 On-disk canonical format and hook runtime

Make `.litemcp/suite.json` and `.litemcp/plugin.json` first-class source and target formats in `litemcp` so `tickit` and other canonical suites author once with zero Cursor dialect coupling.

### T-013 Implement `.litemcp/` canonical adapter (`src/adapters/canonical.ts`)

- **Issue:** #19
- **Milestone:** M5
- **Depends on:** T-001
- **Traces:** FR-10, ARCHITECTURE.md §5 Containers, ADR-0006
- **Estimate:** 2d

Create `src/adapters/canonical.ts` implementing `isCanonicalPluginDir`, `discoverCanonicalSuitePlugins`, `readCanonicalPlugin`, and `compileToCanonical`. Parse `.litemcp/suite.json` (`plugins`, optional `hub`) and `.litemcp/plugin.json`, resolve canonical `${PLUGIN_ROOT}` and `${env:VAR}` placeholders, read canonical `hooks/hooks.json` keyed by `CanonicalHookEvent`, and read `rules/*.md` (`trigger`, `globs`, `description`). Prioritize `.litemcp/plugin.json` before all harness formats in `detectPluginHarness` and `.litemcp/suite.json` before `.cursor-plugin/marketplace.json` in `discoverPlugins`. Include `"canonical"` in CLI `--to` / `--from` and `SourceHarness` types.

**Acceptance criteria**

- [x] `litemcp inspect` and `litemcp compile` discover `.litemcp/suite.json` suites and `.litemcp/plugin.json` plugins deterministically with zero Antigravity `plugin.json` collisions.
- [x] Round-trip and cross-compile tests in `src/adapters/adapters.test.ts` verify canonical -> Antigravity, Cursor, Claude Code, Codex, Gemini CLI, OpenCode, and Copilot output.

### T-014 Support `--from canonical` in `litemcp hook` and `litemcp dispatch`

- **Issue:** #20
- **Milestone:** M5
- **Depends on:** T-002, T-013
- **Traces:** FR-11, ARCHITECTURE.md §7 Runtime flows, ADR-0006
- **Estimate:** 1d

Update `src/runtime/normalize.ts`, `src/runtime/serialize.ts`, `src/runtime/hook.ts`, and `src/runtime/dispatch.ts` to support `"canonical"` as a source hook dialect cleanly alongside `"cursor"` without breaking existing compiled harnesses. Canonical child hook scripts receive normalized `CanonicalHookInput` on stdin and return `CanonicalHookResult` JSON on stdout directly, with strict `deny > force_ask > ask > allow` merging and `failClosed` handling across every target harness.

**Acceptance criteria**

- [x] `litemcp hook --from canonical --to antigravity` (and `cursor`, `claude-code`, `gemini-cli`) preserves matcher filters, `agentMessage`/`userMessage`, `stop` continuation loops, and `failClosed` denials.
- [x] Multiplexed `.litemcp-hooks.json` dispatchers execute canonical-source hooks identically on Windows and Linux in `src/runtime/dispatch.test.ts`.

## E-06 Unified HTTP hub (`litemcp serve`) and Cursor suite parity

Consolidate `ops serve` functionality into `litemcp serve` via in-process suite hub modules and provide complete `--to cursor` suite compilation so Cursor no longer needs bespoke loaders.

### T-015 Support in-process `hub.entry` route mounting in `litemcp serve`

- **Issue:** #21
- **Milestone:** M6
- **Depends on:** T-008, T-013
- **Traces:** FR-12, NFR-02, ARCHITECTURE.md §5 Containers, ADR-0007
- **Estimate:** 2d

Extend `.litemcp/suite.json` parsing and `src/runtime/serve.ts` (`loadServeBackends` / `runServeCli`) to load an optional `hub.entry` TypeScript/JS module resolved strictly within the suite root. Mounted handlers expose `Record<string, RpcHandler>` under `/mcp/<name>` inside `createServeHub`, sharing the single loopback HTTP listener, `Host`/`Origin` DNS-rebinding guards, `timingSafeEqual` Bearer token auth, `/health`, and `/shutdown` alongside any standalone stdio `command` backends. Reject path-traversal entries and duplicate route registrations cleanly.

**Acceptance criteria**

- [x] `litemcp serve --config <suite>` serves both in-process `hub.entry` handlers and standalone stdio backends in one HTTP process on `127.0.0.1:47821`.
- [x] Integration and security tests in `src/runtime/serve.test.ts` verify route collision rejection, path boundary validation inside suite root, and shared `/health` metadata.

### T-016 Enable first-class `--to cursor` suite compilation and cross-harness `--autostart`

- **Issue:** #22
- **Milestone:** M6
- **Depends on:** T-013, T-015
- **Traces:** FR-13, NFR-03, ARCHITECTURE.md §6 Deployment, ADR-0006, ADR-0007
- **Estimate:** 2d

Enhance `src/adapters/cursor.ts` and `src/cli.ts` so compiling a canonical `.litemcp/suite.json` suite with `litemcp compile --to cursor --out <dir>` emits complete Cursor-compatible bundles (`--multiplex` hook dispatcher option, `.cursor-plugin/plugin.json`, `mcp.json`, `rules/*.mdc`, `skills/`, `agents/`) ready for direct local loading without external `workspaceOpen` symlink hacks. Ensure `mcp-proxy` auto-starts `litemcp serve` cleanly across both Antigravity (`--stdio-env-proxy`) and stdio-proxied harnesses when the hub is down.

**Acceptance criteria**

- [x] `litemcp compile <canonical-suite> --to cursor --out <dir> --multiplex` produces valid Cursor plugin manifests, rules, hooks, and MCP configs verified by `src/adapters/adapters.test.ts` and `litemcp doctor`.
- [x] `litemcp doctor` supports verifying both Antigravity and Cursor compiled plugin directories cleanly (`--to` / auto-detected layout).

### T-017 Update `litemcp` documentation, runbook, and fixtures for canonical by default

- **Issue:** #23
- **Milestone:** M6
- **Depends on:** T-013, T-014, T-015, T-016
- **Traces:** NFR-05, ARCHITECTURE.md §14 Environments and delivery
- **Estimate:** 4h

Update `README.md`, `ARCHITECTURE.md`, `docs/runbook.md`, `docs/architecture/runtime.diagram.*`, and promote ADRs `0006` and `0007` from `Proposed` to `Accepted` once implementation lands. Replace all references to `cursor-ops-plugins` with `tickit` and `.litemcp/` canonical workflows, showing exact compile, serve, and doctor commands for all seven harnesses.

**Acceptance criteria**

- [x] `README.md`, `ARCHITECTURE.md`, and `docs/runbook.md` document `.litemcp/` canonical suites, unified `litemcp serve`, and `--to cursor` accurately with zero stale references.
- [x] `pnpm run check && pnpm run build` and `architecture_check` pass with zero errors across `ubuntu-latest` and `windows-latest`.

## E-07 Standalone repository hooks and in-process built-in guards

Enable any repository to declare, install, uninstall, inspect, and test cross-harness lifecycle guardrails via `litemcp hooks` with zero-spawn built-in guards.

### T-018 Implement standalone hooks schema, built-in guards, and in-process dispatch

- **Milestone:** M7
- **Depends on:** T-002, T-014
- **Traces:** FR-14, NFR-01, NFR-04, ARCHITECTURE.md §5 Containers, ADR-0008
- **Estimate:** 1d

Create `src/hooks/types.ts` and `src/hooks/builtins.ts` implementing `block-no-verify`, `protected-paths`, `shell-denylist`, `secret-pattern-guard`, and `prek-on-edit`. Extend `src/runtime/dispatch.ts` to execute `builtin` targets in-process with `toolMatcher` filtering and `failClosed` handling, and update `src/doctor.ts` to validate built-in manifest targets cleanly.

**Acceptance criteria**

- [x] Built-in guards execute in-process inside `dispatchHooks` with zero child process spawning (except `prek-on-edit` via shell-free `execFile` when `prek.toml` or `.pre-commit-config.yaml` exists).
- [x] `secret-pattern-guard` reports only rule names and never echoes matched secret values.
- [x] Covered by `src/hooks/builtins.test.ts`, `src/runtime/dispatch.test.ts`, and `src/doctor.test.ts`.

### T-019 Implement standalone config loader, cross-harness installer, and local test runner

- **Milestone:** M7
- **Depends on:** T-018
- **Traces:** FR-14, NFR-04, ARCHITECTURE.md §9 Interfaces, ADR-0008
- **Estimate:** 1d

Create `src/hooks/config.ts`, `src/hooks/install.ts`, and `src/hooks/test-runner.ts` supporting `litemcp.hooks.json` / `.litemcp/hooks.json` validation, per-harness `.litemcp/dispatch-<harness>.json` compilation, non-destructive idempotent merge/uninstall across `claude-code`, `cursor`, `antigravity`, `gemini-cli`, and `codex`, and in-process `testRepoHooks` simulation.

**Acceptance criteria**

- [x] `installRepoHooks` and `uninstallRepoHooks` preserve unrelated settings and user-defined hooks across all 5 hook-capable harnesses.
- [x] Covered by `src/hooks/install.test.ts`.

### T-020 Wire `litemcp hooks` CLI subcommand, exports, ADR-0008, and docs

- **Milestone:** M7
- **Depends on:** T-018, T-019
- **Traces:** FR-14, NFR-05, ARCHITECTURE.md §9 Interfaces, ADR-0008
- **Estimate:** 4h

Register `litemcp hooks <init|install|uninstall|list|test>` in `src/cli.ts`, export all `src/hooks/*` APIs from `src/index.ts`, add end-to-end CLI tests in `src/cli.test.ts`, add `docs/adr/0008-standalone-repo-hooks-and-builtins.md`, and sync `README.md`, `ARCHITECTURE.md`, `TODO.md`, and `docs/runbook.md`.

**Acceptance criteria**

- [x] `litemcp hooks init|list|install|test|uninstall` pass CLI integration tests in `src/cli.test.ts`.
- [x] `pnpm run check && pnpm run build` pass cleanly with zero runtime dependencies.

## E-08 Decentralized package registry, flat DAG resolver, and content-addressed lockfile

Enable selective plugin and MCP server installation across canonical suites, SHA-pinned Git repositories, and the official MCP Registry with flat single-version DAG resolution, content-addressed caching, and permission-escalation auditing.

### T-021 Implement registry core, SemVer solver, SHA-256 store, and DAG resolver

- **Milestone:** M8
- **Depends on:** T-013
- **Traces:** FR-15, NFR-04, ARCHITECTURE.md §5 Containers, ADR-0009
- **Estimate:** 2d

Extend `CanonicalPlugin` (`dependencies`, `peerBinaries`), create `src/registry/{types,semver,integrity,store,resolver,manager}.ts` implementing static sparse indexes (`buildSparseIndex`), content-addressed local/SHA-pinned-git/MCP-Registry materialization, flat single-version DAG resolution with cycle and MCP server collision detection, `litemcp.json` / `litemcp.lock` persistence, and permission-escalation + `peerBinaries` auditing.

**Acceptance criteria**

- [x] Flat DAG solver resolves transitive dependencies in topological order and rejects SemVer conflicts, cycles, MCP server collisions, and floating Git refs.
- [x] `installDependencies` enforces `--frozen-lockfile` and SHA-256 tree integrity checks cleanly.
- [x] Covered by `src/registry/registry.test.ts`.

### T-022 Wire registry CLI commands, exports, ADR-0009, and documentation

- **Milestone:** M8
- **Depends on:** T-021
- **Traces:** FR-15, NFR-05, ADR-0009
- **Estimate:** 4h

Register `litemcp add|remove|install|graph|audit|publish-index` in `src/cli.ts`, export all `src/registry/*` APIs from `src/index.ts`, add CLI E2E coverage in `src/cli.test.ts`, add `docs/adr/0009-decentralized-package-registry-and-dag-lockfile.md`, and sync `README.md`, `ARCHITECTURE.md`, `TODO.md`, and `docs/runbook.md`.

**Acceptance criteria**

- [x] `publish-index`, `add`, `install --frozen-lockfile`, `graph`, `audit`, and `remove` pass CLI E2E tests in `src/cli.test.ts`.
- [x] `pnpm run check && pnpm run build` pass cleanly with zero runtime dependencies.

## E-09 Two-tier MoE Decision Router and KV-cache-safe lazy schema loading

Route natural-language queries across MCP experts and tools in two fast stages with permission-tier policy flags, pluggable decision providers, and a fixed 3-tool meta-router surface that preserves prompt KV-cache prefix monotonicity.

### T-023 Implement MoE router core, decision providers, and 3-tool meta-router handler

- **Milestone:** M9
- **Depends on:** T-008, T-021
- **Traces:** FR-16, NFR-04, ARCHITECTURE.md §5 Containers, ADR-0010
- **Estimate:** 1d

Create `src/router/types.ts`, `src/router/providers.ts` (`lexical`, `clef`, `jev`, `gemini-decision`, `resolveDecisionProvider`), and `src/router/moe.ts` (`routeQuery`, `buildExpertsFromSparseIndex`, `buildExpertsFromSource`, `createMetaRouterHandler`).

**Acceptance criteria**

- [x] `routeQuery` executes Tier 1 expert + policy gating and Tier 2 tool gating with monotonic `monotonicExperts` accumulation and tier filtering (`includeWrite`, `includePrivileged`).
- [x] `createMetaRouterHandler` exposes a fixed 3-tool JSON-RPC surface (`route_experts`, `discover_experts`, `call_routed_tool`).
- [x] Covered by `src/router/router.test.ts`.

### T-024 Wire MoE router into `litemcp serve`, `litemcp route` CLI, exports, ADR-0010, and docs

- **Milestone:** M9
- **Depends on:** T-023
- **Traces:** FR-16, NFR-05, ADR-0010
- **Estimate:** 4h

Mount `/mcp/_router` and Bearer-protected `POST /route` in `src/runtime/serve.ts` with lazy expert synthesis from mounted handlers/backends, register `litemcp route` in `src/cli.ts`, export all `src/router/*` APIs from `src/index.ts`, add `docs/adr/0010-moe-decision-router-and-lazy-schema-loading.md`, and sync `README.md`, `ARCHITECTURE.md`, `TODO.md`, and `docs/runbook.md`.

**Acceptance criteria**

- [x] `POST /route` and `POST /mcp/_router` enforce Bearer auth and dispatch `call_routed_tool` to mounted hub handlers in `src/runtime/serve.test.ts`.
- [x] `litemcp route` passes CLI E2E tests against a sparse index in `src/cli.test.ts`.
- [x] `pnpm run check && pnpm run build` pass cleanly with zero runtime dependencies.
