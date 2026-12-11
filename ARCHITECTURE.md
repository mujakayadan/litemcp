# litemcp architecture

`litemcp` is a zero-runtime-dependency compatibility compiler, hook multiplexer, and Streamable HTTP MCP proxy/hub for AI coding harnesses. Developers author plugins, hooks, rules, skills, subagents, and MCP server configurations once and run them seamlessly across Cursor, Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, and Copilot without maintaining seven manual configuration trees or pasting tokens into every plugin form.

| | |
| --- | --- |
| Owner | Repository maintainer (`mujakayadan`) |
| Repository | mujakayadan/litemcp |
| Platform | Node.js >= 24 CLI and local loopback runtime (`127.0.0.1`) on Windows, macOS, and Linux |
| Status | Accepted |

## 1. Context and scope

### In scope

- Canonical data model (`CanonicalPlugin`, `CanonicalHookEntry`, `CanonicalMcpServer`, `CanonicalRule`, `CanonicalSkill`, `CanonicalAgent`), `.litemcp/` on-disk canonical suite/plugin manifest format, and bidirectional harness adapters under `src/adapters/`.
- Single-plugin and suite discovery and compilation (`litemcp inspect`, `litemcp compile`), including `--multiplex` hook dispatch generation (`_litemcp-dispatcher` + `.litemcp-hooks.json`) and first-class Cursor suite compilation (`--to cursor`).
- Runtime hook normalization, filtering, subprocess execution, and stdout/exit-code serialization (`litemcp hook`, `litemcp dispatch`, `runUniversalHook`), supporting both `--from canonical` and target-native hooks.
- Standalone repository hooks (`litemcp.hooks.json` / `.litemcp/hooks.json`), five in-process built-in guards (`block-no-verify`, `protected-paths`, `shell-denylist`, `secret-pattern-guard`, `prek-on-edit`), non-destructive cross-harness installation/uninstallation across Claude Code, Cursor, Antigravity, Gemini CLI, and Codex, and local hook simulation (`litemcp hooks init|install|uninstall|list|test`).
- Canonical loopback Streamable HTTP MCP hub (`litemcp serve`) hosting in-process suite read modules (`hub.entry`), managed stdio backends, and a built-in 2-tier MoE Decision Router (`POST /route` and fixed 3-tool `/mcp/_router`) on `127.0.0.1` with constant-time Bearer token enforcement and DNS-rebinding guards.
- Two-tier MoE Decision Router (`src/router/`, `litemcp route`) supporting zero-network deterministic lexical scoring by default plus pluggable remote decision APIs (`clef`, `jev`, `gemini-decision`), permission-tier gating (`read`, `write`, `privileged`), and monotonic expert accumulation for KV-cache-safe lazy schema loading.
- Stdio-to-Streamable-HTTP MCP proxy (`litemcp mcp-proxy`) with `process.env` / `0600` token-file resolution, detached daemon auto-start on `/health` refusal, and centralized OAuth 2.1 PKCE browser authentication on upstream `401` challenges.
- `--stdio-env-proxy` compile mode eliminating per-plugin `variables` forms in Antigravity so plugins load enabled immediately with zero secrets stored on disk.
- Workstation health diagnostics (`litemcp doctor`) and structured severity/summary logging in CLI compilation output.

### Out of scope

- Hosting public multi-tenant cloud MCP endpoints or acting as an external identity provider.
- Modifying host harness application binaries or internal closed-source UI state databases (`config.json`).
- Legacy SSE transport servers without Streamable HTTP or JSON-RPC POST support (handled outside `mcp-proxy`).

### Constraints

- Zero third-party runtime npm dependencies in `src/`; only built-in Node.js `>= 24` modules (`node:*`).
- Strict TypeScript (`erasableSyntaxOnly`, `noUncheckedIndexedAccess`, explicit `import type`, exhaustive `never` checks) and Biome checks enforced in CI on `ubuntu-latest` and `windows-latest`.
- Secrets, bearer tokens, and OAuth credentials must never be persisted into compiled `mcp_config.json` files or printed into logs/stderr.

### Success metrics

| Metric | Target | Measured by |
| --- | --- | --- |
| Suite compile manual steps | 0 manual UI token entries on Antigravity under `--stdio-env-proxy` | `litemcp doctor` and adapter unit tests |
| Hook dispatch process fan-out | 1 dispatcher process per hook event under `--multiplex` regardless of plugin count | `src/runtime/dispatch.test.ts` |
| Diagnostic accuracy | 0 `[WARN]` lines emitted for `severity: "info"` compile notices; repeated suite notices aggregated | `src/cli.test.ts` |
| CI portability | 100% test and build pass rate on Linux and Windows | `.github/workflows/ci.yml` (`pnpm run check && pnpm run build`) |

## 2. Requirements

### Functional

| ID | Requirement | Actor | Priority |
| --- | --- | --- | --- |
| FR-01 | Detect and parse plugin directories across all seven supported harnesses into `CanonicalPlugin` | Developer | Must |
| FR-02 | Compile single plugins and marketplace suites into target harness bundles (`copy` or `reference` runtime) | Developer | Must |
| FR-03 | Normalize, execute, and merge lifecycle hooks via `litemcp hook` and `--multiplex` (`litemcp dispatch`) | Host harness | Must |
| FR-04 | Proxy newline-delimited stdio JSON-RPC to Streamable HTTP (`litemcp mcp-proxy`) with env and `0600` token-file resolution | Host harness | Must |
| FR-05 | Rewrite env-header remote HTTP MCP servers to stdio `litemcp mcp-proxy` calls via `--stdio-env-proxy` without declaring Antigravity `variables` | Developer | Must |
| FR-06 | Perform centralized OAuth 2.1 PKCE browser login upon upstream HTTP `401` challenges and share refreshed `0600` cached tokens across harnesses | Developer | Should |
| FR-07 | Host a canonical loopback Streamable HTTP MCP hub (`litemcp serve`) exposing `/mcp/<server>`, `/health`, and `/shutdown` with detached `--autostart` support | Developer | Must |
| FR-08 | Respect `DiagnosticWarning.severity` (`info` vs `warn`) and summarize identical suite-wide compile notices into one line | Developer | Must |
| FR-09 | Inspect compiled bundles, hook dispatcher manifests, token availability, and `/health` reachability via `litemcp doctor` | Developer | Must |
| FR-10 | Detect, inspect, and parse canonical `.litemcp/suite.json` + `.litemcp/plugin.json` bundles directly as `"canonical"` source format | Developer | Must |
| FR-11 | Pass through `--from canonical` hook JSON cleanly without legacy translation layers in `litemcp hook` and `litemcp dispatch` | Host harness | Must |
| FR-12 | Host both in-process suite read-tier handlers (`hub.entry`) and standalone stdio backends in one unified `litemcp serve` process | Developer | Must |
| FR-13 | Compile canonical suites cleanly to Cursor (`--to cursor`) including `.cursor-plugin/`, `mcp.json`, `hooks/hooks.json`, and `rules/*.mdc` with zero bespoke workspace loaders | Developer | Must |
| FR-14 | Configure, install non-destructively, uninstall, inspect, and test standalone repository hooks (`litemcp hooks`) with in-process built-in guardrails across Claude Code, Cursor, Antigravity, Gemini CLI, and Codex | Developer | Must |
| FR-15 | Resolve, lock, audit, and install plugins and MCP servers via static sparse indexes, SHA-pinned Git sources, and the official MCP Registry (`litemcp add|remove|install|graph|audit|publish-index`) | Developer | Must |
| FR-16 | Route user queries across MCP experts and tools using 2-tier MoE gating, policy flags, and KV-cache-safe lazy schema loading via `litemcp route`, `POST /route`, and fixed 3-tool `/mcp/_router` | Developer and Harness | Must |

### Non-functional

| ID | Quality | Requirement | Target | Measured by |
| --- | --- | --- | --- | --- |
| NFR-01 | Performance | Keep runtime hook wrapper overhead low via zero dependencies and bounded dispatch concurrency (`default: 4`) | Wrapper overhead <= 150 ms p95 excluding child script execution | Benchmark in `src/runtime/dispatch.test.ts` |
| NFR-02 | Throughput | Canonical HTTP MCP hub handles concurrent JSON-RPC batch and single requests on `127.0.0.1` | >= 50 requests/s sustained on loopback | Integration test in `src/runtime/serve.test.ts` |
| NFR-03 | Usability | Antigravity plugins compiled with `--stdio-env-proxy` declare 0 `variables` so they activate enabled automatically | 0 manual variable prompts across a 16-plugin suite | `src/adapters/adapters.test.ts` |
| NFR-04 | Security | Reject non-loopback `Host` headers and browser `Origin` headers; use `timingSafeEqual` on Bearer checks; store token/OAuth caches `0600` and never log secrets | 0 plaintext tokens in compiled configs or logs | Security tests in `src/runtime/proxy.test.ts` and `src/runtime/serve.test.ts` |
| NFR-05 | Maintainability | Zero runtime dependencies in `src/`; strict Biome + `tsc` + Vitest pass on Ubuntu and Windows | 0 lint/type/test failures on CI `verify` | `.github/workflows/ci.yml` |

## 3. Use cases

```mermaid
flowchart LR
  dev["Developer"]
  harness["Coding Harness"]
  subgraph system["litemcp"]
    uc1(["UC-01 Inspect and compile suite"])
    uc2(["UC-02 Multiplex runtime hooks"])
    uc3(["UC-03 Proxy stdio MCP to HTTP hub"])
    uc4(["UC-04 OAuth 2.1 PKCE browser consent"])
    uc5(["UC-05 Diagnose setup with doctor"])
  end
  dev --- uc1
  dev --- uc5
  harness --- uc2
  harness --- uc3
  uc3 -. extends .-> uc4
  dev --- uc4
```

| ID | Use case | Actor | Trigger | Main flow | Alternate flows | Realizes |
| --- | --- | --- | --- | --- | --- | --- |
| UC-01 | Inspect and compile suite | Developer | Runs `litemcp inspect` or `litemcp compile --multiplex --stdio-env-proxy` | Discovers plugins, normalizes into canonical model, emits target bundles, writes `.litemcp-hooks.json` and summary logs | JSON output via `--json`; fallback `variables` declaration if `--stdio-env-proxy` omitted | FR-01, FR-02, FR-05, FR-08, NFR-03 |
| UC-02 | Multiplex runtime hooks | Coding harness | Tool call or prompt invokes `_litemcp-dispatcher` | Reads host stdin JSON, filters matching targets, spawns bounded scripts in parallel, merges decisions strictly | Fails closed (`deny`) if a fail-closed script times out or crashes | FR-03, NFR-01 |
| UC-03 | Proxy stdio MCP to HTTP hub | Coding harness | Harness launches stdio MCP command `litemcp mcp-proxy` | Resolves bearer token from `process.env` or `0600` token file, forwards JSON-RPC to `http://127.0.0.1:<port>/mcp/<name>` | If `/health` fails and `--autostart` is set, starts hub detached and polls readiness | FR-04, FR-07, NFR-02, NFR-04 |
| UC-04 | OAuth 2.1 PKCE browser consent | Developer and Harness | Upstream HTTP MCP returns `401 Unauthorized` | Discovers RFC 9728 / RFC 8414 metadata, starts `127.0.0.1` callback listener, opens browser, exchanges code + verifier, caches token `0600` | Prints URL to stderr and exits cleanly after timeout if headless | FR-06, NFR-04 |
| UC-05 | Diagnose setup with doctor | Developer | Runs `litemcp doctor` | Checks Node version, validates compiled JSON manifests, verifies dispatch script paths, checks token sources and `/health` | Emits structured diagnostics via `--json` and non-zero exit on errors | FR-09, NFR-05 |

## 4. System context

```mermaid
flowchart LR
  dev["Developer<br/>[Person]"]
  harnesses["Coding Harnesses (7)<br/>[Cursor, Antigravity, Claude, Codex, Gemini, OpenCode, Copilot]"]
  litemcp["litemcp<br/>[CLI and Local Runtime]"]
  remote["Remote HTTP MCP Servers<br/>[External Systems]"]
  browser["System Browser<br/>[User Agent]"]
  gh["GitHub Repository and CI<br/>[External System]"]

  dev -->|"Compiles suites and runs doctor (CLI)"| litemcp
  harnesses -->|"Invokes hooks (stdin/stdout JSON) and stdio MCP (JSON-RPC)"| litemcp
  harnesses -->|"Calls loopback endpoints directly (HTTP + Bearer)"| litemcp
  litemcp -->|"Forwards authenticated MCP requests (HTTP/HTTPS)"| remote
  litemcp -->|"Opens one-time OAuth 2.1 consent page (HTTPS/Loopback)"| browser
  dev -->|"Pushes branches and reviews PRs (Git/HTTPS)"| gh
```

## 5. Containers

```mermaid
flowchart TB
  subgraph boundary["litemcp Workstation System"]
    cli["CLI and Adapter Compiler<br/>[Node.js >= 24 TypeScript]"]
    dispatcher["Hook Bridge and Multiplexer<br/>[litemcp hook / dispatch]"]
    proxy["Stdio-to-HTTP Proxy and OAuth Client<br/>[litemcp mcp-proxy]"]
    hub["Canonical HTTP MCP Hub<br/>[litemcp serve on 127.0.0.1]"]
    bundles[("Compiled Bundles and Manifests<br/>[JSON and Markdown Files]")]
    vault[("Token and OAuth Cache<br/>[0600 JSON and Env]")]
  end

  cli -->|"Writes plugin manifests and .litemcp-hooks.json"| bundles
  dispatcher -->|"Reads dispatch targets"| bundles
  proxy -->|"Reads local token and OAuth cache"| vault
  proxy -->|"Forwards JSON-RPC + Bearer"| hub
  hub -->|"Verifies local Bearer token"| vault
```

### CLI and Adapter Compiler

- **Responsibility:** Parse CLI flags, discover canonical (`.litemcp/suite.json`) and harness plugin suites, read source formats into `CanonicalPlugin`, execute target adapters (including `--to cursor` and `--to canonical`), emit suite diagnostics, and run `litemcp doctor`.
- **Technology:** Node.js `>= 24` native TypeScript (`src/cli.ts`, `src/compiler.ts`, `src/doctor.ts`, `src/adapters/*.ts`).
- **Interfaces:** CLI subcommands (`inspect`, `compile`, `doctor`) plus library exports in `src/index.ts`.
- **Data owned:** Generated plugin directories, `.litemcp-hooks.json`, `plugins.json`.
- **Scaling unit:** Single CLI process per compile or health check invocation.

### Hook Bridge and Multiplexer

- **Responsibility:** Normalize stdin payloads across harnesses, evaluate shell regex, tool name, and MCP server matchers in-process, execute built-in guards in-process (`src/hooks/builtins.ts`) or child scripts with bounded concurrency, merge results, and serialize target stdout/exit codes.
- **Technology:** Node.js built-ins (`node:child_process`, `node:fs`) in `src/runtime/hook.ts`, `src/runtime/dispatch.ts`, `src/runtime/normalize.ts`, `src/runtime/serialize.ts`, and `src/hooks/*.ts`.
- **Interfaces:** `litemcp hook`, `litemcp dispatch --manifest <path>`, and `litemcp hooks <init|install|uninstall|list|test>`.
- **Data owned:** Reads `.litemcp-hooks.json`, `litemcp.hooks.json` / `.litemcp/hooks.json`, and `.litemcp/dispatch-<harness>.json`; manages non-destructive hook entries in per-harness repo configs.
- **Scaling unit:** One ephemeral process per harness lifecycle event (`concurrency: 4` worker pool).

### Stdio-to-HTTP Proxy and OAuth Client

- **Responsibility:** Translate newline-delimited JSON-RPC from harness stdin/stdout into Streamable HTTP requests, resolve bearer credentials silently, auto-start detached HTTP hubs if requested, and orchestrate centralized OAuth 2.1 PKCE flows on HTTP `401`.
- **Technology:** Node.js built-ins (`node:http`, `node:crypto`, `node:child_process`) in `src/runtime/proxy.ts` and `src/runtime/oauth.ts`.
- **Interfaces:** `litemcp mcp-proxy --url <url>`.
- **Data owned:** OAuth token cache (`~/.litemcp/oauth-cache.json`, mode `0600`).
- **Scaling unit:** One stdio bridge process per harness-to-endpoint attachment (lightweight pass-through to shared hub).

### Canonical HTTP MCP Hub

- **Responsibility:** Expose shared MCP servers—both in-process suite read-tier handlers loaded from `.litemcp/suite.json` (`hub.entry`) and configured stdio backends—over loopback Streamable HTTP (`/mcp/<name>`, `/mcp/_router`, `POST /route`, `/health`, `/shutdown`), enforcing `Host`, `Origin`, and constant-time Bearer checks. Synthesizes experts lazily from mounted servers for the 2-tier MoE Decision Router and dispatches `call_routed_tool` directly to mounted routes.
- **Technology:** `node:http` and `node:crypto` (`timingSafeEqual`) in `src/runtime/serve.ts`, plus `src/router/{types,providers,moe}.ts`.
- **Interfaces:** `litemcp serve --config <path> [--port 47821] [--token-file <path>]` and `litemcp route <query> --source <suite-or-index>`.
- **Data owned:** Loopback bearer token file (`~/.litemcp/serve.token`, mode `0600`) and in-memory backend MCP sessions.
- **Scaling unit:** Single long-lived local background process on `127.0.0.1`.

## 6. Deployment

![Local workstation runtime and delivery topology](docs/architecture/runtime.png)

| Service | Purpose | Configuration | Environments |
| --- | --- | --- | --- |
| Developer CLI (`litemcp`) | Compiles plugin suites and diagnoses bundles | Node.js `>= 24`, zero runtime npm deps | Local dev workstation (Windows, macOS, Linux) |
| Canonical HTTP Hub (`litemcp serve`) | Shared Streamable HTTP endpoint for local MCP backends | Binds `127.0.0.1:<port>` (default `47821`), Bearer auth | Background daemon on local workstation |
| Stdio Proxy (`litemcp mcp-proxy`) | Connects any harness cleanly without `variables` prompts | Reads `process.env` or `0600` token file, optional `--autostart` and OAuth PKCE | Launched on demand by host coding harnesses |
| GitHub Actions (`verify`, `pr-policy`, `release`) | Enforces quality gates, branch/title conventions, and one-way main release tagging | Runs `pnpm run check && pnpm run build` on `ubuntu-latest` and `windows-latest` | GitHub CI/CD for `dev` and `main` |

## 7. Runtime flows

### Proxy request, auto-start, and OAuth 2.1 recovery

```mermaid
sequenceDiagram
  autonumber
  actor U as Developer
  participant H as Host Harness
  participant P as litemcp mcp-proxy
  participant S as Canonical HTTP Hub / Remote
  participant O as Loopback OAuth Callback
  participant B as System Browser

  H->>P: Stdio JSON-RPC request
  P->>P: Resolve Bearer token (env or 0600 file)
  P->>S: POST /mcp/<name> (Streamable HTTP)
  alt Hub down (ECONNREFUSED) and autostart enabled
    P->>S: Spawn detached daemon + poll GET /health
    S-->>P: 200 OK
    P->>S: Retry POST /mcp/<name>
  end
  alt 200 OK or 202 Accepted
    S-->>P: JSON-RPC response
    P-->>H: Stdio JSON-RPC line
  else 401 Unauthorized (OAuth resource)
    S-->>P: 401 + WWW-Authenticate
    P->>O: Start 127.0.0.1 callback listener (PKCE S256)
    P->>B: Open authorization URL
    U-->>B: Approve consent
    B-->>O: Redirect ?code=...&state=...
    O-->>P: Exchange code for access + refresh token
    P->>S: Replay POST /mcp/<name> with Bearer token
    S-->>P: JSON-RPC response
    P-->>H: Stdio JSON-RPC line
  end
```

### Multiplexed hook execution

```mermaid
sequenceDiagram
  autonumber
  participant H as Host Harness
  participant D as litemcp dispatch
  participant C as Child Hook Script

  H->>D: Pipe stdin JSON event
  D->>D: normalizeHookInput + filter targets by event/matcher/mcpServer
  par Bounded worker pool (concurrency 4)
    D->>C: Spawn child with Cursor/target payload
    C-->>D: Stdout JSON + exit code
  end
  D->>D: mergeHookResults (deny > force_ask > ask > allow)
  D-->>H: Serialized host stdout JSON + exit code
```

## 8. Data

```mermaid
erDiagram
  CANONICAL_PLUGIN ||--o{ CANONICAL_MCP_SERVER : declares
  CANONICAL_PLUGIN ||--o{ CANONICAL_HOOK_ENTRY : registers
  DISPATCH_MANIFEST ||--|{ DISPATCH_TARGET : dispatches
  TOKEN_STORE ||--o{ OAUTH_ENTRY : caches

  CANONICAL_PLUGIN {
    string name
    string sourceHarness
    string sourceDir
  }
  CANONICAL_MCP_SERVER {
    string name
    string url
    string command
  }
  DISPATCH_TARGET {
    string pluginName
    string event
    int concurrency
  }
  OAUTH_ENTRY {
    string resourceOrigin
    string accessToken
    int expiresAtMs
  }
```

| Entity | Owner | Classification | Retention | Encryption | Key access patterns |
| --- | --- | --- | --- | --- | --- |
| `CanonicalPlugin` | Compiler | Internal | Ephemeral in memory during compile | None (disk manifests contain zero secrets) | Discover -> adapt -> write files |
| `DispatchManifest` | Compiler / Dispatcher | Internal | Overwritten on compile | None | Loaded once per `litemcp dispatch` invocation |
| `ServeToken` (`serve.token`) | Canonical HTTP Hub | Confidential secret | Until rotated or deleted by user | OS file ACL (`0600` POSIX / user profile ACL on Windows) | Constant-time lookup on loopback HTTP requests |
| `OAuthTokenCache` (`oauth-cache.json`) | `mcp-proxy` | Confidential secret | Until refresh expiration or deletion | OS file ACL (`0600`) | Indexed by normalized resource URL; refreshed before expiry |

## 9. Interfaces

- **CLI (`litemcp` binary in `package.json`):**
  - `litemcp inspect <source-dir> [--json]`
  - `litemcp compile <source-dir> --to <harness> --out <out-dir> [--runtime reference|copy] [--bridge-self | --bridge-cmd <cmd>] [--multiplex] [--stdio-env-proxy] [--token-file <path>] [--registry] [--json]`
  - `litemcp hook --from <harness> --to <harness> [--event <event>] [--plugin-root <dir>] [--mcp-servers a,b] [--match-command <re> | --match-command-b64 <b64>] [--fail-closed] (-- <cmd...> | --cmd-b64 <b64>)`
  - `litemcp dispatch --manifest <path> [--event <event>] [--concurrency <n>]`
  - `litemcp mcp-proxy --url <http-url> [--token-env <ENV>] [--token-file <path>] [--header <k=v>] [--header-env <Name=VAR>] [--autostart <cmd> | --autostart-b64 <b64>] [--health-url <url>] [--startup-timeout-ms <ms>] [--oauth] [--oauth-client-id <id>] [--oauth-scope <scope>] [--oauth-timeout-ms <ms>]`
  - `litemcp serve --config <path> [--port <n>] [--token-env <ENV>] [--token-file <path>] [--relay <wss-url>] [--relay-token-env <ENV>]`
  - `litemcp doctor [--dir <compiled-dir>] [--probe-url <http-url>] [--json]`
  - `litemcp hooks init [repo-dir] [--config <path>] [--harnesses a,b] [--force] [--json]`
  - `litemcp hooks install [repo-dir] [--config <path>] [--harnesses a,b] [--bridge-self | --bridge-cmd <cmd>] [--dry-run] [--json]`
  - `litemcp hooks uninstall [repo-dir] [--harnesses a,b] [--dry-run] [--json]`
  - `litemcp hooks list [repo-dir] [--config <path>] [--json]`
  - `litemcp hooks test [repo-dir] --event <canonical-event> [--command <cmd>] [--path <file>] [--tool <name>] [--fixture <json-file>] [--config <path>] [--harness <harness>] [--json]`
  - `litemcp route <query> --source <suite-or-index> [--provider lexical|clef|jev|gemini-decision] [--top-k-experts <n>] [--top-k-tools <n>] [--threshold <f>] [--include-write] [--include-privileged] [--json]`
- **Loopback HTTP endpoints (`litemcp serve`):**
  - `GET /health` -> `200 { pid, port, servers, events: { lastSeq, subscribers } }` (loopback host required, unauthenticated health check with non-sensitive metadata)
  - `POST /mcp/<server>` -> `200` JSON-RPC response or `202` empty batch notification ack (`Authorization: Bearer <token>` required)
  - `POST /mcp/_router` -> fixed 3-tool KV-cache-safe MCP meta-router (`route_experts`, `discover_experts`, `call_routed_tool`, `Authorization: Bearer <token>` required)
  - `POST /route` -> accepts `RouteRequest` JSON and returns `200 RouteDecision` JSON (`Authorization: Bearer <token>` required)
  - `POST /events` / `GET /events` -> publish or list bounded hub events (`Authorization: Bearer <token>` required)
  - `GET /events/wait` -> blocking event waiter (`?topic=...&afterSeq=...&timeoutMs=...`, `Authorization: Bearer <token>` required)
  - `GET /events/stream` -> Server-Sent Events stream (`?topic=...&afterSeq=...` or `Last-Event-ID`, `Authorization: Bearer <token>` required)
  - `POST /webhooks/<github|vercel|digitalocean>` -> HMAC-verified webhook ingestion into the event bus (opt-in via `LITEMCP_WEBHOOK_SECRET_<PROVIDER>`; returns `404` when unconfigured and `401` on signature mismatch)
  - `POST /shutdown` -> `200 { ok: true }` (`Authorization: Bearer <token>` required)
- **TypeScript Library API (`src/index.ts`):** Exports all readers, compilers, hook/dispatch helpers, proxy/serve runtime primitives, `runDoctor`, and canonical types.

## 10. Security

- **Authentication and authorization:** Every `/mcp/*` (including `/mcp/_router`), `/route`, `/events*`, and `/shutdown` request to `litemcp serve` validates `Authorization: Bearer <token>` using `crypto.timingSafeEqual` over UTF-8 byte buffers of matched length. Webhook routes (`/webhooks/<provider>`) verify provider HMAC signatures with `crypto.timingSafeEqual` over raw bytes and fail closed (`404`) when unconfigured.
- **Secrets management:** Bearer tokens and OAuth tokens are resolved exclusively from `process.env` or owner-only (`0600`) token files at runtime. Compiled manifests (`mcp_config.json`, `.mcp.json`, `config.toml`) never receive secret values.
- **Network controls:** Loopback HTTP servers (`litemcp serve` and the PKCE OAuth callback server) bind strictly to `127.0.0.1`, reject browser `Origin: http(s)://*` requests (`403 Forbidden`), and require `Host` matching `127.0.0.1:<port>` or `localhost:<port>` to prevent DNS-rebinding attacks.
- **Subprocess and input hygiene:** Child hooks and proxy autostart commands pass explicit argv arrays where possible or base64-encoded command strings without unescaped shell interpolation; malformed JSON returns JSON-RPC `-32700 Parse error`.

### Threat model

| Boundary | Threat (STRIDE) | Scenario | Mitigation | Task |
| --- | --- | --- | --- | --- |
| Loopback HTTP hub | Spoofing / Tampering | Web page performs DNS rebinding or cross-origin POST against `127.0.0.1:47821` | Enforce `Host` allowlist (`127.0.0.1:<port>`, `localhost:<port>`), block `Origin: http*`, require Bearer token | T-008 |
| Token and OAuth files | Information Disclosure | Other local users or compiled config backups read bearer/OAuth tokens | Write caches with `0600` mode, never emit secrets into compiled manifests or logs | T-005, T-006 |
| Local IPC diagnostics | Information Disclosure | Misconfigured client logs full `Authorization` header to stderr | Rate-limit refusal logs and log only credential state (`none`, `mismatch`, `uninterpolated`), never values | T-002, T-009 |
| PKCE OAuth flow | Tampering / Elevation | Interception of redirect authorization code on localhost callback | Cryptographic `state` parameter check plus PKCE `S256` code challenge and single-use listener close | T-007 |
| Hook shell matcher | Denial of Service / Bypass | Shell metacharacters break matcher or fail-open script masks block | Base64-encode command payloads across shell hops and enforce explicit `failClosed` handling | T-001, T-003 |
| In-process hub entry loader | Tampering / Misrouting | Malicious or colliding route names in `hub.entry` hijack `/mcp/<name>` | Resolve `hub.entry` inside declared suite root only, reject duplicate route names, expose read-tier handlers only | T-015 |

## 11. Observability

- **Logging:** Structured stderr logger (`src/logger.ts`) emitting `<ISO-timestamp> [LEVEL] [component] message {meta}`; stdout stays strictly reserved for JSON-RPC, hook JSON payloads, CLI outputs, and `--json` reports.
- **CLI diagnostics:** `DiagnosticWarning` tracks `severity: "info" | "warn" | "error"` so compile notices log at their real level and suite summaries avoid alert fatigue.
- **Health probes:** `litemcp serve` exposes `GET /health`; `litemcp doctor` aggregates compile state, path validity, token availability, and endpoint health into deterministic exit codes.

| SLI | SLO | Window | Alert | Runbook |
| --- | --- | --- | --- | --- |
| CI check pass rate | 100% pass across Ubuntu and Windows | Per commit/PR | `CiVerifyFailed` | [Deploy / CI check failure](docs/runbook.md#monitoring-and-alerts) |
| Dispatcher manifest integrity | 100% referenced hook scripts exist and parse | On `litemcp doctor` | `DispatcherManifestDrift` | [Dispatcher recovery](docs/runbook.md#monitoring-and-alerts) |
| Loopback `/health` readiness | Responds `200` within 500 ms (or after bounded auto-start) | On proxy / `doctor` call | `HttpHubUnreachable` | [Hub recovery](docs/runbook.md#monitoring-and-alerts) |
| Loopback Bearer match rate | 0 `mismatch` errors when configured via `--stdio-env-proxy` | Per session | `LocalAuthUnauthorized` | [Token rotation](docs/runbook.md#monitoring-and-alerts) |
| OAuth PKCE completion | Interactive flow completes within 120 s timeout or aborts cleanly | Per `401` login | `OAuthFlowStalled` | [OAuth consent troubleshooting](docs/runbook.md#monitoring-and-alerts) |

## 12. Scalability and performance

- **Bounded hook fan-out:** `dispatchHooks` uses a bounded worker pool (`concurrency` default `4`) instead of spawning unbounded subprocesses.
- **In-process filtering:** `commandMatcher` regexes and `mcpServerHints` run in JavaScript before spawning any child process, cutting unnecessary subprocess creation to zero for non-matching tools.
- **Shared backend pooling:** `litemcp serve` keeps local MCP backend processes hot in memory once per workstation instead of `harnesses * plugins` redundant child processes.
- **Zero dependency cold-start:** Native ESM + Node built-ins keep CLI invocations under typical harness timeout budgets.

## 13. Resilience and disaster recovery

| Failure | Impact | Detection | Handling | RTO |
| --- | --- | --- | --- | --- |
| Canonical HTTP hub stopped or crashed | Proxied MCP tool calls receive `ECONNREFUSED` | `/health` probe fails in `mcp-proxy` | If `--autostart` configured, spawn hub detached and poll `/health` with backoff before failing | <= 5 s |
| Upstream `401 Unauthorized` or expired OAuth access token | Remote MCP tool call fails authentication | HTTP `401` response in `mcp-proxy` | Attempt refresh token grant silently; fall back to PKCE browser flow if refresh missing/expired | <= 120 s (user consent) |
| Fail-closed hook script times out or exits non-zero | Protected tool execution risks running unchecked | Exit code / timeout in `evaluateBridgeTarget` | Return `decision: "deny"` when `failClosed` is true so unsafe tool call is aborted immediately | Immediate (0 s) |
| Compiled bundle drift after source repo update | Hook or server paths break | `litemcp doctor` exits non-zero | Re-run `litemcp compile` and restart hub / reload harness | <= 1 min |

## 14. Environments and delivery

- **Branch model:** One-way GitOps (`dev` for integration, `main` for production releases, feature branches `<github-user>/<type>/<kebab-name>` targeting `dev` via squash-merge, promotions flowing `dev` -> `main` via merge commit with zero reverse sync PRs).
- **CI pipeline (`.github/workflows/ci.yml`):** Matrix build on `ubuntu-latest` and `windows-latest` with Node `24` and pinned `pnpm`, executing `pnpm install --frozen-lockfile`, `pnpm run check` (Biome + `tsc` + Vitest), and `pnpm run build`.
- **Policy and releases:** `.github/workflows/pr-policy.yml` enforces target branches, branch naming, and Conventional Commit titles; `.github/workflows/release.yml` computes semver tags (`vX.Y.Z`) and publishes GitHub Releases directly on `main` when `dev` merges into `main`.

## 15. Cost

| Service | Environment | Assumption | Monthly estimate |
| --- | --- | --- | --- |
| Developer workstation runtime | Local | Runs on user's machine with zero cloud compute | \$0 |
| GitHub Actions public repo CI | CI/CD | Standard Ubuntu/Windows runners within GitHub Free limits for public repositories | \$0 |

## 16. Open source and dependencies

`litemcp` ships with **zero runtime dependencies** (`src/` uses Node.js built-ins only). Development tooling is pinned to exact versions in `package.json`.

| Component | Purpose | Version | License | Scorecard | Verdict | Rationale |
| --- | --- | --- | --- | --- | --- | --- |
| Node.js stdlib (`node:*`) | Runtime execution, HTTP server/client, crypto, process spawning | >=24 | MIT | N/A (runtime) | Adopt | Direct TypeScript execution (`erasableSyntaxOnly`) and minimal cold-start latency |
| `@biomejs/biome` | Formatter and linter | 2.6.9 | MIT/Apache-2.0 | >= 7 | Adopt | Fast single binary covering formatting, linting, and import sorting |
| `typescript` | Static type checking and declaration build | 7.0.2 | Apache-2.0 | >= 8 | Adopt | Strict compile-time safety across adapters and runtime contracts |
| `vitest` | Unit and CLI integration test runner | 5.1.2 | MIT | >= 7 | Adopt | Fast TypeScript-native test runner with parallel isolation |
| `zod` / `commander` | CLI flag and runtime schema validation | N/A | MIT | >= 7 | Reject | Would introduce runtime dependencies inside `src/`, violating `ADR-0002` |
| `mcp-remote` | External npm-based stdio-to-HTTP proxy | N/A | MIT | N/A | Reject | Requires `npx` cold startup per server and external npm runtime dependency; replaced by built-in `litemcp mcp-proxy` |

| Exemplar | What this design takes from it | License |
| --- | --- | --- |
| LiteLLM | Uniform provider/harness abstraction behind one canonical API model | MIT |
| MCP Authorization specification (OAuth 2.1 + RFC 9728) | `WWW-Authenticate` metadata discovery, Dynamic Client Registration, and PKCE loopback flow | Open Standard |
| `tickit` (formerly `cursor-ops-plugins`) | Canonical `.litemcp/` plugin suite pattern and loopback `/mcp/<provider>` routing | MIT |

## 17. Decisions

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](docs/adr/0001-record-architecture-decisions.md) | Record architecture decisions under `docs/adr/` | Accepted |
| [0002](docs/adr/0002-zero-runtime-dependencies.md) | Zero runtime dependencies inside `src/` | Accepted |
| [0003](docs/adr/0003-single-process-hook-dispatcher.md) | Single-process hook multiplexer (`_litemcp-dispatcher`) | Accepted |
| [0004](docs/adr/0004-canonical-http-mcp-hub-and-stdio-proxy.md) | Canonical loopback HTTP MCP hub and stdio-to-HTTP proxy | Accepted |
| [0005](docs/adr/0005-centralized-oauth-and-token-discovery.md) | Centralized OAuth 2.1 PKCE and silent local token discovery | Accepted |
| [0006](docs/adr/0006-on-disk-canonical-manifest-format.md) | On-disk canonical manifest format (`.litemcp/plugin.json` and `.litemcp/suite.json`) | Accepted |
| [0007](docs/adr/0007-unified-in-process-and-stdio-mcp-hub.md) | Unified in-process and stdio loopback HTTP MCP hub (`litemcp serve`) | Accepted |
| [0008](docs/adr/0008-standalone-repo-hooks-and-builtins.md) | Standalone repository hooks (`litemcp hooks`) and in-process built-in guards | Accepted |
| [0009](docs/adr/0009-decentralized-package-registry-and-dag-lockfile.md) | Decentralized package registry, flat DAG resolver, and content-addressed lockfile (`litemcp.json` / `litemcp.lock`) | Accepted |
| [0010](docs/adr/0010-moe-decision-router-and-lazy-schema-loading.md) | Two-tier MoE Decision Router and KV-cache-safe lazy schema loading (`/mcp/_router`, `POST /route`, `litemcp route`) | Accepted |

## 18. Risks

| Risk | Likelihood | Impact | Mitigation | Owner |
| --- | --- | --- | --- | --- |
| Upstream harness changes its `hooks.json` or `mcp_config.json` schema | Medium | High | Keep harness adapters isolated in `src/adapters/` with contract tests and `litemcp doctor` validation | Maintainer |
| Windows shell quoting differences break bridged hook or autostart commands | Medium | Medium | Encode complex commands via `--cmd-b64` / `--autostart-b64`, spawn argv arrays directly, test on `windows-latest` CI | Maintainer |
| Headless or CI environment hangs waiting on browser OAuth login | Low | Medium | Enforce explicit timeout on loopback callback listener, log auth URL to stderr, fail with clear error code | Maintainer |
| Stale compiled `_litemcp-dispatcher` or `.litemcp-hooks.json` after plugin edits | Medium | Medium | Add manifest target existence and health checks to `litemcp doctor` | Maintainer |

## 19. Glossary

| Term | Meaning |
| --- | --- |
| Harness | An AI coding client environment such as Cursor, Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, or Copilot |
| Canonical model | `.litemcp/` on-disk format and `CanonicalPlugin` TypeScript IR decoupled from target harness file schemas |
| Hook multiplexer | Single-process runtime (`litemcp dispatch`) evaluating matching hook scripts for an entire plugin suite |
| Canonical HTTP hub | Loopback Streamable HTTP server (`litemcp serve`) hosting shared MCP servers once per workstation |
| Stdio-to-HTTP proxy | Thin bridge process (`litemcp mcp-proxy`) translating harness stdio JSON-RPC to HTTP requests and OAuth 2.1 headers |
| PKCE | Proof Key for Code Exchange (OAuth 2.1 `S256`), securing public loopback OAuth redirects without a static client secret |
