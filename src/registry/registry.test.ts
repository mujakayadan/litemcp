import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeTreeIntegrity } from "./integrity.ts";
import {
  addDependency,
  formatDependencyGraph,
  installDependencies,
  readLockfile,
  removeDependency,
  runWorkspaceAudit,
  writeWorkspaceManifest,
} from "./manager.ts";
import { auditLockfileDiff, resolveDependencyGraph } from "./resolver.ts";
import { maxSatisfying, satisfiesRange } from "./semver.ts";
import { buildSparseIndex, materializeMcpRegistryServer } from "./store.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCanonicalPlugin(
  dir: string,
  opts: {
    name: string;
    version: string;
    dependencies?: Record<string, string>;
    peerBinaries?: string[];
    mcpServers?: Record<string, unknown>;
    hooks?: Record<string, unknown[]>;
  },
): void {
  mkdirSync(join(dir, ".litemcp"), { recursive: true });
  writeFileSync(
    join(dir, ".litemcp", "plugin.json"),
    `${JSON.stringify(
      {
        name: opts.name,
        version: opts.version,
        description: `${opts.name} plugin`,
        ...(opts.dependencies ? { dependencies: opts.dependencies } : {}),
        ...(opts.peerBinaries ? { peerBinaries: opts.peerBinaries } : {}),
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  if (opts.mcpServers) {
    writeFileSync(
      join(dir, "mcp.json"),
      `${JSON.stringify({ mcpServers: opts.mcpServers }, null, 2)}\n`,
      "utf8",
    );
  }
  if (opts.hooks) {
    mkdirSync(join(dir, "hooks"), { recursive: true });
    writeFileSync(
      join(dir, "hooks", "hooks.json"),
      `${JSON.stringify({ version: 1, hooks: opts.hooks }, null, 2)}\n`,
      "utf8",
    );
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.LITEMCP_STORE_DIR;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("registry semver and integrity", () => {
  it("evaluates SemVer ranges and picks maxSatisfying", () => {
    expect(satisfiesRange("2.10.0", "^2.0.0")).toBe(true);
    expect(satisfiesRange("3.0.0", "^2.0.0")).toBe(false);
    expect(satisfiesRange("1.2.5", "~1.2.0")).toBe(true);
    expect(satisfiesRange("1.3.0", "~1.2.0")).toBe(false);
    expect(satisfiesRange("0.5.1", ">=0.5.0 <0.6.0")).toBe(true);
    expect(maxSatisfying(["1.0.0", "2.1.0", "2.10.0", "3.0.0"], "^2.0.0")).toBe("2.10.0");
  });

  it("computes deterministic tree hashes and ignores transient directories", () => {
    const dir = makeTempDir("litemcp-integrity-");
    createCanonicalPlugin(dir, { name: "alpha", version: "1.0.0" });
    const h1 = computeTreeIntegrity(dir);
    expect(h1).toMatch(/^sha256-[0-9a-f]{64}$/);

    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "junk.txt"), "ignored", "utf8");
    mkdirSync(join(dir, ".litemcp"), { recursive: true });
    writeFileSync(join(dir, ".litemcp", "dispatch-cursor.json"), "{}", "utf8");
    expect(computeTreeIntegrity(dir)).toBe(h1);

    writeFileSync(join(dir, "extra.txt"), "changed", "utf8");
    expect(computeTreeIntegrity(dir)).not.toBe(h1);
  });
});

describe("DAG resolver, sparse index, lockfile, and audit", () => {
  it("builds a sparse index, resolves transitive DAG in topological order, installs frozen, and prunes on remove", async () => {
    process.env.LITEMCP_STORE_DIR = makeTempDir("litemcp-store-");
    const suiteDir = makeTempDir("litemcp-suite-");
    const pluginsDir = join(suiteDir, "plugins");

    createCanonicalPlugin(join(pluginsDir, "ops-core"), {
      name: "ops-core",
      version: "2.10.0",
      hooks: {
        beforeShell: [{ command: "node guard.ts" }],
      },
    });
    createCanonicalPlugin(join(pluginsDir, "ops-github"), {
      name: "ops-github",
      version: "1.4.0",
      dependencies: { "ops-core": "^2.0.0" },
      peerBinaries: ["node"],
      mcpServers: {
        "ops-github-read": { command: "node", args: ["server.ts"] },
      },
    });
    createCanonicalPlugin(join(pluginsDir, "ops-scaffold"), {
      name: "ops-scaffold",
      version: "1.2.0",
      dependencies: { "ops-core": "^2.0.0", "ops-github": "^1.0.0" },
      mcpServers: {
        "ops-scaffold-read": { command: "node", args: ["scaffold.ts"] },
      },
    });
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      `${JSON.stringify(
        {
          name: "tickit",
          plugins: ["plugins/ops-core", "plugins/ops-github", "plugins/ops-scaffold"],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const indexPath = join(suiteDir, "registry", "index.json");
    const index = buildSparseIndex(suiteDir, { name: "tickit", outPath: indexPath });
    expect(Object.keys(index.packages).sort()).toEqual(["ops-core", "ops-github", "ops-scaffold"]);
    expect(existsSync(indexPath)).toBe(true);

    const workspace = makeTempDir("litemcp-ws-");
    const addRes = await addDependency(workspace, "ops-scaffold@^1.0.0", {
      registries: { tickit: { type: "sparse-index", url: indexPath } },
    });

    expect(addRes.graph.order).toEqual(["ops-core", "ops-github", "ops-scaffold"]);
    expect(
      addRes.escalations.some((e) => e.kind === "new-hook-event" && e.severity === "high"),
    ).toBe(true);

    const treeText = formatDependencyGraph(addRes.graph);
    expect(treeText).toContain("ops-scaffold@1.2.0");
    expect(treeText).toContain("ops-github@1.4.0");
    expect(treeText).toContain("ops-core@2.10.0");

    const outCompile = makeTempDir("litemcp-compile-");
    const frozenRes = await installDependencies(workspace, {
      frozenLockfile: true,
      to: ["cursor"],
      outDir: outCompile,
    });
    expect(frozenRes.graph.order).toEqual(["ops-core", "ops-github", "ops-scaffold"]);
    expect(
      existsSync(join(outCompile, "cursor", "ops-github", ".cursor-plugin", "plugin.json")),
    ).toBe(true);

    const audit = runWorkspaceAudit(workspace);
    expect(audit.ok).toBe(true);
    expect(audit.checkedPackages).toBe(3);
    expect(audit.missingBinaries).toHaveLength(0);

    // Tampering with store breaks frozen install and audit.
    const coreLock = readLockfile(workspace)?.packages["ops-core"];
    expect(coreLock).toBeDefined();
    const coreDir = frozenRes.graph.materializedDirs["ops-core"] ?? "";
    writeFileSync(join(coreDir, "tampered.txt"), "evil", "utf8");
    await expect(installDependencies(workspace, { frozenLockfile: true })).rejects.toThrow(
      /Integrity mismatch/,
    );
    expect(runWorkspaceAudit(workspace).ok).toBe(false);

    // Restore clean store for remove test.
    rmSync(join(coreDir, "tampered.txt"));
    const removed = await removeDependency(workspace, "ops-scaffold");
    expect(removed.graph.order).toEqual([]);
    expect(Object.keys(readLockfile(workspace)?.packages ?? {})).toEqual([]);
  });

  it("rejects incompatible SemVer ranges, cycles, MCP server collisions, and floating git refs", async () => {
    process.env.LITEMCP_STORE_DIR = makeTempDir("litemcp-store-conflict-");
    const suiteDir = makeTempDir("litemcp-conflict-suite-");
    const pluginsDir = join(suiteDir, "plugins");

    createCanonicalPlugin(join(pluginsDir, "a"), {
      name: "a",
      version: "1.0.0",
      dependencies: { shared: "^1.0.0" },
      mcpServers: { same: { command: "node", args: ["a.ts"] } },
    });
    createCanonicalPlugin(join(pluginsDir, "b"), {
      name: "b",
      version: "1.0.0",
      dependencies: { shared: "^2.0.0" },
    });
    createCanonicalPlugin(join(pluginsDir, "shared"), {
      name: "shared",
      version: "1.5.0",
    });
    createCanonicalPlugin(join(pluginsDir, "cyc-a"), {
      name: "cyc-a",
      version: "1.0.0",
      dependencies: { "cyc-b": "^1.0.0" },
    });
    createCanonicalPlugin(join(pluginsDir, "cyc-b"), {
      name: "cyc-b",
      version: "1.0.0",
      dependencies: { "cyc-a": "^1.0.0" },
    });
    createCanonicalPlugin(join(pluginsDir, "collider"), {
      name: "collider",
      version: "1.0.0",
      mcpServers: { same: { command: "node", args: ["c.ts"] } },
    });
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      `${JSON.stringify({
        name: "conflict-test",
        plugins: [
          "plugins/a",
          "plugins/b",
          "plugins/shared",
          "plugins/cyc-a",
          "plugins/cyc-b",
          "plugins/collider",
        ],
      })}\n`,
      "utf8",
    );
    const indexPath = join(suiteDir, "index.json");
    buildSparseIndex(suiteDir, { outPath: indexPath });

    const ws = makeTempDir("litemcp-ws-conflict-");
    await expect(
      resolveDependencyGraph(
        {
          version: 1,
          registries: { local: { type: "sparse-index", url: indexPath } },
          dependencies: { a: "^1.0.0", b: "^1.0.0" },
        },
        ws,
      ),
    ).rejects.toThrow(/Version conflict for "shared"/);

    await expect(
      resolveDependencyGraph(
        {
          version: 1,
          registries: { local: { type: "sparse-index", url: indexPath } },
          dependencies: { "cyc-a": "^1.0.0" },
        },
        ws,
      ),
    ).rejects.toThrow(/Dependency cycle detected/);

    await expect(
      resolveDependencyGraph(
        {
          version: 1,
          registries: { local: { type: "sparse-index", url: indexPath } },
          dependencies: { a: "^1.0.0", collider: "^1.0.0" },
        },
        ws,
      ),
    ).rejects.toThrow(/MCP server collision: "same"/);

    await expect(
      resolveDependencyGraph(
        {
          version: 1,
          dependencies: { floating: "git+https://example.com/repo.git#main" },
        },
        ws,
      ),
    ).rejects.toThrow(/40-character commit SHA/);
  });

  it("flags permission escalations on upgrade and wraps official MCP Registry server.json", async () => {
    process.env.LITEMCP_STORE_DIR = makeTempDir("litemcp-store-mcp-");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          server: {
            name: "io.github.example/time",
            version: "1.0.0",
            description: "Time MCP server",
            packages: [{ registryType: "npm", identifier: "@example/time-mcp", version: "1.0.0" }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const mat = await materializeMcpRegistryServer("io.github.example/time", "1.0.0");
    expect(mat.resolved).toBe("mcp:io.github.example/time@1.0.0");
    expect(mat.plugin.mcpServers[0]?.command).toBe("npx");
    expect(mat.plugin.mcpServers[0]?.args).toEqual(["-y", "@example/time-mcp@1.0.0"]);

    const escalations = auditLockfileDiff(
      {
        version: 1,
        packages: {
          demo: {
            name: "demo",
            version: "1.0.0",
            resolved: "file:./demo",
            integrity: "sha256-0000",
            dependencies: {},
            peerBinaries: [],
            permissions: {
              mcpTiers: ["read"],
              hookEvents: [],
              mcpServers: ["demo-read"],
              binaries: [],
            },
            provides: {
              mcpServers: ["demo-read"],
              hookEvents: [],
              skills: [],
              rules: [],
              agents: [],
            },
          },
        },
      },
      {
        version: 1,
        packages: {
          demo: {
            name: "demo",
            version: "1.1.0",
            resolved: "file:./demo",
            integrity: "sha256-1111",
            dependencies: {},
            peerBinaries: [],
            permissions: {
              mcpTiers: ["read", "privileged"],
              hookEvents: ["beforeShell"],
              mcpServers: ["demo-read", "demo-privileged"],
              binaries: [],
            },
            provides: {
              mcpServers: ["demo-read", "demo-privileged"],
              hookEvents: ["beforeShell"],
              skills: [],
              rules: [],
              agents: [],
            },
          },
        },
      },
    );
    expect(escalations.some((e) => e.kind === "new-hook-event" && e.severity === "high")).toBe(
      true,
    );
    expect(escalations.some((e) => e.kind === "new-mcp-tier" && e.severity === "high")).toBe(true);
    expect(escalations.some((e) => e.kind === "new-mcp-server" && e.severity === "warn")).toBe(
      true,
    );

    const ws = makeTempDir("litemcp-ws-empty-");
    writeWorkspaceManifest(ws, { version: 1, dependencies: {} });
    const res = await installDependencies(ws);
    expect(res.graph.order).toEqual([]);
  });
});
