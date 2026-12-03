import { join, resolve } from "node:path";
import type {
  CanonicalMcpServer,
  CanonicalPlugin,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
} from "../types.ts";
import { ensureDir, resolveRootTokens, writeSkillsDirectory, writeTextFile } from "./shared.ts";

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
