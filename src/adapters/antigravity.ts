import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
import type { DispatchManifest, DispatchTarget } from "../runtime/dispatch.ts";
import type {
  CanonicalAgent,
  CanonicalHookEntry,
  CanonicalHookEvent,
  CanonicalMcpServer,
  CanonicalPlugin,
  CanonicalRule,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
  McpVariable,
  RuleTrigger,
} from "../types.ts";
import {
  asBoolean,
  asString,
  copyPluginRuntime,
  ensureDir,
  inferFirstLineDescription,
  mapToolsToAntigravity,
  normalizeAntigravityGlobs,
  parseAuthor,
  parseMcpServersMap,
  parseRepository,
  readJsonObject,
  readSkillsDirectory,
  resolveCwdPath,
  resolveLitemcpBinParts,
  resolveRootTokens,
  toReadableTitle,
  writeJsonFile,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

const RULE_BYTES_CAP = 24_000;
const EDIT_TOOL_MATCHER =
  "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file";

const NESTED_MANIFEST_DIRS = new Set([
  ".claude-plugin",
  ".codex-plugin",
  ".cursor-plugin",
  ".litemcp",
]);

/** Detect whether a directory is an Antigravity native plugin. */
export function isAntigravityPluginDir(dir: string): boolean {
  const resolved = resolve(dir);
  if (NESTED_MANIFEST_DIRS.has(basename(resolved))) {
    return false;
  }
  return existsSync(join(resolved, "plugin.json")) && !existsSync(join(resolved, ".cursor-plugin"));
}

function mapAntigravityEvent(
  eventName: string,
  matcher: string | undefined,
): CanonicalHookEvent | undefined {
  switch (eventName) {
    case "SessionStart":
      return "sessionStart";
    case "PreInvocation":
      return "beforePrompt";
    case "Stop":
      return "stop";
    case "PreToolUse":
      if (matcher === "run_command") return "beforeShell";
      if (matcher === "*" || matcher === "") return "beforeMcp";
      return "preToolUse";
    case "PostToolUse":
      if (matcher === "run_command") return "afterShell";
      if (matcher?.includes("edit_file")) return "afterFileEdit";
      if (matcher === "*" || matcher === "") return "afterMcp";
      return "postToolUse";
    default:
      return undefined;
  }
}

function readAntigravityHooks(hooksPath: string): CanonicalHookEntry[] {
  if (!existsSync(hooksPath)) return [];
  const doc = readJsonObject(hooksPath);
  const entries: CanonicalHookEntry[] = [];

  for (const [groupName, rawGroup] of Object.entries(doc)) {
    if (!rawGroup || typeof rawGroup !== "object" || Array.isArray(rawGroup)) continue;
    const group = rawGroup as Record<string, unknown>;
    if (group.enabled === false) continue;

    for (const [eventName, rawList] of Object.entries(group)) {
      if (eventName === "enabled" || !Array.isArray(rawList)) continue;
      if (eventName === "PreToolUse" || eventName === "PostToolUse") {
        for (const item of rawList) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const groupItem = item as Record<string, unknown>;
          const matcher = asString(groupItem.matcher);
          const event = mapAntigravityEvent(eventName, matcher);
          const handlers = Array.isArray(groupItem.hooks) ? groupItem.hooks : [];
          if (!event) continue;
          for (const h of handlers) {
            if (!h || typeof h !== "object" || Array.isArray(h)) continue;
            const handler = h as Record<string, unknown>;
            const command = asString(handler.command);
            if (!command) continue;
            entries.push({
              name: groupName,
              event,
              command,
              toolMatcher: matcher,
              timeoutSec: typeof handler.timeout === "number" ? handler.timeout : undefined,
            });
          }
        }
      } else {
        const event = mapAntigravityEvent(eventName, undefined);
        if (!event) continue;
        for (const h of rawList) {
          if (!h || typeof h !== "object" || Array.isArray(h)) continue;
          const handler = h as Record<string, unknown>;
          const command = asString(handler.command);
          if (!command) continue;
          entries.push({
            name: groupName,
            event,
            command,
            timeoutSec: typeof handler.timeout === "number" ? handler.timeout : undefined,
          });
        }
      }
    }
  }
  return entries;
}

function readAntigravityRules(rulesDir: string): CanonicalRule[] {
  if (!existsSync(rulesDir)) return [];
  const rules: CanonicalRule[] = [];
  for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = join(rulesDir, entry.name);
    const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
    const triggerVal = asString(parsed.data.trigger);
    const trigger: RuleTrigger =
      triggerVal === "always_on" ||
      triggerVal === "glob" ||
      triggerVal === "model_decision" ||
      triggerVal === "manual"
        ? triggerVal
        : "always_on";
    const rawGlobs = parsed.data.globs;
    const globs =
      typeof rawGlobs === "string" && rawGlobs.trim()
        ? rawGlobs.split(",").map((s) => s.trim())
        : Array.isArray(rawGlobs)
          ? rawGlobs
          : undefined;
    rules.push({
      name: entry.name.replace(/\.md$/, ""),
      description: asString(parsed.data.description),
      trigger,
      globs,
      content: parsed.body,
      sourcePath: filePath,
    });
  }
  return rules;
}

function readAntigravityAgents(agentsDir: string): CanonicalAgent[] {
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
    const tools = Array.isArray(parsed.data.tools) ? parsed.data.tools : undefined;
    agents.push({
      name,
      description,
      prompt: parsed.body,
      readonly: tools
        ? !tools.some((t) => t === "edit_file" || t === "write_file" || t === "run_command")
        : undefined,
      tools,
      sourcePath: filePath,
    });
  }
  return agents;
}

/** Read an Antigravity native plugin directory into the canonical plugin representation. */
export function readAntigravityPlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const manifestPath = join(sourceDir, "plugin.json");
  const manifest = existsSync(manifestPath) ? readJsonObject(manifestPath) : {};

  return {
    name: asString(manifest.name) ?? basename(sourceDir),
    displayName: asString(manifest.displayName),
    version: asString(manifest.version),
    description: asString(manifest.description),
    author: parseAuthor(manifest.author),
    homepage: asString(manifest.homepage),
    repository: parseRepository(manifest.repository),
    disabled: asBoolean(manifest.disabled),
    sourceDir,
    sourceHarness: "antigravity",
    mcpServers: parseMcpServersMap(join(sourceDir, "mcp_config.json")),
    hooks: readAntigravityHooks(join(sourceDir, "hooks.json")),
    rules: readAntigravityRules(join(sourceDir, "rules")),
    skills: readSkillsDirectory(join(sourceDir, "skills")),
    agents: readAntigravityAgents(join(sourceDir, "agents")),
  };
}

function rewritePlaceholderVariables(
  input: string,
  variablesMap: Map<string, McpVariable>,
): string {
  // Antigravity plugin mcp_config.json only substitutes ${X} declared in `variables`
  // (it does not expand ${env:X}, $X, or ${X:-default} automatically).
  let out = input.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    if (!variablesMap.has(name)) {
      variablesMap.set(name, {
        name,
        title: toReadableTitle(name),
        description: `Value for ${name}.`,
      });
    }
    return `\${${name}}`;
  });

  out = out.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}]*)\}/g,
    (_match, name: string, def: string) => {
      if (!variablesMap.has(name)) {
        variablesMap.set(name, {
          name,
          title: toReadableTitle(name),
          description: `Value for ${name} (default: ${def}).`,
        });
      }
      return `\${${name}}`;
    },
  );

  return out;
}

function isSimpleEnvPassthrough(key: string, value: string): boolean {
  return value === `\${env:${key}}` || value === `\${${key}}` || value === `$${key}`;
}

function extractSingleEnvPlaceholder(value: string): string | undefined {
  const m = /^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.trim());
  return m?.[1];
}

function extractBearerEnvPlaceholder(value: string): string | undefined {
  const m = /^Bearer\s+\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}$/i.exec(value.trim());
  return m?.[1];
}

function hasAnyVariablePlaceholder(value: string): boolean {
  return /\$\{[^}]+\}/.test(value);
}

function tryBuildStdioEnvProxyEntry(
  server: CanonicalMcpServer,
  options: CompileOptions,
): Record<string, unknown> | undefined {
  if (!options.stdioEnvProxy || !server.url || hasAnyVariablePlaceholder(server.url)) {
    return undefined;
  }

  const headers = server.headers ?? {};
  const hasHeaderPlaceholder = Object.values(headers).some(hasAnyVariablePlaceholder);
  if (!hasHeaderPlaceholder && (!server.variables || server.variables.length === 0)) {
    return undefined;
  }

  let tokenEnv: string | undefined;
  const headerEnvs: string[] = [];
  const staticHeaders: string[] = [];

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const bearerVar = extractBearerEnvPlaceholder(value);
      if (bearerVar) {
        tokenEnv = bearerVar;
        continue;
      }
    }
    const envVar = extractSingleEnvPlaceholder(value);
    if (envVar) {
      headerEnvs.push(`${key}=${envVar}`);
      continue;
    }
    if (hasAnyVariablePlaceholder(value)) {
      return undefined;
    }
    staticHeaders.push(`${key}=${value}`);
  }

  if (!tokenEnv && server.variables?.length === 1 && !hasHeaderPlaceholder) {
    tokenEnv = server.variables[0]?.name;
  }

  const binParts = resolveLitemcpBinParts(options.litemcpBin);
  const command = binParts[0] ?? "litemcp";
  const args = [...binParts.slice(1), "mcp-proxy", "--url", server.url];
  if (tokenEnv) args.push("--token-env", tokenEnv);
  if (options.proxyTokenFile) args.push("--token-file", options.proxyTokenFile);
  if (options.proxyAutostart) {
    let encodedSource: string;
    if (Array.isArray(options.proxyAutostart)) {
      const cmdArgs = [...options.proxyAutostart];
      if (options.autostartHub && tokenEnv && !cmdArgs.includes("--token-env")) {
        cmdArgs.push("--token-env", tokenEnv);
      }
      encodedSource = JSON.stringify(cmdArgs);
    } else {
      encodedSource = options.proxyAutostart;
    }
    args.push("--autostart-b64", Buffer.from(encodedSource, "utf8").toString("base64"));
  }
  for (const mapping of headerEnvs) args.push("--header-env", mapping);
  for (const pair of staticHeaders) args.push("--header", pair);

  const out: Record<string, unknown> = { command, args };
  if (server.disabled !== undefined) out.disabled = server.disabled;
  return out;
}

function convertMcpServerForAntigravity(
  server: CanonicalMcpServer,
  runtimeRoot: string,
  options: CompileOptions,
  warnings: DiagnosticWarning[],
): Record<string, unknown> {
  const proxied = tryBuildStdioEnvProxyEntry(server, options);
  if (proxied) {
    return proxied;
  }

  const variablesMap = new Map<string, McpVariable>(
    (server.variables ?? []).map((v) => [v.name, v]),
  );
  const out: Record<string, unknown> = {};

  if (server.command) {
    out.command = rewritePlaceholderVariables(
      resolveRootTokens(server.command, runtimeRoot),
      variablesMap,
    );
  }
  if (server.args) {
    out.args = server.args.map((arg) =>
      rewritePlaceholderVariables(resolveRootTokens(arg, runtimeRoot), variablesMap),
    );
  }
  if (server.cwd) {
    out.cwd = resolveCwdPath(server.cwd, runtimeRoot);
  }
  if (server.env) {
    const envOut: Record<string, string> = {};
    for (const [key, val] of Object.entries(server.env)) {
      if (isSimpleEnvPassthrough(key, val)) continue;
      envOut[key] = rewritePlaceholderVariables(resolveRootTokens(val, runtimeRoot), variablesMap);
    }
    if (Object.keys(envOut).length > 0) out.env = envOut;
  }
  if (server.url) {
    out.url = rewritePlaceholderVariables(server.url, variablesMap);
  }
  if (server.headers) {
    const headersOut: Record<string, string> = {};
    for (const [key, val] of Object.entries(server.headers)) {
      headersOut[key] = rewritePlaceholderVariables(val, variablesMap);
    }
    if (Object.keys(headersOut).length > 0) out.headers = headersOut;
  }
  if (server.disabled !== undefined) {
    out.disabled = server.disabled;
  }
  if (variablesMap.size > 0) {
    out.variables = [...variablesMap.values()];
    warnings.push({
      severity: "info",
      component: `mcp:${server.name}`,
      message: `Declares Antigravity variables (${[...variablesMap.keys()].join(", ")}); plugin starts disabled until filled in settings.`,
    });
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

function antigravityServerKeyMap(plugin: CanonicalPlugin): Map<string, string> {
  const prefix = `${plugin.name}-`;
  const candidates = plugin.mcpServers.map((s) => {
    const suffix = s.name.startsWith(prefix) ? s.name.slice(prefix.length) : "";
    return suffix && /^[A-Za-z0-9_-]+$/.test(suffix) ? suffix : s.name;
  });
  const counts = new Map<string, number>();
  for (const key of candidates) counts.set(key, (counts.get(key) ?? 0) + 1);

  const map = new Map<string, string>();
  plugin.mcpServers.forEach((s, i) => {
    const candidate = candidates[i] ?? s.name;
    map.set(s.name, counts.get(candidate) === 1 ? candidate : s.name);
  });
  return map;
}

function antigravityMcpHints(plugin: CanonicalPlugin): string[] {
  const keys = antigravityServerKeyMap(plugin);
  return plugin.mcpServers.map((s) => {
    const compiled = keys.get(s.name) ?? s.name;
    return compiled !== s.name ? `${plugin.name}_${compiled}` : s.name;
  });
}

function buildAntigravityHookCommand(
  plugin: CanonicalPlugin,
  hook: CanonicalHookEntry,
  runtimeRoot: string,
  litemcpBin: string | string[] | undefined,
): string {
  if (plugin.sourceHarness === "antigravity") {
    return resolveRootTokens(hook.command, runtimeRoot);
  }

  const mcpNames = antigravityMcpHints(plugin);
  const bridgeFlags = [
    ...formatBridgePrefix(litemcpBin),
    "hook",
    "--from",
    "antigravity",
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
  if (hasShellMeta(hook.command)) {
    bridgeFlags.push("--cmd-b64", toBase64(hook.command));
  } else {
    bridgeFlags.push("--", hook.command);
  }
  return bridgeFlags.join(" ");
}

function buildAntigravityHooksJson(
  plugin: CanonicalPlugin,
  runtimeRoot: string,
  litemcpBin: string | string[] | undefined,
): Record<string, unknown> {
  const group: Record<string, unknown> = {};
  const sessionStart: Array<Record<string, unknown>> = [];
  const preInvocation: Array<Record<string, unknown>> = [];
  const stop: Array<Record<string, unknown>> = [];
  const preToolUseByMatcher = new Map<string, Array<Record<string, unknown>>>();
  const postToolUseByMatcher = new Map<string, Array<Record<string, unknown>>>();

  for (const hook of plugin.hooks) {
    const handler = {
      type: "command",
      command: buildAntigravityHookCommand(plugin, hook, runtimeRoot, litemcpBin),
      ...(hook.timeoutSec !== undefined ? { timeout: hook.timeoutSec } : {}),
    };

    switch (hook.event) {
      case "sessionStart":
        sessionStart.push(handler);
        break;
      case "beforePrompt":
        preInvocation.push(handler);
        break;
      case "stop":
        stop.push(handler);
        break;
      case "beforeShell": {
        const matcher = hook.toolMatcher ?? "run_command";
        const list = preToolUseByMatcher.get(matcher) ?? [];
        list.push(handler);
        preToolUseByMatcher.set(matcher, list);
        break;
      }
      case "beforeMcp":
      case "preToolUse": {
        const matcher = hook.toolMatcher ?? "*";
        const list = preToolUseByMatcher.get(matcher) ?? [];
        list.push(handler);
        preToolUseByMatcher.set(matcher, list);
        break;
      }
      case "afterShell": {
        const matcher = hook.toolMatcher ?? "run_command";
        const list = postToolUseByMatcher.get(matcher) ?? [];
        list.push(handler);
        postToolUseByMatcher.set(matcher, list);
        break;
      }
      case "afterFileEdit": {
        const matcher = hook.toolMatcher ?? EDIT_TOOL_MATCHER;
        const list = postToolUseByMatcher.get(matcher) ?? [];
        list.push(handler);
        postToolUseByMatcher.set(matcher, list);
        break;
      }
      case "afterMcp":
      case "postToolUse": {
        const matcher = hook.toolMatcher ?? "*";
        const list = postToolUseByMatcher.get(matcher) ?? [];
        list.push(handler);
        postToolUseByMatcher.set(matcher, list);
        break;
      }
      default: {
        const exhaustive: never = hook.event;
        throw new Error(`Unsupported hook event: ${String(exhaustive)}`);
      }
    }
  }

  if (sessionStart.length > 0) group.SessionStart = sessionStart;
  if (preInvocation.length > 0) group.PreInvocation = preInvocation;
  if (preToolUseByMatcher.size > 0) {
    group.PreToolUse = [...preToolUseByMatcher.entries()].map(([matcher, hooks]) => ({
      matcher,
      hooks,
    }));
  }
  if (postToolUseByMatcher.size > 0) {
    group.PostToolUse = [...postToolUseByMatcher.entries()].map(([matcher, hooks]) => ({
      matcher,
      hooks,
    }));
  }
  if (stop.length > 0) group.Stop = stop;

  return { [plugin.name]: group };
}

/** Compile a canonical plugin into an Antigravity plugin directory. */
export function compileToAntigravity(
  plugin: CanonicalPlugin,
  options: CompileOptions,
): CompileResult {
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
  if (plugin.homepage) manifest.homepage = plugin.homepage;
  if (plugin.repository) manifest.repository = plugin.repository;
  if (plugin.disabled !== undefined) manifest.disabled = plugin.disabled;
  const manifestPath = join(outDir, "plugin.json");
  writeJsonFile(manifestPath, manifest);
  filesWritten.push(manifestPath);

  if (plugin.mcpServers.length > 0) {
    const serverKeys = antigravityServerKeyMap(plugin);
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const server of plugin.mcpServers) {
      const serverKey = serverKeys.get(server.name) ?? server.name;
      mcpServers[serverKey] = convertMcpServerForAntigravity(
        server,
        runtimeRoot,
        options,
        warnings,
      );
    }
    const mcpPath = join(outDir, "mcp_config.json");
    writeJsonFile(mcpPath, { mcpServers });
    filesWritten.push(mcpPath);
  }

  if (!options.skipHooks && plugin.hooks.length > 0) {
    const hooksPath = join(outDir, "hooks.json");
    writeJsonFile(hooksPath, buildAntigravityHooksJson(plugin, runtimeRoot, options.litemcpBin));
    filesWritten.push(hooksPath);
  }

  for (const rule of plugin.rules) {
    const rulePath = join(outDir, "rules", `${rule.name}.md`);
    const globs =
      rule.trigger === "glob" && rule.globs && rule.globs.length > 0
        ? normalizeAntigravityGlobs(rule.globs)
        : undefined;
    const text = serializeFrontmatter(
      {
        trigger: rule.trigger,
        description: rule.trigger === "model_decision" ? rule.description : undefined,
        globs,
      },
      rule.content,
    );
    if (Buffer.byteLength(text, "utf8") > RULE_BYTES_CAP) {
      warnings.push({
        severity: "warn",
        component: `rule:${rule.name}`,
        message: `Rule exceeds Antigravity's ${RULE_BYTES_CAP}-byte per-file cap and will be truncated at runtime.`,
      });
    }
    writeTextFile(rulePath, text);
    filesWritten.push(rulePath);
  }

  filesWritten.push(...writeSkillsDirectory(plugin.skills, outDir));

  for (const agent of plugin.agents) {
    const agentPath = join(outDir, "agents", `${agent.name}.md`);
    const tools = mapToolsToAntigravity(agent.tools, agent.readonly, warnings, agent.name);
    writeTextFile(
      agentPath,
      serializeFrontmatter(
        {
          name: agent.name,
          description: agent.description,
          subagent: true,
          mainAgent: false,
          tools,
        },
        agent.prompt,
      ),
    );
    filesWritten.push(agentPath);
  }

  return {
    pluginName: plugin.name,
    target: "antigravity",
    outDir,
    filesWritten,
    warnings,
  };
}

function splitTargetCommand(command: string): string[] {
  if (hasShellMeta(command)) return [command];
  return command.trim().split(/\s+/).filter(Boolean);
}

/** Collect multiplexed DispatchTargets from a list of compiled canonical plugins. */
export function buildAntigravityDispatchTargets(
  plugins: Array<{ plugin: CanonicalPlugin; outDir: string }>,
  runtimeMode: "copy" | "reference",
): DispatchTarget[] {
  const targets: DispatchTarget[] = [];
  for (const { plugin, outDir } of plugins) {
    const runtimeRoot = runtimeMode === "copy" ? outDir : plugin.sourceDir;
    const mcpNames = antigravityMcpHints(plugin);
    for (const hook of plugin.hooks) {
      targets.push({
        pluginName: plugin.name,
        from: "antigravity",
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

/** Emit a single-process `_litemcp-dispatcher` plugin and `.litemcp-hooks.json` manifest. */
export function writeAntigravityDispatcher(
  outDir: string,
  targets: DispatchTarget[],
  litemcpBin: string | string[] | undefined,
): string[] {
  const resolvedOut = resolve(outDir);
  const manifestPath = join(resolvedOut, ".litemcp-hooks.json");
  const manifest: DispatchManifest = {
    version: 1,
    from: "antigravity",
    targets,
  };
  writeJsonFile(manifestPath, manifest);

  const dispatcherDir = join(resolvedOut, "_litemcp-dispatcher");
  const pluginJsonPath = join(dispatcherDir, "plugin.json");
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
  const maxTimeoutSec = targets.reduce(
    (max, t) => Math.max(max, Math.ceil((t.timeoutMs ?? 10_000) / 1000)),
    10,
  );
  const handler = { type: "command", command: dispatchCmd, timeout: maxTimeoutSec };

  const events = new Set(targets.map((t) => t.event));
  const group: Record<string, unknown> = {};
  if (events.has("sessionStart")) group.SessionStart = [handler];
  if (events.has("beforePrompt")) group.PreInvocation = [handler];
  if (events.has("beforeShell") || events.has("beforeMcp") || events.has("preToolUse")) {
    group.PreToolUse = [{ matcher: "*", hooks: [handler] }];
  }
  if (
    events.has("afterShell") ||
    events.has("afterMcp") ||
    events.has("afterFileEdit") ||
    events.has("postToolUse")
  ) {
    group.PostToolUse = [{ matcher: "*", hooks: [handler] }];
  }
  if (events.has("stop")) group.Stop = [handler];

  const hooksJsonPath = join(dispatcherDir, "hooks.json");
  writeJsonFile(hooksJsonPath, { "_litemcp-dispatcher": group });
  return [manifestPath, pluginJsonPath, hooksJsonPath];
}
