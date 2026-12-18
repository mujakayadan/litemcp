import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  compilePlugin,
  compileSuite,
  detectPluginHarness,
  discoverPlugins,
  inspectPlugin,
  readPlugin,
} from "../compiler.ts";
import { parseFrontmatter } from "../frontmatter.ts";
import {
  compileToCanonical,
  discoverCanonicalSuitePlugins,
  isCanonicalPluginDir,
  readCanonicalPlugin,
  readCanonicalSuiteManifest,
} from "./canonical.ts";

const CLI_PATH = resolve(import.meta.dirname, "..", "cli.ts");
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

function createCanonicalPluginFixture(root: string, name = "ops-canonical"): void {
  mkdirSync(join(root, ".litemcp"), { recursive: true });
  mkdirSync(join(root, "hooks"), { recursive: true });
  mkdirSync(join(root, "rules"), { recursive: true });
  mkdirSync(join(root, "skills", "verify-op", "scripts"), { recursive: true });
  mkdirSync(join(root, "agents"), { recursive: true });
  mkdirSync(join(root, "lib"), { recursive: true });

  writeFileSync(
    join(root, ".litemcp", "plugin.json"),
    JSON.stringify({
      name,
      displayName: "Ops Canonical",
      version: "1.2.3",
      description: "Canonical test plugin.",
      author: { name: "Maintainer" },
      license: "MIT",
      keywords: ["canonical", "ops"],
      homepage: "https://example.com/ops",
      repository: { type: "git", url: "https://example.com/ops.git" },
    }),
  );

  writeFileSync(
    join(root, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "ops-read": {
          url: "http://127.0.0.1:47821/mcp/ops",
          headers: { Authorization: "Bearer ${env:OPS_MCP_TOKEN}" },
        },
        "ops-write": {
          command: "node",
          args: ["${PLUGIN_ROOT}/lib/run-mcp.mjs", "--tier", "write"],
          env: {
            OPS_API_KEY: "${env:OPS_API_KEY}",
            OPS_MODE: "strict",
          },
        },
      },
    }),
  );

  writeFileSync(
    join(root, "hooks", "hooks.json"),
    JSON.stringify({
      version: 1,
      hooks: {
        sessionStart: [{ command: "node ${PLUGIN_ROOT}/hooks/session.mjs", timeout: 5 }],
        beforeShell: [
          {
            command: "node ${PLUGIN_ROOT}/hooks/guard.mjs",
            matcher: "\\bgit\\s+push",
            timeout: 10,
            failClosed: true,
          },
        ],
        beforeMcp: [
          {
            command: "node ${PLUGIN_ROOT}/hooks/mcp-guard.mjs",
            failClosed: true,
          },
        ],
        stop: [{ command: "node ${PLUGIN_ROOT}/hooks/review.mjs", loopLimit: 3 }],
      },
    }),
  );

  writeFileSync(
    join(root, "rules", "always.md"),
    `---
trigger: always_on
description: Always active rule
---

Keep functions small.
`,
  );

  writeFileSync(
    join(root, "rules", "ts-files.md"),
    `---
trigger: glob
globs:
  - src/**/*.ts
  - src/**/*.tsx
description: TypeScript conventions
---

Use strict TypeScript.
`,
  );

  writeFileSync(
    join(root, "rules", "brace-globs.md"),
    `---
trigger: glob
globs:
  - lib/**/*.{js,mjs}
description: Brace glob rule
---

Check lib files.
`,
  );

  writeFileSync(
    join(root, "skills", "verify-op", "SKILL.md"),
    `---
name: verify-op
description: Verify changes before shipping.
---

Run full verification.
`,
  );
  writeFileSync(join(root, "skills", "verify-op", "scripts", "check.sh"), "#!/bin/sh\necho ok\n");

  writeFileSync(
    join(root, "agents", "auditor.md"),
    `---
name: auditor
description: Read-only security auditor
readonly: true
tools:
  - read_file
  - search_web
model: inherit
---

Audit changes carefully.
`,
  );

  writeFileSync(join(root, "lib", "run-mcp.mjs"), "// mcp stub\n");
  writeFileSync(join(root, "hooks", "guard.mjs"), "// guard stub\n");
}

describe("canonical .litemcp adapter", () => {
  it("prioritizes .litemcp/plugin.json over Antigravity and Cursor manifests", () => {
    const dir = makeTempDir("litemcp-canon-prio-");
    mkdirSync(join(dir, ".litemcp"), { recursive: true });
    writeFileSync(join(dir, ".litemcp", "plugin.json"), JSON.stringify({ name: "canon-win" }));
    // Also place colliding root plugin.json (Antigravity) and mcp.json (Cursor)
    writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name: "agy-collide" }));
    writeFileSync(join(dir, "mcp.json"), JSON.stringify({ mcpServers: {} }));

    expect(isCanonicalPluginDir(dir)).toBe(true);
    expect(detectPluginHarness(dir)).toBe("canonical");
    const parsed = readPlugin(dir);
    expect(parsed.sourceHarness).toBe("canonical");
    expect(parsed.name).toBe("canon-win");
  });

  it("discovers .litemcp/suite.json suites with hub config before Cursor marketplaces", () => {
    const suiteDir = makeTempDir("litemcp-canon-suite-");
    const alphaDir = join(suiteDir, "plugins", "alpha");
    const betaDir = join(suiteDir, "plugins", "beta");
    createCanonicalPluginFixture(alphaDir, "alpha");
    createCanonicalPluginFixture(betaDir, "beta");

    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    mkdirSync(join(suiteDir, ".cursor-plugin"), { recursive: true });
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "tickit",
        version: "2.0.0",
        description: "Canonical suite",
        owner: { name: "Maintainer" },
        plugins: [
          { name: "alpha", source: "./plugins/alpha" },
          { name: "beta", source: "./plugins/beta" },
        ],
        hub: {
          entry: "./scripts/hub.ts",
          portEnv: "TICKIT_PORT",
          tokenFile: "~/.litemcp/serve.token",
        },
      }),
    );
    // Colliding cursor marketplace & root mcp.json should not win over .litemcp/suite.json
    writeFileSync(
      join(suiteDir, ".cursor-plugin", "marketplace.json"),
      JSON.stringify({ name: "legacy", plugins: [{ name: "alpha", source: "./plugins/alpha" }] }),
    );
    writeFileSync(join(suiteDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));

    expect(isCanonicalPluginDir(suiteDir)).toBe(false);
    const manifest = readCanonicalSuiteManifest(suiteDir);
    expect(manifest?.name).toBe("tickit");
    expect(manifest?.hub).toEqual({
      entry: "./scripts/hub.ts",
      portEnv: "TICKIT_PORT",
      tokenFile: "~/.litemcp/serve.token",
    });

    const discovered = discoverCanonicalSuitePlugins(suiteDir);
    expect(discovered).toEqual([alphaDir, betaDir]);
    expect(discoverPlugins(suiteDir)).toEqual([alphaDir, betaDir]);

    const outDir = makeTempDir("litemcp-canon-suite-out-");
    const compiled = compileSuite(suiteDir, {
      target: "antigravity",
      outDir,
      multiplex: true,
      stdioEnvProxy: true,
    });
    expect(compiled.results).toHaveLength(3);
    expect(existsSync(join(outDir, "alpha", "plugin.json"))).toBe(true);
    expect(existsSync(join(outDir, "beta", "plugin.json"))).toBe(true);
    expect(existsSync(join(outDir, "_litemcp-dispatcher", "hooks.json"))).toBe(true);
    const alphaMcp = JSON.parse(readFileSync(join(outDir, "alpha", "mcp_config.json"), "utf8"));
    expect(alphaMcp.mcpServers["ops-read"].variables).toBeUndefined();
    expect(alphaMcp.mcpServers["ops-read"].args).toContain("mcp-proxy");
    expect(alphaMcp.mcpServers["ops-write"].args[0]).toBe(
      join(outDir, "alpha", "lib", "run-mcp.mjs"),
    );
  });

  it("reads canonical plugin metadata, placeholders, hooks, rules, skills, and agents", () => {
    const src = makeTempDir("litemcp-canon-read-");
    createCanonicalPluginFixture(src);

    const plugin = readCanonicalPlugin(src);
    expect(plugin.sourceHarness).toBe("canonical");
    expect(plugin.name).toBe("ops-canonical");
    expect(plugin.displayName).toBe("Ops Canonical");
    expect(plugin.keywords).toEqual(["canonical", "ops"]);
    expect(plugin.mcpServers).toHaveLength(2);
    expect(plugin.mcpServers[0]?.headers?.Authorization).toBe("Bearer ${env:OPS_MCP_TOKEN}");
    expect(plugin.mcpServers[1]?.args?.[0]).toBe("${PLUGIN_ROOT}/lib/run-mcp.mjs");
    expect(plugin.hooks.map((h) => h.event)).toEqual([
      "sessionStart",
      "beforeShell",
      "beforeMcp",
      "stop",
    ]);
    expect(plugin.hooks[1]?.commandMatcher).toBe("\\bgit\\s+push");
    expect(plugin.hooks[1]?.failClosed).toBe(true);
    expect(plugin.hooks[3]?.loopLimit).toBe(3);
    expect(plugin.rules).toHaveLength(3);
    expect(plugin.rules.find((r) => r.name === "ts-files")?.trigger).toBe("glob");
    expect(plugin.rules.find((r) => r.name === "ts-files")?.globs).toEqual([
      "src/**/*.ts",
      "src/**/*.tsx",
    ]);
    expect(plugin.rules.find((r) => r.name === "brace-globs")?.globs).toEqual([
      "lib/**/*.{js,mjs}",
    ]);
    expect(plugin.skills.map((s) => s.name)).toEqual(["verify-op"]);
    expect(plugin.agents[0]?.readonly).toBe(true);
    expect(plugin.agents[0]?.tools).toEqual(["read_file", "search_web"]);
  });

  it("round-trips canonical plugins and cross-compiles to all target harnesses", () => {
    const src = makeTempDir("litemcp-canon-rt-src-");
    const canonOut = makeTempDir("litemcp-canon-rt-out-");
    createCanonicalPluginFixture(src);

    const plugin = readPlugin(src);
    const rt = compileToCanonical(plugin, {
      target: "canonical",
      outDir: canonOut,
      runtime: "copy",
    });
    expect(rt.target).toBe("canonical");
    expect(existsSync(join(canonOut, ".litemcp", "plugin.json"))).toBe(true);
    expect(existsSync(join(canonOut, "mcp.json"))).toBe(true);
    expect(existsSync(join(canonOut, "hooks", "hooks.json"))).toBe(true);
    expect(existsSync(join(canonOut, "lib", "run-mcp.mjs"))).toBe(true);
    expect(existsSync(join(canonOut, "skills", "verify-op", "scripts", "check.sh"))).toBe(true);

    const rtRead = readPlugin(canonOut);
    expect(rtRead.sourceHarness).toBe("canonical");
    expect(rtRead.mcpServers[1]?.args?.[0]).toBe("${PLUGIN_ROOT}/lib/run-mcp.mjs");
    expect(rtRead.mcpServers[0]?.headers?.Authorization).toBe("Bearer ${env:OPS_MCP_TOKEN}");

    const ruleFrontmatter = parseFrontmatter(
      readFileSync(join(canonOut, "rules", "ts-files.md"), "utf8"),
    );
    expect(ruleFrontmatter.data.trigger).toBe("glob");
    expect(ruleFrontmatter.data.globs).toEqual(["src/**/*.ts", "src/**/*.tsx"]);

    const targets = [
      "antigravity",
      "cursor",
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "copilot",
    ] as const;
    for (const target of targets) {
      const targetOut = makeTempDir(`litemcp-canon-to-${target}-`);
      const res = compilePlugin(plugin, { target, outDir: targetOut, runtime: "reference" });
      expect(res.target).toBe(target);
      expect(res.filesWritten.length).toBeGreaterThan(0);
      if (target === "antigravity") {
        const agyBrace = parseFrontmatter(
          readFileSync(join(targetOut, "rules", "brace-globs.md"), "utf8"),
        );
        expect(agyBrace.data.globs).toBe("**/lib/**/*.js, **/lib/**/*.mjs");
      }
    }
  });

  it("compiles a Cursor plugin into canonical format normalizing ${CURSOR_PLUGIN_ROOT} and bridging hooks", () => {
    const cursorSrc = makeTempDir("litemcp-cursor-to-canon-src-");
    const canonOut = makeTempDir("litemcp-cursor-to-canon-out-");
    mkdirSync(join(cursorSrc, ".cursor-plugin"), { recursive: true });
    mkdirSync(join(cursorSrc, "hooks"), { recursive: true });
    mkdirSync(join(cursorSrc, "rules"), { recursive: true });

    writeFileSync(
      join(cursorSrc, ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "from-cursor", version: "1.0.0" }),
    );
    writeFileSync(
      join(cursorSrc, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: { command: "node", args: ["${CURSOR_PLUGIN_ROOT}/server.mjs"] },
        },
      }),
    );
    writeFileSync(
      join(cursorSrc, "hooks", "hooks.json"),
      JSON.stringify({
        version: 1,
        hooks: {
          beforeShellExecution: [{ command: "node ./hooks/guard.mjs", matcher: "\\brm\\b" }],
        },
      }),
    );
    writeFileSync(
      join(cursorSrc, "rules", "r.mdc"),
      '---\ndescription: Check TS\nglobs: ["src/**/*.ts"]\n---\nUse TS.\n',
    );

    const canonical = compilePlugin(readPlugin(cursorSrc), {
      target: "canonical",
      outDir: canonOut,
      litemcpBin: "litemcp",
    });
    expect(canonical.target).toBe("canonical");
    const mcp = JSON.parse(readFileSync(join(canonOut, "mcp.json"), "utf8"));
    expect(mcp.mcpServers.local.args[0]).toBe("${PLUGIN_ROOT}/server.mjs");

    const hooks = JSON.parse(readFileSync(join(canonOut, "hooks", "hooks.json"), "utf8"));
    expect(hooks.hooks.beforeShell[0].command).toContain(
      "litemcp hook --from canonical --to cursor",
    );

    const inspected = inspectPlugin(readPlugin(canonOut));
    expect(inspected.sourceHarness).toBe("canonical");
    expect(inspected.hookEvents).toEqual(["beforeShell"]);
  });

  it("supports inspect and compile --to canonical via CLI", () => {
    const src = makeTempDir("litemcp-canon-cli-src-");
    const out = makeTempDir("litemcp-canon-cli-out-");
    createCanonicalPluginFixture(src, "cli-canon");

    const inspectRes = spawnSync(process.execPath, [CLI_PATH, "inspect", src, "--json"], {
      encoding: "utf8",
    });
    expect(inspectRes.status).toBe(0);
    const inspected = JSON.parse(inspectRes.stdout) as Array<{
      name: string;
      sourceHarness: string;
    }>;
    expect(inspected[0]?.name).toBe("cli-canon");
    expect(inspected[0]?.sourceHarness).toBe("canonical");

    const compileRes = spawnSync(
      process.execPath,
      [CLI_PATH, "compile", src, "--to", "canonical", "--out", out, "--json"],
      { encoding: "utf8" },
    );
    expect(compileRes.status).toBe(0);
    expect(existsSync(join(out, ".litemcp", "plugin.json"))).toBe(true);
  });

  it("compiles a canonical suite to Cursor with --multiplex without leaking .litemcp/", async () => {
    const { runDoctor } = await import("../doctor.ts");
    const suiteDir = makeTempDir("litemcp-canon-cursor-suite-");
    const plugDir = join(suiteDir, "plugins", "alpha");
    const outDir = makeTempDir("litemcp-canon-cursor-out-");
    createCanonicalPluginFixture(plugDir, "alpha");
    for (const file of ["session.mjs", "guard.mjs", "mcp-guard.mjs", "review.mjs"]) {
      writeFileSync(join(plugDir, "hooks", file), "// noop hook\n");
    }
    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "demo-suite",
        plugins: [{ name: "alpha", source: "./plugins/alpha" }],
      }),
    );

    const compiled = compileSuite(suiteDir, {
      target: "cursor",
      outDir,
      multiplex: true,
      litemcpBin: "litemcp",
    });

    expect(compiled.results.map((r) => r.pluginName)).toContain("_litemcp-dispatcher");
    const cursorPlugDir = join(outDir, "alpha");
    expect(existsSync(join(cursorPlugDir, ".cursor-plugin", "plugin.json"))).toBe(true);
    expect(existsSync(join(cursorPlugDir, ".litemcp"))).toBe(false);
    expect(existsSync(join(cursorPlugDir, "hooks", "hooks.json"))).toBe(false);
    expect(existsSync(join(outDir, "_litemcp-dispatcher", "hooks", "hooks.json"))).toBe(true);

    const doctorReport = await runDoctor({ dir: outDir });
    expect(doctorReport.ok).toBe(true);
  });
});
