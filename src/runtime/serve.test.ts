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
});
