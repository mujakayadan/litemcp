import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { discoverPlugins, readPlugin } from "../compiler.ts";
import type { CanonicalPlugin } from "../types.ts";
import { computeTreeIntegrity, extractPluginMetadata } from "./integrity.ts";
import type { PackageSourceSpec, SparseIndex, SparseIndexEntry } from "./types.ts";

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;
const DEFAULT_MCP_REGISTRY_URL = "https://registry.modelcontextprotocol.io";

export function getStoreDir(): string {
  const envDir = process.env.LITEMCP_STORE_DIR?.trim();
  if (envDir) return resolve(envDir);
  return join(homedir(), ".litemcp", "store");
}

export interface MaterializedPackage {
  plugin: CanonicalPlugin;
  dirPath: string;
  integrity: string;
  resolved: string;
  subdir?: string | undefined;
}

export function getCachedPackageDir(integrity: string): string | undefined {
  if (!integrity.startsWith("sha256-")) return undefined;
  const hashHex = integrity.slice("sha256-".length);
  if (!/^[0-9a-f]{64}$/i.test(hashHex)) return undefined;
  const dir = join(getStoreDir(), hashHex);
  return existsSync(dir) ? dir : undefined;
}

function materializeDirectoryToStore(
  sourceDir: string,
  expectedIntegrity?: string,
): { dirPath: string; integrity: string } {
  const integrity = computeTreeIntegrity(sourceDir);
  if (expectedIntegrity && expectedIntegrity !== integrity) {
    throw new Error(
      `Integrity mismatch for ${sourceDir}: expected ${expectedIntegrity}, got ${integrity}.`,
    );
  }
  const hashHex = integrity.replace(/^sha256-/, "");
  const storeRoot = getStoreDir();
  const destDir = join(storeRoot, hashHex);
  if (!existsSync(destDir)) {
    mkdirSync(storeRoot, { recursive: true });
    cpSync(sourceDir, destDir, {
      recursive: true,
      filter: (src) => {
        const name = basename(src);
        return name !== ".git" && name !== "node_modules";
      },
    });
  }
  return { dirPath: destDir, integrity };
}

function materializeGitSource(
  url: string,
  ref: string,
  subdir?: string,
  expectedIntegrity?: string,
): MaterializedPackage {
  if (!GIT_SHA_RE.test(ref)) {
    throw new Error(
      `Git source "${url}" must pin a full 40-character commit SHA (got "${ref}"). Floating branches or tags are refused.`,
    );
  }
  const scratch = mkdtempSync(join(tmpdir(), "litemcp-git-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: scratch, stdio: "pipe" });
    execFileSync("git", ["remote", "add", "origin", url], { cwd: scratch, stdio: "pipe" });
    execFileSync("git", ["fetch", "--depth", "1", "origin", ref], { cwd: scratch, stdio: "pipe" });
    execFileSync("git", ["checkout", "-q", "FETCH_HEAD"], { cwd: scratch, stdio: "pipe" });

    const targetDir = subdir ? resolve(scratch, subdir) : scratch;
    if (!existsSync(targetDir)) {
      throw new Error(`Subdirectory "${subdir}" not found in git repo ${url}@${ref}.`);
    }
    const { dirPath, integrity } = materializeDirectoryToStore(targetDir, expectedIntegrity);
    const plugin = readPlugin(dirPath);
    return {
      plugin,
      dirPath,
      integrity,
      resolved: `git+${url}#${ref}`,
      subdir,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

interface McpRegistryServerResponse {
  server?: {
    name?: string;
    description?: string;
    version?: string;
    packages?: Array<{
      registryType?: string;
      identifier?: string;
      version?: string;
    }>;
    remotes?: Array<{
      type?: string;
      url?: string;
    }>;
  };
}

/** Wrap an official MCP Registry `server.json` entry into a materialized canonical plugin. */
export async function materializeMcpRegistryServer(
  serverName: string,
  version: string,
  registryUrl = DEFAULT_MCP_REGISTRY_URL,
  expectedIntegrity?: string,
): Promise<MaterializedPackage> {
  const base = registryUrl.replace(/\/+$/, "");
  const encodedName = encodeURIComponent(serverName);
  const encodedVersion = encodeURIComponent(version);
  const endpoint = `${base}/v0/servers/${encodedName}/versions/${encodedVersion}`;

  const res = await fetch(endpoint, { headers: { accept: "application/json" } });
  if (!res.ok) {
    throw new Error(`MCP Registry lookup failed (${res.status}) for ${serverName}@${version}`);
  }
  const payload = (await res.json()) as McpRegistryServerResponse;
  const server = payload.server;
  if (!server) {
    throw new Error(`Invalid MCP Registry response for ${serverName}@${version}`);
  }

  const safeName = serverName.replace(/[^A-Za-z0-9._-]/g, "-");
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const remote = server.remotes?.[0];
  const pkg = server.packages?.[0];

  if (remote?.url) {
    mcpServers[safeName] = { url: remote.url };
  } else if (pkg?.registryType === "npm" && pkg.identifier) {
    const pinned = pkg.version ? `${pkg.identifier}@${pkg.version}` : pkg.identifier;
    mcpServers[safeName] = { command: "npx", args: ["-y", pinned] };
  } else if (pkg?.registryType === "pypi" && pkg.identifier) {
    const pinned = pkg.version ? `${pkg.identifier}==${pkg.version}` : pkg.identifier;
    mcpServers[safeName] = { command: "uvx", args: [pinned] };
  } else {
    throw new Error(
      `MCP Registry entry ${serverName}@${version} has no supported remote or npm/pypi package.`,
    );
  }

  const scratch = mkdtempSync(join(tmpdir(), "litemcp-mcp-reg-"));
  try {
    mkdirSync(join(scratch, ".litemcp"), { recursive: true });
    writeFileSync(
      join(scratch, ".litemcp", "plugin.json"),
      `${JSON.stringify(
        {
          name: safeName,
          version: server.version ?? version,
          description: server.description ?? `MCP server ${serverName}`,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    writeFileSync(
      join(scratch, "mcp.json"),
      `${JSON.stringify({ mcpServers }, null, 2)}\n`,
      "utf8",
    );
    const { dirPath, integrity } = materializeDirectoryToStore(scratch, expectedIntegrity);
    const plugin = readPlugin(dirPath);
    return {
      plugin,
      dirPath,
      integrity,
      resolved: `mcp:${serverName}@${server.version ?? version}`,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Materialize any `PackageSourceSpec` into the content-addressed store and parse it as `CanonicalPlugin`. */
export async function materializeSource(
  source: PackageSourceSpec,
  baseDir: string,
  expectedIntegrity?: string,
): Promise<MaterializedPackage> {
  if (source.type === "local") {
    const absPath = resolve(baseDir, source.path);
    const { dirPath, integrity } = materializeDirectoryToStore(absPath, expectedIntegrity);
    const plugin = readPlugin(dirPath);
    const rel = relative(baseDir, absPath).replace(/\\/g, "/");
    return {
      plugin,
      dirPath,
      integrity,
      resolved: `file:${rel.startsWith(".") ? rel : `./${rel}`}`,
    };
  }
  if (source.type === "git") {
    return materializeGitSource(source.url, source.ref, source.subdir, expectedIntegrity);
  }
  return materializeMcpRegistryServer(
    source.serverName,
    source.version,
    source.registryUrl,
    expectedIntegrity,
  );
}

/** Load a sparse registry index (`index.json`) from a local file path or HTTPS URL. */
export async function loadSparseIndex(urlOrPath: string, baseDir: string): Promise<SparseIndex> {
  let raw: string;
  if (/^https?:\/\//i.test(urlOrPath)) {
    const res = await fetch(urlOrPath, { headers: { accept: "application/json" } });
    if (!res.ok) {
      throw new Error(`Failed to fetch sparse index ${urlOrPath}: HTTP ${res.status}`);
    }
    raw = await res.text();
  } else {
    const filePath = resolve(baseDir, urlOrPath);
    raw = readFileSync(filePath, "utf8");
  }
  const parsed = JSON.parse(raw) as SparseIndex;
  if (parsed.version !== 1 || !parsed.packages || typeof parsed.packages !== "object") {
    throw new Error(
      `Invalid sparse index format at ${urlOrPath}: expected version 1 with packages map.`,
    );
  }
  return parsed;
}

export interface BuildSparseIndexOptions {
  name?: string | undefined;
  gitUrl?: string | undefined;
  gitRef?: string | undefined;
  outPath?: string | undefined;
}

/** Build a static sparse registry `index.json` from a canonical plugin suite (such as tickit). */
export function buildSparseIndex(
  suiteDir: string,
  options: BuildSparseIndexOptions = {},
): SparseIndex {
  const root = resolve(suiteDir);
  const absOut = options.outPath ? resolve(options.outPath) : undefined;
  const localBaseDir = absOut ? dirname(absOut) : root;
  const pluginDirs = discoverPlugins(root);
  const packages: Record<string, SparseIndexEntry[]> = {};

  for (const dir of pluginDirs) {
    const plugin = readPlugin(dir);
    const integrity = computeTreeIntegrity(dir);
    const { permissions, provides } = extractPluginMetadata(plugin);
    const relFromSuite = relative(root, dir).replace(/\\/g, "/");
    const relFromOut = relative(localBaseDir, dir).replace(/\\/g, "/");
    const source: PackageSourceSpec =
      options.gitUrl && options.gitRef
        ? {
            type: "git",
            url: options.gitUrl,
            ref: options.gitRef,
            subdir: relFromSuite || undefined,
          }
        : {
            type: "local",
            path: relFromOut.startsWith(".") ? relFromOut : `./${relFromOut || "."}`,
          };

    const entry: SparseIndexEntry = {
      name: plugin.name,
      version: plugin.version ?? "0.0.0",
      description: plugin.description,
      source,
      integrity,
      dependencies: plugin.dependencies,
      peerBinaries: plugin.peerBinaries,
      permissions,
      provides,
    };
    const list = packages[plugin.name] ?? [];
    list.push(entry);
    packages[plugin.name] = list;
  }

  const sortedPackages = Object.fromEntries(
    Object.entries(packages).sort(([a], [b]) => a.localeCompare(b)),
  );

  const index: SparseIndex = {
    version: 1,
    name: options.name ?? basename(root),
    generatedAt: new Date().toISOString(),
    packages: sortedPackages,
  };

  if (absOut) {
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  }

  return index;
}
