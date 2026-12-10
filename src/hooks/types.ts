import type { CanonicalHookEvent, HarnessId } from "../types.ts";

export type BuiltinHookId =
  | "block-no-verify"
  | "protected-paths"
  | "shell-denylist"
  | "secret-pattern-guard"
  | "prek-on-edit";

export const BUILTIN_HOOK_IDS: readonly BuiltinHookId[] = [
  "block-no-verify",
  "protected-paths",
  "shell-denylist",
  "secret-pattern-guard",
  "prek-on-edit",
] as const;

export interface BuiltinHookMeta {
  id: BuiltinHookId;
  description: string;
  defaultEvents: CanonicalHookEvent[];
  failClosedByDefault: boolean;
}

export interface StandaloneHookSpec {
  id: string;
  enabled?: boolean | undefined;
  events?: CanonicalHookEvent[] | undefined;
  builtin?: BuiltinHookId | undefined;
  command?: string | undefined;
  matchCommand?: string | undefined;
  matchTool?: string | undefined;
  failClosed?: boolean | undefined;
  timeoutSec?: number | undefined;
  config?: Record<string, unknown> | undefined;
  description?: string | undefined;
}

export interface StandaloneHooksConfig {
  version: 1;
  harnesses?: HarnessId[] | undefined;
  hooks: StandaloneHookSpec[];
}
