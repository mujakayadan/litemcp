import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonObject, resolveLitemcpBinParts, writeJsonFile } from "../adapters/shared.ts";
import type { DispatchTarget } from "../runtime/dispatch.ts";
import type { CanonicalHookEvent, HarnessId } from "../types.ts";
import { BUILTIN_HOOK_CATALOG } from "./builtins.ts";
import {
  compileStandaloneManifest,
  readStandaloneHooksConfig,
  resolveHookEvents,
  resolveHooksConfigPath,
} from "./config.ts";
import type { BuiltinHookId } from "./types.ts";

export const HOOK_CAPABLE_HARNESSES = [
  "claude-code",
  "cursor",
  "antigravity",
  "gemini-cli",
  "codex",
] as const;

export type HookCapableHarness = (typeof HOOK_CAPABLE_HARNESSES)[number];

const HOOK_CAPABLE_SET = new Set<string>(HOOK_CAPABLE_HARNESSES);
const ANTIGRAVITY_GROUP_KEY = "litemcp-hooks";
const ANTIGRAVITY_EDIT_TOOL_MATCHER =
  "edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file";
const DISPATCH_MANIFEST_PREFIX = ".litemcp/dispatch-";

const HARNESS_CONFIG_REL_PATH: Record<HookCapableHarness, string> = {
  "claude-code": ".claude/settings.json",
  cursor: ".cursor/hooks.json",
  antigravity: ".antigravity/hooks.json",
  "gemini-cli": ".gemini/settings.json",
  codex: ".codex/hooks.json",
};

const CANONICAL_TO_CURSOR_EVENT: Record<CanonicalHookEvent, string> = {
  sessionStart: "sessionStart",
  beforePrompt: "beforeSubmitPrompt",
  beforeShell: "beforeShellExecution",
  beforeMcp: "beforeMCPExecution",
  afterShell: "afterShellExecution",
  afterMcp: "afterMCPExecution",
  afterFileEdit: "afterFileEdit",
  preToolUse: "beforeMCPExecution",
  postToolUse: "afterMCPExecution",
  stop: "stop",
};

export function isHookCapableHarness(harness: string): harness is HookCapableHarness {
  return HOOK_CAPABLE_SET.has(harness);
}

/** Deterministically identify a hook command managed by `litemcp hooks install`. */
export function isLitemcpManagedCommand(command: string): boolean {
  const normalized = command.replace(/\\/g, "/");
  return normalized.includes("dispatch") && normalized.includes(DISPATCH_MANIFEST_PREFIX);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function resolveSelfCliPath(): string {
  const here = fileURLToPath(import.meta.url);
  const ext = here.endsWith(".js") ? ".js" : ".ts";
  return resolve(dirname(here), "..", `cli${ext}`);
}

function formatBridgePrefix(options: {
  bridgeCmd?: string | string[] | undefined;
  bridgeSelf?: boolean | undefined;
}): string[] {
  if (options.bridgeSelf) {
    return ["node", shellQuote(resolveSelfCliPath())];
  }
  const parts = resolveLitemcpBinParts(options.bridgeCmd);
  return parts.map((part) => shellQuote(part));
}

function buildDispatchCommand(
  prefix: string[],
  manifestRelPath: string,
  event?: CanonicalHookEvent,
): string {
  const parts = [...prefix, "dispatch", "--manifest", shellQuote(manifestRelPath)];
  if (event) {
    parts.push("--event", event);
  }
  return parts.join(" ");
}

function maxTimeoutSecFor(targets: DispatchTarget[]): number {
  return targets.reduce(
    (max, target) => Math.max(max, Math.ceil((target.timeoutMs ?? 10_000) / 1000)),
    10,
  );
}

function resolveTargetHarnesses(
  requested: HarnessId[] | undefined,
  configured: HarnessId[] | undefined,
): HookCapableHarness[] {
  const raw = requested ?? configured ?? [...HOOK_CAPABLE_HARNESSES];
  const out: HookCapableHarness[] = [];
  for (const harness of raw) {
    if (!isHookCapableHarness(harness)) {
      throw new Error(
        `Harness "${harness}" does not support repo-level lifecycle hooks. Supported: ${HOOK_CAPABLE_HARNESSES.join(", ")}.`,
      );
    }
    if (!out.includes(harness)) {
      out.push(harness);
    }
  }
  return out;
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
      return { eventName: "SessionEnd" };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function toAntigravityEvent(event: CanonicalHookEvent): {
  eventName: "SessionStart" | "PreInvocation" | "PreToolUse" | "PostToolUse" | "Stop";
  matcher?: string;
} {
  switch (event) {
    case "sessionStart":
      return { eventName: "SessionStart" };
    case "beforePrompt":
      return { eventName: "PreInvocation" };
    case "beforeShell":
      return { eventName: "PreToolUse", matcher: "run_command" };
    case "beforeMcp":
    case "preToolUse":
      return { eventName: "PreToolUse", matcher: "*" };
    case "afterShell":
      return { eventName: "PostToolUse", matcher: "run_command" };
    case "afterFileEdit":
      return { eventName: "PostToolUse", matcher: ANTIGRAVITY_EDIT_TOOL_MATCHER };
    case "afterMcp":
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

interface GroupedEventBucket {
  eventName: string;
  matcher?: string | undefined;
  canonicalEvents: CanonicalHookEvent[];
  targets: DispatchTarget[];
}

function groupTargetsByHarnessEvent(
  targets: DispatchTarget[],
  mapper: (event: CanonicalHookEvent) => { eventName: string; matcher?: string },
): GroupedEventBucket[] {
  const buckets = new Map<string, GroupedEventBucket>();
  for (const target of targets) {
    const mapped = mapper(target.event);
    const key = `${mapped.eventName}\0${mapped.matcher ?? ""}`;
    const existing = buckets.get(key);
    if (existing) {
      if (!existing.canonicalEvents.includes(target.event)) {
        existing.canonicalEvents.push(target.event);
      }
      existing.targets.push(target);
    } else {
      buckets.set(key, {
        eventName: mapped.eventName,
        matcher: mapped.matcher,
        canonicalEvents: [target.event],
        targets: [target],
      });
    }
  }
  return [...buckets.values()];
}

function stripLitemcpFromSettingsHooks(doc: Record<string, unknown>): {
  doc: Record<string, unknown>;
  changed: boolean;
} {
  const rawHooks = doc.hooks;
  if (!isPlainObject(rawHooks)) {
    return { doc: { ...doc }, changed: false };
  }

  let changed = false;
  const cleanedHooks: Record<string, unknown> = {};

  for (const [eventName, rawGroups] of Object.entries(rawHooks)) {
    if (!Array.isArray(rawGroups)) {
      cleanedHooks[eventName] = rawGroups;
      continue;
    }
    const nextGroups: unknown[] = [];
    for (const group of rawGroups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
        nextGroups.push(group);
        continue;
      }
      let removedFromGroup = false;
      const keptHandlers = group.hooks.filter((item) => {
        if (
          isPlainObject(item) &&
          typeof item.command === "string" &&
          isLitemcpManagedCommand(item.command)
        ) {
          removedFromGroup = true;
          changed = true;
          return false;
        }
        return true;
      });
      if (removedFromGroup && keptHandlers.length === 0) {
        continue;
      }
      nextGroups.push(removedFromGroup ? { ...group, hooks: keptHandlers } : group);
    }
    if (nextGroups.length > 0) {
      cleanedHooks[eventName] = nextGroups;
    }
  }

  const nextDoc: Record<string, unknown> = { ...doc };
  if (Object.keys(cleanedHooks).length > 0) {
    nextDoc.hooks = cleanedHooks;
  } else {
    delete nextDoc.hooks;
  }
  return { doc: nextDoc, changed };
}

function mergeSettingsHooks(
  existingDoc: Record<string, unknown>,
  targets: DispatchTarget[],
  mapper: (event: CanonicalHookEvent) => { eventName: string; matcher?: string },
  prefix: string[],
  manifestRelPath: string,
): Record<string, unknown> {
  const { doc } = stripLitemcpFromSettingsHooks(existingDoc);
  const hooksObj: Record<string, unknown> = isPlainObject(doc.hooks) ? { ...doc.hooks } : {};

  const buckets = groupTargetsByHarnessEvent(targets, mapper);
  for (const bucket of buckets) {
    const existingList = Array.isArray(hooksObj[bucket.eventName])
      ? [...(hooksObj[bucket.eventName] as unknown[])]
      : [];
    const singleEvent = bucket.canonicalEvents.length === 1 ? bucket.canonicalEvents[0] : undefined;
    const command = buildDispatchCommand(prefix, manifestRelPath, singleEvent);
    const handler: Record<string, unknown> = {
      type: "command",
      command,
      timeout: maxTimeoutSecFor(bucket.targets),
    };
    existingList.push({
      ...(bucket.matcher !== undefined ? { matcher: bucket.matcher } : {}),
      hooks: [handler],
    });
    hooksObj[bucket.eventName] = existingList;
  }

  if (Object.keys(hooksObj).length > 0) {
    doc.hooks = hooksObj;
  } else {
    delete doc.hooks;
  }
  return doc;
}

function stripLitemcpFromCursorStyleHooks(doc: Record<string, unknown>): {
  doc: Record<string, unknown>;
  changed: boolean;
} {
  const rawHooks = doc.hooks;
  if (!isPlainObject(rawHooks)) {
    return { doc: { ...doc }, changed: false };
  }

  let changed = false;
  const cleanedHooks: Record<string, unknown> = {};

  for (const [eventName, rawEntries] of Object.entries(rawHooks)) {
    if (!Array.isArray(rawEntries)) {
      cleanedHooks[eventName] = rawEntries;
      continue;
    }
    const kept = rawEntries.filter((item) => {
      if (
        isPlainObject(item) &&
        typeof item.command === "string" &&
        isLitemcpManagedCommand(item.command)
      ) {
        changed = true;
        return false;
      }
      return true;
    });
    if (kept.length > 0) {
      cleanedHooks[eventName] = kept;
    }
  }

  return {
    doc: {
      ...doc,
      hooks: cleanedHooks,
    },
    changed,
  };
}

function mergeCursorStyleHooks(
  existingDoc: Record<string, unknown>,
  targets: DispatchTarget[],
  prefix: string[],
  manifestRelPath: string,
): Record<string, unknown> {
  const { doc } = stripLitemcpFromCursorStyleHooks(existingDoc);
  const hooksObj: Record<string, unknown> = isPlainObject(doc.hooks) ? { ...doc.hooks } : {};

  const buckets = groupTargetsByHarnessEvent(targets, (event) => ({
    eventName: CANONICAL_TO_CURSOR_EVENT[event],
  }));

  for (const bucket of buckets) {
    const existingList = Array.isArray(hooksObj[bucket.eventName])
      ? [...(hooksObj[bucket.eventName] as unknown[])]
      : [];
    const singleEvent = bucket.canonicalEvents.length === 1 ? bucket.canonicalEvents[0] : undefined;
    const command = buildDispatchCommand(prefix, manifestRelPath, singleEvent);
    const hasFailClosed = bucket.targets.some((t) => t.failClosed === true);
    existingList.push({
      command,
      timeout: maxTimeoutSecFor(bucket.targets),
      ...(hasFailClosed ? { failClosed: true } : {}),
    });
    hooksObj[bucket.eventName] = existingList;
  }

  return {
    version: typeof doc.version === "number" ? doc.version : 1,
    ...doc,
    hooks: hooksObj,
  };
}

function stripLitemcpFromAntigravityHooks(doc: Record<string, unknown>): {
  doc: Record<string, unknown>;
  changed: boolean;
} {
  const nextDoc: Record<string, unknown> = { ...doc };
  if (ANTIGRAVITY_GROUP_KEY in nextDoc) {
    delete nextDoc[ANTIGRAVITY_GROUP_KEY];
    return { doc: nextDoc, changed: true };
  }
  return { doc: nextDoc, changed: false };
}

function mergeAntigravityHooks(
  existingDoc: Record<string, unknown>,
  targets: DispatchTarget[],
  prefix: string[],
  manifestRelPath: string,
): Record<string, unknown> {
  const { doc } = stripLitemcpFromAntigravityHooks(existingDoc);
  if (targets.length === 0) {
    return doc;
  }

  const group: Record<string, unknown> = {};
  const sessionStart: Array<Record<string, unknown>> = [];
  const preInvocation: Array<Record<string, unknown>> = [];
  const stop: Array<Record<string, unknown>> = [];
  const preToolUse: Array<Record<string, unknown>> = [];
  const postToolUse: Array<Record<string, unknown>> = [];

  const buckets = groupTargetsByHarnessEvent(targets, toAntigravityEvent);
  for (const bucket of buckets) {
    const singleEvent = bucket.canonicalEvents.length === 1 ? bucket.canonicalEvents[0] : undefined;
    const handler: Record<string, unknown> = {
      type: "command",
      command: buildDispatchCommand(prefix, manifestRelPath, singleEvent),
      timeout: maxTimeoutSecFor(bucket.targets),
    };

    switch (bucket.eventName) {
      case "SessionStart":
        sessionStart.push(handler);
        break;
      case "PreInvocation":
        preInvocation.push(handler);
        break;
      case "Stop":
        stop.push(handler);
        break;
      case "PreToolUse":
        preToolUse.push({
          matcher: bucket.matcher ?? "*",
          hooks: [handler],
        });
        break;
      case "PostToolUse":
        postToolUse.push({
          matcher: bucket.matcher ?? "*",
          hooks: [handler],
        });
        break;
      default:
        break;
    }
  }

  if (sessionStart.length > 0) group.SessionStart = sessionStart;
  if (preInvocation.length > 0) group.PreInvocation = preInvocation;
  if (preToolUse.length > 0) group.PreToolUse = preToolUse;
  if (postToolUse.length > 0) group.PostToolUse = postToolUse;
  if (stop.length > 0) group.Stop = stop;

  if (Object.keys(group).length > 0) {
    doc[ANTIGRAVITY_GROUP_KEY] = group;
  }
  return doc;
}

function hasLitemcpHooksInstalled(harness: HookCapableHarness, configPath: string): boolean {
  if (!existsSync(configPath)) return false;
  try {
    const doc = readJsonObject(configPath);
    switch (harness) {
      case "claude-code":
      case "gemini-cli":
        return stripLitemcpFromSettingsHooks(doc).changed;
      case "cursor":
      case "codex":
        return stripLitemcpFromCursorStyleHooks(doc).changed;
      case "antigravity":
        return stripLitemcpFromAntigravityHooks(doc).changed;
      default: {
        const exhaustive: never = harness;
        return exhaustive;
      }
    }
  } catch {
    return false;
  }
}

export interface InstallRepoHooksOptions {
  configPath?: string | undefined;
  harnesses?: HarnessId[] | undefined;
  bridgeCmd?: string | string[] | undefined;
  bridgeSelf?: boolean | undefined;
  dryRun?: boolean | undefined;
}

export interface HarnessInstallEntry {
  harness: HookCapableHarness;
  configFile: string;
  manifestFile: string;
  events: CanonicalHookEvent[];
  hookCount: number;
  written: boolean;
}

export interface InstallRepoHooksResult {
  repoDir: string;
  configPath: string;
  dryRun: boolean;
  harnesses: HarnessInstallEntry[];
  filesWritten: string[];
}

/** Compile and install standalone repo hooks into selected harness configuration files. */
export function installRepoHooks(
  repoDir: string,
  options: InstallRepoHooksOptions = {},
): InstallRepoHooksResult {
  const resolvedRepo = resolve(repoDir);
  const configPath = resolveHooksConfigPath(resolvedRepo, options.configPath);
  if (!configPath) {
    throw new Error(
      options.configPath
        ? `Hooks config not found: ${resolve(resolvedRepo, options.configPath)}`
        : `No hooks config found in ${resolvedRepo}. Run "litemcp hooks init" first.`,
    );
  }

  const config = readStandaloneHooksConfig(configPath);
  const harnesses = resolveTargetHarnesses(options.harnesses, config.harnesses);
  const prefix = formatBridgePrefix({
    bridgeCmd: options.bridgeCmd,
    bridgeSelf: options.bridgeSelf,
  });
  const dryRun = options.dryRun === true;
  const entries: HarnessInstallEntry[] = [];
  const filesWritten: string[] = [];

  for (const harness of harnesses) {
    const manifestRelPath = `${DISPATCH_MANIFEST_PREFIX}${harness}.json`;
    const manifestAbsPath = join(resolvedRepo, ".litemcp", `dispatch-${harness}.json`);
    const configAbsPath = join(resolvedRepo, HARNESS_CONFIG_REL_PATH[harness]);
    const manifest = compileStandaloneManifest(config, resolvedRepo, harness);

    const existingDoc = existsSync(configAbsPath) ? readJsonObject(configAbsPath) : {};
    let nextDoc: Record<string, unknown>;
    switch (harness) {
      case "claude-code":
        nextDoc = mergeSettingsHooks(
          existingDoc,
          manifest.targets,
          toClaudeEvent,
          prefix,
          manifestRelPath,
        );
        break;
      case "gemini-cli":
        nextDoc = mergeSettingsHooks(
          existingDoc,
          manifest.targets,
          toGeminiEvent,
          prefix,
          manifestRelPath,
        );
        break;
      case "cursor":
      case "codex":
        nextDoc = mergeCursorStyleHooks(existingDoc, manifest.targets, prefix, manifestRelPath);
        break;
      case "antigravity":
        nextDoc = mergeAntigravityHooks(existingDoc, manifest.targets, prefix, manifestRelPath);
        break;
      default: {
        const exhaustive: never = harness;
        throw new Error(`Unsupported harness: ${String(exhaustive)}`);
      }
    }

    if (!dryRun) {
      writeJsonFile(manifestAbsPath, manifest);
      writeJsonFile(configAbsPath, nextDoc);
      filesWritten.push(manifestAbsPath, configAbsPath);
    }

    const events = [...new Set(manifest.targets.map((t) => t.event))];
    entries.push({
      harness,
      configFile: configAbsPath,
      manifestFile: manifestAbsPath,
      events,
      hookCount: manifest.targets.length,
      written: !dryRun,
    });
  }

  return {
    repoDir: resolvedRepo,
    configPath,
    dryRun,
    harnesses: entries,
    filesWritten,
  };
}

export interface UninstallRepoHooksOptions {
  harnesses?: HarnessId[] | undefined;
  dryRun?: boolean | undefined;
}

export interface UninstallRepoHooksResult {
  repoDir: string;
  dryRun: boolean;
  harnesses: HookCapableHarness[];
  filesModified: string[];
  filesRemoved: string[];
}

/** Remove only litemcp-managed hook entries and compiled dispatch manifests from a repository. */
export function uninstallRepoHooks(
  repoDir: string,
  options: UninstallRepoHooksOptions = {},
): UninstallRepoHooksResult {
  const resolvedRepo = resolve(repoDir);
  const harnesses = resolveTargetHarnesses(options.harnesses, undefined);
  const dryRun = options.dryRun === true;
  const filesModified: string[] = [];
  const filesRemoved: string[] = [];

  for (const harness of harnesses) {
    const configAbsPath = join(resolvedRepo, HARNESS_CONFIG_REL_PATH[harness]);
    if (existsSync(configAbsPath)) {
      const existingDoc = readJsonObject(configAbsPath);
      let cleaned: { doc: Record<string, unknown>; changed: boolean };
      switch (harness) {
        case "claude-code":
        case "gemini-cli":
          cleaned = stripLitemcpFromSettingsHooks(existingDoc);
          break;
        case "cursor":
        case "codex":
          cleaned = stripLitemcpFromCursorStyleHooks(existingDoc);
          break;
        case "antigravity":
          cleaned = stripLitemcpFromAntigravityHooks(existingDoc);
          break;
        default: {
          const exhaustive: never = harness;
          throw new Error(`Unsupported harness: ${String(exhaustive)}`);
        }
      }
      if (cleaned.changed) {
        if (!dryRun) {
          writeJsonFile(configAbsPath, cleaned.doc);
        }
        filesModified.push(configAbsPath);
      }
    }

    const manifestAbsPath = join(resolvedRepo, ".litemcp", `dispatch-${harness}.json`);
    if (existsSync(manifestAbsPath)) {
      if (!dryRun) {
        rmSync(manifestAbsPath, { force: true });
      }
      filesRemoved.push(manifestAbsPath);
    }
  }

  return {
    repoDir: resolvedRepo,
    dryRun,
    harnesses,
    filesModified,
    filesRemoved,
  };
}

export interface ListRepoHooksEntry {
  id: string;
  enabled: boolean;
  kind: "builtin" | "command";
  builtin?: BuiltinHookId | undefined;
  command?: string | undefined;
  events: CanonicalHookEvent[];
  failClosed: boolean;
  description?: string | undefined;
}

export interface InstalledHarnessStatus {
  harness: HookCapableHarness;
  configFile: string;
  manifestFile: string;
  installed: boolean;
}

export interface ListRepoHooksResult {
  repoDir: string;
  configPath?: string | undefined;
  configuredHarnesses?: HarnessId[] | undefined;
  hooks: ListRepoHooksEntry[];
  installedHarnesses: InstalledHarnessStatus[];
}

/** Inspect configured standalone hooks and per-harness installation status for a repository. */
export function listRepoHooks(
  repoDir: string,
  options: { configPath?: string | undefined } = {},
): ListRepoHooksResult {
  const resolvedRepo = resolve(repoDir);
  const configPath = resolveHooksConfigPath(resolvedRepo, options.configPath);
  if (options.configPath && !configPath) {
    throw new Error(`Hooks config not found: ${resolve(resolvedRepo, options.configPath)}`);
  }

  const config = configPath ? readStandaloneHooksConfig(configPath) : undefined;
  const hooks: ListRepoHooksEntry[] = (config?.hooks ?? []).map((hook) => {
    const events = resolveHookEvents(hook);
    const failClosed =
      hook.failClosed ??
      (hook.builtin ? BUILTIN_HOOK_CATALOG[hook.builtin].failClosedByDefault : false);
    return {
      id: hook.id,
      enabled: hook.enabled !== false,
      kind: hook.builtin ? "builtin" : "command",
      ...(hook.builtin ? { builtin: hook.builtin } : {}),
      ...(hook.command ? { command: hook.command } : {}),
      events,
      failClosed,
      ...(hook.description ? { description: hook.description } : {}),
    };
  });

  const installedHarnesses: InstalledHarnessStatus[] = HOOK_CAPABLE_HARNESSES.map((harness) => {
    const configFile = join(resolvedRepo, HARNESS_CONFIG_REL_PATH[harness]);
    const manifestFile = join(resolvedRepo, ".litemcp", `dispatch-${harness}.json`);
    return {
      harness,
      configFile,
      manifestFile,
      installed: hasLitemcpHooksInstalled(harness, configFile),
    };
  });

  return {
    repoDir: resolvedRepo,
    ...(configPath ? { configPath } : {}),
    ...(config?.harnesses ? { configuredHarnesses: config.harnesses } : {}),
    hooks,
    installedHarnesses,
  };
}
