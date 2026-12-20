import type { McpPermissionTier } from "../registry/types.ts";

export type DecisionProviderId =
  | "lexical"
  | "clef"
  | "jev"
  | "gemini-decision"
  | "openai-orch"
  | "cascade";

export type SkillMode = "full" | "routed" | "lora-hybrid";

export interface ExpertToolInfo {
  name: string;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
  tier?: McpPermissionTier | undefined;
}

export interface McpExpert {
  name: string;
  description?: string | undefined;
  tiers: McpPermissionTier[];
  tools: ExpertToolInfo[];
}

export interface DecisionQuestion {
  id: string;
  type: "bool" | "choice" | "score";
  instructions: string;
  options?: string[] | undefined;
}

export interface DecisionScore {
  id: string;
  probability: number;
  confidence?: number | undefined;
  choice?: string | undefined;
}

export interface DecisionProvider {
  id: DecisionProviderId;
  evaluate(input: string, questions: DecisionQuestion[]): Promise<DecisionScore[]>;
}

export interface RouteRequest {
  query: string;
  topKExperts?: number | undefined;
  topKTools?: number | undefined;
  threshold?: number | undefined;
  includeWrite?: boolean | undefined;
  includePrivileged?: boolean | undefined;
  activeExperts?: string[] | undefined;
  skillMode?: SkillMode | undefined;
  adapterHint?: string | undefined;
}

export interface ActivatedTool {
  name: string;
  score: number;
  description?: string | undefined;
  inputSchema?: Record<string, unknown> | undefined;
}

export interface ActivatedExpert {
  name: string;
  score: number;
  tiers: McpPermissionTier[];
  tools: ActivatedTool[];
}

export interface RoutePolicyFlags {
  requiresWrite: boolean;
  requiresPrivileged: boolean;
  writeScore: number;
  privilegedScore: number;
}

export interface RouteDecision {
  provider: DecisionProviderId;
  latencyMs: number;
  activatedExperts: ActivatedExpert[];
  policyFlags: RoutePolicyFlags;
  monotonicExperts: string[];
  skillMode: SkillMode;
  includeSkillDocs: boolean;
  compactSchemasOnly: boolean;
  adapterHint?: string | undefined;
}
