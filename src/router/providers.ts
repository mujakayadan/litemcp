import type {
  DecisionProvider,
  DecisionProviderId,
  DecisionQuestion,
  DecisionScore,
} from "./types.ts";

const DEFAULT_JEV_BASE_URL = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_JEV_MODEL = "jev-latest";
const DEFAULT_CLEF_MODEL = "clef";
const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_GEMINI_MODEL = "gemini-decision-2";
const DEFAULT_OPENAI_ORCH_MODEL = "gpt-4o-mini";
const DEFAULT_OPENAI_ORCH_TIMEOUT_MS = 5_000;

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "can",
  "do",
  "does",
  "for",
  "from",
  "has",
  "have",
  "how",
  "i",
  "in",
  "into",
  "is",
  "it",
  "its",
  "me",
  "my",
  "of",
  "on",
  "or",
  "our",
  "please",
  "should",
  "that",
  "the",
  "their",
  "them",
  "there",
  "these",
  "this",
  "those",
  "to",
  "us",
  "use",
  "using",
  "want",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "will",
  "with",
  "would",
  "you",
  "your",
]);

const GENERIC_PREFIXES = new Set(["ops", "mcp", "tool", "server", "expert", "plugin"]);

const LOW_SIGNAL_TERMS = new Set([
  "check",
  "close",
  "create",
  "delete",
  "expert",
  "fetch",
  "find",
  "get",
  "inspect",
  "list",
  "make",
  "manage",
  "mcp",
  "new",
  "open",
  "ops",
  "plugin",
  "read",
  "run",
  "search",
  "server",
  "servers",
  "set",
  "show",
  "source",
  "status",
  "tool",
  "tools",
  "update",
  "view",
  "write",
]);

const PHRASE_SYNONYMS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\bpull\s+requests?\b/i, ["pr", "github", "git"]],
  [/\bmerge\s+requests?\b/i, ["pr", "mr", "git"]],
  [/\bci\s*\/\s*cd\b/i, ["ci", "cd", "workflow", "pipeline"]],
  [/\bgithub\s+actions?\b/i, ["ci", "workflow", "github"]],
  [/\bbuild\s+logs?\b/i, ["deployment", "build", "logs"]],
  [/\benv\s+vars?\b/i, ["environment", "variables", "env"]],
];

const TOKEN_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  pr: ["pull", "request", "github"],
  prs: ["pull", "request", "github"],
  repo: ["repository", "github", "git"],
  repos: ["repository", "github", "git"],
  k8s: ["kubernetes"],
  db: ["database", "sql"],
  deploy: ["deployment"],
  deployments: ["deploy"],
};

const WRITE_ACTION_VERBS = new Set([
  "add",
  "append",
  "apply",
  "approve",
  "assign",
  "cancel",
  "close",
  "comment",
  "commit",
  "create",
  "delete",
  "deploy",
  "disable",
  "edit",
  "enable",
  "insert",
  "merge",
  "migrate",
  "modify",
  "mutate",
  "patch",
  "post",
  "provision",
  "publish",
  "push",
  "put",
  "redeploy",
  "remember",
  "remove",
  "rename",
  "reopen",
  "restart",
  "revert",
  "rollback",
  "save",
  "scale",
  "set",
  "start",
  "stop",
  "store",
  "trigger",
  "update",
  "upsert",
  "write",
]);

const PRIVILEGED_ACTION_TERMS = new Set([
  "admin",
  "administrator",
  "billing",
  "credential",
  "credentials",
  "destroy",
  "drop",
  "firewall",
  "grant",
  "iam",
  "kms",
  "nuke",
  "org",
  "owner",
  "permission",
  "permissions",
  "policy",
  "privileged",
  "purge",
  "rbac",
  "revoke",
  "role",
  "roles",
  "root",
  "rotate",
  "secret",
  "secrets",
  "security",
  "ssh",
  "sudo",
  "terminate",
  "token",
  "tokens",
  "vpc",
  "wipe",
]);

const READ_ONLY_VERBS = new Set([
  "check",
  "count",
  "describe",
  "explain",
  "fetch",
  "find",
  "get",
  "inspect",
  "list",
  "log",
  "logs",
  "lookup",
  "query",
  "read",
  "recall",
  "search",
  "show",
  "status",
  "view",
]);

function clampProbability(value: number): number {
  if (!Number.isFinite(value)) return 0.01;
  return Math.min(0.99, Math.max(0.01, value));
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function tokenize(text: string): string[] {
  const expanded = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  const raw = expanded.split(/[^a-z0-9]+/);
  const tokens: string[] = [];
  for (const part of raw) {
    if (!part) continue;
    if (part.length === 1 && !/^[0-9]$/.test(part)) continue;
    if (STOP_WORDS.has(part)) continue;
    tokens.push(part);
  }
  return tokens;
}

function tokenizeIdentifiers(text: string): string[] {
  const matches = text.toLowerCase().match(/[a-z0-9]+(?:[-_:.][a-z0-9]+)+/g);
  return matches ?? [];
}

function stemToken(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function extractQuestionTargetNames(question: DecisionQuestion): string[] {
  const targets: string[] = [];
  if (question.id.startsWith("expert:")) {
    targets.push(question.id.slice("expert:".length));
  } else if (question.id.startsWith("tool:")) {
    const rest = question.id.slice("tool:".length);
    const sep = rest.indexOf(":");
    if (sep !== -1) {
      targets.push(rest.slice(sep + 1));
      targets.push(rest.slice(0, sep));
    } else {
      targets.push(rest);
    }
  }
  const quoted = question.instructions.match(/["'`]([a-zA-Z0-9._:/-]+)["'`]/g);
  if (quoted) {
    for (const q of quoted) {
      const inner = q.slice(1, -1).trim();
      if (inner) targets.push(inner);
    }
  }
  return [...new Set(targets.map((t) => t.toLowerCase()))];
}

function expandQueryTokens(query: string, baseTokens: string[]): string[] {
  const expanded = new Set(baseTokens);
  for (const [pattern, synonyms] of PHRASE_SYNONYMS) {
    if (pattern.test(query)) {
      for (const syn of synonyms) expanded.add(syn);
    }
  }
  for (const tok of baseTokens) {
    const syns = TOKEN_SYNONYMS[tok];
    if (syns) {
      for (const syn of syns) expanded.add(syn);
    }
  }
  return [...expanded];
}

function scorePolicyWrite(query: string): number {
  const tokens = tokenize(query);
  const stems = tokens.map(stemToken);
  let writeHits = 0;
  let readHits = 0;

  if (/(?:^|[.,;!?]\s*|\band\s+)open\b|\bopen\s+(?:a|an|new)\b/i.test(query)) {
    writeHits += 1;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    const stem = stems[i] ?? "";
    if (WRITE_ACTION_VERBS.has(tok) || WRITE_ACTION_VERBS.has(stem)) {
      writeHits += 1;
    } else if (READ_ONLY_VERBS.has(tok) || READ_ONLY_VERBS.has(stem)) {
      readHits += 1;
    }
  }

  if (writeHits > 0) {
    return clampProbability(0.68 + Math.min(0.28, (writeHits - 1) * 0.12));
  }
  if (readHits > 0) {
    return 0.08;
  }
  return 0.15;
}

function scorePolicyPrivileged(query: string): number {
  const tokens = tokenize(query);
  const stems = tokens.map(stemToken);
  let privHits = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    const stem = stems[i] ?? "";
    if (PRIVILEGED_ACTION_TERMS.has(tok) || PRIVILEGED_ACTION_TERMS.has(stem)) {
      privHits += 1;
    }
  }

  if (privHits === 0) return 0.05;
  if (privHits === 1) return 0.72;
  return clampProbability(0.72 + Math.min(0.25, (privHits - 1) * 0.1));
}

function scoreLexicalMatch(query: string, question: DecisionQuestion): number {
  const queryLower = query.toLowerCase();
  const baseQueryTokens = tokenize(query);
  if (baseQueryTokens.length === 0) return 0.01;

  const queryTokens = expandQueryTokens(query, baseQueryTokens);
  const queryStems = new Set(queryTokens.map(stemToken));
  const queryTokenSet = new Set(queryTokens);
  const queryIdentifiers = new Set(tokenizeIdentifiers(query));

  const instrTokens = tokenize(question.instructions);
  const instrTokenSet = new Set(instrTokens);
  const instrStems = new Set(instrTokens.map(stemToken));

  let boost = 0;
  const targets = extractQuestionTargetNames(question);
  for (let idx = 0; idx < targets.length; idx += 1) {
    const target = targets[idx] ?? "";
    if (!target) continue;
    // Primary target (first entry for expert or tool name) gets higher weight than parent server name.
    const weight = idx === 0 ? 1.0 : 0.35;
    if (queryLower.includes(target) || queryIdentifiers.has(target)) {
      boost = Math.max(boost, 0.55 * weight);
      continue;
    }
    const targetParts = tokenize(target).filter((part) => !GENERIC_PREFIXES.has(part));
    if (targetParts.length > 0) {
      let partMatches = 0;
      let domainPartMatches = 0;
      for (const part of targetParts) {
        const stem = stemToken(part);
        if (queryTokenSet.has(part) || queryStems.has(stem)) {
          partMatches += 1;
          if (!LOW_SIGNAL_TERMS.has(part)) {
            domainPartMatches += 1;
          }
        }
      }
      if (partMatches > 0 && domainPartMatches > 0) {
        const partRatio = partMatches / targetParts.length;
        boost = Math.max(boost, (0.25 + 0.3 * partRatio) * weight);
      }
    }
  }

  let matchedQueryWeight = 0;
  let totalQueryWeight = 0;
  let domainMatches = 0;
  for (const tok of queryTokenSet) {
    const isLowSignal = LOW_SIGNAL_TERMS.has(tok);
    const tokWeight = isLowSignal ? 0.15 : 1.0;
    totalQueryWeight += tokWeight;
    const stem = stemToken(tok);
    if (instrTokenSet.has(tok)) {
      matchedQueryWeight += tokWeight;
      if (!isLowSignal) domainMatches += 1;
    } else if (instrStems.has(stem)) {
      matchedQueryWeight += tokWeight * 0.85;
      if (!isLowSignal) domainMatches += 1;
    }
  }

  const queryCoverage = totalQueryWeight > 0 ? matchedQueryWeight / totalQueryWeight : 0;

  let matchedInstr = 0;
  for (const tok of instrTokenSet) {
    if (LOW_SIGNAL_TERMS.has(tok)) continue;
    if (queryTokenSet.has(tok) || queryStems.has(stemToken(tok))) {
      matchedInstr += 1;
    }
  }
  const instrCoverage = instrTokenSet.size > 0 ? matchedInstr / Math.sqrt(instrTokenSet.size) : 0;

  const rawScore = queryCoverage * 0.55 + Math.min(0.45, instrCoverage * 0.25) + boost;
  if (rawScore <= 0) return 0.02;

  // Prevent generic/low-signal tokens alone (e.g. "open" matching "open-source") from crossing threshold.
  if (domainMatches === 0 && boost === 0) {
    return clampProbability(Math.min(0.18, 0.04 + rawScore * 0.5));
  }

  // Map rawScore smoothly into (0.01..0.99)
  const calibrated = 0.04 + 0.94 * (1 - Math.exp(-2.3 * rawScore));
  return clampProbability(calibrated);
}

/** Create a zero-network deterministic lexical decision provider. */
export function createLexicalDecisionProvider(): DecisionProvider {
  return {
    id: "lexical",
    async evaluate(input: string, questions: DecisionQuestion[]): Promise<DecisionScore[]> {
      return questions.map((question): DecisionScore => {
        if (question.id === "__policy_write") {
          const probability = scorePolicyWrite(input);
          return { id: question.id, probability, confidence: Math.abs(probability - 0.5) * 2 };
        }
        if (question.id === "__policy_privileged") {
          const probability = scorePolicyPrivileged(input);
          return { id: question.id, probability, confidence: Math.abs(probability - 0.5) * 2 };
        }
        if (question.type === "choice" && question.options && question.options.length > 0) {
          let bestOption = question.options[0] ?? "";
          let bestProb = 0.01;
          for (const option of question.options) {
            const prob = scoreLexicalMatch(input, {
              id: question.id,
              type: "bool",
              instructions: `${question.instructions} ${option}`,
            });
            if (prob > bestProb) {
              bestProb = prob;
              bestOption = option;
            }
          }
          return {
            id: question.id,
            probability: bestProb,
            confidence: Math.abs(bestProb - 0.5) * 2,
            choice: bestOption,
          };
        }
        const probability = scoreLexicalMatch(input, question);
        return {
          id: question.id,
          probability,
          confidence: Math.abs(probability - 0.5) * 2,
        };
      });
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function parseEntryScore(id: string, raw: unknown): DecisionScore | undefined {
  if (typeof raw === "number") {
    return { id, probability: clampUnit(raw) };
  }
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawProb =
    typeof rec.noul === "number"
      ? rec.noul
      : typeof rec.probability === "number"
        ? rec.probability
        : typeof rec.score === "number"
          ? rec.score
          : typeof rec.value === "number"
            ? rec.value
            : undefined;
  if (rawProb === undefined) return undefined;
  const confidence = typeof rec.confidence === "number" ? clampUnit(rec.confidence) : undefined;
  const choice = typeof rec.choice === "string" ? rec.choice : undefined;
  return {
    id,
    probability: clampUnit(rawProb),
    ...(confidence !== undefined ? { confidence } : {}),
    ...(choice !== undefined ? { choice } : {}),
  };
}

function parseRemoteDecisionResponse(
  payload: unknown,
  questions: DecisionQuestion[],
  providerLabel: string,
): DecisionScore[] {
  const root = asRecord(payload);
  if (!root) {
    throw new Error(`${providerLabel} returned a non-object JSON payload`);
  }

  const unwrapped = asRecord(root.result) ?? root;
  const container =
    unwrapped.answers ?? unwrapped.decisions ?? unwrapped.results ?? unwrapped.scores;
  const scoreMap = new Map<string, DecisionScore>();

  if (Array.isArray(container)) {
    for (const item of container) {
      const rec = asRecord(item);
      if (!rec || typeof rec.id !== "string") continue;
      const parsed = parseEntryScore(rec.id, rec);
      if (parsed) scoreMap.set(rec.id, parsed);
    }
  } else {
    const obj = asRecord(container);
    if (obj) {
      for (const [id, entry] of Object.entries(obj)) {
        const parsed = parseEntryScore(id, entry);
        if (parsed) scoreMap.set(id, parsed);
      }
    }
  }

  return questions.map((q) => scoreMap.get(q.id) ?? { id: q.id, probability: 0 });
}

export interface ClefDecisionProviderOptions {
  baseUrl: string;
  apiKey?: string | undefined;
  model?: string | undefined;
}

function buildQuestionMap(questions: DecisionQuestion[]): Record<string, Record<string, unknown>> {
  const mapped: Record<string, Record<string, unknown>> = {};
  for (const q of questions) {
    mapped[q.id] = {
      type: mapGeminiQuestionType(q.type),
      instructions: q.instructions,
      ...(q.options ? { options: q.options } : {}),
    };
  }
  return mapped;
}

/** Create a Cloudflare/Clef decision provider backed by HTTP POST. */
export function createClefDecisionProvider(opts: ClefDecisionProviderOptions): DecisionProvider {
  const baseUrl = opts.baseUrl.trim();
  if (!baseUrl) {
    throw new Error("Clef decision provider requires a non-empty baseUrl");
  }
  const model = opts.model?.trim() || DEFAULT_CLEF_MODEL;
  return {
    id: "clef",
    async evaluate(input: string, questions: DecisionQuestion[]): Promise<DecisionScore[]> {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (opts.apiKey) {
        headers.authorization = `Bearer ${opts.apiKey}`;
      }
      const body: Record<string, unknown> = {
        model,
        state: input,
        questions: buildQuestionMap(questions),
      };

      const response = await fetch(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        throw new Error(`Clef decision request failed with HTTP ${response.status}`);
      }
      const json: unknown = await response.json();
      return parseRemoteDecisionResponse(json, questions, "Clef");
    },
  };
}

export interface JevDecisionProviderOptions {
  apiKey: string;
  baseUrl?: string | undefined;
  model?: string | undefined;
}

/** Create a TypeSafe AI Jev System One decision provider backed by Bearer-authenticated HTTP POST. */
export function createJevDecisionProvider(opts: JevDecisionProviderOptions): DecisionProvider {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new Error("Jev decision provider requires a non-empty apiKey");
  }
  const endpoint = opts.baseUrl?.trim() || DEFAULT_JEV_BASE_URL;
  const model = opts.model?.trim() || DEFAULT_JEV_MODEL;
  return {
    id: "jev",
    async evaluate(input: string, questions: DecisionQuestion[]): Promise<DecisionScore[]> {
      const body: Record<string, unknown> = {
        model,
        state: input,
        questions: buildQuestionMap(questions),
      };

      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        throw new Error(`Jev decision request failed with HTTP ${response.status}`);
      }
      const json: unknown = await response.json();
      return parseRemoteDecisionResponse(json, questions, "Jev");
    },
  };
}

export interface GeminiDecisionProviderOptions {
  apiKey: string;
  baseUrl?: string | undefined;
  model?: string | undefined;
}

function mapGeminiQuestionType(type: DecisionQuestion["type"]): "noul" | "choice" | "score" {
  switch (type) {
    case "bool":
      return "noul";
    case "choice":
      return "choice";
    case "score":
      return "score";
    default: {
      const exhaustive: never = type;
      throw new Error(`Unsupported decision question type: ${String(exhaustive)}`);
    }
  }
}

/** Create a Gemini Decisions API provider (`gemini-decision-2`, zero output tokens). */
export function createGeminiDecisionProvider(
  opts: GeminiDecisionProviderOptions,
): DecisionProvider {
  const apiKey = opts.apiKey.trim();
  if (!apiKey) {
    throw new Error("Gemini decision provider requires a non-empty apiKey");
  }
  const model = opts.model?.trim() || DEFAULT_GEMINI_MODEL;
  const endpoint = opts.baseUrl?.trim() || `${DEFAULT_GEMINI_BASE_URL}/decisions`;

  return {
    id: "gemini-decision",
    async evaluate(input: string, questions: DecisionQuestion[]): Promise<DecisionScore[]> {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          model,
          input,
          questions: buildQuestionMap(questions),
        }),
      });
      if (!response.ok) {
        throw new Error(`Gemini decision request failed with HTTP ${response.status}`);
      }
      const json: unknown = await response.json();
      return parseRemoteDecisionResponse(json, questions, "Gemini decision");
    },
  };
}

export interface OpenAiOrchDecisionProviderOptions {
  baseUrl: string;
  model?: string | undefined;
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
  fallbackToLexical?: boolean | undefined;
}

function normalizeOpenAiCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

function extractChatCompletionText(payload: unknown): string {
  const root = asRecord(payload);
  if (!root || !Array.isArray(root.choices) || root.choices.length === 0) {
    throw new Error("OpenAI-orch returned no choices in chat completion response");
  }
  const firstChoice = asRecord(root.choices[0]);
  const message = asRecord(firstChoice?.message);
  const content = message?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      const rec = asRecord(part);
      if (rec?.type === "text" && typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
    if (parts.length > 0) {
      return parts.join("");
    }
  }
  throw new Error("OpenAI-orch returned no assistant message content");
}

function parseOpenAiOrchContent(
  rawContent: string,
  questions: DecisionQuestion[],
): DecisionScore[] {
  const cleaned = stripJsonCodeFences(rawContent);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error("OpenAI-orch returned invalid JSON content");
  }
  const root = asRecord(parsed);
  if (!root) {
    throw new Error("OpenAI-orch returned a non-object JSON payload");
  }

  if (root.decisions !== undefined || root.results !== undefined || root.scores !== undefined) {
    return parseRemoteDecisionResponse(root, questions, "OpenAI-orch");
  }

  const questionIds = new Set(questions.map((q) => q.id));
  const scoreMap = new Map<string, DecisionScore>();
  for (const [id, entry] of Object.entries(root)) {
    if (!questionIds.has(id)) continue;
    const score = parseEntryScore(id, entry);
    if (score) scoreMap.set(id, score);
  }

  if (questions.length > 0 && scoreMap.size === 0) {
    throw new Error("OpenAI-orch JSON response contained no recognizable decision scores");
  }

  return questions.map((q) => scoreMap.get(q.id) ?? { id: q.id, probability: 0 });
}

function buildOpenAiOrchUserPrompt(input: string, questions: DecisionQuestion[]): string {
  const compactQuestions = questions.map((q) => ({
    id: q.id,
    type: q.type,
    instructions: q.instructions,
    ...(q.options ? { options: q.options } : {}),
  }));
  return JSON.stringify({ query: input, questions: compactQuestions });
}

const OPENAI_ORCH_SYSTEM_PROMPT =
  'You are a fast routing classifier. Score each question ID for the user query with a probability in [0.0, 1.0] (and "choice" for choice questions). Respond with JSON only: {"decisions":{"<id>":{"probability":0.0}}}';

/** Create an OpenAI-compatible orchestration-LM decision provider over `/v1/chat/completions`. */
export function createOpenAiOrchDecisionProvider(
  opts: OpenAiOrchDecisionProviderOptions,
): DecisionProvider {
  const rawBaseUrl = opts.baseUrl.trim();
  if (!rawBaseUrl) {
    throw new Error("OpenAI-orch decision provider requires a non-empty baseUrl");
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_OPENAI_ORCH_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("OpenAI-orch decision provider requires a positive timeoutMs");
  }
  const endpoint = normalizeOpenAiCompletionsUrl(rawBaseUrl);
  const model = opts.model?.trim() || DEFAULT_OPENAI_ORCH_MODEL;
  const apiKey = opts.apiKey?.trim() || undefined;
  const fallbackProvider = opts.fallbackToLexical ? createLexicalDecisionProvider() : undefined;

  return {
    id: "openai-orch",
    async evaluate(input: string, questions: DecisionQuestion[]): Promise<DecisionScore[]> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (apiKey) {
          headers.authorization = `Bearer ${apiKey}`;
        }

        const response = await fetch(endpoint, {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model,
            temperature: 0,
            max_tokens: 512,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: OPENAI_ORCH_SYSTEM_PROMPT },
              { role: "user", content: buildOpenAiOrchUserPrompt(input, questions) },
            ],
          }),
        });
        if (!response.ok) {
          throw new Error(`OpenAI-orch decision request failed with HTTP ${response.status}`);
        }
        const json: unknown = await response.json();
        const content = extractChatCompletionText(json);
        return parseOpenAiOrchContent(content, questions);
      } catch (err) {
        if (fallbackProvider) {
          return fallbackProvider.evaluate(input, questions);
        }
        if (err instanceof Error && err.name === "AbortError") {
          throw new Error(`OpenAI-orch decision request timed out after ${timeoutMs}ms`);
        }
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export interface CascadedDecisionProviderOptions {
  primary?: DecisionProvider | undefined;
  escalation: DecisionProvider;
  /** Minimum top-1 non-policy score required to accept the fast primary decision. Default: 0.78. */
  highConfidenceThreshold?: number | undefined;
  /** Minimum gap (top1 - top2) required to accept a single-expert fast decision. Default: 0.15. */
  minMargin?: number | undefined;
  /** Fall back to primary if escalation throws. Default: true. */
  fallbackOnError?: boolean | undefined;
  /** Optional telemetry callback invoked after each evaluation. */
  onDecision?: ((info: { escalated: boolean; top1: number; margin: number }) => void) | undefined;
}

const DEFAULT_CASCADE_CONFIDENCE = 0.78;
const DEFAULT_CASCADE_MARGIN = 0.15;

/**
 * Create a cascaded decision provider: runs a fast local primary provider (<1 ms) and escalates
 * only low-confidence, low-margin, or multi-expert queries to a remote hosted decision model.
 */
export function createCascadedDecisionProvider(
  opts: CascadedDecisionProviderOptions,
): DecisionProvider {
  const primary = opts.primary ?? createLexicalDecisionProvider();
  const highConfidenceThreshold = opts.highConfidenceThreshold ?? DEFAULT_CASCADE_CONFIDENCE;
  const minMargin = opts.minMargin ?? DEFAULT_CASCADE_MARGIN;
  const fallbackOnError = opts.fallbackOnError ?? true;

  return {
    id: "cascade",
    async evaluate(input: string, questions: DecisionQuestion[]): Promise<DecisionScore[]> {
      const localScores = await primary.evaluate(input, questions);
      const expertScores = localScores
        .filter((s) => !s.id.startsWith("__policy_"))
        .map((s) => s.probability)
        .sort((a, b) => b - a);
      const top1 = expertScores[0] ?? 0;
      const top2 = expertScores[1] ?? 0;
      const margin = top1 - top2;

      const confidentSingle = top1 >= highConfidenceThreshold && margin >= minMargin;
      if (confidentSingle) {
        opts.onDecision?.({ escalated: false, top1, margin });
        return localScores;
      }

      try {
        const escalatedScores = await opts.escalation.evaluate(input, questions);
        opts.onDecision?.({ escalated: true, top1, margin });
        return escalatedScores;
      } catch (err) {
        if (fallbackOnError) {
          opts.onDecision?.({ escalated: false, top1, margin });
          return localScores;
        }
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
  };
}

export interface ResolveDecisionProviderOptions {
  provider?: DecisionProviderId | undefined;
  fallbackProvider?: Exclude<DecisionProviderId, "cascade" | "lexical"> | undefined;
  cascadeThreshold?: number | undefined;
  cascadeMargin?: number | undefined;
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  model?: string | undefined;
  timeoutMs?: number | undefined;
  fallbackToLexical?: boolean | undefined;
}

/** Resolve a DecisionProvider by ID, defaulting to the local zero-network lexical provider. */
export function resolveDecisionProvider(opts?: ResolveDecisionProviderOptions): DecisionProvider {
  const providerId: DecisionProviderId = opts?.provider ?? "lexical";
  switch (providerId) {
    case "lexical":
      return createLexicalDecisionProvider();
    case "clef": {
      const model = opts?.model?.trim() || DEFAULT_CLEF_MODEL;
      const cfAccount = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
      const baseUrl =
        opts?.baseUrl?.trim() ||
        process.env.CLEF_DECISION_URL?.trim() ||
        process.env.LITEMCP_CLEF_URL?.trim() ||
        (cfAccount
          ? `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/run/@cf/cloudflare/${model}`
          : undefined);
      if (!baseUrl) {
        throw new Error(
          'Decision provider "clef" requires baseUrl (or CLEF_DECISION_URL / CLOUDFLARE_ACCOUNT_ID environment variable)',
        );
      }
      const apiKey =
        opts?.apiKey?.trim() ||
        process.env.CLEF_API_KEY?.trim() ||
        process.env.CLEF_API_TOKEN?.trim();
      return createClefDecisionProvider({
        baseUrl,
        apiKey,
        model,
      });
    }
    case "jev": {
      const apiKey = opts?.apiKey?.trim() || process.env.JEV_API_KEY?.trim();
      if (!apiKey) {
        throw new Error(
          'Decision provider "jev" requires apiKey (or JEV_API_KEY environment variable)',
        );
      }
      const baseUrl = opts?.baseUrl?.trim() || process.env.JEV_DECISION_URL?.trim();
      return createJevDecisionProvider({
        apiKey,
        baseUrl,
        model: opts?.model,
      });
    }
    case "gemini-decision": {
      const apiKey = opts?.apiKey?.trim() || process.env.GEMINI_API_KEY?.trim();
      if (!apiKey) {
        throw new Error(
          'Decision provider "gemini-decision" requires apiKey (or GEMINI_API_KEY environment variable)',
        );
      }
      const baseUrl = opts?.baseUrl?.trim() || process.env.GEMINI_DECISION_URL?.trim();
      return createGeminiDecisionProvider({
        apiKey,
        baseUrl,
        model: opts?.model,
      });
    }
    case "openai-orch": {
      const baseUrl =
        opts?.baseUrl?.trim() ||
        process.env.OPENAI_ORCH_BASE_URL?.trim() ||
        process.env.LITEMCP_OPENAI_ORCH_URL?.trim() ||
        process.env.OPENAI_BASE_URL?.trim();
      if (!baseUrl) {
        throw new Error(
          'Decision provider "openai-orch" requires baseUrl (or OPENAI_ORCH_BASE_URL environment variable)',
        );
      }
      const apiKey =
        opts?.apiKey?.trim() ||
        process.env.OPENAI_ORCH_API_KEY?.trim() ||
        process.env.OPENAI_API_KEY?.trim();
      const model =
        opts?.model?.trim() ||
        process.env.OPENAI_ORCH_MODEL?.trim() ||
        process.env.LITEMCP_OPENAI_ORCH_MODEL?.trim();
      return createOpenAiOrchDecisionProvider({
        baseUrl,
        apiKey,
        model,
        timeoutMs: opts?.timeoutMs,
        fallbackToLexical: opts?.fallbackToLexical,
      });
    }
    case "cascade": {
      const fallbackId =
        opts?.fallbackProvider ??
        (process.env.LITEMCP_CASCADE_FALLBACK_PROVIDER?.trim() as
          | Exclude<DecisionProviderId, "cascade" | "lexical">
          | undefined) ??
        "jev";
      const escalation = resolveDecisionProvider({
        ...opts,
        provider: fallbackId,
      });
      return createCascadedDecisionProvider({
        primary: createLexicalDecisionProvider(),
        escalation,
        highConfidenceThreshold: opts?.cascadeThreshold,
        minMargin: opts?.cascadeMargin,
        fallbackOnError: opts?.fallbackToLexical ?? true,
      });
    }
    default: {
      const exhaustive: never = providerId;
      throw new Error(`Unsupported decision provider: ${String(exhaustive)}`);
    }
  }
}
