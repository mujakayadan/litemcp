export {
  buildAntigravityDispatchTargets,
  compileToAntigravity,
  isAntigravityPluginDir,
  readAntigravityPlugin,
  writeAntigravityDispatcher,
} from "./adapters/antigravity.ts";
export {
  compileToCanonical,
  discoverCanonicalSuitePlugins,
  isCanonicalPluginDir,
  readCanonicalPlugin,
  readCanonicalSuiteManifest,
} from "./adapters/canonical.ts";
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
  buildCursorDispatchTargets,
  compileToCursor,
  discoverCursorMarketplacePlugins,
  isCursorPluginDir,
  readCursorPlugin,
  writeCursorDispatcher,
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
  type DoctorCheck,
  type DoctorOptions,
  type DoctorReport,
  type DoctorStatus,
  runDoctor,
} from "./doctor.ts";
export {
  type FrontmatterValue,
  type ParsedDocument,
  parseFrontmatter,
  serializeFrontmatter,
} from "./frontmatter.ts";
export {
  BUILTIN_HOOK_CATALOG,
  evaluateBuiltinHook,
  isBuiltinHookId,
  type PrekRunner,
  type PrekRunResult,
} from "./hooks/builtins.ts";
export {
  compileStandaloneManifest,
  createDefaultHooksConfig,
  DEFAULT_HOOKS_CONFIG_FILES,
  type InitStandaloneHooksConfigOptions,
  type InitStandaloneHooksConfigResult,
  initStandaloneHooksConfig,
  readStandaloneHooksConfig,
  resolveHookEvents,
  resolveHooksConfigPath,
} from "./hooks/config.ts";
export {
  type HarnessInstallEntry,
  HOOK_CAPABLE_HARNESSES,
  type HookCapableHarness,
  type InstalledHarnessStatus,
  type InstallRepoHooksOptions,
  type InstallRepoHooksResult,
  installRepoHooks,
  isHookCapableHarness,
  isLitemcpManagedCommand,
  type ListRepoHooksEntry,
  type ListRepoHooksResult,
  listRepoHooks,
  type UninstallRepoHooksOptions,
  type UninstallRepoHooksResult,
  uninstallRepoHooks,
} from "./hooks/install.ts";
export {
  type TestRepoHooksOptions,
  type TestRepoHooksResult,
  testRepoHooks,
} from "./hooks/test-runner.ts";
export {
  BUILTIN_HOOK_IDS,
  type BuiltinHookId,
  type BuiltinHookMeta,
  type StandaloneHookSpec,
  type StandaloneHooksConfig,
} from "./hooks/types.ts";
export { createLogger, type Logger, type LogLevel } from "./logger.ts";
export {
  computeTreeIntegrity,
  extractPluginMetadata,
} from "./registry/integrity.ts";
export {
  type AddDependencyOptions,
  type AddDependencyResult,
  addDependency,
  formatDependencyGraph,
  type InstallDependenciesOptions,
  type InstallDependenciesResult,
  inspectDependencyGraph,
  installDependencies,
  type RemoveDependencyResult,
  readLockfile,
  readWorkspaceManifest,
  removeDependency,
  runWorkspaceAudit,
  WORKSPACE_LOCKFILE_FILE,
  WORKSPACE_MANIFEST_FILE,
  writeLockfile,
  writeWorkspaceManifest,
} from "./registry/manager.ts";
export {
  auditLockfile,
  auditLockfileDiff,
  checkBinaryOnPath,
  type ResolveGraphOptions,
  resolveDependencyGraph,
} from "./registry/resolver.ts";
export {
  compareSemVer,
  maxSatisfying,
  parseSemVer,
  type SemVer,
  satisfiesRange,
} from "./registry/semver.ts";
export {
  type BuildSparseIndexOptions,
  buildSparseIndex,
  getCachedPackageDir,
  getStoreDir,
  loadSparseIndex,
  type MaterializedPackage,
  materializeMcpRegistryServer,
  materializeSource,
} from "./registry/store.ts";
export type {
  AuditReport,
  EscalationSeverity,
  GraphEdge,
  LitemcpLockfile,
  LockfilePackage,
  McpPermissionTier,
  PackageSourceSpec,
  PermissionEscalation,
  PluginPermissions,
  PluginProvides,
  RegistryConfig,
  RegistrySourceType,
  ResolvedGraph,
  SparseIndex,
  SparseIndexEntry,
  WorkspaceManifest,
} from "./registry/types.ts";
export {
  buildExpertsFromSource,
  buildExpertsFromSparseIndex,
  createMetaRouterHandler,
  type MetaRouterHandlerOptions,
  routeQuery,
} from "./router/moe.ts";
export {
  type ClefDecisionProviderOptions,
  createClefDecisionProvider,
  createGeminiDecisionProvider,
  createJevDecisionProvider,
  createLexicalDecisionProvider,
  type GeminiDecisionProviderOptions,
  type JevDecisionProviderOptions,
  type ResolveDecisionProviderOptions,
  resolveDecisionProvider,
} from "./router/providers.ts";
export type {
  ActivatedExpert,
  ActivatedTool,
  DecisionProvider,
  DecisionProviderId,
  DecisionQuestion,
  DecisionScore,
  ExpertToolInfo,
  McpExpert,
  RouteDecision,
  RoutePolicyFlags,
  RouteRequest,
} from "./router/types.ts";
export {
  type DispatchManifest,
  type DispatchOptions,
  type DispatchTarget,
  dispatchHooks,
  mergeHookResults,
  runHookDispatchCli,
  targetMatchesInput,
} from "./runtime/dispatch.ts";
export {
  assertSafeRelayUrl,
  DEFAULT_EVENT_HISTORY,
  DEFAULT_WAIT_TIMEOUT_MS,
  EventBus,
  type EventBusOptions,
  type EventFilter,
  type HubEvent,
  isValidTopic,
  isValidTopicFilter,
  isWebhookProvider,
  type ListEventsOptions,
  MAX_EVENT_PAYLOAD_BYTES,
  MAX_EVENT_SUBSCRIBERS,
  MAX_WAIT_TIMEOUT_MS,
  matchesTopic,
  normalizeWebhookEvent,
  type PublishEventInput,
  type RelayClientHandle,
  type RelayClientOptions,
  startEventRelayClient,
  verifyWebhookSignature,
  type WaitEventOptions,
  type WebhookProvider,
  type WebhookSecrets,
} from "./runtime/events.ts";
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
  authenticateWithBrowserPkce,
  authenticateWithDeviceCode,
  type CachedOAuthEntry,
  clearCachedToken,
  DEFAULT_CIMD_CLIENT_ID,
  defaultOAuthCachePath,
  discoverOAuthMetadata,
  generatePkcePair,
  getCachedToken,
  isTokenExpired,
  normalizeResourceKey,
  type OAuthClientOptions,
  type OAuthServerMetadata,
  parseWwwAuthenticate,
  readOAuthCache,
  refreshOAuthToken,
  resolveOAuthToken,
  saveCachedToken,
  type WwwAuthenticateChallenge,
  writeOAuthCache,
} from "./runtime/oauth.ts";
export {
  ensureDaemonReady,
  expandHomePath,
  forwardJsonRpcLine,
  type HeaderEnvMapping,
  type McpProxyOptions,
  readHttpMcpMessages,
  resolveLocalBearerToken,
  resolveProxyHeaders,
  runMcpProxyStdio,
} from "./runtime/proxy.ts";
export {
  type FormattedHookOutput,
  formatHookOutput,
  parseHarnessOutput,
} from "./runtime/serialize.ts";
export {
  createServeHub,
  DEFAULT_SERVE_PORT,
  defaultServeTokenPath,
  loadServeBackends,
  type RpcHandler,
  resolveOrCreateServeToken,
  runServeCli,
  type ServeHubHandle,
  type ServeHubOptions,
  type StdioBackendSpec,
} from "./runtime/serve.ts";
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
  CanonicalSuiteHubConfig,
  CanonicalSuiteManifest,
  CanonicalSuitePluginEntry,
  CompileOptions,
  CompileResult,
  DiagnosticWarning,
  HarnessId,
  HookDecision,
  McpVariable,
  RepositoryInfo,
  RuleTrigger,
} from "./types.ts";
