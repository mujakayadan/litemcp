import type { CanonicalHookEvent, HarnessId } from "../types.ts";

export type RegistrySourceType = "sparse-index" | "mcp-registry" | "local";

export interface RegistryConfig {
  type: RegistrySourceType;
  url: string;
}

export type McpPermissionTier = "read" | "write" | "privileged";

export interface PluginPermissions {
  mcpTiers: McpPermissionTier[];
  hookEvents: CanonicalHookEvent[];
  mcpServers: string[];
  binaries: string[];
}

export interface PluginProvides {
  mcpServers: string[];
  hookEvents: CanonicalHookEvent[];
  skills: string[];
  rules: string[];
  agents: string[];
}

export interface WorkspaceManifest {
  version: 1;
  registries?: Record<string, RegistryConfig> | undefined;
  harnesses?: HarnessId[] | undefined;
  dependencies: Record<string, string>;
}

export type PackageSourceSpec =
  | { type: "git"; url: string; ref: string; subdir?: string | undefined }
  | { type: "local"; path: string }
  | { type: "mcp-registry"; serverName: string; version: string; registryUrl?: string | undefined };

export interface SparseIndexEntry {
  name: string;
  version: string;
  description?: string | undefined;
  source: PackageSourceSpec;
  integrity?: string | undefined;
  dependencies?: Record<string, string> | undefined;
  peerBinaries?: string[] | undefined;
  permissions?: PluginPermissions | undefined;
  provides?: PluginProvides | undefined;
}

export interface SparseIndex {
  version: 1;
  name: string;
  generatedAt: string;
  packages: Record<string, SparseIndexEntry[]>;
}

export interface LockfilePackage {
  name: string;
  version: string;
  registry?: string | undefined;
  resolved: string;
  subdir?: string | undefined;
  integrity: string;
  dependencies: Record<string, string>;
  peerBinaries: string[];
  permissions: PluginPermissions;
  provides: PluginProvides;
}

export interface LitemcpLockfile {
  version: 1;
  packages: Record<string, LockfilePackage>;
}

export interface GraphEdge {
  from: string;
  to: string;
  range: string;
}

export interface ResolvedGraph {
  order: string[];
  packages: Record<string, LockfilePackage>;
  edges: GraphEdge[];
  materializedDirs: Record<string, string>;
}

export type EscalationSeverity = "info" | "warn" | "high";

export interface PermissionEscalation {
  packageName: string;
  severity: EscalationSeverity;
  kind:
    | "new-package"
    | "new-hook-event"
    | "new-mcp-tier"
    | "new-mcp-server"
    | "integrity-mismatch"
    | "missing-binary";
  message: string;
}

export interface AuditReport {
  ok: boolean;
  checkedPackages: number;
  escalations: PermissionEscalation[];
  missingBinaries: Array<{ packageName: string; binary: string }>;
  integrityFailures: Array<{ packageName: string; expected: string; actual: string }>;
}
