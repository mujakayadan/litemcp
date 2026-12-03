# litemcp

Compatibility library, compiler, and runtime hook bridge for AI coding harnesses (`cursor`, `antigravity`, `claude-code`, `codex`).

Like `litellm` normalizes LLM provider APIs, `litemcp` normalizes coding harness extensions—lifecycle hooks, MCP server configurations, rules, skills, subagents, and plugin bundles.

## Why

Different coding harnesses expose incompatible plugin formats and runtime hook contracts:

- **Plugin layouts**: `.cursor-plugin/plugin.json` + `mcp.json` + `hooks/hooks.json` (Cursor) vs. root `plugin.json` + `mcp_config.json` + `hooks.json` (Antigravity) vs. `.claude-plugin/plugin.json` + `.mcp.json` (Claude Code) vs. `AGENTS.md` + `.codex/config.toml` (Codex).
- **MCP placeholders**: `${CURSOR_PLUGIN_ROOT}` and `${env:TOKEN}` vs. absolute paths, inherited stdio env, and declared `variables`.
- **Lifecycle hooks**: Different event names (`beforeShellExecution` vs. `PreToolUse`), matcher semantics (shell command regex vs. tool name), payload casing (`hook_event_name` / `command` vs. `hookEventName` / `toolCall.args.CommandLine`), and stdout decision schemas (`permission` vs. `decision` / `injectSteps`).

`litemcp` bridges both **compile-time packaging** and **runtime hook execution** with zero runtime npm dependencies.

## Requirements

- Node.js `>= 24` (runs `.ts` files natively)
- `pnpm` `11.x` for development

## CLI

```sh
# Inspect a plugin or marketplace suite
node ./src/cli.ts inspect ~/code/my-cursor-plugins

# Compile a plugin or marketplace suite to Antigravity
node ./src/cli.ts compile ~/code/my-cursor-plugins --to antigravity --out ~/.gemini/config/plugins --bridge-self

# Runtime hook bridge (reads host stdin JSON, invokes target-harness hook, emits host stdout JSON)
node ./src/cli.ts hook --from antigravity --to cursor --event beforeShell --plugin-root /path/to/plugin -- node ./lib/core/run-guard.ts beforeShellExecution
node ./src/cli.ts hook --from antigravity --to cursor --event stop --plugin-root /path/to/plugin --cmd-b64 <base64>
```

### Options

- `--to <cursor|antigravity|claude-code|codex>`: Target harness format.
- `--out <dir>`: Output directory (single plugin writes directly to `<dir>`; marketplace/suite writes `<dir>/<plugin-name>/`).
- `--runtime <reference|copy>`: `reference` (default) resolves runtime scripts against the source plugin directory; `copy` copies plugin runtime files into the output directory.
- `--bridge-self`: Uses the current `node <cli.ts>` invocation inside generated hook bridge commands so compiled plugins work without a global `litemcp` install.
- `--bridge-cmd <cmd>`: Custom bridge binary/command name (defaults to `litemcp`).
- `--registry`: When targeting `antigravity`, writes `plugins.json` in `--out`.
- `--match-command <regex>` / `--match-command-b64 <b64>`: Regex filter matched against shell command text (base64 variant avoids shell quoting issues).
- `--cmd-b64 <b64>`: Base64-encoded child hook command for `litemcp hook` when the command contains shell metacharacters or quotes.

## Library API

```ts
import {
  bridgeHook,
  compilePlugin,
  compileSuite,
  normalizeHookInput,
  readPlugin,
  runUniversalHook,
} from "litemcp";
```

- **Write portable hooks once**: `runUniversalHook(handlers, options)` normalizes stdin from Cursor, Antigravity, or Claude Code into `CanonicalHookInput` and serializes `CanonicalHookResult` to the caller's contract.
- **Bridge existing hooks**: `bridgeHook(rawInput, options)` translates live payloads between harnesses without modifying existing hook scripts.
- **Compile plugins & suites**: `readPlugin`, `compilePlugin`, and `compileSuite` convert manifests, MCP configs, hooks, rules, skills, and subagents across harnesses.

## Development

```sh
pnpm install
pnpm run format
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run check
```
