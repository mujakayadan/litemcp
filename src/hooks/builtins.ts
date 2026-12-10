import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { CanonicalHookInput, CanonicalHookResult } from "../types.ts";
import type { BuiltinHookId, BuiltinHookMeta } from "./types.ts";
import { BUILTIN_HOOK_IDS } from "./types.ts";

export interface PrekRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  errorCode?: string | undefined;
}

export type PrekRunner = (
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs: number },
) => Promise<PrekRunResult>;

export const BUILTIN_HOOK_CATALOG: Record<BuiltinHookId, BuiltinHookMeta> = {
  "block-no-verify": {
    id: "block-no-verify",
    description:
      "Blocks git commit, push, or merge commands that bypass hooks via --no-verify, -n, HUSKY=0, PREK_SKIP, or SKIP.",
    defaultEvents: ["beforeShell"],
    failClosedByDefault: true,
  },
  "protected-paths": {
    id: "protected-paths",
    description:
      "Guards sensitive paths (.env, .env.*, *.pem, *.key, .git/**) against file edits and shell writes.",
    defaultEvents: ["preToolUse", "beforeShell"],
    failClosedByDefault: true,
  },
  "shell-denylist": {
    id: "shell-denylist",
    description:
      "Blocks destructive shell commands such as rm -rf /, force pushes to protected branches, git reset --hard, git clean -fd, chmod -R 777 /, and SQL DROP TABLE/DATABASE.",
    defaultEvents: ["beforeShell"],
    failClosedByDefault: true,
  },
  "secret-pattern-guard": {
    id: "secret-pattern-guard",
    description:
      "Scans commands, prompts, and tool inputs for high-confidence secret patterns without echoing matched values.",
    defaultEvents: ["beforeShell", "beforePrompt", "preToolUse"],
    failClosedByDefault: true,
  },
  "prek-on-edit": {
    id: "prek-on-edit",
    description:
      "Runs prek against edited files when prek.toml or .pre-commit-config.yaml exists and reports failures as agent context.",
    defaultEvents: ["afterFileEdit"],
    failClosedByDefault: false,
  },
};

const BUILTIN_HOOK_ID_SET = new Set<string>(BUILTIN_HOOK_IDS);

export function isBuiltinHookId(value: string): value is BuiltinHookId {
  return BUILTIN_HOOK_ID_SET.has(value);
}

const DEFAULT_PROTECTED_PATHS: readonly string[] = [".env", ".env.*", "*.pem", "*.key", ".git/**"];

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "grep_search",
  "find_by_name",
  "list_dir",
  "Read",
  "Grep",
  "Glob",
  "LS",
]);

const TOOL_INPUT_PATH_KEYS: readonly string[] = [
  "path",
  "file_path",
  "filePath",
  "TargetFile",
  "Path",
  "target_file",
  "destination",
  "dest",
];

interface SecretRule {
  name: string;
  pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
  { name: "aws-access-key-id", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: "github-token",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  { name: "stripe-live-secret-key", pattern: /\bsk_live_[0-9A-Za-z]{16,}\b/ },
  {
    name: "private-key-pem",
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  { name: "slack-token", pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
];

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === undefined) break;

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }

    if (!inSingle && !inDouble) {
      const next = command[i + 1];
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        if (current.trim()) segments.push(current.trim());
        current = "";
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "|" || ch === "\n") {
        if (current.trim()) segments.push(current.trim());
        current = "";
        continue;
      }
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

function stripQuotedContent(text: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) break;

    if (escaped) {
      escaped = false;
      if (!inSingle && !inDouble) out += ch;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      if (!inSingle && !inDouble) out += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      out += ch;
    }
  }
  return out;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === undefined) break;

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) tokens.push(current);
  return tokens;
}

function stripWrappingQuotes(token: string): string {
  if (
    token.length >= 2 &&
    ((token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'")))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

function denyResult(reason: string, agentMessage?: string): CanonicalHookResult {
  return {
    decision: "deny",
    continue: false,
    reason,
    userMessage: reason,
    agentMessage: agentMessage ?? reason,
  };
}

const GIT_SUBCOMMAND_RE =
  /\bgit\b(?:\s+(?:-[Cc]\s+\S+|--git-dir(?:=\S+|\s+\S+)|--work-tree(?:=\S+|\s+\S+)|--no-pager|-p|--paginate|--bare|--literal-pathspecs))*\s+(commit|push|merge)\b/i;

function evaluateBlockNoVerify(input: CanonicalHookInput): CanonicalHookResult {
  const command = input.command?.trim();
  if (!command) return {};

  const segments = splitShellSegments(command);
  const envBypassMatch = command.match(
    /(?:^|[\s;&|])(?:export\s+)?(HUSKY\s*=\s*(?:0|"0"|'0')(?=[\s;&|]|$)|PREK_SKIP\s*=|SKIP\s*=)/,
  );

  let hasGitTarget = false;
  for (const segment of segments) {
    const unquoted = stripQuotedContent(segment);
    const gitMatch = unquoted.match(GIT_SUBCOMMAND_RE);
    if (!gitMatch) continue;
    hasGitTarget = true;

    const subcommand = (gitMatch[1] ?? "").toLowerCase();
    const afterSubcommand = unquoted.slice((gitMatch.index ?? 0) + gitMatch[0].length);

    if (/(?:^|\s)--no-verify(?=\s|$)/.test(afterSubcommand)) {
      return denyResult(
        `Blocked by block-no-verify: git ${subcommand} with --no-verify is not allowed.`,
        `Remove --no-verify and let git hooks run on git ${subcommand}.`,
      );
    }

    if (
      (subcommand === "commit" || subcommand === "merge") &&
      /(?:^|\s)-[a-zA-Z]*n[a-zA-Z]*(?=\s|$)/.test(afterSubcommand)
    ) {
      return denyResult(
        `Blocked by block-no-verify: git ${subcommand} with -n (--no-verify) is not allowed.`,
        `Remove -n and let git hooks run on git ${subcommand}.`,
      );
    }
  }

  if (hasGitTarget && envBypassMatch) {
    const label = (envBypassMatch[1] ?? "hook bypass env var").replace(/\s+/g, "");
    return denyResult(
      `Blocked by block-no-verify: bypassing git hooks with ${label} is not allowed.`,
      `Remove ${label} and let git hooks run normally.`,
    );
  }

  return {};
}

function normalizePath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePath(pattern);
  let regexStr = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    const next = normalized[i + 1];
    const afterNext = normalized[i + 2];

    if (ch === "*" && next === "*") {
      if (afterNext === "/") {
        regexStr += "(?:.*/)?";
        i += 3;
        continue;
      }
      regexStr += ".*";
      i += 2;
      continue;
    }

    if (ch === "*") {
      regexStr += "[^/]*";
      i += 1;
      continue;
    }

    if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
      continue;
    }

    if (ch !== undefined && /[.+^${}()|[\]\\]/.test(ch)) {
      regexStr += `\\${ch}`;
    } else if (ch !== undefined) {
      regexStr += ch;
    }
    i += 1;
  }

  regexStr += "$";
  return new RegExp(regexStr);
}

function pathMatchesGlob(candidatePath: string, pattern: string, cwd?: string): boolean {
  const normCandidate = normalizePath(candidatePath);
  if (!normCandidate || normCandidate === "/dev/null") return false;

  const normPattern = normalizePath(pattern);
  if (!normPattern) return false;

  const re = globToRegExp(normPattern);
  const candidates = new Set<string>([normCandidate]);

  if (cwd) {
    const normCwd = normalizePath(cwd).replace(/\/+$/, "");
    if (normCwd && normCandidate.startsWith(`${normCwd}/`)) {
      candidates.add(normCandidate.slice(normCwd.length + 1));
    }
  }

  if (!normPattern.includes("/")) {
    candidates.add(basename(normCandidate));
  } else {
    const parts = normCandidate.split("/");
    for (let idx = 1; idx < parts.length; idx += 1) {
      candidates.add(parts.slice(idx).join("/"));
    }
  }

  for (const item of candidates) {
    if (re.test(item)) return true;
  }
  return false;
}

function extractShellWriteTargets(command: string): string[] {
  const targets: string[] = [];
  const segments = splitShellSegments(command);

  for (const segment of segments) {
    // Extract redirection targets: >, >>, >|, 1>, 2>, &>, &>>
    const redirRe = /(?:^|[\s;&|])(?:\d*&?>>?|\d*>\|)\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g;
    for (const match of segment.matchAll(redirRe)) {
      const target = match[1];
      if (target) {
        const unquoted = stripWrappingQuotes(target);
        if (unquoted && unquoted !== "/dev/null" && !unquoted.startsWith("&")) {
          targets.push(unquoted);
        }
      }
    }

    const tokens = tokenizeShellSegment(segment);
    if (tokens.length === 0) continue;

    // Skip leading env assignments and sudo/env wrappers
    let cmdIdx = 0;
    while (cmdIdx < tokens.length) {
      const tok = tokens[cmdIdx];
      if (!tok) break;
      if (tok === "sudo" || tok === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        cmdIdx += 1;
        continue;
      }
      break;
    }

    const cmd = tokens[cmdIdx];
    if (!cmd) continue;
    const cmdName = basename(cmd);
    const args = tokens.slice(cmdIdx + 1);

    if (cmdName === "tee" || cmdName === "rm" || cmdName === "mv") {
      let afterDoubleDash = false;
      for (const arg of args) {
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && arg.startsWith("-")) continue;
        if (arg && arg !== "/dev/null") targets.push(arg);
      }
    } else if (cmdName === "cp") {
      let targetDir: string | undefined;
      const positional: string[] = [];
      let afterDoubleDash = false;
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (!arg) continue;
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && arg === "-t") {
          targetDir = args[i + 1];
          i += 1;
          continue;
        }
        if (!afterDoubleDash && arg.startsWith("--target-directory=")) {
          targetDir = arg.slice("--target-directory=".length);
          continue;
        }
        if (!afterDoubleDash && arg.startsWith("-")) continue;
        positional.push(arg);
      }
      if (targetDir) {
        targets.push(targetDir);
      } else if (positional.length >= 2) {
        const dest = positional[positional.length - 1];
        if (dest) targets.push(dest);
      }
    }
  }

  return targets;
}

function getStringArrayConfig(
  config: Record<string, unknown> | undefined,
  key: string,
): string[] | undefined {
  const val = config?.[key];
  if (!Array.isArray(val)) return undefined;
  return val.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function evaluateProtectedPaths(
  input: CanonicalHookInput,
  config?: Record<string, unknown>,
): CanonicalHookResult {
  const configuredPaths = getStringArrayConfig(config, "paths");
  const replaceDefaults = config?.replaceDefaults === true;
  const patterns: string[] = configuredPaths
    ? replaceDefaults
      ? configuredPaths
      : [...new Set([...DEFAULT_PROTECTED_PATHS, ...configuredPaths])]
    : [...DEFAULT_PROTECTED_PATHS];

  const decision = config?.decision === "ask" ? "ask" : "deny";
  const candidatePaths: string[] = [];

  const isReadOnlyTool =
    input.event === "preToolUse" &&
    input.toolName !== undefined &&
    READ_ONLY_TOOLS.has(input.toolName);

  if (!isReadOnlyTool) {
    if (input.filePath) {
      candidatePaths.push(input.filePath);
    }
    if (input.toolInput && typeof input.toolInput === "object" && !Array.isArray(input.toolInput)) {
      const record = input.toolInput as Record<string, unknown>;
      for (const key of TOOL_INPUT_PATH_KEYS) {
        const val = record[key];
        if (typeof val === "string" && val.trim().length > 0) {
          candidatePaths.push(val);
        }
      }
    }
  }

  if (input.command) {
    candidatePaths.push(...extractShellWriteTargets(input.command));
  }

  for (const candidate of candidatePaths) {
    for (const pattern of patterns) {
      if (pathMatchesGlob(candidate, pattern, input.cwd)) {
        const reason = `Blocked by protected-paths: "${candidate}" matches protected pattern "${pattern}".`;
        if (decision === "ask") {
          return {
            decision: "ask",
            reason,
            userMessage: reason,
            agentMessage: `Confirm modification of protected path "${candidate}" (matched "${pattern}").`,
          };
        }
        return denyResult(
          reason,
          `Do not modify protected path "${candidate}" (matched "${pattern}").`,
        );
      }
    }
  }

  return {};
}

interface ShellDenyRule {
  name: string;
  test: (segment: string, fullCommand: string) => boolean;
}

const DEFAULT_SHELL_DENY_RULES: readonly ShellDenyRule[] = [
  {
    name: "rm-rf-root",
    test: (segment) =>
      /(?:^|[\s;&|])(?:sudo\s+)?rm\s+(?:(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+)+(?:--no-preserve-root\s+)?\/(?:\*|\s|$)/.test(
        segment,
      ),
  },
  {
    name: "rm-rf-home",
    test: (segment) =>
      /(?:^|[\s;&|])(?:sudo\s+)?rm\s+(?:(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+)+(?:~(?:\/\*?|(?=\s|$))|["']?\$\{?HOME\}?["']?(?:\/\*?|(?=\s|$)))/.test(
        segment,
      ),
  },
  {
    name: "git-force-push-protected-branch",
    test: (segment) => {
      const unquoted = stripQuotedContent(segment);
      if (!/\bgit\b(?:\s+\S+)*?\s+push\b/i.test(unquoted)) return false;
      const hasForce =
        /(?:^|\s)--force(?=\s|$)/.test(unquoted) ||
        /(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*(?=\s|$)/.test(unquoted);
      if (!hasForce) return false;
      return /(?:^|\s|:|\/)(?:main|master|dev)(?=\s|$)/.test(unquoted);
    },
  },
  {
    name: "git-reset-hard",
    test: (segment) => {
      const unquoted = stripQuotedContent(segment);
      return /\bgit\b(?:\s+\S+)*?\s+reset\b.*\s--hard(?=\s|$)/i.test(unquoted);
    },
  },
  {
    name: "git-clean-fd",
    test: (segment) => {
      const unquoted = stripQuotedContent(segment);
      if (!/\bgit\b(?:\s+\S+)*?\s+clean\b/i.test(unquoted)) return false;
      const hasForce =
        /(?:^|\s)--force(?=\s|$)/.test(unquoted) ||
        /(?:^|\s)-[a-zA-Z]*f[a-zA-Z]*(?=\s|$)/.test(unquoted);
      const hasDir = /(?:^|\s)-[a-zA-Z]*d[a-zA-Z]*(?=\s|$)/.test(unquoted);
      return hasForce && hasDir;
    },
  },
  {
    name: "chmod-777-root",
    test: (segment) =>
      /(?:^|[\s;&|])(?:sudo\s+)?chmod\s+(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\s+777\s+\/(?:\*|\s|$)/.test(
        segment,
      ),
  },
  {
    name: "sql-drop",
    test: (_segment, fullCommand) => /\bDROP\s+(?:TABLE|DATABASE)\b/i.test(fullCommand),
  },
];

function evaluateShellDenylist(
  input: CanonicalHookInput,
  config?: Record<string, unknown>,
): CanonicalHookResult {
  const command = input.command?.trim();
  if (!command) return {};

  const segments = splitShellSegments(command);
  for (const rule of DEFAULT_SHELL_DENY_RULES) {
    for (const segment of segments) {
      if (rule.test(segment, command)) {
        return denyResult(
          `Blocked by shell-denylist: command matches destructive rule "${rule.name}".`,
          `Destructive shell command blocked by rule "${rule.name}". Use a safer alternative.`,
        );
      }
    }
  }

  const customPatterns = getStringArrayConfig(config, "patterns");
  if (customPatterns) {
    for (const pattern of customPatterns) {
      const re = new RegExp(pattern);
      if (re.test(command)) {
        return denyResult(
          `Blocked by shell-denylist: command matches configured pattern "${pattern}".`,
          `Shell command blocked by configured denylist pattern "${pattern}".`,
        );
      }
    }
  }

  return {};
}

function serializeToolInput(toolInput: unknown): string | undefined {
  if (toolInput === undefined || toolInput === null) return undefined;
  if (typeof toolInput === "string") return toolInput;
  try {
    return JSON.stringify(toolInput);
  } catch {
    return String(toolInput);
  }
}

function evaluateSecretPatternGuard(input: CanonicalHookInput): CanonicalHookResult {
  const haystacks: string[] = [];
  if (input.command) haystacks.push(input.command);
  if (input.prompt) haystacks.push(input.prompt);
  const serialized = serializeToolInput(input.toolInput);
  if (serialized) haystacks.push(serialized);

  for (const text of haystacks) {
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(text)) {
        // Never echo the matched secret value in any output field.
        return denyResult(
          `Blocked by secret-pattern-guard: detected potential secret matching rule "${rule.name}".`,
          `Remove the secret matching rule "${rule.name}" before retrying.`,
        );
      }
    }
  }

  return {};
}

function defaultPrekRunner(
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs: number },
): Promise<PrekRunResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        windowsHide: true,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        const errWithCode = error as NodeJS.ErrnoException & { status?: number };
        const errorCode = typeof errWithCode.code === "string" ? errWithCode.code : undefined;
        const exitCode = typeof errWithCode.code === "number" ? errWithCode.code : 1;
        resolve({
          exitCode,
          stdout: stdout ?? "",
          stderr: stderr || error.message,
          errorCode,
        });
      },
    );
  });
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... (truncated)`;
}

async function evaluatePrekOnEdit(
  input: CanonicalHookInput,
  config?: Record<string, unknown>,
): Promise<CanonicalHookResult> {
  if (input.event !== "afterFileEdit" && input.event !== "postToolUse" && input.event !== "stop") {
    return {};
  }

  const filePath = input.filePath?.trim();
  if (!filePath) return {};

  const cwd = input.cwd ?? input.workspaceRoots?.[0];
  if (!cwd) return {};

  const hasConfig =
    existsSync(join(cwd, "prek.toml")) || existsSync(join(cwd, ".pre-commit-config.yaml"));
  if (!hasConfig) return {};

  const timeoutMs =
    typeof config?.timeoutMs === "number"
      ? config.timeoutMs
      : typeof config?.timeoutSec === "number"
        ? config.timeoutSec * 1000
        : 10_000;
  const maxOutputChars = typeof config?.maxOutputChars === "number" ? config.maxOutputChars : 2000;
  const runner: PrekRunner =
    typeof config?.runner === "function" ? (config.runner as PrekRunner) : defaultPrekRunner;

  const result = await runner("prek", ["run", "--files", filePath], { cwd, timeoutMs });
  if (result.errorCode === "ENOENT" || result.exitCode === 0) {
    return {};
  }

  const combinedOutput = [result.stdout, result.stderr]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join("\n");
  const details = combinedOutput
    ? truncateText(combinedOutput, maxOutputChars)
    : `prek exited with code ${result.exitCode}.`;
  const message = `prek-on-edit reported issues for ${filePath}:\n${details}`;

  return {
    additionalContext: message,
    agentMessage: message,
  };
}

/** Evaluate a built-in zero-spawn hook in-process against a canonical hook input. */
export async function evaluateBuiltinHook(
  id: BuiltinHookId,
  input: CanonicalHookInput,
  config?: Record<string, unknown>,
): Promise<CanonicalHookResult> {
  switch (id) {
    case "block-no-verify":
      return evaluateBlockNoVerify(input);
    case "protected-paths":
      return evaluateProtectedPaths(input, config);
    case "shell-denylist":
      return evaluateShellDenylist(input, config);
    case "secret-pattern-guard":
      return evaluateSecretPatternGuard(input);
    case "prek-on-edit":
      return evaluatePrekOnEdit(input, config);
    default: {
      const exhaustive: never = id;
      throw new Error(`Unsupported built-in hook: ${String(exhaustive)}`);
    }
  }
}
