import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
import type {
  CanonicalAgent,
  CanonicalHookEntry,
  CanonicalHookEvent,
  CanonicalPlugin,
  CanonicalRule,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
} from "../types.ts";
import {
  asString,
  copyPluginRuntime,
  ensureDir,
  inferFirstLineDescription,
  mapToolsToClaude,
  parseAuthor,
  parseMcpServersMap,
  parseRepository,
  readCommandMarkdownSkills,
  readJsonObject,
  readSkillsDirectory,
  resolveRootTokens,
  writeJsonFile,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

/** Detect whether a directory is a Claude Code plugin. */
export function isClaudeCodePluginDir(dir: string): boolean {
  return (
    existsSync(join(dir, ".claude-plugin", "plugin.json")) || existsSync(join(dir, ".mcp.json"))
  );
}

function mapClaudeEvent(
  eventName: string,
  matcher: string | undefined,
): CanonicalHookEvent | undefined {
  switch (eventName) {
    case "SessionStart":
      return "sessionStart";
    case "UserPromptSubmit":
      return "beforePrompt";
    case "Stop":
    case "SubagentStop":
      return "stop";
    case "PreToolUse":
      if (matcher && /\bBash\b/.test(matcher)) return "beforeShell";
      if (matcher?.includes("mcp__")) return "beforeMcp";
      return "preToolUse";
    case "PostToolUse":
      if (matcher && /\bBash\b/.test(matcher)) return "afterShell";
      if (matcher && /\b(?:Edit|MultiEdit|Write)\b/.test(matcher)) return "afterFileEdit";
      if (matcher?.includes("mcp__")) return "afterMcp";
      return "postToolUse";
    default:
      return undefined;
  }
}

function readClaudeHooks(hooksPath: string): CanonicalHookEntry[] {
  if (!existsSync(hooksPath)) return [];
  const doc = readJsonObject(hooksPath);
  const rawHooks = doc.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) return [];

  const entries: CanonicalHookEntry[] = [];
  for (const [eventName, rawGroups] of Object.entries(rawHooks)) {
    if (!Array.isArray(rawGroups)) continue;
    for (const group of rawGroups) {
      if (!group || typeof group !== "object" || Array.isArray(group)) continue;
      const rec = group as Record<string, unknown>;
      const matcher = asString(rec.matcher);
      const event = mapClaudeEvent(eventName, matcher);
      if (!event) continue;
      const handlers = Array.isArray(rec.hooks) ? rec.hooks : [];
      for (const item of handlers) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const handler = item as Record<string, unknown>;
        const command = asString(handler.command);
        if (!command) continue;
        entries.push({
          event,
          command,
          toolMatcher: matcher,
          timeoutSec: typeof handler.timeout === "number" ? handler.timeout : undefined,
        });
      }
    }
  }
  return entries;
}

function readClaudeRules(sourceDir: string): CanonicalRule[] {
  const rules: CanonicalRule[] = [];
  const rulesDir = join(sourceDir, "rules");
  if (existsSync(rulesDir)) {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const filePath = join(rulesDir, entry.name);
      const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
      const paths = parsed.data.paths;
      const globs = Array.isArray(paths)
        ? paths
        : typeof paths === "string" && paths.trim()
          ? paths.split(",").map((s) => s.trim())
          : undefined;
      rules.push({
        name: entry.name.replace(/\.md$/, ""),
        description: asString(parsed.data.description),
        trigger: globs && globs.length > 0 ? "glob" : "always_on",
        globs,
        content: parsed.body,
        sourcePath: filePath,
      });
    }
  }

  const rootClaudeMd = join(sourceDir, "CLAUDE.md");
  if (existsSync(rootClaudeMd)) {
    rules.push({
      name: "claude",
      trigger: "always_on",
      content: readFileSync(rootClaudeMd, "utf8"),
      sourcePath: rootClaudeMd,
    });
  }
  return rules;
}

function readClaudeAgents(agentsDir: string): CanonicalAgent[] {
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

    const writeTools = new Set([
      "edit",
      "multiedit",
      "write",
      "bash",
      "edit_file",
      "write_file",
      "run_command",
    ]);
    const readonly = tools ? !tools.some((t) => writeTools.has(t.toLowerCase())) : false;

    agents.push({
      name,
      description,
      prompt: parsed.body,
      readonly,
      tools,
      model: asString(parsed.data.model),
      sourcePath: filePath,
    });
  }
  return agents;
}

/** Read a Claude Code plugin directory into the canonical plugin representation. */
export function readClaudeCodePlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const manifestPath = join(sourceDir, ".claude-plugin", "plugin.json");
  const manifest = existsSync(manifestPath) ? readJsonObject(manifestPath) : {};

  const skills = [
    ...readSkillsDirectory(join(sourceDir, "skills")),
    ...readCommandMarkdownSkills(join(sourceDir, "commands")),
  ];

  return {
    name: asString(manifest.name) ?? basename(sourceDir),
    version: asString(manifest.version),
    description: asString(manifest.description),
    author: parseAuthor(manifest.author),
    license: asString(manifest.license),
    homepage: asString(manifest.homepage),
    repository: parseRepository(manifest.repository),
    sourceDir,
    sourceHarness: "claude-code",
    mcpServers: parseMcpServersMap(join(sourceDir, ".mcp.json")),
    hooks: readClaudeHooks(join(sourceDir, "hooks", "hooks.json")),
    rules: readClaudeRules(sourceDir),
    skills,
    agents: readClaudeAgents(join(sourceDir, "agents")),
  };
}

function toClaudeEvent(event: CanonicalHookEvent): { eventName: string; matcher?: string } {
  switch (event) {
    case "sessionStart":
      return { eventName: "SessionStart" };
    case "beforePrompt":
      return { eventName: "UserPromptSubmit" };
    case "beforeShell":
      return { eventName: "PreToolUse", matcher: "Bash" };
    case "beforeMcp":
      return { eventName: "PreToolUse", matcher: "mcp__.*" };
    case "preToolUse":
      return { eventName: "PreToolUse", matcher: "*" };
    case "afterShell":
      return { eventName: "PostToolUse", matcher: "Bash" };
    case "afterMcp":
      return { eventName: "PostToolUse", matcher: "mcp__.*" };
    case "afterFileEdit":
      return { eventName: "PostToolUse", matcher: "Edit|MultiEdit|Write" };
    case "postToolUse":
      return { eventName: "PostToolUse", matcher: "*" };
    case "stop":
      return { eventName: "Stop" };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

/** Compile a canonical plugin into a Claude Code plugin bundle. */
export function compileToClaudeCode(
  plugin: CanonicalPlugin,
  options: CompileOptions,
): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeMode = options.runtime ?? "reference";
  const runtimeRoot = runtimeMode === "copy" ? outDir : plugin.sourceDir;
  const litemcpBin = Array.isArray(options.litemcpBin)
    ? options.litemcpBin.map((part) => JSON.stringify(part)).join(" ")
    : (options.litemcpBin ?? "litemcp");
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];

  ensureDir(outDir);
  if (runtimeMode === "copy" && plugin.sourceDir !== outDir) {
    filesWritten.push(...copyPluginRuntime(plugin.sourceDir, outDir));
  }

  const manifest: Record<string, unknown> = { name: plugin.name };
  if (plugin.version) manifest.version = plugin.version;
  if (plugin.description) manifest.description = plugin.description;
  if (plugin.author) manifest.author = plugin.author;
  if (plugin.license) manifest.license = plugin.license;
  const manifestPath = join(outDir, ".claude-plugin", "plugin.json");
  writeJsonFile(manifestPath, manifest);
  filesWritten.push(manifestPath);

  if (plugin.mcpServers.length > 0) {
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const server of plugin.mcpServers) {
      const out: Record<string, unknown> = {};
      if (server.command) out.command = resolveRootTokens(server.command, runtimeRoot);
      if (server.args) out.args = server.args.map((a) => resolveRootTokens(a, runtimeRoot));
      if (server.env) {
        out.env = Object.fromEntries(
          Object.entries(server.env).map(([k, v]) => [
            k,
            v.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${$1}"),
          ]),
        );
      }
      if (server.url) {
        out.type = "http";
        out.url = server.url;
      }
      if (server.headers) {
        out.headers = Object.fromEntries(
          Object.entries(server.headers).map(([k, v]) => [
            k,
            v.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, "${$1}"),
          ]),
        );
      }
      mcpServers[server.name] = out;
    }
    const mcpPath = join(outDir, ".mcp.json");
    writeJsonFile(mcpPath, { mcpServers });
    filesWritten.push(mcpPath);
  }

  if (plugin.hooks.length > 0) {
    const hooksByEvent: Record<string, Array<Record<string, unknown>>> = {};
    for (const hook of plugin.hooks) {
      const mapped = toClaudeEvent(hook.event);
      const list = hooksByEvent[mapped.eventName] ?? [];
      const command =
        plugin.sourceHarness === "claude-code"
          ? hook.command
          : `${litemcpBin} hook --from claude-code --to ${plugin.sourceHarness} --event ${hook.event} --plugin-root ${JSON.stringify(runtimeRoot)}${hook.commandMatcher ? ` --match-command ${JSON.stringify(hook.commandMatcher)}` : ""}${hook.failClosed ? " --fail-closed" : ""} -- ${hook.command}`;

      list.push({
        ...(mapped.matcher ? { matcher: mapped.matcher } : {}),
        hooks: [
          {
            type: "command",
            command,
            ...(hook.timeoutSec !== undefined ? { timeout: hook.timeoutSec } : {}),
          },
        ],
      });
      hooksByEvent[mapped.eventName] = list;
    }
    const hooksPath = join(outDir, "hooks", "hooks.json");
    writeJsonFile(hooksPath, { hooks: hooksByEvent });
    filesWritten.push(hooksPath);
  }

  for (const rule of plugin.rules) {
    const rulePath = join(outDir, "rules", `${rule.name}.md`);
    const text = serializeFrontmatter(
      {
        paths: rule.globs && rule.globs.length > 0 ? rule.globs : undefined,
      },
      rule.content,
    );
    writeTextFile(rulePath, text);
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
          tools: mapToolsToClaude(agent.tools, agent.readonly),
        },
        agent.prompt,
      ),
    );
    filesWritten.push(agentPath);
  }

  return {
    pluginName: plugin.name,
    target: "claude-code",
    outDir,
    filesWritten,
    warnings,
  };
}
