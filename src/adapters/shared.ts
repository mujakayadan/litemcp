import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "../frontmatter.ts";
import type {
  AuthorInfo,
  CanonicalMcpServer,
  CanonicalSkill,
  DiagnosticWarning,
  McpVariable,
  RepositoryInfo,
} from "../types.ts";

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

export function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === "string");
  return out.length > 0 ? out : undefined;
}

export function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseAuthor(value: unknown): AuthorInfo | undefined {
  if (typeof value === "string" && value.trim()) return { name: value.trim() };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const name = asString(rec.name);
    if (name) return { name, url: asString(rec.url) };
  }
  return undefined;
}

export function parseRepository(value: unknown): RepositoryInfo | undefined {
  if (typeof value === "string" && value.trim()) return { url: value.trim() };
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const url = asString(rec.url);
    if (url) return { type: asString(rec.type), url };
  }
  return undefined;
}

export function parseMcpServersMap(mcpPath: string): CanonicalMcpServer[] {
  if (!existsSync(mcpPath)) return [];
  const doc = readJsonObject(mcpPath);
  const rawServers = doc.mcpServers;
  if (!rawServers || typeof rawServers !== "object" || Array.isArray(rawServers)) return [];

  const servers: CanonicalMcpServer[] = [];
  for (const [name, raw] of Object.entries(rawServers)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const spec = raw as Record<string, unknown>;
    const rawVars = Array.isArray(spec.variables) ? spec.variables : undefined;
    const variables: McpVariable[] | undefined = rawVars
      ? rawVars
          .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object"))
          .map((v) => ({
            name: asString(v.name) ?? "",
            title: asString(v.title) ?? "",
            description: asString(v.description),
          }))
          .filter((v) => v.name !== "")
      : undefined;

    servers.push({
      name,
      command: asString(spec.command),
      args: asStringArray(spec.args),
      env: asStringRecord(spec.env),
      cwd: asString(spec.cwd),
      url: asString(spec.url) ?? asString(spec.serverUrl),
      headers: asStringRecord(spec.headers),
      disabled: asBoolean(spec.disabled),
      variables: variables && variables.length > 0 ? variables : undefined,
    });
  }
  return servers;
}

/** Convert slash-command or prompt markdown files (`commands/*.md`, `prompts/*.md`) into skills. */
export function readCommandMarkdownSkills(commandsDir: string): CanonicalSkill[] {
  if (!existsSync(commandsDir)) return [];
  const skills: CanonicalSkill[] = [];
  for (const entry of readdirSync(commandsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const filePath = join(commandsDir, entry.name);
    const parsed = parseFrontmatter(readFileSync(filePath, "utf8"));
    const name = entry.name.replace(/\.md$/, "");
    const body = parsed.body
      .replace(/\$ARGUMENTS|\$\d+|\{\{args\}\}/g, "what the user asked for")
      .trimStart();
    const description = asString(parsed.data.description) ?? inferFirstLineDescription(body, name);
    skills.push({
      name,
      description,
      content: body,
      dirPath: commandsDir,
      extraDirs: [],
    });
  }
  return skills;
}

export function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}

export function writeJsonFile(filePath: string, data: unknown): void {
  ensureDir(resolve(filePath, ".."));
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

export function writeTextFile(filePath: string, content: string): void {
  ensureDir(resolve(filePath, ".."));
  writeFileSync(filePath, content, "utf8");
}

export function readJsonObject(filePath: string): Record<string, unknown> {
  const raw = readFileSync(filePath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

/** Expand simple single-level brace globs such as `src/*.{ts,tsx}` into individual patterns. */
export function expandGlobBraces(pattern: string): string[] {
  const match = pattern.match(/^(.*)\{([^}]+)\}(.*)$/);
  if (!match) return [pattern];
  const prefix = match[1] ?? "";
  const options = (match[2] ?? "").split(",").map((s) => s.trim());
  const suffix = match[3] ?? "";
  return options.flatMap((opt) => expandGlobBraces(`${prefix}${opt}${suffix}`));
}

/** Normalize glob patterns for Antigravity, which matches against full paths. */
export function normalizeAntigravityGlobs(globs: string[]): string {
  const expanded = globs
    .flatMap((g) => expandGlobBraces(g.trim()))
    .filter(Boolean)
    .map((g) => {
      if (g.startsWith("**/") || g.startsWith("/") || g.startsWith("*")) return g;
      return `**/${g}`;
    });
  return [...new Set(expanded)].join(", ");
}

export function toReadableTitle(varName: string): string {
  return varName
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

export function resolveRootTokens(value: string, pluginRoot: string): string {
  return value.replace(
    /\$\{(?:CURSOR_PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}(?:[\\/]([^\s"']*))?/g,
    (_match, rel: string | undefined) => (rel ? join(pluginRoot, rel) : pluginRoot),
  );
}

export function resolveCwdPath(rawCwd: string, pluginRoot: string): string {
  const substituted = resolveRootTokens(rawCwd, pluginRoot);
  if (isAbsolute(substituted)) return substituted;
  return resolve(pluginRoot, substituted);
}

const DEFAULT_ANTIGRAVITY_TOOLS = [
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
  "manage_task",
  "search_web",
];

const READONLY_ANTIGRAVITY_TOOLS = ["read_file", "search_web"];

const TOOL_TO_ANTIGRAVITY: Record<string, string[]> = {
  read: ["read_file"],
  glob: ["read_file"],
  grep: ["read_file"],
  read_file: ["read_file"],
  edit: ["edit_file"],
  multiedit: ["edit_file"],
  edit_file: ["edit_file"],
  write: ["write_file"],
  write_file: ["write_file"],
  bash: ["run_command", "manage_task"],
  run_command: ["run_command", "manage_task"],
  manage_task: ["manage_task"],
  websearch: ["search_web"],
  webfetch: ["search_web"],
  search_web: ["search_web"],
};

export function mapToolsToAntigravity(
  tools: string[] | undefined,
  readonly: boolean | undefined,
  warnings: DiagnosticWarning[],
  agentName: string,
): string[] {
  if (readonly) return [...READONLY_ANTIGRAVITY_TOOLS];
  if (!tools || tools.length === 0) return [...DEFAULT_ANTIGRAVITY_TOOLS];

  const mapped: string[] = [];
  for (const tool of tools) {
    const key = tool.trim().toLowerCase();
    const target = TOOL_TO_ANTIGRAVITY[key];
    if (!target) {
      warnings.push({
        severity: "warn",
        component: `agent:${agentName}`,
        message: `Dropped unsupported tool grant "${tool}" for Antigravity.`,
      });
      continue;
    }
    for (const item of target) {
      if (!mapped.includes(item)) mapped.push(item);
    }
  }
  return mapped.length > 0 ? mapped : [...READONLY_ANTIGRAVITY_TOOLS];
}

export function mapToolsToClaude(
  tools: string[] | undefined,
  readonly: boolean | undefined,
): string[] | undefined {
  if (readonly) return ["Read", "Glob", "Grep"];
  if (!tools || tools.length === 0) return undefined;
  const mapping: Record<string, string[]> = {
    read_file: ["Read", "Glob", "Grep"],
    edit_file: ["Edit", "MultiEdit"],
    write_file: ["Write"],
    run_command: ["Bash"],
    search_web: ["WebSearch", "WebFetch"],
  };
  const out: string[] = [];
  for (const tool of tools) {
    const target = mapping[tool.trim().toLowerCase()] ?? [tool.trim()];
    for (const item of target) {
      if (!out.includes(item)) out.push(item);
    }
  }
  return out;
}

export function readSkillsDirectory(skillsRoot: string): CanonicalSkill[] {
  if (!existsSync(skillsRoot)) return [];
  const skills: CanonicalSkill[] = [];
  for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dirPath = join(skillsRoot, entry.name);
    const skillFile = join(dirPath, "SKILL.md");
    if (!existsSync(skillFile)) continue;

    const raw = readFileSync(skillFile, "utf8");
    const parsed = parseFrontmatter(raw);
    const name =
      typeof parsed.data.name === "string" && parsed.data.name.trim()
        ? parsed.data.name.trim()
        : entry.name;
    const firstParagraph =
      parsed.body
        .split(/\r?\n\r?\n/)
        .map((p) => p.replace(/^#+\s+/, "").trim())
        .find(Boolean) ?? `Skill ${name}`;
    const description =
      typeof parsed.data.description === "string" && parsed.data.description.trim()
        ? parsed.data.description.trim()
        : firstParagraph;

    const extraDirs = readdirSync(dirPath, { withFileTypes: true })
      .filter((child) => child.isDirectory())
      .map((child) => child.name);

    skills.push({
      name,
      description,
      content: parsed.body,
      dirPath,
      extraDirs,
    });
  }
  return skills;
}

export function copySkillAssets(skill: CanonicalSkill, destSkillDir: string): string[] {
  const written: string[] = [];
  for (const subDir of skill.extraDirs) {
    const src = join(skill.dirPath, subDir);
    const dst = join(destSkillDir, subDir);
    if (existsSync(src)) {
      cpSync(src, dst, { recursive: true });
      written.push(dst);
    }
  }
  return written;
}

export function writeSkillsDirectory(skills: CanonicalSkill[], outDir: string): string[] {
  const written: string[] = [];
  for (const skill of skills) {
    const skillDir = join(outDir, "skills", skill.name);
    const skillPath = join(skillDir, "SKILL.md");
    writeTextFile(
      skillPath,
      serializeFrontmatter({ name: skill.name, description: skill.description }, skill.content),
    );
    written.push(skillPath, ...copySkillAssets(skill, skillDir));
  }
  return written;
}

const SKIP_RUNTIME_ENTRIES = new Set([
  ".litemcp",
  ".cursor-plugin",
  ".claude-plugin",
  ".codex-plugin",
  "skills",
  "rules",
  "agents",
  "evals",
  ".mcp.json",
  "mcp.json",
  "mcp_config.json",
  "plugin.json",
  "hooks.json",
  "node_modules",
]);

export function copyPluginRuntime(sourceDir: string, outDir: string): string[] {
  if (!existsSync(sourceDir)) return [];
  const copied: string[] = [];
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (SKIP_RUNTIME_ENTRIES.has(entry.name)) continue;
    if (entry.name === "hooks" && entry.isDirectory()) {
      const hooksSubDir = join(sourceDir, "hooks");
      const outHooksSubDir = join(outDir, "hooks");
      ensureDir(outHooksSubDir);
      for (const hookFile of readdirSync(hooksSubDir, { withFileTypes: true })) {
        if (hookFile.name === "hooks.json") continue;
        const src = join(hooksSubDir, hookFile.name);
        const dst = join(outHooksSubDir, hookFile.name);
        cpSync(src, dst, { recursive: true });
        copied.push(dst);
      }
      continue;
    }
    const src = join(sourceDir, entry.name);
    const dst = join(outDir, entry.name);
    cpSync(src, dst, { recursive: true });
    copied.push(dst);
  }
  return copied;
}

export function inferFirstLineDescription(body: string, fallbackName: string): string {
  const line = body
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  return line || basename(fallbackName);
}

/** Normalize a CLI binary specification into `[command, ...prefixArgs]`. */
export function resolveLitemcpBinParts(litemcpBin?: string | string[] | undefined): string[] {
  if (Array.isArray(litemcpBin) && litemcpBin.length > 0) {
    return [...litemcpBin];
  }
  return [typeof litemcpBin === "string" && litemcpBin ? litemcpBin : "litemcp"];
}
