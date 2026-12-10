import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compileSuite } from "../compiler.ts";
import { type DispatchManifest, dispatchHooks, mergeHookResults } from "./dispatch.ts";
import { bridgeHook } from "./hook.ts";
import { detectHarness, normalizeHookInput, toHarnessPayload } from "./normalize.ts";
import { formatHookOutput, parseHarnessOutput } from "./serialize.ts";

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

  it("normalizes, bridges, and serializes --from canonical hooks across targets", async () => {
    const dir = makeTempDir("litemcp-canon-hook-");

    expect(detectHarness({ event: "beforeShell", command: "git status" })).toBe("canonical");
    expect(detectHarness({ harness: "canonical", event: "stop" })).toBe("canonical");

    const normalized = normalizeHookInput(
      {
        harness: "canonical",
        event: "beforeMcp",
        mcpServer: "ops-github-write",
        mcpTool: "github_pr_create",
        toolInput: { title: "Demo" },
      },
      { harness: "canonical" },
    );
    expect(normalized.harness).toBe("canonical");
    expect(normalized.event).toBe("beforeMcp");
    expect(normalized.mcpServer).toBe("ops-github-write");
    expect(toHarnessPayload("canonical", normalized)).toMatchObject({
      harness: "canonical",
      event: "beforeMcp",
      mcpServer: "ops-github-write",
      mcpTool: "github_pr_create",
      toolInput: { title: "Demo" },
    });

    const parsedCanon = parseHarnessOutput(
      "canonical",
      {
        decision: "force_ask",
        userMessage: "Approve write.",
        agentMessage: "Ask user before merging.",
        additionalContext: "Branch protected.",
      },
      0,
    );
    expect(formatHookOutput("canonical", "beforeMcp", parsedCanon)).toEqual({
      stdoutJson: {
        decision: "force_ask",
        userMessage: "Approve write.",
        agentMessage: "Ask user before merging.",
        additionalContext: "Branch protected.",
      },
      exitCode: 0,
    });

    // Bridge --from canonical -> cursor, antigravity, claude-code, gemini-cli, and canonical
    const cursorChild = join(dir, "cursor-child.mjs");
    writeFileSync(
      cursorChild,
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const p=JSON.parse(s);if(p.command?.includes("--force")){process.stdout.write(JSON.stringify({permission:"deny",agent_message:"No force push.",user_message:"Blocked."}));return;}process.stdout.write(JSON.stringify({permission:"allow"}));});`,
    );

    const denied = await bridgeHook(
      { event: "beforeShell", command: "git push --force" },
      {
        from: "canonical",
        to: "cursor",
        event: "beforeShell",
        commandMatcher: "\\bgit\\s+push",
        command: [process.execPath, cursorChild],
      },
    );
    expect(denied.stdoutJson).toEqual({
      decision: "deny",
      userMessage: "Blocked.",
      agentMessage: "No force push.",
    });

    // commandMatcher short-circuits unmatched commands without spawning child
    const unmatched = await bridgeHook(
      { event: "beforeShell", command: "git status" },
      {
        from: "canonical",
        to: "cursor",
        event: "beforeShell",
        commandMatcher: "\\bgit\\s+push",
        command: [process.execPath, join(dir, "missing.mjs")],
      },
    );
    expect(unmatched.stdoutJson).toEqual({ decision: "allow" });

    // --from canonical -> antigravity stop continuation loop
    const agyStopChild = join(dir, "agy-stop.mjs");
    writeFileSync(
      agyStopChild,
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const p=JSON.parse(s);process.stdout.write(JSON.stringify(p.continuationActive?{decision:"stop"}:{decision:"continue",reason:"Run final check."}));});`,
    );
    const stopContinue = await bridgeHook(
      { event: "stop", continuationActive: false },
      {
        from: "canonical",
        to: "antigravity",
        event: "stop",
        command: [process.execPath, agyStopChild],
      },
    );
    expect(stopContinue.stdoutJson).toEqual({
      continue: false,
      reason: "Run final check.",
      followupMessage: "Run final check.",
    });

    const stopDone = await bridgeHook(
      { event: "stop", continuationActive: true },
      {
        from: "canonical",
        to: "antigravity",
        event: "stop",
        command: [process.execPath, agyStopChild],
      },
    );
    expect(stopDone.stdoutJson).toEqual({});

    // --from canonical -> claude-code / gemini-cli PreToolUse
    const claudeChild = join(dir, "claude-child.mjs");
    writeFileSync(
      claudeChild,
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const p=JSON.parse(s);process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask",permissionDecisionReason:"Confirm "+p.tool_name}}));});`,
    );
    const claudeRes = await bridgeHook(
      { event: "beforeMcp", mcpServer: "github", mcpTool: "create_pr", toolInput: {} },
      {
        from: "canonical",
        to: "claude-code",
        event: "beforeMcp",
        command: [process.execPath, claudeChild],
      },
    );
    expect(claudeRes.stdoutJson).toEqual({
      decision: "ask",
      reason: "Confirm mcp__github__create_pr",
    });

    const geminiRes = await bridgeHook(
      { event: "beforeShell", command: "ls -la" },
      {
        from: "canonical",
        to: "gemini-cli",
        event: "beforeShell",
        command: [process.execPath, claudeChild],
      },
    );
    expect(geminiRes.stdoutJson).toEqual({
      decision: "ask",
      reason: "Confirm run_shell_command",
    });

    // failClosed denies when child crashes with non-zero exit on blocking events
    const crashChild = join(dir, "crash.mjs");
    writeFileSync(crashChild, "process.exit(1);");
    const failClosedRes = await bridgeHook(
      { event: "beforeShell", command: "rm -rf /tmp/x" },
      {
        from: "canonical",
        to: "canonical",
        event: "beforeShell",
        failClosed: true,
        command: [process.execPath, crashChild],
      },
    );
    expect(failClosedRes.stdoutJson).toMatchObject({
      decision: "deny",
      continue: false,
    });
  });

  it("dispatches canonical-source hooks via manifest and CLI (--from canonical)", async () => {
    const dir = makeTempDir("litemcp-canon-mux-");
    mkdirSync(join(dir, "hooks"), { recursive: true });
    const allowScript = join(dir, "hooks", "allow.mjs");
    const forceAskScript = join(dir, "hooks", "force-ask.mjs");
    const crashScript = join(dir, "hooks", "crash.mjs");

    writeFileSync(
      allowScript,
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(JSON.stringify({decision:"allow",additionalContext:"Audit logged."})));`,
    );
    writeFileSync(
      forceAskScript,
      `let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>process.stdout.write(JSON.stringify({decision:"force_ask",userMessage:"Confirm write?",agentMessage:"Wait for approval."})));`,
    );
    writeFileSync(crashScript, "process.exit(1);");

    const manifest: DispatchManifest = {
      version: 1,
      from: "canonical",
      targets: [
        {
          pluginName: "core",
          from: "canonical",
          to: "canonical",
          event: "beforeMcp",
          pluginRoot: dir,
          command: [process.execPath, "${PLUGIN_ROOT}/hooks/allow.mjs"],
        },
        {
          pluginName: "github",
          from: "canonical",
          to: "canonical",
          event: "beforeMcp",
          pluginRoot: dir,
          mcpServerHints: ["ops-github-write"],
          command: [process.execPath, "${PLUGIN_ROOT}/hooks/force-ask.mjs"],
        },
        {
          pluginName: "aws",
          from: "canonical",
          to: "canonical",
          event: "beforeMcp",
          pluginRoot: dir,
          mcpServerHints: ["ops-aws-write"],
          failClosed: true,
          command: [process.execPath, crashScript],
        },
      ],
    };

    const mcpOut = await dispatchHooks(
      {
        harness: "canonical",
        event: "beforeMcp",
        mcpServer: "ops-github-write",
        mcpTool: "github_pr_merge",
        toolInput: { pr: 7 },
      },
      manifest,
    );
    expect(mcpOut.stdoutJson).toEqual({
      decision: "force_ask",
      userMessage: "Confirm write?",
      agentMessage: "Wait for approval.",
      additionalContext: "Audit logged.",
    });

    // Matching failClosed crashing target escalates to deny over allow/force_ask
    const awsOut = await dispatchHooks(
      {
        harness: "canonical",
        event: "beforeMcp",
        mcpServer: "ops-aws-write",
        mcpTool: "aws_ec2_terminate",
        toolInput: {},
      },
      manifest,
    );
    expect(awsOut.stdoutJson).toMatchObject({
      decision: "deny",
      continue: false,
    });

    // End-to-end CLI `litemcp hook --from canonical --to antigravity` and `litemcp dispatch`
    const cliHookRes = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        "hook",
        "--from",
        "canonical",
        "--to",
        "canonical",
        "--event",
        "beforeMcp",
        "--plugin-root",
        dir,
        "--",
        process.execPath,
        "${PLUGIN_ROOT}/hooks/force-ask.mjs",
      ],
      {
        input: JSON.stringify({ event: "beforeMcp", mcpServer: "ops-github-write" }),
        encoding: "utf8",
      },
    );
    expect(cliHookRes.status).toBe(0);
    expect(JSON.parse(cliHookRes.stdout)).toEqual({
      decision: "force_ask",
      userMessage: "Confirm write?",
      agentMessage: "Wait for approval.",
    });

    const manifestPath = join(dir, ".litemcp-hooks.json");
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const cliDispatchRes = spawnSync(
      process.execPath,
      [CLI_PATH, "dispatch", "--manifest", manifestPath],
      {
        input: JSON.stringify({ event: "beforeMcp", mcpServer: "ops-github-write" }),
        encoding: "utf8",
      },
    );
    expect(cliDispatchRes.status).toBe(0);
    expect(JSON.parse(cliDispatchRes.stdout)).toEqual({
      decision: "force_ask",
      userMessage: "Confirm write?",
      agentMessage: "Wait for approval.",
      additionalContext: "Audit logged.",
    });
  });

  it("evaluates built-in targets in-process with toolMatcher and failClosed support", async () => {
    const dir = makeTempDir("litemcp-builtin-dispatch-");
    const manifest: DispatchManifest = {
      version: 1,
      from: "canonical",
      targets: [
        {
          id: "no-verify",
          pluginName: "standalone",
          from: "canonical",
          to: "canonical",
          event: "beforeShell",
          pluginRoot: dir,
          builtin: "block-no-verify",
          failClosed: true,
        },
        {
          id: "protect-env",
          pluginName: "standalone",
          from: "canonical",
          to: "canonical",
          event: "preToolUse",
          pluginRoot: dir,
          builtin: "protected-paths",
          toolMatcher: "^(?:Write|Edit)$",
          failClosed: true,
        },
        {
          id: "bad-regex-denylist",
          pluginName: "standalone",
          from: "canonical",
          to: "canonical",
          event: "beforeShell",
          pluginRoot: dir,
          builtin: "shell-denylist",
          builtinConfig: { patterns: ["[invalid"] },
          failClosed: true,
        },
      ],
    };

    const blockedCommit = await dispatchHooks(
      {
        harness: "canonical",
        event: "beforeShell",
        command: 'git commit --no-verify -m "skip"',
      },
      manifest,
    );
    expect(blockedCommit.stdoutJson).toMatchObject({
      decision: "deny",
      continue: false,
    });

    // toolMatcher matches Write -> protected-paths denies .env
    const blockedWrite = await dispatchHooks(
      {
        harness: "canonical",
        event: "preToolUse",
        toolName: "Write",
        toolInput: { file_path: ".env" },
      },
      manifest,
    );
    expect(blockedWrite.stdoutJson).toMatchObject({
      decision: "deny",
      continue: false,
    });

    // toolMatcher skips Read -> not matched, returns {}
    const skippedRead = await dispatchHooks(
      {
        harness: "canonical",
        event: "preToolUse",
        toolName: "Read",
        toolInput: { file_path: ".env" },
      },
      manifest,
    );
    expect(skippedRead.stdoutJson).toEqual({});

    // Built-in throwing an error fails closed when failClosed is true
    const failedClosed = await dispatchHooks(
      {
        harness: "canonical",
        event: "beforeShell",
        command: "git status",
      },
      manifest,
    );
    expect(failedClosed.stdoutJson).toMatchObject({
      decision: "deny",
      continue: false,
    });
    expect(String(failedClosed.stdoutJson.reason)).toContain("failed closed");
  });
});
