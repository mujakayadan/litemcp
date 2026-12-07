import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { createLogger } from "../logger.ts";
import {
  getCachedToken,
  isTokenExpired,
  type OAuthClientOptions,
  refreshOAuthToken,
  resolveOAuthToken,
} from "./oauth.ts";

const log = createLogger("litemcp:mcp-proxy");

const DEFAULT_STARTUP_TIMEOUT_MS = 5000;
const HEALTH_POLL_INTERVAL_MS = 100;

export interface HeaderEnvMapping {
  name: string;
  envVar: string;
  prefix?: string | undefined;
}

export interface McpProxyOptions {
  url: string;
  headers?: Record<string, string> | undefined;
  headerEnvs?: HeaderEnvMapping[] | undefined;
  tokenEnv?: string | undefined;
  tokenFiles?: string[] | undefined;
  autostart?: string | string[] | undefined;
  healthUrl?: string | undefined;
  startupTimeoutMs?: number | undefined;
  lockDir?: string | undefined;
  oauth?: boolean | undefined;
  oauthOptions?: OAuthClientOptions | undefined;
  env?: Record<string, string | undefined> | undefined;
  fetchImpl?: typeof fetch | undefined;
  input?: Readable | undefined;
  output?: Writable | undefined;
}

interface ProxySessionState {
  sessionId?: string | undefined;
  autostartPromise?: Promise<void> | undefined;
}

/** Expand a leading `~/` or `~\` segment against the current OS home directory. */
export function expandHomePath(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return join(homedir(), filePath.slice(2));
  }
  return filePath;
}

/** Resolve local bearer token silently from `process.env` first, then `0600` token files. */
export function resolveLocalBearerToken(
  tokenEnv: string | undefined,
  tokenFiles: string[] | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (tokenEnv) {
    const fromEnv = env[tokenEnv]?.trim();
    if (fromEnv) return fromEnv;
  }
  for (const candidate of tokenFiles ?? []) {
    const expanded = expandHomePath(candidate);
    if (!existsSync(expanded)) continue;
    try {
      const value = readFileSync(expanded, "utf8").trim();
      if (value) return value;
    } catch {
      // Unreadable candidate token file falls through to remaining candidates.
    }
  }
  return undefined;
}

/** Build outgoing HTTP request headers without ever logging secret values. */
export async function resolveProxyHeaders(
  options: McpProxyOptions,
): Promise<Record<string, string>> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const out: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...options.headers,
  };

  for (const mapping of options.headerEnvs ?? []) {
    const val = env[mapping.envVar]?.trim();
    if (val) {
      out[mapping.name] = mapping.prefix ? `${mapping.prefix}${val}` : val;
    }
  }

  const localToken = resolveLocalBearerToken(options.tokenEnv, options.tokenFiles, env);
  if (localToken) {
    out.Authorization = `Bearer ${localToken}`;
    return out;
  }

  if (options.oauth || options.oauthOptions?.cachePath) {
    const cached = getCachedToken(options.url, options.oauthOptions?.cachePath);
    if (cached && !isTokenExpired(cached)) {
      out.Authorization = `${cached.tokenType ?? "Bearer"} ${cached.accessToken}`;
    } else if (cached?.refreshToken) {
      const refreshed = await refreshOAuthToken(cached, {
        ...options.oauthOptions,
        fetchImpl,
      });
      if (refreshed) {
        out.Authorization = `${refreshed.tokenType ?? "Bearer"} ${refreshed.accessToken}`;
      }
    }
  }

  return out;
}

function isConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  const causeCode =
    err.cause && typeof err.cause === "object"
      ? (err.cause as NodeJS.ErrnoException).code
      : undefined;
  const targetCode = causeCode ?? code;
  if (
    targetCode === "ECONNREFUSED" ||
    targetCode === "ECONNRESET" ||
    targetCode === "ENOTFOUND" ||
    targetCode === "ETIMEDOUT"
  ) {
    return true;
  }
  if (err.cause && typeof err.cause === "object" && "errors" in err.cause) {
    const nested = (err.cause as { errors?: unknown }).errors;
    if (Array.isArray(nested) && nested.some((item) => isConnectionError(item))) {
      return true;
    }
  }
  return /fetch failed|ECONNREFUSED/i.test(err.message);
}

async function probeHealth(healthUrl: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(400) });
    void res.body?.cancel().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}

function spawnDetachedDaemon(
  autostart: string | string[],
  env: Record<string, string | undefined>,
): { getFailure: () => string | undefined } {
  const spawnEnv = env as NodeJS.ProcessEnv;
  let failure: string | undefined;
  const child = Array.isArray(autostart)
    ? (() => {
        const [cmd, ...args] = autostart;
        if (!cmd) throw new Error("Empty autostart command array");
        return spawn(cmd, args, {
          detached: true,
          stdio: "ignore",
          env: spawnEnv,
          windowsHide: true,
        });
      })()
    : spawn(autostart, {
        detached: true,
        stdio: "ignore",
        shell: true,
        env: spawnEnv,
        windowsHide: true,
      });

  child.on("error", (err) => {
    failure = `Failed to spawn autostart daemon: ${err.message}`;
  });
  child.on("exit", (code) => {
    if (code !== null && code !== 0 && !failure) {
      failure = `Autostart daemon exited with code ${code}`;
    }
  });
  child.unref();
  return { getFailure: () => failure };
}

interface AutostartLockRecord {
  pid: number;
  owner: string;
  createdAt: number;
}

function autostartLockPath(healthUrl: string, lockDir = tmpdir()): string {
  const hash = createHash("sha256").update(healthUrl).digest("hex").slice(0, 16);
  return join(lockDir, `litemcp-autostart-${hash}.lock`);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readAutostartLock(lockPath: string): AutostartLockRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<AutostartLockRecord>;
    if (
      typeof raw.pid === "number" &&
      typeof raw.owner === "string" &&
      typeof raw.createdAt === "number"
    ) {
      return { pid: raw.pid, owner: raw.owner, createdAt: raw.createdAt };
    }
  } catch {
    // Missing or torn lock read handled by caller.
  }
  return undefined;
}

function tryCreateLock(lockPath: string, owner: string): boolean {
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    try {
      const payload: AutostartLockRecord = {
        pid: process.pid,
        owner,
        createdAt: Date.now(),
      };
      writeSync(fd, JSON.stringify(payload), 0, "utf8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err;
    }
    return false;
  }
}

function tryAcquireAutostartLock(
  lockPath: string,
  staleAfterMs: number,
  lockDir: string,
): string | undefined {
  mkdirSync(lockDir, { recursive: true });
  const owner = randomBytes(8).toString("hex");
  if (tryCreateLock(lockPath, owner)) return owner;

  const existing = readAutostartLock(lockPath);
  const age = existing ? Date.now() - existing.createdAt : staleAfterMs;
  const deadOwner = existing !== undefined && !isPidAlive(existing.pid);
  if (age >= staleAfterMs || deadOwner) {
    try {
      unlinkSync(lockPath);
    } catch {
      // Another contender already replaced or cleared the stale lock.
    }
    if (tryCreateLock(lockPath, owner)) return owner;
  }
  return undefined;
}

function releaseAutostartLock(lockPath: string, owner: string): void {
  const existing = readAutostartLock(lockPath);
  if (existing && existing.owner !== owner) return;
  try {
    unlinkSync(lockPath);
  } catch {
    // Lock already removed.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ensure the target HTTP daemon is reachable, coordinating parallel `mcp-proxy` starters via a
 * per-endpoint exclusive lockfile so only one process spawns `--autostart` on cold start.
 */
export async function ensureDaemonReady(
  options: McpProxyOptions,
  state: ProxySessionState = {},
): Promise<void> {
  if (!options.autostart) return;
  if (state.autostartPromise) return state.autostartPromise;

  const fetchImpl = options.fetchImpl ?? fetch;
  const healthUrl = options.healthUrl ?? `${new URL(options.url).origin}/health`;
  const timeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const lockDir = options.lockDir ?? tmpdir();
  const lockPath = autostartLockPath(healthUrl, lockDir);

  state.autostartPromise = (async () => {
    if (await probeHealth(healthUrl, fetchImpl)) return;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const owner = tryAcquireAutostartLock(lockPath, timeoutMs, lockDir);
      if (owner) {
        try {
          if (await probeHealth(healthUrl, fetchImpl)) return;
          log.info("Starting local HTTP MCP daemon via --autostart", { healthUrl });
          const monitor = spawnDetachedDaemon(
            options.autostart as string | string[],
            options.env ?? process.env,
          );

          while (Date.now() < deadline) {
            if (await probeHealth(healthUrl, fetchImpl)) return;
            const failure = monitor.getFailure();
            if (failure) {
              if (await probeHealth(healthUrl, fetchImpl)) return;
              throw new Error(`${failure} before ${healthUrl} became healthy`);
            }
            await sleep(HEALTH_POLL_INTERVAL_MS);
          }

          if (await probeHealth(healthUrl, fetchImpl)) return;
          throw new Error(`Auto-started MCP daemon failed /health readiness within ${timeoutMs}ms`);
        } finally {
          releaseAutostartLock(lockPath, owner);
        }
      }

      const jitter = Math.floor(Math.random() * 25);
      await sleep(Math.min(HEALTH_POLL_INTERVAL_MS + jitter, Math.max(1, deadline - Date.now())));
      if (await probeHealth(healthUrl, fetchImpl)) return;
    }

    if (await probeHealth(healthUrl, fetchImpl)) return;
    throw new Error(`Auto-started MCP daemon failed /health readiness within ${timeoutMs}ms`);
  })();

  try {
    await state.autostartPromise;
  } finally {
    state.autostartPromise = undefined;
  }
}

/** Parse either a standard JSON response or SSE `text/event-stream` payloads into serialized JSON lines. */
export async function readHttpMcpMessages(res: Response): Promise<string[]> {
  if (res.status === 202 || res.status === 204) {
    return [];
  }
  const text = await res.text();
  if (!text.trim()) return [];

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    const messages: string[] = [];
    const blocks = text.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart());
      if (dataLines.length === 0) continue;
      const joined = dataLines.join("\n").trim();
      if (!joined || joined === "[DONE]") continue;
      messages.push(joined);
    }
    return messages;
  }

  return [text.trim()];
}

function buildJsonRpcErrors(rawLine: string, message: string, code = -32000): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return [JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message } })];
  }

  const list = Array.isArray(parsed) ? parsed : [parsed];
  const replies: unknown[] = [];
  for (const item of list) {
    if (
      item &&
      typeof item === "object" &&
      "id" in item &&
      (item as { id?: unknown }).id !== undefined
    ) {
      replies.push({
        jsonrpc: "2.0",
        id: (item as { id: unknown }).id,
        error: { code, message },
      });
    }
  }
  if (replies.length === 0) return [];
  return [JSON.stringify(Array.isArray(parsed) ? replies : replies[0])];
}

async function postJsonRpc(
  rawLine: string,
  headers: Record<string, string>,
  options: McpProxyOptions,
  state: ProxySessionState,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const reqHeaders: Record<string, string> = { ...headers };
  if (state.sessionId) {
    reqHeaders["mcp-session-id"] = state.sessionId;
  }
  return fetchImpl(options.url, {
    method: "POST",
    headers: reqHeaders,
    body: rawLine,
  });
}

/** Forward a single stdio JSON-RPC line to Streamable HTTP, returning serialized JSON lines to emit. */
export async function forwardJsonRpcLine(
  rawLine: string,
  options: McpProxyOptions,
  state: ProxySessionState = {},
): Promise<string[]> {
  const trimmed = rawLine.trim();
  if (!trimmed) return [];

  const fetchImpl = options.fetchImpl ?? fetch;
  let headers = await resolveProxyHeaders(options);

  let res: Response;
  try {
    res = await postJsonRpc(trimmed, headers, options, state);
  } catch (err) {
    if (options.autostart && isConnectionError(err)) {
      await ensureDaemonReady(options, state);
      headers = await resolveProxyHeaders(options);
      res = await postJsonRpc(trimmed, headers, options, state);
    } else {
      throw err;
    }
  }

  if (res.status === 401) {
    const wwwAuth = res.headers.get("www-authenticate");
    const oauthEnabled = Boolean(options.oauth || /resource_metadata=/i.test(wwwAuth ?? ""));
    if (oauthEnabled) {
      const oauthEntry = await resolveOAuthToken(options.url, wwwAuth, {
        ...options.oauthOptions,
        fetchImpl,
      });
      headers = {
        ...headers,
        Authorization: `${oauthEntry.tokenType ?? "Bearer"} ${oauthEntry.accessToken}`,
      };
      res = await postJsonRpc(trimmed, headers, options, state);
    }
  }

  if (!res.ok) {
    throw new Error(`Upstream HTTP ${res.status} from ${options.url}`);
  }

  const nextSessionId = res.headers.get("mcp-session-id");
  if (nextSessionId) state.sessionId = nextSessionId;

  return readHttpMcpMessages(res);
}

/** Run the stdio-to-HTTP JSON-RPC bridge until input reaches EOF and in-flight calls drain. */
export async function runMcpProxyStdio(options: McpProxyOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const state: ProxySessionState = {};
  const inflight = new Set<Promise<void>>();
  let buffer = "";

  const dispatchLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const task = (async () => {
      try {
        const replies = await forwardJsonRpcLine(trimmed, options, state);
        for (const reply of replies) {
          output.write(`${reply}\n`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error("MCP proxy request failed", { url: options.url, error: msg });
        for (const errLine of buildJsonRpcErrors(trimmed, msg)) {
          output.write(`${errLine}\n`);
        }
      }
    })();
    inflight.add(task);
    void task.finally(() => inflight.delete(task));
  };

  await new Promise<void>((resolve, reject) => {
    input.setEncoding("utf8");
    input.on("data", (chunk: string) => {
      buffer += chunk;
      let nlIdx = buffer.indexOf("\n");
      while (nlIdx !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        dispatchLine(line);
        nlIdx = buffer.indexOf("\n");
      }
    });
    input.on("end", () => {
      if (buffer.trim()) {
        dispatchLine(buffer);
        buffer = "";
      }
      resolve();
    });
    input.on("error", reject);
  });

  await Promise.all(inflight);
}
