import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveRootTokens, writeJsonFile } from "../adapters/shared.ts";
import type { DispatchManifest, DispatchTarget } from "../runtime/dispatch.ts";
import type { CanonicalHookEvent, HarnessId } from "../types.ts";
import { BUILTIN_HOOK_CATALOG, isBuiltinHookId } from "./builtins.ts";
import type { BuiltinHookId, StandaloneHookSpec, StandaloneHooksConfig } from "./types.ts";

export const DEFAULT_HOOKS_CONFIG_FILES = ["litemcp.hooks.json", ".litemcp/hooks.json"] as const;

const VALID_HARNESSES = new Set<HarnessId>([
  "canonical",
  "cursor",
  "antigravity",
  "claude-code",
  "codex",
  "gemini-cli",
  "opencode",
  "copilot",
]);

const VALID_EVENTS = new Set<CanonicalHookEvent>([
  "sessionStart",
  "beforePrompt",
  "beforeShell",
  "beforeMcp",
  "afterShell",
  "afterMcp",
  "afterFileEdit",
  "preToolUse",
  "postToolUse",
  "stop",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateHarnesses(raw: unknown, context: string): HarnessId[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${context}: "harnesses" must be an array of harness IDs.`);
  }
  const harnesses: HarnessId[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_HARNESSES.has(item as HarnessId)) {
      throw new Error(`${context}: invalid harness "${String(item)}".`);
    }
    if (!harnesses.includes(item as HarnessId)) {
      harnesses.push(item as HarnessId);
    }
  }
  return harnesses;
}

function validateEvents(raw: unknown, context: string): CanonicalHookEvent[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${context}: "events" must be a non-empty array of canonical hook events.`);
  }
  const events: CanonicalHookEvent[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_EVENTS.has(item as CanonicalHookEvent)) {
      throw new Error(`${context}: invalid canonical hook event "${String(item)}".`);
    }
    if (!events.includes(item as CanonicalHookEvent)) {
      events.push(item as CanonicalHookEvent);
    }
  }
  return events;
}

function validateRegex(pattern: unknown, field: string, context: string): string {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error(`${context}: "${field}" must be a non-empty regex string.`);
  }
  try {
    new RegExp(pattern);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${context}: invalid regex in "${field}" (${detail}).`);
  }
  return pattern;
}

function parseHookSpec(raw: unknown, index: number, seenIds: Set<string>): StandaloneHookSpec {
  const ctx = `hooks[${index}]`;
  if (!isPlainObject(raw)) {
    throw new Error(`${ctx}: expected an object.`);
  }

  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`${ctx}: "id" must be a non-empty string.`);
  }
  const id = raw.id.trim();
  if (seenIds.has(id)) {
    throw new Error(`${ctx}: duplicate hook id "${id}".`);
  }
  seenIds.add(id);

  const hasBuiltin = raw.builtin !== undefined;
  const hasCommand = raw.command !== undefined;
  if (hasBuiltin === hasCommand) {
    throw new Error(`${ctx} ("${id}"): must specify exactly one of "builtin" or "command".`);
  }

  let builtin: BuiltinHookId | undefined;
  let command: string | undefined;
  if (hasBuiltin) {
    if (typeof raw.builtin !== "string" || !isBuiltinHookId(raw.builtin)) {
      throw new Error(`${ctx} ("${id}"): unknown builtin hook "${String(raw.builtin)}".`);
    }
    builtin = raw.builtin;
  } else {
    if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
      throw new Error(`${ctx} ("${id}"): "command" must be a non-empty string.`);
    }
    command = raw.command.trim();
  }

  let enabled: boolean | undefined;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw new Error(`${ctx} ("${id}"): "enabled" must be a boolean.`);
    }
    enabled = raw.enabled;
  }

  let events: CanonicalHookEvent[] | undefined;
  if (raw.events !== undefined) {
    events = validateEvents(raw.events, `${ctx} ("${id}")`);
  } else if (command !== undefined) {
    throw new Error(`${ctx} ("${id}"): custom "command" hooks must declare non-empty "events".`);
  }

  let matchCommand: string | undefined;
  if (raw.matchCommand !== undefined) {
    matchCommand = validateRegex(raw.matchCommand, "matchCommand", `${ctx} ("${id}")`);
  }

  let matchTool: string | undefined;
  if (raw.matchTool !== undefined) {
    matchTool = validateRegex(raw.matchTool, "matchTool", `${ctx} ("${id}")`);
  }

  let failClosed: boolean | undefined;
  if (raw.failClosed !== undefined) {
    if (typeof raw.failClosed !== "boolean") {
      throw new Error(`${ctx} ("${id}"): "failClosed" must be a boolean.`);
    }
    failClosed = raw.failClosed;
  }

  let timeoutSec: number | undefined;
  if (raw.timeoutSec !== undefined) {
    if (
      typeof raw.timeoutSec !== "number" ||
      !Number.isFinite(raw.timeoutSec) ||
      raw.timeoutSec <= 0
    ) {
      throw new Error(`${ctx} ("${id}"): "timeoutSec" must be a positive number.`);
    }
    timeoutSec = raw.timeoutSec;
  }

  let config: Record<string, unknown> | undefined;
  if (raw.config !== undefined) {
    if (!isPlainObject(raw.config)) {
      throw new Error(`${ctx} ("${id}"): "config" must be a JSON object.`);
    }
    config = raw.config;
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      throw new Error(`${ctx} ("${id}"): "description" must be a string.`);
    }
    description = raw.description;
  }

  return {
    id,
    ...(enabled !== undefined ? { enabled } : {}),
    ...(events !== undefined ? { events } : {}),
    ...(builtin !== undefined ? { builtin } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(matchCommand !== undefined ? { matchCommand } : {}),
    ...(matchTool !== undefined ? { matchTool } : {}),
    ...(failClosed !== undefined ? { failClosed } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    ...(config !== undefined ? { config } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/** Locate the standalone hooks config file in a repository. */
export function resolveHooksConfigPath(repoDir: string, explicitPath?: string): string | undefined {
  const resolvedRepo = resolve(repoDir);
  if (explicitPath) {
    const candidate = resolve(resolvedRepo, explicitPath);
    return existsSync(candidate) ? candidate : undefined;
  }
  for (const rel of DEFAULT_HOOKS_CONFIG_FILES) {
    const candidate = join(resolvedRepo, rel);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Read and strictly validate a standalone hooks config JSON file. */
export function readStandaloneHooksConfig(configPath: string): StandaloneHooksConfig {
  const resolvedPath = resolve(configPath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`Hooks config not found: ${resolvedPath}`);
  }
  const rawText = readFileSync(resolvedPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${resolvedPath}: ${detail}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Hooks config in ${resolvedPath} must be a JSON object.`);
  }
  if (parsed.version !== 1) {
    throw new Error(`Hooks config in ${resolvedPath} must declare "version": 1.`);
  }

  const harnesses =
    parsed.harnesses !== undefined ? validateHarnesses(parsed.harnesses, resolvedPath) : undefined;

  if (!Array.isArray(parsed.hooks)) {
    throw new Error(`Hooks config in ${resolvedPath} must declare a "hooks" array.`);
  }

  const seenIds = new Set<string>();
  const hooks = parsed.hooks.map((entry, idx) => parseHookSpec(entry, idx, seenIds));

  return {
    version: 1,
    ...(harnesses !== undefined ? { harnesses } : {}),
    hooks,
  };
}

/** Build a starter standalone hooks configuration with core safety guards enabled. */
export function createDefaultHooksConfig(harnesses?: HarnessId[]): StandaloneHooksConfig {
  const validatedHarnesses =
    harnesses !== undefined ? validateHarnesses(harnesses, "createDefaultHooksConfig") : undefined;

  const hooks: StandaloneHookSpec[] = [
    {
      id: "block-no-verify",
      enabled: true,
      builtin: "block-no-verify",
      description: BUILTIN_HOOK_CATALOG["block-no-verify"].description,
    },
    {
      id: "shell-denylist",
      enabled: true,
      builtin: "shell-denylist",
      description: BUILTIN_HOOK_CATALOG["shell-denylist"].description,
    },
    {
      id: "protected-paths",
      enabled: true,
      builtin: "protected-paths",
      description: BUILTIN_HOOK_CATALOG["protected-paths"].description,
    },
    {
      id: "secret-pattern-guard",
      enabled: true,
      builtin: "secret-pattern-guard",
      description: BUILTIN_HOOK_CATALOG["secret-pattern-guard"].description,
    },
    {
      id: "prek-on-edit",
      enabled: false,
      builtin: "prek-on-edit",
      description: BUILTIN_HOOK_CATALOG["prek-on-edit"].description,
    },
  ];

  return {
    version: 1,
    ...(validatedHarnesses && validatedHarnesses.length > 0
      ? { harnesses: validatedHarnesses }
      : {}),
    hooks,
  };
}

export interface InitStandaloneHooksConfigOptions {
  path?: string | undefined;
  force?: boolean | undefined;
  harnesses?: HarnessId[] | undefined;
}

export interface InitStandaloneHooksConfigResult {
  path: string;
  created: boolean;
  config: StandaloneHooksConfig;
}

/** Create a starter standalone hooks config file in a repository. */
export function initStandaloneHooksConfig(
  repoDir: string,
  options: InitStandaloneHooksConfigOptions = {},
): InitStandaloneHooksConfigResult {
  const resolvedRepo = resolve(repoDir);
  const targetPath = options.path
    ? resolve(resolvedRepo, options.path)
    : join(resolvedRepo, DEFAULT_HOOKS_CONFIG_FILES[0]);

  if (existsSync(targetPath) && !options.force) {
    throw new Error(`Hooks config already exists at ${targetPath}. Pass --force to overwrite.`);
  }

  const config = createDefaultHooksConfig(options.harnesses);
  writeJsonFile(targetPath, config);
  return {
    path: targetPath,
    created: true,
    config,
  };
}

/** Resolve the effective canonical events for a standalone hook spec. */
export function resolveHookEvents(hook: StandaloneHookSpec): CanonicalHookEvent[] {
  if (hook.events && hook.events.length > 0) {
    return [...hook.events];
  }
  if (hook.builtin) {
    return [...BUILTIN_HOOK_CATALOG[hook.builtin].defaultEvents];
  }
  return [];
}

function hasShellMeta(command: string): boolean {
  return /["'`$&|;<>()]/.test(command);
}

function splitCommand(command: string): string[] {
  if (hasShellMeta(command)) return [command];
  return command.trim().split(/\s+/).filter(Boolean);
}

/** Compile a standalone hooks configuration into a per-harness DispatchManifest. */
export function compileStandaloneManifest(
  config: StandaloneHooksConfig,
  repoDir: string,
  fromHarness: HarnessId,
): DispatchManifest {
  const resolvedRepo = resolve(repoDir);
  const targets: DispatchTarget[] = [];

  for (const hook of config.hooks) {
    if (hook.enabled === false) continue;
    const events = resolveHookEvents(hook);
    for (const event of events) {
      if (hook.builtin) {
        const meta = BUILTIN_HOOK_CATALOG[hook.builtin];
        const failClosed = hook.failClosed ?? meta.failClosedByDefault;
        targets.push({
          id: hook.id,
          pluginName: "litemcp-hooks",
          from: fromHarness,
          to: "canonical",
          event,
          pluginRoot: resolvedRepo,
          builtin: hook.builtin,
          ...(hook.config ? { builtinConfig: hook.config } : {}),
          ...(hook.matchCommand ? { commandMatcher: hook.matchCommand } : {}),
          ...(hook.matchTool ? { toolMatcher: hook.matchTool } : {}),
          failClosed,
          ...(hook.timeoutSec !== undefined
            ? { timeoutMs: Math.round(hook.timeoutSec * 1000) }
            : {}),
        });
      } else if (hook.command) {
        const resolvedCmd = resolveRootTokens(hook.command, resolvedRepo);
        targets.push({
          id: hook.id,
          pluginName: "litemcp-hooks",
          from: fromHarness,
          to: "canonical",
          event,
          pluginRoot: resolvedRepo,
          command: splitCommand(resolvedCmd),
          ...(hook.matchCommand ? { commandMatcher: hook.matchCommand } : {}),
          ...(hook.matchTool ? { toolMatcher: hook.matchTool } : {}),
          ...(hook.failClosed !== undefined ? { failClosed: hook.failClosed } : {}),
          ...(hook.timeoutSec !== undefined
            ? { timeoutMs: Math.round(hook.timeoutSec * 1000) }
            : {}),
        });
      }
    }
  }

  return {
    version: 1,
    from: fromHarness,
    targets,
  };
}
