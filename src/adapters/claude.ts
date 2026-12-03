import { join, resolve } from "node:path";
import { serializeFrontmatter } from "../frontmatter.ts";
import type {
  CanonicalHookEvent,
  CanonicalPlugin,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
} from "../types.ts";
import {
  copyPluginRuntime,
  ensureDir,
  mapToolsToClaude,
  resolveRootTokens,
  writeJsonFile,
  writeSkillsDirectory,
  writeTextFile,
} from "./shared.ts";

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
