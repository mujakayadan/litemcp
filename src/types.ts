export type HarnessId =
  | "canonical"
  | "cursor"
  | "antigravity"
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "opencode"
  | "copilot";

export type CanonicalHookEvent =
  | "sessionStart"
  | "beforePrompt"
  | "beforeShell"
  | "beforeMcp"
  | "afterShell"
  | "afterMcp"
  | "afterFileEdit"
  | "preToolUse"
  | "postToolUse"
  | "stop";

export type HookDecision = "allow" | "ask" | "deny" | "force_ask";

export interface AuthorInfo {
  name: string;
  url?: string | undefined;
}

export interface RepositoryInfo {
  type?: string | undefined;
  url: string;
}

export interface McpVariable {
  name: string;
  title: string;
  description?: string | undefined;
}

export interface CanonicalMcpServer {
  name: string;
  command?: string | undefined;
  args?: string[] | undefined;
  env?: Record<string, string> | undefined;
  cwd?: string | undefined;
  url?: string | undefined;
  headers?: Record<string, string> | undefined;
  disabled?: boolean | undefined;
  variables?: McpVariable[] | undefined;
}

export interface CanonicalHookEntry {
  event: CanonicalHookEvent;
  command: string;
  /** Regex matched against shell command text (Cursor) or tool arguments, when supported or bridged. */
  commandMatcher?: string | undefined;
  /** Regex matched against the target harness tool name (Antigravity / Claude Code). */
  toolMatcher?: string | undefined;
  timeoutSec?: number | undefined;
  failClosed?: boolean | undefined;
  loopLimit?: number | undefined;
  /** Optional raw inline script identifier when original command used inline `node -e`. */
  name?: string | undefined;
}

export type RuleTrigger = "always_on" | "glob" | "model_decision" | "manual";

export interface CanonicalRule {
  name: string;
  description?: string | undefined;
  trigger: RuleTrigger;
  globs?: string[] | undefined;
  content: string;
  sourcePath?: string | undefined;
}

export interface CanonicalSkill {
  name: string;
  description: string;
  content: string;
  dirPath: string;
  extraDirs: string[];
}

export interface CanonicalAgent {
  name: string;
  description: string;
  prompt: string;
  readonly?: boolean | undefined;
  tools?: string[] | undefined;
  model?: string | undefined;
  sourcePath?: string | undefined;
}

export interface CanonicalPlugin {
  name: string;
  displayName?: string | undefined;
  version?: string | undefined;
  description?: string | undefined;
  author?: AuthorInfo | undefined;
  license?: string | undefined;
  keywords?: string[] | undefined;
  homepage?: string | undefined;
  repository?: RepositoryInfo | undefined;
  disabled?: boolean | undefined;
  /** Optional allowlist of target harnesses this plugin should compile to (empty/omitted = all). */
  targets?: HarnessId[] | undefined;
  dependencies?: Record<string, string> | undefined;
  peerBinaries?: string[] | undefined;
  sourceDir: string;
  sourceHarness: HarnessId;
  mcpServers: CanonicalMcpServer[];
  hooks: CanonicalHookEntry[];
  rules: CanonicalRule[];
  skills: CanonicalSkill[];
  agents: CanonicalAgent[];
}

export interface CanonicalHookInput {
  harness: HarnessId;
  event: CanonicalHookEvent;
  conversationId?: string | undefined;
  cwd?: string | undefined;
  workspaceRoots?: string[] | undefined;
  prompt?: string | undefined;
  command?: string | undefined;
  mcpServer?: string | undefined;
  mcpTool?: string | undefined;
  toolName?: string | undefined;
  toolInput?: unknown;
  filePath?: string | undefined;
  edits?: Array<{ oldString?: string | undefined; newString?: string | undefined }> | undefined;
  output?: string | undefined;
  resultJson?: string | undefined;
  error?: string | undefined;
  status?: string | undefined;
  loopCount?: number | undefined;
  continuationActive?: boolean | undefined;
  terminationReason?: string | undefined;
  raw: Record<string, unknown>;
}

export interface CanonicalHookResult {
  decision?: HookDecision | undefined;
  continue?: boolean | undefined;
  reason?: string | undefined;
  userMessage?: string | undefined;
  agentMessage?: string | undefined;
  followupMessage?: string | undefined;
  additionalContext?: string | undefined;
  overwrite?: Record<string, unknown> | undefined;
}

export interface DiagnosticWarning {
  severity: "info" | "warn" | "error";
  component: string;
  message: string;
}

export interface CompileOptions {
  target: HarnessId;
  outDir: string;
  runtime?: "copy" | "reference" | undefined;
  /** Command (or command + base args) used in generated hook wrappers; defaults to `litemcp`. */
  litemcpBin?: string | string[] | undefined;
  /** Optional environment variable map used to resolve `${env:VAR}` or `${VAR}` placeholders. */
  env?: Record<string, string | undefined> | undefined;
  /** Omit per-plugin hooks.json when a suite-level multiplexed dispatcher handles hooks. */
  skipHooks?: boolean | undefined;
  /** Rewrite remote env-gated HTTP MCP servers to stdio `litemcp mcp-proxy` calls (avoids Antigravity `variables`). */
  stdioEnvProxy?: boolean | undefined;
  /** Optional fallback token file path passed as `--token-file` when `stdioEnvProxy` is enabled. */
  proxyTokenFile?: string | undefined;
  /** Command string or argument array encoded as `--autostart-b64` on generated `mcp-proxy` entries. */
  proxyAutostart?: string | string[] | undefined;
  /** Automatically emit a shell-free `litemcp serve --config <source>` `--autostart-b64` flag for `mcp-proxy` entries. */
  autostartHub?: boolean | undefined;
}

export interface CanonicalSuitePluginEntry {
  name?: string | undefined;
  source: string;
}

export interface CanonicalSuiteHubConfig {
  entry: string;
  portEnv?: string | undefined;
  tokenFile?: string | undefined;
}

export interface CanonicalSuiteManifest {
  name?: string | undefined;
  version?: string | undefined;
  description?: string | undefined;
  owner?: AuthorInfo | undefined;
  plugins: CanonicalSuitePluginEntry[];
  hub?: CanonicalSuiteHubConfig | undefined;
}

export interface CompileResult {
  pluginName: string;
  target: HarnessId;
  outDir: string;
  filesWritten: string[];
  warnings: DiagnosticWarning[];
}
