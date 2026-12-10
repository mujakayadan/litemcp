import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { compilePlugin, readPlugin } from "../compiler.ts";
import type { CompileResult, HarnessId } from "../types.ts";
import { auditLockfile, auditLockfileDiff, resolveDependencyGraph } from "./resolver.ts";
import type {
  AuditReport,
  LitemcpLockfile,
  PermissionEscalation,
  RegistryConfig,
  ResolvedGraph,
  WorkspaceManifest,
} from "./types.ts";

export const WORKSPACE_MANIFEST_FILE = "litemcp.json";
export const WORKSPACE_LOCKFILE_FILE = "litemcp.lock";

function writeJsonFile(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Read `litemcp.json` from `workspaceDir` (or return an empty v1 manifest if absent). */
export function readWorkspaceManifest(workspaceDir: string): WorkspaceManifest {
  const path = join(resolve(workspaceDir), WORKSPACE_MANIFEST_FILE);
  if (!existsSync(path)) {
    return { version: 1, dependencies: {} };
  }
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WorkspaceManifest>;
  if (parsed.version !== 1 || !parsed.dependencies || typeof parsed.dependencies !== "object") {
    throw new Error(
      `Invalid ${WORKSPACE_MANIFEST_FILE} at ${path}: expected version 1 with dependencies.`,
    );
  }
  return {
    version: 1,
    registries: parsed.registries,
    harnesses: parsed.harnesses,
    dependencies: parsed.dependencies,
  };
}

export function writeWorkspaceManifest(workspaceDir: string, manifest: WorkspaceManifest): string {
  const path = join(resolve(workspaceDir), WORKSPACE_MANIFEST_FILE);
  const sortedDeps = Object.fromEntries(
    Object.entries(manifest.dependencies).sort(([a], [b]) => a.localeCompare(b)),
  );
  const clean: WorkspaceManifest = {
    version: 1,
    ...(manifest.registries && Object.keys(manifest.registries).length > 0
      ? { registries: manifest.registries }
      : {}),
    ...(manifest.harnesses && manifest.harnesses.length > 0
      ? { harnesses: manifest.harnesses }
      : {}),
    dependencies: sortedDeps,
  };
  writeJsonFile(path, clean);
  return path;
}

export function readLockfile(workspaceDir: string): LitemcpLockfile | undefined {
  const path = join(resolve(workspaceDir), WORKSPACE_LOCKFILE_FILE);
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LitemcpLockfile>;
  if (parsed.version !== 1 || !parsed.packages || typeof parsed.packages !== "object") {
    throw new Error(
      `Invalid ${WORKSPACE_LOCKFILE_FILE} at ${path}: expected version 1 with packages.`,
    );
  }
  return { version: 1, packages: parsed.packages };
}

export function writeLockfile(workspaceDir: string, lockfile: LitemcpLockfile): string {
  const path = join(resolve(workspaceDir), WORKSPACE_LOCKFILE_FILE);
  const sortedPackages = Object.fromEntries(
    Object.entries(lockfile.packages).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeJsonFile(path, { version: 1, packages: sortedPackages });
  return path;
}

function parseAddSpecifier(spec: string, explicitName?: string): { name: string; range: string } {
  const trimmed = spec.trim();
  if (trimmed.startsWith("file:") || trimmed.startsWith("git+")) {
    if (explicitName) return { name: explicitName, range: trimmed };
    const clean = trimmed.replace(/^file:/, "").replace(/#.*$/, "");
    const tail = clean.split(/[\\/]/).filter(Boolean).pop() ?? "plugin";
    return { name: tail.replace(/\.git$/i, ""), range: trimmed };
  }
  if (trimmed.startsWith("mcp:")) {
    const rest = trimmed.slice("mcp:".length);
    const atIdx = rest.lastIndexOf("@");
    const serverName = atIdx > 0 ? rest.slice(0, atIdx) : rest;
    const derived = serverName.replace(/[^A-Za-z0-9._-]/g, "-");
    return { name: explicitName ?? derived, range: trimmed };
  }
  const lastAt = trimmed.lastIndexOf("@");
  if (lastAt > 0) {
    return {
      name: explicitName ?? trimmed.slice(0, lastAt),
      range: trimmed.slice(lastAt + 1),
    };
  }
  return { name: explicitName ?? trimmed, range: "*" };
}

export interface AddDependencyOptions {
  name?: string | undefined;
  registries?: Record<string, RegistryConfig> | undefined;
}

export interface AddDependencyResult {
  added: { name: string; range: string };
  manifestPath: string;
  lockfilePath: string;
  graph: ResolvedGraph;
  escalations: PermissionEscalation[];
}

/** Add a package or MCP dependency to `litemcp.json`, resolve its DAG, and update `litemcp.lock`. */
export async function addDependency(
  workspaceDir: string,
  spec: string,
  options: AddDependencyOptions = {},
): Promise<AddDependencyResult> {
  const root = resolve(workspaceDir);
  const manifest = readWorkspaceManifest(root);
  const previousLock = readLockfile(root);
  const parsed = parseAddSpecifier(spec, options.name);

  if (options.registries) {
    manifest.registries = { ...manifest.registries, ...options.registries };
  }
  manifest.dependencies[parsed.name] = parsed.range;

  const graph = await resolveDependencyGraph(manifest, root, { lockfile: previousLock });
  const nextLock: LitemcpLockfile = { version: 1, packages: graph.packages };
  const escalations = auditLockfileDiff(previousLock, nextLock);

  const manifestPath = writeWorkspaceManifest(root, manifest);
  const lockfilePath = writeLockfile(root, nextLock);

  return {
    added: parsed,
    manifestPath,
    lockfilePath,
    graph,
    escalations,
  };
}

export interface RemoveDependencyResult {
  removed: string;
  manifestPath: string;
  lockfilePath: string;
  graph: ResolvedGraph;
}

/** Remove a root dependency from `litemcp.json`, re-resolve the DAG, and prune orphaned packages from `litemcp.lock`. */
export async function removeDependency(
  workspaceDir: string,
  name: string,
): Promise<RemoveDependencyResult> {
  const root = resolve(workspaceDir);
  const manifest = readWorkspaceManifest(root);
  if (!(name in manifest.dependencies)) {
    throw new Error(`Dependency "${name}" is not listed in ${WORKSPACE_MANIFEST_FILE}.`);
  }
  delete manifest.dependencies[name];
  const previousLock = readLockfile(root);
  const graph = await resolveDependencyGraph(manifest, root, { lockfile: previousLock });
  const manifestPath = writeWorkspaceManifest(root, manifest);
  const lockfilePath = writeLockfile(root, { version: 1, packages: graph.packages });
  return { removed: name, manifestPath, lockfilePath, graph };
}

export interface InstallDependenciesOptions {
  frozenLockfile?: boolean | undefined;
  to?: HarnessId[] | undefined;
  outDir?: string | undefined;
  multiplex?: boolean | undefined;
  bridgeSelf?: boolean | undefined;
}

export interface InstallDependenciesResult {
  workspaceDir: string;
  frozenLockfile: boolean;
  lockfilePath: string;
  graph: ResolvedGraph;
  escalations: PermissionEscalation[];
  compiled: CompileResult[];
}

/** Resolve and materialize all dependencies in `litemcp.json` (and optionally compile into target harnesses). */
export async function installDependencies(
  workspaceDir: string,
  options: InstallDependenciesOptions = {},
): Promise<InstallDependenciesResult> {
  const root = resolve(workspaceDir);
  const manifest = readWorkspaceManifest(root);
  const existingLock = readLockfile(root);
  const frozen = options.frozenLockfile ?? false;

  if (frozen && !existingLock) {
    throw new Error(
      `--frozen-lockfile requires an existing ${WORKSPACE_LOCKFILE_FILE} in ${root}.`,
    );
  }

  const graph = await resolveDependencyGraph(manifest, root, {
    lockfile: existingLock,
    frozenLockfile: frozen,
  });
  const nextLock: LitemcpLockfile = { version: 1, packages: graph.packages };
  const escalations = auditLockfileDiff(existingLock, nextLock);
  const lockfilePath = frozen ? join(root, WORKSPACE_LOCKFILE_FILE) : writeLockfile(root, nextLock);

  const compiled: CompileResult[] = [];
  if (options.to && options.to.length > 0 && options.outDir) {
    const outRoot = resolve(options.outDir);
    for (const target of options.to) {
      for (const pkgName of graph.order) {
        const dir = graph.materializedDirs[pkgName];
        if (!dir) continue;
        const plugin = readPlugin(dir);
        compiled.push(
          compilePlugin(plugin, {
            target,
            outDir: join(outRoot, target, pkgName),
            runtime: "copy",
            skipHooks: options.multiplex,
          }),
        );
      }
    }
  }

  return {
    workspaceDir: root,
    frozenLockfile: frozen,
    lockfilePath,
    graph,
    escalations,
    compiled,
  };
}

/** Resolve or inspect the dependency graph for a workspace. */
export async function inspectDependencyGraph(workspaceDir: string): Promise<ResolvedGraph> {
  const root = resolve(workspaceDir);
  const manifest = readWorkspaceManifest(root);
  const lockfile = readLockfile(root);
  return resolveDependencyGraph(manifest, root, { lockfile });
}

/** Run integrity + peer-binary audit on the workspace lockfile. */
export function runWorkspaceAudit(workspaceDir: string): AuditReport {
  const root = resolve(workspaceDir);
  const lockfile = readLockfile(root);
  if (!lockfile) {
    throw new Error(
      `No ${WORKSPACE_LOCKFILE_FILE} found in ${root}. Run \`litemcp install\` first.`,
    );
  }
  return auditLockfile(lockfile, root);
}

/** Format a resolved dependency DAG as a deterministic human-readable tree. */
export function formatDependencyGraph(graph: ResolvedGraph): string {
  if (graph.order.length === 0) return "(no dependencies)\n";
  const children = new Map<string, Array<{ to: string; range: string }>>();
  for (const edge of graph.edges) {
    const list = children.get(edge.from) ?? [];
    list.push({ to: edge.to, range: edge.range });
    children.set(edge.from, list);
  }

  const lines: string[] = [];
  const walk = (node: string, prefix: string, isLast: boolean, range?: string): void => {
    const pkg = graph.packages[node];
    if (node !== "<workspace>") {
      const connector = isLast ? "`-- " : "|-- ";
      const ver = pkg ? `@${pkg.version}` : "";
      const req = range ? ` (req ${range})` : "";
      const caps: string[] = [];
      if (pkg && pkg.provides.mcpServers.length > 0) {
        caps.push(`mcp:${pkg.provides.mcpServers.join(",")}`);
      }
      if (pkg && pkg.provides.hookEvents.length > 0) {
        caps.push(`hooks:${pkg.provides.hookEvents.join(",")}`);
      }
      const capStr = caps.length > 0 ? ` [${caps.join(" ")}]` : "";
      lines.push(`${prefix}${connector}${node}${ver}${req}${capStr}`);
    }
    const deps = (children.get(node) ?? []).sort((a, b) => a.to.localeCompare(b.to));
    const nextPrefix = node === "<workspace>" ? "" : `${prefix}${isLast ? "    " : "|   "}`;
    deps.forEach((dep, idx) => {
      walk(dep.to, nextPrefix, idx === deps.length - 1, dep.range);
    });
  };

  walk("<workspace>", "", true);
  return `${lines.join("\n")}\n`;
}
