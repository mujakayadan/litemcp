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
    const alphaArgs = compiledMcp.mcpServers.read?.args ?? [];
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

  it("runs hooks init, list, install, test (allow + deny), and uninstall end-to-end", () => {
    const repo = makeTempDir("litemcp-cli-hooks-");

    // Pre-seed a user setting in .claude/settings.json to verify non-destructive merge/uninstall.
    mkdirSync(join(repo, ".claude"), { recursive: true });
    writeFileSync(
      join(repo, ".claude", "settings.json"),
      JSON.stringify({ theme: "dark", permissions: { allow: ["Bash(git status)"] } }, null, 2),
    );

    const initRes = spawnSync(process.execPath, [CLI_PATH, "hooks", "init", repo, "--json"], {
      encoding: "utf8",
    });
    expect(initRes.status).toBe(0);
    const initJson = JSON.parse(initRes.stdout) as {
      path: string;
      created: boolean;
      config: { version: number; hooks: Array<{ id: string }> };
    };
    expect(initJson.created).toBe(true);
    expect(existsSync(initJson.path)).toBe(true);
    expect(initJson.config.hooks.map((h) => h.id)).toContain("block-no-verify");

    const initRefuse = spawnSync(process.execPath, [CLI_PATH, "hooks", "init", repo], {
      encoding: "utf8",
    });
    expect(initRefuse.status).toBe(1);

    const listBefore = spawnSync(process.execPath, [CLI_PATH, "hooks", "list", repo, "--json"], {
      encoding: "utf8",
    });
    expect(listBefore.status).toBe(0);
    const listBeforeJson = JSON.parse(listBefore.stdout) as {
      hooks: Array<{ id: string; enabled: boolean }>;
      installedHarnesses: Array<{ harness: string; installed: boolean }>;
    };
    expect(listBeforeJson.hooks.length).toBeGreaterThanOrEqual(4);
    expect(listBeforeJson.installedHarnesses.every((h) => !h.installed)).toBe(true);

    const dryInstall = spawnSync(
      process.execPath,
      [CLI_PATH, "hooks", "install", repo, "--harnesses", "claude-code,cursor", "--dry-run"],
      { encoding: "utf8" },
    );
    expect(dryInstall.status).toBe(0);
    expect(dryInstall.stdout).toContain("[dry-run]");
    expect(existsSync(join(repo, ".cursor", "hooks.json"))).toBe(false);

    const installRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "hooks",
        "install",
        repo,
        "--harnesses",
        "claude-code,cursor",
        "--bridge-self",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(installRes.status).toBe(0);
    const installJson = JSON.parse(installRes.stdout) as {
      dryRun: boolean;
      harnesses: Array<{ harness: string; written: boolean }>;
    };
    expect(installJson.dryRun).toBe(false);
    expect(installJson.harnesses.map((h) => h.harness)).toEqual(["claude-code", "cursor"]);
    expect(existsSync(join(repo, ".litemcp", "dispatch-claude-code.json"))).toBe(true);
    expect(existsSync(join(repo, ".cursor", "hooks.json"))).toBe(true);

    const listAfter = spawnSync(process.execPath, [CLI_PATH, "hooks", "list", repo, "--json"], {
      encoding: "utf8",
    });
    expect(listAfter.status).toBe(0);
    const listAfterJson = JSON.parse(listAfter.stdout) as {
      installedHarnesses: Array<{ harness: string; installed: boolean }>;
    };
    expect(
      listAfterJson.installedHarnesses.find((h) => h.harness === "claude-code")?.installed,
    ).toBe(true);
    expect(listAfterJson.installedHarnesses.find((h) => h.harness === "cursor")?.installed).toBe(
      true,
    );

    const denyRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "hooks",
        "test",
        repo,
        "--event",
        "beforeShell",
        "--command",
        "git commit --no-verify -m x",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(denyRes.status).toBe(0);
    const denyJson = JSON.parse(denyRes.stdout) as {
      decision: string;
      matchedHookIds: string[];
    };
    expect(denyJson.decision).toBe("deny");
    expect(denyJson.matchedHookIds).toContain("block-no-verify");

    const allowRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "hooks",
        "test",
        repo,
        "--event",
        "beforeShell",
        "--command",
        "git status",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(allowRes.status).toBe(0);
    const allowJson = JSON.parse(allowRes.stdout) as { decision: string };
    expect(allowJson.decision).toBe("allow");

    const protectedRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "hooks",
        "test",
        repo,
        "--event",
        "preToolUse",
        "--tool",
        "write_file",
        "--path",
        ".env.local",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(protectedRes.status).toBe(0);
    const protectedJson = JSON.parse(protectedRes.stdout) as { decision: string };
    expect(protectedJson.decision).toBe("deny");

    const fixturePath = join(repo, "fixture.json");
    writeFileSync(
      fixturePath,
      JSON.stringify({
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: "git reset --hard HEAD~1" } },
      }),
    );
    const fixtureRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "hooks",
        "test",
        repo,
        "--event",
        "beforeShell",
        "--harness",
        "antigravity",
        "--fixture",
        fixturePath,
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(fixtureRes.status).toBe(0);
    const fixtureJson = JSON.parse(fixtureRes.stdout) as { decision: string };
    expect(fixtureJson.decision).toBe("deny");

    const uninstallRes = spawnSync(
      process.execPath,
      [CLI_PATH, "hooks", "uninstall", repo, "--harnesses", "claude-code,cursor", "--json"],
      { encoding: "utf8" },
    );
    expect(uninstallRes.status).toBe(0);
    const uninstallJson = JSON.parse(uninstallRes.stdout) as {
      filesModified: string[];
      filesRemoved: string[];
    };
    expect(uninstallJson.filesModified).toContain(join(repo, ".claude", "settings.json"));
    expect(uninstallJson.filesRemoved).toContain(
      join(repo, ".litemcp", "dispatch-claude-code.json"),
    );

    const claudeAfter = JSON.parse(
      readFileSync(join(repo, ".claude", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(claudeAfter.theme).toBe("dark");
    expect(claudeAfter.hooks).toBeUndefined();

    const missingEvent = spawnSync(process.execPath, [CLI_PATH, "hooks", "test", repo], {
      encoding: "utf8",
    });
    expect(missingEvent.status).toBe(1);
  });

  it("runs publish-index, add, install --frozen-lockfile, graph, audit, and remove end-to-end", () => {
    const storeDir = makeTempDir("litemcp-cli-store-");
    const env = { ...process.env, LITEMCP_STORE_DIR: storeDir };
    const suite = makeTempDir("litemcp-cli-suite-");
    const coreDir = join(suite, "plugins", "core");
    const appDir = join(suite, "plugins", "app");
    mkdirSync(join(coreDir, ".litemcp"), { recursive: true });
    mkdirSync(join(appDir, ".litemcp"), { recursive: true });
    writeFileSync(
      join(coreDir, ".litemcp", "plugin.json"),
      JSON.stringify({ name: "core", version: "1.0.0" }),
    );
    writeFileSync(
      join(appDir, ".litemcp", "plugin.json"),
      JSON.stringify({ name: "app", version: "1.2.0", dependencies: { core: "^1.0.0" } }),
    );
    mkdirSync(join(suite, ".litemcp"), { recursive: true });
    writeFileSync(
      join(suite, ".litemcp", "suite.json"),
      JSON.stringify({ name: "demo", plugins: ["plugins/core", "plugins/app"] }),
    );

    const indexPath = join(suite, "registry", "index.json");
    const pub = spawnSync(
      process.execPath,
      [CLI_PATH, "publish-index", suite, "--out", indexPath, "--name", "demo"],
      { encoding: "utf8", env },
    );
    expect(pub.status).toBe(0);
    expect(pub.stdout).toContain("Published sparse index");

    const ws = makeTempDir("litemcp-cli-ws-");
    const addRes = spawnSync(
      process.execPath,
      [CLI_PATH, "add", "app@^1.0.0", ws, "--registry", `demo=${indexPath}`, "--json"],
      { encoding: "utf8", env },
    );
    expect(addRes.status).toBe(0);
    const added = JSON.parse(addRes.stdout) as { graph: { order: string[] } };
    expect(added.graph.order).toEqual(["core", "app"]);

    const instRes = spawnSync(
      process.execPath,
      [CLI_PATH, "install", ws, "--frozen-lockfile", "--json"],
      { encoding: "utf8", env },
    );
    expect(instRes.status).toBe(0);

    const graphRes = spawnSync(process.execPath, [CLI_PATH, "graph", ws], {
      encoding: "utf8",
      env,
    });
    expect(graphRes.status).toBe(0);
    expect(graphRes.stdout).toContain("app@1.2.0");
    expect(graphRes.stdout).toContain("core@1.0.0");

    const auditRes = spawnSync(process.execPath, [CLI_PATH, "audit", ws, "--json"], {
      encoding: "utf8",
      env,
    });
    expect(auditRes.status).toBe(0);
    const auditJson = JSON.parse(auditRes.stdout) as { ok: boolean; checkedPackages: number };
    expect(auditJson.ok).toBe(true);
    expect(auditJson.checkedPackages).toBe(2);

    const rmRes = spawnSync(process.execPath, [CLI_PATH, "remove", "app", ws, "--json"], {
      encoding: "utf8",
      env,
    });
    expect(rmRes.status).toBe(0);
    const rmJson = JSON.parse(rmRes.stdout) as { graph: { order: string[] } };
    expect(rmJson.graph.order).toEqual([]);
  });

  it("routes queries via `litemcp route` against a sparse registry index", () => {
    const dir = makeTempDir("litemcp-cli-route-");
    const indexPath = join(dir, "index.json");
    writeFileSync(
      indexPath,
      JSON.stringify(
        {
          version: 1,
          name: "test-index",
          generatedAt: "2026-12-10T00:00:00Z",
          packages: {
            "ops-github": [
              {
                name: "ops-github",
                version: "1.0.0",
                description: "GitHub repositories, pull requests, issues, and CI workflows",
                source: "file:./plugins/ops-github",
                integrity: "sha256-0000",
                permissions: {
                  mcpServers: ["ops-github"],
                  mcpTiers: ["read", "write"],
                  hookEvents: [],
                },
                provides: {
                  mcpServers: ["ops-github"],
                  rules: 0,
                  skills: 0,
                  agents: 0,
                  hooks: 0,
                },
              },
            ],
            "ops-vercel": [
              {
                name: "ops-vercel",
                version: "1.0.0",
                description: "Vercel deployments, preview builds, domains, and runtime logs",
                source: "file:./plugins/ops-vercel",
                integrity: "sha256-1111",
                permissions: {
                  mcpServers: ["ops-vercel"],
                  mcpTiers: ["read"],
                  hookEvents: [],
                },
                provides: {
                  mcpServers: ["ops-vercel"],
                  rules: 0,
                  skills: 0,
                  agents: 0,
                  hooks: 0,
                },
              },
            ],
            "ops-iam-admin": [
              {
                name: "ops-iam-admin",
                version: "1.0.0",
                description: "Privileged AWS IAM root admin role and secret rotation",
                source: "file:./plugins/ops-iam-admin",
                integrity: "sha256-2222",
                permissions: {
                  mcpServers: ["ops-iam-admin"],
                  mcpTiers: ["privileged"],
                  hookEvents: [],
                },
                provides: {
                  mcpServers: ["ops-iam-admin"],
                  rules: 0,
                  skills: 0,
                  agents: 0,
                  hooks: 0,
                },
              },
            ],
          },
        },
        null,
        2,
      ),
    );

    const routeJsonRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "route",
        "open a pull request and check vercel deployment",
        "--source",
        indexPath,
        "--provider",
        "lexical",
        "--top-k-experts",
        "3",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(routeJsonRes.status).toBe(0);
    const decision = JSON.parse(routeJsonRes.stdout) as {
      provider: string;
      activatedExperts: Array<{ name: string; score: number }>;
      policyFlags: { requiresWrite: boolean; requiresPrivileged: boolean };
      monotonicExperts: string[];
    };
    expect(decision.provider).toBe("lexical");
    const names = decision.activatedExperts.map((e) => e.name);
    expect(names).toContain("ops-github");
    expect(names).toContain("ops-vercel");
    expect(names).not.toContain("ops-iam-admin");
    expect(decision.monotonicExperts).toEqual(names);

    // Privileged expert filtered by default, included when --include-privileged is set
    const privBlocked = spawnSync(
      process.execPath,
      [CLI_PATH, "route", "rotate iam admin secrets", "--source", indexPath, "--json"],
      { encoding: "utf8" },
    );
    expect(privBlocked.status).toBe(0);
    const privBlockedJson = JSON.parse(privBlocked.stdout) as {
      activatedExperts: Array<{ name: string }>;
    };
    expect(privBlockedJson.activatedExperts.map((e) => e.name)).not.toContain("ops-iam-admin");

    const privAllowed = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "route",
        "rotate iam admin secrets",
        "--source",
        indexPath,
        "--include-privileged",
        "--json",
      ],
      { encoding: "utf8" },
    );
    expect(privAllowed.status).toBe(0);
    const privAllowedJson = JSON.parse(privAllowed.stdout) as {
      activatedExperts: Array<{ name: string }>;
      policyFlags: { requiresPrivileged: boolean };
    };
    expect(privAllowedJson.policyFlags.requiresPrivileged).toBe(true);
    expect(privAllowedJson.activatedExperts.map((e) => e.name)).toContain("ops-iam-admin");

    // Human-readable output mode
    const textRes = spawnSync(
      process.execPath,
      [CLI_PATH, "route", "check vercel deployment", "--source", indexPath],
      { encoding: "utf8" },
    );
    expect(textRes.status).toBe(0);
    expect(textRes.stdout).toContain("Provider: lexical");
    expect(textRes.stdout).toContain("ops-vercel");

    // Error on invalid provider
    const badProvider = spawnSync(
      process.execPath,
      [CLI_PATH, "route", "hello", "--source", indexPath, "--provider", "invalid-provider"],
      { encoding: "utf8" },
    );
    expect(badProvider.status).toBe(1);
  });
});
