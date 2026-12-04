export {
  buildAntigravityDispatchTargets,
  compileToAntigravity,
  isAntigravityPluginDir,
  readAntigravityPlugin,
  writeAntigravityDispatcher,
} from "./adapters/antigravity.ts";
export {
  compileToClaudeCode,
  isClaudeCodePluginDir,
  readClaudeCodePlugin,
} from "./adapters/claude.ts";
export {
  compileToCodex,
  isCodexPluginDir,
  parseCodexMcpToml,
  readCodexPlugin,
} from "./adapters/codex.ts";
export {
  compileToCopilot,
  isCopilotPluginDir,
  readCopilotPlugin,
} from "./adapters/copilot.ts";
export {
  compileToCursor,
  discoverCursorMarketplacePlugins,
  isCursorPluginDir,
  readCursorPlugin,
} from "./adapters/cursor.ts";
export {
  compileToGeminiCli,
  isGeminiCliPluginDir,
  readGeminiCliPlugin,
} from "./adapters/gemini.ts";
export {
  compileToOpenCode,
  isOpenCodePluginDir,
  readOpenCodePlugin,
} from "./adapters/opencode.ts";
export {
  compilePlugin,
  compileSuite,
  detectPluginHarness,
  discoverPlugins,
  inspectPlugin,
  type PluginInspection,
  readPlugin,
  type SuiteCompileResult,
} from "./compiler.ts";
export {
  type FrontmatterValue,
  type ParsedDocument,
  parseFrontmatter,
  serializeFrontmatter,
} from "./frontmatter.ts";
export { createLogger, type Logger, type LogLevel } from "./logger.ts";
export {
  type DispatchManifest,
  type DispatchOptions,
  type DispatchTarget,
  dispatchHooks,
  mergeHookResults,
  runHookDispatchCli,
} from "./runtime/dispatch.ts";
export {
  type BridgeHookOptions,
  bridgeHook,
  evaluateBridgeTarget,
  runHookBridgeCli,
  runUniversalHook,
  type UniversalHookHandler,
  type UniversalHookOptions,
} from "./runtime/hook.ts";
export {
  detectHarness,
  type NormalizeOptions,
  normalizeHookInput,
  toHarnessEventName,
  toHarnessPayload,
} from "./runtime/normalize.ts";
export {
  type FormattedHookOutput,
  formatHookOutput,
  parseHarnessOutput,
} from "./runtime/serialize.ts";
export type {
  AuthorInfo,
  CanonicalAgent,
  CanonicalHookEntry,
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
  CanonicalMcpServer,
  CanonicalPlugin,
  CanonicalRule,
  CanonicalSkill,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
  HarnessId,
  HookDecision,
  McpVariable,
  RepositoryInfo,
  RuleTrigger,
} from "./types.ts";
