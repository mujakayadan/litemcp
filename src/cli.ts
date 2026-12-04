#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { createLogger } from "./logger.ts";
import { runHookDispatchCli } from "./runtime/dispatch.ts";
import { runHookBridgeCli } from "./runtime/hook.ts";
import type { CanonicalHookEvent, HarnessId } from "./types.ts";

const log = createLogger("litemcp:cli");

const VALID_HARNESSES = new Set<HarnessId>([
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

function parseHarness(value: string | undefined, flag: string): HarnessId {
  if (!value || !VALID_HARNESSES.has(value as HarnessId)) {
    throw new Error(
      `Invalid ${flag}: "${value ?? ""}". Expected one of: cursor, antigravity, claude-code, codex, gemini-cli, opencode, copilot.`,
    );
  }
  return value as HarnessId;
}

function parseEvent(value: string | undefined): CanonicalHookEvent | undefined {
  if (!value) return undefined;
  if (!VALID_EVENTS.has(value as CanonicalHookEvent)) {
    throw new Error(`Invalid --event "${value}".`);
  }
  return value as CanonicalHookEvent;
}

function usage(): string {
  return `litemcp - Compatibility compiler and hook bridge for AI coding harnesses

Usage:
  litemcp inspect <source-dir> [--json]
  litemcp compile <source-dir> --to <harness> --out <out-dir> [--runtime reference|copy] [--bridge-self | --bridge-cmd <cmd>] [--multiplex] [--registry] [--json]
  litemcp hook --from <harness> --to <harness> [--event <canonical-event>] [--plugin-root <dir>] [--mcp-servers a,b] [--match-command <regex> | --match-command-b64 <b64>] [--fail-closed] (-- <command...> | --cmd-b64 <b64>)
  litemcp dispatch --manifest <path> [--event <canonical-event>] [--concurrency <n>]
`;
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean>;
  passthrough: string[];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const separator = argv.indexOf("--");
  const mainArgs = separator === -1 ? argv : argv.slice(0, separator);
  const passthrough = separator === -1 ? [] : argv.slice(separator + 1);
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < mainArgs.length; i += 1) {
    const token = mainArgs[i] ?? "";
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = mainArgs[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { positional, flags, passthrough };
}

function stringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" ? val : undefined;
}

async function runInspect(args: ParsedArgs): Promise<void> {
  const sourceDir = args.positional[1];
  if (!sourceDir) throw new Error("inspect requires <source-dir>");
  const { discoverPlugins, inspectPlugin, readPlugin } = await import("./compiler.ts");
  const dirs = discoverPlugins(sourceDir);
  const inspections = dirs.map((dir) => inspectPlugin(readPlugin(dir)));
  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(inspections, null, 2)}\n`);
    return;
  }
  for (const item of inspections) {
    process.stdout.write(
      `${item.name} (${item.sourceHarness}): mcp=${item.mcpServers.length} hooks=${item.hookEvents.length} rules=${item.rules.length} skills=${item.skills.length} agents=${item.agents.length}\n`,
    );
  }
}

async function runCompile(args: ParsedArgs): Promise<void> {
  const sourceDir = args.positional[1];
  if (!sourceDir) throw new Error("compile requires <source-dir>");
  const target = parseHarness(stringFlag(args.flags, "to"), "--to");
  const outDir = stringFlag(args.flags, "out");
  if (!outDir) throw new Error("compile requires --out <out-dir>");

  const runtimeRaw = stringFlag(args.flags, "runtime") ?? "reference";
  if (runtimeRaw !== "reference" && runtimeRaw !== "copy") {
    throw new Error(`Invalid --runtime "${runtimeRaw}". Expected reference or copy.`);
  }

  const selfCliPath = fileURLToPath(import.meta.url);
  const bridgeCmd = stringFlag(args.flags, "bridge-cmd");
  const litemcpBin: string | string[] | undefined =
    args.flags.get("bridge-self") === true
      ? ["node", selfCliPath]
      : bridgeCmd
        ? bridgeCmd
        : undefined;

  const { compileSuite } = await import("./compiler.ts");
  const suiteResult = compileSuite(sourceDir, {
    target,
    outDir,
    runtime: runtimeRaw,
    litemcpBin,
    multiplex: args.flags.get("multiplex") === true,
    writeRegistry: args.flags.get("registry") === true,
  });

  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(suiteResult, null, 2)}\n`);
    return;
  }

  for (const res of suiteResult.results) {
    process.stdout.write(
      `Compiled ${res.pluginName} -> ${res.target} (${res.filesWritten.length} files): ${res.outDir}\n`,
    );
    for (const warning of res.warnings) {
      log.warn(warning.message, { plugin: res.pluginName, component: warning.component });
    }
  }
}

function decodeBase64(value: string): string {
  return Buffer.from(value, "base64").toString("utf8");
}

async function runHookCommand(args: ParsedArgs): Promise<void> {
  const cmdB64 = stringFlag(args.flags, "cmd-b64");
  const command = cmdB64 ? [decodeBase64(cmdB64)] : args.passthrough;
  if (command.length === 0) {
    throw new Error("hook requires `-- <command...>` or `--cmd-b64 <b64>`");
  }
  const to = parseHarness(stringFlag(args.flags, "to"), "--to");
  const fromRaw = stringFlag(args.flags, "from");
  const from = fromRaw ? parseHarness(fromRaw, "--from") : undefined;
  const event = parseEvent(stringFlag(args.flags, "event"));
  const pluginRoot = stringFlag(args.flags, "plugin-root");
  const mcpRaw = stringFlag(args.flags, "mcp-servers");
  const mcpServerHints = mcpRaw
    ? mcpRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  const matchB64 = stringFlag(args.flags, "match-command-b64");
  const commandMatcher = matchB64
    ? decodeBase64(matchB64)
    : stringFlag(args.flags, "match-command");

  await runHookBridgeCli({
    from,
    to,
    event,
    pluginRoot,
    mcpServerHints,
    commandMatcher,
    failClosed: args.flags.get("fail-closed") === true,
    command,
  });
}

async function runDispatchCommand(args: ParsedArgs): Promise<void> {
  const manifestPath = stringFlag(args.flags, "manifest");
  if (!manifestPath) throw new Error("dispatch requires --manifest <path>");
  const event = parseEvent(stringFlag(args.flags, "event"));
  const concRaw = stringFlag(args.flags, "concurrency");
  const concurrency = concRaw ? Number(concRaw) : undefined;
  await runHookDispatchCli(manifestPath, { event, concurrency });
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const subcommand = args.positional[0];

  if (!subcommand || args.flags.get("help") === true || subcommand === "help") {
    process.stdout.write(usage());
    return;
  }

  switch (subcommand) {
    case "inspect":
      await runInspect(args);
      return;
    case "compile":
      await runCompile(args);
      return;
    case "hook":
      await runHookCommand(args);
      return;
    case "dispatch":
      await runDispatchCommand(args);
      return;
    default:
      throw new Error(`Unknown subcommand "${subcommand}".\n\n${usage()}`);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
