import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
import type {
  CanonicalAgent,
  CanonicalHookEntry,
  CanonicalHookEvent,
  CanonicalPlugin,
  CanonicalRule,
  CanonicalSuiteHubConfig,
  CanonicalSuiteManifest,
  CanonicalSuitePluginEntry,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
  HarnessId,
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
  resolveRootTokens,
  writeJsonFile,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

const CANONICAL_HOOK_EVENTS = new Set<CanonicalHookEvent>([
  "sessionStart",
  "beforePrompt",
  "beforeShell",
  "beforeMcp",
  "afterShell",
  "afterMcp",
  "afterFileEdit",
  "preToolUse",
  "postToolUse",
  "stop",
]);

function isCanonicalHookEvent(value: string): value is CanonicalHookEvent {
  return CANONICAL_HOOK_EVENTS.has(value as CanonicalHookEvent);
}

/** Detect whether a directory is a canonical `.litemcp/` plugin. */
export function isCanonicalPluginDir(dir: string): boolean {
  return existsSync(join(dir, ".litemcp", "plugin.json"));
}

/** Read `.litemcp/suite.json` from a suite root directory if present. */
export function readCanonicalSuiteManifest(rootDir: string): CanonicalSuiteManifest | undefined {
  const resolved = resolve(rootDir);
  const suitePath = join(resolved, ".litemcp", "suite.json");
  if (!existsSync(suitePath)) return undefined;

  const doc = readJsonObject(suitePath);
  const rawPlugins = Array.isArray(doc.plugins) ? doc.plugins : [];
  const plugins: CanonicalSuitePluginEntry[] = [];
  for (const entry of rawPlugins) {
    if (typeof entry === "string" && entry.trim()) {
      plugins.push({ source: entry.trim() });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const source = asString(rec.source);
    if (!source) continue;
    plugins.push({
      name: asString(rec.name),
      source,
    });
  }

  let hub: CanonicalSuiteHubConfig | undefined;
  if (doc.hub && typeof doc.hub === "object" && !Array.isArray(doc.hub)) {
    const rawHub = doc.hub as Record<string, unknown>;
    const entry = asString(rawHub.entry);
    if (entry) {
      hub = {
        entry,
        portEnv: asString(rawHub.portEnv),
        tokenFile: asString(rawHub.tokenFile),
      };
    }
  }

  return {
    name: asString(doc.name),
    version: asString(doc.version),
    description: asString(doc.description),
    owner: parseAuthor(doc.owner),
    plugins,
    hub,
  };
}

/** Discover plugin directories from a canonical `.litemcp/suite.json` suite or `plugins/` folder. */
export function discoverCanonicalSuitePlugins(rootDir: string): string[] {
  const resolved = resolve(rootDir);
  const suite = readCanonicalSuiteManifest(resolved);
  if (suite) {
    const dirs: string[] = [];
    for (const entry of suite.plugins) {
      const target = resolve(resolved, entry.source);
      if (existsSync(target)) dirs.push(target);
    }
    return dirs;
  }

  const pluginsSubdir = join(resolved, "plugins");
  if (existsSync(pluginsSubdir)) {
    return readdirSync(pluginsSubdir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(pluginsSubdir, entry.name))
      .filter((dir) => isCanonicalPluginDir(dir));
  }

  return [];
}

function readCanonicalHooks(hooksPath: string): CanonicalHookEntry[] {
  if (!existsSync(hooksPath)) return [];
  const doc = readJsonObject(hooksPath);
  const rawHooks =
    doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks) ? doc.hooks : doc;

  const entries: CanonicalHookEntry[] = [];
  for (const [eventName, rawHandlers] of Object.entries(rawHooks)) {
    if (!isCanonicalHookEvent(eventName) || !Array.isArray(rawHandlers)) continue;
    for (const item of rawHandlers) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const handler = item as Record<string, unknown>;
      const command = asString(handler.command);
      if (!command) continue;
      entries.push({
        event: eventName,
        command,
        commandMatcher: asString(handler.commandMatcher) ?? asString(handler.matcher),
        toolMatcher: asString(handler.toolMatcher),
        timeoutSec: asNumber(handler.timeoutSec) ?? asNumber(handler.timeout),
        failClosed: asBoolean(handler.failClosed),
        loopLimit: asNumber(handler.loopLimit) ?? asNumber(handler.loop_limit),
        name: asString(handler.name),
      });
    }
  }
  return entries;
}

function parseListField(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const items = raw.filter((item): item is string => typeof item === "string");
    return items.length > 0 ? items : undefined;
  }
  if (typeof raw === "string" && raw.trim()) {
    const items = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

function readCanonicalRules(rulesDir: string): CanonicalRule[] {
  if (!existsSync(rulesDir)) return [];
  const rules: CanonicalRule[] = [];
  for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = join(rulesDir, entry.name);
    const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
    const globs = parseListField(parsed.data.globs);
    const description = asString(parsed.data.description);
    const rawTrigger = asString(parsed.data.trigger);

    let trigger: RuleTrigger;
    if (
      rawTrigger === "always_on" ||
      rawTrigger === "glob" ||
      rawTrigger === "model_decision" ||
      rawTrigger === "manual"
    ) {
      trigger = rawTrigger;
    } else if (parsed.data.alwaysApply === true) {
      trigger = "always_on";
    } else if (globs && globs.length > 0) {
      trigger = "glob";
    } else if (description?.trim()) {
      trigger = "model_decision";
    } else if (parsed.data.alwaysApply === false) {
      trigger = "manual";
    } else {
      trigger = "always_on";
    }

    rules.push({
      name: entry.name.replace(/\.md$/, ""),
      description,
      trigger,
      globs,
      content: parsed.body,
      sourcePath: filePath,
    });
  }
  return rules;
}

function readCanonicalAgents(agentsDir: string): CanonicalAgent[] {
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

    agents.push({
      name,
      description,
      prompt: parsed.body,
      readonly: asBoolean(parsed.data.readonly),
      tools: parseListField(parsed.data.tools),
      model: asString(parsed.data.model),
      sourcePath: filePath,
    });
  }
  return agents;
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const VALID_TARGET_HARNESSES = new Set<HarnessId>([
  "canonical",
  "cursor",
  "antigravity",
  "claude-code",
  "codex",
  "gemini-cli",
  "opencode",
  "copilot",
]);

function parseTargetHarnesses(raw: unknown): HarnessId[] | undefined {
  const list = asStringArray(raw);
  if (!list || list.length === 0) return undefined;
  const filtered = list.filter((item): item is HarnessId =>
    VALID_TARGET_HARNESSES.has(item as HarnessId),
  );
  return filtered.length > 0 ? [...new Set(filtered)] : undefined;
}

/** Read a canonical `.litemcp/` plugin directory into the canonical plugin representation. */
export function readCanonicalPlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const manifestPath = join(sourceDir, ".litemcp", "plugin.json");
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
    targets: parseTargetHarnesses(manifest.targets),
    dependencies: parseStringRecord(manifest.dependencies),
    peerBinaries: asStringArray(manifest.peerBinaries),
    sourceDir,
    sourceHarness: "canonical",
    mcpServers: parseMcpServersMap(join(sourceDir, "mcp.json")),
    hooks: readCanonicalHooks(join(sourceDir, "hooks", "hooks.json")),
    rules: readCanonicalRules(join(sourceDir, "rules")),
    skills: readSkillsDirectory(join(sourceDir, "skills")),
    agents: readCanonicalAgents(join(sourceDir, "agents")),
  };
}

function toCanonicalPlaceholders(
  value: string,
  plugin: CanonicalPlugin,
  runtimeMode: "copy" | "reference",
  outDir: string,
): string {
  let out =
    runtimeMode === "reference" && plugin.sourceDir !== outDir
      ? resolveRootTokens(value, plugin.sourceDir)
      : value.replace(
          /\$\{(?:CURSOR_PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}/g,
          "${PLUGIN_ROOT}",
        );

  if (plugin.sourceHarness === "opencode") {
    out = out.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${env:$1}");
  }
  return out;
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

function buildCanonicalHookCommand(
  plugin: CanonicalPlugin,
  hook: CanonicalHookEntry,
  runtimeMode: "copy" | "reference",
  outDir: string,
  litemcpBin: string | string[] | undefined,
): string {
  if (plugin.sourceHarness === "canonical") {
    return toCanonicalPlaceholders(hook.command, plugin, runtimeMode, outDir);
  }

  const runtimeRoot = runtimeMode === "copy" ? outDir : plugin.sourceDir;
  const mcpNames = plugin.mcpServers.map((s) => s.name);
  const bridgeFlags = [
    ...formatBridgePrefix(litemcpBin),
    "hook",
    "--from",
    "canonical",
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
    bridgeFlags.push("--match-command-b64", toBase64(hook.commandMatcher));
  }
  if (hook.failClosed) {
    bridgeFlags.push("--fail-closed");
  }
  if (hasShellMeta(hook.command)) {
    bridgeFlags.push("--cmd-b64", toBase64(hook.command));
  } else {
    bridgeFlags.push("--", hook.command);
  }
  return bridgeFlags.join(" ");
}

/** Compile a canonical plugin into an on-disk `.litemcp/` canonical plugin directory. */
export function compileToCanonical(
  plugin: CanonicalPlugin,
  options: CompileOptions,
): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeMode = options.runtime ?? "copy";
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];
  ensureDir(outDir);

  if (runtimeMode === "copy" && plugin.sourceDir !== outDir) {
    filesWritten.push(...copyPluginRuntime(plugin.sourceDir, outDir));
    const copiedSuite = join(outDir, ".litemcp", "suite.json");
    if (existsSync(copiedSuite)) {
      rmSync(copiedSuite, { force: true });
    }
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
  if (plugin.targets && plugin.targets.length > 0) manifest.targets = plugin.targets;
  if (plugin.dependencies && Object.keys(plugin.dependencies).length > 0) {
    manifest.dependencies = plugin.dependencies;
  }
  if (plugin.peerBinaries && plugin.peerBinaries.length > 0) {
    manifest.peerBinaries = plugin.peerBinaries;
  }
  const manifestPath = join(outDir, ".litemcp", "plugin.json");
  writeJsonFile(manifestPath, manifest);
  filesWritten.push(manifestPath);

  if (plugin.mcpServers.length > 0) {
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const server of plugin.mcpServers) {
      const out: Record<string, unknown> = {};
      if (server.command) {
        out.command = toCanonicalPlaceholders(server.command, plugin, runtimeMode, outDir);
      }
      if (server.args) {
        out.args = server.args.map((a) => toCanonicalPlaceholders(a, plugin, runtimeMode, outDir));
      }
      if (server.env) {
        out.env = Object.fromEntries(
          Object.entries(server.env).map(([k, v]) => [
            k,
            toCanonicalPlaceholders(v, plugin, runtimeMode, outDir),
          ]),
        );
      }
      if (server.cwd) {
        out.cwd = toCanonicalPlaceholders(server.cwd, plugin, runtimeMode, outDir);
      }
      if (server.url) {
        out.url = toCanonicalPlaceholders(server.url, plugin, runtimeMode, outDir);
      }
      if (server.headers) {
        out.headers = Object.fromEntries(
          Object.entries(server.headers).map(([k, v]) => [
            k,
            toCanonicalPlaceholders(v, plugin, runtimeMode, outDir),
          ]),
        );
      }
      if (server.disabled !== undefined) out.disabled = server.disabled;
      if (server.variables) out.variables = server.variables;
      mcpServers[server.name] = out;
    }
    const mcpPath = join(outDir, "mcp.json");
    writeJsonFile(mcpPath, { mcpServers });
    filesWritten.push(mcpPath);
  }

  if (!options.skipHooks && plugin.hooks.length > 0) {
    const hooksMap: Record<string, Array<Record<string, unknown>>> = {};
    for (const hook of plugin.hooks) {
      const list = hooksMap[hook.event] ?? [];
      list.push({
        command: buildCanonicalHookCommand(plugin, hook, runtimeMode, outDir, options.litemcpBin),
        ...(hook.commandMatcher ? { matcher: hook.commandMatcher } : {}),
        ...(hook.toolMatcher ? { toolMatcher: hook.toolMatcher } : {}),
        ...(hook.timeoutSec !== undefined ? { timeout: hook.timeoutSec } : {}),
        ...(hook.failClosed !== undefined ? { failClosed: hook.failClosed } : {}),
        ...(hook.loopLimit !== undefined ? { loopLimit: hook.loopLimit } : {}),
        ...(hook.name ? { name: hook.name } : {}),
      });
      hooksMap[hook.event] = list;
    }
    const hooksPath = join(outDir, "hooks", "hooks.json");
    writeJsonFile(hooksPath, { version: 1, hooks: hooksMap });
    filesWritten.push(hooksPath);
  }

  for (const rule of plugin.rules) {
    const rulePath = join(outDir, "rules", `${rule.name}.md`);
    const content = serializeFrontmatter(
      {
        trigger: rule.trigger,
        description: rule.description,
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
          readonly: agent.readonly,
          tools: agent.tools && agent.tools.length > 0 ? agent.tools : undefined,
          model: agent.model,
        },
        agent.prompt,
      ),
    );
    filesWritten.push(agentPath);
  }

  return {
    pluginName: plugin.name,
    target: "canonical",
    outDir,
    filesWritten,
    warnings,
  };
}
