import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type {
  CanonicalMcpServer,
  CanonicalPlugin,
  CanonicalRule,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
  McpVariable,
} from "../types.ts";
import {
  ensureDir,
  readCommandMarkdownSkills,
  readSkillsDirectory,
  resolveRootTokens,
  toReadableTitle,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

/** Detect whether a directory is a Codex bundle (`.codex/config.toml` or standalone `AGENTS.md` + `skills/`). */
export function isCodexPluginDir(dir: string): boolean {
  if (existsSync(join(dir, ".codex", "config.toml"))) return true;
  const hasOtherManifest =
    existsSync(join(dir, ".cursor-plugin")) ||
    existsSync(join(dir, ".claude-plugin")) ||
    existsSync(join(dir, "plugin.json"));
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

/** Read a Codex bundle directory into the canonical plugin representation. */
export function readCodexPlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const tomlPath = join(sourceDir, ".codex", "config.toml");
  const mcpServers = existsSync(tomlPath) ? parseCodexMcpToml(readFileSync(tomlPath, "utf8")) : [];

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
    name: basename(sourceDir),
    sourceDir,
    sourceHarness: "codex",
    mcpServers,
    hooks: [],
    rules,
    skills,
    agents: [],
  };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function renderCodexServerToml(server: CanonicalMcpServer, runtimeRoot: string): string {
  const lines: string[] = [`[mcp_servers.${server.name}]`];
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
  if (server.url) {
    lines.push(`url = ${tomlString(server.url)}`);
  }
  if (server.env && Object.keys(server.env).length > 0) {
    lines.push("", `[mcp_servers.${server.name}.env]`);
    for (const [key, val] of Object.entries(server.env)) {
      lines.push(`${key} = ${tomlString(val)}`);
    }
  }
  if (server.headers && Object.keys(server.headers).length > 0) {
    lines.push("", `[mcp_servers.${server.name}.http_headers]`);
    for (const [key, val] of Object.entries(server.headers)) {
      lines.push(`${key} = ${tomlString(val)}`);
    }
  }
  return lines.join("\n");
}

/** Compile a canonical plugin into a Codex bundle (`AGENTS.md`, `skills/`, `.codex/config.toml`). */
export function compileToCodex(plugin: CanonicalPlugin, options: CompileOptions): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeRoot = plugin.sourceDir;
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];
  ensureDir(outDir);

  if (plugin.hooks.length > 0) {
    warnings.push({
      severity: "warn",
      component: "hooks",
      message: `Codex does not support ${plugin.hooks.length} lifecycle hook(s); skipped.`,
    });
  }
  if (plugin.agents.length > 0) {
    warnings.push({
      severity: "warn",
      component: "agents",
      message: `Codex does not support ${plugin.agents.length} subagent definition(s); skipped.`,
    });
  }

  if (plugin.mcpServers.length > 0) {
    const toml = plugin.mcpServers.map((s) => renderCodexServerToml(s, runtimeRoot)).join("\n\n");
    const configPath = join(outDir, ".codex", "config.toml");
    writeTextFile(configPath, `${toml}\n`);
    filesWritten.push(configPath);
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
