import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../logger.ts";
import type {
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
  HarnessId,
} from "../types.ts";
import { normalizeHookInput, toHarnessPayload } from "./normalize.ts";
import { formatHookOutput, parseHarnessOutput } from "./serialize.ts";

const log = createLogger("litemcp:hook");

export type UniversalHookHandler = (
  input: CanonicalHookInput,
) => CanonicalHookResult | Promise<CanonicalHookResult>;

export interface UniversalHookOptions {
  failClosed?: CanonicalHookEvent[] | undefined;
  harness?: HarnessId | undefined;
  mcpServerHints?: string[] | undefined;
}

export interface BridgeHookOptions {
  from?: HarnessId | undefined;
  to: HarnessId;
  event?: CanonicalHookEvent | undefined;
  pluginRoot?: string | undefined;
  cwd?: string | undefined;
  commandMatcher?: string | undefined;
  mcpServerHints?: string[] | undefined;
  failClosed?: boolean | undefined;
  timeoutMs?: number | undefined;
  command: string[];
}

export function readStdinText(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", reject);
  });
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed: unknown = JSON.parse(trimmed);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function splitShellCommand(tokens: string[]): {
  executable: string;
  args: string[];
  shell: boolean;
} {
  if (tokens.length === 1 && tokens[0]) {
    return { executable: tokens[0], args: [], shell: true };
  }
  const [rawExecutable = "", ...args] = tokens;
  const executable =
    rawExecutable === "node" || rawExecutable === "node.exe" ? process.execPath : rawExecutable;
  return { executable, args, shell: false };
}

function runChildHook(
  commandTokens: string[],
  stdinPayload: string,
  env: Record<string, string | undefined>,
  cwd: string | undefined,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const { executable, args, shell } = splitShellCommand(commandTokens);
    const child = spawn(executable, args, {
      cwd,
      env: env as NodeJS.ProcessEnv,
      shell,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`Hook child command timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });

    child.stdin.write(stdinPayload);
    child.stdin.end();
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

/** Run a harness-agnostic hook handler reading stdin and emitting target-harness stdout JSON. */
export async function runUniversalHook(
  handlers: Partial<Record<CanonicalHookEvent, UniversalHookHandler>>,
  options: UniversalHookOptions = {},
): Promise<void> {
  let detectedHarness: HarnessId = options.harness ?? "antigravity";
  let canonicalEvent: CanonicalHookEvent = "preToolUse";

  try {
    const rawText = await readStdinText();
    const rawObj = parseJsonObject(rawText);
    const input = normalizeHookInput(rawObj, {
      harness: options.harness,
      mcpServerHints: options.mcpServerHints,
    });
    detectedHarness = input.harness;
    canonicalEvent = input.event;

    const handler = handlers[input.event];
    const result: CanonicalHookResult = handler ? await handler(input) : {};
    const formatted = formatHookOutput(detectedHarness, canonicalEvent, result, input);
    process.stdout.write(JSON.stringify(formatted.stdoutJson));
    if (formatted.exitCode !== 0) process.exitCode = formatted.exitCode;
  } catch (err) {
    const error = err as Error;
    log.error(error.message, { event: canonicalEvent, harness: detectedHarness });
    const isFailClosed = options.failClosed?.includes(canonicalEvent) ?? false;
    if (isFailClosed) {
      const denied = formatHookOutput(detectedHarness, canonicalEvent, {
        decision: "deny",
        continue: false,
        reason: "Hook failed closed due to an internal error.",
      });
      process.stdout.write(JSON.stringify(denied.stdoutJson));
      if (detectedHarness === "cursor") process.exitCode = 2;
      return;
    }
    process.stdout.write("{}");
  }
}

function substitutePluginRoot(token: string, pluginRoot: string | undefined): string {
  if (!pluginRoot) return token;
  return token.replace(
    /\$\{(?:CURSOR_PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|PLUGIN_ROOT)\}(?:[\\/]([^\s"']*))?/g,
    (_match, rel: string | undefined) => (rel ? join(pluginRoot, rel) : pluginRoot),
  );
}

/** Evaluate a single bridged hook target and return both normalized input and canonical result. */
export async function evaluateBridgeTarget(
  rawInput: Record<string, unknown>,
  options: BridgeHookOptions,
): Promise<{ input: CanonicalHookInput; result: CanonicalHookResult }> {
  const input = normalizeHookInput(rawInput, {
    harness: options.from,
    event: options.event,
    mcpServerHints: options.mcpServerHints,
  });

  // Skip spawning child processes when the host event maps to a different canonical category
  // (e.g. Antigravity PreToolUse on read_file when bridging beforeMcp) or when commandMatcher misses.
  if (options.event && input.event !== options.event) {
    return { input, result: { decision: "allow" } };
  }
  if (options.commandMatcher && input.command !== undefined) {
    const matcherRe = new RegExp(options.commandMatcher);
    if (!matcherRe.test(input.command)) {
      return { input, result: { decision: "allow" } };
    }
  }

  const pluginRoot =
    options.pluginRoot ?? process.env.PLUGIN_ROOT ?? process.env.CURSOR_PLUGIN_ROOT;
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(pluginRoot
      ? {
          PLUGIN_ROOT: pluginRoot,
          CURSOR_PLUGIN_ROOT: pluginRoot,
          CLAUDE_PLUGIN_ROOT: pluginRoot,
        }
      : {}),
  };

  const childPayload = toHarnessPayload(options.to, input);
  const childCwd = options.cwd ?? pluginRoot;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const resolvedCommand = options.command.map((token) => substitutePluginRoot(token, pluginRoot));

  try {
    if (childCwd && !existsSync(childCwd)) {
      throw new Error(`Hook working directory does not exist: ${childCwd}`);
    }
    const childResult = await runChildHook(
      resolvedCommand,
      JSON.stringify(childPayload),
      childEnv,
      childCwd,
      timeoutMs,
    );

    if (childResult.stderr.trim()) {
      process.stderr.write(childResult.stderr);
    }

    const parsedOutput = parseJsonObject(childResult.stdout);
    const canonicalResult = parseHarnessOutput(options.to, parsedOutput, childResult.exitCode);
    if (
      childResult.exitCode !== 0 &&
      childResult.exitCode !== 2 &&
      canonicalResult.decision === undefined &&
      canonicalResult.continue === undefined &&
      options.failClosed &&
      isBlockingEvent(input.event)
    ) {
      return {
        input,
        result: {
          decision: "deny",
          continue: false,
          reason: `Hook bridge failed closed: child exited with code ${childResult.exitCode}`,
        },
      };
    }
    return { input, result: canonicalResult };
  } catch (err) {
    const error = err as Error;
    log.error(error.message, { event: input.event, from: input.harness, to: options.to });
    if (options.failClosed && isBlockingEvent(input.event)) {
      return {
        input,
        result: {
          decision: "deny",
          continue: false,
          reason: `Hook bridge failed closed: ${error.message}`,
        },
      };
    }
    return { input, result: {} };
  }
}

/** Bridge a hook invocation between a host harness (stdin/stdout) and a child hook written for another harness. */
export async function bridgeHook(
  rawInput: Record<string, unknown>,
  options: BridgeHookOptions,
): Promise<{ stdoutJson: Record<string, unknown>; exitCode: number }> {
  const { input, result } = await evaluateBridgeTarget(rawInput, options);
  return formatHookOutput(input.harness, input.event, result, input);
}

/** CLI helper for `bridgeHook`: reads stdin JSON, executes child hook, writes host stdout JSON. */
export async function runHookBridgeCli(options: BridgeHookOptions): Promise<void> {
  const rawText = await readStdinText();
  const rawInput = parseJsonObject(rawText);
  const output = await bridgeHook(rawInput, options);
  process.stdout.write(JSON.stringify(output.stdoutJson));
  if (output.exitCode !== 0) process.exitCode = output.exitCode;
}
