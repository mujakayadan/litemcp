import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseMcpServersMap } from "../adapters/shared.ts";
import { discoverPlugins, readPlugin } from "../compiler.ts";
import { createLogger } from "../logger.ts";
import { expandHomePath } from "./proxy.ts";

const log = createLogger("litemcp:serve");

export const DEFAULT_SERVE_PORT = 47821;
const MAX_BODY_BYTES = 1_000_000;
const REFUSAL_LOG_INTERVAL_MS = 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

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
  requestTimeoutMs?: number | undefined;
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
  private stdoutBuffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();

  constructor(spec: StdioBackendSpec, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.spec = spec;
    this.timeoutMs = timeoutMs;
  }

  private ensureProcess(): ChildProcessWithoutNullStreams {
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
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
        this.pending.delete(id);
      }
      this.stdoutBuffer = "";
      if (this.child === child) this.child = undefined;
    };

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
  }

  async call(message: Record<string, unknown>): Promise<unknown> {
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
        this.pending.delete(internalId);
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

  close(): void {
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

/** Load stdio backend specs from either a JSON config (`mcpServers`/`servers`) or plugin suite dir. */
export function loadServeBackends(configPath: string): StdioBackendSpec[] {
  const absPath = resolve(expandHomePath(configPath));
  if (!existsSync(absPath)) {
    throw new Error(`Serve config path does not exist: ${absPath}`);
  }

  const specsByName = new Map<string, StdioBackendSpec>();
  if (statSync(absPath).isFile()) {
    const raw = JSON.parse(readFileSync(absPath, "utf8")) as Record<string, unknown>;
    const mapKey = raw.mcpServers ? absPath : undefined;
    if (mapKey) {
      for (const s of parseMcpServersMap(absPath)) {
        if (s.command && !s.disabled) {
          specsByName.set(s.name, {
            name: s.name,
            command: s.command,
            args: s.args,
            env: s.env,
            cwd: s.cwd,
          });
        }
      }
    } else if (raw.servers && typeof raw.servers === "object" && !Array.isArray(raw.servers)) {
      for (const [name, entry] of Object.entries(raw.servers as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const server = entry as Record<string, unknown>;
        if (typeof server.command === "string" && server.disabled !== true) {
          specsByName.set(name, {
            name,
            command: server.command,
            args: Array.isArray(server.args) ? (server.args as string[]) : undefined,
            env:
              server.env && typeof server.env === "object" && !Array.isArray(server.env)
                ? (server.env as Record<string, string>)
                : undefined,
            cwd: typeof server.cwd === "string" ? server.cwd : undefined,
          });
        }
      }
    }
    return [...specsByName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  for (const pluginDir of discoverPlugins(absPath)) {
    const plugin = readPlugin(pluginDir);
    for (const s of plugin.mcpServers) {
      if (s.command && !s.disabled) {
        specsByName.set(s.name, {
          name: s.name,
          command: s.command,
          args: s.args,
          env: s.env,
          cwd: s.cwd,
        });
      }
    }
  }
  return [...specsByName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function readHttpBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    let bytes = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        rejectBody(new Error("Request body exceeds 1 MB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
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

export interface ServeHubHandle {
  server: Server;
  close(): Promise<void>;
  serverNames: string[];
}

/** Create the canonical loopback Streamable HTTP MCP hub hosting stdio or handler backends. */
export function createServeHub(options: ServeHubOptions): ServeHubHandle {
  const backends = new Map<string, StdioMcpBackend>();
  for (const spec of options.backends ?? []) {
    backends.set(spec.name, new StdioMcpBackend(spec, options.requestTimeoutMs));
  }

  const handlers = new Map<string, RpcHandler>();
  for (const [name, handler] of Object.entries(options.handlers ?? {})) {
    handlers.set(name, handler);
  }
  for (const [name, backend] of backends) {
    handlers.set(name, (msg) => backend.call(msg));
  }

  const expectedBearer = Buffer.from(`Bearer ${options.token}`, "utf8");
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

  const closeAll = async (): Promise<void> => {
    for (const backend of backends.values()) {
      backend.close();
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  };

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin ?? "";
    if (!isLoopbackHost(req) || /^https?:/i.test(origin)) {
      refuse(req, res, 403, "forbidden");
      return;
    }

    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && path === "/health") {
      sendJson(res, 200, {
        pid: process.pid,
        port: req.socket.localPort,
        servers: [...handlers.keys()],
      });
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

    const match = /^\/mcp\/([A-Za-z0-9._-]+)$/.exec(path);
    const serverName = match?.[1] ?? "";
    const handle = handlers.get(serverName);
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
  };
}

/** CLI entry helper for `litemcp serve`. */
export async function runServeCli(options: {
  configPath: string;
  port?: number | undefined;
  tokenEnv?: string | undefined;
  tokenFile?: string | undefined;
}): Promise<void> {
  const port = options.port ?? DEFAULT_SERVE_PORT;
  const token = resolveOrCreateServeToken(options.tokenEnv, options.tokenFile);
  const backends = loadServeBackends(options.configPath);
  const hub = createServeHub({ token, port, backends });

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
    const shutdown = () => {
      void hub.close().finally(resolveDone);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    hub.server.once("close", resolveDone);
  });
}
