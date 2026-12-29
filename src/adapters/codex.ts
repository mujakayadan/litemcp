import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  CanonicalAgent,
  CanonicalHookEntry,
  CanonicalMcpServer,
  CanonicalPlugin,
  CanonicalRule,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
  McpVariable,
} from "../types.ts";
import {
  asString,
  copyPluginRuntime,
  ensureDir,
  parseAuthor,
  readCommandMarkdownSkills,
  readJsonObject,
  readSkillsDirectory,
  resolveRootTokens,
  toReadableTitle,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

/** Detect whether a directory is a Codex bundle (`.codex/config.toml` or standalone `AGENTS.md` + `skills/`). */
export function isCodexPluginDir(dir: string): boolean {
  if (existsSync(join(dir, ".codex-plugin", "plugin.json"))) return true;
  if (existsSync(join(dir, ".codex", "config.toml"))) return true;
  const hasOtherManifest =
    existsSync(join(dir, ".cursor-plugin")) ||
    existsSync(join(dir, ".claude-plugin")) ||
    existsSync(join(dir, "plugin.json")) ||
    existsSync(join(dir, ".mcp.json"));
  return !hasOtherManifest && existsSync(join(dir, "AGENTS.md"));
}

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseTomlStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (quote) {
      current += ch;
      if (ch === quote && inner[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      if (current.trim()) out.push(unquoteTomlString(current));
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) out.push(unquoteTomlString(current));
  return out;
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

/** Parse `[mcp_servers.<name>]` sections from a Codex `.codex/config.toml` file. */
export function parseCodexMcpToml(tomlText: string): CanonicalMcpServer[] {
  const servers = new Map<string, CanonicalMcpServer>();
  let currentServer: string | undefined;
  let currentSubtable: "env" | "http_headers" | "env_http_headers" | undefined;

  const ensureServer = (name: string): CanonicalMcpServer => {
    const existing = servers.get(name);
    if (existing) return existing;
    const created: CanonicalMcpServer = { name };
    servers.set(name, created);
    return created;
  };

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    const section = line.match(
      /^\[mcp_servers\.([^\].\s]+)(?:\.(env|http_headers|env_http_headers))?\]$/,
    );
    if (section) {
      currentServer = section[1];
      currentSubtable = section[2] as "env" | "http_headers" | "env_http_headers" | undefined;
      if (currentServer) ensureServer(currentServer);
      continue;
    }
    if (line.startsWith("[")) {
      currentServer = undefined;
      currentSubtable = undefined;
      continue;
    }
    if (!currentServer) continue;

    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1] ?? "";
    const rawVal = kv[2] ?? "";
    const server = ensureServer(currentServer);

    if (currentSubtable === "env") {
      server.env ??= {};
      server.env[key] = unquoteTomlString(rawVal);
      continue;
    }
    if (currentSubtable === "http_headers") {
      server.headers ??= {};
      server.headers[key] = unquoteTomlString(rawVal);
      continue;
    }
    if (currentSubtable === "env_http_headers") {
      const envVar = unquoteTomlString(rawVal);
      server.headers ??= {};
      server.headers[key] = `\${env:${envVar}}`;
      server.variables ??= [];
      addVariableIfMissing(server.variables, envVar);
      continue;
    }

    switch (key) {
      case "command":
        server.command = unquoteTomlString(rawVal);
        break;
      case "args":
        server.args = parseTomlStringArray(rawVal);
        break;
      case "cwd":
        server.cwd = unquoteTomlString(rawVal);
        break;
      case "url":
        server.url = unquoteTomlString(rawVal);
        break;
      case "bearer_token_env_var": {
        const envVar = unquoteTomlString(rawVal);
        server.headers ??= {};
        server.headers.Authorization = `Bearer \${env:${envVar}}`;
        server.variables ??= [];
        addVariableIfMissing(server.variables, envVar);
        break;
      }
      case "enabled":
        if (rawVal.trim() === "false") server.disabled = true;
        break;
      default:
        break;
    }
  }

  return [...servers.values()];
}

function addVariableIfMissing(vars: McpVariable[], name: string): void {
  if (!vars.some((v) => v.name === name)) {
    vars.push({ name, title: toReadableTitle(name), description: `Value for ${name}.` });
  }
}

function parseCodexAgentToml(
  raw: string,
  fallbackName: string,
  sourcePath: string,
): CanonicalAgent {
  const nameMatch = raw.match(/^\s*name\s*=\s*("[^"]*"|'[^']*')/m);
  const descMatch = raw.match(/^\s*description\s*=\s*("[^"]*"|'[^']*')/m);
  const modelMatch = raw.match(/^\s*model\s*=\s*("[^"]*"|'[^']*')/m);
  const sandboxMatch = raw.match(/^\s*sandbox_mode\s*=\s*("[^"]*"|'[^']*')/m);
  const tripleMatch = raw.match(
    /^\s*(?:developer_instructions|instructions)\s*=\s*"""([\s\S]*?)"""/m,
  );
  const singleMatch = raw.match(
    /^\s*(?:developer_instructions|instructions)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')/m,
  );
  const name = nameMatch?.[1] ? unquoteTomlString(nameMatch[1]) : fallbackName;
  const description = descMatch?.[1] ? unquoteTomlString(descMatch[1]) : `Subagent ${name}.`;
  const model = modelMatch?.[1] ? unquoteTomlString(modelMatch[1]) : undefined;
  const sandboxMode = sandboxMatch?.[1] ? unquoteTomlString(sandboxMatch[1]) : undefined;
  const prompt = tripleMatch?.[1]
    ? tripleMatch[1].trim()
    : singleMatch?.[1]
      ? unquoteTomlString(singleMatch[1])
      : "";
  return {
    name,
    description,
    model,
    readonly: sandboxMode === "read-only" ? true : undefined,
    prompt,
    sourcePath,
  };
}

function readCodexAgents(agentsDir: string): CanonicalAgent[] {
  if (!existsSync(agentsDir)) return [];
  const agents: CanonicalAgent[] = [];
  for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".toml")) continue;
    const filePath = join(agentsDir, entry.name);
    const fallbackName = entry.name.replace(/\.toml$/, "");
    agents.push(parseCodexAgentToml(readFileSync(filePath, "utf8"), fallbackName, filePath));
  }
  return agents;
}

function renderCodexAgentToml(agent: CanonicalAgent): string {
  const lines: string[] = [
    `name = ${tomlString(agent.name)}`,
    `description = ${tomlString(agent.description || `Subagent ${agent.name}.`)}`,
  ];
  if (agent.model) lines.push(`model = ${tomlString(agent.model)}`);
  if (agent.readonly) lines.push(`sandbox_mode = "read-only"`);
  lines.push(`developer_instructions = ${tomlString(agent.prompt.trim())}`);
  return `${lines.join("\n")}\n`;
}

/** Read a Codex bundle directory into the canonical plugin representation. */
export function readCodexPlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const manifestPath = join(sourceDir, ".codex-plugin", "plugin.json");
  const manifest = existsSync(manifestPath) ? readJsonObject(manifestPath) : {};
  const rawInterface =
    manifest.interface &&
    typeof manifest.interface === "object" &&
    !Array.isArray(manifest.interface)
      ? (manifest.interface as Record<string, unknown>)
      : undefined;
  const developerName = asString(rawInterface?.developerName);
  const author =
    parseAuthor(manifest.author) ??
    (developerName && developerName !== "litemcp" ? { name: developerName } : undefined);

  const tomlPath = join(sourceDir, ".codex", "config.toml");
  const pluginMcpPath = join(sourceDir, ".mcp.json");
  const mcpServers = existsSync(pluginMcpPath)
    ? parseCodexPluginMcpJson(readFileSync(pluginMcpPath, "utf8"))
    : existsSync(tomlPath)
      ? parseCodexMcpToml(readFileSync(tomlPath, "utf8"))
      : [];

  const rules: CanonicalRule[] = [];
  const agentsMd = join(sourceDir, "AGENTS.md");
  if (existsSync(agentsMd)) {
    rules.push({
      name: "AGENTS",
      trigger: "always_on",
      content: readFileSync(agentsMd, "utf8"),
      sourcePath: agentsMd,
    });
  }

  const skills = [
    ...readSkillsDirectory(join(sourceDir, "skills")),
    ...readCommandMarkdownSkills(join(sourceDir, "prompts")),
  ];

  return {
    name: asString(manifest.name) ?? basename(sourceDir),
    displayName: asString(rawInterface?.displayName),
    version: asString(manifest.version),
    description: asString(manifest.description),
    author,
    sourceDir,
    sourceHarness: "codex",
    mcpServers,
    hooks: [],
    rules,
    skills,
    agents: readCodexAgents(join(sourceDir, ".codex", "agents")),
  };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function renderCodexServerToml(server: CanonicalMcpServer, runtimeRoot: string): string {
  const name = server.name.replaceAll("-", "_");
  const lines: string[] = [`[mcp_servers.${name}]`];
  if (server.command) {
    lines.push(`command = ${tomlString(resolveRootTokens(server.command, runtimeRoot))}`);
  }
  if (server.args && server.args.length > 0) {
    const args = server.args.map((a) => tomlString(resolveRootTokens(a, runtimeRoot)));
    lines.push(`args = [${args.join(", ")}]`);
  }
  if (server.cwd) {
    lines.push(`cwd = ${tomlString(resolveRootTokens(server.cwd, runtimeRoot))}`);
  }
  const httpHeaders: Record<string, string> = {};
  const envHttpHeaders: Record<string, string> = {};
  if (server.url) {
    lines.push(`url = ${tomlString(server.url)}`);
    for (const [header, value] of Object.entries(server.headers ?? {})) {
      const bearer = value.match(/^Bearer\s+\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
      const envOnly = value.match(/^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
      if (header.toLowerCase() === "authorization" && bearer?.[1]) {
        lines.push(`bearer_token_env_var = ${tomlString(bearer[1])}`);
      } else if (envOnly?.[1]) {
        envHttpHeaders[header] = envOnly[1];
      } else {
        httpHeaders[header] = value;
      }
    }
  }
  if (server.disabled) {
    lines.push("enabled = false");
  }
  if (server.env && Object.keys(server.env).length > 0) {
    lines.push("", `[mcp_servers.${name}.env]`);
    for (const [key, val] of Object.entries(server.env)) {
      lines.push(`${key} = ${tomlString(val)}`);
    }
  }
  if (Object.keys(httpHeaders).length > 0) {
    lines.push("", `[mcp_servers.${name}.http_headers]`);
    for (const [key, val] of Object.entries(httpHeaders)) {
      lines.push(`${key} = ${tomlString(val)}`);
    }
  }
  if (Object.keys(envHttpHeaders).length > 0) {
    lines.push("", `[mcp_servers.${name}.env_http_headers]`);
    for (const [key, val] of Object.entries(envHttpHeaders)) {
      lines.push(`${key} = ${tomlString(val)}`);
    }
  }
  return lines.join("\n");
}

function parseCodexPluginMcpJson(text: string): CanonicalMcpServer[] {
  const root = JSON.parse(text) as { mcpServers?: Record<string, unknown> };
  const entries = root.mcpServers;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return [];
  return Object.entries(entries).flatMap(([name, value]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const entry = value as Record<string, unknown>;
    const server: CanonicalMcpServer = { name };
    if (typeof entry.command === "string") server.command = entry.command;
    if (Array.isArray(entry.args)) {
      server.args = entry.args.filter((arg): arg is string => typeof arg === "string");
    }
    if (typeof entry.cwd === "string") server.cwd = entry.cwd;
    if (typeof entry.url === "string") server.url = entry.url;
    if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
      server.env = Object.fromEntries(
        Object.entries(entry.env).filter(
          (pair): pair is [string, string] => typeof pair[1] === "string",
        ),
      );
    }
    if (
      entry.http_headers &&
      typeof entry.http_headers === "object" &&
      !Array.isArray(entry.http_headers)
    ) {
      server.headers = Object.fromEntries(
        Object.entries(entry.http_headers).filter(
          (pair): pair is [string, string] => typeof pair[1] === "string",
        ),
      );
    }
    const bearerTokenEnv = entry.bearer_token_env_var;
    if (typeof bearerTokenEnv === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(bearerTokenEnv)) {
      server.headers ??= {};
      server.headers.Authorization = `Bearer \${env:${bearerTokenEnv}}`;
    }
    if (
      entry.env_http_headers &&
      typeof entry.env_http_headers === "object" &&
      !Array.isArray(entry.env_http_headers)
    ) {
      server.headers ??= {};
      for (const [header, envVar] of Object.entries(entry.env_http_headers)) {
        if (typeof envVar === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) {
          server.headers[header] = `\${env:${envVar}}`;
        }
      }
    }
    if (entry.enabled === false) server.disabled = true;
    return [server];
  });
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function toBase64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function bridgeCommandPrefix(litemcpBin: string | string[] | undefined): string[] {
  if (Array.isArray(litemcpBin) && litemcpBin.length > 0) return litemcpBin.map(shellQuote);
  return [shellQuote(typeof litemcpBin === "string" && litemcpBin ? litemcpBin : "litemcp")];
}

function codexHookEvent(event: CanonicalHookEntry["event"]): string {
  switch (event) {
    case "sessionStart":
      return "SessionStart";
    case "beforePrompt":
      return "UserPromptSubmit";
    case "beforeShell":
    case "beforeMcp":
    case "preToolUse":
      return "PreToolUse";
    case "afterShell":
    case "afterMcp":
    case "afterFileEdit":
    case "postToolUse":
      return "PostToolUse";
    case "stop":
      return "Stop";
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function codexHookMatcher(hook: CanonicalHookEntry): string | undefined {
  if (hook.toolMatcher) return hook.toolMatcher;
  switch (hook.event) {
    case "beforeShell":
    case "afterShell":
      return "^Bash$";
    case "beforeMcp":
    case "afterMcp":
      return "^mcp__.*$";
    case "afterFileEdit":
      return "^(apply_patch|Edit|Write)$";
    case "sessionStart":
    case "beforePrompt":
    case "preToolUse":
    case "postToolUse":
    case "stop":
      return undefined;
    default: {
      const exhaustive: never = hook.event;
      return exhaustive;
    }
  }
}

function buildCodexHookCommand(
  plugin: CanonicalPlugin,
  hook: CanonicalHookEntry,
  runtimeRoot: string,
  litemcpBin: string | string[] | undefined,
): string {
  const command = resolveRootTokens(hook.command, runtimeRoot);
  if (plugin.sourceHarness === "codex") return command;
  const args = [
    ...bridgeCommandPrefix(litemcpBin),
    "hook",
    "--from",
    "codex",
    "--to",
    plugin.sourceHarness,
    "--event",
    hook.event,
    "--plugin-root",
    shellQuote(runtimeRoot),
  ];
  if ((hook.event === "beforeMcp" || hook.event === "afterMcp") && plugin.mcpServers.length > 0) {
    args.push(
      "--mcp-servers",
      shellQuote(plugin.mcpServers.map((server) => server.name).join(",")),
    );
  }
  if (hook.commandMatcher) args.push("--match-command-b64", toBase64(hook.commandMatcher));
  if (hook.failClosed) args.push("--fail-closed");
  if (/["'`$&|;<>()]/.test(command)) args.push("--cmd-b64", toBase64(command));
  else args.push("--", command);
  return args.join(" ");
}

function codexMcpConfig(plugin: CanonicalPlugin, runtimeRoot: string): Record<string, unknown> {
  const mcpServers: Record<string, unknown> = {};
  for (const server of plugin.mcpServers) {
    const name = server.name.replaceAll("-", "_");
    if (Object.hasOwn(mcpServers, name)) {
      throw new Error(
        `Codex MCP server name collision after normalization: ${server.name} -> ${name}`,
      );
    }
    if (server.url) {
      const entry: Record<string, unknown> = { type: "http", url: server.url };
      const httpHeaders: Record<string, string> = {};
      const envHttpHeaders: Record<string, string> = {};
      for (const [header, value] of Object.entries(server.headers ?? {})) {
        const bearer = value.match(/^Bearer\s+\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
        const envOnly = value.match(/^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
        if (header.toLowerCase() === "authorization" && bearer?.[1]) {
          entry.bearer_token_env_var = bearer[1];
        } else if (envOnly?.[1]) {
          envHttpHeaders[header] = envOnly[1];
        } else {
          httpHeaders[header] = value;
        }
      }
      if (Object.keys(httpHeaders).length > 0) entry.http_headers = httpHeaders;
      if (Object.keys(envHttpHeaders).length > 0) entry.env_http_headers = envHttpHeaders;
      if (server.disabled) entry.enabled = false;
      mcpServers[name] = entry;
      continue;
    }
    if (!server.command) continue;
    const entry: Record<string, unknown> = {
      type: "stdio",
      command: resolveRootTokens(server.command, runtimeRoot),
    };
    if (server.args?.length) {
      entry.args = server.args.map((arg) => resolveRootTokens(arg, runtimeRoot));
    }
    if (server.cwd) entry.cwd = resolveRootTokens(server.cwd, runtimeRoot);
    if (server.env && Object.keys(server.env).length > 0) entry.env = server.env;
    if (server.disabled) entry.enabled = false;
    mcpServers[name] = entry;
  }
  return { mcpServers };
}

/** Compile a canonical plugin into a native Codex plugin with local config compatibility files. */
export function compileToCodex(plugin: CanonicalPlugin, options: CompileOptions): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeMode = options.runtime ?? "copy";
  const runtimeRoot = runtimeMode === "copy" ? outDir : plugin.sourceDir;
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];
  ensureDir(outDir);

  if (runtimeMode === "copy" && plugin.sourceDir !== outDir) {
    filesWritten.push(...copyPluginRuntime(plugin.sourceDir, outDir));
  }

  if (plugin.hooks.length > 0 && !options.skipHooks) {
    const hooks: Record<string, Array<Record<string, unknown>>> = {};
    plugin.hooks.forEach((hook) => {
      const event = codexHookEvent(hook.event);
      const command = buildCodexHookCommand(plugin, hook, runtimeRoot, options.litemcpBin);
      const handler: Record<string, unknown> = { type: "command", command };
      if (hook.timeoutSec !== undefined) handler.timeout = hook.timeoutSec;
      const group: Record<string, unknown> = { hooks: [handler] };
      const matcher = codexHookMatcher(hook);
      if (matcher) group.matcher = matcher;
      if (!hooks[event]) hooks[event] = [];
      hooks[event]?.push(group);
    });
    const hooksPath = join(outDir, "hooks", "hooks.json");
    writeTextFile(hooksPath, `${JSON.stringify({ hooks }, null, 2)}\n`);
    filesWritten.push(hooksPath);
  }
  if (plugin.agents.length > 0) {
    for (const agent of plugin.agents) {
      const agentPath = join(outDir, ".codex", "agents", `${agent.name}.toml`);
      writeTextFile(agentPath, renderCodexAgentToml(agent));
      filesWritten.push(agentPath);
    }
    warnings.push({
      severity: "warn",
      component: "agents",
      message: `Codex plugin packages do not load .codex/agents/*.toml automatically; emitted ${plugin.agents.length} agent(s) for $CODEX_HOME/agents or workspace .codex/agents use.`,
    });
  }

  if (plugin.mcpServers.length > 0) {
    const toml = plugin.mcpServers.map((s) => renderCodexServerToml(s, runtimeRoot)).join("\n\n");
    const configPath = join(outDir, ".codex", "config.toml");
    writeTextFile(configPath, `${toml}\n`);
    filesWritten.push(configPath);
    const mcpPath = join(outDir, ".mcp.json");
    writeTextFile(mcpPath, `${JSON.stringify(codexMcpConfig(plugin, runtimeRoot), null, 2)}\n`);
    filesWritten.push(mcpPath);
  }

  const description = plugin.description?.trim() || `Codex plugin ${plugin.name}.`;
  const manifest: Record<string, unknown> = {
    name: plugin.name,
    version: plugin.version ?? "0.0.0",
    description,
    interface: {
      displayName: plugin.displayName ?? toReadableTitle(plugin.name),
      shortDescription: description.slice(0, 120),
      longDescription: description,
      developerName: plugin.author?.name ?? "litemcp",
      category: "Productivity",
    },
  };
  if (plugin.skills.length > 0) manifest.skills = "./skills/";
  if (plugin.mcpServers.length > 0) manifest.mcpServers = "./.mcp.json";
  if (plugin.hooks.length > 0 && !options.skipHooks) manifest.hooks = "./hooks/hooks.json";
  const manifestPath = join(outDir, ".codex-plugin", "plugin.json");
  writeTextFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  filesWritten.push(manifestPath);

  if (plugin.rules.length > 0) {
    warnings.push({
      severity: "warn",
      component: "rules",
      message: `Codex plugin packages do not load AGENTS.md automatically; emitted ${plugin.rules.length} rule(s) for workspace use.`,
    });
  }

  if (plugin.rules.length > 0) {
    const sections = plugin.rules.map((rule) => `## ${rule.name}\n\n${rule.content.trim()}`);
    const agentsMdPath = join(outDir, "AGENTS.md");
    writeTextFile(agentsMdPath, `${sections.join("\n\n")}\n`);
    filesWritten.push(agentsMdPath);
  }

  filesWritten.push(...writeSkillsDirectory(plugin.skills, outDir));

  return {
    pluginName: plugin.name,
    target: "codex",
    outDir,
    filesWritten,
    warnings,
  };
}
