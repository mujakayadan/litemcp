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

/** Detect whether a directory contains GitHub Copilot customizations. */
export function isCopilotPluginDir(dir: string): boolean {
  return (
    existsSync(join(dir, ".github", "copilot-instructions.md")) ||
    existsSync(join(dir, ".github", "instructions")) ||
    existsSync(join(dir, ".github", "skills")) ||
    existsSync(join(dir, ".github", "agents"))
  );
}

function readCopilotAgents(agentsDir: string): CanonicalAgent[] {
  if (!existsSync(agentsDir)) return [];
  const agents: CanonicalAgent[] = [];
  for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = join(agentsDir, entry.name);
    const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
    const fallbackName = entry.name.replace(/\.agent\.md$|\.md$/, "");
    const name = asString(parsed.data.name) ?? fallbackName;
    const description =
      asString(parsed.data.description) ?? inferFirstLineDescription(parsed.body, name);
    const tools = Array.isArray(parsed.data.tools) ? parsed.data.tools : undefined;
    agents.push({
      name,
      description,
      model: asString(parsed.data.model),
      tools,
      prompt: parsed.body,
      sourcePath: filePath,
    });
  }
  return agents;
}

function readCopilotMcp(sourceDir: string): CanonicalMcpServer[] {
  const vscodeMcp = join(sourceDir, ".vscode", "mcp.json");
  if (existsSync(vscodeMcp)) {
    const doc = readJsonObject(vscodeMcp);
    const rawServers = doc.servers;
    if (rawServers && typeof rawServers === "object" && !Array.isArray(rawServers)) {
      const servers: CanonicalMcpServer[] = [];
      for (const [name, raw] of Object.entries(rawServers)) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
        const spec = raw as Record<string, unknown>;
        servers.push({
          name,
          command: asString(spec.command),
          args: asStringArray(spec.args),
          env: asStringRecord(spec.env),
          cwd: asString(spec.cwd),
          url: asString(spec.url),
          headers: asStringRecord(spec.headers),
        });
      }
      return servers;
    }
  }
  return [];
}

/** Read a GitHub Copilot customization directory into the canonical plugin representation. */
export function readCopilotPlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const rules: CanonicalRule[] = [];

  const mainInstructions = join(sourceDir, ".github", "copilot-instructions.md");
  if (existsSync(mainInstructions)) {
    rules.push({
      name: "copilot-instructions",
      trigger: "always_on",
      content: readFileSync(mainInstructions, "utf8"),
      sourcePath: mainInstructions,
    });
  }

  const instructionsDir = join(sourceDir, ".github", "instructions");
  if (existsSync(instructionsDir)) {
    for (const entry of readdirSync(instructionsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const filePath = join(instructionsDir, entry.name);
      const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
      const applyTo = parsed.data.applyTo;
      const globs =
        typeof applyTo === "string" && applyTo.trim()
          ? applyTo.split(",").map((s) => s.trim())
          : Array.isArray(applyTo)
            ? applyTo
            : undefined;
      rules.push({
        name: entry.name.replace(/\.instructions\.md$|\.md$/, ""),
        description: asString(parsed.data.description),
        trigger: globs && globs.length > 0 ? "glob" : "always_on",
        globs,
        content: parsed.body,
        sourcePath: filePath,
      });
    }
  }

  return {
    name: basename(sourceDir),
    sourceDir,
    sourceHarness: "copilot",
    mcpServers: readCopilotMcp(sourceDir),
    hooks: [],
    rules,
    skills: readSkillsDirectory(join(sourceDir, ".github", "skills")),
    agents: readCopilotAgents(join(sourceDir, ".github", "agents")),
  };
}

/** Compile a canonical plugin into GitHub Copilot `.github/` + `.vscode/mcp.json` files. */
export function compileToCopilot(plugin: CanonicalPlugin, options: CompileOptions): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeRoot = plugin.sourceDir;
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];
  ensureDir(outDir);

  if (plugin.hooks.length > 0) {
    warnings.push({
      severity: "warn",
      component: "hooks",
      message: `Copilot customization files do not map ${plugin.hooks.length} lifecycle hook(s); skipped.`,
    });
  }
  for (const agent of plugin.agents) {
    const agentPath = join(outDir, ".github", "agents", `${agent.name}.agent.md`);
    const text = serializeFrontmatter(
      {
        name: agent.name,
        description: agent.description,
        model: agent.model,
        tools: agent.tools,
      },
      agent.prompt,
    );
    writeTextFile(agentPath, text);
    filesWritten.push(agentPath);
  }

  const alwaysRules = plugin.rules.filter(
    (r) => r.trigger === "always_on" || r.trigger === "manual",
  );
  if (alwaysRules.length > 0) {
    const body = alwaysRules.map((r) => `## ${r.name}\n\n${r.content.trim()}`).join("\n\n");
    const targetPath = join(outDir, ".github", "copilot-instructions.md");
    writeTextFile(targetPath, `${body}\n`);
    filesWritten.push(targetPath);
  }

  for (const rule of plugin.rules) {
    if (rule.trigger !== "glob" && rule.trigger !== "model_decision") continue;
    const rulePath = join(outDir, ".github", "instructions", `${rule.name}.instructions.md`);
    const text = serializeFrontmatter(
      {
        applyTo: rule.globs && rule.globs.length > 0 ? rule.globs.join(",") : "**",
        description: rule.description,
      },
      rule.content,
    );
    writeTextFile(rulePath, text);
    filesWritten.push(rulePath);
  }

  filesWritten.push(...writeSkillsDirectory(plugin.skills, join(outDir, ".github")));

  if (plugin.mcpServers.length > 0) {
    const servers: Record<string, Record<string, unknown>> = {};
    for (const server of plugin.mcpServers) {
      if (server.url) {
        servers[server.name] = {
          type: "http",
          url: server.url,
          ...(server.headers ? { headers: server.headers } : {}),
        };
      } else if (server.command) {
        servers[server.name] = {
          type: "stdio",
          command: resolveRootTokens(server.command, runtimeRoot),
          ...(server.args
            ? { args: server.args.map((a) => resolveRootTokens(a, runtimeRoot)) }
            : {}),
          ...(server.env ? { env: server.env } : {}),
        };
      }
    }
    const mcpPath = join(outDir, ".vscode", "mcp.json");
    writeJsonFile(mcpPath, { servers });
    filesWritten.push(mcpPath);
  }

  return {
    pluginName: plugin.name,
    target: "copilot",
    outDir,
    filesWritten,
    warnings,
  };
}
