import type { CanonicalHookEvent, CanonicalHookInput, HarnessId } from "../types.ts";

const ANTIGRAVITY_SHELL_TOOLS = new Set(["run_command"]);
const ANTIGRAVITY_EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
]);
const ANTIGRAVITY_BUILTIN_TOOLS = new Set([
  ...ANTIGRAVITY_SHELL_TOOLS,
  ...ANTIGRAVITY_EDIT_TOOLS,
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "grep_search",
  "find_by_name",
  "list_dir",
  "search_web",
  "read_url_content",
  "manage_task",
  "command_status",
  "send_command_input",
  "read_terminal",
  "update_focus",
  "update_steps",
  "invoke_subagent",
  "send_message",
  "define_subagent",
  "manage_subagents",
  "schedule",
  "ask_question",
  "run_workflow",
  "swarm",
  "list_plugin_accounts",
  "search_marketplace",
]);

const CLAUDE_EVENTS = new Set([
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "SessionStart",
  "Stop",
  "SubagentStop",
]);

const CODEX_EVENTS = new Set([
  "Interrupt",
  "PermissionRequest",
  "PostCompact",
  "PostToolUse",
  "PreCompact",
  "PreToolUse",
  "SessionEnd",
  "SessionStart",
  "Stop",
  "SubagentStart",
  "SubagentStop",
  "UserPromptSubmit",
]);

const GEMINI_CLI_EVENTS = new Set(["BeforeTool", "AfterTool", "BeforeAgent", "SessionEnd"]);

const CURSOR_EVENTS = new Set([
  "sessionStart",
  "beforeSubmitPrompt",
  "beforeShellExecution",
  "beforeMCPExecution",
  "afterShellExecution",
  "afterMCPExecution",
  "afterFileEdit",
  "stop",
]);

const CANONICAL_EVENTS = new Set<CanonicalHookEvent>([
  "sessionStart",
  "beforePrompt",
  "beforeShell",
  "beforeMcp",
  "afterShell",
  "afterMcp",
  "afterFileEdit",
  "preToolUse",
  "postToolUse",
  "stop",
]);

export interface NormalizeOptions {
  harness?: HarnessId | undefined;
  event?: CanonicalHookEvent | undefined;
  mcpServerHints?: string[] | undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string");
  return items.length > 0 ? items : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Detect which coding harness produced a hook stdin JSON payload. */
export function detectHarness(raw: Record<string, unknown>): HarnessId {
  if (
    typeof raw.hookEventName === "string" ||
    "toolCall" in raw ||
    "workspacePaths" in raw ||
    "lastUserInput" in raw
  ) {
    return "antigravity";
  }

  const hookEvent = asString(raw.hook_event_name);
  if (
    hookEvent &&
    CODEX_EVENTS.has(hookEvent) &&
    ("turn_id" in raw || "permission_mode" in raw || "transcript_path" in raw)
  ) {
    return "codex";
  }
  if (hookEvent && CURSOR_EVENTS.has(hookEvent)) {
    return "cursor";
  }
  if (hookEvent && GEMINI_CLI_EVENTS.has(hookEvent)) {
    return "gemini-cli";
  }
  if (hookEvent && CLAUDE_EVENTS.has(hookEvent)) {
    return "claude-code";
  }
  if ("mcp_server_name" in raw || "generation_id" in raw) {
    return "cursor";
  }
  if (
    raw.harness === "canonical" ||
    (typeof raw.event === "string" && CANONICAL_EVENTS.has(raw.event as CanonicalHookEvent))
  ) {
    return "canonical";
  }
  return "antigravity";
}

function inferMcpIdentity(
  toolName: string,
  explicitServer: string | undefined,
  hints: string[] | undefined,
): { mcpServer: string; mcpTool: string } {
  const doubleUnderscore = toolName.match(/^mcp__([^_]+(?:[-_][^_]+)*?)__(.+)$/);
  if (doubleUnderscore) {
    return {
      mcpServer: explicitServer ?? doubleUnderscore[1] ?? toolName,
      mcpTool: doubleUnderscore[2] ?? toolName,
    };
  }

  if (explicitServer) {
    return { mcpServer: explicitServer, mcpTool: toolName };
  }

  if (hints && hints.length > 0) {
    const prefix = toolName.split("_")[0]?.toLowerCase() ?? "";
    const matched = hints.find((hint) => {
      const normalized = hint.toLowerCase();
      return (
        normalized === prefix ||
        normalized.startsWith(`${prefix}-`) ||
        normalized.includes(`-${prefix}-`) ||
        normalized.endsWith(`-${prefix}`)
      );
    });
    if (matched) {
      return { mcpServer: matched, mcpTool: toolName };
    }
    if (hints.length === 1 && hints[0]) {
      return { mcpServer: hints[0], mcpTool: toolName };
    }
  }

  return { mcpServer: toolName, mcpTool: toolName };
}

function normalizeCursor(
  raw: Record<string, unknown>,
  overrideEvent?: CanonicalHookEvent,
): CanonicalHookInput {
  const rawEvent = asString(raw.hook_event_name);
  let event: CanonicalHookEvent = overrideEvent ?? "preToolUse";
  switch (rawEvent) {
    case "sessionStart":
      event = "sessionStart";
      break;
    case "beforeSubmitPrompt":
      event = "beforePrompt";
      break;
    case "beforeShellExecution":
      event = "beforeShell";
      break;
    case "beforeMCPExecution":
      event = "beforeMcp";
      break;
    case "afterShellExecution":
      event = "afterShell";
      break;
    case "afterMCPExecution":
      event = "afterMcp";
      break;
    case "afterFileEdit":
      event = "afterFileEdit";
      break;
    case "stop":
      event = "stop";
      break;
    default:
      break;
  }

  const rawEdits = Array.isArray(raw.edits)
    ? raw.edits.map((item) => {
        const rec = asRecord(item);
        return {
          oldString: asString(rec.old_string),
          newString: asString(rec.new_string),
        };
      })
    : undefined;

  return {
    harness: "cursor",
    event,
    conversationId: asString(raw.conversation_id),
    cwd: asString(raw.cwd),
    workspaceRoots: asStringArray(raw.workspace_roots),
    prompt: asString(raw.prompt),
    command: asString(raw.command),
    mcpServer: asString(raw.mcp_server_name),
    mcpTool: asString(raw.tool_name),
    toolName: asString(raw.tool_name),
    toolInput: raw.tool_input,
    filePath: asString(raw.file_path),
    edits: rawEdits,
    output: asString(raw.output),
    resultJson: asString(raw.result_json),
    status: asString(raw.status),
    loopCount: asNumber(raw.loop_count),
    raw,
  };
}

function normalizeAntigravity(
  raw: Record<string, unknown>,
  options: NormalizeOptions,
): CanonicalHookInput {
  const rawEvent = asString(raw.hookEventName);
  const toolCall = asRecord(raw.toolCall);
  const toolName = asString(toolCall.name) ?? "";
  const toolArgs = asRecord(toolCall.args);

  let event: CanonicalHookEvent = options.event ?? "preToolUse";
  let command: string | undefined;
  let filePath: string | undefined;
  let mcpServer: string | undefined;
  let mcpTool: string | undefined;
  let normalizedToolInput: unknown = Object.keys(toolArgs).length > 0 ? toolArgs : toolCall.args;

  if (rawEvent === "SessionStart") {
    event = "sessionStart";
  } else if (rawEvent === "PreInvocation") {
    event = "beforePrompt";
  } else if (rawEvent === "PostInvocation") {
    event = "postToolUse";
  } else if (rawEvent === "Stop") {
    event = "stop";
  } else if (rawEvent === "PreToolUse" || rawEvent === "PostToolUse") {
    const isPost = rawEvent === "PostToolUse";
    if (ANTIGRAVITY_SHELL_TOOLS.has(toolName)) {
      event = isPost ? "afterShell" : "beforeShell";
      command = asString(toolArgs.CommandLine) ?? asString(toolArgs.command);
    } else if (ANTIGRAVITY_EDIT_TOOLS.has(toolName)) {
      event = isPost ? "afterFileEdit" : "preToolUse";
      filePath =
        asString(toolArgs.Path) ??
        asString(toolArgs.TargetFile) ??
        asString(toolArgs.file_path) ??
        asString(toolArgs.path);
    } else if (toolName === "call_mcp_tool") {
      event = isPost ? "afterMcp" : "beforeMcp";
      const explicitServer = asString(toolArgs.ServerName) ?? asString(toolArgs.serverName);
      const explicitTool = asString(toolArgs.ToolName) ?? asString(toolArgs.toolName) ?? toolName;
      const inferred = inferMcpIdentity(explicitTool, explicitServer, options.mcpServerHints);
      mcpServer = inferred.mcpServer;
      mcpTool = inferred.mcpTool;
      normalizedToolInput =
        toolArgs.Arguments !== undefined
          ? toolArgs.Arguments
          : toolArgs.arguments !== undefined
            ? toolArgs.arguments
            : {};
    } else if (
      (toolName === "list_resources" || toolName === "read_resource") &&
      asString(toolArgs.ServerName)
    ) {
      event = isPost ? "afterMcp" : "beforeMcp";
      mcpServer = asString(toolArgs.ServerName);
      mcpTool = toolName;
    } else if (toolName && !ANTIGRAVITY_BUILTIN_TOOLS.has(toolName)) {
      event = isPost ? "afterMcp" : "beforeMcp";
      const explicitServer = asString(toolCall.serverName) ?? asString(toolCall.mcpServerName);
      const inferred = inferMcpIdentity(toolName, explicitServer, options.mcpServerHints);
      mcpServer = inferred.mcpServer;
      mcpTool = inferred.mcpTool;
    } else {
      event = isPost ? "postToolUse" : "preToolUse";
    }
  }

  return {
    harness: "antigravity",
    event,
    conversationId: asString(raw.conversationId),
    cwd: asString(raw.cwd),
    workspaceRoots: asStringArray(raw.workspacePaths),
    prompt: asString(raw.lastUserInput),
    command,
    mcpServer,
    mcpTool,
    toolName: mcpTool ?? (toolName || undefined),
    toolInput: normalizedToolInput,
    filePath,
    error: asString(raw.error),
    loopCount: asNumber(raw.executionNum),
    continuationActive: asBoolean(raw.continuationActive),
    terminationReason: asString(raw.terminationReason),
    raw,
  };
}

function normalizeClaude(
  raw: Record<string, unknown>,
  options: NormalizeOptions,
): CanonicalHookInput {
  const rawEvent = asString(raw.hook_event_name);
  const toolName = asString(raw.tool_name) ?? "";
  const toolInput = asRecord(raw.tool_input);

  let event: CanonicalHookEvent = options.event ?? "preToolUse";
  let command: string | undefined;
  let filePath: string | undefined;
  let mcpServer: string | undefined;
  let mcpTool: string | undefined;

  if (rawEvent === "SessionStart") {
    event = "sessionStart";
  } else if (rawEvent === "UserPromptSubmit" || rawEvent === "BeforeAgent") {
    event = "beforePrompt";
  } else if (rawEvent === "Stop" || rawEvent === "SubagentStop" || rawEvent === "SessionEnd") {
    event = "stop";
  } else if (
    rawEvent === "PreToolUse" ||
    rawEvent === "PostToolUse" ||
    rawEvent === "BeforeTool" ||
    rawEvent === "AfterTool"
  ) {
    const isPost = rawEvent === "PostToolUse" || rawEvent === "AfterTool";
    if (toolName === "Bash" || toolName === "run_shell_command") {
      event = isPost ? "afterShell" : "beforeShell";
      command = asString(toolInput.command);
    } else if (toolName === "Edit" || toolName === "MultiEdit" || toolName === "Write") {
      event = isPost ? "afterFileEdit" : "preToolUse";
      filePath = asString(toolInput.file_path);
    } else if (toolName.startsWith("mcp__")) {
      event = isPost ? "afterMcp" : "beforeMcp";
      const inferred = inferMcpIdentity(toolName, undefined, options.mcpServerHints);
      mcpServer = inferred.mcpServer;
      mcpTool = inferred.mcpTool;
    } else {
      event = isPost ? "postToolUse" : "preToolUse";
    }
  }

  return {
    harness: "claude-code",
    event,
    conversationId: asString(raw.session_id),
    cwd: asString(raw.cwd),
    prompt: asString(raw.prompt),
    command,
    mcpServer,
    mcpTool,
    toolName: mcpTool ?? (toolName || undefined),
    toolInput: raw.tool_input,
    filePath,
    output: asString(raw.tool_response),
    raw,
  };
}

function normalizeCanonical(
  raw: Record<string, unknown>,
  options: NormalizeOptions,
): CanonicalHookInput {
  const rawEvent = asString(raw.event);
  const event: CanonicalHookEvent =
    rawEvent && CANONICAL_EVENTS.has(rawEvent as CanonicalHookEvent)
      ? (rawEvent as CanonicalHookEvent)
      : (options.event ?? "preToolUse");

  const rawEdits = Array.isArray(raw.edits)
    ? raw.edits.map((item) => {
        const rec = asRecord(item);
        return {
          oldString: asString(rec.oldString) ?? asString(rec.old_string),
          newString: asString(rec.newString) ?? asString(rec.new_string),
        };
      })
    : undefined;

  let mcpServer = asString(raw.mcpServer);
  let mcpTool = asString(raw.mcpTool);
  const toolName = asString(raw.toolName) ?? mcpTool;

  if (
    (event === "beforeMcp" || event === "afterMcp") &&
    !mcpServer &&
    (mcpTool || toolName) &&
    options.mcpServerHints &&
    options.mcpServerHints.length > 0
  ) {
    const inferred = inferMcpIdentity(mcpTool ?? toolName ?? "", undefined, options.mcpServerHints);
    mcpServer = inferred.mcpServer;
    mcpTool = inferred.mcpTool;
  }

  return {
    harness: "canonical",
    event,
    conversationId: asString(raw.conversationId),
    cwd: asString(raw.cwd),
    workspaceRoots: asStringArray(raw.workspaceRoots),
    prompt: asString(raw.prompt),
    command: asString(raw.command),
    mcpServer,
    mcpTool,
    toolName: mcpTool ?? toolName,
    toolInput: raw.toolInput,
    filePath: asString(raw.filePath),
    edits: rawEdits,
    output: asString(raw.output),
    resultJson: asString(raw.resultJson),
    error: asString(raw.error),
    status: asString(raw.status),
    loopCount: asNumber(raw.loopCount),
    continuationActive: asBoolean(raw.continuationActive),
    terminationReason: asString(raw.terminationReason),
    raw,
  };
}

const COPILOT_SHELL_TOOLS = new Set(["bash", "shell", "run_shell_command", "terminal"]);
const COPILOT_EDIT_TOOLS = new Set(["edit", "write", "create", "str_replace_editor"]);
const COPILOT_BUILTIN_TOOLS = new Set([
  ...COPILOT_SHELL_TOOLS,
  ...COPILOT_EDIT_TOOLS,
  "view",
  "read",
  "grep",
  "glob",
  "search",
]);

function normalizeCopilot(
  raw: Record<string, unknown>,
  options: NormalizeOptions,
): CanonicalHookInput {
  const toolName = asString(raw.toolName) ?? asString(raw.tool_name);
  const toolArgs = asRecord(raw.toolArgs ?? raw.tool_input ?? raw.args);
  const rawEvent = asString(raw.hookEventName) ?? asString(raw.hook_event_name) ?? "";
  const isPost =
    rawEvent === "postToolUse" ||
    rawEvent === "onPostToolUse" ||
    options.event === "afterShell" ||
    options.event === "afterMcp" ||
    options.event === "afterFileEdit" ||
    options.event === "postToolUse";

  let event: CanonicalHookEvent;
  if (rawEvent === "sessionStart") {
    event = "sessionStart";
  } else if (rawEvent === "userPromptSubmitted" || rawEvent === "onUserPromptTransformed") {
    event = "beforePrompt";
  } else if (rawEvent === "sessionEnd" || rawEvent === "onSessionEnd") {
    event = "stop";
  } else if (toolName && COPILOT_SHELL_TOOLS.has(toolName.toLowerCase())) {
    event = isPost ? "afterShell" : "beforeShell";
  } else if (isPost && toolName && COPILOT_EDIT_TOOLS.has(toolName.toLowerCase())) {
    event = "afterFileEdit";
  } else if (toolName && !COPILOT_BUILTIN_TOOLS.has(toolName.toLowerCase())) {
    event = isPost ? "afterMcp" : "beforeMcp";
  } else {
    event = options.event ?? (isPost ? "postToolUse" : "preToolUse");
  }

  let mcpServer: string | undefined;
  let mcpTool: string | undefined;
  if ((event === "beforeMcp" || event === "afterMcp") && toolName) {
    const identity = inferMcpIdentity(toolName, asString(raw.mcpServer), options.mcpServerHints);
    mcpServer = identity.mcpServer;
    mcpTool = identity.mcpTool;
  }

  const command = asString(toolArgs.command) ?? asString(raw.command);
  const filePath =
    asString(toolArgs.path) ??
    asString(toolArgs.file_path) ??
    asString(toolArgs.filePath) ??
    asString(raw.filePath);

  return {
    harness: "copilot",
    event,
    conversationId: asString(raw.sessionId) ?? asString(raw.conversation_id),
    cwd: asString(raw.cwd),
    prompt: asString(raw.prompt),
    command,
    mcpServer,
    mcpTool,
    toolName: mcpTool ?? toolName,
    toolInput: Object.keys(toolArgs).length > 0 ? toolArgs : undefined,
    filePath,
    output: asString(raw.output) ?? asString(raw.toolResult),
    raw,
  };
}

function normalizeOpencode(
  raw: Record<string, unknown>,
  options: NormalizeOptions,
): CanonicalHookInput {
  const toolName = asString(raw.tool) ?? asString(raw.toolName);
  const args = asRecord(raw.args ?? raw.toolInput);
  const rawEvent = asString(raw.event) ?? "";
  const isPost =
    rawEvent === "tool.execute.after" ||
    options.event === "afterShell" ||
    options.event === "afterMcp" ||
    options.event === "afterFileEdit" ||
    options.event === "postToolUse";

  let event: CanonicalHookEvent;
  if (rawEvent === "session.created") {
    event = "sessionStart";
  } else if (rawEvent === "session.idle") {
    event = "stop";
  } else if (toolName && COPILOT_SHELL_TOOLS.has(toolName.toLowerCase())) {
    event = isPost ? "afterShell" : "beforeShell";
  } else if (isPost && toolName && COPILOT_EDIT_TOOLS.has(toolName.toLowerCase())) {
    event = "afterFileEdit";
  } else if (toolName && !COPILOT_BUILTIN_TOOLS.has(toolName.toLowerCase())) {
    event = isPost ? "afterMcp" : "beforeMcp";
  } else {
    event = options.event ?? (isPost ? "postToolUse" : "preToolUse");
  }

  let mcpServer: string | undefined;
  let mcpTool: string | undefined;
  if ((event === "beforeMcp" || event === "afterMcp") && toolName) {
    const identity = inferMcpIdentity(toolName, asString(raw.mcpServer), options.mcpServerHints);
    mcpServer = identity.mcpServer;
    mcpTool = identity.mcpTool;
  }

  const command = asString(args.command) ?? asString(raw.command);
  const filePath =
    asString(args.filePath) ??
    asString(args.path) ??
    asString(args.file_path) ??
    asString(raw.filePath);

  return {
    harness: "opencode",
    event,
    conversationId: asString(raw.sessionId),
    cwd: asString(raw.cwd),
    prompt: asString(raw.prompt),
    command,
    mcpServer,
    mcpTool,
    toolName: mcpTool ?? toolName,
    toolInput: Object.keys(args).length > 0 ? args : undefined,
    filePath,
    output: asString(raw.output),
    raw,
  };
}

/** Normalize a raw harness stdin hook payload into the canonical hook input model. */
export function normalizeHookInput(
  raw: Record<string, unknown>,
  options: NormalizeOptions = {},
): CanonicalHookInput {
  const harness = options.harness ?? detectHarness(raw);
  switch (harness) {
    case "canonical":
      return normalizeCanonical(raw, options);
    case "cursor":
      return normalizeCursor(raw, options.event);
    case "antigravity":
      return normalizeAntigravity(raw, options);
    case "claude-code":
      return normalizeClaude(raw, options);
    case "gemini-cli":
      return { ...normalizeClaude(raw, options), harness: "gemini-cli" };
    case "codex":
      return { ...normalizeClaude(raw, options), harness: "codex" };
    case "copilot":
      return normalizeCopilot(raw, options);
    case "opencode":
      return normalizeOpencode(raw, options);
    default: {
      const exhaustive: never = harness;
      throw new Error(`Unsupported harness: ${String(exhaustive)}`);
    }
  }
}

/** Convert a canonical hook event name to the target harness event name. */
export function toHarnessEventName(harness: HarnessId, event: CanonicalHookEvent): string {
  switch (harness) {
    case "canonical":
      return event;
    case "cursor":
    case "opencode":
    case "copilot":
      switch (event) {
        case "sessionStart":
          return "sessionStart";
        case "beforePrompt":
          return "beforeSubmitPrompt";
        case "beforeShell":
          return "beforeShellExecution";
        case "beforeMcp":
          return "beforeMCPExecution";
        case "afterShell":
          return "afterShellExecution";
        case "afterMcp":
          return "afterMCPExecution";
        case "afterFileEdit":
          return "afterFileEdit";
        case "preToolUse":
          return "beforeMCPExecution";
        case "postToolUse":
          return "afterMCPExecution";
        case "stop":
          return "stop";
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    case "codex":
      switch (event) {
        case "sessionStart":
          return "SessionStart";
        case "beforePrompt":
          return "UserPromptSubmit";
        case "beforeShell":
        case "beforeMcp":
        case "preToolUse":
          return "PreToolUse";
        case "afterShell":
        case "afterMcp":
        case "afterFileEdit":
        case "postToolUse":
          return "PostToolUse";
        case "stop":
          return "Stop";
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    case "antigravity":
      switch (event) {
        case "sessionStart":
          return "SessionStart";
        case "beforePrompt":
          return "PreInvocation";
        case "beforeShell":
        case "beforeMcp":
        case "preToolUse":
          return "PreToolUse";
        case "afterShell":
        case "afterMcp":
        case "afterFileEdit":
        case "postToolUse":
          return "PostToolUse";
        case "stop":
          return "Stop";
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    case "claude-code":
      switch (event) {
        case "sessionStart":
          return "SessionStart";
        case "beforePrompt":
          return "UserPromptSubmit";
        case "beforeShell":
        case "beforeMcp":
        case "preToolUse":
          return "PreToolUse";
        case "afterShell":
        case "afterMcp":
        case "afterFileEdit":
        case "postToolUse":
          return "PostToolUse";
        case "stop":
          return "Stop";
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    case "gemini-cli":
      switch (event) {
        case "sessionStart":
          return "SessionStart";
        case "beforePrompt":
          return "BeforeAgent";
        case "beforeShell":
        case "beforeMcp":
        case "preToolUse":
          return "BeforeTool";
        case "afterShell":
        case "afterMcp":
        case "afterFileEdit":
        case "postToolUse":
          return "AfterTool";
        case "stop":
          return "SessionEnd";
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    default: {
      const exhaustive: never = harness;
      return exhaustive;
    }
  }
}

/** Convert canonical hook input into the stdin JSON expected by a target harness hook script. */
export function toHarnessPayload(
  target: HarnessId,
  input: CanonicalHookInput,
): Record<string, unknown> {
  const cwd = input.cwd ?? input.workspaceRoots?.[0];
  switch (target) {
    case "canonical": {
      const payload: Record<string, unknown> = {
        harness: input.harness,
        event: input.event,
      };
      if (input.conversationId !== undefined) payload.conversationId = input.conversationId;
      if (cwd !== undefined) payload.cwd = cwd;
      if (input.workspaceRoots !== undefined) payload.workspaceRoots = input.workspaceRoots;
      if (input.prompt !== undefined) payload.prompt = input.prompt;
      if (input.command !== undefined) payload.command = input.command;
      if (input.mcpServer !== undefined) payload.mcpServer = input.mcpServer;
      if (input.mcpTool !== undefined) payload.mcpTool = input.mcpTool;
      if (input.toolName !== undefined) payload.toolName = input.toolName;
      if (input.toolInput !== undefined) payload.toolInput = input.toolInput;
      if (input.filePath !== undefined) payload.filePath = input.filePath;
      if (input.edits !== undefined) payload.edits = input.edits;
      if (input.output !== undefined) payload.output = input.output;
      if (input.resultJson !== undefined) payload.resultJson = input.resultJson;
      if (input.error !== undefined) payload.error = input.error;
      if (input.status !== undefined) payload.status = input.status;
      if (input.loopCount !== undefined) payload.loopCount = input.loopCount;
      if (input.continuationActive !== undefined) {
        payload.continuationActive = input.continuationActive;
      }
      if (input.terminationReason !== undefined) {
        payload.terminationReason = input.terminationReason;
      }
      payload.raw = input.raw;
      return payload;
    }
    case "cursor":
    case "opencode":
    case "copilot": {
      const payload: Record<string, unknown> = {
        hook_event_name: toHarnessEventName(target, input.event),
      };
      if (input.conversationId) payload.conversation_id = input.conversationId;
      if (cwd) payload.cwd = cwd;
      if (input.workspaceRoots) payload.workspace_roots = input.workspaceRoots;
      if (input.prompt !== undefined) payload.prompt = input.prompt;
      if (input.command !== undefined) payload.command = input.command;
      if (input.mcpServer !== undefined) payload.mcp_server_name = input.mcpServer;
      if (
        input.event === "beforeMcp" ||
        input.event === "afterMcp" ||
        input.event === "preToolUse" ||
        input.event === "postToolUse"
      ) {
        if (input.mcpTool ?? input.toolName) payload.tool_name = input.mcpTool ?? input.toolName;
        if (input.toolInput !== undefined) payload.tool_input = input.toolInput;
      }
      if (input.filePath !== undefined) payload.file_path = input.filePath;
      if (input.edits) {
        payload.edits = input.edits.map((e) => ({
          old_string: e.oldString,
          new_string: e.newString,
        }));
      }
      if (input.output !== undefined) payload.output = input.output;
      if (input.resultJson !== undefined) payload.result_json = input.resultJson;
      if (input.status !== undefined) payload.status = input.status;
      if (input.loopCount !== undefined) payload.loop_count = input.loopCount;
      return payload;
    }
    case "codex": {
      const payload: Record<string, unknown> = {
        hook_event_name: toHarnessEventName(target, input.event),
      };
      if (input.conversationId) payload.session_id = input.conversationId;
      if (cwd) payload.cwd = cwd;
      if (input.prompt !== undefined) payload.prompt = input.prompt;
      if (input.command !== undefined) {
        payload.tool_name = "Bash";
        payload.tool_input = { command: input.command };
      } else if (input.filePath !== undefined) {
        payload.tool_name = "apply_patch";
        payload.tool_input = { file_path: input.filePath };
      } else if (input.mcpTool ?? input.toolName) {
        payload.tool_name = input.mcpTool ?? input.toolName;
        payload.tool_input = input.toolInput ?? {};
      }
      if (input.output !== undefined) payload.tool_response = input.output;
      if (input.continuationActive !== undefined) {
        payload.stop_hook_active = input.continuationActive;
      }
      return payload;
    }
    case "antigravity": {
      const payload: Record<string, unknown> = {
        hookEventName: toHarnessEventName(target, input.event),
      };
      if (input.conversationId) payload.conversationId = input.conversationId;
      if (cwd) payload.cwd = cwd;
      if (input.workspaceRoots) payload.workspacePaths = input.workspaceRoots;
      if (input.prompt !== undefined) payload.lastUserInput = input.prompt;
      if (input.event === "beforeShell" || input.event === "afterShell") {
        payload.toolCall = {
          id: "litemcp_call",
          name: "run_command",
          args: { CommandLine: input.command ?? "" },
        };
      } else if (input.event === "beforeMcp" || input.event === "afterMcp") {
        payload.toolCall = {
          id: "litemcp_call",
          name: input.mcpTool ?? input.toolName ?? "mcp_tool",
          serverName: input.mcpServer,
          args: input.toolInput ?? {},
        };
      } else if (input.event === "afterFileEdit") {
        payload.toolCall = {
          id: "litemcp_call",
          name: "edit_file",
          args: { Path: input.filePath ?? "" },
        };
      } else if (input.event === "preToolUse" || input.event === "postToolUse") {
        if (input.toolName) {
          payload.toolCall = {
            id: "litemcp_call",
            name: input.toolName,
            args: input.toolInput ?? {},
          };
        }
      }
      if (input.loopCount !== undefined) payload.executionNum = input.loopCount;
      if (input.continuationActive !== undefined) {
        payload.continuationActive = input.continuationActive;
      }
      return payload;
    }
    case "claude-code":
    case "gemini-cli": {
      const payload: Record<string, unknown> = {
        hook_event_name: toHarnessEventName(target, input.event),
      };
      if (input.conversationId) payload.session_id = input.conversationId;
      if (cwd) payload.cwd = cwd;
      if (input.prompt !== undefined) payload.prompt = input.prompt;
      if (input.event === "beforeShell" || input.event === "afterShell") {
        payload.tool_name = target === "gemini-cli" ? "run_shell_command" : "Bash";
        payload.tool_input = { command: input.command ?? "" };
      } else if (input.event === "beforeMcp" || input.event === "afterMcp") {
        payload.tool_name = input.mcpServer
          ? `mcp__${input.mcpServer}__${input.mcpTool ?? input.toolName ?? "tool"}`
          : (input.toolName ?? "mcp_tool");
        payload.tool_input = input.toolInput ?? {};
      } else if (input.event === "afterFileEdit") {
        payload.tool_name = "Edit";
        payload.tool_input = { file_path: input.filePath ?? "" };
      } else if (input.event === "preToolUse" || input.event === "postToolUse") {
        if (input.toolName) {
          payload.tool_name = input.toolName;
          payload.tool_input = input.toolInput ?? {};
        }
      }
      return payload;
    }
    default: {
      const exhaustive: never = target;
      return exhaustive;
    }
  }
}
