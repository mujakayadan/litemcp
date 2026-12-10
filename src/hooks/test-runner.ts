import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { dispatchHooks, targetMatchesInput } from "../runtime/dispatch.ts";
import { detectHarness, normalizeHookInput, toHarnessPayload } from "../runtime/normalize.ts";
import { parseHarnessOutput } from "../runtime/serialize.ts";
import type { CanonicalHookEvent, CanonicalHookInput, HarnessId, HookDecision } from "../types.ts";
import {
  compileStandaloneManifest,
  readStandaloneHooksConfig,
  resolveHooksConfigPath,
} from "./config.ts";

export interface TestRepoHooksOptions {
  event: CanonicalHookEvent;
  harness?: HarnessId | undefined;
  configPath?: string | undefined;
  command?: string | undefined;
  filePath?: string | undefined;
  toolName?: string | undefined;
  toolInput?: unknown;
  prompt?: string | undefined;
  mcpServer?: string | undefined;
  mcpTool?: string | undefined;
  rawInput?: Record<string, unknown> | undefined;
}

export interface TestRepoHooksResult {
  event: CanonicalHookEvent;
  harness: HarnessId;
  decision: HookDecision;
  exitCode: number;
  stdoutJson: Record<string, unknown>;
  durationMs: number;
  matchedHookIds: string[];
}

/** Run configured standalone hooks in-process against a synthetic or fixture payload. */
export async function testRepoHooks(
  repoDir: string,
  options: TestRepoHooksOptions,
): Promise<TestRepoHooksResult> {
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
  const harness: HarnessId =
    options.harness ?? (options.rawInput ? detectHarness(options.rawInput) : "canonical");
  const manifest = compileStandaloneManifest(config, resolvedRepo, harness);

  let rawPayload: Record<string, unknown>;
  if (options.rawInput) {
    rawPayload = options.rawInput;
  } else {
    const syntheticInput: CanonicalHookInput = {
      harness,
      event: options.event,
      cwd: resolvedRepo,
      workspaceRoots: [resolvedRepo],
      ...(options.command !== undefined ? { command: options.command } : {}),
      ...(options.filePath !== undefined ? { filePath: options.filePath } : {}),
      ...(options.toolName !== undefined ? { toolName: options.toolName } : {}),
      ...(options.toolInput !== undefined ? { toolInput: options.toolInput } : {}),
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(options.mcpServer !== undefined ? { mcpServer: options.mcpServer } : {}),
      ...(options.mcpTool !== undefined ? { mcpTool: options.mcpTool } : {}),
      raw: {},
    };
    rawPayload = toHarnessPayload(harness, syntheticInput);
  }

  const normalized = normalizeHookInput(rawPayload, {
    harness,
    event: options.event,
  });

  const matchedHookIds = [
    ...new Set(
      manifest.targets
        .filter((target) => targetMatchesInput(target, normalized))
        .map((target) => target.id ?? target.builtin ?? target.pluginName),
    ),
  ];

  const start = performance.now();
  const output = await dispatchHooks(rawPayload, manifest, { event: options.event });
  const durationMs = Math.round((performance.now() - start) * 100) / 100;

  const parsed = parseHarnessOutput(harness, output.stdoutJson, output.exitCode);
  const decision: HookDecision = parsed.decision ?? (parsed.continue === false ? "deny" : "allow");

  return {
    event: normalized.event,
    harness,
    decision,
    exitCode: output.exitCode,
    stdoutJson: output.stdoutJson,
    durationMs,
    matchedHookIds,
  };
}
