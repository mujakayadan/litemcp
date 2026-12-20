import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { discoverPlugins, readPlugin } from "../compiler.ts";
import { extractPluginMetadata } from "../registry/integrity.ts";
import { compareSemVer, parseSemVer } from "../registry/semver.ts";
import type { McpPermissionTier, SparseIndex, SparseIndexEntry } from "../registry/types.ts";
import type { RpcHandler } from "../runtime/serve.ts";
import type {
  ActivatedExpert,
  ActivatedTool,
  DecisionProvider,
  DecisionQuestion,
  McpExpert,
  RouteDecision,
  RouteRequest,
  SkillMode,
} from "./types.ts";

const DEFAULT_THRESHOLD = 0.35;
const DEFAULT_TOP_K_EXPERTS = 4;
const DEFAULT_TOP_K_TOOLS = 8;
const DEFAULT_LORA_HYBRID_TOP_K_TOOLS = 4;
const DEFAULT_SKILL_MODE: SkillMode = "routed";
const MAX_COMPACT_TOOL_DESC_CHARS = 120;
const MAX_COMPACT_PROP_DESC_CHARS = 60;
const POLICY_THRESHOLD = 0.5;
const MCP_PROTOCOL_VERSION = "2024-11-05";

const POLICY_WRITE_QUESTION: DecisionQuestion = {
  id: "__policy_write",
  type: "bool",
  instructions:
    "Does this user request require mutating, creating, updating, deploying, or deleting state?",
};

const POLICY_PRIVILEGED_QUESTION: DecisionQuestion = {
  id: "__policy_privileged",
  type: "bool",
  instructions:
    "Does this user request require privileged, administrative, IAM/security, secret rotation, or destructive operations?",
};

function buildExpertQuestion(expert: McpExpert): DecisionQuestion {
  const parts: string[] = [`Is MCP expert "${expert.name}" relevant to handle this user request?`];
  if (expert.description) {
    parts.push(`Description: ${expert.description}`);
  }
  if (expert.tools.length > 0) {
    const toolSummary = expert.tools
      .map((t) => (t.description ? `${t.name} (${t.description})` : t.name))
      .join(", ");
    parts.push(`Tools: ${toolSummary}`);
  }
  return {
    id: `expert:${expert.name}`,
    type: "bool",
    instructions: parts.join(" "),
  };
}

function buildToolQuestion(
  expertName: string,
  toolName: string,
  description?: string,
): DecisionQuestion {
  const desc = description ? ` Description: ${description}` : "";
  return {
    id: `tool:${expertName}:${toolName}`,
    type: "bool",
    instructions: `Should tool "${toolName}" on MCP expert "${expertName}" be activated for this request?${desc}`,
  };
}

function isExpertAllowedByTier(
  tiers: McpPermissionTier[],
  includeWrite: boolean,
  includePrivileged: boolean,
): boolean {
  if (!includePrivileged && tiers.includes("privileged")) {
    return false;
  }
  if (!includeWrite && tiers.includes("write")) {
    return false;
  }
  return true;
}

function compactText(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function compactSchemaNode(node: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
  const rec = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (typeof rec.type === "string" || Array.isArray(rec.type)) {
    out.type = rec.type;
  }
  if (Array.isArray(rec.enum)) {
    out.enum = rec.enum;
  }
  if (typeof rec.description === "string" && rec.description.trim()) {
    out.description = compactText(
      rec.description,
      depth === 0 ? MAX_COMPACT_TOOL_DESC_CHARS : MAX_COMPACT_PROP_DESC_CHARS,
    );
  }
  if (Array.isArray(rec.required)) {
    const req = rec.required.filter((item): item is string => typeof item === "string");
    if (req.length > 0) out.required = req;
  }
  if (
    depth < 4 &&
    rec.properties &&
    typeof rec.properties === "object" &&
    !Array.isArray(rec.properties)
  ) {
    const compactProps: Record<string, unknown> = {};
    for (const [key, propSchema] of Object.entries(rec.properties as Record<string, unknown>)) {
      const compacted = compactSchemaNode(propSchema, depth + 1);
      if (compacted) {
        compactProps[key] = compacted;
      }
    }
    if (Object.keys(compactProps).length > 0) {
      out.properties = compactProps;
    }
  }
  if (depth < 4 && rec.items && typeof rec.items === "object" && !Array.isArray(rec.items)) {
    const compactedItems = compactSchemaNode(rec.items, depth + 1);
    if (compactedItems) {
      out.items = compactedItems;
    }
  }
  if (depth < 3 && Array.isArray(rec.oneOf)) {
    const compacted = rec.oneOf
      .map((item) => compactSchemaNode(item, depth + 1))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (compacted.length > 0) out.oneOf = compacted;
  }
  if (depth < 3 && Array.isArray(rec.anyOf)) {
    const compacted = rec.anyOf
      .map((item) => compactSchemaNode(item, depth + 1))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (compacted.length > 0) out.anyOf = compacted;
  }
  return out;
}

/** Run 2-tier Mixture-of-Experts routing: Tier 1 expert + policy gating, Tier 2 tool gating. */
export async function routeQuery(
  experts: McpExpert[],
  request: RouteRequest,
  provider: DecisionProvider,
): Promise<RouteDecision> {
  const startedAt = performance.now();
  const skillMode: SkillMode = request.skillMode ?? DEFAULT_SKILL_MODE;
  const isLoraHybrid = skillMode === "lora-hybrid";
  const includeSkillDocs = !isLoraHybrid;
  const compactSchemasOnly = isLoraHybrid;
  const adapterHint = request.adapterHint?.trim() || undefined;
  const threshold = request.threshold ?? DEFAULT_THRESHOLD;
  const topKExperts = Math.max(0, request.topKExperts ?? DEFAULT_TOP_K_EXPERTS);
  const topKTools = Math.max(
    0,
    request.topKTools ?? (isLoraHybrid ? DEFAULT_LORA_HYBRID_TOP_K_TOOLS : DEFAULT_TOP_K_TOOLS),
  );
  const includeWrite = request.includeWrite ?? true;
  const includePrivileged = request.includePrivileged ?? false;

  // Tier 1: Single batch evaluating all experts + policy flags.
  const tier1Questions: DecisionQuestion[] = [
    ...experts.map(buildExpertQuestion),
    POLICY_WRITE_QUESTION,
    POLICY_PRIVILEGED_QUESTION,
  ];
  const tier1Scores = await provider.evaluate(request.query, tier1Questions);
  const tier1Map = new Map<string, number>();
  for (const score of tier1Scores) {
    tier1Map.set(score.id, score.probability);
  }

  const writeScore = tier1Map.get(POLICY_WRITE_QUESTION.id) ?? 0;
  const privilegedScore = tier1Map.get(POLICY_PRIVILEGED_QUESTION.id) ?? 0;

  const eligibleExperts = experts
    .map((expert) => ({
      expert,
      score: tier1Map.get(`expert:${expert.name}`) ?? 0,
    }))
    .filter(
      ({ expert, score }) =>
        score >= threshold && isExpertAllowedByTier(expert.tiers, includeWrite, includePrivileged),
    )
    .sort((a, b) => b.score - a.score || a.expert.name.localeCompare(b.expert.name))
    .slice(0, topKExperts);

  // Tier 2: Single batch evaluating policy-allowed tools across all activated experts that expose tools.
  const tier2Questions: DecisionQuestion[] = [];
  for (const { expert } of eligibleExperts) {
    for (const tool of expert.tools) {
      if (tool.tier && !isExpertAllowedByTier([tool.tier], includeWrite, includePrivileged)) {
        continue;
      }
      tier2Questions.push(buildToolQuestion(expert.name, tool.name, tool.description));
    }
  }

  const tier2Map = new Map<string, number>();
  if (tier2Questions.length > 0 && topKTools > 0) {
    const tier2Scores = await provider.evaluate(request.query, tier2Questions);
    for (const score of tier2Scores) {
      tier2Map.set(score.id, score.probability);
    }
  }

  const activatedExperts: ActivatedExpert[] = eligibleExperts.map(({ expert, score }) => {
    const rankedTools: ActivatedTool[] =
      topKTools === 0
        ? []
        : expert.tools
            .filter(
              (tool) =>
                !tool.tier || isExpertAllowedByTier([tool.tier], includeWrite, includePrivileged),
            )
            .map((tool): ActivatedTool => {
              const toolScore = tier2Map.get(`tool:${expert.name}:${tool.name}`) ?? 0;
              const description =
                tool.description !== undefined
                  ? compactSchemasOnly
                    ? compactText(tool.description, MAX_COMPACT_TOOL_DESC_CHARS)
                    : tool.description
                  : undefined;
              const inputSchema =
                tool.inputSchema !== undefined
                  ? compactSchemasOnly
                    ? compactSchemaNode(tool.inputSchema)
                    : tool.inputSchema
                  : undefined;
              return {
                name: tool.name,
                score: toolScore,
                ...(description !== undefined ? { description } : {}),
                ...(inputSchema !== undefined ? { inputSchema } : {}),
              };
            })
            .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
            .slice(0, topKTools);

    return {
      name: expert.name,
      score,
      tiers: [...expert.tiers],
      tools: rankedTools,
    };
  });

  // Preserve monotonic insertion order of active experts for KV-cache prefix stability.
  const monotonicExperts: string[] = [];
  const seenExperts = new Set<string>();
  for (const existing of request.activeExperts ?? []) {
    if (!seenExperts.has(existing)) {
      seenExperts.add(existing);
      monotonicExperts.push(existing);
    }
  }
  for (const activated of activatedExperts) {
    if (!seenExperts.has(activated.name)) {
      seenExperts.add(activated.name);
      monotonicExperts.push(activated.name);
    }
  }

  const latencyMs = Math.max(0, Math.round((performance.now() - startedAt) * 100) / 100);

  return {
    provider: provider.id,
    latencyMs,
    activatedExperts,
    policyFlags: {
      requiresWrite: writeScore >= POLICY_THRESHOLD,
      requiresPrivileged: privilegedScore >= POLICY_THRESHOLD,
      writeScore,
      privilegedScore,
    },
    monotonicExperts,
    skillMode,
    includeSkillDocs,
    compactSchemasOnly,
    ...(adapterHint !== undefined ? { adapterHint } : {}),
  };
}

function inferServerTiers(serverName: string): McpPermissionTier[] {
  const lower = serverName.toLowerCase();
  if (lower.includes("privileged") || lower.includes("admin")) return ["privileged"];
  if (lower.includes("write") || lower.includes("mutate")) return ["write"];
  if (lower.includes("read")) return ["read"];
  return ["write"];
}

function pickLatestSparseEntry(entries: SparseIndexEntry[]): SparseIndexEntry | undefined {
  if (entries.length === 0) return undefined;
  let best = entries[0];
  for (let i = 1; i < entries.length; i += 1) {
    const candidate = entries[i];
    if (!candidate || !best) continue;
    const parsedCandidate = parseSemVer(candidate.version);
    const parsedBest = parseSemVer(best.version);
    if (parsedCandidate && parsedBest) {
      if (compareSemVer(parsedCandidate, parsedBest) > 0) {
        best = candidate;
      }
    } else if (candidate.version.localeCompare(best.version) > 0) {
      best = candidate;
    }
  }
  return best;
}

/** Build `McpExpert[]` from a v1 sparse registry index. */
export function buildExpertsFromSparseIndex(index: SparseIndex): McpExpert[] {
  const byName = new Map<string, McpExpert>();

  const packageNames = Object.keys(index.packages).sort((a, b) => a.localeCompare(b));
  for (const pkgName of packageNames) {
    const entries = index.packages[pkgName];
    if (!entries || entries.length === 0) continue;
    const latest = pickLatestSparseEntry(entries);
    if (!latest) continue;

    const serverNames = [
      ...new Set([
        ...(latest.permissions?.mcpServers ?? []),
        ...(latest.provides?.mcpServers ?? []),
      ]),
    ].sort((a, b) => a.localeCompare(b));

    const targetNames = serverNames.length > 0 ? serverNames : [latest.name];
    const pkgTiers = latest.permissions?.mcpTiers;
    const skills = latest.provides?.skills ?? [];
    const enrichedDescription =
      skills.length > 0
        ? [latest.description, `Skills: ${skills.join(", ")}`].filter(Boolean).join(" ")
        : latest.description;

    for (const name of targetNames) {
      const tiers =
        targetNames.length === 1 && pkgTiers && pkgTiers.length > 0
          ? [...pkgTiers]
          : inferServerTiers(name);
      const existing = byName.get(name);
      if (existing) {
        const mergedTiers = [
          ...new Set([...existing.tiers, ...tiers]),
        ].sort() as McpPermissionTier[];
        existing.tiers = mergedTiers;
        if (!existing.description && enrichedDescription) {
          existing.description = enrichedDescription;
        }
      } else {
        byName.set(name, {
          name,
          ...(enrichedDescription !== undefined ? { description: enrichedDescription } : {}),
          tiers,
          tools: [],
        });
      }
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function isSparseIndex(value: unknown): value is SparseIndex {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.version === 1 &&
    typeof rec.packages === "object" &&
    rec.packages !== null &&
    !Array.isArray(rec.packages)
  );
}

/** Build `McpExpert[]` from either a `registry/index.json` sparse index or a plugin/suite directory. */
export function buildExpertsFromSource(sourcePath: string): McpExpert[] {
  const absPath = resolve(sourcePath);
  if (!existsSync(absPath)) {
    throw new Error(`Expert source path does not exist: ${absPath}`);
  }

  if (statSync(absPath).isFile()) {
    const parsed: unknown = JSON.parse(readFileSync(absPath, "utf8"));
    if (!isSparseIndex(parsed)) {
      throw new Error(`Expected v1 SparseIndex JSON in ${absPath}`);
    }
    return buildExpertsFromSparseIndex(parsed);
  }

  let pluginDirs: string[] = [];
  try {
    pluginDirs = discoverPlugins(absPath);
  } catch {
    pluginDirs = [];
  }

  if (pluginDirs.length === 0) {
    const candidateIndexPaths = [
      join(absPath, "registry", "index.json"),
      join(absPath, "index.json"),
    ];
    for (const candidate of candidateIndexPaths) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const parsed: unknown = JSON.parse(readFileSync(candidate, "utf8"));
        if (isSparseIndex(parsed)) {
          return buildExpertsFromSparseIndex(parsed);
        }
      }
    }
    return [];
  }

  const byName = new Map<string, McpExpert>();
  for (const pluginDir of pluginDirs) {
    const plugin = readPlugin(pluginDir);
    const { permissions } = extractPluginMetadata(plugin);
    for (const server of plugin.mcpServers) {
      if (server.disabled) continue;
      const tiers =
        plugin.mcpServers.length === 1 && permissions.mcpTiers.length > 0
          ? [...permissions.mcpTiers]
          : inferServerTiers(server.name);
      const existing = byName.get(server.name);
      if (existing) {
        existing.tiers = [...new Set([...existing.tiers, ...tiers])].sort() as McpPermissionTier[];
        if (!existing.description && plugin.description) {
          existing.description = plugin.description;
        }
      } else {
        byName.set(server.name, {
          name: server.name,
          ...(plugin.description !== undefined ? { description: plugin.description } : {}),
          tiers,
          tools: [],
        });
      }
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export interface MetaRouterHandlerOptions {
  getExperts: () => Promise<McpExpert[]> | McpExpert[];
  provider: DecisionProvider;
  defaultSkillMode?: SkillMode | undefined;
  defaultAdapterHint?: string | undefined;
  invokeTool?:
    | ((server: string, tool: string, args: Record<string, unknown>) => Promise<unknown>)
    | undefined;
  onDecision?: ((decision: RouteDecision, totalExperts: number) => void) | undefined;
}

const VALID_SKILL_MODES = new Set<SkillMode>(["full", "routed", "lora-hybrid"]);

function asOptionalSkillMode(value: unknown): SkillMode | undefined {
  if (typeof value !== "string") return undefined;
  return VALID_SKILL_MODES.has(value as SkillMode) ? (value as SkillMode) : undefined;
}

function asOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

const META_ROUTER_TOOLS = [
  {
    name: "route_experts",
    description:
      "Route a query through the 2-tier MoE decision router to select relevant MCP experts and tools.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language task or user query to route." },
        topKExperts: { type: "integer", minimum: 1, description: "Max experts to activate." },
        topKTools: {
          type: "integer",
          minimum: 1,
          description: "Max tools per expert to activate.",
        },
        threshold: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Minimum score threshold.",
        },
        includeWrite: { type: "boolean", description: "Allow write-tier experts (default true)." },
        includePrivileged: {
          type: "boolean",
          description: "Allow privileged-tier experts (default false).",
        },
        activeExperts: {
          type: "array",
          items: { type: "string" },
          description: "Previously active expert names for monotonic KV-cache accumulation.",
        },
        skillMode: {
          type: "string",
          enum: ["full", "routed", "lora-hybrid"],
          description:
            'Skill/schema injection mode: "full", "routed" (default), or "lora-hybrid" (compact policy-gated schemas only, omit SKILL.md docs).',
        },
        adapterHint: {
          type: "string",
          description:
            "Optional LoRA adapter identifier hint returned with the route decision for hybrid split-harness execution.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "discover_experts",
    description:
      "List all available MCP experts with their descriptions, permission tiers, and tool counts.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          description:
            "Optional case-insensitive substring filter over expert names and descriptions.",
        },
      },
    },
  },
  {
    name: "call_routed_tool",
    description: "Invoke a tool on a routed MCP expert server.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Target MCP expert server name." },
        tool: { type: "string", description: "Target tool name on the expert server." },
        arguments: {
          type: "object",
          description: "Arguments object passed to the target tool.",
        },
      },
      required: ["server", "tool"],
    },
  },
] as const;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function rpcOk(id: unknown, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

/** Create a fixed 3-tool KV-cache-safe MCP JSON-RPC handler for the MoE meta-router. */
export function createMetaRouterHandler(options: MetaRouterHandlerOptions): RpcHandler {
  return async (msg: Record<string, unknown>): Promise<unknown> => {
    const method = typeof msg.method === "string" ? msg.method : "";
    const hasId = "id" in msg && msg.id !== undefined;

    if (method === "notifications/initialized" || (!hasId && method.startsWith("notifications/"))) {
      return undefined;
    }

    if (!hasId) {
      return undefined;
    }

    const id = msg.id;

    switch (method) {
      case "initialize":
        return rpcOk(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "litemcp-router", version: "0.2.0" },
        });
      case "ping":
        return rpcOk(id, {});
      case "tools/list":
        return rpcOk(id, { tools: META_ROUTER_TOOLS });
      case "tools/call": {
        const params = asPlainObject(msg.params);
        const toolName = typeof params?.name === "string" ? params.name : "";
        const args = asPlainObject(params?.arguments) ?? {};

        switch (toolName) {
          case "route_experts": {
            const query = typeof args.query === "string" ? args.query.trim() : "";
            if (!query) {
              return rpcError(id, -32602, 'route_experts requires a non-empty string "query"');
            }
            const experts = await options.getExperts();
            const decision = await routeQuery(
              experts,
              {
                query,
                topKExperts: asOptionalNumber(args.topKExperts),
                topKTools: asOptionalNumber(args.topKTools),
                threshold: asOptionalNumber(args.threshold),
                includeWrite: asOptionalBoolean(args.includeWrite),
                includePrivileged: asOptionalBoolean(args.includePrivileged),
                activeExperts: asOptionalStringArray(args.activeExperts),
                skillMode: asOptionalSkillMode(args.skillMode) ?? options.defaultSkillMode,
                adapterHint:
                  asOptionalNonEmptyString(args.adapterHint) ?? options.defaultAdapterHint,
              },
              options.provider,
            );
            options.onDecision?.(decision, experts.length);
            return rpcOk(id, {
              content: [{ type: "text", text: JSON.stringify(decision) }],
              structuredContent: decision,
            });
          }
          case "discover_experts": {
            const rawFilter =
              typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
            const experts = await options.getExperts();
            const filtered = rawFilter
              ? experts.filter(
                  (e) =>
                    e.name.toLowerCase().includes(rawFilter) ||
                    (e.description?.toLowerCase().includes(rawFilter) ?? false) ||
                    e.tools.some((t) => t.name.toLowerCase().includes(rawFilter)),
                )
              : experts;
            const summary = filtered.map((e) => ({
              name: e.name,
              ...(e.description !== undefined ? { description: e.description } : {}),
              tiers: e.tiers,
              toolCount: e.tools.length,
            }));
            const payload = { experts: summary };
            return rpcOk(id, {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            });
          }
          case "call_routed_tool": {
            const server = typeof args.server === "string" ? args.server.trim() : "";
            const tool = typeof args.tool === "string" ? args.tool.trim() : "";
            if (!server || !tool) {
              return rpcError(
                id,
                -32602,
                'call_routed_tool requires non-empty string "server" and "tool" arguments',
              );
            }
            if (!options.invokeTool) {
              return rpcOk(id, {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Tool invocation is not configured on this meta-router instance.",
                  },
                ],
              });
            }
            const toolArgs = asPlainObject(args.arguments) ?? {};
            try {
              const result = await options.invokeTool(server, tool, toolArgs);
              const resultObj = asPlainObject(result);
              if (resultObj && Array.isArray(resultObj.content)) {
                return rpcOk(id, resultObj);
              }
              return rpcOk(id, {
                content: [
                  {
                    type: "text",
                    text: typeof result === "string" ? result : JSON.stringify(result),
                  },
                ],
                ...(resultObj ? { structuredContent: resultObj } : {}),
              });
            } catch (err) {
              return rpcOk(id, {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: err instanceof Error ? err.message : String(err),
                  },
                ],
              });
            }
          }
          default:
            return rpcError(id, -32602, `Unknown tool: ${toolName}`);
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  };
}
