import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bridgeHook } from "./hook.ts";
import { detectHarness, normalizeHookInput, toHarnessPayload } from "./normalize.ts";
import { formatHookOutput, parseHarnessOutput } from "./serialize.ts";

describe("runtime hook normalization and serialization", () => {
  it("detects Antigravity, Cursor, and Claude Code payloads", () => {
    expect(detectHarness({ hookEventName: "PreToolUse", toolCall: { name: "run_command" } })).toBe(
      "antigravity",
    );
    expect(detectHarness({ hook_event_name: "beforeShellExecution", command: "ls" })).toBe(
      "cursor",
    );
    expect(detectHarness({ hook_event_name: "PreToolUse", tool_name: "Bash" })).toBe("claude-code");
  });

  it("normalizes Antigravity run_command PreToolUse into canonical beforeShell", () => {
    const input = normalizeHookInput({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      cwd: "/repo",
      workspacePaths: ["/repo"],
      lastUserInput: "push branch",
      toolCall: {
        id: "t1",
        name: "run_command",
        args: { CommandLine: "gh pr merge 42" },
      },
    });

    expect(input.harness).toBe("antigravity");
    expect(input.event).toBe("beforeShell");
    expect(input.command).toBe("gh pr merge 42");
    expect(input.workspaceRoots).toEqual(["/repo"]);
    expect(input.prompt).toBe("push branch");

    const cursorPayload = toHarnessPayload("cursor", input);
    expect(cursorPayload).toEqual({
      hook_event_name: "beforeShellExecution",
      conversation_id: "conv-1",
      cwd: "/repo",
      workspace_roots: ["/repo"],
      prompt: "push branch",
      command: "gh pr merge 42",
    });
  });

  it("normalizes Antigravity MCP tool calls using server hints", () => {
    const input = normalizeHookInput(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t2",
          name: "github_pr_merge",
          args: { pr: 42 },
        },
      },
      { mcpServerHints: ["ops-github-read", "ops-github-write"] },
    );

    expect(input.event).toBe("beforeMcp");
    expect(input.mcpServer).toBe("ops-github-read");
    expect(input.mcpTool).toBe("github_pr_merge");
    expect(input.toolInput).toEqual({ pr: 42 });
  });

  it("unwraps Antigravity call_mcp_tool into server, tool, and arguments", () => {
    const input = normalizeHookInput(
      {
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t3",
          name: "call_mcp_tool",
          args: {
            ServerName: "ops-github_ops-github-read",
            ToolName: "github_whoami",
            Arguments: { check: true },
          },
        },
      },
      { mcpServerHints: ["ops-models-read"] },
    );

    expect(input.event).toBe("beforeMcp");
    expect(input.mcpServer).toBe("ops-github_ops-github-read");
    expect(input.mcpTool).toBe("github_whoami");
    expect(input.toolInput).toEqual({ check: true });
  });

  it("translates Cursor outputs back into Antigravity PreToolUse and Stop contracts", () => {
    const deny = parseHarnessOutput(
      "cursor",
      {
        permission: "deny",
        user_message: "Blocked by guardrail.",
        agent_message: "Use MCP instead.",
      },
      0,
    );
    expect(formatHookOutput("antigravity", "beforeShell", deny)).toEqual({
      stdoutJson: {
        decision: "deny",
        reason: "Use MCP instead.\nBlocked by guardrail.",
      },
      exitCode: 0,
    });

    const stopContinue = parseHarnessOutput(
      "cursor",
      { followup_message: "Run standards-review on modified files." },
      0,
    );
    expect(formatHookOutput("antigravity", "stop", stopContinue)).toEqual({
      stdoutJson: {
        decision: "continue",
        reason: "Run standards-review on modified files.",
      },
      exitCode: 0,
    });

    // Respects continuationActive to prevent infinite Stop loops.
    expect(
      formatHookOutput("antigravity", "stop", stopContinue, {
        harness: "antigravity",
        event: "stop",
        continuationActive: true,
        raw: {},
      }),
    ).toEqual({
      stdoutJson: { decision: "stop" },
      exitCode: 0,
    });
  });

  it("bridges a real child Cursor hook script from Antigravity stdin to Antigravity stdout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "litemcp-bridge-"));
    try {
      const scriptPath = join(dir, "guard.mjs");
      writeFileSync(
        scriptPath,
        `let data = "";
process.stdin.on("data", (c) => (data += c));
process.stdin.on("end", () => {
  const payload = JSON.parse(data);
  if (payload.command && payload.command.includes("--force")) {
    process.stdout.write(JSON.stringify({ permission: "deny", agent_message: "Force flags are blocked." }));
    return;
  }
  process.stdout.write(JSON.stringify({ permission: "allow" }));
});`,
      );

      const blocked = await bridgeHook(
        {
          hookEventName: "PreToolUse",
          toolCall: { name: "run_command", args: { CommandLine: "gh pr merge --force" } },
        },
        {
          from: "antigravity",
          to: "cursor",
          event: "beforeShell",
          commandMatcher: "\\bgh\\s",
          command: [process.execPath, scriptPath],
        },
      );
      expect(blocked.stdoutJson).toEqual({
        decision: "deny",
        reason: "Force flags are blocked.",
      });

      // Non-matching shell command short-circuits to allow without error.
      const unmatched = await bridgeHook(
        {
          hookEventName: "PreToolUse",
          toolCall: { name: "run_command", args: { CommandLine: "git status" } },
        },
        {
          from: "antigravity",
          to: "cursor",
          event: "beforeShell",
          commandMatcher: "\\bgh\\s",
          command: [process.execPath, join(dir, "missing.mjs")],
        },
      );
      expect(unmatched.stdoutJson).toEqual({ decision: "allow" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats Codex stop followupMessage as decision=block and preserves ask confirmation intent without emitting invalid ask permissionDecision", () => {
    const stopOut = formatHookOutput("codex", "stop", {
      followupMessage: "Run ops-standards review.",
    });
    expect(stopOut.stdoutJson).toEqual({
      decision: "block",
      reason: "Run ops-standards review.",
      systemMessage: "Run ops-standards review.",
    });
    const parsedStop = parseHarnessOutput("codex", stopOut.stdoutJson, 0);
    expect(parsedStop.followupMessage).toBe("Run ops-standards review.");
    expect(parsedStop.decision).toBe("deny");

    const askOut = formatHookOutput("codex", "beforeMcp", {
      decision: "ask",
      userMessage: "Approve PR merge",
    });
    const specific = askOut.stdoutJson.hookSpecificOutput as Record<string, unknown> | undefined;
    expect(specific?.permissionDecision).toBeUndefined();
    expect(specific?.additionalContext).toBe("Confirmation required: Approve PR merge");
    expect(askOut.stdoutJson.systemMessage).toBe("Approve PR merge");
  });
});
