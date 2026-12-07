import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultOAuthCachePath,
  getCachedToken,
  isTokenExpired,
  readOAuthCache,
  saveCachedToken,
} from "./oauth.ts";
import {
  ensureDaemonReady,
  forwardJsonRpcLine,
  resolveLocalBearerToken,
  runMcpProxyStdio,
} from "./proxy.ts";

const CLI_PATH = resolve(import.meta.dirname, "..", "cli.ts");
const tempDirs: string[] = [];
const openServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rejectPort(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function startHttpServer(handler: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to get server address");
  }
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("mcp-proxy and OAuth 2.1 runtime", () => {
  it("resolves bearer token from env first then falls back to token files", () => {
    const dir = makeTempDir("litemcp-proxy-tok-");
    const tokenFile = join(dir, "serve.token");
    writeFileSync(tokenFile, "file-secret-123\n");

    expect(
      resolveLocalBearerToken("OPS_MCP_TOKEN", [tokenFile], {
        OPS_MCP_TOKEN: "env-secret-999",
      }),
    ).toBe("env-secret-999");

    expect(resolveLocalBearerToken("OPS_MCP_TOKEN", [tokenFile], {})).toBe("file-secret-123");
    expect(resolveLocalBearerToken("MISSING", [join(dir, "missing.token")], {})).toBeUndefined();
  });

  it("bridges stdio JSON-RPC over Streamable HTTP (JSON, 202, SSE, and errors)", async () => {
    const seenHeaders: Array<string | undefined> = [];
    const { url } = await startHttpServer((req, res) => {
      seenHeaders.push(req.headers.authorization);
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        const msg = JSON.parse(body) as { id?: number; method?: string };
        if (msg.id === undefined) {
          res.writeHead(202, { connection: "close" });
          res.end();
          return;
        }
        if (msg.method === "sse/test") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "mcp-session-id": "sess-42",
            connection: "close",
          });
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stream: true } })}\n\n`,
          );
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "sess-42",
          connection: "close",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { method: msg.method, sessionHeader: req.headers["mcp-session-id"] ?? null },
          }),
        );
      });
    });

    const dir = makeTempDir("litemcp-proxy-stdio-");
    const tokenFile = join(dir, "serve.token");
    writeFileSync(tokenFile, "tok-abc");

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => chunks.push(chunk));

    const runPromise = runMcpProxyStdio({
      url: `${url}/mcp/demo`,
      tokenEnv: "DEMO_TOKEN",
      tokenFiles: [tokenFile],
      env: {},
      input,
      output,
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sse/test" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    input.end();

    await runPromise;

    const lines = chunks
      .join("")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });

    expect(lines).toHaveLength(2);
    const byId = new Map(lines.map((item) => [item.id, item.result]));
    expect(byId.get(1)).toEqual({ stream: true });
    expect(byId.get(2)?.method).toBe("tools/list");
    expect(seenHeaders.every((h) => h === "Bearer tok-abc")).toBe(true);
  });

  it("handles OAuth 2.1 PKCE discovery, browser login, 0600 cache reuse, and refresh", async () => {
    const dir = makeTempDir("litemcp-oauth-");
    const cachePath = join(dir, "oauth-cache.json");

    let currentAccess = "oauth-access-v1";
    let issuedVerifier = "";
    const issuedCode = "auth-code-123";
    let authUrlCount = 0;

    const { url: baseUrl } = await startHttpServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/.well-known/oauth-protected-resource") {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(
          JSON.stringify({
            resource: `${baseUrl}/mcp/cloud`,
            authorization_servers: [baseUrl],
            scopes_supported: ["mcp:read"],
          }),
        );
        return;
      }
      if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/authorize`,
            token_endpoint: `${baseUrl}/token`,
            registration_endpoint: `${baseUrl}/register`,
          }),
        );
        return;
      }
      if (reqUrl.pathname === "/register" && req.method === "POST") {
        res.writeHead(201, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ client_id: "dyn-client-1" }));
        return;
      }
      if (reqUrl.pathname === "/authorize") {
        const redirectUri = reqUrl.searchParams.get("redirect_uri") ?? "";
        const state = reqUrl.searchParams.get("state") ?? "";
        issuedVerifier = reqUrl.searchParams.get("code_challenge") ?? "";
        const target = new URL(redirectUri);
        target.searchParams.set("code", issuedCode);
        target.searchParams.set("state", state);
        res.writeHead(302, { location: target.toString(), connection: "close" });
        res.end();
        return;
      }
      if (reqUrl.pathname === "/token" && req.method === "POST") {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => {
          body += c;
        });
        req.on("end", () => {
          const form = new URLSearchParams(body);
          const grant = form.get("grant_type");
          if (grant === "authorization_code") {
            const verifier = form.get("code_verifier") ?? "";
            const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
            if (form.get("code") !== issuedCode || expectedChallenge !== issuedVerifier) {
              res.writeHead(400, { "content-type": "application/json", connection: "close" });
              res.end(JSON.stringify({ error: "invalid_grant" }));
              return;
            }
            res.writeHead(200, { "content-type": "application/json", connection: "close" });
            res.end(
              JSON.stringify({
                access_token: currentAccess,
                refresh_token: "oauth-refresh-1",
                expires_in: 3600,
              }),
            );
            return;
          }
          if (grant === "refresh_token" && form.get("refresh_token") === "oauth-refresh-1") {
            currentAccess = "oauth-access-v2";
            res.writeHead(200, { "content-type": "application/json", connection: "close" });
            res.end(
              JSON.stringify({
                access_token: currentAccess,
                refresh_token: "oauth-refresh-2",
                expires_in: 3600,
              }),
            );
            return;
          }
          res.writeHead(400, { connection: "close" });
          res.end();
        });
        return;
      }
      if (reqUrl.pathname === "/mcp/cloud") {
        if (req.headers.authorization !== `Bearer ${currentAccess}`) {
          res.writeHead(401, {
            "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
            connection: "close",
          });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { user: "verified", token: currentAccess },
          }),
        );
        return;
      }
      res.writeHead(404, { connection: "close" });
      res.end();
    });

    const openBrowser = async (authUrl: string): Promise<void> => {
      authUrlCount += 1;
      const first = await fetch(authUrl, { redirect: "manual" });
      const redirectTo = first.headers.get("location");
      if (!redirectTo) throw new Error("Expected redirect location from /authorize");
      const cb = await fetch(redirectTo);
      expect(cb.status).toBe(200);
    };

    const proxyOptions = {
      url: `${baseUrl}/mcp/cloud`,
      oauth: true,
      oauthOptions: { cachePath, openBrowser, timeoutMs: 5000 },
    };

    const firstReply = await forwardJsonRpcLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      proxyOptions,
    );
    expect(authUrlCount).toBe(1);
    expect(JSON.parse(firstReply[0] ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { user: "verified", token: "oauth-access-v1" },
    });
    expect(existsSync(cachePath)).toBe(true);
    expect(getCachedToken(`${baseUrl}/mcp/cloud`, cachePath)?.accessToken).toBe("oauth-access-v1");

    // Second call uses cached token without reopening the browser.
    const secondReply = await forwardJsonRpcLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      proxyOptions,
    );
    expect(authUrlCount).toBe(1);
    expect(JSON.parse(secondReply[0] ?? "").result.token).toBe("oauth-access-v1");

    // Mark cached entry expired and ensure refresh_token executes silently without browser.
    const expiredEntry = getCachedToken(`${baseUrl}/mcp/cloud`, cachePath);
    expect(expiredEntry).toBeDefined();
    if (expiredEntry) {
      saveCachedToken({ ...expiredEntry, expiresAtMs: Date.now() - 10_000 }, cachePath);
      expect(isTokenExpired({ ...expiredEntry, expiresAtMs: Date.now() - 10_000 })).toBe(true);
    }

    const refreshedReply = await forwardJsonRpcLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      proxyOptions,
    );
    expect(authUrlCount).toBe(1);
    expect(JSON.parse(refreshedReply[0] ?? "").result.token).toBe("oauth-access-v2");
  });

  it("tolerates corrupt OAuth cache JSON and computes default cache path", () => {
    const dir = makeTempDir("litemcp-corrupt-cache-");
    const cachePath = join(dir, "oauth-cache.json");
    writeFileSync(cachePath, "{not valid json");
    expect(readOAuthCache(cachePath)).toEqual({ version: 1, entries: {} });
    expect(readFileSync(cachePath, "utf8")).toBe("{not valid json");
    expect(defaultOAuthCachePath()).toContain("oauth-cache.json");
  });

  it("triggers detached --autostart when initial connection is refused", async () => {
    const dir = makeTempDir("litemcp-autostart-");
    const markerFile = join(dir, "autostart-health.ok");
    let healthChecks = 0;
    let postCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const target = typeof input === "string" ? input : input.toString();
      if (target.endsWith("/health")) {
        healthChecks += 1;
        if (!existsSync(markerFile)) {
          return new Response("starting", { status: 503 });
        }
        return new Response(JSON.stringify({ pid: 1 }), { status: 200 });
      }
      postCalls += 1;
      if (postCalls === 1) {
        const err = new Error("fetch failed");
        (err as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
        throw err;
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 9, result: { restarted: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const reply = await forwardJsonRpcLine(
      JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      {
        url: "http://127.0.0.1:49999/mcp/demo",
        fetchImpl: mockFetch,
        autostart: [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ok")`,
        ],
        startupTimeoutMs: 3000,
      },
    );

    expect(postCalls).toBe(2);
    expect(healthChecks).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(reply[0] ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 9,
      result: { restarted: true },
    });
  });

  it("autostarts detached `litemcp serve` via shell string across harnesses and shuts down cleanly", async () => {
    const suiteDir = makeTempDir("litemcp-proxy-autostart-real-");
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    writeFileSync(
      join(suiteDir, "hub.ts"),
      `export async function buildHubHandlers() {
  return {
    suiteRead: (m: Record<string, unknown>) =>
      m.id === undefined ? undefined : { jsonrpc: "2.0", id: m.id, result: { live: true } },
  };
}
`,
    );
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({ name: "autostart-suite", plugins: [], hub: { entry: "hub.ts" } }),
    );

    const tokenFile = join(suiteDir, "serve.token");
    const port = await getFreePort();
    const quote = (s: string): string => `"${s.replace(/"/g, '\\"')}"`;
    const autostartCmd = [
      quote(process.execPath),
      quote(CLI_PATH),
      "serve",
      "--config",
      quote(suiteDir),
      "--port",
      String(port),
      "--token-env",
      "LITEMCP_NONEXISTENT_AUTOSTART_TOKEN",
      "--token-file",
      quote(tokenFile),
    ].join(" ");

    try {
      const reply = await forwardJsonRpcLine(
        JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }),
        {
          url: `http://127.0.0.1:${port}/mcp/suiteRead`,
          tokenEnv: "LITEMCP_NONEXISTENT_AUTOSTART_TOKEN",
          tokenFiles: [tokenFile],
          env: {},
          autostart: autostartCmd,
          startupTimeoutMs: 5000,
        },
      );

      expect(JSON.parse(reply[0] ?? "")).toEqual({
        jsonrpc: "2.0",
        id: 42,
        result: { live: true },
      });
      expect(existsSync(tokenFile)).toBe(true);
    } finally {
      if (existsSync(tokenFile)) {
        const token = readFileSync(tokenFile, "utf8").trim();
        await fetch(`http://127.0.0.1:${port}/shutdown`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => {});
      }
    }
  });

  it("fails fast when --autostart daemon exits non-zero before /health passes", async () => {
    const port = await getFreePort();
    await expect(
      forwardJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }), {
        url: `http://127.0.0.1:${port}/mcp/demo`,
        autostart: [process.execPath, "-e", "process.exit(2)"],
        startupTimeoutMs: 4000,
      }),
    ).rejects.toThrow(/exited with code 2/i);
  });

  it("coordinates 18 parallel starters via an exclusive lockfile so --autostart spawns only once", async () => {
    const dir = makeTempDir("litemcp-lock-parallel-");
    const countDir = join(dir, "spawns");
    mkdirSync(countDir, { recursive: true });
    const markerFile = join(dir, "healthy.flag");
    const spawnScript = join(dir, "spawn-once.mjs");
    writeFileSync(
      spawnScript,
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        `const id = Math.random().toString(36).slice(2);`,
        `writeFileSync(join(${JSON.stringify(countDir)}, id), "1");`,
        `setTimeout(() => writeFileSync(${JSON.stringify(markerFile)}, "ok"), 250);`,
      ].join("\n"),
    );

    const mockFetch: typeof fetch = async (input) => {
      const target = typeof input === "string" ? input : input.toString();
      if (target.endsWith("/health")) {
        return existsSync(markerFile)
          ? new Response(JSON.stringify({ pid: 1 }), { status: 200 })
          : new Response("down", { status: 503 });
      }
      if (!existsSync(markerFile)) {
        const err = new Error("fetch failed");
        (err as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
        throw err;
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const replies = await Promise.all(
      Array.from({ length: 18 }, (_, i) =>
        forwardJsonRpcLine(JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "ping" }), {
          url: "http://127.0.0.1:49991/mcp/demo",
          fetchImpl: mockFetch,
          autostart: [process.execPath, spawnScript],
          lockDir: dir,
          startupTimeoutMs: 4000,
        }),
      ),
    );

    expect(replies).toHaveLength(18);
    expect(readdirSync(countDir)).toHaveLength(1);
    const remainingLocks = readdirSync(dir).filter((f) => f.endsWith(".lock"));
    expect(remainingLocks).toHaveLength(0);
  });

  it("reclaims stale dead-PID startup lockfiles cleanly", async () => {
    const dir = makeTempDir("litemcp-lock-stale-");
    const markerFile = join(dir, "healthy.flag");
    const healthUrl = "http://127.0.0.1:49992/health";
    const lockName = `litemcp-autostart-${createHash("sha256").update(healthUrl).digest("hex").slice(0, 16)}.lock`;
    writeFileSync(
      join(dir, lockName),
      JSON.stringify({ pid: 9999999, owner: "dead-owner", createdAt: Date.now() }),
    );

    const mockFetch: typeof fetch = async () =>
      existsSync(markerFile)
        ? new Response(JSON.stringify({ pid: 2 }), { status: 200 })
        : new Response("down", { status: 503 });

    await ensureDaemonReady({
      url: "http://127.0.0.1:49992/mcp/demo",
      fetchImpl: mockFetch,
      autostart: [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ok")`,
      ],
      lockDir: dir,
      startupTimeoutMs: 3000,
    });

    expect(existsSync(markerFile)).toBe(true);
    expect(existsSync(join(dir, lockName))).toBe(false);
  });
});
