import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCursorDispatchTargets,
  compileToCursor,
  writeCursorDispatcher,
} from "./adapters/cursor.ts";
import { compileSuite, readPlugin } from "./compiler.ts";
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

  it("auto-detects and passes on compiled Cursor multiplexed suite with token availability and live /health", async () => {
    const srcSuite = makeTempDir("litemcp-doc-cur-src-");
    const outDir = makeTempDir("litemcp-doc-cur-out-");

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
        hooks: { beforeMCPExecution: [{ command: "node ./hooks/check.mjs" }] },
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

    const plugin = readPlugin(pDir);
    const pluginOut = join(outDir, plugin.name);
    compileToCursor(plugin, {
      target: "cursor",
      outDir: pluginOut,
      runtime: "reference",
      skipHooks: true,
    });
    const targets = buildCursorDispatchTargets([{ plugin, outDir: pluginOut }], "reference");
    writeCursorDispatcher(outDir, targets, "litemcp");

    const report = await runDoctor({
      dir: outDir,
      env: { OPS_MCP_TOKEN: "test-token" },
    });
    expect(report.ok).toBe(true);
    expect(report.counts.fail).toBe(0);
    expect(report.counts.warn).toBe(0);
    expect(
      report.checks.some((c) => c.id === "bundles:plugins" && c.message.includes("2 cursor")),
    ).toBe(true);
    expect(report.checks.some((c) => c.id === "antigravity:variables")).toBe(false);
    expect(report.checks.some((c) => c.id === "auth:OPS_MCP_TOKEN" && c.status === "pass")).toBe(
      true,
    );
    expect(report.checks.some((c) => c.id === "dispatch:targets" && c.status === "pass")).toBe(
      true,
    );
  });

  it("validates single-plugin Cursor directories and flags broken Cursor manifests, missing tokens, and missing dispatcher hooks", async () => {
    const singleDir = makeTempDir("litemcp-doc-cur-single-");
    mkdirSync(join(singleDir, ".cursor-plugin"), { recursive: true });
    mkdirSync(join(singleDir, "hooks"), { recursive: true });
    writeFileSync(
      join(singleDir, ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "solo-cursor", version: "1.0.0" }),
    );
    writeFileSync(
      join(singleDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          docs: {
            url: "https://docs.example.com/mcp",
            headers: { Authorization: "Bearer ${env:MISSING_CURSOR_TOKEN}" },
          },
        },
      }),
    );
    writeFileSync(
      join(singleDir, "hooks", "hooks.json"),
      JSON.stringify({ version: 1, hooks: {} }),
    );

    const singleReport = await runDoctor({ dir: singleDir, env: {} });
    expect(singleReport.ok).toBe(true);
    expect(
      singleReport.checks.some((c) => c.id === "auth:MISSING_CURSOR_TOKEN" && c.status === "warn"),
    ).toBe(true);

    const brokenSuite = makeTempDir("litemcp-doc-cur-broken-");
    mkdirSync(join(brokenSuite, "bad-cur", ".cursor-plugin"), { recursive: true });
    mkdirSync(join(brokenSuite, "bad-cur", "hooks"), { recursive: true });
    writeFileSync(join(brokenSuite, "bad-cur", ".cursor-plugin", "plugin.json"), "{invalid-json");
    writeFileSync(join(brokenSuite, "bad-cur", "mcp.json"), "{invalid-mcp");
    writeFileSync(join(brokenSuite, "bad-cur", "hooks", "hooks.json"), "{invalid-hooks");
    writeFileSync(
      join(brokenSuite, ".litemcp-hooks.json"),
      JSON.stringify({
        version: 1,
        from: "cursor",
        targets: [],
      }),
    );

    const brokenReport = await runDoctor({ dir: brokenSuite, env: {} });
    expect(brokenReport.ok).toBe(false);
    expect(
      brokenReport.checks.some((c) => c.id === "plugin:bad-cur:manifest" && c.status === "fail"),
    ).toBe(true);
    expect(
      brokenReport.checks.some((c) => c.id === "plugin:bad-cur:mcp" && c.status === "fail"),
    ).toBe(true);
    expect(
      brokenReport.checks.some((c) => c.id === "plugin:bad-cur:hooks" && c.status === "fail"),
    ).toBe(true);
    expect(brokenReport.checks.some((c) => c.id === "dispatch:plugin" && c.status === "fail")).toBe(
      true,
    );
  });

  it("validates mixed Antigravity and Cursor bundles under the same --dir", async () => {
    const mixedDir = makeTempDir("litemcp-doc-mixed-");
    mkdirSync(join(mixedDir, "agy-plugin"), { recursive: true });
    mkdirSync(join(mixedDir, "cur-plugin", ".cursor-plugin"), { recursive: true });
    mkdirSync(join(mixedDir, "cur-plugin", "hooks"), { recursive: true });

    writeFileSync(
      join(mixedDir, "agy-plugin", "plugin.json"),
      JSON.stringify({ name: "agy-plugin" }),
    );
    writeFileSync(
      join(mixedDir, "agy-plugin", "mcp_config.json"),
      JSON.stringify({ mcpServers: { local: { command: "node", args: ["srv.js"] } } }),
    );

    writeFileSync(
      join(mixedDir, "cur-plugin", ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "cur-plugin" }),
    );
    writeFileSync(
      join(mixedDir, "cur-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          proxy: {
            command: "litemcp",
            args: [
              "mcp-proxy",
              "--url",
              "https://api.example.com/mcp",
              "--header-env",
              "X-Key=API_KEY",
            ],
          },
        },
      }),
    );
    writeFileSync(
      join(mixedDir, "cur-plugin", "hooks", "hooks.json"),
      JSON.stringify({ version: 1, hooks: {} }),
    );

    const report = await runDoctor({ dir: mixedDir, env: { API_KEY: "present" } });
    expect(report.ok).toBe(true);
    expect(report.counts.warn).toBe(0);
    expect(
      report.checks.some(
        (c) =>
          c.id === "bundles:plugins" &&
          c.message.includes("1 antigravity") &&
          c.message.includes("1 cursor"),
      ),
    ).toBe(true);
    expect(report.checks.some((c) => c.id === "antigravity:variables" && c.status === "pass")).toBe(
      true,
    );
    expect(report.checks.some((c) => c.id === "auth:API_KEY" && c.status === "pass")).toBe(true);
  });
});

it("requires a validated route, credential and exact authenticated discovery without echoing responses", async () => {
  const token = crypto.randomUUID();
  const probeTool = "control/control_status";
  const env = { OPS_MCP_TOKEN: token };
  let calls = 0;
  const fetchImpl: typeof fetch = async (url, options) => {
    calls++;
    expect(String(url)).toBe("http://127.0.0.1:47821/mcp/control");
    expect(options?.redirect).toBe("error");
    expect(JSON.parse(String(options?.body)).method).toBe("tools/list");
    expect(new Headers(options?.headers).get("Authorization")).toBe(`Bearer ${token}`);
    return Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "control_status", description: token }] },
    });
  };
  for (const invalid of ["../other", "a/b/c", "https://example.com/a"])
    expect((await runDoctor({ probeTool: invalid, env, fetchImpl })).ok).toBe(false);
  expect((await runDoctor({ probeTool, env: {}, fetchImpl })).ok).toBe(false);
  expect(calls).toBe(0);
  const ok = await runDoctor({ probeTool, env, fetchImpl });
  expect(ok.ok).toBe(true);
  expect(JSON.stringify(ok)).not.toContain(token);
  expect((await runDoctor({ probeTool: "control/other", env, fetchImpl })).ok).toBe(false);
});

it("classifies claude-code and gemini-cli compiled bundles accurately instead of cursor", async () => {
  const dir = makeTempDir("litemcp-doc-layouts-");
  mkdirSync(join(dir, "cc-plugin", ".claude-plugin"), { recursive: true });
  mkdirSync(join(dir, "cc-plugin", "hooks"), { recursive: true });
  writeFileSync(
    join(dir, "cc-plugin", ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "cc-plugin", version: "1.0.0" }),
  );
  writeFileSync(join(dir, "cc-plugin", ".mcp.json"), JSON.stringify({ mcpServers: {} }));
  writeFileSync(join(dir, "cc-plugin", "hooks", "hooks.json"), JSON.stringify({ hooks: {} }));

  mkdirSync(join(dir, "gem-ext", "hooks"), { recursive: true });
  writeFileSync(
    join(dir, "gem-ext", "gemini-extension.json"),
    JSON.stringify({ name: "gem-ext", version: "1.0.0", mcpServers: {} }),
  );
  writeFileSync(join(dir, "gem-ext", "hooks", "hooks.json"), JSON.stringify({ hooks: {} }));

  const report = await runDoctor({ dir, env: {} });
  expect(report.ok).toBe(true);
  const summary = report.checks.find((c) => c.id === "bundles:plugins")?.message ?? "";
  expect(summary).toContain("1 claude-code");
  expect(summary).toContain("1 gemini-cli");
  expect(summary).not.toContain("cursor");
});
