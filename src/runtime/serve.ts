import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  asString,
  parseMcpServersMap,
  resolveCwdPath,
  resolveRootTokens,
} from "../adapters/shared.ts";
import { discoverPlugins, readPlugin } from "../compiler.ts";
import { createLogger } from "../logger.ts";
import type { McpPermissionTier } from "../registry/types.ts";
import { createMetaRouterHandler, routeQuery } from "../router/moe.ts";
import { resolveDecisionProvider } from "../router/providers.ts";
import type {
  DecisionProvider,
  ExpertToolInfo,
  McpExpert,
  RouteDecision,
  RouteRequest,
  SkillMode,
} from "../router/types.ts";
import type { CanonicalMcpServer } from "../types.ts";
import {
  ApprovalBroker,
  listPasskeys,
  renderApproveHtml,
  type WebAuthnAssertionPayload,
} from "./approval.ts";
import {
  EventBus,
  type HubEvent,
  isValidTopicFilter,
  isWebhookProvider,
  normalizeWebhookEvent,
  type RelayClientHandle,
  startEventRelayClient,
  verifyWebhookSignature,
  type WebhookSecrets,
} from "./events.ts";
import { expandHomePath } from "./proxy.ts";

const log = createLogger("litemcp:serve");

export const DEFAULT_SERVE_PORT = 47821;
const MAX_BODY_BYTES = 1_000_000;
const REFUSAL_LOG_INTERVAL_MS = 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const ROUTE_NAME_RE = /^[A-Za-z0-9._-]+$/;

export interface StdioBackendSpec {
  name: string;
  command: string;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
}

export type RpcHandler = (msg: Record<string, unknown>) => Promise<unknown> | unknown;

export interface ServeHubOptions {
  token: string;
  port?: number | undefined;
  backends?: StdioBackendSpec[] | undefined;
  handlers?: Record<string, RpcHandler> | undefined;
  /** Optional route aliases mapping declared MCP server names (e.g. `ops-models-read`) to mounted route names (e.g. `models`). */
  aliases?: Record<string, string> | undefined;
  routerExperts?: McpExpert[] | undefined;
  decisionProvider?: DecisionProvider | undefined;
  defaultSkillMode?: SkillMode | undefined;
  defaultAdapterHint?: string | undefined;
  /** Optional JSONL file path for privacy-safe routing telemetry (no raw query text). */
  metricsPath?: string | undefined;
  requestTimeoutMs?: number | undefined;
  eventBus?: EventBus | undefined;
  webhookSecrets?: WebhookSecrets | undefined;
  relayUrl?: string | undefined;
  relayToken?: string | undefined;
  passkeyStorePath?: string | undefined;
  /** Automatically shut down the hub after this many ms of inactivity (0 or omitted disables). */
  idleTimeoutMs?: number | undefined;
  /** Automatically stop idle stdio backend child processes after this many ms of inactivity (0 or omitted disables). */
  backendIdleTimeoutMs?: number | undefined;
  onShutdown?: (() => void) | undefined;
}

interface PendingRpc {
  originalId: unknown;
  timer: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

class StdioMcpBackend {
  private readonly spec: StdioBackendSpec;
  private readonly timeoutMs: number;
  private child: ChildProcessWithoutNullStreams | undefined;
  private draining = false;
  private stdoutBuffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private lastUsedAt = Date.now();

  constructor(spec: StdioBackendSpec, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.spec = spec;
    this.timeoutMs = timeoutMs;
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
    if (this.draining) throw new Error(`Backend "${this.spec.name}" is draining after timeout`);
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...this.spec.env };
    const child = spawn(this.spec.command, this.spec.args ?? [], {
      cwd: this.spec.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.stdoutBuffer += chunk;
      let idx = this.stdoutBuffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.stdoutBuffer.slice(0, idx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        if (line) this.handleStdoutLine(line);
        idx = this.stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const text = chunk.trim();
      if (text) log.debug(`backend:${this.spec.name} stderr: ${text}`);
    });

    const failPending = (reason: string): void => {
      if (this.child !== child) return;
      this.draining = false;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
      this.stdoutBuffer = "";
      if (this.child === child) this.child = undefined;
    };

    child.stdin.on("error", () => {
      if (this.child === child) this.close();
    });
    child.on("error", (err) => {
      failPending(`Backend "${this.spec.name}" error: ${err.message}`);
    });
    child.on("exit", (code) => {
      failPending(`Backend "${this.spec.name}" exited with code ${String(code)}`);
    });

    this.child = child;
    return child;
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
    const entry = Number.isInteger(numericId) ? this.pending.get(numericId) : undefined;
    if (!entry) return;

    clearTimeout(entry.timer);
    this.pending.delete(numericId);
    entry.resolve({ ...msg, id: entry.originalId });
    if (this.draining && this.pending.size === 0) this.close();
  }

  async call(message: Record<string, unknown>): Promise<unknown> {
    this.lastUsedAt = Date.now();
    const child = this.ensureProcess();
    const hasId = "id" in message && message.id !== undefined;
    if (!hasId) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return undefined;
    }

    const internalId = this.nextId;
    this.nextId += 1;
    const forwarded = { ...message, id: internalId };

    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(internalId)) return;
        this.draining = true;
        if (this.pending.size === 0) this.close();
        rejectPromise(new Error(`Backend "${this.spec.name}" timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      this.pending.set(internalId, {
        originalId: message.id,
        timer,
        resolve: resolvePromise,
        reject: rejectPromise,
      });

      child.stdin.write(`${JSON.stringify(forwarded)}\n`);
    });
  }

  reapIfIdle(nowMs: number, idleMs: number): boolean {
    if (idleMs <= 0 || !this.child || this.pending.size > 0) return false;
    if (nowMs - this.lastUsedAt < idleMs) return false;
    log.info(`Scaling idle stdio backend "${this.spec.name}" to zero`, {
      idleMs: nowMs - this.lastUsedAt,
    });
    this.close();
    return true;
  }

  close(): void {
    this.draining = false;
    this.stdoutBuffer = "";
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Backend "${this.spec.name}" shutting down`));
      this.pending.delete(id);
    }
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      this.child.kill();
    }
    this.child = undefined;
  }
}

export function defaultServeTokenPath(): string {
  return join(homedir(), ".litemcp", "serve.token");
}

/** Resolve serve bearer token from env or token file, creating a `0600` token if missing. */
export function resolveOrCreateServeToken(
  tokenEnv = "LITEMCP_MCP_TOKEN",
  tokenFile = defaultServeTokenPath(),
): string {
  const fromEnv = process.env[tokenEnv]?.trim();
  if (fromEnv) return fromEnv;

  const expanded = expandHomePath(tokenFile);
  if (existsSync(expanded)) {
    const existing = readFileSync(expanded, "utf8").trim();
    if (existing) return existing;
  }

  const generated = randomBytes(32).toString("hex");
  mkdirSync(dirname(expanded), { recursive: true, mode: 0o700 });
  writeFileSync(expanded, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(expanded, 0o600);
  } catch {
    // Windows ACLs govern home-directory ownership.
  }
  return generated;
}

export interface LoadedServeConfig {
  handlers: Record<string, RpcHandler>;
  backends: StdioBackendSpec[];
  aliases: Record<string, string>;
  portEnv?: string | undefined;
  tokenFile?: string | undefined;
}

interface ParsedSuiteManifest {
  suiteRoot: string;
  manifestPath: string;
  doc: Record<string, unknown>;
}

function assertValidRouteName(name: string, context: string): void {
  if (!ROUTE_NAME_RE.test(name)) {
    throw new Error(`Invalid MCP route name "${name}" in ${context}`);
  }
}

function resolveEnvTokens(env: Record<string, string>, pluginDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(env)) {
    out[key] = resolveRootTokens(val, pluginDir);
  }
  return out;
}

function addStdioSpec(
  specsByName: Map<string, StdioBackendSpec>,
  server: CanonicalMcpServer,
  pluginDir: string | undefined,
  context: string,
): void {
  if (!server.command || server.disabled) return;
  assertValidRouteName(server.name, context);
  if (specsByName.has(server.name)) {
    throw new Error(`Duplicate MCP route name "${server.name}" in ${context}`);
  }
  specsByName.set(server.name, {
    name: server.name,
    command: pluginDir ? resolveRootTokens(server.command, pluginDir) : server.command,
    args: server.args?.map((arg) => (pluginDir ? resolveRootTokens(arg, pluginDir) : arg)),
    env: server.env
      ? pluginDir
        ? resolveEnvTokens(server.env, pluginDir)
        : server.env
      : undefined,
    cwd: server.cwd ? (pluginDir ? resolveCwdPath(server.cwd, pluginDir) : server.cwd) : undefined,
  });
}

function tryLoadSuiteManifest(absPath: string): ParsedSuiteManifest | undefined {
  let suiteRoot: string;
  let manifestPath: string;
  if (statSync(absPath).isFile()) {
    if (basename(absPath) !== "suite.json" || basename(dirname(absPath)) !== ".litemcp") {
      return undefined;
    }
    manifestPath = absPath;
    suiteRoot = dirname(dirname(absPath));
  } else {
    manifestPath = join(absPath, ".litemcp", "suite.json");
    if (!existsSync(manifestPath)) return undefined;
    suiteRoot = absPath;
  }

  const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${manifestPath}`);
  }
  return {
    suiteRoot,
    manifestPath,
    doc: parsed as Record<string, unknown>,
  };
}

function discoverSuitePluginDirs(suite: ParsedSuiteManifest): string[] {
  const rawPlugins = suite.doc.plugins;
  if (rawPlugins === undefined) {
    return discoverPlugins(suite.suiteRoot);
  }
  if (!Array.isArray(rawPlugins)) {
    throw new Error(`Expected "plugins" array in ${suite.manifestPath}`);
  }

  const dirs: string[] = [];
  for (const item of rawPlugins) {
    const source =
      typeof item === "string"
        ? item
        : item && typeof item === "object" && !Array.isArray(item)
          ? asString((item as Record<string, unknown>).source)
          : undefined;
    if (!source) continue;
    const target = resolve(suite.suiteRoot, source);
    if (existsSync(target)) {
      dirs.push(target);
    }
  }
  return dirs;
}

function readSuitePluginMcpServers(pluginDir: string): CanonicalMcpServer[] {
  if (existsSync(join(pluginDir, ".litemcp", "plugin.json"))) {
    return parseMcpServersMap(join(pluginDir, "mcp.json"));
  }
  return readPlugin(pluginDir).mcpServers;
}

/** Resolve a relative path strictly inside `suiteRoot`, rejecting traversal and symlink escapes. */
function resolveSafeSuiteSubpath(suiteRoot: string, rawRelPath: string, label: string): string {
  const trimmed = rawRelPath.trim();
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty relative path inside suite root`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`${label} contains null byte: "${rawRelPath}"`);
  }
  if (
    isAbsolute(trimmed) ||
    /^[A-Za-z]:/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new Error(`${label} must be a relative path inside suite root: "${rawRelPath}"`);
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    throw new Error(`${label} must not contain ".." path traversal: "${rawRelPath}"`);
  }

  const resolvedRoot = resolve(suiteRoot);
  const candidate = resolve(resolvedRoot, trimmed);
  const lexicalRel = relative(resolvedRoot, candidate);
  if (!lexicalRel || lexicalRel.split(/[\\/]/)[0] === ".." || isAbsolute(lexicalRel)) {
    throw new Error(`${label} escapes suite root: "${rawRelPath}"`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`${label} does not exist: ${candidate}`);
  }

  const realRoot = realpathSync(resolvedRoot);
  const realTarget = realpathSync(candidate);
  const realRel = relative(realRoot, realTarget);
  if (!realRel || realRel.split(/[\\/]/)[0] === ".." || isAbsolute(realRel)) {
    throw new Error(`${label} resolves outside suite root: "${rawRelPath}"`);
  }
  return realTarget;
}

/** Load stdio backend specs from either a JSON config (`mcpServers`/`servers`) or plugin suite dir. */
export function loadServeBackends(configPath: string): StdioBackendSpec[] {
  const absPath = resolve(expandHomePath(configPath));
  if (!existsSync(absPath)) {
    throw new Error(`Serve config path does not exist: ${absPath}`);
  }

  const specsByName = new Map<string, StdioBackendSpec>();
  const suite = tryLoadSuiteManifest(absPath);
  if (suite) {
    for (const pluginDir of discoverSuitePluginDirs(suite)) {
      for (const s of readSuitePluginMcpServers(pluginDir)) {
        addStdioSpec(specsByName, s, pluginDir, `suite plugin "${pluginDir}"`);
      }
    }
    return [...specsByName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  if (statSync(absPath).isFile()) {
    const raw = JSON.parse(readFileSync(absPath, "utf8")) as Record<string, unknown>;
    if (raw.mcpServers) {
      for (const s of parseMcpServersMap(absPath)) {
        addStdioSpec(specsByName, s, undefined, absPath);
      }
    } else if (raw.servers && typeof raw.servers === "object" && !Array.isArray(raw.servers)) {
      for (const [name, entry] of Object.entries(raw.servers as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const server = entry as Record<string, unknown>;
        if (typeof server.command === "string" && server.disabled !== true) {
          addStdioSpec(
            specsByName,
            {
              name,
              command: server.command,
              args: Array.isArray(server.args) ? (server.args as string[]) : undefined,
              env:
                server.env && typeof server.env === "object" && !Array.isArray(server.env)
                  ? (server.env as Record<string, string>)
                  : undefined,
              cwd: typeof server.cwd === "string" ? server.cwd : undefined,
            },
            undefined,
            absPath,
          );
        }
      }
    }
    return [...specsByName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  for (const pluginDir of discoverPlugins(absPath)) {
    const plugin = readPlugin(pluginDir);
    for (const s of plugin.mcpServers) {
      addStdioSpec(specsByName, s, pluginDir, `plugin "${pluginDir}"`);
    }
  }
  return [...specsByName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Load both in-process `hub.entry` handlers (from `.litemcp/suite.json`) and stdio backends. */
export async function loadServeHandlersAndBackends(configPath: string): Promise<LoadedServeConfig> {
  const absPath = resolve(expandHomePath(configPath));
  if (!existsSync(absPath)) {
    throw new Error(`Serve config path does not exist: ${absPath}`);
  }

  const backends = loadServeBackends(absPath);
  const suite = tryLoadSuiteManifest(absPath);
  if (!suite || suite.doc.hub === undefined) {
    return { handlers: {}, backends, aliases: {} };
  }

  const rawHub = suite.doc.hub;
  if (!rawHub || typeof rawHub !== "object" || Array.isArray(rawHub)) {
    throw new Error(`Invalid "hub" configuration in ${suite.manifestPath}: expected an object`);
  }
  const hubObj = rawHub as Record<string, unknown>;
  const portEnv = asString(hubObj.portEnv);
  const tokenFile = asString(hubObj.tokenFile);
  const rawEntry = hubObj.entry;

  const handlers: Record<string, RpcHandler> = {};
  if (rawEntry !== undefined) {
    if (typeof rawEntry !== "string") {
      throw new Error(
        `Invalid "hub.entry" in ${suite.manifestPath}: expected a relative path string`,
      );
    }
    const realEntry = resolveSafeSuiteSubpath(suite.suiteRoot, rawEntry, "hub.entry");
    if (!statSync(realEntry).isFile()) {
      throw new Error(`hub.entry must point to a file: ${realEntry}`);
    }

    const mod = (await import(pathToFileURL(realEntry).href)) as Record<string, unknown>;
    const builder =
      typeof mod.buildHubHandlers === "function"
        ? mod.buildHubHandlers
        : typeof mod.default === "function"
          ? mod.default
          : undefined;
    if (!builder) {
      throw new Error(
        `Hub entry "${rawEntry}" must export buildHubHandlers or a default builder function`,
      );
    }

    const realSuiteRoot = realpathSync(suite.suiteRoot);
    const built = await (builder as (ctx: { suiteRoot: string }) => Promise<unknown> | unknown)({
      suiteRoot: realSuiteRoot,
    });
    if (!built || typeof built !== "object" || Array.isArray(built)) {
      throw new Error(
        `Hub entry "${rawEntry}" builder must return a plain object mapping server names to handlers`,
      );
    }

    for (const [name, handler] of Object.entries(built)) {
      assertValidRouteName(name, `hub.entry "${rawEntry}"`);
      if (typeof handler !== "function") {
        throw new Error(`Hub handler "${name}" in "${rawEntry}" is not a function`);
      }
      handlers[name] = handler as RpcHandler;
    }
  }

  for (const backend of backends) {
    if (Object.hasOwn(handlers, backend.name)) {
      throw new Error(
        `Duplicate MCP route name "${backend.name}": defined by both hub.entry and stdio backend`,
      );
    }
  }

  const mountedNames = new Set<string>([...Object.keys(handlers), ...backends.map((b) => b.name)]);
  const aliases: Record<string, string> = {};
  for (const pluginDir of discoverSuitePluginDirs(suite)) {
    for (const server of readSuitePluginMcpServers(pluginDir)) {
      if (!server.url || server.disabled || !ROUTE_NAME_RE.test(server.name)) continue;
      if (!URL.canParse(server.url)) continue;
      const urlPath = new URL(server.url).pathname;
      const routeMatch = /^\/mcp\/([A-Za-z0-9._-]+)$/.exec(urlPath);
      const target = routeMatch?.[1];
      if (!target || target === server.name || !mountedNames.has(target)) continue;
      if (!mountedNames.has(server.name) && !Object.hasOwn(aliases, server.name)) {
        aliases[server.name] = target;
      }
    }
  }

  return { handlers, backends, aliases, portEnv, tokenFile };
}

function readHttpBodyBuffer(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    let bytes = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        rejectBody(new Error("Request body exceeds 1 MB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", rejectBody);
  });
}

async function readHttpBody(req: IncomingMessage): Promise<string> {
  return (await readHttpBodyBuffer(req)).toString("utf8");
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function writeSseEvent(res: ServerResponse, event: HubEvent): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`id: ${event.seq}\nevent: ${event.topic}\ndata: ${JSON.stringify(event)}\n\n`);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): void {
  if (body === undefined) {
    res.writeHead(status, { connection: "close", ...headers });
    res.end();
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json",
    connection: "close",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function inferHubServerTiers(
  serverName: string,
  allServerNames: ReadonlySet<string>,
  allToolsReadOnly = false,
): McpPermissionTier[] {
  const lower = serverName.toLowerCase();
  if (lower.includes("privileged") || lower.includes("admin")) return ["privileged"];
  if (lower.includes("write") || lower.includes("mutate")) return ["write"];
  if (lower.includes("read")) return ["read"];
  if (
    allServerNames.has(`${lower}-write`) ||
    allServerNames.has(`ops-${lower}-write`) ||
    allServerNames.has(`${lower}-mutate`) ||
    allServerNames.has(`ops-${lower}-mutate`)
  ) {
    return ["read"];
  }
  if (allToolsReadOnly) return ["read"];
  return ["write"];
}

function parseToolsListResult(rpcResponse: unknown): {
  tools: ExpertToolInfo[];
  allReadOnly: boolean;
} {
  if (!rpcResponse || typeof rpcResponse !== "object" || Array.isArray(rpcResponse)) {
    return { tools: [], allReadOnly: false };
  }
  const rec = rpcResponse as Record<string, unknown>;
  const result = rec.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { tools: [], allReadOnly: false };
  }
  const rawTools = (result as Record<string, unknown>).tools;
  if (!Array.isArray(rawTools)) return { tools: [], allReadOnly: false };

  const tools: ExpertToolInfo[] = [];
  let allReadOnly = true;
  for (const item of rawTools) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const toolObj = item as Record<string, unknown>;
    if (typeof toolObj.name !== "string" || !toolObj.name.trim()) continue;
    const description = typeof toolObj.description === "string" ? toolObj.description : undefined;
    const inputSchema =
      toolObj.inputSchema &&
      typeof toolObj.inputSchema === "object" &&
      !Array.isArray(toolObj.inputSchema)
        ? (toolObj.inputSchema as Record<string, unknown>)
        : undefined;
    const annotations =
      toolObj.annotations &&
      typeof toolObj.annotations === "object" &&
      !Array.isArray(toolObj.annotations)
        ? (toolObj.annotations as Record<string, unknown>)
        : undefined;
    if (annotations?.readOnlyHint !== true) allReadOnly = false;
    tools.push({
      name: toolObj.name,
      ...(description !== undefined ? { description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    });
  }
  return { tools, allReadOnly: tools.length > 0 && allReadOnly };
}

const VALID_SKILL_MODES = new Set<SkillMode>(["full", "routed", "lora-hybrid"]);

function parseRouteRequestBody(raw: unknown): RouteRequest | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "route body must be a JSON object";
  }
  const rec = raw as Record<string, unknown>;
  const query = typeof rec.query === "string" ? rec.query.trim() : "";
  if (!query) {
    return "route body requires non-empty string query";
  }
  let skillMode: SkillMode | undefined;
  if (rec.skillMode !== undefined) {
    if (typeof rec.skillMode !== "string" || !VALID_SKILL_MODES.has(rec.skillMode as SkillMode)) {
      return 'route body "skillMode" must be one of: full, routed, lora-hybrid';
    }
    skillMode = rec.skillMode as SkillMode;
  }
  let adapterHint: string | undefined;
  if (rec.adapterHint !== undefined) {
    if (typeof rec.adapterHint !== "string") {
      return 'route body "adapterHint" must be a string';
    }
    adapterHint = rec.adapterHint.trim() || undefined;
  }
  return {
    query,
    topKExperts:
      typeof rec.topKExperts === "number" && Number.isFinite(rec.topKExperts)
        ? rec.topKExperts
        : undefined,
    topKTools:
      typeof rec.topKTools === "number" && Number.isFinite(rec.topKTools)
        ? rec.topKTools
        : undefined,
    threshold:
      typeof rec.threshold === "number" && Number.isFinite(rec.threshold)
        ? rec.threshold
        : undefined,
    includeWrite: typeof rec.includeWrite === "boolean" ? rec.includeWrite : undefined,
    includePrivileged:
      typeof rec.includePrivileged === "boolean" ? rec.includePrivileged : undefined,
    activeExperts: Array.isArray(rec.activeExperts)
      ? rec.activeExperts.filter((item): item is string => typeof item === "string")
      : undefined,
    skillMode,
    adapterHint,
  };
}

export interface ServeHubHandle {
  server: Server;
  close(): Promise<void>;
  serverNames: string[];
  events: EventBus;
}

/** Create the canonical loopback Streamable HTTP MCP hub hosting stdio or handler backends. */
export function createServeHub(options: ServeHubOptions): ServeHubHandle {
  const backends = new Map<string, StdioMcpBackend>();
  const handlers = new Map<string, RpcHandler>();
  const aliases = new Map<string, string>();
  const eventBus = options.eventBus ?? new EventBus();
  const webhookSecrets = options.webhookSecrets ?? {};
  const sseClients = new Set<ServerResponse>();
  let relayClient: RelayClientHandle | undefined;
  if (options.relayUrl) {
    relayClient = startEventRelayClient({
      url: options.relayUrl,
      token: options.relayToken,
      bus: eventBus,
    });
  }

  for (const [name, handler] of Object.entries(options.handlers ?? {})) {
    assertValidRouteName(name, "handlers");
    if (handlers.has(name)) {
      throw new Error(`Duplicate MCP route name "${name}" in handlers`);
    }
    handlers.set(name, handler);
  }

  for (const spec of options.backends ?? []) {
    assertValidRouteName(spec.name, "backends");
    if (backends.has(spec.name)) {
      throw new Error(`Duplicate MCP route name "${spec.name}" in backends`);
    }
    if (handlers.has(spec.name)) {
      throw new Error(
        `Duplicate MCP route name "${spec.name}": collides between handler and stdio backend`,
      );
    }
    const backend = new StdioMcpBackend(spec, options.requestTimeoutMs);
    backends.set(spec.name, backend);
    handlers.set(spec.name, (msg) => backend.call(msg));
  }

  for (const [alias, target] of Object.entries(options.aliases ?? {})) {
    assertValidRouteName(alias, "aliases");
    assertValidRouteName(target, "aliases");
    if (handlers.has(target) && !handlers.has(alias)) {
      aliases.set(alias, target);
    }
  }

  const resolveHandler = (name: string): RpcHandler | undefined => {
    const direct = handlers.get(name);
    if (direct) return direct;
    const aliased = aliases.get(name);
    if (aliased) return handlers.get(aliased);
    const hyphenated = name.replaceAll("_", "-");
    if (hyphenated !== name) {
      const normalizedDirect = handlers.get(hyphenated);
      if (normalizedDirect) return normalizedDirect;
      const normalizedAlias = aliases.get(hyphenated);
      if (normalizedAlias) return handlers.get(normalizedAlias);
    }
    return undefined;
  };

  const decisionProvider = options.decisionProvider ?? resolveDecisionProvider();
  let synthesizedExpertsCache: McpExpert[] | undefined;

  const getRouterExperts = async (): Promise<McpExpert[]> => {
    if (options.routerExperts) {
      return options.routerExperts;
    }
    if (synthesizedExpertsCache) {
      return synthesizedExpertsCache;
    }
    const entries = [...handlers.entries()].sort(([a], [b]) => a.localeCompare(b));
    const allServerNames = new Set(entries.map(([name]) => name.toLowerCase()));
    const experts = await Promise.all(
      entries.map(async ([name, handler]): Promise<McpExpert> => {
        let tools: ExpertToolInfo[] = [];
        let allReadOnly = false;
        try {
          const response = await handler({
            jsonrpc: "2.0",
            id: `__litemcp_router_tools_${name}`,
            method: "tools/list",
            params: {},
          });
          const parsed = parseToolsListResult(response);
          tools = parsed.tools;
          allReadOnly = parsed.allReadOnly;
        } catch {
          tools = [];
        }
        return {
          name,
          tiers: inferHubServerTiers(name, allServerNames, allReadOnly),
          tools,
        };
      }),
    );
    synthesizedExpertsCache = experts;
    return experts;
  };

  const metricsPath = options.metricsPath ? expandHomePath(options.metricsPath) : undefined;
  let metricsDirReady = false;
  const recordRouteMetric = (
    decision: RouteDecision,
    totalExperts: number,
    source: "http" | "mcp",
  ): void => {
    if (!metricsPath) return;
    const entry = {
      ts: new Date().toISOString(),
      source,
      provider: decision.provider,
      skillMode: decision.skillMode,
      latencyMs: Number(decision.latencyMs.toFixed(2)),
      totalExperts,
      activatedExperts: decision.activatedExperts.map((e) => e.name),
      activatedToolCount: decision.activatedExperts.reduce((acc, e) => acc + e.tools.length, 0),
      includeSkillDocs: decision.includeSkillDocs,
      requiresWrite: decision.policyFlags.requiresWrite,
      requiresPrivileged: decision.policyFlags.requiresPrivileged,
    };
    const write = async () => {
      if (!metricsDirReady) {
        await mkdir(dirname(metricsPath), { recursive: true });
        metricsDirReady = true;
      }
      await appendFile(metricsPath, `${JSON.stringify(entry)}\n`, "utf8");
    };
    void write().catch(() => {
      // Telemetry is best-effort and must never fail routing requests.
    });
  };

  let routerCallSeq = 1;
  const metaRouterHandler = createMetaRouterHandler({
    getExperts: getRouterExperts,
    provider: decisionProvider,
    defaultSkillMode: options.defaultSkillMode,
    defaultAdapterHint: options.defaultAdapterHint,
    onDecision: (decision, totalExperts) => recordRouteMetric(decision, totalExperts, "mcp"),
    invokeTool: async (serverName, toolName, toolArgs) => {
      const targetHandler = resolveHandler(serverName);
      if (!targetHandler) {
        throw new Error(`Unknown MCP server "${serverName}"`);
      }
      const callId = `__litemcp_router_call_${routerCallSeq}`;
      routerCallSeq += 1;
      const rpcRes = await targetHandler({
        jsonrpc: "2.0",
        id: callId,
        method: "tools/call",
        params: { name: toolName, arguments: toolArgs },
      });
      if (rpcRes && typeof rpcRes === "object" && !Array.isArray(rpcRes)) {
        const rec = rpcRes as Record<string, unknown>;
        if (rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)) {
          const errObj = rec.error as Record<string, unknown>;
          throw new Error(
            typeof errObj.message === "string"
              ? errObj.message
              : `Tool call failed on server "${serverName}"`,
          );
        }
        if ("result" in rec) {
          return rec.result;
        }
      }
      return rpcRes;
    },
  });

  const expectedBearer = Buffer.from(`Bearer ${options.token}`, "utf8");
  const approvalBroker = new ApprovalBroker({
    storePath: options.passkeyStorePath,
    rpId: "localhost",
    onTransition: (receipt) => {
      eventBus.publish({
        topic: `approval.${receipt.status}`,
        source: "litemcp:approval",
        payload: { ...receipt },
      });
    },
  });
  const isAuthorized = (req: IncomingMessage): boolean => {
    const authBuf = Buffer.from(req.headers.authorization ?? "", "utf8");
    return authBuf.length === expectedBearer.length && timingSafeEqual(authBuf, expectedBearer);
  };

  const isLoopbackHost = (req: IncomingMessage): boolean => {
    const port = req.socket.localPort;
    const host = req.headers.host ?? "";
    return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  };

  const lastRefused = new Map<string, { at: number; suppressed: number }>();
  const refuse = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    reason: string,
    extraHeaders: Record<string, string> = {},
  ): void => {
    const auth = req.headers.authorization;
    const authState = !auth
      ? "none"
      : isAuthorized(req)
        ? "ok"
        : auth.includes("${")
          ? "uninterpolated"
          : "mismatch";
    sendJson(res, status, { error: reason }, extraHeaders);

    const key = `${status}:${reason}:${authState}`;
    const now = Date.now();
    const prev = lastRefused.get(key);
    if (prev && now - prev.at < REFUSAL_LOG_INTERVAL_MS) {
      prev.suppressed += 1;
      return;
    }
    lastRefused.set(key, { at: now, suppressed: 0 });
    log.warn(`Refused ${req.method ?? "UNKNOWN"} ${req.url ?? "/"} -> ${status} ${reason}`, {
      authState,
      suppressed: prev?.suppressed ?? 0,
    });
  };

  const idleTimeoutMs =
    options.idleTimeoutMs !== undefined && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : undefined;
  const backendIdleTimeoutMs =
    options.backendIdleTimeoutMs !== undefined && options.backendIdleTimeoutMs > 0
      ? options.backendIdleTimeoutMs
      : undefined;
  let lastActivityAt = Date.now();
  let inFlightRequests = 0;
  let closing = false;
  let idleSweepTimer: NodeJS.Timeout | undefined;
  const touchActivity = (): void => {
    lastActivityAt = Date.now();
  };

  const closeAll = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    if (idleSweepTimer) {
      clearInterval(idleSweepTimer);
      idleSweepTimer = undefined;
    }
    relayClient?.close();
    relayClient = undefined;
    eventBus.close();
    for (const sse of sseClients) {
      try {
        sse.end();
      } catch {
        // Ignore teardown errors on already-closed SSE sockets.
      }
    }
    sseClients.clear();
    for (const backend of backends.values()) {
      backend.close();
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections();
    });
  };

  const minIdleMs = Math.min(
    idleTimeoutMs ?? Number.POSITIVE_INFINITY,
    backendIdleTimeoutMs ?? Number.POSITIVE_INFINITY,
  );
  if (Number.isFinite(minIdleMs)) {
    const sweepIntervalMs = Math.min(Math.max(50, Math.floor(minIdleMs / 4)), 30_000);
    idleSweepTimer = setInterval(() => {
      if (closing) return;
      const now = Date.now();
      if (backendIdleTimeoutMs) {
        for (const backend of backends.values()) {
          backend.reapIfIdle(now, backendIdleTimeoutMs);
        }
      }
      if (
        idleTimeoutMs &&
        inFlightRequests === 0 &&
        sseClients.size === 0 &&
        eventBus.subscriberCount === 0 &&
        !approvalBroker.hasPending() &&
        now - lastActivityAt >= idleTimeoutMs
      ) {
        log.info(`Hub idle for ${now - lastActivityAt}ms; scaling to zero`);
        options.onShutdown?.();
        void closeAll();
      }
    }, sweepIntervalMs);
    idleSweepTimer.unref?.();
  }

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = reqUrl.pathname;
    const origin = req.headers.origin ?? "";
    const localPort = req.socket.localPort;
    const isSameLoopbackOrigin =
      origin === `http://localhost:${localPort}` || origin === `http://127.0.0.1:${localPort}`;
    const isApprovalUiRoute = /^\/approve\/[a-f0-9]+(?:\/verify)?$/i.test(path);

    if (
      !isLoopbackHost(req) ||
      (/^https?:/i.test(origin) && !(isApprovalUiRoute && isSameLoopbackOrigin))
    ) {
      refuse(req, res, 403, "forbidden");
      return;
    }

    const approvePageMatch = /^\/approve\/([a-f0-9]+)$/i.exec(path);
    if (approvePageMatch && req.method === "GET") {
      const rec = approvalBroker.get(approvePageMatch[1] ?? "");
      if (!rec) {
        sendJson(res, 404, { error: "approval not found" });
        return;
      }
      const creds = listPasskeys(options.passkeyStorePath);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderApproveHtml({ record: rec, credentials: creds, rpId: "localhost" }));
      return;
    }

    const approveVerifyMatch = /^\/approve\/([a-f0-9]+)\/verify$/i.exec(path);
    if (approveVerifyMatch && req.method === "POST") {
      const id = approveVerifyMatch[1] ?? "";
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readHttpBody(req)) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON payload" });
        return;
      }
      if (body.action === "deny") {
        const receipt = approvalBroker.deny(
          id,
          typeof body.reason === "string" ? body.reason : "Denied by user.",
        );
        if (!receipt) {
          sendJson(res, 404, { error: "approval not found" });
          return;
        }
        sendJson(res, 200, { ok: true, receipt });
        return;
      }
      const assertion: WebAuthnAssertionPayload = {
        credentialId: String(body.credentialId ?? ""),
        clientDataJSON: String(body.clientDataJSON ?? ""),
        authenticatorData: String(body.authenticatorData ?? ""),
        signature: String(body.signature ?? ""),
      };
      const verified = approvalBroker.verifyAssertion(id, assertion, [
        `http://localhost:${localPort}`,
        `http://127.0.0.1:${localPort}`,
      ]);
      if (!verified.ok) {
        sendJson(res, 403, { error: verified.error });
        return;
      }
      sendJson(res, 200, { ok: true, receipt: verified.receipt });
      return;
    }
    if (req.method === "GET" && path === "/health") {
      const sortedAliases =
        aliases.size > 0
          ? Object.fromEntries([...aliases.entries()].sort(([a], [b]) => a.localeCompare(b)))
          : undefined;
      sendJson(res, 200, {
        pid: process.pid,
        port: req.socket.localPort,
        servers: [...handlers.keys()],
        ...(sortedAliases ? { aliases: sortedAliases } : {}),
        idleMs: Date.now() - lastActivityAt,
        idleTimeoutMs: idleTimeoutMs ?? null,
        backendIdleTimeoutMs: backendIdleTimeoutMs ?? null,
        events: {
          lastSeq: eventBus.lastSeq,
          subscribers: eventBus.subscriberCount,
        },
      });
      return;
    }

    // Track real workload activity (excluding /health probes so monitoring never blocks scale-to-zero).
    touchActivity();
    inFlightRequests += 1;
    let decremented = false;
    const finishRequest = (): void => {
      if (decremented) return;
      decremented = true;
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      touchActivity();
    };
    res.once("finish", finishRequest);
    res.once("close", finishRequest);

    const webhookMatch = /^\/webhooks\/([a-z0-9_-]+)$/i.exec(path);
    if (webhookMatch) {
      if (req.method !== "POST") {
        refuse(req, res, 405, "method not allowed", { allow: "POST" });
        return;
      }
      const providerRaw = (webhookMatch[1] ?? "").toLowerCase();
      if (!isWebhookProvider(providerRaw)) {
        refuse(req, res, 404, "unknown webhook provider");
        return;
      }
      const secret = webhookSecrets[providerRaw];
      if (!secret) {
        refuse(req, res, 404, "webhook not configured");
        return;
      }
      let rawBuf: Buffer;
      try {
        rawBuf = await readHttpBodyBuffer(req);
      } catch (err) {
        sendJson(res, 413, { error: err instanceof Error ? err.message : "payload too large" });
        return;
      }
      if (!verifyWebhookSignature(providerRaw, rawBuf, req.headers, secret)) {
        refuse(req, res, 401, "invalid webhook signature");
        return;
      }
      let parsedWebhook: unknown;
      try {
        parsedWebhook = JSON.parse(rawBuf.toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "invalid JSON payload" });
        return;
      }
      if (
        typeof parsedWebhook !== "object" ||
        parsedWebhook === null ||
        Array.isArray(parsedWebhook)
      ) {
        sendJson(res, 400, { error: "webhook payload must be a JSON object" });
        return;
      }
      try {
        const event = eventBus.publish(
          normalizeWebhookEvent(providerRaw, req.headers, parsedWebhook as Record<string, unknown>),
        );
        sendJson(res, 202, { ok: true, seq: event.seq, topic: event.topic });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (!isAuthorized(req)) {
      refuse(req, res, 401, "unauthorized");
      return;
    }

    if (req.method === "POST" && path === "/shutdown") {
      sendJson(res, 200, { ok: true });
      options.onShutdown?.();
      void closeAll();
      return;
    }

    if (path === "/approvals") {
      if (req.method !== "POST") {
        refuse(req, res, 405, "method not allowed", { allow: "POST" });
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(await readHttpBody(req)) as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { error: "invalid JSON payload" });
        return;
      }
      const tool = asString(parsed.tool);
      const summary = asString(parsed.summary);
      if (!tool || !summary) {
        sendJson(res, 400, { error: "POST /approvals requires tool and summary" });
        return;
      }
      const argsObj =
        parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)
          ? (parsed.args as Record<string, unknown>)
          : undefined;
      const ttlMs = typeof parsed.ttlMs === "number" ? parsed.ttlMs : undefined;
      const rec = approvalBroker.create(
        {
          tool,
          summary,
          args: argsObj,
          scope: asString(parsed.scope),
          price: asString(parsed.price),
        },
        ttlMs,
      );
      sendJson(res, 201, {
        ...rec.receipt,
        approveUrl: `http://localhost:${localPort}/approve/${rec.id}`,
      });
      return;
    }

    const approvalGetMatch = /^\/approvals\/([a-f0-9]+)$/i.exec(path);
    if (approvalGetMatch && req.method === "GET") {
      const waitMs = parseOptionalInt(reqUrl.searchParams.get("waitMs")) ?? 0;
      const receipt = await approvalBroker.waitFor(approvalGetMatch[1] ?? "", waitMs);
      if (!receipt) {
        sendJson(res, 404, { error: "approval not found" });
        return;
      }
      sendJson(res, 200, receipt);
      return;
    }

    if (path === "/route") {
      if (req.method !== "POST") {
        refuse(req, res, 405, "method not allowed", { allow: "POST" });
        return;
      }
      let parsedRoute: unknown;
      try {
        parsedRoute = JSON.parse(await readHttpBody(req));
      } catch {
        sendJson(res, 400, { error: "invalid JSON payload" });
        return;
      }
      const routeRequest = parseRouteRequestBody(parsedRoute);
      if (typeof routeRequest === "string") {
        sendJson(res, 400, { error: routeRequest });
        return;
      }
      try {
        const experts = await getRouterExperts();
        const decision = await routeQuery(
          experts,
          {
            ...routeRequest,
            skillMode: routeRequest.skillMode ?? options.defaultSkillMode,
            adapterHint: routeRequest.adapterHint ?? options.defaultAdapterHint,
          },
          decisionProvider,
        );
        recordRouteMetric(decision, experts.length, "http");
        sendJson(res, 200, decision);
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (path === "/events") {
      if (req.method === "GET") {
        const topic = reqUrl.searchParams.get("topic") ?? undefined;
        if (topic && !isValidTopicFilter(topic)) {
          sendJson(res, 400, { error: `Invalid topic filter "${topic}"` });
          return;
        }
        const source = reqUrl.searchParams.get("source") ?? undefined;
        const afterSeq = parseOptionalInt(reqUrl.searchParams.get("afterSeq"));
        const limit = parseOptionalInt(reqUrl.searchParams.get("limit"));
        sendJson(res, 200, {
          lastSeq: eventBus.lastSeq,
          events: eventBus.list({ topic, source, afterSeq, limit }),
        });
        return;
      }
      if (req.method === "POST") {
        let parsedEvent: unknown;
        try {
          parsedEvent = JSON.parse(await readHttpBody(req));
        } catch {
          sendJson(res, 400, { error: "invalid JSON payload" });
          return;
        }
        if (typeof parsedEvent !== "object" || parsedEvent === null || Array.isArray(parsedEvent)) {
          sendJson(res, 400, { error: "event body must be a JSON object" });
          return;
        }
        const record = parsedEvent as Record<string, unknown>;
        if (typeof record.topic !== "string") {
          sendJson(res, 400, { error: "event body requires string topic" });
          return;
        }
        const payload =
          record.payload === undefined
            ? {}
            : typeof record.payload === "object" &&
                record.payload !== null &&
                !Array.isArray(record.payload)
              ? (record.payload as Record<string, unknown>)
              : undefined;
        if (!payload) {
          sendJson(res, 400, { error: "event payload must be an object" });
          return;
        }
        try {
          const event = eventBus.publish({
            topic: record.topic,
            source: typeof record.source === "string" ? record.source : undefined,
            payload,
          });
          sendJson(res, 201, event);
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      refuse(req, res, 405, "method not allowed", { allow: "GET, POST" });
      return;
    }

    if (path === "/events/wait") {
      if (req.method !== "GET") {
        refuse(req, res, 405, "method not allowed", { allow: "GET" });
        return;
      }
      const topic = reqUrl.searchParams.get("topic") ?? undefined;
      if (topic && !isValidTopicFilter(topic)) {
        sendJson(res, 400, { error: `Invalid topic filter "${topic}"` });
        return;
      }
      const source = reqUrl.searchParams.get("source") ?? undefined;
      const afterSeq = parseOptionalInt(reqUrl.searchParams.get("afterSeq"));
      const timeoutMs = parseOptionalInt(reqUrl.searchParams.get("timeoutMs"));
      const ac = new AbortController();
      const onClose = (): void => ac.abort();
      req.once("close", onClose);
      try {
        const matched = await eventBus.wait({
          topic,
          source,
          afterSeq,
          timeoutMs,
          signal: ac.signal,
        });
        req.off("close", onClose);
        if (res.writableEnded || res.destroyed) return;
        if (matched) {
          sendJson(res, 200, { matched: true, event: matched });
        } else {
          sendJson(res, 200, { matched: false, lastSeq: eventBus.lastSeq });
        }
      } catch (err) {
        req.off("close", onClose);
        if (!res.writableEnded && !res.destroyed) {
          sendJson(res, 429, { error: err instanceof Error ? err.message : String(err) });
        }
      }
      return;
    }

    if (path === "/events/stream") {
      if (req.method !== "GET") {
        refuse(req, res, 405, "method not allowed", { allow: "GET" });
        return;
      }
      const topic = reqUrl.searchParams.get("topic") ?? undefined;
      if (topic && !isValidTopicFilter(topic)) {
        sendJson(res, 400, { error: `Invalid topic filter "${topic}"` });
        return;
      }
      const source = reqUrl.searchParams.get("source") ?? undefined;
      const lastEventIdHeader =
        typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : null;
      const afterSeq = parseOptionalInt(reqUrl.searchParams.get("afterSeq") ?? lastEventIdHeader);

      let unsubscribe: () => void;
      try {
        unsubscribe = eventBus.subscribe({ topic, source }, (event) => {
          writeSseEvent(res, event);
        });
      } catch (err) {
        sendJson(res, 429, { error: err instanceof Error ? err.message : String(err) });
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(`: connected lastSeq=${eventBus.lastSeq}\n\n`);
      sseClients.add(res);

      if (afterSeq !== undefined) {
        for (const event of eventBus.list({ topic, source, afterSeq })) {
          writeSseEvent(res, event);
        }
      }

      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(": keepalive\n\n");
        }
      }, 25_000);
      heartbeat.unref?.();

      const cleanup = (): void => {
        clearInterval(heartbeat);
        unsubscribe();
        sseClients.delete(res);
      };
      req.once("close", cleanup);
      res.once("close", cleanup);
      return;
    }

    const match = /^\/mcp\/([A-Za-z0-9._-]+)$/.exec(path);
    const serverName = match?.[1] ?? "";
    const handle = serverName === "_router" ? metaRouterHandler : resolveHandler(serverName);
    if (!handle) {
      refuse(req, res, 404, "unknown server");
      return;
    }

    if (req.method !== "POST") {
      refuse(req, res, 405, "method not allowed", { allow: "POST" });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(await readHttpBody(req));
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const isBatch = Array.isArray(parsedBody);
    const messages = (isBatch ? parsedBody : [parsedBody]) as Array<Record<string, unknown>>;
    const replies = (
      await Promise.all(
        messages.map(async (m) => {
          try {
            return await handle(m);
          } catch (err) {
            if (!("id" in m) || m.id === undefined) return undefined;
            return {
              jsonrpc: "2.0",
              id: m.id,
              error: {
                code: -32000,
                message: err instanceof Error ? err.message : String(err),
              },
            };
          }
        }),
      )
    ).filter((r) => r !== undefined);

    if (replies.length === 0) {
      sendJson(res, 202);
    } else {
      sendJson(res, 200, isBatch ? replies : replies[0]);
    }
  });

  return {
    server,
    close: closeAll,
    serverNames: [...handlers.keys()],
    events: eventBus,
  };
}

/** CLI entry helper for `litemcp serve`. */
export async function runServeCli(options: {
  configPath: string;
  port?: number | undefined;
  tokenEnv?: string | undefined;
  tokenFile?: string | undefined;
  relayUrl?: string | undefined;
  relayToken?: string | undefined;
  webhookSecrets?: WebhookSecrets | undefined;
  idleTimeoutMs?: number | undefined;
  backendIdleTimeoutMs?: number | undefined;
  decisionProvider?: DecisionProvider | undefined;
  defaultSkillMode?: SkillMode | undefined;
  defaultAdapterHint?: string | undefined;
  metricsPath?: string | undefined;
}): Promise<void> {
  const loaded = await loadServeHandlersAndBackends(options.configPath);
  const envPortRaw = loaded.portEnv ? process.env[loaded.portEnv]?.trim() : undefined;
  const envPort = envPortRaw ? Number(envPortRaw) : undefined;
  if (envPort !== undefined && (!Number.isInteger(envPort) || envPort < 0 || envPort > 65535)) {
    throw new Error(`Invalid port in ${loaded.portEnv}: "${envPortRaw ?? ""}"`);
  }
  const port = options.port ?? envPort ?? DEFAULT_SERVE_PORT;
  const token = resolveOrCreateServeToken(options.tokenEnv, options.tokenFile ?? loaded.tokenFile);
  const relayUrl = options.relayUrl ?? process.env.LITEMCP_RELAY_URL?.trim() ?? undefined;
  const relayToken = options.relayToken ?? process.env.LITEMCP_RELAY_TOKEN?.trim() ?? undefined;
  const envSkillModeRaw = process.env.LITEMCP_SKILL_MODE?.trim();
  const envSkillMode =
    envSkillModeRaw && VALID_SKILL_MODES.has(envSkillModeRaw as SkillMode)
      ? (envSkillModeRaw as SkillMode)
      : undefined;
  const defaultSkillMode = options.defaultSkillMode ?? envSkillMode;
  const defaultAdapterHint =
    options.defaultAdapterHint ?? (process.env.LITEMCP_ADAPTER_HINT?.trim() || undefined);
  const metricsPath =
    options.metricsPath ?? (process.env.LITEMCP_ROUTER_METRICS_FILE?.trim() || undefined);
  const parseEnvMs = (name: string): number | undefined => {
    const raw = process.env[name]?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const idleTimeoutMs = options.idleTimeoutMs ?? parseEnvMs("LITEMCP_IDLE_TIMEOUT_MS");
  const backendIdleTimeoutMs =
    options.backendIdleTimeoutMs ?? parseEnvMs("LITEMCP_BACKEND_IDLE_MS");
  const webhookSecrets: WebhookSecrets = {
    github: options.webhookSecrets?.github ?? process.env.LITEMCP_WEBHOOK_SECRET_GITHUB?.trim(),
    vercel: options.webhookSecrets?.vercel ?? process.env.LITEMCP_WEBHOOK_SECRET_VERCEL?.trim(),
    digitalocean:
      options.webhookSecrets?.digitalocean ??
      process.env.LITEMCP_WEBHOOK_SECRET_DIGITALOCEAN?.trim(),
  };
  const hub = createServeHub({
    token,
    port,
    handlers: loaded.handlers,
    backends: loaded.backends,
    aliases: loaded.aliases,
    decisionProvider: options.decisionProvider,
    defaultSkillMode,
    defaultAdapterHint,
    metricsPath,
    relayUrl,
    relayToken,
    webhookSecrets,
    idleTimeoutMs,
    backendIdleTimeoutMs,
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    hub.server.once("error", rejectListen);
    hub.server.listen(port, "127.0.0.1", () => resolveListen());
  });

  const addr = hub.server.address();
  const activePort = addr && typeof addr !== "string" ? addr.port : port;
  log.info(`Canonical HTTP MCP hub listening on http://127.0.0.1:${activePort}`, {
    servers: hub.serverNames,
  });

  await new Promise<void>((resolveDone) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      resolveDone();
    };
    const shutdown = () => {
      void hub.close().finally(finish);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    hub.server.once("close", finish);
  });
}
