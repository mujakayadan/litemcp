# 0010. Two-tier MoE Decision Router and KV-cache-safe lazy schema loading

## Status

Accepted

## Context

As canonical plugin suites and MCP hubs grow to dozens of servers and hundreds of tools, eagerly injecting every MCP server's full `tools/list` JSON schema into the model's system prompt causes two problems:

1. **Context bloat and tool-selection degradation:** Loading dozens of tool definitions consumes tens of thousands of tokens on every turn and lowers tool selection accuracy across unrelated domains.
2. **Prompt KV-cache invalidation:** Dynamically adding and removing tool definitions from the top of the prompt on every turn invalidates the prefix KV cache, increasing time-to-first-token and inference cost.

Teams need a lightweight, pluggable routing layer that:
- Selects only the relevant MCP experts and tools for a given user query in two fast stages (server-level expert gating followed by tool-level gating) with permission-tier policy enforcement (`read`, `write`, `privileged`).
- Works offline with zero runtime dependencies by default (deterministic lexical scoring), while supporting external low-latency decision APIs (`clef`, `jev`, `gemini-decision`, `openai-orch`) over standard `fetch`.
- Preserves prompt KV-cache monotonicity by exposing a fixed 3-tool meta-router MCP server (`/mcp/_router`) and accumulating `monotonicExperts` monotonically across turns.

## Decision

Implement a 2-tier Mixture-of-Experts (MoE) Decision Router under `src/router/` and integrate it into `litemcp serve`, `litemcp route`, and the library API:

1. **Pluggable `DecisionProvider` interface (`src/router/types.ts`, `src/router/providers.ts`):**
   - Evaluates a batch of `DecisionQuestion` items (`bool` | `choice` | `score`) against an input query and returns calibrated `DecisionScore[]` probabilities.
   - Built-in providers:
     - `lexical` (default): deterministic, zero-network tokenizer with identifier overlap, exact server/tool name boosts, and mutation/destructive action-verb scoring for policy flags.
     - `clef`: Cloudflare/Clef decision endpoint (`POST` JSON).
     - `jev`: Jev decision API (`POST` JSON with Bearer auth).
     - `gemini-decision`: Gemini Decisions API (`gemini-decision-1`, mapping `bool` to `noul` with zero output tokens).
     - `openai-orch`: OpenAI-compatible orchestration-LM provider over `/v1/chat/completions` (configurable `baseUrl`, `model`, optional `apiKey`, strict timeout, safe JSON parsing, and optional deterministic lexical fallback).
2. **Two-tier MoE routing (`src/router/moe.ts`):**
   - **Tier 1 (Expert & Policy Gating):** Single batch `provider.evaluate(query, expertQuestions + [__policy_write, __policy_privileged])`. Filters experts by `threshold` (default `0.35`), tier policy (`includeWrite` default `true`, `includePrivileged` default `false`), and `topKExperts` (default `4`).
   - **Tier 2 (Tool Gating):** For activated experts with declared tools, runs a single batch `provider.evaluate(query, toolQuestions)` and returns top `topKTools` (default `8`, or `4` in `lora-hybrid` mode) tools per expert.
   - **Hybrid split-harness mode (`skillMode`):** Supports `skillMode: "full" | "routed" | "lora-hybrid"` (default `"routed"`) and optional `adapterHint`. In `"lora-hybrid"` mode, returns `includeSkillDocs: false`, `compactSchemasOnly: true`, `adapterHint`, and strictly tier-gated compact tool schemas so agents backed by a distilled skill LoRA omit prose `SKILL.md` docs while keeping a compact tool schema budget.
   - **Monotonic accumulation:** Computes `monotonicExperts` as the insertion-order-preserving union of `request.activeExperts` and newly activated experts so prefix caches remain monotonic across multi-turn sessions.
3. **KV-cache-safe Meta-Router MCP Server (`/mcp/_router`) & HTTP route (`POST /route`):**
   - `createMetaRouterHandler` implements JSON-RPC `initialize`, `notifications/initialized`, `tools/list`, and `tools/call` with a **fixed 3-tool surface** that never mutates across turns:
     1. `route_experts`: routes a query through the 2-tier MoE router and returns activated experts, tools, policy flags, and `monotonicExperts`.
     2. `discover_experts`: permanent escape hatch listing all available experts (optionally filtered) with descriptions and permission tiers.
     3. `call_routed_tool`: dispatches a tool call directly to a target server and tool on the hub.
   - `createServeHub` (`src/runtime/serve.ts`) always mounts `/mcp/_router` and Bearer-protected `POST /route`. When `routerExperts` are not explicitly passed, experts are synthesized lazily from mounted `handlers` and `backends` (fetching `tools/list` on demand) and `call_routed_tool` dispatches directly to the hub's mounted routes.
4. **CLI (`litemcp route`):**
   - `litemcp route <query> --source <suite-or-index> [--provider lexical|clef|jev|gemini-decision|openai-orch] [--base-url <url>] [--model <name>] [--skill-mode full|routed|lora-hybrid] [--adapter-hint <name>] [--top-k-experts <n>] [--top-k-tools <n>] [--threshold <f>] [--include-write] [--include-privileged] [--json]` routes queries offline or via remote decision providers against any canonical suite directory or sparse registry `index.json`.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Eagerly load all MCP tool schemas into every harness session | Zero routing indirection | Consumes large prompt budgets and degrades tool selection accuracy as plugin count grows | Does not scale to multi-dozen-plugin suites |
| Dynamically rewrite `tools/list` per turn on the MCP server | Exposes routed tools directly as top-level MCP tools | Invalidates prompt prefix KV cache whenever tools are dropped or reordered | Fixed 3-tool `/mcp/_router` + monotonic expert accumulation preserves KV-cache hits |
| Require a hosted vector DB or embedding SDK | High semantic recall out of the box | Violates ADR-0002 (zero runtime dependencies) and requires external infrastructure for local CLI use | Pluggable `DecisionProvider` gives zero-dependency local default (`lexical`) plus clean remote decision API adapters |

## Consequences

- Easier: Harnesses can attach to a single fixed-schema `/mcp/_router` endpoint instead of dozens of MCP servers, reducing context bloat while keeping a deterministic `discover_experts` escape hatch and policy gating for `write`/`privileged` tiers.
- Harder: Clients using lazy schema loading perform one routing call (`route_experts` or `POST /route`) before invoking `call_routed_tool`, and remote decision providers require configuring provider API credentials via environment variables.
