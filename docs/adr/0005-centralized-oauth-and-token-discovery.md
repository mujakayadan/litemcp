# 0005. Centralized OAuth 2.1 PKCE and local token discovery

## Status

Accepted

## Context

Two distinct authentication boundaries exist (`FR-06`, `NFR-04`):
1. Local client to loopback HTTP hub (`127.0.0.1`), where clients already run under the same OS user account.
2. Client or proxy to remote HTTP MCP servers (or cloud OAuth resources) that respond with HTTP `401 Unauthorized` and standard MCP OAuth metadata.

Forcing browser popups for local loopback tokens creates unnecessary failures in headless/non-interactive runs, whereas lacking browser OAuth leaves harnesses without native MCP OAuth support unable to authenticate to remote servers.

## Decision

1. Resolve local loopback bearer credentials silently in `litemcp mcp-proxy` in priority order: explicit `--header-env`, `--token-env <NAME>` reading `process.env`, then `--token-file <path>` (expanded from `~/` with `0600` owner-only expectation) (`FR-04`, `NFR-04`). Never embed credentials inside compiled JSON or log messages.
2. When an upstream HTTP MCP server returns HTTP `401 Unauthorized` and OAuth discovery applies (or `--oauth` is active), `litemcp mcp-proxy` executes standard OAuth 2.1 Authorization Code + PKCE (`S256`) (or RFC 8628 Device Authorization Grant via `--oauth-device`) in a central flow: discover RFC 9728 Protected Resource Metadata (including path-suffixed discovery) / RFC 8414 Authorization Server Metadata, resolve a client ID via `--oauth-client-id` / `LITEMCP_OAUTH_CLIENT_ID`, dynamic client registration, or Client ID Metadata Document (`oauth/client.json`), pass the RFC 8707 `resource` parameter, include `offline_access` when supported by the authorization server, open an ephemeral `127.0.0.1` callback listener, launch the system browser once (printing the URL to stderr as fallback), cache access and refresh tokens in a `0600` per-user cache file keyed by resource origin, refresh expired tokens transparently, and share the session across all harnesses (`FR-06`).

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Rely exclusively on each host harness to implement MCP OAuth 2.1 | Zero OAuth code in `litemcp` | Antigravity plugin configs, Codex, Gemini CLI, and OpenCode differ in OAuth support; users re-authenticate per harness | Fails cross-harness consistency and central SSO goal (`FR-06`) |
| Store plaintext OAuth tokens inside each harness config file | Simple replay | Leaks credentials across multiple files and bypasses token refresh | Violates `NFR-04` and breaks token rotation |

## Consequences

- Easier: One browser login works across all harnesses; local daemon IPC requires zero prompts (`T-006`, `T-007`).
- Harder: `litemcp mcp-proxy` must handle browser launch timeouts safely in non-interactive shells (`T-007`) and protect the `0600` OAuth cache against malformed JSON or token leakage in logs (`T-013`).
