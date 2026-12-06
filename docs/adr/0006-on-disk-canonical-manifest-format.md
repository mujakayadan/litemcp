# 0006. On-disk canonical manifest format (`.litemcp/`)

## Status

Proposed

## Context

`litemcp` previously used Cursor's `.cursor-plugin/` directory layout as its de facto multi-plugin source input (`FR-01`), converting Cursor-specific placeholders (`${CURSOR_PLUGIN_ROOT}`), hook event names (`beforeShellExecution`, `beforeMCPExecution`), and `.mdc` rule extensions at compile time. Now that `tickit` (formerly `cursor-ops-plugins`) is canonical by default with no backward-compatibility shims, `litemcp` needs a first-class, harness-neutral on-disk source specification (`FR-10`, `FR-11`) that cleanly separates source authoring from all target harness dialects—including `--to cursor`.

Root `plugin.json` cannot serve as the canonical identifier because Antigravity already uses root `plugin.json` (`isAntigravityPluginDir` checks `plugin.json` when `.cursor-plugin` is absent).

## Decision

Adopt `.litemcp/suite.json` (suite root) and `.litemcp/plugin.json` (per-plugin manifest) as the native on-disk canonical format for `litemcp`, detected with highest priority in `detectPluginHarness` and `discoverPlugins`:

1. **Suite manifest (`.litemcp/suite.json`):** Declares suite metadata (`name`, `version`, `description`, `owner`), ordered plugin entries (`plugins: [{ name, source }]`), and optional in-process HTTP hub configuration (`hub: { entry, portEnv, tokenFile }`).
2. **Plugin manifest (`.litemcp/plugin.json`):** Declares `name`, `displayName`, `version`, `description`, `author`, `license`, `keywords`, `homepage`, `repository`, and `disabled`.
3. **Canonical `mcp.json`:** Uses `${PLUGIN_ROOT}` for local script roots and `${env:VAR}` for secret/token indirection (never literal secrets).
4. **Canonical `hooks/hooks.json`:** Keyed by `CanonicalHookEvent` (`sessionStart`, `beforePrompt`, `beforeShell`, `beforeMcp`, `afterShell`, `afterMcp`, `afterFileEdit`, `preToolUse`, `postToolUse`, `stop`), invoking canonical scripts expecting `CanonicalHookInput` on stdin and emitting `CanonicalHookResult` on stdout.
5. **Canonical `rules/*.md`, `skills/*/SKILL.md`, and `agents/*.md`:** Markdown with `trigger` (`always_on | glob | model_decision | manual`), `globs`, `description`, and agent `readonly` / `tools` metadata.
6. **`canonical` harness adapter:** `src/adapters/canonical.ts` exports `isCanonicalPluginDir`, `discoverCanonicalSuitePlugins`, `readCanonicalPlugin`, and `compileToCanonical`; `litemcp hook --from canonical` passes canonical JSON cleanly without legacy translation.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Keep `.cursor-plugin/` as the on-disk source format | Zero parser additions in `litemcp` | Ties source suite naming, `${CURSOR_PLUGIN_ROOT}`, `.mdc` rules, and `beforeShellExecution` events to Cursor indefinitely | Conflicts with canonical-by-default positioning across harnesses |
| Root `plugin.json` + `marketplace.json` | Shorter paths | Directly collides with Antigravity root `plugin.json` auto-detection (`isAntigravityPluginDir`) | Ambiguous format detection in `detectPluginHarness` |
| YAML-based manifest (`litemcp.yaml`) | Concise syntax | Requires writing and maintaining a full YAML parser under Node built-in-only constraints (`ADR-0002`) | Unnecessary parser complexity; JSON + Markdown frontmatter stays deterministic |

## Consequences

- Easier: Every harness target—including Cursor (`--to cursor`)—compiles symmetrically from one harness-neutral source schema; hook scripts in `tickit` no longer couple to Cursor event names or stdin shapes (`T-013`, `T-014`).
- Harder: Cursor becomes a compiled target (`litemcp compile ... --to cursor`) rather than loading the git checkout uncompiled (`T-017`, `T-018`).
