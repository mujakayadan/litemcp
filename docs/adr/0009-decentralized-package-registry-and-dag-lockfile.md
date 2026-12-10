# 0009. Decentralized package registry, DAG resolver, and content-addressed lockfile

## Status

Accepted

## Context

`litemcp` previously handled single plugins and whole-suite directories via `litemcp compile <source-dir>`, assuming a developer cloned an entire plugin repository locally. As agent suites grow (such as `tickit`'s 26+ provider, review, and scaffolding plugins) and teams mix local plugins, pinned Git plugins, and official MCP Registry servers (`registry.modelcontextprotocol.io`), repositories need:

1. **Selective installation with transitive dependency resolution** (e.g. installing `ops-scaffold` automatically pulls `ops-github`, `ops-architecture`, `ops-mermaid`, `ops-oss`, and `ops-core`).
2. **A flat single-version DAG**: unlike Node's nested `node_modules`, an AI coding harness cannot safely load two conflicting versions of the same plugin or two plugins declaring the same MCP server name.
3. **Supply-chain determinism and permission visibility**: agent plugins inject system rules, skills, MCP servers, and shell hooks. Teams need content-addressed SHA-256 lockfiles (`litemcp.lock`), full 40-character Git SHA pinning, frozen CI installs, and permission-escalation audits (`new-hook-event`, `new-mcp-tier`).
4. **Zero hosted backend overhead**: publishing a catalog must require only a static JSON sparse index (`index.json`) rather than operating a centralized binary registry server.

## Decision

Add a decentralized package manager, flat DAG solver, content-addressed store, and permission auditor under `src/registry/` and expose it through `litemcp`:

1. **Plugin dependency declarations (`.litemcp/plugin.json`):** Plugins may declare `dependencies` (`Record<string, string>` SemVer ranges) and `peerBinaries` (`string[]` required host CLIs checked during `audit`).
2. **Workspace manifest and lockfile (`litemcp.json` / `litemcp.lock`):**
   - `litemcp.json` declares `version: 1`, named `registries` (`sparse-index` / `local` / `mcp-registry`), optional `harnesses`, and root `dependencies`.
   - `litemcp.lock` records exact resolved versions, immutable source URIs (`file:`, `git+<url>#<40-char-sha>`, `mcp:<server>@<version>`), SHA-256 tree integrity hashes (`sha256-<hex>`), dependency edges, `peerBinaries`, and extracted `permissions` / `provides` metadata.
3. **Flat single-version DAG solver (`src/registry/resolver.ts`):** Resolves transitive dependencies, rejects incompatible SemVer ranges across parents, detects dependency cycles via DFS, and fails fast on MCP server name collisions.
4. **Content-addressed store (`~/.litemcp/store/<sha256>` or `LITEMCP_STORE_DIR`):** Materializes local directories, SHA-pinned Git checkouts (refusing floating branches/tags), and official MCP Registry `server.json` entries into immutable content-addressed directories that feed directly into `litemcp compile`.
5. **CLI workflow:**
   - `litemcp publish-index <suite-dir> [--out <path>]`: emits a static sparse `index.json` for any canonical suite (such as `tickit`).
   - `litemcp add <spec>` / `litemcp remove <name>` / `litemcp install [--frozen-lockfile]` / `litemcp graph` / `litemcp audit`.

## Alternatives considered

| Option | Pros | Cons | Why not |
| --- | --- | --- | --- |
| Build a hosted central artifact registry server | Traditional `npm publish` UX | High operational and security liability; duplicates npm/PyPI/Git/OCI hosting | Unnecessary when static sparse indexes + Git SHAs + official MCP Registry cover all artifacts |
| Allow nested multi-version dependencies like npm | Avoids SemVer range conflicts | Coding harnesses share one flat MCP server namespace and hook pipeline; duplicate plugins corrupt state | Flat single-version DAG guarantees deterministic tool names and hook precedence |

## Consequences

- Easier: Repositories can selectively adopt subsets of plugins and MCP servers with reproducible `litemcp.lock` pins, dependency visualization (`litemcp graph`), and permission-escalation checks (`litemcp audit`).
- Harder: Plugin maintainers must bump compatible SemVer ranges cleanly when breaking shared core plugins, and Git dependencies require full 40-character commit SHAs.
