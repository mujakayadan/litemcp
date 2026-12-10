# 0008. Standalone repository hooks and in-process built-in guards

## Status

Accepted

## Context

Teams want to enforce repository-level guardrails—such as blocking `git commit --no-verify`, protecting sensitive paths (`.env`, private keys, `.git/**`), denying destructive shell commands, catching leaked credentials, and running `prek` checks on edited files—across multiple AI coding harnesses (`claude-code`, `cursor`, `antigravity`, `gemini-cli`, `codex`) without authoring a full plugin suite or duplicating harness-specific hook configs by hand.

Spawning external shell or Node.js subprocesses for every common guardrail on every `PreToolUse` or `beforeShell` event adds unnecessary process startup overhead. Meanwhile, writing hook definitions directly into `.claude/settings.json`, `.cursor/hooks.json`, `.antigravity/hooks.json`, `.gemini/settings.json`, or `.codex/hooks.json` risks overwriting user-defined settings and creates configuration drift across harnesses.

## Decision

Provide a standalone repository hook configuration (`litemcp.hooks.json` or `.litemcp/hooks.json`), a library of in-process built-in guardrails, a non-destructive cross-harness installer, and a local hook test runner under `litemcp hooks`:

1. **Declarative standalone config (`litemcp.hooks.json` / `.litemcp/hooks.json`):** Declares `version: 1`, optional target `harnesses`, and an ordered list of `hooks`. Each hook has a unique `id`, optional `enabled` flag, canonical `events`, optional `matchCommand`/`matchTool` regexes, `failClosed`, `timeoutSec`, and either a `builtin` identifier (with optional `config`) or a custom `command`.
2. **In-process built-in guards (`src/hooks/builtins.ts`):** Five zero-dependency built-in hooks execute directly inside `litemcp dispatch` without spawning child processes (except `prek-on-edit`, which invokes `prek` via shell-free `execFile` only when a repository `prek.toml` or `.pre-commit-config.yaml` exists):
   - `block-no-verify`: denies `git commit`, `git push`, or `git merge` commands attempting to bypass hooks (`--no-verify`, `-n`, `HUSKY=0`, `PREK_SKIP=`, `SKIP=`).
   - `protected-paths`: denies (or asks when configured) file edits and shell writes targeting sensitive paths (`.env`, `.env.*`, `*.pem`, `*.key`, `.git/**`, extendable via `config.paths`).
   - `shell-denylist`: denies destructive shell commands (`rm -rf /`, `rm -rf ~`, force pushes to `main`/`master`/`dev`, `git reset --hard`, `git clean -fd`, `chmod -R 777 /`, SQL `DROP TABLE`/`DROP DATABASE`, extendable via `config.patterns`).
   - `secret-pattern-guard`: scans commands, prompts, and serialized tool inputs for high-confidence secret patterns (AWS keys, GitHub tokens, Stripe live keys, PEM private key headers, Slack tokens) and reports only the rule name without echoing matched secret values.
   - `prek-on-edit`: runs `prek run --files <filePath>` via shell-free `execFile` with a bounded timeout on file edit events, returning truncated diagnostic output as agent context on failure and succeeding silently when `prek` or its config is absent.
3. **Non-destructive cross-harness installation (`litemcp hooks install` / `uninstall`):** Compiles per-harness dispatch manifests into `.litemcp/dispatch-<harness>.json` and merges litemcp-managed dispatcher entries into `.claude/settings.json`, `.cursor/hooks.json`, `.antigravity/hooks.json`, `.gemini/settings.json`, and `.codex/hooks.json`. All unrelated keys and user-defined hooks are preserved; repeated installs are idempotent, and `uninstall` removes only litemcp-managed entries and generated dispatch manifests.
4. **Local CLI lifecycle (`litemcp hooks`):** Exposes `init`, `install`, `uninstall`, `list`, and `test` subcommands with `--json` output and `--dry-run` support for safe inspection and verification before committing or running inside a coding harness.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Require a full `.litemcp/plugin.json` plugin bundle for repo hooks | Reuses `litemcp compile` directly | Forces repositories that only need guardrails to author plugin manifests, directory layouts, and compile targets | Excessive ceremony for repo-level safety hooks |
| Implement built-in guards as separate child scripts | Uniform subprocess path in `dispatch.ts` | Spawns N Node.js child processes per tool call and complicates distribution across repos | Adds avoidable latency on synchronous `PreToolUse` / `beforeShell` events |
| Overwrite target harness settings files on install | Simpler file writer | Destroys user-defined hooks and non-hook settings in `.claude/settings.json` and `.gemini/settings.json` | Unsafe in real developer repositories |

## Consequences

- Easier: Any repository can enable cross-harness safety guardrails in two commands (`litemcp hooks init && litemcp hooks install`) and verify them locally (`litemcp hooks test`) with zero subprocess overhead for built-in checks.
- Harder: `litemcp` maintains non-destructive JSON merge and removal logic for each hook-capable harness schema alongside the existing plugin compiler adapters.
