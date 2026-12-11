import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SparseIndex } from "../registry/types.ts";
import {
  buildExpertsFromSource,
  buildExpertsFromSparseIndex,
  createMetaRouterHandler,
  routeQuery,
} from "./moe.ts";
import {
  createClefDecisionProvider,
  createGeminiDecisionProvider,
  createJevDecisionProvider,
  createLexicalDecisionProvider,
  resolveDecisionProvider,
} from "./providers.ts";
import type { DecisionProvider, DecisionQuestion, McpExpert, RouteDecision } from "./types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_EXPERTS: McpExpert[] = [
  {
    name: "ops-github",
    description: "Manage GitHub repositories, pull requests, issues, commits, and CI workflows.",
    tiers: ["read", "write"],
    tools: [
      {
        name: "list_pull_requests",
        description: "List open and closed pull requests for a GitHub repository.",
      },
      {
        name: "merge_pull_request",
        description: "Merge an approved GitHub pull request into the target branch.",
      },
      {
        name: "create_issue",
        description: "Open a new GitHub issue with labels and assignees.",
      },
    ],
  },
  {
    name: "ops-vercel",
    description: "Inspect and trigger Vercel deployments, preview URLs, domains, and build logs.",
    tiers: ["read", "write"],
    tools: [
      {
        name: "list_deployments",
        description: "List recent Vercel deployments and their status.",
      },
      {
        name: "trigger_deployment",
        description: "Trigger a new Vercel production or preview deployment.",
      },
      {
        name: "get_build_logs",
        description: "Fetch Vercel deployment build logs for debugging failures.",
      },
    ],
  },
  {
    name: "ops-aws",
    description: "Administer AWS IAM roles, S3 buckets, EC2 instances, and KMS secrets.",
    tiers: ["privileged"],
    tools: [
      {
        name: "rotate_iam_key",
        description: "Rotate AWS IAM access keys and credentials for a service user.",
      },
      {
        name: "list_s3_buckets",
        description: "List S3 storage buckets in the AWS account.",
      },
    ],
  },
  {
    name: "ops-memory",
    description:
      "Store and recall long-term semantic memory notes, facts, and conversation context.",
    tiers: ["read"],
    tools: [
      {
        name: "recall_memory",
        description: "Search and recall saved memory notes by topic.",
      },
      {
        name: "save_memory",
        description: "Persist a new memory note for future sessions.",
      },
    ],
  },
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("2-tier MoE decision router (lexical provider)", () => {
  it("routes queries accurately across ops-github, ops-vercel, ops-aws, and ops-memory", async () => {
    const provider = createLexicalDecisionProvider();

    const gh = await routeQuery(
      SAMPLE_EXPERTS,
      { query: "List open pull requests on GitHub", topKExperts: 2 },
      provider,
    );
    expect(gh.provider).toBe("lexical");
    expect(gh.activatedExperts[0]?.name).toBe("ops-github");
    expect(gh.activatedExperts[0]?.tools[0]?.name).toBe("list_pull_requests");
    expect(gh.policyFlags.requiresWrite).toBe(false);
    expect(gh.policyFlags.requiresPrivileged).toBe(false);

    const vercel = await routeQuery(
      SAMPLE_EXPERTS,
      { query: "Trigger a new Vercel deployment and check build logs", topKExperts: 2 },
      provider,
    );
    expect(vercel.activatedExperts[0]?.name).toBe("ops-vercel");
    expect(vercel.policyFlags.requiresWrite).toBe(true);

    const memory = await routeQuery(
      SAMPLE_EXPERTS,
      { query: "Recall saved memory notes about our architecture", topKExperts: 2 },
      provider,
    );
    expect(memory.activatedExperts[0]?.name).toBe("ops-memory");
    expect(memory.activatedExperts[0]?.tools[0]?.name).toBe("recall_memory");
  });

  it("executes Tier 1 and Tier 2 in one batch each and enforces topKTools", async () => {
    const batches: DecisionQuestion[][] = [];
    const inner = createLexicalDecisionProvider();
    const spyProvider: DecisionProvider = {
      id: "lexical",
      async evaluate(input, questions) {
        batches.push(questions);
        return inner.evaluate(input, questions);
      },
    };

    const decision = await routeQuery(
      SAMPLE_EXPERTS,
      {
        query: "Merge the approved GitHub pull request",
        topKExperts: 1,
        topKTools: 2,
      },
      spyProvider,
    );

    expect(batches).toHaveLength(2);
    // Tier 1: 4 experts + 2 policy questions
    expect(batches[0]?.map((q) => q.id)).toContain("__policy_write");
    expect(batches[0]?.map((q) => q.id)).toContain("__policy_privileged");
    expect(batches[0]).toHaveLength(SAMPLE_EXPERTS.length + 2);
    // Tier 2: tools of activated ops-github expert only
    expect(batches[1]).toHaveLength(3);
    expect(decision.activatedExperts).toHaveLength(1);
    expect(decision.activatedExperts[0]?.tools).toHaveLength(2);
    expect(decision.activatedExperts[0]?.tools[0]?.name).toBe("merge_pull_request");
  });

  it("filters out privileged experts when includePrivileged is false and includes them when true", async () => {
    const provider = createLexicalDecisionProvider();

    const blocked = await routeQuery(
      SAMPLE_EXPERTS,
      {
        query: "Rotate AWS IAM credentials and inspect S3 buckets",
        includePrivileged: false,
      },
      provider,
    );
    expect(blocked.activatedExperts.some((e) => e.name === "ops-aws")).toBe(false);
    expect(blocked.policyFlags.requiresPrivileged).toBe(true);

    const allowed = await routeQuery(
      SAMPLE_EXPERTS,
      {
        query: "Rotate AWS IAM credentials and inspect S3 buckets",
        includePrivileged: true,
      },
      provider,
    );
    expect(allowed.activatedExperts[0]?.name).toBe("ops-aws");
    expect(allowed.activatedExperts[0]?.tools[0]?.name).toBe("rotate_iam_key");
  });

  it("filters write-tier experts when includeWrite is false", async () => {
    const provider = createLexicalDecisionProvider();
    const readOnly = await routeQuery(
      SAMPLE_EXPERTS,
      {
        query: "List pull requests on GitHub and recall memory notes",
        includeWrite: false,
      },
      provider,
    );
    expect(readOnly.activatedExperts.some((e) => e.tiers.includes("write"))).toBe(false);
    expect(readOnly.activatedExperts.some((e) => e.name === "ops-memory")).toBe(true);
  });

  it("accumulates monotonicExperts preserving insertion order across turns", async () => {
    const provider = createLexicalDecisionProvider();

    const turn1 = await routeQuery(
      SAMPLE_EXPERTS,
      { query: "Recall saved memory notes", topKExperts: 1 },
      provider,
    );
    expect(turn1.monotonicExperts).toEqual(["ops-memory"]);

    const turn2 = await routeQuery(
      SAMPLE_EXPERTS,
      {
        query: "List GitHub pull requests",
        topKExperts: 1,
        activeExperts: turn1.monotonicExperts,
      },
      provider,
    );
    expect(turn2.monotonicExperts).toEqual(["ops-memory", "ops-github"]);

    const turn3 = await routeQuery(
      SAMPLE_EXPERTS,
      {
        query: "Trigger Vercel deployment",
        topKExperts: 1,
        activeExperts: turn2.monotonicExperts,
      },
      provider,
    );
    expect(turn3.monotonicExperts).toEqual(["ops-memory", "ops-github", "ops-vercel"]);
  });
});

describe("remote decision providers (mocked fetch)", () => {
  it("calls Clef decision endpoint and parses decisions[id].probability and results[id].probability", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            decisions: {
              "expert:ops-github": { probability: 0.91, confidence: 0.88 },
              "expert:ops-vercel": { probability: 0.12 },
              __policy_write: { probability: 0.2 },
              __policy_privileged: { probability: 0.05 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            results: {
              "tool:ops-github:list_pull_requests": { probability: 0.94 },
              "tool:ops-github:merge_pull_request": { probability: 0.11 },
              "tool:ops-github:create_issue": { probability: 0.08 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const clef = createClefDecisionProvider({
      baseUrl: "https://clef.example.test/v1/decide",
      apiKey: "test-clef-key",
      model: "clef-router-v1",
    });

    const decision = await routeQuery(
      SAMPLE_EXPERTS.slice(0, 2),
      { query: "Check open PRs", topKExperts: 2, topKTools: 1 },
      clef,
    );

    expect(decision.provider).toBe("clef");
    expect(decision.activatedExperts.map((e) => e.name)).toEqual(["ops-github"]);
    expect(decision.activatedExperts[0]?.tools.map((t) => t.name)).toEqual(["list_pull_requests"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://clef.example.test/v1/decide");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-clef-key");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe("clef-router-v1");
  });

  it("calls Jev decision API with Bearer auth", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          results: {
            q1: { probability: 0.87, confidence: 0.8 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const jev = createJevDecisionProvider({
      apiKey: "test-jev-secret",
      baseUrl: "https://jev.example.test/v1/decisions",
      model: "jev-fast-1",
    });

    const scores = await jev.evaluate("deploy app", [
      { id: "q1", type: "bool", instructions: "Should deploy?" },
    ]);

    expect(scores).toEqual([{ id: "q1", probability: 0.87, confidence: 0.8 }]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://jev.example.test/v1/decisions");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-jev-secret");
  });

  it("calls Gemini Decisions API mapping bool -> noul with maxOutputTokens: 0", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          decisions: {
            q1: { probability: 0.93 },
            q2: { probability: 0.65, choice: "read" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gemini = createGeminiDecisionProvider({
      apiKey: "test-gemini-key",
    });

    const scores = await gemini.evaluate("list repos", [
      { id: "q1", type: "bool", instructions: "Is GitHub relevant?" },
      { id: "q2", type: "choice", instructions: "Access level", options: ["read", "write"] },
    ]);

    expect(scores[0]?.probability).toBe(0.93);
    expect(scores[1]?.choice).toBe("read");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("gemini-decision-1:decide");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-gemini-key");
    const payload = JSON.parse(String(init.body)) as {
      model: string;
      maxOutputTokens: number;
      questions: Array<{ id: string; type: string }>;
    };
    expect(payload.model).toBe("gemini-decision-1");
    expect(payload.maxOutputTokens).toBe(0);
    expect(payload.questions[0]?.type).toBe("noul");
    expect(payload.questions[1]?.type).toBe("choice");
  });

  it("resolveDecisionProvider defaults to lexical and validates remote credentials", () => {
    expect(resolveDecisionProvider().id).toBe("lexical");
    expect(() => resolveDecisionProvider({ provider: "clef", baseUrl: "" })).toThrow(/clef/i);
    expect(() => resolveDecisionProvider({ provider: "jev", apiKey: "" })).toThrow(/jev/i);
    expect(() => resolveDecisionProvider({ provider: "gemini-decision", apiKey: "" })).toThrow(
      /gemini-decision/i,
    );
  });
});

describe("expert builders (sparse index & plugin source)", () => {
  it("builds experts from a SparseIndex picking latest semver versions", () => {
    const index: SparseIndex = {
      version: 1,
      name: "test-registry",
      generatedAt: "2026-01-01T00:00:00.000Z",
      packages: {
        "ops-github": [
          {
            name: "ops-github",
            version: "1.0.0",
            description: "Old description",
            source: { type: "local", path: "./plugins/ops-github" },
            permissions: {
              mcpTiers: ["read"],
              hookEvents: [],
              mcpServers: ["ops-github"],
              binaries: [],
            },
          },
          {
            name: "ops-github",
            version: "1.2.0",
            description: "GitHub PR and issue operations",
            source: { type: "local", path: "./plugins/ops-github" },
            permissions: {
              mcpTiers: ["read", "write"],
              hookEvents: [],
              mcpServers: ["ops-github"],
              binaries: [],
            },
          },
        ],
        "ops-admin": [
          {
            name: "ops-admin",
            version: "0.5.0",
            description: "Privileged cluster administration",
            source: { type: "local", path: "./plugins/ops-admin" },
            permissions: {
              mcpTiers: ["privileged"],
              hookEvents: [],
              mcpServers: ["ops-admin"],
              binaries: [],
            },
          },
        ],
      },
    };

    const experts = buildExpertsFromSparseIndex(index);
    expect(experts).toHaveLength(2);
    expect(experts[0]).toEqual({
      name: "ops-admin",
      description: "Privileged cluster administration",
      tiers: ["privileged"],
      tools: [],
    });
    expect(experts[1]).toEqual({
      name: "ops-github",
      description: "GitHub PR and issue operations",
      tiers: ["read", "write"],
      tools: [],
    });
  });

  it("loads experts from either a sparse index file or a canonical plugin directory", () => {
    const dir = makeTempDir("litemcp-router-src-");
    const indexPath = join(dir, "index.json");
    const index: SparseIndex = {
      version: 1,
      name: "local-index",
      generatedAt: "2026-01-01T00:00:00.000Z",
      packages: {
        "ops-memory": [
          {
            name: "ops-memory",
            version: "1.0.0",
            description: "Semantic memory store",
            source: { type: "local", path: "./memory" },
            permissions: {
              mcpTiers: ["read"],
              hookEvents: [],
              mcpServers: ["ops-memory"],
              binaries: [],
            },
          },
        ],
      },
    };
    writeFileSync(indexPath, JSON.stringify(index, null, 2));
    expect(buildExpertsFromSource(indexPath).map((e) => e.name)).toEqual(["ops-memory"]);

    const pluginDir = join(dir, "sample-plugin");
    mkdirSync(join(pluginDir, ".litemcp"), { recursive: true });
    writeFileSync(
      join(pluginDir, ".litemcp", "plugin.json"),
      JSON.stringify({
        name: "vercel-plugin",
        version: "1.0.0",
        description: "Vercel deployment plugin",
      }),
    );
    writeFileSync(
      join(pluginDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "ops-vercel": { command: "node", args: ["server.js"] },
        },
      }),
    );

    const fromPlugin = buildExpertsFromSource(pluginDir);
    expect(fromPlugin).toHaveLength(1);
    expect(fromPlugin[0]?.name).toBe("ops-vercel");
    expect(fromPlugin[0]?.description).toBe("Vercel deployment plugin");
  });

  it("infers per-server read/write tiers from multi-server sparse entries and routes PR/Vercel without open-source false positives", async () => {
    const index: SparseIndex = {
      version: 1,
      name: "ops-suite",
      generatedAt: "2026-01-01T00:00:00.000Z",
      packages: {
        "ops-github": [
          {
            name: "ops-github",
            version: "1.0.0",
            description: "GitHub PR/CI delivery and gitops automation.",
            source: { type: "local", path: "./plugins/ops-github" },
            permissions: {
              mcpTiers: ["read", "write"],
              hookEvents: [],
              mcpServers: ["ops-github-read", "ops-github-write"],
              binaries: [],
            },
            provides: {
              mcpServers: ["ops-github-read", "ops-github-write"],
              hookEvents: [],
              skills: ["github-pr-delivery", "github-ci-triage", "gitops-workflow"],
              rules: [],
              agents: [],
            },
          },
        ],
        "ops-vercel": [
          {
            name: "ops-vercel",
            version: "1.0.0",
            description: "Vercel deployments and preview environments.",
            source: { type: "local", path: "./plugins/ops-vercel" },
            permissions: {
              mcpTiers: ["read", "write"],
              hookEvents: [],
              mcpServers: ["ops-vercel-read", "ops-vercel-write"],
              binaries: [],
            },
          },
        ],
        "ops-memory": [
          {
            name: "ops-memory",
            version: "1.0.0",
            description: "Open-source semantic memory graph for persistent notes.",
            source: { type: "local", path: "./plugins/ops-memory" },
            permissions: {
              mcpTiers: ["read", "write"],
              hookEvents: [],
              mcpServers: ["ops-memory-read", "ops-memory-write"],
              binaries: [],
            },
          },
        ],
      },
    };

    const experts = buildExpertsFromSparseIndex(index);
    const vercelRead = experts.find((e) => e.name === "ops-vercel-read");
    const vercelWrite = experts.find((e) => e.name === "ops-vercel-write");
    expect(vercelRead?.tiers).toEqual(["read"]);
    expect(vercelWrite?.tiers).toEqual(["write"]);

    const provider = createLexicalDecisionProvider();
    const decision = await routeQuery(
      experts,
      {
        query: "open a pull request and check vercel deployment",
        topKExperts: 4,
      },
      provider,
    );

    const names = decision.activatedExperts.map((e) => e.name);
    expect(names.some((n) => n.startsWith("ops-github-"))).toBe(true);
    expect(names.some((n) => n.startsWith("ops-vercel-"))).toBe(true);
    expect(names.some((n) => n.startsWith("ops-memory-"))).toBe(false);
    expect(decision.policyFlags.requiresWrite).toBe(true);

    const readOnly = await routeQuery(
      experts,
      {
        query: "check vercel deployment status",
        includeWrite: false,
      },
      provider,
    );
    expect(readOnly.activatedExperts.map((e) => e.name)).toContain("ops-vercel-read");
    expect(readOnly.activatedExperts.map((e) => e.name)).not.toContain("ops-vercel-write");
  });
});

describe("createMetaRouterHandler (fixed 3-tool MCP server)", () => {
  it("handles initialize, notifications/initialized, tools/list, and tools/call", async () => {
    const invoked: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
    const handler = createMetaRouterHandler({
      getExperts: () => SAMPLE_EXPERTS,
      provider: createLexicalDecisionProvider(),
      invokeTool: async (server, tool, args) => {
        invoked.push({ server, tool, args });
        return { ok: true, server, tool, count: 3 };
      },
    });

    const initRes = (await handler({ jsonrpc: "2.0", id: 1, method: "initialize" })) as {
      result: { serverInfo: { name: string }; protocolVersion: string };
    };
    expect(initRes.result.serverInfo.name).toBe("litemcp-router");
    expect(initRes.result.protocolVersion).toBe("2024-11-05");

    const notifRes = await handler({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notifRes).toBeUndefined();

    const listRes = (await handler({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listRes.result.tools.map((t) => t.name)).toEqual([
      "route_experts",
      "discover_experts",
      "call_routed_tool",
    ]);

    const routeRes = (await handler({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "route_experts",
        arguments: {
          query: "List open pull requests on GitHub",
          topKExperts: 1,
          activeExperts: ["ops-memory"],
        },
      },
    })) as { result: { content: Array<{ text: string }>; structuredContent: RouteDecision } };
    expect(routeRes.result.structuredContent.activatedExperts[0]?.name).toBe("ops-github");
    expect(routeRes.result.structuredContent.monotonicExperts).toEqual([
      "ops-memory",
      "ops-github",
    ]);

    const discoverRes = (await handler({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "discover_experts",
        arguments: { filter: "vercel" },
      },
    })) as {
      result: {
        structuredContent: { experts: Array<{ name: string; tiers: string[]; toolCount: number }> };
      };
    };
    expect(discoverRes.result.structuredContent.experts).toHaveLength(1);
    expect(discoverRes.result.structuredContent.experts[0]?.name).toBe("ops-vercel");
    expect(discoverRes.result.structuredContent.experts[0]?.toolCount).toBe(3);

    const callRes = (await handler({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "call_routed_tool",
        arguments: {
          server: "ops-github",
          tool: "list_pull_requests",
          arguments: { state: "open" },
        },
      },
    })) as { result: { structuredContent: { ok: boolean; count: number } } };
    expect(callRes.result.structuredContent).toEqual({
      ok: true,
      server: "ops-github",
      tool: "list_pull_requests",
      count: 3,
    });
    expect(invoked).toEqual([
      { server: "ops-github", tool: "list_pull_requests", args: { state: "open" } },
    ]);
  });
});
