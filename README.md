<p align="center">
  <img src="docs/assets/hero.svg" alt="litemcp: Write AI agent plugins, hooks, and MCP servers once, run them on 7 coding harnesses" width="100%" />
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick Start</strong></a> ·
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#architecture"><strong>Architecture</strong></a> ·
  <a href="#benchmarks"><strong>Benchmarks</strong></a> ·
  <a href="#cli-reference"><strong>CLI Reference</strong></a> ·
  <a href="https://github.com/mujakayadan/litemcp"><strong>Star on GitHub</strong></a>
</p>

<p align="center">
  <a href="https://github.com/mujakayadan/litemcp/stargazers">
    <img src="https://img.shields.io/github/stars/mujakayadan/litemcp?style=for-the-badge&color=FE428E&logo=github" alt="GitHub Stars" />
  </a>
  <a href="https://github.com/mujakayadan/litemcp/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/mujakayadan/litemcp/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=CI" alt="CI status" />
  </a>
  <img src="https://img.shields.io/badge/Node-%3E%3D24-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Runtime_Deps-0-30A2FF?style=for-the-badge" alt="Zero runtime dependencies" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-1A1B27?style=for-the-badge" alt="MIT License" />
  </a>
</p>

---

Every AI coding harness invents its own plugin format. Switch from **Cursor** to **Antigravity**, **Claude Code**, **Codex**, **Gemini CLI**, **OpenCode**, or **GitHub Copilot**, and everything breaks: plugin manifests, MCP configs, rule triggers, subagent files, and hook stdin/stdout contracts.

**`litemcp` fixes that once and for all.** Write your plugins, safety hooks, subagents, and MCP servers in one clean canonical format, then compile and run them natively across all **7 coding harnesses** with zero runtime dependencies.

## Why developers switch to `litemcp`

| Without `litemcp` | With `litemcp` |
| --- | --- |
| Maintain 7 separate plugin configs, hook scripts, and subagent schemas | Author once in `.litemcp/`, compile to all 7 harnesses in ~310 ms |
| Every harness spawns dozens of duplicate stdio MCP servers and hook processes | One loopback HTTP MCP hub (`127.0.0.1`) + single-process hook multiplexer |
| Dump 100+ MCP tool schemas into every prompt, blowing up context and breaking KV cache | Fixed 3-tool MoE Decision Router (`/mcp/_router`) cuts prompt schemas by 97.8% |
| Re-authenticate remote OAuth MCP servers separately in every IDE and CLI | Centralized OAuth 2.1 (PKCE, CIMD, Device Code) cached once with `0600` permissions |
| Poll GitHub / Vercel / deploys in agent sleep loops | Built-in `/events` bus, SSE streaming, HMAC-verified webhooks, and relay ingestion |

<h2 id="quick-start">30-second Quick Start</h2>

Requires **Node.js >= 24** (runs TypeScript natively) and **pnpm**.

```sh
# 1. Inspect any plugin or multi-plugin suite
litemcp inspect ~/code/my-suite

# 2. Compile to your target harness (cursor, antigravity, claude-code, codex, gemini-cli, opencode, copilot)
litemcp compile ~/code/my-suite --to codex --out ~/.codex/my-suite --bridge-self

# 3. Add repository-level safety guardrails in one command (works across harnesses)
litemcp hooks init .
litemcp hooks install . --bridge-self
litemcp hooks test . --event beforeShell --command "git commit --no-verify -m test"
```

<h2 id="features">Features</h2>

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>1. Write Once, Compile to 7 Harnesses</h3>
      <p>Compile a single plugin or a 26-plugin suite into native bundles for <strong>Cursor</strong>, <strong>Antigravity</strong>, <strong>Claude Code</strong>, <strong>Codex</strong>, <strong>Gemini CLI</strong>, <strong>OpenCode</strong>, and <strong>GitHub Copilot</strong>. Manifests, MCP env placeholders, rule globs, skills, custom subagents, and lifecycle hooks all translate cleanly.</p>
    </td>
    <td width="50%" valign="top">
      <h3>2. Zero-Rewrite Lifecycle Hook Bridge</h3>
      <p>Keep your existing guardrail scripts untouched. <code>litemcp hook</code> and <code>litemcp dispatch</code> normalize stdin/stdout across all 7 harnesses, multiplex multiple hooks in one process, and enforce fail-closed security on blocking events.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>3. Zero-Spawn Repo Guardrails</h3>
      <p>Drop a <code>litemcp.hooks.json</code> file into any repo and run <code>litemcp hooks install</code>. Five built-in guards (<code>block-no-verify</code>, <code>protected-paths</code>, <code>shell-denylist</code>, <code>secret-pattern-guard</code>, and <code>prek-on-edit</code>) execute in-process in ~5 microseconds.</p>
    </td>
    <td width="50%" valign="top">
      <h3>4. Shared Loopback HTTP MCP Hub</h3>
      <p>Run <code>litemcp serve</code> once on <code>127.0.0.1</code> with Bearer auth instead of spawning duplicate MCP servers per tab. <code>litemcp mcp-proxy</code> bridges stdio-only harnesses with single-flight lockfile-coordinated <code>--autostart</code>.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>5. 2-Tier MoE Decision Router &amp; Hybrid Split Harness</h3>
      <p>Expose a fixed 3-tool MCP endpoint (<code>/mcp/_router</code>) and <code>POST /route</code> API with pluggable decision providers (<code>lexical</code>, <code>clef</code>, <code>jev</code>, <code>gemini-decision</code>, <code>openai-orch</code>). Supports <code>skillMode: "lora-hybrid"</code> with <code>adapterHint</code> to omit prose <code>SKILL.md</code> docs while keeping compact, tier-gated tool schemas.</p>
    </td>
    <td width="50%" valign="top">
      <h3>6. Centralized OAuth 2.1, Events &amp; Registry</h3>
      <p>Authenticate remote HTTP MCP servers once via PKCE, Client ID Metadata Documents (CIMD), or RFC 8628 Device Code. Subscribe to real-time CI/deploy events via <code>/events/stream</code> and <code>/webhooks/*</code>, and pin plugin dependencies with <code>litemcp add</code> / <code>install --frozen-lockfile</code>.</p>
    </td>
  </tr>
</table>

<h2 id="architecture">Architecture</h2>

<p align="center">
  <img src="docs/assets/architecture.svg" alt="litemcp compile-time and runtime architecture" width="100%" />
</p>

- **Compile-time layer:** Parses `.litemcp/` (or native Cursor, Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, or Copilot directories) into one canonical IR, then writes clean target bundles with zero manual glue.
- **Runtime layer:** Runs with zero third-party runtime dependencies on Node.js >= 24, keeping synchronous `PreToolUse` and `Stop` hooks fast and predictable.
- **Security by default:** Loopback-only binding (`127.0.0.1`), `0600` token/OAuth caches, timing-safe Bearer and webhook HMAC verification, and fail-closed guardrail execution.

<details>
<summary><strong>Full 7-harness format matrix</strong> (click to expand)</summary>

| Layer | Cursor | Antigravity | Claude Code | Gemini CLI | OpenCode | Copilot | Codex |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Manifest / config** | `.cursor-plugin/plugin.json` | `plugin.json` | `.claude-plugin/plugin.json` | `gemini-extension.json` | `opencode.json` | `.vscode/mcp.json` | `.codex/config.toml` |
| **MCP servers** | `mcp.json` (`${env:X}`) | `mcp_config.json` (`${X}` + `variables`) | `.mcp.json` (`type: "http"`) | `httpUrl` in manifest | `mcp` (`local` / `remote`, `{env:X}`) | `servers` (`stdio` / `http`) | `[mcp_servers.*]` TOML |
| **Hooks** | `hooks/hooks.json` (`beforeShellExecution`) | `hooks.json` (`PreToolUse`, `decision`) | `hooks/hooks.json` (`PreToolUse`) | `hooks/hooks.json` (`BeforeTool`) | `.opencode/plugins/litemcp-hooks.js` (`tool.execute.*`) | `.github/hooks/hooks.json` (`preToolUse`) | `hooks/hooks.json` (`PreToolUse`) |
| **Rules** | `rules/*.mdc` | `rules/*.md` (`trigger`) | `rules/*.md` (`paths`) + `CLAUDE.md` | `GEMINI.md` | `AGENTS.md` | `.github/copilot-instructions.md` + `*.instructions.md` | `AGENTS.md` |
| **Skills & agents** | `skills/`, `agents/` | `skills/`, `agents/` | `skills/`, `commands/`, `agents/` | `skills/`, `commands/*.toml`, `agents/` | `.opencode/skills/`, `.opencode/agents/` | `.github/skills/`, `.github/agents/*.agent.md` | `skills/`, `prompts/`, `.codex/agents/*.toml` |

</details>

<h2 id="benchmarks">Benchmarks</h2>

<p align="center">
  <img src="docs/assets/benchmarks.svg" alt="Measured litemcp execution latency and MoE router context savings" width="100%" />
</p>

Measured locally on Node.js 26 against the full 26-plugin [Tickit](https://github.com/mujakayadan/tickit) suite (20 provider servers, 138 read tools, 224 total tools):

| Operation | Measured Result | Notes |
| --- | --- | --- |
| In-process built-in guard (`block-no-verify`) | **5 µs** avg (0.005 ms) | 1,000-run average, zero subprocess spawn |
| Cold CLI startup (`litemcp --help`) | **59.5 ms** median | Zero runtime dependencies |
| Inspect 26-plugin suite (`litemcp inspect`) | **72.8 ms** median | Full manifest, hooks, rules, skills, and agents scan |
| Compile 26 plugins to Codex | **307.6 ms** median | ~11.8 ms per plugin |
| Compile 26 plugins to Cursor (`--multiplex`) | **315.4 ms** median | Includes unified dispatcher manifest |
| MoE Decision Router (`/mcp/_router`) | **138 -> 3 tools (-97.8%)** | Fixed 3-tool surface (`route_tools`, `describe_tool`, `invoke_tool`) |

<h2 id="cli-reference">CLI &amp; SDK Reference</h2>

<details>
<summary><strong>All CLI commands and flags</strong> (click to expand)</summary>

- `litemcp inspect <source-dir> [--json]`: summarize plugins, MCP servers, hook events, rules, skills, and agents.
- `litemcp compile <source-dir> --to <harness> --out <out-dir> [--runtime reference|copy] [--bridge-self | --bridge-cmd <cmd>] [--multiplex] [--stdio-env-proxy] [--token-file <path>] [--autostart <cmd> | --autostart-b64 <b64> | --autostart-hub] [--registry] [--json]`: compile a plugin or suite to `cursor`, `antigravity`, `claude-code`, `codex`, `gemini-cli`, `opencode`, `copilot`, or `canonical`.
- `litemcp hook --from <harness> --to <harness> [--event <event>] [--plugin-root <dir>] [--mcp-servers a,b] [--match-command <regex> | --match-command-b64 <b64>] [--fail-closed] (-- <command...> | --cmd-b64 <b64>)`: bridge one hook call across harnesses.
- `litemcp dispatch --manifest <path> [--event <event>] [--concurrency <n>]`: run all matching hook targets from a multiplexed manifest in one process.
- `litemcp mcp-proxy --url <http-url> [--token-env <ENV>] [--token-file <path>] [--header <K=V>] [--header-env <K=ENV>] [--autostart <cmd>] [--oauth] [--oauth-client-id <id>] [--oauth-scope <scope>] [--oauth-device]`: bridge stdio JSON-RPC to Streamable HTTP with OAuth 2.1 (PKCE, CIMD, Device Code) and lockfile-coordinated autostart.
- `litemcp serve --config <path> [--port <n>] [--token-env <ENV>] [--token-file <path>] [--provider lexical|clef|jev|gemini-decision|openai-orch] [--base-url <url>] [--model <name>] [--skill-mode full|routed|lora-hybrid] [--adapter-hint <name>] [--relay <wss-url>] [--relay-token-env <ENV>] [--idle-timeout-ms <ms>] [--backend-idle-ms <ms>]`: run the canonical loopback HTTP MCP hub, 2-tier MoE router (including `lora-hybrid` split-harness mode), event bus, webhook receiver, WebAuthn approval broker, and serverless idle scale-to-zero.
- `litemcp approve <enroll|list|revoke|request> [options]`: enroll and manage cross-platform WebAuthn passkeys (Windows Hello, Touch ID, PIN, FIDO2 keys) and request cryptographically action-bound human approvals (`--mode auto|passkey|native-os|typed`).
- `litemcp doctor [--dir <compiled-plugins-dir>] [--probe-url <url>] [--probe-tool <route/tool>] [--token-env <name>] [--json]` checks Node.js, compiled bundles, dispatcher targets, tokens and `/health`. The optional tool probe requires authenticated discovery on the local hub. See the [runbook](docs/runbook.md).
- `litemcp hooks <init|install|uninstall|list|test>`: manage repository-level guardrails in `litemcp.hooks.json`.
- `litemcp add|remove|install|graph|audit|publish-index|route`: sparse plugin registry, DAG lockfile resolver, and MoE routing CLI (`litemcp route <query> --source <suite-or-index> [--provider lexical|clef|jev|gemini-decision|openai-orch] [--skill-mode full|routed|lora-hybrid] [--adapter-hint <name>]`).

</details>

<details>
<summary><strong>Library usage (TypeScript / Node &gt;= 24)</strong> (click to expand)</summary>

```ts
import { compilePlugin, readPlugin, runUniversalHook } from "litemcp";

const plugin = readPlugin("./my-cursor-plugin");
compilePlugin(plugin, {
  target: "antigravity",
  outDir: "./dist/antigravity",
  runtime: "reference",
});

// Or author a harness-agnostic hook directly
await runUniversalHook(
  {
    beforeShell: ({ command }) =>
      command?.includes("rm -rf /")
        ? { decision: "deny", reason: "Refusing destructive root delete." }
        : { decision: "allow" },
  },
  { failClosed: ["beforeShell"] },
);
```

</details>

## Development

```sh
pnpm install --frozen-lockfile
pnpm run check   # biome ci + tsc + vitest
pnpm run build   # emit dist/
```

---

<p align="center">
  <strong>If <code>litemcp</code> saved you from rewriting another AI harness config, please give it a star!</strong><br/>
  It helps other developers discover the project and supports ongoing development.
</p>
