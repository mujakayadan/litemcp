<h1 align="center">litemcp</h1>

<p align="center">
  <em>LiteLLM for coding harnesses: write plugins, hooks, and MCP configs once, run them anywhere</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node-%3E%3D24-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Runtime_Deps-0-30A2FF?style=for-the-badge" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/Harnesses-7-1A1B27?style=for-the-badge" alt="Seven coding harnesses" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-FE428E?style=for-the-badge" alt="MIT License" />
  </a>
</p>

---

LLM providers all have their own request schemas, so LiteLLM sits in front and smooths out the differences. Coding agent harnesses have the exact same problem. Move from Cursor to Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, or Copilot and everything shifts under your feet: plugin manifests, MCP variable syntax, rule triggers, and hook stdin/stdout formats.

`litemcp` gives you one shared model, a compiler across **Cursor**, **Antigravity**, **Claude Code**, **Codex**, **Gemini CLI**, **OpenCode**, and **Copilot**, and a **live runtime hook bridge** (plus single-process multiplexer) so your existing hook scripts keep working without a rewrite.

## Why this exists

| Layer | Cursor | Antigravity | Claude Code | Gemini CLI | OpenCode | Copilot | Codex |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Manifest / config** | `.cursor-plugin/plugin.json` | `plugin.json` | `.claude-plugin/plugin.json` | `gemini-extension.json` | `opencode.json` | `.vscode/mcp.json` | `.codex/config.toml` |
| **MCP servers** | `mcp.json` (`${env:X}`) | `mcp_config.json` (`${X}` + `variables`) | `.mcp.json` (`type: "http"`) | `httpUrl` in manifest | `mcp` (`local` / `remote`, `{env:X}`) | `servers` (`stdio` / `http`) | `[mcp_servers.*]` TOML |
| **Hooks** | `hooks/hooks.json` (`beforeShellExecution`) | `hooks.json` (`PreToolUse`, `decision`) | `hooks/hooks.json` (`PreToolUse`) | `hooks/hooks.json` (`BeforeTool`) | `.opencode/plugins/litemcp-hooks.js` (`tool.execute.*`) | `.github/hooks/hooks.json` (`preToolUse`) | `hooks/hooks.json` (`PreToolUse`) |
| **Rules** | `rules/*.mdc` | `rules/*.md` (`trigger`) | `rules/*.md` (`paths`) + `CLAUDE.md` | `GEMINI.md` | `AGENTS.md` | `.github/copilot-instructions.md` + `*.instructions.md` | `AGENTS.md` |
| **Skills & agents** | `skills/`, `agents/` | `skills/`, `agents/` | `skills/`, `commands/`, `agents/` | `skills/`, `commands/*.toml`, `agents/` | `.opencode/skills/`, `.opencode/agents/` | `.github/skills/`, `.github/agents/*.agent.md` | `skills/`, `prompts/`, `.codex/agents/*.toml` |

## How it works

```mermaid
flowchart LR
  S["Source plugin or suite<br/>(Cursor / Antigravity / canonical)"] --> C["litemcp compile"]
  C --> A["Antigravity bundle<br/>plugin.json · mcp_config.json · hooks.json"]
  C --> CL["Claude Code bundle<br/>.claude-plugin · .mcp.json · hooks.json"]
  C --> CX["Codex bundle<br/>AGENTS.md · skills · .codex/config.toml"]

  H["Host harness stdin<br/>(e.g. Antigravity PreToolUse)"] --> B["litemcp hook bridge"]
  B -->|normalize + unwrap call_mcp_tool| T["Original hook script<br/>(expects Cursor stdin JSON)"]
  T -->|permission / followup / exit 2| B
  B -->|decision / injectSteps / Stop| H
```

## What's inside

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Compile-time adapters</h3>
      <p>Point it at a single plugin or a full <code>.cursor-plugin/marketplace.json</code> suite and it writes clean target bundles, handling manifests, MCP placeholders, rule triggers, globs, and subagent tool grants.</p>
      <p><code>src/adapters/</code> · <code>src/compiler.ts</code></p>
    </td>
    <td width="50%" valign="top">
      <h3>Zero-rewrite hook bridge</h3>
      <p>Keep your Cursor hook scripts as they are. <code>litemcp hook</code> translates stdin JSON, unwraps Antigravity <code>call_mcp_tool</code> calls, filters shell matchers in-process, and maps decisions back.</p>
      <p><code>src/runtime/hook.ts</code> · <code>src/runtime/normalize.ts</code></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Standalone repo hooks &amp; built-ins</h3>
      <p>Configure repository guardrails once in <code>litemcp.hooks.json</code> (or <code>.litemcp/hooks.json</code>), install non-destructively across Claude Code, Cursor, Antigravity, Gemini CLI, and Codex, and run five zero-spawn built-in guards in-process.</p>
      <p><code>src/hooks/</code> · <code>litemcp hooks</code></p>
    </td>
    <td width="50%" valign="top">
      <h3>Loopback HTTP MCP hub &amp; MoE router</h3>
      <p>Host shared suite handlers and stdio backends once on <code>127.0.0.1</code> with Bearer auth, detached <code>--autostart</code>, OAuth 2.1 PKCE, and a 2-tier MoE Decision Router (<code>POST /route</code> + fixed 3-tool <code>/mcp/_router</code>) for KV-cache-safe lazy schema loading.</p>
      <p><code>src/runtime/serve.ts</code> · <code>src/router/</code></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Universal hook SDK</h3>
      <p>Writing a new guardrail from scratch? Use <code>runUniversalHook</code> once. It detects which harness called it and formats the response to match that harness's stdout contract.</p>
      <p><code>src/runtime/serialize.ts</code></p>
    </td>
    <td width="50%" valign="top">
      <h3>Zero runtime dependencies</h3>
      <p>Plain TypeScript running natively on Node.js &gt;= 24 with built-in modules only. Subprocess startup stays fast, which matters when every <code>PreToolUse</code> and <code>Stop</code> hook runs synchronously.</p>
      <p><code>src/frontmatter.ts</code> · <code>src/logger.ts</code></p>
    </td>
  </tr>
</table>

## Quick start

You just need **Node.js >= 24** (it runs `.ts` files directly) and **pnpm**.

```sh
# 1. Inspect a canonical (.litemcp/) plugin or suite
node ./src/cli.ts inspect ~/code/tickit

# 2. Compile to Antigravity (multiplexed hooks + zero-prompt stdio MCP proxy)
node ./src/cli.ts compile ~/code/tickit --to antigravity --out ~/.gemini/config/plugins --bridge-self --multiplex --stdio-env-proxy --token-file ~/.ops/serve.token

# 3. Compile to Cursor (multiplexed hooks + .cursor-plugin manifests)
node ./src/cli.ts compile ~/code/tickit --to cursor --out ~/.cursor/plugins/local --bridge-self --multiplex

# 4. Start the canonical loopback HTTP MCP hub (supports suite hub.entry + stdio backends)
node ./src/cli.ts serve --config ~/code/tickit --token-file ~/.ops/serve.token

# 5. Verify compiled bundles, dispatcher targets, tokens, and /health
node ./src/cli.ts doctor --dir ~/.gemini/config/plugins --probe-url http://127.0.0.1:47821/health

# 6. Compile a single plugin to Claude Code or Codex
node ./src/cli.ts compile ~/code/tickit/plugins/ops-github --to claude-code --out ./dist/claude
node ./src/cli.ts compile ~/code/tickit/plugins/ops-github --to codex --out ./dist/codex

# 7. Set up standalone repo hooks with built-in guards across harnesses
node ./src/cli.ts hooks init .
node ./src/cli.ts hooks install . --bridge-self
node ./src/cli.ts hooks test . --event beforeShell --command "git commit --no-verify -m x"
node ./src/cli.ts hooks list .
node ./src/cli.ts hooks uninstall .

# 8. Route a query through the 2-tier MoE Decision Router
node ./src/cli.ts route "open a pull request and check vercel deployment" --source ~/code/tickit/registry/index.json --json
```

> **Skip manual Antigravity token setup with `--stdio-env-proxy`:** By default, Antigravity plugins do not expand OS environment variables in `url`/`headers` and start disabled until you fill in their `variables` form. Pass `--stdio-env-proxy` (and optional `--token-file`) to rewrite env-gated HTTP servers to stdio `litemcp mcp-proxy` calls that read credentials from `process.env` or owner-only token files at runtime, keeping every plugin enabled immediately with zero secrets written to `mcp_config.json`.

See [ARCHITECTURE.md](ARCHITECTURE.md), [TODO.md](TODO.md), and [docs/runbook.md](docs/runbook.md) for system design and operational runbooks.

## Library API

### Write a portable hook once

```ts
import { runUniversalHook } from "litemcp";

await runUniversalHook(
  {
    beforeShell({ command }) {
      if (command && /\brm\s+-rf\s+\//.test(command)) {
        return {
          decision: "deny",
          reason: "Destructive root deletion is blocked.",
        };
      }
      return { decision: "allow" };
    },
  },
  { failClosed: ["beforeShell"] },
);
```

### Compile plugins from code

```ts
import { compileSuite, inspectPlugin, readPlugin } from "litemcp";

const plugin = readPlugin("/path/to/plugin");
console.log(inspectPlugin(plugin));

const suite = compileSuite("/path/to/marketplace", {
  target: "antigravity",
  outDir: "/path/to/out",
  runtime: "reference",
});
```

<details>
<summary>CLI reference and canonical hook events</summary>

### Commands

- `litemcp inspect <source-dir> [--json]`: summarize plugins, MCP servers, hook events, rules, skills, and agents.
- `litemcp compile <source-dir> --to <harness> --out <out-dir> [options]`: compile a single plugin or canonical suite (`.litemcp/suite.json`).
  - `--to <canonical|cursor|antigravity|claude-code|codex|gemini-cli|opencode|copilot>`: target format.
  - `--out <dir>`: output directory (single plugin writes to `<dir>`; suites write `<dir>/<plugin-name>/`).
  - `--runtime <reference|copy>`: `reference` resolves scripts against the source plugin directory (default for `antigravity`); `copy` copies runtime files into `--out` (default for `cursor` and other harnesses).
  - `--bridge-self`: embed the current `node <cli.ts>` path into generated hook commands so bridged hooks run without a global `litemcp` binary on `PATH`.
  - `--bridge-cmd <cmd>`: custom bridge binary or command name (defaults to `litemcp`).
  - `--multiplex`: when targeting `antigravity` or `cursor`, emit a single-process `_litemcp-dispatcher` plugin and `.litemcp-hooks.json` manifest instead of per-plugin hook files.
  - `--stdio-env-proxy`: when targeting `antigravity`, rewrite remote env-gated HTTP MCP servers to stdio `litemcp mcp-proxy` commands instead of declaring `variables`.
  - `--token-file <path>`: optional fallback token file passed as `--token-file` when `--stdio-env-proxy` is enabled.
  - `--autostart <cmd>` / `--autostart-b64 <b64>` / `--autostart-hub`: emit `--autostart-b64` on `--stdio-env-proxy` entries (`--autostart-hub` builds a shell-free `litemcp serve --config <source-dir>` command).
  - `--registry`: when targeting `antigravity`, emit `plugins.json` in `--out`.
  - `--json`: machine-readable JSON output on stdout.
- `litemcp dispatch --manifest <path> [--event <event>] [--concurrency <n>]`: execute all matching hook targets from a multiplexed `.litemcp-hooks.json` manifest in one process.
- `litemcp mcp-proxy --url <http-url> [options]`: bridge stdio JSON-RPC to Streamable HTTP with token discovery, single-flight lockfile-coordinated `--autostart`, and centralized OAuth 2.1 PKCE browser login on upstream `401` challenges.
  - `--token-env <ENV>`: environment variable holding the Bearer token (checked before `--token-file`).
  - `--token-file <path>`: repeatable owner-only (`0600`) fallback token file path (`~/` supported).
  - `--header <Name=Val>` / `--header-env <Name=ENV>`: additional static or env-sourced request headers.
  - `--autostart <cmd>` / `--autostart-b64 <b64>`: shell command or base64-encoded JSON argv array spawned detached (once per endpoint via an exclusive lockfile) when `/health` refuses connection (`--health-url`, `--startup-timeout-ms`).
  - `--oauth`, `--oauth-client-id <id>`, `--oauth-scope <scope>`, `--oauth-timeout-ms <ms>`, `--oauth-device`: enable centralized loopback OAuth 2.1 PKCE (with Client ID Metadata Document, RFC 8707 `resource`, and `offline_access` support) or RFC 8628 device-code authentication with `0600` token caching.
- `litemcp serve --config <path> [--port <n>] [--token-env <ENV>] [--token-file <path>] [--relay <wss-url>] [--relay-token-env <ENV>]`: host a canonical loopback (`127.0.0.1`) Streamable HTTP MCP and event hub (`/mcp/<server>`, `/mcp/_router`, `POST /route`, `/events`, `/events/wait`, `/events/stream`, `/webhooks/<provider>`, `/health`, `/shutdown`) serving `.litemcp/suite.json` `hub.entry` read-tier handlers, stdio backends, a built-in 2-tier MoE Decision Router (fixed 3-tool `/mcp/_router` + Bearer-protected `POST /route`), an in-memory bounded event bus (SSE + long-poll waiters), optional HMAC-verified webhooks (`LITEMCP_WEBHOOK_SECRET_GITHUB|VERCEL|DIGITALOCEAN`), and optional `wss://` relay ingestion (`LITEMCP_RELAY_URL` / `LITEMCP_RELAY_TOKEN`).
- `litemcp doctor [--dir <compiled-plugins-dir>] [--probe-url <url>] [--json]`: verify Node.js version, compiled manifests, dispatcher target scripts, token sources, and HTTP `/health` reachability.
- `litemcp hooks <subcommand>`: manage standalone repository hooks (`litemcp.hooks.json` or `.litemcp/hooks.json`) and in-process built-in guards (`block-no-verify`, `protected-paths`, `shell-denylist`, `secret-pattern-guard`, `prek-on-edit`).
  - `litemcp hooks init [repo-dir] [--config <path>] [--harnesses a,b] [--force] [--json]`: create a starter `litemcp.hooks.json` with core safety guards enabled (`prek-on-edit` included disabled as opt-in).
  - `litemcp hooks install [repo-dir] [--config <path>] [--harnesses a,b] [--bridge-self | --bridge-cmd <cmd>] [--dry-run] [--json]`: compile `.litemcp/dispatch-<harness>.json` manifests and non-destructively merge litemcp-managed dispatcher entries into `.claude/settings.json`, `.cursor/hooks.json`, `.antigravity/hooks.json`, `.gemini/settings.json`, and `.codex/hooks.json`.
  - `litemcp hooks uninstall [repo-dir] [--harnesses a,b] [--dry-run] [--json]`: remove only litemcp-managed hook entries and compiled `.litemcp/dispatch-*.json` manifests while preserving unrelated settings and user hooks.
  - `litemcp hooks list [repo-dir] [--config <path>] [--json]`: display configured hooks and per-harness installation status.
  - `litemcp hooks test [repo-dir] --event <canonical-event> [--command <cmd>] [--path <file>] [--tool <name>] [--fixture <json-file>] [--config <path>] [--harness <harness>] [--json]`: evaluate configured hooks in-process against synthetic inputs or a raw harness JSON fixture and report decision, exit code, matched hook IDs, and duration.
- `litemcp add <spec> [workspace-dir] [--name <pkg>] [--registry <name=url>]... [--json]`: add a plugin (`<name>@<range>`, `file:<path>`, `git+<url>#<40-char-sha>`) or official MCP Registry server (`mcp:<server>@<ver>`) to `litemcp.json`, solve the flat single-version DAG, update `litemcp.lock`, and report permission changes.
- `litemcp remove <name> [workspace-dir] [--json]`: remove a root dependency from `litemcp.json`, re-solve the DAG, and prune orphaned transitive packages from `litemcp.lock`.
- `litemcp install [workspace-dir] [--frozen-lockfile] [--to <harness>] [--out <dir>] [--multiplex] [--json]`: resolve and materialize workspace dependencies into `~/.litemcp/store` (or verify `litemcp.lock` strictly under `--frozen-lockfile`), optionally compiling resolved bundles to target harnesses.
- `litemcp graph [workspace-dir] [--json]`: display the resolved plugin, MCP server, and hook dependency DAG.
- `litemcp audit [workspace-dir] [--json]`: verify SHA-256 tree integrity across locked packages and check declared `peerBinaries` on `PATH`.
- `litemcp publish-index <suite-dir> [--out <path>] [--name <name>] [--git-url <url>] [--git-ref <sha>] [--json]`: generate a static sparse registry `index.json` from a canonical plugin suite.
- `litemcp route <query> --source <suite-or-index> [--provider lexical|clef|jev|gemini-decision] [--top-k-experts <n>] [--top-k-tools <n>] [--threshold <f>] [--include-write] [--include-privileged] [--json]`: run 2-tier MoE expert/tool gating with policy flags (`requiresWrite`, `requiresPrivileged`) and monotonic expert accumulation against a canonical plugin suite or sparse registry index.
- `litemcp hook --from <harness> --to <harness> [options] (-- <command...> | --cmd-b64 <b64>)`: runtime stdin/stdout bridge.
  - `--event <event>`: expected canonical hook event (`sessionStart`, `beforePrompt`, `beforeShell`, `beforeMcp`, `afterShell`, `afterMcp`, `afterFileEdit`, `preToolUse`, `postToolUse`, `stop`).
  - `--plugin-root <dir>`: sets `PLUGIN_ROOT`, `CURSOR_PLUGIN_ROOT`, and `CLAUDE_PLUGIN_ROOT` in the child environment.
  - `--mcp-servers <a,b>`: server-name hints when a host payload omits the MCP server name.
  - `--match-command <regex>` / `--match-command-b64 <b64>`: shell-command regex filter evaluated in-process before spawning the child command.
  - `--fail-closed`: deny blocking events if the child hook crashes or times out.

</details>

## Development

```sh
pnpm install
pnpm run format
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
pnpm run check
```

## License

[MIT](LICENSE)
