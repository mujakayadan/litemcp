#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runDoctor } from "./doctor.ts";
import { initStandaloneHooksConfig } from "./hooks/config.ts";
import { installRepoHooks, listRepoHooks, uninstallRepoHooks } from "./hooks/install.ts";
import { testRepoHooks } from "./hooks/test-runner.ts";
import { createLogger, type Logger } from "./logger.ts";
import {
  addDependency,
  formatDependencyGraph,
  inspectDependencyGraph,
  installDependencies,
  removeDependency,
  runWorkspaceAudit,
} from "./registry/manager.ts";
import { buildSparseIndex } from "./registry/store.ts";
import type { RegistryConfig } from "./registry/types.ts";
import { buildExpertsFromSource, routeQuery } from "./router/moe.ts";
import { resolveDecisionProvider } from "./router/providers.ts";
import type { DecisionProviderId, SkillMode } from "./router/types.ts";
import {
  type ApprovalMode,
  listPasskeys,
  requestHumanApproval,
  revokePasskey,
  runStandaloneEnrollFlow,
} from "./runtime/approval.ts";
import { runHookDispatchCli } from "./runtime/dispatch.ts";
import { runHookBridgeCli } from "./runtime/hook.ts";
import { type HeaderEnvMapping, runMcpProxyStdio } from "./runtime/proxy.ts";
import { runServeCli } from "./runtime/serve.ts";
import type { CanonicalHookEvent, CompileResult, DiagnosticWarning, HarnessId } from "./types.ts";

const log = createLogger("litemcp:cli");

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
const VALID_DECISION_PROVIDERS = new Set<DecisionProviderId>([
  "lexical",
  "clef",
  "jev",
  "gemini-decision",
  "openai-orch",
  "cascade",
]);
const VALID_SKILL_MODES = new Set<SkillMode>(["full", "routed", "lora-hybrid"]);

function parseDecisionProvider(value: string | undefined): DecisionProviderId | undefined {
  if (!value) return undefined;
  if (!VALID_DECISION_PROVIDERS.has(value as DecisionProviderId)) {
    throw new Error(
      `Invalid --provider "${value}". Expected one of: lexical, clef, jev, gemini-decision, openai-orch, cascade.`,
    );
  }
  return value as DecisionProviderId;
}

function parseFallbackProvider(
  value: string | undefined,
): Exclude<DecisionProviderId, "cascade" | "lexical"> | undefined {
  if (!value) return undefined;
  if (
    value !== "clef" &&
    value !== "jev" &&
    value !== "gemini-decision" &&
    value !== "openai-orch"
  ) {
    throw new Error(
      `Invalid --fallback-provider "${value}". Expected one of: clef, jev, gemini-decision, openai-orch.`,
    );
  }
  return value;
}

function parseSkillMode(value: string | undefined): SkillMode | undefined {
  if (!value) return undefined;
  if (!VALID_SKILL_MODES.has(value as SkillMode)) {
    throw new Error(`Invalid --skill-mode "${value}". Expected one of: full, routed, lora-hybrid.`);
  }
  return value as SkillMode;
}

function parseHarness(value: string | undefined, flag: string): HarnessId {
  if (!value || !VALID_HARNESSES.has(value as HarnessId)) {
    throw new Error(
      `Invalid ${flag}: "${value ?? ""}". Expected one of: canonical, cursor, antigravity, claude-code, codex, gemini-cli, opencode, copilot.`,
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
  return `litemcp - Compatibility compiler, hook bridge, and MCP proxy/hub for AI coding harnesses

Usage:
  litemcp inspect <source-dir> [--json]
  litemcp compile <source-dir> --to <harness> --out <out-dir> [--runtime reference|copy] [--bridge-self | --bridge-cmd <cmd>] [--multiplex] [--stdio-env-proxy] [--token-file <path>] [--autostart <cmd> | --autostart-b64 <b64> | --autostart-hub] [--registry] [--json]
  litemcp hook --from <harness> --to <harness> [--event <canonical-event>] [--plugin-root <dir>] [--mcp-servers a,b] [--match-command <regex> | --match-command-b64 <b64>] [--fail-closed] (-- <command...> | --cmd-b64 <b64>)
  litemcp dispatch --manifest <path> [--event <canonical-event>] [--concurrency <n>]
  litemcp mcp-proxy --url <http-url> [--token-env <ENV>] [--token-file <path>]... [--header <Name=Val>]... [--header-env <Name=ENV>]... [--autostart <cmd> | --autostart-b64 <b64>] [--health-url <url>] [--startup-timeout-ms <ms>] [--oauth] [--oauth-client-id <id>] [--oauth-scope <scope>] [--oauth-timeout-ms <ms>] [--oauth-device]
  litemcp approve enroll [--label <name>] [--timeout-ms <ms>] [--json]
  litemcp approve list [--json]
  litemcp approve revoke <id> [--json]
  litemcp approve request --tool <name> --summary <text> [--args-json <json>] [--scope <text>] [--price <text>] [--mode auto|passkey|native-os|typed] [--ttl-ms <ms>] [--json]
  litemcp serve --config <path> [--port <n>] [--token-env <ENV>] [--token-file <path>] [--provider lexical|clef|jev|gemini-decision|openai-orch|cascade] [--fallback-provider clef|jev|gemini-decision|openai-orch] [--cascade-threshold <f>] [--cascade-margin <f>] [--base-url <url>] [--model <name>] [--skill-mode full|routed|lora-hybrid] [--adapter-hint <name>] [--relay <wss-url>] [--relay-token-env <ENV>] [--idle-timeout-ms <ms>] [--backend-idle-ms <ms>]
  litemcp doctor [--dir <compiled-plugins-dir>] [--probe-url <url>]... [--probe-tool <route/tool>] [--token-env <name>] [--json]
  litemcp hooks init [repo-dir] [--config <path>] [--harnesses a,b] [--force] [--json]
  litemcp hooks install [repo-dir] [--config <path>] [--harnesses a,b] [--bridge-self | --bridge-cmd <cmd>] [--dry-run] [--json]
  litemcp hooks uninstall [repo-dir] [--harnesses a,b] [--dry-run] [--json]
  litemcp hooks list [repo-dir] [--config <path>] [--json]
  litemcp hooks test [repo-dir] --event <canonical-event> [--command <cmd>] [--path <file>] [--tool <name>] [--fixture <json-file>] [--config <path>] [--harness <harness>] [--json]
  litemcp add <spec> [workspace-dir] [--name <pkg>] [--registry <name=url>]... [--json]
  litemcp remove <name> [workspace-dir] [--json]
  litemcp install [workspace-dir] [--frozen-lockfile] [--to <harness>] [--out <dir>] [--multiplex] [--json]
  litemcp graph [workspace-dir] [--json]
  litemcp audit [workspace-dir] [--json]
  litemcp publish-index <suite-dir> [--out <path>] [--name <name>] [--git-url <url>] [--git-ref <sha>] [--json]
  litemcp route <query> --source <suite-or-index> [--provider lexical|clef|jev|gemini-decision|openai-orch|cascade] [--fallback-provider clef|jev|gemini-decision|openai-orch] [--cascade-threshold <f>] [--cascade-margin <f>] [--base-url <url>] [--model <name>] [--skill-mode full|routed|lora-hybrid] [--adapter-hint <name>] [--top-k-experts <n>] [--top-k-tools <n>] [--threshold <f>] [--include-write] [--include-privileged] [--json]
`;
}

interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | boolean>;
  multiFlags: Map<string, string[]>;
  passthrough: string[];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const separator = argv.indexOf("--");
  const mainArgs = separator === -1 ? argv : argv.slice(0, separator);
  const passthrough = separator === -1 ? [] : argv.slice(separator + 1);
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const multiFlags = new Map<string, string[]>();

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
      const list = multiFlags.get(key) ?? [];
      list.push(next);
      multiFlags.set(key, list);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { positional, flags, multiFlags, passthrough };
}

function stringFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" ? val : undefined;
}

function multiFlag(multiFlags: Map<string, string[]>, key: string): string[] {
  return multiFlags.get(key) ?? [];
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

function logWithSeverity(
  logger: Logger,
  severity: DiagnosticWarning["severity"],
  message: string,
  meta: Record<string, unknown>,
): void {
  switch (severity) {
    case "info":
      logger.info(message, meta);
      return;
    case "warn":
      logger.warn(message, meta);
      return;
    case "error":
      logger.error(message, meta);
      return;
    default: {
      const exhaustive: never = severity;
      throw new Error(`Unsupported diagnostic severity: ${String(exhaustive)}`);
    }
  }
}

/** Log compile diagnostics once per unique suite-wide message and honor severity levels. */
export function emitCompileDiagnostics(results: CompileResult[], logger: Logger = log): void {
  const grouped = new Map<
    string,
    {
      severity: DiagnosticWarning["severity"];
      message: string;
      entries: Array<{ plugin: string; component: string }>;
    }
  >();

  for (const res of results) {
    for (const warning of res.warnings) {
      const key = `${warning.severity}\0${warning.message}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.entries.push({ plugin: res.pluginName, component: warning.component });
      } else {
        grouped.set(key, {
          severity: warning.severity,
          message: warning.message,
          entries: [{ plugin: res.pluginName, component: warning.component }],
        });
      }
    }
  }

  for (const group of grouped.values()) {
    if (group.entries.length === 1) {
      const single = group.entries[0];
      if (single) {
        logWithSeverity(logger, group.severity, group.message, {
          plugin: single.plugin,
          component: single.component,
        });
      }
      continue;
    }

    const plugins = [...new Set(group.entries.map((entry) => entry.plugin))];
    logWithSeverity(logger, group.severity, group.message, {
      count: group.entries.length,
      plugins,
    });
  }
}

async function runCompile(args: ParsedArgs): Promise<void> {
  const sourceDir = args.positional[1];
  if (!sourceDir) throw new Error("compile requires <source-dir>");
  const target = parseHarness(stringFlag(args.flags, "to"), "--to");
  const outDir = stringFlag(args.flags, "out");
  if (!outDir) throw new Error("compile requires --out <out-dir>");

  const runtimeRaw = stringFlag(args.flags, "runtime") ?? "copy";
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

  const autostartHub = args.flags.get("autostart-hub") === true;
  const autostartB64 = stringFlag(args.flags, "autostart-b64");
  const autostartRaw = autostartB64
    ? decodeBase64(autostartB64)
    : stringFlag(args.flags, "autostart");
  if (autostartHub && autostartRaw) {
    throw new Error("compile cannot combine --autostart-hub with --autostart or --autostart-b64");
  }

  const { compileSuite } = await import("./compiler.ts");
  const suiteResult = compileSuite(sourceDir, {
    target,
    outDir,
    runtime: runtimeRaw,
    litemcpBin,
    multiplex: args.flags.get("multiplex") === true,
    writeRegistry: args.flags.get("registry") === true,
    stdioEnvProxy: args.flags.get("stdio-env-proxy") === true,
    proxyTokenFile: stringFlag(args.flags, "token-file"),
    proxyAutostart: parseAutostartSpec(autostartRaw),
    autostartHub,
  });

  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(suiteResult, null, 2)}\n`);
    return;
  }

  for (const res of suiteResult.results) {
    process.stdout.write(
      `Compiled ${res.pluginName} -> ${res.target} (${res.filesWritten.length} files): ${res.outDir}\n`,
    );
  }
  emitCompileDiagnostics(suiteResult.results);
}

function decodeBase64(value: string): string {
  return Buffer.from(value, "base64").toString("utf8");
}

function parseAutostartSpec(raw: string | undefined): string | string[] | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((item): item is string => typeof item === "string" && item.length > 0)
      ) {
        return parsed;
      }
    } catch {
      // Fall through to treating as a shell command string when not a JSON string array.
    }
  }
  return raw;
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

function splitKeyValuePair(pair: string, flagName: string): [string, string] {
  const idx = pair.indexOf("=");
  if (idx <= 0) {
    throw new Error(`Invalid ${flagName} "${pair}". Expected Name=Value.`);
  }
  return [pair.slice(0, idx), pair.slice(idx + 1)];
}

async function runMcpProxyCommand(args: ParsedArgs): Promise<void> {
  const url = stringFlag(args.flags, "url");
  if (!url) throw new Error("mcp-proxy requires --url <http-url>");

  const headers: Record<string, string> = {};
  for (const item of multiFlag(args.multiFlags, "header")) {
    const [key, value] = splitKeyValuePair(item, "--header");
    headers[key] = value;
  }

  const headerEnvs: HeaderEnvMapping[] = [];
  for (const item of multiFlag(args.multiFlags, "header-env")) {
    const [name, envVar] = splitKeyValuePair(item, "--header-env");
    headerEnvs.push({ name, envVar });
  }

  const autostartB64 = stringFlag(args.flags, "autostart-b64");
  const autostartRaw = autostartB64
    ? decodeBase64(autostartB64)
    : stringFlag(args.flags, "autostart");
  const autostart = parseAutostartSpec(autostartRaw);
  const startupRaw = stringFlag(args.flags, "startup-timeout-ms");
  const oauthTimeoutRaw = stringFlag(args.flags, "oauth-timeout-ms");

  await runMcpProxyStdio({
    url,
    headers,
    headerEnvs,
    tokenEnv: stringFlag(args.flags, "token-env"),
    tokenFiles: multiFlag(args.multiFlags, "token-file"),
    autostart,
    healthUrl: stringFlag(args.flags, "health-url"),
    startupTimeoutMs: startupRaw ? Number(startupRaw) : undefined,
    oauth: args.flags.get("oauth") === true,
    oauthOptions: {
      clientId: stringFlag(args.flags, "oauth-client-id"),
      scope: stringFlag(args.flags, "oauth-scope"),
      timeoutMs: oauthTimeoutRaw ? Number(oauthTimeoutRaw) : undefined,
      deviceCode: args.flags.get("oauth-device") === true,
    },
  });
}

async function runApproveCommand(args: ParsedArgs): Promise<void> {
  const sub = args.positional[1];
  const asJson = args.flags.get("json") === true;
  switch (sub) {
    case "enroll": {
      const label = stringFlag(args.flags, "label");
      const timeoutRaw = stringFlag(args.flags, "timeout-ms");
      const cred = await runStandaloneEnrollFlow({
        label,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(cred, null, 2)}\n`);
      } else {
        process.stdout.write(`Enrolled passkey ${cred.id} (${cred.label}, alg=${cred.alg})\n`);
      }
      return;
    }
    case "list": {
      const creds = listPasskeys();
      if (asJson) {
        process.stdout.write(`${JSON.stringify(creds, null, 2)}\n`);
        return;
      }
      if (creds.length === 0) {
        process.stdout.write(
          "No passkeys enrolled. Run `litemcp approve enroll` to register one.\n",
        );
        return;
      }
      for (const c of creds) {
        process.stdout.write(
          `${c.id}  ${c.label}  alg=${c.alg}  signCount=${c.signCount}  ${c.createdAt}\n`,
        );
      }
      return;
    }
    case "revoke": {
      const id = args.positional[2];
      if (!id) throw new Error("approve revoke requires <id>");
      const removed = revokePasskey(id);
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ id, removed }, null, 2)}\n`);
      } else {
        process.stdout.write(removed ? `Revoked passkey ${id}\n` : `Passkey ${id} not found\n`);
      }
      if (!removed) process.exitCode = 1;
      return;
    }
    case "request": {
      const tool = stringFlag(args.flags, "tool");
      const summary = stringFlag(args.flags, "summary");
      if (!tool || !summary)
        throw new Error("approve request requires --tool <name> and --summary <text>");
      const argsRaw = stringFlag(args.flags, "args-json");
      const parsedArgs = argsRaw ? (JSON.parse(argsRaw) as Record<string, unknown>) : undefined;
      const modeRaw = stringFlag(args.flags, "mode");
      const mode: ApprovalMode | undefined =
        modeRaw === "auto" ||
        modeRaw === "passkey" ||
        modeRaw === "native-os" ||
        modeRaw === "typed"
          ? modeRaw
          : undefined;
      const ttlRaw = stringFlag(args.flags, "ttl-ms");
      const receipt = await requestHumanApproval(
        {
          tool,
          summary,
          args: parsedArgs,
          scope: stringFlag(args.flags, "scope"),
          price: stringFlag(args.flags, "price"),
        },
        { mode, ttlMs: ttlRaw ? Number(ttlRaw) : undefined },
      );
      if (asJson) {
        process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
      } else {
        process.stdout.write(
          `${receipt.status.toUpperCase()}  id=${receipt.id}  method=${receipt.method ?? "none"}  hash=${receipt.actionHash.slice(0, 16)}\n`,
        );
      }
      if (receipt.status !== "approved") process.exitCode = 1;
      return;
    }
    default:
      throw new Error(
        `Unknown approve subcommand "${sub ?? ""}". Expected: enroll, list, revoke, request.`,
      );
  }
}

async function runServeCommand(args: ParsedArgs): Promise<void> {
  const configPath = stringFlag(args.flags, "config");
  if (!configPath) throw new Error("serve requires --config <path>");
  const portRaw = stringFlag(args.flags, "port");
  const relayTokenEnv = stringFlag(args.flags, "relay-token-env");
  const relayToken = relayTokenEnv ? process.env[relayTokenEnv]?.trim() : undefined;
  const idleRaw = stringFlag(args.flags, "idle-timeout-ms");
  const backendIdleRaw = stringFlag(args.flags, "backend-idle-ms");
  const providerId = parseDecisionProvider(
    stringFlag(args.flags, "provider") ?? process.env.LITEMCP_DECISION_PROVIDER?.trim(),
  );
  const fallbackProvider = parseFallbackProvider(
    stringFlag(args.flags, "fallback-provider") ??
      process.env.LITEMCP_CASCADE_FALLBACK_PROVIDER?.trim(),
  );
  const cascadeThreshold = parseOptionalNumberFlag(args.flags, "cascade-threshold");
  const cascadeMargin = parseOptionalNumberFlag(args.flags, "cascade-margin");
  const decisionProvider = providerId
    ? resolveDecisionProvider({
        provider: providerId,
        fallbackProvider,
        cascadeThreshold,
        cascadeMargin,
        baseUrl: stringFlag(args.flags, "base-url"),
        model: stringFlag(args.flags, "model"),
      })
    : undefined;
  const defaultSkillMode = parseSkillMode(stringFlag(args.flags, "skill-mode"));
  const defaultAdapterHint = stringFlag(args.flags, "adapter-hint")?.trim() || undefined;
  const metricsPath = stringFlag(args.flags, "metrics-file")?.trim() || undefined;
  await runServeCli({
    configPath,
    port: portRaw ? Number(portRaw) : undefined,
    tokenEnv: stringFlag(args.flags, "token-env"),
    tokenFile: stringFlag(args.flags, "token-file"),
    decisionProvider,
    defaultSkillMode,
    defaultAdapterHint,
    metricsPath,
    relayUrl: stringFlag(args.flags, "relay"),
    relayToken,
    idleTimeoutMs: idleRaw ? Number(idleRaw) : undefined,
    backendIdleTimeoutMs: backendIdleRaw ? Number(backendIdleRaw) : undefined,
  });
}

async function runDoctorCommand(args: ParsedArgs): Promise<void> {
  const dir = stringFlag(args.flags, "dir");
  const probeUrls = multiFlag(args.multiFlags, "probe-url");
  const probeTool = stringFlag(args.flags, "probe-tool");
  if (args.flags.has("probe-tool") && !probeTool) throw Error("--probe-tool requires route/tool");
  const report = await runDoctor({
    dir,
    probeUrls,
    probeTool,
    tokenEnv: stringFlag(args.flags, "token-env"),
  });

  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const check of report.checks) {
      const label = check.status.toUpperCase();
      process.stdout.write(`[${label}] ${check.id}: ${check.message}\n`);
      if (check.remediation) {
        process.stdout.write(`       Fix: ${check.remediation}\n`);
      }
    }
    process.stdout.write(
      `Summary: ${report.counts.pass} pass, ${report.counts.warn} warn, ${report.counts.fail} fail\n`,
    );
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}

function parseHarnessesCsv(raw: string | undefined): HarnessId[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length === 0) return undefined;
  return items.map((item) => parseHarness(item, "--harnesses"));
}

function readFixtureJson(fixturePath: string): Record<string, unknown> {
  const resolvedPath = resolve(fixturePath);
  const raw = readFileSync(resolvedPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in --fixture "${resolvedPath}": ${detail}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--fixture "${resolvedPath}" must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

async function runHooksCommand(args: ParsedArgs): Promise<void> {
  const action = args.positional[1];
  const repoDir = args.positional[2] ?? process.cwd();
  const asJson = args.flags.get("json") === true;

  switch (action) {
    case "init": {
      const result = initStandaloneHooksConfig(repoDir, {
        path: stringFlag(args.flags, "config"),
        force: args.flags.get("force") === true,
        harnesses: parseHarnessesCsv(stringFlag(args.flags, "harnesses")),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      process.stdout.write(
        `Initialized hooks config at ${result.path} (${result.config.hooks.length} hooks).\n`,
      );
      return;
    }
    case "install": {
      const bridgeSelf = args.flags.get("bridge-self") === true;
      const bridgeCmd = stringFlag(args.flags, "bridge-cmd");
      if (bridgeSelf && bridgeCmd) {
        throw new Error("hooks install cannot combine --bridge-self with --bridge-cmd");
      }
      const result = installRepoHooks(repoDir, {
        configPath: stringFlag(args.flags, "config"),
        harnesses: parseHarnessesCsv(stringFlag(args.flags, "harnesses")),
        bridgeSelf,
        bridgeCmd,
        dryRun: args.flags.get("dry-run") === true,
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      const prefix = result.dryRun ? "[dry-run] " : "";
      for (const entry of result.harnesses) {
        const events = entry.events.length > 0 ? entry.events.join(", ") : "none";
        process.stdout.write(
          `${prefix}Installed ${entry.harness} (${entry.hookCount} targets; events: ${events}) -> ${entry.configFile}\n`,
        );
      }
      return;
    }
    case "uninstall": {
      const result = uninstallRepoHooks(repoDir, {
        harnesses: parseHarnessesCsv(stringFlag(args.flags, "harnesses")),
        dryRun: args.flags.get("dry-run") === true,
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      const prefix = result.dryRun ? "[dry-run] " : "";
      if (result.filesModified.length === 0 && result.filesRemoved.length === 0) {
        process.stdout.write(`${prefix}No litemcp-managed hooks found in ${result.repoDir}.\n`);
        return;
      }
      for (const file of result.filesModified) {
        process.stdout.write(`${prefix}Cleaned ${file}\n`);
      }
      for (const file of result.filesRemoved) {
        process.stdout.write(`${prefix}Removed ${file}\n`);
      }
      return;
    }
    case "list": {
      const result = listRepoHooks(repoDir, {
        configPath: stringFlag(args.flags, "config"),
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      process.stdout.write(`Config: ${result.configPath ?? "(none)"}\n`);
      if (result.hooks.length === 0) {
        process.stdout.write("Hooks: (none)\n");
      } else {
        for (const hook of result.hooks) {
          const state = hook.enabled ? "enabled" : "disabled";
          const target =
            hook.kind === "builtin" ? `builtin:${hook.builtin}` : `cmd:${hook.command}`;
          process.stdout.write(
            `  [${state}] ${hook.id} (${target}) events=${hook.events.join(",") || "none"} failClosed=${hook.failClosed}\n`,
          );
        }
      }
      process.stdout.write("Harnesses:\n");
      for (const item of result.installedHarnesses) {
        process.stdout.write(
          `  ${item.harness}: ${item.installed ? "installed" : "not installed"} (${item.configFile})\n`,
        );
      }
      return;
    }
    case "test": {
      const event = parseEvent(stringFlag(args.flags, "event"));
      if (!event) {
        throw new Error("hooks test requires --event <canonical-event>");
      }
      const harnessRaw = stringFlag(args.flags, "harness");
      const harness = harnessRaw ? parseHarness(harnessRaw, "--harness") : undefined;
      const fixturePath = stringFlag(args.flags, "fixture");
      const rawInput = fixturePath ? readFixtureJson(fixturePath) : undefined;
      const result = await testRepoHooks(repoDir, {
        event,
        harness,
        configPath: stringFlag(args.flags, "config"),
        command: stringFlag(args.flags, "command"),
        filePath: stringFlag(args.flags, "path"),
        toolName: stringFlag(args.flags, "tool"),
        rawInput,
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      process.stdout.write(
        `Decision: ${result.decision} (event=${result.event}, harness=${result.harness}, exitCode=${result.exitCode}, duration=${result.durationMs}ms)\n`,
      );
      process.stdout.write(
        `Matched hooks: ${result.matchedHookIds.length > 0 ? result.matchedHookIds.join(", ") : "none"}\n`,
      );
      const reason =
        typeof result.stdoutJson.reason === "string"
          ? result.stdoutJson.reason
          : typeof result.stdoutJson.agentMessage === "string"
            ? result.stdoutJson.agentMessage
            : undefined;
      if (reason) {
        process.stdout.write(`Reason: ${reason}\n`);
      }
      return;
    }
    default:
      throw new Error(
        `Unknown hooks subcommand "${action ?? ""}". Expected one of: init, install, uninstall, list, test.\n\n${usage()}`,
      );
  }
}

async function runAddCommand(args: ParsedArgs): Promise<void> {
  const spec = args.positional[1];
  if (!spec) throw new Error("add requires <spec>");
  const workspaceDir = args.positional[2] ?? process.cwd();
  const registries: Record<string, RegistryConfig> = {};
  for (const item of multiFlag(args.multiFlags, "registry")) {
    const [name, url] = splitKeyValuePair(item, "--registry");
    registries[name] = { type: "sparse-index", url };
  }
  const result = await addDependency(workspaceDir, spec, {
    name: stringFlag(args.flags, "name"),
    registries: Object.keys(registries).length > 0 ? registries : undefined,
  });
  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `Added ${result.added.name} (${result.added.range}); resolved ${result.graph.order.length} package(s) -> ${result.lockfilePath}\n`,
  );
  for (const esc of result.escalations) {
    process.stdout.write(`  [${esc.severity.toUpperCase()}] ${esc.message}\n`);
  }
}

async function runRemoveCommand(args: ParsedArgs): Promise<void> {
  const name = args.positional[1];
  if (!name) throw new Error("remove requires <name>");
  const workspaceDir = args.positional[2] ?? process.cwd();
  const result = await removeDependency(workspaceDir, name);
  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `Removed ${result.removed}; ${result.graph.order.length} package(s) remain in ${result.lockfilePath}\n`,
  );
}

async function runInstallCommand(args: ParsedArgs): Promise<void> {
  const workspaceDir = args.positional[1] ?? process.cwd();
  const toRaw = stringFlag(args.flags, "to");
  const outDir = stringFlag(args.flags, "out");
  const to = toRaw ? parseHarnessesCsv(toRaw) : undefined;
  if (to && !outDir) {
    throw new Error("install --to requires --out <dir>");
  }
  const result = await installDependencies(workspaceDir, {
    frozenLockfile: args.flags.get("frozen-lockfile") === true,
    to,
    outDir,
    multiplex: args.flags.get("multiplex") === true,
  });
  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `Installed ${result.graph.order.length} package(s) (${result.frozenLockfile ? "frozen" : "resolved"}) -> ${result.lockfilePath}\n`,
  );
}

async function runGraphCommand(args: ParsedArgs): Promise<void> {
  const workspaceDir = args.positional[1] ?? process.cwd();
  const graph = await inspectDependencyGraph(workspaceDir);
  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(graph, null, 2)}\n`);
    return;
  }
  process.stdout.write(formatDependencyGraph(graph));
}

async function runAuditCommand(args: ParsedArgs): Promise<void> {
  const workspaceDir = args.positional[1] ?? process.cwd();
  const report = runWorkspaceAudit(workspaceDir);
  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`Audited ${report.checkedPackages} package(s): ok=${report.ok}\n`);
    for (const esc of report.escalations) {
      process.stdout.write(`  [${esc.severity.toUpperCase()}] ${esc.message}\n`);
    }
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

async function runPublishIndexCommand(args: ParsedArgs): Promise<void> {
  const suiteDir = args.positional[1];
  if (!suiteDir) throw new Error("publish-index requires <suite-dir>");
  const outPath = stringFlag(args.flags, "out");
  const index = buildSparseIndex(suiteDir, {
    name: stringFlag(args.flags, "name"),
    gitUrl: stringFlag(args.flags, "git-url"),
    gitRef: stringFlag(args.flags, "git-ref"),
    outPath,
  });
  if (args.flags.get("json") === true || !outPath) {
    process.stdout.write(`${JSON.stringify(index, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `Published sparse index "${index.name}" (${Object.keys(index.packages).length} packages) -> ${resolve(outPath)}\n`,
  );
}

function parseOptionalNumberFlag(
  flags: Map<string, string | boolean>,
  key: string,
): number | undefined {
  const raw = stringFlag(flags, key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --${key} "${raw}". Expected a finite number.`);
  }
  return parsed;
}

function parseOptionalBoolFlag(
  flags: Map<string, string | boolean>,
  key: string,
): boolean | undefined {
  const raw = flags.get(key);
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean") return raw;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`Invalid --${key} "${raw}". Expected true or false.`);
}

async function runRouteCommand(args: ParsedArgs): Promise<void> {
  const query = args.positional[1]?.trim();
  if (!query) throw new Error("route requires <query>");
  const source = stringFlag(args.flags, "source");
  if (!source) throw new Error("route requires --source <suite-or-index>");

  const providerId = parseDecisionProvider(stringFlag(args.flags, "provider"));
  const fallbackProvider = parseFallbackProvider(stringFlag(args.flags, "fallback-provider"));
  const cascadeThreshold = parseOptionalNumberFlag(args.flags, "cascade-threshold");
  const cascadeMargin = parseOptionalNumberFlag(args.flags, "cascade-margin");
  const skillMode = parseSkillMode(stringFlag(args.flags, "skill-mode"));
  const adapterHint = stringFlag(args.flags, "adapter-hint")?.trim() || undefined;
  const topKExperts = parseOptionalNumberFlag(args.flags, "top-k-experts");
  const topKTools = parseOptionalNumberFlag(args.flags, "top-k-tools");
  const threshold = parseOptionalNumberFlag(args.flags, "threshold");
  const includeWrite = parseOptionalBoolFlag(args.flags, "include-write");
  const includePrivileged = parseOptionalBoolFlag(args.flags, "include-privileged");

  const experts = buildExpertsFromSource(source);
  const provider = resolveDecisionProvider({
    provider: providerId,
    fallbackProvider,
    cascadeThreshold,
    cascadeMargin,
    baseUrl: stringFlag(args.flags, "base-url"),
    model: stringFlag(args.flags, "model"),
  });
  const decision = await routeQuery(
    experts,
    {
      query,
      topKExperts,
      topKTools,
      threshold,
      includeWrite,
      includePrivileged,
      skillMode,
      adapterHint,
    },
    provider,
  );

  if (args.flags.get("json") === true) {
    process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
    return;
  }

  const hybridInfo = ` | skillMode=${decision.skillMode} includeSkillDocs=${decision.includeSkillDocs} compactSchemasOnly=${decision.compactSchemasOnly}${decision.adapterHint ? ` adapterHint=${decision.adapterHint}` : ""}`;
  process.stdout.write(
    `Provider: ${decision.provider} (${decision.latencyMs}ms) | write=${decision.policyFlags.requiresWrite} (${decision.policyFlags.writeScore.toFixed(2)}) privileged=${decision.policyFlags.requiresPrivileged} (${decision.policyFlags.privilegedScore.toFixed(2)})${hybridInfo}\n`,
  );
  if (decision.activatedExperts.length === 0) {
    process.stdout.write("Activated experts: (none)\n");
    return;
  }
  process.stdout.write(`Activated experts (${decision.activatedExperts.length}):\n`);
  for (const expert of decision.activatedExperts) {
    const toolsText =
      expert.tools.length > 0
        ? ` tools=[${expert.tools.map((t) => `${t.name}:${t.score.toFixed(2)}`).join(", ")}]`
        : "";
    process.stdout.write(
      `  - ${expert.name} (score=${expert.score.toFixed(2)}, tiers=${expert.tiers.join(",")})${toolsText}\n`,
    );
  }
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
    case "mcp-proxy":
      await runMcpProxyCommand(args);
      return;
    case "serve":
      await runServeCommand(args);
      return;
    case "approve":
      await runApproveCommand(args);
      return;
    case "doctor":
      await runDoctorCommand(args);
      return;
    case "hooks":
      await runHooksCommand(args);
      return;
    case "add":
      await runAddCommand(args);
      return;
    case "remove":
      await runRemoveCommand(args);
      return;
    case "install":
      await runInstallCommand(args);
      return;
    case "graph":
      await runGraphCommand(args);
      return;
    case "audit":
      await runAuditCommand(args);
      return;
    case "publish-index":
      await runPublishIndexCommand(args);
      return;
    case "route":
      await runRouteCommand(args);
      return;
    default:
      throw new Error(`Unknown subcommand "${subcommand}".\n\n${usage()}`);
  }
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url);
  }
}

if (isDirectCliRun()) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
