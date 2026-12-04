import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { DispatchManifest } from "./runtime/dispatch.ts";
import { expandHomePath } from "./runtime/proxy.ts";

export type DoctorStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  message: string;
  remediation?: string | undefined;
}

export interface DoctorReport {
  ok: boolean;
  counts: {
    pass: number;
    warn: number;
    fail: number;
  };
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  dir?: string | undefined;
  probeUrls?: string[] | undefined;
  env?: Record<string, string | undefined> | undefined;
  fetchImpl?: typeof fetch | undefined;
  nodeVersion?: string | undefined;
}

function readJsonStrict(filePath: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function extractFlagValues(args: unknown[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && typeof args[i + 1] === "string") {
      values.push(args[i + 1] as string);
    }
  }
  return values;
}

function looksLikeScriptPath(token: string): boolean {
  return (
    token.startsWith("./") ||
    token.startsWith("../") ||
    token.startsWith(".\\") ||
    token.startsWith("..\\") ||
    isAbsolute(token) ||
    /\.(?:mjs|cjs|js|ts|sh|ps1|py)$/i.test(token)
  );
}

function checkScriptExists(command: string[], pluginRoot: string): string | undefined {
  for (const part of command) {
    if (part.startsWith("-")) continue;
    const expanded = expandHomePath(part);
    if (!looksLikeScriptPath(expanded)) continue;
    const candidate = isAbsolute(expanded) ? expanded : resolve(pluginRoot, expanded);
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function isLoopbackOrigin(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl);
    if (
      (u.protocol === "http:" || u.protocol === "https:") &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost")
    ) {
      return `${u.origin}/health`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Validate runtime version, compiled plugin bundles, dispatch manifests, tokens, and `/health` probes. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const nodeVer = options.nodeVersion ?? process.versions.node;
  const major = Number(nodeVer.split(".")[0]);

  if (Number.isFinite(major) && major >= 24) {
    checks.push({
      id: "runtime:node",
      status: "pass",
      message: `Node.js ${nodeVer} satisfies >= 24 requirement.`,
    });
  } else {
    checks.push({
      id: "runtime:node",
      status: "fail",
      message: `Node.js ${nodeVer} is below required >= 24.`,
      remediation: "Upgrade Node.js to version 24 or newer.",
    });
  }

  const discoveredProbes = new Set<string>();
  const variablePlugins: string[] = [];
  const tokenRequirements = new Map<
    string,
    { tokenEnv?: string | undefined; tokenFiles: Set<string> }
  >();

  if (options.dir) {
    const rootDir = resolve(expandHomePath(options.dir));
    if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
      checks.push({
        id: "bundles:dir",
        status: "fail",
        message: `Compiled plugins directory does not exist: ${rootDir}`,
        remediation: "Run `litemcp compile <source> --to <harness> --out <dir>` first.",
      });
    } else {
      checks.push({
        id: "bundles:dir",
        status: "pass",
        message: `Found compiled directory: ${rootDir}`,
      });

      const registryPath = join(rootDir, "plugins.json");
      if (existsSync(registryPath)) {
        try {
          readJsonStrict(registryPath);
          checks.push({
            id: "bundles:registry",
            status: "pass",
            message: "plugins.json parses cleanly.",
          });
        } catch (err) {
          checks.push({
            id: "bundles:registry",
            status: "fail",
            message: `Invalid plugins.json: ${err instanceof Error ? err.message : String(err)}`,
            remediation: "Re-run `litemcp compile ... --registry` to regenerate plugins.json.",
          });
        }
      }

      const entries = readdirSync(rootDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      let pluginCount = 0;
      for (const entry of entries) {
        const pDir = join(rootDir, entry.name);
        const pluginJson = join(pDir, "plugin.json");
        const mcpConfigJson = join(pDir, "mcp_config.json");
        const hooksJson = join(pDir, "hooks.json");

        if (!existsSync(pluginJson) && !existsSync(mcpConfigJson) && !existsSync(hooksJson)) {
          continue;
        }
        pluginCount += 1;

        if (existsSync(pluginJson)) {
          try {
            readJsonStrict(pluginJson);
          } catch (err) {
            checks.push({
              id: `plugin:${entry.name}:manifest`,
              status: "fail",
              message: `Invalid plugin.json in ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }

        if (existsSync(hooksJson)) {
          try {
            readJsonStrict(hooksJson);
          } catch (err) {
            checks.push({
              id: `plugin:${entry.name}:hooks`,
              status: "fail",
              message: `Invalid hooks.json in ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }

        if (existsSync(mcpConfigJson)) {
          try {
            const doc = readJsonStrict(mcpConfigJson);
            const servers = doc.mcpServers;
            if (servers && typeof servers === "object" && !Array.isArray(servers)) {
              for (const rawServer of Object.values(servers as Record<string, unknown>)) {
                if (!rawServer || typeof rawServer !== "object" || Array.isArray(rawServer)) {
                  continue;
                }
                const server = rawServer as Record<string, unknown>;
                if (Array.isArray(server.variables) && server.variables.length > 0) {
                  variablePlugins.push(entry.name);
                }
                if (typeof server.url === "string") {
                  const health = isLoopbackOrigin(server.url);
                  if (health) discoveredProbes.add(health);
                }
                if (Array.isArray(server.args) && server.args.includes("mcp-proxy")) {
                  const urls = extractFlagValues(server.args, "--url");
                  for (const u of urls) {
                    const health = isLoopbackOrigin(u);
                    if (health) discoveredProbes.add(health);
                  }
                  const tokenEnv = extractFlagValues(server.args, "--token-env")[0];
                  const tokenFiles = extractFlagValues(server.args, "--token-file");
                  if (tokenEnv || tokenFiles.length > 0) {
                    const key = `${tokenEnv ?? ""}|${tokenFiles.join(",")}`;
                    const req = tokenRequirements.get(key) ?? {
                      tokenEnv,
                      tokenFiles: new Set<string>(),
                    };
                    for (const tf of tokenFiles) req.tokenFiles.add(tf);
                    tokenRequirements.set(key, req);
                  }
                }
              }
            }
          } catch (err) {
            checks.push({
              id: `plugin:${entry.name}:mcp`,
              status: "fail",
              message: `Invalid mcp_config.json in ${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
      }

      checks.push({
        id: "bundles:plugins",
        status: pluginCount > 0 ? "pass" : "warn",
        message: `Inspected ${pluginCount} compiled plugin directory(s).`,
        ...(pluginCount === 0
          ? { remediation: "Confirm --dir points to the compiled plugins root directory." }
          : {}),
      });

      if (variablePlugins.length > 0) {
        const unique = [...new Set(variablePlugins)];
        checks.push({
          id: "antigravity:variables",
          status: "warn",
          message: `${unique.length} plugin(s) declare Antigravity variables and start disabled until configured: ${unique.join(", ")}.`,
          remediation:
            "Recompile with --stdio-env-proxy (and optional --token-file) to eliminate manual variable entry.",
        });
      } else if (pluginCount > 0) {
        checks.push({
          id: "antigravity:variables",
          status: "pass",
          message: "No plugins declare blocking Antigravity MCP variables.",
        });
      }

      for (const req of tokenRequirements.values()) {
        const hasEnv = Boolean(req.tokenEnv && env[req.tokenEnv]?.trim());
        const fileList = [...req.tokenFiles];
        const matchingFile = fileList.find((tf) => existsSync(expandHomePath(tf)));
        if (hasEnv || matchingFile) {
          checks.push({
            id: `auth:${req.tokenEnv ?? "token-file"}`,
            status: "pass",
            message: `Token source available (${hasEnv ? `env ${req.tokenEnv}` : `file ${matchingFile}`}).`,
          });
        } else {
          checks.push({
            id: `auth:${req.tokenEnv ?? "token-file"}`,
            status: "warn",
            message: `No populated token source found for ${req.tokenEnv ?? "mcp-proxy"} (${fileList.join(", ") || "no --token-file configured"}).`,
            remediation: req.tokenEnv
              ? `Export ${req.tokenEnv} or run \`litemcp serve --token-env ${req.tokenEnv}\`.`
              : "Provide --token-file or --token-env with an active token.",
          });
        }
      }

      const manifestPath = join(rootDir, ".litemcp-hooks.json");
      if (existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(
            readFileSync(manifestPath, "utf8"),
          ) as Partial<DispatchManifest>;
          if (manifest.version !== 1 || !Array.isArray(manifest.targets)) {
            throw new Error("Expected version=1 and targets array");
          }
          const dispatcherHooks = join(rootDir, "_litemcp-dispatcher", "hooks.json");
          if (!existsSync(dispatcherHooks)) {
            checks.push({
              id: "dispatch:plugin",
              status: "fail",
              message: `Found .litemcp-hooks.json but missing ${dispatcherHooks}.`,
              remediation: "Re-run `litemcp compile ... --multiplex`.",
            });
          } else {
            const missingTargets: string[] = [];
            for (const target of manifest.targets) {
              const missing = checkScriptExists(target.command, target.pluginRoot);
              if (missing) {
                missingTargets.push(`${target.pluginName} -> ${missing}`);
              }
            }
            if (missingTargets.length > 0) {
              checks.push({
                id: "dispatch:targets",
                status: "fail",
                message: `Dispatcher references missing script path(s): ${missingTargets.join("; ")}`,
                remediation: "Re-run `litemcp compile ... --multiplex` against current sources.",
              });
            } else {
              checks.push({
                id: "dispatch:targets",
                status: "pass",
                message: `Dispatcher manifest verified (${manifest.targets.length} target(s), all scripts present).`,
              });
            }
          }
        } catch (err) {
          checks.push({
            id: "dispatch:manifest",
            status: "fail",
            message: `Invalid .litemcp-hooks.json: ${err instanceof Error ? err.message : String(err)}`,
            remediation: "Re-run `litemcp compile ... --multiplex`.",
          });
        }
      }
    }
  }

  const explicitProbes = new Set(options.probeUrls ?? []);
  const allProbes = [...new Set([...explicitProbes, ...discoveredProbes])];
  const probeChecks = await Promise.all(
    allProbes.map(async (probeUrl): Promise<DoctorCheck> => {
      try {
        const res = await fetchImpl(probeUrl, { signal: AbortSignal.timeout(500) });
        if (res.ok) {
          return {
            id: `probe:${probeUrl}`,
            status: "pass",
            message: `HTTP endpoint healthy (${res.status}) at ${probeUrl}.`,
          };
        }
        return {
          id: `probe:${probeUrl}`,
          status: explicitProbes.has(probeUrl) ? "fail" : "warn",
          message: `HTTP endpoint returned ${res.status} at ${probeUrl}.`,
          remediation: "Verify the canonical HTTP MCP hub is running cleanly.",
        };
      } catch {
        return {
          id: `probe:${probeUrl}`,
          status: explicitProbes.has(probeUrl) ? "fail" : "warn",
          message: `HTTP endpoint unreachable at ${probeUrl}.`,
          remediation:
            "Start the canonical HTTP MCP hub (`litemcp serve` or `ops serve`), or configure `--autostart` on mcp-proxy.",
        };
      }
    }),
  );
  checks.push(...probeChecks);

  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const check of checks) {
    if (check.status === "pass") pass += 1;
    else if (check.status === "warn") warn += 1;
    else fail += 1;
  }

  return {
    ok: fail === 0,
    counts: { pass, warn, fail },
    checks,
  };
}
