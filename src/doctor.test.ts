import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compileSuite } from "./compiler.ts";
import { runDoctor } from "./doctor.ts";

const tempDirs: string[] = [];
const openServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("litemcp doctor", () => {
  it("passes on clean stdio-env-proxy bundle with valid dispatch scripts, token file, and live /health", async () => {
    const srcSuite = makeTempDir("litemcp-doc-src-");
    const outDir = makeTempDir("litemcp-doc-out-");
    const tokenPath = join(srcSuite, "serve.token");
    writeFileSync(tokenPath, "tok-secret-value");

    const healthServer = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { connection: "close" });
      res.end();
    });
    openServers.push(healthServer);
    await new Promise<void>((resolve, reject) => {
      healthServer.once("error", reject);
      healthServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = healthServer.address();
    if (!addr || typeof addr === "string") throw new Error("Missing health server port");

    const pDir = join(srcSuite, "plugins", "ops-github");
    mkdirSync(join(pDir, ".cursor-plugin"), { recursive: true });
    mkdirSync(join(pDir, "hooks"), { recursive: true });
    writeFileSync(
      join(pDir, ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "ops-github", version: "1.0.0" }),
    );
    writeFileSync(join(pDir, "hooks", "check.mjs"), "process.stdout.write('{}');");
    writeFileSync(
      join(pDir, "hooks", "hooks.json"),
      JSON.stringify({
        version: 1,
        hooks: { preToolUse: [{ command: "node ./hooks/check.mjs" }] },
      }),
    );
    writeFileSync(
      join(pDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          github: {
            url: `http://127.0.0.1:${addr.port}/mcp/github`,
            headers: { Authorization: "Bearer ${env:OPS_MCP_TOKEN}" },
          },
        },
      }),
    );

    compileSuite(join(srcSuite, "plugins"), {
      target: "antigravity",
      outDir,
      multiplex: true,
      stdioEnvProxy: true,
      proxyTokenFile: tokenPath,
    });

    const report = await runDoctor({ dir: outDir, env: {} });
    expect(report.ok).toBe(true);
    expect(report.counts.fail).toBe(0);
    expect(report.counts.warn).toBe(0);
  });

  it("flags variables warnings, missing dispatch scripts, and unreachable explicit probes", async () => {
    const outDir = makeTempDir("litemcp-doc-broken-");
    mkdirSync(join(outDir, "broken-plugin"), { recursive: true });
    mkdirSync(join(outDir, "_litemcp-dispatcher"), { recursive: true });

    writeFileSync(
      join(outDir, "broken-plugin", "plugin.json"),
      JSON.stringify({ name: "broken-plugin" }),
    );
    writeFileSync(
      join(outDir, "broken-plugin", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          api: {
            url: "https://example.com/mcp",
            headers: { Authorization: "Bearer ${TOKEN}" },
            variables: [{ name: "TOKEN", title: "Token" }],
          },
        },
      }),
    );
    writeFileSync(join(outDir, "_litemcp-dispatcher", "hooks.json"), "{}");
    writeFileSync(
      join(outDir, ".litemcp-hooks.json"),
      JSON.stringify({
        version: 1,
        from: "antigravity",
        targets: [
          {
            pluginName: "broken-plugin",
            from: "antigravity",
            to: "cursor",
            event: "beforeShell",
            pluginRoot: outDir,
            command: ["node", "./hooks/does-not-exist.mjs"],
          },
        ],
      }),
    );

    const report = await runDoctor({
      dir: outDir,
      probeUrls: ["http://127.0.0.1:1/health"],
      fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")),
    });

    expect(report.ok).toBe(false);
    expect(report.checks.some((c) => c.id === "antigravity:variables" && c.status === "warn")).toBe(
      true,
    );
    expect(report.checks.some((c) => c.id === "dispatch:targets" && c.status === "fail")).toBe(
      true,
    );
    expect(
      report.checks.some((c) => c.id === "probe:http://127.0.0.1:1/health" && c.status === "fail"),
    ).toBe(true);
  });
});
