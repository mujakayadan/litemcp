import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { CanonicalHookEvent, CanonicalPlugin } from "../types.ts";
import type { McpPermissionTier, PluginPermissions, PluginProvides } from "./types.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", ".tmp", "dist"]);

function isIgnoredFile(relPosix: string): boolean {
  return relPosix.startsWith(".litemcp/dispatch-") && relPosix.endsWith(".json");
}

function collectFiles(rootDir: string, currentDir: string, out: string[]): void {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectFiles(rootDir, join(currentDir, entry.name), out);
    } else if (entry.isFile()) {
      const abs = join(currentDir, entry.name);
      const relPosix = relative(rootDir, abs).replace(/\\/g, "/");
      if (!isIgnoredFile(relPosix)) out.push(relPosix);
    }
  }
}

/** Compute a deterministic, cross-platform SHA-256 integrity hash over a directory tree. */
export function computeTreeIntegrity(dirPath: string): string {
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    throw new Error(`Cannot compute integrity for missing directory: ${dirPath}`);
  }
  const files: string[] = [];
  collectFiles(dirPath, dirPath, files);
  files.sort();

  const hash = createHash("sha256");
  for (const relPosix of files) {
    hash.update(`file:${relPosix}\0`);
    const content = readFileSync(join(dirPath, relPosix));
    hash.update(content);
    hash.update("\0");
  }
  return `sha256-${hash.digest("hex")}`;
}

function inferMcpTiers(serverNames: string[]): McpPermissionTier[] {
  const tiers = new Set<McpPermissionTier>();
  for (const name of serverNames) {
    const lower = name.toLowerCase();
    if (lower.includes("privileged") || lower.includes("admin")) {
      tiers.add("privileged");
    } else if (lower.includes("write") || lower.includes("mutate")) {
      tiers.add("write");
    } else if (lower.includes("read")) {
      tiers.add("read");
    } else {
      // Unclassified MCP servers are treated conservatively as write-capable.
      tiers.add("write");
    }
  }
  return [...tiers].sort();
}

/** Derive permission inventory and capability provides from a parsed `CanonicalPlugin`. */
export function extractPluginMetadata(plugin: CanonicalPlugin): {
  permissions: PluginPermissions;
  provides: PluginProvides;
} {
  const mcpServers = [...new Set(plugin.mcpServers.map((s) => s.name))].sort();
  const hookEvents = [...new Set(plugin.hooks.map((h) => h.event))].sort() as CanonicalHookEvent[];
  const skills = [...new Set(plugin.skills.map((s) => s.name))].sort();
  const rules = [...new Set(plugin.rules.map((r) => r.name))].sort();
  const agents = [...new Set(plugin.agents.map((a) => a.name))].sort();
  const binaries = [...new Set(plugin.peerBinaries ?? [])].sort();

  return {
    permissions: {
      mcpTiers: inferMcpTiers(mcpServers),
      hookEvents,
      mcpServers,
      binaries,
    },
    provides: {
      mcpServers,
      hookEvents,
      skills,
      rules,
      agents,
    },
  };
}
