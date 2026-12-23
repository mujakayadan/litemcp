import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createServeHub,
  loadServeBackends,
  loadServeHandlersAndBackends,
  resolveOrCreateServeToken,
  runServeCli,
  type ServeHubHandle,
} from "./serve.ts";

const tempDirs: string[] = [];
const activeHubs: ServeHubHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

afterEach(async () => {
  while (activeHubs.length > 0) {
    const hub = activeHubs.pop();
    if (hub) await hub.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("canonical HTTP MCP hub (litemcp serve)", () => {
  it("loads stdio backends from json config and resolves or creates token file", () => {
    const dir = makeTempDir("litemcp-serve-cfg-");
    const cfgPath = join(dir, "mcp.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          alpha: { command: "node", args: ["a.js"] },
          disabledOne: { command: "node", args: ["b.js"], disabled: true },
          remoteOnly: { url: "https://example.com/mcp" },
        },
      }),
    );

    const backends = loadServeBackends(cfgPath);
    expect(backends.map((b) => b.name)).toEqual(["alpha"]);

    const tokenPath = join(dir, "serve.token");
    const created = resolveOrCreateServeToken("LITEMCP_MISSING_ENV_FOR_TEST", tokenPath);
    expect(created).toHaveLength(64);
    expect(readFileSync(tokenPath, "utf8").trim()).toBe(created);
    expect(resolveOrCreateServeToken("LITEMCP_MISSING_ENV_FOR_TEST", tokenPath)).toBe(created);
  });

  it("enforces Bearer auth, Host/Origin guards, ID isolation, and batching over loopback", async () => {
    const hub = createServeHub({
      token: "hub-secret-token",
      port: 0,
      backends: [
        {
          name: "echo",
          command: process.execPath,
          args: [
            "-e",
            `let b="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>{b+=c;let i=b.indexOf("\\n");while(i!==-1){const l=b.slice(0,i).trim();b=b.slice(i+1);if(l){const m=JSON.parse(l);if(m.id!==undefined){setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{echo:m.params}})+"\\n"),m.params?.delay??5);}}i=b.indexOf("\\n");}});`,
          ],
        },
      ],
      handlers: {
        mem: (m) => {
          if (m.id === undefined) return undefined;
          return { jsonrpc: "2.0", id: m.id, result: { mem: true } };
        },
      },
    });
    activeHubs.push(hub);

    await new Promise<void>((resolve, reject) => {
      hub.server.once("error", reject);
      hub.server.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = hub.server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing server address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { servers: string[]; port: number };
    expect(healthJson.port).toBe(addr.port);
    expect(healthJson.servers.sort()).toEqual(["echo", "mem"]);

    // Reject missing/wrong Bearer auth
    const unauth = await fetch(`${baseUrl}/mcp/mem`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(unauth.status).toBe(401);

    // Reject browser Origin header (DNS-rebinding / cross-origin guard)
    const badOrigin = await fetch(`${baseUrl}/mcp/mem`, {
      method: "POST",
      headers: {
        Authorization: "Bearer hub-secret-token",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(badOrigin.status).toBe(403);

    // Notification-only request yields 202
    const notif = await fetch(`${baseUrl}/mcp/mem`, {
      method: "POST",
      headers: { Authorization: "Bearer hub-secret-token" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notif.status).toBe(202);

    // Concurrent calls with identical JSON-RPC id=1 stay isolated on shared stdio backend
    const [rSlow, rFast] = await Promise.all([
      fetch(`${baseUrl}/mcp/echo`, {
        method: "POST",
        headers: { Authorization: "Bearer hub-secret-token" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "test",
          params: { tag: "slow", delay: 25 },
        }),
      }).then((r) => r.json() as Promise<{ id: number; result: { echo: { tag: string } } }>),
      fetch(`${baseUrl}/mcp/echo`, {
        method: "POST",
        headers: { Authorization: "Bearer hub-secret-token" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "test",
          params: { tag: "fast", delay: 1 },
        }),
      }).then((r) => r.json() as Promise<{ id: number; result: { echo: { tag: string } } }>),
    ]);
    expect(rSlow).toEqual({ jsonrpc: "2.0", id: 1, result: { echo: { tag: "slow", delay: 25 } } });
    expect(rFast).toEqual({ jsonrpc: "2.0", id: 1, result: { echo: { tag: "fast", delay: 1 } } });

    // Unknown server -> 404, bad JSON -> 400
    const unknown = await fetch(`${baseUrl}/mcp/nonexistent`, {
      method: "POST",
      headers: { Authorization: "Bearer hub-secret-token" },
      body: "{}",
    });
    expect(unknown.status).toBe(404);

    const badJson = await fetch(`${baseUrl}/mcp/mem`, {
      method: "POST",
      headers: { Authorization: "Bearer hub-secret-token" },
      body: "{bad",
    });
    expect(badJson.status).toBe(400);
  });

  it("loads .litemcp/suite.json hub.entry TypeScript handlers alongside stdio backends and reports /health", async () => {
    const suiteDir = makeTempDir("litemcp-suite-hub-");
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    mkdirSync(join(suiteDir, "scripts"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "stdio-tool", ".litemcp"), { recursive: true });

    // In-process TypeScript ESM module using Node >= 24 type-stripping (erasableSyntaxOnly)
    writeFileSync(
      join(suiteDir, "scripts", "hub.ts"),
      `export interface HubContext { suiteRoot: string }
export async function buildHubHandlers(ctx: HubContext) {
  return {
    github: async (msg: Record<string, unknown>) => {
      if (msg.id === undefined) return undefined;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { provider: "github", method: msg.method, rootOk: Boolean(ctx.suiteRoot) },
      };
    },
    vercel: (msg: Record<string, unknown>) => {
      if (msg.id === undefined) return undefined;
      return { jsonrpc: "2.0", id: msg.id, result: { provider: "vercel" } };
    },
  };
}
`,
    );

    // Standalone stdio plugin inside the same canonical suite using ${PLUGIN_ROOT}
    writeFileSync(
      join(suiteDir, "plugins", "stdio-tool", ".litemcp", "plugin.json"),
      JSON.stringify({ name: "stdio-tool", version: "1.0.0" }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "stdio-tool", "server.mjs"),
      `let buf="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>{buf+=c;let i=buf.indexOf("\\n");while(i!==-1){const l=buf.slice(0,i).trim();buf=buf.slice(i+1);if(l){const m=JSON.parse(l);if(m.id!==undefined){process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{stdio:true,method:m.method}})+"\\n");}}i=buf.indexOf("\\n");}});`,
    );
    writeFileSync(
      join(suiteDir, "plugins", "stdio-tool", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          playwright: {
            command: process.execPath,
            args: ["${PLUGIN_ROOT}/server.mjs"],
          },
        },
      }),
    );

    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "demo-suite",
        version: "1.0.0",
        plugins: [{ name: "stdio-tool", source: "./plugins/stdio-tool" }],
        hub: { entry: "./scripts/hub.ts" },
      }),
    );

    const loaded = await loadServeHandlersAndBackends(suiteDir);
    expect(Object.keys(loaded.handlers).sort()).toEqual(["github", "vercel"]);
    expect(loaded.backends.map((b) => b.name)).toEqual(["playwright"]);

    const hub = createServeHub({
      token: "suite-hub-token",
      port: 0,
      handlers: loaded.handlers,
      backends: loaded.backends,
    });
    activeHubs.push(hub);

    await new Promise<void>((resolve, reject) => {
      hub.server.once("error", reject);
      hub.server.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = hub.server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing server address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as {
      pid: number;
      port: number;
      servers: string[];
    };
    expect(healthBody.pid).toBe(process.pid);
    expect(healthBody.port).toBe(addr.port);
    expect(healthBody.servers).toEqual(["github", "vercel", "playwright"]);

    // In-process handler call
    const githubRes = await fetch(`${baseUrl}/mcp/github`, {
      method: "POST",
      headers: { Authorization: "Bearer suite-hub-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
    });
    expect(githubRes.status).toBe(200);
    expect(await githubRes.json()).toEqual({
      jsonrpc: "2.0",
      id: 10,
      result: { provider: "github", method: "tools/list", rootOk: true },
    });

    // Standalone stdio backend call in the same unified hub
    const playwrightRes = await fetch(`${baseUrl}/mcp/playwright`, {
      method: "POST",
      headers: { Authorization: "Bearer suite-hub-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call" }),
    });
    expect(playwrightRes.status).toBe(200);
    expect(await playwrightRes.json()).toEqual({
      jsonrpc: "2.0",
      id: 11,
      result: { stdio: true, method: "tools/call" },
    });
  });

  it("supports default async builder export and runServeCli lifecycle with /shutdown", async () => {
    const suiteDir = makeTempDir("litemcp-suite-default-");
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    const tokenFile = join(suiteDir, "serve.token");

    writeFileSync(
      join(suiteDir, "hub.mjs"),
      `export default async function () {
  return {
    alpha: (m) => (m.id === undefined ? undefined : { jsonrpc: "2.0", id: m.id, result: { ok: "default" } }),
  };
}
`,
    );
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "default-hub-suite",
        plugins: [],
        hub: { entry: "hub.mjs" },
      }),
    );

    const port = await getFreePort();
    const cliPromise = runServeCli({
      configPath: suiteDir,
      port,
      tokenEnv: "LITEMCP_NONEXISTENT_TOKEN_ENV_TEST",
      tokenFile,
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    let healthy = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`${baseUrl}/health`);
        if (res.ok) {
          const data = (await res.json()) as { servers: string[] };
          expect(data.servers).toEqual(["alpha"]);
          healthy = true;
          break;
        }
      } catch {
        // Wait for listener bind
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(healthy).toBe(true);

    const token = readFileSync(tokenFile, "utf8").trim();
    const rpcRes = await fetch(`${baseUrl}/mcp/alpha`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(rpcRes.status).toBe(200);
    expect(await rpcRes.json()).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: "default" } });

    const shutdownRes = await fetch(`${baseUrl}/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(shutdownRes.status).toBe(200);
    expect(await shutdownRes.json()).toEqual({ ok: true });
    await cliPromise;
  });

  it("rejects hub.entry path traversal, absolute paths, and symlink escapes outside suite root", async () => {
    const parentDir = makeTempDir("litemcp-escape-parent-");
    const outsideDir = join(parentDir, "outside");
    const suiteDir = join(parentDir, "suite");
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    mkdirSync(join(suiteDir, "scripts"), { recursive: true });

    const outsideHub = join(outsideDir, "evil.mjs");
    writeFileSync(outsideHub, `export function buildHubHandlers() { return {}; }\n`);

    // 1. Direct .. traversal
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({ name: "traversal", plugins: [], hub: { entry: "../outside/evil.mjs" } }),
    );
    await expect(loadServeHandlersAndBackends(suiteDir)).rejects.toThrow(/\.\.|traversal/i);

    // 2. Nested .. traversal
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "nested-traversal",
        plugins: [],
        hub: { entry: "scripts/../../outside/evil.mjs" },
      }),
    );
    await expect(loadServeHandlersAndBackends(suiteDir)).rejects.toThrow(/\.\.|traversal/i);

    // 3. Absolute path
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({ name: "abs-path", plugins: [], hub: { entry: outsideHub } }),
    );
    await expect(loadServeHandlersAndBackends(suiteDir)).rejects.toThrow(/relative path/i);

    // 4. Symlink / junction escape resolved via realpathSync
    const linkedDir = join(suiteDir, "linked-outside");
    symlinkSync(outsideDir, linkedDir, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "symlink-escape",
        plugins: [],
        hub: { entry: "./linked-outside/evil.mjs" },
      }),
    );
    await expect(loadServeHandlersAndBackends(suiteDir)).rejects.toThrow(/outside suite root/i);
  });

  it("rejects duplicate route names across hub.entry handlers, stdio backends, and suite plugins", async () => {
    const suiteDir = makeTempDir("litemcp-collision-");
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "dup-a", ".litemcp"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "dup-b", ".litemcp"), { recursive: true });

    writeFileSync(
      join(suiteDir, "hub.mjs"),
      `export function buildHubHandlers() {
  return { shared: () => ({ jsonrpc: "2.0", id: 1, result: {} }) };
}
`,
    );
    writeFileSync(
      join(suiteDir, "plugins", "dup-a", ".litemcp", "plugin.json"),
      JSON.stringify({ name: "dup-a" }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "dup-a", "mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "node", args: ["a.js"] } } }),
    );
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "collision-suite",
        plugins: [{ name: "dup-a", source: "./plugins/dup-a" }],
        hub: { entry: "hub.mjs" },
      }),
    );

    await expect(loadServeHandlersAndBackends(suiteDir)).rejects.toThrow(
      /Duplicate MCP route name "shared"/,
    );

    // Duplicate stdio backend across two plugins in a suite
    writeFileSync(
      join(suiteDir, "plugins", "dup-b", ".litemcp", "plugin.json"),
      JSON.stringify({ name: "dup-b" }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "dup-b", "mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "node", args: ["b.js"] } } }),
    );
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "stdio-collision-suite",
        plugins: [
          { name: "dup-a", source: "./plugins/dup-a" },
          { name: "dup-b", source: "./plugins/dup-b" },
        ],
      }),
    );
    expect(() => loadServeBackends(suiteDir)).toThrow(/Duplicate MCP route name "shared"/);

    // Direct createServeHub collision rejection
    expect(() =>
      createServeHub({
        token: "tok",
        handlers: { alpha: () => ({}) },
        backends: [{ name: "alpha", command: "node" }],
      }),
    ).toThrow(/Duplicate MCP route name "alpha"/);

    expect(() =>
      createServeHub({
        token: "tok",
        backends: [
          { name: "beta", command: "node" },
          { name: "beta", command: "node" },
        ],
      }),
    ).toThrow(/Duplicate MCP route name "beta"/);
  });

  it("rejects invalid hub.entry exports and preserves Host guard and batching on hub routes", async () => {
    const suiteDir = makeTempDir("litemcp-hub-validate-");
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });

    // Missing builder export
    writeFileSync(join(suiteDir, "no-builder.mjs"), `export const notAFunction = 42;\n`);
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({ name: "bad-export", plugins: [], hub: { entry: "no-builder.mjs" } }),
    );
    await expect(loadServeHandlersAndBackends(suiteDir)).rejects.toThrow(
      /must export buildHubHandlers or a default builder function/,
    );

    // Non-function handler in returned record
    writeFileSync(
      join(suiteDir, "bad-handler.mjs"),
      `export function buildHubHandlers() { return { demo: "not-a-fn" }; }\n`,
    );
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({ name: "bad-handler", plugins: [], hub: { entry: "bad-handler.mjs" } }),
    );
    await expect(loadServeHandlersAndBackends(suiteDir)).rejects.toThrow(/is not a function/);

    // Valid batching + Host header guard on mounted hub handler
    writeFileSync(
      join(suiteDir, "good-hub.ts"),
      `export function buildHubHandlers() {
  return {
    batcher: (m: Record<string, unknown>) =>
      m.id === undefined ? undefined : { jsonrpc: "2.0", id: m.id, result: { method: m.method } },
  };
}
`,
    );
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({ name: "good-suite", plugins: [], hub: { entry: "good-hub.ts" } }),
    );

    const loaded = await loadServeHandlersAndBackends(suiteDir);
    const hub = createServeHub({ token: "batch-token", port: 0, handlers: loaded.handlers });
    activeHubs.push(hub);

    await new Promise<void>((resolve, reject) => {
      hub.server.once("error", reject);
      hub.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = hub.server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing server address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Batch request with notification + two calls
    const batchRes = await fetch(`${baseUrl}/mcp/batcher`, {
      method: "POST",
      headers: { Authorization: "Bearer batch-token" },
      body: JSON.stringify([
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]),
    });
    expect(batchRes.status).toBe(200);
    expect(await batchRes.json()).toEqual([
      { jsonrpc: "2.0", id: 1, result: { method: "ping" } },
      { jsonrpc: "2.0", id: 2, result: { method: "tools/list" } },
    ]);

    // DNS-rebinding Host header guard (raw HTTP socket request because fetch disallows custom Host)
    const { request } = await import("node:http");
    const hostStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: addr.port,
          path: "/mcp/batcher",
          method: "POST",
          headers: {
            Host: `evil.example:${addr.port}`,
            Authorization: "Bearer batch-token",
          },
        },
        (res) => resolveStatus(res.statusCode ?? 0),
      );
      req.on("error", rejectStatus);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    });
    expect(hostStatus).toBe(403);
  });

  it("exposes Bearer-protected POST /route and fixed 3-tool POST /mcp/_router wired to mounted handlers", async () => {
    const hub = createServeHub({
      token: "router-hub-token",
      port: 0,
      handlers: {
        "ops-github": (msg) => {
          if (msg.id === undefined) return undefined;
          if (msg.method === "tools/list") {
            return {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "create_pull_request",
                    description: "Open a GitHub pull request on a repository",
                    inputSchema: { type: "object", properties: { title: { type: "string" } } },
                  },
                  {
                    name: "list_issues",
                    description: "List open GitHub issues",
                  },
                ],
              },
            };
          }
          if (msg.method === "tools/call") {
            const params = msg.params as { name?: string; arguments?: Record<string, unknown> };
            return {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: `github:${params.name}:${String(params.arguments?.title ?? "")}`,
                  },
                ],
              },
            };
          }
          return { jsonrpc: "2.0", id: msg.id, result: {} };
        },
        "ops-vercel": (msg) => {
          if (msg.id === undefined) return undefined;
          if (msg.method === "tools/list") {
            return {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "list_deployments",
                    description: "Inspect Vercel deployment status and build logs",
                  },
                ],
              },
            };
          }
          return { jsonrpc: "2.0", id: msg.id, result: {} };
        },
      },
    });
    activeHubs.push(hub);

    await new Promise<void>((resolve, reject) => {
      hub.server.once("error", reject);
      hub.server.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = hub.server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing server address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // POST /route rejects unauthenticated requests with 401
    const unauthRoute = await fetch(`${baseUrl}/route`, {
      method: "POST",
      body: JSON.stringify({ query: "open a github pull request" }),
    });
    expect(unauthRoute.status).toBe(401);

    // POST /mcp/_router rejects unauthenticated requests with 401
    const unauthRouter = await fetch(`${baseUrl}/mcp/_router`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthRouter.status).toBe(401);

    // POST /route with Bearer token returns 200 RouteDecision from lazily synthesized hub experts
    const routeRes = await fetch(`${baseUrl}/route`, {
      method: "POST",
      headers: { Authorization: "Bearer router-hub-token" },
      body: JSON.stringify({
        query: "open a github pull request and check vercel deployment",
        activeExperts: ["ops-memory"],
      }),
    });
    expect(routeRes.status).toBe(200);
    const decision = (await routeRes.json()) as {
      provider: string;
      activatedExperts: Array<{ name: string; tools: Array<{ name: string }> }>;
      monotonicExperts: string[];
    };
    expect(decision.provider).toBe("lexical");
    const activatedNames = decision.activatedExperts.map((e) => e.name);
    expect(activatedNames).toContain("ops-github");
    expect(activatedNames).toContain("ops-vercel");
    expect(
      decision.activatedExperts.find((e) => e.name === "ops-github")?.tools.map((t) => t.name),
    ).toContain("create_pull_request");
    expect(decision.monotonicExperts[0]).toBe("ops-memory");
    expect(decision.monotonicExperts).toContain("ops-github");

    // POST /route supports skillMode="lora-hybrid" and adapterHint
    const hybridRouteRes = await fetch(`${baseUrl}/route`, {
      method: "POST",
      headers: { Authorization: "Bearer router-hub-token" },
      body: JSON.stringify({
        query: "open a github pull request",
        skillMode: "lora-hybrid",
        adapterHint: "tickit-skill-lora-v1",
      }),
    });
    expect(hybridRouteRes.status).toBe(200);
    const hybridDecision = (await hybridRouteRes.json()) as {
      skillMode: string;
      includeSkillDocs: boolean;
      compactSchemasOnly: boolean;
      adapterHint?: string;
      activatedExperts: Array<{ name: string }>;
    };
    expect(hybridDecision.skillMode).toBe("lora-hybrid");
    expect(hybridDecision.includeSkillDocs).toBe(false);
    expect(hybridDecision.compactSchemasOnly).toBe(true);
    expect(hybridDecision.adapterHint).toBe("tickit-skill-lora-v1");
    expect(hybridDecision.activatedExperts.map((e) => e.name)).toContain("ops-github");

    // POST /route rejects invalid skillMode with 400
    const badSkillMode = await fetch(`${baseUrl}/route`, {
      method: "POST",
      headers: { Authorization: "Bearer router-hub-token" },
      body: JSON.stringify({ query: "open a github pull request", skillMode: "invalid-mode" }),
    });
    expect(badSkillMode.status).toBe(400);

    // POST /route rejects missing query with 400 and GET /route with 405
    const badRoute = await fetch(`${baseUrl}/route`, {
      method: "POST",
      headers: { Authorization: "Bearer router-hub-token" },
      body: JSON.stringify({ query: "   " }),
    });
    expect(badRoute.status).toBe(400);

    const wrongMethod = await fetch(`${baseUrl}/route`, {
      method: "GET",
      headers: { Authorization: "Bearer router-hub-token" },
    });
    expect(wrongMethod.status).toBe(405);

    // POST /mcp/_router tools/list returns the fixed 3-tool surface
    const toolsListRes = await fetch(`${baseUrl}/mcp/_router`, {
      method: "POST",
      headers: { Authorization: "Bearer router-hub-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(toolsListRes.status).toBe(200);
    const toolsListJson = (await toolsListRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(toolsListJson.result.tools.map((t) => t.name)).toEqual([
      "route_experts",
      "discover_experts",
      "call_routed_tool",
    ]);

    // POST /mcp/_router tools/call route_experts
    const routeCallRes = await fetch(`${baseUrl}/mcp/_router`, {
      method: "POST",
      headers: { Authorization: "Bearer router-hub-token" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "route_experts",
          arguments: { query: "inspect vercel deployment logs" },
        },
      }),
    });
    expect(routeCallRes.status).toBe(200);
    const routeCallJson = (await routeCallRes.json()) as {
      result: { structuredContent: { activatedExperts: Array<{ name: string }> } };
    };
    expect(routeCallJson.result.structuredContent.activatedExperts.map((e) => e.name)).toContain(
      "ops-vercel",
    );

    // POST /mcp/_router tools/call call_routed_tool dispatches to mounted hub handler
    const invokeRes = await fetch(`${baseUrl}/mcp/_router`, {
      method: "POST",
      headers: { Authorization: "Bearer router-hub-token" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "call_routed_tool",
          arguments: {
            server: "ops-github",
            tool: "create_pull_request",
            arguments: { title: "feat: add router" },
          },
        },
      }),
    });
    expect(invokeRes.status).toBe(200);
    const invokeJson = (await invokeRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(invokeJson.result.content[0]?.text).toBe("github:create_pull_request:feat: add router");
  });

  it("scales idle stdio backends to zero and re-spawns transparently on next call", async () => {
    const dir = makeTempDir("litemcp-backend-idle-");
    const backendScript = join(dir, "pid-backend.mjs");
    writeFileSync(
      backendScript,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pid: process.pid } }) + "\\n");
  }
});
`,
      "utf8",
    );

    const hub = createServeHub({
      token: "idle-backend-token",
      port: 0,
      backendIdleTimeoutMs: 120,
      backends: [{ name: "pid-srv", command: process.execPath, args: [backendScript] }],
    });
    await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = hub.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const callPid = async (id: number): Promise<number> => {
        const res = await fetch(`${baseUrl}/mcp/pid-srv`, {
          method: "POST",
          headers: { Authorization: "Bearer idle-backend-token" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }),
        });
        const json = (await res.json()) as { result: { pid: number } };
        return json.result.pid;
      };

      const pid1 = await callPid(1);
      const pid2 = await callPid(2);
      expect(pid2).toBe(pid1);

      await new Promise((r) => setTimeout(r, 260));
      const pid3 = await callPid(3);
      expect(pid3).not.toBe(pid1);
    } finally {
      await hub.close();
    }
  });

  it("scales the hub itself to zero after idleTimeoutMs even when /health is polled", async () => {
    let shutdownCalled = false;
    let closedResolve!: () => void;
    const closedPromise = new Promise<void>((r) => {
      closedResolve = r;
    });

    const hub = createServeHub({
      token: "idle-hub-token",
      port: 0,
      idleTimeoutMs: 180,
      onShutdown: () => {
        shutdownCalled = true;
      },
    });
    hub.server.once("close", closedResolve);
    await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = hub.server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      const health = (await healthRes.json()) as { idleTimeoutMs: number; idleMs: number };
      expect(health.idleTimeoutMs).toBe(180);
      expect(typeof health.idleMs).toBe("number");

      await closedPromise;
      expect(shutdownCalled).toBe(true);
    } finally {
      await hub.close();
    }
  });
});

it("drains a timed-out child without replay or interrupting concurrent reads and recovers after exit", async () => {
  const dir = makeTempDir("litemcp-drain-");
  const script = join(dir, "backend.mjs");
  writeFileSync(
    script,
    `import {createInterface} from "node:readline"
 createInterface({input:process.stdin}).on("line",line=>{
 const msg=JSON.parse(line)
 if(msg.method==="hang")return
 if(msg.method==="exit")process.exit(1)
 setTimeout(()=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:msg.id,result:{pid:process.pid}})+"\\n"),msg.method==="slow"?450:0)
 })`,
  );
  const token = crypto.randomUUID();
  const hub = createServeHub({
    token,
    port: 0,
    requestTimeoutMs: 650,
    backends: ["one", "two"].map((name) => ({ name, command: process.execPath, args: [script] })),
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  try {
    const address = hub.server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    async function call(method: string, route = "one") {
      const res = await fetch(
        `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/mcp/${route}`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
        },
      );
      const body = await res.text();
      return res.ok ? (JSON.parse(body) as { result?: { pid: number } }).result?.pid : undefined;
    }
    const original = await call("ping");
    const sibling = await call("ping", "two");
    expect(original).toBeTypeOf("number");
    const stalled = call("hang");
    await new Promise((resolve) => setTimeout(resolve, 350));
    const slow = call("slow");
    expect(await stalled).toBeUndefined();
    expect(await call("ping", "two")).toBe(sibling);
    expect(await slow).toBe(original);
    const fresh = await call("ping");
    expect(fresh).toBeTypeOf("number");
    expect(fresh).not.toBe(original);
    expect(await call("exit")).toBeUndefined();
    expect(await call("ping")).toBeTypeOf("number");
  } finally {
    await hub.close();
  }
});

it("classifies companion read servers and readOnlyHint servers as read tier on POST /route", async () => {
  const token = crypto.randomUUID();
  const hub = createServeHub({
    token,
    port: 0,
    handlers: {
      github: () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            { name: "github_pr_checks", description: "Inspect GitHub pull request CI checks" },
          ],
        },
      }),
      "ops-github-write": () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [{ name: "github_pr_create", description: "Create a GitHub pull request" }],
        },
      }),
      oss: () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            {
              name: "oss_package",
              description: "Inspect open source package metadata",
              annotations: { readOnlyHint: true },
            },
          ],
        },
      }),
      standalone: () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [{ name: "standalone_mutate", description: "Unknown standalone server tool" }],
        },
      }),
    },
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  try {
    const address = hub.server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const route = async (query: string, includeWrite: boolean) => {
      const res = await fetch(`http://127.0.0.1:${address.port}/route`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query, includeWrite, includePrivileged: false }),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        activatedExperts: Array<{ name: string; tiers: string[] }>;
      };
    };

    const ghRead = await route("Check GitHub pull request CI checks", false);
    expect(ghRead.activatedExperts.map((e) => e.name)).toContain("github");
    expect(ghRead.activatedExperts.map((e) => e.name)).not.toContain("ops-github-write");

    const ossRead = await route("Inspect open source package metadata", false);
    expect(ossRead.activatedExperts.map((e) => e.name)).toContain("oss");

    const standaloneRead = await route("Unknown standalone server tool", false);
    expect(standaloneRead.activatedExperts.map((e) => e.name)).not.toContain("standalone");
  } finally {
    await hub.close();
  }
});

it("appends privacy-safe JSONL router telemetry without storing raw query text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "litemcp-router-metrics-"));
  const metricsPath = join(dir, "router-metrics.jsonl");
  const token = crypto.randomUUID();
  const hub = createServeHub({
    token,
    port: 0,
    metricsPath,
    handlers: {
      github: () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            {
              name: "github_pr_checks",
              description: "Inspect GitHub PR CI checks",
              annotations: { readOnlyHint: true },
            },
          ],
        },
      }),
    },
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  try {
    const address = hub.server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const secretSentinel = "SECRET_PROMPT_SENTINEL_12345";
    const res = await fetch(`http://127.0.0.1:${address.port}/route`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query: `Check GitHub PR CI checks for ${secretSentinel}`,
        includeWrite: false,
      }),
    });
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const raw = readFileSync(metricsPath, "utf8").trim();
    expect(raw).not.toContain(secretSentinel);
    const parsed = JSON.parse(raw) as {
      source: string;
      provider: string;
      activatedExperts: string[];
      totalExperts: number;
    };
    expect(parsed.source).toBe("http");
    expect(parsed.provider).toBe("lexical");
    expect(parsed.activatedExperts).toContain("github");
    expect(parsed.totalExperts).toBe(1);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("discovers plugin MCP server aliases from suite.json and routes both canonical and plugin names", async () => {
  const dir = makeTempDir("litemcp-serve-aliases-");
  mkdirSync(join(dir, ".litemcp"), { recursive: true });
  mkdirSync(join(dir, "plugins", "ops-models", ".litemcp"), { recursive: true });
  writeFileSync(
    join(dir, ".litemcp", "suite.json"),
    JSON.stringify({
      name: "demo-suite",
      hub: { entry: "./hub.mjs" },
      plugins: [{ name: "ops-models", source: "./plugins/ops-models" }],
    }),
  );
  writeFileSync(
    join(dir, "hub.mjs"),
    `export function buildHubHandlers() {
  return {
    models: (msg) => ({ jsonrpc: "2.0", id: msg.id, result: { ok: true, route: "models" } }),
  };
}
`,
  );
  writeFileSync(
    join(dir, "plugins", "ops-models", ".litemcp", "plugin.json"),
    JSON.stringify({ name: "ops-models", version: "1.0.0", description: "Models" }),
  );
  writeFileSync(
    join(dir, "plugins", "ops-models", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "ops-models-read": {
          url: "http://127.0.0.1:47821/mcp/models",
        },
      },
    }),
  );

  const loaded = await loadServeHandlersAndBackends(dir);
  expect(loaded.aliases).toEqual({ "ops-models-read": "models" });

  const token = "alias-test-token";
  const hub = createServeHub({
    token,
    port: 0,
    handlers: loaded.handlers,
    backends: loaded.backends,
    aliases: loaded.aliases,
  });
  await new Promise<void>((resolve) => hub.server.listen(0, "127.0.0.1", resolve));
  try {
    const address = hub.server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const healthRes = await fetch(`${baseUrl}/health`);
    const health = (await healthRes.json()) as {
      servers: string[];
      aliases?: Record<string, string>;
    };
    expect(health.servers).toEqual(["models"]);
    expect(health.aliases).toEqual({ "ops-models-read": "models" });

    for (const routeName of ["models", "ops-models-read", "ops_models_read"]) {
      const rpcRes = await fetch(`${baseUrl}/mcp/${routeName}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
      });
      expect(rpcRes.status).toBe(200);
      const body = (await rpcRes.json()) as { result: { ok: boolean; route: string } };
      expect(body.result).toEqual({ ok: true, route: "models" });
    }
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
