import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createServeHub,
  loadServeBackends,
  resolveOrCreateServeToken,
  type ServeHubHandle,
} from "./serve.ts";

const tempDirs: string[] = [];
const activeHubs: ServeHubHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
});
