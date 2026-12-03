<h1 align="center">litemcp</h1>

<p align="center">
  <em>Like LiteLLM for coding harnesses — write plugins, hooks, and MCP configs once, run them anywhere</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node-%3E%3D24-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Runtime_Deps-0-30A2FF?style=for-the-badge" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/Harnesses-4-1A1B27?style=for-the-badge" alt="Four coding harnesses" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-FE428E?style=for-the-badge" alt="MIT License" />
  </a>
</p>

---

LLM providers all have their own request schemas, so LiteLLM sits in front and normalizes them. Coding agent harnesses have the exact same problem—every tool uses different plugin manifests, MCP variable syntax, rule triggers, and hook stdin/stdout contracts.

`litemcp` gives you one canonical model, a compile-time emitter across **Cursor**, **Antigravity**, **Claude Code**, and **Codex**, and a **live runtime hook bridge** that translates hook payloads on the fly without rewriting your existing scripts.

## Why this exists

| Layer | Cursor | Antigravity | Claude Code | Codex |
| --- | --- | --- | --- | --- |
| **Plugin manifest** | `.cursor-plugin/plugin.json` | `plugin.json` (root) | `.claude-plugin/plugin.json` | — |
| **MCP config** | `mcp.json` (`${env:X}`, `${CURSOR_PLUGIN_ROOT}`) | `mcp_config.json` (`${X}` + `variables`, absolute paths) | `.mcp.json` (`type: "http"`, `${X}`) | `.codex/config.toml` |
| **Lifecycle hooks** | `hooks/hooks.json` (`beforeShellExecution`, `permission`) | `hooks.json` (root, `PreToolUse`, `decision` / `injectSteps`) | `hooks/hooks.json` (`PreToolUse`, `hookSpecificOutput`) | — |
| **Rules** | `rules/*.mdc` (`alwaysApply`, `globs`) | `rules/*.md` (`trigger`, 24 KB cap) | `rules/*.md` (`paths`) | `AGENTS.md` |
| **Skills & agents** | `skills/*/SKILL.md`, `agents/*.md` | `skills/*/SKILL.md`, `agents/*.md` (`tools: [...]`) | `skills/*/SKILL.md`, `agents/*.md` | `skills/*/SKILL.md` |

## Architecture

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

## Core capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Compile-time adapters</h3>
      <p>Ingest a single plugin or an entire <code>.cursor-plugin/marketplace.json</code> suite and emit clean target bundles—rewriting manifests, MCP placeholders, rule triggers, globs, and subagent tool grants.</p>
      <p><code>src/adapters/</code> · <code>src/compiler.ts</code></p>
    </td>
    <td width="50%" valign="top">
      <h3>Zero-rewrite hook bridge</h3>
      <p>Keep existing Cursor hook scripts untouched. <code>litemcp hook</code> translates stdin JSON, unwraps Antigravity <code>call_mcp_tool</code> calls, evaluates shell command matchers in-process, and maps decisions back.</p>
      <p><code>src/runtime/hook.ts</code> · <code>src/runtime/normalize.ts</code></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Universal hook SDK</h3>
      <p>Write new guardrails and lifecycle hooks once with <code>runUniversalHook</code>. Incoming events auto-detect the calling harness and serialize back to the caller's exact stdout contract.</p>
      <p><code>src/runtime/serialize.ts</code></p>
    </td>
    <td width="50%" valign="top">
      <h3>Zero runtime dependencies</h3>
      <p>Pure TypeScript executed natively on Node.js &gt;= 24 with built-in modules only—fast subprocess startup for synchronous <code>PreToolUse</code> and <code>Stop</code> hooks.</p>
      <p><code>src/frontmatter.ts</code> · <code>src/logger.ts</code></p>
    </td>
  </tr>
</table>

## Quick start

Requires **Node.js >= 24** (runs `.ts` files natively) and **pnpm**.

```sh
# 1. Inspect a plugin or marketplace suite
node ./src/cli.ts inspect ~/code/cursor-plugins

# 2. Compile to Antigravity (referencing source runtime scripts in place)
node ./src/cli.ts compile ~/code/cursor-plugins --to antigravity --out ~/.gemini/config/plugins --bridge-self

# 3. Compile a single plugin to Claude Code or Codex
node ./src/cli.ts compile ~/code/cursor-plugins/plugins/my-plugin --to claude-code --out ./dist/claude
node ./src/cli.ts compile ~/code/cursor-plugins/plugins/my-plugin --to codex --out ./dist/codex
```

> **Note on Antigravity variables:** Plugin `mcp_config.json` files do not expand OS environment variables automatically. Any `${env:TOKEN}` in a remote server header or URL is compiled to `${TOKEN}` plus a `variables` declaration—fill it in on the plugin's Customizations settings page and enable the plugin.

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

### Compile plugins programmatically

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
<summary>CLI reference &amp; canonical hook events</summary>

### Commands

- `litemcp inspect <source-dir> [--json]` — summarize plugins, MCP servers, hook events, rules, skills, and agents.
- `litemcp compile <source-dir> --to <harness> --out <out-dir> [options]` — compile a single plugin or marketplace suite.
  - `--to <cursor|antigravity|claude-code|codex>`: target harness format.
  - `--out <dir>`: output directory (single plugin writes to `<dir>`; suites write `<dir>/<plugin-name>/`).
  - `--runtime <reference|copy>`: `reference` (default) resolves scripts against the source plugin directory; `copy` copies plugin runtime files into `--out`.
  - `--bridge-self`: embed the current `node <cli.ts>` path into generated hook commands so bridged hooks run without a global `litemcp` binary on `PATH`.
  - `--bridge-cmd <cmd>`: custom bridge binary/command name (defaults to `litemcp`).
  - `--registry`: when targeting `antigravity`, emit `plugins.json` in `--out`.
  - `--json`: machine-readable JSON output on stdout.
- `litemcp hook --from <harness> --to <harness> [options] (-- <command...> | --cmd-b64 <b64>)` — runtime stdin/stdout bridge.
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
pnpm run check
```

## License

[MIT](LICENSE)
