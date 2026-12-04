import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
});
