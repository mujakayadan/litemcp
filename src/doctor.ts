import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { isBuiltinHookId } from "./hooks/builtins.ts";
import type { DispatchManifest } from "./runtime/dispatch.ts";
import { expandHomePath } from "./runtime/proxy.ts";

export type DoctorStatus = "pass" | "warn" | "fail";
export type CompiledPluginLayout =
  | "antigravity"
  | "cursor"
  | "codex"
  | "claude-code"
  | "gemini-cli";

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
  probeTool?: string | undefined;
  tokenEnv?: string | undefined;
  dir?: string | undefined;
  probeUrls?: string[] | undefined;
  env?: Record<string, string | undefined> | undefined;
  fetchImpl?: typeof fetch | undefined;
  nodeVersion?: string | undefined;
}

interface TokenRequirement {
  tokenEnv?: string | undefined;
  tokenFiles: Set<string>;
}

interface CompiledPluginTarget {
  name: string;
  dir: string;
  layout: CompiledPluginLayout;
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

function extractEnvPlaceholders(value: string): string[] {
  const names: string[] = [];
  const regex = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
  for (const match of value.matchAll(regex)) {
    if (match[1]) names.push(match[1]);
  }
  return names;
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

function detectCompiledLayout(pluginDir: string): CompiledPluginLayout | undefined {
  const hasClaudeManifest = existsSync(join(pluginDir, ".claude-plugin", "plugin.json"));
  const hasGeminiManifest = existsSync(join(pluginDir, "gemini-extension.json"));
  const hasCodexManifest = existsSync(join(pluginDir, ".codex-plugin", "plugin.json"));
  const hasCursorManifest = existsSync(join(pluginDir, ".cursor-plugin", "plugin.json"));
  const hasCursorFiles =
    hasCursorManifest ||
    existsSync(join(pluginDir, "mcp.json")) ||
    existsSync(join(pluginDir, "hooks", "hooks.json"));
  const hasAntigravityFiles =
    existsSync(join(pluginDir, "plugin.json")) ||
    existsSync(join(pluginDir, "mcp_config.json")) ||
    existsSync(join(pluginDir, "hooks.json"));

  if (hasClaudeManifest) return "claude-code";
  if (hasGeminiManifest) return "gemini-cli";
  if (hasCodexManifest) return "codex";
  if (hasCursorManifest) return "cursor";
  if (hasAntigravityFiles) return "antigravity";
  if (hasCursorFiles) return "cursor";
  return undefined;
}

function addEnvRequirement(tokenRequirements: Map<string, TokenRequirement>, envVar: string): void {
  const key = `env:${envVar}`;
  if (!tokenRequirements.has(key)) {
    tokenRequirements.set(key, { tokenEnv: envVar, tokenFiles: new Set<string>() });
  }
}

function collectRecordEnvRequirements(
  rawRecord: unknown,
  tokenRequirements: Map<string, TokenRequirement>,
): void {
  if (!rawRecord || typeof rawRecord !== "object" || Array.isArray(rawRecord)) return;
  for (const val of Object.values(rawRecord as Record<string, unknown>)) {
    if (typeof val !== "string") continue;
    for (const envVar of extractEnvPlaceholders(val)) {
      addEnvRequirement(tokenRequirements, envVar);
    }
  }
}

function inspectMcpConfigFile(
  mcpPath: string,
  pluginName: string,
  layout: CompiledPluginLayout,
  checks: DoctorCheck[],
  variablePlugins: string[],
  discoveredProbes: Set<string>,
  tokenRequirements: Map<string, TokenRequirement>,
): void {
  const fileLabel =
    layout === "cursor"
      ? "mcp.json"
      : layout === "codex" || layout === "claude-code"
        ? ".mcp.json"
        : layout === "gemini-cli"
          ? "gemini-extension.json"
          : "mcp_config.json";
  try {
    const doc = readJsonStrict(mcpPath);
    const servers = doc.mcpServers;
    if (servers === undefined) return;
    if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
      throw new Error("Expected `mcpServers` object");
    }
    for (const rawServer of Object.values(servers as Record<string, unknown>)) {
      if (!rawServer || typeof rawServer !== "object" || Array.isArray(rawServer)) {
        continue;
      }
      const server = rawServer as Record<string, unknown>;
      if (
        layout === "antigravity" &&
        Array.isArray(server.variables) &&
        server.variables.length > 0
      ) {
        variablePlugins.push(pluginName);
      }
      if (typeof server.url === "string") {
        const health = isLoopbackOrigin(server.url);
        if (health) discoveredProbes.add(health);
      }
      collectRecordEnvRequirements(server.headers, tokenRequirements);
      collectRecordEnvRequirements(server.http_headers, tokenRequirements);
      collectRecordEnvRequirements(server.env, tokenRequirements);
      if (typeof server.bearer_token_env_var === "string") {
        addEnvRequirement(tokenRequirements, server.bearer_token_env_var);
      }
      if (server.env_http_headers && typeof server.env_http_headers === "object") {
        for (const envVar of Object.values(server.env_http_headers as Record<string, unknown>)) {
          if (typeof envVar === "string") addEnvRequirement(tokenRequirements, envVar);
        }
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
          const key = `proxy:${tokenEnv ?? ""}|${tokenFiles.join(",")}`;
          const req = tokenRequirements.get(key) ?? {
            tokenEnv,
            tokenFiles: new Set<string>(),
          };
          for (const tf of tokenFiles) req.tokenFiles.add(tf);
          tokenRequirements.set(key, req);
        }
        for (const mapping of extractFlagValues(server.args, "--header-env")) {
          const eq = mapping.indexOf("=");
          const envVar = eq > 0 ? mapping.slice(eq + 1).trim() : "";
          if (envVar) addEnvRequirement(tokenRequirements, envVar);
        }
      }
    }
  } catch (err) {
    checks.push({
      id: `plugin:${pluginName}:mcp`,
      status: "fail",
      message: `Invalid ${fileLabel} in ${pluginName}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

function inspectCompiledPlugin(
  target: CompiledPluginTarget,
  checks: DoctorCheck[],
  variablePlugins: string[],
  discoveredProbes: Set<string>,
  tokenRequirements: Map<string, TokenRequirement>,
): void {
  const manifestPath =
    target.layout === "cursor"
      ? join(target.dir, ".cursor-plugin", "plugin.json")
      : target.layout === "codex"
        ? join(target.dir, ".codex-plugin", "plugin.json")
        : target.layout === "claude-code"
          ? join(target.dir, ".claude-plugin", "plugin.json")
          : target.layout === "gemini-cli"
            ? join(target.dir, "gemini-extension.json")
            : join(target.dir, "plugin.json");
  const manifestLabel =
    target.layout === "cursor"
      ? ".cursor-plugin/plugin.json"
      : target.layout === "codex"
        ? ".codex-plugin/plugin.json"
        : target.layout === "claude-code"
          ? ".claude-plugin/plugin.json"
          : target.layout === "gemini-cli"
            ? "gemini-extension.json"
            : "plugin.json";

  if (existsSync(manifestPath)) {
    try {
      readJsonStrict(manifestPath);
    } catch (err) {
      checks.push({
        id: `plugin:${target.name}:manifest`,
        status: "fail",
        message: `Invalid ${manifestLabel} in ${target.name}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const hasNestedHooks =
    target.layout === "cursor" ||
    target.layout === "codex" ||
    target.layout === "claude-code" ||
    target.layout === "gemini-cli";
  const hooksPath = hasNestedHooks
    ? join(target.dir, "hooks", "hooks.json")
    : join(target.dir, "hooks.json");
  const hooksLabel = hasNestedHooks ? "hooks/hooks.json" : "hooks.json";

  if (existsSync(hooksPath)) {
    try {
      const hooksDoc = readJsonStrict(hooksPath);
      if (
        hasNestedHooks &&
        hooksDoc.hooks !== undefined &&
        (!hooksDoc.hooks || typeof hooksDoc.hooks !== "object" || Array.isArray(hooksDoc.hooks))
      ) {
        throw new Error("Expected `hooks` object");
      }
    } catch (err) {
      checks.push({
        id: `plugin:${target.name}:hooks`,
        status: "fail",
        message: `Invalid ${hooksLabel} in ${target.name}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const mcpPath =
    target.layout === "cursor"
      ? join(target.dir, "mcp.json")
      : target.layout === "codex" || target.layout === "claude-code"
        ? join(target.dir, ".mcp.json")
        : target.layout === "gemini-cli"
          ? join(target.dir, "gemini-extension.json")
          : join(target.dir, "mcp_config.json");
  if (existsSync(mcpPath)) {
    inspectMcpConfigFile(
      mcpPath,
      target.name,
      target.layout,
      checks,
      variablePlugins,
      discoveredProbes,
      tokenRequirements,
    );
  }
}

function validateDispatcherManifest(rootDir: string, checks: DoctorCheck[]): void {
  const manifestPath = join(rootDir, ".litemcp-hooks.json");
  if (!existsSync(manifestPath)) return;

  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<DispatchManifest>;
    if (manifest.version !== 1 || !Array.isArray(manifest.targets)) {
      throw new Error("Expected version=1 and targets array");
    }

    const dispatcherDir = join(rootDir, "_litemcp-dispatcher");
    const isCursorDispatcher = manifest.from === "cursor";
    const dispatcherHooks = isCursorDispatcher
      ? join(dispatcherDir, "hooks", "hooks.json")
      : join(dispatcherDir, "hooks.json");
    const dispatcherManifest = isCursorDispatcher
      ? join(dispatcherDir, ".cursor-plugin", "plugin.json")
      : join(dispatcherDir, "plugin.json");

    if (!existsSync(dispatcherHooks) || (isCursorDispatcher && !existsSync(dispatcherManifest))) {
      checks.push({
        id: "dispatch:plugin",
        status: "fail",
        message: `Found .litemcp-hooks.json (${manifest.from ?? "antigravity"}) but missing dispatcher files in ${dispatcherDir}.`,
        remediation: isCursorDispatcher
          ? "Re-run `litemcp compile ... --to cursor --multiplex`."
          : "Re-run `litemcp compile ... --multiplex`.",
      });
      return;
    }

    const missingTargets: string[] = [];
    for (const target of manifest.targets) {
      if (target.builtin !== undefined) {
        if (!isBuiltinHookId(target.builtin)) {
          missingTargets.push(
            `${target.pluginName} -> unknown builtin "${String(target.builtin)}"`,
          );
        }
        continue;
      }
      if (!target.command || target.command.length === 0) {
        missingTargets.push(`${target.pluginName} -> missing command`);
        continue;
      }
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
  } catch (err) {
    checks.push({
      id: "dispatch:manifest",
      status: "fail",
      message: `Invalid .litemcp-hooks.json: ${err instanceof Error ? err.message : String(err)}`,
      remediation: "Re-run `litemcp compile ... --multiplex`.",
    });
  }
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
  const tokenRequirements = new Map<string, TokenRequirement>();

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

      const targets: CompiledPluginTarget[] = [];
      const rootLayout = detectCompiledLayout(rootDir);
      if (rootLayout) {
        targets.push({ name: basename(rootDir), dir: rootDir, layout: rootLayout });
      } else {
        for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const pDir = join(rootDir, entry.name);
          const layout = detectCompiledLayout(pDir);
          if (layout) {
            targets.push({ name: entry.name, dir: pDir, layout });
          }
        }
      }

      const layoutCounts: Record<CompiledPluginLayout, number> = {
        antigravity: 0,
        cursor: 0,
        codex: 0,
        "claude-code": 0,
        "gemini-cli": 0,
      };
      for (const target of targets) {
        layoutCounts[target.layout] += 1;
        inspectCompiledPlugin(target, checks, variablePlugins, discoveredProbes, tokenRequirements);
      }

      const pluginCount = targets.length;
      const layoutSummary: string[] = [];
      for (const layout of [
        "antigravity",
        "cursor",
        "codex",
        "claude-code",
        "gemini-cli",
      ] as const) {
        if (layoutCounts[layout] > 0) layoutSummary.push(`${layoutCounts[layout]} ${layout}`);
      }

      checks.push({
        id: "bundles:plugins",
        status: pluginCount > 0 ? "pass" : "warn",
        message:
          pluginCount > 0
            ? `Inspected ${pluginCount} compiled plugin directory(s) (${layoutSummary.join(", ")}).`
            : "Inspected 0 compiled plugin directory(s).",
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
      } else if (layoutCounts.antigravity > 0) {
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

      validateDispatcherManifest(rootDir, checks);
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
            "Start the canonical HTTP MCP hub (`litemcp serve`), or configure `--autostart` on mcp-proxy.",
        };
      }
    }),
  );
  checks.push(...probeChecks);
  if (options.probeTool !== undefined)
    checks.push(
      await discoverTool(options.probeTool, env[options.tokenEnv ?? "OPS_MCP_TOKEN"], fetchImpl),
    );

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

async function discoverTool(
  value: string,
  token: string | undefined,
  request: typeof fetch,
): Promise<DoctorCheck> {
  const failure = (message: string): DoctorCheck => ({
    id: "probe:tool",
    status: "fail",
    message,
    remediation: "Verify the local hub, token environment and required read tool in this worker.",
  });
  const match = /^([A-Za-z0-9_-][A-Za-z0-9._-]{0,100})\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,150})$/.exec(
    value,
  );
  if (!match) return failure("Expected route/tool.");
  if (!token?.trim()) return failure("Missing hub credential.");
  const [, route, tool] = match;
  try {
    const res = await request(`http://127.0.0.1:47821/mcp/${route}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return failure(`Hub returned HTTP ${res.status}.`);
    }
    const msg = (await res.json()) as {
      jsonrpc?: unknown;
      id?: unknown;
      error?: unknown;
      result?: { tools?: unknown };
    } | null;
    if (
      msg?.jsonrpc !== "2.0" ||
      msg.id !== 1 ||
      msg.error ||
      !Array.isArray(msg.result?.tools) ||
      !msg.result.tools.some(
        (t: unknown) => t && typeof t === "object" && "name" in t && t.name === tool,
      )
    )
      return failure("Required tool absent or invalid reply.");
    return {
      id: "probe:tool",
      status: "pass",
      message: `Discovered ${value} through authenticated tools/list. Invocation untested.`,
    };
  } catch {
    return failure("Discovery unavailable or malformed.");
  }
}
