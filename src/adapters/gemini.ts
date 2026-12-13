import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
import type {
  CanonicalAgent,
  CanonicalHookEntry,
  CanonicalHookEvent,
  CanonicalMcpServer,
  CanonicalPlugin,
  CanonicalRule,
  CanonicalSkill,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
} from "../types.ts";
import {
  asBoolean,
  asString,
  asStringArray,
  asStringRecord,
  copyPluginRuntime,
  ensureDir,
  inferFirstLineDescription,
  readJsonObject,
  readSkillsDirectory,
  resolveCwdPath,
  resolveRootTokens,
  writeJsonFile,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

/** Detect whether a directory is a Gemini CLI extension. */
export function isGeminiCliPluginDir(dir: string): boolean {
  return existsSync(join(dir, "gemini-extension.json"));
}

function readTomlCommands(commandsRoot: string, currentDir = commandsRoot): CanonicalSkill[] {
  if (!existsSync(currentDir)) return [];
  const skills: CanonicalSkill[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const full = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      skills.push(...readTomlCommands(commandsRoot, full));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".toml")) continue;
    const raw = readFileSync(full, "utf8");
    const rel = relative(commandsRoot, full).replace(/\.toml$/, "");
    const name = rel
      .split(/[/\\]+/)
      .filter(Boolean)
      .join("-");
    const descMatch = raw.match(/^\s*description\s*=\s*"([^"]*)"/m);
    const promptTriple = raw.match(/^\s*prompt\s*=\s*"""([\s\S]*?)"""/m);
    const promptSingle = raw.match(/^\s*prompt\s*=\s*"([^"]*)"/m);
    const body = (promptTriple?.[1] ?? promptSingle?.[1] ?? "").replace(
      /\{\{args\}\}|\$ARGUMENTS|\$\d+/g,
      "what the user asked for",
    );
    skills.push({
      name,
      description: descMatch?.[1]?.trim() || inferFirstLineDescription(body, name),
      content: body.trimStart(),
      dirPath: currentDir,
      extraDirs: [],
    });
  }
  return skills;
}

function readGeminiMcp(rawServers: unknown): CanonicalMcpServer[] {
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) return [];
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
      url: asString(spec.httpUrl) ?? asString(spec.url),
      headers: asStringRecord(spec.headers),
      disabled: asBoolean(spec.disabled),
    });
  }
  return servers;
}

function mapGeminiEvent(
  eventName: string,
  matcher: string | undefined,
): CanonicalHookEvent | undefined {
  switch (eventName) {
    case "SessionStart":
      return "sessionStart";
    case "BeforeAgent":
    case "UserPromptSubmit":
      return "beforePrompt";
    case "BeforeTool":
    case "PreToolUse":
      if (matcher && /\b(run_shell_command|Bash|Shell)\b/i.test(matcher)) return "beforeShell";
      return "preToolUse";
    case "AfterTool":
    case "PostToolUse":
      if (matcher && /\b(run_shell_command|Bash|Shell)\b/i.test(matcher)) return "afterShell";
      return "postToolUse";
    case "SessionEnd":
    case "Stop":
      return "stop";
    default:
      return undefined;
  }
}

function readGeminiHooks(hooksPath: string): CanonicalHookEntry[] {
  if (!existsSync(hooksPath)) return [];
  const doc = readJsonObject(hooksPath);
  const rawHooks = doc.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) return [];

  const entries: CanonicalHookEntry[] = [];
  for (const [eventName, groups] of Object.entries(rawHooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || typeof group !== "object" || Array.isArray(group)) continue;
      const rec = group as Record<string, unknown>;
      const matcher = asString(rec.matcher);
      const event = mapGeminiEvent(eventName, matcher);
      if (!event) continue;
      const handlers = Array.isArray(rec.hooks) ? rec.hooks : [];
      for (const h of handlers) {
        if (!h || typeof h !== "object" || Array.isArray(h)) continue;
        const handler = h as Record<string, unknown>;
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

function readGeminiAgents(agentsDir: string): CanonicalAgent[] {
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
      model: asString(parsed.data.model),
      tools,
      prompt: parsed.body,
      sourcePath: filePath,
    });
  }
  return agents;
}

/** Read a Gemini CLI extension directory into the canonical plugin representation. */
export function readGeminiCliPlugin(pluginDir: string): CanonicalPlugin {
  const sourceDir = resolve(pluginDir);
  const manifestPath = join(sourceDir, "gemini-extension.json");
  const manifest = existsSync(manifestPath) ? readJsonObject(manifestPath) : {};
  const contextFile = asString(manifest.contextFileName) ?? "GEMINI.md";

  const rules: CanonicalRule[] = [];
  const contextPath = join(sourceDir, contextFile);
  if (existsSync(contextPath)) {
    rules.push({
      name: contextFile.replace(/\.md$/i, ""),
      trigger: "always_on",
      content: readFileSync(contextPath, "utf8"),
      sourcePath: contextPath,
    });
  }

  const skills = [
    ...readSkillsDirectory(join(sourceDir, "skills")),
    ...readTomlCommands(join(sourceDir, "commands")),
  ];

  return {
    name: asString(manifest.name) ?? basename(sourceDir),
    version: asString(manifest.version),
    description: asString(manifest.description),
    sourceDir,
    sourceHarness: "gemini-cli",
    mcpServers: readGeminiMcp(manifest.mcpServers),
    hooks: readGeminiHooks(join(sourceDir, "hooks", "hooks.json")),
    rules,
    skills,
    agents: readGeminiAgents(join(sourceDir, "agents")),
  };
}

function toGeminiEvent(event: CanonicalHookEvent): { eventName: string; matcher?: string } {
  switch (event) {
    case "sessionStart":
      return { eventName: "SessionStart" };
    case "beforePrompt":
      return { eventName: "BeforeAgent" };
    case "beforeShell":
      return { eventName: "BeforeTool", matcher: "run_shell_command" };
    case "beforeMcp":
    case "preToolUse":
      return { eventName: "BeforeTool", matcher: "*" };
    case "afterShell":
      return { eventName: "AfterTool", matcher: "run_shell_command" };
    case "afterMcp":
    case "afterFileEdit":
    case "postToolUse":
      return { eventName: "AfterTool", matcher: "*" };
    case "stop":
      return { eventName: "Stop" };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

/** Compile a canonical plugin into a Gemini CLI extension bundle. */
export function compileToGeminiCli(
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

  for (const agent of plugin.agents) {
    const agentPath = join(outDir, "agents", `${agent.name}.md`);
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

  const manifest: Record<string, unknown> = {
    name: plugin.name,
    version: plugin.version ?? "1.0.0",
  };
  if (plugin.description) manifest.description = plugin.description;
  if (plugin.rules.length > 0) manifest.contextFileName = "GEMINI.md";

  if (plugin.mcpServers.length > 0) {
    const mcpServers: Record<string, Record<string, unknown>> = {};
    for (const server of plugin.mcpServers) {
      const out: Record<string, unknown> = {};
      if (server.command) out.command = resolveRootTokens(server.command, runtimeRoot);
      if (server.args) out.args = server.args.map((a) => resolveRootTokens(a, runtimeRoot));
      if (server.cwd) out.cwd = resolveCwdPath(server.cwd, runtimeRoot);
      if (server.env) out.env = server.env;
      if (server.url) out.httpUrl = server.url;
      if (server.headers) out.headers = server.headers;
      mcpServers[server.name] = out;
    }
    manifest.mcpServers = mcpServers;
  }

  const manifestPath = join(outDir, "gemini-extension.json");
  writeJsonFile(manifestPath, manifest);
  filesWritten.push(manifestPath);

  if (plugin.rules.length > 0) {
    const body = plugin.rules.map((r) => `## ${r.name}\n\n${r.content.trim()}`).join("\n\n");
    const geminiMd = join(outDir, "GEMINI.md");
    writeTextFile(geminiMd, `${body}\n`);
    filesWritten.push(geminiMd);
  }

  if (!options.skipHooks && plugin.hooks.length > 0) {
    const hooksByEvent: Record<string, Array<Record<string, unknown>>> = {};
    for (const hook of plugin.hooks) {
      const mapped = toGeminiEvent(hook.event);
      const list = hooksByEvent[mapped.eventName] ?? [];
      const command =
        plugin.sourceHarness === "gemini-cli"
          ? resolveRootTokens(hook.command, runtimeRoot)
          : `${litemcpBin} hook --from gemini-cli --to ${plugin.sourceHarness} --event ${hook.event} --plugin-root ${JSON.stringify(runtimeRoot)}${hook.commandMatcher ? ` --match-command ${JSON.stringify(hook.commandMatcher)}` : ""}${hook.failClosed ? " --fail-closed" : ""} -- ${hook.command}`;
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

  filesWritten.push(...writeSkillsDirectory(plugin.skills, outDir));

  return {
    pluginName: plugin.name,
    target: "gemini-cli",
    outDir,
    filesWritten,
    warnings,
  };
}
