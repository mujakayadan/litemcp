import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readPlugin } from "../compiler.ts";
import { computeTreeIntegrity, extractPluginMetadata } from "./integrity.ts";
import { maxSatisfying, satisfiesRange } from "./semver.ts";
import { getCachedPackageDir, loadSparseIndex, materializeSource } from "./store.ts";
import type {
  AuditReport,
  GraphEdge,
  LitemcpLockfile,
  LockfilePackage,
  PackageSourceSpec,
  PermissionEscalation,
  ResolvedGraph,
  SparseIndex,
  SparseIndexEntry,
  WorkspaceManifest,
} from "./types.ts";

interface LoadedRegistry {
  name: string;
  baseDir: string;
  index: SparseIndex;
}

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

function parseDirectSpec(spec: string): PackageSourceSpec | undefined {
  const trimmed = spec.trim();
  if (trimmed.startsWith("file:")) {
    return { type: "local", path: trimmed.slice("file:".length) };
  }
  if (trimmed.startsWith("git+")) {
    const body = trimmed.slice("git+".length);
    const hashIdx = body.lastIndexOf("#");
    if (hashIdx === -1) {
      throw new Error(`Git specifier "${spec}" must include #<40-char-sha>.`);
    }
    const url = body.slice(0, hashIdx);
    const refAndSubdir = body.slice(hashIdx + 1);
    const sepIdx = refAndSubdir.indexOf("::");
    const ref = sepIdx === -1 ? refAndSubdir : refAndSubdir.slice(0, sepIdx);
    const subdir = sepIdx === -1 ? undefined : refAndSubdir.slice(sepIdx + 2);
    if (!GIT_SHA_RE.test(ref)) {
      throw new Error(
        `Git specifier "${spec}" must pin a full 40-character commit SHA (got "${ref}").`,
      );
    }
    return { type: "git", url, ref, subdir: subdir || undefined };
  }
  if (trimmed.startsWith("mcp:")) {
    const rest = trimmed.slice("mcp:".length);
    const atIdx = rest.lastIndexOf("@");
    if (atIdx <= 0) {
      throw new Error(
        `MCP Registry specifier "${spec}" must be formatted as mcp:<server>@<version>.`,
      );
    }
    return {
      type: "mcp-registry",
      serverName: rest.slice(0, atIdx),
      version: rest.slice(atIdx + 1),
    };
  }
  return undefined;
}

interface CandidatePackage {
  pkg: LockfilePackage;
  dirPath: string;
}

function findRegistryMatch(
  pkgName: string,
  range: string,
  registries: LoadedRegistry[],
): { registryName: string; baseDir: string; entry: SparseIndexEntry } | undefined {
  for (const reg of registries) {
    const entries = reg.index.packages[pkgName];
    if (!entries || entries.length === 0) continue;
    const versions = entries.map((e) => e.version);
    const picked = maxSatisfying(versions, range);
    if (!picked) continue;
    const entry = entries.find((e) => e.version === picked);
    if (entry) return { registryName: reg.name, baseDir: reg.baseDir, entry };
  }
  return undefined;
}

function sourceFromResolvedString(resolved: string, subdir?: string): PackageSourceSpec {
  if (resolved.startsWith("file:")) {
    return { type: "local", path: resolved.slice("file:".length) };
  }
  if (resolved.startsWith("git+")) {
    const body = resolved.slice("git+".length);
    const hashIdx = body.lastIndexOf("#");
    const url = body.slice(0, hashIdx);
    const ref = body.slice(hashIdx + 1);
    return { type: "git", url, ref, subdir };
  }
  if (resolved.startsWith("mcp:")) {
    const rest = resolved.slice("mcp:".length);
    const atIdx = rest.lastIndexOf("@");
    return {
      type: "mcp-registry",
      serverName: rest.slice(0, atIdx),
      version: rest.slice(atIdx + 1),
    };
  }
  throw new Error(`Unsupported resolved URI "${resolved}" in lockfile.`);
}

async function resolvePackageSpec(
  pkgName: string,
  spec: string,
  workspaceDir: string,
  registries: LoadedRegistry[],
  existingLock: LitemcpLockfile | undefined,
  frozenLockfile: boolean,
): Promise<CandidatePackage> {
  const locked = existingLock?.packages[pkgName];
  const direct = parseDirectSpec(spec);

  if (frozenLockfile) {
    if (!locked) {
      throw new Error(
        `Frozen lockfile check failed: "${pkgName}" (${spec}) is missing from litemcp.lock.`,
      );
    }
    if (!direct && !satisfiesRange(locked.version, spec)) {
      throw new Error(
        `Frozen lockfile check failed: "${pkgName}"@${locked.version} does not satisfy "${spec}".`,
      );
    }
    const cachedDir = getCachedPackageDir(locked.integrity);
    if (cachedDir) {
      const actual = computeTreeIntegrity(cachedDir);
      if (actual !== locked.integrity) {
        throw new Error(
          `Integrity mismatch in store for "${pkgName}": expected ${locked.integrity}, got ${actual}.`,
        );
      }
      return { pkg: locked, dirPath: cachedDir };
    }
    const regBase = locked.registry
      ? (registries.find((r) => r.name === locked.registry)?.baseDir ?? workspaceDir)
      : workspaceDir;
    const mat = await materializeSource(
      sourceFromResolvedString(locked.resolved, locked.subdir),
      regBase,
      locked.integrity,
    );
    return { pkg: locked, dirPath: mat.dirPath };
  }

  if (direct) {
    const mat = await materializeSource(direct, workspaceDir);
    const { permissions, provides } = extractPluginMetadata(mat.plugin);
    const pkg: LockfilePackage = {
      name: mat.plugin.name || pkgName,
      version: mat.plugin.version ?? "0.0.0",
      resolved: mat.resolved,
      subdir: mat.subdir,
      integrity: mat.integrity,
      dependencies: mat.plugin.dependencies ?? {},
      peerBinaries: mat.plugin.peerBinaries ?? [],
      permissions,
      provides,
    };
    return { pkg, dirPath: mat.dirPath };
  }

  if (locked && satisfiesRange(locked.version, spec)) {
    const cachedDir = getCachedPackageDir(locked.integrity);
    if (cachedDir) {
      const actual = computeTreeIntegrity(cachedDir);
      if (actual === locked.integrity) {
        return { pkg: locked, dirPath: cachedDir };
      }
    }
  }

  const match = findRegistryMatch(pkgName, spec, registries);
  if (!match) {
    throw new Error(
      `Could not resolve package "${pkgName}" satisfying "${spec}" across configured registries.`,
    );
  }
  const mat = await materializeSource(match.entry.source, match.baseDir, match.entry.integrity);
  const { permissions, provides } = extractPluginMetadata(mat.plugin);
  const pkg: LockfilePackage = {
    name: match.entry.name,
    version: match.entry.version,
    registry: match.registryName,
    resolved: mat.resolved,
    subdir: mat.subdir,
    integrity: mat.integrity,
    dependencies: match.entry.dependencies ?? mat.plugin.dependencies ?? {},
    peerBinaries: match.entry.peerBinaries ?? mat.plugin.peerBinaries ?? [],
    permissions: match.entry.permissions ?? permissions,
    provides: match.entry.provides ?? provides,
  };
  return { pkg, dirPath: mat.dirPath };
}

function detectCycleAndSort(roots: string[], packages: Record<string, LockfilePackage>): string[] {
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  const order: string[] = [];

  const visit = (name: string): void => {
    const st = state.get(name);
    if (st === "visited") return;
    if (st === "visiting") {
      const idx = stack.indexOf(name);
      const cycle = [...stack.slice(idx), name].join(" -> ");
      throw new Error(`Dependency cycle detected: ${cycle}`);
    }
    state.set(name, "visiting");
    stack.push(name);
    const pkg = packages[name];
    if (pkg) {
      for (const dep of Object.keys(pkg.dependencies).sort()) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(name, "visited");
    order.push(name);
  };

  for (const root of [...roots].sort()) {
    visit(root);
  }
  return order;
}

export interface ResolveGraphOptions {
  lockfile?: LitemcpLockfile | undefined;
  frozenLockfile?: boolean | undefined;
}

/** Resolve a flat single-version DAG from `litemcp.json`, checking cycles, semver conflicts, and MCP server collisions. */
export async function resolveDependencyGraph(
  manifest: WorkspaceManifest,
  workspaceDir: string,
  options: ResolveGraphOptions = {},
): Promise<ResolvedGraph> {
  const registries: LoadedRegistry[] = [];
  for (const [name, cfg] of Object.entries(manifest.registries ?? {})) {
    if (cfg.type === "sparse-index" || cfg.type === "local") {
      const index = await loadSparseIndex(cfg.url, workspaceDir);
      const baseDir = /^https?:\/\//i.test(cfg.url)
        ? workspaceDir
        : dirname(resolve(workspaceDir, cfg.url));
      registries.push({ name, baseDir, index });
    }
  }

  const packages: Record<string, LockfilePackage> = {};
  const materializedDirs: Record<string, string> = {};
  const constraints = new Map<string, Array<{ parent: string; range: string }>>();
  const edges: GraphEdge[] = [];
  const queue: Array<{ parent: string; name: string; range: string }> = Object.entries(
    manifest.dependencies,
  ).map(([name, range]) => ({ parent: "<workspace>", name, range }));

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) continue;
    const list = constraints.get(item.name) ?? [];
    list.push({ parent: item.parent, range: item.range });
    constraints.set(item.name, list);
    edges.push({ from: item.parent, to: item.name, range: item.range });

    const existing = packages[item.name];
    if (existing) {
      const direct = parseDirectSpec(item.range);
      if (!direct && !satisfiesRange(existing.version, item.range)) {
        const prior = list[0];
        throw new Error(
          `Version conflict for "${item.name}": ${prior?.parent ?? "previous"} requires "${prior?.range ?? existing.version}" (resolved ${existing.version}), while ${item.parent} requires "${item.range}".`,
        );
      }
      continue;
    }

    const resolved = await resolvePackageSpec(
      item.name,
      item.range,
      workspaceDir,
      registries,
      options.lockfile,
      options.frozenLockfile ?? false,
    );

    if (resolved.pkg.name !== item.name && parseDirectSpec(item.range) === undefined) {
      throw new Error(
        `Package name mismatch: requested "${item.name}" but manifest resolved "${resolved.pkg.name}".`,
      );
    }

    // Verify all previously recorded constraints for this package.
    for (const c of list) {
      if (!parseDirectSpec(c.range) && !satisfiesRange(resolved.pkg.version, c.range)) {
        throw new Error(
          `Version conflict for "${item.name}": ${c.parent} requires "${c.range}", but resolved version is ${resolved.pkg.version}.`,
        );
      }
    }

    packages[item.name] = resolved.pkg;
    materializedDirs[item.name] = resolved.dirPath;

    for (const [depName, depRange] of Object.entries(resolved.pkg.dependencies)) {
      queue.push({ parent: item.name, name: depName, range: depRange });
    }
  }

  const order = detectCycleAndSort(Object.keys(manifest.dependencies), packages);

  // Detect MCP server name collisions across resolved packages.
  const mcpOwners = new Map<string, string>();
  for (const pkgName of order) {
    const pkg = packages[pkgName];
    if (!pkg) continue;
    for (const server of pkg.provides.mcpServers) {
      const prev = mcpOwners.get(server);
      if (prev && prev !== pkgName) {
        throw new Error(
          `MCP server collision: "${server}" is declared by both "${prev}" and "${pkgName}".`,
        );
      }
      mcpOwners.set(server, pkgName);
    }
  }

  const sortedPackages = Object.fromEntries(
    Object.entries(packages).sort(([a], [b]) => a.localeCompare(b)),
  );

  return {
    order,
    packages: sortedPackages,
    edges,
    materializedDirs,
  };
}

const HIGH_RISK_HOOK_EVENTS = new Set(["beforeShell", "preToolUse", "stop"]);

/** Compare two lockfiles and flag newly introduced packages, hooks, MCP tiers, or servers. */
export function auditLockfileDiff(
  previous: LitemcpLockfile | undefined,
  next: LitemcpLockfile,
): PermissionEscalation[] {
  const escalations: PermissionEscalation[] = [];
  for (const [name, pkg] of Object.entries(next.packages)) {
    const prev = previous?.packages[name];
    if (!prev) {
      escalations.push({
        packageName: name,
        severity: "info",
        kind: "new-package",
        message: `Added ${name}@${pkg.version} (tiers=${pkg.permissions.mcpTiers.join(",") || "none"}, hooks=${pkg.permissions.hookEvents.join(",") || "none"})`,
      });
      for (const ev of pkg.permissions.hookEvents) {
        if (HIGH_RISK_HOOK_EVENTS.has(ev)) {
          escalations.push({
            packageName: name,
            severity: "high",
            kind: "new-hook-event",
            message: `${name}@${pkg.version} registers high-privilege hook event "${ev}".`,
          });
        }
      }
      continue;
    }

    const prevHooks = new Set(prev.permissions.hookEvents);
    for (const ev of pkg.permissions.hookEvents) {
      if (!prevHooks.has(ev)) {
        escalations.push({
          packageName: name,
          severity: HIGH_RISK_HOOK_EVENTS.has(ev) ? "high" : "warn",
          kind: "new-hook-event",
          message: `${name} added hook event "${ev}" (${prev.version} -> ${pkg.version}).`,
        });
      }
    }

    const prevTiers = new Set(prev.permissions.mcpTiers);
    for (const tier of pkg.permissions.mcpTiers) {
      if (!prevTiers.has(tier)) {
        escalations.push({
          packageName: name,
          severity: tier === "write" || tier === "privileged" ? "high" : "info",
          kind: "new-mcp-tier",
          message: `${name} gained MCP permission tier "${tier}" (${prev.version} -> ${pkg.version}).`,
        });
      }
    }

    const prevServers = new Set(prev.permissions.mcpServers);
    for (const srv of pkg.permissions.mcpServers) {
      if (!prevServers.has(srv)) {
        escalations.push({
          packageName: name,
          severity: "warn",
          kind: "new-mcp-server",
          message: `${name} added MCP server "${srv}" (${prev.version} -> ${pkg.version}).`,
        });
      }
    }
  }
  return escalations;
}

/** Check whether a host CLI binary exists on PATH (shell-free). */
export function checkBinaryOnPath(binary: string): boolean {
  if (!/^[A-Za-z0-9._-]+$/.test(binary)) return false;
  const cmd = process.platform === "win32" ? "where" : "which";
  try {
    execFileSync(cmd, [binary], { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/** Verify lockfile store integrity and peer binary availability on the local workstation. */
export function auditLockfile(lockfile: LitemcpLockfile, workspaceDir: string): AuditReport {
  const escalations: PermissionEscalation[] = [];
  const missingBinaries: Array<{ packageName: string; binary: string }> = [];
  const integrityFailures: Array<{ packageName: string; expected: string; actual: string }> = [];

  const entries = Object.entries(lockfile.packages);
  for (const [name, pkg] of entries) {
    const cachedDir = getCachedPackageDir(pkg.integrity);
    let inspectDir = cachedDir;
    if (!inspectDir && pkg.resolved.startsWith("file:")) {
      const localPath = resolve(workspaceDir, pkg.resolved.slice("file:".length));
      if (existsSync(localPath)) inspectDir = localPath;
    }

    if (!inspectDir) {
      integrityFailures.push({
        packageName: name,
        expected: pkg.integrity,
        actual: "missing",
      });
      escalations.push({
        packageName: name,
        severity: "high",
        kind: "integrity-mismatch",
        message: `${name}@${pkg.version} is not materialized in store (run \`litemcp install\`).`,
      });
    } else {
      const actual = computeTreeIntegrity(inspectDir);
      if (actual !== pkg.integrity) {
        integrityFailures.push({
          packageName: name,
          expected: pkg.integrity,
          actual,
        });
        escalations.push({
          packageName: name,
          severity: "high",
          kind: "integrity-mismatch",
          message: `${name}@${pkg.version} failed SHA-256 integrity check.`,
        });
      } else {
        // Re-read plugin to verify declared metadata matches manifest on disk.
        readPlugin(inspectDir);
      }
    }

    for (const bin of pkg.peerBinaries) {
      if (!checkBinaryOnPath(bin)) {
        missingBinaries.push({ packageName: name, binary: bin });
        escalations.push({
          packageName: name,
          severity: "warn",
          kind: "missing-binary",
          message: `${name}@${pkg.version} expects binary "${bin}" on PATH.`,
        });
      }
    }
  }

  return {
    ok: integrityFailures.length === 0,
    checkedPackages: entries.length,
    escalations,
    missingBinaries,
    integrityFailures,
  };
}
