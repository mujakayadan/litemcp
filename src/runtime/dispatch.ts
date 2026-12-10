import { readFileSync } from "node:fs";
import { evaluateBuiltinHook } from "../hooks/builtins.ts";
import type { BuiltinHookId } from "../hooks/types.ts";
import { createLogger } from "../logger.ts";
import type {
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
  HarnessId,
  HookDecision,
} from "../types.ts";
import { evaluateBridgeTarget, parseJsonObject, readStdinText } from "./hook.ts";
import { normalizeHookInput } from "./normalize.ts";
import { type FormattedHookOutput, formatHookOutput } from "./serialize.ts";

const log = createLogger("litemcp:dispatch");

export interface DispatchTarget {
  id?: string | undefined;
  pluginName: string;
  from: HarnessId;
  to: HarnessId;
  event: CanonicalHookEvent;
  pluginRoot: string;
  command?: string[] | undefined;
  builtin?: BuiltinHookId | undefined;
  builtinConfig?: Record<string, unknown> | undefined;
  commandMatcher?: string | undefined;
  toolMatcher?: string | undefined;
  mcpServerHints?: string[] | undefined;
  failClosed?: boolean | undefined;
  timeoutMs?: number | undefined;
}

export interface DispatchManifest {
  version: 1;
  from: HarnessId;
  targets: DispatchTarget[];
}

export interface DispatchOptions {
  event?: CanonicalHookEvent | undefined;
  concurrency?: number | undefined;
}

const DECISION_RANK: Record<HookDecision, number> = {
  allow: 0,
  ask: 1,
  force_ask: 2,
  deny: 3,
};

function strictestDecision(
  a: HookDecision | undefined,
  b: HookDecision | undefined,
): HookDecision | undefined {
  if (!a) return b;
  if (!b) return a;
  return DECISION_RANK[b] > DECISION_RANK[a] ? b : a;
}

function mcpTargetMatchesServer(
  hints: string[] | undefined,
  mcpServer: string | undefined,
): boolean {
  // Targets without server hints (such as ops-core) inspect every MCP call.
  if (!hints || hints.length === 0) return true;
  if (!mcpServer) return true;
  const serverLower = mcpServer.toLowerCase();
  return hints.some((hint) => {
    const h = hint.toLowerCase();
    return serverLower === h || serverLower.endsWith(`_${h}`) || serverLower.endsWith(`-${h}`);
  });
}

function isBlockingEvent(event: CanonicalHookEvent): boolean {
  return (
    event === "beforeShell" ||
    event === "beforeMcp" ||
    event === "preToolUse" ||
    event === "beforePrompt"
  );
}

export function targetMatchesInput(target: DispatchTarget, input: CanonicalHookInput): boolean {
  if (target.event !== input.event) return false;
  if ((input.event === "beforeShell" || input.event === "afterShell") && target.commandMatcher) {
    const re = new RegExp(target.commandMatcher);
    if (!re.test(input.command ?? "")) return false;
  }
  if (target.toolMatcher) {
    const re = new RegExp(target.toolMatcher);
    if (!re.test(input.toolName ?? "")) return false;
  }
  if (input.event === "beforeMcp" || input.event === "afterMcp") {
    return mcpTargetMatchesServer(target.mcpServerHints, input.mcpServer);
  }
  return true;
}

function joinUnique(parts: Array<string | undefined>, sep = "\n"): string | undefined {
  const nonEmpty = parts.filter((p): p is string => Boolean(p?.trim()));
  if (nonEmpty.length === 0) return undefined;
  return [...new Set(nonEmpty)].join(sep);
}

/** Merge multiple canonical hook results using strictest-decision precedence. */
export function mergeHookResults(results: CanonicalHookResult[]): CanonicalHookResult {
  if (results.length === 0) return {};

  let decision: HookDecision | undefined;
  let shouldContinue: boolean | undefined;
  let overwrite: Record<string, unknown> | undefined;

  for (const res of results) {
    decision = strictestDecision(decision, res.decision);
    if (res.continue === false) shouldContinue = false;
    else if (res.continue === true && shouldContinue === undefined) shouldContinue = true;
    if (res.overwrite) overwrite = { ...overwrite, ...res.overwrite };
  }

  // Keep messages from targets at the winning decision severity (or all messages if allow/no decision).
  const winningRank = decision ? DECISION_RANK[decision] : 0;
  const relevant =
    winningRank > 0
      ? results.filter((r) => (r.decision ? DECISION_RANK[r.decision] === winningRank : false))
      : results;
  const sourceList = relevant.length > 0 ? relevant : results;

  return {
    decision,
    continue: shouldContinue,
    reason: joinUnique(sourceList.map((r) => r.reason)),
    userMessage: joinUnique(sourceList.map((r) => r.userMessage)),
    agentMessage: joinUnique(sourceList.map((r) => r.agentMessage)),
    followupMessage: joinUnique(
      results.map((r) => r.followupMessage),
      "\n\n",
    ),
    additionalContext: joinUnique(
      results.map((r) => r.additionalContext),
      "\n\n",
    ),
    overwrite,
  };
}

async function runBounded<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  const consume = async (): Promise<void> => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const item = items[idx];
      if (item === undefined) return;
      results[idx] = await worker(item);
    }
  };

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => consume());
  await Promise.all(workers);
  return results;
}

/** Execute all matching hook targets from a dispatch manifest in one process and merge results. */
export async function dispatchHooks(
  rawInput: Record<string, unknown>,
  manifest: DispatchManifest,
  options: DispatchOptions = {},
): Promise<FormattedHookOutput> {
  const input = normalizeHookInput(rawInput, {
    harness: manifest.from,
    event: options.event,
  });

  if (options.event && input.event !== options.event) {
    return formatHookOutput(input.harness, input.event, { decision: "allow" }, input);
  }

  const matching = manifest.targets.filter((target) => targetMatchesInput(target, input));
  if (matching.length === 0) {
    return formatHookOutput(input.harness, input.event, {}, input);
  }

  const concurrency = Math.max(1, options.concurrency ?? 4);
  const evaluations = await runBounded(matching, concurrency, async (target) => {
    if (target.builtin) {
      try {
        const result = await evaluateBuiltinHook(target.builtin, input, target.builtinConfig);
        return { input, result };
      } catch (err) {
        const error = err as Error;
        log.error(error.message, {
          builtin: target.builtin,
          event: input.event,
          harness: input.harness,
        });
        if (target.failClosed && isBlockingEvent(input.event)) {
          return {
            input,
            result: {
              decision: "deny",
              continue: false,
              reason: `Built-in hook "${target.builtin}" failed closed: ${error.message}`,
            } satisfies CanonicalHookResult,
          };
        }
        return { input, result: {} satisfies CanonicalHookResult };
      }
    }

    if (!target.command || target.command.length === 0) {
      if (target.failClosed && isBlockingEvent(input.event)) {
        return {
          input,
          result: {
            decision: "deny",
            continue: false,
            reason: "Hook target failed closed: missing command and builtin.",
          } satisfies CanonicalHookResult,
        };
      }
      return { input, result: {} satisfies CanonicalHookResult };
    }

    return evaluateBridgeTarget(rawInput, {
      from: target.from,
      to: target.to,
      event: target.event,
      pluginRoot: target.pluginRoot,
      mcpServerHints: target.mcpServerHints,
      commandMatcher: target.commandMatcher,
      failClosed: target.failClosed,
      timeoutMs: target.timeoutMs,
      command: target.command,
    });
  });

  const merged = mergeHookResults(evaluations.map((e) => e.result));
  return formatHookOutput(input.harness, input.event, merged, input);
}

/** CLI helper for `litemcp dispatch`: reads manifest file and stdin JSON, writes merged host JSON. */
export async function runHookDispatchCli(
  manifestPath: string,
  options: DispatchOptions = {},
): Promise<void> {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as DispatchManifest;
  const rawInput = parseJsonObject(await readStdinText());
  const output = await dispatchHooks(rawInput, manifest, options);
  process.stdout.write(JSON.stringify(output.stdoutJson));
  if (output.exitCode !== 0) process.exitCode = output.exitCode;
}
