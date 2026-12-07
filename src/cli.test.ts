import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const CLI_PATH = resolve(import.meta.dirname, "cli.ts");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("litemcp CLI", () => {
  it("runs inspect, compile, and hook bridge commands", () => {
    const src = makeTempDir("litemcp-cli-src-");
    const out = makeTempDir("litemcp-cli-out-");

    mkdirSync(join(src, ".cursor-plugin"), { recursive: true });
    mkdirSync(join(src, "hooks"), { recursive: true });
    writeFileSync(
      join(src, ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "cli-demo", version: "1.0.0" }),
    );
    writeFileSync(
      join(src, "hooks", "guard.mjs"),
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const p=JSON.parse(s);process.stdout.write(JSON.stringify({permission:p.command?.includes("rm")?"deny":"allow",agent_message:"Blocked by cli-demo."}));});`,
    );
    writeFileSync(
      join(src, "hooks", "hooks.json"),
      JSON.stringify({
        version: 1,
        hooks: {
          beforeShellExecution: [{ command: "node ./hooks/guard.mjs", failClosed: true }],
        },
      }),
    );

    const inspectRes = spawnSync(process.execPath, [CLI_PATH, "inspect", src, "--json"], {
      encoding: "utf8",
    });
    expect(inspectRes.status).toBe(0);
    const inspected = JSON.parse(inspectRes.stdout) as Array<{
      name: string;
      sourceHarness: string;
    }>;
    expect(inspected[0]?.name).toBe("cli-demo");
    expect(inspected[0]?.sourceHarness).toBe("cursor");

    const compileRes = spawnSync(
      process.execPath,
      [CLI_PATH, "compile", src, "--to", "antigravity", "--out", out, "--bridge-self", "--json"],
      { encoding: "utf8" },
    );
    expect(compileRes.status).toBe(0);
    expect(existsSync(join(out, "hooks.json"))).toBe(true);

    const hookRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "hook",
        "--from",
        "antigravity",
        "--to",
        "cursor",
        "--event",
        "beforeShell",
        "--plugin-root",
        src,
        "--",
        process.execPath,
        "./hooks/guard.mjs",
      ],
      {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "run_command", args: { CommandLine: "rm -rf /tmp/x" } },
        }),
        encoding: "utf8",
      },
    );
    expect(hookRes.status).toBe(0);
    expect(JSON.parse(hookRes.stdout)).toEqual({
      decision: "deny",
      reason: "Blocked by cli-demo.",
    });

    writeFileSync(
      join(out, "dispatch.json"),
      JSON.stringify({
        version: 1,
        from: "antigravity",
        targets: [
          {
            pluginName: "cli-demo",
            from: "antigravity",
            to: "cursor",
            event: "beforeShell",
            pluginRoot: src,
            command: [process.execPath, "./hooks/guard.mjs"],
            failClosed: true,
          },
        ],
      }),
    );

    const dispatchRes = spawnSync(
      process.execPath,
      [CLI_PATH, "dispatch", "--manifest", join(out, "dispatch.json")],
      {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { name: "run_command", args: { CommandLine: "rm -rf /tmp/x" } },
        }),
        encoding: "utf8",
      },
    );
    expect(dispatchRes.status).toBe(0);
    expect(JSON.parse(dispatchRes.stdout)).toEqual({
      decision: "deny",
      reason: "Blocked by cli-demo.",
    });

    const badCmd = spawnSync(process.execPath, [CLI_PATH, "unknown-cmd"], { encoding: "utf8" });
    expect(badCmd.status).toBe(1);
  });

  it("logs info diagnostics at INFO level and aggregates repeated suite notices", () => {
    const suite = makeTempDir("litemcp-cli-suite-");
    const out = makeTempDir("litemcp-cli-suite-out-");

    for (const name of ["plugin-a", "plugin-b"]) {
      const pDir = join(suite, "plugins", name);
      mkdirSync(join(pDir, ".cursor-plugin"), { recursive: true });
      writeFileSync(
        join(pDir, ".cursor-plugin", "plugin.json"),
        JSON.stringify({ name, version: "1.0.0" }),
      );
      writeFileSync(
        join(pDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            [`${name}-read`]: {
              url: "http://127.0.0.1:47821/mcp/test",
              headers: { Authorization: "Bearer ${env:SHARED_TEST_TOKEN}" },
            },
          },
        }),
      );
    }

    const res = spawnSync(
      process.execPath,
      [CLI_PATH, "compile", join(suite, "plugins"), "--to", "antigravity", "--out", out],
      { encoding: "utf8" },
    );
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain("[WARN]");
    const infoLines = res.stderr
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.includes("Declares Antigravity variables"));
    expect(infoLines).toHaveLength(1);
    expect(infoLines[0]).toContain("[INFO]");
    expect(infoLines[0]).toContain('"count":2');
    expect(infoLines[0]).toContain("plugin-a");
    expect(infoLines[0]).toContain("plugin-b");

    const jsonRes = spawnSync(
      process.execPath,
      [CLI_PATH, "compile", join(suite, "plugins"), "--to", "antigravity", "--out", out, "--json"],
      { encoding: "utf8" },
    );
    expect(jsonRes.status).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as {
      results: Array<{ pluginName: string; warnings: Array<{ severity: string }> }>;
    };
    expect(parsed.results).toHaveLength(2);
    expect(parsed.results[0]?.warnings[0]?.severity).toBe("info");
    expect(parsed.results[1]?.warnings[0]?.severity).toBe("info");

    const proxyOut = makeTempDir("litemcp-cli-proxy-out-");
    const tokenFile = join(suite, "serve.token");
    writeFileSync(tokenFile, "test-token-value");

    const proxyCompile = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "compile",
        join(suite, "plugins"),
        "--to",
        "antigravity",
        "--out",
        proxyOut,
        "--bridge-self",
        "--stdio-env-proxy",
        "--token-file",
        tokenFile,
      ],
      { encoding: "utf8" },
    );
    expect(proxyCompile.status).toBe(0);
    expect(proxyCompile.stderr).not.toContain("Declares Antigravity variables");

    const doctorRes = spawnSync(
      process.execPath,
      [CLI_PATH, "doctor", "--dir", proxyOut, "--json"],
      { encoding: "utf8" },
    );
    expect(doctorRes.status).toBe(0);
    const doctorJson = JSON.parse(doctorRes.stdout) as { ok: boolean; counts: { fail: number } };
    expect(doctorJson.ok).toBe(true);
    expect(doctorJson.counts.fail).toBe(0);

    const autostartOut = makeTempDir("litemcp-cli-autostart-out-");
    const autostartCompile = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "compile",
        join(suite, "plugins"),
        "--to",
        "antigravity",
        "--out",
        autostartOut,
        "--bridge-self",
        "--stdio-env-proxy",
        "--token-file",
        tokenFile,
        "--autostart-hub",
      ],
      { encoding: "utf8" },
    );
    expect(autostartCompile.status).toBe(0);
    const compiledMcp = JSON.parse(
      readFileSync(join(autostartOut, "plugin-a", "mcp_config.json"), "utf8"),
    ) as { mcpServers: Record<string, { args?: string[] }> };
    const alphaArgs = compiledMcp.mcpServers["plugin-a-read"]?.args ?? [];
    const b64Idx = alphaArgs.indexOf("--autostart-b64");
    expect(b64Idx).toBeGreaterThan(-1);
    const decoded = JSON.parse(
      Buffer.from(alphaArgs[b64Idx + 1] ?? "", "base64").toString("utf8"),
    ) as string[];
    expect(decoded).toContain("serve");
    expect(decoded).toContain("--config");
    expect(decoded).toContain("--token-file");
    expect(decoded).toContain(tokenFile);
    expect(decoded).toContain("--token-env");
    expect(decoded).toContain("SHARED_TEST_TOKEN");
  });
});
