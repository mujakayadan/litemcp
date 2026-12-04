import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
import type {
  CanonicalAgent,
  CanonicalMcpServer,
  CanonicalPlugin,
  CanonicalRule,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
} from "../types.ts";
import {
  asString,
  asStringArray,
  asStringRecord,
  ensureDir,
  inferFirstLineDescription,
  readJsonObject,
  readSkillsDirectory,
  resolveRootTokens,
  writeJsonFile,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

/** Detect whether a directory is an OpenCode workspace or config bundle. */
export function isOpenCodePluginDir(dir: string): boolean {
  return (
    existsSync(join(dir, "opencode.json")) ||
    existsSync(join(dir, ".opencode", "skills")) ||
    existsSync(join(dir, ".opencode", "agents"))
  );
}

function toOpenCodeEnvSyntax(value: string): string {
  return value.replace(
    /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
    (_m, a, b) => {
      const name = (a ?? b ?? "") as string;
      return `{env:${name}}`;
    },
  );
}

function fromOpenCodeEnvSyntax(value: string): string {
  return value.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${env:$1}");
}

function readOpenCodeMcp(rawMcp: unknown): CanonicalMcpServer[] {
  if (!rawMcp || typeof rawMcp !== "object" || Array.isArray(rawMcp)) return [];
  const servers: CanonicalMcpServer[] = [];
  for (const [name, raw] of Object.entries(rawMcp)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const spec = raw as Record<string, unknown>;
    const disabled = spec.enabled === false ? true : undefined;
    if (spec.type === "remote" || typeof spec.url === "string") {
      const headers = asStringRecord(spec.headers);
      servers.push({
        name,
        url: asString(spec.url),
        headers: headers
          ? Object.fromEntries(
              Object.entries(headers).map(([k, v]) => [k, fromOpenCodeEnvSyntax(v)]),
            )
          : undefined,
        disabled,
      });
      continue;
    }

    const cmdArr = asStringArray(spec.command);
    const envRec = asStringRecord(spec.environment);
    servers.push({
      name,
      command: cmdArr?.[0],
      args: cmdArr && cmdArr.length > 1 ? cmdArr.slice(1) : undefined,
      env: envRec
        ? Object.fromEntries(Object.entries(envRec).map(([k, v]) => [k, fromOpenCodeEnvSyntax(v)]))
        : undefined,
      disabled,
    });
  }
  return servers;
}

function readOpenCodeAgents(agentsDir: string): CanonicalAgent[] {
  if (!existsSync(agentsDir)) return [];
  const agents: CanonicalAgent[] = [];
  for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = join(agentsDir, entry.name);
    const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
    const name = entry.name.replace(/\.md$/, "");
    agents.push({
      name,
      description:
        asString(parsed.data.description) ?? inferFirstLineDescription(parsed.body, name),
      prompt: parsed.body,
      model: asString(parsed.data.model),
      sourcePath: filePath,
    });
  }
  return agents;
}

/** Read an OpenCode workspace/config directory into the canonical plugin representation. */
export function readOpenCodePlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const configPath = join(sourceDir, "opencode.json");
  const doc = existsSync(configPath) ? readJsonObject(configPath) : {};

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
    ...readSkillsDirectory(join(sourceDir, ".opencode", "skills")),
    ...readSkillsDirectory(join(sourceDir, "skills")),
  ];

  return {
    name: basename(sourceDir),
    sourceDir,
    sourceHarness: "opencode",
    mcpServers: readOpenCodeMcp(doc.mcp),
    hooks: [],
    rules,
    skills,
    agents: readOpenCodeAgents(join(sourceDir, ".opencode", "agents")),
  };
}

/** Compile a canonical plugin into an OpenCode configuration bundle (`opencode.json`, `AGENTS.md`, `.opencode/`). */
export function compileToOpenCode(plugin: CanonicalPlugin, options: CompileOptions): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeRoot = plugin.sourceDir;
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];
  ensureDir(outDir);

  if (plugin.hooks.length > 0) {
    warnings.push({
      severity: "warn",
      component: "hooks",
      message: `OpenCode uses JS/TS plugins rather than hooks.json; skipped ${plugin.hooks.length} lifecycle hook(s).`,
    });
  }

  if (plugin.mcpServers.length > 0) {
    const mcp: Record<string, Record<string, unknown>> = {};
    for (const server of plugin.mcpServers) {
      if (server.url) {
        mcp[server.name] = {
          type: "remote",
          url: toOpenCodeEnvSyntax(server.url),
          ...(server.headers
            ? {
                headers: Object.fromEntries(
                  Object.entries(server.headers).map(([k, v]) => [k, toOpenCodeEnvSyntax(v)]),
                ),
              }
            : {}),
          ...(server.disabled ? { enabled: false } : {}),
        };
      } else if (server.command) {
        const command = [
          resolveRootTokens(server.command, runtimeRoot),
          ...(server.args ?? []).map((a) => resolveRootTokens(a, runtimeRoot)),
        ];
        mcp[server.name] = {
          type: "local",
          command,
          ...(server.env
            ? {
                environment: Object.fromEntries(
                  Object.entries(server.env).map(([k, v]) => [k, toOpenCodeEnvSyntax(v)]),
                ),
              }
            : {}),
          ...(server.disabled ? { enabled: false } : {}),
        };
      }
    }
    const configPath = join(outDir, "opencode.json");
    writeJsonFile(configPath, {
      $schema: "https://opencode.ai/config.json",
      mcp,
    });
    filesWritten.push(configPath);
  }

  if (plugin.rules.length > 0) {
    const body = plugin.rules.map((r) => `## ${r.name}\n\n${r.content.trim()}`).join("\n\n");
    const agentsMd = join(outDir, "AGENTS.md");
    writeTextFile(agentsMd, `${body}\n`);
    filesWritten.push(agentsMd);
  }

  filesWritten.push(...writeSkillsDirectory(plugin.skills, join(outDir, ".opencode")));

  for (const agent of plugin.agents) {
    const agentPath = join(outDir, ".opencode", "agents", `${agent.name}.md`);
    writeTextFile(
      agentPath,
      serializeFrontmatter(
        {
          description: agent.description,
          mode: "subagent",
        },
        agent.prompt,
      ),
    );
    filesWritten.push(agentPath);
  }

  return {
    pluginName: plugin.name,
    target: "opencode",
    outDir,
    filesWritten,
    warnings,
  };
}
