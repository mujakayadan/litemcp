# litemcp runbook

| | |
| --- | --- |
| Service owner | Repository maintainer (`mujakayadan`) |
| On-call rotation | Maintainer triage via GitHub Issues (`mujakayadan/litemcp`) |
| Escalation | Open a high-priority issue or revert offending PR on `dev` |
| Dashboards | GitHub Actions (`ci.yml`), `litemcp doctor --json`, canonical hub `GET /health` |

## Deploy

Changes follow one-way GitOps branching (`mujakayadan/<type>/<name>` -> `dev` via squash merge, then `dev` -> `main` promotion PR; `.github/workflows/release.yml` tags `vX.Y.Z` directly on `main` with no reverse sync PRs). CI (`verify` on `ubuntu-latest` and `windows-latest`) runs `pnpm run check` and `pnpm run build` on every push and pull request.

Local workstation bundle update (from canonical `.litemcp/suite.json` source such as `tickit`):

```sh
pnpm run check
pnpm run build
node ./src/cli.ts compile ~/code/tickit --to antigravity --out ~/.gemini/config/plugins --bridge-self --multiplex --stdio-env-proxy --token-file ~/.litemcp/serve.token
node ./src/cli.ts compile ~/code/tickit --to cursor --out ~/.cursor/plugins/local --bridge-self --multiplex
node ./src/cli.ts serve --config ~/code/tickit --token-file ~/.litemcp/serve.token
node ./src/cli.ts doctor --dir ~/.gemini/config/plugins --probe-url http://127.0.0.1:47821/health
```

Verify output shows exit code `0`, `dist/` compiles cleanly, and `litemcp doctor` reports `ok: true` with zero broken dispatch paths or missing token sources.

Standalone repository hooks setup (in any target repository):

```sh
node ./src/cli.ts hooks init .
node ./src/cli.ts hooks install . --bridge-self
node ./src/cli.ts hooks list .
node ./src/cli.ts hooks test . --event beforeShell --command "git commit --no-verify -m x"
```

Decentralized package registry & lockfile workflow:

```sh
node ./src/cli.ts publish-index ~/code/tickit --out ~/code/tickit/registry/index.json
node ./src/cli.ts add ops-scaffold@^1.0.0 . --registry tickit=~/code/tickit/registry/index.json
node ./src/cli.ts install . --frozen-lockfile --to cursor --out ./dist/cursor
node ./src/cli.ts graph .
node ./src/cli.ts audit .
```

MoE Decision Router CLI and loopback hub usage:

```sh
node ./src/cli.ts route "open a pull request and check vercel deployment" --source ~/code/tickit/registry/index.json --json
curl -sS -X POST http://127.0.0.1:47821/route -H "Authorization: Bearer $OPS_MCP_TOKEN" -H "Content-Type: application/json" -d '{"query":"check vercel deployment logs"}'
```

## Rollback

- **Code regression in `dev`:** Open a revert PR targeting `dev` (`git revert <sha>`) and merge once `verify` passes on both Ubuntu and Windows.
- **Released npm/package regression:** Trigger a `hotfix` branch from `dev`, cherry-pick the fix, squash-merge to `dev`, and promote `dev` -> `main` so `release.yml` cuts the next patch tag directly on `main`.
- **Workstation compiled bundle rollback:** Re-run `litemcp compile` from the prior good tag or remove `--multiplex` / `--stdio-env-proxy` flags to regenerate vanilla per-plugin configs without deleting user state in harness `config.json`.
- **Standalone repository hooks rollback:** Run `litemcp hooks uninstall [repo-dir]` (preview with `--dry-run`) to remove only litemcp-managed dispatcher entries and `.litemcp/dispatch-*.json` manifests while preserving user-defined hooks and unrelated harness settings.

## Configuration and secrets

- `OPS_MCP_TOKEN` or `--token-env <ENV>`: Shared Bearer secret for loopback HTTP MCP calls, read from OS `process.env` at runtime. Never write literal tokens into `mcp_config.json`, `hooks.json`, or logs.
- `--token-file <path>` (e.g. `~/.ops/serve.token` or `~/.litemcp/serve.token`): Local owner-only (`0600`) token file created when no env var is exported. Rotate by stopping the hub (`POST /shutdown`), deleting or replacing the token file, and restarting `litemcp serve` (or allowing `--autostart` to recreate/reload it).
- OAuth 2.1 cache (`~/.litemcp/oauth-cache.json` or `$XDG_CONFIG_HOME/litemcp/oauth-cache.json`): Stores PKCE access and refresh tokens with `0600` permissions keyed by upstream resource URL. Rotate or clear by deleting the file and triggering a fresh browser consent flow on the next MCP request.
- Optional remote MoE decision provider credentials (only required when overriding the default zero-network `lexical` provider via `--provider`): `CLEF_DECISION_URL` / `CLEF_API_KEY`, `JEV_API_KEY` (`JEV_DECISION_URL`), and `GEMINI_API_KEY` (`GEMINI_DECISION_URL`). Never log or persist API keys in compiled manifests.

## Monitoring and alerts

| Alert | Severity | Meaning | First response |
| --- | --- | --- | --- |
| `CiVerifyFailed` | High | `pnpm run check` or `pnpm run build` failed on Ubuntu or Windows | Read the failing `verify` job log, reproduce with `pnpm run check`, and push a fix |
| `DispatcherManifestDrift` | Medium | `litemcp doctor` detects missing hook target scripts or invalid `.litemcp-hooks.json` | Re-run `litemcp compile ... --multiplex` and recheck with `litemcp doctor` |
| `HttpHubUnreachable` | Medium | `GET /health` on `127.0.0.1` fails or times out and `--autostart` could not recover | Run `litemcp doctor --probe-url http://127.0.0.1:47821/health` and inspect hub stderr logs |
| `LocalAuthUnauthorized` | Medium | Loopback HTTP hub returns `401 unauthorized` (`none` or `mismatch`) | Confirm `OPS_MCP_TOKEN` or `--token-file` matches the running hub's token; restart hub if rotated |
| `OAuthFlowStalled` | Low | Browser OAuth 2.1 PKCE callback timed out waiting for user consent | Copy the printed auth URL from stderr into a browser or re-run in an interactive session |

## Incident response

1. **Triage:** Run `litemcp doctor --json` and inspect stderr logs from `litemcp dispatch` or `litemcp serve` (no secret values appear in logs).
2. **Containment:** Stop any unhealthy canonical hub with `POST http://127.0.0.1:<port>/shutdown` (authorized) or process signal; for hook lockups, set `--concurrency 1` or temporarily remove `_litemcp-dispatcher`.
3. **Recovery:** Regenerate target bundles with `litemcp compile` and restart the hub; reload the host coding harness window.
4. **Follow-up:** Add a regression test in `src/**/*.test.ts` covering the root cause before closing the issue.

## Backup and restore

All authored source code, templates, and documentation live in Git (`mujakayadan/litemcp`). Compiled target directories (`dist/`, `<out-dir>/`) are derived artifacts regenerated deterministically by `pnpm run build` and `litemcp compile`. Local OAuth caches (`oauth-cache.json`) are reconstructible by re-authenticating via browser PKCE.

## Disaster recovery

On complete workstation loss or clean machine setup:
1. Install Node.js `>= 24` and `pnpm`.
2. Clone `mujakayadan/litemcp`, run `pnpm install --frozen-lockfile && pnpm run check && pnpm run build`.
3. Compile source plugin suites with `litemcp compile <source> --to <harness> --out <dir> --multiplex --stdio-env-proxy`.
4. Verify with `litemcp doctor --dir <dir>`. Recovery time objective (`RTO`) is under 15 minutes; recovery point objective (`RPO`) equals the latest Git commit pushed to `origin` (`0` data loss for committed changes).

## Routine operations

- **Weekly dependency and toolchain review:** Inspect `biome`, `typescript`, `vitest`, and `@types/node` updates in pinned `package.json`; apply via reviewed PRs passing `ci.yml`.
- **Periodic token hygiene:** Audit file permissions (`0600`) on `~/.litemcp/oauth-cache.json` and local token files using `litemcp doctor`.
- **Architecture drift check:** Run `architecture_check` and `mermaid_preview` before merging changes that add CLI subcommands, runtime transport modes, or adapters.

## Worker readiness and recovery

Run `litemcp doctor --probe-tool control/control_status --json` inside the worker environment. The request uses authenticated tools/list at the fixed loopback hub on port 47821 and refuses redirects. Set `--token-env NAME` to use a credential variable other than OPS_MCP_TOKEN. Missing credentials, absent tools and malformed responses fail the check. Verify the intended read separately through the selected provider. Repository-only work needs no provider probe.

A timed-out stdio call fails once. Its backend drains outstanding calls, rejects new calls while draining and starts a new child on the next request after drain. Other backends remain active. The hub does not replay requests. Recheck scope and permissions before retrying an idempotent read. Reconcile ambiguous writes manually.
