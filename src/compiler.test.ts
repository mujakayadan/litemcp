import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compileSuite, discoverPlugins, inspectPlugin, readPlugin } from "./compiler.ts";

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
});
