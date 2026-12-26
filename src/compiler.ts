import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildAntigravityDispatchTargets,
  compileToAntigravity,
  isAntigravityPluginDir,
  readAntigravityPlugin,
  writeAntigravityDispatcher,
} from "./adapters/antigravity.ts";
import {
  compileToCanonical,
  discoverCanonicalSuitePlugins,
  isCanonicalPluginDir,
  readCanonicalPlugin,
} from "./adapters/canonical.ts";
import {
  compileToClaudeCode,
  isClaudeCodePluginDir,
  readClaudeCodePlugin,
} from "./adapters/claude.ts";
import { compileToCodex, isCodexPluginDir, readCodexPlugin } from "./adapters/codex.ts";
import { compileToCopilot, isCopilotPluginDir, readCopilotPlugin } from "./adapters/copilot.ts";
import {
  buildCursorDispatchTargets,
  compileToCursor,
  discoverCursorMarketplacePlugins,
  isCursorPluginDir,
  readCursorPlugin,
  writeCursorDispatcher,
} from "./adapters/cursor.ts";
import {
  compileToGeminiCli,
  isGeminiCliPluginDir,
  readGeminiCliPlugin,
} from "./adapters/gemini.ts";
import { compileToOpenCode, isOpenCodePluginDir, readOpenCodePlugin } from "./adapters/opencode.ts";
import { resolveLitemcpBinParts, writeJsonFile } from "./adapters/shared.ts";
import { createLogger } from "./logger.ts";
import type { CanonicalPlugin, CompileOptions, CompileResult, HarnessId } from "./types.ts";

const log = createLogger("litemcp:compiler");

function removeStalePluginDir(dir: string): void {
  if (!existsSync(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
      throw err;
    }
    // Windows IDEs may hold a watch handle on an active plugin folder; clear inner files best-effort.
    try {
      for (const entry of readdirSync(dir)) {
        try {
          rmSync(join(dir, entry), { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      }
    } catch {
      /* ignore */
    }
    log.warn("Could not remove locked stale plugin directory; continuing", { dir, code });
  }
}

export interface PluginInspection {
  name: string;
  sourceHarness: HarnessId;
  sourceDir: string;
  mcpServers: string[];
  hookEvents: string[];
  rules: string[];
  skills: string[];
  agents: string[];
}

export interface SuiteCompileResult {
  target: HarnessId;
  outDir: string;
  results: CompileResult[];
}

/** Detect source harness format of a plugin directory. */
export function detectPluginHarness(pluginDir: string): HarnessId {
  const dir = resolve(pluginDir);
  if (isCanonicalPluginDir(dir)) return "canonical";
  if (existsSync(join(dir, ".cursor-plugin", "plugin.json"))) return "cursor";
  if (isClaudeCodePluginDir(dir)) return "claude-code";
  if (isGeminiCliPluginDir(dir)) return "gemini-cli";
  if (isAntigravityPluginDir(dir)) return "antigravity";
  if (isOpenCodePluginDir(dir)) return "opencode";
  if (isCopilotPluginDir(dir)) return "copilot";
  if (isCodexPluginDir(dir)) return "codex";
  if (isCursorPluginDir(dir)) return "cursor";
  throw new Error(`Could not recognize plugin format in ${dir}`);
}

/** Read a single plugin directory into the canonical plugin representation. */
export function readPlugin(pluginDir: string, sourceHarness?: HarnessId): CanonicalPlugin {
  const dir = resolve(pluginDir);
  const harness = sourceHarness ?? detectPluginHarness(dir);
  switch (harness) {
    case "canonical":
      return readCanonicalPlugin(dir);
    case "cursor":
      return readCursorPlugin(dir);
    case "antigravity":
      return readAntigravityPlugin(dir);
    case "claude-code":
      return readClaudeCodePlugin(dir);
    case "codex":
      return readCodexPlugin(dir);
    case "gemini-cli":
      return readGeminiCliPlugin(dir);
    case "opencode":
      return readOpenCodePlugin(dir);
    case "copilot":
      return readCopilotPlugin(dir);
    default: {
      const exhaustive: never = harness;
      throw new Error(`Unsupported source harness: ${String(exhaustive)}`);
    }
  }
}

/** Discover plugin directories from a single plugin, marketplace root, or `plugins/` parent directory. */
export function discoverPlugins(sourcePath: string): string[] {
  const dir = resolve(sourcePath);
  if (!existsSync(dir)) {
    throw new Error(`Source path does not exist: ${dir}`);
  }

  if (isCanonicalPluginDir(dir)) {
    return [dir];
  }

  if (existsSync(join(dir, ".litemcp", "suite.json"))) {
    return discoverCanonicalSuitePlugins(dir);
  }

  const canonicalSuitePlugins = discoverCanonicalSuitePlugins(dir);
  if (canonicalSuitePlugins.length > 0) {
    return canonicalSuitePlugins;
  }

  if (isCursorPluginDir(dir) || isAntigravityPluginDir(dir)) {
    return [dir];
  }

  const marketplacePlugins = discoverCursorMarketplacePlugins(dir);
  if (marketplacePlugins.length > 0) {
    return marketplacePlugins;
  }

  const children = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name))
    .filter((child) => isSinglePluginInput(child));
  return children;
}

/** Summarize the components of a canonical plugin without modifying disk. */
export function inspectPlugin(plugin: CanonicalPlugin): PluginInspection {
  return {
    name: plugin.name,
    sourceHarness: plugin.sourceHarness,
    sourceDir: plugin.sourceDir,
    mcpServers: plugin.mcpServers.map((s) => s.name),
    hookEvents: [...new Set(plugin.hooks.map((h) => h.event))],
    rules: plugin.rules.map((r) => `${r.name} (${r.trigger})`),
    skills: plugin.skills.map((s) => s.name),
    agents: plugin.agents.map((a) => a.name),
  };
}

/** Compile a single canonical plugin to the target harness format. */
export function compilePlugin(plugin: CanonicalPlugin, options: CompileOptions): CompileResult {
  switch (options.target) {
    case "canonical":
      return compileToCanonical(plugin, options);
    case "antigravity":
      return compileToAntigravity(plugin, options);
    case "cursor":
      return compileToCursor(plugin, options);
    case "claude-code":
      return compileToClaudeCode(plugin, options);
    case "codex":
      return compileToCodex(plugin, options);
    case "gemini-cli":
      return compileToGeminiCli(plugin, options);
    case "opencode":
      return compileToOpenCode(plugin, options);
    case "copilot":
      return compileToCopilot(plugin, options);
    default: {
      const exhaustive: never = options.target;
      throw new Error(`Unsupported target harness: ${String(exhaustive)}`);
    }
  }
}

/** Compile a single plugin or an entire plugin suite/marketplace into `<outDir>/<pluginName>/`. */
export function compileSuite(
  sourcePath: string,
  options: CompileOptions & {
    writeRegistry?: boolean | undefined;
    multiplex?: boolean | undefined;
  },
): SuiteCompileResult {
  const pluginDirs = discoverPlugins(sourcePath);
  if (pluginDirs.length === 0) {
    throw new Error(`No plugins found in ${resolve(sourcePath)}`);
  }

  const effectiveOptions: typeof options =
    options.autostartHub && !options.proxyAutostart
      ? {
          ...options,
          proxyAutostart: [
            ...resolveLitemcpBinParts(options.litemcpBin),
            "serve",
            "--config",
            resolve(sourcePath),
            ...(options.proxyTokenFile ? ["--token-file", options.proxyTokenFile] : []),
          ],
        }
      : options;

  const outDir = resolve(effectiveOptions.outDir);
  const runtimeMode = effectiveOptions.runtime ?? "copy";
  const useMultiplex =
    (effectiveOptions.target === "antigravity" || effectiveOptions.target === "cursor") &&
    effectiveOptions.multiplex === true;
  const singleInput = pluginDirs.length === 1 && isSinglePluginInput(sourcePath);
  const compiledPlugins: Array<{ plugin: CanonicalPlugin; outDir: string }> = [];
  const results: CompileResult[] = [];
  for (const pluginDir of pluginDirs) {
    const plugin = readPlugin(pluginDir);
    const pluginOutDir = singleInput ? outDir : join(outDir, plugin.name);
    if (
      !singleInput &&
      effectiveOptions.target !== "canonical" &&
      plugin.targets &&
      plugin.targets.length > 0 &&
      !plugin.targets.includes(effectiveOptions.target)
    ) {
      removeStalePluginDir(pluginOutDir);
      continue;
    }
    compiledPlugins.push({ plugin, outDir: pluginOutDir });
    results.push(
      compilePlugin(plugin, {
        ...effectiveOptions,
        runtime: runtimeMode,
        outDir: pluginOutDir,
        skipHooks: useMultiplex || effectiveOptions.skipHooks,
      }),
    );
  }

  if (useMultiplex) {
    const targets =
      options.target === "antigravity"
        ? buildAntigravityDispatchTargets(compiledPlugins, runtimeMode)
        : buildCursorDispatchTargets(compiledPlugins, runtimeMode);
    if (targets.length > 0) {
      const filesWritten =
        options.target === "antigravity"
          ? writeAntigravityDispatcher(outDir, targets, options.litemcpBin)
          : writeCursorDispatcher(outDir, targets, options.litemcpBin);
      results.push({
        pluginName: "_litemcp-dispatcher",
        target: options.target,
        outDir: join(outDir, "_litemcp-dispatcher"),
        filesWritten,
        warnings: [],
      });
    }
  }

  if (options.target === "antigravity" && options.writeRegistry) {
    writeJsonFile(join(outDir, "plugins.json"), {
      entries: [{ path: "." }],
    });
  }

  return {
    target: options.target,
    outDir,
    results,
  };
}

function isSinglePluginInput(sourcePath: string): boolean {
  const dir = resolve(sourcePath);
  return (
    isCanonicalPluginDir(dir) ||
    existsSync(join(dir, ".cursor-plugin", "plugin.json")) ||
    isClaudeCodePluginDir(dir) ||
    isGeminiCliPluginDir(dir) ||
    isAntigravityPluginDir(dir) ||
    isOpenCodePluginDir(dir) ||
    isCopilotPluginDir(dir) ||
    isCodexPluginDir(dir) ||
    isCursorPluginDir(dir)
  );
}
