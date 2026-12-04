import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compileSuite } from "../compiler.ts";
import { type DispatchManifest, dispatchHooks, mergeHookResults } from "./dispatch.ts";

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

describe("hook multiplexer and dispatcher", () => {
  it("merges hook results with strictest decision precedence", () => {
    const merged = mergeHookResults([
      { decision: "allow", additionalContext: "Profile loaded." },
      { decision: "ask", reason: "Needs approval." },
      { decision: "deny", reason: "Blocked by security policy.", agentMessage: "Do not retry." },
    ]);

    expect(merged.decision).toBe("deny");
    expect(merged.reason).toBe("Blocked by security policy.");
    expect(merged.agentMessage).toBe("Do not retry.");
    expect(merged.additionalContext).toBe("Profile loaded.");
  });

  it("filters targets by commandMatcher and mcpServerHints and merges matching responses", async () => {
    const dir = makeTempDir("litemcp-dispatch-");
    const allowScript = join(dir, "allow.mjs");
    const askScript = join(dir, "ask.mjs");
    const neverRunScript = join(dir, "never.mjs");

    writeFileSync(
      allowScript,
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(JSON.stringify({permission:"allow"})));`,
    );
    writeFileSync(
      askScript,
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(JSON.stringify({permission:"ask",agent_message:"Confirm github write."})));`,
    );
    writeFileSync(neverRunScript, `process.stderr.write("should not run"); process.exit(1);`);

    const manifest: DispatchManifest = {
      version: 1,
      from: "antigravity",
      targets: [
        {
          pluginName: "ops-core",
          from: "antigravity",
          to: "cursor",
          event: "beforeMcp",
          pluginRoot: dir,
          command: [process.execPath, allowScript],
        },
        {
          pluginName: "ops-github",
          from: "antigravity",
          to: "cursor",
          event: "beforeMcp",
          pluginRoot: dir,
          mcpServerHints: ["ops-github-read", "ops-github-write"],
          command: [process.execPath, askScript],
        },
        {
          pluginName: "ops-aws",
          from: "antigravity",
          to: "cursor",
          event: "beforeMcp",
          pluginRoot: dir,
          mcpServerHints: ["ops-aws-read", "ops-aws-write"],
          failClosed: true,
          command: [process.execPath, neverRunScript],
        },
        {
          pluginName: "ops-git-guard",
          from: "antigravity",
          to: "cursor",
          event: "beforeShell",
          pluginRoot: dir,
          commandMatcher: "\\bgit\\s+push",
          failClosed: true,
          command: [process.execPath, neverRunScript],
        },
      ],
    };

    const mcpOut = await dispatchHooks(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "ops-github_ops-github-write",
            ToolName: "github_pr_create",
            Arguments: {},
          },
        },
      },
      manifest,
    );
    expect(mcpOut.stdoutJson).toEqual({
      decision: "ask",
      reason: "Confirm github write.",
    });

    const shellOut = await dispatchHooks(
      {
        hookEventName: "PreToolUse",
        toolCall: { name: "run_command", args: { CommandLine: "git status" } },
      },
      manifest,
    );
    expect(shellOut.stdoutJson).toEqual({ decision: "allow" });
  });

  it("compiles a suite with multiplex: true into _litemcp-dispatcher", () => {
    const suiteDir = makeTempDir("litemcp-mux-src-");
    const outDir = makeTempDir("litemcp-mux-out-");

    mkdirSync(join(suiteDir, ".cursor-plugin"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "core", ".cursor-plugin"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "core", "hooks"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "gh", ".cursor-plugin"), { recursive: true });
    mkdirSync(join(suiteDir, "plugins", "gh", "hooks"), { recursive: true });

    writeFileSync(
      join(suiteDir, ".cursor-plugin", "marketplace.json"),
      JSON.stringify({
        name: "mux-suite",
        plugins: [
          { name: "core", source: "./plugins/core" },
          { name: "gh", source: "./plugins/gh" },
        ],
      }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "core", ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "core" }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "core", "hooks", "hooks.json"),
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "node ./s.mjs" }] } }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "gh", ".cursor-plugin", "plugin.json"),
      JSON.stringify({ name: "gh" }),
    );
    writeFileSync(
      join(suiteDir, "plugins", "gh", "hooks", "hooks.json"),
      JSON.stringify({
        version: 1,
        hooks: { beforeShellExecution: [{ command: "node ./g.mjs", matcher: "\\bgh\\s" }] },
      }),
    );

    compileSuite(suiteDir, { target: "antigravity", outDir, multiplex: true });

    expect(existsSync(join(outDir, "core", "hooks.json"))).toBe(false);
    expect(existsSync(join(outDir, "gh", "hooks.json"))).toBe(false);
    expect(existsSync(join(outDir, ".litemcp-hooks.json"))).toBe(true);
    expect(existsSync(join(outDir, "_litemcp-dispatcher", "plugin.json"))).toBe(true);
    expect(existsSync(join(outDir, "_litemcp-dispatcher", "hooks.json"))).toBe(true);

    const manifest = JSON.parse(
      readFileSync(join(outDir, ".litemcp-hooks.json"), "utf8"),
    ) as DispatchManifest;
    expect(manifest.targets).toHaveLength(2);
  });
});
