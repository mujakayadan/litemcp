import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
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
} from "../types.ts";
import {
  asString,
  asStringArray,
  asStringRecord,
  copyPluginRuntime,
  ensureDir,
  inferFirstLineDescription,
  readJsonObject,
  readSkillsDirectory,
  resolveLitemcpBinParts,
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
    existsSync(join(dir, ".github", "agents")) ||
    existsSync(join(dir, ".github", "hooks"))
  );
}

function mapCopilotHookEvent(eventName: string): CanonicalHookEvent | undefined {
  switch (eventName) {
    case "sessionStart":
      return "sessionStart";
    case "userPromptSubmitted":
    case "onUserPromptTransformed":
      return "beforePrompt";
    case "preToolUse":
    case "onPreToolUse":
      return "preToolUse";
    case "postToolUse":
    case "onPostToolUse":
      return "postToolUse";
    case "sessionEnd":
    case "onSessionEnd":
      return "stop";
    default:
      return undefined;
  }
}

function toCopilotHookEvent(event: CanonicalHookEvent): string {
  switch (event) {
    case "sessionStart":
      return "sessionStart";
    case "beforePrompt":
      return "userPromptSubmitted";
    case "beforeShell":
    case "beforeMcp":
    case "preToolUse":
      return "preToolUse";
    case "afterShell":
    case "afterMcp":
    case "afterFileEdit":
    case "postToolUse":
      return "postToolUse";
    case "stop":
      return "sessionEnd";
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function buildCopilotHookCommand(
  plugin: CanonicalPlugin,
  hook: CanonicalHookEntry,
  runtimeRoot: string,
  litemcpBin: string | string[] | undefined,
): string {
  if (plugin.sourceHarness === "copilot") {
    return resolveRootTokens(hook.command, runtimeRoot);
  }
  const parts = [
    ...resolveLitemcpBinParts(litemcpBin).map(shellQuote),
    "hook",
    "--from",
    "copilot",
    "--to",
    plugin.sourceHarness,
    "--event",
    hook.event,
    "--plugin-root",
    shellQuote(runtimeRoot),
  ];
  if (plugin.mcpServers.length > 0 && (hook.event === "beforeMcp" || hook.event === "afterMcp")) {
    parts.push("--mcp-servers", shellQuote(plugin.mcpServers.map((s) => s.name).join(",")));
  }
  if (hook.commandMatcher) {
    parts.push("--match-command-b64", Buffer.from(hook.commandMatcher, "utf8").toString("base64"));
  }
  if (hook.failClosed) parts.push("--fail-closed");
  parts.push("--cmd-b64", Buffer.from(hook.command, "utf8").toString("base64"));
  return parts.join(" ");
}

function readCopilotHooks(hooksDir: string): CanonicalHookEntry[] {
  if (!existsSync(hooksDir)) return [];
  const entries: CanonicalHookEntry[] = [];
  for (const entry of readdirSync(hooksDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const doc = readJsonObject(join(hooksDir, entry.name));
    if (doc.disableAllHooks === true) continue;
    const rawHooks = doc.hooks;
    if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) continue;
    for (const [eventName, rawList] of Object.entries(rawHooks as Record<string, unknown>)) {
      const event = mapCopilotHookEvent(eventName);
      if (!event || !Array.isArray(rawList)) continue;
      for (const item of rawList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const handler = item as Record<string, unknown>;
        const command = asString(handler.command);
        if (!command) continue;
        entries.push({
          event,
          command,
          timeoutSec: typeof handler.timeoutSec === "number" ? handler.timeoutSec : undefined,
        });
      }
    }
  }
  return entries;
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
    hooks: readCopilotHooks(join(sourceDir, ".github", "hooks")),
    rules,
    skills: readSkillsDirectory(join(sourceDir, ".github", "skills")),
    agents: readCopilotAgents(join(sourceDir, ".github", "agents")),
  };
}

/** Compile a canonical plugin into GitHub Copilot `.github/` + `.vscode/mcp.json` files. */
export function compileToCopilot(plugin: CanonicalPlugin, options: CompileOptions): CompileResult {
  const outDir = resolve(options.outDir);
  const runtimeMode = options.runtime ?? "reference";
  const runtimeRoot = runtimeMode === "copy" ? outDir : plugin.sourceDir;
  const filesWritten: string[] = [];
  const warnings: DiagnosticWarning[] = [];
  ensureDir(outDir);

  if (runtimeMode === "copy" && plugin.sourceDir !== outDir) {
    filesWritten.push(...copyPluginRuntime(plugin.sourceDir, outDir));
  }

  if (plugin.hooks.length > 0 && !options.skipHooks) {
    const hooks: Record<string, Array<Record<string, unknown>>> = {};
    for (const hook of plugin.hooks) {
      const eventName = toCopilotHookEvent(hook.event);
      const handler: Record<string, unknown> = {
        type: "command",
        command: buildCopilotHookCommand(plugin, hook, runtimeRoot, options.litemcpBin),
      };
      if (hook.timeoutSec !== undefined) handler.timeoutSec = hook.timeoutSec;
      if (!hooks[eventName]) hooks[eventName] = [];
      hooks[eventName]?.push(handler);
    }
    const hooksPath = join(outDir, ".github", "hooks", "hooks.json");
    writeJsonFile(hooksPath, { version: 1, hooks });
    filesWritten.push(hooksPath);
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
