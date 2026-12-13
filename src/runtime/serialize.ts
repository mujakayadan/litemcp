import type {
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
  HarnessId,
  HookDecision,
} from "../types.ts";

export interface FormattedHookOutput {
  stdoutJson: Record<string, unknown>;
  exitCode: number;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asDecision(value: unknown): HookDecision | undefined {
  if (value === "allow" || value === "ask" || value === "deny" || value === "force_ask") {
    return value;
  }
  return undefined;
}

function buildCombinedReason(result: CanonicalHookResult): string | undefined {
  const parts = [result.reason, result.agentMessage, result.userMessage].filter(
    (part): part is string => Boolean(part && part.trim().length > 0),
  );
  if (parts.length === 0) return undefined;
  return [...new Set(parts)].join("\n");
}

/** Parse stdout JSON + exit code returned by a harness-native hook into CanonicalHookResult. */
export function parseHarnessOutput(
  sourceHarness: HarnessId,
  raw: Record<string, unknown>,
  exitCode: number,
): CanonicalHookResult {
  if (exitCode === 2) {
    return {
      decision: "deny",
      continue: false,
      reason:
        asString(raw.reason) ??
        asString(raw.user_message) ??
        asString(raw.userMessage) ??
        "Hook exited with code 2.",
      userMessage: asString(raw.user_message) ?? asString(raw.userMessage),
      agentMessage: asString(raw.agent_message) ?? asString(raw.agentMessage),
    };
  }

  switch (sourceHarness) {
    case "canonical":
      return {
        decision: asDecision(raw.decision),
        continue: asBoolean(raw.continue),
        reason: asString(raw.reason),
        userMessage: asString(raw.userMessage),
        agentMessage: asString(raw.agentMessage),
        followupMessage: asString(raw.followupMessage),
        additionalContext: asString(raw.additionalContext),
        overwrite: asRecord(raw.overwrite),
      };
    case "cursor":
      return {
        decision: asDecision(raw.permission),
        continue: asBoolean(raw.continue),
        userMessage: asString(raw.user_message),
        agentMessage: asString(raw.agent_message),
        followupMessage: asString(raw.followup_message),
        additionalContext: asString(raw.additional_context),
      };
    case "copilot":
      return {
        decision: asDecision(raw.permissionDecision) ?? asDecision(raw.permission),
        reason: asString(raw.permissionDecisionReason) ?? asString(raw.reason),
        additionalContext: asString(raw.additionalContext),
        overwrite: asRecord(raw.modifiedArgs),
      };
    case "opencode":
      return {
        decision: asDecision(raw.decision) ?? asDecision(raw.permission),
        continue: asBoolean(raw.continue),
        reason: asString(raw.reason),
        additionalContext: asString(raw.additionalContext),
        overwrite: asRecord(raw.overwrite),
      };
    case "antigravity": {
      const hookDecision = asDecision(raw.decision);
      const injectSteps = Array.isArray(raw.injectSteps) ? raw.injectSteps : [];
      const firstStep = asRecord(injectSteps[0]);
      const sysMsg = asRecord(firstStep?.systemMessage);
      const errMsg = asRecord(firstStep?.errorMessage);
      const terminated = raw.terminationBehavior === "terminate";
      return {
        decision: hookDecision,
        continue: terminated ? false : raw.decision === "continue" ? false : undefined,
        reason: asString(raw.reason),
        userMessage: asString(errMsg?.userMessage),
        additionalContext: asString(sysMsg?.systemMessage),
        followupMessage: raw.decision === "continue" ? asString(raw.reason) : undefined,
        overwrite: asRecord(raw.overwrite),
      };
    }
    case "codex": {
      const specific = asRecord(raw.hookSpecificOutput);
      const decision = specific?.permissionDecision ?? raw.decision;
      return {
        decision: decision === "block" ? "deny" : asDecision(decision),
        continue: raw.decision === "block" ? false : asBoolean(raw.continue),
        reason: asString(specific?.permissionDecisionReason ?? raw.reason ?? raw.stopReason),
        userMessage: asString(raw.systemMessage),
        additionalContext: asString(specific?.additionalContext),
        followupMessage: raw.decision === "block" ? asString(raw.reason) : undefined,
      };
    }
    case "claude-code":
    case "gemini-cli": {
      const specific = asRecord(raw.hookSpecificOutput);
      return {
        decision: asDecision(specific?.permissionDecision ?? raw.decision),
        continue: raw.decision === "block" ? false : undefined,
        reason: asString(specific?.permissionDecisionReason ?? raw.reason),
        additionalContext: asString(specific?.additionalContext),
        followupMessage: raw.decision === "block" ? asString(raw.reason) : undefined,
      };
    }
    default: {
      const exhaustive: never = sourceHarness;
      return exhaustive;
    }
  }
}

function formatAntigravity(
  event: CanonicalHookEvent,
  result: CanonicalHookResult,
  input?: CanonicalHookInput,
): FormattedHookOutput {
  switch (event) {
    case "beforeShell":
    case "beforeMcp":
    case "preToolUse": {
      const decision: HookDecision =
        result.decision ?? (result.continue === false ? "deny" : "allow");
      const reason = buildCombinedReason(result);
      const out: Record<string, unknown> = { decision };
      if (reason) out.reason = reason;
      if (result.overwrite) out.overwrite = result.overwrite;
      return { stdoutJson: out, exitCode: 0 };
    }
    case "afterShell":
    case "afterMcp":
    case "afterFileEdit":
    case "postToolUse":
      return { stdoutJson: {}, exitCode: 0 };
    case "sessionStart": {
      const context = result.additionalContext ?? result.agentMessage ?? result.reason;
      if (!context) return { stdoutJson: {}, exitCode: 0 };
      return {
        stdoutJson: {
          injectSteps: [{ systemMessage: { systemMessage: context } }],
        },
        exitCode: 0,
      };
    }
    case "beforePrompt": {
      if (result.continue === false || result.decision === "deny") {
        const message =
          result.userMessage ?? result.reason ?? result.agentMessage ?? "Blocked by hook.";
        return {
          stdoutJson: {
            injectSteps: [{ errorMessage: { userMessage: message } }],
            terminationBehavior: "terminate",
          },
          exitCode: 0,
        };
      }
      const context = result.additionalContext ?? result.agentMessage ?? result.reason;
      if (!context) return { stdoutJson: {}, exitCode: 0 };
      return {
        stdoutJson: {
          injectSteps: [{ systemMessage: { systemMessage: context } }],
        },
        exitCode: 0,
      };
    }
    case "stop": {
      if (input?.continuationActive) {
        return { stdoutJson: { decision: "stop" }, exitCode: 0 };
      }
      const continueReason =
        result.followupMessage ??
        (result.continue === false || result.decision === "deny"
          ? (result.agentMessage ?? result.reason ?? result.userMessage)
          : undefined);
      if (continueReason) {
        return {
          stdoutJson: {
            decision: "continue",
            reason: continueReason,
          },
          exitCode: 0,
        };
      }
      return { stdoutJson: { decision: "stop" }, exitCode: 0 };
    }
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function formatCursor(result: CanonicalHookResult): FormattedHookOutput {
  const out: Record<string, unknown> = {};
  if (result.decision) {
    out.permission = result.decision === "force_ask" ? "ask" : result.decision;
  }
  if (result.continue !== undefined) out.continue = result.continue;
  if (result.userMessage !== undefined) out.user_message = result.userMessage;
  if (result.agentMessage !== undefined) out.agent_message = result.agentMessage;
  if (result.followupMessage !== undefined) out.followup_message = result.followupMessage;
  if (result.additionalContext !== undefined) out.additional_context = result.additionalContext;
  return { stdoutJson: out, exitCode: 0 };
}

function formatClaude(event: CanonicalHookEvent, result: CanonicalHookResult): FormattedHookOutput {
  switch (event) {
    case "beforeShell":
    case "beforeMcp":
    case "preToolUse": {
      const decision =
        result.decision === "force_ask"
          ? "ask"
          : (result.decision ?? (result.continue === false ? "deny" : "allow"));
      const reason = buildCombinedReason(result);
      return {
        stdoutJson: {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: decision,
            ...(reason ? { permissionDecisionReason: reason } : {}),
          },
        },
        exitCode: 0,
      };
    }
    case "beforePrompt":
      if (result.continue === false || result.decision === "deny") {
        return {
          stdoutJson: {
            decision: "block",
            reason: result.userMessage ?? result.reason ?? "Blocked by hook.",
          },
          exitCode: 0,
        };
      }
      if (result.additionalContext) {
        return {
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: "UserPromptSubmit",
              additionalContext: result.additionalContext,
            },
          },
          exitCode: 0,
        };
      }
      return { stdoutJson: {}, exitCode: 0 };
    case "sessionStart":
      if (result.additionalContext) {
        return {
          stdoutJson: {
            hookSpecificOutput: {
              hookEventName: "SessionStart",
              additionalContext: result.additionalContext,
            },
          },
          exitCode: 0,
        };
      }
      return { stdoutJson: {}, exitCode: 0 };
    case "stop":
      if (result.followupMessage) {
        return {
          stdoutJson: {
            decision: "block",
            reason: result.followupMessage,
          },
          exitCode: 0,
        };
      }
      return { stdoutJson: {}, exitCode: 0 };
    case "afterShell":
    case "afterMcp":
    case "afterFileEdit":
    case "postToolUse":
      return { stdoutJson: {}, exitCode: 0 };
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

function formatCodex(event: CanonicalHookEvent, result: CanonicalHookResult): FormattedHookOutput {
  const reason = buildCombinedReason(result);
  const context = result.additionalContext ?? result.agentMessage;
  switch (event) {
    case "beforeShell":
    case "beforeMcp":
    case "preToolUse": {
      const hookSpecificOutput: Record<string, unknown> = { hookEventName: "PreToolUse" };
      if (
        result.decision === "deny" ||
        result.decision === "force_ask" ||
        result.continue === false
      ) {
        hookSpecificOutput.permissionDecision = "deny";
        if (reason) hookSpecificOutput.permissionDecisionReason = reason;
      } else if (result.decision === "allow") {
        hookSpecificOutput.permissionDecision = "allow";
      }
      // Codex PreToolUse only supports "allow" | "deny"; preserve "ask" intent via supported context/systemMessage.
      const askContext =
        result.decision === "ask"
          ? (result.additionalContext ?? (reason ? `Confirmation required: ${reason}` : undefined))
          : result.additionalContext;
      if (askContext) hookSpecificOutput.additionalContext = askContext;

      const stdoutJson: Record<string, unknown> = {};
      if (Object.keys(hookSpecificOutput).length > 1)
        stdoutJson.hookSpecificOutput = hookSpecificOutput;
      if (result.decision === "ask" && (result.userMessage ?? reason)) {
        stdoutJson.systemMessage = result.userMessage ?? reason;
      }
      return { stdoutJson, exitCode: 0 };
    }
    case "beforePrompt":
      if (result.decision === "deny" || result.continue === false) {
        return {
          stdoutJson: { decision: "block", reason: reason ?? "Blocked by hook." },
          exitCode: 0,
        };
      }
      return context
        ? {
            stdoutJson: {
              hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context },
            },
            exitCode: 0,
          }
        : { stdoutJson: {}, exitCode: 0 };
    case "sessionStart":
      return context
        ? {
            stdoutJson: {
              hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
            },
            exitCode: 0,
          }
        : { stdoutJson: {}, exitCode: 0 };
    case "stop": {
      if (result.followupMessage) {
        return {
          stdoutJson: {
            decision: "block",
            reason: result.followupMessage,
            ...(result.continue === false
              ? { continue: false, stopReason: result.followupMessage }
              : {}),
            systemMessage: result.followupMessage,
          },
          exitCode: 0,
        };
      }
      const systemMessage = context ?? reason;
      return systemMessage
        ? {
            stdoutJson: {
              ...(result.continue === false ? { continue: false, stopReason: systemMessage } : {}),
              systemMessage,
            },
            exitCode: 0,
          }
        : { stdoutJson: {}, exitCode: 0 };
    }
    case "afterShell":
    case "afterMcp":
    case "afterFileEdit":
    case "postToolUse":
      return result.continue === false || result.decision === "deny"
        ? { stdoutJson: { decision: "block", reason: reason ?? "Blocked by hook." }, exitCode: 0 }
        : result.agentMessage || result.userMessage
          ? {
              stdoutJson: { systemMessage: result.agentMessage ?? result.userMessage },
              exitCode: 0,
            }
          : { stdoutJson: {}, exitCode: 0 };
    default: {
      const exhaustive: never = event;
      return { stdoutJson: {}, exitCode: exhaustive };
    }
  }
}

function formatCanonical(result: CanonicalHookResult): FormattedHookOutput {
  const out: Record<string, unknown> = {};
  if (result.decision !== undefined) out.decision = result.decision;
  if (result.continue !== undefined) out.continue = result.continue;
  if (result.reason !== undefined) out.reason = result.reason;
  if (result.userMessage !== undefined) out.userMessage = result.userMessage;
  if (result.agentMessage !== undefined) out.agentMessage = result.agentMessage;
  if (result.followupMessage !== undefined) out.followupMessage = result.followupMessage;
  if (result.additionalContext !== undefined) out.additionalContext = result.additionalContext;
  if (result.overwrite !== undefined) out.overwrite = result.overwrite;
  return { stdoutJson: out, exitCode: 0 };
}

function formatCopilot(
  event: CanonicalHookEvent,
  result: CanonicalHookResult,
): FormattedHookOutput {
  const out: Record<string, unknown> = {};
  const combinedReason = buildCombinedReason(result);
  const isPreTool = event === "beforeShell" || event === "beforeMcp" || event === "preToolUse";

  if (isPreTool) {
    if (result.decision === "deny" || result.continue === false) {
      out.permissionDecision = "deny";
    } else if (result.decision === "ask" || result.decision === "force_ask") {
      out.permissionDecision = "ask";
    } else if (result.decision === "allow") {
      out.permissionDecision = "allow";
    }
    if (combinedReason) out.permissionDecisionReason = combinedReason;
    if (result.overwrite) out.modifiedArgs = result.overwrite;
  } else if (combinedReason) {
    out.permissionDecisionReason = combinedReason;
  }

  if (result.additionalContext) out.additionalContext = result.additionalContext;
  return { stdoutJson: out, exitCode: 0 };
}

function formatOpencode(result: CanonicalHookResult): FormattedHookOutput {
  const out: Record<string, unknown> = {};
  const combinedReason = buildCombinedReason(result);
  if (result.decision !== undefined) out.decision = result.decision;
  else if (result.continue === false) out.decision = "deny";
  if (combinedReason) out.reason = combinedReason;
  if (result.additionalContext) out.additionalContext = result.additionalContext;
  if (result.overwrite) out.overwrite = result.overwrite;
  return { stdoutJson: out, exitCode: 0 };
}

/** Format a canonical hook result for the calling harness's stdout contract. */
export function formatHookOutput(
  targetHarness: HarnessId,
  event: CanonicalHookEvent,
  result: CanonicalHookResult,
  input?: CanonicalHookInput,
): FormattedHookOutput {
  switch (targetHarness) {
    case "canonical":
      return formatCanonical(result);
    case "antigravity":
      return formatAntigravity(event, result, input);
    case "cursor":
      return formatCursor(result);
    case "copilot":
      return formatCopilot(event, result);
    case "opencode":
      return formatOpencode(result);
    case "codex":
      return formatCodex(event, result);
    case "claude-code":
    case "gemini-cli":
      return formatClaude(event, result);
    default: {
      const exhaustive: never = targetHarness;
      return exhaustive;
    }
  }
}
