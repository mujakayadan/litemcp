import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
import type { DispatchManifest, DispatchTarget } from "../runtime/dispatch.ts";
import type {
  CanonicalAgent,
  CanonicalHookEntry,
  CanonicalHookEvent,
  CanonicalPlugin,
  CanonicalRule,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
  RuleTrigger,
} from "../types.ts";
import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  copyPluginRuntime,
  ensureDir,
  inferFirstLineDescription,
  parseAuthor,
  parseMcpServersMap,
  parseRepository,
  readJsonObject,
  readSkillsDirectory,
  resolveCwdPath,
  resolveRootTokens,
  writeJsonFile,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

const CURSOR_TO_CANONICAL_EVENT: Record<string, CanonicalHookEvent> = {
  sessionStart: "sessionStart",
  beforeSubmitPrompt: "beforePrompt",
  beforeShellExecution: "beforeShell",
  beforeMCPExecution: "beforeMcp",
  afterShellExecution: "afterShell",
  afterMCPExecution: "afterMcp",
  afterFileEdit: "afterFileEdit",
  stop: "stop",
};

const CANONICAL_TO_CURSOR_EVENT: Record<CanonicalHookEvent, string> = {
  sessionStart: "sessionStart",
  beforePrompt: "beforeSubmitPrompt",
  beforeShell: "beforeShellExecution",
  beforeMcp: "beforeMCPExecution",
  afterShell: "afterShellExecution",
  afterMcp: "afterMCPExecution",
  afterFileEdit: "afterFileEdit",
  preToolUse: "beforeMCPExecution",
  postToolUse: "afterMCPExecution",
  stop: "stop",
};

function readCursorHooks(hooksPath: string): CanonicalHookEntry[] {
  if (!existsSync(hooksPath)) return [];
  const doc = readJsonObject(hooksPath);
  const rawHooks = doc.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) return [];

  const entries: CanonicalHookEntry[] = [];
  for (const [eventName, rawHandlers] of Object.entries(rawHooks)) {
    const canonicalEvent = CURSOR_TO_CANONICAL_EVENT[eventName];
    if (!canonicalEvent || !Array.isArray(rawHandlers)) continue;
    for (const item of rawHandlers) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const handler = item as Record<string, unknown>;
      const command = asString(handler.command);
      if (!command) continue;
      entries.push({
        event: canonicalEvent,
        command,
        commandMatcher: asString(handler.matcher),
        timeoutSec: asNumber(handler.timeout),
        failClosed: asBoolean(handler.failClosed),
        loopLimit: asNumber(handler.loop_limit),
      });
    }
  }
  return entries;
}

function readCursorRules(rulesDir: string): CanonicalRule[] {
  if (!existsSync(rulesDir)) return [];
  const rules: CanonicalRule[] = [];
  for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".mdc") && !entry.name.endsWith(".md")) continue;
    const filePath = join(rulesDir, entry.name);
    const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
    const alwaysApply = parsed.data.alwaysApply === true;
    const rawGlobs = parsed.data.globs;
    const globs = Array.isArray(rawGlobs)
      ? rawGlobs
      : typeof rawGlobs === "string" && rawGlobs.trim()
        ? rawGlobs.split(",").map((s) => s.trim())
        : undefined;
    const description = asString(parsed.data.description);

    let trigger: RuleTrigger = "manual";
    if (alwaysApply) trigger = "always_on";
    else if (globs && globs.length > 0) trigger = "glob";
    else if (description?.trim()) trigger = "model_decision";

    rules.push({
      name: entry.name.replace(/\.(mdc|md)$/, ""),
      description,
      trigger,
      globs,
      content: parsed.body,
      sourcePath: filePath,
    });
  }
  return rules;
}

function readCursorAgents(agentsDir: string): CanonicalAgent[] {
  if (!existsSync(agentsDir)) return [];
  const agents: CanonicalAgent[] = [];
  for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = join(agentsDir, entry.name);
    const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
    const fallbackName = entry.name.replace(/\.md$/, "");
    const name = asString(parsed.data.name) ?? fallbackName;
    const description =
      asString(parsed.data.description) ?? inferFirstLineDescription(parsed.body, name);
    const rawTools = parsed.data.tools;
    const tools = Array.isArray(rawTools)
      ? rawTools
      : typeof rawTools === "string" && rawTools.trim()
        ? rawTools.split(",").map((s) => s.trim())
        : undefined;

    agents.push({
      name,
      description,
      prompt: parsed.body,
      readonly: parsed.data.readonly === true,
      tools,
      model: asString(parsed.data.model),
      sourcePath: filePath,
    });
  }
  return agents;
}

/** Detect whether a directory is a Cursor plugin. */
export function isCursorPluginDir(dir: string): boolean {
  return (
    existsSync(join(dir, ".cursor-plugin", "plugin.json")) ||
    existsSync(join(dir, "hooks", "hooks.json")) ||
    existsSync(join(dir, "mcp.json"))
  );
}

/** Read a Cursor plugin directory into the canonical plugin representation. */
export function readCursorPlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const manifestPath = join(sourceDir, ".cursor-plugin", "plugin.json");
  const manifest = existsSync(manifestPath) ? readJsonObject(manifestPath) : {};

  return {
    name: asString(manifest.name) ?? basename(sourceDir),
    displayName: asString(manifest.displayName),
    version: asString(manifest.version),
    description: asString(manifest.description),
    author: parseAuthor(manifest.author),
    license: asString(manifest.license),
    keywords: asStringArray(manifest.keywords),
    homepage: asString(manifest.homepage),
    repository: parseRepository(manifest.repository),
    disabled: asBoolean(manifest.disabled),
    sourceDir,
    sourceHarness: "cursor",
    mcpServers: parseMcpServersMap(join(sourceDir, "mcp.json")),
    hooks: readCursorHooks(join(sourceDir, "hooks", "hooks.json")),
    rules: readCursorRules(join(sourceDir, "rules")),
    skills: readSkillsDirectory(join(sourceDir, "skills")),
    agents: readCursorAgents(join(sourceDir, "agents")),
  };
}

/** Discover plugin directories from a Cursor marketplace repository or plugins parent folder. */
export function discoverCursorMarketplacePlugins(rootDir: string): string[] {
  const resolved = resolve(rootDir);
  const marketplacePath = join(resolved, ".cursor-plugin", "marketplace.json");
  if (existsSync(marketplacePath)) {
    const doc = readJsonObject(marketplacePath);
    const plugins = Array.isArray(doc.plugins) ? doc.plugins : [];
    const dirs: string[] = [];
    for (const entry of plugins) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const source = asString((entry as Record<string, unknown>).source);
      if (!source) continue;
      const target = resolve(resolved, source);
      if (existsSync(target)) dirs.push(target);
    }
    return dirs;
  }

  const pluginsSubdir = join(resolved, "plugins");
  if (existsSync(pluginsSubdir)) {
    return readdirSync(pluginsSubdir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(pluginsSubdir, entry.name))
      .filter((dir) => isCursorPluginDir(dir));
  }

  return [];
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function toBase64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function hasShellMeta(command: string): boolean {
  return /["'`$&|;<>()]/.test(command);
}

function formatBridgePrefix(litemcpBin: string | string[] | undefined): string[] {
  if (Array.isArray(litemcpBin) && litemcpBin.length > 0) {
    return litemcpBin.map((part) => shellQuote(part));
  }
  return [shellQuote(typeof litemcpBin === "string" && litemcpBin ? litemcpBin : "litemcp")];
}

function buildCursorHookCommand(
  plugin: CanonicalPlugin,
  hook: CanonicalHookEntry,
  runtimeRoot: string,
  litemcpBin: string | string[] | undefined,
): string {
  const resolvedCommand = resolveRootTokens(hook.command, runtimeRoot);
  if (plugin.sourceHarness === "cursor") {
    return resolvedCommand;
  }

  const mcpNames = plugin.mcpServers.map((s) => s.name);
  const bridgeFlags = [
    ...formatBridgePrefix(litemcpBin),
    "hook",
    "--from",
    "cursor",
    "--to",
    plugin.sourceHarness,
    "--event",
    hook.event,
    "--plugin-root",
    shellQuote(runtimeRoot),
  ];

  if (mcpNames.length > 0 && (hook.event === "beforeMcp" || hook.event === "afterMcp")) {
    bridgeFlags.push("--mcp-servers", shellQuote(mcpNames.join(",")));
  }
  if (hook.commandMatcher) {
    // Base64 avoids backslash and regex-metacharacter mangling across cmd /c and sh -c.
    bridgeFlags.push("--match-command-b64", toBase64(hook.commandMatcher));
  }
  if (hook.failClosed) {
    bridgeFlags.push("--fail-closed");
  }
  if (hasShellMeta(resolvedCommand)) {
    bridgeFlags.push("--cmd-b64", toBase64(resolvedCommand));
  } else {
    bridgeFlags.push("--", resolvedCommand);
  }
  return bridgeFlags.join(" ");
}

/** Compile a canonical plugin into a Cursor plugin directory. */
export function compileToCursor(plugin: CanonicalPlugin, options: CompileOptions): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeMode = options.runtime ?? "copy";
  const runtimeRoot = runtimeMode === "copy" ? outDir : plugin.sourceDir;
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];
  ensureDir(outDir);

  if (runtimeMode === "copy" && plugin.sourceDir !== outDir) {
    filesWritten.push(...copyPluginRuntime(plugin.sourceDir, outDir));
  }

  const manifest: Record<string, unknown> = { name: plugin.name };
  if (plugin.displayName) manifest.displayName = plugin.displayName;
  if (plugin.version) manifest.version = plugin.version;
  if (plugin.description) manifest.description = plugin.description;
  if (plugin.author) manifest.author = plugin.author;
  if (plugin.license) manifest.license = plugin.license;
  if (plugin.keywords) manifest.keywords = plugin.keywords;
  if (plugin.homepage) manifest.homepage = plugin.homepage;
  if (plugin.repository) manifest.repository = plugin.repository;
  if (plugin.disabled !== undefined) manifest.disabled = plugin.disabled;
  const manifestPath = join(outDir, ".cursor-plugin", "plugin.json");
  writeJsonFile(manifestPath, manifest);
  filesWritten.push(manifestPath);

  if (plugin.mcpServers.length > 0) {
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const server of plugin.mcpServers) {
      const out: Record<string, unknown> = {};
      if (server.command) out.command = resolveRootTokens(server.command, runtimeRoot);
      if (server.args) out.args = server.args.map((arg) => resolveRootTokens(arg, runtimeRoot));
      if (server.env) {
        out.env = Object.fromEntries(
          Object.entries(server.env).map(([k, v]) => [k, resolveRootTokens(v, runtimeRoot)]),
        );
      }
      if (server.cwd) out.cwd = resolveCwdPath(server.cwd, runtimeRoot);
      if (server.url) out.url = server.url;
      if (server.headers) out.headers = server.headers;
      if (server.disabled !== undefined) out.disabled = server.disabled;
      mcpServers[server.name] = out;
    }
    const mcpPath = join(outDir, "mcp.json");
    writeJsonFile(mcpPath, { mcpServers });
    filesWritten.push(mcpPath);
  }

  if (!options.skipHooks && plugin.hooks.length > 0) {
    const hooksMap: Record<string, Array<Record<string, unknown>>> = {};
    for (const hook of plugin.hooks) {
      const eventName = CANONICAL_TO_CURSOR_EVENT[hook.event];
      const command = buildCursorHookCommand(plugin, hook, runtimeRoot, options.litemcpBin);
      const list = hooksMap[eventName] ?? [];
      list.push({
        command,
        ...(hook.commandMatcher ? { matcher: hook.commandMatcher } : {}),
        ...(hook.timeoutSec !== undefined ? { timeout: hook.timeoutSec } : {}),
        ...(hook.failClosed !== undefined ? { failClosed: hook.failClosed } : {}),
        ...(hook.loopLimit !== undefined ? { loop_limit: hook.loopLimit } : {}),
      });
      hooksMap[eventName] = list;
    }
    const hooksPath = join(outDir, "hooks", "hooks.json");
    writeJsonFile(hooksPath, { version: 1, hooks: hooksMap });
    filesWritten.push(hooksPath);
  }

  for (const rule of plugin.rules) {
    const rulePath = join(outDir, "rules", `${rule.name}.mdc`);
    const content = serializeFrontmatter(
      {
        description: rule.description,
        alwaysApply: rule.trigger === "always_on" ? true : undefined,
        globs: rule.globs && rule.globs.length > 0 ? rule.globs : undefined,
      },
      rule.content,
    );
    writeTextFile(rulePath, content);
    filesWritten.push(rulePath);
  }

  filesWritten.push(...writeSkillsDirectory(plugin.skills, outDir));

  for (const agent of plugin.agents) {
    const agentPath = join(outDir, "agents", `${agent.name}.md`);
    writeTextFile(
      agentPath,
      serializeFrontmatter(
        {
          name: agent.name,
          description: agent.description,
          model: agent.model ?? "inherit",
          readonly: agent.readonly,
          tools: agent.tools && agent.tools.length > 0 ? agent.tools : undefined,
        },
        agent.prompt,
      ),
    );
    filesWritten.push(agentPath);
  }

  return {
    pluginName: plugin.name,
    target: "cursor",
    outDir,
    filesWritten,
    warnings,
  };
}

function splitTargetCommand(command: string): string[] {
  if (hasShellMeta(command)) return [command];
  return command.trim().split(/\s+/).filter(Boolean);
}

/** Collect multiplexed DispatchTargets from compiled plugins targeting Cursor. */
export function buildCursorDispatchTargets(
  plugins: Array<{ plugin: CanonicalPlugin; outDir: string }>,
  runtimeMode: "copy" | "reference",
): DispatchTarget[] {
  const targets: DispatchTarget[] = [];
  for (const { plugin, outDir } of plugins) {
    const runtimeRoot = runtimeMode === "copy" ? outDir : plugin.sourceDir;
    const mcpNames = plugin.mcpServers.map((s) => s.name);
    for (const hook of plugin.hooks) {
      targets.push({
        pluginName: plugin.name,
        from: "cursor",
        to: plugin.sourceHarness,
        event: hook.event,
        pluginRoot: runtimeRoot,
        command: splitTargetCommand(resolveRootTokens(hook.command, runtimeRoot)),
        ...(hook.commandMatcher ? { commandMatcher: hook.commandMatcher } : {}),
        ...(mcpNames.length > 0 && (hook.event === "beforeMcp" || hook.event === "afterMcp")
          ? { mcpServerHints: mcpNames }
          : {}),
        ...(hook.failClosed !== undefined ? { failClosed: hook.failClosed } : {}),
        ...(hook.timeoutSec !== undefined ? { timeoutMs: hook.timeoutSec * 1000 } : {}),
      });
    }
  }
  return targets;
}

/** Emit a single-process `_litemcp-dispatcher` Cursor plugin and `.litemcp-hooks.json` manifest. */
export function writeCursorDispatcher(
  outDir: string,
  targets: DispatchTarget[],
  litemcpBin: string | string[] | undefined,
): string[] {
  const resolvedOut = resolve(outDir);
  const manifestPath = join(resolvedOut, ".litemcp-hooks.json");
  const manifest: DispatchManifest = {
    version: 1,
    from: "cursor",
    targets,
  };
  writeJsonFile(manifestPath, manifest);

  const dispatcherDir = join(resolvedOut, "_litemcp-dispatcher");
  const pluginJsonPath = join(dispatcherDir, ".cursor-plugin", "plugin.json");
  writeJsonFile(pluginJsonPath, {
    name: "_litemcp-dispatcher",
    displayName: "litemcp Hook Dispatcher",
    version: "1.0.0",
    description: "Single-process multiplexed hook dispatcher generated by litemcp.",
  });

  const dispatchCmd = [
    ...formatBridgePrefix(litemcpBin),
    "dispatch",
    "--manifest",
    shellQuote(manifestPath),
  ].join(" ");

  const byCursorEvent = new Map<string, DispatchTarget[]>();
  for (const target of targets) {
    const eventName = CANONICAL_TO_CURSOR_EVENT[target.event];
    const list = byCursorEvent.get(eventName) ?? [];
    list.push(target);
    byCursorEvent.set(eventName, list);
  }

  const hooksMap: Record<string, Array<Record<string, unknown>>> = {};
  for (const [eventName, eventTargets] of byCursorEvent.entries()) {
    const maxTimeoutSec = eventTargets.reduce(
      (max, t) => Math.max(max, Math.ceil((t.timeoutMs ?? 10_000) / 1000)),
      10,
    );
    const hasFailClosed = eventTargets.some((t) => t.failClosed === true);
    hooksMap[eventName] = [
      {
        command: dispatchCmd,
        timeout: maxTimeoutSec,
        ...(hasFailClosed ? { failClosed: true } : {}),
      },
    ];
  }

  const hooksJsonPath = join(dispatcherDir, "hooks", "hooks.json");
  writeJsonFile(hooksJsonPath, { version: 1, hooks: hooksMap });
  return [manifestPath, pluginJsonPath, hooksJsonPath];
}
