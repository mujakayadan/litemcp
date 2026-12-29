import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isAntigravityPluginDir } from "./adapters/antigravity.ts";
import {
  compileSuite,
  detectPluginHarness,
  discoverPlugins,
  inspectPlugin,
  readPlugin,
} from "./compiler.ts";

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

describe("suite discovery and compilation", () => {
  it("discovers and compiles a marketplace suite into Antigravity plugins", () => {
    const suiteDir = makeTempDir("litemcp-suite-");
    const outDir = makeTempDir("litemcp-suite-out-");

    mkdirSync(join(suiteDir, ".cursor-plugin"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "alpha", ".cursor-plugin"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "beta", ".cursor-plugin"), { recursive: true });

    writeFileSync(
      join(suiteDir, ".cursor-plugin", "marketplace.json"),
      JSON.stringify({
        name: "demo-suite",
        plugins: [
          { name: "alpha", source: "./plugins/alpha" },
          { name: "beta", source: "./plugins/beta" },
        ],
      }),
    );

    writeFileSync(
      join(suiteDir, "plugins", "alpha", ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "alpha", version: "1.0.0" }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "beta", ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "beta", version: "1.0.0" }),
    );

    const discovered = discoverPlugins(suiteDir);
    expect(discovered).toHaveLength(2);

    const inspection = inspectPlugin(readPlugin(discovered[0] ?? ""));
    expect(inspection.name).toBe("alpha");

    const result = compileSuite(suiteDir, {
      target: "antigravity",
      outDir,
      writeRegistry: true,
    });

    expect(result.results).toHaveLength(2);
    expect(existsSync(join(outDir, "alpha", "plugin.json"))).toBe(true);
    expect(existsSync(join(outDir, "beta", "plugin.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(outDir, "plugins.json"), "utf8"))).toEqual({
      entries: [{ path: "." }],
    });
  });

  it("skips plugins whose manifest targets exclude the compiled harness and removes stale outputs", () => {
    const suiteDir = makeTempDir("litemcp-targets-suite-");
    const codexOut = makeTempDir("litemcp-targets-codex-");
    const cursorOut = makeTempDir("litemcp-targets-cursor-");

    mkdirSync(join(suiteDir, ".litemcp"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "shared", ".litemcp"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "cursor-only", ".litemcp"), { recursive: true });

    writeFileSync(
      join(suiteDir, ".litemcp", "suite.json"),
      JSON.stringify({
        name: "demo-suite",
        plugins: [
          { name: "shared", source: "./plugins/shared" },
          { name: "cursor-only", source: "./plugins/cursor-only" },
        ],
      }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "shared", ".litemcp", "plugin.json"),
      JSON.stringify({ name: "shared", version: "1.0.0" }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "cursor-only", ".litemcp", "plugin.json"),
      JSON.stringify({ name: "cursor-only", version: "1.0.0", targets: ["cursor"] }),
    );

    // Pre-seed a stale compiled directory in codexOut to verify cleanup.
    mkdirSync(join(codexOut, "cursor-only"), { recursive: true });
    writeFileSync(join(codexOut, "cursor-only", "stale.txt"), "old");

    const codexRes = compileSuite(suiteDir, { target: "codex", outDir: codexOut });
    expect(codexRes.results.map((r) => r.pluginName)).toEqual(["shared"]);
    expect(existsSync(join(codexOut, "shared"))).toBe(true);
    expect(existsSync(join(codexOut, "cursor-only"))).toBe(false);

    const cursorRes = compileSuite(suiteDir, { target: "cursor", outDir: cursorOut });
    expect(cursorRes.results.map((r) => r.pluginName)).toEqual(["shared", "cursor-only"]);
    expect(existsSync(join(cursorOut, "cursor-only"))).toBe(true);
  });

  it("inspects and compiles a standalone Claude Code plugin root to Codex without treating nested manifest folders as plugins", () => {
    const parentDir = makeTempDir("litemcp-claude-parent-");
    const pluginRoot = join(parentDir, "review-plugin");
    const directOut = makeTempDir("litemcp-claude-direct-codex-");
    const parentOut = makeTempDir("litemcp-claude-parent-codex-");

    mkdirSync(join(pluginRoot, ".claude-plugin"), { recursive: true });
    mkdirSync(join(pluginRoot, "skills", "check-release"), { recursive: true });
    mkdirSync(join(pluginRoot, "rules"), { recursive: true });

    writeFileSync(
      join(pluginRoot, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "review-plugin",
        version: "1.2.0",
        description: "Release and review checks",
      }),
    );
    writeFileSync(
      join(pluginRoot, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "release-tracker": {
            command: "node",
            args: ["${CLAUDE_PLUGIN_ROOT}/scripts/tracker.mjs"],
          },
        },
      }),
    );
    writeFileSync(
      join(pluginRoot, "skills", "check-release", "SKILL.md"),
      "---\nname: check-release\ndescription: Verify release readiness\n---\nCheck failing tests and changelog.\n",
    );
    writeFileSync(
      join(pluginRoot, "rules", "review.md"),
      "Verify rollback instructions before approving.\n",
    );

    expect(isAntigravityPluginDir(join(pluginRoot, ".claude-plugin"))).toBe(false);
    expect(discoverPlugins(join(pluginRoot, ".claude-plugin"))).toEqual([]);
    expect(discoverPlugins(pluginRoot)).toEqual([pluginRoot]);
    expect(detectPluginHarness(pluginRoot)).toBe("claude-code");

    const parsed = readPlugin(pluginRoot);
    const inspection = inspectPlugin(parsed);
    expect(inspection).toEqual({
      name: "review-plugin",
      sourceHarness: "claude-code",
      sourceDir: pluginRoot,
      mcpServers: ["release-tracker"],
      hookEvents: [],
      rules: ["review (always_on)"],
      skills: ["check-release"],
      agents: [],
    });

    const cliInspect = spawnSync(process.execPath, [CLI_PATH, "inspect", pluginRoot], {
      encoding: "utf8",
    });
    expect(cliInspect.status).toBe(0);
    expect(cliInspect.stdout.trim()).toBe(
      "review-plugin (claude-code): mcp=1 hooks=0 rules=1 skills=1 agents=0",
    );

    const compiledDirect = compileSuite(pluginRoot, { target: "codex", outDir: directOut });
    expect(compiledDirect.results).toHaveLength(1);
    expect(compiledDirect.results[0]?.outDir).toBe(directOut);

    const codexManifest = JSON.parse(
      readFileSync(join(directOut, ".codex-plugin", "plugin.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(codexManifest).toMatchObject({
      name: "review-plugin",
      version: "1.2.0",
      skills: "./skills/",
      mcpServers: "./.mcp.json",
    });
    expect(readFileSync(join(directOut, "skills", "check-release", "SKILL.md"), "utf8")).toContain(
      "Check failing tests and changelog.",
    );
    expect(readFileSync(join(directOut, "AGENTS.md"), "utf8")).toContain(
      "Verify rollback instructions before approving.",
    );
    expect(readFileSync(join(directOut, ".codex", "config.toml"), "utf8")).toContain(
      "[mcp_servers.release_tracker]",
    );
    const codexMcp = JSON.parse(readFileSync(join(directOut, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(codexMcp.mcpServers.release_tracker).toMatchObject({
      type: "stdio",
      command: "node",
    });

    expect(discoverPlugins(directOut)).toEqual([directOut]);
    const reReadCodex = inspectPlugin(readPlugin(directOut));
    expect(reReadCodex.sourceHarness).toBe("codex");
    expect(reReadCodex.name).toBe("review-plugin");
    expect(reReadCodex.mcpServers).toEqual(["release_tracker"]);
    expect(reReadCodex.skills).toEqual(["check-release"]);
    expect(reReadCodex.rules).toEqual(["AGENTS (always_on)"]);

    const compiledParent = compileSuite(parentDir, { target: "codex", outDir: parentOut });
    expect(compiledParent.results).toHaveLength(1);
    expect(
      existsSync(join(parentOut, "review-plugin", "skills", "check-release", "SKILL.md")),
    ).toBe(true);
    expect(existsSync(join(parentOut, "review-plugin", "AGENTS.md"))).toBe(true);
    expect(existsSync(join(parentOut, "review-plugin", ".mcp.json"))).toBe(true);
  });

  it("prioritizes Claude and Codex marketplace/suite discovery over root workspace config files", () => {
    const suiteDir = makeTempDir("litemcp-claude-marketplace-");
    const alphaDir = join(suiteDir, "plugins", "alpha");
    const betaDir = join(suiteDir, "plugins", "beta");

    mkdirSync(join(suiteDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(alphaDir, ".claude-plugin"), { recursive: true });
    mkdirSync(join(betaDir, ".claude-plugin"), { recursive: true });

    writeFileSync(
      join(suiteDir, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "claude-suite",
        plugins: [
          { name: "alpha", source: "./plugins/alpha" },
          { name: "beta", source: { source: "local", path: "./plugins/beta" } },
        ],
      }),
    );
    writeFileSync(join(suiteDir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    writeFileSync(join(suiteDir, "AGENTS.md"), "# Workspace instructions\n");
    writeFileSync(
      join(alphaDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "alpha", version: "1.0.0" }),
    );
    writeFileSync(
      join(betaDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "beta", version: "1.0.0" }),
    );

    expect(discoverPlugins(suiteDir)).toEqual([alphaDir, betaDir]);
  });
});
